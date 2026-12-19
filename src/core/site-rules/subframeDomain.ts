/**
 * @file src/core/site-rules/subframeDomain.ts
 * 文件职责：为内容脚本（顶层网页与受限子 frame）提供不依赖完整 Public Suffix 表（tldts）的轻量站点规则匹配实现。
 * 主要内容：保持与 core/site-rules/domain 完全一致的公开函数签名与精确/通配特异性优先级语义；内容脚本消费的配置列表已由后台使用完整 tldts 规范化为精确主机或 *.子域通配模式，本模块通过点对齐后缀匹配与主机名校验完成零 PSL 表的 O(labels) 判定。
 * 模块边界：仅通过构建插件替换内容脚本入口（content、youtubeEmbed、videoSubtitleFrame、supportedFrame、neteaseMailFrame）中的 domain.ts；后台与扩展设置/弹窗/文档等 UI 页面继续使用完整 tldts 实现。
 */

const SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/iu;
const HTTP_SCHEME_PATTERN = /^https?:/iu;
const HTTP_SCHEME_PREFIX_PATTERN = /^https?:\/\//iu;
const HOST_PORT_PATTERN = /^(?:\[[^\]]+\]|[^/?#:@]+):\d+(?:[/?#]|$)/u;
const DNS_LABEL_PATTERN = /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/u;
const CLEAN_ASCII_HOSTNAME_PATTERN = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/u;
const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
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
        return input.protocol === 'http:' || input.protocol === 'https:' ? input : null;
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

function isIpHostname(hostname: string): boolean {
    if (hostname.startsWith('[') && hostname.endsWith(']')) return true;
    if (!IPV4_PATTERN.test(hostname)) return false;
    return hostname.split('.').every((part) => Number(part) <= 255);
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

function extractNormalizedHostname(input: string | URL): string | null {
    if (typeof input === 'string' && input.length > 0 && input.length <= 253
        && CLEAN_ASCII_HOSTNAME_PATTERN.test(input)) {
        return input;
    }
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) return null;
        const withoutScheme = trimmed.replace(HTTP_SCHEME_PREFIX_PATTERN, '');
        const authority = withoutScheme.split(/[/?#]/u, 1)[0] ?? '';
        if (authority.includes('*')) return null;
    }
    const url = parseSiteUrl(input);
    if (!url) return null;
    const hostname = url.hostname.toLowerCase().replace(/\.+$/u, '');
    if (!hostname || hostname.includes('*')) return null;
    if (isIpHostname(hostname)) return hostname;
    return isValidDnsHostname(hostname) ? hostname : null;
}

/** 后台已通过完整 tldts 将名单规范化；内容脚本侧只提取规范主机名用于精确与点对齐通配匹配。 */
export function getSiteBaseDomain(input: string | URL): string | null {
    return extractNormalizedHostname(input);
}

export function normalizeSiteHostname(input: string | URL): string {
    return extractNormalizedHostname(input) ?? '';
}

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
        const host = extractNormalizedHostname(rest);
        if (!host || !host.includes('.') || isIpHostname(host)) return '';
        return `*.${host}`;
    }

    if (authority.includes('*')) return '';
    return normalizeSiteHostname(trimmed);
}

export function isWildcardSitePattern(pattern: string): boolean {
    if (typeof pattern !== 'string') return false;
    return normalizeSiteRulePattern(pattern).startsWith('*.');
}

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

/** 无 PSL 表的降级迁移实现：多标签非 IP 裸主机转为 `*.host`，已通配与 IP/单标签保持原样。 */
export function migrateLegacySiteDomains(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const patterns: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const normalized = normalizeSiteRulePattern(item);
        if (!normalized) continue;
        const pattern = normalized.startsWith('*.') || isIpHostname(normalized) || !normalized.includes('.')
            ? normalized
            : `*.${normalized}`;
        if (seen.has(pattern)) continue;
        seen.add(pattern);
        patterns.push(pattern);
    }
    return patterns;
}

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

/** 内容脚本侧无 PSL 表时的作用域推导：标准多标签域名回退至末两段作为通配基域（后台/UI 侧由完整 tldts 精确解析）。 */
export function getSiteScopeOptions(input: string | URL): SiteScopeOptions {
    const exact = normalizeSiteHostname(input);
    if (!exact || isIpHostname(exact) || !exact.includes('.')) {
        return {exact, wildcard: null};
    }
    const labels = exact.split('.');
    const base = labels.length >= 2 ? labels.slice(-2).join('.') : exact;
    return {exact, wildcard: `*.${base}`};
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

export function matchSiteRuleSpecificity(hostnameOrUrl: string | URL, pattern: string): number {
    const hostname = normalizeSiteHostname(hostnameOrUrl);
    if (!hostname) return 0;
    const normalizedPattern = normalizeSiteRulePattern(pattern);
    if (!normalizedPattern) return 0;
    return matchNormalizedHostAgainstPattern(hostname, isIpHostname(hostname), normalizedPattern);
}

export function findBestSiteRuleMatch(hostnameOrUrl: string | URL, rules: unknown): SiteRuleMatch | null {
    if (!Array.isArray(rules) || rules.length === 0) return null;
    const hostname = normalizeSiteHostname(hostnameOrUrl);
    if (!hostname) return null;
    const isIp = isIpHostname(hostname);
    let best: SiteRuleMatch | null = null;
    for (const item of rules) {
        if (typeof item !== 'string') continue;
        const normalizedPattern = normalizeSiteRulePattern(item);
        if (!normalizedPattern) continue;
        const specificity = matchNormalizedHostAgainstPattern(hostname, isIp, normalizedPattern);
        if (specificity > 0 && (!best || specificity > best.specificity)) {
            best = {pattern: normalizedPattern, specificity};
        }
    }
    return best;
}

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

export function isAlwaysTranslateSite(input: string | URL, domains: unknown): boolean {
    return isSiteInDomainList(input, domains);
}

export function isSiteNeverAutoTranslated(input: string | URL, domains: unknown): boolean {
    return isSiteInDomainList(input, domains);
}

export function isExtensionDisabledOnSite(input: string | URL, domains: unknown): boolean {
    return isSiteInDomainList(input, domains);
}

export function isFloatingBallDisabledOnSite(input: string | URL, domains: unknown): boolean {
    return isSiteInDomainList(input, domains);
}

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
    if (config.autoTranslate === true) {
        return {shouldAutoTranslate: true, reason: 'global', matchedPattern: null, matchedRuleType: null, disabledPattern: null};
    }
    return {shouldAutoTranslate: false, reason: 'manual', matchedPattern: null, matchedRuleType: null, disabledPattern: null};
}

export function shouldAutoTranslatePage(input: string | URL, config: AutoTranslatePageConfig): boolean {
    return resolveSiteAutoTranslateState(input, config).shouldAutoTranslate;
}

export function shouldAutoTranslateSite(input: string | URL, config: AutoTranslatePageConfig): boolean {
    return shouldAutoTranslatePage(input, config);
}

function createSubframePatternIndex() {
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

export function createSiteRuleMatcher(initialConfig: AutoTranslatePageConfig & InformationHighlightSiteConfig) {
    const always = createSubframePatternIndex();
    const never = createSubframePatternIndex();
    const disabled = createSubframePatternIndex();
    const highlightEnabled = createSubframePatternIndex();
    const highlightDisabled = createSubframePatternIndex();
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
            lastHostname = extractNormalizedHostname(input);
            lastIsIp = lastHostname !== null && isIpHostname(lastHostname);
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
