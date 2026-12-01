/**
 * @file src/services/translation/smartRouting.ts
 * 文件职责：将纯文本复杂度分类结果与服务可用性、凭据校验及模型深度思考能力结合，生成确定性的智能分级路由执行计划。
 * 主要内容：导出 resolveSmartRoutingPlan 与 clampTierThinkingForModel，按 thinking-only、tiered-service 与 hybrid 三种模式决策目标服务与目标 Thinking 档位，严格遵守 Gemini、Claude、OpenAI、DeepSeek 及不支持模型的 canDisable 与 minimumEffort 边界。
 * 模块边界：本文件位于 services 翻译编排层，不直接发起 HTTP 请求、不读写存储也不操作 DOM；由 broker 与设置页实时预览共享同一决策逻辑。
 */

import {
    isModelThinkingEffort,
    isModelThinkingPreferenceEnabled,
    resolveModelThinkingPreference,
    type ModelThinkingPreference,
} from '@/src/core/config/modelThinking';
import {isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
import {
    normalizeSmartRoutingPreferences,
    type SmartRoutingPreferences,
    type SmartRoutingTier,
} from '@/src/core/config/smartRouting';
import {classifyTranslationComplexity} from '@/src/core/translation/complexityClassifier';
import {
    clampModelThinkingEffort,
    getModelThinkingCapability,
    resolveModelThinkingProtocol,
    type ModelThinkingCapability,
} from './modelThinking';
import {isNormalizedSmartRoutingSnapshot} from './requestSnapshot';
import type {TranslationProviderConfigSnapshot} from './types';

export interface SmartRoutingPlanInput {
    readonly config: TranslationProviderConfigSnapshot;
    readonly primaryService: string;
    readonly origin: string | readonly string[];
    readonly glossaryHitCount?: number;
    readonly hasDiscourseContext?: boolean;
    readonly modelOverride?: string;
    readonly baseThinking?: ModelThinkingPreference;
    readonly resolveSelectedModel: (service: string, modelOverride?: string) => string;
    readonly isServiceSupported: (service: string) => boolean;
    readonly getMissingCredentialMessage: (service: string, config: TranslationProviderConfigSnapshot) => string | null;
}

export interface SmartRoutingPlan {
    readonly applied: boolean;
    readonly tier: SmartRoutingTier;
    readonly score: number;
    readonly effectiveChars: number;
    readonly reasons: readonly string[];
    readonly service: string;
    readonly primaryService: string;
    readonly routedAwayFromPrimary: boolean;
    readonly fallbackToPrimary: boolean;
    readonly thinking: ModelThinkingPreference;
    readonly capability: ModelThinkingCapability;
    readonly routeTag: string;
}

/** 按目标模型的实际 Thinking 能力约束目标档位，遵守 canDisable 与 minimumEffort。 */
export function clampTierThinkingForModel(
    desired: ModelThinkingPreference,
    capability: ModelThinkingCapability,
    fallbackThinking: ModelThinkingPreference,
): ModelThinkingPreference {
    if (capability.kind === 'unsupported') return fallbackThinking;

    if (capability.kind === 'toggle') {
        if (desired === 'auto') return 'auto';
        return isModelThinkingPreferenceEnabled(desired) ? 'on' : 'off';
    }

    if (desired === 'auto') return 'auto';
    if (desired === 'off' || desired === false) {
        return capability.canDisable ? 'off' : (capability.minimumEffort ?? capability.efforts[0]!);
    }
    if (desired === 'on' || desired === true) {
        return capability.defaultActiveEffort ?? capability.efforts[0]!;
    }
    if (isModelThinkingEffort(desired)) {
        return clampModelThinkingEffort(desired, capability.efforts);
    }
    return fallbackThinking;
}

function canUseRouteCandidate(
    candidate: string,
    input: SmartRoutingPlanInput,
): boolean {
    if (!candidate || candidate === input.primaryService) return false;
    if (isTranslationServiceDisabled(input.config.disabledTranslationServices, candidate)) return false;
    if (!input.isServiceSupported(candidate)) return false;
    return input.getMissingCredentialMessage(candidate, input.config) === null;
}

function selectServiceForTier(
    tier: SmartRoutingTier,
    prefs: SmartRoutingPreferences,
    input: SmartRoutingPlanInput,
): string {
    if (prefs.mode === 'thinking-only') return input.primaryService;
    if (tier === 'simple' && canUseRouteCandidate(prefs.fastService, input)) {
        return prefs.fastService;
    }
    if (tier === 'complex' && canUseRouteCandidate(prefs.deepService, input)) {
        return prefs.deepService;
    }
    return input.primaryService;
}

/** 综合复杂度分级、候选服务可用性及模型能力约束，返回本次翻译请求的路由计划。 */
export function resolveSmartRoutingPlan(input: SmartRoutingPlanInput): SmartRoutingPlan {
    const prefs = isNormalizedSmartRoutingSnapshot(input.config.smartRouting)
        ? input.config.smartRouting
        : normalizeSmartRoutingPreferences(input.config.smartRouting);
    const classification = classifyTranslationComplexity({
        origin: input.origin,
        glossaryHitCount: input.glossaryHitCount,
        hasDiscourseContext: input.hasDiscourseContext,
        simpleMaxChars: prefs.simpleMaxChars,
        complexMinChars: prefs.complexMinChars,
    });

    const primaryModel = input.resolveSelectedModel(input.primaryService, input.modelOverride);
    const primaryBaseThinking = input.baseThinking ?? resolveModelThinkingPreference(
        input.config.modelThinking,
        input.primaryService,
        primaryModel,
    );

    if (!prefs.enabled) {
        const capability = getModelThinkingCapability({
            protocol: resolveModelThinkingProtocol(input.primaryService, input.config.deepseekApiType),
            service: input.primaryService,
            model: primaryModel,
        });
        return {
            applied: false,
            tier: classification.tier,
            score: classification.score,
            effectiveChars: classification.effectiveChars,
            reasons: classification.reasons,
            service: input.primaryService,
            primaryService: input.primaryService,
            routedAwayFromPrimary: false,
            fallbackToPrimary: false,
            thinking: primaryBaseThinking,
            capability,
            routeTag: `smart:disabled:${input.primaryService}`,
        };
    }

    const routedService = selectServiceForTier(classification.tier, prefs, input);
    const routedAwayFromPrimary = routedService !== input.primaryService;
    // 路由到备用服务时使用该服务自己的已选模型，避免把主服务的 modelOverride 误传给目标服务；未离开主服务时直接复用 primaryModel。
    const effectiveModel = routedAwayFromPrimary
        ? input.resolveSelectedModel(routedService, undefined)
        : primaryModel;
    const targetBaseThinking = routedAwayFromPrimary
        ? resolveModelThinkingPreference(input.config.modelThinking, routedService, effectiveModel)
        : primaryBaseThinking;
    const capability = getModelThinkingCapability({
        protocol: resolveModelThinkingProtocol(routedService, input.config.deepseekApiType),
        service: routedService,
        model: effectiveModel,
    });

    const thinking = prefs.mode === 'tiered-service'
        ? targetBaseThinking
        : clampTierThinkingForModel(prefs.thinkingByTier[classification.tier], capability, targetBaseThinking);

    return {
        applied: true,
        tier: classification.tier,
        score: classification.score,
        effectiveChars: classification.effectiveChars,
        reasons: classification.reasons,
        service: routedService,
        primaryService: input.primaryService,
        routedAwayFromPrimary,
        fallbackToPrimary: routedAwayFromPrimary && prefs.fallbackToPrimary,
        thinking,
        capability,
        routeTag: `smart:${classification.tier}:${routedService}`,
    };
}
