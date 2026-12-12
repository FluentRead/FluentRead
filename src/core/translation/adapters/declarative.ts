/**
 * @file src/core/translation/adapters/declarative.ts
 *
 * 文件职责：把站点选择器规则编译为类型化 TranslationSiteAdapter，供多个站点以声明方式调整候选发现而不复制遍历算法。
 * 主要内容：定义 host、target、skip、prune 与双语快照省略规则结构，缓存组合选择器，安全处理无效 selector，并由 createDeclarativeAdapter 生成匹配 URL 和节点决策的适配器。 可核对的公开符号包括 SelectorList、DeclarativeSelectorRule、DeclarativeTargetRule、DeclarativeHostRule、DeclarativeSiteAdapterDefinition、createDeclarativeAdapter。
 * 模块边界：本文件位于 core 的站点规则层，只表达 URL 与 DOM 候选决策；不发送翻译请求、不渲染译文、不监听业务生命周期，通用安全守卫仍由 TranslationCandidateCore 执行。
 */

import {maxComposedAncestorDepth, safeMatches} from '../dom';
import type {
    AdapterContext,
    AdapterDecision,
    TranslationGenericCandidatePolicy,
    TranslationCandidateKind,
    TranslationSiteAdapter,
} from '../types';

export type SelectorList = string | readonly string[];

export interface DeclarativeSelectorRule {
    selector: SelectorList;
    reason: string;
}

export interface DeclarativeTargetRule extends DeclarativeSelectorRule {
    /** 匹配后代节点时，是否解析到规则声明的语义容器。 */
    match?: 'self' | 'closest';
    candidateKind?: TranslationCandidateKind;
    atomic?: boolean;
    /** 按直接子级 br 拆分正文，保留每行的链接、强调与代码。 */
    splitOnBr?: boolean;
}

export interface DeclarativeHostRule {
    hostname: string;
    includeSubdomains?: boolean;
}

export interface DeclarativeSiteAdapterDefinition {
    id: string;
    priority?: number;
    genericCandidatePolicy?: TranslationGenericCandidatePolicy;
    hosts: readonly (string | DeclarativeHostRule)[];
    pathnames?: readonly RegExp[];
    targets?: readonly DeclarativeTargetRule[];
    prune?: readonly DeclarativeSelectorRule[];
    keepOriginal?: readonly DeclarativeSelectorRule[];
    omitFromTranslation?: readonly DeclarativeSelectorRule[];
    mutationExclude?: readonly DeclarativeSelectorRule[];
}

function selectors(value: SelectorList): readonly string[] {
    return typeof value === 'string' ? [value] : value;
}

interface CompiledDocumentSelector {
    readonly combined: string;
    readonly cacheableMiss: boolean;
}

interface CompiledSelector {
    readonly key: SelectorList;
    readonly items: readonly string[];
    readonly cacheKey: string;
    readonly byDocument: WeakMap<Document, CompiledDocumentSelector | null>;
}

const combinedSelectorsByDocument = new WeakMap<Document, Map<string, CompiledDocumentSelector | null>>();

function compileSelector(value: SelectorList): CompiledSelector | null {
    const items = [...new Set(selectors(value))];
    if (items.length === 0) return null;
    return {
        key: value,
        items,
        cacheKey: items.join('\u0000'),
        byDocument: new WeakMap(),
    };
}

function combinedSelector(element: Element, compiled: CompiledSelector): CompiledDocumentSelector | null {
    const document = element.ownerDocument;
    if (!document) return null;
    if (compiled.byDocument.has(document)) return compiled.byDocument.get(document)!;
    let documentCache = combinedSelectorsByDocument.get(document);
    if (!documentCache) {
        documentCache = new Map();
        combinedSelectorsByDocument.set(document, documentCache);
    }
    let resolved: CompiledDocumentSelector | null;
    if (documentCache.has(compiled.cacheKey)) {
        resolved = documentCache.get(compiled.cacheKey)!;
    } else {
        const probe = document.createElement('div');
        const valid = compiled.items.filter((item) => {
            try {
                probe.matches(item);
                return true;
            } catch {
                return false;
            }
        });
        if (valid.length > 0) {
            const combined = valid.join(',');
            resolved = {
                combined,
                cacheableMiss: !combined.includes('\\') && !combined.includes('&') && !/:scope\b/iu.test(combined),
            };
        } else {
            resolved = null;
        }
        documentCache.set(compiled.cacheKey, resolved);
    }
    compiled.byDocument.set(document, resolved);
    return resolved;
}

function matchesSelector(element: Element, selector: CompiledSelector): boolean {
    const compiled = combinedSelector(element, selector);
    return compiled ? safeMatches(element, compiled.combined) : false;
}

function recordSelectorMiss(
    misses: NonNullable<AdapterContext['closestSelectorMisses']>,
    element: Element,
    key: SelectorList,
): void {
    let selectors = misses.get(element);
    if (!selectors) {
        selectors = new Set();
        misses.set(element, selectors);
    }
    selectors.add(key);
}

function closestSelector(
    element: Element,
    selector: CompiledSelector,
    context: AdapterContext,
    supersetKey?: SelectorList,
): Element | null {
    const misses = context.closestSelectorMisses;
    const elementMisses = misses?.get(element);
    if (elementMisses && (elementMisses.has(selector.key) || (supersetKey !== undefined && elementMisses.has(supersetKey)))) {
        return null;
    }
    const compiled = combinedSelector(element, selector);
    if (!compiled) return null;
    const {combined, cacheableMiss} = compiled;
    const parent = misses ? element.parentElement : null;
    const parentMissed = Boolean(parent && misses!.get(parent)?.has(selector.key));
    let closest: Element | null = null;
    let cachedAncestor = false;
    let unchecked: Element[] | undefined;
    if (misses && !parentMissed) {
        unchecked = [];
        let current: Element | null = element;
        for (let depth = 0; current && depth < maxComposedAncestorDepth; depth += 1) {
            if (misses.get(current)?.has(selector.key)) {
                cachedAncestor = true;
                break;
            }
            unchecked.push(current);
            current = current.parentElement;
        }
    }
    try {
        if (parentMissed) {
            // 深度优先发现中父级 miss 已覆盖整条 light-DOM 祖先链；直接核对自身，避免数组分配与上溯。
            if (element.matches(combined)) return element;
            recordSelectorMiss(misses!, element, selector.key);
            return null;
        }
        if (cachedAncestor) {
            // 已证实的祖先 miss 已排除其上全部 light-DOM 祖先；仅逐层检查未缓存节点，
            // 避免重复对顶层大型容器执行 closest() 与 :has() 选择器匹配。
            for (const node of unchecked!) {
                if (node.matches(combined)) {
                    closest = node;
                    break;
                }
            }
        } else {
            closest = element.closest(combined);
        }
    } catch {
        // 失败不是已证实的 miss；不能据此跳过祖先上的查询。
        return null;
    }
    if (closest || !misses || !cacheableMiss) return closest;
    // 对固定 scope 的成功 miss 已覆盖整条 light-DOM 祖先链。只复用 miss，
    // 保留命中 target 的身份与优先级；:scope/转义语法不作这种推断。
    for (const current of unchecked!) {
        recordSelectorMiss(misses, current, selector.key);
    }
    return null;
}

function normalizeHostname(hostname: string): string {
    return hostname.toLowerCase().replace(/\.$/u, '');
}

interface CompiledHostRule {
    hostname: string;
    includeSubdomains: boolean;
    suffix: string;
}

function compileHostRule(rule: string | DeclarativeHostRule): CompiledHostRule {
    const hostname = normalizeHostname(typeof rule === 'string' ? rule : rule.hostname);
    const includeSubdomains = typeof rule !== 'string' && rule.includeSubdomains === true;
    return {hostname, includeSubdomains, suffix: `.${hostname}`};
}

function matchesCompiledHost(hostname: string, rule: CompiledHostRule): boolean {
    if (!rule.hostname || hostname === rule.hostname) return hostname === rule.hostname;
    return rule.includeSubdomains && hostname.endsWith(rule.suffix);
}

function matchesPathname(pathname: string, patterns: readonly RegExp[] | undefined): boolean {
    if (!patterns?.length) return true;
    return patterns.some((pattern) => {
        try {
            // 仅在有状态（global/sticky）正则上克隆，避免普通路径正则重复构造 RegExp。
            const matcher = pattern.global || pattern.sticky
                ? new RegExp(pattern.source, pattern.flags)
                : pattern;
            return matcher.test(pathname);
        } catch {
            return false;
        }
    });
}

function compileRules<T extends DeclarativeSelectorRule>(
    rules: readonly T[] | undefined,
): Array<Omit<T, 'selector'> & {readonly selector: CompiledSelector}> {
    if (!rules?.length) return [];
    const compiled: Array<Omit<T, 'selector'> & {readonly selector: CompiledSelector}> = [];
    for (const rule of rules) {
        const selector = compileSelector(rule.selector);
        if (selector) compiled.push({...rule, selector});
    }
    return compiled;
}

function findSupersetSelectorKey(
    rule: CompiledSelector,
    candidates: readonly {readonly selector: CompiledSelector}[],
): SelectorList | undefined {
    for (const candidate of candidates) {
        if (candidate.selector.items.length < rule.items.length) continue;
        const candidateItems = new Set(candidate.selector.items);
        if (rule.items.every((item) => candidateItems.has(item))) return candidate.selector.key;
    }
    return undefined;
}

/**
 * 由无副作用的选择器数据构建站点适配器。所有选择器操作均按失败即拒绝处理，
 * 过期或不受支持的站点选择器不能中断候选发现。
 */
export function createDeclarativeAdapter(
    definition: DeclarativeSiteAdapterDefinition,
): TranslationSiteAdapter {
    const compiledHosts = definition.hosts.map(compileHostRule);
    const originalRules = compileRules(definition.keepOriginal);
    const pruneRules = compileRules(definition.prune).map((rule) => ({
        ...rule,
        supersetKey: findSupersetSelectorKey(rule.selector, originalRules),
    }));
    const targetRules = compileRules(definition.targets);
    const omitRules = compileRules(definition.omitFromTranslation).map((rule) => ({
        ...rule,
        supersetKey: findSupersetSelectorKey(rule.selector, originalRules),
    }));
    const mutationRules = compileRules(definition.mutationExclude);

    return {
        id: definition.id,
        priority: definition.priority,
        genericCandidatePolicy: definition.genericCandidatePolicy,
        matches(url: URL): boolean {
            const hostname = normalizeHostname(url.hostname);
            return compiledHosts.some((host) => matchesCompiledHost(hostname, host)) &&
                matchesPathname(url.pathname, definition.pathnames);
        },
        decide(element: Element, _context: AdapterContext): AdapterDecision {
            for (const rule of pruneRules) {
                if (closestSelector(element, rule.selector, _context, rule.supersetKey)) {
                    return {kind: 'prune-subtree', reason: rule.reason};
                }
            }

            for (const rule of targetRules) {
                const target = rule.match === 'closest'
                    ? closestSelector(element, rule.selector, _context)
                    : matchesSelector(element, rule.selector) ? element : null;
                if (!target) continue;
                return {
                    kind: 'force-target',
                    reason: rule.reason,
                    target,
                    candidateKind: rule.candidateKind ?? 'content',
                    atomic: rule.atomic,
                    splitOnBr: rule.splitOnBr,
                };
            }

            return {kind: 'pass'};
        },
        shouldStayOriginal(element: Element, _context: AdapterContext): boolean {
            return originalRules.some((rule) => Boolean(closestSelector(element, rule.selector, _context)));
        },
        shouldOmitFromTranslation(element: Element, _context: AdapterContext): boolean {
            return omitRules.some((rule) => Boolean(closestSelector(element, rule.selector, _context, rule.supersetKey)));
        },
        shouldIgnoreMutation(element: Element, _context: AdapterContext): boolean {
            return mutationRules.some((rule) => Boolean(closestSelector(element, rule.selector, _context)));
        },
    };
}
