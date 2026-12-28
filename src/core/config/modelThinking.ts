/**
 * @file src/core/config/modelThinking.ts
 *
 * 文件职责：定义模型级 Thinking 偏好的持久化形状与纯读取规则，让设置页、配置迁移和翻译请求使用同一组“服务 + 实际模型”语义。
 * 主要内容：支持历史布尔值以及 auto/off/on 与推理档位（minimal/low/medium/high/xhigh/max），严格规范化嵌套映射、只读取自身服务条目，并提供不可变写入、删除与启用态判定 helper，避免继承服务属性产生虚假偏好，以及模型标识中的斜杠或冒号造成扁平键碰撞。
 * 模块边界：本文件只处理公开配置数据，不判断供应商协议、不构造网络请求也不读写存储；协议字段映射与模型能力判定由翻译模板层负责。
 */

import {isRecord} from '@/src/shared/function/guards';

export const MODEL_THINKING_EFFORTS = [
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
] as const;

export type ModelThinkingEffort = (typeof MODEL_THINKING_EFFORTS)[number];

export const MODEL_THINKING_MODES = [
    'auto',
    'off',
    'on',
    ...MODEL_THINKING_EFFORTS,
] as const;

export type ModelThinkingMode = (typeof MODEL_THINKING_MODES)[number];
export type ModelThinkingPreference = boolean | ModelThinkingMode;
export type ModelThinkingMapping = Record<string, Record<string, ModelThinkingPreference>>;

export const VIDEO_THINKING_EFFORTS = [
    'inherit',
    ...MODEL_THINKING_MODES,
] as const;

export type VideoThinkingEffort = (typeof VIDEO_THINKING_EFFORTS)[number];

const EFFORT_SET: ReadonlySet<string> = new Set(MODEL_THINKING_EFFORTS);
const MODE_SET: ReadonlySet<string> = new Set(MODEL_THINKING_MODES);
const VIDEO_THINKING_SET: ReadonlySet<string> = new Set(VIDEO_THINKING_EFFORTS);

export function isVideoThinkingEffort(value: unknown): value is VideoThinkingEffort {
    return typeof value === 'string' && VIDEO_THINKING_SET.has(value);
}

export function normalizeVideoThinkingEffort(value: unknown): VideoThinkingEffort {
    return isVideoThinkingEffort(value) ? value : 'inherit';
}

export function isModelThinkingEffort(value: unknown): value is ModelThinkingEffort {
    return typeof value === 'string' && EFFORT_SET.has(value);
}

export function isModelThinkingMode(value: unknown): value is ModelThinkingMode {
    return typeof value === 'string' && MODE_SET.has(value);
}

export function isModelThinkingPreference(value: unknown): value is ModelThinkingPreference {
    return typeof value === 'boolean' || isModelThinkingMode(value);
}

export function normalizeModelThinkingMapping(value: unknown): ModelThinkingMapping {
    if (!isRecord(value)) return {};
    const normalized: Array<[string, Record<string, ModelThinkingPreference>]> = [];
    for (const [service, models] of Object.entries(value)) {
        if (!service || !isRecord(models)) continue;
        const modelEntries = Object.entries(models)
            .filter((entry): entry is [string, ModelThinkingPreference] => (
                Boolean(entry[0].trim()) && isModelThinkingPreference(entry[1])
            ));
        if (modelEntries.length > 0) normalized.push([service, Object.fromEntries(modelEntries)]);
    }
    return Object.fromEntries(normalized);
}

export function hasModelThinkingPreference(
    mapping: ModelThinkingMapping | undefined,
    service: string,
    model: string,
): boolean {
    return !!mapping && Object.hasOwn(mapping, service)
        && Object.prototype.hasOwnProperty.call(mapping[service] || {}, model);
}

export function getModelThinkingPreference(
    mapping: ModelThinkingMapping | undefined,
    service: string,
    model: string,
): ModelThinkingPreference | undefined {
    if (!hasModelThinkingPreference(mapping, service, model)) return undefined;
    const raw = mapping![service][model];
    return isModelThinkingPreference(raw) ? raw : undefined;
}

/** 读取模型级 Thinking 偏好；未显式记录时回落到 `false` 以保持既有缓存与配置语义。 */
export function resolveModelThinkingPreference(
    mapping: ModelThinkingMapping | undefined,
    service: string,
    model: string,
): ModelThinkingPreference {
    return getModelThinkingPreference(mapping, service, model) ?? false;
}

/** 读取视频字幕独立 Thinking 偏好；为 `inherit` 或未设置时回落到当前服务模型的全局偏好。 */
export function resolveVideoModelThinkingPreference(
    mapping: ModelThinkingMapping | undefined,
    override: VideoThinkingEffort | undefined,
    service: string,
    model: string,
): ModelThinkingPreference {
    if (override && override !== 'inherit' && isModelThinkingMode(override)) {
        return override;
    }
    return resolveModelThinkingPreference(mapping, service, model);
}

export function isModelThinkingPreferenceEnabled(preference: ModelThinkingPreference | undefined): boolean {
    return preference === true || preference === 'on' || isModelThinkingEffort(preference);
}

export function withModelThinkingPreference(
    mapping: ModelThinkingMapping | undefined,
    service: string,
    model: string,
    preference: ModelThinkingPreference,
): ModelThinkingMapping {
    const normalized = normalizeModelThinkingMapping(mapping);
    if (!service || !model.trim() || !isModelThinkingPreference(preference)) return normalized;
    return {
        ...normalized,
        [service]: {
            ...(normalized[service] || {}),
            [model]: preference,
        },
    };
}

export function withoutModelThinkingPreference(
    mapping: ModelThinkingMapping | undefined,
    service: string,
    model?: string,
): ModelThinkingMapping {
    const normalized = normalizeModelThinkingMapping(mapping);
    if (!model) {
        delete normalized[service];
        return normalized;
    }
    const models = Object.hasOwn(normalized, service) ? normalized[service] : undefined;
    if (!models) return normalized;
    delete models[model];
    if (Object.keys(models).length === 0) delete normalized[service];
    return normalized;
}
