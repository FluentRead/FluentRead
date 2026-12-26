/**
 * @file src/features/image-translation/core/colorMath.ts
 * 文件职责：提供图片翻译跨阶段共享的纯 sRGB 相对亮度、对比度与单通道覆盖率墨色混合判定函数。
 * 主要内容：使用 256 项预计算线性亮度查找表实现整数通道零分配亮度读取（getImageRgbLuminanceValues / getImageRgbLuminance），提供基于相对亮度的对比度计算（getImageRgbContrast）以及检验像素是否符合单一前景墨色与局部底色线性抗锯齿混合的纯函数（matchesImageInkScalar / matchesImageSourceInk）。
 * 模块边界：零外部依赖的纯数值模块，不导入渲染、修复或识别子域，不访问 DOM、Canvas 或像素缓冲区生命周期，也不单独构成整页可访问性认证或清字权限。
 */

const SRGB_LINEAR_LUT = new Float64Array(256);
for (let channel = 0; channel < 256; channel++) {
    const value = channel / 255;
    SRGB_LINEAR_LUT[channel] = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function srgbToLinear(channel: number): number {
    const clamped = Math.max(0, Math.min(255, channel));
    const rounded = Math.round(clamped);
    if (clamped === rounded) return SRGB_LINEAR_LUT[rounded];
    const value = clamped / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** 标量 RGB 相对亮度计算，整数通道零分配直查 256 项线性表。 */
export function getImageRgbLuminanceValues(red: number, green: number, blue: number): number {
    return srgbToLinear(red) * 0.2126 + srgbToLinear(green) * 0.7152 + srgbToLinear(blue) * 0.0722;
}

/** 同一源色可预先计算亮度，避免渐变观察重复对前景执行幂运算。 */
export function getImageRgbLuminance(channels: readonly number[]): number {
    return getImageRgbLuminanceValues(channels[0], channels[1], channels[2]);
}

/** 仅比较不透明 RGB 的相对亮度，不把这一个局部数值当作整页可访问性结论。 */
export function getImageRgbContrast(foreground: readonly number[], background: readonly number[]): number {
    const a = getImageRgbLuminance(foreground);
    const b = getImageRgbLuminance(background);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const DEFAULT_INK_TOLERANCE = 1.5;

/** 标量检验三通道是否共享同一 [0,1] 抗锯齿覆盖率，避免逐像素分配数组。 */
export function matchesImageInkScalar(
    pr: number,
    pg: number,
    pb: number,
    br: number,
    bg: number,
    bb: number,
    ir: number,
    ig: number,
    ib: number,
    tolerance = DEFAULT_INK_TOLERANCE,
): boolean {
    let low = 0;
    let high = 1;
    for (let c = 0; c < 3; c++) {
        const delta = c === 0 ? ir - br : c === 1 ? ig - bg : ib - bb;
        const offset = c === 0 ? pr - br : c === 1 ? pg - bg : pb - bb;
        if (delta === 0) {
            if (Math.abs(offset) > tolerance) return false;
            continue;
        }
        const a = (offset - tolerance) / delta;
        const b = (offset + tolerance) / delta;
        low = Math.max(low, Math.min(a, b));
        high = Math.min(high, Math.max(a, b));
        if (low > high) return false;
    }
    return true;
}

/** 每个颜色通道必须共享同一个覆盖率；可供只读样式和识别投影复核，不能证明字形、词界或擦除归属。 */
export function matchesImageSourceInk(
    pixel: readonly number[],
    background: readonly number[],
    ink: readonly number[],
): boolean {
    return matchesImageInkScalar(
        pixel[0],
        pixel[1],
        pixel[2],
        background[0],
        background[1],
        background[2],
        ink[0],
        ink[1],
        ink[2],
    );
}
