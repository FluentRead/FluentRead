/**
 * @file src/core/site-rules/domain.ts
 *
 * 文件职责：实现站点规则所需的域名规范化、eTLD+1 匹配和自动翻译决策，统一处理 URL、主机名与配置列表。
 * 主要内容：基于 tldts 解析基础域并用有界缓存复用重复主机名解析，清洗网站名单并计算自动翻译及网站仅译文偏好；页面私有 matcher 按名单内容变化重建索引，复用最近地址的基础域，避免每次路由重新解析整份名单，同时保留原纯函数和非法输入边界。
 * 模块边界：本文件属于 core 领域层，只定义规则、类型与纯转换；不直接读写浏览器存储、不发起网络请求、不挂载 Vue/WXT 入口，持久化、协议调用和界面编排分别由 services、providers 与 features 承担。
 */

import { getDomain, parse } from 'tldts';

const DOMAIN_PARSE_OPTIONS = {
    allowPrivateDomains: true,
    extractHostname: false,
} as const;

const BASE_DOMAIN_CACHE_MAX = 256;
const baseDomainCache = new Map<string, string | null>();

const SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/iu;
const HTTP_SCHEME_PATTERN = /^https?:/iu;
const HOST_PORT_PATTERN = /^(?:\[[^\]]+\]|[^/?#:@]+):\d+(?:[/?#]|$)/u;
const DNS_LABEL_PATTERN = /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/u;
// 已规范化的小写 ASCII 裸域名（末段为纯字母 TLD/主机名，排除 IPv4 数值/八进制/十六进制变形）可直接走缓存，跳过 new URL() 构造。
const PLAIN_LOWER_DNS_HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z]{2,63}$/u;

export interface AutoTranslatePageConfig {
    on: boolean;
    autoTranslate: boolean;
    alwaysTranslateDomains: readonly string[];
    disabledExtensionDomains?: readonly string[];
}

export interface InformationHighlightSiteConfig {
    on?: boolean;
    informationHighlight?: {enabled?: boolean};
    disabledExtensionDomains?: readonly string[];
    informationHighlightEnabledDomains?: readonly string[];
    informationHighlightDisabledDomains?: readonly string[];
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
        const url = new URL(candidate);
        return url;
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

function resolveBaseDomainFromHostname(hostname: string): string | null {
    const cached = baseDomainCache.get(hostname);
    if (cached !== undefined) {
        baseDomainCache.delete(hostname);
        baseDomainCache.set(hostname, cached);
        return cached;
    }

    let result: string | null = null;
    const registrableDomain = getDomain(hostname, DOMAIN_PARSE_OPTIONS);
    if (registrableDomain && isValidDnsHostname(hostname)) {
        result = registrableDomain.toLowerCase();
    } else {
        const parsed = parse(hostname, DOMAIN_PARSE_OPTIONS);
        if (parsed.isIp) {
            result = hostname;
        } else if (!hostname.includes('.')
            && parsed.isIcann !== true
            && parsed.isPrivate !== true
            && isValidDnsHostname(hostname)) {
            result = hostname;
        }
    }

    if (baseDomainCache.size >= BASE_DOMAIN_CACHE_MAX) {
        baseDomainCache.delete(baseDomainCache.keys().next().value!);
    }
    baseDomainCache.set(hostname, result);
    // 纯 public suffix（例如 com、co.uk、github.io）和非法主机名不能成为规则。
    return result;
}

/**
 * 将网页 URL 或裸域名归一化为可注册域名（eTLD+1）。
 * localhost、单标签主机和 IP 没有可注册域名，保留精确 hostname。
 */
export function getSiteBaseDomain(input: string | URL): string | null {
    if (typeof input === 'string' && input.length > 0 && input.length <= 253 && PLAIN_LOWER_DNS_HOST_PATTERN.test(input)) {
        return resolveBaseDomainFromHostname(input);
    }
    const url = parseSiteUrl(input);
    if (!url) return null;

    const hostname = normalizeHostname(url);
    if (!hostname) return null;

    return resolveBaseDomainFromHostname(hostname);
}

/** 将存储或导入值转换为稳定、有序且去重的可注册域名列表。 */
export function normalizeSiteDomains(value: unknown): string[] {
    if (!Array.isArray(value)) return [];

    const domains: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const domain = getSiteBaseDomain(item);
        if (!domain || seen.has(domain)) continue;
        seen.add(domain);
        domains.push(domain);
    }
    return domains;
}

export function normalizeAlwaysTranslateDomains(value: unknown): string[] {
    return normalizeSiteDomains(value);
}

export function normalizeDisabledExtensionDomains(value: unknown): string[] {
    return normalizeSiteDomains(value);
}

export function normalizeFloatingBallDisabledDomains(value: unknown): string[] {
    return normalizeSiteDomains(value);
}

/** 在域名列表中查找与当前页面匹配的可注册域名，与 subframeDomain 保持 1:1 导出契约。 */
export function findMatchingSiteDomain(input: string | URL, domains: unknown): string | null {
    if (!Array.isArray(domains) || domains.length === 0) return null;
    const currentDomain = getSiteBaseDomain(input);
    if (!currentDomain) return null;
    // 匹配只需要存在性；命中后不再解析其余条目，也不建立无用途的去重名单。
    for (const item of domains) {
        if (typeof item === 'string' && getSiteBaseDomain(item) === currentDomain) return currentDomain;
    }
    return null;
}

function isSiteInDomainList(input: string | URL, domains: unknown): boolean {
    return findMatchingSiteDomain(input, domains) !== null;
}

export function isAlwaysTranslateSite(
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

/** 可见同源 iframe 默认跟随全文翻译；命中站点禁用名单或关闭名单时跳过。 */
export function isSameOriginIframeDisabledOnSite(
    input: string | URL,
    domains: unknown,
): boolean {
    return isSiteInDomainList(input, domains);
}

/** 解析网站译文显示偏好所需的全局模式与仅译文名单。 */
export interface SiteTranslationDisplayConfig {
    display: number;
    translationOnlyDomains?: readonly string[];
}

/** 网站仅译文优先于全局显示偏好；空名单不解析网址，且不改写持久配置。 */
export function resolveSiteTranslationDisplay(config: SiteTranslationDisplayConfig, input: string | URL): number {
    return config.translationOnlyDomains?.length && isSiteInDomainList(input, config.translationOnlyDomains)
        ? 0 : config.display;
}

/**
 * 解析当前页面是否应自动开启智能高亮。
 * 优先级：扩展关闭/站点禁用扩展 > 站点自动关闭高亮 > 站点自动开启高亮 > 全局自动高亮。
 */
export function resolveSiteInformationHighlightAutoEnabled(
    input: string | URL,
    config: InformationHighlightSiteConfig,
): boolean {
    if (config.on === false) return false;
    if (isExtensionDisabledOnSite(input, config.disabledExtensionDomains)) return false;
    if (isSiteInDomainList(input, config.informationHighlightDisabledDomains)) return false;
    if (isSiteInDomainList(input, config.informationHighlightEnabledDomains)) return true;
    return config.informationHighlight?.enabled === true;
}

export function shouldAutoTranslatePage(
    input: string | URL,
    config: AutoTranslatePageConfig,
): boolean {
    if (config.on !== true) return false;
    if (isExtensionDisabledOnSite(input, config.disabledExtensionDomains)) return false;
    // 保留旧的全局自动翻译语义：只要内容脚本能在该页面运行，全局开关
    // 就应生效。HTTP(S) 与可注册域名限制只属于新增的网站名单。
    if (config.autoTranslate === true) return true;
    return isAlwaysTranslateSite(input, config.alwaysTranslateDomains);
}

/** 内容快照同时识别原地编辑和同值新数组，不依赖可变数组的引用作为缓存版本。 */
function createSiteDomainIndex() {
    let entries: unknown[] = [];
    let domains = new Set<string>();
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
            domains = new Set(normalizeSiteDomains(next));
        },
        isEmpty: () => domains.size === 0,
        has: (domain: string | null) => domain !== null && domains.has(domain),
    };
}

/** 页面持有并在配置通知时 update；路由只查索引，缓存大小不会随访问地址增长。 */
export function createSiteRuleMatcher(initialConfig: AutoTranslatePageConfig & InformationHighlightSiteConfig) {
    const always = createSiteDomainIndex(), disabled = createSiteDomainIndex();
    const highlightEnabled = createSiteDomainIndex(), highlightDisabled = createSiteDomainIndex();
    let enabled = false, automatic = false, highlightGlobal = false;
    let lastInput: string | undefined, lastDomain: string | null = null;
    const domain = (input: string | URL): string | null => {
        const key = input instanceof URL ? input.href : input;
        if (key !== lastInput) {lastInput = key; lastDomain = getSiteBaseDomain(input);}
        return lastDomain;
    };
    const update = (config: AutoTranslatePageConfig & InformationHighlightSiteConfig): void => {
        enabled = config.on === true;
        automatic = config.autoTranslate === true;
        highlightGlobal = config.informationHighlight?.enabled === true;
        always.update(config.alwaysTranslateDomains);
        disabled.update(config.disabledExtensionDomains);
        highlightEnabled.update(config.informationHighlightEnabledDomains);
        highlightDisabled.update(config.informationHighlightDisabledDomains);
    };
    const isExtensionDisabled = (input: string | URL): boolean => !disabled.isEmpty() && disabled.has(domain(input));
    update(initialConfig);
    return {
        update,
        isExtensionDisabled,
        shouldAutoTranslate: (input: string | URL): boolean => enabled && !isExtensionDisabled(input)
            && (automatic || (!always.isEmpty() && always.has(domain(input)))),
        shouldAutoEnableInformationHighlight: (input: string | URL): boolean => {
            if (!enabled || isExtensionDisabled(input)) return false;
            if (!highlightDisabled.isEmpty() && highlightDisabled.has(domain(input))) return false;
            if (!highlightEnabled.isEmpty() && highlightEnabled.has(domain(input))) return true;
            return highlightGlobal;
        },
    };
}
