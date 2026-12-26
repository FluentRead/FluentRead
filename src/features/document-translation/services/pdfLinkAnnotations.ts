/**
 * @file src/features/document-translation/services/pdfLinkAnnotations.ts
 * 文件职责：从 PDF.js 页面注解中提取内部 Link 跳转目的地并映射为学术索引输入，同时把已解析的 PDF 文档投影为纯领域 PaperDocumentInput。
 * 主要内容：调用 page.getAnnotations({intent: 'display'}) 过滤内部 Link 注释、安全解析命名与显式目的地坐标并处理页面旋转，对单页注解数量设硬上限并用单条容错保护损坏 PDF；同步将 PdfDocumentPage 块坐标归一化到 [0, 1] 供论文实体索引构建。
 * 模块边界：仅操作调用方提供的 PDF.js 页面/文档句柄与已解析文档模型，不管理 PDF.js 租约、不直接触碰浏览器 DOM 或存储。
 */

import type {
    NormalizedPageRect,
    PaperBlockInput,
    PaperDocumentInput,
    PaperLinkInput,
    PaperPageInput,
} from '@/src/core/paper-index/public';
import type {ParsedDocument, PdfDocumentBlock, PdfDocumentPage} from '../core/document';

export const MAX_PDF_LINK_ANNOTATIONS_PER_PAGE = 200;

export interface PdfJsLinkAnnotationLike {
    readonly subtype?: string;
    readonly url?: string;
    readonly unsafeUrl?: string;
    readonly dest?: string | readonly unknown[] | null;
    readonly rect?: readonly number[];
    readonly contents?: string;
}

export interface PdfJsPageAnnotationsLike {
    readonly view?: readonly number[];
    readonly rotate?: number;
    getAnnotations?(params?: {intent?: string}): Promise<readonly PdfJsLinkAnnotationLike[]>;
}

export interface PdfJsDocumentDestinationLike {
    getDestination?(dest: string): Promise<readonly unknown[] | null>;
    getPageIndex?(ref: unknown): Promise<number>;
    getPage?(pageNumber: number): Promise<PdfJsPageAnnotationsLike>;
}

function clamp01(value: number): number {
    return Math.max(0, Math.min(1, value));
}

function normalizeRect(x: number, y: number, width: number, height: number): NormalizedPageRect | undefined {
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return undefined;
    const left = clamp01(x);
    const top = clamp01(y);
    const right = clamp01(x + width);
    const bottom = clamp01(y + height);
    if (right <= left || bottom <= top) return undefined;
    return {x: left, y: top, width: right - left, height: bottom - top};
}

function rotateBlockToDisplay(block: PdfDocumentBlock, page: PdfDocumentPage): {x: number; y: number; width: number; height: number} {
    const rotation = page.rotation ?? 0;
    if (rotation === 90) return {x: page.width - block.y - block.height, y: block.x, width: block.height, height: block.width};
    if (rotation === 180) return {x: page.width - block.x - block.width, y: page.height - block.y - block.height, width: block.width, height: block.height};
    if (rotation === 270) return {x: block.y, y: page.height - block.x - block.width, width: block.height, height: block.width};
    return {x: block.x, y: block.y, width: block.width, height: block.height};
}

/** 将 PDF 底部原点矩形 [x1, y1, x2, y2] 结合页面 viewBox 与旋转角映射为顶部原点归一坐标 [0, 1]。 */
export function normalizePdfAnnotationRect(
    rect: readonly number[] | undefined,
    pageWidth: number,
    pageHeight: number,
    rotation: 0 | 90 | 180 | 270 = 0,
    viewBox?: readonly number[],
): NormalizedPageRect | undefined {
    if (!rect || rect.length < 4 || pageWidth <= 0 || pageHeight <= 0) return undefined;
    const [x1, y1, x2, y2] = rect;
    if (![x1, y1, x2, y2].every(Number.isFinite)) return undefined;
    const originX = viewBox && viewBox.length >= 4 && Number.isFinite(viewBox[0]) ? viewBox[0] : 0;
    const originY = viewBox && viewBox.length >= 4 && Number.isFinite(viewBox[1]) ? viewBox[1] : 0;
    const boxWidth = viewBox && viewBox.length >= 4 && Number.isFinite(viewBox[2] - viewBox[0]) && viewBox[2] > viewBox[0]
        ? viewBox[2] - viewBox[0]
        : (rotation === 90 || rotation === 270 ? pageHeight : pageWidth);
    const boxHeight = viewBox && viewBox.length >= 4 && Number.isFinite(viewBox[3] - viewBox[1]) && viewBox[3] > viewBox[1]
        ? viewBox[3] - viewBox[1]
        : (rotation === 90 || rotation === 270 ? pageWidth : pageHeight);

    const rawLeft = Math.min(x1, x2) - originX;
    const rawRight = Math.max(x1, x2) - originX;
    const rawBottom = Math.min(y1, y2) - originY;
    const rawTop = Math.max(y1, y2) - originY;
    const topDownX = rawLeft;
    const topDownY = boxHeight - rawTop;
    const width = rawRight - rawLeft;
    const height = rawTop - rawBottom;

    if (rotation === 90) {
        return normalizeRect((boxHeight - topDownY - height) / boxHeight, topDownX / boxWidth, height / boxHeight, width / boxWidth);
    }
    if (rotation === 180) {
        return normalizeRect((boxWidth - topDownX - width) / boxWidth, (boxHeight - topDownY - height) / boxHeight, width / boxWidth, height / boxHeight);
    }
    if (rotation === 270) {
        return normalizeRect(topDownY / boxHeight, (boxWidth - topDownX - width) / boxWidth, height / boxHeight, width / boxWidth);
    }
    return normalizeRect(topDownX / boxWidth, topDownY / boxHeight, width / boxWidth, height / boxHeight);
}

function extractDestinationTargetY(dest: readonly unknown[], targetPageHeight: number): number | undefined {
    if (targetPageHeight <= 0 || dest.length < 3) return undefined;
    const mode = typeof dest[1] === 'object' && dest[1] !== null ? (dest[1] as {name?: string}).name : undefined;
    const rawY = mode === 'XYZ' ? dest[3] : mode === 'FitH' || mode === 'FitBH' ? dest[2] : mode === 'FitR' ? dest[5] : undefined;
    if (typeof rawY !== 'number' || !Number.isFinite(rawY)) return undefined;
    return clamp01((targetPageHeight - rawY) / targetPageHeight);
}

const PDF_LINK_RESOLUTION_CONCURRENCY = 12;

export interface PdfLinkResolutionCache {
    readonly destinations: Map<string, Promise<readonly unknown[] | null>>;
    readonly pageRefs: Map<unknown, Promise<number>>;
}

export function createPdfLinkResolutionCache(): PdfLinkResolutionCache {
    return {
        destinations: new Map(),
        pageRefs: new Map(),
    };
}

/** 读取单页 PDF.js 内部 Link 注解，解析为有界、归一坐标的 PaperLinkInput 列表；缓存命名目的地与页引用并以 12 路有界并发解析，单条损坏自动跳过。 */
export async function extractPdfPageInternalLinks(
    pdf: PdfJsDocumentDestinationLike,
    page: PdfJsPageAnnotationsLike,
    pageModel: Pick<PdfDocumentPage, 'pageNumber' | 'width' | 'height' | 'rotation'>,
    pages: readonly Pick<PdfDocumentPage, 'pageNumber' | 'height'>[],
    cache: PdfLinkResolutionCache = createPdfLinkResolutionCache(),
): Promise<PaperLinkInput[]> {
    if (typeof page.getAnnotations !== 'function') return [];
    let rawAnnotations: readonly PdfJsLinkAnnotationLike[];
    try {
        rawAnnotations = await page.getAnnotations({intent: 'display'});
    } catch {
        return [];
    }
    if (!Array.isArray(rawAnnotations) || !rawAnnotations.length) return [];

    const candidates: Array<{annotation: PdfJsLinkAnnotationLike; rect: NormalizedPageRect}> = [];
    const cap = Math.min(rawAnnotations.length, MAX_PDF_LINK_ANNOTATIONS_PER_PAGE);
    for (let index = 0; index < cap; index += 1) {
        const annotation = rawAnnotations[index];
        if (!annotation || annotation.subtype !== 'Link') continue;
        // 外部 URL 链接不属于论文内部引用/公式跳转，交由原链路处理。
        if (annotation.url || annotation.unsafeUrl || annotation.dest === undefined || annotation.dest === null) continue;
        const rect = normalizePdfAnnotationRect(annotation.rect, pageModel.width, pageModel.height, pageModel.rotation ?? 0, page.view);
        if (!rect) continue;
        candidates.push({annotation, rect});
    }
    if (!candidates.length) return [];

    const getCachedDestination = (name: string): Promise<readonly unknown[] | null> => {
        const cached = cache.destinations.get(name);
        if (cached) return cached;
        const pending = Promise.resolve().then(() => pdf.getDestination!(name));
        void pending.catch(() => undefined);
        cache.destinations.set(name, pending);
        return pending;
    };
    const getCachedPageIndex = (ref: unknown): Promise<number> => {
        const cached = cache.pageRefs.get(ref);
        if (cached) return cached;
        const pending = Promise.resolve().then(() => pdf.getPageIndex!(ref));
        void pending.catch(() => undefined);
        cache.pageRefs.set(ref, pending);
        return pending;
    };

    const slots = new Array<PaperLinkInput | undefined>(candidates.length);
    let cursor = 0;
    const workerCount = Math.min(PDF_LINK_RESOLUTION_CONCURRENCY, candidates.length);
    await Promise.all(Array.from({length: workerCount}, async () => {
        while (cursor < candidates.length) {
            const index = cursor++;
            const {annotation, rect} = candidates[index];
            try {
                const resolvedDest = typeof annotation.dest === 'string'
                    ? (typeof pdf.getDestination === 'function' ? await getCachedDestination(annotation.dest) : null)
                    : Array.isArray(annotation.dest) ? annotation.dest : null;
                if (!Array.isArray(resolvedDest) || resolvedDest[0] === undefined || resolvedDest[0] === null) continue;

                let targetPageIndex = -1;
                if (typeof resolvedDest[0] === 'number') {
                    targetPageIndex = resolvedDest[0];
                } else if (typeof pdf.getPageIndex === 'function') {
                    targetPageIndex = await getCachedPageIndex(resolvedDest[0]);
                }
                if (!Number.isInteger(targetPageIndex) || targetPageIndex < 0 || targetPageIndex >= pages.length) continue;

                const targetPage = pages[targetPageIndex]!;
                const targetNormY = extractDestinationTargetY(resolvedDest, targetPage.height);
                slots[index] = {
                    pageNumber: pageModel.pageNumber,
                    rect,
                    targetPageNumber: targetPage.pageNumber,
                    targetNormY,
                    label: typeof annotation.contents === 'string' && annotation.contents.trim() ? annotation.contents.trim() : undefined,
                };
            } catch {
                // 损坏的目的地或失效页引用按单条跳过，不能阻塞整页其余文献链接。
            }
        }
    }));

    return slots.filter((item): item is PaperLinkInput => item !== undefined);
}

function mapPdfBlockKind(kind: PdfDocumentBlock['kind']): PaperBlockInput['kind'] {
    if (kind === 'heading') return 'heading';
    if (kind === 'formula') return 'formula';
    if (kind === 'caption') return 'caption';
    if (kind === 'text' || kind === undefined) return 'text';
    return 'other';
}

/** 将已解析的 PDF ParsedDocument 投影为纯领域 PaperDocumentInput（坐标统一归一至展示方向 [0, 1]）。 */
export function buildPdfPaperDocumentInput(
    document: ParsedDocument,
    translations: readonly string[] = [],
    documentId = document.fileName,
): PaperDocumentInput {
    if (document.binary?.kind !== 'pdf') {
        return {documentId, pages: []};
    }

    const pages: PaperPageInput[] = document.binary.pages.map(page => {
        const blocks: PaperBlockInput[] = [];
        const ordered = [...page.blocks].sort((a, b) => (a.readingOrder ?? 0) - (b.readingOrder ?? 0));
        for (const block of ordered) {
            const text = block.segmentIndex >= 0
                ? (document.segments[block.segmentIndex]?.source ?? block.source ?? '')
                : (block.source ?? '');
            if (!text.trim()) continue;
            const display = rotateBlockToDisplay(block, page);
            const rect = page.width > 0 && page.height > 0
                ? normalizeRect(display.x / page.width, display.y / page.height, display.width / page.width, display.height / page.height)
                : undefined;
            const translatedText = block.segmentIndex >= 0 && translations[block.segmentIndex]?.trim()
                ? translations[block.segmentIndex]!.trim()
                : undefined;
            blocks.push({
                text,
                translatedText,
                segmentIndex: block.segmentIndex >= 0 ? block.segmentIndex : undefined,
                kind: mapPdfBlockKind(block.kind),
                rect,
            });
        }
        return {
            pageNumber: page.pageNumber,
            surface: 'pdf-layout',
            blocks,
        };
    });

    return {documentId, pages};
}
