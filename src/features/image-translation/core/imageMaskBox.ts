/**
 * @file src/features/image-translation/core/imageMaskBox.ts
 * 文件职责：计算普通图片文字修补框的扩边几何、重叠脏矩形归并集合以及保留原文的碰撞检测。
 * 主要内容：复用按行高 10% 夹紧在 [2,4] 像素的扩边规则，导出 imageMaskBoxes 生成逐源框修补矩形、getInpaintDirtyRects 归并相交/相接簇以支持 Canvas 局部上传、以及 imageMaskBoxIntersects 判断扩边后是否接触受保护原文框。
 * 模块边界：仅依赖共享 OcrLine 坐标类型，不含像素修补、透明度扫描、DOM 或模型推理逻辑；不套用漫画字号描边余量，避免核心几何工具反向依赖 inpainting 实现。
 */
import type {OcrLine} from '@/src/shared/image/types';

/** 修补框几何计算所需的最小区域契约，与 ImageTextRegion 结构兼容。 */
export interface ImageMaskBoxRegion {
    readonly text: string;
    readonly bbox: OcrLine['bbox'];
    readonly sourceBoxes?: readonly OcrLine['bbox'][];
}

interface MaskRectangle {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

function unionRect(a: MaskRectangle, b: MaskRectangle): MaskRectangle {
    return {
        left: Math.min(a.left, b.left),
        top: Math.min(a.top, b.top),
        right: Math.max(a.right, b.right),
        bottom: Math.max(a.bottom, b.bottom),
    };
}

function clusterRectangles(rectangles: MaskRectangle[]): MaskRectangle[][] {
    if (rectangles.length <= 1) return rectangles.length === 0 ? [] : [[rectangles[0]]];
    type Member = {rectangle: MaskRectangle; next?: Member};
    type ClusterGroup = {bounds: MaskRectangle; head: Member; tail: Member; order: number};
    let current: ClusterGroup[] = rectangles.map((rect, index) => {
        const node: Member = {rectangle: rect};
        return {bounds: rect, head: node, tail: node, order: index};
    });
    while (current.length > 1) {
        current.sort((a, b) => a.bounds.left - b.bounds.left || a.bounds.top - b.bounds.top);
        const active: ClusterGroup[] = [];
        const finished: ClusterGroup[] = [];
        let merged = false;
        for (const item of current) {
            const group = item;
            let bounds = group.bounds;
            for (let i = 0; i < active.length;) {
                const candidate = active[i];
                const b = candidate.bounds;
                if (b.right < bounds.left) {
                    finished.push(candidate);
                    const last = active.pop()!;
                    if (i < active.length) active[i] = last;
                    continue;
                }
                if (bounds.left > b.right || bounds.right < b.left || bounds.top > b.bottom || bounds.bottom < b.top) {
                    i += 1;
                    continue;
                }
                bounds = unionRect(bounds, b);
                group.bounds = bounds;
                group.tail.next = candidate.head;
                group.tail = candidate.tail;
                if (candidate.order > group.order) group.order = candidate.order;
                const last = active.pop()!;
                if (i < active.length) active[i] = last;
                merged = true;
                i = 0;
            }
            active.push(group);
        }
        if (!merged) {
            current = finished.concat(active);
            break;
        }
        current = finished.concat(active);
    }
    current.sort((a, b) => a.order - b.order);
    return current.map(group => {
        const members: MaskRectangle[] = [];
        for (let member: Member | undefined = group.head; member; member = member.next) members.push(member.rectangle);
        return members;
    });
}

function getMaskRectangle(bbox: OcrLine['bbox'], width: number, height: number): MaskRectangle | undefined {
    const {x0, y0, x1, y1} = bbox;
    if (![x0, y0, x1, y1].every(Number.isFinite)
        || x1 <= x0 || y1 <= y0 || x1 <= 0 || y1 <= 0 || x0 >= width || y0 >= height) {
        return undefined;
    }
    const padding = Math.max(2, Math.min(4, Math.round((y1 - y0) * 0.1)));
    return {
        left: Math.max(0, Math.floor(x0 - padding)),
        top: Math.max(0, Math.floor(y0 - padding)),
        right: Math.min(width, Math.ceil(x1 + padding)),
        bottom: Math.min(height, Math.ceil(y1 + padding)),
    };
}

function applyMaskClamp(rectangle: MaskRectangle, clamp: OcrLine['bbox'] | undefined): MaskRectangle | undefined {
    if (!clamp) return rectangle;
    const left = Math.max(rectangle.left, Math.floor(clamp.x0));
    const top = Math.max(rectangle.top, Math.floor(clamp.y0));
    const right = Math.min(rectangle.right, Math.ceil(clamp.x1));
    const bottom = Math.min(rectangle.bottom, Math.ceil(clamp.y1));
    if (right <= left || bottom <= top) return undefined;
    return {left, top, right, bottom};
}

/** 仅导出普通图原有修补几何，供低 alpha 保护使用；不套用漫画字号描边余量。 */
export function imageMaskBoxes(line: ImageMaskBoxRegion, width: number, height: number): OcrLine['bbox'][] {
    return (line.sourceBoxes ?? [line.bbox]).flatMap(bbox => {
        const rectangle = getMaskRectangle(bbox, width, height);
        return rectangle ? [{x0: rectangle.left, y0: rectangle.top, x1: rectangle.right, y1: rectangle.bottom}] : [];
    });
}

/** 归并待修补区域的最小脏矩形集合，供 Canvas 局部 putImageData 上传使用。 */
export function getInpaintDirtyRects<T extends ImageMaskBoxRegion>(
    lines: readonly T[],
    width: number,
    height: number,
    clamps?: ReadonlyMap<T, OcrLine['bbox']>,
): OcrLine['bbox'][] {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || lines.length === 0) {
        return [];
    }
    const rectangles = lines.flatMap(line => {
        const clamp = clamps?.get(line);
        return (line.sourceBoxes ?? [line.bbox]).map(bbox => {
            const rectangle = getMaskRectangle(bbox, width, height);
            return rectangle ? applyMaskClamp(rectangle, clamp) : undefined;
        });
    }).filter((rectangle): rectangle is MaskRectangle => rectangle !== undefined);
    return clusterRectangles(rectangles).map(group => {
        const bounds = group.reduce(unionRect);
        return {x0: bounds.left, y0: bounds.top, x1: bounds.right, y1: bounds.bottom};
    });
}

/** 使用与实际修补相同的逐行扩边判断是否会碰到需要保留的原文，支持可选夹紧框避免临时对象分配。 */
export function imageMaskBoxIntersects(
    box: OcrLine['bbox'],
    width: number,
    height: number,
    target: OcrLine['bbox'],
    clamp?: OcrLine['bbox'],
): boolean {
    const raw = getMaskRectangle(box, width, height);
    const rectangle = raw ? applyMaskClamp(raw, clamp) : undefined;
    return !!rectangle && rectangle.left < target.x1 && target.x0 < rectangle.right
        && rectangle.top < target.y1 && target.y0 < rectangle.bottom;
}
