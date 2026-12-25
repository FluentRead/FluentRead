/**
 * @file src/core/site-adaptation/compiler.ts
 * 文件职责：将网站适配 JSON 编译为既有候选引擎使用的适配器，并组合内置与用户规则。
 * 主要内容：编译精确元素禁译覆盖及其动态属性依赖，展开单层模板、预编译域名与路径索引、按规则惰性延迟编译声明式选择器，支持按当前 URL 仅编译匹配规则（composeSiteAdaptersForUrl）并缓存冻结规则包的编译结果，执行自定义整条覆盖，并通过 ruleOverride.ts 在覆盖规则带 `+`/`-` 选择器前缀时改为在继承规则上差分打补丁；内置 Mastodon 发现应用外壳正文，man7 授予手册准备能力，BBC 保护纯署名图注，Facebook 核验帖子控件，X 保护 GIF 播放器标签；整条替换的用户覆盖与停用会撤销内置能力，差分补丁覆盖则保留内置专站能力。
 * 模块边界：仅匹配 URL 与声明内容边界，不注入脚本或样式，不监听页面生命周期。
 */

import {builtinSiteRulePack} from './catalog';
import {
    buildHostnameSuffixTrie,
    HostnameSuffixIndex,
    type IndexedSiteRuleEntry,
    type PrebuiltHostnameSuffixTrie,
} from './hostIndex';
import {isLiteralLabel, isLiteralToken} from './literalLabel';
import {
    isBuiltinInheritingRule,
    resolveRecipe,
    resolveSiteRule,
    resolveSiteRuleOverride,
    type SiteRuleOverrideBase,
} from './ruleOverride';
import {withBbcCreditCaptionProtection} from './bbcCreditCaption';
import {withXGifLabelProtection} from './xGifLabel';
import {withXProtectedChrome} from './xProtectedChrome';
import {withFacebookPublicPostDialogLabelProtection} from './facebookPublicPostDialogLabel';
import {withFacebookPublicPostReplySummaryProtection} from './facebookPublicPostReplySummary';
import {withFacebookPublicPostControlsProtection} from './facebookPublicPostControls';
import {createDeclarativeAdapter} from '@/src/core/translation/adapters/declarative';
import {getComposedParent, hasContentEditableMarker, isHiddenTranslationElement} from '@/src/core/translation/dom';
import type {AdapterContext, TranslationSiteAdapter} from '@/src/core/translation/types';
import type {SiteAdaptationSettings, SiteRecipe, SiteRule, SiteRulePack} from './types';

export {resolveSiteRule, resolveSiteRuleOverride};

/** 只提取 CSS 的属性依赖；无法准确读取的语法使用全属性观察，不猜测其含义。 */
export function getSiteRuleObservedAttributes(recipe: SiteRecipe, attributeDependenciesOnly = false): string[] | null {
    const attributes = new Set(['id', 'class']);
    if (recipe.literalLabels?.length) attributes.add('data-fr-translation-owned');
    const selectors = [
        ...(recipe.content ?? []).flatMap((content) => content.css),
        ...(recipe.protect ?? []), ...(recipe.exclude ?? []), ...(recipe.watchIgnore ?? []),
        ...(recipe.forceTranslate ?? []), ...(recipe.omit ?? []), ...(recipe.literalLabels ?? []), ...(recipe.literalTokens ?? []),
    ];
    const structuralPseudos = new Set(['is', 'where', 'not', 'nth-child', 'nth-last-child',
        'nth-of-type', 'nth-last-of-type', 'first-child', 'last-child', 'only-child',
        'first-of-type', 'last-of-type', 'only-of-type', 'empty', 'root', 'scope']);
    if (attributeDependenciesOnly) structuralPseudos.add('has');
    // 仅对纯属性驱动且无反向祖先依赖的状态伪类收敛属性依赖；:checked（受实时 DOM 属性驱动）与 :has(...)（反向关系选择器）必须保守退化为全属性观察防漏扫。
    const statePseudoAttributes: Readonly<Record<string, readonly string[]>> = {
        lang: ['lang'],
        dir: ['dir'],
        disabled: ['disabled'],
        enabled: ['disabled'],
        open: ['open'],
        required: ['required'],
        optional: ['required'],
        'read-only': ['readonly', 'contenteditable'],
        'read-write': ['readonly', 'contenteditable'],
        'placeholder-shown': ['placeholder', 'value'],
        'any-link': ['href'],
        link: ['href'],
    };
    for (const selector of selectors) {
        // CSS 转义、注释与反向关系选择器可隐藏属性名或扩大依赖范围。
        if (selector.includes('\\') || selector.includes('/*')) return null;
        for (let index = 0; index < selector.length; index += 1) {
            if (selector[index] === '[') {
                const attribute = /^\[\s*([a-zA-Z_][a-zA-Z0-9_-]*)(?:\s*[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[^\s\]"']+)\s*(?:[isIS]\s*)?)?\s*\]/u.exec(selector.slice(index));
                if (!attribute) return null;
                attributes.add(attribute[1]!.toLowerCase());
                index += attribute[0].length - 1;
            } else if (selector[index] === ']') {
                return null;
            } else if (selector[index] === ':') {
                const pseudo = /^:([a-z-]+)/iu.exec(selector.slice(index));
                if (!pseudo) return null;
                const name = pseudo[1]!.toLowerCase();
                if (name === 'has' && !attributeDependenciesOnly) return null;
                const mapped = statePseudoAttributes[name];
                if (mapped) {
                    mapped.forEach((attribute) => attributes.add(attribute));
                } else if (!structuralPseudos.has(name)) {
                    return null;
                }
                index += pseudo[0].length - 1;
            }
        }
    }
    return [...attributes];
}

/** 合并旧的通用观察范围；任一匹配规则不能穷举属性时保守地取消过滤。 */
export function getSiteAdapterAttributeFilter(
    adapters: readonly TranslationSiteAdapter[],
    defaults: readonly string[] = [],
    attributeDependenciesOnly = false,
): string[] | null {
    const attributes = new Set(defaults);
    for (const adapter of adapters) {
        const observed = attributeDependenciesOnly && adapter.attributeDependencies !== undefined
            ? adapter.attributeDependencies : adapter.observedAttributes;
        if (observed === null) return null;
        observed?.forEach((attribute) => attributes.add(attribute));
    }
    return [...attributes];
}

function splitTopLevelSelectors(selector: string): string[] {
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
        if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === '(') {
            parenDepth += 1;
        } else if (ch === ')') {
            parenDepth = Math.max(0, parenDepth - 1);
        } else if (ch === '[') {
            bracketDepth += 1;
        } else if (ch === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
            parts.push(selector.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(selector.slice(start));
    return parts;
}

function findMatchingCloseParen(text: string, openIndex: number): number {
    let depth = 0;
    let quote: string | null = null;
    for (let i = openIndex; i < text.length; i += 1) {
        const ch = text[i]!;
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '(') depth += 1;
        else if (ch === ')') {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/** 提取 compound 开头不含伪类的基础锚点（标签、ID、类名与属性），无法安全限定范围时返回空串。 */
function extractCompoundBaseAnchor(compound: string): string {
    let end = compound.length;
    let bracketDepth = 0;
    let quote: string | null = null;
    for (let i = 0; i < compound.length; i += 1) {
        const ch = compound[i]!;
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[') bracketDepth += 1;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === ':' && bracketDepth === 0) {
            end = i;
            break;
        }
    }
    const base = compound.slice(0, end).trim();
    return base && base !== '*' ? base : '';
}

/** 扫描单个 complex selector 内顶层复合片段中的 :has(...) 锚点；兄弟关系或裸 :has 均 fail-closed 返回 false。 */
function collectComplexSelectorHasAnchors(complex: string, anchors: Set<string>): boolean {
    const trimmed = complex.trim();
    if (!trimmed) return true;
    // 按顶层组合器切分复合段，并记录每个复合段紧随其后的组合器。
    const compounds: Array<{text: string; nextCombinator: string}> = [];
    let start = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let quote: string | null = null;
    for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i]!;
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
            const text = trimmed.slice(start, i).trim();
            let combinator = ch;
            let cursor = i + 1;
            while (cursor < trimmed.length) {
                const next = trimmed[cursor]!;
                if (next === ' ' || next === '\t' || next === '\n') {
                    cursor += 1;
                } else if (next === '>' || next === '+' || next === '~') {
                    combinator = next;
                    cursor += 1;
                } else {
                    break;
                }
            }
            compounds.push({text, nextCombinator: combinator});
            start = cursor;
            i = cursor - 1;
        }
    }
    compounds.push({text: trimmed.slice(start).trim(), nextCombinator: ''});

    for (let idx = 0; idx < compounds.length; idx += 1) {
        const {text, nextCombinator} = compounds[idx]!;
        let hasPos = text.toLowerCase().indexOf(':has(');
        if (hasPos < 0) continue;
        // :has(...) 后紧跟兄弟组合器（+ / ~）会向后影响兄弟节点，保守回退整文档。
        if (nextCombinator === '+' || nextCombinator === '~') return false;
        const base = extractCompoundBaseAnchor(text);
        if (!base) return false;
        while (hasPos >= 0) {
            const openParen = hasPos + 4;
            const closeParen = findMatchingCloseParen(text, openParen);
            if (closeParen < 0) return false;
            const inner = text.slice(openParen + 1, closeParen).trim();
            // 相对兄弟 :has(+ ...) / :has(~ ...) 会反向影响前驱兄弟，保守回退整文档。
            for (const branch of splitTopLevelSelectors(inner)) {
                const trimmedBranch = branch.trim();
                if (trimmedBranch.startsWith('+') || trimmedBranch.startsWith('~')) return false;
            }
            hasPos = text.toLowerCase().indexOf(':has(', closeParen + 1);
        }
        anchors.add(base);
    }
    return true;
}

/**
 * 保守提取规则中所有 :has(...) 的祖先范围锚点；
 * 若规则属性依赖不可穷举（如 :checked、转义、注释、动态伪类），或任一 :has(...) 涉及兄弟组合器/裸 :has，返回 null（回退整文档）。
 */
export function getSiteRuleHasScopeAnchors(recipe: SiteRecipe): string[] | null {
    if (getSiteRuleObservedAttributes(recipe, true) === null) return null;
    const selectors = [
        ...(recipe.content ?? []).flatMap((content) => content.css),
        ...(recipe.protect ?? []), ...(recipe.exclude ?? []), ...(recipe.watchIgnore ?? []),
        ...(recipe.forceTranslate ?? []), ...(recipe.omit ?? []), ...(recipe.literalLabels ?? []), ...(recipe.literalTokens ?? []),
    ];
    const anchors = new Set<string>();
    for (const selector of selectors) {
        if (!selector.toLowerCase().includes(':has(')) continue;
        for (const complex of splitTopLevelSelectors(selector)) {
            if (!collectComplexSelectorHasAnchors(complex, anchors)) return null;
        }
    }
    return [...anchors];
}

const adapterHasScopeAnchorsResolver = new WeakMap<TranslationSiteAdapter, () => readonly string[] | null>();

/**
 * 合并适配器的 :has(...) 范围锚点：
 * - 不存在广域规则（observedAttributes 均非 null）时返回空数组；
 * - 任一广域适配器属性依赖不可穷举（attributeDependencies === null）或无法提取安全锚点时 fail-closed 返回 null。
 */
export function getSiteAdapterHasScopeAnchors(adapters: readonly TranslationSiteAdapter[]): string[] | null {
    const anchors = new Set<string>();
    for (const adapter of adapters) {
        if (adapter.observedAttributes !== null) continue;
        if (adapter.attributeDependencies === null) return null;
        const resolver = adapterHasScopeAnchorsResolver.get(adapter);
        if (!resolver) return null;
        const resolved = resolver();
        if (resolved === null) return null;
        for (const anchor of resolved) anchors.add(anchor);
    }
    return [...anchors];
}

/** 仅 * 具有特殊含义；预拆分静态片段，避免每次匹配重复切分路径或构造正则。 */
function compilePathPatterns(patterns: readonly string[] | undefined): readonly (readonly string[])[] {
    return patterns?.length ? patterns.map((pattern) => pattern.split('*')) : [];
}

function matchesCompiledPath(pathname: string, parts: readonly string[]): boolean {
    if (!pathname.startsWith(parts[0]!)) return false;
    if (parts.length === 1) return pathname === parts[0]!;
    let offset = parts[0]!.length;
    for (let index = 1; index < parts.length - 1; index += 1) {
        const position = pathname.indexOf(parts[index]!, offset);
        if (position < 0) return false;
        offset = position + parts[index]!.length;
    }
    const suffix = parts[parts.length - 1]!;
    return pathname.length - suffix.length >= offset && pathname.endsWith(suffix);
}

function matchesRulePaths(
    pathname: string,
    includePaths: readonly (readonly string[])[],
    excludePaths: readonly (readonly string[])[],
): boolean {
    return (!includePaths.length || includePaths.some((parts) => matchesCompiledPath(pathname, parts)))
        && !excludePaths.some((parts) => matchesCompiledPath(pathname, parts));
}

interface HostPreviewRuleEntry {
    index: number;
    rule: SiteRule;
    includePaths: readonly (readonly string[])[];
    excludePaths: readonly (readonly string[])[];
}

interface SiteRuleHostIndex {
    exact: Map<string, HostPreviewRuleEntry[]>;
    wildcard: Map<string, HostPreviewRuleEntry[]>;
    orderById: Map<string, number>;
}

const frozenHostIndexCache = new WeakMap<SiteRulePack, SiteRuleHostIndex>();
const deeplyFrozenPacks = new WeakSet<SiteRulePack>();

function normalizeMatchHost(host: string): string {
    return host.toLowerCase().replace(/\.$/u, '');
}

function buildSiteRuleHostIndex(pack: SiteRulePack): SiteRuleHostIndex {
    const exact = new Map<string, HostPreviewRuleEntry[]>();
    const wildcard = new Map<string, HostPreviewRuleEntry[]>();
    const orderById = new Map<string, number>();
    const add = (bucket: Map<string, HostPreviewRuleEntry[]>, key: string, entry: HostPreviewRuleEntry) => {
        const list = bucket.get(key);
        if (list) list.push(entry);
        else bucket.set(key, [entry]);
    };
    pack.rules.forEach((rule, index) => {
        orderById.set(rule.id, index);
        const entry: HostPreviewRuleEntry = {
            index,
            rule,
            includePaths: compilePathPatterns(rule.match.paths),
            excludePaths: compilePathPatterns(rule.match.excludePaths),
        };
        for (const rawHost of rule.match.hosts) {
            const normalized = normalizeMatchHost(rawHost);
            if (normalized.startsWith('*.')) add(wildcard, normalized.slice(2), entry);
            else if (normalized) add(exact, normalized, entry);
        }
    });
    return {exact, wildcard, orderById};
}

function isDeeplyFrozen(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return true;
    if (!Object.isFrozen(value)) return false;
    return Object.values(value).every(isDeeplyFrozen);
}

function isCacheableRulePack(pack: SiteRulePack): boolean {
    if (pack === builtinSiteRulePack || deeplyFrozenPacks.has(pack)) return true;
    if (!isDeeplyFrozen(pack)) return false;
    deeplyFrozenPacks.add(pack);
    return true;
}

function getSiteRuleHostIndex(pack: SiteRulePack): SiteRuleHostIndex {
    if (!isCacheableRulePack(pack)) return buildSiteRuleHostIndex(pack);
    let cached = frozenHostIndexCache.get(pack);
    if (!cached) {
        cached = buildSiteRuleHostIndex(pack);
        frozenHostIndexCache.set(pack, cached);
    }
    return cached;
}

function matchIndexedRulesForUrl(index: SiteRuleHostIndex, url: URL): HostPreviewRuleEntry[] {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return [];
    const hostname = normalizeMatchHost(url.hostname);
    if (!hostname) return [];
    const matched = new Map<number, HostPreviewRuleEntry>();
    const collect = (entries: readonly HostPreviewRuleEntry[] | undefined) => {
        if (!entries) return;
        for (const entry of entries) matched.set(entry.index, entry);
    };
    collect(index.exact.get(hostname));
    collect(index.wildcard.get(hostname));
    let dot = hostname.indexOf('.');
    while (dot >= 0) {
        collect(index.wildcard.get(hostname.slice(dot + 1)));
        dot = hostname.indexOf('.', dot + 1);
    }
    return [...matched.values()]
        .sort((left, right) => left.index - right.index)
        .filter((entry) => matchesRulePaths(url.pathname, entry.includePaths, entry.excludePaths));
}

/** 按主机名哈希索引与预编译路径片段快速查找命中 URL 的规则，避免为预览全量编译 200+ 适配器。 */
export function matchSiteRulesForUrl(pack: SiteRulePack, url: URL): SiteRule[] {
    return matchIndexedRulesForUrl(getSiteRuleHostIndex(pack), url).map((entry) => entry.rule);
}

interface CompiledMatchHost {
    readonly hostname: string;
    readonly includeSubdomains: boolean;
    readonly suffix: string;
}

function compileMatchHost(raw: string): CompiledMatchHost {
    const includeSubdomains = raw.startsWith('*.');
    const hostname = normalizeMatchHost(includeSubdomains ? raw.slice(2) : raw);
    return {hostname, includeSubdomains, suffix: `.${hostname}`};
}

function matchesCompiledHostList(hostname: string, hosts: readonly CompiledMatchHost[]): boolean {
    for (const host of hosts) {
        if (hostname === host.hostname || (host.includeSubdomains && hostname.endsWith(host.suffix))) {
            return true;
        }
    }
    return false;
}

/** 编译单条站点适配规则；供全量编译与 HostnameSuffixIndex 按需惰性编译共用，并将声明式选择器展开延迟到首次真正命中页面时。 */
export function compileSiteRule(pack: SiteRulePack, rule: SiteRule): TranslationSiteAdapter {
    const compiledHosts = rule.match.hosts.map(compileMatchHost).filter((host) => host.hostname !== '');
    const includePaths = compilePathPatterns(rule.match.paths);
    const excludePaths = compilePathPatterns(rule.match.excludePaths);
    const mode = rule.mode ?? (rule.profile ? pack.profiles?.[rule.profile]?.mode : undefined) ?? 'augment';
    // 仅保留轻量 URL 匹配信息，把模板展开与声明式选择器构建推迟到规则真正命中页面并被读取时。
    let compiled: {recipe: SiteRecipe; adapter: TranslationSiteAdapter} | undefined;
    const ensureCompiled = () => {
        if (!compiled) {
            const recipe = resolveRecipe(pack, rule);
            const adapter = createDeclarativeAdapter({
                id: rule.id,
                priority: rule.priority,
                hosts: rule.match.hosts.map((host) => host.startsWith('*.')
                    ? {hostname: host.slice(2), includeSubdomains: true} : host),
                genericCandidatePolicy: recipe.mode === 'focus' ? 'targets-only' : 'allow',
                targets: recipe.content!.map((content) => ({
                    selector: content.css, match: content.resolve, atomic: content.atomic, splitOnBr: content.splitOnBr,
                    reason: content.key ?? `${rule.id}:content`,
                })),
                prune: [{selector: [...new Set([...recipe.exclude!, ...recipe.omit!])], reason: `${rule.id}:exclude`}],
                // 排除区域也必须进入文本保护，避免祖先候选的快照包含被裁剪子树。
                keepOriginal: [{selector: [...new Set([...recipe.protect!, ...recipe.exclude!, ...recipe.omit!])], reason: `${rule.id}:protect`}],
                omitFromTranslation: [{selector: recipe.omit!, reason: `${rule.id}:omit`}],
                mutationExclude: [{selector: recipe.watchIgnore!, reason: `${rule.id}:watch-ignore`}],
            });
            compiled = {recipe, adapter};
        }
        return compiled;
    };
    let observedAttributes: string[] | null | undefined;
    let attributeDependencies: string[] | null | undefined;
    let hasScopeAnchors: string[] | null | undefined;
    const siteAdapter: TranslationSiteAdapter = {
        id: rule.id,
        priority: rule.priority,
        genericCandidatePolicy: mode === 'focus' ? 'targets-only' : 'allow',
        allScopes: rule.allScopes,
        get forceTranslate(): readonly string[] | undefined {
            return ensureCompiled().recipe.forceTranslate;
        },
        get observedAttributes(): string[] | null {
            if (observedAttributes === undefined) observedAttributes = getSiteRuleObservedAttributes(ensureCompiled().recipe);
            return observedAttributes;
        },
        /** 关系选择器仍可能影响祖先与兄弟，但不依赖任意无关属性。 */
        get attributeDependencies(): string[] | null {
            if (attributeDependencies === undefined) attributeDependencies = getSiteRuleObservedAttributes(ensureCompiled().recipe, true);
            return attributeDependencies;
        },
        decide(element, context) {
            const {recipe, adapter} = ensureCompiled();
            return isLiteralLabel(element, recipe.literalLabels!)
                ? {kind: 'prune-subtree', reason: `${rule.id}:literal-label`}
                : adapter.decide(element, context);
        },
        shouldStayOriginal(element, context) {
            const {recipe, adapter} = ensureCompiled();
            return isLiteralLabel(element, recipe.literalLabels!) || isLiteralToken(element, recipe.literalTokens!)
                || adapter.shouldStayOriginal!(element, context);
        },
        shouldOmitFromTranslation(element, context) {
            const {recipe, adapter} = ensureCompiled();
            return isLiteralLabel(element, recipe.literalLabels!) || adapter.shouldOmitFromTranslation!(element, context);
        },
        shouldIgnoreMutation(element, context) {
            const {recipe, adapter} = ensureCompiled();
            return isLiteralLabel(element, recipe.literalLabels!) || adapter.shouldIgnoreMutation!(element, context);
        },
        matches(url: URL): boolean {
            return (url.protocol === 'https:' || url.protocol === 'http:')
                && matchesCompiledHostList(normalizeMatchHost(url.hostname), compiledHosts)
                && matchesRulePaths(url.pathname, includePaths, excludePaths);
        },
    };
    adapterHasScopeAnchorsResolver.set(siteAdapter, () => {
        if (hasScopeAnchors === undefined) hasScopeAnchors = getSiteRuleHasScopeAnchors(ensureCompiled().recipe);
        return hasScopeAnchors;
    });
    return siteAdapter;
}

export function compileSiteRulePack(pack: SiteRulePack): TranslationSiteAdapter[] {
    return pack.rules.map((rule) => compileSiteRule(pack, rule));
}

/** 公开页实测结构的窄例外；通用规则只通过 forceTranslate 显式覆盖指定元素的禁译标记。 */
function* discoverMastodonApplicationShellTargets(root: Node, {url}: AdapterContext): Iterable<Element> {
    if (url.hostname !== 'mastodon.social' || !/^\/@[^/]+(?:\/\d+)?\/?$/u.test(url.pathname)) return;
    const document = root.nodeType === 9 ? root as Document : root.ownerDocument;
    const shell = document?.getElementById('mastodon');
    const validShell = () => Boolean(shell && shell.id === 'mastodon' && shell.parentElement === document?.body &&
        shell.matches('div.app-holder.notranslate') && shell.getAttribute('translate')?.toLowerCase() !== 'no' &&
        shell.getAttribute('data-notranslate') !== 'true' && !hasContentEditableMarker(shell) &&
        !isHiddenTranslationElement(shell));
    if (!validShell() || !shell || (!root.contains(shell) && !shell.contains(root))) return;
    // 已通过 light-DOM 包含关系；外壳内的非元素节点必有元素父级。
    const scanRoot = root.contains(shell) ? shell : root.nodeType === 1 ? root as Element : root.parentElement!;
    const closestParagraph = scanRoot.closest('p');
    const paragraphs = closestParagraph ? [closestParagraph] : scanRoot.querySelectorAll('p');
    for (const paragraph of paragraphs) {
        // 生成器让出后重新读取外壳，不能把刚被宿主移动或重新保护的节点继续放行。
        if (!validShell()) return;
        if (shell.contains(paragraph) && paragraph.matches('.status__content .status__content__text.translate p') &&
            !paragraph.closest('form, nav, aside, header, footer, [role="navigation"], [role="banner"], [role="complementary"]')) {
            yield paragraph;
        }
    }
}

const frozenBuiltinRuleCache = new WeakMap<SiteRulePack, Map<string, TranslationSiteAdapter>>();
const frozenBuiltinTrieCache = new WeakMap<SiteRulePack, PrebuiltHostnameSuffixTrie>();
const frozenBuiltinRuleByIdCache = new WeakMap<SiteRulePack, Map<string, SiteRule>>();

const DECORATED_BUILTIN_EXTRA_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
    'bbc-news': ['data-testid', 'data-fr-translation-owned', 'role', 'tabindex', 'contenteditable', 'href', 'aria-label', 'aria-labelledby'],
    x: ['class', 'data-fr-translation-owned', 'role', 'tabindex', 'contenteditable', 'href', 'aria-label', 'aria-labelledby', 'dir', 'data-slot', 'src', 'poster'],
    'x-protected-chrome': ['class', 'data-fr-translation-owned', 'dir', 'data-testid', 'href', 'alt', 'data-post-avatar', 'role', 'data-base-ui-tooltip-trigger'],
    'facebook-public-post': [
        'id', 'dir', 'role', 'aria-modal', 'aria-labelledby', 'aria-posinset',
        'data-ad-preview', 'data-ad-comet-preview', 'data-fr-translation-owned',
        'tabindex', 'contenteditable', 'href', 'aria-label', 'lang', 'aria-hidden',
        'aria-haspopup', 'aria-expanded', 'data-ad-rendering-role',
    ],
};

function getBuiltinRuleById(builtinPack: SiteRulePack, cacheable: boolean): Map<string, SiteRule> {
    if (cacheable) {
        let cached = frozenBuiltinRuleByIdCache.get(builtinPack);
        if (!cached) {
            cached = new Map(builtinPack.rules.map((rule) => [rule.id, rule]));
            frozenBuiltinRuleByIdCache.set(builtinPack, cached);
        }
        return cached;
    }
    return new Map(builtinPack.rules.map((rule) => [rule.id, rule]));
}

function getBuiltinSiteRuleTrie(builtinPack: SiteRulePack): PrebuiltHostnameSuffixTrie {
    let cached = frozenBuiltinTrieCache.get(builtinPack);
    if (!cached) {
        const entries: IndexedSiteRuleEntry[] = builtinPack.rules.map((rule, order) => ({
            order,
            rule,
            pack: builtinPack,
            isBuiltin: true,
        }));
        cached = buildHostnameSuffixTrie(entries);
        frozenBuiltinTrieCache.set(builtinPack, cached);
    }
    return cached;
}

function decorateBuiltinAdapter(adapter: TranslationSiteAdapter): TranslationSiteAdapter {
    if (adapter.id === 'mastodon') {
        adapter.discoverApplicationShellTargets = discoverMastodonApplicationShellTargets;
        return adapter;
    }
    if (adapter.id === 'man7') {
        adapter.preformattedProse = 'manpage';
        return adapter;
    }
    let decorated = adapter;
    if (adapter.id === 'bbc-news') decorated = withBbcCreditCaptionProtection(adapter);
    else if (adapter.id === 'x') decorated = withXGifLabelProtection(adapter);
    else if (adapter.id === 'x-protected-chrome') decorated = withXProtectedChrome(adapter);
    else if (adapter.id === 'facebook-public-post') {
        decorated = withFacebookPublicPostControlsProtection(
            withFacebookPublicPostReplySummaryProtection(withFacebookPublicPostDialogLabelProtection(adapter)));
    }
    if (decorated !== adapter) {
        const extra = DECORATED_BUILTIN_EXTRA_ATTRIBUTES[adapter.id]!;
        if (Object.getOwnPropertyDescriptor(decorated, 'observedAttributes')?.configurable !== false) {
            let resolvedObserved: string[] | null | undefined;
            Object.defineProperty(decorated, 'observedAttributes', {
                enumerable: true,
                configurable: true,
                get(): string[] | null {
                    if (resolvedObserved === undefined) {
                        const base = adapter.observedAttributes;
                        resolvedObserved = base === null
                            ? null
                            : [...new Set([...(base ?? []), ...extra])];
                    }
                    return resolvedObserved;
                },
            });
        }
        let resolvedDeps: string[] | null | undefined;
        Object.defineProperty(decorated, 'attributeDependencies', {
            enumerable: true,
            configurable: true,
            get(): string[] | null {
                if (resolvedDeps === undefined) {
                    const base = adapter.attributeDependencies;
                    resolvedDeps = base === null || base === undefined
                        ? null
                        : [...new Set([...base, ...extra])];
                }
                return resolvedDeps;
            },
        });
    }
    return decorated;
}

function compileBuiltinRule(builtinPack: SiteRulePack, rule: SiteRule, cacheable: boolean): TranslationSiteAdapter {
    if (!cacheable) return decorateBuiltinAdapter(compileSiteRule(builtinPack, rule));
    let cache = frozenBuiltinRuleCache.get(builtinPack);
    if (!cache) {
        cache = new Map();
        frozenBuiltinRuleCache.set(builtinPack, cache);
    }
    let adapter = cache.get(rule.id);
    if (!adapter) {
        adapter = decorateBuiltinAdapter(compileSiteRule(builtinPack, rule));
        cache.set(rule.id, adapter);
    }
    return adapter;
}

function compileIndexedEntry(entry: IndexedSiteRuleEntry): TranslationSiteAdapter {
    if (entry.isBuiltin) return compileBuiltinRule(entry.pack, entry.rule, isCacheableRulePack(entry.pack));
    return compileCustomRule(entry.pack, entry.rule);
}

function compileCustomRule(pack: SiteRulePack, rule: SiteRule): TranslationSiteAdapter {
    const adapter = compileSiteRule(pack, rule);
    return isBuiltinInheritingRule(rule) ? decorateBuiltinAdapter(adapter) : adapter;
}

/** 构造按主机名后缀倒排的惰性编译索引；同名用户规则整条替换并自动撤销内置专站能力。 */
export function createComposedSiteRuleIndex(
    builtinPack: SiteRulePack,
    settings: SiteAdaptationSettings,
): HostnameSuffixIndex {
    if (!settings.enabled) {
        return new HostnameSuffixIndex([], compileIndexedEntry);
    }
    if (settings.custom.rules.length === 0 && settings.disabledRuleIds.length === 0 && isCacheableRulePack(builtinPack)) {
        return new HostnameSuffixIndex(getBuiltinSiteRuleTrie(builtinPack), compileIndexedEntry);
    }
    const disabled = new Set(settings.disabledRuleIds);
    const merged = new Map<string, {rule: SiteRule; pack: SiteRulePack; isBuiltin: boolean}>();
    for (const rule of builtinPack.rules) {
        merged.set(rule.id, {rule, pack: builtinPack, isBuiltin: true});
    }
    for (const rule of settings.custom.rules) {
        merged.set(rule.id, {
            rule: resolveSiteRuleOverride(settings.custom, rule, (id) => merged.get(id)),
            pack: settings.custom,
            isBuiltin: false,
        });
    }
    const entries: IndexedSiteRuleEntry[] = [];
    let order = 0;
    for (const item of merged.values()) {
        if (disabled.has(item.rule.id)) continue;
        entries.push({order, rule: item.rule, pack: item.pack, isBuiltin: item.isBuiltin});
        order += 1;
    }
    return new HostnameSuffixIndex(entries, compileIndexedEntry);
}

/** 仅按当前 URL 命中的规则编译适配器，保持与全量组合一致的覆盖优先级与声明顺序。 */
export function composeSiteAdaptersForUrl(
    builtinPack: SiteRulePack,
    settings: SiteAdaptationSettings,
    url: URL,
): TranslationSiteAdapter[] {
    if (!settings.enabled) return [];
    const disabled = new Set(settings.disabledRuleIds);
    const cacheable = isCacheableRulePack(builtinPack);
    const builtinIndex = getSiteRuleHostIndex(builtinPack);
    const matchedBuiltin = matchIndexedRulesForUrl(builtinIndex, url);
    if (settings.custom.rules.length === 0) {
        const result: TranslationSiteAdapter[] = [];
        for (const entry of matchedBuiltin) {
            if (!disabled.has(entry.rule.id)) result.push(compileBuiltinRule(builtinPack, entry.rule, cacheable));
        }
        return result;
    }
    const customIds = new Set(settings.custom.rules.map((rule) => rule.id));
    const ordered = new Map<string, {order: number; adapter: TranslationSiteAdapter}>();
    for (const entry of matchedBuiltin) {
        const id = entry.rule.id;
        if (disabled.has(id) || customIds.has(id)) continue;
        ordered.set(id, {order: entry.index, adapter: compileBuiltinRule(builtinPack, entry.rule, cacheable)});
    }
    const customIndex = getSiteRuleHostIndex(settings.custom);
    const builtinRuleById = getBuiltinRuleById(builtinPack, cacheable);
    const findBuiltinBase = (id: string): SiteRuleOverrideBase | undefined => {
        const rule = builtinRuleById.get(id);
        return rule && {pack: builtinPack, rule, isBuiltin: true};
    };
    for (const entry of matchIndexedRulesForUrl(customIndex, url)) {
        const id = entry.rule.id;
        if (disabled.has(id)) continue;
        const builtinOrder = builtinIndex.orderById.get(id);
        ordered.set(id, {
            order: builtinOrder ?? builtinPack.rules.length + entry.index,
            adapter: compileCustomRule(settings.custom, resolveSiteRuleOverride(settings.custom, entry.rule, findBuiltinBase)),
        });
    }
    return [...ordered.values()].sort((left, right) => left.order - right.order).map((item) => item.adapter);
}

/** 用户同名规则整条替换，保留内置位置；新增规则按声明顺序追加。 */
export function composeSiteAdapters(builtinPack: SiteRulePack, settings: SiteAdaptationSettings): TranslationSiteAdapter[] {
    const index = createComposedSiteRuleIndex(builtinPack, settings);
    return index.getEntries().map((entry) => index.getOrCompile(entry));
}

function outermostClosestAnchor(element: Element, selector: string): Element | null {
    let top: Element | null = null;
    try {
        top = element.closest(selector);
        while (top?.parentElement) {
            const higher = top.parentElement.closest(selector);
            if (!higher) break;
            top = higher;
        }
    } catch {
        return null;
    }
    return top;
}

/** 将 :has() 关系选择器的属性变更复验收敛到最外层匹配锚点；未命中时回退至父元素或自身。 */
export function resolveSiteAdapterHasScopeRoots(mutationElement: Element, anchors: readonly string[]): Element[] {
    const roots: Element[] = [];
    for (const anchor of anchors) {
        const matched = outermostClosestAnchor(mutationElement, anchor);
        if (matched && !roots.includes(matched)) roots.push(matched);
    }
    return roots.length > 0 ? roots : [getComposedParent(mutationElement) ?? mutationElement];
}

/** 计算站点属性变更后需要复验的最小安全子树根集合。 */
export function resolveSiteAttributeMutationRoots(
    mutationElement: Element,
    siteAttributes: readonly string[] | null,
    hasScopeAnchors: readonly string[] | null,
    fallbackDocumentRoot: Element,
): Element[] {
    if (siteAttributes !== null) return [getComposedParent(mutationElement) ?? mutationElement];
    if (hasScopeAnchors === null) return [fallbackDocumentRoot];
    return resolveSiteAdapterHasScopeRoots(mutationElement, hasScopeAnchors);
}
