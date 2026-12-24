/**
 * @file src/core/config/colorUtils.ts
 * 文件职责：提供零依赖的 CSS 颜色解析、十六进制格式化与 WCAG 2.1 对比度计算，替代 `@ctrl/tinycolor` 运行时依赖。
 * 主要内容：支持 CSS 标准命名色（含 `transparent`）、3/4/6/8 位十六进制、`rgb()`/`rgba()` 与 `hsl()`/`hsla()` 解析（含越界通道与 alpha 钳制），输出规范 6/8 位小写 hex 与相对亮度对比度。
 * 模块边界：纯字符串与数值函数，不访问 DOM、存储或网络；拒绝混合逗号/空格等非法语法以保持与历史外观解析契约一致。
 */

export interface ParsedRgbColor {
    readonly r: number;
    readonly g: number;
    readonly b: number;
    a: number;
    readonly ok: boolean;
    readonly format: 'name' | 'hex' | 'rgb' | 'hsl' | 'invalid';
}

const INVALID_COLOR: ParsedRgbColor = Object.freeze({r: 0, g: 0, b: 0, a: 1, ok: false, format: 'invalid'});

const NAMED_COLORS: Readonly<Record<string, string>> = {
    aliceblue: 'f0f8ff', antiquewhite: 'faebd7', aqua: '00ffff', aquamarine: '7fffd4', azure: 'f0ffff',
    beige: 'f5f5dc', bisque: 'ffe4c4', black: '000000', blanchedalmond: 'ffebcd', blue: '0000ff',
    blueviolet: '8a2be2', brown: 'a52a2a', burlywood: 'deb887', cadetblue: '5f9ea0', chartreuse: '7fff00',
    chocolate: 'd2691e', coral: 'ff7f50', cornflowerblue: '6495ed', cornsilk: 'fff8dc', crimson: 'dc143c',
    cyan: '00ffff', darkblue: '00008b', darkcyan: '008b8b', darkgoldenrod: 'b8860b', darkgray: 'a9a9a9',
    darkgreen: '006400', darkgrey: 'a9a9a9', darkkhaki: 'bdb76b', darkmagenta: '8b008b', darkolivegreen: '556b2f',
    darkorange: 'ff8c00', darkorchid: '9932cc', darkred: '8b0000', darksalmon: 'e9967a', darkseagreen: '8fbc8f',
    darkslateblue: '483d8b', darkslategray: '2f4f4f', darkslategrey: '2f4f4f', darkturquoise: '00ced1',
    darkviolet: '9400d3', deeppink: 'ff1493', deepskyblue: '00bfff', dimgray: '696969', dimgrey: '696969',
    dodgerblue: '1e90ff', firebrick: 'b22222', floralwhite: 'fffaf0', forestgreen: '228b22', fuchsia: 'ff00ff',
    gainsboro: 'dcdcdc', ghostwhite: 'f8f8ff', gold: 'ffd700', goldenrod: 'daa520', gray: '808080',
    green: '008000', greenyellow: 'adff2f', grey: '808080', honeydew: 'f0fff0', hotpink: 'ff69b4',
    indianred: 'cd5c5c', indigo: '4b0082', ivory: 'fffff0', khaki: 'f0e68c', lavender: 'e6e6fa',
    lavenderblush: 'fff0f5', lawngreen: '7cfc00', lemonchiffon: 'fffacd', lightblue: 'add8e6', lightcoral: 'f08080',
    lightcyan: 'e0ffff', lightgoldenrodyellow: 'fafad2', lightgray: 'd3d3d3', lightgreen: '90ee90',
    lightgrey: 'd3d3d3', lightpink: 'ffb6c1', lightsalmon: 'ffa07a', lightseagreen: '20b2aa',
    lightskyblue: '87cefa', lightslategray: '778899', lightslategrey: '778899', lightsteelblue: 'b0c4de',
    lightyellow: 'ffffe0', lime: '00ff00', limegreen: '32cd32', linen: 'faf0e6', magenta: 'ff00ff',
    maroon: '800000', mediumaquamarine: '66cdaa', mediumblue: '0000cd', mediumorchid: 'ba55d3',
    mediumpurple: '9370db', mediumseagreen: '3cb371', mediumslateblue: '7b68ee', mediumspringgreen: '00fa9a',
    mediumturquoise: '48d1cc', mediumvioletred: 'c71585', midnightblue: '191970', mintcream: 'f5fffa',
    mistyrose: 'ffe4e1', moccasin: 'ffe4b5', navajowhite: 'ffdead', navy: '000080', oldlace: 'fdf5e6',
    olive: '808000', olivedrab: '6b8e23', orange: 'ffa500', orangered: 'ff4500', orchid: 'da70d6',
    palegoldenrod: 'eee8aa', palegreen: '98fb98', paleturquoise: 'afeeee', palevioletred: 'db7093',
    papayawhip: 'ffefd5', peachpuff: 'ffdab9', peru: 'cd853f', pink: 'ffc0cb', plum: 'dda0dd',
    powderblue: 'b0e0e6', purple: '800080', rebeccapurple: '663399', red: 'ff0000', rosybrown: 'bc8f8f',
    royalblue: '4169e1', saddlebrown: '8b4513', salmon: 'fa8072', sandybrown: 'f4a460', seagreen: '2e8b57',
    seashell: 'fff5ee', sienna: 'a0522d', silver: 'c0c0c0', skyblue: '87ceeb', slateblue: '6a5acd',
    slategray: '708090', slategrey: '708090', snow: 'fffafa', springgreen: '00ff7f', steelblue: '4682b4',
    tan: 'd2b48c', teal: '008080', thistle: 'd8bfd8', tomato: 'ff6347', turquoise: '40e0d0', violet: 'ee82ee',
    wheat: 'f5deb3', white: 'ffffff', whitesmoke: 'f5f5f5', yellow: 'ffff00', yellowgreen: '9acd32',
};

const HEX3_RE = /^#?([\da-f])([\da-f])([\da-f])$/u;
const HEX4_RE = /^#?([\da-f])([\da-f])([\da-f])([\da-f])$/u;
const HEX6_RE = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/u;
const HEX8_RE = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})([\da-f]{2})$/u;
const NUM = '([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+))(%?)';
const RGB_RE = new RegExp(`^rgb\\(\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*\\)$`, 'u');
const RGBA_RE = new RegExp(`^rgba\\(\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*\\)$`, 'u');
const HSL_RE = new RegExp(`^hsl\\(\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*\\)$`, 'u');
const HSLA_RE = new RegExp(`^hsla\\(\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*\\)$`, 'u');

function clampUnit(value: number): number {
    return value < 0 ? 0 : value > 1 ? 1 : value;
}

function clampChannel(value: number): number {
    return value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
}

function parseChannel(raw: string, isPercent: string | undefined): number {
    const num = Number(raw);
    return clampChannel(isPercent ? (num * 255) / 100 : num);
}

function parseAlpha(raw: string, isPercent: string | undefined): number {
    const num = Number(raw);
    return clampUnit(isPercent ? num / 100 : num);
}

function hexByte(value: number): string {
    return clampChannel(value).toString(16).padStart(2, '0');
}

function hueToRgb(p: number, q: number, t: number): number {
    let wrapped = t;
    if (wrapped < 0) wrapped += 1;
    if (wrapped > 1) wrapped -= 1;
    if (wrapped < 1 / 6) return p + (q - p) * 6 * wrapped;
    if (wrapped < 1 / 2) return q;
    if (wrapped < 2 / 3) return p + (q - p) * (2 / 3 - wrapped) * 6;
    return p;
}

function hslToRgb(hueDeg: number, satPct: number, lightPct: number): [number, number, number] {
    const h = (((hueDeg % 360) + 360) % 360) / 360;
    const s = clampUnit(satPct / 100);
    const l = clampUnit(lightPct / 100);
    if (s === 0) {
        const gray = Math.round(l * 255);
        return [gray, gray, gray];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return [
        Math.round(hueToRgb(p, q, h + 1 / 3) * 255),
        Math.round(hueToRgb(p, q, h) * 255),
        Math.round(hueToRgb(p, q, h - 1 / 3) * 255),
    ];
}

function parseHexChannels(hex: string, format: 'name' | 'hex'): ParsedRgbColor {
    return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1,
        ok: true,
        format,
    };
}

/** 解析命名色、hex、`rgb()`/`rgba()`、`hsl()`/`hsla()`；非法输入返回 `ok: false`。 */
export function inputToRGB(input: string): ParsedRgbColor {
    const text = input.trim().toLowerCase();
    if (!text) return INVALID_COLOR;
    if (text === 'transparent') return {r: 0, g: 0, b: 0, a: 0, ok: true, format: 'name'};
    if (Object.hasOwn(NAMED_COLORS, text)) return parseHexChannels(NAMED_COLORS[text]!, 'name');

    const h6 = HEX6_RE.exec(text);
    if (h6) return parseHexChannels(h6[1]! + h6[2]! + h6[3]!, 'hex');
    const h3 = HEX3_RE.exec(text);
    if (h3) return parseHexChannels(h3[1]! + h3[1]! + h3[2]! + h3[2]! + h3[3]! + h3[3]!, 'hex');
    const h8 = HEX8_RE.exec(text);
    if (h8) return parseHexChannels(h8[1]! + h8[2]! + h8[3]! + h8[4]!, 'hex');
    const h4 = HEX4_RE.exec(text);
    if (h4) return parseHexChannels(h4[1]! + h4[1]! + h4[2]! + h4[2]! + h4[3]! + h4[3]! + h4[4]! + h4[4]!, 'hex');

    const rgb = RGB_RE.exec(text);
    if (rgb) return {r: parseChannel(rgb[1]!, rgb[2]), g: parseChannel(rgb[3]!, rgb[4]), b: parseChannel(rgb[5]!, rgb[6]), a: 1, ok: true, format: 'rgb'};
    const rgba = RGBA_RE.exec(text);
    if (rgba) {
        return {
            r: parseChannel(rgba[1]!, rgba[2]),
            g: parseChannel(rgba[3]!, rgba[4]),
            b: parseChannel(rgba[5]!, rgba[6]),
            a: parseAlpha(rgba[7]!, rgba[8]),
            ok: true,
            format: 'rgb',
        };
    }

    const hsl = HSL_RE.exec(text);
    if (hsl) {
        const [r, g, b] = hslToRgb(Number(hsl[1]), Number(hsl[3]), Number(hsl[5]));
        return {r, g, b, a: 1, ok: true, format: 'hsl'};
    }
    const hsla = HSLA_RE.exec(text);
    if (hsla) {
        const [r, g, b] = hslToRgb(Number(hsla[1]), Number(hsla[3]), Number(hsla[5]));
        return {r, g, b, a: parseAlpha(hsla[7]!, hsla[8]), ok: true, format: 'hsl'};
    }
    return INVALID_COLOR;
}

/** 格式化 RGB 通道为 6 位小写 hex（无前导 `#`）。 */
export function rgbToHex(r: number, g: number, b: number): string {
    return `${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
}

/** 格式化 RGBA 通道为 8 位小写 hex（无前导 `#`）。 */
export function rgbaToHex(r: number, g: number, b: number, a: number): string {
    return `${hexByte(r)}${hexByte(g)}${hexByte(b)}${hexByte(clampUnit(a) * 255)}`;
}

function relativeLuminance(color: ParsedRgbColor): number {
    const linear = (channel: number) => {
        const s = clampUnit(channel / 255);
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b);
}

/** 按 WCAG 2.1 计算两种 CSS 颜色的相对亮度对比度（范围 1..21）。 */
export function readability(colorA: string, colorB: string): number {
    const l1 = relativeLuminance(inputToRGB(colorA));
    const l2 = relativeLuminance(inputToRGB(colorB));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
