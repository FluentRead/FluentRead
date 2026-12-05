/**
 * @file integrations/zotero/readingAssist.ts
 * 文件职责：为 Zotero 阅读器与双语卡片提供障碍辅助阅读（智能信息高亮、动态段落阅读焦点聚光灯）与双语对照悬停逐句高亮。
 * 主要内容：复用 FluentRead 核心的本地关键词/信息密度评分与双语分句对齐算法；自动发现 Zotero 7/8/10 嵌套 PDF.js iframe 文档并监听懒渲染与缩放事件；基于共享空间块聚类器（PageBlock[]）按视觉行与分栏构建段落块，实现严格同栏同高度的双语逐句同步、过滤作者/机构/邮箱/标题/引文噪点的逐段智能信息高亮，以及随悬停段落自动伸缩的动态阅读焦点聚光灯。
 * 模块边界：只依赖 FluentRead 纯算法与注入的 Document/Reader 句柄，不访问 Zotero 全局、网络或持久化存储；卸载时完整清理样式、监听、定时器与观察器。
 */
import {alignBilingualSentences, sentenceSpans} from '../../src/core/translation/sentenceAlignment';
import {
    INFORMATION_HIGHLIGHT_PALETTES,
    informationHighlightOpacity,
    presentInformationHeatmap,
    scoreInformationKeywords,
    selectInformationSpans,
} from '../../src/features/information-highlight/domain/public';
import type {
    ReadingHighlightColor,
    ReadingHighlightDensity,
    ReadingHighlightStyle,
} from './contracts';

export interface ReadingAssistOptions {
    hoverSentenceHighlight: boolean;
    informationHighlight: boolean;
    informationHighlightDensity: ReadingHighlightDensity;
    informationHighlightColor: ReadingHighlightColor;
    informationHighlightStyle: ReadingHighlightStyle;
    readingRuler: boolean;
    isBilingualPdf?: boolean;
    dark?: boolean;
}

export interface PdfReaderViewLike {
    _iframeWindow?: Window | null;
    iframeWindow?: Window | null;
}

export interface PdfReaderLike {
    _iframeWindow?: Window | null;
    iframeWindow?: Window | null;
    _primaryView?: PdfReaderViewLike | null;
    _secondaryView?: PdfReaderViewLike | null;
    _internalReader?: {
        _primaryView?: PdfReaderViewLike | null;
        _secondaryView?: PdfReaderViewLike | null;
        _iframeWindow?: Window | null;
    } | null;
}

export interface HighlightRun {
    text: string;
    highlight?: {
        level: number;
        opacity: number;
        rgb: string;
        style: ReadingHighlightStyle;
    };
}

export interface PdfReaderAssistController {
    update(options: Partial<ReadingAssistOptions>): void;
    refresh(): void;
    dispose(): void;
}

const ASSIST_STYLE_ID = 'fluentread-zotero-reader-assist-style';
const OVERLAY_CLASS = 'fr-zotero-assist-overlay';
const PAIR_OVERLAY_CLASS = 'fr-zotero-pair-overlay';
const RULER_ID = 'fluentread-zotero-reading-ruler';
const MAX_PAGE_TEXT_LENGTH = 14_000;
const RULER_BAND_HEIGHT = 54;
const RULER_BLOCK_PAD = 8;
const RULER_MIN_BAND_HEIGHT = 28;
const DOUBLE_WIDTH_ASPECT_THRESHOLD = 1.15;
// Matches pdfExport.ts layout geometry: gap = clamp(w * 0.025, 8, 24), total = 2w + gap.
const SIDE_BY_SIDE_HALF_RATIO = 1 / 2.025;

const CJK_RE = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/u;
const LATIN_WORD_RE = /[A-Za-z]{3,}/u;
const SENTENCE_END_RE = /[.!?。！？]/u;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u;
const URL_RE = /(?:https?:\/\/|www\.|arxiv:\d)/iu;
const CITATION_ENTRY_RE = /^\s*\[\d+\]\s*/u;
const BARE_CITATION_OR_NUM_RE = /^\s*\[?\d{1,3}(?:\s*[,–-]\s*\d{1,3})*\]?\s*$/u;
const HEADING_NUMBER_RE = /^\s*(\d+(?:\.\d+)*)\.?\s+\S/u;
const HEADING_PREFIX_RE = /^\s*(?:\d+(?:\.\d+)*\.?\s+|abstract\b|摘要|引言|背景|相关工作|方法|实验|结果|讨论|结论|参考文献|致谢|附录|introduction\b|background\b|related\s+work\b|method(?:ology)?\b|experiments?\b|results?\b|discussion\b|conclusions?\b|references\b|acknowledg(?:e)?ments?\b|appendix\b|table\s+\d|figure\s+\d|fig\.\s*\d)/iu;
const AFFILIATION_RE = /\b(?:University\s+of|Department\s+of|Institute\s+of|School\s+of|College\s+of|Faculty\s+of|Google\s+Brain|Google\s+Research|Microsoft\s+Research|Meta\s+AI|OpenAI|DeepMind|Laboratory|Labs?|Proceedings\s+of|Conference\s+on|NeurIPS|NIPS|ICML|ICLR|CVPR|ACL|EMNLP|IEEE|ACM|Preprint|Equal\s+contribution|Work\s+performed\s+while|Corresponding\s+author|Listing\s+order)\b|大学|学院|研究院|研究所|实验室|通信作者|通讯作者|同等贡献|谷歌大脑|谷歌研究/iu;
const FOOTNOTE_PREFIX_RE = /^\s*(?:[*†‡§¶]|\d+\s*(?:Equal|Work\s+performed|Listing\s+order|Corresponding|同等贡献))/iu;

/** 将纯文本切分为带智能信息高亮热力属性的片段，供划词卡片、侧栏与测试复用。 */
export function computeInfoHighlightRuns(
    text: string,
    options: Pick<
        ReadingAssistOptions,
        'informationHighlightDensity' | 'informationHighlightColor' | 'informationHighlightStyle' | 'dark'
    >,
): HighlightRun[] {
    if (!text) return [];
    const palette = INFORMATION_HIGHLIGHT_PALETTES[options.informationHighlightColor] ?? INFORMATION_HIGHLIGHT_PALETTES.rose;
    const scored = scoreInformationKeywords(text);
    const spans = options.informationHighlightStyle === 'heatmap'
        ? presentInformationHeatmap(text, scored.spans, options.informationHighlightDensity)
        : selectInformationSpans(text, scored.spans, options.informationHighlightDensity)
            .map(span => ({...span, level: 5}));
    if (!spans.length) return [{text}];

    const runs: HighlightRun[] = [];
    let cursor = 0;
    for (const span of spans) {
        if (span.start < cursor || span.end <= span.start || span.end > text.length) continue;
        if (span.start > cursor) runs.push({text: text.slice(cursor, span.start)});
        const opacity = informationHighlightOpacity(
            options.informationHighlightStyle,
            span.level,
            'standard',
            Boolean(options.dark),
        );
        runs.push({
            text: text.slice(span.start, span.end),
            highlight: {
                level: span.level,
                opacity,
                rgb: palette.rgb,
                style: options.informationHighlightStyle,
            },
        });
        cursor = span.end;
    }
    if (cursor < text.length) runs.push({text: text.slice(cursor)});
    return runs;
}

/** 将纯文本按智能信息高亮规则渲染到指定容器内（纯文本节点 + 轻量 mark，零 innerHTML）。 */
export function appendInfoHighlightedText(
    doc: Document,
    parent: HTMLElement,
    text: string,
    options: Pick<
        ReadingAssistOptions,
        'informationHighlight' | 'informationHighlightDensity' | 'informationHighlightColor' | 'informationHighlightStyle' | 'dark'
    >,
): void {
    if (!options.informationHighlight || !text.trim()) {
        parent.appendChild(doc.createTextNode(text));
        return;
    }
    const runs = computeInfoHighlightRuns(text, options);
    for (const run of runs) {
        if (!run.highlight) {
            parent.appendChild(doc.createTextNode(run.text));
            continue;
        }
        const mark = doc.createElement('mark');
        mark.className = 'fr-info-mark';
        mark.textContent = run.text;
        if (run.highlight.style === 'underline') {
            mark.style.background = 'transparent';
            mark.style.color = 'inherit';
            mark.style.textDecoration = 'underline';
            mark.style.textDecorationColor = `rgb(${run.highlight.rgb} / ${run.highlight.opacity})`;
            mark.style.textDecorationThickness = '2px';
            mark.style.textUnderlineOffset = '2px';
        } else {
            mark.style.background = `rgb(${run.highlight.rgb} / ${run.highlight.opacity})`;
            mark.style.color = 'inherit';
            mark.style.borderRadius = '3px';
            mark.style.padding = '0 1px';
        }
        parent.appendChild(mark);
    }
}

/**
 * 构建双语对照 DOM：开启双语悬停高亮时，鼠标划过或键盘聚焦原文/译文任意一句，对应句同步点亮；
 * 同时支持叠加智能信息高亮。
 */
export function createBilingualInteractiveElement(
    doc: Document,
    sourceText: string,
    translatedText: string,
    options: ReadingAssistOptions,
    layout: 'stacked' | 'target-only' = 'stacked',
): HTMLElement {
    const root = doc.createElement('div');
    root.className = 'fr-bilingual-interactive';

    const pairs = options.hoverSentenceHighlight && layout === 'stacked'
        ? alignBilingualSentences(sourceText, translatedText)
        : [];

    const sourceNodes: HTMLElement[] = [];
    const targetNodes: HTMLElement[] = [];

    const setActivePair = (activeIndex: number | null) => {
        for (let i = 0; i < sourceNodes.length; i++) {
            sourceNodes[i].classList.toggle('is-pair-active', activeIndex === i);
        }
        for (let i = 0; i < targetNodes.length; i++) {
            targetNodes[i].classList.toggle('is-pair-active', activeIndex === i);
        }
    };

    const appendSegmentedBlock = (
        text: string,
        spans: Array<{start: number; end: number}>,
        bucket: HTMLElement[],
        className: string,
    ): HTMLElement => {
        const block = doc.createElement('div');
        block.className = className;
        if (!spans.length) {
            appendInfoHighlightedText(doc, block, text, options);
            return block;
        }
        let cursor = 0;
        spans.forEach((span, index) => {
            if (span.start > cursor) {
                block.appendChild(doc.createTextNode(text.slice(cursor, span.start)));
            }
            const sentence = doc.createElement('span');
            sentence.className = 'fr-bi-sentence';
            sentence.dataset.frPairIndex = String(index);
            appendInfoHighlightedText(doc, sentence, text.slice(span.start, span.end), options);
            sentence.addEventListener('pointerenter', () => setActivePair(index));
            sentence.addEventListener('pointerleave', () => setActivePair(null));
            block.appendChild(sentence);
            bucket.push(sentence);
            cursor = span.end;
        });
        if (cursor < text.length) {
            block.appendChild(doc.createTextNode(text.slice(cursor)));
        }
        return block;
    };

    if (layout === 'stacked') {
        root.appendChild(appendSegmentedBlock(
            sourceText,
            pairs.map(pair => pair.source),
            sourceNodes,
            'fr-bi-source',
        ));
    }
    root.appendChild(appendSegmentedBlock(
        translatedText,
        pairs.map(pair => pair.translation),
        targetNodes,
        'fr-bi-target',
    ));
    return root;
}

interface BoxRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

interface BoundingBox {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

interface TextLayerRun {
    node: Text;
    start: number;
    end: number;
}

interface PageTextIndex {
    text: string;
    runs: TextLayerRun[];
    sentences: Array<{start: number; end: number}>;
}

interface SentenceGeometry {
    rects: BoxRect[];
    bbox: BoundingBox;
}

interface PositionedPiece {
    node: Text;
    raw: string;
    left: number;
    top: number;
    right: number;
    bottom: number;
    height: number;
    fontSize: number;
    half: 'left' | 'right';
}

interface VisualLine {
    pieces: PositionedPiece[];
    left: number;
    top: number;
    right: number;
    bottom: number;
    height: number;
    fontSize: number;
    text: string;
}

const CITATION_BRACKET_RE = /\[(\d+(?:\s*[,;–-]\s*\d+)*)\]/gu;
const ANCHOR_NUM_RE = /\b\d+(?:\.\d+)?%?\b/gu;
const ANCHOR_IDENT_RE = /\b(?:[A-Z]{2,}[a-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*|[A-Z]\d{2,})\b/gu;
const SHORT_LINE_END_PUNCT_RE = /[.!?。！？…]["”'’)\]]*\s*$/u;

function extractAnchorTokens(text: string): Set<string> {
    const tokens = new Set<string>();
    if (!text) return tokens;
    for (const match of text.matchAll(CITATION_BRACKET_RE)) {
        for (const num of match[1].split(/[,;–\s-]+/u)) {
            if (num) tokens.add(`c:${num}`);
        }
    }
    for (const match of text.matchAll(ANCHOR_NUM_RE)) {
        const val = match[0];
        if (val.length >= 2 || val.includes('.')) tokens.add(`n:${val}`);
    }
    for (const match of text.matchAll(ANCHOR_IDENT_RE)) {
        tokens.add(`id:${match[0].toLowerCase()}`);
    }
    return tokens;
}

function computeAnchorTokenScore(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
    if (!a.size || !b.size) return 0;
    let shared = 0;
    let sharedCitations = 0;
    for (const tok of a) {
        if (b.has(tok)) {
            shared++;
            if (tok.startsWith('c:')) sharedCitations++;
        }
    }
    if (shared === 0) return 0;
    const overlapCoeff = shared / Math.min(a.size, b.size);
    const citationBoost = sharedCitations > 0 ? Math.min(1, sharedCitations * 0.35) : 0;
    return Math.min(1.5, overlapCoeff + citationBoost);
}

interface PageBlock {
    id: number;
    half: 'full' | 'left' | 'right';
    bbox: BoundingBox;
    lineCount: number;
    fontSize: number;
    headingNumber?: string;
    isHeading: boolean;
    isProse: boolean;
    anchorTokens: Set<string>;
    index: PageTextIndex;
}

interface PageBlocksCacheEntry {
    signature: string;
    width: number;
    height: number;
    doubleWidth: boolean;
    full: PageBlock[];
    left: PageBlock[];
    right: PageBlock[];
}

function isElementNode(value: unknown): value is Element {
    return Boolean(value && typeof value === 'object' && (value as {nodeType?: number}).nodeType === 1);
}

function resolveElementTarget(target: EventTarget | null): Element | null {
    if (!target || typeof target !== 'object') return null;
    const node = target as {nodeType?: number; parentElement?: Element | null};
    if (node.nodeType === 1) return target as Element;
    return node.parentElement ?? null;
}

function safeDocAlive(doc: Document | null | undefined): doc is Document {
    if (!doc) return false;
    try {
        const view = doc.defaultView;
        if (view && view.closed) return false;
        return Boolean(doc.documentElement || doc.body);
    } catch {
        return false;
    }
}

function textLayerSignature(textLayer: Element): string {
    const raw = textLayer.textContent || '';
    return `${textLayer.childNodes.length}:${raw.length}:${raw.slice(0, 48)}:${raw.slice(-48)}`;
}

function isDoubleWidthPage(pageRect: {width: number; height: number}): boolean {
    return pageRect.width > 0 && pageRect.height > 0 && pageRect.width > pageRect.height * DOUBLE_WIDTH_ASPECT_THRESHOLD;
}

function hasDistinctBilingualScripts(leftBlocks: readonly PageBlock[], rightBlocks: readonly PageBlock[]): boolean {
    const leftText = leftBlocks.map(b => b.index.text).join(' ');
    const rightText = rightBlocks.map(b => b.index.text).join(' ');
    const leftCjk = CJK_RE.test(leftText);
    const rightCjk = CJK_RE.test(rightText);
    const leftLatin = LATIN_WORD_RE.test(leftText);
    const rightLatin = LATIN_WORD_RE.test(rightText);
    return (leftCjk && rightLatin && !rightCjk) || (rightCjk && leftLatin && !leftCjk);
}

function computeBoundingBox(rects: readonly BoxRect[]): BoundingBox | undefined {
    if (!rects.length) return undefined;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const r of rects) {
        if (r.left < left) left = r.left;
        if (r.top < top) top = r.top;
        if (r.left + r.width > right) right = r.left + r.width;
        if (r.top + r.height > bottom) bottom = r.top + r.height;
    }
    return {left, top, right, bottom};
}

function extractHeadingNumber(text: string): string | undefined {
    const m = text.match(HEADING_NUMBER_RE);
    return m ? m[1] : undefined;
}

function isHeadingLikeLine(text: string, fontSize: number, medianBodyFontSize: number): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (medianBodyFontSize > 0 && fontSize > medianBodyFontSize * 1.24) return true;
    const isShort = CJK_RE.test(trimmed) ? trimmed.length <= 28 : trimmed.length <= 64;
    if (!isShort) return false;
    if (SENTENCE_END_RE.test(trimmed)) return false;
    return HEADING_PREFIX_RE.test(trimmed);
}

function stripInitialPeriods(text: string): string {
    return text.replace(/\b[A-Z\u00C0-\u024F]\.(?=\s|$)/gu, ' ');
}

function looksLikeAuthorNameCluster(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || SENTENCE_END_RE.test(stripInitialPeriods(trimmed))) return false;
    const tokens = trimmed.replace(/[∗*†‡§¶,;&]+/gu, ' ').split(/\s+/u).filter(Boolean);
    if (tokens.length < 2 || tokens.length > 48) return false;
    let nameLike = 0;
    for (const tok of tokens) {
        if (/^[A-Z\u00C0-\u024F][a-z\u00C0-\u024F'-]{1,22}$/u.test(tok) || /^[A-Z\u00C0-\u024F]\.$/u.test(tok)) {
            nameLike++;
        }
    }
    return nameLike / tokens.length >= 0.6;
}

function isEligibleProseBlock(
    text: string,
    lineCount: number,
    fontSize: number,
    medianBodyFontSize: number,
    isHeading: boolean,
): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (isHeading) return false;
    if (medianBodyFontSize > 0 && fontSize > medianBodyFontSize * 1.35) return false;
    if (CITATION_ENTRY_RE.test(trimmed)) return false;
    if (FOOTNOTE_PREFIX_RE.test(trimmed) && lineCount <= 3) return false;

    const hasCjk = CJK_RE.test(trimmed);
    const compactLen = trimmed.replace(/\s+/gu, '').length;
    const latinWords = trimmed.match(/[A-Za-z\u00C0-\u024F]{2,}/gu) ?? [];
    const withoutInitials = stripInitialPeriods(trimmed);
    const hasSentencePunct = SENTENCE_END_RE.test(withoutInitials);
    const sentenceEndCount = (withoutInitials.match(/[.!?。！？]/gu) ?? []).length;

    // Short titles, labels, and InfoLens readingText minimum length checks.
    if (hasCjk) {
        if (compactLen < 16) return false;
        if (lineCount <= 2 && compactLen < 28 && !hasSentencePunct) return false;
    } else {
        if (trimmed.length < 24 || latinWords.length < 4) return false;
        if (trimmed.length < 40 && /\d/u.test(trimmed) && latinWords.length < 4) return false;
        if (lineCount <= 2 && trimmed.length < 55 && !hasSentencePunct) return false;
    }

    // Short heading-like lines (e.g., "1 引言", "2 Background", "Abstract").
    if (lineCount <= 2 && HEADING_PREFIX_RE.test(trimmed) && !hasSentencePunct) return false;

    // Author / affiliation / email / URL / venue metadata blocks.
    if ((EMAIL_RE.test(trimmed) || URL_RE.test(trimmed)) && (sentenceEndCount < 2 || trimmed.length < 180)) {
        return false;
    }
    if (AFFILIATION_RE.test(trimmed) && (lineCount <= 4 || sentenceEndCount < 2)) {
        return false;
    }
    if (!hasCjk && looksLikeAuthorNameCluster(trimmed)) {
        return false;
    }

    return true;
}

function isFilteredHighlightSpan(spanText: string): boolean {
    const trimmed = spanText.trim();
    if (!trimmed || trimmed.length <= 1 && !CJK_RE.test(trimmed)) return true;
    if (EMAIL_RE.test(trimmed) || URL_RE.test(trimmed)) return true;
    if (BARE_CITATION_OR_NUM_RE.test(trimmed)) return true;
    if (/^[\p{P}\p{S}\s]+$/u.test(trimmed)) return true;
    return false;
}

function measurePieceRect(node: Text, pageRect: DOMRect): {left: number; top: number; right: number; bottom: number; height: number; fontSize: number} | undefined {
    const parent = node.parentElement;
    if (!parent) return undefined;
    try {
        if (typeof parent.getBoundingClientRect === 'function') {
            const rect = parent.getBoundingClientRect();
            if (rect.width >= 0.5 && rect.height >= 0.5) {
                const inlineSize = parseFloat((parent as HTMLElement).style?.fontSize || '');
                const fontSize = Number.isFinite(inlineSize) && inlineSize > 2 ? inlineSize : rect.height;
                return {
                    left: rect.left - pageRect.left,
                    top: rect.top - pageRect.top,
                    right: rect.right - pageRect.left,
                    bottom: rect.bottom - pageRect.top,
                    height: rect.height,
                    fontSize,
                };
            }
        }
    } catch { /* ignore */ }
    return undefined;
}

function computeMedianBodyFontSize(lines: readonly VisualLine[]): number {
    if (!lines.length) return 12;
    const weights: Array<{size: number; weight: number}> = [];
    let totalWeight = 0;
    for (const line of lines) {
        if (line.fontSize < 5 || line.fontSize > 36) continue;
        const w = Math.max(1, line.text.trim().length);
        weights.push({size: line.fontSize, weight: w});
        totalWeight += w;
    }
    if (!weights.length) return lines[0].fontSize || 12;
    weights.sort((a, b) => a.size - b.size);
    let acc = 0;
    const target = totalWeight / 2;
    for (const entry of weights) {
        acc += entry.weight;
        if (acc >= target) return entry.size;
    }
    return weights[weights.length - 1].size;
}

function joinLinePiecesText(pieces: readonly PositionedPiece[]): string {
    let out = '';
    for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i];
        if (i > 0) {
            const prev = pieces[i - 1];
            const gap = piece.left - prev.right;
            const prevEnd = out.slice(-1);
            const curStart = piece.raw.slice(0, 1);
            const needsSpace = gap > Math.max(1.5, Math.min(prev.height, piece.height) * 0.16)
                && !/\s/u.test(prevEnd)
                && !/\s/u.test(curStart)
                && !(CJK_RE.test(prevEnd) && CJK_RE.test(curStart));
            if (needsSpace) out += ' ';
        }
        out += piece.raw;
    }
    return out;
}

function buildVisualLines(pieces: PositionedPiece[], regionWidth: number): VisualLine[] {
    if (!pieces.length) return [];
    const sorted = [...pieces].sort((a, b) => a.top - b.top || a.left - b.left);
    // Step 1: Group into horizontal bands by vertical alignment.
    const bands: Array<{items: PositionedPiece[]; top: number; bottom: number; height: number}> = [];
    for (const piece of sorted) {
        let targetBand: (typeof bands)[number] | undefined;
        for (let i = bands.length - 1; i >= 0; i--) {
            const band = bands[i];
            if (piece.top - band.bottom > Math.max(6, band.height * 0.8)) break;
            const refH = Math.max(3, Math.min(piece.height, band.height));
            const topDelta = Math.abs(piece.top - band.top);
            const vOverlap = Math.min(band.bottom, piece.bottom) - Math.max(band.top, piece.top);
            if (topDelta <= refH * 0.55 || vOverlap >= refH * 0.45) {
                targetBand = band;
                break;
            }
        }
        if (targetBand) {
            targetBand.items.push(piece);
            targetBand.top = Math.min(targetBand.top, piece.top);
            targetBand.bottom = Math.max(targetBand.bottom, piece.bottom);
            targetBand.height = Math.max(targetBand.height, piece.height);
        } else {
            bands.push({items: [piece], top: piece.top, bottom: piece.bottom, height: piece.height});
        }
    }

    // Step 2: Split each horizontal band at column gutters (large horizontal gaps).
    const lines: VisualLine[] = [];
    for (const band of bands) {
        band.items.sort((a, b) => a.left - b.left);
        const gutterThreshold = Math.max(24, regionWidth * 0.055);
        let segment: PositionedPiece[] = [band.items[0]];
        const flush = (seg: PositionedPiece[]) => {
            let left = Infinity;
            let top = Infinity;
            let right = -Infinity;
            let bottom = -Infinity;
            let fontWeighted = 0;
            let weightSum = 0;
            for (const p of seg) {
                if (p.left < left) left = p.left;
                if (p.top < top) top = p.top;
                if (p.right > right) right = p.right;
                if (p.bottom > bottom) bottom = p.bottom;
                const w = Math.max(1, p.raw.trim().length);
                fontWeighted += p.fontSize * w;
                weightSum += w;
            }
            lines.push({
                pieces: seg,
                left,
                top,
                right,
                bottom,
                height: Math.max(1, bottom - top),
                fontSize: weightSum > 0 ? fontWeighted / weightSum : Math.max(1, bottom - top),
                text: joinLinePiecesText(seg),
            });
        };
        for (let i = 1; i < band.items.length; i++) {
            const prev = band.items[i - 1];
            const curr = band.items[i];
            const gap = curr.left - prev.right;
            const minH = Math.max(4, Math.min(prev.height, curr.height));
            if (gap > gutterThreshold && gap > minH * 2.2) {
                flush(segment);
                segment = [curr];
            } else {
                segment.push(curr);
            }
        }
        flush(segment);
    }
    return lines;
}

function buildBlockTextIndex(lines: readonly VisualLine[]): PageTextIndex {
    const chunks: string[] = [];
    const runs: TextLayerRun[] = [];
    let offset = 0;
    for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        if (li > 0 && offset > 0 && offset < MAX_PAGE_TEXT_LENGTH) {
            const prevChunk = chunks[chunks.length - 1] ?? '';
            const firstRaw = line.pieces[0]?.raw ?? '';
            const prevEnd = prevChunk.slice(-1);
            const curStart = firstRaw.slice(0, 1);
            if (!/\s/u.test(prevEnd) && !/\s/u.test(curStart) && !(CJK_RE.test(prevEnd) && CJK_RE.test(curStart))) {
                chunks.push(' ');
                offset += 1;
            }
        }
        for (let pi = 0; pi < line.pieces.length; pi++) {
            if (offset >= MAX_PAGE_TEXT_LENGTH) break;
            const piece = line.pieces[pi];
            if (pi > 0) {
                const prev = line.pieces[pi - 1];
                const gap = piece.left - prev.right;
                const prevChunk = chunks[chunks.length - 1] ?? '';
                const prevEnd = prevChunk.slice(-1);
                const curStart = piece.raw.slice(0, 1);
                const needsSpace = gap > Math.max(1.5, Math.min(prev.height, piece.height) * 0.16)
                    && !/\s/u.test(prevEnd)
                    && !/\s/u.test(curStart)
                    && !(CJK_RE.test(prevEnd) && CJK_RE.test(curStart));
                if (needsSpace && offset < MAX_PAGE_TEXT_LENGTH) {
                    chunks.push(' ');
                    offset += 1;
                }
            }
            const room = MAX_PAGE_TEXT_LENGTH - offset;
            const slice = piece.raw.length > room ? piece.raw.slice(0, room) : piece.raw;
            runs.push({node: piece.node, start: offset, end: offset + slice.length});
            chunks.push(slice);
            offset += slice.length;
        }
    }
    const text = chunks.join('');
    const sentences = text.trim() ? sentenceSpans(text, 256) : [];
    return {text, runs, sentences};
}

function computeMedianIntraLineGap(lines: readonly VisualLine[]): number | undefined {
    const gaps: number[] = [];
    for (let i = 1; i < lines.length; i++) {
        const curr = lines[i];
        let nearestGap: number | undefined;
        for (let j = i - 1; j >= 0; j--) {
            const prev = lines[j];
            const vGap = curr.top - prev.bottom;
            if (vGap < 0) continue;
            if (vGap > Math.max(curr.height, prev.height) * 1.15) {
                if (curr.top - prev.top > Math.max(curr.height, prev.height) * 3) break;
                continue;
            }
            const xOverlap = Math.min(prev.right, curr.right) - Math.max(prev.left, curr.left);
            if (xOverlap <= 0) continue;
            const fontDiff = Math.abs(curr.fontSize - prev.fontSize) / Math.max(1, Math.min(curr.fontSize, prev.fontSize));
            if (fontDiff > 0.18) continue;
            if (nearestGap === undefined || vGap < nearestGap) nearestGap = vGap;
        }
        if (nearestGap !== undefined) gaps.push(nearestGap);
    }
    if (gaps.length < 2) return undefined;
    gaps.sort((a, b) => a - b);
    // 45th percentile stays squarely on intra-paragraph leading even when short paragraphs are frequent.
    return gaps[Math.floor((gaps.length - 1) * 0.45)];
}

function computeReferenceLineWidth(lines: readonly VisualLine[], regionWidth: number): number {
    const widths = lines.map(l => l.right - l.left).filter(w => w > 10).sort((a, b) => a - b);
    if (!widths.length) return regionWidth * 0.8;
    return widths[Math.min(widths.length - 1, Math.floor(widths.length * 0.82))];
}

function clusterPiecesIntoBlocks(
    pieces: PositionedPiece[],
    half: 'full' | 'left' | 'right',
    regionWidth: number,
): PageBlock[] {
    const lines = buildVisualLines(pieces, regionWidth);
    if (!lines.length) return [];
    const medianBodyFontSize = computeMedianBodyFontSize(lines);

    // Sort top-to-bottom, left-to-right so active open blocks cleanly separate multi-column flows.
    lines.sort((a, b) => a.top - b.top || a.left - b.left);
    const medianIntraGap = computeMedianIntraLineGap(lines);
    const columnRefWidth = computeReferenceLineWidth(lines, regionWidth);

    interface MutableBlock {
        lines: VisualLine[];
        left: number;
        top: number;
        right: number;
        bottom: number;
        maxLineWidth: number;
        fontSizeSum: number;
        lineHeightSum: number;
        isHeading: boolean;
    }

    const openBlocks: MutableBlock[] = [];
    for (const line of lines) {
        const lineIsHeading = isHeadingLikeLine(line.text, line.fontSize, medianBodyFontSize);
        const lineIsCitationStart = CITATION_ENTRY_RE.test(line.text);
        const lineWidth = line.right - line.left;
        let bestBlock: MutableBlock | undefined;
        let bestScore = -Infinity;

        for (let i = openBlocks.length - 1; i >= 0; i--) {
            const block = openBlocks[i];
            if (lineIsCitationStart) continue;
            if (block.isHeading !== lineIsHeading) continue;

            const blockFontSize = block.fontSizeSum / block.lines.length;
            const fontDiffRatio = Math.abs(line.fontSize - blockFontSize) / Math.max(1, Math.min(line.fontSize, blockFontSize));
            if (fontDiffRatio > 0.18) continue;

            const avgLineH = block.lineHeightSum / block.lines.length;
            const refLineH = Math.max(avgLineH, line.height);
            const vGap = line.top - block.bottom;
            if (vGap < -Math.max(4, line.height * 0.35)) continue;

            // Split paragraphs whenever vertical gap exceeds intra-paragraph leading.
            const maxIntraGap = medianIntraGap !== undefined
                ? Math.max(medianIntraGap * 1.45, refLineH * 0.48)
                : Math.max(6, refLineH * 0.48);
            if (vGap > maxIntraGap) continue;

            // Column / horizontal compatibility check.
            if (line.left >= block.right + 12 || block.left >= line.right + 12) continue;
            const xOverlap = Math.min(block.right, line.right) - Math.max(block.left, line.left);
            const leftDelta = Math.abs(block.left - line.left);
            if (xOverlap <= 0 && leftDelta > Math.max(24, blockFontSize * 2.5)) continue;

            // Short paragraph-ending line rule: end block if previous line is noticeably short AND ends with sentence punctuation.
            const prevLine = block.lines[block.lines.length - 1];
            const prevLineWidth = prevLine.right - prevLine.left;
            const refFullWidth = Math.max(block.maxLineWidth, columnRefWidth);
            if (!block.isHeading && refFullWidth > 0 && prevLineWidth < refFullWidth * 0.82 && SHORT_LINE_END_PUNCT_RE.test(prevLine.text.trim())) {
                continue;
            }

            // First-line indent rule (zero-parskip indented papers like IEEE/ACM):
            // a line indented >= 0.85 * fontSize right of the block's left margin starts a new paragraph.
            const indentDelta = line.left - block.left;
            if (!block.isHeading
                && indentDelta >= blockFontSize * 0.85
                && indentDelta <= blockFontSize * 4.5
                && (block.lines.length >= 2 || SHORT_LINE_END_PUNCT_RE.test(prevLine.text.trim()))) {
                continue;
            }

            // Keep distinct email/author metadata rows from merging into prose.
            const prevText = prevLine.text;
            if (EMAIL_RE.test(prevText) !== EMAIL_RE.test(line.text) && block.lines.length <= 2) continue;

            const overlapRatio = xOverlap > 0
                ? xOverlap / Math.max(1, Math.min(block.right - block.left, line.right - line.left))
                : 0;
            const score = overlapRatio * 2 - vGap / Math.max(1, refLineH) - leftDelta / Math.max(1, regionWidth);
            if (score > bestScore) {
                bestScore = score;
                bestBlock = block;
            }
        }

        if (bestBlock) {
            bestBlock.lines.push(line);
            bestBlock.left = Math.min(bestBlock.left, line.left);
            bestBlock.top = Math.min(bestBlock.top, line.top);
            bestBlock.right = Math.max(bestBlock.right, line.right);
            bestBlock.bottom = Math.max(bestBlock.bottom, line.bottom);
            bestBlock.maxLineWidth = Math.max(bestBlock.maxLineWidth, lineWidth);
            bestBlock.fontSizeSum += line.fontSize;
            bestBlock.lineHeightSum += line.height;
        } else {
            openBlocks.push({
                lines: [line],
                left: line.left,
                top: line.top,
                right: line.right,
                bottom: line.bottom,
                maxLineWidth: lineWidth,
                fontSizeSum: line.fontSize,
                lineHeightSum: line.height,
                isHeading: lineIsHeading,
            });
        }
    }

    return openBlocks.map((b, id) => {
        const index = buildBlockTextIndex(b.lines);
        const fontSize = b.fontSizeSum / b.lines.length;
        const trimmed = index.text.trim();
        const headingNumber = b.isHeading || (b.lines.length <= 2 && !SENTENCE_END_RE.test(trimmed))
            ? extractHeadingNumber(trimmed)
            : undefined;
        const isHeading = b.isHeading || (Boolean(headingNumber) && b.lines.length <= 2 && !SENTENCE_END_RE.test(trimmed));
        const isProse = isEligibleProseBlock(index.text, b.lines.length, fontSize, medianBodyFontSize, isHeading);
        return {
            id,
            half,
            bbox: {left: b.left, top: b.top, right: b.right, bottom: b.bottom},
            lineCount: b.lines.length,
            fontSize,
            headingNumber,
            isHeading,
            isProse,
            anchorTokens: extractAnchorTokens(index.text),
            index,
        };
    });
}

function collectPositionedPieces(textLayer: Element, pageRect: DOMRect): PositionedPiece[] {
    const pieces: PositionedPiece[] = [];
    const midX = pageRect.width * 0.5;
    let totalChars = 0;
    const walk = (node: Node) => {
        if (totalChars >= MAX_PAGE_TEXT_LENGTH * 2) return;
        if (node.nodeType === 3) {
            const textNode = node as Text;
            const raw = textNode.data;
            if (!raw || !raw.trim()) return;
            const rect = measurePieceRect(textNode, pageRect);
            if (!rect) return;
            const centerX = (rect.left + rect.right) / 2;
            pieces.push({
                node: textNode,
                raw,
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
                height: rect.height,
                fontSize: rect.fontSize,
                half: centerX < midX ? 'left' : 'right',
            });
            totalChars += raw.length;
            return;
        }
        if (node.nodeType === 1) {
            const el = node as Element;
            if (el.classList?.contains(OVERLAY_CLASS) || el.classList?.contains(PAIR_OVERLAY_CLASS)) return;
            for (const child of Array.from(el.childNodes)) {
                walk(child);
                if (totalChars >= MAX_PAGE_TEXT_LENGTH * 2) break;
            }
        }
    };
    walk(textLayer);
    return pieces;
}

function measureSpanRects(
    doc: Document,
    pageRect: DOMRect,
    runs: readonly TextLayerRun[],
    start: number,
    end: number,
): BoxRect[] {
    const rects: BoxRect[] = [];
    if (!runs.length) return rects;
    let lo = 0;
    let hi = runs.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (runs[mid].end <= start) lo = mid + 1;
        else hi = mid;
    }
    const canRange = typeof doc.createRange === 'function';
    for (let i = lo; i < runs.length && runs[i].start < end; i++) {
        const run = runs[i];
        const segStart = Math.max(start, run.start) - run.start;
        const segEnd = Math.min(end, run.end) - run.start;
        if (segEnd <= segStart) continue;
        let added = 0;
        if (canRange) {
            try {
                const range = doc.createRange();
                range.setStart(run.node, segStart);
                range.setEnd(run.node, segEnd);
                const clientRects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : [];
                for (const rect of clientRects) {
                    if (rect.width < 1 || rect.height < 1) continue;
                    rects.push({
                        left: rect.left - pageRect.left,
                        top: rect.top - pageRect.top,
                        width: rect.width,
                        height: rect.height,
                    });
                    added++;
                }
            } catch { /* 跨节点变更瞬间跳过陈旧范围 */ }
        }
        if (added === 0) {
            try {
                const parent = run.node.parentElement;
                const parentRect = parent && typeof parent.getBoundingClientRect === 'function'
                    ? parent.getBoundingClientRect()
                    : undefined;
                if (parentRect && parentRect.width >= 1 && parentRect.height >= 1) {
                    const runLen = Math.max(1, run.end - run.start);
                    const startFrac = segStart / runLen;
                    const endFrac = segEnd / runLen;
                    rects.push({
                        left: parentRect.left - pageRect.left + parentRect.width * startFrac,
                        top: parentRect.top - pageRect.top,
                        width: Math.max(2, parentRect.width * (endFrac - startFrac)),
                        height: parentRect.height,
                    });
                }
            } catch { /* ignore detached node */ }
        }
    }
    return rects;
}

function getPageNumber(page: Element): number | undefined {
    const raw = page.getAttribute('data-page-number');
    const num = Number(raw);
    return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function findPairedPageElement(doc: Document, pageNumber: number): Element | undefined {
    const pairedNumber = pageNumber % 2 === 1 ? pageNumber + 1 : pageNumber - 1;
    if (pairedNumber < 1) return undefined;
    return doc.querySelector(`.page[data-page-number="${pairedNumber}"]`) ?? undefined;
}

function buildSentenceGeometries(
    doc: Document,
    pageRect: DOMRect,
    index: PageTextIndex,
): Array<SentenceGeometry | undefined> {
    return index.sentences.map(span => {
        const rects = measureSpanRects(doc, pageRect, index.runs, span.start, span.end);
        const bbox = computeBoundingBox(rects);
        return bbox ? {rects, bbox} : undefined;
    });
}

function isLeafTextLayerElement(element: Element | null): element is Element {
    if (!element) return false;
    if (element.classList?.contains('page') || element.classList?.contains('textLayer')) return false;
    const layer = element.closest?.('.textLayer');
    return Boolean(layer && layer !== element);
}

function hitTestBlock(
    blocks: readonly PageBlock[],
    relX: number,
    relY: number,
    element: Element | null,
    padX = 6,
    padY = 6,
): PageBlock | undefined {
    if (isLeafTextLayerElement(element)) {
        for (const block of blocks) {
            if (block.index.runs.some(run => run.node.parentElement === element || element.contains(run.node))) {
                return block;
            }
        }
    }
    let best: PageBlock | undefined;
    let bestArea = Infinity;
    for (const block of blocks) {
        const {bbox} = block;
        if (relX >= bbox.left - padX && relX <= bbox.right + padX && relY >= bbox.top - padY && relY <= bbox.bottom + padY) {
            const area = (bbox.right - bbox.left) * (bbox.bottom - bbox.top);
            if (area < bestArea) {
                bestArea = area;
                best = block;
            }
        }
    }
    return best;
}

function hitTestSentenceIndex(
    geometries: readonly (SentenceGeometry | undefined)[],
    relX: number,
    relY: number,
    padX = 6,
    padY = 4,
    allowNearestFallback = false,
): number {
    for (let i = 0; i < geometries.length; i++) {
        const geo = geometries[i];
        if (!geo) continue;
        const {bbox} = geo;
        if (relX < bbox.left - padX || relX > bbox.right + padX || relY < bbox.top - padY || relY > bbox.bottom + padY) {
            continue;
        }
        if (geo.rects.some(r =>
            relX >= r.left - padX
            && relX <= r.left + r.width + padX
            && relY >= r.top - padY
            && relY <= r.top + r.height + padY,
        )) {
            return i;
        }
    }
    if (!allowNearestFallback) return -1;
    let bestIdx = -1;
    let bestScore = Infinity;
    for (let i = 0; i < geometries.length; i++) {
        const geo = geometries[i];
        if (!geo) continue;
        const {bbox} = geo;
        const dx = relX < bbox.left ? bbox.left - relX : relX > bbox.right ? relX - bbox.right : 0;
        const dy = relY < bbox.top ? bbox.top - relY : relY > bbox.bottom ? relY - bbox.bottom : 0;
        if (dx > 28 || dy > 22) continue;
        const score = dy * 2 + dx;
        if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
        }
    }
    return bestIdx;
}

function matchOppositeBlock(
    activeBlock: PageBlock,
    otherBlocks: readonly PageBlock[],
    fromRect: {width: number; height: number},
    toRect: {width: number; height: number},
    mode: 'side-by-side-left' | 'side-by-side-right' | 'paired-page',
    anchor?: {sentTop?: number; sentTokens?: ReadonlySet<string>},
): PageBlock | undefined {
    if (!otherBlocks.length || fromRect.height <= 0 || toRect.height <= 0) return undefined;
    const halfW = mode === 'paired-page' ? toRect.width : fromRect.width * SIDE_BY_SIDE_HALF_RATIO;
    const offsetX = mode === 'paired-page' ? 0 : fromRect.width - halfW;
    const scaleX = mode === 'paired-page' ? toRect.width / Math.max(1, fromRect.width) : 1;
    const scaleY = mode === 'paired-page' ? toRect.height / Math.max(1, fromRect.height) : 1;

    const tx1 = mode === 'side-by-side-left'
        ? activeBlock.bbox.left + offsetX
        : mode === 'side-by-side-right'
            ? activeBlock.bbox.left - offsetX
            : activeBlock.bbox.left * scaleX;
    const tx2 = mode === 'side-by-side-left'
        ? activeBlock.bbox.right + offsetX
        : mode === 'side-by-side-right'
            ? activeBlock.bbox.right - offsetX
            : activeBlock.bbox.right * scaleX;
    const ty1 = activeBlock.bbox.top * scaleY;
    const ty2 = activeBlock.bbox.bottom * scaleY;
    const targetCenterX = (tx1 + tx2) / 2;
    const sentTopScaled = anchor?.sentTop !== undefined ? anchor.sentTop * scaleY : undefined;
    const maxYDist = Math.max(56, toRect.height * 0.20);
    const maxYGap = Math.max(48, toRect.height * 0.18);
    const topNorm = Math.max(48, toRect.height * 0.16);

    let best: PageBlock | undefined;
    let bestScore = -Infinity;

    for (const cand of otherBlocks) {
        const {bbox} = cand;
        const yOverlap = Math.max(0, Math.min(bbox.bottom, ty2) - Math.max(bbox.top, ty1));
        const yGap = yOverlap > 0 ? 0 : Math.min(Math.abs(bbox.top - ty2), Math.abs(ty1 - bbox.bottom));
        const topDist = Math.abs(bbox.top - ty1);
        const sentTopDist = sentTopScaled !== undefined ? Math.abs(bbox.top - sentTopScaled) : topDist;

        // Strict vertical proximity guard: NEVER jump across distant sections of the page!
        if (yOverlap === 0 && Math.min(topDist, sentTopDist) > maxYDist && yGap > maxYGap) continue;

        // Column compatibility guard for multi-column academic papers.
        const xOverlap = Math.max(0, Math.min(bbox.right, tx2) - Math.max(bbox.left, tx1));
        const candCenterX = (bbox.left + bbox.right) / 2;
        const xCenterDist = Math.abs(candCenterX - targetCenterX);
        if (xOverlap === 0 && xCenterDist > halfW * 0.34) continue;

        // Structural heading number compatibility: never pair "2 Background" with "1 引言".
        let structureBonus = 0;
        if (activeBlock.headingNumber && cand.headingNumber) {
            if (activeBlock.headingNumber === cand.headingNumber) structureBonus += 3.2;
            else continue;
        } else if (activeBlock.isHeading === cand.isHeading) {
            structureBonus += 0.7;
        }

        // Side-by-side bilingual paragraphs share the SAME `top` Y even when Chinese is 25% shorter vertically!
        const topProximity = 1 - Math.min(1, topDist / topNorm);
        const yUnion = Math.max(1, Math.max(bbox.bottom, ty2) - Math.min(bbox.top, ty1));
        const yIoU = yOverlap / yUnion;
        const xUnion = Math.max(1, Math.max(bbox.right, tx2) - Math.min(bbox.left, tx1));
        const xRatio = xOverlap / xUnion;

        // Hovered sentence vertical anchor: strongly reward containing/top-aligned block, penalize blocks starting well below hovered sentence.
        let sentAnchorBonus = 0;
        if (sentTopScaled !== undefined) {
            if (sentTopScaled >= bbox.top - 14 && sentTopScaled <= bbox.bottom + 14) {
                sentAnchorBonus += 2.2;
            } else if (bbox.top > sentTopScaled + 20) {
                sentAnchorBonus -= Math.min(3.5, (bbox.top - sentTopScaled) / Math.max(24, topNorm * 0.45) * 2.5);
            } else if (sentTopScaled > bbox.bottom + 20) {
                sentAnchorBonus -= Math.min(2.5, (sentTopScaled - bbox.bottom) / Math.max(24, topNorm * 0.5) * 1.8);
            }
        }

        // Citation / number / acronym token overlap bonus (e.g., [13], [7], [35, 2, 5], BLEU, P100).
        const blockTokenScore = computeAnchorTokenScore(activeBlock.anchorTokens, cand.anchorTokens);
        const sentTokenScore = anchor?.sentTokens ? computeAnchorTokenScore(anchor.sentTokens, cand.anchorTokens) : 0;
        const tokenBonus = Math.max(blockTokenScore * 2.4, sentTokenScore * 3.6);

        const score = topProximity * 5.0 + yIoU * 2.5 + xRatio * 1.0 + structureBonus + sentAnchorBonus + tokenBonus;
        if (score > bestScore) {
            bestScore = score;
            best = cand;
        }
    }

    return bestScore > 0.35 ? best : undefined;
}

function mirrorRectsHorizontally(
    rects: readonly BoxRect[],
    shiftX: number,
    minX: number,
    maxX: number,
): BoxRect[] {
    const out: BoxRect[] = [];
    for (const r of rects) {
        const left = Math.max(minX, Math.min(maxX - 2, r.left + shiftX));
        const width = Math.max(2, Math.min(r.width, maxX - left));
        out.push({left, top: r.top, width, height: r.height});
    }
    return out;
}

function projectRectsNormalized(
    rects: readonly BoxRect[],
    fromRect: {width: number; height: number},
    toRect: {width: number; height: number},
): BoxRect[] {
    if (fromRect.width <= 0 || fromRect.height <= 0 || toRect.width <= 0 || toRect.height <= 0) return [];
    const scaleX = toRect.width / fromRect.width;
    const scaleY = toRect.height / fromRect.height;
    return rects.map(r => ({
        left: r.left * scaleX,
        top: r.top * scaleY,
        width: r.width * scaleX,
        height: r.height * scaleY,
    }));
}

function buildAssistStyleCss(): string {
    return [
        `.${OVERLAY_CLASS},.${PAIR_OVERLAY_CLASS}{position:absolute;inset:0;pointer-events:none;z-index:3;overflow:hidden;}`,
        `.${PAIR_OVERLAY_CLASS}{z-index:4;}`,
        `.fr-info-rect{position:absolute;border-radius:3px;pointer-events:none;transition:opacity 120ms ease;}`,
        `.fr-pair-rect{position:absolute;border-radius:4px;pointer-events:none;background:rgba(239,71,118,0.18);box-shadow:inset 0 0 0 1.25px rgba(239,71,118,0.52);transition:opacity 120ms ease;}`,
        `#${RULER_ID}{position:fixed;inset:0;pointer-events:none;z-index:500;display:none;}`,
        `#${RULER_ID}.is-visible{display:block;}`,
        `#${RULER_ID} .fr-ruler-top,#${RULER_ID} .fr-ruler-bottom{position:fixed;left:0;right:0;background:rgba(15,23,42,0.20);transition:top 140ms cubic-bezier(0.23,1,0.32,1),height 140ms cubic-bezier(0.23,1,0.32,1),opacity 120ms ease;}`,
        `#${RULER_ID} .fr-ruler-band{position:fixed;left:0;right:0;height:${RULER_BAND_HEIGHT}px;border-top:1.5px solid rgba(239,71,118,0.72);border-bottom:1.5px solid rgba(239,71,118,0.72);background:rgba(239,71,118,0.035);box-shadow:0 0 14px rgba(239,71,118,0.08);transition:top 140ms cubic-bezier(0.23,1,0.32,1),height 140ms cubic-bezier(0.23,1,0.32,1);}`,
        `@media(prefers-color-scheme:dark){.fr-pair-rect{background:rgba(244,101,144,0.24);box-shadow:inset 0 0 0 1.25px rgba(244,101,144,0.62);}#${RULER_ID} .fr-ruler-top,#${RULER_ID} .fr-ruler-bottom{background:rgba(0,0,0,0.40);}}`,
        `@media(prefers-reduced-motion:reduce){.fr-info-rect,.fr-pair-rect,#${RULER_ID} .fr-ruler-top,#${RULER_ID} .fr-ruler-band,#${RULER_ID} .fr-ruler-bottom{transition:none;}}`,
    ].join('');
}

interface ViewerAttachment {
    doc: Document;
    frame?: HTMLIFrameElement;
    cleanup: () => void;
}

/**
 * 将辅助障碍阅读（智能信息高亮、动态段落阅读焦点尺）与双语对照悬停逐句高亮无侵入挂载到 Zotero 原生 PDF.js 文档。
 * 兼容旧签名 `(readerDoc, initialOptions)` 及 Zotero 7/8/10 传入 `(readerDoc, initialOptions, reader)`。
 */
export function attachPdfReaderAssist(
    readerDoc: Document,
    initialOptions: ReadingAssistOptions,
    reader?: PdfReaderLike | unknown,
): PdfReaderAssistController {
    let options: ReadingAssistOptions = {...initialOptions};
    let disposed = false;
    let rafHandle: number | undefined;
    let infoChunkRafHandle: number | undefined;
    let rulerRafHandle: number | undefined;
    let pendingRulerMove: {doc: Document; clientX: number; clientY: number; target: EventTarget | null; frame?: HTMLIFrameElement} | undefined;
    let lastPointerY: number | undefined;
    let hoverRafHandle: number | undefined;
    let pendingHoverMove: {doc: Document; clientX: number; clientY: number; target: EventTarget | null} | undefined;
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    let lastHoverKey: string | undefined;
    const discoveryTimers: Array<ReturnType<typeof setTimeout>> = [];
    const INFO_HIGHLIGHT_PAGES_PER_FRAME = 4;
    const INFO_VIEWPORT_MARGIN_RATIO = 0.75;

    const viewerAttachments = new Map<Document, ViewerAttachment>();
    const watchedFrames = new Map<HTMLIFrameElement, () => void>();
    const styledDocs = new Set<Document>();

    const pageBlocksCache = new WeakMap<Element, PageBlocksCacheEntry>();
    const geometryCache = new WeakMap<PageTextIndex, {key: string; geometries: Array<SentenceGeometry | undefined>}>();
    const alignmentCache = new WeakMap<PageTextIndex, {other: PageTextIndex; aligned: ReturnType<typeof alignBilingualSentences>}>();

    const win = readerDoc.defaultView;
    const scheduleFrame = (fn: () => void): number =>
        win && typeof win.requestAnimationFrame === 'function'
            ? win.requestAnimationFrame(fn)
            : Number(setTimeout(fn, 16));
    const cancelFrame = (handle: number | undefined) => {
        if (handle === undefined) return;
        if (win && typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(handle);
        else clearTimeout(handle);
    };

    const ensureStyle = (doc: Document) => {
        if (!safeDocAlive(doc)) return;
        try {
            if (!doc.getElementById(ASSIST_STYLE_ID)) {
                const style = doc.createElement('style');
                style.id = ASSIST_STYLE_ID;
                style.textContent = buildAssistStyleCss();
                (doc.head ?? doc.documentElement)?.appendChild(style);
            }
            styledDocs.add(doc);
        } catch { /* ignore cross-origin or detached document */ }
    };

    const getPageBlocks = (page: Element, pageRect: DOMRect): PageBlocksCacheEntry | undefined => {
        const textLayer = page.querySelector('.textLayer');
        if (!textLayer) return undefined;
        const signature = textLayerSignature(textLayer);
        const width = Math.round(pageRect.width);
        const height = Math.round(pageRect.height);
        const cached = pageBlocksCache.get(page);
        if (cached && cached.signature === signature && cached.width === width && cached.height === height) {
            return cached;
        }
        const pieces = collectPositionedPieces(textLayer, pageRect);
        const doubleWidth = isDoubleWidthPage(pageRect);
        let full: PageBlock[] = [];
        let left: PageBlock[] = [];
        let right: PageBlock[] = [];
        if (doubleWidth) {
            const halfW = pageRect.width * SIDE_BY_SIDE_HALF_RATIO;
            const leftPieces = pieces.filter(p => p.half === 'left');
            const rightPieces = pieces.filter(p => p.half === 'right');
            left = clusterPiecesIntoBlocks(leftPieces, 'left', halfW);
            right = clusterPiecesIntoBlocks(rightPieces, 'right', halfW);
        } else {
            full = clusterPiecesIntoBlocks(pieces, 'full', pageRect.width);
        }
        const entry: PageBlocksCacheEntry = {signature, width, height, doubleWidth, full, left, right};
        pageBlocksCache.set(page, entry);
        return entry;
    };

    const getSentenceGeometries = (
        doc: Document,
        pageRect: DOMRect,
        index: PageTextIndex,
    ): Array<SentenceGeometry | undefined> => {
        const key = `${Math.round(pageRect.width)}x${Math.round(pageRect.height)}`;
        const cached = geometryCache.get(index);
        if (cached && cached.key === key) return cached.geometries;
        const geometries = buildSentenceGeometries(doc, pageRect, index);
        geometryCache.set(index, {key, geometries});
        return geometries;
    };

    const getAlignedPairs = (sourceIndex: PageTextIndex, targetIndex: PageTextIndex) => {
        const cached = alignmentCache.get(sourceIndex);
        if (cached && cached.other === targetIndex) return cached.aligned;
        const aligned = alignBilingualSentences(sourceIndex.text, targetIndex.text);
        alignmentCache.set(sourceIndex, {other: targetIndex, aligned});
        return aligned;
    };

    const clearInfoOverlays = (targetDoc?: Document) => {
        cancelFrame(infoChunkRafHandle);
        infoChunkRafHandle = undefined;
        const docs = targetDoc ? [targetDoc] : [...viewerAttachments.keys()];
        for (const doc of docs) {
            if (!safeDocAlive(doc)) continue;
            try {
                for (const el of Array.from(doc.querySelectorAll(`.${OVERLAY_CLASS}`))) {
                    el.remove();
                }
            } catch { /* ignore */ }
        }
    };

    const clearPairOverlays = (targetDoc?: Document) => {
        lastHoverKey = undefined;
        const docs = targetDoc ? [targetDoc] : [...viewerAttachments.keys()];
        for (const doc of docs) {
            if (!safeDocAlive(doc)) continue;
            try {
                for (const el of Array.from(doc.querySelectorAll(`.${PAIR_OVERLAY_CLASS}`))) {
                    el.remove();
                }
            } catch { /* ignore */ }
        }
    };

    const appendInfoRectsForBlock = (
        doc: Document,
        fragment: DocumentFragment,
        pageRect: DOMRect,
        block: PageBlock,
        paletteRgb: string,
    ) => {
        if (!block.isProse || !block.index.text.trim()) return;
        const scored = scoreInformationKeywords(block.index.text);
        const spans = options.informationHighlightStyle === 'heatmap'
            ? presentInformationHeatmap(block.index.text, scored.spans, options.informationHighlightDensity)
            : selectInformationSpans(block.index.text, scored.spans, options.informationHighlightDensity)
                .map(span => ({...span, level: 5}));
        if (!spans.length) return;
        for (const span of spans) {
            const rawSlice = block.index.text.slice(span.start, span.end);
            if (isFilteredHighlightSpan(rawSlice)) continue;
            const rects = measureSpanRects(doc, pageRect, block.index.runs, span.start, span.end);
            const opacity = informationHighlightOpacity(
                options.informationHighlightStyle,
                span.level,
                'standard',
                Boolean(options.dark),
            );
            for (const rect of rects) {
                const box = doc.createElement('div');
                box.className = 'fr-info-rect';
                box.style.left = `${rect.left}px`;
                box.style.top = `${rect.top}px`;
                box.style.width = `${rect.width}px`;
                box.style.height = `${rect.height}px`;
                if (options.informationHighlightStyle === 'underline') {
                    box.style.borderBottom = `2px solid rgb(${paletteRgb} / ${opacity})`;
                    box.style.borderRadius = '0';
                } else {
                    box.style.background = `rgb(${paletteRgb} / ${opacity})`;
                }
                fragment.appendChild(box);
            }
        }
    };

    const renderInfoHighlights = () => {
        if (disposed) return;
        cancelFrame(infoChunkRafHandle);
        infoChunkRafHandle = undefined;
        if (!options.informationHighlight) {
            clearInfoOverlays();
            return;
        }
        const palette = INFORMATION_HIGHLIGHT_PALETTES[options.informationHighlightColor] ?? INFORMATION_HIGHLIGHT_PALETTES.rose;
        const optionsSig = `${options.informationHighlightDensity}:${options.informationHighlightColor}:${options.informationHighlightStyle}:${options.dark ? 1 : 0}`;
        let renderedThisPass = 0;
        let hasRemaining = false;

        outer: for (const doc of [...viewerAttachments.keys()]) {
            if (!safeDocAlive(doc)) continue;
            ensureStyle(doc);
            const rawVh = doc.defaultView?.innerHeight;
            const vh = typeof rawVh === 'number' && rawVh > 0 ? rawVh : 900;
            const viewportMargin = Math.round(vh * INFO_VIEWPORT_MARGIN_RATIO);
            const pages = Array.from(doc.querySelectorAll('.page'));
            for (const page of pages) {
                const textLayer = page.querySelector('.textLayer');
                const existing = Array.from(page.children).find(el => el.classList?.contains(OVERLAY_CLASS));
                if (!textLayer) {
                    existing?.remove();
                    continue;
                }
                const pageRect = typeof page.getBoundingClientRect === 'function' ? page.getBoundingClientRect() : undefined;
                if (!pageRect || pageRect.width === 0 || pageRect.height === 0) continue;

                // 视口裁剪：跳过远离当前可视区的页面，避免长论文一次性全量渲染卡顿主线程
                const pageBottom = typeof pageRect.bottom === 'number' ? pageRect.bottom : pageRect.top + pageRect.height;
                if (pageBottom < -viewportMargin || pageRect.top > vh + viewportMargin) continue;

                const pageSig = `${optionsSig}|${Math.round(pageRect.width)}x${Math.round(pageRect.height)}|${textLayerSignature(textLayer)}`;
                if (existing && existing.getAttribute('data-fr-sig') === pageSig) continue;

                // 每帧最多渲染 4 页，剩余可见页在下一 rAF 续跑
                if (renderedThisPass >= INFO_HIGHLIGHT_PAGES_PER_FRAME) {
                    hasRemaining = true;
                    break outer;
                }
                existing?.remove();

                const blocks = getPageBlocks(page, pageRect);
                if (!blocks) continue;
                renderedThisPass++;

                const overlay = doc.createElement('div');
                overlay.className = OVERLAY_CLASS;
                overlay.setAttribute('data-fr-sig', pageSig);
                const fragment = doc.createDocumentFragment();

                const list = blocks.doubleWidth ? [...blocks.left, ...blocks.right] : blocks.full;
                for (const block of list) {
                    appendInfoRectsForBlock(doc, fragment, pageRect, block, palette.rgb);
                }

                if (fragment.childNodes.length > 0) {
                    overlay.appendChild(fragment);
                    page.appendChild(overlay);
                }
            }
        }

        if (hasRemaining && !disposed && options.informationHighlight) {
            infoChunkRafHandle = scheduleFrame(() => {
                infoChunkRafHandle = undefined;
                if (!disposed && options.informationHighlight) renderInfoHighlights();
            });
        }
    };

    const drawPairRects = (doc: Document, page: Element, rects: readonly BoxRect[]) => {
        if (!rects.length) return;
        let overlay = Array.from(page.children).find(el => el.classList?.contains(PAIR_OVERLAY_CLASS));
        if (!overlay) {
            overlay = doc.createElement('div');
            overlay.className = PAIR_OVERLAY_CLASS;
            page.appendChild(overlay);
        }
        for (const rect of rects) {
            const box = doc.createElement('div');
            box.className = 'fr-pair-rect';
            box.style.left = `${Math.max(0, rect.left - 2)}px`;
            box.style.top = `${Math.max(0, rect.top - 1)}px`;
            box.style.width = `${rect.width + 4}px`;
            box.style.height = `${rect.height + 2}px`;
            overlay.appendChild(box);
        }
    };

    const findSentenceInBlock = (
        doc: Document,
        pageRect: DOMRect,
        block: PageBlock,
        element: Element | null,
        relX: number,
        relY: number,
    ): {matchedIdx: number; geometries: Array<SentenceGeometry | undefined>} => {
        const geometries = getSentenceGeometries(doc, pageRect, block.index);
        if (block.index.sentences.length === 1) {
            return {matchedIdx: geometries[0] ? 0 : -1, geometries};
        }
        if (isLeafTextLayerElement(element)) {
            const hitRun = block.index.runs.find(run => run.node.parentElement === element || element.contains(run.node));
            if (hitRun) {
                const idx = block.index.sentences.findIndex(s => hitRun.start < s.end && hitRun.end > s.start);
                if (idx >= 0) return {matchedIdx: idx, geometries};
            }
        }
        const matchedIdx = hitTestSentenceIndex(geometries, relX, relY, 6, 4, true);
        return {matchedIdx, geometries};
    };

    const pickSentenceInMatchedBlock = (
        doc: Document,
        pairedPageRect: DOMRect,
        activeBlock: PageBlock,
        pairedBlock: PageBlock,
        matchedSentIdx: number,
        isActiveSource: boolean,
        activeSentBbox?: BoundingBox,
    ): BoxRect[] => {
        const pairedGeos = getSentenceGeometries(doc, pairedPageRect, pairedBlock.index);
        if (!pairedBlock.index.sentences.length) return [];
        if ((activeBlock.isHeading && pairedBlock.isHeading) || pairedBlock.index.sentences.length === 1) {
            return pairedGeos[0]?.rects ?? [];
        }

        const currentSpan = activeBlock.index.sentences[matchedSentIdx];
        const currentText = activeBlock.index.text.slice(currentSpan.start, currentSpan.end);
        const currentTokens = extractAnchorTokens(currentText);
        const activeCount = activeBlock.index.sentences.length;
        const pairedCount = pairedBlock.index.sentences.length;
        const expectedRatio = activeCount > 1 ? matchedSentIdx / (activeCount - 1) : 0;
        const activeBlockHeight = Math.max(1, activeBlock.bbox.bottom - activeBlock.bbox.top);
        const activeRelY = activeSentBbox
            ? Math.max(0, Math.min(1, (activeSentBbox.top - activeBlock.bbox.top) / activeBlockHeight))
            : expectedRatio;
        const pairedBlockHeight = Math.max(1, pairedBlock.bbox.bottom - pairedBlock.bbox.top);

        // 1. Citation / number / technical-acronym anchor boost inside the matched paragraph.
        if (currentTokens.size > 0) {
            let bestTokenIdx = -1;
            let bestTokenScore = 0;
            for (let j = 0; j < pairedCount; j++) {
                const pSpan = pairedBlock.index.sentences[j];
                const pText = pairedBlock.index.text.slice(pSpan.start, pSpan.end);
                const tokScore = computeAnchorTokenScore(currentTokens, extractAnchorTokens(pText));
                if (tokScore <= 0) continue;
                const candRatio = pairedCount > 1 ? j / (pairedCount - 1) : 0;
                const candGeo = pairedGeos[j];
                const candRelY = candGeo
                    ? Math.max(0, Math.min(1, (candGeo.bbox.top - pairedBlock.bbox.top) / pairedBlockHeight))
                    : candRatio;
                const posScore = 1 - Math.abs(candRatio - expectedRatio) * 0.45 - Math.abs(candRelY - activeRelY) * 0.35;
                const combined = tokScore * 3.0 + posScore;
                if (combined > bestTokenScore) {
                    bestTokenScore = combined;
                    bestTokenIdx = j;
                }
            }
            if (bestTokenIdx >= 0 && pairedGeos[bestTokenIdx]?.rects.length) {
                return pairedGeos[bestTokenIdx]!.rects;
            }
        }

        // 2. Run sentence alignment strictly inside the matched paragraph block pair!
        const aligned = isActiveSource
            ? getAlignedPairs(activeBlock.index, pairedBlock.index)
            : getAlignedPairs(pairedBlock.index, activeBlock.index);
        if (aligned.length) {
            const found = aligned.find(pair => {
                const side = isActiveSource ? pair.source : pair.translation;
                return currentSpan.start < side.end && currentSpan.end > side.start;
            });
            if (found) {
                const targetSpan = isActiveSource ? found.translation : found.source;
                const rects = measureSpanRects(doc, pairedPageRect, pairedBlock.index.runs, targetSpan.start, targetSpan.end);
                if (rects.length) return rects;
            }
        }

        // 3. Fallback strictly within the matched paired paragraph block.
        const mappedIdx = Math.min(pairedCount - 1, Math.round(expectedRatio * (pairedCount - 1)));
        return pairedGeos[mappedIdx]?.rects ?? [];
    };

    const handleSideBySideHover = (
        doc: Document,
        page: Element,
        pageNum: number,
        pageRect: DOMRect,
        clientX: number,
        clientY: number,
        element: Element | null,
    ) => {
        const blocks = getPageBlocks(page, pageRect);
        if (!blocks) {
            if (lastHoverKey) clearPairOverlays(doc);
            return;
        }
        const leftHasBlocks = blocks.left.length > 0;
        const rightHasBlocks = blocks.right.length > 0;
        if (!leftHasBlocks && !rightHasBlocks) {
            if (lastHoverKey) clearPairOverlays(doc);
            return;
        }
        if (!options.isBilingualPdf && !(leftHasBlocks && rightHasBlocks && hasDistinctBilingualScripts(blocks.left, blocks.right))) {
            if (lastHoverKey) clearPairOverlays(doc);
            return;
        }

        const relX = clientX - pageRect.left;
        const relY = clientY - pageRect.top;
        const hoverSide: 'left' | 'right' = relX < pageRect.width * 0.5 ? 'left' : 'right';
        const halfW = pageRect.width * SIDE_BY_SIDE_HALF_RATIO;
        const offsetX = pageRect.width - halfW;

        // Case A1: Both halves have selectable .textLayer blocks.
        if (leftHasBlocks && rightHasBlocks) {
            const activeBlocks = hoverSide === 'left' ? blocks.left : blocks.right;
            const otherBlocks = hoverSide === 'left' ? blocks.right : blocks.left;
            const activeBlock = hitTestBlock(activeBlocks, relX, relY, element);
            if (!activeBlock) {
                if (lastHoverKey) clearPairOverlays(doc);
                return;
            }
            const {matchedIdx, geometries} = findSentenceInBlock(doc, pageRect, activeBlock, element, relX, relY);
            if (matchedIdx < 0 || !geometries[matchedIdx]) {
                if (lastHoverKey) clearPairOverlays(doc);
                return;
            }
            const hoverKey = `sbs:${pageNum}:${hoverSide}:${activeBlock.id}:${matchedIdx}`;
            if (lastHoverKey === hoverKey) return;

            clearPairOverlays();
            lastHoverKey = hoverKey;
            const activeGeo = geometries[matchedIdx]!;
            drawPairRects(doc, page, activeGeo.rects);

            const sentSpan = activeBlock.index.sentences[matchedIdx];
            const sentTokens = extractAnchorTokens(activeBlock.index.text.slice(sentSpan.start, sentSpan.end));
            const pairedBlock = matchOppositeBlock(
                activeBlock,
                otherBlocks,
                pageRect,
                pageRect,
                hoverSide === 'left' ? 'side-by-side-left' : 'side-by-side-right',
                {sentTop: activeGeo.bbox.top, sentTokens},
            );
            if (pairedBlock) {
                const pairedRects = pickSentenceInMatchedBlock(
                    doc, pageRect, activeBlock, pairedBlock, matchedIdx, hoverSide === 'left', activeGeo.bbox,
                );
                if (pairedRects.length) {
                    drawPairRects(doc, page, pairedRects);
                    return;
                }
            }
            // No block within ±20% Y -> strict same-band geometric mirror fallback (never jump across the page!).
            const mirrored = hoverSide === 'left'
                ? mirrorRectsHorizontally(activeGeo.rects, offsetX, offsetX, pageRect.width)
                : mirrorRectsHorizontally(activeGeo.rects, -offsetX, 0, halfW);
            drawPairRects(doc, page, mirrored);
            return;
        }

        // Case A2: Only one half has .textLayer (other half is rasterized).
        const textSide: 'left' | 'right' = leftHasBlocks ? 'left' : 'right';
        const textBlocks = leftHasBlocks ? blocks.left : blocks.right;
        const shiftToRaster = textSide === 'left' ? offsetX : -offsetX;
        const rasterMinX = textSide === 'left' ? offsetX : 0;
        const rasterMaxX = textSide === 'left' ? pageRect.width : halfW;

        const lookupX = hoverSide === textSide ? relX : relX - shiftToRaster;
        const lookupEl = hoverSide === textSide ? element : null;
        const activeBlock = hitTestBlock(textBlocks, lookupX, relY, lookupEl, 8, 8);
        if (!activeBlock) {
            if (lastHoverKey) clearPairOverlays(doc);
            return;
        }
        const {matchedIdx, geometries} = findSentenceInBlock(doc, pageRect, activeBlock, lookupEl, lookupX, relY);
        if (matchedIdx < 0 || !geometries[matchedIdx]) {
            if (lastHoverKey) clearPairOverlays(doc);
            return;
        }
        const hoverKey = `sbs-raster:${pageNum}:${hoverSide}:${activeBlock.id}:${matchedIdx}`;
        if (lastHoverKey === hoverKey) return;

        clearPairOverlays();
        lastHoverKey = hoverKey;
        const activeGeo = geometries[matchedIdx]!;
        drawPairRects(doc, page, activeGeo.rects);
        const mirrored = mirrorRectsHorizontally(activeGeo.rects, shiftToRaster, rasterMinX, rasterMaxX);
        drawPairRects(doc, page, mirrored);
    };

    const handleAlternatingPagesHover = (
        doc: Document,
        page: Element,
        pageNum: number,
        pageRect: DOMRect,
        clientX: number,
        clientY: number,
        element: Element | null,
    ) => {
        if (!options.isBilingualPdf) {
            if (lastHoverKey) clearPairOverlays(doc);
            return;
        }
        const pairedPage = findPairedPageElement(doc, pageNum);
        const pageBlocks = getPageBlocks(page, pageRect)?.full ?? [];
        const pairedRect = pairedPage && typeof pairedPage.getBoundingClientRect === 'function'
            ? pairedPage.getBoundingClientRect()
            : undefined;
        const pairedBlocks = pairedPage && pairedRect && pairedRect.width > 0 && pairedRect.height > 0
            ? (getPageBlocks(pairedPage, pairedRect)?.full ?? [])
            : [];
        const relX = clientX - pageRect.left;
        const relY = clientY - pageRect.top;

        // Case B1 & B2: Hovered page has text blocks.
        if (pageBlocks.length > 0) {
            const activeBlock = hitTestBlock(pageBlocks, relX, relY, element);
            if (!activeBlock) {
                if (lastHoverKey) clearPairOverlays(doc);
                return;
            }
            const {matchedIdx, geometries} = findSentenceInBlock(doc, pageRect, activeBlock, element, relX, relY);
            if (matchedIdx < 0 || !geometries[matchedIdx]) {
                if (lastHoverKey) clearPairOverlays(doc);
                return;
            }
            const hoverKey = `alt:${pageNum}:${activeBlock.id}:${matchedIdx}`;
            if (lastHoverKey === hoverKey) return;

            clearPairOverlays();
            lastHoverKey = hoverKey;
            const activeGeo = geometries[matchedIdx]!;
            drawPairRects(doc, page, activeGeo.rects);

            if (!pairedPage || !pairedRect || pairedRect.width === 0 || pairedRect.height === 0) return;
            if (pairedBlocks.length > 0) {
                const sentSpan = activeBlock.index.sentences[matchedIdx];
                const sentTokens = extractAnchorTokens(activeBlock.index.text.slice(sentSpan.start, sentSpan.end));
                const pairedBlock = matchOppositeBlock(
                    activeBlock, pairedBlocks, pageRect, pairedRect, 'paired-page',
                    {sentTop: activeGeo.bbox.top, sentTokens},
                );
                if (pairedBlock) {
                    const pairedRects = pickSentenceInMatchedBlock(
                        doc, pairedRect, activeBlock, pairedBlock, matchedIdx, pageNum % 2 === 1, activeGeo.bbox,
                    );
                    if (pairedRects.length) {
                        drawPairRects(doc, pairedPage, pairedRects);
                        return;
                    }
                }
            }
            const projected = projectRectsNormalized(activeGeo.rects, pageRect, pairedRect);
            drawPairRects(doc, pairedPage, projected);
            return;
        }

        // Case B3: Hovered page is rasterized (page 2k), paired page (2k-1) has text blocks.
        if (pairedPage && pairedBlocks.length > 0 && pairedRect && pairedRect.width > 0 && pairedRect.height > 0) {
            const mappedX = (relX / pageRect.width) * pairedRect.width;
            const mappedY = (relY / pageRect.height) * pairedRect.height;
            const pairedBlock = hitTestBlock(pairedBlocks, mappedX, mappedY, null, 8, 8);
            if (!pairedBlock) {
                if (lastHoverKey) clearPairOverlays(doc);
                return;
            }
            const {matchedIdx, geometries} = findSentenceInBlock(doc, pairedRect, pairedBlock, null, mappedX, mappedY);
            if (matchedIdx < 0 || !geometries[matchedIdx]) {
                if (lastHoverKey) clearPairOverlays(doc);
                return;
            }
            const hoverKey = `alt-raster:${pageNum}:${pairedBlock.id}:${matchedIdx}`;
            if (lastHoverKey === hoverKey) return;

            clearPairOverlays();
            lastHoverKey = hoverKey;
            const pairedGeo = geometries[matchedIdx]!;
            drawPairRects(doc, pairedPage, pairedGeo.rects);
            const projectedBack = projectRectsNormalized(pairedGeo.rects, pairedRect, pageRect);
            drawPairRects(doc, page, projectedBack);
            return;
        }

        if (lastHoverKey) clearPairOverlays(doc);
    };

    const handlePairHover = (doc: Document, clientX: number, clientY: number, target: EventTarget | null) => {
        if (disposed || !options.hoverSentenceHighlight) {
            if (lastHoverKey) clearPairOverlays();
            return;
        }
        const element = resolveElementTarget(target);
        const page = element?.closest?.('.page');
        if (!page) {
            if (lastHoverKey) clearPairOverlays(doc);
            return;
        }
        const pageNum = getPageNumber(page);
        if (!pageNum) return;
        const pageRect = typeof page.getBoundingClientRect === 'function' ? page.getBoundingClientRect() : undefined;
        if (!pageRect || pageRect.width === 0 || pageRect.height === 0) return;

        ensureStyle(doc);
        if (isDoubleWidthPage(pageRect)) {
            handleSideBySideHover(doc, page, pageNum, pageRect, clientX, clientY, element);
        } else {
            handleAlternatingPagesHover(doc, page, pageNum, pageRect, clientX, clientY, element);
        }
    };

    // 动态段落/块级阅读焦点聚光灯（Reading Focus Spotlight）
    let rulerRoot: HTMLDivElement | undefined;
    let rulerTop: HTMLDivElement | undefined;
    let rulerBand: HTMLDivElement | undefined;
    let rulerBottom: HTMLDivElement | undefined;

    const getViewerFrameTop = (doc: Document, frame?: HTMLIFrameElement): number => {
        if (doc === readerDoc) return 0;
        try {
            const frameEl = frame ?? (doc.defaultView?.frameElement as Element | null | undefined);
            if (frameEl && typeof frameEl.getBoundingClientRect === 'function') {
                return Math.max(0, frameEl.getBoundingClientRect().top);
            }
        } catch { /* ignore */ }
        return 0;
    };

    const translateClientYToShell = (doc: Document, clientY: number, frame?: HTMLIFrameElement): number => {
        if (doc === readerDoc) return clientY;
        return clientY + getViewerFrameTop(doc, frame);
    };

    const computeInitialRulerY = (): number => {
        for (const [doc, att] of viewerAttachments.entries()) {
            if (doc === readerDoc) continue;
            const frameEl = att.frame ?? (doc.defaultView?.frameElement as Element | null | undefined);
            if (frameEl && typeof frameEl.getBoundingClientRect === 'function') {
                try {
                    const rect = frameEl.getBoundingClientRect();
                    if (rect.height > 100) return Math.round(rect.top + rect.height * 0.42);
                } catch { /* fallback below */ }
            }
        }
        const height = readerDoc.defaultView?.innerHeight || 720;
        return Math.round(height * 0.45);
    };

    const applyRulerBand = (topPx: number, heightPx: number, minTopPx = 0) => {
        if (!rulerRoot || !rulerTop || !rulerBand || !rulerBottom) return;
        const viewportHeight = readerDoc.defaultView?.innerHeight || 0;
        const clampedHeight = Math.max(RULER_MIN_BAND_HEIGHT, Math.round(heightPx));
        const maxTop = viewportHeight > clampedHeight
            ? viewportHeight - clampedHeight
            : Number.POSITIVE_INFINITY;
        const topHeight = Math.max(Math.round(minTopPx), Math.min(maxTop, Math.round(topPx)));
        const bottomTop = topHeight + clampedHeight;
        rulerRoot.classList.add('is-visible');
        rulerTop.style.top = '0px';
        rulerTop.style.height = `${topHeight}px`;
        rulerBand.style.top = `${topHeight}px`;
        rulerBand.style.height = `${clampedHeight}px`;
        rulerBottom.style.top = `${bottomTop}px`;
        rulerBottom.style.bottom = '0px';
    };

    const updateRulerPosition = (clientY: number) => {
        applyRulerBand(Math.round(clientY - RULER_BAND_HEIGHT / 2), RULER_BAND_HEIGHT, 0);
    };

    const updateRulerForPointer = (
        doc: Document,
        clientX: number,
        clientY: number,
        target: EventTarget | null,
        frame?: HTMLIFrameElement,
    ) => {
        const shellY = translateClientYToShell(doc, clientY, frame);
        lastPointerY = shellY;
        const element = resolveElementTarget(target);
        const page = element?.closest?.('.page');
        if (page) {
            const pageRect = typeof page.getBoundingClientRect === 'function' ? page.getBoundingClientRect() : undefined;
            if (pageRect && pageRect.width > 0 && pageRect.height > 0) {
                const blocks = getPageBlocks(page, pageRect);
                if (blocks) {
                    const relX = clientX - pageRect.left;
                    const relY = clientY - pageRect.top;
                    let hit: PageBlock | undefined;
                    let opposite: PageBlock | undefined;
                    if (blocks.doubleWidth) {
                        const hoverSide: 'left' | 'right' = relX < pageRect.width * 0.5 ? 'left' : 'right';
                        const activeList = hoverSide === 'left' ? blocks.left : blocks.right;
                        const otherList = hoverSide === 'left' ? blocks.right : blocks.left;
                        hit = hitTestBlock(activeList, relX, relY, element, 6, 6);
                        if (hit && otherList.length > 0) {
                            opposite = matchOppositeBlock(
                                hit,
                                otherList,
                                pageRect,
                                pageRect,
                                hoverSide === 'left' ? 'side-by-side-left' : 'side-by-side-right',
                            );
                        }
                    } else {
                        hit = hitTestBlock(blocks.full, relX, relY, element, 6, 6);
                    }
                    if (hit) {
                        let bandTop = hit.bbox.top;
                        let bandBottom = hit.bbox.bottom;
                        if (opposite) {
                            const unionTop = Math.min(bandTop, opposite.bbox.top);
                            const unionBottom = Math.max(bandBottom, opposite.bbox.bottom);
                            const maxUnion = Math.max(260, (readerDoc.defaultView?.innerHeight || 720) * 0.65);
                            if (unionBottom - unionTop <= maxUnion) {
                                bandTop = unionTop;
                                bandBottom = unionBottom;
                            }
                        }
                        const frameTop = getViewerFrameTop(doc, frame);
                        const shellTop = translateClientYToShell(doc, pageRect.top + bandTop, frame) - RULER_BLOCK_PAD;
                        const shellBottom = translateClientYToShell(doc, pageRect.top + bandBottom, frame) + RULER_BLOCK_PAD;
                        const viewportHeight = readerDoc.defaultView?.innerHeight || 0;
                        const clampedTop = Math.max(frameTop, shellTop);
                        const clampedBottom = viewportHeight > 0 ? Math.min(viewportHeight, shellBottom) : shellBottom;
                        if (clampedBottom > clampedTop) {
                            applyRulerBand(clampedTop, clampedBottom - clampedTop, frameTop);
                            return;
                        }
                    }
                }
            }
        }
        // Empty margin / figure / non-text area -> soft 54px focus guide band.
        updateRulerPosition(shellY);
    };

    const ensureRuler = (revealImmediately = false) => {
        if (!options.readingRuler) {
            rulerRoot?.remove();
            rulerRoot = rulerTop = rulerBand = rulerBottom = undefined;
            return;
        }
        ensureStyle(readerDoc);
        if (!rulerRoot || !rulerRoot.isConnected) {
            const root = readerDoc.createElement('div');
            root.id = RULER_ID;
            const top = readerDoc.createElement('div');
            top.className = 'fr-ruler-top';
            const band = readerDoc.createElement('div');
            band.className = 'fr-ruler-band';
            const bottom = readerDoc.createElement('div');
            bottom.className = 'fr-ruler-bottom';
            root.append(top, band, bottom);
            (readerDoc.body ?? readerDoc.documentElement)?.appendChild(root);
            rulerRoot = root;
            rulerTop = top;
            rulerBand = band;
            rulerBottom = bottom;
            revealImmediately = true;
        }
        if (revealImmediately) {
            updateRulerPosition(lastPointerY ?? computeInitialRulerY());
        }
    };

    const scheduleRulerUpdate = (
        doc: Document,
        clientX: number,
        clientY: number,
        target: EventTarget | null,
        frame?: HTMLIFrameElement,
    ) => {
        pendingRulerMove = {doc, clientX, clientY, target, frame};
        if (!options.readingRuler) return;
        if (!rulerRoot || !rulerRoot.isConnected) ensureRuler(false);
        if (rulerRafHandle === undefined) {
            rulerRafHandle = scheduleFrame(() => {
                rulerRafHandle = undefined;
                if (pendingRulerMove && options.readingRuler && !disposed) {
                    const m = pendingRulerMove;
                    pendingRulerMove = undefined;
                    updateRulerForPointer(m.doc, m.clientX, m.clientY, m.target, m.frame);
                }
            });
        }
    };

    const scheduleRefresh = () => {
        if (disposed) return;
        cancelFrame(rafHandle);
        rafHandle = scheduleFrame(() => {
            rafHandle = undefined;
            if (!disposed) renderInfoHighlights();
        });
    };

    const scheduleScrollRefresh = () => {
        if (disposed || !options.informationHighlight) return;
        if (scrollTimer !== undefined) clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
            scrollTimer = undefined;
            if (!disposed && options.informationHighlight) renderInfoHighlights();
        }, 120);
    };

    const attachViewerDoc = (doc: Document, frame?: HTMLIFrameElement) => {
        if (disposed || !safeDocAlive(doc)) return;
        const existing = viewerAttachments.get(doc);
        if (existing) {
            if (frame && !existing.frame) existing.frame = frame;
            return;
        }

        ensureStyle(doc);
        const cleanups: Array<() => void> = [];

        const onPointerMove = (event: PointerEvent) => {
            if (disposed || (!options.readingRuler && !options.hoverSentenceHighlight)) return;
            const activeFrame = viewerAttachments.get(doc)?.frame ?? frame;
            if (options.readingRuler) {
                lastPointerY = translateClientYToShell(doc, event.clientY, activeFrame);
                scheduleRulerUpdate(doc, event.clientX, event.clientY, event.target, activeFrame);
            }
            if (options.hoverSentenceHighlight) {
                pendingHoverMove = {doc, clientX: event.clientX, clientY: event.clientY, target: event.target};
                if (hoverRafHandle === undefined) {
                    hoverRafHandle = scheduleFrame(() => {
                        hoverRafHandle = undefined;
                        const move = pendingHoverMove;
                        pendingHoverMove = undefined;
                        if (move && options.hoverSentenceHighlight && !disposed) {
                            handlePairHover(move.doc, move.clientX, move.clientY, move.target);
                        }
                    });
                }
            }
        };

        const onPointerLeave = () => {
            pendingHoverMove = undefined;
            cancelFrame(hoverRafHandle);
            hoverRafHandle = undefined;
            clearPairOverlays(doc);
            if (doc === readerDoc) {
                rulerRoot?.classList.remove('is-visible');
            }
        };

        const onScroll = () => {
            scheduleScrollRefresh();
        };

        const onResize = () => {
            if (options.informationHighlight) scheduleScrollRefresh();
        };

        try {
            doc.addEventListener('pointermove', onPointerMove, true);
            const leaveTarget: EventTarget = doc.documentElement ?? doc;
            leaveTarget.addEventListener('pointerleave', onPointerLeave, true);
            doc.addEventListener('scroll', onScroll, {capture: true, passive: true});
            cleanups.push(() => {
                try {doc.removeEventListener('pointermove', onPointerMove, true);} catch { /* ignore */ }
                try {leaveTarget.removeEventListener('pointerleave', onPointerLeave, true);} catch { /* ignore */ }
                try {doc.removeEventListener('scroll', onScroll, true);} catch { /* ignore */ }
            });
            const docWin = doc.defaultView;
            if (docWin && typeof docWin.addEventListener === 'function') {
                docWin.addEventListener('resize', onResize);
                cleanups.push(() => {
                    try {docWin.removeEventListener('resize', onResize);} catch { /* ignore */ }
                });
            }
        } catch { /* ignore */ }

        try {
            const ObserverCtor = doc.defaultView?.MutationObserver
                ?? readerDoc.defaultView?.MutationObserver
                ?? (typeof MutationObserver === 'function' ? MutationObserver : undefined);
            const root = doc.getElementById('viewer') ?? doc.body ?? doc.documentElement;
            if (root && ObserverCtor) {
                const observer = new ObserverCtor(mutations => {
                    if (disposed) return;
                    const anyAssistEnabled = Boolean(
                        options.informationHighlight || options.hoverSentenceHighlight || options.readingRuler,
                    );
                    if (doc !== readerDoc && !anyAssistEnabled) return;
                    let sawIframe = false;
                    let sawViewerChange = false;
                    for (const mutation of mutations) {
                        const target = mutation.target as Element | null;
                        if (!target) continue;
                        if (target.id === RULER_ID
                            || target.classList?.contains(OVERLAY_CLASS)
                            || target.classList?.contains(PAIR_OVERLAY_CLASS)) {
                            continue;
                        }
                        if (doc === readerDoc && mutation.addedNodes?.length) {
                            for (const added of Array.from(mutation.addedNodes)) {
                                if (isElementNode(added) && (added.tagName === 'IFRAME' || added.querySelector?.('iframe'))) {
                                    sawIframe = true;
                                }
                            }
                        }
                        if (!options.informationHighlight) continue;
                        if (target.classList?.contains('textLayer')
                            || target.id === 'viewer'
                            || target.classList?.contains('page')
                            || Boolean(target.closest?.('#viewer, .page, .textLayer'))) {
                            sawViewerChange = true;
                        }
                    }
                    if (sawIframe) discoverViewerDocs();
                    if (sawViewerChange && options.informationHighlight) scheduleScrollRefresh();
                });
                observer.observe(root, {childList: true, subtree: true});
                cleanups.push(() => {
                    try {observer.disconnect();} catch { /* ignore */ }
                });
            }
        } catch { /* ignore */ }

        try {
            const eventBus = (doc.defaultView as {
                PDFViewerApplication?: {
                    eventBus?: {
                        on?: (name: string, listener: () => void) => void;
                        off?: (name: string, listener: () => void) => void;
                    };
                };
            } | null)?.PDFViewerApplication?.eventBus;
            if (eventBus && typeof eventBus.on === 'function') {
                const onPdfRenderEvent = () => {
                    if (disposed) return;
                    if (options.informationHighlight) scheduleScrollRefresh();
                };
                const onPdfLayoutEvent = () => {
                    if (disposed) return;
                    clearPairOverlays(doc);
                    if (options.informationHighlight) scheduleScrollRefresh();
                };
                const renderEvents = ['textlayerrendered', 'pagesloaded', 'pagerendered'];
                const layoutEvents = ['scalechanged', 'spreadmodechanged'];
                for (const name of renderEvents) eventBus.on(name, onPdfRenderEvent);
                for (const name of layoutEvents) eventBus.on(name, onPdfLayoutEvent);
                cleanups.push(() => {
                    if (typeof eventBus.off === 'function') {
                        for (const name of renderEvents) {
                            try {eventBus.off(name, onPdfRenderEvent);} catch { /* ignore */ }
                        }
                        for (const name of layoutEvents) {
                            try {eventBus.off(name, onPdfLayoutEvent);} catch { /* ignore */ }
                        }
                    }
                });
            }
        } catch { /* ignore */ }

        viewerAttachments.set(doc, {
            doc,
            frame,
            cleanup() {
                for (const fn of cleanups) fn();
                clearInfoOverlays(doc);
                clearPairOverlays(doc);
            },
        });
    };

    const watchIframe = (iframe: HTMLIFrameElement) => {
        if (disposed || watchedFrames.has(iframe)) return;
        const onLoad = () => {
            if (disposed) return;
            discoverViewerDocs();
            if (options.informationHighlight) scheduleRefresh();
        };
        try {
            iframe.addEventListener('load', onLoad);
            watchedFrames.set(iframe, () => {
                try {iframe.removeEventListener('load', onLoad);} catch { /* ignore */ }
            });
        } catch { /* ignore */ }
    };

    const collectReaderCandidates = (): Array<{doc: Document; frame?: HTMLIFrameElement}> => {
        const result: Array<{doc: Document; frame?: HTMLIFrameElement}> = [];
        const seen = new Map<Document, {doc: Document; frame?: HTMLIFrameElement}>();
        const pushDoc = (doc: Document | null | undefined, frame?: HTMLIFrameElement) => {
            if (!safeDocAlive(doc)) return;
            const prev = seen.get(doc);
            if (prev) {
                if (frame && !prev.frame) prev.frame = frame;
                return;
            }
            const entry = {doc, frame};
            seen.set(doc, entry);
            result.push(entry);
        };

        pushDoc(readerDoc);

        const r = reader as PdfReaderLike | undefined;
        const tryPushWin = (w: Window | null | undefined) => {
            if (!w) return;
            try {
                const d = w.document;
                const frameEl = (w.frameElement && isElementNode(w.frameElement) && w.frameElement.tagName === 'IFRAME')
                    ? (w.frameElement as HTMLIFrameElement)
                    : undefined;
                pushDoc(d, frameEl);
            } catch { /* ignore */ }
        };
        if (r && typeof r === 'object') {
            try {
                tryPushWin(r._internalReader?._primaryView?._iframeWindow);
                tryPushWin(r._internalReader?._primaryView?.iframeWindow);
                tryPushWin(r._internalReader?._secondaryView?._iframeWindow);
                tryPushWin(r._internalReader?._secondaryView?.iframeWindow);
                tryPushWin(r._internalReader?._iframeWindow);
                tryPushWin(r._primaryView?._iframeWindow);
                tryPushWin(r._primaryView?.iframeWindow);
                tryPushWin(r._secondaryView?._iframeWindow);
                tryPushWin(r._secondaryView?.iframeWindow);
                tryPushWin(r._iframeWindow);
                tryPushWin(r.iframeWindow);
            } catch { /* ignore */ }
        }

        const scanIframesIn = (rootDoc: Document, depth = 0) => {
            if (depth > 2 || !safeDocAlive(rootDoc)) return;
            try {
                const frames = Array.from(rootDoc.querySelectorAll('iframe'));
                for (const node of frames) {
                    const iframe = node as HTMLIFrameElement;
                    watchIframe(iframe);
                    let childDoc: Document | null | undefined;
                    try {
                        childDoc = iframe.contentDocument ?? iframe.contentWindow?.document;
                    } catch { /* cross-origin */ }
                    if (childDoc && safeDocAlive(childDoc)) {
                        pushDoc(childDoc, iframe);
                        scanIframesIn(childDoc, depth + 1);
                    }
                }
            } catch { /* ignore */ }
        };
        for (const entry of [...result]) {
            scanIframesIn(entry.doc, 0);
        }
        return result;
    };

    const discoverViewerDocs = () => {
        if (disposed) return;
        for (const [doc, att] of [...viewerAttachments.entries()]) {
            if (doc === readerDoc) continue;
            const disconnected = !safeDocAlive(doc) || Boolean(att.frame && !att.frame.isConnected);
            if (disconnected) {
                att.cleanup();
                viewerAttachments.delete(doc);
            }
        }
        for (const [frame, removeLoad] of [...watchedFrames.entries()]) {
            try {
                if (!frame.isConnected) {
                    removeLoad();
                    watchedFrames.delete(frame);
                }
            } catch {
                watchedFrames.delete(frame);
            }
        }
        const candidates = collectReaderCandidates();
        for (const {doc, frame} of candidates) {
            attachViewerDoc(doc, frame);
        }
    };

    ensureStyle(readerDoc);
    discoverViewerDocs();
    ensureRuler(Boolean(options.readingRuler));

    if (options.informationHighlight) renderInfoHighlights();

    for (const delay of [250, 1000, 2500]) {
        const timer = setTimeout(() => {
            if (disposed) return;
            discoverViewerDocs();
            if (options.informationHighlight) renderInfoHighlights();
        }, delay);
        discoveryTimers.push(timer);
    }

    return {
        update(next) {
            if (disposed) return;
            const prevRuler = options.readingRuler;
            options = {...options, ...next};
            discoverViewerDocs();
            ensureStyle(readerDoc);
            ensureRuler(Boolean(options.readingRuler && !prevRuler));
            if (!options.hoverSentenceHighlight) {
                pendingHoverMove = undefined;
                cancelFrame(hoverRafHandle);
                hoverRafHandle = undefined;
                clearPairOverlays();
            }
            if (options.informationHighlight) renderInfoHighlights();
            else clearInfoOverlays();
        },
        refresh() {
            if (disposed) return;
            discoverViewerDocs();
            if (options.informationHighlight) renderInfoHighlights();
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            cancelFrame(rafHandle);
            cancelFrame(infoChunkRafHandle);
            cancelFrame(rulerRafHandle);
            cancelFrame(hoverRafHandle);
            pendingRulerMove = undefined;
            pendingHoverMove = undefined;
            if (scrollTimer !== undefined) {
                clearTimeout(scrollTimer);
                scrollTimer = undefined;
            }
            for (const timer of discoveryTimers) clearTimeout(timer);
            discoveryTimers.length = 0;
            for (const removeLoad of watchedFrames.values()) removeLoad();
            watchedFrames.clear();
            for (const att of viewerAttachments.values()) att.cleanup();
            viewerAttachments.clear();
            rulerRoot?.remove();
            rulerRoot = rulerTop = rulerBand = rulerBottom = undefined;
            for (const doc of styledDocs) {
                if (!safeDocAlive(doc)) continue;
                try {doc.getElementById(ASSIST_STYLE_ID)?.remove();} catch { /* ignore */ }
            }
            styledDocs.clear();
        },
    };
}
