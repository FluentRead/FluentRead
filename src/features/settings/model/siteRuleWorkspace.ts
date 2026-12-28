/**
 * @file src/features/settings/model/siteRuleWorkspace.ts
 * 文件职责：为网站规则工作区提供纯视图模型推导，统一目录单次聚合统计、预索引跨源搜索、分页切片、域名标签折叠与网站偏好筛选。
 * 主要内容：导出规则模式解析、目录单趟计数与检索索引、自动跨源搜索筛选（自定义置顶）、安全分页器、主域名摘要以及网站偏好单趟统计和过滤等无副作用函数。
 * 模块边界：本模块属于 settings 视图模型纯函数层，不依赖 Vue 响应式、DOM、浏览器存储或网络请求；所有规则校验与持久化仍由 siteAdaptationEditor 与 sitePreferences 负责。
 */

import type {SiteRuleCatalogItem} from './siteAdaptationEditor';
import type {SitePreferenceRow} from './sitePreferences';

export type SiteRuleFilterId = 'custom' | 'builtin' | 'disabled' | 'all';
export type SitePreferenceFilterId = 'all' | 'always' | 'disabled' | 'hidden' | 'single' | 'iframe-disabled' | 'highlight-on' | 'highlight-off';

export interface IndexedSiteRuleCatalogItem extends SiteRuleCatalogItem {
    mode: 'augment' | 'focus';
    searchText: string;
    hostSummary: SiteRuleHostSummary;
}

export interface SiteRuleCatalogSummary {
    all: number;
    custom: number;
    builtin: number;
    disabled: number;
}

export interface SiteRuleHostSummary {
    visible: string[];
    overflowCount: number;
    overflowText: string;
}

export interface PaginatedSlice<T> {
    items: T[];
    page: number;
    totalPages: number;
    total: number;
    start: number;
    end: number;
}

export interface SitePreferenceSummary {
    all: number;
    always: number;
    disabled: number;
    hidden: number;
    single: number;
    iframeDisabled: number;
    highlightOn: number;
    highlightOff: number;
}

/** 解析目录规则的有效识别模式，保留模板继承语义。 */
export function resolveCatalogRuleMode(item: SiteRuleCatalogItem): 'augment' | 'focus' {
    const mode = item.rule.mode ?? item.pack.profiles?.[item.rule.profile ?? '']?.mode;
    return mode === 'focus' ? 'focus' : 'augment';
}

/** 为 200+ 规则一次性预生成小写检索文本、模式与域名摘要，避免每次输入或渲染重复计算。 */
export function indexSiteRuleCatalog(items: readonly SiteRuleCatalogItem[]): IndexedSiteRuleCatalogItem[] {
    return items.map((item) => ({
        ...item,
        mode: resolveCatalogRuleMode(item),
        searchText: [item.rule.id, item.rule.name, ...item.rule.match.hosts].join('\u0000').toLocaleLowerCase(),
        hostSummary: summarizeRuleHosts(item.rule.match.hosts, 2),
    }));
}

/** 单趟统计目录各分组数量，避免在模板或 computed 中多次遍历全量目录。 */
export function summarizeSiteRuleCatalog(items: readonly SiteRuleCatalogItem[]): SiteRuleCatalogSummary {
    let custom = 0;
    let builtin = 0;
    let disabled = 0;
    for (const item of items) {
        if (item.source === 'custom') custom += 1;
        else builtin += 1;
        if (!item.enabled) disabled += 1;
    }
    return {all: items.length, custom, builtin, disabled};
}

/**
 * 过滤并排序目录规则：
 * - 搜索词非空时自动跨自定义与内置全部规则检索，用户无需先切标签即可找到任意内置站点；
 * - 无搜索词时按当前分组过滤；
 * - 自定义规则在跨源检索和“全部”视图中置顶，避免被 200+ 内置规则淹没。
 */
export function filterSiteRuleCatalog(
    items: readonly IndexedSiteRuleCatalogItem[],
    filter: SiteRuleFilterId,
    query: string,
): IndexedSiteRuleCatalogItem[] {
    const term = query.trim().toLocaleLowerCase();
    const matched: IndexedSiteRuleCatalogItem[] = [];
    for (const item of items) {
        if (term) {
            if (!item.searchText.includes(term)) continue;
        } else if (filter === 'disabled') {
            if (item.enabled) continue;
        } else if (filter !== 'all' && item.source !== filter) {
            continue;
        }
        matched.push(item);
    }
    if (term || filter === 'all' || filter === 'disabled') {
        matched.sort((left, right) => Number(right.source === 'custom') - Number(left.source === 'custom'));
    }
    return matched;
}

/** 计算稳定分页切片并自动钳制越界页码。 */
export function paginateItems<T>(items: readonly T[], requestedPage: number, pageSize: number): PaginatedSlice<T> {
    const safeSize = Math.max(1, Math.floor(pageSize));
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / safeSize));
    const page = Math.min(totalPages, Math.max(1, Math.floor(requestedPage)));
    const startIndex = (page - 1) * safeSize;
    const slice = items.slice(startIndex, startIndex + safeSize);
    return {
        items: slice,
        page,
        totalPages,
        total,
        start: total === 0 ? 0 : startIndex + 1,
        end: startIndex + slice.length,
    };
}

/** 折叠过长域名列表为紧凑标签 + 溢出提示，防止列表行被多域名撑高。 */
export function summarizeRuleHosts(hosts: readonly string[], maxVisible = 2): SiteRuleHostSummary {
    const limit = Math.max(1, maxVisible);
    const visible = hosts.slice(0, limit);
    const overflow = hosts.slice(limit);
    return {
        visible,
        overflowCount: overflow.length,
        overflowText: overflow.join(', '),
    };
}

/** 单趟统计网站偏好各维度的生效网站数量。 */
export function summarizeSitePreferences(rows: readonly SitePreferenceRow[]): SitePreferenceSummary {
    let always = 0;
    let disabled = 0;
    let hidden = 0;
    let single = 0;
    let iframeDisabled = 0;
    let highlightOn = 0;
    let highlightOff = 0;
    for (const row of rows) {
        if (row.alwaysTranslate) always += 1;
        if (row.extensionDisabled) disabled += 1;
        if (row.floatingBallHidden) hidden += 1;
        if (row.translationOnly) single += 1;
        if (row.sameOriginIframeDisabled) iframeDisabled += 1;
        if (row.informationHighlight === 'enabled') highlightOn += 1;
        if (row.informationHighlight === 'disabled') highlightOff += 1;
    }
    return {all: rows.length, always, disabled, hidden, single, iframeDisabled, highlightOn, highlightOff};
}

/** 按关键词与偏好维度筛选网站偏好列表。 */
export function filterSitePreferences(
    rows: readonly SitePreferenceRow[],
    query: string,
    filter: SitePreferenceFilterId,
): SitePreferenceRow[] {
    const term = query.trim().toLowerCase();
    return rows.filter((row) => {
        if (term && !row.domain.includes(term)) return false;
        if (filter === 'always') return row.alwaysTranslate;
        if (filter === 'disabled') return row.extensionDisabled;
        if (filter === 'hidden') return row.floatingBallHidden;
        if (filter === 'single') return row.translationOnly;
        if (filter === 'iframe-disabled') return row.sameOriginIframeDisabled === true;
        if (filter === 'highlight-on') return row.informationHighlight === 'enabled';
        if (filter === 'highlight-off') return row.informationHighlight === 'disabled';
        return true;
    });
}
