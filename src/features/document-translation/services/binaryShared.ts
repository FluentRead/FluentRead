/**
 * @file src/features/document-translation/services/binaryShared.ts
 * 文件职责：提供 PDF、EPUB、DOCX、PPTX、XLSX 及旧版 Office 二进制文档解析与导出共用的协议类型、文件大小与分层归档安全校验、流式解压读取、零拷贝字节视图、UTF-8 长度估算、时间片协作让出及 XML/ZIP 路径工具函数。
 * 主要内容：定义二进制文档导入与 PDF 光栅/阅读导出接口；实现可取消的异步读取包装、区分文本与媒体的分层防炸弹压缩项及压缩比检查、OLE2 流上限常量、O(N) 零分配 utf8ByteLength、16ms 时间片让出器 createTimeSlicer、XML 实体编解码与属性解析、ZIP 相对路径规范化及中位数计算。
 * 模块边界：仅提供二进制文档服务层共用的基础契约与纯工具函数，不加载 PDF.js/pdf-lib，也不承担具体文档格式的解析或导出编排。
 */
import type JSZip from 'jszip';
import type {PdfReadingPlan, PdfReadingPresentation} from '../core/pdfReadingPlan';
import type {PdfReadingOutputPage, PdfTextMeasure} from '../core/pdfTextLayout';
import type {PdfTranslatedFigureImage} from '../core/pdfFigureImages';
import {
    getDocumentMaxBytes,
    type DocumentFormat,
    type PdfDocumentBlock,
    type PdfDocumentPage,
    type PdfOcrRegionCandidate,
    type PdfPageClassification,
} from '@/src/features/document-translation/core/document';

export type {PdfOcrRegionCandidate, PdfPageClassification};

/** PDF 导出质量与体积预设：compact 偏小体积、balanced 均衡、high-fidelity 优先清晰度。 */
export type PdfExportQualityPreset = 'compact' | 'balanced' | 'high-fidelity';

const BINARY_DOCUMENT_FORMATS = new Set<string>(['pdf', 'epub', 'docx', 'pptx', 'xlsx', 'doc', 'ppt', 'xls']);
export const ARCHIVE_ENTRY_LIMIT = 12_000;
export const ARCHIVE_TEXT_ENTRY_BYTES_LIMIT = 64 * 1024 * 1024;
export const ARCHIVE_ENTRY_BYTES_LIMIT = ARCHIVE_TEXT_ENTRY_BYTES_LIMIT;
export const ARCHIVE_MEDIA_ENTRY_BYTES_LIMIT = 250 * 1024 * 1024;
export const ARCHIVE_TOTAL_BYTES_LIMIT = 640 * 1024 * 1024;
export const ARCHIVE_RATIO_CHECK_MIN_BYTES = 64 * 1024 * 1024;
export const ARCHIVE_STREAM_RATIO_CHECK_MIN_BYTES = 16 * 1024 * 1024;
export const ARCHIVE_MAX_COMPRESSION_RATIO = 100;
export const CFB_MAX_STREAM_BYTES = 128 * 1024 * 1024;
export const CFB_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

const ARCHIVE_MEDIA_ENTRY_PATTERN = /\.(?:png|jpe?g|gif|webp|avif|bmp|tiff?|ico|emf|wmf|svgz|mp4|m4v|mov|avi|wmv|webm|mkv|mp3|m4a|wav|ogg|flac|aac|ttf|otf|woff2?|pdf|bin|ole|zip)$/iu;
const ARCHIVE_MEDIA_DIR_PATTERN = /(?:^|\/)(?:media|embeddings|images|audio|video|fonts)\//iu;

export function isArchiveMediaEntry(path: string): boolean {
    return ARCHIVE_MEDIA_ENTRY_PATTERN.test(path) || ARCHIVE_MEDIA_DIR_PATTERN.test(path);
}

export interface PdfTextItem {
    str: string;
    dir: string;
    transform: Array<unknown>;
    width: number;
    height: number;
    fontName: string;
    hasEOL: boolean;
}

export interface PdfTextStyle {
    ascent?: number;
    descent?: number;
    fontFamily?: string;
    vertical?: boolean;
    glyphBounds?: ReadonlyMap<string, readonly [number, number]>;
}

export interface PdfTextAtom {
    text: string;
    x: number;
    y: number;
    width: number;
    height: number;
    fontFamily: string;
    baseline?: number;
    fontSize?: number;
    layoutFontSize?: number;
    dir?: 'ltr' | 'rtl' | 'ttb';
    rotationDeg?: 0 | 90 | 180 | 270;
}

export interface PdfTextLine {
    text: string;
    x: number;
    y: number;
    width: number;
    height: number;
    fontFamily: string;
}

export interface DocumentFileLike {
    name: string;
    size?: number;
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ParseDocumentFileOptions {
    signal?: AbortSignal;
    onPdfProgress?: (progress: {completed: number; total: number}) => void;
    /** 可选原始字节回调：文本文件解码时复用已读缓冲，避免导入工作流二次读取 File.arrayBuffer()。 */
    onSourceBytes?: (bytes: Uint8Array) => void;
    /** 加密 PDF 的可选密码或按需获取回调；返回空值时触发 PASSWORD_REQUIRED。 */
    password?: string | ((reason: 'need-password' | 'incorrect-password') => Promise<string | undefined> | string | undefined);
}

export interface DocumentDownload {
    data: string | Uint8Array;
    fileName: string;
    mimeType: string;
}

export interface PdfRasterPageInput {
    pageNumber: number;
    rotation?: PdfDocumentPage['rotation'];
    width: number;
    height: number;
    sourceBytes: Uint8Array;
    blocks: PdfDocumentBlock[];
    preservedRegions?: PdfDocumentPage['preservedRegions'];
    layoutBoundaries?: PdfDocumentPage['layoutBoundaries'];
    translations: readonly string[];
    /** 已翻译的 PDF 内嵌光栅插图映射（键为 `${pageNumber}:${regionId}`），用于原位替换译文页与重排图区。 */
    pdfFigureImages?: Readonly<Record<string, PdfTranslatedFigureImage>>;
    signal?: AbortSignal;
    /** 下载优先直接嵌入 JPEG；预览和自定义渲染器仍可使用 PNG。 */
    imageFormat?: 'png' | 'jpeg';
}

export interface PdfOverflowNote {
    segmentIndex: number;
    text: string;
    /** 与文本块相同的未旋转内容坐标；服务边界负责换算到导出页。 */
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface PdfRasterPageResult {
    data: Uint8Array;
    format: 'png' | 'jpeg';
    overflowNotes?: PdfOverflowNote[];
    /** 与实际光栅绘制一致的行；存在此字段的端口支持可搜索文字及完整溢出续页。 */
    textItems?: PdfRasterTextItem[];
}

/** 行左上角与实际绘制宽度使用未旋转的 PDF 点；对齐锚点已由光栅端口转换为左边缘。 */
export interface PdfRasterTextItem {
    /** 仅完整单行实际以该基方向测量并绘制时提供；服务仍独立核对完整目标身份。 */
    direction?: 'ltr' | 'rtl';
    segmentIndex: number;
    text: string;
    x: number;
    y: number;
    width: number;
    fontSize: number;
}

export type PdfPageRasterizer = (input: PdfRasterPageInput) => Promise<Uint8Array | PdfRasterPageResult>;

export interface PdfReadingRasterPage {
    bytes: Uint8Array;
    width: number;
    height: number;
    format?: 'png' | 'jpeg';
    textItems?: PdfRasterTextItem[];
    /** 与光栅页一致的重排坐标，供原图区域中的文字投影到可搜索层。 */
    items?: PdfReadingOutputPage['items'];
}

export type PdfReadingRasterizer = (input: PdfRasterPageInput & {plan: PdfReadingPlan; footerLabel?: string}) => AsyncIterable<PdfReadingRasterPage>;

/** 可见文字由 PDF 字体绘制；PNG 只承载公式/图表等需要保留的原图区域。 */
export interface PdfReadingRenderedPage extends PdfReadingOutputPage {regionImage?: Uint8Array}

export type PdfReadingRenderer = (input: PdfRasterPageInput & {plan: PdfReadingPlan; measureText: PdfTextMeasure}) => AsyncIterable<PdfReadingRenderedPage>;

export interface PdfBlockColorSample {
    background: readonly [number, number, number];
    foreground: readonly [number, number, number];
}

export type PdfBlockColorSampler = (
    input: Pick<PdfRasterPageInput, 'pageNumber' | 'rotation' | 'width' | 'height' | 'sourceBytes' | 'signal'>
        & {blocks: readonly {x: number; y: number; width: number; height: number}[]},
) => Promise<PdfBlockColorSample[]>;

export interface PdfExportProgress {
    phase: 'rendering' | 'saving';
    completedPages: number;
    totalPages: number;
}

export interface CreateDocumentDownloadOptions {
    pdfPageRasterizer?: PdfPageRasterizer;
    pdfReadingRasterizer?: PdfReadingRasterizer;
    pdfReadingRenderer?: PdfReadingRenderer;
    pdfFontLoader?: (signal?: AbortSignal) => Promise<Uint8Array>;
    pdfPresentation?: PdfReadingPresentation;
    /** 优先使用原生矢量 PDF 排版与矢量图表裁切，缺字、离线或复杂内容流时自动按页回退光栅。 */
    pdfVectorLayout?: boolean;
    /** 扫描版等需要像素取色的页面使用的轻量低分辨率取色端口。 */
    pdfBlockColorSampler?: PdfBlockColorSampler;
    /** 已翻译的 PDF 内嵌光栅插图映射（键为 `${pageNumber}:${regionId}`），导出时原位嵌入译文页并补充检索文字层。 */
    pdfFigureImages?: Readonly<Record<string, PdfTranslatedFigureImage>>;
    /** 导出清晰度与体积权衡预设；未提供时保持默认均衡策略。 */
    pdfQualityPreset?: PdfExportQualityPreset;
    /** 可选导出页码范围（1 基闭区间），用于按需导出部分页面。 */
    pdfPageRange?: {start: number; end: number};
    /** 导出译文 PDF 时是否合并用户的原生高亮/下划线批注。 */
    pdfIncludeAnnotations?: boolean;
    signal?: AbortSignal;
    onPdfProgress?: (progress: PdfExportProgress) => void;
    onArchiveProgress?: (percent: number) => void;
}

export type DocumentExportOptions = CreateDocumentDownloadOptions;

/** 停止等待；File/JSZip 底层读取仍可能完成，PDF 迟到页由调用方释放。 */
export function awaitDocumentRead<T>(promise: Promise<T>, signal?: AbortSignal, releaseLateValue?: (value: T) => void): Promise<T> {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, {once: true});
        if (signal.aborted) abort();
        promise.then(value => {
            try {
                if (signal.aborted) releaseLateValue?.(value);
                resolve(value);
            } catch (error) {reject(error);}
        }, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

export function assertDocumentSize(size: number, fileName: string): void {
    const limit = getDocumentMaxBytes(fileName);
    if (!Number.isFinite(size) || size < 0 || size > limit) {
        throw new Error(`文件大小超过 ${Math.round(limit / 1024 / 1024)} MB，或文件大小无效，请先拆分文件后再翻译`);
    }
}

export const yieldDocumentTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function yieldCooperativeTask(): Promise<void> {
    const schedulerYield = (globalThis as {scheduler?: {yield?: () => Promise<void>}}).scheduler?.yield;
    return typeof schedulerYield === 'function' ? schedulerYield() : yieldDocumentTask();
}

/** 按时间片协作让出主线程：达到预算才让出，兼顾进度/取消响应与避免嵌套 setTimeout(0) 的 4ms 钳位空转。 */
export function createTimeSlicer(budgetMs = 16): () => Promise<void> {
    let lastYieldAt = performance.now();
    return async () => {
        if (performance.now() - lastYieldAt < budgetMs) return;
        await yieldCooperativeTask();
        lastYieldAt = performance.now();
    };
}

/** O(N) 计算字符串的 UTF-8 字节数，不分配临时 Uint8Array 编码副本。 */
export function utf8ByteLength(value: string): number {
    let bytes = 0;
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code <= 0x7f) {
            bytes += 1;
        } else if (code <= 0x7ff) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
            const next = value.charCodeAt(index + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                index += 1;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

export function toUint8Array(value: ArrayBuffer | Uint8Array): Uint8Array {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    return new Uint8Array(value.slice(0));
}

/** 接管已独占的二进制缓冲区视图，避免为刚读取的 File.arrayBuffer() 额外复制一份完整字节。 */
export function takeUint8Array(value: ArrayBuffer | Uint8Array): Uint8Array {
    return value instanceof Uint8Array ? value : new Uint8Array(value);
}

/** 在解压流上核对实际字节，避免伪造的中央目录大小绕过限制后先分配整份内容。 */
export function readArchiveText(entry: JSZip.JSZipObject, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        // JSZip 3.10.1 的 file.internalStream 是公开接口，随包声明尚未包含它。
        const stream = (entry as JSZip.JSZipObject & {
            internalStream(type: 'uint8array'): JSZip.JSZipStreamHelper<Uint8Array>;
        }).internalStream('uint8array');
        const compressedSize = Number((entry as JSZip.JSZipObject & {_data?: {compressedSize?: number}})._data?.compressedSize ?? 0);
        const decoder = new TextDecoder('utf-8', {ignoreBOM: true});
        let chunks: string[] = [];
        let size = 0;
        let finished = false;
        const cleanup = () => {
            chunks = [];
            signal?.removeEventListener('abort', abort);
        };
        const fail = (error: unknown) => {
            if (finished) return;
            finished = true;
            stream.pause();
            cleanup();
            reject(error);
        };
        const abort = () => fail(signal!.reason);
        stream.on('data', chunk => {
            if (finished) return;
            size += chunk.byteLength;
            const exceedsCompressionRatio = compressedSize > 0
                && size > ARCHIVE_STREAM_RATIO_CHECK_MIN_BYTES
                && size / compressedSize > ARCHIVE_MAX_COMPRESSION_RATIO;
            if (size > ARCHIVE_TEXT_ENTRY_BYTES_LIMIT || exceedsCompressionRatio) {
                fail(new Error('压缩项实际解压内容过大，已停止解析'));
                return;
            }
            chunks.push(decoder.decode(chunk, {stream: true}));
        });
        stream.on('error', fail);
        stream.on('end', () => {
            if (finished) return;
            finished = true;
            const result = chunks.join('') + decoder.decode();
            cleanup();
            resolve(result);
        });
        signal?.addEventListener('abort', abort, {once: true});
        stream.resume();
    });
}

export function assertArchiveSafety(
    zip: JSZip,
    label: 'ePub' | 'DOCX' | 'PPTX' | 'XLSX',
    compressedBytes?: number,
): void {
    const entries = Object.entries(zip.files);
    if (entries.length > ARCHIVE_ENTRY_LIMIT) {
        throw new Error(`${label} 文件包含过多压缩项，已停止解析`);
    }
    let totalBytes = 0;
    entries.forEach(([path, entry]) => {
        const size = Number((entry as typeof entry & {_data?: {uncompressedSize?: number}})._data?.uncompressedSize ?? 0);
        if (!Number.isSafeInteger(size) || size < 0) throw new Error(`${label} 文件中的内容项大小无效，已停止解析`);
        const entryLimit = isArchiveMediaEntry(path) ? ARCHIVE_MEDIA_ENTRY_BYTES_LIMIT : ARCHIVE_TEXT_ENTRY_BYTES_LIMIT;
        if (size > entryLimit) {
            throw new Error(`${label} 文件中的单个内容项过大，已停止解析`);
        }
        totalBytes += size;
    });
    if (totalBytes > ARCHIVE_TOTAL_BYTES_LIMIT) {
        throw new Error(`${label} 文件解压后内容过大，已停止解析`);
    }
    if (
        compressedBytes !== undefined
        && compressedBytes > 0
        && totalBytes > ARCHIVE_RATIO_CHECK_MIN_BYTES
        && totalBytes / compressedBytes > ARCHIVE_MAX_COMPRESSION_RATIO
    ) {
        throw new Error(`${label} 文件压缩比异常过高，已停止解析`);
    }
}

export function isBinaryDocumentFormat(format: DocumentFormat): boolean {
    return BINARY_DOCUMENT_FORMATS.has(format);
}

const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
    quot: '"',
    apos: "'",
    lt: '<',
    gt: '>',
    amp: '&',
};

export function xmlDecode(value: string): string {
    return value.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|(quot|apos|lt|gt|amp));/giu, (match, hex?: string, decimal?: string, named?: string) => {
        if (named) return XML_NAMED_ENTITIES[named.toLowerCase()]!;
        const codePoint = Number.parseInt((hex || decimal)!, hex ? 16 : 10);
        return codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    });
}

export function xmlEscape(value: string): string {
    return value
        .replace(/&/gu, '&amp;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
        .replace(/"/gu, '&quot;')
        .replace(/'/gu, '&apos;');
}

export function parseXmlAttributes(source: string): Record<string, string> {
    const attributes: Record<string, string> = {};
    const pattern = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
    let match = pattern.exec(source);
    while (match) {
        attributes[match[1]] = xmlDecode(match[2] ?? match[3]!);
        match = pattern.exec(source);
    }
    return attributes;
}

export function normalizeZipPath(value: string): string {
    const result: string[] = [];
    value.replace(/\\/gu, '/').split('/').forEach((part) => {
        if (!part || part === '.') return;
        if (part === '..') result.pop();
        else result.push(part);
    });
    return result.join('/');
}

export function resolveZipPath(baseFile: string, href: string): string {
    const cleanHref = href.split(/[?#]/u)[0];
    const baseDirectory = baseFile.includes('/') ? baseFile.slice(0, baseFile.lastIndexOf('/') + 1) : '';
    const normalized = normalizeZipPath(`${baseDirectory}${cleanHref}`);
    try {
        return decodeURIComponent(normalized);
    } catch {
        return normalized;
    }
}

export function median(values: number[]): number {
    if (values.length === 0) return 1;
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}
