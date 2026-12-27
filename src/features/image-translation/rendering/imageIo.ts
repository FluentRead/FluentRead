/**
 * @file src/features/image-translation/rendering/imageIo.ts
 * 文件职责：统一图片翻译的位图解码、局部脏矩形 PNG 补丁编码与 Cloud Vision 输入 JPEG 缩放压缩工具，消除重复解码与软件 WebP 阻塞。
 * 主要内容：提供可注入端口的 Canvas 创建与 createImageBitmap 封装；输出修补补丁严格使用无损 image/png，拒绝高耗时的软件 WebP 编码；为云端视觉输入提供默认最大边 1536、质量 0.85 的等比 JPEG 压缩；内置分块安全的字节与 Base64/DataURL 转换工具。
 * 模块边界：仅处理位图和二进制编码，不依赖消息总线、OCR 推理、版面分析或宿主 DOM 图片替换；全部画布生命周期在 finally 中清零释放。
 */
import type {ImageBox, TexturePatchDescriptor} from '../core/sceneIr';

export const VISION_UPLOAD_MAX_SIDE = 1536;
export const VISION_UPLOAD_JPEG_QUALITY = 0.85;
export const PATCH_OUTPUT_MIME_TYPE = 'image/png' as const;

const BASE64_CHUNK_SIZE = 0x8000;

export type ImageCanvasLike = OffscreenCanvas | HTMLCanvasElement;
export type ImageSourceLike = ImageBitmap | HTMLCanvasElement | OffscreenCanvas | HTMLImageElement;

export interface ImageIoPorts {
    readonly createCanvas?: (width: number, height: number) => ImageCanvasLike;
    readonly createImageBitmap?: (source: Blob | ImageSourceLike) => Promise<ImageBitmap>;
}

function createCanvas(width: number, height: number, ports?: ImageIoPorts): ImageCanvasLike {
    if (ports?.createCanvas) return ports.createCanvas(width, height);
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

function releaseCanvas(canvas: ImageCanvasLike): void {
    canvas.width = 0;
    canvas.height = 0;
}

async function encodeCanvasToBlob(
    canvas: ImageCanvasLike,
    mimeType: 'image/png' | 'image/jpeg',
    quality?: number,
): Promise<Blob> {
    if (typeof (canvas as OffscreenCanvas).convertToBlob === 'function') {
        const options = mimeType === 'image/png' ? {type: mimeType} : {type: mimeType, quality};
        return (canvas as OffscreenCanvas).convertToBlob(options);
    }
    return new Promise<Blob>((resolve, reject) => {
        const callback: BlobCallback = blob => {
            if (!blob) reject(new Error('画布编码返回空数据'));
            else resolve(blob);
        };
        if (mimeType === 'image/png') {
            (canvas as HTMLCanvasElement).toBlob(callback, mimeType);
        } else {
            (canvas as HTMLCanvasElement).toBlob(callback, mimeType, quality);
        }
    });
}

/** 分块将字节数组编码为 Base64 字符串，避免大数组展开触发调用栈溢出。 */
export function bytesToBase64(bytes: Uint8Array): string {
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + BASE64_CHUNK_SIZE));
        chunks.push(String.fromCharCode(...slice));
    }
    return btoa(chunks.join(''));
}

/** 将字节数组与 MIME 类型组合为标准 Data URL。 */
export function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
    return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
}

/** 统一位图解码入口，允许测试注入 createImageBitmap 替身。 */
export async function createBitmapFromSource(
    source: Blob | ImageSourceLike,
    ports?: ImageIoPorts,
): Promise<ImageBitmap> {
    const decoder = ports?.createImageBitmap ?? globalThis.createImageBitmap;
    if (typeof decoder !== 'function') {
        throw new Error('当前环境不支持 createImageBitmap');
    }
    return decoder(source);
}

/** 裁剪并编码单个纹理脏矩形为无损 PNG 补丁描述符（绝不使用软件 WebP 输出）。 */
export async function encodeDirtyRectPatchPng(
    source: ImageSourceLike,
    box: ImageBox,
    ports?: ImageIoPorts,
): Promise<TexturePatchDescriptor> {
    const x = Math.floor(box.x0);
    const y = Math.floor(box.y0);
    const width = Math.max(1, Math.ceil(box.x1) - x);
    const height = Math.max(1, Math.ceil(box.y1) - y);
    const canvas = createCanvas(width, height, ports);
    try {
        const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
        if (!ctx) throw new Error('无法创建 2D 画布上下文');
        ctx.drawImage(source as CanvasImageSource, x, y, width, height, 0, 0, width, height);
        const blob = await encodeCanvasToBlob(canvas, PATCH_OUTPUT_MIME_TYPE);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return {
            x,
            y,
            width,
            height,
            mimeType: PATCH_OUTPUT_MIME_TYPE,
            dataBase64: bytesToBase64(bytes),
        };
    } finally {
        releaseCanvas(canvas);
    }
}

export interface VisionUploadOptions {
    readonly maxSide?: number;
    readonly quality?: number;
    readonly ports?: ImageIoPorts;
}

export interface VisionUploadPayload {
    readonly mimeType: 'image/jpeg';
    readonly width: number;
    readonly height: number;
    readonly blob: Blob;
    readonly dataUrl: string;
}

/** 为 Cloud Vision 上传准备等比缩放后的 JPEG（默认最大边 1536、质量 0.85），不放大原图。 */
export async function encodeVisionUploadJpeg(
    source: ImageSourceLike,
    sourceWidth: number,
    sourceHeight: number,
    options: VisionUploadOptions = {},
): Promise<VisionUploadPayload> {
    const maxSide = options.maxSide ?? VISION_UPLOAD_MAX_SIDE;
    const quality = options.quality ?? VISION_UPLOAD_JPEG_QUALITY;
    const longest = Math.max(sourceWidth, sourceHeight);
    const scale = longest > maxSide ? maxSide / longest : 1;
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const canvas = createCanvas(width, height, options.ports);
    try {
        const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
        if (!ctx) throw new Error('无法创建 2D 画布上下文');
        // JPEG 无透明通道，预先铺白底避免透明 PNG 黑字变成黑底黑字。
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(source as CanvasImageSource, 0, 0, width, height);
        const blob = await encodeCanvasToBlob(canvas, 'image/jpeg', quality);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return {
            mimeType: 'image/jpeg',
            width,
            height,
            blob,
            dataUrl: bytesToDataUrl(bytes, 'image/jpeg'),
        };
    } finally {
        releaseCanvas(canvas);
    }
}
