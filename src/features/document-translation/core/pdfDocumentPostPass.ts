/**
 * @file src/features/document-translation/core/pdfDocumentPostPass.ts
 * 文件职责：在 PDF 逐页版面分析之后执行文档级跨页后处理，识别跨页重复页眉页脚、校准全局正文字号并重编待翻译片段索引。
 * 主要内容：提供跨页归一化页眉/页脚检测（要求 >=3 页重复证据，消除单页纯位置阈值误杀）、全文字符加权正文字号校准，以及不可变片段重排 applyPdfDocumentPostPass。
 * 模块边界：无浏览器、PDF.js 或存储依赖的纯文档级算法，仅消费已解析的页面与片段数组，不修改原始 PDF 字节。
 */
import type {DocumentSegment, PdfDocumentBlock, PdfDocumentPage} from './document';
import {pdfContentDimensions} from './pdfCoordinates';

export interface PdfDocumentPostPassResult {
    pages: PdfDocumentPage[];
    segments: DocumentSegment[];
    bodyFontSize: number;
    runningHeaderFooterCount: number;
}

const RUNNING_HEADER_BAND = 0.12;
const RUNNING_FOOTER_BAND = 0.88;
const MIN_DOCUMENT_PAGES = 3;

/** 将页眉/页脚中的页码数字归一为占位符，以便识别 “Chapter 3 — 12” 与 “Chapter 3 — 14” 这类跨页重复眉脚。 */
export function normalizeRunningHeaderFooterText(text: string): string {
    return text
        .normalize('NFKC')
        .replace(/\b\d+\b/gu, '#')
        .replace(/\s+/gu, ' ')
        .trim()
        .toLowerCase();
}

/** 按字符长度加权计算整份 PDF 的全局正文字号中位数，避免封面或稀疏页导致基准偏移。 */
export function calibrateDocumentBodyFont(pages: readonly PdfDocumentPage[], segments: readonly DocumentSegment[]): number {
    const samples: Array<{fontSize: number; weight: number}> = [];
    let totalWeight = 0;
    for (const page of pages) {
        for (const block of page.blocks) {
            if (block.kind !== 'text' || !Number.isFinite(block.fontSize) || block.fontSize < 6) continue;
            const source = block.segmentIndex >= 0 ? segments[block.segmentIndex]?.source ?? '' : block.source ?? '';
            const weight = source.trim().length;
            if (weight <= 0) continue;
            samples.push({fontSize: block.fontSize, weight});
            totalWeight += weight;
        }
    }
    if (!samples.length) return 10;
    samples.sort((a, b) => a.fontSize - b.fontSize);
    let remaining = totalWeight / 2;
    return samples.find(sample => (remaining -= sample.weight) <= 0)!.fontSize;
}

function runningBandOf(block: PdfDocumentBlock, page: PdfDocumentPage): 'top' | 'bottom' | undefined {
    const {height} = pdfContentDimensions(page);
    if (!Number.isFinite(height) || height <= 0) return undefined;
    if (block.y + block.height <= height * RUNNING_HEADER_BAND) return 'top';
    if (block.y >= height * RUNNING_FOOTER_BAND) return 'bottom';
    return undefined;
}

function hasRunningPageSequence(pageNumbers: ReadonlySet<number>): boolean {
    if (pageNumbers.size < MIN_DOCUMENT_PAGES) return false;
    for (const pageNumber of pageNumbers) {
        if (pageNumbers.has(pageNumber + 1) && pageNumbers.has(pageNumber + 2)) return true;
        if (pageNumbers.has(pageNumber + 2) && pageNumbers.has(pageNumber + 4)) return true;
    }
    return false;
}

export interface PdfRunningHeaderFooterTemplate {
    readonly keys: ReadonlySet<string>;
    readonly maxFontSize: number;
}

function runningCandidateKey(
    block: PdfDocumentBlock,
    page: PdfDocumentPage,
    segments: readonly DocumentSegment[],
    bodyFontSize: number,
    maxRunningFontSize: number,
): string | undefined {
    if (block.segmentIndex < 0 || block.kind === 'footer' || block.kind === 'caption' || block.kind === 'table' || block.kind === 'formula') return undefined;
    if (block.lineCount > 2 || block.fontSize > maxRunningFontSize || (block.kind === 'heading' && block.fontSize >= bodyFontSize && block.fontWeight >= 600)) return undefined;
    const band = runningBandOf(block, page);
    if (!band) return undefined;
    const source = (segments[block.segmentIndex]?.source ?? block.source ?? '').trim();
    if (!source || source.length > 120) return undefined;
    const normalized = normalizeRunningHeaderFooterText(source);
    if (!normalized || normalized === '#') return undefined;
    return `${band}:${normalized}`;
}

/** 基于前 3 页构建在线运行页眉/页脚模板，供渐进解析第 4 页起直接抑制重复眉脚片段。 */
export function buildRunningHeaderFooterTemplate(
    pages: readonly PdfDocumentPage[],
    segments: readonly DocumentSegment[],
    bodyFontSize = calibrateDocumentBodyFont(pages, segments),
): PdfRunningHeaderFooterTemplate {
    const keys = new Set<string>();
    const maxFontSize = bodyFontSize * 1.15;
    if (pages.length < MIN_DOCUMENT_PAGES) {
        return {keys, maxFontSize};
    }
    const seen = new Map<string, Set<number>>();
    for (const page of pages) {
        for (const block of page.blocks) {
            const key = runningCandidateKey(block, page, segments, bodyFontSize, maxFontSize);
            if (!key) continue;
            let hitPages = seen.get(key);
            if (!hitPages) {
                hitPages = new Set<number>();
                seen.set(key, hitPages);
            }
            hitPages.add(page.pageNumber);
        }
    }
    for (const [key, hitPages] of seen) {
        if (hitPages.size >= 2) keys.add(key);
    }
    return {keys, maxFontSize};
}

/** 在线判定单页候选块是否命中已推导的运行页眉/页脚模板（未登记片段前即可直接转为 footer）。 */
export function matchesRunningHeaderFooterTemplate(
    block: Pick<PdfDocumentBlock, 'kind' | 'lineCount' | 'fontSize' | 'fontWeight' | 'y' | 'height' | 'source'>,
    page: Pick<PdfDocumentPage, 'width' | 'height' | 'rotation'>,
    template: PdfRunningHeaderFooterTemplate,
): boolean {
    if (!template.keys.size) return false;
    if (block.kind === 'footer' || block.kind === 'caption' || block.kind === 'table' || block.kind === 'formula') return false;
    const bodyFontSize = template.maxFontSize / 1.15;
    if (block.lineCount > 2 || block.fontSize > template.maxFontSize || (block.kind === 'heading' && block.fontSize >= bodyFontSize && block.fontWeight >= 600)) return false;
    const band = runningBandOf(block as PdfDocumentBlock, page as PdfDocumentPage);
    if (!band) return false;
    const source = (block.source ?? '').trim();
    if (!source || source.length > 120) return false;
    const normalized = normalizeRunningHeaderFooterText(source);
    if (!normalized || normalized === '#') return false;
    return template.keys.has(`${band}:${normalized}`);
}

/** 检测在 >=3 页顶部/底部重复（全篇高占比、或分章节 >=3 页连续/奇偶交替）出现的运行页眉与页脚块，返回需标记为 footer 的块引用集合。 */
export function detectRunningHeaderFooterBlocks(
    pages: readonly PdfDocumentPage[],
    segments: readonly DocumentSegment[],
    bodyFontSize = calibrateDocumentBodyFont(pages, segments),
): Set<PdfDocumentBlock> {
    const result = new Set<PdfDocumentBlock>();
    if (pages.length < MIN_DOCUMENT_PAGES) return result;
    const minPageHits = Math.max(MIN_DOCUMENT_PAGES, Math.ceil(pages.length * 0.4));
    const maxRunningFontSize = bodyFontSize * 1.15;
    const occurrences = new Map<string, {pages: Set<number>; blocks: PdfDocumentBlock[]}>();

    for (const page of pages) {
        for (const block of page.blocks) {
            const key = runningCandidateKey(block, page, segments, bodyFontSize, maxRunningFontSize);
            if (!key) continue;
            const entry = occurrences.get(key) ?? {pages: new Set<number>(), blocks: []};
            entry.pages.add(page.pageNumber);
            entry.blocks.push(block);
            occurrences.set(key, entry);
        }
    }

    for (const entry of occurrences.values()) {
        if (entry.pages.size >= minPageHits || hasRunningPageSequence(entry.pages)) {
            for (const block of entry.blocks) result.add(block);
        }
    }
    return result;
}

/** 对整份解析后的 PDF 应用文档级后处理：将跨页重复页眉页脚移出待翻译片段并紧凑重编片段编号。 */
export function applyPdfDocumentPostPass(
    pages: readonly PdfDocumentPage[],
    segments: readonly DocumentSegment[],
): PdfDocumentPostPassResult {
    const bodyFontSize = calibrateDocumentBodyFont(pages, segments);
    const runningBlocks = detectRunningHeaderFooterBlocks(pages, segments, bodyFontSize);
    if (!runningBlocks.size) {
        return {
            pages: [...pages],
            segments: [...segments],
            bodyFontSize,
            runningHeaderFooterCount: 0,
        };
    }

    const nextSegments: DocumentSegment[] = [];
    const nextPages = pages.map(page => {
        const segmentIndexes: number[] = [];
        let pageFirstSegmentAssigned = false;
        const blocks = page.blocks.map(block => {
            if (runningBlocks.has(block)) {
                return {
                    ...block,
                    kind: 'footer' as const,
                    preserveSource: true,
                    segmentIndex: -1,
                };
            }
            if (block.segmentIndex < 0) return block;
            const original = segments[block.segmentIndex];
            const id = nextSegments.length;
            nextSegments.push({
                ...original,
                id,
                contextLabel: !pageFirstSegmentAssigned ? `第 ${page.pageNumber} 页` : undefined,
            });
            pageFirstSegmentAssigned = true;
            segmentIndexes.push(id);
            return {...block, segmentIndex: id};
        });
        return {...page, blocks, segmentIndexes};
    });

    return {
        pages: nextPages,
        segments: nextSegments,
        bodyFontSize,
        runningHeaderFooterCount: runningBlocks.size,
    };
}
