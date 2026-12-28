/**
 * @file src/core/config/informationHighlight.ts
 * 文件职责：定义信息高亮的持久阅读偏好及安全归一化规则，供配置、页面绘制和设置界面共用。
 * 主要内容：保存当前页快捷键、全局开启、点击查词与阅读外观；自动高亮和快捷键默认关闭，开关只接受明确的 true；旧版持久化中的本地模型模式与模型字段静默回退到纯本地关键词模式，保留其他阅读偏好，快捷键规范化为稳定写法。
 * 模块边界：纯数据规则，不读取网页、不访问存储或网络；页内会话由信息高亮 feature 管理。
 */
import {canonicalizeHotkey} from '@/src/core/hotkey';

export type InformationHighlightMode = 'keywords';
export type InformationHighlightDensity = 'low' | 'medium' | 'high';
export type InformationHighlightColor = 'rose' | 'amber' | 'mint' | 'blue' | 'violet' | 'slate';
export type InformationHighlightStyle = 'heatmap' | 'background' | 'underline';
export type InformationHighlightIntensity = 'soft' | 'standard' | 'strong';

export interface InformationHighlightPreferences {
    enabled: boolean;
    clickToTranslate?: true;
    hotkey: string;
    hotkeyEnabled: boolean;
    mode: InformationHighlightMode;
    density: InformationHighlightDensity;
    color: InformationHighlightColor;
    style: InformationHighlightStyle;
    intensity: InformationHighlightIntensity;
}

export const INFORMATION_HIGHLIGHT_VISUAL_HIDDEN_KEY = 'informationHighlightVisualHidden';

export const DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES: Readonly<InformationHighlightPreferences> = Object.freeze({
    enabled: false,
    hotkey: 'Alt+H',
    hotkeyEnabled: false,
    mode: 'keywords',
    density: 'high',
    color: 'rose',
    style: 'heatmap',
    intensity: 'standard',
});

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T => allowed.includes(value as T) ? value as T : allowed[0];

export function normalizeInformationHighlightPreferences(value: unknown): InformationHighlightPreferences {
    const record = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
    const hotkey = record.hotkey;
    // 每个列表的首项是缺失或非法值的回退；历史 surprisal-local / model 字段静默迁移回纯本地 keywords。
    return {
        enabled: record.enabled === true,
        ...(record.clickToTranslate === true ? {clickToTranslate: true as const} : {}),
        hotkey: hotkey === '' ? '' : (typeof hotkey === 'string' && canonicalizeHotkey(hotkey)) || 'Alt+H',
        hotkeyEnabled: record.hotkeyEnabled === true,
        mode: 'keywords',
        density: oneOf(record.density, ['high', 'low', 'medium']),
        color: oneOf(record.color, ['rose', 'amber', 'mint', 'blue', 'violet', 'slate']),
        style: oneOf(record.style, ['heatmap', 'background', 'underline']),
        intensity: oneOf(record.intensity, ['standard', 'soft', 'strong']),
    };
}
