/**
 * @file src/core/i18n/index.ts
 *
 * 文件职责：提供与 UI 框架无关的界面语言注册表、归一化和翻译函数。
 * 主要内容：内置简体中文默认目录；English、日本語、한국어、Français、Русский 与 Español 以资源包形式注册，
 * 仅匹配字典自身登记项，支持稳定 key 参数插值、中文旧文案迁移适配、按语言惰性建立的旧文案反查表、按 CJK 存在性分桶的惰性正则模板集以及有界结果缓存（注册新语言包时失效）。
 * 旧文案适配仅用于扩展自己的 UI，不会翻译网页内容或用户输入。
 * 模块边界：本文件不读写 browser.storage、不发起资源请求，也不依赖 Vue；非中文资源包由 bundles.ts 静态汇总
 * （构建期生成、userscript 与测试使用）或由 platform/i18n 在扩展运行时按需加载后注册。
 */

import {zhCNMessages} from './messages/zh-CN';
import {normalizeUiLanguage} from './language';
import type {
    LegacyPatternEntry,
    MessageCatalog,
    RegisteredUiLanguage,
    TranslationParams,
    UiLanguage,
    UiLanguageBundle,
} from './types';

export * from './types';
export * from './language';

let defaultMessages: MessageCatalog = zhCNMessages;
const registeredBundles = new Map<UiLanguage, UiLanguageBundle>();
/** 中文稳定资源也可供旧模板精确复用；源文案到 key 的反查表全局仅建立一次，避免按语言重复拷贝整表。 */
let defaultSourceToKey: Map<string, string> | null = null;
const pluralRules = new Map<UiLanguage, Intl.PluralRules>();
const LEGACY_TEXT_CACHE_LIMIT = 2048;
const LEGACY_TEXT_CACHE_MAX_LENGTH = 512;
const legacyTextCaches = new Map<UiLanguage, Map<string, string>>();
const CJK_OR_FULLWIDTH_PATTERN = /[\u3000-\u303f\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

/** 替换默认简体中文目录（供扩展 Popup 注册作用域裁剪后的中文目录），同时重置反查表与旧文案缓存。 */
export function registerDefaultChineseCatalog(messages: MessageCatalog): void {
    defaultMessages = messages;
    defaultSourceToKey = null;
    legacyTextCaches.clear();
}

/** 注册一种非中文界面语言的资源包；重复注册会替换旧包并丢弃基于旧包建立的索引与缓存。 */
export function registerUiLanguageBundle(language: RegisteredUiLanguage, bundle: UiLanguageBundle): void {
    registeredBundles.set(language, bundle);
    compiledLegacyPatterns.delete(language);
    legacyTextCaches.delete(language);
}

/** 中文目录始终内置；其他语言只有注册后才会返回本地化结果，未注册时回退中文。 */
export function hasUiLanguageBundle(language: UiLanguage): boolean {
    return language === 'zh-CN' || registeredBundles.has(language);
}

/** 资源字典只匹配自身条目，避免 constructor 等普通文本命中 Object 原型。 */
function ownMessage(catalog: MessageCatalog | undefined, key: string): string | undefined {
    return catalog && Object.hasOwn(catalog, key) ? catalog[key] : undefined;
}

function getDefaultSourceToKey(): Map<string, string> {
    if (!defaultSourceToKey) {
        defaultSourceToKey = new Map();
        for (const key of Object.keys(defaultMessages)) {
            defaultSourceToKey.set(defaultMessages[key]!, key);
        }
    }
    return defaultSourceToKey;
}

const TEMPLATE_PARAM_PATTERN = /\{([a-zA-Z0-9_]+)\}/g;

function formatMessage(template: string, params?: TranslationParams): string {
    if (!params || !template.includes('{')) return template;
    return template.replace(TEMPLATE_PARAM_PATTERN, (placeholder, name: string) => {
        const value = Object.hasOwn(params, name) ? params[name] : undefined;
        return value === undefined || value === null ? placeholder : String(value);
    });
}

/** 翻译稳定资源 key；当前语言缺失或资源包尚未加载时回退到中文，再缺失时返回 key 便于发现漏翻。 */
export function translate(key: string, language: UiLanguage, params?: TranslationParams): string {
    const count = params && Object.hasOwn(params, 'count') ? params.count : undefined;
    let category: Intl.LDMLPluralRule | undefined;
    if (typeof count === 'number' && Number.isFinite(count)) {
        const locale = normalizeUiLanguage(language);
        let rules = pluralRules.get(locale);
        if (!rules) {
            rules = new Intl.PluralRules(locale);
            pluralRules.set(locale, rules);
        }
        category = rules.select(count);
    }
    const message = (catalog: MessageCatalog | undefined): string | undefined => (
        category === undefined ? undefined : ownMessage(catalog, `${key}.plural.${category}`)
            ?? ownMessage(catalog, `${key}.plural.other`)
    ) ?? ownMessage(catalog, key);
    const template = message(registeredBundles.get(language)?.messages) ?? message(defaultMessages) ?? key;
    return formatMessage(template, params);
}

function preserveWhitespace(value: string, trimmed: string, translated: string): string {
    if (value.length === trimmed.length) return translated;
    const leading = value.match(/^\s*/u)![0];
    const trailing = value.match(/\s*$/u)![0];
    // Only nonblank source text reaches this helper; both zero-or-more patterns always match.
    return `${leading}${translated}${trailing}`;
}

interface CompiledLegacyPattern {
    readonly order: number;
    readonly source: string;
    pattern: RegExp | null | undefined;
    readonly template: string;
    readonly localizedCaptures: readonly number[];
    readonly requiresCjk: boolean;
    readonly firstChar: number | undefined;
    readonly lastChar: number | undefined;
    readonly requiredLiteral: string | undefined;
}

interface CompiledLegacyPatternIndex {
    readonly byFirstChar: ReadonlyMap<number, readonly CompiledLegacyPattern[]>;
    readonly byLastChar: ReadonlyMap<number, readonly CompiledLegacyPattern[]>;
    readonly unindexed: readonly CompiledLegacyPattern[];
}

interface CompiledLegacyPatternSet {
    readonly early: CompiledLegacyPatternIndex;
    readonly late: CompiledLegacyPatternIndex;
}

const REGEX_META_CHARS = new Set(['^', '$', '\\', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|']);

function isSimpleLiteralChar(ch: string, code: number): boolean {
    return !REGEX_META_CHARS.has(ch) && (code < 0xd800 || code > 0xdfff);
}

function isOptionalQuantifierAt(source: string, index: number): boolean {
    const next = source[index];
    return next === '?' || next === '*' || (next === '{' && source[index + 1] === '0');
}

function skipRegexEscape(source: string, backslashIndex: number): number {
    const next = source[backslashIndex + 1]!;
    if (next === 'x') return backslashIndex + 3;
    if (next === 'c') return backslashIndex + 2;
    if (next === 'u') {
        return source[backslashIndex + 2] === '{'
            ? source.indexOf('}', backslashIndex + 3)
            : backslashIndex + 5;
    }
    if (next === 'p' || next === 'P') return source.indexOf('}', backslashIndex + 3);
    if (next === 'k') return source.indexOf('>', backslashIndex + 3);
    if (next >= '1' && next <= '9') {
        let end = backslashIndex + 1;
        while (end + 1 < source.length && source[end + 1]! >= '0' && source[end + 1]! <= '9') {
            end += 1;
        }
        return end;
    }
    return backslashIndex + 1;
}

function analyzeLegacyPatternSource(source: string): {
    firstChar: number | undefined;
    lastChar: number | undefined;
    requiredLiteral: string | undefined;
} {
    let inClass = false;
    let depth = 0;
    let bestLiteral = '';
    let currentLiteral = '';
    let lastLiteralCode: number | undefined;
    let endsWithDollar = false;
    const flushLiteral = (): void => {
        if (currentLiteral.length > bestLiteral.length) bestLiteral = currentLiteral;
        currentLiteral = '';
    };
    for (let i = 0; i < source.length; i += 1) {
        const ch = source[i]!;
        if (ch === '\\') {
            flushLiteral();
            lastLiteralCode = undefined;
            endsWithDollar = false;
            i = skipRegexEscape(source, i);
            continue;
        }
        if (inClass) {
            if (ch === ']') inClass = false;
            continue;
        }
        if (ch === '[') {
            flushLiteral();
            lastLiteralCode = undefined;
            endsWithDollar = false;
            inClass = true;
            continue;
        }
        if (ch === '(') {
            flushLiteral();
            lastLiteralCode = undefined;
            endsWithDollar = false;
            depth += 1;
            continue;
        }
        if (ch === ')') {
            flushLiteral();
            depth -= 1;
            continue;
        }
        if (depth > 0) continue;
        if (ch === '|') return {firstChar: undefined, lastChar: undefined, requiredLiteral: undefined};
        if (ch === '{') {
            flushLiteral();
            lastLiteralCode = undefined;
            endsWithDollar = false;
            i = source.indexOf('}', i + 1);
            continue;
        }
        if (ch === '$') {
            flushLiteral();
            endsWithDollar = true;
            continue;
        }
        endsWithDollar = false;
        const code = source.charCodeAt(i);
        if (isSimpleLiteralChar(ch, code) && !isOptionalQuantifierAt(source, i + 1)) {
            currentLiteral += ch;
            lastLiteralCode = code;
        } else {
            flushLiteral();
            lastLiteralCode = undefined;
        }
    }
    flushLiteral();

    let firstChar: number | undefined;
    if (source.length >= 2 && source[0] === '^') {
        const code = source.charCodeAt(1);
        if (isSimpleLiteralChar(source[1]!, code) && !isOptionalQuantifierAt(source, 2)) firstChar = code;
    }
    const lastChar = firstChar === undefined && endsWithDollar ? lastLiteralCode : undefined;
    const requiredLiteral = firstChar === undefined && lastChar === undefined && bestLiteral.length >= 2
        ? bestLiteral
        : undefined;
    return {firstChar, lastChar, requiredLiteral};
}

function buildLegacyPatternIndex(patterns: readonly CompiledLegacyPattern[]): CompiledLegacyPatternIndex {
    const byFirstChar = new Map<number, CompiledLegacyPattern[]>();
    const byLastChar = new Map<number, CompiledLegacyPattern[]>();
    const unindexed: CompiledLegacyPattern[] = [];
    for (let i = 0; i < patterns.length; i += 1) {
        const entry = patterns[i]!;
        if (entry.firstChar !== undefined) {
            let bucket = byFirstChar.get(entry.firstChar);
            if (!bucket) {
                bucket = [];
                byFirstChar.set(entry.firstChar, bucket);
            }
            bucket.push(entry);
        } else if (entry.lastChar !== undefined) {
            let bucket = byLastChar.get(entry.lastChar);
            if (!bucket) {
                bucket = [];
                byLastChar.set(entry.lastChar, bucket);
            }
            bucket.push(entry);
        } else {
            unindexed.push(entry);
        }
    }
    return {byFirstChar, byLastChar, unindexed};
}

const LEGACY_CLAUSE_SEPARATORS: Readonly<Record<UiLanguage, string>> = {
    'zh-CN': '；',
    'zh-TW': '；',
    'ja-JP': '；',
    'en-US': '; ',
    'ko-KR': '; ',
    'ru-RU': '; ',
    'es-ES': '; ',
    'fr-FR': ' ; ',
};

/** 资源包只携带正则源码；每种语言首次命中旧文案时按字符与必要字面量分桶，真正可能命中时才惰性编译对应 RegExp。 */
const compiledLegacyPatterns = new Map<UiLanguage, CompiledLegacyPatternSet>();

function compileLegacyPatterns(entries: readonly LegacyPatternEntry[]): CompiledLegacyPattern[] {
    const compiled: CompiledLegacyPattern[] = [];
    for (let i = 0; i < entries.length; i += 1) {
        const [source, template, localizedCaptures = []] = entries[i]!;
        const {firstChar, lastChar, requiredLiteral} = analyzeLegacyPatternSource(source);
        compiled.push({
            order: i,
            source,
            pattern: undefined,
            template,
            localizedCaptures,
            requiresCjk: CJK_OR_FULLWIDTH_PATTERN.test(source),
            firstChar,
            lastChar,
            requiredLiteral,
        });
    }
    return compiled;
}

function getCompiledLegacyPatterns(language: UiLanguage, bundle: UiLanguageBundle): CompiledLegacyPatternSet {
    let compiled = compiledLegacyPatterns.get(language);
    if (!compiled) {
        compiled = {
            early: buildLegacyPatternIndex(compileLegacyPatterns(bundle.legacyPatterns.early)),
            late: buildLegacyPatternIndex(compileLegacyPatterns(bundle.legacyPatterns.late)),
        };
        compiledLegacyPatterns.set(language, compiled);
    }
    return compiled;
}

function getExactLegacyText(value: string, bundle: UiLanguageBundle): string | undefined {
    const direct = ownMessage(bundle.legacyText, value) ?? bundle.resolveLegacyText?.(value);
    if (direct !== undefined) return direct;
    const key = getDefaultSourceToKey().get(value);
    return key === undefined ? undefined : (ownMessage(bundle.messages, key) ?? value);
}

const LEGACY_PLACEHOLDER_PATTERN = /\{(\d+)\}/gu;

type LegacyPatternHit = {entry: CompiledLegacyPattern; match: RegExpExecArray};

function matchLegacyPattern(
    index: CompiledLegacyPatternIndex,
    value: string,
    hasCjk: boolean,
): LegacyPatternHit | undefined {
    let bestHit: LegacyPatternHit | undefined;
    let bestOrder = Number.MAX_SAFE_INTEGER;
    const scan = (list: readonly CompiledLegacyPattern[] | undefined): void => {
        if (!list) return;
        for (let i = 0; i < list.length; i += 1) {
            const entry = list[i]!;
            if (entry.order >= bestOrder) break;
            if (entry.requiresCjk && !hasCjk) continue;
            if (entry.requiredLiteral !== undefined && !value.includes(entry.requiredLiteral)) continue;
            if (entry.pattern === undefined) {
                try {
                    entry.pattern = new RegExp(entry.source, 'u');
                } catch {
                    // 资源包来自构建产物；单条损坏的模板只让对应文案保持原文，不能中断整个界面。
                    entry.pattern = null;
                }
            }
            if (!entry.pattern) continue;
            const match = entry.pattern.exec(value);
            if (match) {
                bestHit = {entry, match};
                bestOrder = entry.order;
                break;
            }
        }
    };
    scan(index.byFirstChar.get(value.charCodeAt(0)));
    scan(index.byLastChar.get(value.charCodeAt(value.length - 1)));
    scan(index.unindexed);
    return bestHit;
}

function formatSimpleLegacyTemplate(template: string, match: RegExpExecArray): string {
    return template.replace(LEGACY_PLACEHOLDER_PATTERN, (_placeholder, index: string) => match[Number(index)] ?? '');
}

function* expandLegacyHit(
    hit: LegacyPatternHit,
    value: string,
    language: UiLanguage,
    bundle: UiLanguageBundle,
): Generator<string, string, string> {
    const {entry: {template, localizedCaptures}, match} = hit;
    if (!localizedCaptures.length) return formatSimpleLegacyTemplate(template, match);
    let translated = '';
    let cursor = 0;
    for (const placeholder of template.matchAll(LEGACY_PLACEHOLDER_PATTERN)) {
        const captureIndex = Number(placeholder[1]);
        const capture = match[captureIndex] ?? '';
        translated += template.slice(cursor, placeholder.index);
        cursor = placeholder.index + placeholder[0].length;
        if (!localizedCaptures.includes(captureIndex) || capture.trim() === value) {
            // 损坏资源若把完整匹配声明为嵌套捕获，保持原捕获，不能无限自我翻译。
            translated += capture;
            continue;
        }
        // 嵌套错误可能用中文分号串联多段原因；整句已登记时直接使用，否则逐段翻译并换成目标语言的分号写法。
        if (!capture.includes('；') || getExactLegacyText(capture, bundle) !== undefined) translated += yield capture;
        else {
            const clauses: string[] = [];
            for (const part of capture.split('；')) clauses.push(yield part);
            translated += clauses.join(LEGACY_CLAUSE_SEPARATORS[language]);
        }
    }
    return translated + template.slice(cursor);
}

function* applyLegacyPatterns(
    index: CompiledLegacyPatternIndex,
    value: string,
    hasCjk: boolean,
    language: UiLanguage,
    bundle: UiLanguageBundle,
): Generator<string, string | undefined, string> {
    const hit = matchLegacyPattern(index, value, hasCjk);
    if (!hit) return undefined;
    return yield* expandLegacyHit(hit, value, language, bundle);
}

function getLegacyTextCache(language: UiLanguage): Map<string, string> {
    let cache = legacyTextCaches.get(language);
    if (!cache) {
        cache = new Map();
        legacyTextCaches.set(language, cache);
    }
    return cache;
}

function rememberLegacyText(language: UiLanguage, key: string, value: string): string {
    if (key.length <= LEGACY_TEXT_CACHE_MAX_LENGTH) {
        const cache = getLegacyTextCache(language);
        if (cache.size >= LEGACY_TEXT_CACHE_LIMIT) {
            cache.delete(cache.keys().next().value!);
        }
        cache.set(key, value);
    }
    return value;
}

/**
 * 将尚未完成 key 化的扩展 UI 文案翻译成所选界面语言。
 *
 * 这个适配器是有边界的迁移工具：调用方必须只把扩展自己的文本节点/属性传入，
 * 并且 UI directive 会跳过 textarea、pre、code 和用户内容，避免误伤网页正文或译文。
 */
export function translateLegacyText(value: string, language: UiLanguage): string {
    if (language === 'zh-CN') return value;
    const trimmedRoot = value.trim();
    if (!trimmedRoot) return value;
    const bundle = registeredBundles.get(language);
    if (!bundle) return value;
    const cached = legacyTextCaches.get(language)?.get(value);
    if (cached !== undefined) return cached;

    const exactRoot = getExactLegacyText(trimmedRoot, bundle);
    if (exactRoot) return rememberLegacyText(language, value, preserveWhitespace(value, trimmedRoot, exactRoot));

    const patterns = getCompiledLegacyPatterns(language, bundle);
    const rootHasCjk = CJK_OR_FULLWIDTH_PATTERN.test(trimmedRoot);
    const earlyHit = matchLegacyPattern(patterns.early, trimmedRoot, rootHasCjk);
    if (earlyHit && !earlyHit.entry.localizedCaptures.length) {
        return rememberLegacyText(
            language,
            value,
            preserveWhitespace(value, trimmedRoot, formatSimpleLegacyTemplate(earlyHit.entry.template, earlyHit.match)),
        );
    }
    let rootLateHit: LegacyPatternHit | undefined;
    const isCompoundRoot = !earlyHit && (trimmedRoot.includes(' · ') || trimmedRoot.includes(' → '));
    if (!earlyHit && !isCompoundRoot) {
        rootLateHit = matchLegacyPattern(patterns.late, trimmedRoot, rootHasCjk);
        if (!rootLateHit) return rememberLegacyText(language, value, value);
        if (!rootLateHit.entry.localizedCaptures.length) {
            return rememberLegacyText(
                language,
                value,
                preserveWhitespace(value, trimmedRoot, formatSimpleLegacyTemplate(rootLateHit.entry.template, rootLateHit.match)),
            );
        }
    }

    function* evaluate(text: string, isRoot = false): Generator<string, string, string> {
        const trimmed = text.trim();
        if (!trimmed) return text;
        if (!isRoot) {
            const exact = getExactLegacyText(trimmed, bundle!);
            if (exact) return preserveWhitespace(text, trimmed, exact);
        }
        const hasCjk = isRoot ? rootHasCjk : CJK_OR_FULLWIDTH_PATTERN.test(trimmed);
        if (isRoot) {
            if (earlyHit) return preserveWhitespace(text, trimmed, yield* expandLegacyHit(earlyHit, trimmed, language, bundle!));
        } else {
            const dynamic = yield* applyLegacyPatterns(patterns.early, trimmed, hasCjk, language, bundle!);
            if (dynamic !== undefined) return preserveWhitespace(text, trimmed, dynamic);
        }
        if (!isRoot || !rootLateHit) {
            for (const separator of [' · ', ' → ']) {
                const compound = trimmed.split(separator);
                if (compound.length <= 1) continue;
                const translatedParts: string[] = [];
                for (const part of compound) translatedParts.push(yield part);
                const translatedCompound = translatedParts.join(separator);
                if (translatedCompound !== trimmed) return preserveWhitespace(text, trimmed, translatedCompound);
            }
        }
        // 复合状态先于 late 兜底；子句逐次交给显式工作栈，保留深嵌套语义而不增长 JS 调用栈。
        if (isRoot && rootLateHit) {
            return preserveWhitespace(text, trimmed, yield* expandLegacyHit(rootLateHit, trimmed, language, bundle!));
        }
        const fallback = yield* applyLegacyPatterns(patterns.late, trimmed, hasCjk, language, bundle!);
        return fallback === undefined ? text : preserveWhitespace(text, trimmed, fallback);
    }

    const pending: Array<Generator<string, string, string>> = [evaluate(value, true)];
    let result: string | undefined;
    while (pending.length) {
        const step = pending[pending.length - 1]!.next(result ?? '');
        result = undefined;
        if (step.done) {result = step.value; pending.pop();}
        else pending.push(evaluate(step.value));
    }
    // The root generator always completes with a string before the work stack becomes empty.
    return rememberLegacyText(language, value, result!);
}
