/**
 * @file src/features/video-subtitle/content/videoBatchTranslate.ts
 * 文件职责：为视频字幕各消费入口提供统一批译块大小判定与可选流式批量翻译包装器。
 * 主要内容：复用 catalog/customOpenAI/composite 配置判定 AI 服务返回 20 条批块、机翻服务返回 24 条批块；在支持持久流式 Port 且为非原生合批 AI 服务时优先调用 translateTextBatchStreaming 逐句回调 onSegment 以降低首句等待延迟，在 userscript、非 AI、原生合批或缺少流式接口时透明回退 translateVideoTextBatch。
 * 模块边界：只编排既有 translation client 接口与服务档案判定，不持有缓存、队列、播放器状态或 DOM，不重复实现协议解析。
 */
import {servicesType} from '@/src/core/config/catalog';
import {
  getCompositeTranslationProvider,
  type CompositeTranslationProvider,
} from '@/src/core/config/compositeTranslation';
import {
  isConfiguredCustomOpenAIProvider,
  type CustomOpenAIProvider,
} from '@/src/core/config/customOpenAI';
import {getFeatureModelById} from '@/src/core/config/featureServices';
import {resolveVideoModelThinkingPreference} from '@/src/core/config/modelThinking';
import {config} from '@/src/services/config/store';
import * as translationClient from '@/src/services/translation/client';
import type {VideoTranslateContextOptions} from '@/src/services/translation/client';

export const VIDEO_LLM_BATCH_SIZE = 20;
export const VIDEO_MT_BATCH_SIZE = 24;

function isAiVideoService(
  service: string,
  providers: readonly CustomOpenAIProvider[] = config.customOpenAIProviders,
  composites: readonly CompositeTranslationProvider[] = config.compositeTranslationProviders,
): boolean {
  const composite = getCompositeTranslationProvider(composites, service);
  return servicesType.isAI(service)
    || isConfiguredCustomOpenAIProvider(providers, service)
    || Boolean(composite?.services.some(member => (
      servicesType.isAI(member) || isConfiguredCustomOpenAIProvider(providers, member)
    )));
}

/** 按当前视频翻译服务类型返回确定性批译块大小（LLM 20、机翻 24）。 */
export function getVideoSubtitleBatchSize(
  service: string = config.videoService || config.service,
  providers: readonly CustomOpenAIProvider[] = config.customOpenAIProviders,
  composites: readonly CompositeTranslationProvider[] = config.compositeTranslationProviders,
): number {
  return isAiVideoService(service, providers, composites)
    ? VIDEO_LLM_BATCH_SIZE
    : VIDEO_MT_BATCH_SIZE;
}

/**
 * 批量翻译视频字幕：传入 onSegment 且当前环境与 AI 服务支持非原生合批流式 Port 时
 * 调用 translateTextBatchStreaming 逐句回传；其余场景透明回退 translateVideoTextBatch。
 */
export function translateVideoTextBatchWithFallback(
  origins: string[],
  signal?: AbortSignal,
  sourceLanguage?: string,
  contextOptions?: VideoTranslateContextOptions,
  onSegment?: (index: number, translation: string) => void,
): Promise<string[]> {
  if (import.meta.env.BROWSER !== 'userscript' && onSegment && origins.length >= 2) {
    const service = config.videoService || config.service;
    const streamingFn = translationClient.translateTextBatchStreaming;
    if (typeof streamingFn === 'function') {
      const model = getFeatureModelById(config, 'video', service);
      const nonBlankCount = origins.reduce((count, text) => count + (typeof text === 'string' && text.trim().length > 0 ? 1 : 0), 0);
      if (
        nonBlankCount >= 2
        && (servicesType.isUseAIContext(service, model) || isConfiguredCustomOpenAIProvider(config.customOpenAIProviders, service))
      ) {
        const thinkingOverride = resolveVideoModelThinkingPreference(config.modelThinking, config.videoThinkingEffort, service, model);
        const title = typeof document === 'undefined' ? '' : document.title;
        const subtitleContext = contextOptions?.subtitleContext?.trim();
        const discourseContext = contextOptions?.discourseContext?.trim();
        return streamingFn(
          origins,
          `视频字幕：${title}`,
          {
            signal,
            serviceOverride: service,
            modelOverride: model,
            thinkingOverride,
            sourceLanguage: sourceLanguage || config.from,
            targetLanguage: config.to,
            priority: contextOptions?.prefetch === false ? 'interactive' : 'batch',
            glossaryIds: config.videoGlossaryIds,
            glossaryContext: 'video',
            useCache: config.useCache,
            enableAIContext: false,
            enableNativeBatch: false,
            skipLanguageDetection: true,
            ...(subtitleContext ? {subtitleContext} : {}),
            ...(discourseContext ? {discourseContext} : {}),
          },
          onSegment,
        );
      }
    }
  }
  return translationClient.translateVideoTextBatch(origins, signal, sourceLanguage, contextOptions);
}
