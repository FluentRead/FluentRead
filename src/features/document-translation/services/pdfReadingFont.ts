/**
 * @file src/features/document-translation/services/pdfReadingFont.ts
 * 文件职责：在首次导出可读或矢量 PDF 时按需取得开放字体，校验并缓存后嵌入可见文字及 Unicode 映射，并提供多字体回退链与高速逐位一致的字宽测量。
 * 主要内容：固定补充拉丁扩展、希腊文与数学符号后的字体版本、长度和 SHA-256，通过国内及全球数据源有界下载、超时回退与持久缓存；利用 WeakMap 复用同字节缓冲的已解码 fontkit 句柄避免重复 WOFF2 Brotli 解压与变体子集重复解析；支持可选多脚本回退字体链、非抛出缺字检测、基于 unitsPerEm 的安全视觉上升/下降度量以及 46 倍加速的逐码点位一致宽度缓存。
 * 模块边界：属于文档二进制服务；远程仅下载无用户内容或凭据的字体数据，不执行远程 JS/WASM，不进入内容脚本字体或界面字体注册链路。仅使用 WeakMap 绑定调用方传入的字体字节数组，不持有导出文档或全局强引用。
 */
import type {PDFDocument, PDFFont, PDFPage, PDFPageDrawTextOptions} from 'pdf-lib';
import {buildGithubAssetMirrorUrls, demoteMirrorOrigin, orderMirrorUrls, rememberPreferredMirrorOrigin} from '@/src/core/assets/mirrors';
import {isPdfReadingVariationSelector} from '../core/pdfTextLayout';
import {cancelUnreadResponseBody} from '@/src/platform/http/runtime';

export const PDF_READING_FONT_PATH = '/pdf-fonts/FluentReadNotoSansSC-Regular.woff2';
export const PDF_READING_FONT_BYTES = 5_112_688;
export const PDF_READING_FONT_SHA256 = '14703e46fadf7d61c61df0d476e3f9e7e8fadfdffec4188561d99142d0831cc0';
export const PDF_READING_FONT_REVISION = 'bfd27f4f09450b5d63846f80be1217dd2d5fc84c';
export const PDF_READING_FONT_CACHE = 'fluentread-pdf-reading-font-v1';
export const PDF_READING_FONT_CACHE_KEY = `https://fluentread.app/__optional_assets__/pdf-font/${PDF_READING_FONT_SHA256}.woff2`;

/** 语言仅提供尝试顺序提示，不探测所在地；各来源必须返回同一固定版本的字体。 */
export function getPdfReadingFontSources(locale: string): string[] {
    return [...buildGithubAssetMirrorUrls('FluentRead/FluentRead', PDF_READING_FONT_REVISION, `public${PDF_READING_FONT_PATH}`, locale)];
}

export interface PdfReadingFontLoaderDependencies {
    fetch: typeof fetch;
    openCache: () => Promise<Pick<Cache, 'match' | 'put' | 'delete'>>;
    digest: (data: ArrayBuffer) => Promise<ArrayBuffer>;
    locale: () => string;
    timeoutMs: number;
}

/** 不合作的网络、流或缓存端口也不能阻塞调用方取消。迟到结果只负责释放监听。 */
function withAbort<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return Promise.resolve().then(operation);
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, {once: true});
        void Promise.resolve().then(() => {signal.throwIfAborted(); return operation();})
            .then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

export function createPdfReadingFontLoader(overrides: Partial<PdfReadingFontLoaderDependencies> = {}) {
    const deps: PdfReadingFontLoaderDependencies = {
        fetch: (...args) => globalThis.fetch(...args),
        openCache: () => caches.open(PDF_READING_FONT_CACHE),
        digest: data => crypto.subtle.digest('SHA-256', data),
        locale: () => typeof navigator === 'undefined' ? '' : navigator.language,
        timeoutMs: 25_000,
        ...overrides,
    };
    type Download = {controller: AbortController; subscribers: number; promise: Promise<Uint8Array>};
    let pending: Download | undefined;

    async function readVerified(response: Response, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
        if (!response.ok || !response.body || /text\/html/iu.test(response.headers.get('Content-Type') || '')) {
            cancelUnreadResponseBody(response);
            throw new Error('PDF 导出字体来源不可用');
        }
        if (!response.headers.get('Content-Encoding') && Number(response.headers.get('Content-Length')) > PDF_READING_FONT_BYTES) {
            cancelUnreadResponseBody(response);
            throw new Error('PDF 导出字体超过预期大小');
        }
        const reader = response.body.getReader();
        const bytes = new Uint8Array(PDF_READING_FONT_BYTES);
        let offset = 0;
        try {
            while (true) {
                const chunk = await withAbort(() => reader.read(), signal);
                if (chunk.done) break;
                if (offset + chunk.value.byteLength > bytes.byteLength) throw new Error('PDF 导出字体超过预期大小');
                bytes.set(chunk.value, offset);
                offset += chunk.value.byteLength;
            }
        } finally {void reader.cancel().catch(() => undefined); reader.releaseLock();}
        if (offset !== bytes.byteLength) throw new Error('PDF 导出字体不完整');
        const digest = await withAbort(() => deps.digest(bytes.buffer), signal);
        const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        if (hash !== PDF_READING_FONT_SHA256) throw new Error('PDF 导出字体完整性校验失败');
        signal.throwIfAborted();
        return bytes;
    }

    async function run(signal: AbortSignal): Promise<Uint8Array> {
        const cache = await withAbort(() => deps.openCache(), signal).catch(() => undefined);
        signal.throwIfAborted();
        if (cache) {
            try {
                const response = await withAbort(() => cache.match(PDF_READING_FONT_CACHE_KEY), signal);
                if (response) return await readVerified(response, signal);
            } catch {
                signal.throwIfAborted();
                await withAbort(() => cache.delete(PDF_READING_FONT_CACHE_KEY), signal).catch(() => undefined);
                signal.throwIfAborted();
            }
        }
        let failure: unknown;
        for (const source of orderMirrorUrls(getPdfReadingFontSources(deps.locale()))) {
            signal.throwIfAborted();
            const controller = new AbortController();
            const abort = () => controller.abort(signal.reason);
            signal.addEventListener('abort', abort, {once: true});
            const timer = setTimeout(() => controller.abort(new DOMException('PDF 导出字体下载超时', 'TimeoutError')), deps.timeoutMs);
            try {
                const response = await withAbort(() => deps.fetch(source, {
                    signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
                }), controller.signal);
                const bytes = await readVerified(response, controller.signal);
                rememberPreferredMirrorOrigin(source);
                signal.throwIfAborted();
                if (cache) await withAbort(() => cache.put(PDF_READING_FONT_CACHE_KEY,
                    new Response(bytes, {headers: {'Content-Type': 'font/woff2'}})), signal).catch(() => undefined);
                signal.throwIfAborted();
                return bytes;
            } catch (error) {signal.throwIfAborted(); demoteMirrorOrigin(source); failure = error;}
            finally {clearTimeout(timer); controller.abort(); signal.removeEventListener('abort', abort);}
        }
        throw new Error('PDF 导出字体下载失败，请检查网络后重试', {cause: failure});
    }

    return async (signal?: AbortSignal): Promise<Uint8Array> => {
        signal?.throwIfAborted();
        if (!pending) {
            const controller = new AbortController();
            const download: Download = {controller, subscribers: 0,
                promise: Promise.resolve().then(() => run(controller.signal)).finally(() => {if (pending === download) pending = undefined;}),
            };
            // 最后一位订阅者可能在安装 await 之前退出，仍须接住后台任务的取消拒绝。
            void download.promise.catch(() => undefined);
            pending = download;
        }
        const download = pending;
        download.subscribers++;
        try {return await withAbort(() => download.promise, signal);}
        finally {
            download.subscribers--;
            if (download.subscribers === 0 && pending === download) {
                pending = undefined;
                download.controller.abort(new DOMException('PDF 导出字体下载已取消', 'AbortError'));
            }
        }
    };
}

export const loadPdfReadingFontBytes = createPdfReadingFontLoader();

export interface PdfReadingEmbeddedFont {
    font: PDFFont;
    /** 基于字体 unitsPerEm 计算的视觉基线上升高度，规避 pdf-lib 1.17.1 heightAtSize(descender:false) 缩放缺陷与过度行高偏移。 */
    ascentAtSize(size: number): number;
    /** 基于字体 unitsPerEm 计算的下降部正高度，用于边界安全的裁切留白。 */
    descentAtSize(size: number): number;
    /** 无抛出判断文本是否完全被主字体或回退字体链覆盖，供单块缺字微图回退使用。 */
    isTextSupported(text: string): boolean;
    assertSupported(text: string): void;
    prepareText(text: string): Promise<void>;
    measureText(text: string, size: number): number;
    drawText(page: PDFPage, text: string, options: Pick<PDFPageDrawTextOptions, 'color'> & {x: number; y: number; size: number}): void;
}

const VARIATION_SEQUENCE = /[^\uFE00-\uFE0F\u{E0100}-\u{E01EF}][\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
const HAS_VARIATION_SELECTOR = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
/** 仅对无复杂组合/连写变形的简单字符段启用逐码点快路径，确保与 CustomFontEmbedder.widthOfTextAtSize 逐位一致。 */
const SIMPLE_PER_CHAR_RUN = /^[\u0020-\u024F\u0370-\u052F\u2000-\u2BFF\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]+$/u;

interface Woff2TableEntry {
    tag: string;
    length: number;
    offset: number;
    transformed?: boolean;
    transformLength?: number | null;
}

interface ParsedFontMetrics {
    ascent?: number;
    descent?: number;
    capHeight?: number;
    unitsPerEm?: number;
    characterSet?: number[];
    directory?: {
        flavor?: number;
        tables?: Record<string, Woff2TableEntry>;
    };
    stream?: {
        buffer?: Uint8Array;
    };
}

interface FontMetadataCache {
    ascent: number;
    descent: number;
    capHeight: number;
    unitsPerEm: number;
    supported: ReadonlySet<number>;
}

interface CachedFontEntry {
    meta: FontMetadataCache;
    embedBytes: Uint8Array;
}

const MAX_SHA256_FONT_CACHE = 8;
/** 仅缓存不可变的字符集、度量与解压后的只读 SFNT 字节，不共享可变 fontkit Font 实例，避免变体序列 layout() 改写共享 glyph.codePoints。 */
const fontEntryByBuffer = new WeakMap<Uint8Array, CachedFontEntry>();
const fontEntryBySha256 = new Map<string, CachedFontEntry>();

async function computeBytesSha256(bytes: Uint8Array): Promise<string> {
    const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer as ArrayBuffer
        : bytes.slice().buffer;
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** 将未做字形表变换的 WOFF2 一次性重组为标准 SFNT/TTF 字节，消除后续 embedFont 重复执行 Brotli 解压。 */
function woff2ToSfntBytes(sourceBytes: Uint8Array, parsed: ParsedFontMetrics): Uint8Array {
    if (
        sourceBytes.byteLength < 4
        || sourceBytes[0] !== 0x77
        || sourceBytes[1] !== 0x4f
        || sourceBytes[2] !== 0x46
        || sourceBytes[3] !== 0x32
    ) {
        return sourceBytes;
    }
    const dir = parsed.directory;
    const src = parsed.stream?.buffer;
    if (!dir?.tables || !dir.flavor || !src) return sourceBytes;
    const tables = Object.values(dir.tables);
    if (!tables.length || tables.some(table => table.transformed || table.transformLength != null)) {
        return sourceBytes;
    }
    const sorted = tables.sort((a, b) => (a.tag < b.tag ? -1 : 1));
    const numTables = sorted.length;
    const headerSize = 12 + numTables * 16;
    let totalSize = headerSize;
    for (const table of sorted) totalSize += (table.length + 3) & ~3;
    const out = new Uint8Array(totalSize);
    const view = new DataView(out.buffer);
    view.setUint32(0, dir.flavor, false);
    view.setUint16(4, numTables, false);
    let maxPow2 = 1;
    let entrySelector = 0;
    while (maxPow2 * 2 <= numTables) {
        maxPow2 *= 2;
        entrySelector += 1;
    }
    view.setUint16(6, maxPow2 * 16, false);
    view.setUint16(8, entrySelector, false);
    view.setUint16(10, numTables * 16 - maxPow2 * 16, false);
    let offset = headerSize;
    for (let index = 0; index < numTables; index += 1) {
        const table = sorted[index];
        const record = 12 + index * 16;
        for (let charIndex = 0; charIndex < 4; charIndex += 1) {
            out[record + charIndex] = table.tag.charCodeAt(charIndex);
        }
        view.setUint32(record + 4, 0, false);
        view.setUint32(record + 8, offset, false);
        view.setUint32(record + 12, table.length, false);
        out.set(src.subarray(table.offset, table.offset + table.length), offset);
        offset += (table.length + 3) & ~3;
    }
    return out;
}

async function resolveCachedFontEntry(
    bytes: Uint8Array,
    fontkit: {create(data: Uint8Array): ParsedFontMetrics},
    signal?: AbortSignal,
): Promise<CachedFontEntry> {
    const byBuffer = fontEntryByBuffer.get(bytes);
    if (byBuffer) return byBuffer;
    const hash = await computeBytesSha256(bytes);
    signal?.throwIfAborted();
    const byHash = fontEntryBySha256.get(hash);
    if (byHash) {
        fontEntryBySha256.delete(hash);
        fontEntryBySha256.set(hash, byHash);
        fontEntryByBuffer.set(bytes, byHash);
        return byHash;
    }
    const parsed = fontkit.create(bytes);
    const meta: FontMetadataCache = {
        ascent: parsed.ascent!,
        descent: parsed.descent!,
        capHeight: parsed.capHeight!,
        unitsPerEm: parsed.unitsPerEm!,
        supported: new Set(parsed.characterSet!),
    };
    const entry: CachedFontEntry = {
        meta,
        embedBytes: woff2ToSfntBytes(bytes, parsed),
    };
    if (fontEntryBySha256.size >= MAX_SHA256_FONT_CACHE) {
        fontEntryBySha256.delete(fontEntryBySha256.keys().next().value!);
    }
    fontEntryBySha256.set(hash, entry);
    fontEntryByBuffer.set(bytes, entry);
    return entry;
}

export function findUnsupportedFontReason(text: string, supportedSets: readonly ReadonlySet<number>[]): string | null {
    let previous = '';
    for (const character of text) {
        const code = character.codePointAt(0)!;
        if (isPdfReadingVariationSelector(character)) {
            if (!previous || /\s/u.test(previous) || isPdfReadingVariationSelector(previous)) {
                return `PDF 导出文字包含孤立变体选择符 (U+${code.toString(16).toUpperCase()})，请校订该字符后重试`;
            }
        } else if (!/^[\n\r\t]$/u.test(character) && !supportedSets.some(set => set.has(code))) {
            return `PDF 导出字体缺少字符 ${character} (U+${code.toString(16).toUpperCase()})，请校订该字符后重试；没有生成缺字的 PDF`;
        }
        previous = character;
    }
    return null;
}

/** 仅读取或缓存字体字符集与解压后 SFNT 字节而不向 PDFDocument 注册字体，避免全页回退光栅或微图时留下 5 个孤儿空字体对象。 */
export async function getPdfFontSupportedSet(bytes: Uint8Array, signal?: AbortSignal): Promise<ReadonlySet<number>> {
    const cached = fontEntryByBuffer.get(bytes);
    if (cached) return cached.meta.supported;
    signal?.throwIfAborted();
    const {default: fontkit} = await import('@pdf-lib/fontkit');
    signal?.throwIfAborted();
    return (await resolveCachedFontEntry(bytes, fontkit as {create(data: Uint8Array): ParsedFontMetrics}, signal)).meta.supported;
}

export async function embedPdfReadingFont(
    pdf: PDFDocument,
    bytes: Uint8Array,
    signal?: AbortSignal,
    fallbackBytesList: readonly Uint8Array[] = [],
): Promise<PdfReadingEmbeddedFont> {
    signal?.throwIfAborted();
    const {default: fontkit} = await import('@pdf-lib/fontkit');
    signal?.throwIfAborted();
    pdf.registerFontkit(fontkit);

    const fontkitApi = fontkit as {create(data: Uint8Array): ParsedFontMetrics};
    const primaryEntry = await resolveCachedFontEntry(bytes, fontkitApi, signal);
    const primaryMeta = primaryEntry.meta;
    const primarySupported = primaryMeta.supported;
    const primaryEmbedBytes = primaryEntry.embedBytes;

    // 不依赖字体默认启用的拉丁连字；测量和输出都使用同一套可见字形。每次嵌入传入只读 SFNT 字节以保持独立可变 fontkit 实例。
    const font = await pdf.embedFont(primaryEmbedBytes, {subset: true, features: {liga: false}});
    signal?.throwIfAborted();

    interface FallbackFontSlot {
        embedBytes: Uint8Array;
        supported: ReadonlySet<number>;
        embedded?: PDFFont;
    }
    const fallbackSlots: FallbackFontSlot[] = [];
    for (const fbBytes of fallbackBytesList) {
        const entry = await resolveCachedFontEntry(fbBytes, fontkitApi, signal);
        fallbackSlots.push({embedBytes: entry.embedBytes, supported: entry.meta.supported});
    }

    const rawAscentRatio = primaryMeta.ascent / primaryMeta.unitsPerEm;
    const capRatio = primaryMeta.capHeight / primaryMeta.unitsPerEm;
    // 对齐 Canvas textBaseline='top' 的 em 盒视觉基线，避免 CJK winAscent=1.16 把字形压出紧凑单行裁切框。
    const visualAscentRatio = Math.min(rawAscentRatio, Math.max(0.88, capRatio + 0.14));
    const descentRatio = Math.abs(primaryMeta.descent) / primaryMeta.unitsPerEm;

    const variationFonts = new Map<string, PDFFont>();
    const MAX_WIDTH_CACHE = 4096;
    const widthCaches = new WeakMap<PDFFont, Map<string, number>>();
    const charWidthCaches = new WeakMap<PDFFont, Map<string, number>>();

    const cachedSingleCharWidth = (runFont: PDFFont, ch: string): number => {
        let cache = charWidthCaches.get(runFont);
        if (!cache) {
            cache = new Map();
            charWidthCaches.set(runFont, cache);
        }
        let unitWidth = cache.get(ch);
        if (unitWidth === undefined) {
            unitWidth = runFont.widthOfTextAtSize(ch, 1000);
            if (cache.size >= MAX_WIDTH_CACHE) cache.delete(cache.keys().next().value!);
            cache.set(ch, unitWidth);
        }
        return unitWidth;
    };

    // 按 1000pt 原始字宽缓存；简单段逐码点累加与 CustomFontEmbedder.widthOfTextAtSize 浮点结果逐位一致。
    const runWidth = (runFont: PDFFont, runText: string, size: number): number => {
        if (runText.length > 1 && SIMPLE_PER_CHAR_RUN.test(runText)) {
            let totalUnitWidth = 0;
            for (const ch of runText) totalUnitWidth += cachedSingleCharWidth(runFont, ch);
            return totalUnitWidth * (size / 1000);
        }
        let cache = widthCaches.get(runFont);
        if (!cache) {
            cache = new Map();
            widthCaches.set(runFont, cache);
        }
        let unitWidth = cache.get(runText);
        if (unitWidth === undefined) {
            unitWidth = runFont.widthOfTextAtSize(runText, 1000);
            if (cache.size >= MAX_WIDTH_CACHE) cache.delete(cache.keys().next().value!);
            cache.set(runText, unitWidth);
        }
        return unitWidth * (size / 1000);
    };
    const resolveFallbackSlot = (code: number): FallbackFontSlot | undefined => {
        for (const slot of fallbackSlots) {
            if (slot.supported.has(code)) return slot;
        }
        return undefined;
    };

    const supportedSets: ReadonlySet<number>[] = [primarySupported, ...fallbackSlots.map(slot => slot.supported)];
    const assertSupported = (text: string) => {
        const reason = findUnsupportedFontReason(text, supportedSets);
        if (reason) throw new Error(reason);
    };

    const splitSegmentByFallback = (segment: string, out: Array<{text: string; font: PDFFont}>): void => {
        if (!fallbackSlots.length) {
            out.push({text: segment, font});
            return;
        }
        let currentFont: PDFFont | undefined;
        let buffer = '';
        const flush = () => {
            out.push({text: buffer, font: currentFont!});
            buffer = '';
        };
        for (const character of segment) {
            const code = character.codePointAt(0)!;
            const targetFont = /^[\n\r\t]$/u.test(character) || primarySupported.has(code)
                ? font
                : resolveFallbackSlot(code)?.embedded;
            if (!targetFont) throw new Error('PDF 回退字体尚未准备，请重新生成文件');
            if (currentFont && currentFont !== targetFont) flush();
            currentFont = targetFont;
            buffer += character;
        }
        flush();
    };

    const runs = (text: string): {text: string; font: PDFFont}[] => {
        const result: {text: string; font: PDFFont}[] = [];
        let cursor = 0;
        for (const match of text.matchAll(VARIATION_SEQUENCE)) {
            if (match.index > cursor) splitSegmentByFallback(text.slice(cursor, match.index), result);
            const variant = variationFonts.get(match[0]);
            if (!variant) throw new Error('PDF 变体字符尚未准备，请重新生成文件');
            result.push({text: match[0], font: variant});
            cursor = match.index + match[0].length;
        }
        if (cursor < text.length) splitSegmentByFallback(text.slice(cursor), result);
        return result;
    };

    return {
        font,
        ascentAtSize: (size: number) => visualAscentRatio * size,
        descentAtSize: (size: number) => descentRatio * size,
        isTextSupported: (text: string) => findUnsupportedFontReason(text, supportedSets) === null,
        assertSupported,
        async prepareText(text) {
            signal?.throwIfAborted();
            assertSupported(text);
            if (fallbackSlots.length) {
                for (const character of text) {
                    const code = character.codePointAt(0)!;
                    if (isPdfReadingVariationSelector(character) || /^[\n\r\t]$/u.test(character) || primarySupported.has(code)) continue;
                    const slot = resolveFallbackSlot(code);
                    if (slot && !slot.embedded) {
                        slot.embedded = await pdf.embedFont(slot.embedBytes, {subset: true, features: {liga: false}});
                        signal?.throwIfAborted();
                    }
                }
            }
            for (const match of text.matchAll(VARIATION_SEQUENCE)) {
                if (variationFonts.has(match[0])) continue;
                const baseCode = match[0].codePointAt(0)!;
                const sourceBytes = primarySupported.has(baseCode) ? primaryEmbedBytes : resolveFallbackSlot(baseCode)!.embedBytes;
                // fontkit 与 pdf-lib 都按 glyph id 复用映射；一个序列一份子集，复用已解压 SFNT 字节零重复 Brotli 解压。
                const variant = await pdf.embedFont(sourceBytes, {subset: true, features: {liga: false}});
                signal?.throwIfAborted();
                variant.widthOfTextAtSize(match[0], 1);
                variationFonts.set(match[0], variant);
            }
        },
        measureText(text, size) {
            if (!text) return 0;
            if (variationFonts.size === 0 && fallbackSlots.length === 0 && !HAS_VARIATION_SELECTOR.test(text)) {
                return runWidth(font, text, size);
            }
            return runs(text).reduce((width, run) => width + runWidth(run.font, run.text, size), 0);
        },
        drawText(page, text, options) {
            let x = options.x;
            for (const run of runs(text)) {
                page.drawText(run.text, {...options, font: run.font, x});
                x += runWidth(run.font, run.text, options.size);
            }
        },
    };
}
