/**
 * @file src/features/document-translation/core/hypothesisExport.ts
 * 文件职责：将离线导入的 Hypothesis JSON 批注或阅读器 DOM 中已锚定的 `<hypothesis-highlight>` 转换为标准本地 `PdfAnnotation[]`，支持按标签驱动着色并直接交由 `exportPdfAnnotations` 写入原生 PDF。
 * 主要内容：实现 `resolveHypothesisColorTag`（`color-red`/`red`、`color-blue`/`blue`、`color-green`/`green`、`color-pink`/`pink`、`color-yellow`/`yellow` 与黄色回退）、`parseHypothesisJsonPayload`、`convertHypothesisAnnotationsToPdfAnnotations`（支持直出矩形、DOM 锚定与 `TextQuoteSelector` 在旋转页与多行块上的重新锚定）、`captureHypothesisDomHighlights` 及 `mergePdfAnnotations`。
 * 模块边界：纯转换与有界 DOM 读取工具，不发起任何网络请求、不读取登录凭据或 Cookie，不直接操作下载或持久化存储。
 */
import type {DocumentSegment, PdfDocumentBlock, PdfDocumentPage} from './document';
import {
    normalizePdfAnnotations,
    PDF_ANNOTATION_LIMIT,
    type PdfAnnotation,
    type PdfAnnotationColor,
    type PdfAnnotationRect,
} from './pdfAnnotations';

export const HYPOTHESIS_IMPORT_MAX_BYTES = 10 * 1024 * 1024;

export interface HypothesisDomHighlight {
    id?: string;
    page: number;
    quote: string;
    note?: string;
    tags?: readonly unknown[];
    rects: readonly PdfAnnotationRect[];
}

export interface HypothesisConversionOptions {
    pages: readonly PdfDocumentPage[];
    segments?: readonly Pick<DocumentSegment, 'id' | 'source'>[];
    domHighlights?: readonly HypothesisDomHighlight[];
}

export interface HypothesisConversionResult {
    annotations: PdfAnnotation[];
    skipped: number;
}

const HYPOTHESIS_TAG_COLORS = new Map<string, PdfAnnotationColor>([
    ['color-red', 'red'],
    ['red', 'red'],
    ['color-blue', 'blue'],
    ['blue', 'blue'],
    ['color-green', 'green'],
    ['green', 'green'],
    ['color-pink', 'pink'],
    ['pink', 'pink'],
    ['color-yellow', 'yellow'],
    ['yellow', 'yellow'],
]);

const HYPOTHESIS_UNDERLINE_TAGS = new Set<string>(['underline', 'kind-underline']);

/** 按 Hypothesis 标签解析原生 PDF 批注颜色；未命中颜色标签时回退为黄色。 */
export function resolveHypothesisColorTag(tags: readonly unknown[] | undefined): PdfAnnotationColor {
    if (!Array.isArray(tags)) return 'yellow';
    for (const raw of tags) {
        if (typeof raw !== 'string') continue;
        const matched = HYPOTHESIS_TAG_COLORS.get(raw.trim().toLowerCase());
        if (matched) return matched;
    }
    return 'yellow';
}

function resolveHypothesisKind(tags: readonly unknown[] | undefined): PdfAnnotation['kind'] {
    if (!Array.isArray(tags)) return 'highlight';
    for (const raw of tags) {
        if (typeof raw === 'string' && HYPOTHESIS_UNDERLINE_TAGS.has(raw.trim().toLowerCase())) {
            return 'underline';
        }
    }
    return 'highlight';
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 兼容 Hypothesis API v1 `{rows: [...]}`、数组或单条对象以及 JSON 字符串输入。 */
export function parseHypothesisJsonPayload(input: unknown): unknown[] {
    let parsed = input;
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            return [];
        }
    }
    if (Array.isArray(parsed)) return parsed;
    if (isObjectRecord(parsed)) {
        if (Array.isArray(parsed.rows)) return parsed.rows;
        if ('target' in parsed || 'quote' in parsed || 'text' in parsed) return [parsed];
    }
    return [];
}

function normalizeSearchText(text: string): string {
    return text.replace(/[\s\u00a0]+/gu, ' ').trim();
}

function displayRectForPage(
    rect: {x: number; y: number; width: number; height: number},
    page: PdfDocumentPage,
): PdfAnnotationRect {
    const transformed = page.rotation === 90
        ? {x: page.width - rect.y - rect.height, y: rect.x, width: rect.height, height: rect.width}
        : page.rotation === 180
            ? {x: page.width - rect.x - rect.width, y: page.height - rect.y - rect.height, width: rect.width, height: rect.height}
            : page.rotation === 270
                ? {x: rect.y, y: page.height - rect.x - rect.width, width: rect.height, height: rect.width}
                : rect;
    return {
        x: transformed.x / page.width,
        y: transformed.y / page.height,
        width: transformed.width / page.width,
        height: transformed.height / page.height,
    };
}

interface IndexedPdfBlock {
    page: PdfDocumentPage;
    block: PdfDocumentBlock;
    sourceId: string;
    normalizedText: string;
    lowerText: string;
}

function indexPdfBlocks(
    pages: readonly PdfDocumentPage[],
    segments: readonly Pick<DocumentSegment, 'id' | 'source'>[],
): IndexedPdfBlock[] {
    const segmentText = new Map<number, string>();
    for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index]!;
        segmentText.set(segment.id, segment.source);
    }
    const indexed: IndexedPdfBlock[] = [];
    for (const page of pages) {
        if (page.width <= 0 || page.height <= 0) continue;
        for (let index = 0; index < page.blocks.length; index += 1) {
            const block = page.blocks[index]!;
            const raw = block.source ?? (block.segmentIndex >= 0 ? segmentText.get(block.segmentIndex) : undefined) ?? '';
            const normalizedText = normalizeSearchText(raw);
            if (!normalizedText) continue;
            const sourceId = `pdf-${page.pageNumber}-${block.segmentIndex >= 0 ? `segment-${block.segmentIndex}` : `block-${index}`}`;
            indexed.push({page, block, sourceId, normalizedText, lowerText: normalizedText.toLowerCase()});
        }
    }
    return indexed;
}

interface QuoteSelectorInfo {
    exact: string;
    prefix: string;
    suffix: string;
    pageHint?: number;
    directRects?: PdfAnnotationRect[];
}

function readSelectorInfo(item: Record<string, unknown>): QuoteSelectorInfo {
    let exact = typeof item.quote === 'string' ? item.quote.trim() : '';
    let prefix = '';
    let suffix = '';
    let pageHint = Number.isInteger(item.page) && (item.page as number) >= 1 ? (item.page as number) : undefined;
    let directRects = Array.isArray(item.rects) ? item.rects as PdfAnnotationRect[] : undefined;

    const targets = Array.isArray(item.target) ? item.target : [];
    for (const target of targets) {
        if (!isObjectRecord(target)) continue;
        const selectors = Array.isArray(target.selector) ? target.selector : [];
        for (const selector of selectors) {
            if (!isObjectRecord(selector)) continue;
            if (selector.type === 'TextQuoteSelector' && typeof selector.exact === 'string' && !exact) {
                exact = selector.exact.trim();
                prefix = typeof selector.prefix === 'string' ? selector.prefix.trim() : '';
                suffix = typeof selector.suffix === 'string' ? selector.suffix.trim() : '';
            }
            if (pageHint === undefined) {
                const candidatePage = selector.pageNumber ?? selector.page;
                if (Number.isInteger(candidatePage) && (candidatePage as number) >= 1) {
                    pageHint = candidatePage as number;
                }
            }
            if (!directRects && Array.isArray(selector.rects)) {
                directRects = selector.rects as PdfAnnotationRect[];
            }
        }
    }
    return {exact, prefix, suffix, pageHint, directRects};
}

function blockRectsForQuote(entry: IndexedPdfBlock, normalizedQuoteLower: string): PdfAnnotationRect[] {
    if (entry.block.lines?.length) {
        const matchingLines = entry.block.lines.filter(line => {
            const normalizedLine = normalizeSearchText(line.text).toLowerCase();
            return normalizedLine.length > 0 && (normalizedLine.includes(normalizedQuoteLower) || normalizedQuoteLower.includes(normalizedLine));
        });
        if (matchingLines.length > 0) {
            return matchingLines.slice(0, 128).map(line => displayRectForPage(line, entry.page));
        }
    }
    return [displayRectForPage(entry.block, entry.page)];
}

function matchBlockForQuote(
    blocks: readonly IndexedPdfBlock[],
    selector: QuoteSelectorInfo,
): {page: number; rects: PdfAnnotationRect[]; sourceId: string} | undefined {
    const normalizedQuote = normalizeSearchText(selector.exact).toLowerCase();
    if (!normalizedQuote) return undefined;
    const pool = selector.pageHint !== undefined
        ? blocks.filter(entry => entry.page.pageNumber === selector.pageHint)
        : blocks;
    const matches = pool.filter(entry => entry.lowerText.includes(normalizedQuote));
    if (!matches.length) return undefined;

    let best = matches[0]!;
    if (matches.length > 1 && (selector.prefix || selector.suffix)) {
        const normalizedPrefix = normalizeSearchText(selector.prefix).toLowerCase();
        const normalizedSuffix = normalizeSearchText(selector.suffix).toLowerCase();
        let bestScore = -1;
        for (const candidate of matches) {
            let score = 0;
            if (normalizedPrefix && candidate.lowerText.includes(`${normalizedPrefix} ${normalizedQuote}`)) score += 2;
            else if (normalizedPrefix && candidate.lowerText.includes(normalizedPrefix)) score += 1;
            if (normalizedSuffix && candidate.lowerText.includes(`${normalizedQuote} ${normalizedSuffix}`)) score += 2;
            else if (normalizedSuffix && candidate.lowerText.includes(normalizedSuffix)) score += 1;
            if (score > bestScore) {
                bestScore = score;
                best = candidate;
            }
        }
    }
    return {
        page: best.page.pageNumber,
        rects: blockRectsForQuote(best, normalizedQuote),
        sourceId: best.sourceId,
    };
}

/** 将 Hypothesis JSON 批注或已渲染 DOM 高亮转换为可交由 `exportPdfAnnotations` 导出的标准 `PdfAnnotation[]`。 */
export function convertHypothesisAnnotationsToPdfAnnotations(
    input: unknown,
    options: HypothesisConversionOptions,
): HypothesisConversionResult {
    const {pages, segments = [], domHighlights = []} = options;
    if (!pages.length) return {annotations: [], skipped: parseHypothesisJsonPayload(input).length + domHighlights.length};

    const indexedBlocks = indexPdfBlocks(pages, segments);
    const candidates: PdfAnnotation[] = [];
    const seenIds = new Set<string>();
    let skipped = 0;

    const rawItems = parseHypothesisJsonPayload(input);
    for (let index = 0; index < rawItems.length; index += 1) {
        if (candidates.length >= PDF_ANNOTATION_LIMIT) {
            skipped += rawItems.length - index;
            break;
        }
        const item = rawItems[index];
        if (!isObjectRecord(item)) {
            skipped += 1;
            continue;
        }
        const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 100) : `hypothesis-${index + 1}`;
        if (seenIds.has(id)) {
            skipped += 1;
            continue;
        }
        const selector = readSelectorInfo(item);
        const note = typeof item.text === 'string' ? item.text.trim() : '';
        const tags = Array.isArray(item.tags) ? item.tags : undefined;
        const color = resolveHypothesisColorTag(tags);
        const kind = resolveHypothesisKind(tags);

        let page = selector.pageHint;
        let rects = selector.directRects;
        let sourceId: string | undefined;

        if (!page || !rects?.length) {
            const anchored = matchBlockForQuote(indexedBlocks, selector);
            if (!anchored) {
                skipped += 1;
                continue;
            }
            page = anchored.page;
            rects = anchored.rects;
            sourceId = anchored.sourceId;
        }

        const normalized = normalizePdfAnnotations([{
            id,
            page,
            kind,
            color,
            quote: selector.exact,
            note,
            rects,
            ...(sourceId ? {sourceId} : {}),
        }], pages.length)[0];
        if (!normalized) {
            skipped += 1;
            continue;
        }
        seenIds.add(normalized.id);
        candidates.push(normalized);
    }

    for (let index = 0; index < domHighlights.length; index += 1) {
        if (candidates.length >= PDF_ANNOTATION_LIMIT) {
            skipped += domHighlights.length - index;
            break;
        }
        const highlight = domHighlights[index]!;
        const id = highlight.id?.trim() ? highlight.id.trim().slice(0, 100) : `hypothesis-dom-${index + 1}`;
        if (seenIds.has(id)) {
            skipped += 1;
            continue;
        }
        const normalized = normalizePdfAnnotations([{
            id,
            page: highlight.page,
            kind: resolveHypothesisKind(highlight.tags),
            color: resolveHypothesisColorTag(highlight.tags),
            quote: highlight.quote,
            note: highlight.note?.trim() ?? '',
            rects: [...highlight.rects],
        }], pages.length)[0];
        if (!normalized) {
            skipped += 1;
            continue;
        }
        seenIds.add(normalized.id);
        candidates.push(normalized);
    }

    return {annotations: candidates, skipped};
}

/** 从已挂载的 PDF 阅读器 DOM 读取 Hypothesis 渲染的 `<hypothesis-highlight>` 矩形（零凭据、零网络请求）。 */
export function captureHypothesisDomHighlights(
    root: ParentNode | null | undefined,
    pages: readonly PdfDocumentPage[],
): HypothesisDomHighlight[] {
    if (!root || !pages.length) return [];
    const validPages = new Set(pages.map(page => page.pageNumber));
    const elements = Array.from(root.querySelectorAll('hypothesis-highlight'));
    type MutableDomHighlight = {
        id: string;
        page: number;
        quote: string;
        tags?: string[];
        rects: PdfAnnotationRect[];
    };
    const highlights: MutableDomHighlight[] = [];
    const grouped = new Map<string, MutableDomHighlight>();
    for (let index = 0; index < elements.length; index += 1) {
        const element = elements[index]!;
        const layer = element.closest('[data-fluentread-pdf-text]');
        const frame = layer?.closest('.pdf-page-frame')?.getBoundingClientRect();
        const page = Number(layer?.getAttribute('data-pdf-page-number'));
        const quote = element.textContent?.trim() ?? '';
        if (!validPages.has(page) || !frame?.width || !frame.height || !quote) continue;
        const clientRects = Array.from(element.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0);
        if (!clientRects.length || clientRects.length > 128) continue;
        const rects = clientRects.map(rect => ({
            x: (rect.left - frame.left) / frame.width,
            y: (rect.top - frame.top) / frame.height,
            width: rect.width / frame.width,
            height: rect.height / frame.height,
        }));
        const rawTags = element.getAttribute('data-hypothesis-tags');
        const tags = rawTags ? rawTags.split(',').map(tag => tag.trim()).filter(Boolean) : undefined;
        const explicitId = element.getAttribute('data-hypothesis-id')?.trim();
        if (explicitId) {
            const key = `${page}\0${explicitId}`;
            const existing = grouped.get(key);
            if (existing) {
                existing.quote = `${existing.quote} ${quote}`.slice(0, 4000);
                const remaining = 128 - existing.rects.length;
                if (remaining > 0) existing.rects.push(...rects.slice(0, remaining));
                if (!existing.tags && tags?.length) existing.tags = tags;
                continue;
            }
            if (highlights.length >= PDF_ANNOTATION_LIMIT) break;
            const entry: MutableDomHighlight = {
                id: explicitId,
                page,
                quote,
                ...(tags?.length ? {tags} : {}),
                rects,
            };
            grouped.set(key, entry);
            highlights.push(entry);
            continue;
        }
        if (highlights.length >= PDF_ANNOTATION_LIMIT) break;
        highlights.push({
            id: `hypothesis-dom-${index + 1}`,
            page,
            quote,
            ...(tags?.length ? {tags} : {}),
            rects,
        });
    }
    return highlights;
}

/** 合并本地与导入的批注（保留已有 ID 优先，受 `PDF_ANNOTATION_LIMIT` 有界约束）。 */
export function mergePdfAnnotations(
    existing: readonly PdfAnnotation[],
    incoming: readonly PdfAnnotation[],
    pageCount: number,
): PdfAnnotation[] {
    return normalizePdfAnnotations([...existing, ...incoming], pageCount);
}
