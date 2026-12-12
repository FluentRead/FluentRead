/**
 * @file src/features/image-translation/services/directionalTextRepair.ts
 * 文件职责：在普通图片的窄横排清字框内延续由原图四边共同确认的斜向背景。
 * 主要内容：用固定范围的上下边缘搜索位移，再用独立列和左右边缘核对。确认后沿相同方向连接两侧已知颜色，减少斜边被扩散抹平。
 * 模块边界：只处理调用方已经确认独占的局部 RGBA 和完整一像素外周。半透明、位移歧义或预算不足时保持输入，成功仅写原蒙版内的不透明像素。
 */
export const IMAGE_DIRECTIONAL_REPAIR_BUDGET = 262_144;

/** left、top、width、height 包含调用方在清字框外保留的一像素边界。 */
export function repairDirectionalImageBackground(pixels: Uint8ClampedArray, imageWidth: number,
    left: number, top: number, width: number, height: number, budget: {remaining: number}): boolean {
    const area = width * height;
    if (width < 48 || height < 9 || height > 56 || width < height * 2 || area > 16_384) return false;
    const stride = imageWidth * 4, right = width - 1, bottom = height - 1;
    const start = top * stride + left * 4;
    const maxShift = Math.min(32, Math.floor(right / 4), Math.floor(bottom * 1.5));
    const work = width * (2 * maxShift + 3) + area * 4;
    if (work > budget.remaining) return false;
    budget.remaining -= work;

    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        if (pixels[start + y * stride + x * 4 + 3] !== 255) return false;
    }

    // 所有位移用同一跨度搜索，避免靠跳过高对比边缘取得更低误差。
    const compareRows = (shift: number, parity: number) => {
        let error = 0, count = 0;
        for (let x = maxShift + parity; x < width - maxShift; x += 2) {
            const a = start + x * 4, b = start + bottom * stride + (x + shift) * 4;
            for (let c = 0; c < 3; c++) error += Math.abs(pixels[a + c] - pixels[b + c]);
            count++;
        }
        return error / (count * 3);
    };
    const unshifted = compareRows(0, 0);
    if (unshifted < 6) return false;
    const errors = new Float64Array(2 * maxShift + 1);
    let shift = 0, best = unshifted;
    for (let candidate = -maxShift; candidate <= maxShift; candidate++) {
        const error = compareRows(candidate, 0);
        errors[candidate + maxShift] = error;
        if (error < best) { best = error; shift = candidate; }
    }
    if (!shift || best > Math.min(28, unshifted * .7)
        || compareRows(shift, 1) > Math.min(28, compareRows(0, 1) * .7)
        || errors.some((error, index) => Math.abs(index - maxShift - shift) >= 4 && error <= best + .25)) return false;

    const l1 = (a: number, b: number) => Math.abs(pixels[a] - pixels[b])
        + Math.abs(pixels[a + 1] - pixels[b + 1]) + Math.abs(pixels[a + 2] - pixels[b + 2]);
    // 拒绝仅由 1~2px 薄边框/裁切残墨脉冲引发的伪斜向匹配，只接受连续大块斜向区域。
    let sustainedDiffs = 0;
    for (let x = maxShift; x < width - maxShift; x++) {
        const t = start + x * 4, b = t + bottom * stride;
        if (l1(t, b) < 45) continue;
        if ((l1(t, t - 8) <= 36 || l1(t, t + 8) <= 36) && (l1(b, b - 8) <= 36 || l1(b, b + 8) <= 36)) sustainedDiffs++;
    }
    if (sustainedDiffs < 4) return false;

    // 将负位移映射为从左上到右下，四边读取都来自尚未写入的原图。
    const columnStep = shift < 0 ? -4 : 4;
    const upper = shift < 0 ? start + right * 4 : start;
    const lower = upper + bottom * stride, farSide = upper + right * columnStep;
    const slope = Math.abs(shift) / bottom;
    const cleanEdge = (origin: number, step: number, index: number, limit: number, channel: number): number => {
        const o = origin + index * step;
        if (index > 0 && index < limit) {
            const prev = o - step, next = o + step;
            if (l1(prev, next) <= 24 && l1(o, prev) > 36 && l1(o, next) > 36) {
                return (pixels[prev + channel] + pixels[next + channel]) * 0.5;
            }
        }
        return pixels[o + channel];
    };
    const sample = (origin: number, step: number, position: number, limit: number, channel: number) => {
        const index = Math.floor(position), fraction = position - index;
        const value = cleanEdge(origin, step, index, limit, channel);
        return fraction === 0 ? value : value + (cleanEdge(origin, step, index + 1, limit, channel) - value) * fraction;
    };
    let nearError = 0, farError = 0;
    for (let y = 1; y < bottom; y++) for (let c = 0; c < 3; c++) {
        nearError += Math.abs(pixels[upper + y * stride + c] - sample(lower, columnStep, slope * (bottom - y), right, c));
        farError += Math.abs(pixels[farSide + y * stride + c] - sample(upper, columnStep, right - slope * y, right, c));
    }
    const sideLimit = 8 * (bottom - 1) * 3;
    if (nearError > sideLimit || farError > sideLimit) return false;

    for (let y = 1; y < bottom; y++) for (let x = 1; x < right; x++) {
        const before = Math.min(y, x / slope), after = Math.min(bottom - y, (right - x) / slope);
        const weight = before / (before + after);
        const offset = upper + y * stride + x * columnStep;
        for (let c = 0; c < 3; c++) {
            const a = before === y
                ? sample(upper, columnStep, Math.max(0, x - slope * before), right, c)
                : sample(upper, stride, y - before, bottom, c);
            const b = after === bottom - y
                ? sample(lower, columnStep, Math.min(right, x + slope * after), right, c)
                : sample(farSide, stride, y + after, bottom, c);
            pixels[offset + c] = Math.round(a + (b - a) * weight);
        }
    }
    return true;
}
