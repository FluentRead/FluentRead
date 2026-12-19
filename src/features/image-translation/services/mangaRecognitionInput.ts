/**
 * @file src/features/image-translation/services/mangaRecognitionInput.ts
 * 文件职责：在锁定的 PaddleOCR 批处理输入中保留三个颜色通道，同时复用原裁切、缩放、排序和解码。
 * 主要内容：借用 SDK 一次读回的独占像素，和旧红通道增强共享每页两百万像素准入；按原读回索引关联稳定宽度排序的批次，完整校验原 RRR 与边缘补齐后才原地改写既有张量；每批进入原生推理前释放像素引用，可向同步只读观察者借出一次已准入读回，并在释放后返回同一稳定分批的数字身份凭据；未知关联保守失败并保存同一异常首因。
 * 模块边界：纯输入适配，不导入 SDK 私有函数、不访问模型或全局 Tensor，不新增画布、读回、会话或重试；BGR 为依据上游配置的候选，导出模型的语义和实际质量须独立验证。
 */
import {createMangaOcrColorAdapter, createMangaOcrColorAdmission, type MangaOcrColorAdapter, type MangaOcrColorImage} from './mangaOcrColor';

export const MANGA_RECOGNITION_INPUT_RECORDS = 8192;
export const RECOGNITION_TARGET_HEIGHT = 48;
export const RECOGNITION_MIN_CROP_WIDTH = 8;
export const RECOGNITION_BATCH_WIDTH_BUCKET = 64;
export const RECOGNITION_DEFAULT_MAX_WIDTH = 4096;
export const RECOGNITION_DEFAULT_MAX_WIDTH_RATIO = 1.5;
const INV_127_5 = 1 / 127.5;

export interface DirectRecognitionBox {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}
export interface DirectRecognitionBatchOptions {
    readonly batchSize?: number;
    readonly widthBucket?: number;
    readonly maxWidth?: number;
    readonly maxWidthRatio?: number;
    readonly order?: 'bgr' | 'rgb';
    readonly rotateVerticalCrops?: boolean;
    readonly boxOffsetX?: number;
    readonly boxOffsetY?: number;
    readonly observer?: MangaRecognitionInputObserver;
}
export interface DirectRecognitionBatch {
    readonly data: Float32Array;
    readonly dims: readonly [number, 3, 48, number];
    readonly receipt: MangaRecognitionBatchReceipt;
    readonly darkBackgrounds: readonly boolean[];
}

/** 将识别批宽向上对齐到固定桶宽（默认 64px），减少 WebGPU 动态形状重编译，且永不截断超过上限的宽行。 */
export function snapRecognitionBatchWidth(
    maxWidth: number,
    bucket = RECOGNITION_BATCH_WIDTH_BUCKET,
    maxAllowedWidth = RECOGNITION_DEFAULT_MAX_WIDTH,
): number {
    const width = Math.max(RECOGNITION_MIN_CROP_WIDTH, Math.ceil(maxWidth));
    const step = Math.max(1, Math.floor(bucket));
    const snapped = Math.ceil(width / step) * step;
    return width > maxAllowedWidth ? width : Math.min(maxAllowedWidth, snapped);
}

/** 零画布直读整图 RGBA：单遍双线性缩放、旋转竖框、计算边界极性并写入 64px 桶对齐的 CHW BGR/RGB 批张量。 */
export function buildDirectRecognitionBatches(
    sourcePixels: Uint8ClampedArray,
    sourceWidth: number,
    sourceHeight: number,
    boxes: readonly DirectRecognitionBox[],
    options: DirectRecognitionBatchOptions = {},
): DirectRecognitionBatch[] {
    if (!Number.isSafeInteger(sourceWidth) || !Number.isSafeInteger(sourceHeight)
        || sourceWidth <= 0 || sourceHeight <= 0 || sourcePixels.length !== sourceWidth * sourceHeight * 4) {
        throw new Error('漫画识别源像素无效');
    }
    const batchSize = Math.max(1, Math.floor(options.batchSize ?? 16));
    const widthBucket = options.widthBucket ?? RECOGNITION_BATCH_WIDTH_BUCKET;
    const maxAllowedWidth = options.maxWidth ?? RECOGNITION_DEFAULT_MAX_WIDTH;
    const maxWidthRatio = Math.max(1, options.maxWidthRatio ?? RECOGNITION_DEFAULT_MAX_WIDTH_RATIO);
    const order = options.order ?? 'bgr';
    const rotateVerticalCrops = options.rotateVerticalCrops ?? true;
    const boxOffsetX = options.boxOffsetX ?? 0;
    const boxOffsetY = options.boxOffsetY ?? 0;
    const observer = options.observer;
    const c0 = order === 'bgr' ? 2 : 0;
    const c2 = order === 'bgr' ? 0 : 2;

    interface PlannedCrop {
        readIndex: number;
        x0: number;
        y0: number;
        cw: number;
        ch: number;
        rotated: boolean;
        resizedWidth: number;
    }
    const planned: PlannedCrop[] = [];
    for (let index = 0; index < boxes.length; index++) {
        const box = boxes[index];
        const x0 = Math.max(0, Math.floor(box.x + boxOffsetX));
        const y0 = Math.max(0, Math.floor(box.y + boxOffsetY));
        const x1 = Math.min(sourceWidth, Math.ceil(box.x + boxOffsetX + box.width));
        const y1 = Math.min(sourceHeight, Math.ceil(box.y + boxOffsetY + box.height));
        const cw = x1 - x0;
        const ch = y1 - y0;
        if (cw <= 0 || ch <= 0) continue;
        const rotated = rotateVerticalCrops && ch >= cw * 1.5;
        const rotW = rotated ? ch : cw;
        const rotH = rotated ? cw : ch;
        const resizedWidth = Math.max(RECOGNITION_MIN_CROP_WIDTH, Math.round(RECOGNITION_TARGET_HEIGHT * rotW / rotH));
        planned.push({readIndex: planned.length, x0, y0, cw, ch, rotated, resizedWidth});
    }
    if (!planned.length) return [];

    const sorted = [...planned].sort((a, b) => a.resizedWidth - b.resizedWidth || a.readIndex - b.readIndex);
    const batches: Array<{
        data: Float32Array;
        dims: readonly [number, 3, 48, number];
        receipt: MangaRecognitionBatchReceipt;
        darkBackgrounds: boolean[];
        paddedWidth: number;
        plane: number;
    }> = [];
    const slotBatch = new Int32Array(planned.length);
    const slotRow = new Int32Array(planned.length);

    for (let start = 0; start < sorted.length;) {
        // 限制同批最大/最小裁切宽度比，防止短按钮被宽行过度补齐导致 SVTR 注意力退化与二次计算量暴涨。
        const maxGroupWidth = sorted[start].resizedWidth * maxWidthRatio;
        let end = start + 1;
        while (end < sorted.length && end - start < batchSize && sorted[end].resizedWidth <= maxGroupWidth) end++;
        const chunk = sorted.slice(start, end);
        start = end;
        const maxCropWidth = chunk[chunk.length - 1].resizedWidth;
        const paddedWidth = snapRecognitionBatchWidth(maxCropWidth, widthBucket, maxAllowedWidth);
        const plane = RECOGNITION_TARGET_HEIGHT * paddedWidth;
        const batchIndex = batches.length;
        const readIndices: number[] = [];
        const resizedWidths: number[] = [];
        for (let row = 0; row < chunk.length; row++) {
            const crop = chunk[row];
            readIndices.push(crop.readIndex);
            resizedWidths.push(crop.resizedWidth);
            slotBatch[crop.readIndex] = batchIndex;
            slotRow[crop.readIndex] = row;
        }
        batches.push({
            data: new Float32Array(chunk.length * 3 * plane),
            dims: [chunk.length, 3, RECOGNITION_TARGET_HEIGHT, paddedWidth],
            receipt: {readIndices, resizedWidths, paddedWidth, height: RECOGNITION_TARGET_HEIGHT},
            darkBackgrounds: new Array<boolean>(chunk.length),
            paddedWidth,
            plane,
        });
    }

    let scratch = observer ? new Uint8ClampedArray(0) : undefined;
    const clampAxis = (pos: number, hi: number) => pos <= 0 ? 0 : pos >= hi ? hi : pos;
    // 按严格递增原读序写入各批张量并同步通知 observer，保持与 mangaRecognitionWhitespace 的递增 readIndex 契约一致。
    for (let i = 0; i < planned.length; i++) {
        const crop = planned[i];
        const batch = batches[slotBatch[i]];
        const row = slotRow[i];
        const {data, paddedWidth, plane} = batch;
        const dstW = crop.resizedWidth;
        const neededScratch = dstW * RECOGNITION_TARGET_HEIGHT * 4;
        if (scratch && scratch.length < neededScratch) scratch = new Uint8ClampedArray(neededScratch);
        const base0 = row * 3 * plane;
        const base1 = base0 + plane;
        const base2 = base1 + plane;
        const maxSrcX = crop.cw - 1;
        const maxSrcY = crop.ch - 1;
        const rotW = crop.rotated ? crop.ch : crop.cw;
        const rotH = crop.rotated ? crop.cw : crop.ch;
        const scaleX = rotW / dstW;
        const scaleY = rotH / RECOGNITION_TARGET_HEIGHT;
        let borderLuma = 0;

        for (let dy = 0; dy < RECOGNITION_TARGET_HEIGHT; dy++) {
            const v = (dy + 0.5) * scaleY - 0.5;
            const dstRow = dy * paddedWidth;
            const scratchRow = dy * dstW * 4;
            const isBorderRow = dy === 0 || dy === RECOGNITION_TARGET_HEIGHT - 1;

            for (let dx = 0; dx < dstW; dx++) {
                const u = (dx + 0.5) * scaleX - 0.5;
                const fx = clampAxis(crop.rotated ? maxSrcX - v : u, maxSrcX);
                const fy = clampAxis(crop.rotated ? u : v, maxSrcY);
                const ix0 = Math.floor(fx);
                const iy0 = Math.floor(fy);
                const ix1 = ix0 < maxSrcX ? ix0 + 1 : ix0;
                const iy1 = iy0 < maxSrcY ? iy0 + 1 : iy0;
                const wx = fx - ix0;
                const wy = fy - iy0;
                const w00 = (1 - wx) * (1 - wy);
                const w10 = wx * (1 - wy);
                const w01 = (1 - wx) * wy;
                const w11 = wx * wy;
                const row0 = (crop.y0 + iy0) * sourceWidth;
                const row1 = (crop.y0 + iy1) * sourceWidth;
                const o00 = (row0 + crop.x0 + ix0) * 4;
                const o10 = (row0 + crop.x0 + ix1) * 4;
                const o01 = (row1 + crop.x0 + ix0) * 4;
                const o11 = (row1 + crop.x0 + ix1) * 4;
                const r = sourcePixels[o00] * w00 + sourcePixels[o10] * w10 + sourcePixels[o01] * w01 + sourcePixels[o11] * w11;
                const g = sourcePixels[o00 + 1] * w00 + sourcePixels[o10 + 1] * w10 + sourcePixels[o01 + 1] * w01 + sourcePixels[o11 + 1] * w11;
                const b = sourcePixels[o00 + 2] * w00 + sourcePixels[o10 + 2] * w10 + sourcePixels[o01 + 2] * w01 + sourcePixels[o11 + 2] * w11;
                data[base0 + dstRow + dx] = (c0 === 2 ? b : r) * INV_127_5 - 1;
                data[base1 + dstRow + dx] = g * INV_127_5 - 1;
                data[base2 + dstRow + dx] = (c2 === 0 ? r : b) * INV_127_5 - 1;
                if (isBorderRow) borderLuma += 0.299 * r + 0.587 * g + 0.114 * b;
                if (scratch) {
                    const s = scratchRow + dx * 4;
                    scratch[s] = Math.round(r);
                    scratch[s + 1] = Math.round(g);
                    scratch[s + 2] = Math.round(b);
                    scratch[s + 3] = 255;
                }
            }
            if (dstW < paddedWidth) {
                const last = dstRow + dstW - 1;
                data.fill(data[base0 + last], base0 + dstRow + dstW, base0 + dstRow + paddedWidth);
                data.fill(data[base1 + last], base1 + dstRow + dstW, base1 + dstRow + paddedWidth);
                data.fill(data[base2 + last], base2 + dstRow + dstW, base2 + dstRow + paddedWidth);
            }
        }
        batch.darkBackgrounds[row] = borderLuma < dstW * 2 * 128;
        if (observer && scratch) {
            observer.observeBorrowedRead(i, dstW, RECOGNITION_TARGET_HEIGHT, scratch.subarray(0, neededScratch));
        }
    }
    return batches.map(({data, dims, receipt, darkBackgrounds}) => ({data, dims, receipt, darkBackgrounds}));
}
export interface MangaRecognitionRun {cropCount: number; batchSize: number; enabled: boolean}
/** readIndex 按每次 beginRun 原读序从零开始，含预算拒绝占位；像素只在同步回调内借用，不得改写或保留，元数据仍受调用方页预算约束。 */
export interface MangaRecognitionInputObserver {
    observeBorrowedRead(readIndex: number, width: number, height: number, pixels: Uint8ClampedArray): void;
}
/** 原生 Tensor 仍由调用方构造；这里只交付同一稳定 chunk 的数字身份，不保存 Tensor 或 RGBA。 */
export interface MangaRecognitionBatchReceipt {
    readonly readIndices: readonly number[];
    readonly resizedWidths: readonly number[];
    readonly paddedWidth: number;
    readonly height: 48;
}
interface Crop {width: number; index: number; data?: Uint8ClampedArray}
interface Run {enabled: boolean; count: number; batchSize: number; crops: Crop[]; ordered?: Crop[]; offset: number}

/** 一个实例仅用于串行识别；RGB 参数供固定对照，产品调用使用默认 BGR，不按识别输出选通道。 */
export function createMangaRecognitionInput(order: 'bgr' | 'rgb' = 'bgr', observer?: MangaRecognitionInputObserver) {
    const admission = createMangaOcrColorAdmission(), legacy = createMangaOcrColorAdapter(admission);
    let run: Run | undefined, failure: {error: unknown} | undefined;
    let signal: AbortSignal | undefined, active = false, retainedPixels = 0;
    const fail = (error: unknown) => {failure ??= {error};};
    const mismatch = () => {
        const error = new Error('漫画识别输入批次不匹配，已保留原图');fail(error);throw error;
    };
    const clear = () => {
        if (run) for (const crop of run.crops) crop.data = undefined;
        run = undefined;retainedPixels = 0;
    };
    const adapter: MangaOcrColorAdapter = {
        beginPage(pageSignal) {clear();failure = undefined;signal = pageSignal;active = true;legacy.beginPage(pageSignal);},
        endPage() {clear();failure = undefined;signal = undefined;active = false;legacy.endPage();},
        transform<Image extends MangaOcrColorImage, Result>(width: number, height: number,
            read: () => Image, replace: (image: Image) => Result): Result | undefined {
            const scope = run;
            if (!scope?.enabled) return legacy.transform(width, height, read, replace);
            if (scope.ordered || scope.crops.length >= scope.count || !Number.isSafeInteger(width) || width < 8 || height !== 48) return mismatch();
            const crop: Crop = {width, index: scope.crops.length};scope.crops.push(crop);
            // 未准入行仍保留原序尺寸；预算拒绝时旧流程也不会增强，不能再扣第二份账本。
            const page = admission.take(width, height);
            if (page === undefined) return;
            try {
                const image = read(), data = image.data;
                if (!(data instanceof Uint8ClampedArray) || data.length !== width * height * 4) return mismatch();
                if (scope !== run || !admission.current(page)) return;
                if (observer) {
                    observer.observeBorrowedRead(crop.index, width, height, data);
                    // 同步观察可能触发调用方取消或换页；不能把旧页借用像素重新挂入已清空的队列。
                    if (scope !== run || !admission.current(page)) return;
                }
                crop.data = data;retainedPixels += width * height;
                // 原读回保持完整 RGB，不能先运行只改变 R 的旧增强。
                return replace(image);
            } catch (error) {fail(error);throw error;}
        },
    };
    return {
        adapter,
        fail,
        get retainedPixels() {return retainedPixels;},
        get pendingReads() {return run?.crops.filter(crop => crop.data !== undefined).length ?? 0;},
        beginRun(options: MangaRecognitionRun) {
            if (run) return mismatch();
            failure = undefined;
            run = {enabled: active && options.enabled && Number.isSafeInteger(options.cropCount)
                && options.cropCount > 0 && options.cropCount <= MANGA_RECOGNITION_INPUT_RECORDS
                && Number.isSafeInteger(options.batchSize) && options.batchSize > 0,
                count: options.cropCount, batchSize: options.batchSize, crops: [], offset: 0};
        },
        /** 只接收原 Tensor 构造参数；先验证整批，绝不在失败后留下半批三通道数据。 */
        patchInput(args: readonly unknown[]): MangaRecognitionBatchReceipt | undefined {
            const scope = run;
            if (!scope?.enabled) return;
            if (signal?.aborted) {
                const error = new DOMException('漫画识别已取消', 'AbortError');fail(error);throw error;
            }
            if (failure) throw failure.error;
            const [type, data, dimensions] = args;
            if (args.length !== 3 || type !== 'float32' || !(data instanceof Float32Array) || !Array.isArray(dimensions)
                || dimensions.length !== 4 || !dimensions.every(value => Number.isSafeInteger(value) && value > 0)) return mismatch();
            const [count, channels, height, width] = dimensions;
            if (channels !== 3 || height !== 48 || data.length !== count * channels * height * width
                || scope.crops.length !== scope.count) return mismatch();
            // 6.6 的 preprocessImage 在 await 前同步 resize/read；同宽行以原 read index 保持稳定身份。
            scope.ordered ??= [...scope.crops].sort((a, b) => a.width - b.width || a.index - b.index);
            const chunk = scope.ordered.slice(scope.offset, scope.offset + scope.batchSize);
            if (count !== chunk.length || !chunk.length || width !== Math.max(...chunk.map(crop => crop.width))) return mismatch();
            const plane = height * width;
            if (chunk.some(crop => crop.data !== undefined)) {
                // RRR 相等仅是完整性校验；同 R 异 G/B 的身份来自稳定原索引，而非像素相似。
                for (let row = 0; row < count; row++) {
                    const crop = chunk[row], source = crop.data, base = row * 3 * plane;
                    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
                        const offset = y * width + x, value = data[base + offset];
                        if (!(value >= -1 && value <= 1) || value !== data[base + plane + offset] || value !== data[base + plane * 2 + offset]) return mismatch();
                        if (source && value !== Math.fround(source[(y * crop.width + Math.min(x, crop.width - 1)) * 4] * (1 / 127.5) - 1)) return mismatch();
                    }
                }
                const c0 = order === 'bgr' ? 2 : 0, c2 = order === 'bgr' ? 0 : 2;
                for (let row = 0; row < count; row++) {
                    const crop = chunk[row], source = crop.data;
                    if (!source) continue;
                    const base0 = row * 3 * plane, base1 = base0 + plane, base2 = base1 + plane, cw = crop.width;
                    for (let y = 0; y < height; y++) {
                        const dstRow = y * width, srcRow = y * cw * 4;
                        for (let x = 0, s = srcRow; x < cw; x++, s += 4) {
                            data[base0 + dstRow + x] = source[s + c0] * INV_127_5 - 1;
                            data[base1 + dstRow + x] = source[s + 1] * INV_127_5 - 1;
                            data[base2 + dstRow + x] = source[s + c2] * INV_127_5 - 1;
                        }
                        if (cw < width) {
                            const last = dstRow + cw - 1;
                            data.fill(data[base0 + last], base0 + dstRow + cw, base0 + dstRow + width);
                            data.fill(data[base1 + last], base1 + dstRow + cw, base1 + dstRow + width);
                            data.fill(data[base2 + last], base2 + dstRow + cw, base2 + dstRow + width);
                        }
                    }
                }
            }
            for (const crop of chunk) {
                if (crop.data) retainedPixels -= crop.width * height;
                crop.data = undefined;
            }
            scope.offset += count;
            // 无观察者沿用旧路径且不分配凭据数组；超预算行仍在原 chunk 身份中，不能另外排序或猜来源。
            if (observer) return {readIndices: chunk.map(crop => crop.index), resizedWidths: chunk.map(crop => crop.width), paddedWidth: width, height: 48};
        },
        /** SDK 可吞预处理错误；保存的首因须在 super.run 收尾后以同一对象重抛。 */
        endRun(completed = true) {
            if (completed && !failure && run?.enabled && run.crops.some(crop => crop.data !== undefined)) {
                fail(new Error('漫画识别输入批次不完整，已保留原图'));
            }
            const first = failure;clear();failure = undefined;
            if (first) throw first.error;
        },
    };
}
