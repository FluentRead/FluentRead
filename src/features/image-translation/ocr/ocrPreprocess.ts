/**
 * @file src/features/image-translation/ocr/ocrPreprocess.ts
 * 文件职责：为图片、圈选区域和扫描文档（整页及稀疏表格小块）提供统一的 OCR 输入预处理、坐标还原与紧凑缓存指纹。
 * 主要内容：按 profile 与 documentLayout 规划有界缩放与白边留白（恢复 area 2× 放大 + 10px 白边与稀疏表格单元格 2× 放大 + 8px 白边），在具备 Canvas 上下文时执行安全预处理并在识别后将行框、源框、基线和字号无损映回原图像素坐标；同时提供低内存占用的双通道 FNV-1a 紧凑图像指纹，避免将数 MB 的 data URL 直接作为 Map 键驻留内存。
 * 模块边界：不调用 OCR 模型、不访问网络或扩展存储；Canvas 创建失败或不可用时安全回退原图输入。
 */
import type {NumericEvidenceOcrLine, OcrLine} from '@/src/features/image-translation/core';
import type {DocumentOcrLayout} from './documentOcrPostProcess';

export type OcrPreprocessProfile = 'image' | 'manga' | 'area' | 'document';

export interface OcrPreprocessPlan {
    readonly width: number;
    readonly height: number;
    readonly padding: number;
    readonly scale: number;
    readonly needsTransform: boolean;
}

export interface PreprocessedOcrInput {
    readonly image: string;
    readonly width: number;
    readonly height: number;
    readonly plan: OcrPreprocessPlan;
    readonly canvas?: HTMLCanvasElement;
    readonly imageBitmap?: ImageBitmap;
    dispose(): void;
}

const AREA_MAX_EDGE = 4076;
const AREA_MAX_PIXELS = 5_800_000;
const SPARSE_DOC_MAX_EDGE = 4080;
const SPARSE_DOC_MAX_PIXELS = 6_400_000;

/** 按场景规划 OCR 输入缩放与白边：area 小图与稀疏文档表格小块放大 2× 并补白边以提升 DBNet 检测率。 */
export function planOcrPreprocess(
    sourceWidth: number,
    sourceHeight: number,
    profile: OcrPreprocessProfile = 'image',
    documentLayout: DocumentOcrLayout = 'auto',
): OcrPreprocessPlan {
    if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) {
        throw new Error('图片尺寸无效');
    }
    if (profile === 'area') {
        const targetScale = sourceWidth <= 1000 && sourceHeight <= 500 ? 2 : 1;
        const ratio = Math.min(
            targetScale,
            AREA_MAX_EDGE / Math.max(sourceWidth, sourceHeight),
            Math.sqrt(AREA_MAX_PIXELS / (sourceWidth * sourceHeight)),
        );
        const width = Math.max(1, Math.floor(sourceWidth * ratio));
        const height = Math.max(1, Math.floor(sourceHeight * ratio));
        return {width, height, padding: 10, scale: ratio, needsTransform: true};
    }
    if (profile === 'document' && documentLayout === 'sparse' && sourceWidth <= 960 && sourceHeight <= 480) {
        const ratio = Math.min(
            2,
            SPARSE_DOC_MAX_EDGE / Math.max(sourceWidth, sourceHeight),
            Math.sqrt(SPARSE_DOC_MAX_PIXELS / (sourceWidth * sourceHeight)),
        );
        const width = Math.max(1, Math.floor(sourceWidth * ratio));
        const height = Math.max(1, Math.floor(sourceHeight * ratio));
        return {width, height, padding: 8, scale: ratio, needsTransform: true};
    }
    return {
        width: Math.floor(sourceWidth),
        height: Math.floor(sourceHeight),
        padding: 0,
        scale: 1,
        needsTransform: false,
    };
}

/** 将预处理画布坐标（含白边留白和缩放）还原到原始图像像素坐标并夹紧到边界。 */
export function restorePreprocessedOcrLines<T extends NumericEvidenceOcrLine>(
    lines: readonly T[],
    sourceWidth: number,
    sourceHeight: number,
    plan: OcrPreprocessPlan,
): T[] {
    if (!plan.needsTransform) return [...lines];
    const scaleX = sourceWidth / plan.width;
    const scaleY = sourceHeight / plan.height;
    const pad = plan.padding;
    const restoreBox = (box: OcrLine['bbox']): OcrLine['bbox'] | undefined => {
        const x0 = Math.max(0, Math.min(sourceWidth, Math.floor((box.x0 - pad) * scaleX)));
        const y0 = Math.max(0, Math.min(sourceHeight, Math.floor((box.y0 - pad) * scaleY)));
        const x1 = Math.max(0, Math.min(sourceWidth, Math.ceil((box.x1 - pad) * scaleX)));
        const y1 = Math.max(0, Math.min(sourceHeight, Math.ceil((box.y1 - pad) * scaleY)));
        return x1 > x0 && y1 > y0 ? {x0, y0, x1, y1} : undefined;
    };
    const restored: T[] = [];
    for (const line of lines) {
        const bbox = restoreBox(line.bbox);
        if (!bbox) continue;
        const sourceBoxes = line.sourceBoxes
            ? line.sourceBoxes.map(restoreBox).filter((box): box is OcrLine['bbox'] => box !== undefined)
            : undefined;
        if (sourceBoxes && sourceBoxes.length === 0) continue;
        const {ruby: rawRuby, ...rest} = line;
        const metricScale = line.vertical ? scaleX : scaleY;
        const ruby = rawRuby
            ? rawRuby.flatMap(item => {
                const next = restoreBox(item.bbox);
                return next ? [{...item, bbox: next, ...(item.fontSize === undefined ? {} : {fontSize: item.fontSize * metricScale})}] : [];
            })
            : undefined;
        restored.push({
            ...rest,
            bbox,
            ...(sourceBoxes ? {sourceBoxes} : {}),
            ...(ruby?.length ? {ruby} : {}),
            ...(line.baseline === undefined ? {} : {baseline: (line.baseline - pad) * metricScale}),
            ...(line.fontSize === undefined ? {} : {fontSize: line.fontSize * metricScale}),
        } as T);
    }
    return restored;
}

/** 在支持 2D Canvas 的环境中生成白边放大预处理图；无 Canvas 支持时保持原图引用。 */
export function preparePreprocessedOcrInput(
    image: string,
    source: HTMLImageElement | undefined,
    sourceWidth: number,
    sourceHeight: number,
    profile: OcrPreprocessProfile,
    documentLayout: DocumentOcrLayout = 'auto',
): PreprocessedOcrInput {
    const plan = planOcrPreprocess(sourceWidth, sourceHeight, profile, documentLayout);
    if (!plan.needsTransform || !source || typeof document === 'undefined') {
        return {image, width: sourceWidth, height: sourceHeight, plan: {...plan, needsTransform: false}, dispose: () => undefined};
    }
    const canvas = document.createElement('canvas');
    const totalWidth = plan.width + plan.padding * 2;
    const totalHeight = plan.height + plan.padding * 2;
    canvas.width = totalWidth;
    canvas.height = totalHeight;
    let context: CanvasRenderingContext2D | null = null;
    try {
        context = canvas.getContext('2d');
    } catch {
        context = null;
    }
    if (!context) {
        canvas.width = 0;
        canvas.height = 0;
        return {image, width: sourceWidth, height: sourceHeight, plan: {...plan, needsTransform: false}, dispose: () => undefined};
    }
    try {
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, totalWidth, totalHeight);
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = 'high';
        context.drawImage(source, 0, 0, sourceWidth, sourceHeight, plan.padding, plan.padding, plan.width, plan.height);
        const encoded = canvas.toDataURL('image/png');
        return {
            image: encoded,
            width: totalWidth,
            height: totalHeight,
            plan,
            canvas,
            dispose: () => {
                canvas.width = 0;
                canvas.height = 0;
            },
        };
    } catch {
        canvas.width = 0;
        canvas.height = 0;
        return {image, width: sourceWidth, height: sourceHeight, plan: {...plan, needsTransform: false}, dispose: () => undefined};
    }
}

/**
 * 异步 OCR 预处理入口：优先使用零编码 `createImageBitmap(canvas)` 传递预处理像素，
 * 避免 `canvas.toDataURL('image/png')` 的主线程同步 PNG 压缩开销；不可用或失败时透明回退 DataURL。
 */
export async function preparePreprocessedOcrInputAsync(
    image: string,
    source: HTMLImageElement | undefined,
    sourceWidth: number,
    sourceHeight: number,
    profile: OcrPreprocessProfile,
    documentLayout: DocumentOcrLayout = 'auto',
): Promise<PreprocessedOcrInput> {
    const plan = planOcrPreprocess(sourceWidth, sourceHeight, profile, documentLayout);
    if (!plan.needsTransform || !source || typeof document === 'undefined') {
        return {image, width: sourceWidth, height: sourceHeight, plan: {...plan, needsTransform: false}, dispose: () => undefined};
    }
    const canvas = document.createElement('canvas');
    const totalWidth = plan.width + plan.padding * 2;
    const totalHeight = plan.height + plan.padding * 2;
    canvas.width = totalWidth;
    canvas.height = totalHeight;
    let context: CanvasRenderingContext2D | null = null;
    try {
        context = canvas.getContext('2d');
    } catch {
        context = null;
    }
    if (!context) {
        canvas.width = 0;
        canvas.height = 0;
        return {image, width: sourceWidth, height: sourceHeight, plan: {...plan, needsTransform: false}, dispose: () => undefined};
    }
    try {
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, totalWidth, totalHeight);
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = 'high';
        context.drawImage(source, 0, 0, sourceWidth, sourceHeight, plan.padding, plan.padding, plan.width, plan.height);
        if (typeof globalThis.createImageBitmap === 'function') {
            try {
                const imageBitmap = await globalThis.createImageBitmap(canvas);
                canvas.width = 0;
                canvas.height = 0;
                return {
                    image,
                    width: totalWidth,
                    height: totalHeight,
                    plan,
                    imageBitmap,
                    dispose: () => {
                        imageBitmap.close();
                    },
                };
            } catch {
                // 回退到同步 PNG DataURL 编码路径。
            }
        }
        const encoded = canvas.toDataURL('image/png');
        return {
            image: encoded,
            width: totalWidth,
            height: totalHeight,
            plan,
            canvas,
            dispose: () => {
                canvas.width = 0;
                canvas.height = 0;
            },
        };
    } catch {
        canvas.width = 0;
        canvas.height = 0;
        return {image, width: sourceWidth, height: sourceHeight, plan: {...plan, needsTransform: false}, dispose: () => undefined};
    }
}

/** 生成紧凑双通道 FNV-1a 图像指纹，避免将数 MB 的 base64 data URL 直接存入 LRU Map 键。 */
export function hashOcrImageKey(image: string): string {
    const length = image.length;
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    // 对超长 base64 均匀采样并完整覆盖首尾各 256 字符，保持 O(1) 有界开销与高区分度。
    const step = length > 16_384 ? Math.max(1, Math.floor(length / 4096)) : 1;
    for (let i = 0; i < length; i += step) {
        const code = image.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 0x01000193);
        h2 = Math.imul(h2 ^ ((code << 7) | (i & 0x7f)), 0x85ebca6b);
    }
    const headEnd = Math.min(length, 256);
    for (let i = 0; i < headEnd; i++) {
        h1 = Math.imul(h1 ^ image.charCodeAt(i), 0x01000193);
    }
    const tailStart = Math.max(headEnd, length - 256);
    for (let i = tailStart; i < length; i++) {
        h2 = Math.imul(h2 ^ image.charCodeAt(i), 0x85ebca6b);
    }
    return `${length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}
