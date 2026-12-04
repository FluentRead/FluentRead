/**
 * @file src/features/document-translation/core/pdfErrors.ts
 * 文件职责：定义 PDF 解析与下载校验的结构化错误类型、错误归类规则及符合 ISO 32000-1 的 `%PDF-` 文件头定位算法。
 * 主要内容：导出 PdfParseError（区分加密缺密、密码错误、损坏文件、资源不可用与签名无效）、classifyPdfLoadError 异常分类器，以及在前 1024 字节内扫描 `%PDF-` 偏移的 findPdfHeaderOffset。
 * 模块边界：无浏览器或 PDF.js 运行时依赖的纯错误与字节头校验模块，供 pdfParse、pdfSource 及上层导入工作流复用。
 */

export type PdfParseErrorCode =
    | 'PASSWORD_REQUIRED'
    | 'INVALID_PASSWORD'
    | 'CORRUPT_PDF'
    | 'ASSET_UNAVAILABLE'
    | 'INVALID_SIGNATURE';

const PDF_SIGNATURE_BYTES = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-

export class PdfParseError extends Error {
    readonly code: PdfParseErrorCode;

    constructor(code: PdfParseErrorCode, message: string, cause?: unknown) {
        super(message, cause === undefined ? undefined : {cause});
        this.name = 'PdfParseError';
        this.code = code;
    }
}

/** 按 ISO 32000-1 在前 maxOffset 字节（默认 1024）内查找 `%PDF-` 签名偏移，兼容 UTF-8 BOM、前导空白与 PJL 头。 */
export function findPdfHeaderOffset(bytes: Uint8Array, maxOffset = 1024): number {
    const limit = Math.min(bytes.length, Math.max(0, maxOffset));
    const lastStart = limit - PDF_SIGNATURE_BYTES.length;
    for (let offset = 0; offset <= lastStart; offset += 1) {
        if (bytes[offset] === PDF_SIGNATURE_BYTES[0]
            && bytes[offset + 1] === PDF_SIGNATURE_BYTES[1]
            && bytes[offset + 2] === PDF_SIGNATURE_BYTES[2]
            && bytes[offset + 3] === PDF_SIGNATURE_BYTES[3]
            && bytes[offset + 4] === PDF_SIGNATURE_BYTES[4]) {
            return offset;
        }
    }
    return -1;
}

/** 将 PDF.js 或二进制资源加载异常归类为可操作的结构化 PdfParseError，保留原始 cause。 */
export function classifyPdfLoadError(error: unknown): PdfParseError {
    if (error instanceof PdfParseError) return error;
    const record = error && typeof error === 'object' ? error as {name?: unknown; code?: unknown; message?: unknown} : undefined;
    const name = typeof record?.name === 'string' ? record.name : '';
    const message = typeof record?.message === 'string' ? record.message : String(error);
    const code = typeof record?.code === 'number' ? record.code : undefined;

    if (name === 'PasswordException' || /password/iu.test(message)) {
        if (code === 2 || /incorrect\s+password/iu.test(message)) {
            return new PdfParseError('INVALID_PASSWORD', 'PDF 密码不正确，请检查后重试', error);
        }
        return new PdfParseError('PASSWORD_REQUIRED', '该 PDF 受密码保护，需要提供打开密码后才能解析', error);
    }
    if (/Local PDF\.js asset unavailable|Unsupported PDF\.js binary asset|optional_assets|cmaps|standard_fonts|wasmUrl/iu.test(message)) {
        return new PdfParseError('ASSET_UNAVAILABLE', `PDF 字体或字形映射资源加载失败：${message}`, error);
    }
    if (name === 'InvalidPDFException' || name === 'MissingPDFException' || name === 'FormatError'
        || /Invalid PDF|corrupt|XRef|startxref/iu.test(message)) {
        return new PdfParseError('CORRUPT_PDF', `PDF 解析失败：文件结构无效或已损坏（${message}）`, error);
    }
    return new PdfParseError('CORRUPT_PDF', `PDF 解析失败：${String(error)}`, error);
}
