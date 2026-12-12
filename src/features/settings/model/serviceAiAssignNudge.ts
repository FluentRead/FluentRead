/**
 * @file src/features/settings/model/serviceAiAssignNudge.ts
 * 文件职责：为 AI 服务配置密钥或验证通过后的“同步设为划词 AI 讲解与写作助手默认服务”轻提示提供纯资格判定与应用函数。
 * 主要内容：复用 `isHarnessService` 与 `featureServiceDefinitions` / `setFeatureService` 判断哪些 AI 辅助功能尚未指向当前服务，支持一键应用并清除过期的专项模型覆盖。
 * 模块边界：零 DOM 与浏览器存储依赖的纯模型模块；仅在用户显式确认时才修改传入的配置草稿。
 */
import {services} from '@/src/core/config/catalog';
import {
  featureServiceDefinitions,
  setFeatureService,
  type FeatureServiceDefinition,
} from '@/src/core/config/featureServices';
import {isHarnessService} from '@/src/core/config/harness';
import type {Config} from '@/src/core/config/model';

export type AiAssignTarget = 'reading' | 'writing';
export type AiAssignNudgeMode = 'both' | 'reading-only' | 'writing-only' | 'none';

export interface AiAssignNudgePlan {
  readonly eligible: boolean;
  readonly targets: readonly AiAssignTarget[];
  readonly mode: AiAssignNudgeMode;
}

export interface EvaluateAiAssignNudgeInput {
  readonly service: string;
  readonly config: Config;
  readonly hasVerifiedOrSavedKey: boolean;
  readonly dismissed: boolean;
  readonly supportsWriting: boolean;
}

const FEATURE_DEFINITION_BY_TARGET: Readonly<Record<AiAssignTarget, FeatureServiceDefinition>> = {
  reading: featureServiceDefinitions.find(item => item.id === 'reading')!,
  writing: featureServiceDefinitions.find(item => item.id === 'writing')!,
};

/**
 * 评估是否应在当前 AI 服务配置页展示“顺手设为 AI 讲解 / 写作助手默认”轻提示。
 * 仅在密钥已验证或本次会话已保存、未关闭提示且服务具备通用 AI 能力时才触发。
 */
export function evaluateAiAssignNudge(input: EvaluateAiAssignNudgeInput): AiAssignNudgePlan {
  const {service, config, hasVerifiedOrSavedKey, dismissed, supportsWriting} = input;
  if (
    !hasVerifiedOrSavedKey
    || dismissed
    || !service
    || service === services.chatgptPlan
    || config.disabledTranslationServices.includes(service)
    || !isHarnessService(service, config.customOpenAIProviders)
  ) {
    return {eligible: false, targets: [], mode: 'none'};
  }

  const effectiveReading = config.harness.service || config.service;
  const effectiveWriting = config.writing.service || config.service;
  const targets: AiAssignTarget[] = [];
  if (effectiveReading !== service) targets.push('reading');
  if (supportsWriting && effectiveWriting !== service) targets.push('writing');

  if (targets.length === 0) return {eligible: false, targets, mode: 'none'};
  const mode: AiAssignNudgeMode = targets.length === 2
    ? 'both'
    : targets[0] === 'reading'
      ? 'reading-only'
      : 'writing-only';
  return {eligible: true, targets, mode};
}

/** 复用统一功能服务写入口，把当前 AI 服务写入所选辅助功能（同时清空旧模型覆盖）。 */
export function applyAiAssignNudge(
  config: Config,
  service: string,
  targets: readonly AiAssignTarget[],
): AiAssignTarget[] {
  const applied: AiAssignTarget[] = [];
  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]!;
    setFeatureService(config, FEATURE_DEFINITION_BY_TARGET[target], service);
    applied.push(target);
  }
  return applied;
}
