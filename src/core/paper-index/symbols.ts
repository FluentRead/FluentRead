/**
 * @file src/core/paper-index/symbols.ts
 * 文件职责：实现学术论文数学符号归一化、优雅可读排版格式化、复合上下标拆解、首次定义启发式抽取与全文符号出现点匹配。
 * 主要内容：支持 LaTeX 数学命令与 Unicode 希腊/花体/黑板粗体/上下标互转，提供 formatPaperSymbolDisplay 将裸 LaTeX（如 \theta_t、\mathcal{L}_{\text{cal}}）转为可读符号（θₜ、ℒ_cal），解析如 W_Q^(l) 与 θ_t 的基底符号及子成分；通过英中文显式定义句模板与赋值/集合归属启发式提取符号释义，并输出有界定义句与符号出现区间。
 * 模块边界：纯字符串与词法解析算法，无 DOM、MathML 渲染器或外部数学库依赖。
 */

import type {PaperAnchor, PaperDefinitionCandidate, PaperDefinitionConfidence, PaperSymbolDefinition} from './types';

export interface NormalizedPaperSymbol {
    readonly canonicalKey: string;
    readonly displayText: string;
    readonly displayLatex?: string;
    readonly baseSymbol: string;
    readonly parts: readonly string[];
}

export interface ExtractedSymbolDefinition {
    readonly symbol: NormalizedPaperSymbol;
    readonly definition: PaperDefinitionCandidate;
    readonly charStart: number;
    readonly charEnd: number;
}

export interface SymbolOccurrenceSpan {
    readonly canonicalKey: string;
    readonly start: number;
    readonly end: number;
}

const LATEX_GREEK_TO_UNICODE: Readonly<Record<string, string>> = {
    '\\alpha': 'α',
    '\\beta': 'β',
    '\\gamma': 'γ',
    '\\delta': 'δ',
    '\\epsilon': 'ε',
    '\\varepsilon': 'ε',
    '\\zeta': 'ζ',
    '\\eta': 'η',
    '\\theta': 'θ',
    '\\vartheta': 'θ',
    '\\iota': 'ι',
    '\\kappa': 'κ',
    '\\lambda': 'λ',
    '\\mu': 'μ',
    '\\nu': 'ν',
    '\\xi': 'ξ',
    '\\pi': 'π',
    '\\rho': 'ρ',
    '\\sigma': 'σ',
    '\\tau': 'τ',
    '\\phi': 'φ',
    '\\varphi': 'φ',
    '\\chi': 'χ',
    '\\psi': 'ψ',
    '\\omega': 'ω',
    '\\Gamma': 'Γ',
    '\\Delta': 'Δ',
    '\\Theta': 'Θ',
    '\\Lambda': 'Λ',
    '\\Xi': 'Ξ',
    '\\Pi': 'Π',
    '\\Sigma': 'Σ',
    '\\Phi': 'Φ',
    '\\Psi': 'Ψ',
    '\\Omega': 'Ω',
};

const LATEX_MATHCAL_TO_UNICODE: Readonly<Record<string, string>> = {
    A: '𝒜', B: 'ℬ', C: '𝒞', D: '𝒟', E: 'ℰ', F: 'ℱ', G: '𝒢', H: 'ℋ', I: 'ℐ',
    J: '𝒥', K: '𝒦', L: 'ℒ', M: 'ℳ', N: '𝒩', O: '𝒪', P: '𝒫', Q: '𝒬', R: 'ℛ',
    S: '𝒮', T: '𝒯', U: '𝒰', V: '𝒱', W: '𝒲', X: '𝒳', Y: '𝒴', Z: '𝒵',
};

const LATEX_MATHBB_TO_UNICODE: Readonly<Record<string, string>> = {
    C: 'ℂ', E: '𝔼', H: 'ℍ', I: '𝕀', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ',
};

const LATEX_MISC_TO_UNICODE: Readonly<Record<string, string>> = {
    '\\ell': 'ℓ',
    '\\infty': '∞',
    '\\prime': '′',
    '\\ast': '∗',
    '\\star': '⋆',
    '\\times': '×',
    '\\cdot': '·',
};

const LATEX_ACCENT_COMBINING: Readonly<Record<string, string>> = {
    hat: '\u0302',
    tilde: '\u0303',
    bar: '\u0304',
    overline: '\u0304',
    vec: '\u20D7',
};

const UNICODE_SUBSCRIPT_MAP: Readonly<Record<string, string>> = {
    '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
    '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
    a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
    β: 'ᵦ', γ: 'ᵧ', ρ: 'ᵨ', φ: 'ᵩ', χ: 'ᵪ',
};

const UNICODE_SUPERSCRIPT_MAP: Readonly<Record<string, string>> = {
    '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
    '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', "'": '′',
    a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ⁱ', j: 'ʲ', k: 'ᵏ', l: 'ˡ', m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ', t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ', y: 'ʸ', z: 'ᶻ',
    H: 'ᴴ', I: 'ᴵ', K: 'ᴷ', L: 'ᴸ', M: 'ᴹ', N: 'ᴺ', P: 'ᴾ', R: 'ᴿ', T: 'ᵀ', V: 'ⱽ', W: 'ᵂ',
};

const MATH_DECORATION_PATTERN = /\\(?:mathcal|mathbb|mathbf|boldsymbol|mathrm|mathit|text|operatorname|hat|tilde|bar|vec|overline|underline)\{([^{}]+)\}/gu;
const DISPLAY_UNWRAP_PATTERN = /\\(?:mathbf|boldsymbol|mathrm|mathit|text|operatorname|underline)\{([^{}]+)\}/gu;
const SYMBOL_TOKEN_SOURCE = '(?:\\\\(?:alpha|beta|gamma|delta|varepsilon|epsilon|zeta|eta|vartheta|theta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|varphi|phi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Phi|Psi|Omega)|\\\\(?:mathcal|mathbb|mathbf|boldsymbol|mathrm)\\{[A-Za-z]\\}|[α-ωΑ-Ω]|[A-Za-z])(?:(?:_\\{(?:\\\\(?:text|mathrm)\\{[A-Za-z0-9,+-]{1,12}\\}|[A-Za-z0-9,+-]{1,12})\\}|_[A-Za-z0-9]{1,6})|(?:\\^\\{(?:\\\\(?:text|mathrm)\\{[A-Za-z0-9()+,*-]{1,12}\\}|[A-Za-z0-9()+,*-]{1,12})\\}|\\^[A-Za-z0-9*′\']{1,4})){0,2}';
const EXPLICIT_SYMBOL_DEFINITION_PATTERNS: readonly RegExp[] = [
    new RegExp(`\\b(?:[Ww]here|[Hh]ere)\\s+\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s+(?:denotes|represents|is|stands\\s+for|refers\\s+to|means|indicates|parameterizes|controls)\\s+([^.!?;\\n]{4,240})`, 'gu'),
    new RegExp(`\\b(?:[Ll]et|[Ss]uppose|[Aa]ssume)\\s+\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s+(?:be|denote|represent)\\s+([^.!?;\\n]{4,240})`, 'gu'),
    new RegExp(`\\b[Ww]e\\s+(?:define|denote|set|write)\\s+\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s+(?:as|to\\s+be)\\s+([^.!?;\\n]{4,240})`, 'gu'),
    new RegExp(`(?:其中|这里|令|设)\\s*\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s*(?:表示|代表|定义为|为|指代|指)\\s*([^。！？；\\n]{3,180})`, 'gu'),
];
const HEURISTIC_SYMBOL_DEFINITION_PATTERNS: readonly RegExp[] = [
    new RegExp(`(?:^|[\\s,(])\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s*(?:∈|\\\\in|:=|≔)\\s*([^.!?;。；\\n]{2,160})`, 'gu'),
];
const STOP_SINGLE_LETTERS = new Set(['a', 'A', 'I']);

function clampSentence(sentence: string, maxChars: number): string {
    const compact = sentence.replace(/\s+/gu, ' ').trim();
    return compact.length <= maxChars ? compact : `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

const LATEX_COMMAND_TO_UNICODE: Readonly<Record<string, string>> = {
    ...LATEX_GREEK_TO_UNICODE,
    ...LATEX_MISC_TO_UNICODE,
};

const LATEX_COMMAND_PATTERN = new RegExp(
    `\\\\(?:${Object.keys(LATEX_COMMAND_TO_UNICODE)
        .map(cmd => cmd.slice(1))
        .sort((a, b) => b.length - a.length)
        .join('|')})(?![A-Za-z])`,
    'gu',
);

const ASCII_WORD_TOKEN_PATTERN = /^[A-Za-z0-9_]+$/u;

function replaceLatexCommands(input: string): string {
    if (!input.includes('\\')) return input;
    return input.replace(LATEX_COMMAND_PATTERN, match => LATEX_COMMAND_TO_UNICODE[match]!);
}

function mapScriptChars(content: string, table: Readonly<Record<string, string>>, maxLength: number): string | null {
    const chars = [...content];
    if (!chars.length || chars.length > maxLength) return null;
    let mapped = '';
    for (const ch of chars) {
        const glyph = table[ch];
        if (!glyph) return null;
        mapped += glyph;
    }
    return mapped;
}

/**
 * 将数学符号格式化为清晰优雅的可读排版文本（避免直接将裸 LaTeX 源码如 `\theta_t` 当主标题）。
 * 例如：`\theta_t` -> `θₜ`、`\mathcal{L}_{\text{cal}}` -> `ℒ_cal`、`W_Q^{(l)}` -> `W_Q⁽ˡ⁾`。
 */
export function formatPaperSymbolDisplay(displayText: string, displayLatex?: string): string {
    const raw = (displayLatex?.trim() || displayText.trim()).replace(/^\$+|\$+$/gu, '').trim();
    if (!raw) return '';

    let current = raw;
    current = current.replace(/\\mathcal\{([A-Z])\}/gu, (_, letter: string) => LATEX_MATHCAL_TO_UNICODE[letter]!);
    current = current.replace(/\\mathbb\{([A-Z])\}/gu, (_, letter: string) => LATEX_MATHBB_TO_UNICODE[letter] ?? letter);

    let previous = '';
    while (current !== previous) {
        previous = current;
        current = current.replace(DISPLAY_UNWRAP_PATTERN, '$1');
    }

    current = replaceLatexCommands(current);
    current = current.replace(/\\(hat|tilde|bar|overline|vec)\{([^{}]+)\}/gu, (_, kind: string, inner: string) => {
        const mark = LATEX_ACCENT_COMBINING[kind]!;
        return `${inner.trim()}${mark}`;
    });

    current = current.replace(/_(?:\{([^{}]+)\}|([A-Za-z0-9α-ωΑ-Ω]))/gu, (_, braced?: string, single?: string) => {
        const content = (braced ?? single)!.replace(/\s+/gu, '');
        return mapScriptChars(content, UNICODE_SUBSCRIPT_MAP, 4) ?? `_${content}`;
    });

    current = current.replace(/\^(?:\{([^{}]+)\}|([A-Za-z0-9*′']))/gu, (_, braced?: string, single?: string) => {
        const content = (braced ?? single)!.replace(/\s+/gu, '');
        return mapScriptChars(content, UNICODE_SUPERSCRIPT_MAP, 6) ?? `^${content}`;
    });

    return current.replace(/[{}]/gu, '').replace(/\s+/gu, '');
}

function stripMathFormatting(raw: string): string {
    let current = raw.replace(/^\$+|\$+$/gu, '').trim();
    let previous = '';
    while (current !== previous) {
        previous = current;
        current = current.replace(MATH_DECORATION_PATTERN, '$1');
    }
    return replaceLatexCommands(current).replace(/\s+/gu, '');
}

/** 将 LaTeX 或 Unicode 数学符号归一化为唯一键、可读展示文本、原子基底与子符号列表。 */
export function normalizeSymbolKey(raw: string): NormalizedPaperSymbol | null {
    const trimmed = raw.replace(/^\$+|\$+$/gu, '').trim();
    if (!trimmed || trimmed.length > 48) return null;
    const normalized = stripMathFormatting(trimmed);
    if (!normalized) return null;

    // 拆解基底与上下标：如 W_Q^{(l)} -> base "W", parts ["W", "Q", "l"]
    const strippedBraces = normalized.replace(/[{}()]/gu, '');
    const segments = strippedBraces.split(/[_^]/u).filter(Boolean);
    if (!segments.length) return null;

    const baseSymbol = segments[0];
    if (baseSymbol.length > 3 || (baseSymbol.length === 1 && STOP_SINGLE_LETTERS.has(baseSymbol) && segments.length === 1)) {
        return null;
    }
    if (!/^[A-Za-zα-ωΑ-Ω]$/u.test(baseSymbol)) return null;

    const parts: string[] = [];
    for (const seg of segments) {
        for (const piece of seg.split(/[,+-]/u).filter(Boolean)) {
            if (!parts.includes(piece)) parts.push(piece);
        }
    }

    const canonicalKey = normalized.replace(/[{}]/gu, '');
    const displayLatex = trimmed.includes('\\') || /[_^]/u.test(trimmed) ? trimmed : undefined;
    return {
        canonicalKey,
        displayText: canonicalKey,
        displayLatex,
        baseSymbol,
        parts,
    };
}

function splitSentences(text: string): Array<{sentence: string; offset: number}> {
    const results: Array<{sentence: string; offset: number}> = [];
    const matcher = /[^.!?。！？\n]+(?:[.!?。！？]+|$)/gu;
    for (const match of text.matchAll(matcher)) {
        const raw = match[0];
        const trimmed = raw.trim();
        if (!trimmed) continue;
        results.push({sentence: trimmed, offset: match.index + raw.indexOf(trimmed)});
    }
    return results;
}

function collectPatternDefinitions(
    sentence: string,
    offset: number,
    patterns: readonly RegExp[],
    confidence: PaperDefinitionConfidence,
    anchor: PaperAnchor,
    baseOrderKey: number,
    clampedSentence: string,
    translatedSentence: string | undefined,
    seenInSentence: Set<string>,
    output: ExtractedSymbolDefinition[],
): void {
    for (const pattern of patterns) {
        pattern.lastIndex = 0;
        for (const match of sentence.matchAll(pattern)) {
            const rawToken = match[1];
            const expansion = match[2].trim();
            const normalized = normalizeSymbolKey(rawToken);
            if (!normalized || seenInSentence.has(normalized.canonicalKey)) continue;
            // 单字母普通词需带上下标、希腊字母、LaTeX 或显式定义语境。
            if (confidence === 'heuristic' && /^[a-z]$/u.test(normalized.canonicalKey)) continue;
            seenInSentence.add(normalized.canonicalKey);
            const tokenOffset = match[0].indexOf(rawToken);
            const charStart = offset + match.index + tokenOffset;
            const charEnd = charStart + rawToken.length;
            output.push({
                symbol: normalized,
                charStart,
                charEnd,
                definition: {
                    anchor: {...anchor, charStart, charEnd},
                    sentence: clampedSentence,
                    translatedSentence,
                    expansion,
                    confidence,
                    orderKey: baseOrderKey + charStart,
                },
            });
        }
    }
}

/** 启发式抽取段落中的数学符号首次定义（优先显式定义句，其次集合/赋值定义）。 */
export function extractSymbolDefinitions(
    text: string,
    anchor: PaperAnchor,
    baseOrderKey: number,
    maxSentenceChars = 480,
    translatedSentence?: string,
): ExtractedSymbolDefinition[] {
    const output: ExtractedSymbolDefinition[] = [];
    for (const {sentence, offset} of splitSentences(text)) {
        const clamped = clampSentence(sentence, maxSentenceChars);
        const seen = new Set<string>();
        collectPatternDefinitions(sentence, offset, EXPLICIT_SYMBOL_DEFINITION_PATTERNS, 'explicit', anchor, baseOrderKey, clamped, translatedSentence, seen, output);
        collectPatternDefinitions(sentence, offset, HEURISTIC_SYMBOL_DEFINITION_PATTERNS, 'heuristic', anchor, baseOrderKey, clamped, translatedSentence, seen, output);
    }
    return output;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export type SymbolOccurrenceMatcher = (text: string) => SymbolOccurrenceSpan[];

/**
 * 预编译已索引符号集合的单遍出现点匹配器，避免按段落重复排序与编译正则。
 * 按符号键长度优先分配归属，并在同一匹配起点优先匹配更长记号（如 `\theta_t` 优先于 `\theta`）。
 */
export function createSymbolOccurrenceMatcher(
    knownSymbols: ReadonlyMap<string, Pick<PaperSymbolDefinition, 'canonicalKey' | 'displayLatex'>>,
): SymbolOccurrenceMatcher {
    const ordered = [...knownSymbols.values()].sort((a, b) => b.canonicalKey.length - a.canonicalKey.length);
    const tokenToCanonical = new Map<string, string>();
    const tokens: Array<{token: string; order: number}> = [];

    let order = 0;
    const registerToken = (token: string, canonicalKey: string): void => {
        if (!token || tokenToCanonical.has(token)) return;
        tokenToCanonical.set(token, canonicalKey);
        tokens.push({token, order: order++});
    };

    for (const entry of ordered) {
        registerToken(entry.canonicalKey, entry.canonicalKey);
        if (entry.displayLatex) registerToken(entry.displayLatex, entry.canonicalKey);
    }

    if (!tokens.length) return () => [];
    tokens.sort((left, right) => right.token.length - left.token.length || left.order - right.order);
    const pattern = new RegExp(
        tokens.map(({token}) => {
            const escaped = escapeRegExp(token);
            return ASCII_WORD_TOKEN_PATTERN.test(token)
                ? `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`
                : escaped;
        }).join('|'),
        'gu',
    );

    return (text: string): SymbolOccurrenceSpan[] => {
        if (!text) return [];
        const spans: SymbolOccurrenceSpan[] = [];
        pattern.lastIndex = 0;
        let match = pattern.exec(text);
        while (match !== null) {
            const matched = match[0];
            spans.push({
                canonicalKey: tokenToCanonical.get(matched)!,
                start: match.index,
                end: match.index + matched.length,
            });
            match = pattern.exec(text);
        }
        return spans;
    };
}

/** 在给定文本中定位已索引符号的出现区间，用于页内热区与出现计数。 */
export function findSymbolOccurrences(
    text: string,
    knownSymbols: ReadonlyMap<string, PaperSymbolDefinition>,
): SymbolOccurrenceSpan[] {
    if (!knownSymbols.size || !text) return [];
    return createSymbolOccurrenceMatcher(knownSymbols)(text);
}
