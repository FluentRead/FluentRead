/**
 * @file src/features/document-translation/services/pdfLayout.worker.ts
 * 文件职责：作为 PDF 纯计算 Worker 池的子线程入口，在隔离线程中执行页面版面聚类与内容流剥离。
 * 主要内容：监听主线程派发的 layout/strip 请求并直接调用纯算法核心，将 strip 产出字节以零拷贝 Transferable 移交回主线程。
 * 模块边界：不加载 PDF.js、不访问 DOM 或网络，仅处理可序列化计算载荷且不反向依赖 Worker 池调度器。
 */
import {analyzePdfPageLayout} from '../core/pdfLayoutAnalysis';
import {stripPdfContentStreamBatch, stripPdfContentText} from '../core/pdfContentStrip';
import {extractVerticalFigureLabels} from '../core/pdfFigureText';
import {classifyPdfPage} from '../core/pdfPageClassifier';
import {detectPdfScanGraphicsSync} from '../core/pdfScanGraphics';
import type {PdfComputeTaskResult, PdfComputeWorkerRequest, PdfComputeWorkerResponse, PdfPagePipelineWorkerInput} from './pdfLayoutWorkerPool';

const DEFAULT_MAX_LAYOUT_BOUNDARIES = 2048;

function executePagePipeline(input: PdfPagePipelineWorkerInput): PdfComputeTaskResult {
    const {blocks: horizontalBlocks, preservedRegions} = analyzePdfPageLayout({
        atoms: input.atoms,
        graphics: input.graphics,
        width: input.width,
        height: input.height,
    });
    const verticalFigureBlocks = input.verticalText
        ? extractVerticalFigureLabels(
            input.verticalText.items,
            input.verticalText.styles,
            {width: input.width, height: input.height, transform: input.verticalText.transform},
            preservedRegions.filter(region => region.kind === 'figure'),
            input.graphics,
            input.verticalText.bodyBlocks ?? horizontalBlocks,
        )
        : [];
    const blocks = verticalFigureBlocks.length
        ? [
            ...horizontalBlocks,
            ...verticalFigureBlocks.map((block, offset) => ({...block, readingOrder: horizontalBlocks.length + offset})),
        ]
        : horizontalBlocks;
    const classification = classifyPdfPage({
        atoms: input.rawAtoms,
        blocks,
        graphics: input.graphics,
        width: input.width,
        height: input.height,
    });
    const boundaryCap = input.maxLayoutBoundaries ?? DEFAULT_MAX_LAYOUT_BOUNDARIES;
    const layoutBoundaries = input.graphics
        .filter(shape => shape.kind === 'path' && (shape.width >= 12 && shape.height <= 5 || shape.height >= 12 && shape.width <= 5))
        .slice(0, boundaryCap);
    return {blocks, preservedRegions, layoutBoundaries, classification};
}

function collectTransferables(response: PdfComputeWorkerResponse): Transferable[] {
    if (!response.ok) return [];
    const seen = new Set<ArrayBuffer>();
    const addFullBuffer = (bytes: Uint8Array) => {
        if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
            seen.add(bytes.buffer);
        }
    };
    const result = response.result;
    if ('bytes' in result && result.bytes instanceof Uint8Array) {
        addFullBuffer(result.bytes);
    } else if ('results' in result && Array.isArray(result.results)) {
        for (const item of result.results) addFullBuffer(item.contentBytes);
    }
    return [...seen];
}

export function startPdfLayoutWorker(): void {
    const scope = self as unknown as {
        onmessage: ((event: MessageEvent<PdfComputeWorkerRequest>) => void) | null;
        postMessage(message: PdfComputeWorkerResponse, transfer?: Transferable[]): void;
    };
    scope.onmessage = (event: MessageEvent<PdfComputeWorkerRequest>) => {
        const request = event.data;
        let response: PdfComputeWorkerResponse;
        try {
            let result: PdfComputeTaskResult;
            if (request.kind === 'layout') {
                result = analyzePdfPageLayout(request.payload);
            } else if (request.kind === 'strip') {
                result = stripPdfContentText(request.payload.bytes, request.payload.options);
            } else if (request.kind === 'stripBatch') {
                result = stripPdfContentStreamBatch(request.payload.bytes, request.payload.regions, request.payload.options);
            } else if (request.kind === 'pagePipeline') {
                result = executePagePipeline(request.payload);
            } else {
                result = detectPdfScanGraphicsSync(request.payload.pixels, request.payload.pointsPerPixel);
            }
            response = {id: request.id, ok: true, result};
        } catch (error) {
            response = {id: request.id, ok: false, error: error instanceof Error ? error.message : String(error)};
        }
        scope.postMessage(response, collectTransferables(response));
    };
}
