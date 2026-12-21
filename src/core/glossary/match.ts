/**
 * @file src/core/glossary/match.ts
 * 文件职责：在翻译请求的文字、语言及网站范围中解析真正命中的术语，并报告可解释的固定译名冲突。
 * 主要内容：共享可解释的语言和网站范围判定、原词重复判断，使用有界正则缓存、Aho-Corasick 多模式单遍自动机、词边界、大小写选项与长词优先；缓存规范化词库与按资格集合编译的多模式自动机（对可变词库核验标量镜像确保原地编辑即时失效），单次扫描同时完成命中、冲突与最长不重叠筛选；非 ASCII 大小写不敏感词条（带音标拉丁、西里尔、希腊文等）以逐码点折叠键（与 /iu 简单折叠同类、UTF-16 长度不变）建立惰性折叠自动机，候选位置再用粘性（y）锚定正则精确复核，大词库单遍线性匹配而不再逐词条正则扫描。
 * 模块边界：属于纯匹配算法，不读取配置、不构建提示词、不进行翻译后的字符串替换；输出实际命中的条目与不重叠范围，供本地预览和请求保护共用。
 */
import {isAsciiText} from '@/src/shared/text/ascii';
import {cleanGlossaryText, isDeeplyFrozenGlossaryLibraries, normalizeGlossaryDomain, normalizeGlossaryIds,
    normalizeGlossaryLanguage, normalizeGlossaryLibraries, type GlossaryEntry, type GlossaryLibrary} from './model';

export interface GlossaryTerm { source: string; target: string }
export interface GlossaryConflict {
    source: string;
    keptTarget: string;
    ignoredTarget: string;
    libraryId: string;
    entryId: string;
}
export interface GlossaryContext {
    text: string | string[];
    sourceLanguage: string;
    targetLanguage: string;
    pageUrl?: string;
    glossaryIds?: string[] | null;
}

interface PreparedScopeContext {
    readonly selected: ReadonlySet<string> | null;
    readonly source: string;
    readonly target: string;
    readonly pageHost: string | null;
}

interface CompiledTermPattern {
    readonly source: string;
    readonly caseSensitive: boolean;
    readonly pattern: RegExp;
    readonly asciiOnly: boolean;
    readonly lower: string;
    readonly firstIsWord: boolean;
    readonly lastIsWord: boolean;
    readonly lastIsSymbol: boolean;
}

interface PreparedSearchText {
    readonly text: string;
    readonly hasAsciiFoldUnicode: boolean;
    lower?: string;
}

interface AcOutput {
    readonly id: number;
    readonly length: number;
    readonly firstIsWord: boolean;
    readonly lastIsWord: boolean;
    readonly lastIsSymbol: boolean;
}

interface AcNode {
    readonly next: Map<number, number>;
    singleCode: number;
    singleNext: number;
    fail: number;
    link: number;
    readonly outputs: AcOutput[];
}

interface AcAutomaton {
    readonly nodes: readonly AcNode[];
    readonly rootAscii: Int32Array;
    readonly rootNonAsciiMask: Uint8Array;
}

interface TermBoundary {
    readonly firstIsWord: boolean;
    readonly lastIsWord: boolean;
    readonly lastIsSymbol: boolean;
}

/** 折叠自动机仅在首次需要时构建；null 表示没有对应词条。 */
interface LazyFoldedIndex {
    readonly ids: readonly number[];
    automaton?: AcAutomaton | null;
}

interface CompiledMultiMatcher {
    readonly sensitiveNodes: AcAutomaton | null;
    readonly insensitiveNodes: AcAutomaton | null;
    readonly sources: readonly string[];
    readonly caseSensitives: readonly boolean[];
    readonly boundaries: readonly (TermBoundary | null)[];
    /** 全部不区分大小写词条；简单小写折叠不能覆盖正文（ſ、K、İ 等）时整套改走折叠自动机。 */
    readonly foldedAll: LazyFoldedIndex;
    /** 非 ASCII/CJK 的不区分大小写词条；简单折叠可覆盖正文时仅这部分需要折叠自动机。 */
    readonly foldedFallback: LazyFoldedIndex;
    readonly stickyPatterns: (RegExp | undefined)[];
}

interface IndexedLibraryEntry {
    readonly libraryId: string;
    readonly entry: GlossaryEntry;
}

interface ScopeCompiledMatcher {
    readonly entries: readonly IndexedLibraryEntry[];
    readonly matcher: CompiledMultiMatcher;
}

interface CachedLibraryState {
    readonly frozen: boolean;
    readonly mirror: readonly unknown[];
    readonly normalized: GlossaryLibrary[];
    readonly scopeMatchers: Map<string, ScopeCompiledMatcher>;
}

const COMPILED_PATTERN_CACHE_LIMIT = 512;
const SCOPE_MATCHER_CACHE_LIMIT = 64;
const MULTI_MATCHER_THRESHOLD = 8;
const compiledPatternCache = new Map<string, CompiledTermPattern>();
const cachedLibraryStates = new WeakMap<readonly GlossaryLibrary[], CachedLibraryState>();
const cachedEntryMatchers = new WeakMap<readonly {source: string; caseSensitive: boolean}[], {
    readonly frozen: boolean;
    readonly sources: readonly string[];
    readonly caseSensitives: readonly boolean[];
    readonly matcher: CompiledMultiMatcher;
}>();
const CANONICAL_DOMAIN_PATTERN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
// ASCII 与 CJK 字符的简单小写折叠与 UTF-16 偏移严格一一对应（排除 ſ/K 折叠由 hasAsciiFoldUnicode 守卫）。
const SIMPLE_FOLD_SAFE_PATTERN = /^[\x00-\x7f\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]+$/u;

function parsePageHost(pageUrl: string | undefined): string | null {
    if (!pageUrl) return null;
    try {
        const url = new URL(pageUrl);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        return url.hostname.toLowerCase().replace(/\.$/u, '');
    } catch {
        return null;
    }
}

function prepareScopeContext(context: GlossaryContext): PreparedScopeContext {
    const selectedIds = normalizeGlossaryIds(context.glossaryIds);
    return {
        selected: selectedIds ? new Set(selectedIds) : null,
        source: normalizeGlossaryLanguage(context.sourceLanguage),
        target: normalizeGlossaryLanguage(context.targetLanguage),
        pageHost: parsePageHost(context.pageUrl),
    };
}

function languageMatches(rule: string, actual: string): boolean {
    return !rule || rule === actual || actual.startsWith(`${rule}-`);
}

function domainMatchesHost(domains: readonly string[], pageHost: string | null): boolean {
    if (!domains.length) return true;
    if (!pageHost) return false;
    return domains.some((domain) => {
        const rule = domain.length <= 253 && CANONICAL_DOMAIN_PATTERN.test(domain)
            ? domain : normalizeGlossaryDomain(domain);
        if (!rule) return false;
        if (rule.startsWith('*.')) return pageHost.endsWith(`.${rule.slice(2)}`);
        return pageHost === rule || pageHost.endsWith(`.${rule}`);
    });
}

function getScopeReasonPrepared(
    library: GlossaryLibrary,
    context: PreparedScopeContext,
    alreadyNormalized = false,
): 'disabled' | 'selection' | 'source' | 'target' | 'website' | 'empty' | 'eligible' {
    if (!library.enabled) return 'disabled';
    if (context.selected && !context.selected.has(library.id)) return 'selection';
    const sourceRule = alreadyNormalized ? library.sourceLanguage : normalizeGlossaryLanguage(library.sourceLanguage);
    if (context.source && !languageMatches(sourceRule, context.source)) return 'source';
    const targetRule = alreadyNormalized ? library.targetLanguage : normalizeGlossaryLanguage(library.targetLanguage);
    if (!languageMatches(targetRule, context.target)) return 'target';
    if (!domainMatchesHost(library.domains, context.pageHost)) return 'website';
    return library.entries.length ? 'eligible' : 'empty';
}

/** 与实际请求共用范围判定，界面可解释未参与匹配的原因，不另写一套近似规则。 */
export function getGlossaryScopeReason(library: GlossaryLibrary, context: GlossaryContext):
    'disabled' | 'selection' | 'source' | 'target' | 'website' | 'empty' | 'eligible' {
    return getScopeReasonPrepared(library, prepareScopeContext(context));
}

/** 大小写敏感且拼写不同的词可以并存；其余同源词沿用请求中的优先级规则。 */
export function glossarySourcesOverlap(a: {source: string; caseSensitive: boolean}, b: {source: string; caseSensitive: boolean}): boolean {
    const left = cleanGlossaryText(a.source);
    const right = cleanGlossaryText(b.source);
    return left === right || ((!a.caseSensitive || !b.caseSensitive) && left.toLowerCase() === right.toLowerCase());
}

function isAsciiWordCode(code: number): boolean {
    return (code >= 0x30 && code <= 0x39)
        || (code >= 0x41 && code <= 0x5a)
        || (code >= 0x61 && code <= 0x7a)
        || code === 0x5f;
}

function isBmpCjkCode(code: number): boolean {
    return (code >= 0x3040 && code <= 0x30ff)
        || (code >= 0x3400 && code <= 0x9fff)
        || (code >= 0xac00 && code <= 0xd7af);
}

function isWordCharacter(character: string): boolean {
    const code = character.charCodeAt(0);
    if (code < 0x80) return isAsciiWordCode(code);
    if (isBmpCjkCode(code)) return false;
    return /^[\p{L}\p{N}\p{M}_]$/u.test(character)
        && !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(character);
}

function isWordCharBefore(text: string, index: number): boolean {
    if (index <= 0) return false;
    const code = text.charCodeAt(index - 1);
    if (code < 0x80) return isAsciiWordCode(code);
    if (isBmpCjkCode(code)) return false;
    return isWordCharacter(codePointBefore(text, index));
}

function isWordCharAt(text: string, index: number): boolean {
    if (index >= text.length) return false;
    const code = text.charCodeAt(index);
    if (code < 0x80) return isAsciiWordCode(code);
    if (isBmpCjkCode(code)) return false;
    return isWordCharacter(codePointAtIndex(text, index));
}

function isTrailingTermSymbol(character: string): boolean {
    return character === '+' || character === '#';
}

function isSymbolEndBlockedAt(text: string, index: number): boolean {
    if (index >= text.length) return false;
    const code = text.charCodeAt(index);
    return code === 0x2b || code === 0x23 || isWordCharAt(text, index);
}

function hasValidTermBoundaries(
    text: string,
    start: number,
    end: number,
    firstIsWord: boolean,
    lastIsWord: boolean,
    lastIsSymbol: boolean,
): boolean {
    return (!firstIsWord || !isWordCharBefore(text, start))
        && (!lastIsWord || !isWordCharAt(text, end))
        && (!lastIsSymbol || !isSymbolEndBlockedAt(text, end));
}

function codePointBefore(text: string, index: number): string {
    const last = text.charCodeAt(index - 1);
    const start = last >= 0xdc00 && last <= 0xdfff && index > 1
        && text.charCodeAt(index - 2) >= 0xd800 && text.charCodeAt(index - 2) <= 0xdbff
        ? index - 2 : index - 1;
    return text.slice(start, index);
}

function codePointAtIndex(text: string, index: number): string {
    return String.fromCodePoint(text.codePointAt(index)!);
}

function getCompiledTermPattern(source: string, caseSensitive: boolean): CompiledTermPattern {
    const key = `${caseSensitive ? '1' : '0'}\0${source}`;
    const cached = compiledPatternCache.get(key);
    if (cached) {
        compiledPatternCache.delete(key);
        compiledPatternCache.set(key, cached);
        return cached;
    }
    const needle = escapeRegExpSource(source);
    const asciiOnly = isAsciiText(source);
    const firstIsWord = isWordCharacter(codePointAtIndex(source, 0));
    const lastChar = codePointBefore(source, source.length);
    const compiled: CompiledTermPattern = {
        source,
        caseSensitive,
        pattern: new RegExp(needle, caseSensitive ? 'gu' : 'giu'),
        asciiOnly,
        lower: asciiOnly && !caseSensitive ? source.toLowerCase() : '',
        firstIsWord,
        lastIsWord: isWordCharacter(lastChar),
        lastIsSymbol: firstIsWord && isTrailingTermSymbol(lastChar),
    };
    if (compiledPatternCache.size >= COMPILED_PATTERN_CACHE_LIMIT) {
        compiledPatternCache.delete(compiledPatternCache.keys().next().value!);
    }
    compiledPatternCache.set(key, compiled);
    return compiled;
}

function prepareSearchText(text: string): PreparedSearchText {
    // 整个 Unicode 仅有 U+017F (ſ) 与 U+212A (K) 会在 /iu 下折叠到 ASCII；不含二者时 ASCII 小写预筛无漏判。
    return {text, hasAsciiFoldUnicode: text.includes('\u017f') || text.includes('\u212a')};
}

function mayContainTerm(prepared: PreparedSearchText, compiled: CompiledTermPattern): boolean {
    if (compiled.caseSensitive) return prepared.text.includes(compiled.source);
    if (compiled.asciiOnly && !prepared.hasAsciiFoldUnicode) {
        prepared.lower ??= prepared.text.toLowerCase();
        return prepared.lower.includes(compiled.lower);
    }
    return true;
}

type GlossaryRange = {start: number; end: number};

/** 回调可从已占用范围之后继续，避免一次无效命中消耗后续可用的重叠命中。 */
function scanGlossaryRanges(
    prepared: PreparedSearchText,
    source: string,
    caseSensitive: boolean,
    accept: (range: GlossaryRange) => number | void,
): void {
    if (!source) return;
    const compiled = getCompiledTermPattern(source, caseSensitive);
    if (!mayContainTerm(prepared, compiled)) return;
    const {text} = prepared;
    const {pattern, firstIsWord, lastIsWord, lastIsSymbol} = compiled;
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
        const start = match.index;
        const end = start + match[0].length;
        if (hasValidTermBoundaries(text, start, end, firstIsWord, lastIsWord, lastIsSymbol)) {
            pattern.lastIndex = accept({start, end}) ?? end;
        } else pattern.lastIndex = start + codePointAtIndex(text, start).length;
    }
}

function buildAcAutomaton(patterns: readonly {id: number; pattern: string; firstIsWord: boolean; lastIsWord: boolean; lastIsSymbol: boolean}[]): AcAutomaton {
    const nodes: AcNode[] = [{next: new Map(), singleCode: -1, singleNext: 0, fail: 0, link: 0, outputs: []}];
    for (const item of patterns) {
        let state = 0;
        const {pattern} = item;
        for (let i = 0; i < pattern.length; i += 1) {
            const code = pattern.charCodeAt(i);
            let next = nodes[state]!.next.get(code);
            if (next === undefined) {
                next = nodes.length;
                nodes[state]!.next.set(code, next);
                nodes.push({next: new Map(), singleCode: -1, singleNext: 0, fail: 0, link: 0, outputs: []});
            }
            state = next;
        }
        nodes[state]!.outputs.push({
            id: item.id,
            length: pattern.length,
            firstIsWord: item.firstIsWord,
            lastIsWord: item.lastIsWord,
            lastIsSymbol: item.lastIsSymbol,
        });
    }
    const queue: number[] = [];
    const rootAscii = new Int32Array(128);
    const rootNonAsciiMask = new Uint8Array(64);
    for (const [code, child] of nodes[0]!.next) {
        queue.push(child);
        if (code < 128) rootAscii[code] = child;
        else rootNonAsciiMask[code & 63] = 1;
    }
    for (let head = 0; head < queue.length; head += 1) {
        const state = queue[head]!;
        const stateNode = nodes[state]!;
        if (stateNode.next.size === 1) {
            const [singleCode, singleNext] = stateNode.next.entries().next().value!;
            stateNode.singleCode = singleCode;
            stateNode.singleNext = singleNext;
        }
        for (const [code, child] of stateNode.next) {
            queue.push(child);
            let fallback = stateNode.fail;
            while (fallback !== 0 && !nodes[fallback]!.next.has(code)) fallback = nodes[fallback]!.fail;
            const failState = nodes[fallback]!.next.get(code) ?? 0;
            const childNode = nodes[child]!;
            childNode.fail = failState;
            childNode.link = nodes[failState]!.outputs.length ? failState : nodes[failState]!.link;
        }
    }
    return {nodes, rootAscii, rootNonAsciiMask};
}

function escapeRegExpSource(source: string): string {
    return source.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function compileMultiMatcher(entries: readonly {source: string; caseSensitive: boolean}[]): CompiledMultiMatcher {
    const sensitivePatterns: Array<{id: number; pattern: string} & TermBoundary> = [];
    const insensitivePatterns: Array<{id: number; pattern: string} & TermBoundary> = [];
    const insensitiveIds: number[] = [];
    const regexFallbackIds: number[] = [];
    const sources: string[] = [];
    const caseSensitives: boolean[] = [];
    const boundaries: Array<TermBoundary | null> = [];

    for (let id = 0; id < entries.length; id += 1) {
        const {source, caseSensitive} = entries[id]!;
        sources.push(source);
        caseSensitives.push(caseSensitive);
        if (!source) {
            boundaries.push(null);
            continue;
        }
        const firstIsWord = isWordCharacter(codePointAtIndex(source, 0));
        const lastChar = codePointBefore(source, source.length);
        const boundary = {
            firstIsWord,
            lastIsWord: isWordCharacter(lastChar),
            lastIsSymbol: firstIsWord && isTrailingTermSymbol(lastChar),
        };
        boundaries.push(boundary);
        if (caseSensitive) {
            sensitivePatterns.push({id, pattern: source, ...boundary});
        } else if (SIMPLE_FOLD_SAFE_PATTERN.test(source)) {
            insensitivePatterns.push({id, pattern: source.toLowerCase(), ...boundary});
            insensitiveIds.push(id);
        } else {
            regexFallbackIds.push(id);
        }
    }
    return {
        sensitiveNodes: sensitivePatterns.length ? buildAcAutomaton(sensitivePatterns) : null,
        insensitiveNodes: insensitivePatterns.length ? buildAcAutomaton(insensitivePatterns) : null,
        sources,
        caseSensitives,
        boundaries,
        foldedAll: {ids: [...insensitiveIds, ...regexFallbackIds]},
        foldedFallback: {ids: regexFallbackIds},
        stickyPatterns: [],
    };
}

function isSingleCodePointText(text: string): boolean {
    return text.length === 1 || (text.length === 2 && text.codePointAt(0)! > 0xffff);
}

const FOLD_KEY_CACHE_LIMIT = 4096;
const foldKeyCache = new Map<string, string>();

/**
 * 逐码点折叠键：先尝试单码点大写再转小写，使 ſ→s、K→k、ς→σ、ẞ→ß 与 /iu 的简单折叠落在同一键上。
 * 键只用于召回候选（可能略多于正则），UTF-16 长度必须与原字符一致，保证折叠正文与原文偏移一一对应。
 */
function foldCodePointKey(character: string): string {
    const cached = foldKeyCache.get(character);
    if (cached !== undefined) return cached;
    const upper = character.toUpperCase();
    const base = isSingleCodePointText(upper) ? upper : character;
    const lower = base.toLowerCase();
    const candidate = isSingleCodePointText(lower) ? lower : base;
    const key = candidate.length === character.length ? candidate : character;
    if (foldKeyCache.size >= FOLD_KEY_CACHE_LIMIT) foldKeyCache.clear();
    foldKeyCache.set(character, key);
    return key;
}

function foldSearchText(text: string): string {
    if (isAsciiText(text)) return text.toLowerCase();
    let folded = '';
    for (const character of text) folded += foldCodePointKey(character);
    return folded;
}

function getFoldedAutomaton(matcher: CompiledMultiMatcher, index: LazyFoldedIndex): AcAutomaton | null {
    if (index.automaton === undefined) {
        index.automaton = index.ids.length
            ? buildAcAutomaton(index.ids.map(id => ({
                id,
                pattern: foldSearchText(matcher.sources[id]!),
                ...matcher.boundaries[id]!,
            })))
            : null;
    }
    return index.automaton;
}

/** 折叠键召回的候选必须通过粘性正则（/iuy）在起点精确复核，结果与逐词条 /iu 扫描一致。 */
function confirmFoldedCandidate(matcher: CompiledMultiMatcher, id: number, text: string, start: number): boolean {
    const sticky = matcher.stickyPatterns[id] ??= new RegExp(escapeRegExpSource(matcher.sources[id]!), 'iuy');
    sticky.lastIndex = start;
    return sticky.test(text);
}

function scanFoldedTerms(
    prepared: PreparedSearchText,
    matcher: CompiledMultiMatcher,
    index: LazyFoldedIndex,
    record: (id: number, start: number, end: number) => void,
): void {
    const automaton = getFoldedAutomaton(matcher, index);
    if (!automaton) return;
    const {text} = prepared;
    runAcScan(automaton, text, foldSearchText(text), (id, start, end) => {
        if (confirmFoldedCandidate(matcher, id, text, start)) record(id, start, end);
    });
}

function runAcScan(
    automaton: AcAutomaton,
    originalText: string,
    scanText: string,
    record: (id: number, start: number, end: number) => void,
): void {
    const {nodes, rootAscii, rootNonAsciiMask} = automaton;
    const rootNext = nodes[0]!.next;
    let state = 0;
    const length = scanText.length;
    for (let i = 0; i < length; i += 1) {
        const code = scanText.charCodeAt(i);
        if (state === 0) {
            if (code < 128) state = rootAscii[code]!;
            else if (rootNonAsciiMask[code & 63]) state = rootNext.get(code) ?? 0;
        } else {
            let cur = nodes[state]!;
            let next = cur.singleCode >= 0
                ? (code === cur.singleCode ? cur.singleNext : undefined)
                : cur.next.get(code);
            while (next === undefined) {
                state = cur.fail;
                if (state === 0) {
                    next = code < 128
                        ? rootAscii[code]!
                        : (rootNonAsciiMask[code & 63] ? rootNext.get(code) ?? 0 : 0);
                    break;
                }
                cur = nodes[state]!;
                next = cur.singleCode >= 0
                    ? (code === cur.singleCode ? cur.singleNext : undefined)
                    : cur.next.get(code);
            }
            state = next;
        }
        const node = nodes[state]!;
        let outState = node.outputs.length ? state : node.link;
        while (outState !== 0) {
            const outputs = nodes[outState]!.outputs;
            for (let k = 0; k < outputs.length; k += 1) {
                const output = outputs[k]!;
                const start = i + 1 - output.length;
                const end = i + 1;
                if (hasValidTermBoundaries(originalText, start, end, output.firstIsWord, output.lastIsWord, output.lastIsSymbol)) {
                    record(output.id, start, end);
                }
            }
            outState = nodes[outState]!.link;
        }
    }
}

function collectMultiMatches(
    prepared: PreparedSearchText,
    matcher: CompiledMultiMatcher,
): Map<number, number[]> {
    const hits = new Map<number, number[]>();
    const record = (id: number, start: number, end: number) => {
        const list = hits.get(id);
        if (list) list.push(start, end);
        else hits.set(id, [start, end]);
    };
    if (matcher.sensitiveNodes) {
        runAcScan(matcher.sensitiveNodes, prepared.text, prepared.text, record);
    }
    let simpleFoldCoversText = false;
    if (matcher.insensitiveNodes) {
        prepared.lower ??= prepared.text.toLowerCase();
        simpleFoldCoversText = !prepared.hasAsciiFoldUnicode && prepared.lower.length === prepared.text.length;
        if (simpleFoldCoversText) runAcScan(matcher.insensitiveNodes, prepared.text, prepared.lower, record);
    }
    // 简单小写折叠不能覆盖正文时，全部不区分大小写词条（含 ASCII 词条）交给折叠自动机；否则只处理非简单折叠词条。
    const needsFullFold = matcher.insensitiveNodes !== null && !simpleFoldCoversText;
    scanFoldedTerms(prepared, matcher, needsFullFold ? matcher.foldedAll : matcher.foldedFallback, record);
    return hits;
}

function getCachedEntryMatcher(entries: readonly {source: string; caseSensitive: boolean}[]): CompiledMultiMatcher {
    const cached = cachedEntryMatchers.get(entries);
    if (cached) {
        if (cached.frozen) return cached.matcher;
        if (cached.sources.length === entries.length) {
            let same = true;
            for (let i = 0; i < entries.length; i += 1) {
                if (entries[i]!.source !== cached.sources[i] || entries[i]!.caseSensitive !== cached.caseSensitives[i]) {
                    same = false;
                    break;
                }
            }
            if (same) return cached.matcher;
        }
    }
    const frozen = Object.isFrozen(entries) && entries.every(entry => Object.isFrozen(entry));
    const matcher = compileMultiMatcher(entries);
    cachedEntryMatchers.set(entries, {
        frozen,
        sources: matcher.sources,
        caseSensitives: matcher.caseSensitives,
        matcher,
    });
    return matcher;
}

function findOccupiedInsertIndex(occupied: readonly GlossaryRange[], start: number): number {
    let low = 0;
    let high = occupied.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (occupied[mid]!.end <= start) low = mid + 1;
        else high = mid;
    }
    return low;
}

function selectLongestNonOverlappingMatches<T extends {source: string}>(
    hits: ReadonlyMap<number, readonly number[]>,
    orderedIds: readonly number[],
    getEntry: (id: number) => T,
): Array<{start: number; end: number; entry: T}> {
    const occupied: GlossaryRange[] = [];
    const matches: {start: number; end: number; entry: T}[] = [];
    for (const id of orderedIds) {
        const ranges = hits.get(id)!;
        const entry = getEntry(id);
        for (let i = 0; i < ranges.length; i += 2) {
            const start = ranges[i]!;
            const end = ranges[i + 1]!;
            const index = findOccupiedInsertIndex(occupied, start);
            if (index < occupied.length && occupied[index]!.start < end) continue;
            occupied.splice(index, 0, {start, end});
            matches.push({start, end, entry});
        }
    }
    return matches.length > 1 ? matches.sort((a, b) => a.start - b.start) : matches;
}

/** 先占用长短语，预览和实际保护共用完全相同的不重叠范围。 */
export function findGlossaryMatches<T extends {source: string; target: string; caseSensitive: boolean}>(text: string, entries: readonly T[]) {
    if (!entries.length) return [];
    const prepared = prepareSearchText(text);
    if (entries.length >= MULTI_MATCHER_THRESHOLD) {
        const matcher = getCachedEntryMatcher(entries);
        const hits = collectMultiMatches(prepared, matcher);
        if (!hits.size) return [];
        const matchedIds = [...hits.keys()].sort((a, b) => entries[b]!.source.length - entries[a]!.source.length || a - b);
        return selectLongestNonOverlappingMatches(hits, matchedIds, id => entries[id]!);
    }
    const ordered = entries.length > 1 ? [...entries].sort((a, b) => b.source.length - a.source.length) : entries;
    const occupied: GlossaryRange[] = [];
    const matches: {start: number; end: number; entry: T}[] = [];
    for (const entry of ordered) {
        scanGlossaryRanges(prepared, entry.source, entry.caseSensitive, range => {
            const index = findOccupiedInsertIndex(occupied, range.start);
            if (index < occupied.length && occupied[index]!.start < range.end) {
                return occupied[index]!.end;
            }
            occupied.splice(index, 0, range);
            matches.push({...range, entry});
        });
    }
    return matches.length > 1 ? matches.sort((a, b) => a.start - b.start) : matches;
}

function buildLibraryMirror(libraries: readonly GlossaryLibrary[]): unknown[] {
    const mirror: unknown[] = [libraries.length];
    for (let i = 0; i < libraries.length; i += 1) {
        const lib = libraries[i];
        const domains = Array.isArray(lib?.domains) ? lib.domains : undefined;
        const entries = Array.isArray(lib?.entries) ? lib.entries : undefined;
        const domainsLen = domains ? domains.length : 0;
        const entriesLen = entries ? entries.length : 0;
        mirror.push(lib?.id, lib?.enabled, lib?.sourceLanguage, lib?.targetLanguage, domainsLen);
        if (domains) {
            for (let d = 0; d < domainsLen; d += 1) mirror.push(domains[d]);
        }
        mirror.push(entriesLen);
        if (entries) {
            for (let e = 0; e < entriesLen; e += 1) {
                const entry = entries[e];
                mirror.push(entry?.id, entry?.source, entry?.target, entry?.caseSensitive);
            }
        }
    }
    return mirror;
}

function mirrorMatchesLibraries(mirror: readonly unknown[], libraries: readonly GlossaryLibrary[]): boolean {
    let cursor = 0;
    if (mirror[cursor++] !== libraries.length) return false;
    for (let i = 0; i < libraries.length; i += 1) {
        const lib = libraries[i];
        const domains = Array.isArray(lib?.domains) ? lib.domains : undefined;
        const entries = Array.isArray(lib?.entries) ? lib.entries : undefined;
        const domainsLen = domains ? domains.length : 0;
        const entriesLen = entries ? entries.length : 0;
        if (mirror[cursor++] !== lib?.id || mirror[cursor++] !== lib?.enabled
            || mirror[cursor++] !== lib?.sourceLanguage || mirror[cursor++] !== lib?.targetLanguage
            || mirror[cursor++] !== domainsLen) return false;
        if (domains) {
            for (let d = 0; d < domainsLen; d += 1) {
                if (mirror[cursor++] !== domains[d]) return false;
            }
        }
        if (mirror[cursor++] !== entriesLen) return false;
        if (entries) {
            for (let e = 0; e < entriesLen; e += 1) {
                const entry = entries[e];
                if (mirror[cursor++] !== entry?.id || mirror[cursor++] !== entry?.source
                    || mirror[cursor++] !== entry?.target || mirror[cursor++] !== entry?.caseSensitive) return false;
            }
        }
    }
    return true;
}

function getCachedLibraryState(libraries: readonly GlossaryLibrary[]): CachedLibraryState {
    const cached = cachedLibraryStates.get(libraries);
    if (cached && (cached.frozen || mirrorMatchesLibraries(cached.mirror, libraries))) {
        return cached;
    }
    const normalized = normalizeGlossaryLibraries(libraries);
    const frozen = isDeeplyFrozenGlossaryLibraries(libraries);
    const mirror = frozen ? [] : buildLibraryMirror(libraries);
    const state: CachedLibraryState = {frozen, mirror, normalized, scopeMatchers: new Map()};
    cachedLibraryStates.set(libraries, state);
    return state;
}

function getScopeMatcher(
    state: CachedLibraryState,
    eligibleLibraries: readonly GlossaryLibrary[],
    scopeKey: string,
): ScopeCompiledMatcher {
    let compiled = state.scopeMatchers.get(scopeKey);
    if (!compiled) {
        const entries: IndexedLibraryEntry[] = [];
        for (const library of eligibleLibraries) {
            for (const entry of library.entries) {
                entries.push({libraryId: library.id, entry});
            }
        }
        compiled = {
            entries,
            matcher: compileMultiMatcher(entries.map(item => item.entry)),
        };
        if (state.scopeMatchers.size >= SCOPE_MATCHER_CACHE_LIMIT) {
            state.scopeMatchers.delete(state.scopeMatchers.keys().next().value!);
        }
        state.scopeMatchers.set(scopeKey, compiled);
    }
    return compiled;
}

export function resolveGlossaryEntries(libraries: readonly GlossaryLibrary[], context: GlossaryContext): {
    terms: {source: string; target: string; caseSensitive: boolean}[]; conflicts: GlossaryConflict[];
} {
    // 配置词条可以清洗；请求正文只比较规范写法，不能删除中间字符后制造虚假的术语命中。
    const preparedTexts = (Array.isArray(context.text) ? context.text : [context.text])
        .map(text => prepareSearchText(typeof text === 'string' ? (isAsciiText(text) ? text : text.normalize('NFC')) : ''));
    const scope = prepareScopeContext(context);
    const libraryState = getCachedLibraryState(libraries);
    const eligibleLibraries: GlossaryLibrary[] = [];
    const eligibleIndices: number[] = [];
    for (let i = 0; i < libraryState.normalized.length; i += 1) {
        const library = libraryState.normalized[i]!;
        if (getScopeReasonPrepared(library, scope, true) === 'eligible') {
            eligibleLibraries.push(library);
            eligibleIndices.push(i);
        }
    }
    if (!eligibleLibraries.length) return {terms: [], conflicts: []};

    const scopeKey = eligibleIndices.join(',');
    const scopeMatcher = getScopeMatcher(libraryState, eligibleLibraries, scopeKey);
    const perTextHits = preparedTexts.map(prepared => collectMultiMatches(prepared, scopeMatcher.matcher));

    const matchedIdsSet = new Set<number>();
    for (const hits of perTextHits) {
        for (const id of hits.keys()) matchedIdsSet.add(id);
    }
    if (!matchedIdsSet.size) return {terms: [], conflicts: []};

    const matchedIds = [...matchedIdsSet].sort((a, b) => a - b);
    const chosen: Array<{id: number; term: GlossaryTerm; caseSensitive: boolean}> = [];
    const exactSources = new Map<string, number>();
    const foldedSources = new Map<string, number>();
    const insensitiveSources = new Map<string, number>();
    const conflicts: GlossaryConflict[] = [];

    for (const id of matchedIds) {
        const {libraryId, entry} = scopeMatcher.entries[id]!;
        const term = {source: entry.source, target: entry.target};
        const folded = entry.source.toLowerCase();
        const previousIndex = entry.caseSensitive
            ? exactSources.get(entry.source) ?? insensitiveSources.get(folded)
            : foldedSources.get(folded);
        const previous = previousIndex === undefined ? undefined : chosen[previousIndex];
        if (previous) {
            if (previous.term.target !== term.target) {
                conflicts.push({
                    source: entry.source,
                    keptTarget: previous.term.target || previous.term.source,
                    ignoredTarget: term.target || term.source,
                    libraryId,
                    entryId: entry.id,
                });
            }
        } else {
            const index = chosen.length;
            chosen.push({id, term, caseSensitive: entry.caseSensitive});
            exactSources.set(entry.source, index);
            if (!foldedSources.has(folded)) foldedSources.set(folded, index);
            if (!entry.caseSensitive) insensitiveSources.set(folded, index);
        }
    }

    const candidatesById = new Map<number, {source: string; target: string; caseSensitive: boolean}>();
    const candidates: Array<{source: string; target: string; caseSensitive: boolean}> = [];
    for (const item of chosen) {
        const candidate = {...item.term, caseSensitive: item.caseSensitive};
        candidatesById.set(item.id, candidate);
        candidates.push(candidate);
    }

    const usedCandidates = new Set<{source: string; target: string; caseSensitive: boolean}>();
    for (let t = 0; t < preparedTexts.length; t += 1) {
        const hits = perTextHits[t]!;
        if (!hits.size) continue;
        const survivingIds: number[] = [];
        for (const item of chosen) {
            if (hits.has(item.id)) survivingIds.push(item.id);
        }
        if (!survivingIds.length) continue;
        survivingIds.sort((a, b) => candidatesById.get(b)!.source.length - candidatesById.get(a)!.source.length || a - b);
        const selected = selectLongestNonOverlappingMatches(
            hits,
            survivingIds,
            id => candidatesById.get(id)!,
        );
        for (const match of selected) usedCandidates.add(match.entry);
    }

    return {
        terms: candidates.filter(term => usedCandidates.has(term)).sort((a, b) => b.source.length - a.source.length),
        conflicts,
    };
}

export function resolveGlossary(libraries: readonly GlossaryLibrary[], context: GlossaryContext): {
    terms: GlossaryTerm[]; conflicts: GlossaryConflict[];
} {
    const result = resolveGlossaryEntries(libraries, context);
    return {terms: result.terms.map(({source, target}) => ({source, target: target || source})), conflicts: result.conflicts};
}
