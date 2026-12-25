/**
 * @file src/core/site-adaptation/session.ts
 * 文件职责：协调当前文档的网站适配配置切换，保证旧翻译会话先失效，再发布新的候选边界。
 * 主要内容：通过规范化配置快照去重存储回声，基于 HostnameSuffixIndex 执行 O(labels) 路由命中检测与按需惰性编译（已知 URL 时仅下发命中当前页面的适配器并在路由命中集变化时重编），并以注入端口清理旧请求和更新核心。
 * 模块边界：这是纯同步状态机，不订阅配置、不读取浏览器或全局 DOM；内容应用负责持有和释放生命周期。
 */
import {createComposedSiteRuleIndex} from './compiler';
import type {HostnameSuffixIndex, IndexedSiteRuleEntry} from './hostIndex';
import {normalizeSiteAdaptationSettings} from './schema';
import type {SiteAdaptationSettings, SiteRulePack} from './types';
import type {TranslationSiteAdapter} from '../translation/types';

export interface SiteAdaptationSession {
    update(value: unknown, url?: URL): boolean;
    routeChanged(url: URL): boolean;
    matchAdapters(url: URL): readonly TranslationSiteAdapter[];
}

function sameJsonValue(left: unknown, right: unknown): boolean {
    if (left === right) return true;
    if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false;
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
        for (let i = 0; i < left.length; i += 1) {
            if (!sameJsonValue(left[i], right[i])) return false;
        }
        return true;
    }
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(rightRecord, key) || !sameJsonValue(leftRecord[key], rightRecord[key])) {
            return false;
        }
    }
    return true;
}

function idsKey(entries: readonly {readonly rule: {readonly id: string}}[]): string {
    if (entries.length === 0) return '';
    let key = entries[0]!.rule.id;
    for (let i = 1; i < entries.length; i += 1) key += `\0${entries[i]!.rule.id}`;
    return key;
}

function createDeferredAdapters(index: HostnameSuffixIndex): TranslationSiteAdapter[] {
    let lastHref = '';
    let lastMatchedOrders: Set<number> | null = null;
    const matchesOrder = (url: URL, order: number): boolean => {
        if (lastHref !== url.href || lastMatchedOrders === null) {
            lastHref = url.href;
            lastMatchedOrders = new Set(index.matchEntries(url).map((entry) => entry.order));
        }
        return lastMatchedOrders.has(order);
    };
    return index.getEntries().map((entry: IndexedSiteRuleEntry): TranslationSiteAdapter => ({
        id: entry.rule.id,
        priority: entry.rule.priority,
        allScopes: entry.rule.allScopes,
        matches: (url) => matchesOrder(url, entry.order),
        decide: (element, context) => index.getOrCompile(entry).decide(element, context),
        shouldStayOriginal: (element, context) => index.getOrCompile(entry).shouldStayOriginal?.(element, context) === true,
        shouldOmitFromTranslation: (element, context) => index.getOrCompile(entry).shouldOmitFromTranslation?.(element, context) === true,
        shouldIgnoreMutation: (element, context) => index.getOrCompile(entry).shouldIgnoreMutation?.(element, context) === true,
        get observedAttributes() { return index.getOrCompile(entry).observedAttributes; },
        get attributeDependencies() { return index.getOrCompile(entry).attributeDependencies; },
        get forceTranslate() { return index.getOrCompile(entry).forceTranslate; },
    }));
}

/** 发布前失效旧会话，避免在途请求穿越更新后的保护区；先提交内部状态并在端口抛错时原子回滚。 */
export function createSiteAdaptationSession(pack: SiteRulePack, ports: {
    invalidate(): void;
    apply(adapters: readonly TranslationSiteAdapter[]): void;
}): SiteAdaptationSession {
    let hasPrevious = false;
    let previousSettings: SiteAdaptationSettings | null = null;
    let ruleIndex: HostnameSuffixIndex | null = null;
    let urlScoped = false;
    let routeHref: string | null = null;
    let matchedRules: string | null = null;
    return {
        update(value, url) {
            const settings = normalizeSiteAdaptationSettings(value);
            if (previousSettings !== null && sameJsonValue(settings, previousSettings)) return false;
            const nextIndex = createComposedSiteRuleIndex(pack, settings);
            const effectiveHref = url?.href ?? routeHref;
            const effectiveUrl = effectiveHref !== null ? new URL(effectiveHref) : null;
            const matchedEntries = effectiveUrl ? nextIndex.matchEntries(effectiveUrl) : null;
            const nextAdapters = matchedEntries
                ? nextIndex.compileMatchedEntries(matchedEntries)
                : createDeferredAdapters(nextIndex);
            const prevHasPrevious = hasPrevious;
            const prevSettings = previousSettings;
            const prevRuleIndex = ruleIndex;
            const prevUrlScoped = urlScoped;
            const prevRouteHref = routeHref;
            const prevMatchedRules = matchedRules;
            ruleIndex = nextIndex;
            urlScoped = effectiveUrl !== null;
            // 配置回调可能先于同一批次的路由事件。一次失效后同步最新 URL，
            // 后续路由事件不得再次恢复，也不能保留旧 URL 的匹配身份。
            routeHref = effectiveHref;
            if (matchedEntries !== null) {
                matchedRules = idsKey(matchedEntries);
            }
            previousSettings = settings;
            hasPrevious = true;
            try {
                if (prevHasPrevious) ports.invalidate();
                ports.apply(nextAdapters);
            } catch (error) {
                hasPrevious = prevHasPrevious;
                previousSettings = prevSettings;
                ruleIndex = prevRuleIndex;
                urlScoped = prevUrlScoped;
                routeHref = prevRouteHref;
                matchedRules = prevMatchedRules;
                throw error;
            }
            return true;
        },
        routeChanged(url) {
            const entries = ruleIndex ? ruleIndex.matchEntries(url) : [];
            const nextRules = idsKey(entries);
            const changed = matchedRules !== null && matchedRules !== nextRules;
            const prevRouteHref = routeHref;
            const prevMatchedRules = matchedRules;
            routeHref = url.href;
            matchedRules = nextRules;
            if (changed) {
                try {
                    ports.invalidate();
                    if (urlScoped && ruleIndex) {
                        ports.apply(ruleIndex.compileMatchedEntries(entries));
                    }
                } catch (error) {
                    routeHref = prevRouteHref;
                    matchedRules = prevMatchedRules;
                    throw error;
                }
            }
            return changed;
        },
        matchAdapters(url) {
            return ruleIndex ? ruleIndex.matchAdapters(url) : [];
        },
    };
}
