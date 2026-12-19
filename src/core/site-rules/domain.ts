/**
 * @file src/core/site-rules/domain.ts
 *
 * 文件职责：实现站点规则所需的域名/模式规范化、精确主机与 *.子域通配匹配、特异性优先级解析、旧版名单迁移及自动翻译决策。
 * 主要内容：基于 tldts 校验可注册域名并用有界缓存复用重复主机名解析；支持精确主机（linux.do）与全子域通配（*.linux.do）两类站点模式，按“精确匹配 > 更深通配 > 更浅通配，同特异性拒绝优先”解决自动翻译（always vs never）与智能高亮冲突；页面私有 matcher 维护 exact/wildcard 索引，实现 O(labels) 查询且缓存有界。
 * 模块边界：本文件属于 core 领域层，只定义规则、类型与纯转换；不直接读写浏览器存储、不发起网络请求、不挂载 Vue/WXT 入口，持久化、协议调用和界面编排分别由 services、providers 与 features 承担。
 */

import {getDomain, parse} from 'tldts';

const DOMAIN_PARSE_OPTIONS = {
    allowPrivateDomains: true,
    extractHostname: false,
} as const;

const HOST_CACHE_MAX = 256;
interface HostResolutionCacheEntry {
    readonly baseDomain: string | null;
    readonly validHostname: string | null;
    readonly isIp: boolean;
}
const hostResolutionCache = new Map<string, HostResolutionCacheEntry>();

const SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/iu;
const HTTP_SCHEME_PATTERN = /^https?:/iu;
const HTTP_SCHEME_PREFIX_PATTERN = /^https?:\/\//iu;
const HOST_PORT_PATTERN = /^(?:\[[^\]]+\]|[^/?#:@]+):\d+(?:[/?#]|$)/u;
const DNS_LABEL_PATTERN = /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/u;
// 已规范化的小写 ASCII 裸域名（末段为纯字母 TLD/主机名，排除 IPv4 数值/八进制/十六进制变形）可直接走缓存，跳过 new URL() 构造。
const PLAIN_LOWER_DNS_HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z]{2,63}$/u;
const EXACT_SPECIFICITY_BASE = 1000;

export interface AutoTranslatePageConfig {
    on: boolean;
    autoTranslate: boolean;
    alwaysTranslateDomains: readonly string[];
    neverAutoTranslateDomains?: readonly string[];
    disabledExtensionDomains?: readonly string[];
}

export interface InformationHighlightSiteConfig {
    on?: boolean;
    informationHighlight?: {enabled?: boolean};
    disabledExtensionDomains?: readonly string[];
    informationHighlightEnabledDomains?: readonly string[];
    informationHighlightDisabledDomains?: readonly string[];
}

/** 解析网站译文显示偏好所需的全局模式与仅译文名单。 */
export interface SiteTranslationDisplayConfig {
    display: number;
    translationOnlyDomains?: readonly string[];
}

export interface SiteScopeOptions {
    readonly exact: string;
    readonly wildcard: string | null;
}

export interface SiteRuleMatch {
    readonly pattern: string;
    readonly specificity: number;
}

export interface SiteRuleBooleanResolution {
    readonly state: 'enabled' | 'disabled' | 'default';
    readonly matchedPattern: string | null;
    readonly matchedRuleType: 'enabled' | 'disabled' | null;
}

export type SiteAutoTranslateReason =
    | 'extension-off'
    | 'extension-disabled'
    | 'excluded-by-rule'
    | 'matched-by-rule'
    | 'global'
    | 'manual';

export interface SiteAutoTranslateResolution {
    readonly shouldAutoTranslate: boolean;
    readonly reason: SiteAutoTranslateReason;
    readonly matchedPattern: string | null;
    readonly matchedRuleType: 'enabled' | 'disabled' | null;
    readonly disabledPattern: string | null;
}

function parseSiteUrl(input: string | URL): URL | null {
    if (input instanceof URL) {
        return input.protocol === 'http:' || input.protocol === 'https:'
            ? new URL(input.href)
            : null;
    }

    if (typeof input !== 'string') return null;
    const value = input.trim();
    if (!value) return null;

    let candidate: string;
    if (HTTP_SCHEME_PATTERN.test(value)) {
        candidate = value;
    } else if (SCHEME_PATTERN.test(value) && !HOST_PORT_PATTERN.test(value)) {
        return null;
    } else {
        candidate = `https://${value}`;
    }

    try {
        return new URL(candidate);
    } catch {
        return null;
    }
}

function normalizeHostname(url: URL): string | null {
    const hostname = url.hostname.toLowerCase().replace(/\.+$/u, '');
    return hostname && !hostname.includes('*') ? hostname : null;
}

function isValidDnsHostname(hostname: string): boolean {
    if (hostname.length > 253) return false;
    return hostname.split('.').every((label) =>
        label.length > 0 && label.length <= 63 && DNS_LABEL_PATTERN.test(label));
}

function countLabels(hostname: string): number {
    if (!hostname) return 0;
    let count = 1;
    for (let index = 0; index < hostname.length; index += 1) {
        if (hostname.charCodeAt(index) === 46) count += 1;
    }
    return count;
}

function resolveHostnameInfo(hostname: string): HostResolutionCacheEntry {
    const cached = hostResolutionCache.get(hostname);
    if (cached !== undefined) {
        hostResolutionCache.delete(hostname);
        hostResolutionCache.set(hostname, cached);
        return cached;
    }

    let baseDomain: string | null = null;
    let validHostname: string | null = null;
    let isIp = false;

    const registrableDomain = getDomain(hostname, DOMAIN_PARSE_OPTIONS);
    if (registrableDomain && isValidDnsHostname(hostname)) {
        baseDomain = registrableDomain.toLowerCase();
        validHostname = hostname;
    } else {
        const parsed = parse(hostname, DOMAIN_PARSE_OPTIONS);
        if (parsed.isIp) {
            baseDomain = hostname;
            validHostname = hostname;
            isIp = true;
        } else if (!hostname.includes('.')
            && parsed.isIcann !== true
            && parsed.isPrivate !== true
            && isValidDnsHostname(hostname)) {
            baseDomain = hostname;
            validHostname = hostname;
        }
    }

    const entry: HostResolutionCacheEntry = {baseDomain, validHostname, isIp};
    if (hostResolutionCache.size >= HOST_CACHE_MAX) {
        hostResolutionCache.delete(hostResolutionCache.keys().next().value!);
    }
    hostResolutionCache.set(hostname, entry);
    // 纯 public suffix（例如 com、co.uk、github.io）和非法主机名不能成为规则。
    return entry;
}

function extractRawHostname(input: string | URL): string | null {
    if (typeof input === 'string' && input.length > 0 && input.length <= 253 && PLAIN_LOWER_DNS_HOST_PATTERN.test(input)) {
        return input;
    }
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) return null;
        // 拒绝裸权威段中的通配符，避免 URL 构造对 * 做转义或误解析。
        const withoutScheme = trimmed.replace(HTTP_SCHEME_PREFIX_PATTERN, '');
        const authority = withoutScheme.split(/[/?#]/u, 1)[0] ?? '';
        if (authority.includes('*')) return null;
    }
    const url = parseSiteUrl(input);
    if (!url) return null;
    return normalizeHostname(url);
}

/**
 * 将网页 URL 或裸域名归一化为可注册域名（eTLD+1）。
 * localhost、单标签主机和 IP 没有可注册域名，保留精确 hostname。
 */
export function getSiteBaseDomain(input: string | URL): string | null {
    const rawHost = extractRawHostname(input);
    if (!rawHost) return null;
    return resolveHostnameInfo(rawHost).baseDomain;
}

/**
 * 提取并校验精确规范化主机名（保留子域名，剥离协议、端口、路径、查询与锚点）。
 * 非法输入、非 HTTP(S) 协议或纯 public suffix 返回空字符串。
 */
export function normalizeSiteHostname(input: string | URL): string {
    const rawHost = extractRawHostname(input);
    if (!rawHost) return '';
    return resolveHostnameInfo(rawHost).validHostname ?? '';
}

/**
 * 将用户输入的域名、网址或通配模式规范化为站点规则模式：
 * - 精确主机：`linux.do`、`cdk.linux.do`、`localhost`、`127.0.0.1`、`[::1]`
 * - 子域通配：`*.linux.do`、`*.sub.linux.do`、`*.team.github.io`
 * 拒绝粘连通配（`*linux.do`、`a*.linux.do`）、多级通配（`*.*.linux.do`）、纯 public suffix（`co.uk`、`*.co.uk`）及 IP/单标签通配（`*.localhost`、`*.127.0.0.1`）。
 */
export function normalizeSiteRulePattern(input: string | URL): string {
    if (input instanceof URL) {
        return normalizeSiteHostname(input);
    }
    if (typeof input !== 'string') return '';
    const trimmed = input.trim();
    if (!trimmed) return '';

    if (SCHEME_PATTERN.test(trimmed) && !HTTP_SCHEME_PATTERN.test(trimmed) && !HOST_PORT_PATTERN.test(trimmed)) {
        return '';
    }
    const withoutScheme = trimmed.replace(HTTP_SCHEME_PREFIX_PATTERN, '');
    const authority = withoutScheme.split(/[/?#]/u, 1)[0] ?? '';
    if (!authority) return '';

    if (authority.startsWith('*.')) {
        const rest = withoutScheme.slice(2);
        const restAuthority = authority.slice(2);
        if (!restAuthority || restAuthority.includes('*')) return '';
        const rawHost = extractRawHostname(rest);
        if (!rawHost || !rawHost.includes('.')) return '';
        const info = resolveHostnameInfo(rawHost);
        if (!info.validHostname || info.isIp || !info.baseDomain) return '';
        return `*.${info.validHostname}`;
    }

    if (authority.includes('*')) return '';
    return normalizeSiteHostname(trimmed);
}

/** 判断规则模式是否为合法的 `*.domain` 子域通配规则。 */
export function isWildcardSitePattern(pattern: string): boolean {
    if (typeof pattern !== 'string') return false;
    return normalizeSiteRulePattern(pattern).startsWith('*.');
}

/** 将存储或导入值转换为稳定、有序且去重的站点规则模式列表（保留精确子域与 `*.` 通配）。 */
export function normalizeSiteRulePatterns(value: unknown): string[] {
    if (!Array.isArray(value)) return [];

    const patterns: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const pattern = normalizeSiteRulePattern(item);
        if (!pattern || seen.has(pattern)) continue;
        seen.add(pattern);
        patterns.push(pattern);
    }
    return patterns;
}

/**
 * 将旧版按 eTLD+1 隐式覆盖子域的名单幂等迁移为显式通配模式：
 * - 多标签可注册域（如 `linux.do`、`https://docs.example.com/a`）迁移为 `*.<eTLD+1>`
 * - 已是 `*.` 的规则保持规范化通配形式
 * - 单标签主机（`localhost`）与 IP（`127.0.0.1`、`[::1]`）保持精确主机
 */
export function migrateLegacySiteDomains(value: unknown): string[] {
    if (!Array.isArray(value)) return [];

    const patterns: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed) continue;
        const withoutScheme = trimmed.replace(HTTP_SCHEME_PREFIX_PATTERN, '');
        let pattern = '';
        if (withoutScheme.startsWith('*.')) {
            pattern = normalizeSiteRulePattern(trimmed);
        } else {
            const baseDomain = getSiteBaseDomain(trimmed);
            if (!baseDomain) continue;
            const info = resolveHostnameInfo(baseDomain);
            pattern = !info.isIp && baseDomain.includes('.') ? `*.${baseDomain}` : baseDomain;
        }
        if (!pattern || seen.has(pattern)) continue;
        seen.add(pattern);
        patterns.push(pattern);
    }
    return patterns;
}

/** 保持原导出名：按站点规则模式归一化，保留精确主机与 `*.` 通配。 */
export function normalizeSiteDomains(value: unknown): string[] {
    return normalizeSiteRulePatterns(value);
}

export function normalizeAlwaysTranslateDomains(value: unknown): string[] {
    return normalizeSiteRulePatterns(value);
}

export function normalizeNeverAutoTranslateDomains(value: unknown): string[] {
    return normalizeSiteRulePatterns(value);
}

export function normalizeDisabledExtensionDomains(value: unknown): string[] {
    return normalizeSiteRulePatterns(value);
}

export function normalizeFloatingBallDisabledDomains(value: unknown): string[] {
    return normalizeSiteRulePatterns(value);
}

/** 返回当前页面可选的规则作用域：精确主机 + 可选的主域全子域通配（IP/单标签主机无通配项）。 */
export function getSiteScopeOptions(input: string | URL): SiteScopeOptions {
    const exact = normalizeSiteHostname(input);
    if (!exact) return {exact: '', wildcard: null};
    const info = resolveHostnameInfo(exact);
    if (info.isIp || !info.baseDomain || !info.baseDomain.includes('.')) {
        return {exact, wildcard: null};
    }
    return {exact, wildcard: `*.${info.baseDomain}`};
}

function matchNormalizedHostAgainstPattern(hostname: string, isIp: boolean, normalizedPattern: string): number {
    if (!normalizedPattern) return 0;
    if (normalizedPattern.startsWith('*.')) {
        if (isIp) return 0;
        const suffix = normalizedPattern.slice(2);
        if (hostname === suffix || hostname.endsWith(`.${suffix}`)) {
            return countLabels(suffix);
        }
        return 0;
    }
    return hostname === normalizedPattern ? EXACT_SPECIFICITY_BASE + countLabels(normalizedPattern) : 0;
}

/**
 * 计算目标网址/主机名命中单条规则的特异性分数（0 表示不命中）：
 * - 精确主机匹配：`1000 + 标签数`（始终高于任意通配规则）
 * - 通配匹配 `*.x.y`：`后缀标签数`（更深通配 `*.sub.linux.do` = 3 > 浅层通配 `*.linux.do` = 2）
 */
export function matchSiteRuleSpecificity(hostnameOrUrl: string | URL, pattern: string): number {
    const hostname = normalizeSiteHostname(hostnameOrUrl);
    if (!hostname) return 0;
    const normalizedPattern = normalizeSiteRulePattern(pattern);
    if (!normalizedPattern) return 0;
    const info = resolveHostnameInfo(hostname);
    return matchNormalizedHostAgainstPattern(hostname, info.isIp, normalizedPattern);
}

/** 在规则列表中找出特异性最高的命中项；未命中返回 null。 */
export function findBestSiteRuleMatch(hostnameOrUrl: string | URL, rules: unknown): SiteRuleMatch | null {
    if (!Array.isArray(rules) || rules.length === 0) return null;
    const hostname = normalizeSiteHostname(hostnameOrUrl);
    if (!hostname) return null;
    const info = resolveHostnameInfo(hostname);
    let best: SiteRuleMatch | null = null;
    for (const item of rules) {
        if (typeof item !== 'string') continue;
        const normalizedPattern = normalizeSiteRulePattern(item);
        if (!normalizedPattern) continue;
        const specificity = matchNormalizedHostAgainstPattern(hostname, info.isIp, normalizedPattern);
        if (specificity > 0 && (!best || specificity > best.specificity)) {
            best = {pattern: normalizedPattern, specificity};
        }
    }
    return best;
}

/**
 * 解析成对启用/拒绝规则名单（如 always vs never、highlight on vs off）：
 * 特异性高者胜出；同特异性冲突时拒绝优先（deny-wins）。
 */
export function resolveSiteRuleBooleanPair(
    hostnameOrUrl: string | URL,
    enabledRules: unknown,
    disabledRules: unknown,
): SiteRuleBooleanResolution {
    const bestEnabled = findBestSiteRuleMatch(hostnameOrUrl, enabledRules);
    const bestDisabled = findBestSiteRuleMatch(hostnameOrUrl, disabledRules);
    if (!bestEnabled && !bestDisabled) {
        return {state: 'default', matchedPattern: null, matchedRuleType: null};
    }
    if (bestDisabled && (!bestEnabled || bestDisabled.specificity >= bestEnabled.specificity)) {
        return {state: 'disabled', matchedPattern: bestDisabled.pattern, matchedRuleType: 'disabled'};
    }
    return {state: 'enabled', matchedPattern: bestEnabled!.pattern, matchedRuleType: 'enabled'};
}

function isSiteInDomainList(input: string | URL, domains: unknown): boolean {
    return findBestSiteRuleMatch(input, domains) !== null;
}

export function isAlwaysTranslateSite(
    input: string | URL,
    domains: unknown,
): boolean {
    return isSiteInDomainList(input, domains);
}

export function isSiteNeverAutoTranslated(
    input: string | URL,
    domains: unknown,
): boolean {
    return isSiteInDomainList(input, domains);
}

export function isExtensionDisabledOnSite(
    input: string | URL,
    domains: unknown,
): boolean {
    return isSiteInDomainList(input, domains);
}

/** 悬浮球按网站名单隐藏；扩展其余能力仍然可用。 */
export function isFloatingBallDisabledOnSite(
    input: string | URL,
    domains: unknown,
): boolean {
    return isSiteInDomainList(input, domains);
}

/** 网站仅译文优先于全局显示偏好；空名单不解析网址，且不改写持久配置。 */
export function resolveSiteTranslationDisplay(config: SiteTranslationDisplayConfig, input: string | URL): number {
    return config.translationOnlyDomains?.length && isSiteInDomainList(input, config.translationOnlyDomains)
        ? 0 : config.display;
}

/**
 * 解析当前页面是否应自动开启智能高亮。
 * 优先级：扩展关闭/站点禁用扩展 > 站点规则（特异性优先、同级关闭优先）> 全局自动高亮。
 */
export function resolveSiteInformationHighlightAutoEnabled(
    input: string | URL,
    config: InformationHighlightSiteConfig,
): boolean {
    if (config.on === false) return false;
    if (isExtensionDisabledOnSite(input, config.disabledExtensionDomains)) return false;
    const resolution = resolveSiteRuleBooleanPair(
        input,
        config.informationHighlightEnabledDomains,
        config.informationHighlightDisabledDomains,
    );
    if (resolution.state === 'disabled') return false;
    if (resolution.state === 'enabled') return true;
    return config.informationHighlight?.enabled === true;
}

/**
 * 解析当前页面的自动翻译生效状态与命中规则依据。
 * 优先级：扩展关闭 > 站点禁用扩展 > 站点自动翻译规则对（always vs never：特异性优先、同级拒绝优先）> 全局自动翻译。
 */
export function resolveSiteAutoTranslateState(
    input: string | URL,
    config: AutoTranslatePageConfig,
): SiteAutoTranslateResolution {
    if (config.on !== true) {
        return {shouldAutoTranslate: false, reason: 'extension-off', matchedPattern: null, matchedRuleType: null, disabledPattern: null};
    }
    const disabledMatch = findBestSiteRuleMatch(input, config.disabledExtensionDomains);
    if (disabledMatch) {
        return {shouldAutoTranslate: false, reason: 'extension-disabled', matchedPattern: null, matchedRuleType: null, disabledPattern: disabledMatch.pattern};
    }
    const pair = resolveSiteRuleBooleanPair(input, config.alwaysTranslateDomains, config.neverAutoTranslateDomains);
    if (pair.state === 'disabled') {
        return {shouldAutoTranslate: false, reason: 'excluded-by-rule', matchedPattern: pair.matchedPattern, matchedRuleType: 'disabled', disabledPattern: null};
    }
    if (pair.state === 'enabled') {
        return {shouldAutoTranslate: true, reason: 'matched-by-rule', matchedPattern: pair.matchedPattern, matchedRuleType: 'enabled', disabledPattern: null};
    }
    // 保留旧的全局自动翻译语义：只要内容脚本能在该页面运行，全局开关就应生效（含 file:// 等无主机页面）。
    if (config.autoTranslate === true) {
        return {shouldAutoTranslate: true, reason: 'global', matchedPattern: null, matchedRuleType: null, disabledPattern: null};
    }
    return {shouldAutoTranslate: false, reason: 'manual', matchedPattern: null, matchedRuleType: null, disabledPattern: null};
}

export function shouldAutoTranslatePage(
    input: string | URL,
    config: AutoTranslatePageConfig,
): boolean {
    return resolveSiteAutoTranslateState(input, config).shouldAutoTranslate;
}

export function shouldAutoTranslateSite(
    input: string | URL,
    config: AutoTranslatePageConfig,
): boolean {
    return shouldAutoTranslatePage(input, config);
}

/** 内容快照同时识别原地编辑和同值新数组，按精确主机与通配后缀双索引实现 O(labels) 最优匹配。 */
function createSitePatternIndex() {
    let entries: unknown[] = [];
    let exact = new Set<string>();
    let wildcards = new Set<string>();
    return {
        update(value: unknown): void {
            const next = Array.isArray(value) ? value : [];
            if (next.length === entries.length) {
                let unchanged = true;
                for (let index = 0; index < next.length; index += 1) {
                    if (next[index] !== entries[index]) {unchanged = false; break;}
                }
                if (unchanged) return;
            }
            entries = next.slice();
            exact = new Set<string>();
            wildcards = new Set<string>();
            for (const pattern of normalizeSiteRulePatterns(next)) {
                if (pattern.startsWith('*.')) wildcards.add(pattern.slice(2));
                else exact.add(pattern);
            }
        },
        isEmpty: () => exact.size === 0 && wildcards.size === 0,
        findBestMatch(hostname: string | null, isIp: boolean): SiteRuleMatch | null {
            if (!hostname || (exact.size === 0 && wildcards.size === 0)) return null;
            if (exact.has(hostname)) {
                return {pattern: hostname, specificity: EXACT_SPECIFICITY_BASE + countLabels(hostname)};
            }
            if (wildcards.size === 0 || isIp) return null;
            if (wildcards.has(hostname)) {
                return {pattern: `*.${hostname}`, specificity: countLabels(hostname)};
            }
            let dot = hostname.indexOf('.');
            while (dot >= 0) {
                const suffix = hostname.slice(dot + 1);
                if (!suffix.includes('.')) break;
                if (wildcards.has(suffix)) {
                    return {pattern: `*.${suffix}`, specificity: countLabels(suffix)};
                }
                dot = hostname.indexOf('.', dot + 1);
            }
            return null;
        },
    };
}

/** 页面持有并在配置通知时 update；路由只查索引，缓存大小不会随访问地址增长。 */
export function createSiteRuleMatcher(initialConfig: AutoTranslatePageConfig & InformationHighlightSiteConfig) {
    const always = createSitePatternIndex();
    const never = createSitePatternIndex();
    const disabled = createSitePatternIndex();
    const highlightEnabled = createSitePatternIndex();
    const highlightDisabled = createSitePatternIndex();
    let enabled = false;
    let automatic = false;
    let highlightGlobal = false;
    let lastInput: string | undefined;
    let lastHostname: string | null = null;
    let lastIsIp = false;
    const resolveTarget = (input: string | URL): {hostname: string | null; isIp: boolean} => {
        const key = input instanceof URL ? input.href : input;
        if (key !== lastInput) {
            lastInput = key;
            const host = normalizeSiteHostname(input);
            if (host) {
                lastHostname = host;
                lastIsIp = resolveHostnameInfo(host).isIp;
            } else {
                lastHostname = null;
                lastIsIp = false;
            }
        }
        return {hostname: lastHostname, isIp: lastIsIp};
    };
    const update = (config: AutoTranslatePageConfig & InformationHighlightSiteConfig): void => {
        enabled = config.on === true;
        automatic = config.autoTranslate === true;
        highlightGlobal = config.informationHighlight?.enabled === true;
        always.update(config.alwaysTranslateDomains);
        never.update(config.neverAutoTranslateDomains);
        disabled.update(config.disabledExtensionDomains);
        highlightEnabled.update(config.informationHighlightEnabledDomains);
        highlightDisabled.update(config.informationHighlightDisabledDomains);
    };
    const matchDisabled = (input: string | URL): SiteRuleMatch | null => {
        if (disabled.isEmpty()) return null;
        const target = resolveTarget(input);
        return disabled.findBestMatch(target.hostname, target.isIp);
    };
    const isExtensionDisabled = (input: string | URL): boolean => matchDisabled(input) !== null;
    const isSiteNeverAutoTranslatedForMatcher = (input: string | URL): boolean => {
        if (never.isEmpty()) return false;
        const target = resolveTarget(input);
        return never.findBestMatch(target.hostname, target.isIp) !== null;
    };
    const resolveAutoTranslate = (input: string | URL): SiteAutoTranslateResolution => {
        if (!enabled) {
            return {shouldAutoTranslate: false, reason: 'extension-off', matchedPattern: null, matchedRuleType: null, disabledPattern: null};
        }
        const disabledMatch = matchDisabled(input);
        if (disabledMatch) {
            return {shouldAutoTranslate: false, reason: 'extension-disabled', matchedPattern: null, matchedRuleType: null, disabledPattern: disabledMatch.pattern};
        }
        if (!always.isEmpty() || !never.isEmpty()) {
            const target = resolveTarget(input);
            const bestEnabled = always.findBestMatch(target.hostname, target.isIp);
            const bestDisabled = never.findBestMatch(target.hostname, target.isIp);
            if (bestDisabled && (!bestEnabled || bestDisabled.specificity >= bestEnabled.specificity)) {
                return {shouldAutoTranslate: false, reason: 'excluded-by-rule', matchedPattern: bestDisabled.pattern, matchedRuleType: 'disabled', disabledPattern: null};
            }
            if (bestEnabled) {
                return {shouldAutoTranslate: true, reason: 'matched-by-rule', matchedPattern: bestEnabled.pattern, matchedRuleType: 'enabled', disabledPattern: null};
            }
        }
        if (automatic) {
            return {shouldAutoTranslate: true, reason: 'global', matchedPattern: null, matchedRuleType: null, disabledPattern: null};
        }
        return {shouldAutoTranslate: false, reason: 'manual', matchedPattern: null, matchedRuleType: null, disabledPattern: null};
    };
    update(initialConfig);
    return {
        update,
        isExtensionDisabled,
        isSiteNeverAutoTranslated: isSiteNeverAutoTranslatedForMatcher,
        resolveAutoTranslate,
        shouldAutoTranslate: (input: string | URL): boolean => resolveAutoTranslate(input).shouldAutoTranslate,
        shouldAutoEnableInformationHighlight: (input: string | URL): boolean => {
            if (!enabled || isExtensionDisabled(input)) return false;
            if (!highlightEnabled.isEmpty() || !highlightDisabled.isEmpty()) {
                const target = resolveTarget(input);
                const bestEnabled = highlightEnabled.findBestMatch(target.hostname, target.isIp);
                const bestDisabled = highlightDisabled.findBestMatch(target.hostname, target.isIp);
                if (bestDisabled && (!bestEnabled || bestDisabled.specificity >= bestEnabled.specificity)) return false;
                if (bestEnabled) return true;
            }
            return highlightGlobal;
        },
    };
}
