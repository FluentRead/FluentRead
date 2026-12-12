/**
 * @file src/core/site-adaptation/compiler.ts
 * 文件职责：将网站适配 JSON 编译为既有候选引擎使用的适配器，并组合内置与用户规则。
 * 主要内容：编译精确元素禁译覆盖及其动态属性依赖，展开单层模板、预编译域名与路径索引、按规则惰性延迟编译声明式选择器，支持按当前 URL 仅编译匹配规则（composeSiteAdaptersForUrl）并缓存冻结规则包的编译结果，执行自定义整条覆盖；内置 Mastodon 发现应用外壳正文，man7 授予手册准备能力，BBC 保护纯署名图注，Facebook 核验帖子控件，X 保护 GIF 播放器标签；用户覆盖与停用会撤销内置能力。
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
import {withBbcCreditCaptionProtection} from './bbcCreditCaption';
import {withXGifLabelProtection} from './xGifLabel';
import {withXProtectedChrome} from './xProtectedChrome';
import {withFacebookPublicPostDialogLabelProtection} from './facebookPublicPostDialogLabel';
import {withFacebookPublicPostReplySummaryProtection} from './facebookPublicPostReplySummary';
import {withFacebookPublicPostControlsProtection} from './facebookPublicPostControls';
import {createDeclarativeAdapter} from '@/src/core/translation/adapters/declarative';
import {hasContentEditableMarker, isHiddenTranslationElement} from '@/src/core/translation/dom';
import type {AdapterContext, TranslationSiteAdapter} from '@/src/core/translation/types';
import type {SiteAdaptationSettings, SiteContentRule, SiteRecipe, SiteRule, SiteRulePack} from './types';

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

function unique<T>(items: readonly T[], key: (item: T) => string): T[] {
    const seen = new Set<string>();
    return items.filter((item) => {
        const identity = key(item);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
    });
}

function resolveRecipe(pack: SiteRulePack, rule: SiteRule): SiteRecipe {
    const profile = rule.profile ? pack.profiles?.[rule.profile] : undefined;
    // 专站选择器必须先于宽泛的 profile 规则。两者都匹配同一正文节点时，
    // 由专站决定 atomic/splitOnBr，否则 profile 的 main p 会吞掉专站决策。
    const content = unique([...(rule.content ?? []), ...(profile?.content ?? [])],
        (item: SiteContentRule) => JSON.stringify([item.css, item.resolve ?? 'self', item.atomic ?? true, item.splitOnBr ?? false, item.key ?? '']));
    const result: SiteRecipe = {mode: rule.mode ?? profile?.mode ?? 'augment', content};
    for (const key of ['protect', 'exclude', 'watchIgnore', 'forceTranslate', 'omit', 'literalLabels', 'literalTokens'] as const) {
        result[key] = [...new Set([...(profile?.[key] ?? []), ...(rule[key] ?? [])])];
    }
    return result;
}

/** 展开为可独立编辑的规则，不保留对原包模板的隐式依赖。 */
export function resolveSiteRule(pack: SiteRulePack, rule: SiteRule): SiteRule {
    const {profile: _profile, ...standalone} = rule;
    const recipe = resolveRecipe(pack, rule);
    const resolved: SiteRule = {...standalone, mode: recipe.mode};
    // JSON 的可选列表应省略空值，展开后的规则也能通过相同解析边界。
    for (const key of ['content', 'protect', 'exclude', 'watchIgnore', 'forceTranslate', 'omit', 'literalLabels', 'literalTokens'] as const) {
        if (recipe[key]!.length) Object.assign(resolved, {[key]: recipe[key]});
        else delete resolved[key];
    }
    return JSON.parse(JSON.stringify(resolved)) as SiteRule;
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
    return {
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
    // 命令式保护器可读取 JSON 选择器之外的属性；没有显式依赖契约时保留全属性复验。
    if (decorated !== adapter) Object.defineProperty(decorated, 'attributeDependencies', {value: null, configurable: true});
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
    return compileSiteRule(entry.pack, entry.rule);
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
        merged.set(rule.id, {rule, pack: settings.custom, isBuiltin: false});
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
    for (const entry of matchIndexedRulesForUrl(customIndex, url)) {
        const id = entry.rule.id;
        if (disabled.has(id)) continue;
        const builtinOrder = builtinIndex.orderById.get(id);
        ordered.set(id, {
            order: builtinOrder ?? builtinPack.rules.length + entry.index,
            adapter: compileSiteRule(settings.custom, entry.rule),
        });
    }
    return [...ordered.values()].sort((left, right) => left.order - right.order).map((item) => item.adapter);
}

/** 用户同名规则整条替换，保留内置位置；新增规则按声明顺序追加。 */
export function composeSiteAdapters(builtinPack: SiteRulePack, settings: SiteAdaptationSettings): TranslationSiteAdapter[] {
    const index = createComposedSiteRuleIndex(builtinPack, settings);
    return index.getEntries().map((entry) => index.getOrCompile(entry));
}
