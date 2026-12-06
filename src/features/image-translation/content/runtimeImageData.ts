/**
 * @file src/features/image-translation/content/runtimeImageData.ts
 * 文件职责：实现网页图片的受控读取、同源 data/blob 快速直读、不透明画布探测、CORS 与后台授权回退以及图片加载/解码辅助函数。
 * 主要内容：导出 readPageImageInCors、readAuthorizedImage、getImageData、waitForImageReady 与 loadImage。
 * 模块边界：仅操作传入的 HTMLImageElement 与取消/超时信号；不读写运行时状态或覆盖层 DOM。
 */
import {fetchImageInExtension} from '@/src/features/image-translation/services/client';
import {fetchPageImageForOcr, MAX_REMOTE_IMAGE_BYTES} from '@/src/features/image-translation/services/remoteImage';
import {encodeImageCanvas} from '@/src/features/image-translation/services/imageEncoding';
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

/** 先使用网页自己的 CORS 权限读取，整个网络与响应体阶段都可取消且有时限。 */
export function readPageImageInCors(source: string, signal?: AbortSignal, timeoutMs = IMAGE_READ_TIMEOUT_MS): Promise<string> {
    return fetchPageImageForOcr(source, signal, timeoutMs);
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
    try {
        return await readPageImageInCors(source, options.signal, budget);
    } catch (readError) {
        if (options.signal?.aborted) throw createImageAbortError();
        // 只有未取得响应的网络/CORS 失败可以改走扩展权限，保留状态、超限、解码和流错误。
        if (!(readError instanceof TypeError)) throw readError;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('图片读取超时');
        return withImageSourceAuthorization(image, source, options.signal, (requestId) =>
            fetchImageInExtension(source, {...options, requestId, timeoutMs: remaining}));
    }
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

/** 在尺寸无需缩小时直接读取同源光栅 blob: 原始字节，跳过主线程 Canvas 绘制与高膨胀 PNG 复编码。 */
async function tryReadBlobImageData(source: string, deadline: number, signal?: AbortSignal): Promise<string | null> {
    if (typeof fetch !== 'function' || typeof FileReader !== 'function') return null;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('图片读取超时');
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    const timer = setTimeout(() => {timedOut = true; controller.abort();}, remaining);
    signal?.addEventListener('abort', onAbort, {once: true});
    try {
        const response = await fetch(source, {signal: controller.signal});
        if (signal?.aborted) throw createImageAbortError();
        if (timedOut) throw new Error('图片读取超时');
        if (!response.ok) return null;
        const blob = await response.blob();
        if (signal?.aborted) throw createImageAbortError();
        if (timedOut) throw new Error('图片读取超时');
        const mime = blob.type.split(';', 1)[0].trim().toLowerCase();
        if (!FAST_RASTER_MIME.test(mime) || blob.size <= 0 || blob.size > MAX_REMOTE_IMAGE_BYTES) return null;
        return await readBlobAsDataUrl(blob, deadline, signal);
    } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw createImageAbortError();
        if (timedOut || (error instanceof Error && error.message === '图片读取超时')) throw new Error('图片读取超时');
        return null;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

function isCanvasOpaque(canvas: HTMLCanvasElement): boolean {
    const probe = document.createElement('canvas');
    probe.width = 32;
    probe.height = 32;
    try {
        const ctx = probe.getContext('2d', {willReadFrequently: true});
        if (!ctx) return false;
        ctx.drawImage(canvas, 0, 0, 32, 32);
        const {data} = ctx.getImageData(0, 0, 32, 32);
        for (let i = 3; i < data.length; i += 4) {
            if (data[i] < 255) return false;
        }
        return true;
    } finally {
        probe.width = 0;
        probe.height = 0;
    }
}

export async function getImageData(
    image: HTMLImageElement,
    options: {readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly preferOpaqueJpeg?: boolean} = {},
): Promise<string> {
    if (options.signal?.aborted) throw createImageAbortError();
    const budget = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? Math.max(1, Math.min(options.timeoutMs, IMAGE_READ_TIMEOUT_MS)) : IMAGE_READ_TIMEOUT_MS;
    const deadline = performance.now() + budget;
    const originalWidth = image.naturalWidth;
    const originalHeight = image.naturalHeight;
    if (!originalWidth || !originalHeight) throw new Error('图片尚未加载完成');
    const scale = Math.min(1, MAX_IMAGE_READ_EDGE / Math.max(originalWidth, originalHeight),
        Math.sqrt(MAX_IMAGE_READ_PIXELS / (originalWidth * originalHeight)));
    if (scale === 1) {
        const source = image.currentSrc || image.src;
        if (source.startsWith('data:') && source.length <= MAX_DIRECT_DATA_URL_LENGTH && FAST_RASTER_DATA_URL.test(source)) {
            return source;
        }
        if (source.startsWith('blob:')) {
            const direct = await tryReadBlobImageData(source, deadline, options.signal);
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
        const encodeFormat = options.preferOpaqueJpeg && isCanvasOpaque(canvas)
            ? {mimeType: 'image/jpeg' as const, quality: 0.92} : undefined;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('图片读取超时');
        // 编码本身检查画布污染；漫画不透明页采用高画质 JPEG 显著减小 IPC 载荷并加速主线程编码。
        return await encodeImageCanvas(canvas, options.signal, {timeoutMs: remaining, message: '图片读取超时', ...encodeFormat});
    } catch (error) {
        if (!(error instanceof Error) || error.name !== 'SecurityError') throw error;
        canvas.width = 0;
        canvas.height = 0;
        const source = image.currentSrc || image.src;
        if (!source) throw new Error('图片地址不可用');
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('图片读取超时');
        try {
            return await fetchPageImageForOcr(source, options.signal, remaining);
        } catch (readError) {
            if (options.signal?.aborted) throw createImageAbortError();
            // 只有未取得响应的网络/CORS 失败可以改走扩展权限，保留状态、超限、解码和流错误。
            if (!(readError instanceof TypeError)) throw readError;
            const extRemaining = deadline - performance.now();
            if (extRemaining <= 0) throw new Error('图片读取超时');
            return withImageSourceAuthorization(image, source, options.signal, (requestId) =>
                fetchImageInExtension(source, {...options, requestId, timeoutMs: extRemaining}));
        }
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
