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

interface RightmostSelectorHint {
    readonly tag?: string;
    readonly id?: string;
    readonly classes: readonly string[];
    readonly attrs: readonly string[];
}

interface CompiledFastReject {
    readonly allowedTags?: ReadonlySet<string>;
    readonly branches: readonly RightmostSelectorHint[];
}

interface CompiledDocumentSelector {
    readonly combined: string;
    readonly cacheableMiss: boolean;
    readonly fastReject: CompiledFastReject | null;
}

interface CompiledSelector {
    readonly key: SelectorList;
    readonly items: readonly string[];
    readonly cacheKey: string;
    readonly byDocument: WeakMap<Document, CompiledDocumentSelector | null>;
}

const combinedSelectorsByDocument = new WeakMap<Document, Map<string, CompiledDocumentSelector | null>>();

function extractRightmostCompound(selector: string): string {
    let lastCombinatorEnd = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let quote: string | null = null;
    for (let i = 0; i < selector.length; i += 1) {
        const ch = selector[i]!;
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '(') parenDepth += 1;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '[') bracketDepth += 1;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (parenDepth === 0 && bracketDepth === 0 && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '>' || ch === '+' || ch === '~')) {
            lastCombinatorEnd = i + 1;
        }
    }
    return selector.slice(lastCombinatorEnd).trim();
}

function parseRightmostHint(selector: string): RightmostSelectorHint | null {
    if (selector.includes('\\') || selector.includes('/*') || selector.includes('&') || !/^[\x20-\x7e]+$/u.test(selector)) return null;
    const compound = extractRightmostCompound(selector);
    if (!compound) return null;
    let tag: string | undefined;
    let id: string | undefined;
    const classes: string[] = [];
    const attrs: string[] = [];
    let i = 0;
    if (compound[0] === '*') {
        if (compound[1] === '|') return null;
        i = 1;
    } else if (compound[0] === '|') {
        return null;
    } else if (/^[a-zA-Z]/u.test(compound)) {
        const match = /^[a-zA-Z][a-zA-Z0-9-]*/u.exec(compound);
        if (!match || compound[match[0].length] === '|') return null;
        tag = match[0].toLowerCase();
        i = match[0].length;
    }
    while (i < compound.length) {
        const ch = compound[i]!;
        const slice = compound.slice(i);
        if (ch === '.') {
            const match = /^\.([a-zA-Z_-][a-zA-Z0-9_-]*)/u.exec(slice);
            if (!match) return null;
            classes.push(match[1]!);
            i += match[0].length;
        } else if (ch === '#') {
            const match = /^#([a-zA-Z_-][a-zA-Z0-9_-]*)/u.exec(slice);
            if (!match) return null;
            id = match[1]!;
            i += match[0].length;
        } else if (ch === '[') {
            const match = /^\[\s*([a-zA-Z_-][a-zA-Z0-9_-]*)(?:\s*[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[^\s\]"']+)\s*(?:[isIS]\s*)?)?\s*\]/u.exec(slice);
            if (!match) return null;
            attrs.push(match[1]!.toLowerCase());
            i += match[0].length;
        } else if (ch === ':') {
            const match = /^::?([a-zA-Z-]+)/u.exec(slice);
            if (!match) return null;
            const pseudoName = match[1]!.toLowerCase();
            i += match[0].length;
            if (compound[i] === '(') {
                if (pseudoName === 'is' || pseudoName === 'where') return null;
                let depth = 0;
                let quote: string | null = null;
                while (i < compound.length) {
                    const inner = compound[i]!;
                    if (quote) {
                        if (inner === quote) quote = null;
                    } else if (inner === '"' || inner === "'") {
                        quote = inner;
                    } else if (inner === '(') {
                        depth += 1;
                    } else if (inner === ')') {
                        depth -= 1;
                        if (depth === 0) {
                            i += 1;
                            break;
                        }
                    }
                    i += 1;
                }
            }
        } else {
            return null;
        }
    }
    if (!tag && !id && classes.length === 0 && attrs.length === 0) return null;
    return {tag, id, classes, attrs};
}

function splitTopLevelCommas(selector: string): string[] {
    const parts: string[] = [];
    let start = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let quote: string | null = null;
    for (let i = 0; i < selector.length; i += 1) {
        const ch = selector[i]!;
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '(') parenDepth += 1;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '[') bracketDepth += 1;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
            parts.push(selector.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(selector.slice(start));
    return parts;
}

function compileFastReject(validSelectors: readonly string[]): CompiledFastReject | null {
    const branches: RightmostSelectorHint[] = [];
    const tags = new Set<string>();
    let allHaveTag = true;
    for (const item of validSelectors) {
        for (const part of splitTopLevelCommas(item)) {
            const hint = parseRightmostHint(part);
            if (!hint) return null;
            branches.push(hint);
            if (hint.tag) tags.add(hint.tag);
            else allHaveTag = false;
        }
    }
    return {
        allowedTags: allHaveTag ? tags : undefined,
        branches,
    };
}

function mightMatchFastReject(element: Element, fastReject: CompiledFastReject): boolean {
    const localName = element.localName.toLowerCase();
    if (fastReject.allowedTags && !fastReject.allowedTags.has(localName)) return false;
    for (const branch of fastReject.branches) {
        if (branch.tag && branch.tag !== localName) continue;
        if (branch.id && element.id !== branch.id) continue;
        let ok = true;
        for (const cls of branch.classes) {
            if (!element.classList.contains(cls)) {
                ok = false;
                break;
            }
        }
        if (!ok) continue;
        for (const attr of branch.attrs) {
            if (!element.hasAttribute(attr)) {
                ok = false;
                break;
            }
        }
        if (ok) return true;
    }
    return false;
}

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
                fastReject: compileFastReject(valid),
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
    if (!compiled) return false;
    if (compiled.fastReject && !mightMatchFastReject(element, compiled.fastReject)) return false;
    return safeMatches(element, compiled.combined);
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
    const {combined, cacheableMiss, fastReject} = compiled;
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
            // 深度优先发现中父级 miss 已覆盖整条 light-DOM 祖先链；先用最右复合约束快排再核对自身，避免无谓 CSS 匹配。
            if ((!fastReject || mightMatchFastReject(element, fastReject)) && element.matches(combined)) return element;
            recordSelectorMiss(misses!, element, selector.key);
            return null;
        }
        if (cachedAncestor) {
            // 已证实的祖先 miss 已排除其上全部 light-DOM 祖先；仅逐层检查未缓存节点，
            // 避免重复对顶层大型容器执行 closest() 与 :has() 选择器匹配。
            for (const node of unchecked!) {
                if ((!fastReject || mightMatchFastReject(node, fastReject)) && node.matches(combined)) {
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

function mergeConsecutiveSelfTargets(
    rules: readonly DeclarativeTargetRule[] | undefined,
): DeclarativeTargetRule[] | undefined {
    if (!rules || rules.length <= 1) return rules ? [...rules] : undefined;
    const merged: DeclarativeTargetRule[] = [];
    for (const rule of rules) {
        const prev = merged[merged.length - 1];
        if (
            prev
            && rule.match !== 'closest'
            && prev.match !== 'closest'
            && prev.reason === rule.reason
            && prev.candidateKind === rule.candidateKind
            && prev.atomic === rule.atomic
            && prev.splitOnBr === rule.splitOnBr
        ) {
            prev.selector = [...selectors(prev.selector), ...selectors(rule.selector)];
        } else {
            merged.push({...rule});
        }
    }
    return merged;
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
    const targetRules = compileRules(mergeConsecutiveSelfTargets(definition.targets));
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
