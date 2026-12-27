/**
 * @file src/features/image-translation/content/runtimeImageData.ts
 * 文件职责：实现网页图片的受控读取、同源 data/blob/http(s) 快速直读（含静态与 EXIF 恒等方向校验）、画布无损 PNG 编码、CORS 与后台授权回退以及图片加载/解码辅助函数。
 * 主要内容：导出 readPageImageInCors、readAuthorizedImage、getImageData、waitForImageReady 与 loadImage。
 * 模块边界：仅操作传入的 HTMLImageElement 与取消/超时信号；不读写运行时状态或覆盖层 DOM。
 */
import {fetchImageInExtension} from '@/src/features/image-translation/runtime/content/client';
import {fetchPageImageForOcr, MAX_REMOTE_IMAGE_BYTES, normalizeRemoteImageUrl} from '@/src/features/image-translation/core/remoteImage';
import {encodeImageCanvas} from '@/src/features/image-translation/core/imageEncoding';
import {withImageSourceAuthorization} from './sourceAuthorization';
import {
    createImageAbortError,
    IMAGE_READ_TIMEOUT_MS,
    MAX_IMAGE_READ_EDGE,
    MAX_IMAGE_READ_PIXELS,
} from './runtimeState';

const FAST_RASTER_DATA_URL = /^data:image\/(?:png|jpeg|jpg|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const FAST_RASTER_MIME = /^image\/(?:png|jpeg|jpg|webp|avif)$/i;
const MAX_DIRECT_DATA_URL_LENGTH = Math.ceil(MAX_REMOTE_IMAGE_BYTES * 4 / 3) + 64;
const RAW_IMAGE_HEADER_BYTES = 65_536;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
const ANIMATED_PNG_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT']);
const AVIF_TRANSFORM_BOXES = new Set(['irot', 'imir', 'Exif']);

function readUint16(bytes: Uint8Array, offset: number, littleEndian: boolean): number {
    return littleEndian ? bytes[offset] | (bytes[offset + 1] << 8) : (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint32(bytes: Uint8Array, offset: number, littleEndian: boolean): number {
    return littleEndian
        ? (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
        : ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function readFourCC(bytes: Uint8Array, offset: number): string {
    return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

/** 校验 TIFF/EXIF 方向为恒等（缺省或 1）；非 1 或结构不完整保守回退 Canvas 以与页面渲染方向一致。 */
function hasIdentityTiffOrientation(bytes: Uint8Array, start: number, end: number): boolean {
    if (end - start < 8) return false;
    const littleEndian = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
    if (!littleEndian && !(bytes[start] === 0x4d && bytes[start + 1] === 0x4d)) return false;
    if (readUint16(bytes, start + 2, littleEndian) !== 42) return false;
    const ifdPos = start + readUint32(bytes, start + 4, littleEndian);
    if (ifdPos < start + 8 || ifdPos + 2 > end) return false;
    const count = readUint16(bytes, ifdPos, littleEndian);
    let entryPos = ifdPos + 2;
    if (entryPos + count * 12 > end) return false;
    for (let i = 0; i < count; i++, entryPos += 12) {
        if (readUint16(bytes, entryPos, littleEndian) !== 0x0112) continue;
        return readUint16(bytes, entryPos + 8, littleEndian) === 1;
    }
    return true;
}

function isStaticIdentityJpeg(bytes: Uint8Array): boolean {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
    let offset = 2;
    for (let segments = 0; segments < 64 && offset + 2 <= bytes.length; segments++) {
        if (bytes[offset] !== 0xff) return false;
        while (offset < bytes.length && bytes[offset] === 0xff) offset++;
        if (offset >= bytes.length) return false;
        const marker = bytes[offset++];
        if (marker === 0xda || marker === 0xd9) return true;
        if (offset + 2 > bytes.length) return false;
        const length = readUint16(bytes, offset, false);
        const payloadStart = offset + 2;
        const next = offset + length;
        if (length < 2 || next > bytes.length) return false;
        if (marker === 0xe1 && length >= 8 && readFourCC(bytes, payloadStart) === 'Exif'
            && bytes[payloadStart + 4] === 0 && bytes[payloadStart + 5] === 0
            && !hasIdentityTiffOrientation(bytes, payloadStart + 6, next)) {
            return false;
        }
        offset = next;
    }
    return false;
}

function isStaticIdentityPng(bytes: Uint8Array, totalSize: number): boolean {
    if (bytes.length < 8 || !PNG_SIGNATURE.every((value, index) => bytes[index] === value)) return false;
    let offset = 8, seenIdat = false;
    for (let chunks = 0; chunks < 256 && offset + 8 <= bytes.length; chunks++) {
        const size = readUint32(bytes, offset, false);
        const type = readFourCC(bytes, offset + 4);
        const dataStart = offset + 8;
        const next = dataStart + size + 4;
        if (ANIMATED_PNG_CHUNKS.has(type)) return false;
        if (type === 'eXIf' && (next > bytes.length || !hasIdentityTiffOrientation(bytes, dataStart, dataStart + size))) return false;
        if (type === 'IDAT') seenIdat = true;
        if (type === 'IEND') return seenIdat;
        if (next > bytes.length) return seenIdat && next <= totalSize;
        offset = next;
    }
    return seenIdat && offset < totalSize;
}

function isStaticIdentityWebp(bytes: Uint8Array): boolean {
    if (bytes.length < 16 || readFourCC(bytes, 0) !== 'RIFF' || readFourCC(bytes, 8) !== 'WEBP') return false;
    const chunk = readFourCC(bytes, 12);
    if (chunk === 'VP8 ' || chunk === 'VP8L') return true;
    // VP8X bit 0x02 = 动画，bit 0x08 = EXIF；任一置位保守回退 Canvas。
    return chunk === 'VP8X' && bytes.length >= 21 && (bytes[20] & 0x0a) === 0;
}

function isStaticIdentityAvif(bytes: Uint8Array): boolean {
    if (bytes.length < 16 || readFourCC(bytes, 4) !== 'ftyp') return false;
    const ftypSize = readUint32(bytes, 0, false);
    if (ftypSize < 16 || ftypSize > bytes.length) return false;
    for (let pos = 8; pos + 4 <= ftypSize; pos += 4) {
        if (pos !== 12 && readFourCC(bytes, pos) === 'avis') return false;
    }
    for (let i = ftypSize; i + 4 <= bytes.length; i++) {
        if ((bytes[i] === 0x69 || bytes[i] === 0x45) && AVIF_TRANSFORM_BOXES.has(readFourCC(bytes, i))) return false;
    }
    return true;
}

/** 校验原始光栅字节为单帧静态且无非恒等 EXIF/旋转变换，保证与 Canvas 路径渲染一致。 */
function isStaticIdentityRasterBytes(mime: string, bytes: Uint8Array, totalSize: number): boolean {
    if (mime === 'image/png') return isStaticIdentityPng(bytes, totalSize);
    if (mime === 'image/webp') return isStaticIdentityWebp(bytes);
    if (mime === 'image/avif') return isStaticIdentityAvif(bytes);
    return isStaticIdentityJpeg(bytes);
}

function hasCorsAttribute(image: HTMLImageElement): boolean {
    const prop = (image as {crossOrigin?: string | null}).crossOrigin;
    if (prop === 'anonymous' || prop === 'use-credentials') return true;
    return typeof image.getAttribute === 'function' && image.getAttribute('crossorigin') !== null;
}

function getDocumentOrigin(): string {
    if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') return location.origin;
    if (typeof document !== 'undefined' && typeof document.URL === 'string') {
        try {
            const origin = new URL(document.URL).origin;
            return origin !== 'null' ? origin : '';
        } catch {
            return '';
        }
    }
    return '';
}

function isSameOriginHttpSource(source: string): boolean {
    if (!/^https?:\/\//i.test(source)) return false;
    const origin = getDocumentOrigin();
    if (!origin) return false;
    try {
        return new URL(source).origin === origin;
    } catch {
        return false;
    }
}

function getCorsCrossOriginCredentials(image: HTMLImageElement, source: string): 'omit' | 'include' | null {
    if (!/^https?:\/\//i.test(source) || isSameOriginHttpSource(source) || !hasCorsAttribute(image)) return null;
    const prop = (image as {crossOrigin?: string | null}).crossOrigin;
    const attr = typeof image.getAttribute === 'function' ? image.getAttribute('crossorigin') : null;
    return prop === 'use-credentials' || attr?.toLowerCase() === 'use-credentials' ? 'include' : 'omit';
}

/** 公网跨域无 CORS 属性图片无法在画布回读，直接跳过大图画布分配以免触发 SecurityError。 */
export function shouldBypassCanvasForCrossOrigin(image: HTMLImageElement): boolean {
    const source = image.currentSrc || image.src;
    if (!source || source.startsWith('data:') || source.startsWith('blob:')) return false;
    if (!shouldPreferExtensionFetch(source)) return false;
    if (isSameOriginHttpSource(source)) return false;
    return !hasCorsAttribute(image);
}

function shouldPreferExtensionFetch(source: string): boolean {
    if (import.meta.env.BROWSER === 'userscript') return false;
    try {
        normalizeRemoteImageUrl(source);
        return true;
    } catch {
        return false;
    }
}

/** 先使用网页自己的 CORS 权限读取，整个网络与响应体阶段都可取消且有时限。 */
export function readPageImageInCors(source: string, signal?: AbortSignal, timeoutMs = IMAGE_READ_TIMEOUT_MS): Promise<string> {
    return fetchPageImageForOcr(source, signal, timeoutMs);
}

async function readCrossOriginImageSource(
    image: HTMLImageElement,
    source: string,
    deadline: number,
    options: {readonly signal?: AbortSignal; readonly timeoutMs?: number},
): Promise<string> {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('图片读取超时');
    if (shouldPreferExtensionFetch(source)) {
        return withImageSourceAuthorization(image, source, options.signal, (requestId) =>
            fetchImageInExtension(source, {...options, requestId, timeoutMs: remaining}));
    }
    try {
        return await readPageImageInCors(source, options.signal, remaining);
    } catch (readError) {
        if (options.signal?.aborted) throw createImageAbortError();
        // 只有未取得响应的网络/CORS 失败可以改走扩展权限，保留状态、超限、解码和流错误。
        if (!(readError instanceof TypeError)) throw readError;
        const extRemaining = deadline - performance.now();
        if (extRemaining <= 0) throw new Error('图片读取超时');
        return withImageSourceAuthorization(image, source, options.signal, (requestId) =>
            fetchImageInExtension(source, {...options, requestId, timeoutMs: extRemaining}));
    }
}

export async function readAuthorizedImage(
    image: HTMLImageElement,
    options: {readonly signal?: AbortSignal; readonly timeoutMs?: number},
): Promise<string> {
    const source = image.currentSrc || image.src;
    if (!source) throw new Error('图片地址不可用');
    const budget = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? Math.max(1, Math.min(options.timeoutMs, IMAGE_READ_TIMEOUT_MS)) : IMAGE_READ_TIMEOUT_MS;
    const deadline = performance.now() + budget;
    return readCrossOriginImageSource(image, source, deadline, options);
}

function readBlobAsDataUrl(blob: Blob, deadline: number, signal?: AbortSignal): Promise<string> {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return Promise.reject(new Error('图片读取超时'));
    return new Promise((resolve, reject) => {
        let settled = false;
        let reader: FileReader | undefined;
        const timeout = setTimeout(() => finish(new Error('图片读取超时')), remaining);
        const abort = () => finish(createImageAbortError());
        function finish(error?: Error, result?: string) {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            signal?.removeEventListener('abort', abort);
            if (reader) {
                reader.onload = null;
                reader.onerror = null;
                if (reader.readyState === 1) reader.abort();
            }
            if (error) reject(error);
            else resolve(result!);
        }
        signal?.addEventListener('abort', abort, {once: true});
        if (signal?.aborted) {abort(); return;}
        try {
            reader = new FileReader();
            reader.onload = () => {
                if (typeof reader!.result !== 'string') finish(new Error('图片数据读取失败'));
                else finish(undefined, reader!.result);
            };
            reader.onerror = () => finish(new Error('图片数据读取失败'));
            reader.readAsDataURL(blob);
        } catch (error) {
            finish(error as Error);
        }
    });
}

/** 在尺寸无需缩小时直接读取同源或 CORS 跨域光栅 blob:/http(s): 原始字节（仅单帧且无方向旋转），跳过主线程 Canvas 绘制与高膨胀 PNG 复编码。 */
async function tryReadRawImageData(
    source: string,
    deadline: number,
    signal?: AbortSignal,
    corsCredentials: 'omit' | 'include' | null = null,
): Promise<string | null> {
    if (typeof fetch !== 'function' || typeof FileReader !== 'function') return null;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('图片读取超时');
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    const timer = setTimeout(() => {timedOut = true; controller.abort();}, remaining);
    signal?.addEventListener('abort', onAbort, {once: true});
    try {
        const init: RequestInit = source.startsWith('blob:')
            ? {signal: controller.signal}
            : corsCredentials !== null
                ? {signal: controller.signal, mode: 'cors', credentials: corsCredentials, cache: 'force-cache'}
                : {signal: controller.signal, cache: 'force-cache', credentials: 'same-origin'};
        const response = await fetch(source, init);
        if (signal?.aborted) throw createImageAbortError();
        if (timedOut) throw new Error('图片读取超时');
        if (!response.ok) return null;
        const blob = await response.blob();
        if (signal?.aborted) throw createImageAbortError();
        if (timedOut) throw new Error('图片读取超时');
        const mime = blob.type.split(';', 1)[0].trim().toLowerCase();
        if (!FAST_RASTER_MIME.test(mime) || blob.size <= 0 || blob.size > MAX_REMOTE_IMAGE_BYTES) return null;
        const head = new Uint8Array(await blob.slice(0, RAW_IMAGE_HEADER_BYTES).arrayBuffer());
        if (signal?.aborted) throw createImageAbortError();
        if (timedOut) throw new Error('图片读取超时');
        if (!isStaticIdentityRasterBytes(mime, head, blob.size)) return null;
        return await readBlobAsDataUrl(blob, deadline, signal);
    } catch (error) {
        if (signal?.aborted) throw createImageAbortError();
        if (timedOut || (error instanceof Error && error.message === '图片读取超时')) throw new Error('图片读取超时');
        if (error instanceof Error && error.name === 'AbortError') throw createImageAbortError();
        return null;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

export async function getImageData(
    image: HTMLImageElement,
    options: {readonly signal?: AbortSignal; readonly timeoutMs?: number} = {},
): Promise<string> {
    if (options.signal?.aborted) throw createImageAbortError();
    const budget = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? Math.max(1, Math.min(options.timeoutMs, IMAGE_READ_TIMEOUT_MS)) : IMAGE_READ_TIMEOUT_MS;
    const deadline = performance.now() + budget;
    const originalWidth = image.naturalWidth;
    const originalHeight = image.naturalHeight;
    if (!originalWidth || !originalHeight) throw new Error('图片尚未加载完成');
    const source = image.currentSrc || image.src;
    if (shouldBypassCanvasForCrossOrigin(image)) {
        return readCrossOriginImageSource(image, source, deadline, options);
    }
    const scale = Math.min(1, MAX_IMAGE_READ_EDGE / Math.max(originalWidth, originalHeight),
        Math.sqrt(MAX_IMAGE_READ_PIXELS / (originalWidth * originalHeight)));
    if (scale === 1) {
        if (source.startsWith('data:') && source.length <= MAX_DIRECT_DATA_URL_LENGTH && FAST_RASTER_DATA_URL.test(source)) {
            return source;
        }
        const corsCredentials = getCorsCrossOriginCredentials(image, source);
        if (source.startsWith('blob:') || isSameOriginHttpSource(source) || corsCredentials !== null) {
            const direct = await tryReadRawImageData(source, deadline, options.signal, corsCredentials);
            if (direct) return direct;
        }
    }
    const width = Math.max(1, Math.floor(originalWidth * scale));
    const height = Math.max(1, Math.floor(originalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) {
        canvas.width = 0;
        canvas.height = 0;
        throw new Error('浏览器不支持图片读取');
    }
    try {
        context.drawImage(image, 0, 0, width, height);
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('图片读取超时');
        // 编码本身检查画布污染；统一采用无损 PNG 避免漫画网点与气泡受损及局部补丁接缝。
        return await encodeImageCanvas(canvas, options.signal, {timeoutMs: remaining, message: '图片读取超时'});
    } catch (error) {
        if (!(error instanceof Error) || error.name !== 'SecurityError') throw error;
        canvas.width = 0;
        canvas.height = 0;
        if (!source) throw new Error('图片地址不可用');
        return readCrossOriginImageSource(image, source, deadline, options);
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}

export async function waitForImageReady(image: HTMLImageElement, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw createImageAbortError();
    if (image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) return;
    if (image.complete) throw new Error('图片尚未加载完成');
    await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            image.removeEventListener('load', onLoad);
            image.removeEventListener('error', onError);
            signal.removeEventListener('abort', onAbort);
        };
        const onLoad = () => {
            cleanup();
            if (image.naturalWidth > 0 && image.naturalHeight > 0) resolve();
            else reject(new Error('图片尚未加载完成'));
        };
        const onError = () => {cleanup(); reject(new Error('图片加载失败'));};
        const onAbort = () => {cleanup(); reject(createImageAbortError());};
        image.addEventListener('load', onLoad, {once: true});
        image.addEventListener('error', onError, {once: true});
        signal.addEventListener('abort', onAbort, {once: true});
    });
}

export function loadImage(dataUrl: string, signal: AbortSignal): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.decoding = 'async';
        const cleanup = () => {
            image.onload = null;
            image.onerror = null;
            signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
            cleanup();
            image.src = '';
            reject(createImageAbortError());
        };
        if (signal.aborted) {onAbort(); return;}
        image.onload = () => {cleanup(); resolve(image);};
        image.onerror = () => {cleanup(); reject(new Error('图片数据无法解码'));};
        signal.addEventListener('abort', onAbort, {once: true});
        image.src = dataUrl;
    });
}
