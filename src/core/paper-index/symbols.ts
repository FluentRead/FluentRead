/**
 * @file src/core/paper-index/symbols.ts
 * 文件职责：实现学术论文数学符号归一化、复合上下标拆解、首次定义启发式抽取与全文符号出现点匹配。
 * 主要内容：支持 LaTeX 数学命令与 Unicode 希腊字母互转，解析如 W_Q^(l) 与 θ_t 的基底符号及子成分；通过英中文显式定义句模板与赋值/集合归属启发式提取符号释义，并输出有界定义句与符号出现区间。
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

const MATH_DECORATION_PATTERN = /\\(?:mathcal|mathbf|boldsymbol|mathrm|text|operatorname|hat|tilde|bar|vec|overline|underline)\{([^{}]+)\}/gu;
const SYMBOL_TOKEN_SOURCE = '(?:\\\\(?:alpha|beta|gamma|delta|varepsilon|epsilon|zeta|eta|vartheta|theta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|varphi|phi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Phi|Psi|Omega)|\\\\(?:mathcal|mathbf|boldsymbol|mathrm)\\{[A-Za-z]\\}|[α-ωΑ-Ω]|[A-Za-z])(?:(?:_\\{[A-Za-z0-9,+-]{1,12}\\}|_[A-Za-z0-9]{1,6})|(?:\\^\\{[A-Za-z0-9()+,*-]{1,12}\\}|\\^[A-Za-z0-9*′\']{1,4})){0,2}';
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

function stripMathFormatting(raw: string): string {
    let current = raw.replace(/^\$+|\$+$/gu, '').trim();
    let previous = '';
    while (current !== previous) {
        previous = current;
        current = current.replace(MATH_DECORATION_PATTERN, '$1');
    }
    for (const [cmd, glyph] of Object.entries(LATEX_GREEK_TO_UNICODE)) {
        if (current.includes(cmd)) {
            current = current.replace(new RegExp(`${cmd.replace('\\', '\\\\')}(?![A-Za-z])`, 'gu'), glyph);
        }
    }
    return current.replace(/\s+/gu, '');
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

/** 在给定文本中定位已索引符号的出现区间，用于页内热区与出现计数。 */
export function findSymbolOccurrences(
    text: string,
    knownSymbols: ReadonlyMap<string, PaperSymbolDefinition>,
): SymbolOccurrenceSpan[] {
    if (!knownSymbols.size || !text) return [];
    const spans: SymbolOccurrenceSpan[] = [];
    const occupied: Array<{start: number; end: number}> = [];
    const ordered = [...knownSymbols.values()].sort((a, b) => b.canonicalKey.length - a.canonicalKey.length);

    for (const entry of ordered) {
        const candidates = new Set<string>([entry.canonicalKey]);
        if (entry.displayLatex) candidates.add(entry.displayLatex);
        for (const token of candidates) {
            const isAsciiWord = /^[A-Za-z0-9_]+$/u.test(token);
            const pattern = isAsciiWord
                ? new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(token)}(?![A-Za-z0-9_])`, 'gu')
                : new RegExp(escapeRegExp(token), 'gu');
            for (const match of text.matchAll(pattern)) {
                const start = match.index;
                const end = start + match[0].length;
                if (occupied.some(span => start < span.end && end > span.start)) continue;
                occupied.push({start, end});
                spans.push({canonicalKey: entry.canonicalKey, start, end});
            }
        }
    }
    return spans.sort((left, right) => left.start - right.start);
}
