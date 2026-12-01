/**
 * @file src/core/config/smartRouting.ts
 * 文件职责：定义智能分级路由（Smart Tiered Routing）的纯配置结构、默认值、规范化校验规则与稳定配置指纹函数。
 * 主要内容：导出 SmartRoutingTier、SmartRoutingMode、SmartRoutingThinkingByTier、SmartRoutingPreferences、DEFAULT_SMART_ROUTING_PREFERENCES、normalizeSmartRoutingPreferences 与 getSmartRoutingConfigFingerprint；默认关闭以保持零侵入，拒绝组合翻译服务或无效服务引用以防止循环路由，并将字符阈值与每档 Thinking 偏好收敛到安全边界内。
 * 模块边界：本文件属于 core 纯配置层，仅依赖同层 compositeTranslation 与 modelThinking 规则，不访问浏览器存储、不发起网络请求也不依赖 UI 层。
 */

import {isCompositeTranslationProviderId} from './compositeTranslation';
import {
    isModelThinkingPreference,
    type ModelThinkingPreference,
} from './modelThinking';

export const SMART_ROUTING_TIERS = ['simple', 'standard', 'complex'] as const;
export type SmartRoutingTier = (typeof SMART_ROUTING_TIERS)[number];

export const SMART_ROUTING_MODES = ['thinking-only', 'tiered-service', 'hybrid'] as const;
export type SmartRoutingMode = (typeof SMART_ROUTING_MODES)[number];

export type SmartRoutingThinkingByTier = Record<SmartRoutingTier, ModelThinkingPreference>;

export interface SmartRoutingPreferences {
    enabled: boolean;
    mode: SmartRoutingMode;
    fastService: string;
    deepService: string;
    thinkingByTier: SmartRoutingThinkingByTier;
    fallbackToPrimary: boolean;
    simpleMaxChars: number;
    complexMinChars: number;
}

export const MIN_SMART_ROUTING_SIMPLE_MAX_CHARS = 20;
export const MAX_SMART_ROUTING_SIMPLE_MAX_CHARS = 600;
export const MIN_SMART_ROUTING_COMPLEX_MIN_CHARS = 80;
export const MAX_SMART_ROUTING_COMPLEX_MIN_CHARS = 4000;
export const MIN_SMART_ROUTING_TIER_GAP_CHARS = 20;
export const DEFAULT_SMART_ROUTING_SIMPLE_MAX_CHARS = 120;
export const DEFAULT_SMART_ROUTING_COMPLEX_MIN_CHARS = 360;

export const DEFAULT_SMART_ROUTING_THINKING_BY_TIER: Readonly<SmartRoutingThinkingByTier> = Object.freeze({
    simple: 'off',
    standard: 'low',
    complex: 'high',
});

export const DEFAULT_SMART_ROUTING_PREFERENCES: Readonly<SmartRoutingPreferences> = Object.freeze({
    enabled: false,
    mode: 'hybrid',
    fastService: '',
    deepService: '',
    thinkingByTier: DEFAULT_SMART_ROUTING_THINKING_BY_TIER,
    fallbackToPrimary: true,
    simpleMaxChars: DEFAULT_SMART_ROUTING_SIMPLE_MAX_CHARS,
    complexMinChars: DEFAULT_SMART_ROUTING_COMPLEX_MIN_CHARS,
});

export interface NormalizeSmartRoutingOptions {
    readonly isSupportedService?: (service: string) => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeSmartRoutingMode(value: unknown): SmartRoutingMode {
    return value === 'thinking-only' || value === 'tiered-service' || value === 'hybrid'
        ? value
        : DEFAULT_SMART_ROUTING_PREFERENCES.mode;
}

function normalizeTierThinkingPreference(
    value: unknown,
    fallback: ModelThinkingPreference,
): ModelThinkingPreference {
    if (typeof value === 'boolean') return value ? 'on' : 'off';
    return isModelThinkingPreference(value) ? value : fallback;
}

function normalizeBoundedInt(value: unknown, min: number, max: number, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.round(value)));
}

function normalizeRouteServiceId(
    value: unknown,
    isSupportedService?: (service: string) => boolean,
): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed || isCompositeTranslationProviderId(trimmed)) return '';
    if (isSupportedService && !isSupportedService(trimmed)) return '';
    return trimmed;
}

/** 规范化智能分级路由配置，过滤组合服务与非法服务标识，并保证复杂阈值严格大于简单阈值。 */
export function normalizeSmartRoutingPreferences(
    value: unknown,
    options: NormalizeSmartRoutingOptions = {},
): SmartRoutingPreferences {
    const record = isRecord(value) ? value : {};
    const rawThinking = isRecord(record.thinkingByTier) ? record.thinkingByTier : {};
    const simpleMaxChars = normalizeBoundedInt(
        record.simpleMaxChars,
        MIN_SMART_ROUTING_SIMPLE_MAX_CHARS,
        MAX_SMART_ROUTING_SIMPLE_MAX_CHARS,
        DEFAULT_SMART_ROUTING_SIMPLE_MAX_CHARS,
    );
    const minComplexChars = Math.max(
        MIN_SMART_ROUTING_COMPLEX_MIN_CHARS,
        simpleMaxChars + MIN_SMART_ROUTING_TIER_GAP_CHARS,
    );
    const complexMinChars = normalizeBoundedInt(
        record.complexMinChars,
        minComplexChars,
        MAX_SMART_ROUTING_COMPLEX_MIN_CHARS,
        Math.max(minComplexChars, DEFAULT_SMART_ROUTING_COMPLEX_MIN_CHARS),
    );

    return {
        enabled: record.enabled === true,
        mode: normalizeSmartRoutingMode(record.mode),
        fastService: normalizeRouteServiceId(record.fastService, options.isSupportedService),
        deepService: normalizeRouteServiceId(record.deepService, options.isSupportedService),
        thinkingByTier: {
            simple: normalizeTierThinkingPreference(rawThinking.simple, DEFAULT_SMART_ROUTING_THINKING_BY_TIER.simple),
            standard: normalizeTierThinkingPreference(rawThinking.standard, DEFAULT_SMART_ROUTING_THINKING_BY_TIER.standard),
            complex: normalizeTierThinkingPreference(rawThinking.complex, DEFAULT_SMART_ROUTING_THINKING_BY_TIER.complex),
        },
        fallbackToPrimary: record.fallbackToPrimary !== false,
        simpleMaxChars,
        complexMinChars,
    };
}

/** 生成用于变更检测与调试对比的确定性智能路由配置指纹。 */
export function getSmartRoutingConfigFingerprint(value: unknown): string {
    const prefs = normalizeSmartRoutingPreferences(value);
    return [
        prefs.enabled ? '1' : '0',
        prefs.mode,
        prefs.fastService,
        prefs.deepService,
        `${prefs.thinkingByTier.simple}/${prefs.thinkingByTier.standard}/${prefs.thinkingByTier.complex}`,
        prefs.fallbackToPrimary ? 'fb1' : 'fb0',
        `${prefs.simpleMaxChars}-${prefs.complexMinChars}`,
    ].join('|');
}
