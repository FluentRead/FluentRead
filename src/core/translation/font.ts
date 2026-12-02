/**
 * @file src/core/translation/font.ts
 *
 * 文件职责：为译文节点解析与原文字体风格对齐、且符合目标书写体系的字体族，兼顾跨 CJK 书写体系字形一致与拉丁/CJK 互译时的衬线、等宽、手写等风格承接。
 * 主要内容：detectTranslationTextScript 识别原文 CJK 书写体系；resolveTargetTranslationScript 解析目标语言 CJK 书写体系；detectHostFontCategory 基于宿主计算字体栈左侧优先规则识别衬线、无衬线、等宽、手写与圆体五类风格；resolveTranslationFontFamily 在开启原文字体对齐时为目标书写体系拼接对应风格的字体栈并保留原文拉丁字体，在关闭对齐时退回仅处理跨 CJK 书写体系的最小修正。公开符号包括 TranslationScript、TranslationFontCategory、ResolveTranslationFontOptions、CJK_TRANSLATION_FONT_STACKS、CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY、LATIN_TRANSLATION_FONT_STACKS_BY_CATEGORY、detectTranslationTextScript、resolveTargetTranslationScript、detectHostFontCategory、resolveTranslationFontFamily。
 * 模块边界：本文件属于 core 领域层，只定义规则、字体栈映射与纯函数转换；不读取计算样式、不访问配置存储、不发起网络请求、不触碰 DOM，宿主字体栈由渲染层或预览层读取后传入。
 */

import {getChineseScript} from '@/src/core/language/chinese';
import {detectChineseScript} from '@/src/core/language/detect';

/** 需要区分字体的 CJK 书写体系；拉丁等共享字形的书写体系不参与 CJK 内部切换判断。 */
export type TranslationScript = 'Hans' | 'Hant' | 'Jpan' | 'Kore';

/** 可跨书写体系对齐的五类排版字体风格。 */
export type TranslationFontCategory = 'serif' | 'sans' | 'mono' | 'cursive' | 'rounded';

export interface ResolveTranslationFontOptions {
    /** 是否按原文字体风格对齐译文字体；默认开启，关闭时仅保留跨 CJK 书写体系保护。 */
    matchSourceFont?: boolean;
}

/**
 * 目标书写体系的首选无衬线字体族（保留既有导出与值供兼容和回退使用）。
 * 日文字体只覆盖部分简体字形，简体字体也缺少日文专用字形，浏览器逐字回退时会在同一行混用不同字重与字形（Issue #47）。
 */
export const CJK_TRANSLATION_FONT_STACKS: Readonly<Record<TranslationScript, string>> = Object.freeze({
    Hans: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC"',
    Hant: '"PingFang TC", "Hiragino Sans CNS", "Microsoft JhengHei", "Noto Sans CJK TC", "Source Han Sans TC"',
    Jpan: '"Hiragino Kaku Gothic ProN", "Yu Gothic", Meiryo, "Noto Sans CJK JP", "Source Han Sans JP"',
    Kore: '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans CJK KR", "Source Han Sans KR"',
});

/** 各 CJK 书写体系按排版风格划分的目标字体栈（不含末尾通用族，由拼接逻辑统一补齐）。 */
export const CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY: Readonly<
    Record<TranslationScript, Readonly<Record<TranslationFontCategory, string>>>
> = Object.freeze({
    Hans: Object.freeze({
        serif: '"Songti SC", "STSong", "Noto Serif CJK SC", "Source Han Serif SC", "Source Han Serif CN", "SimSun"',
        sans: CJK_TRANSLATION_FONT_STACKS.Hans,
        mono: '"Sarasa Mono SC", "Noto Sans Mono CJK SC", "PingFang SC", "Microsoft YaHei"',
        cursive: '"LXGW WenKai", "Kaiti SC", "STKaiti", "KaiTi", "AR PL UKai CN"',
        rounded: '"Yuanti SC", "STYuanti", "YouYuan", "PingFang SC", "Microsoft YaHei"',
    }),
    Hant: Object.freeze({
        serif: '"Songti TC", "PMingLiU", "MingLiU", "Noto Serif CJK TC", "Source Han Serif TC"',
        sans: CJK_TRANSLATION_FONT_STACKS.Hant,
        mono: '"Sarasa Mono TC", "Noto Sans Mono CJK TC", "PingFang TC", "Microsoft JhengHei"',
        cursive: '"LXGW WenKai TC", "Kaiti TC", "DFKai-SB", "BiauKai"',
        rounded: '"Yuanti TC", "PingFang TC", "Microsoft JhengHei"',
    }),
    Jpan: Object.freeze({
        serif: '"Hiragino Mincho ProN", "Yu Mincho", "YuMincho", "Noto Serif CJK JP", "Source Han Serif JP", "MS PMincho"',
        sans: CJK_TRANSLATION_FONT_STACKS.Jpan,
        mono: '"Osaka-Mono", "Noto Sans Mono CJK JP", "BIZ UDGothic", "Hiragino Kaku Gothic ProN"',
        cursive: '"Klee One", "YuKyokasho", "Hiragino Maru Gothic ProN"',
        rounded: '"Hiragino Maru Gothic ProN", "Yu Gothic", "Noto Sans CJK JP"',
    }),
    Kore: Object.freeze({
        serif: '"AppleMyungjo", "Batang", "Noto Serif CJK KR", "Source Han Serif K"',
        sans: CJK_TRANSLATION_FONT_STACKS.Kore,
        mono: '"D2Coding", "Noto Sans Mono CJK KR", "NanumGothicCoding", "Apple SD Gothic Neo"',
        cursive: '"Nanum Pen Script", "Gungsuh", "AppleMyungjo"',
        rounded: '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans CJK KR"',
    }),
});

/** 拉丁/西里尔/希腊等字母书写体系按风格划分的字体栈，用于 CJK 原文译为西文或纯通用族兜底。 */
export const LATIN_TRANSLATION_FONT_STACKS_BY_CATEGORY: Readonly<Record<TranslationFontCategory, string>> = Object.freeze({
    serif: '"Iowan Old Style", "Palatino Linotype", Georgia, "Times New Roman"',
    sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial',
    mono: 'ui-monospace, SFMono-Regular, "Cascadia Mono", Menlo, Consolas, "Liberation Mono"',
    cursive: '"Bradley Hand", "Segoe Print", "Apple Chancery"',
    rounded: 'ui-rounded, Quicksand, "Varela Round", "Nunito"',
});

const CATEGORY_GENERIC_FALLBACK: Readonly<Record<TranslationFontCategory, string>> = Object.freeze({
    serif: 'serif',
    sans: 'sans-serif',
    mono: 'monospace',
    cursive: 'cursive, serif',
    rounded: 'sans-serif',
});

const KANA_PATTERN = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HANGUL_PATTERN = /\p{Script=Hangul}/u;

const LATIN_ALIGNED_TARGET_BASES = new Set([
    'en', 'fr', 'de', 'es', 'pt', 'it', 'nl', 'sv', 'no', 'nb', 'nn', 'da', 'fi',
    'pl', 'cs', 'sk', 'hu', 'ro', 'hr', 'sr', 'sl', 'et', 'lv', 'lt', 'is', 'tr',
    'vi', 'id', 'ms', 'tl', 'fil', 'ca', 'eu', 'gl', 'cy', 'ga', 'mt', 'sq', 'af',
    'sw', 'ru', 'uk', 'be', 'bg', 'mk', 'el',
]);

const GENERIC_OR_SYSTEM_TOKENS = new Set([
    'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
    'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded',
    '-apple-system', 'blinkmacsystemfont', 'emoji', 'math', 'fangsong',
]);

const NON_TEXT_FONT_PATTERN = /(?:emoji|font\s*awesome|fontawesome|material\s*(?:icons|symbols)|katex|mathjax|mjx|icomoon|codicon|octicons|glyphicons)/iu;

const CURSIVE_FONT_PATTERN = /(?:kaiti|stkaiti|wenkai|dfkai|biaukai|ukai|klee\s*one|kyokasho|comic\s*sans|bradley\s*hand|snell\s*roundhand|apple\s*chancery|zapfino|segoe\s*(?:script|print)|brush\s*script|lucida\s*handwriting|chalkboard|chalkduster|marker\s*felt|caveat|dancing\s*script|pacifico|satisfy|kalam|patrick\s*hand|indie\s*flower|shadows\s*into\s*light|architects\s*daughter|sacramento|great\s*vibes|amatic|nanum\s*pen|gungsuh|handwrit(?:ing|ten)|calligraphy|(?<!post|sub|super)\bscript\b)/iu;

const MONO_FONT_PATTERN = /(?:mono|courier|consolas|menlo|monaco|inconsolata|cascadia|fira\s*code|source\s*code|hack\b|meslo|andale|fixedsys|terminal|typewriter|iosevka|d2coding|nanumgothiccoding|m\+\s*1m)/iu;

const ROUNDED_FONT_PATTERN = /(?:rounded|yuanti|styuanti|youyuan|maru(?:\s*gothic)?|quicksand|varela\s*round|comfortaa|fredoka)/iu;

const SERIF_FONT_PATTERN = /(?:georgia|times(?:\s*new\s*roman)?|palatino|book\s*antiqua|bookman|cambria|constantia|sitka|garamond|baskerville|hoefler|iowan|cochin|didot|bodoni|charter|caslon|rockwell|new\s*york|et-book|century|minion|sabon|bembo|goudy|plantin|perpetua|calisto|lucida\s*bright|libertine|computer\s*modern|cmu\s*serif|latin\s*modern\s*roman|stix|merriweather|playfair|lora\b|crimson|newsreader|spectral|vollkorn|bitter|arvo|alegreya|cormorant|domine|cardo|fraunces|gelasio|gentium|literata|lusitana|martel|neuton|old\s*standard|petrona|piazzolla|prata|quattrocento|rokkitt|rufina|sanchez|slabo|tinos|unna\b|yeseva|tiempos|freight|lyon\b|equity|miller|cheltenham|imperial|karnak|guardian\s*egyptian|publico|canela|editorial|gt[\s-]*super|plantijn|kepler|chaparral|utopia|stempel|trajan|clarendon|egyptian|\bslab\b|songti|stsong|simsun|nsimsun|fangsong|mingliu|pmingliu|stzhongsong|fzshusong|mincho|batang|myeongjo|myungjo|\broman\b|antiqua|(?<!sans[\s-]?)serif)/iu;

const SANS_FONT_PATTERN = /(?:arial|helvetica|verdana|tahoma|trebuchet|geneva|lucida\s*(?:grande|sans)|calibri|candara|corbel|aptos|segoe\s*ui|sf\s*pro|san\s*francisco|\binter\b|roboto|open\s*sans|\blato\b|montserrat|poppins|manrope|rubik|nunito|raleway|ubuntu|barlow|mulish|karla|outfit|geist|s[oö]hne|avenir|futura|gill\s*sans|proxima\s*nova|gotham|circular|graphik|grotesk|grotesque|univers|frutiger|myriad|optima|cantarell|oxygen|arimo|carlito|gothic|heiti|pingfang|yahei|jhenghei|simhei|hiragino|meiryo|malgun|nanum|pretendard|spoqa|\bsans\b)/iu;

const HANS_FONT_PATTERN = /(?:pingfang\s*sc|songti\s*sc|kaiti\s*sc|yuanti\s*sc|heiti\s*sc|stsong|stkaiti|styuanti|stzhongsong|stfangsong|hiragino\s*sans\s*gb|microsoft\s*yahei|simsun|nsimsun|simhei|\bkaiti\b|fangsong|youyuan|fzshusong|ar\s*pl\s*u(?:kai|ming)\s*cn|noto\s*(?:serif|sans(?:\s*mono)?)\s*(?:cjk\s*)?sc|source\s*han\s*(?:serif|sans)\s*(?:sc|cn)|sarasa\s*mono\s*sc|lxgw\s*wenkai(?!\s*tc))/iu;
const HANT_FONT_PATTERN = /(?:pingfang\s*(?:tc|hk)|songti\s*tc|kaiti\s*tc|yuanti\s*tc|heiti\s*tc|hiragino\s*sans\s*cns|microsoft\s*jhenghei|pmingliu|mingliu|dfkai|biaukai|noto\s*(?:serif|sans(?:\s*mono)?)\s*(?:cjk\s*)?tc|source\s*han\s*(?:serif|sans)\s*tc|sarasa\s*mono\s*tc|lxgw\s*wenkai\s*tc)/iu;
const JPAN_FONT_PATTERN = /(?:hiragino\s*(?:mincho|kaku|maru)|hiragino\s*sans(?!\s*(?:gb|cns))|yu\s*mincho|yumincho|yu\s*gothic|yugothic|meiryo|ms\s*p?(?:mincho|gothic)|osaka|biz\s*ud|klee\s*one|yukyo|shippori|kosugi|zen\s*maru|noto\s*(?:serif|sans(?:\s*mono)?)\s*(?:cjk\s*)?jp|source\s*han\s*(?:serif|sans)\s*jp)/iu;
const KORE_FONT_PATTERN = /(?:applemyungjo|apple\s*sd\s*gothic|malgun|batang|gungsuh|gulim|dotum|nanum|pretendard|spoqa|d2coding|noto\s*(?:serif|sans(?:\s*mono)?)\s*(?:cjk\s*)?kr|source\s*han\s*(?:serif|sans)\s*k\b)/iu;

/** 按引号感知规则拆分 CSS font-family 列表，保留原始字族片段并剔除空白项。 */
function splitFontFamilyList(fontFamily: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    for (const char of fontFamily) {
        if (quote) {
            current += char;
            if (char === quote) quote = null;
        } else if (char === '"' || char === "'") {
            quote = char;
            current += char;
        } else if (char === ',') {
            const trimmed = current.trim();
            if (trimmed) tokens.push(trimmed);
            current = '';
        } else {
            current += char;
        }
    }
    const trailing = current.trim();
    if (trailing) tokens.push(trailing);
    return tokens;
}

function stripFontQuotes(token: string): string {
    const trimmed = token.trim();
    if (trimmed.length >= 2 && (
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
    )) {
        return trimmed.slice(1, -1).trim();
    }
    return trimmed;
}

function normalizeTokenName(token: string): string {
    return stripFontQuotes(token).replace(/\s+/gu, ' ').toLowerCase();
}

function detectTokenCjkScript(token: string): TranslationScript | undefined {
    const name = normalizeTokenName(token);
    if (HANT_FONT_PATTERN.test(name)) return 'Hant';
    if (HANS_FONT_PATTERN.test(name)) return 'Hans';
    if (JPAN_FONT_PATTERN.test(name)) return 'Jpan';
    if (KORE_FONT_PATTERN.test(name)) return 'Kore';
    return undefined;
}

function classifySingleFontToken(token: string): TranslationFontCategory | undefined {
    const name = normalizeTokenName(token);
    if (!name || NON_TEXT_FONT_PATTERN.test(name)) return undefined;
    if (name === 'cursive') return 'cursive';
    if (name === 'monospace' || name === 'ui-monospace') return 'mono';
    if (name === 'ui-rounded') return 'rounded';
    if (name === 'serif' || name === 'ui-serif' || name === 'fangsong') return 'serif';
    if (name === 'sans-serif' || name === 'ui-sans-serif' || name === 'system-ui' || name === '-apple-system' || name === 'blinkmacsystemfont') {
        return 'sans';
    }
    if (CURSIVE_FONT_PATTERN.test(name)) return 'cursive';
    if (MONO_FONT_PATTERN.test(name)) return 'mono';
    if (ROUNDED_FONT_PATTERN.test(name)) return 'rounded';
    if (SERIF_FONT_PATTERN.test(name)) return 'serif';
    if (SANS_FONT_PATTERN.test(name)) return 'sans';
    return undefined;
}

/**
 * 从宿主计算字体栈中识别主要排版风格。
 * 从左到右扫描，命中首个可识别的具体或通用字族即返回，避免被末尾的兜底无衬线族误导
 * （例如 "Spectral", -apple-system, sans-serif 仍正确识别为 serif）。
 */
export function detectHostFontCategory(fontFamily: string): TranslationFontCategory | undefined {
    for (const token of splitFontFamilyList(fontFamily)) {
        const category = classifySingleFontToken(token);
        if (category) return category;
    }
    return undefined;
}

/**
 * 假名与谚文是日文、韩文的确定证据；只有汉字时交给保守的简繁判定，
 * 无法确认的文本返回 undefined，调用方据此保留网页原有字体或走风格对齐。
 */
export function detectTranslationTextScript(text: string): TranslationScript | undefined {
    if (KANA_PATTERN.test(text)) return 'Jpan';
    if (HANGUL_PATTERN.test(text)) return 'Kore';
    return detectChineseScript(text);
}

/** 目标语言只在明确声明 CJK 书写体系时返回对应代码，auto 与非 CJK 语言返回 undefined。 */
export function resolveTargetTranslationScript(language: string): TranslationScript | undefined {
    const chinese = getChineseScript(language);
    if (chinese) return chinese;
    const base = language.trim().replace(/_/gu, '-').toLowerCase().split('-')[0]!;
    if (base === 'ja') return 'Jpan';
    if (base === 'ko') return 'Kore';
    return undefined;
}

function isLatinAlignedTargetLanguage(language: string): boolean {
    const base = language.trim().replace(/_/gu, '-').toLowerCase().split('-')[0]!;
    return LATIN_ALIGNED_TARGET_BASES.has(base);
}

function collectCompatibleLeadingHostTokens(
    tokens: readonly string[],
    category: TranslationFontCategory,
): string[] {
    const kept: string[] = [];
    for (const token of tokens) {
        const name = normalizeTokenName(token);
        if (GENERIC_OR_SYSTEM_TOKENS.has(name) || NON_TEXT_FONT_PATTERN.test(name)) break;
        if (detectTokenCjkScript(token)) break;
        const tokenCategory = classifySingleFontToken(token);
        // 遇到与主风格冲突的兜底族（例如衬线字体后接系统无衬线）立即截断，防止劫持目标 CJK 字形。
        if (tokenCategory && tokenCategory !== category) break;
        kept.push(token);
    }
    return kept;
}

function hostAlreadyProvidesTargetFont(
    tokens: readonly string[],
    target: TranslationScript,
    category: TranslationFontCategory,
): boolean {
    return tokens.some((token) =>
        detectTokenCjkScript(token) === target && classifySingleFontToken(token) === category,
    );
}

/**
 * 解析译文节点应使用的 font-family：
 * 1. 跨 CJK 书写体系（如日→简中）：始终将目标书写体系字体前置到宿主字体栈，避免混合字形（Issue #47）；
 *    开启原文字体对齐时自动匹配宿主风格（如日文明朝体对齐为中文宋体）。
 * 2. 非 CJK → CJK（如英→中，Issue #1442）：开启原文字体对齐且宿主风格可识别时，保留原文拉丁字体在先，
 *    紧接目标 CJK 同风格字体栈，并截断冲突的系统回退族，使译文与原文自然呼应且内嵌英文仍沿用原文字体。
 * 3. CJK → 拉丁/西文：开启原文字体对齐且宿主以 CJK 字体或通用族开头时，前置对应风格的拉丁字体栈。
 */
export function resolveTranslationFontFamily(
    sourceText: string,
    targetLanguage: string,
    inheritedFontFamily = '',
    options: ResolveTranslationFontOptions = {},
): string | undefined {
    if (!sourceText.trim()) return undefined;
    const matchSourceFont = options.matchSourceFont !== false;
    const target = resolveTargetTranslationScript(targetLanguage);
    const source = detectTranslationTextScript(sourceText);
    const inherited = inheritedFontFamily.trim().replace(/[\s,]+$/u, '');
    const category = inherited ? detectHostFontCategory(inherited) : undefined;

    if (source && target && source !== target) {
        const effectiveCategory = matchSourceFont && category ? category : 'sans';
        const stack = CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY[target][effectiveCategory];
        return inherited ? `${stack}, ${inherited}` : `${stack}, ${CATEGORY_GENERIC_FALLBACK[effectiveCategory]}`;
    }

    if (!matchSourceFont || !category) return undefined;

    const tokens = splitFontFamilyList(inherited);

    if (!source && target) {
        if (hostAlreadyProvidesTargetFont(tokens, target, category)) return undefined;
        const targetStack = CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY[target][category];
        const genericFallback = CATEGORY_GENERIC_FALLBACK[category];
        const leadingHost = collectCompatibleLeadingHostTokens(tokens, category);
        const prefix = leadingHost.length
            ? leadingHost.join(', ')
            : LATIN_TRANSLATION_FONT_STACKS_BY_CATEGORY[category];
        return `${prefix}, ${targetStack}, ${genericFallback}`;
    }

    if (source && !target && isLatinAlignedTargetLanguage(targetLanguage)) {
        const firstConcrete = tokens.find((token) => {
            const name = normalizeTokenName(token);
            return !GENERIC_OR_SYSTEM_TOKENS.has(name) && !NON_TEXT_FONT_PATTERN.test(name);
        });
        // 宿主首位已是同风格的拉丁具体字体（如 Georgia, "Songti SC", serif）时，西文译文可直接沿用。
        if (firstConcrete && !detectTokenCjkScript(firstConcrete) && classifySingleFontToken(firstConcrete) === category) {
            return undefined;
        }
        const latinStack = LATIN_TRANSLATION_FONT_STACKS_BY_CATEGORY[category];
        return `${latinStack}, ${inherited}`;
    }

    return undefined;
}
