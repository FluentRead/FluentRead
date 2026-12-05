/**
 * @file src/core/glossary/match.ts
 * 文件职责：在翻译请求的文字、语言及网站范围中解析真正命中的术语，并报告可解释的固定译名冲突。
 * 主要内容：共享可解释的语言和网站范围判定、原词重复判断，使用有界正则缓存、ASCII 快速预筛、词边界、大小写选项与长词优先；单次解析提升上下文与深度冻结词库复用，跳过无效及已占用范围后继续检索，局部同源索引保留库与条目优先级。
 * 模块边界：属于纯匹配算法，不读取配置、不构建提示词、不进行翻译后的字符串替换；输出实际命中的条目与不重叠范围，供本地预览和请求保护共用。
 */
import {cleanGlossaryText, normalizeGlossaryDomain, normalizeGlossaryIds, normalizeGlossaryLanguage,
    normalizeGlossaryLibraries, type GlossaryLibrary} from './model';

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
}

interface PreparedSearchText {
    readonly text: string;
    readonly hasAsciiFoldUnicode: boolean;
    lower?: string;
}

const COMPILED_PATTERN_CACHE_LIMIT = 2048;
const compiledPatternCache = new Map<string, CompiledTermPattern>();
const frozenNormalizedLibraries = new WeakMap<readonly GlossaryLibrary[], GlossaryLibrary[]>();
const CANONICAL_DOMAIN_PATTERN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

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

function getScopeReasonPrepared(library: GlossaryLibrary, context: PreparedScopeContext):
    'disabled' | 'selection' | 'source' | 'target' | 'website' | 'empty' | 'eligible' {
    if (!library.enabled) return 'disabled';
    if (context.selected && !context.selected.has(library.id)) return 'selection';
    if (context.source && !languageMatches(normalizeGlossaryLanguage(library.sourceLanguage), context.source)) return 'source';
    if (!languageMatches(normalizeGlossaryLanguage(library.targetLanguage), context.target)) return 'target';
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

function isWordCharacter(character: string): boolean {
    if (!character) return false;
    const code = character.charCodeAt(0);
    if (code < 0x80) {
        return (code >= 0x30 && code <= 0x39)
            || (code >= 0x41 && code <= 0x5a)
            || (code >= 0x61 && code <= 0x7a)
            || code === 0x5f;
    }
    return /^[\p{L}\p{N}\p{M}_]$/u.test(character)
        && !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(character);
}

function codePointBefore(text: string, index: number): string {
    if (index <= 0) return '';
    const last = text.charCodeAt(index - 1);
    const start = last >= 0xdc00 && last <= 0xdfff && index > 1
        && text.charCodeAt(index - 2) >= 0xd800 && text.charCodeAt(index - 2) <= 0xdbff
        ? index - 2 : index - 1;
    return text.slice(start, index);
}

function codePointAtIndex(text: string, index: number): string {
    return index < text.length ? String.fromCodePoint(text.codePointAt(index)!) : '';
}

function isAsciiString(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        if (value.charCodeAt(index) >= 0x80) return false;
    }
    return true;
}

function getCompiledTermPattern(source: string, caseSensitive: boolean): CompiledTermPattern {
    const key = `${caseSensitive ? '1' : '0'}\0${source}`;
    const cached = compiledPatternCache.get(key);
    if (cached) return cached;
    const needle = source.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const asciiOnly = isAsciiString(source);
    const compiled: CompiledTermPattern = {
        source,
        caseSensitive,
        pattern: new RegExp(needle, caseSensitive ? 'gu' : 'giu'),
        asciiOnly,
        lower: asciiOnly && !caseSensitive ? source.toLowerCase() : '',
        firstIsWord: isWordCharacter(codePointAtIndex(source, 0)),
        lastIsWord: isWordCharacter(codePointBefore(source, source.length)),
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

/** 回调可从已占用范围之后继续，避免一次无效命中消耗后续可用的重叠命中；返回 -1 立即中止扫描。 */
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
    const {pattern, firstIsWord, lastIsWord} = compiled;
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
        const start = match.index;
        const end = start + match[0].length;
        if ((!firstIsWord || !isWordCharacter(codePointBefore(text, start)))
            && (!lastIsWord || !isWordCharacter(codePointAtIndex(text, end)))) {
            const nextIndex = accept({start, end});
            if (nextIndex === -1) return;
            pattern.lastIndex = nextIndex ?? end;
        } else pattern.lastIndex = start + codePointAtIndex(text, start).length;
    }
}

function hasGlossaryRange(prepared: PreparedSearchText, source: string, caseSensitive: boolean): boolean {
    let found = false;
    scanGlossaryRanges(prepared, source, caseSensitive, () => {
        found = true;
        return -1;
    });
    return found;
}

/** 返回原文 UTF-16 范围，大小写匹配不会因 Unicode 小写展开改变偏移。 */
export function findGlossaryRanges(text: string, source: string, caseSensitive: boolean): GlossaryRange[] {
    const ranges: GlossaryRange[] = [];
    scanGlossaryRanges(prepareSearchText(text), source, caseSensitive, range => {ranges.push(range);});
    return ranges;
}

/** 先占用长短语，预览和实际保护共用完全相同的不重叠范围。 */
export function findGlossaryMatches<T extends {source: string; target: string; caseSensitive: boolean}>(text: string, entries: readonly T[]) {
    if (!entries.length) return [];
    const prepared = prepareSearchText(text);
    const ordered = entries.length > 1 ? [...entries].sort((a, b) => b.source.length - a.source.length) : entries;
    const used = new Uint8Array(text.length);
    const matches: {start: number; end: number; entry: T}[] = [];
    for (const entry of ordered) {
        scanGlossaryRanges(prepared, entry.source, entry.caseSensitive, range => {
            for (let index = range.end - 1; index >= range.start; index -= 1) {
                if (used[index]) return index + 1;
            }
            used.fill(1, range.start, range.end);
            matches.push({...range, entry});
        });
    }
    return matches.length > 1 ? matches.sort((a, b) => a.start - b.start) : matches;
}

function isDeeplyFrozenLibraries(libraries: readonly GlossaryLibrary[]): boolean {
    return Object.isFrozen(libraries) && libraries.every(library =>
        Object.isFrozen(library)
        && Array.isArray(library.domains) && Object.isFrozen(library.domains)
        && Array.isArray(library.entries) && Object.isFrozen(library.entries)
        && library.entries.every(entry => Object.isFrozen(entry)),
    );
}

function getNormalizedLibraries(libraries: readonly GlossaryLibrary[]): GlossaryLibrary[] {
    const cached = frozenNormalizedLibraries.get(libraries);
    if (cached) return cached;
    const normalized = normalizeGlossaryLibraries(libraries);
    if (isDeeplyFrozenLibraries(libraries)) frozenNormalizedLibraries.set(libraries, normalized);
    return normalized;
}

export function resolveGlossaryEntries(libraries: readonly GlossaryLibrary[], context: GlossaryContext): {
    terms: {source: string; target: string; caseSensitive: boolean}[]; conflicts: GlossaryConflict[];
} {
    // 配置词条可以清洗；请求正文只比较规范写法，不能删除中间字符后制造虚假的术语命中。
    const preparedTexts = (Array.isArray(context.text) ? context.text : [context.text])
        .map(text => prepareSearchText(typeof text === 'string' ? text.normalize('NFC') : ''));
    const scope = prepareScopeContext(context);
    const chosen: {term: GlossaryTerm; caseSensitive: boolean}[] = [];
    // 输入已由领域边界清洗；仅在本次请求内索引，不缓存用户可变词库。
    const exactSources = new Map<string, number>();
    const foldedSources = new Map<string, number>();
    const insensitiveSources = new Map<string, number>();
    const conflicts: GlossaryConflict[] = [];
    for (const library of getNormalizedLibraries(libraries)) {
        if (getScopeReasonPrepared(library, scope) !== 'eligible') continue;
        for (const entry of library.entries) {
            if (!preparedTexts.some((prepared) => hasGlossaryRange(prepared, entry.source, entry.caseSensitive))) continue;
            const term = {source: entry.source, target: entry.target};
            const folded = entry.source.toLowerCase();
            const previousIndex = entry.caseSensitive
                ? exactSources.get(entry.source) ?? insensitiveSources.get(folded)
                : foldedSources.get(folded);
            const previous = previousIndex === undefined ? undefined : chosen[previousIndex];
            if (previous) {
                if (previous.term.target !== term.target) conflicts.push({source: entry.source,
                    keptTarget: previous.term.target || previous.term.source, ignoredTarget: term.target || term.source, libraryId: library.id, entryId: entry.id});
            } else {
                const index = chosen.length;
                chosen.push({term, caseSensitive: entry.caseSensitive});
                exactSources.set(entry.source, index);
                if (!foldedSources.has(folded)) foldedSources.set(folded, index);
                if (!entry.caseSensitive) insensitiveSources.set(folded, index);
            }
        }
    }
    const candidates = chosen.map(item => ({...item.term, caseSensitive: item.caseSensitive}));
    const used = new Set(preparedTexts.flatMap(prepared => findGlossaryMatches(prepared.text, candidates).map(match => match.entry)));
    return {terms: candidates.filter(term => used.has(term)).sort((a, b) => b.source.length - a.source.length), conflicts};
}

export function resolveGlossary(libraries: readonly GlossaryLibrary[], context: GlossaryContext): {
    terms: GlossaryTerm[]; conflicts: GlossaryConflict[];
} {
    const result = resolveGlossaryEntries(libraries, context);
    return {terms: result.terms.map(({source, target}) => ({source, target: target || source})), conflicts: result.conflicts};
}
