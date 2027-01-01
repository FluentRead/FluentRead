/**
 * @file src/features/image-translation/inpainting/alphaProtection.ts
 * 文件职责：为统一背景修复管线提供不透明页快速跳过能力与低透明度像素保护区冻结计算，防止修补阶段擦穿透明抠图或水印边缘。
 * 主要内容：在调用方已确认 `isOpaquePage` 时零像素读取直接返回 `undefined`；否则沿用有界外周 alpha 核验与扫描线区间合并算法，产出按行有序的非重叠保护行段 `runs` 与冻结矩形 `rectangles`；严格模式对未确认或触边区域仅接纳全不透明像素并在违例时抛出 `AlphaProtectionError`；同时提供二分点查、包围框相交判断与透明洞切分辅助。
 * 模块边界：仅依赖 `core/sceneIr` 纯类型，不依赖 DOM、Canvas、ONNX 运行时或 `services/*` 旧模块，也不复制或修改输入 RGBA 缓冲。
 */
import type {ImageBox} from '../core/sceneIr';

/** 按行组织的低透明度保护区描述符，供修补写入与背景采样快速排除受保护像素。 */
export interface AlphaProtection {
    /** 每 3 个值依次表示 `y`、`x0`、`x1`（半开区间），同行区间互不重叠且不相邻。 */
    readonly runs: Uint16Array;
    /** 长度 `height + 1`，记录每一行在 `runs` 三元组中的起止索引。 */
    readonly rowStarts: Uint32Array;
    /** 合并纵向相邻同跨度行段后生成的冻结矩形列表。 */
    readonly rectangles: readonly Readonly<ImageBox>[];
}

/** 透明保护预算耗尽或严格模式下写入范围含未确认透明度时抛出的错误。 */
export class AlphaProtectionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AlphaProtectionError';
    }
}

/** 构建透明保护区时使用的最小区域输入结构。 */
export interface AlphaRegionInput {
    readonly bbox: ImageBox;
    readonly sourceBoxes?: readonly ImageBox[];
    readonly preserveSource?: boolean;
}

/** 透明保护扫描与切分选项。 */
export interface AlphaProtectionOptions<T extends AlphaRegionInput = AlphaRegionInput> {
    /** 若上游布局分析已确认整页所有像素不透明，则直接跳过 alpha 扫描。 */
    readonly isOpaquePage?: boolean;
    /** 严格模式：对未确认外周或触边区域要求内部所有像素 `alpha === 255`。 */
    readonly requireConfirmedTransparency?: boolean;
    /** 自定义区域待核验框集合；默认取 `region.sourceBoxes ?? [region.bbox]`。 */
    readonly resolveBoxes?: (region: T, width: number, height: number) => readonly ImageBox[];
}

/** 保护矩形切分时的工作量预算。 */
export interface AlphaLayoutBudget {
    remaining: number;
}

const MAX_DIMENSION = 8192;
const MAX_PIXELS = 16_777_216;
const MAX_BOXES = 8192;
const MAX_WORK = 8_388_608;
const MAX_RUNS = 65_536;
const MAX_RECTS = 4096;
const MAX_LAYOUT_RECTS = 64;

const trustedRectangles = new WeakSet<readonly Readonly<ImageBox>[]>();

function exhausted(): AlphaProtectionError {
    return new AlphaProtectionError('透明图案保护区超出计算预算，已保留原图');
}

function unavailable(): AlphaProtectionError {
    return new AlphaProtectionError('写入范围包含无法确认的透明像素，已保留原图');
}

/** 检查矩形列表是否由本模块生成并冻结，拒绝外部伪造或代理对象。 */
export function isTrustedAlphaRectangles(rectangles: readonly Readonly<ImageBox>[]): boolean {
    return trustedRectangles.has(rectangles);
}

function defaultResolveBoxes(region: AlphaRegionInput): readonly ImageBox[] {
    return region.sourceBoxes ?? [region.bbox];
}

function isValidBox(box: ImageBox, width: number, height: number): boolean {
    return Number.isSafeInteger(box.x0)
        && Number.isSafeInteger(box.y0)
        && Number.isSafeInteger(box.x1)
        && Number.isSafeInteger(box.y1)
        && box.x0 >= 0
        && box.y0 >= 0
        && box.x1 <= width
        && box.y1 <= height
        && box.x1 > box.x0
        && box.y1 > box.y0;
}

/**
 * 规划统一背景修复所需的低透明度保护区。
 * 当 `options.isOpaquePage === true` 时执行零读取快速跳过，避免在大图上重复扫描 alpha 通道。
 */
export function planAlphaProtection<T extends AlphaRegionInput>(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    regions: readonly T[],
    options: AlphaProtectionOptions<T> = {},
): AlphaProtection | undefined {
    if (options.isOpaquePage === true) return undefined;

    if (
        !Number.isSafeInteger(width)
        || !Number.isSafeInteger(height)
        || width <= 0
        || height <= 0
        || width > MAX_DIMENSION
        || height > MAX_DIMENSION
        || width * height > MAX_PIXELS
        || pixels.length < width * height * 4
    ) {
        if (options.requireConfirmedTransparency) throw unavailable();
        return undefined;
    }

    const resolveBoxes = options.resolveBoxes ?? defaultResolveBoxes;
    const unique = new Map<string, ImageBox & {alpha: number}>();
    const alphaCache = new Map<string, number | undefined>();
    let work = 0;
    let boxCount = 0;
    let footprintCount = 0;

    for (const region of regions) {
        boxCount += region.sourceBoxes?.length ?? 1;
        if (boxCount > MAX_BOXES) throw exhausted();

        const boxes = resolveBoxes(region, width, height);
        if (options.requireConfirmedTransparency) {
            footprintCount += boxes.length;
            if (footprintCount > MAX_BOXES) throw exhausted();
            if (boxes.some(box => !isValidBox(box, width, height))) throw unavailable();
        }

        let regionAlpha: number | undefined;
        let valid = boxes.length > 0;
        for (const box of boxes) {
            if (!isValidBox(box, width, height) || box.x0 === 0 || box.y0 === 0 || box.x1 === width || box.y1 === height) {
                valid = false;
                break;
            }
            const key = `${box.x0},${box.y0},${box.x1},${box.y1}`;
            let value = alphaCache.get(key);
            if (!alphaCache.has(key)) {
                work += 2 * (box.x1 - box.x0 + 2) + 2 * (box.y1 - box.y0);
                if (work > MAX_WORK) throw exhausted();
                const seed = pixels[((box.y0 - 1) * width + box.x0 - 1) * 4 + 3];
                let uniform = true;
                for (let x = box.x0 - 1; x <= box.x1 && uniform; x += 1) {
                    if (
                        pixels[((box.y0 - 1) * width + x) * 4 + 3] !== seed
                        || pixels[(box.y1 * width + x) * 4 + 3] !== seed
                    ) {
                        uniform = false;
                    }
                }
                for (let y = box.y0; y < box.y1 && uniform; y += 1) {
                    if (
                        pixels[(y * width + box.x0 - 1) * 4 + 3] !== seed
                        || pixels[(y * width + box.x1) * 4 + 3] !== seed
                    ) {
                        uniform = false;
                    }
                }
                value = uniform ? seed : undefined;
                alphaCache.set(key, value);
            }
            if (value === undefined || (regionAlpha !== undefined && regionAlpha !== value)) {
                valid = false;
                break;
            }
            regionAlpha = value;
        }

        // 256 是哨兵阈值：严格模式下未确认外周的写入区域必须全为 alpha === 255。
        const threshold = valid && regionAlpha !== undefined
            ? regionAlpha
            : options.requireConfirmedTransparency
                ? 256
                : undefined;
        if (threshold !== undefined && threshold > 0) {
            for (const box of boxes) {
                unique.set(`${box.x0},${box.y0},${box.x1},${box.y1},${threshold}`, {...box, alpha: threshold});
            }
        }
    }

    if (unique.size === 0) return undefined;

    const events = new Map<number, Array<{box: ImageBox & {alpha: number}; add: boolean}>>();
    for (const box of unique.values()) {
        let enter = events.get(box.y0);
        if (!enter) {
            enter = [];
            events.set(box.y0, enter);
        }
        enter.push({box, add: true});
        let leave = events.get(box.y1);
        if (!leave) {
            leave = [];
            events.set(box.y1, leave);
        }
        leave.push({box, add: false});
    }

    const ys = Array.from(events.keys()).sort((a, b) => a - b);
    const active = new Set<ImageBox & {alpha: number}>();
    const values: number[] = [];
    const levels = new Uint16Array(257);

    for (let band = 0; band < ys.length - 1; band += 1) {
        const y0 = ys[band];
        const y1 = ys[band + 1];
        for (const event of events.get(y0)!) {
            if (event.add) active.add(event.box);
            else active.delete(event.box);
        }
        work += active.size * 2;
        if (work > MAX_WORK) throw exhausted();

        const xs = Array.from(active)
            .flatMap(box => [
                {x: box.x0, alpha: box.alpha, add: 1},
                {x: box.x1, alpha: box.alpha, add: -1},
            ])
            .sort((a, b) => a.x - b.x);

        const spans: Array<{x0: number; x1: number; alpha: number}> = [];
        let maximum = 0;
        let lastX = 0;
        for (let i = 0; i < xs.length;) {
            const x = xs[i].x;
            if (maximum > 0 && x > lastX) {
                spans.push({x0: lastX, x1: x, alpha: maximum});
            }
            while (i < xs.length && xs[i].x === x) {
                const entry = xs[i++];
                levels[entry.alpha] += entry.add;
                if (entry.add > 0 && entry.alpha > maximum) maximum = entry.alpha;
            }
            while (maximum > 0 && levels[maximum] === 0) maximum -= 1;
            lastX = x;
        }

        for (let y = y0; y < y1; y += 1) {
            let start = -1;
            let end = 0;
            const rowBase = y * width * 4;
            const flush = (): void => {
                if (start >= 0) {
                    values.push(y, start, end);
                    if (values.length / 3 > MAX_RUNS) throw exhausted();
                    start = -1;
                }
            };
            for (const span of spans) {
                if (start >= 0 && span.x0 !== end) flush();
                for (let x = span.x0; x < span.x1; x += 1) {
                    const alpha = pixels[rowBase + x * 4 + 3];
                    if (span.alpha === 256) {
                        if (alpha !== 255) throw unavailable();
                        flush();
                    } else if (alpha < span.alpha) {
                        if (start < 0) start = x;
                        end = x + 1;
                    } else {
                        flush();
                    }
                }
            }
            flush();
        }
    }

    if (values.length === 0) return undefined;

    const runs = Uint16Array.from(values);
    const runCount = runs.length / 3;
    const rowStarts = new Uint32Array(height + 1);
    const rectangles: Array<{x0: number; y0: number; x1: number; y1: number}> = [];
    let cursor = 0;
    let previous = new Map<number, {x0: number; y0: number; x1: number; y1: number}>();
    let next = new Map<number, {x0: number; y0: number; x1: number; y1: number}>();

    for (let y = 0; y < height; y += 1) {
        rowStarts[y] = cursor;
        if (cursor >= runCount || runs[cursor * 3] !== y) {
            if (previous.size > 0) previous.clear();
            continue;
        }
        next.clear();
        while (cursor < runCount && runs[cursor * 3] === y) {
            const x0 = runs[cursor * 3 + 1];
            const x1 = runs[cursor * 3 + 2];
            const key = (x0 << 16) | x1;
            let rect = previous.get(key);
            if (rect) {
                rect.y1 = y + 1;
            } else {
                rect = {x0, y0: y, x1, y1: y + 1};
                rectangles.push(rect);
                if (rectangles.length > MAX_RECTS) throw exhausted();
            }
            next.set(key, rect);
            cursor += 1;
        }
        const swap = previous;
        previous = next;
        next = swap;
    }
    rowStarts[height] = cursor;

    for (const rect of rectangles) Object.freeze(rect);
    Object.freeze(rectangles);
    trustedRectangles.add(rectangles);
    return {runs, rowStarts, rectangles};
}

/** 行内二分查询某个像素坐标是否落入已冻结的低透明度保护区。 */
export function isAlphaProtected(
    protection: AlphaProtection | undefined,
    x: number,
    y: number,
): boolean {
    if (!protection || y < 0 || y + 1 >= protection.rowStarts.length) return false;
    let low = protection.rowStarts[y];
    let high = protection.rowStarts[y + 1];
    while (low < high) {
        const mid = (low + high) >>> 1;
        const start = protection.runs[mid * 3 + 1];
        const end = protection.runs[mid * 3 + 2];
        if (x < start) high = mid;
        else if (x >= end) low = mid + 1;
        else return true;
    }
    return false;
}

/** 判断任一目标框（含外扩边距）是否与保护矩形集合相交。 */
export function regionTouchesAlphaProtection(
    protection: AlphaProtection | undefined,
    boxes: readonly ImageBox[],
    border = 0,
): boolean {
    if (!protection) return false;
    const sorted = trustedRectangles.has(protection.rectangles);
    for (const box of boxes) {
        const xMin = box.x0 - border;
        const xMax = box.x1 + border;
        const yMin = box.y0 - border;
        const yMax = box.y1 + border;
        for (const hole of protection.rectangles) {
            if (hole.y0 >= yMax) {
                if (sorted) break;
                continue;
            }
            if (hole.x0 < xMax && xMin < hole.x1 && yMin < hole.y1) {
                return true;
            }
        }
    }
    return false;
}

/** 围绕保护矩形切分目标框，返回不含任何保护像素且未被其他候选完整包含的可用矩形。 */
export function clearAlphaProtectedRects(
    protection: Pick<AlphaProtection, 'rectangles'>,
    box: ImageBox,
    budget: AlphaLayoutBudget = {remaining: 1_048_576},
): ImageBox[] {
    const sorted = trustedRectangles.has(protection.rectangles);
    let available: ImageBox[] = [box];
    for (const hole of protection.rectangles) {
        if (--budget.remaining < 0) throw exhausted();
        if (hole.y0 >= box.y1) {
            if (sorted) break;
            continue;
        }
        if (hole.x1 <= box.x0 || hole.x0 >= box.x1 || hole.y1 <= box.y0) continue;
        const next: ImageBox[] = [];
        const add = (candidate: ImageBox): void => {
            const contains = (a: ImageBox, b: ImageBox): boolean => (
                a.x0 <= b.x0 && a.y0 <= b.y0 && a.x1 >= b.x1 && a.y1 >= b.y1
            );
            for (const existing of next) {
                if (--budget.remaining < 0) throw exhausted();
                if (contains(existing, candidate)) return;
            }
            for (let i = next.length - 1; i >= 0; i -= 1) {
                if (--budget.remaining < 0) throw exhausted();
                if (contains(candidate, next[i])) next.splice(i, 1);
            }
            next.push(candidate);
        };
        for (const rect of available) {
            if (--budget.remaining < 0) throw exhausted();
            const ix0 = Math.max(rect.x0, hole.x0);
            const ix1 = Math.min(rect.x1, hole.x1);
            const iy0 = Math.max(rect.y0, hole.y0);
            const iy1 = Math.min(rect.y1, hole.y1);
            if (ix1 <= ix0 || iy1 <= iy0) {
                add(rect);
                continue;
            }
            if (iy0 > rect.y0) add({...rect, y1: iy0});
            if (iy1 < rect.y1) add({...rect, y0: iy1});
            if (ix0 > rect.x0) add({...rect, x1: ix0});
            if (ix1 < rect.x1) add({...rect, x0: ix1});
        }
        if (next.length > MAX_LAYOUT_RECTS) throw exhausted();
        available = next;
    }
    return available;
}
