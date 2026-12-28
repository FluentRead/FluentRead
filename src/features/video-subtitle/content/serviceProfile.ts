/**
 * @file src/features/video-subtitle/content/serviceProfile.ts
 * 文件职责：为视频字幕内容运行时提供翻译服务标签、预翻译窗口与字幕上下文能力的纯判定。
 * 主要内容：识别内置、动态 OpenAI-compatible 及组合服务，用保存的 profile 名称生成标签，为 AI 服务及含 AI 成员的组合选择较长预取窗口，并严格复用 core/config 判定当前视频服务与模型是否支持提示词型 subtitleContext（机器翻译与原生翻译模型均返回 false）。
 * 模块边界：本文件只读取传入的服务 profile 和配置快照，不访问 DOM、播放器、网络或持久化；字幕生命周期仍由同目录 runtime 编排。
 */
import {options, servicesType} from '@/src/core/config/catalog';
import {
  getCustomOpenAIProviderLabel,
  isConfiguredCustomOpenAIProvider,
  type CustomOpenAIProvider,
} from '@/src/core/config/customOpenAI';
import {
  getCompositeTranslationProvider,
  hasCompositeTranslationAIContext,
  isCompositeTranslationProviderId,
  type CompositeTranslationProvider,
} from '@/src/core/config/compositeTranslation';
import {getFeatureModelById} from '@/src/core/config/featureServices';
import {
  DEFAULT_VIDEO_PRETRANSLATION_WINDOW_SECONDS,
  normalizeVideoPretranslationWindowSeconds,
} from '@/src/core/config/model/interactionDefaults';
import type {Config} from '@/src/core/config/model';
import {config} from '@/src/services/config/store';

export const VIDEO_PRETRANSLATION_MACHINE_WINDOW_MS = 10_000;
export const VIDEO_PRETRANSLATION_AI_WINDOW_MS = DEFAULT_VIDEO_PRETRANSLATION_WINDOW_SECONDS * 1_000;

export function getVideoPretranslationWindowMs(
  service: string,
  providers: readonly CustomOpenAIProvider[] = config.customOpenAIProviders,
  composites: readonly CompositeTranslationProvider[] = config.compositeTranslationProviders,
  aiWindowSeconds: number = config.videoPretranslationWindowSeconds,
): number {
  const composite = getCompositeTranslationProvider(composites, service);
  return servicesType.isAI(service) || isConfiguredCustomOpenAIProvider(providers, service)
    || composite?.services.some(member => servicesType.isAI(member) || isConfiguredCustomOpenAIProvider(providers, member))
    ? normalizeVideoPretranslationWindowSeconds(aiWindowSeconds) * 1_000
    : VIDEO_PRETRANSLATION_MACHINE_WINDOW_MS;
}

export function getVideoServiceLabel(
  service: string,
  providers: readonly CustomOpenAIProvider[] = config.customOpenAIProviders,
  composites: readonly CompositeTranslationProvider[] = config.compositeTranslationProviders,
): string {
  const item = options.services.find((candidate: any) => candidate.value === service);
  return item?.label || getCompositeTranslationProvider(composites, service)?.name || getCustomOpenAIProviderLabel(providers, service);
}

/** 判定当前视频翻译服务（含组合启用成员与视频级模型覆盖）是否消费提示词型 subtitleContext。 */
export function supportsVideoSubtitleContext(
  service: string,
  configSnapshot: Partial<Config> = config,
): boolean {
  if (!service) return false;
  if (isCompositeTranslationProviderId(service)) {
    return hasCompositeTranslationAIContext(configSnapshot, service);
  }
  const model = getFeatureModelById(
    {...configSnapshot, service: configSnapshot.service ?? service},
    'video',
    service,
  );
  return servicesType.isUseAIContext(service, model);
}
