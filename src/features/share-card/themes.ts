/**
 * @file src/features/share-card/themes.ts
 * 文件职责：定义分享卡片的八套单层现代编排视觉语言，并绘制克制、无套娃边框的背景材质。
 * 主要内容：珊瑚、晴空、流光、月白（双栏）、抹茶、书页、落日、蓝图（双栏）；单一纯净画布承载双语正文，避免多层套框。
 * 模块边界：只在已确定尺寸的 Canvas 上绘图，不测量或裁切正文，不访问配置存储、网络及宿主页面，也不加载外部设计素材。
 */
import type {ShareCardTheme} from '@/src/core/config/shareCard';

const SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const SERIF = 'Georgia, "Songti SC", "Noto Serif CJK SC", "SimSun", serif';

export const CARD_THEMES = {
    coral: {
        background: '#fff7f9',
        ink: '#172033',
        secondary: '#4d576b',
        accent: '#ef4776',
        muted: '#7d8699',
        divider: 'rgba(239, 71, 118, 0.30)',
        footerLine: 'rgba(23, 32, 51, 0.08)',
        font: `600 {size}px ${SERIF}`,
        inset: 48,
    },
    sky: {
        background: '#eaf3ff',
        ink: '#142d4c',
        secondary: '#3d5c7e',
        accent: '#3b82c4',
        muted: '#617f9e',
        divider: 'rgba(59, 130, 196, 0.34)',
        footerLine: 'rgba(20, 45, 76, 0.09)',
        font: `600 {size}px ${SANS}`,
        inset: 48,
    },
    prism: {
        background: '#111520',
        ink: '#f3f5fa',
        secondary: '#b6c1d6',
        accent: '#f46590',
        muted: '#8692a8',
        divider: 'rgba(244, 101, 144, 0.55)',
        footerLine: 'rgba(255, 255, 255, 0.10)',
        font: `600 {size}px ${SANS}`,
        inset: 48,
    },
    pearl: {
        background: '#ffffff',
        ink: '#172033',
        secondary: '#525c70',
        accent: '#78849e',
        muted: '#7e889b',
        divider: '#e2e6ef',
        footerLine: 'rgba(23, 32, 51, 0.08)',
        font: `600 {size}px ${SANS}`,
        inset: 48,
    },
    moss: {
        background: '#eff4ea',
        ink: '#1f3528',
        secondary: '#4c6254',
        accent: '#567a58',
        muted: '#718677',
        divider: 'rgba(86, 122, 88, 0.34)',
        footerLine: 'rgba(31, 53, 40, 0.09)',
        font: `500 {size}px ${SERIF}`,
        inset: 54,
    },
    linen: {
        background: '#f8f3e8',
        ink: '#2d241c',
        secondary: '#655647',
        accent: '#a67247',
        muted: '#8a7a69',
        divider: 'rgba(166, 114, 71, 0.36)',
        footerLine: 'rgba(45, 36, 28, 0.09)',
        font: `500 {size}px ${SERIF}`,
        inset: 50,
    },
    sunset: {
        background: '#fdf0e6',
        ink: '#3d2222',
        secondary: '#6e4945',
        accent: '#d46a59',
        muted: '#8f6862',
        divider: 'rgba(212, 106, 89, 0.36)',
        footerLine: 'rgba(61, 34, 34, 0.09)',
        font: `600 {size}px ${SANS}`,
        inset: 48,
    },
    blueprint: {
        background: '#112338',
        ink: '#eff7ff',
        secondary: '#b8d3e8',
        accent: '#6db5e3',
        muted: '#89aec9',
        divider: 'rgba(148, 198, 232, 0.28)',
        footerLine: 'rgba(148, 198, 232, 0.16)',
        font: `500 {size}px ${SANS}`,
        inset: 48,
    },
} as const satisfies Record<ShareCardTheme, unknown>;

export const CARD_SECONDARY_FONT = SANS;

/** Flexoki Warm-Ink reading preset palette (data-only artwork tokens, kept out of SFC CSS). */
export const FLEXOKI_CARD_THEME = {
    background: '#fffcf0',
    ink: '#100f0f',
    secondary: '#575653',
    accent: '#da702c',
    muted: '#6f6e69',
    divider: 'rgba(218, 112, 44, 0.34)',
    footerLine: 'rgba(16, 15, 15, 0.08)',
    font: `500 {size}px ${SERIF}`,
    inset: 50,
} as const;

export type ShareCardPreviewThemeId = ShareCardTheme | 'flexoki';

export const CARD_PREVIEW_STYLES: Readonly<Record<ShareCardPreviewThemeId, Readonly<Record<string, string>>>> = {
    coral: {
        '--ed-outer': 'linear-gradient(135deg, #fffbfc, #fff0f4)',
        '--ed-border': 'rgba(239, 71, 118, .18)',
        '--ed-ink': '#172033',
        '--ed-sub': '#4d576b',
        '--ed-muted': '#7d8699',
        '--ed-rule': 'rgba(239, 71, 118, .30)',
        '--ed-footer-line': 'rgba(23, 32, 51, .08)',
        '--ed-accent': 'linear-gradient(90deg, #f45686, #e53268)',
        '--ed-font': SERIF,
    },
    sky: {
        '--ed-outer': 'linear-gradient(145deg, #f4f9ff, #e5f1ff 55%, #d3e7fd)',
        '--ed-border': 'rgba(59, 130, 196, .18)',
        '--ed-ink': '#142d4c',
        '--ed-sub': '#3d5c7e',
        '--ed-muted': '#617f9e',
        '--ed-rule': 'rgba(59, 130, 196, .34)',
        '--ed-footer-line': 'rgba(20, 45, 76, .09)',
        '--ed-font': SANS,
    },
    prism: {
        '--ed-outer': 'radial-gradient(circle at 18% 12%, rgba(79, 108, 240, .24), transparent 55%), radial-gradient(circle at 86% 90%, rgba(232, 77, 133, .20), transparent 55%), linear-gradient(135deg, #10141e, #161b29)',
        '--ed-border': 'rgba(255, 255, 255, .10)',
        '--ed-ink': '#f3f5fa',
        '--ed-sub': '#b6c1d6',
        '--ed-muted': '#8692a8',
        '--ed-rule': 'rgba(244, 101, 144, .55)',
        '--ed-footer-line': 'rgba(255, 255, 255, .10)',
        '--ed-accent': 'linear-gradient(90deg, #77b7ff, #b09cff, #f46590)',
        '--ed-font': SANS,
    },
    pearl: {
        '--ed-outer': '#ffffff',
        '--ed-border': '#e2e6ef',
        '--ed-ink': '#172033',
        '--ed-sub': '#525c70',
        '--ed-muted': '#7e889b',
        '--ed-rule': '#e2e6ef',
        '--ed-footer-line': 'rgba(23, 32, 51, .08)',
        '--ed-font': SANS,
    },
    moss: {
        '--ed-outer': 'linear-gradient(#f4f7f0, #e9f0e2)',
        '--ed-border': 'rgba(86, 122, 88, .20)',
        '--ed-ink': '#1f3528',
        '--ed-sub': '#4c6254',
        '--ed-muted': '#718677',
        '--ed-rule': 'rgba(86, 122, 88, .34)',
        '--ed-footer-line': 'rgba(31, 53, 40, .09)',
        '--ed-rail': '#6b8f6d',
        '--ed-font': SERIF,
    },
    linen: {
        '--ed-outer': 'linear-gradient(#fbf8f1, #f4ecdc)',
        '--ed-border': 'rgba(166, 114, 71, .22)',
        '--ed-ink': '#2d241c',
        '--ed-sub': '#655647',
        '--ed-muted': '#8a7a69',
        '--ed-rule': 'rgba(166, 114, 71, .36)',
        '--ed-footer-line': 'rgba(45, 36, 28, .09)',
        '--ed-accent': '#a67247',
        '--ed-font': SERIF,
    },
    sunset: {
        '--ed-outer': 'linear-gradient(145deg, #fff8f1, #fce7db 55%, #f6d2c7)',
        '--ed-border': 'rgba(212, 106, 89, .20)',
        '--ed-ink': '#3d2222',
        '--ed-sub': '#6e4945',
        '--ed-muted': '#8f6862',
        '--ed-rule': 'rgba(212, 106, 89, .36)',
        '--ed-footer-line': 'rgba(61, 34, 34, .09)',
        '--ed-font': SANS,
    },
    blueprint: {
        '--ed-outer': 'repeating-linear-gradient(0deg, transparent 0 13px, rgba(165, 208, 238, .06) 13px 14px), repeating-linear-gradient(90deg, transparent 0 13px, rgba(165, 208, 238, .06) 13px 14px), linear-gradient(135deg, #102136, #152c47)',
        '--ed-border': 'rgba(148, 198, 232, .24)',
        '--ed-ink': '#eff7ff',
        '--ed-sub': '#b8d3e8',
        '--ed-muted': '#89aec9',
        '--ed-rule': 'rgba(148, 198, 232, .28)',
        '--ed-footer-line': 'rgba(148, 198, 232, .16)',
        '--ed-font': SANS,
    },
    flexoki: {
        '--ed-outer': 'linear-gradient(145deg, #fffcf0, #f2f0e5)',
        '--ed-border': 'rgba(218, 112, 44, .24)',
        '--ed-ink': '#100f0f',
        '--ed-sub': '#575653',
        '--ed-muted': '#6f6e69',
        '--ed-rule': 'rgba(218, 112, 44, .36)',
        '--ed-footer-line': 'rgba(16, 15, 15, .08)',
        '--ed-accent': '#da702c',
        '--ed-font': SERIF,
    },
};

export const CARD_SWATCH_STYLES: Readonly<Record<ShareCardPreviewThemeId, Readonly<Record<string, string>>>> = {
    coral: {background: 'linear-gradient(135deg, #ffffff 48%, #f45686 48%)'},
    sky: {background: 'linear-gradient(135deg, #f4f9ff, #9ec8f5)'},
    prism: {background: 'linear-gradient(135deg, #121622 52%, #b09cff 82%, #f46590)'},
    pearl: {background: 'linear-gradient(90deg, #ffffff 50%, #e4e7f0 50%)'},
    moss: {background: 'linear-gradient(135deg, #edf3e6 42%, #6b8f6d)'},
    linen: {background: 'linear-gradient(135deg, #fbf7ee 45%, #d6be9c)'},
    sunset: {background: 'linear-gradient(135deg, #fff5eb, #efa79c)'},
    blueprint: {background: 'linear-gradient(135deg, #102136 55%, #4a83b5)'},
    flexoki: {background: 'linear-gradient(135deg, #fffcf0 48%, #da702c 48%)'},
};

export function paintFlexokiBackground(context: CanvasRenderingContext2D, width: number, height: number): void {
    const bg = context.createLinearGradient(0, 0, width, height);
    bg.addColorStop(0, '#fffcf0');
    bg.addColorStop(1, '#f2f0e5');
    context.fillStyle = bg;
    context.fillRect(0, 0, width, height);
    context.fillStyle = FLEXOKI_CARD_THEME.accent;
    drawRoundedRect(context, 50, 30, 24, 2.5, 2);
    context.fill();
}

function drawRoundedRect(context: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, radius: number): void {
    context.beginPath();
    if (typeof context.roundRect === 'function') context.roundRect(x, y, w, h, radius);
    else context.rect(x, y, w, h);
}

function glow(context: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string, width: number, height: number): void {
    const gradient = context.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, color);
    gradient.addColorStop(1, `${color.slice(0, 7)}00`);
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
}

export function paintCardBackground(context: CanvasRenderingContext2D, theme: ShareCardTheme, width: number, height: number, _split: number): void {
    context.fillStyle = CARD_THEMES[theme].background;
    context.fillRect(0, 0, width, height);
    context.save();

    if (theme === 'coral') {
        const bg = context.createLinearGradient(0, 0, width, height);
        bg.addColorStop(0, '#fffbfc');
        bg.addColorStop(1, '#fff0f4');
        context.fillStyle = bg;
        context.fillRect(0, 0, width, height);

        const bar = context.createLinearGradient(48, 30, 80, 30);
        bar.addColorStop(0, '#f45686');
        bar.addColorStop(1, '#e53268');
        context.fillStyle = bar;
        drawRoundedRect(context, 48, 30, 28, 3, 2);
        context.fill();
    } else if (theme === 'sky') {
        const gradient = context.createLinearGradient(0, 0, width * 0.4, height);
        gradient.addColorStop(0, '#f4f9ff');
        gradient.addColorStop(0.55, '#e5f1ff');
        gradient.addColorStop(1, '#d3e7fd');
        context.fillStyle = gradient;
        context.fillRect(0, 0, width, height);
        glow(context, width * 0.82, 20, 260, '#ffffffb0', width, height);
    } else if (theme === 'prism') {
        const bg = context.createLinearGradient(0, 0, width, height);
        bg.addColorStop(0, '#10141e');
        bg.addColorStop(1, '#161b29');
        context.fillStyle = bg;
        context.fillRect(0, 0, width, height);
        glow(context, 90, 28, 250, '#4f6cf032', width, height);
        glow(context, width - 64, height - 20, 260, '#e84d852c', width, height);

        const prismBar = context.createLinearGradient(48, 30, 92, 30);
        prismBar.addColorStop(0, '#77b7ff');
        prismBar.addColorStop(0.5, '#b09cff');
        prismBar.addColorStop(1, '#f46590');
        context.fillStyle = prismBar;
        drawRoundedRect(context, 48, 30, 40, 3, 2);
        context.fill();
    } else if (theme === 'pearl') {
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, width, height);
        context.strokeStyle = '#e5e8f0';
        context.lineWidth = 1;
        drawRoundedRect(context, 0.5, 0.5, width - 1, height - 1, 2);
        context.stroke();
    } else if (theme === 'moss') {
        const bg = context.createLinearGradient(0, 0, 0, height);
        bg.addColorStop(0, '#f4f7f0');
        bg.addColorStop(1, '#e9f0e2');
        context.fillStyle = bg;
        context.fillRect(0, 0, width, height);

        context.fillStyle = '#6b8f6d';
        drawRoundedRect(context, 30, 44, 2.5, Math.max(40, height - 88), 2);
        context.fill();
    } else if (theme === 'linen') {
        const bg = context.createLinearGradient(0, 0, 0, height);
        bg.addColorStop(0, '#fbf8f1');
        bg.addColorStop(1, '#f4ecdc');
        context.fillStyle = bg;
        context.fillRect(0, 0, width, height);

        context.fillStyle = '#a67247';
        drawRoundedRect(context, 50, 30, 24, 2.5, 2);
        context.fill();
    } else if (theme === 'sunset') {
        const gradient = context.createLinearGradient(0, 0, width * 0.3, height);
        gradient.addColorStop(0, '#fff8f1');
        gradient.addColorStop(0.55, '#fce7db');
        gradient.addColorStop(1, '#f6d2c7');
        context.fillStyle = gradient;
        context.fillRect(0, 0, width, height);
        glow(context, width * 0.5, 10, 260, '#ffffffa8', width, height);
    } else {
        // blueprint：建筑深靛微网格 + 四角极细校准十字（无套娃内框）
        const bg = context.createLinearGradient(0, 0, width, height);
        bg.addColorStop(0, '#102136');
        bg.addColorStop(1, '#152c47');
        context.fillStyle = bg;
        context.fillRect(0, 0, width, height);

        context.strokeStyle = 'rgba(165, 208, 238, 0.055)';
        context.lineWidth = 0.5;
        for (let x = 20; x < width; x += 28) {
            context.beginPath(); context.moveTo(x, 0); context.lineTo(x, height); context.stroke();
        }
        for (let y = 20; y < height; y += 28) {
            context.beginPath(); context.moveTo(0, y); context.lineTo(width, y); context.stroke();
        }

        context.strokeStyle = 'rgba(148, 198, 232, 0.45)';
        context.lineWidth = 1;
        for (const [cx, cy] of [[18, 18], [width - 18, 18], [18, height - 18], [width - 18, height - 18]] as const) {
            context.beginPath();
            context.moveTo(cx - 4, cy); context.lineTo(cx + 4, cy);
            context.moveTo(cx, cy - 4); context.lineTo(cx, cy + 4);
            context.stroke();
        }
    }

    context.restore();
}

export function cardPrismInk(context: CanvasRenderingContext2D, width: number, top: number): CanvasGradient {
    const gradient = context.createLinearGradient(48, top, width - 48, top + 64);
    gradient.addColorStop(0, '#f5f8ff');
    gradient.addColorStop(0.55, '#eef2ff');
    gradient.addColorStop(1, '#ffeef5');
    return gradient;
}
