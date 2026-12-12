/**
 * @file src/features/document-translation/services/pdfLayout.worker.ts
 * 文件职责：作为 PDF 纯计算 Worker 池的子线程入口，在隔离线程中执行页面版面聚类与内容流剥离。
 * 主要内容：监听主线程派发的 layout/strip 请求并直接调用纯算法核心，将 strip 产出字节以零拷贝 Transferable 移交回主线程。
 * 模块边界：不加载 PDF.js、不访问 DOM 或网络，仅处理可序列化计算载荷且不反向依赖 Worker 池调度器。
 */
import {analyzePdfPageLayout} from '../core/pdfLayoutAnalysis';
import {stripPdfContentText} from '../core/pdfContentStrip';
import type {PdfComputeWorkerRequest, PdfComputeWorkerResponse} from './pdfLayoutWorkerPool';

export function startPdfLayoutWorker(): void {
    const scope = self as unknown as {
        onmessage: ((event: MessageEvent<PdfComputeWorkerRequest>) => void) | null;
        postMessage(message: PdfComputeWorkerResponse, transfer?: Transferable[]): void;
    };
    scope.onmessage = (event: MessageEvent<PdfComputeWorkerRequest>) => {
        const request = event.data;
        let response: PdfComputeWorkerResponse;
        try {
            const result = request.kind === 'layout'
                ? analyzePdfPageLayout(request.payload)
                : stripPdfContentText(request.payload.bytes, request.payload.options);
            response = {id: request.id, ok: true, result};
        } catch (error) {
            response = {id: request.id, ok: false, error: error instanceof Error ? error.message : String(error)};
        }
        const transfer: Transferable[] = [];
        if (response.ok && 'bytes' in response.result && response.result.bytes instanceof Uint8Array) {
            const bytes = response.result.bytes;
            if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
                transfer.push(bytes.buffer);
            }
        }
        scope.postMessage(response, transfer);
    };
}
