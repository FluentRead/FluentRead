/**
 * @file src/features/document-translation/services/pdfOcrPipeline.ts
 * 文件职责：提供可插拔的 PDF OCR 引擎注册表与流式逐页/局部区域识别管线，避免逐页检查点 O(P²) 全量重建并支持按阅读位置动态重排与混合页内嵌图识别。
 * 主要内容：定义 PdfOcrEngine、PdfOcrEngineRegistry、createPdfOcrEngineRegistry、createLegacyPdfOcrEngine 与 streamRecognizePdfDocument；复用前缀未变页引用增量重建不可变 ParsedDocument 快照，支持 priorityPage 动态调度、onPageRecognized 流式回调、混合页 ocrRegions 合并与单页故障隔离。
 * 模块边界：不加载模型、不直接操作 Canvas 或发起翻译请求；识别引擎适配器由应用组合根注入，通用版面分析与扫描图规则继续委托 core/pdfLayoutAnalysis 与 core/pdfScanGraphics。
 */
import type {DocumentSegment, ParsedDocument, PdfDocumentBlock, PdfDocumentPage, PdfOcrRegionCandidate, PdfPageClassification} from '../core/document';
import {analyzePdfPageLayout, type PdfLayoutAtom} from '../core/pdfLayoutAnalysis';
import {pdfScanLayoutGraphics, type PdfScanGraphic} from '../core/pdfScanGraphics';
import {createPdfComputeWorkerPool} from './pdfLayoutWorkerPool';
import {pdfPageSegments} from './pdfParse';

/** 一行识别出的文字及其在页面上的位置（PDF 点，原点在页面左上角）。 */
export interface PdfOcrLine {
    text: string;
    x: number;
    y: number;
    width: number;
    height: number;
    baseline?: number;
    fontSize?: number;
    needsReview?: boolean;
}

export interface PdfPageRecognitionInput {
    bytes: Uint8Array;
    pageNumber: number;
    width: number;
    height: number;
    signal?: AbortSignal;
    useCache?: boolean;
}

export interface PdfRegionRecognition {
    graphicIndex: number;
    lines?: readonly PdfOcrLine[];
}

export interface PdfPageRecognition {
    lines: readonly PdfOcrLine[];
    graphics: readonly PdfScanGraphic[];
    regions?: readonly PdfRegionRecognition[];
}

/** 纯文字识别端口仍可返回行数组；扫描页适配器同时提交同一原图的图形边界。 */
export type PdfPageRecognizer = (input: PdfPageRecognitionInput) => Promise<readonly PdfOcrLine[] | PdfPageRecognition>;

export interface PdfOcrEngineContext {
    pageNumber: number;
    width: number;
    height: number;
    classification?: PdfPageClassification;
    sourceLanguage?: string;
    hasRegionCandidates?: boolean;
}

export interface PdfRegionOcrInput {
    bytes: Uint8Array;
    pageNumber: number;
    pageWidth: number;
    pageHeight: number;
    region: PdfOcrRegionCandidate;
    signal?: AbortSignal;
    useCache?: boolean;
}

export interface PdfPageRegionsOcrInput {
    bytes: Uint8Array;
    pageNumber: number;
    pageWidth: number;
    pageHeight: number;
    regions: readonly PdfOcrRegionCandidate[];
    signal?: AbortSignal;
    useCache?: boolean;
}

/** 可插拔 OCR 引擎契约：支持整页识别、可选的 1 页前瞻光栅预取，以及可选的混合页同页多区域共享画布识别。 */
export interface PdfOcrEngine {
    readonly id: string;
    supports(context: PdfOcrEngineContext): boolean;
    recognizePage(input: PdfPageRecognitionInput): Promise<readonly PdfOcrLine[] | PdfPageRecognition>;
    recognizeRegion?(input: PdfRegionOcrInput): Promise<readonly PdfOcrLine[]>;
    recognizePageRegions?(input: PdfPageRegionsOcrInput): Promise<readonly PdfOcrLine[]>;
    prefetchPage?(input: PdfPageRecognitionInput): void;
}

export interface PdfOcrEngineRegistry {
    register(engine: PdfOcrEngine): void;
    get(id: string): PdfOcrEngine | undefined;
    list(): readonly PdfOcrEngine[];
    resolve(context: PdfOcrEngineContext): PdfOcrEngine | undefined;
}

export interface PdfPageRecognizedEvent {
    pageNumber: number;
    document: ParsedDocument;
    newSegmentIds: number[];
    completedPages: number;
    totalPages: number;
    failedPageError?: string;
}

export interface StreamRecognizePdfOptions {
    signal?: AbortSignal;
    /** 用户显式重新识别的页下标；只处理这些页，空结果、取消或失败不覆盖已有内容。 */
    pageIndexes?: readonly number[];
    /** 希望先识别的页（从 0 开始），例如正在阅读的那一页；其余页按原顺序接在后面。 */
    startPage?: number;
    /** 动态读取当前正在阅读的 1 基页码；每完成一页后优先领取距离当前阅读位置最近的未识别页。 */
    priorityPage?: () => number | undefined;
    /** 当前识别源语言，供引擎注册表路由（如 PaddleOCR vs Vision LLM）。 */
    sourceLanguage?: string;
    /** 启用后同时对混合页（classification === 'hybrid'）的 ocrRegions 调用 recognizeRegion 并合入原生块。 */
    includeHybridRegions?: boolean;
    /** 设为 true 时，单页 OCR 失败不会中止后续页，而是通过 onPageRecognized 报告 failedPageError 并继续。 */
    continueOnError?: boolean;
    onProgress?: (progress: {completed: number; total: number}) => void;
    /** 已完成页的不可变快照；调用者负责检查任务身份后持久化，迟到结果不发布。 */
    onCheckpoint?: (document: ParsedDocument) => void;
    /** 每完成一页（或单页隔离失败）立即派发事件，携带该页新增的全局片段编号，供流式翻译即刻消费。 */
    onPageRecognized?: (event: PdfPageRecognizedEvent) => void;
}

/** 构造编译期静态组装的 OCR 引擎注册表，按注册顺序匹配首个支持当前页面上下文的引擎。 */
export function createPdfOcrEngineRegistry(initial: readonly PdfOcrEngine[] = []): PdfOcrEngineRegistry {
    const engines: PdfOcrEngine[] = [];
    const byId = new Map<string, PdfOcrEngine>();
    const register = (engine: PdfOcrEngine): void => {
        const existingIndex = engines.findIndex(item => item.id === engine.id);
        if (existingIndex >= 0) engines[existingIndex] = engine;
        else engines.push(engine);
        byId.set(engine.id, engine);
    };
    for (const engine of initial) register(engine);
    return {
        register,
        get: id => byId.get(id),
        list: () => [...engines],
        resolve: context => engines.find(engine => engine.supports(context)),
    };
}

/** 将既有函数式 PdfPageRecognizer 包装为符合 PdfOcrEngine 契约的默认适配器。 */
export function createLegacyPdfOcrEngine(recognize: PdfPageRecognizer, id = 'default'): PdfOcrEngine {
    return {
        id,
        supports: () => true,
        recognizePage: recognize,
    };
}

/** 优先保留引擎行指标；缺失时才用框高估计字号与基线，文字框本身始终按原页裁剪。 */
function ocrAtoms(lines: readonly PdfOcrLine[], width: number, height: number): PdfLayoutAtom[] {
    return lines.flatMap(line => {
        const text = line.text.replace(/\s+/gu, ' ').trim();
        if (!text || ![line.x, line.y, line.width, line.height].every(Number.isFinite) || !(line.width > 0) || !(line.height > 0)) return [];
        const x = Math.max(0, line.x);
        const y = Math.max(0, line.y);
        const right = Math.min(width, line.x + line.width);
        const bottom = Math.min(height, line.y + line.height);
        if (right <= x || bottom <= y) return [];
        const boxWidth = right - x;
        const boxHeight = bottom - y;
        const compactLen = text.replace(/\s+/gu, '').length;
        const isTallNarrow = boxHeight > boxWidth * 2.2 && compactLen >= 3;
        if (isTallNarrow && (x < width * 0.08 || right > width * 0.92) && /^arXiv:\s*\d{4}\.\d{4,5}/iu.test(text)) {
            return [];
        }
        const rawFontSize = Number.isFinite(line.fontSize) && line.fontSize! > 0 ? line.fontSize! : boxHeight * 0.85;
        const fontSize = isTallNarrow ? Math.min(rawFontSize, Math.max(1, boxWidth * 0.88)) : rawFontSize;
        return [{
            text,
            x,
            y,
            width: boxWidth,
            height: boxHeight,
            baseline: Number.isFinite(line.baseline) && line.baseline! >= y && line.baseline! <= bottom ? line.baseline! : y + boxHeight * 0.8,
            fontSize,
            fontFamily: 'sans-serif',
        }];
    });
}

/** 扫描图没有原生分隔线：只把字号更小、与所有正文栏明显分离的页底注释放到正文之后。 */
function orderOcrFootnotes(layout: ReturnType<typeof analyzePdfPageLayout>, height: number): void {
    const body = layout.blocks.filter(block => block.kind === 'text' && block.lineCount > 1);
    if (new Set(body.map(block => block.column)).size < 2) return;
    const fonts = body.map(block => block.fontSize).sort((a, b) => a - b);
    const font = fonts[Math.floor(fonts.length / 2)];
    const bodyBottom = Math.max(...body.filter(block => block.fontSize >= font * 0.95).map(block => block.y + block.height));
    const notes = new Set(layout.blocks.filter(block => block.kind === 'text' && block.fontSize < font * 0.9
        && block.y > height * 0.7 && block.y > bodyBottom + font * 2));
    if (!notes.size) return;
    layout.blocks = [
        ...layout.blocks.filter(block => !notes.has(block) && block.kind !== 'footer'),
        ...layout.blocks.filter(block => notes.has(block)),
        ...layout.blocks.filter(block => block.kind === 'footer'),
    ];
    layout.blocks.forEach((block, index) => {block.readingOrder = index;});
}

/** 只补足已由文字单元格确认的表格；两次读数相异或原行跨越多个单元格时保留原文并标记核对。 */
function mergeRegionLines(recognition: PdfPageRecognition, width: number, height: number): readonly PdfOcrLine[] {
    const lines = [...recognition.lines];
    const within = (line: PdfOcrLine, box: {x: number; y: number; width: number; height: number}) =>
        line.x + line.width / 2 > box.x && line.x + line.width / 2 < box.x + box.width
        && line.y + line.height / 2 > box.y && line.y + line.height / 2 < box.y + box.height;
    const normalized = (values: readonly PdfOcrLine[]) => [...values].sort((a, b) => a.y - b.y || a.x - b.x).map(line => line.text).join(' ').replace(/\s+/gu, ' ').trim();
    for (const region of recognition.regions ?? []) {
        const graphic = recognition.graphics[region.graphicIndex];
        if (!graphic) continue;
        const candidates = region.lines?.filter(line => within(line, graphic)) ?? [];
        const shapes = pdfScanLayoutGraphics([graphic], ocrAtoms([...lines, ...candidates], width, height));
        if (shapes.some(shape => shape.kind !== 'path')) continue;
        if (!candidates.some(line => line.text.trim())) {lines.push({...graphic, text: '', needsReview: true}); continue;}
        lines.push(...candidates.filter(line => line.needsReview).map(line => ({...line, text: ''})));
        const horizontal = graphic.rules.filter(rule => rule.width > 0).map(rule => rule.y).sort((a, b) => a - b);
        const vertical = graphic.rules.filter(rule => rule.height > 0).map(rule => rule.x).sort((a, b) => a - b);
        const cells = new Map<string, {cell: {x: number; y: number; width: number; height: number}; next: PdfOcrLine[]}>();
        for (const line of candidates) {
            if (!line.text.trim()) continue;
            const x = line.x + line.width / 2;
            const y = line.y + line.height / 2;
            const row = horizontal.findIndex((edge, index) => index + 1 < horizontal.length && y > edge && y < horizontal[index + 1]);
            const col = vertical.findIndex((edge, index) => index + 1 < vertical.length && x > edge && x < vertical[index + 1]);
            if (row < 0 || col < 0) continue;
            const key = `${row}:${col}`;
            const existing = cells.get(key);
            if (existing) existing.next.push(line);
            else cells.set(key, {cell: {x: vertical[col], y: horizontal[row], width: vertical[col + 1] - vertical[col], height: horizontal[row + 1] - horizontal[row]}, next: [line]});
        }
        for (const {cell, next} of cells.values()) {
            const previous = lines.filter(line => within(line, cell));
            const previousText = normalized(previous);
            const nextText = normalized(next);
            const crossing = next.some(line => line.x < cell.x - 1 || line.x + line.width > cell.x + cell.width + 1)
                || lines.some(line => line.text.trim() && within(line, {x: graphic.x, y: cell.y, width: graphic.width, height: cell.height})
                    && line.x < cell.x + cell.width && line.x + line.width > cell.x && (line.x < cell.x - 1 || line.x + line.width > cell.x + cell.width + 1));
            if (crossing || previousText && previousText !== nextText) {lines.push({...cell, text: '', needsReview: true}); continue;}
            if (!previousText) lines.push(...next);
        }
    }
    return lines;
}

interface IncrementalPageSlot {
    page: PdfDocumentPage;
    /** 本页在全文档 segments 数组中的起始偏移；未变前缀页直接复用对象引用。 */
    baseOffset: number;
    /** 本页内容自上次快照以来是否发生更新；批量识别末次汇总或跳页识别时仍需重编本页片段号。 */
    dirty: boolean;
    /** 本页贡献的独立片段数组（局部顺序）。 */
    segments: DocumentSegment[];
}

/** 增量装配不可变文档快照：仅对变更页及偏移发生位移的后续页重编片段号，消除逐页 O(P²) 全量克隆。 */
function materializeIncrementalPdf(
    document: ParsedDocument,
    binary: Extract<ParsedDocument['binary'], {kind: 'pdf'}>,
    slots: IncrementalPageSlot[],
): ParsedDocument {
    let offset = 0;
    const allSegments: DocumentSegment[] = [];
    const nextPages = new Array<PdfDocumentPage>(slots.length);

    for (let index = 0; index < slots.length; index += 1) {
        const slot = slots[index];
        // 未变更的零片段页（如未识别的扫描尾页）不持有全局 segmentIndex，仅更新偏移即可，无需重复克隆。
        if (!slot.dirty && slot.segments.length === 0) {
            slot.baseOffset = offset;
            nextPages[index] = slot.page;
            continue;
        }
        const needsShift = slot.dirty || slot.baseOffset !== offset;
        if (!needsShift) {
            nextPages[index] = slot.page;
            for (const segment of slot.segments) allSegments.push(segment);
            offset += slot.segments.length;
            continue;
        }
        const localOffset = offset;
        const shiftedSegments: DocumentSegment[] = slot.segments.map((segment, localIndex) => ({
            ...segment,
            id: localOffset + localIndex,
        }));
        const segmentIndexes: number[] = [];
        let cursor = 0;
        const blocks: PdfDocumentBlock[] = slot.page.blocks.map(block => {
            if (block.segmentIndex < 0) return block;
            const id = localOffset + cursor;
            cursor += 1;
            segmentIndexes.push(id);
            return {...block, segmentIndex: id};
        });
        const nextPage: PdfDocumentPage = {...slot.page, blocks, segmentIndexes};
        slot.page = nextPage;
        slot.baseOffset = localOffset;
        slot.dirty = false;
        slot.segments = shiftedSegments;
        nextPages[index] = nextPage;
        for (const segment of shiftedSegments) allSegments.push(segment);
        offset += shiftedSegments.length;
    }

    return {
        ...document,
        segments: allSegments,
        binary: {...binary, pages: nextPages},
    };
}

function peekNextPendingIndex(remaining: readonly number[], priorityPage?: () => number | undefined): number | undefined {
    if (!remaining.length) return undefined;
    if (remaining.length === 1 || !priorityPage) return remaining[0];
    const current = priorityPage();
    if (typeof current !== 'number' || !Number.isFinite(current)) return remaining[0];
    const targetIndex = Math.max(0, Math.floor(current) - 1);
    let bestPos = 0;
    let bestDistance = Math.abs(remaining[0] - targetIndex);
    for (let position = 1; position < remaining.length; position += 1) {
        const candidate = remaining[position];
        const distance = Math.abs(candidate - targetIndex);
        // 待处理页号唯一，等距时至多一前一后；优先向后阅读方向（更大页号）。
        if (distance < bestDistance || (distance === bestDistance && candidate > remaining[bestPos])) {
            bestDistance = distance;
            bestPos = position;
        }
    }
    return remaining[bestPos];
}

function selectNextPendingIndex(remaining: number[], priorityPage?: () => number | undefined): number {
    if (remaining.length <= 1 || !priorityPage) return remaining.shift()!;
    const current = priorityPage();
    if (typeof current !== 'number' || !Number.isFinite(current)) return remaining.shift()!;
    const targetIndex = Math.max(0, Math.floor(current) - 1);
    let bestPos = 0;
    let bestDistance = Math.abs(remaining[0] - targetIndex);
    for (let position = 1; position < remaining.length; position += 1) {
        const candidate = remaining[position];
        const distance = Math.abs(candidate - targetIndex);
        // 待处理页号唯一，等距时至多一前一后；优先向后阅读方向（更大页号）。
        if (distance < bestDistance || (distance === bestDistance && candidate > remaining[bestPos])) {
            bestDistance = distance;
            bestPos = position;
        }
    }
    return remaining.splice(bestPos, 1)[0];
}

function validReviewRegions(lines: readonly PdfOcrLine[], width: number, height: number): NonNullable<PdfDocumentPage['ocrReviewRegions']> {
    return lines
        .filter(line => line.needsReview && [line.x, line.y, line.width, line.height].every(Number.isFinite)
            && line.x >= 0 && line.y >= 0 && line.width > 0 && line.height > 0
            && line.x + line.width <= width && line.y + line.height <= height)
        .map(({x, y, width: w, height: h}) => ({x, y, width: w, height: h}));
}

function buildInitialSlots(document: ParsedDocument, binary: Extract<ParsedDocument['binary'], {kind: 'pdf'}>): IncrementalPageSlot[] {
    let runningOffset = 0;
    return binary.pages.map(page => {
        const localSegments: DocumentSegment[] = [];
        for (const block of page.blocks) {
            if (block.segmentIndex < 0) continue;
            localSegments.push({...document.segments[block.segmentIndex]});
        }
        const slot: IncrementalPageSlot = {
            page,
            baseOffset: runningOffset,
            dirty: false,
            segments: localSegments,
        };
        runningOffset += localSegments.length;
        return slot;
    });
}

function pendingIndexesFor(
    binary: Extract<ParsedDocument['binary'], {kind: 'pdf'}>,
    options: StreamRecognizePdfOptions,
): number[] {
    const pageCount = binary.pages.length;
    if (options.pageIndexes !== undefined) {
        return [...new Set(options.pageIndexes)]
            .filter(index => Number.isInteger(index) && index >= 0 && index < pageCount)
            .sort((a, b) => a - b);
    }
    return binary.pages.flatMap((page, index) => {
        if (page.scanned || (page.classification === 'garbled-text' && !page.ocrRecognized)) return [index];
        if (options.includeHybridRegions && !page.ocrRecognized && page.classification === 'hybrid' && page.ocrRegions?.length) return [index];
        return [];
    });
}

function isEngineRegistry(value: PdfOcrEngine | PdfOcrEngineRegistry): value is PdfOcrEngineRegistry {
    return 'resolve' in value && typeof value.resolve === 'function';
}

/**
 * 流式逐页/局部区域识别 PDF：每完成一页即增量更新不可变文档快照并通知上层，
 * 支持动态阅读位置优先、1 页前瞻光栅预取、Worker 池版面分析、可插拔引擎注册表、混合页同页多区域共享画布补识与单页异常隔离。
 */
export async function streamRecognizePdfDocument(
    document: ParsedDocument,
    engineOrRegistry: PdfOcrEngine | PdfOcrEngineRegistry,
    options: StreamRecognizePdfOptions = {},
): Promise<ParsedDocument> {
    if (document.binary?.kind !== 'pdf') return document;
    const binary = document.binary;
    const pending = pendingIndexesFor(binary, options);
    if (!pending.length) return document;

    const start = pending.findIndex(index => index >= (options.startPage ?? 0));
    const remaining = start > 0 ? [...pending.slice(start), ...pending.slice(0, start)] : [...pending];
    const totalPages = remaining.length;
    const slots = buildInitialSlots(document, binary);
    const layoutPool = createPdfComputeWorkerPool();
    let currentDocument = document;
    let anyRecognized = false;
    let completed = 0;

    options.onProgress?.({completed: 0, total: totalPages});

    try {
        while (remaining.length > 0) {
            options.signal?.throwIfAborted();
            const pageIndex = selectNextPendingIndex(remaining, options.priorityPage);
            const page = binary.pages[pageIndex];
            const isHybridRegionPass = !page.scanned && page.classification === 'hybrid'
                && Boolean(options.includeHybridRegions && page.ocrRegions?.length);
            const context: PdfOcrEngineContext = {
                pageNumber: page.pageNumber,
                width: page.width,
                height: page.height,
                classification: page.classification,
                sourceLanguage: options.sourceLanguage,
                hasRegionCandidates: Boolean(page.ocrRegions?.length),
            };
            const engine = isEngineRegistry(engineOrRegistry) ? engineOrRegistry.resolve(context) : engineOrRegistry;
            if (!engine) {
                const reason = `未找到支持第 ${page.pageNumber} 页的 OCR 引擎`;
                if (!options.continueOnError) throw new Error(reason);
                completed += 1;
                options.onPageRecognized?.({
                    pageNumber: page.pageNumber,
                    document: currentDocument,
                    newSegmentIds: [],
                    completedPages: completed,
                    totalPages,
                    failedPageError: reason,
                });
                options.onProgress?.({completed, total: totalPages});
                continue;
            }

            // 1 页前瞻光栅预取：提前触发下一页整页识别的渲染准备，与当前页版面/推理重叠。
            const nextIndex = peekNextPendingIndex(remaining, options.priorityPage);
            if (nextIndex !== undefined && !isHybridRegionPass) {
                const nextPage = binary.pages[nextIndex];
                const nextIsHybrid = !nextPage.scanned && nextPage.classification === 'hybrid'
                    && Boolean(options.includeHybridRegions && nextPage.ocrRegions?.length);
                if (!nextIsHybrid) {
                    const nextContext: PdfOcrEngineContext = {
                        pageNumber: nextPage.pageNumber,
                        width: nextPage.width,
                        height: nextPage.height,
                        classification: nextPage.classification,
                        sourceLanguage: options.sourceLanguage,
                        hasRegionCandidates: Boolean(nextPage.ocrRegions?.length),
                    };
                    const nextEngine = isEngineRegistry(engineOrRegistry) ? engineOrRegistry.resolve(nextContext) : engineOrRegistry;
                    if (nextEngine?.prefetchPage) {
                        try {
                            nextEngine.prefetchPage({
                                bytes: binary.bytes,
                                pageNumber: nextPage.pageNumber,
                                width: nextPage.width,
                                height: nextPage.height,
                                signal: options.signal,
                                ...(options.pageIndexes === undefined ? {} : {useCache: false}),
                            });
                        } catch {
                            // 前瞻预取仅用于重叠渲染准备，失败不中断主识别流程。
                        }
                    }
                }
            }

            try {
                let newSegmentIds: number[] = [];
                if (isHybridRegionPass && !page.ocrRecognized && (engine.recognizePageRegions || engine.recognizeRegion)) {
                    let collectedLines: PdfOcrLine[];
                    if (engine.recognizePageRegions) {
                        const batchLines = await engine.recognizePageRegions({
                            bytes: binary.bytes,
                            pageNumber: page.pageNumber,
                            pageWidth: page.width,
                            pageHeight: page.height,
                            regions: page.ocrRegions!,
                            signal: options.signal,
                            ...(options.pageIndexes === undefined ? {} : {useCache: false}),
                        });
                        options.signal?.throwIfAborted();
                        collectedLines = [...batchLines];
                    } else {
                        collectedLines = [];
                        for (const region of page.ocrRegions!) {
                            options.signal?.throwIfAborted();
                            const regionLines = await engine.recognizeRegion!({
                                bytes: binary.bytes,
                                pageNumber: page.pageNumber,
                                pageWidth: page.width,
                                pageHeight: page.height,
                                region,
                                signal: options.signal,
                                ...(options.pageIndexes === undefined ? {} : {useCache: false}),
                            });
                            options.signal?.throwIfAborted();
                            collectedLines.push(...regionLines);
                        }
                    }
                    const atoms = ocrAtoms(collectedLines, page.width, page.height);
                    const layout = await layoutPool.runLayout({atoms, graphics: [], width: page.width, height: page.height}, options.signal);
                    options.signal?.throwIfAborted();
                    if (layout.blocks.length) {
                        const localSegments: DocumentSegment[] = [...slots[pageIndex].segments];
                        const existingCount = localSegments.length;
                        const appended = pdfPageSegments(layout.blocks, page.pageNumber, localSegments);
                        const baseOrder = page.blocks.length;
                        const appendedBlocks = appended.blocks.map((block, offset) => ({
                            ...block,
                            readingOrder: baseOrder + offset,
                        }));
                        slots[pageIndex].page = {
                            ...page,
                            blocks: [...page.blocks, ...appendedBlocks],
                            ocrRecognized: true,
                            ocrReviewRegions: [
                                ...(page.ocrReviewRegions ?? []),
                                ...validReviewRegions(collectedLines, page.width, page.height),
                            ],
                        };
                        slots[pageIndex].segments = localSegments;
                        slots[pageIndex].dirty = true;
                        anyRecognized = true;
                        currentDocument = materializeIncrementalPdf(document, binary, slots);
                        const updatedPage = (currentDocument.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>).pages[pageIndex];
                        newSegmentIds = updatedPage.segmentIndexes.slice(existingCount);
                        options.onCheckpoint?.(currentDocument);
                    }
                } else if (!isHybridRegionPass) {
                    const recognition = await engine.recognizePage({
                        bytes: binary.bytes,
                        pageNumber: page.pageNumber,
                        width: page.width,
                        height: page.height,
                        signal: options.signal,
                        ...(options.pageIndexes === undefined ? {} : {useCache: false}),
                    });
                    options.signal?.throwIfAborted();
                    const lines = 'lines' in recognition ? mergeRegionLines(recognition, page.width, page.height) : recognition;
                    const atoms = ocrAtoms(lines, page.width, page.height);
                    const graphics = 'lines' in recognition ? pdfScanLayoutGraphics(recognition.graphics, atoms) : [];
                    const layout = await layoutPool.runLayout({atoms, graphics, width: page.width, height: page.height}, options.signal);
                    options.signal?.throwIfAborted();
                    orderOcrFootnotes(layout, page.height);
                    // 空结果不能把扫描页变成“完成”；保留原页和重试入口，也不删掉原生页眉页脚。
                    if (layout.blocks.length) {
                        const localSegments: DocumentSegment[] = [];
                        const {blocks} = pdfPageSegments(layout.blocks, page.pageNumber, localSegments);
                        const {rotation, ...upright} = page;
                        slots[pageIndex].page = {
                            ...upright,
                            ...(rotation ? {sourceRotation: rotation} : {}),
                            blocks,
                            segmentIndexes: [],
                            preservedRegions: layout.preservedRegions,
                            ocrReviewRegions: validReviewRegions(lines, page.width, page.height),
                            ocrRecognized: true,
                            scanned: false,
                        };
                        slots[pageIndex].segments = localSegments;
                        slots[pageIndex].dirty = true;
                        anyRecognized = true;
                        if (options.onCheckpoint || options.onPageRecognized) {
                            currentDocument = materializeIncrementalPdf(document, binary, slots);
                            newSegmentIds = (currentDocument.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>).pages[pageIndex].segmentIndexes;
                            options.onCheckpoint?.(currentDocument);
                        }
                    }
                }
                completed += 1;
                options.onPageRecognized?.({
                    pageNumber: page.pageNumber,
                    document: currentDocument,
                    newSegmentIds,
                    completedPages: completed,
                    totalPages,
                });
                options.onProgress?.({completed, total: totalPages});
            } catch (error) {
                options.signal?.throwIfAborted();
                if (!options.continueOnError) throw error;
                completed += 1;
                options.onPageRecognized?.({
                    pageNumber: page.pageNumber,
                    document: currentDocument,
                    newSegmentIds: [],
                    completedPages: completed,
                    totalPages,
                    failedPageError: error instanceof Error ? error.message : String(error),
                });
                options.onProgress?.({completed, total: totalPages});
            }
        }
    } finally {
        layoutPool.dispose();
    }

    options.signal?.throwIfAborted();
    if (anyRecognized && !options.onCheckpoint && !options.onPageRecognized) {
        currentDocument = materializeIncrementalPdf(document, binary, slots);
    }
    return currentDocument;
}
