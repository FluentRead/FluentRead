/**
 * @file src/core/site-rules/siteOverrides.ts
 * 文件职责：定义按站点或路径前缀生效的翻译偏好覆盖，并以确定性的最具体优先规则解析当前页面应使用的目标语言、翻译服务、显示模式、自动翻译与选择器补丁。
 * 主要内容：规范化并限容存储载荷与匹配模式（精确主机 > 通配子域 > 可注册域名，同级按最长路径前缀），按从宽到窄逐层叠加命中的覆盖（标量取最具体值、选择器补丁按序拼接），把与全局默认相同的字段压缩回继承状态并在为空时移除条目，并把命中覆盖中的选择器补丁并入站点适配设置的个人规则。
 * 模块边界：纯函数且不可变更新，不读写 browser.storage、不访问 DOM、不改动全局配置模型；持久化由 features/site-rules 的存储适配器完成，覆盖值的实际应用由调用方消费解析结果。
 */

import {
    isValidSiteHostname,
    normalizeSiteHostname,
    normalizeSelectorPatch,
    SITE_SELECTOR_PATCH_FIELDS,
    upsertSelectorPatchRule,
    type SiteSelectorPatch,
} from '@/src/core/site-adaptation/customPatchRule';
import {composeSelectorPatches} from '@/src/core/site-adaptation/selectorPatch';
import type {SiteAdaptationSettings, SiteRulePack} from '@/src/core/site-adaptation/types';
import {getSiteBaseDomain} from './domain';

export type SiteDisplayMode = 'bilingual' | 'single';
export type SiteAutoTranslate = 'always' | 'never' | 'inherit';

export interface SiteOverride {
    targetLanguage?: string;
    service?: string;
    displayMode?: SiteDisplayMode;
    /** 仅记录 `always`/`never`；`inherit` 等价于不覆盖，不会被保存。 */
    autoTranslate?: Exclude<SiteAutoTranslate, 'inherit'>;
    selectorPatch?: SiteSelectorPatch;
}

/** 编辑界面传入的覆盖：自动翻译可显式选择 `inherit`，保存时回到继承状态。 */
export type SiteOverrideInput = Omit<SiteOverride, 'autoTranslate'> & {autoTranslate?: SiteAutoTranslate};

/** 以规范化匹配模式（如 `example.com`、`*.example.com/docs`）为键。 */
export type SiteOverrideStore = Record<string, SiteOverride>;

export type SiteOverrideDefaults = Pick<SiteOverride, 'targetLanguage' | 'service' | 'displayMode'> & {
    autoTranslate?: SiteAutoTranslate;
};

export interface ResolvedSiteOverride {
    override: SiteOverride;
    /** 命中的模式，按从宽到窄排序，最后一项最具体。 */
    patterns: string[];
}

export const SITE_OVERRIDE_LIMITS = Object.freeze({entries: 500, valueLength: 64, patchEntries: 128, patchLength: 1024});

const DISPLAY_MODES: readonly string[] = ['bilingual', 'single'];
const HOST_TIER = {registrableDomain: 1, wildcard: 2, exact: 3} as const;

export interface ParsedPattern {
    readonly key: string;
    readonly host: string;
    readonly wildcard: boolean;
    readonly pathPrefix: string;
}

/** 解析并规范化匹配模式；协议、端口、查询、片段或非法主机名返回 null。路径前缀去掉末尾斜杠，根路径视为无前缀。 */
export function parseSiteOverridePattern(pattern: unknown): ParsedPattern | null {
    if (typeof pattern !== 'string') return null;
    const text = pattern.trim().toLowerCase();
    const slash = text.indexOf('/');
    const hostPart = slash < 0 ? text : text.slice(0, slash);
    const pathPart = slash < 0 ? '' : text.slice(slash);
    const wildcard = hostPart.startsWith('*.');
    const host = normalizeSiteHostname(wildcard ? hostPart.slice(2) : hostPart);
    if (!isValidSiteHostname(host) || /[?#\\*]/u.test(pathPart) || /[\u0000-\u0020\u007f]/u.test(pathPart)) return null;
    const pathPrefix = pathPart.replace(/\/+$/u, '');
    return {key: `${wildcard ? '*.' : ''}${host}${pathPrefix}`, host, wildcard, pathPrefix};
}

function matchTier(parsed: ParsedPattern, hostname: string): number {
    if (parsed.wildcard) return hostname === parsed.host || hostname.endsWith(`.${parsed.host}`) ? HOST_TIER.wildcard : 0;
    if (hostname === parsed.host) return HOST_TIER.exact;
    return hostname.endsWith(`.${parsed.host}`) && getSiteBaseDomain(parsed.host) === parsed.host ? HOST_TIER.registrableDomain : 0;
}

function matchesPathPrefix(pathname: string, prefix: string): boolean {
    return prefix === '' || pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function readLabel(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed !== '' && trimmed.length <= SITE_OVERRIDE_LIMITS.valueLength ? trimmed : undefined;
}

function isEmptyOverride(override: SiteOverride): boolean {
    return Object.keys(override).length === 0;
}

/** 丢弃未知字段、非法取值与超限条目，保证存储载荷不能把任意数据带入解析结果。 */
function normalizeOverride(value: unknown): SiteOverride {
    const source = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
    const result: SiteOverride = {};
    const targetLanguage = readLabel(source.targetLanguage);
    if (targetLanguage) result.targetLanguage = targetLanguage;
    const service = readLabel(source.service);
    if (service) result.service = service;
    if (typeof source.displayMode === 'string' && DISPLAY_MODES.includes(source.displayMode)) result.displayMode = source.displayMode as SiteDisplayMode;
    if (source.autoTranslate === 'always' || source.autoTranslate === 'never') result.autoTranslate = source.autoTranslate;
    if (typeof source.selectorPatch === 'object' && source.selectorPatch !== null) {
        const patch: Record<string, unknown> = {};
        for (const field of SITE_SELECTOR_PATCH_FIELDS) {
            const entries = (source.selectorPatch as Record<string, unknown>)[field];
            if (Array.isArray(entries)) {
                patch[field] = entries
                    .filter((entry): entry is string => typeof entry === 'string' && entry.length <= SITE_OVERRIDE_LIMITS.patchLength)
                    .slice(0, SITE_OVERRIDE_LIMITS.patchEntries);
            }
        }
        const selectorPatch = normalizeSelectorPatch(patch as SiteSelectorPatch);
        if (Object.keys(selectorPatch).length > 0) result.selectorPatch = selectorPatch;
    }
    return result;
}

/** 规范化持久化载荷：非法模式与空覆盖被丢弃，同一规范模式只保留首个，条目数限容。 */
export function normalizeSiteOverrideStore(value: unknown): SiteOverrideStore {
    const store: SiteOverrideStore = {};
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return store;
    let count = 0;
    for (const [pattern, raw] of Object.entries(value)) {
        const parsed = parseSiteOverridePattern(pattern);
        if (!parsed || Object.hasOwn(store, parsed.key) || count >= SITE_OVERRIDE_LIMITS.entries) continue;
        const override = normalizeOverride(raw);
        if (!isEmptyOverride(override)) {
            store[parsed.key] = override;
            count += 1;
        }
    }
    return store;
}

/** 返回命中 URL 的全部覆盖及其叠加结果；非 http(s) 页面或无命中时返回 null。 */
export function resolveSiteOverride(store: SiteOverrideStore, input: string | URL): ResolvedSiteOverride | null {
    let url: URL;
    try {
        url = new URL(input);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const hostname = normalizeSiteHostname(url.hostname);
    const matched: Array<{key: string; tier: number; length: number}> = [];
    for (const key of Object.keys(store)) {
        const parsed = parseSiteOverridePattern(key);
        if (!parsed || !matchesPathPrefix(url.pathname, parsed.pathPrefix)) continue;
        const tier = matchTier(parsed, hostname);
        if (tier > 0) matched.push({key, tier, length: parsed.pathPrefix.length});
    }
    if (matched.length === 0) return null;
    // 最具体的排在最后：主机层级优先，同层级按路径前缀长度，最后按模式文本保证确定性。
    matched.sort((left, right) => left.tier - right.tier || left.length - right.length || (left.key < right.key ? -1 : 1));
    const override: SiteOverride = {};
    const patchLists: Partial<Record<keyof SiteSelectorPatch, string[][]>> = {};
    for (const {key} of matched) {
        const {selectorPatch, ...scalars} = store[key]!;
        Object.assign(override, scalars);
        for (const [field, entries] of Object.entries(selectorPatch ?? {})) {
            (patchLists[field as keyof SiteSelectorPatch] ??= []).push([...entries]);
        }
    }
    const patch: Partial<Record<keyof SiteSelectorPatch, string[]>> = {};
    for (const [field, lists] of Object.entries(patchLists)) patch[field as keyof SiteSelectorPatch] = composeSelectorPatches(...lists);
    if (Object.keys(patch).length > 0) override.selectorPatch = patch;
    return {override, patterns: matched.map((item) => item.key)};
}

/**
 * 压缩覆盖：与全局默认相同的字段、`inherit` 自动翻译和空补丁都回到继承状态；
 * 全部字段回到继承时返回 null，调用方应删除该条目。
 */
export function compressSiteOverride(override: SiteOverrideInput, defaults: SiteOverrideDefaults = {}): SiteOverride | null {
    const normalized = normalizeOverride(override);
    const result: SiteOverride = {};
    if (normalized.targetLanguage && normalized.targetLanguage !== defaults.targetLanguage) result.targetLanguage = normalized.targetLanguage;
    if (normalized.service && normalized.service !== defaults.service) result.service = normalized.service;
    if (normalized.displayMode && normalized.displayMode !== defaults.displayMode) result.displayMode = normalized.displayMode;
    if (normalized.autoTranslate && normalized.autoTranslate !== defaults.autoTranslate) result.autoTranslate = normalized.autoTranslate;
    if (normalized.selectorPatch) result.selectorPatch = normalized.selectorPatch;
    return isEmptyOverride(result) ? null : result;
}

/** 不可变地写入某模式的覆盖；压缩后为空则移除条目，模式非法或超出容量时原样返回。 */
export function setSiteOverride(
    store: SiteOverrideStore,
    pattern: string,
    override: SiteOverrideInput,
    defaults: SiteOverrideDefaults = {},
): SiteOverrideStore {
    const parsed = parseSiteOverridePattern(pattern);
    if (!parsed) return store;
    const {[parsed.key]: _removed, ...rest} = store;
    const compressed = compressSiteOverride(override, defaults);
    if (!compressed) return rest;
    if (!Object.hasOwn(store, parsed.key) && Object.keys(store).length >= SITE_OVERRIDE_LIMITS.entries) return store;
    return {...rest, [parsed.key]: compressed};
}

/** 把命中页面的覆盖选择器补丁并入站点适配设置；没有补丁时返回原设置，可直接交给适配器编译路径。 */
export function applySiteOverrideSelectorPatch(
    settings: SiteAdaptationSettings,
    builtinPack: SiteRulePack,
    store: SiteOverrideStore,
    url: URL,
): SiteAdaptationSettings {
    const patch = resolveSiteOverride(store, url)?.override.selectorPatch;
    return patch ? upsertSelectorPatchRule(settings, builtinPack, url, patch) : settings;
}
