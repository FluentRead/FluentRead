/**
 * @file src/core/site-adaptation/customPatchRule.ts
 * 文件职责：把「纳入/排除某元素」这类选择器增删意图写入站点适配设置的个人自定义规则，使其以 `+`/`-` 差分补丁叠加在命中当前页面的内置规则之上。
 * 主要内容：定位命中当前 URL 的内置规则作为继承目标（没有时按主机名新建个人规则），把选择器补丁规整并并入同标识的已有个人规则（整体替换型列表就地更新，补丁型列表按最终动作合并），保存前整包通过严格 Schema 校验，避免一条坏规则使全部个人规则被丢弃。
 * 模块边界：纯数据转换，不读写存储、不访问 DOM，也不编译适配器；补丁在 compiler 编译路径中由 ruleOverride 解析，持久化与界面由调用方负责。
 */

import {matchSiteRulesForUrl} from './compiler';
import {parseSiteRulePack} from './schema';
import {composeSelectorPatches, hasSelectorPatch, mergeContentRules, mergeSelectorList} from './selectorPatch';
import type {SiteAdaptationSettings, SiteContentRule, SiteRule, SiteRulePack} from './types';

export const SITE_SELECTOR_PATCH_FIELDS = ['content', 'protect', 'exclude', 'watchIgnore', 'forceTranslate', 'omit'] as const;

export type SiteSelectorPatchField = typeof SITE_SELECTOR_PATCH_FIELDS[number];

/** 各字段的 `+ 选择器` / `- 选择器` 条目；content 对应要纳入翻译的正文目标。 */
export type SiteSelectorPatch = Partial<Record<SiteSelectorPatchField, readonly string[]>>;

const LIST_FIELDS = SITE_SELECTOR_PATCH_FIELDS.filter((field): field is Exclude<SiteSelectorPatchField, 'content'> => field !== 'content');
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

export function normalizeSiteHostname(hostname: string): string {
    return hostname.toLowerCase().replace(/\.$/u, '');
}

export function isValidSiteHostname(hostname: string): boolean {
    return HOST_PATTERN.test(hostname);
}

/** 把补丁各字段规整为显式前缀条目，丢弃非法追加项与空字段。 */
export function normalizeSelectorPatch(patch: SiteSelectorPatch): SiteSelectorPatch {
    const result: Partial<Record<SiteSelectorPatchField, string[]>> = {};
    for (const field of SITE_SELECTOR_PATCH_FIELDS) {
        const entries = composeSelectorPatches(patch[field] ?? []);
        if (entries.length > 0) result[field] = entries;
    }
    return result;
}

function composeList(existing: readonly string[] | undefined, incoming: readonly string[]): string[] {
    // 整体替换型列表直接应用补丁，避免混入前缀后把「替换」语义悄悄改成「继承」。
    if (existing?.length && !hasSelectorPatch(existing)) return mergeSelectorList(existing, incoming);
    return composeSelectorPatches(existing ?? [], incoming);
}

function composeContent(existing: readonly SiteContentRule[] | undefined, incoming: readonly string[]): SiteContentRule[] {
    const items = existing ?? [];
    if (items.length > 0 && !items.some((item) => hasSelectorPatch(item.css))) return mergeContentRules(items, [{css: [...incoming]}]);
    const target = items.findIndex((item) => hasSelectorPatch(item.css) && Object.keys(item).length === 1);
    if (target < 0) return [...items, {css: [...incoming]}];
    return items.map((item, index) => index === target ? {css: composeSelectorPatches(item.css, incoming)} : item);
}

/**
 * 把选择器补丁并入个人自定义规则：优先继承命中当前 URL 的内置规则（同标识即差分覆盖），
 * 没有内置规则时按当前主机名创建个人规则。补丁为空、主机名无法表示为规则或结果无法通过 Schema 时原样返回设置。
 */
export function upsertSelectorPatchRule(
    settings: SiteAdaptationSettings,
    builtinPack: SiteRulePack,
    url: URL,
    patch: SiteSelectorPatch,
): SiteAdaptationSettings {
    const normalized = normalizeSelectorPatch(patch);
    if (Object.keys(normalized).length === 0) return settings;
    const base = matchSiteRulesForUrl(builtinPack, url)[0];
    const hostname = normalizeSiteHostname(url.hostname);
    if (!base && !isValidSiteHostname(hostname)) return settings;

    const id = base?.id ?? `user-patch-${hostname}`.slice(0, 96);
    const existing = settings.custom.rules.find((rule) => rule.id === id);
    const rule: SiteRule = existing
        ? JSON.parse(JSON.stringify(existing)) as SiteRule
        : {
            id,
            name: base?.name ?? hostname,
            match: base ? JSON.parse(JSON.stringify(base.match)) as SiteRule['match'] : {hosts: [hostname]},
        };
    for (const field of LIST_FIELDS) {
        const incoming = normalized[field];
        if (incoming) rule[field] = composeList(rule[field], incoming);
    }
    if (normalized.content) rule.content = composeContent(rule.content, normalized.content);

    const rules = existing
        ? settings.custom.rules.map((candidate) => candidate === existing ? rule : candidate)
        : [...settings.custom.rules, rule];
    const parsed = parseSiteRulePack({...settings.custom, rules});
    return parsed.ok ? {...settings, custom: parsed.pack} : settings;
}
