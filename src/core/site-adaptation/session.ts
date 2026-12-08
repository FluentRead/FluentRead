/**
 * @file src/core/site-adaptation/session.ts
 * 文件职责：协调当前文档的网站适配配置切换，保证旧翻译会话先失效，再发布新的候选边界。
 * 主要内容：通过规范化配置快照去重存储回声，基于 HostnameSuffixIndex 执行 O(labels) 路由命中检测与按需惰性编译（已知 URL 时仅下发命中当前页面的适配器并在路由命中集变化时重编），并以注入端口清理旧请求和更新核心。
 * 模块边界：这是纯同步状态机，不订阅配置、不读取浏览器或全局 DOM；内容应用负责持有和释放生命周期。
 */
import {createComposedSiteRuleIndex} from './compiler';
import {HostnameSuffixIndex} from './hostIndex';
import {normalizeSiteAdaptationSettings} from './schema';
import type {SiteRulePack} from './types';
import type {TranslationSiteAdapter} from '../translation/types';

export interface SiteAdaptationSession {
    update(value: unknown, url?: URL): boolean;
    routeChanged(url: URL): boolean;
    matchAdapters(url: URL): readonly TranslationSiteAdapter[];
}

/** 发布前失效旧会话，避免在途请求穿越更新后的保护区。 */
export function createSiteAdaptationSession(pack: SiteRulePack, ports: {
    invalidate(): void;
    apply(adapters: readonly TranslationSiteAdapter[]): void;
}): SiteAdaptationSession {
    let previous: string | null = null;
    let ruleIndex: HostnameSuffixIndex | null = null;
    let urlScoped = false;
    let routeHref: string | null = null;
    let matchedRules: string | null = null;
    const idsKey = (entries: readonly {readonly rule: {readonly id: string}}[]): string =>
        JSON.stringify(entries.map((entry) => entry.rule.id));
    return {
        update(value, url) {
            const settings = normalizeSiteAdaptationSettings(value);
            const key = JSON.stringify(settings);
            if (key === previous) return false;
            const nextIndex = createComposedSiteRuleIndex(pack, settings);
            const effectiveHref = url?.href ?? routeHref;
            const effectiveUrl = effectiveHref !== null ? new URL(effectiveHref) : null;
            const matchedEntries = effectiveUrl ? nextIndex.matchEntries(effectiveUrl) : null;
            const nextAdapters = matchedEntries
                ? nextIndex.compileMatchedEntries(matchedEntries)
                : nextIndex.getEntries().map((entry) => nextIndex.getOrCompile(entry));
            if (previous !== null) ports.invalidate();
            ports.apply(nextAdapters);
            ruleIndex = nextIndex;
            urlScoped = effectiveUrl !== null;
            // 配置回调可能先于同一批次的路由事件。一次失效后同步最新 URL，
            // 后续路由事件不得再次恢复，也不能保留旧 URL 的匹配身份。
            routeHref = effectiveHref;
            if (matchedEntries !== null) {
                matchedRules = idsKey(matchedEntries);
            }
            previous = key;
            return true;
        },
        routeChanged(url) {
            const entries = ruleIndex ? ruleIndex.matchEntries(url) : [];
            const nextRules = idsKey(entries);
            const changed = matchedRules !== null && matchedRules !== nextRules;
            if (changed) {
                ports.invalidate();
                if (urlScoped && ruleIndex) {
                    ports.apply(ruleIndex.compileMatchedEntries(entries));
                }
            }
            routeHref = url.href;
            matchedRules = nextRules;
            return changed;
        },
        matchAdapters(url) {
            return ruleIndex ? ruleIndex.matchAdapters(url) : [];
        },
    };
}
