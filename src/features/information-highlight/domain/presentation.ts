/**
 * @file src/features/information-highlight/domain/presentation.ts
 * 文件职责：定义智能高亮的共享色板、柔和强度与词项热力呈现，让真实阅读和设置预览使用相同绘制规则。
 * 主要内容：提供六套配色和八档透明度，深色模式采用 1.32 倍提亮配合 0.62 软压缩上限（浅色上限 0.74），在强浓度下仍保留 5/6/7 档分层和文字可读性；支持跨段参考上限校准，在保留段内秩次抗离群特性的同时让低信息过渡段自动收敛。
 * 模块边界：纯呈现算法，不修改原文、不访问网页、网络、配置存储及浏览器绘制接口。
 */
import type {InformationHighlightColor, InformationHighlightDensity, InformationHighlightIntensity, InformationHighlightStyle} from '@/src/core/config/informationHighlight';
import type {InformationHighlightSpan} from '../protocol';
import {alignInformationWordSpans} from './keywords';

export const INFORMATION_HIGHLIGHT_COLORS = Object.freeze(['rose', 'amber', 'mint', 'blue', 'violet', 'slate'] as const);
export const INFORMATION_HIGHLIGHT_PALETTES: Readonly<Record<InformationHighlightColor, Readonly<{rgb: string; swatch: string}>>> = Object.freeze({
    rose: Object.freeze({rgb: '244 114 132', swatch: '#f47284'}),
    amber: Object.freeze({rgb: '226 159 33', swatch: '#e29f21'}),
    mint: Object.freeze({rgb: '38 174 128', swatch: '#26ae80'}),
    blue: Object.freeze({rgb: '73 132 218', swatch: '#4984da'}),
    violet: Object.freeze({rgb: '143 116 221', swatch: '#8f74dd'}),
    slate: Object.freeze({rgb: '100 116 139', swatch: '#64748b'}),
});
const heatmapOpacity = Object.freeze([0.04, 0.07, 0.11, 0.16, 0.22, 0.30, 0.39, 0.50]);
export const INFORMATION_HIGHLIGHT_LEVELS = heatmapOpacity.length;
const intensityScale: Readonly<Record<InformationHighlightIntensity, number>> = Object.freeze({soft: 0.6, standard: 1, strong: 1.6});
export interface InformationHeatmapSpan extends InformationHighlightSpan {level: number}
export interface InformationHeatmapCalibration {readonly referenceCeiling?: number}

/** 原生高亮与示意预览共用；越界强度收敛到色阶，深色底色在 0.42 以上软压向 0.62 上限以保住高档层次与可读性。 */
export function informationHighlightOpacity(style: InformationHighlightStyle, level = INFORMATION_HIGHLIGHT_LEVELS - 1, intensity: InformationHighlightIntensity = 'standard', dark = false): number {
    const bounded = Number.isFinite(level) ? Math.max(0, Math.min(INFORMATION_HIGHLIGHT_LEVELS - 1, Math.round(level))) : 3;
    const base = style === 'background' ? 0.28 : style === 'underline' ? 0.8 : heatmapOpacity[bounded];
    if (style === 'underline') return Math.round(Math.min(1, base * intensityScale[intensity]) * 1000) / 1000;
    const scaled = base * intensityScale[intensity] * (dark ? 1.32 : 1);
    const effective = dark
        ? (scaled <= 0.42 ? scaled : 0.42 + 0.2 * ((scaled - 0.42) / (scaled - 0.22)))
        : Math.min(0.74, scaled);
    return Math.round(effective * 1000) / 1000;
}

/**
 * 将评分表现为柔和词项热力；同分词项使用同一平均秩次，不因超大离群分数让整段失去层次。
 * 秩次经 1.5 次幂映射到色阶；传入跨段 referenceCeiling 时，低信息段落的最高档按 [0.65, 1] 柔和收敛。
 * 每个词的层次不随密度变化；密度决定画到第几层，多档把最浅词抬到第 3 档。
 */
export function presentInformationHeatmap(
    text: string,
    spans: readonly InformationHighlightSpan[],
    density: InformationHighlightDensity,
    calibration?: InformationHeatmapCalibration,
    prealigned = false,
): InformationHeatmapSpan[] {
    const words = prealigned ? spans : alignInformationWordSpans(text, spans);
    if (!words.length) return [];
    const ranked = [...words].sort((a, b) => a.score - b.score || a.start - b.start);
    const ceiling = calibration?.referenceCeiling;
    const peak = ranked[ranked.length - 1].score;
    const ceilingScale = ceiling !== undefined && Number.isFinite(ceiling) && ceiling > 0 && Number.isFinite(peak) && peak > 0
        ? Math.max(0.65, Math.min(1, peak / ceiling))
        : 1;
    const levels = new Map<number, number>();
    for (let start = 0; start < ranked.length;) {
        let end = start + 1;
        while (end < ranked.length && ranked[end].score === ranked[start].score) end++;
        const rank = (start + end - 1) / 2;
        const level = ranked[0].score === ranked[ranked.length - 1].score
            ? 3
            : Math.round((rank / (ranked.length - 1)) ** 1.5 * (INFORMATION_HIGHLIGHT_LEVELS - 1) * ceilingScale);
        levels.set(ranked[start].score, level);
        start = end;
    }
    const count = Math.ceil(words.length * ({low: 0.2, medium: 0.45, high: 1}[density]));
    return [...words].sort((a, b) => b.score - a.score || a.start - b.start).slice(0, count).sort((a, b) => a.start - b.start)
        .map(span => ({...span, level: Math.max(density === 'high' ? 3 : 0, levels.get(span.score)!)}));
}
