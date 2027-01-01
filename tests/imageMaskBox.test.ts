/**
 * @file tests/imageMaskBox.test.ts
 * 文件职责：验证 core/imageMaskBox.ts 中普通图片修补框扩边、重叠脏矩形簇归并、夹紧裁剪与原文碰撞检测。
 * 主要内容：覆盖无效/越界框过滤、按行高夹紧的 2–4px 扩边、多簇扫描线迭代合并（含扩张后二次合并与无合并早退）、applyMaskClamp 合法与空交集裁剪以及 imageMaskBoxIntersects 全部方位分离判定。
 * 模块边界：仅测纯几何工具，不触及像素修补、DOM 或推理运行时。
 */
import {describe, expect, it} from 'vitest';
import {
    getInpaintDirtyRects,
    imageMaskBoxIntersects,
    imageMaskBoxes,
    type ImageMaskBoxRegion,
} from '@/src/features/image-translation/core/imageMaskBox';

const region = (x0: number, y0: number, x1: number, y1: number, sourceBoxes?: ImageMaskBoxRegion['sourceBoxes']): ImageMaskBoxRegion => ({
    text: 'text',
    bbox: {x0, y0, x1, y1},
    ...(sourceBoxes !== undefined ? {sourceBoxes} : {}),
});

describe('core/imageMaskBox', () => {
    it('computes clamped 2-4px padded mask boxes and skips invalid/out-of-bounds boxes', () => {
        expect(imageMaskBoxes(region(10, 10, 40, 40), 64, 48)).toEqual([{x0: 7, y0: 7, x1: 43, y1: 43}]);
        expect(imageMaskBoxes(region(10, 10, 40, 14), 64, 48)).toEqual([{x0: 8, y0: 8, x1: 42, y1: 16}]);
        expect(imageMaskBoxes(region(10, 10, 40, 80), 64, 100)).toEqual([{x0: 6, y0: 6, x1: 44, y1: 84}]);
        expect(imageMaskBoxes(region(10, 10, 40, 40, [
            {x0: -1, y0: 0, x1: 4, y1: 4},
            {x0: 60, y0: 44, x1: 68, y1: 52},
            {x0: Number.NaN, y0: 0, x1: 1, y1: 1},
            {x0: 10, y0: 10, x1: 10, y1: 20},
            {x0: 10, y0: 20, x1: 20, y1: 20},
            {x0: -10, y0: 0, x1: 0, y1: 10},
            {x0: 0, y0: -10, x1: 10, y1: 0},
            {x0: 64, y0: 0, x1: 70, y1: 10},
            {x0: 0, y0: 48, x1: 10, y1: 55},
        ]), 64, 48)).toEqual([
            {x0: 0, y0: 0, x1: 6, y1: 6},
            {x0: 58, y0: 42, x1: 64, y1: 48},
        ]);
        expect(imageMaskBoxes(region(10, 10, 40, 40, []), 64, 48)).toEqual([]);
    });

    it('merges overlapping/adjacent dirty rects including chained multi-pass convergence and respects clamps', () => {
        expect(getInpaintDirtyRects([], 60, 40)).toEqual([]);
        expect(getInpaintDirtyRects([region(10, 10, 20, 20)], 0, 40)).toEqual([]);
        expect(getInpaintDirtyRects([region(10, 10, 20, 20)], 60, 0)).toEqual([]);
        expect(getInpaintDirtyRects([region(10, 10, 20, 20)], 1.5, 40)).toEqual([]);
        expect(getInpaintDirtyRects([region(10, 10, 20, 20)], 60, 1.5)).toEqual([]);
        expect(getInpaintDirtyRects([region(Number.NaN, 10, 20, 20)], 60, 40)).toEqual([]);
        // Single box path
        expect(getInpaintDirtyRects([region(10, 10, 20, 20)], 60, 40)).toEqual([{x0: 8, y0: 8, x1: 22, y1: 22}]);
        // Disjoint boxes trigger early break when no merge occurs (including top/bottom separation and finished flush)
        expect(getInpaintDirtyRects([
            region(5, 5, 10, 10),
            region(5, 30, 10, 35),
            region(40, 5, 50, 10),
        ], 60, 40)).toEqual([
            {x0: 3, y0: 3, x1: 12, y1: 12},
            {x0: 3, y0: 28, x1: 12, y1: 37},
            {x0: 38, y0: 3, x1: 52, y1: 12},
        ]);
        // Overlapping chain covering active pop (both mid-array and tail), order update, finished flush, and second-pass merge
        expect(getInpaintDirtyRects([
            region(20, 10, 30, 20),
            region(20, 40, 30, 50),
            region(40, 10, 50, 20),
            region(26, 15, 44, 25),
            region(90, 10, 100, 20),
        ], 120, 80)).toEqual([
            {x0: 18, y0: 38, x1: 32, y1: 52},
            {x0: 18, y0: 8, x1: 52, y1: 27},
            {x0: 88, y0: 8, x1: 102, y1: 22},
        ]);
        // Clamps: partial intersection and disjoint drop
        const clamped = region(10, 10, 30, 30);
        const dropped = region(10, 10, 20, 20);
        const clamps = new Map<ImageMaskBoxRegion, {x0: number; y0: number; x1: number; y1: number}>([
            [clamped, {x0: 12, y0: 14, x1: 26, y1: 28}],
            [dropped, {x0: 40, y0: 40, x1: 50, y1: 50}],
        ]);
        expect(getInpaintDirtyRects([clamped, dropped], 60, 40, clamps)).toEqual([{x0: 12, y0: 14, x1: 26, y1: 28}]);
        expect(getInpaintDirtyRects([dropped], 60, 40, new Map([[dropped, {x0: 10, y0: 40, x1: 20, y1: 50}]]))).toEqual([]);
        // Same-left tie-breaker sorting + merging where lower candidate stays in active
        expect(getInpaintDirtyRects([
            region(10, 50, 20, 60),
            region(10, 10, 20, 20),
            region(15, 10, 25, 20),
            region(12, 10, 22, 55),
        ], 100, 100)).toEqual([{x0: 8, y0: 6, x1: 27, y1: 62}]);
    });

    it('checks intersection using the same padded mask rectangle across all axes', () => {
        const box = {x0: 10, y0: 10, x1: 20, y1: 20};
        expect(imageMaskBoxIntersects(box, 60, 40, {x0: 15, y0: 15, x1: 25, y1: 25})).toBe(true);
        expect(imageMaskBoxIntersects({x0: Number.NaN, y0: 10, x1: 20, y1: 20}, 60, 40, {x0: 15, y0: 15, x1: 25, y1: 25})).toBe(false);
        expect(imageMaskBoxIntersects(box, 60, 40, {x0: 0, y0: 10, x1: 8, y1: 20})).toBe(false);
        expect(imageMaskBoxIntersects(box, 60, 40, {x0: 22, y0: 10, x1: 40, y1: 20})).toBe(false);
        expect(imageMaskBoxIntersects(box, 60, 40, {x0: 10, y0: 0, x1: 20, y1: 8})).toBe(false);
        expect(imageMaskBoxIntersects(box, 60, 40, {x0: 10, y0: 22, x1: 20, y1: 35})).toBe(false);
        // Optional clamp restricts mask box without allocating intermediate structures
        expect(imageMaskBoxIntersects(box, 60, 40, {x0: 21, y0: 10, x1: 26, y1: 20}, {x0: 0, y0: 0, x1: 20, y1: 40})).toBe(false);
        expect(imageMaskBoxIntersects(box, 60, 40, {x0: 15, y0: 10, x1: 20, y1: 20}, {x0: 10, y0: 10, x1: 20, y1: 20})).toBe(true);
        expect(imageMaskBoxIntersects(box, 60, 40, {x0: 15, y0: 10, x1: 20, y1: 20}, {x0: 30, y0: 30, x1: 40, y1: 40})).toBe(false);
    });
});
