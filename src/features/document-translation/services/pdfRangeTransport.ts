/**
 * @file src/features/document-translation/services/pdfRangeTransport.ts
 * 文件职责：为 PDF.js 提供基于内存 Uint8Array 的按需分块范围传输器，避免解析和预览大体积 PDF 时把整份原始字节再次克隆进 Worker 堆。
 * 主要内容：封装 createUint8ArrayRangeTransport 与 createPdfDocumentSource，按 64 KiB 分块返回独立切片（防止传输底层主缓冲导致原字节被 detach），并在测试桩未提供 PDFDataRangeTransport 时安全回退为 data 副本。
 * 模块边界：仅负责构造 PDF.js getDocument 的数据来源参数，不加载 PDF.js 模块、不缓存文档实例，也不接触 DOM 或网络。
 */

export const PDF_RANGE_CHUNK_SIZE = 65_536;

export interface PdfDataRangeTransportInstance {
    length: number;
    onDataRange(begin: number, chunk: Uint8Array | null): void;
    requestDataRange(begin: number, end: number): void;
    abort(): void;
}

export type PdfDataRangeTransportConstructor = new (
    length: number,
    initialData: Uint8Array | null,
    progressiveDone?: boolean,
) => PdfDataRangeTransportInstance;

export interface PdfRangeTransportApi {
    PDFDataRangeTransport?: PdfDataRangeTransportConstructor;
}

export type PdfDocumentSourceParams =
    | {
        range: PdfDataRangeTransportInstance;
        length: number;
        rangeChunkSize: number;
        disableAutoFetch: true;
        disableStream: true;
    }
    | {
        data: Uint8Array;
    };

/** 为内存字节创建基于 PDFDataRangeTransport 的按需分块传输器；每块切片独立分配，避免转移整份原始 ArrayBuffer。 */
export function createUint8ArrayRangeTransport(
    BaseTransport: PdfDataRangeTransportConstructor,
    bytes: Uint8Array,
): PdfDataRangeTransportInstance {
    class Uint8ArrayRangeTransport extends BaseTransport {
        private aborted = false;

        constructor() {
            super(bytes.byteLength, null);
        }

        override requestDataRange(begin: number, end: number): void {
            if (this.aborted) return;
            const start = Math.max(0, Math.min(begin, bytes.byteLength));
            const finish = Math.max(start, Math.min(end, bytes.byteLength));
            this.onDataRange(begin, bytes.slice(start, finish));
        }

        override abort(): void {
            this.aborted = true;
            super.abort();
        }
    }

    return new Uint8ArrayRangeTransport();
}

/** 优先使用按需分块范围传输加载 PDF；测试桩未暴露 PDFDataRangeTransport 或空输入时安全回退为 data 副本。 */
export function createPdfDocumentSource(
    pdfJs: PdfRangeTransportApi,
    bytes: Uint8Array,
    chunkSize = PDF_RANGE_CHUNK_SIZE,
): PdfDocumentSourceParams {
    const transportCtor = Object.prototype.hasOwnProperty.call(pdfJs, 'PDFDataRangeTransport')
        ? pdfJs.PDFDataRangeTransport
        : undefined;
    if (typeof transportCtor === 'function' && bytes.byteLength > 0) {
        return {
            range: createUint8ArrayRangeTransport(transportCtor, bytes),
            length: bytes.byteLength,
            rangeChunkSize: chunkSize,
            disableAutoFetch: true,
            disableStream: true,
        };
    }
    return {data: bytes.slice()};
}
