/**
 * @file src/app/translation/runtime.ts
 * 文件职责：在 app 层创建扩展与 userscript 共用的翻译 broker 单例，把配置、provider registry、缓存、端点和提示词依赖完整注入。
 * 主要内容：连接全局启停与在途取消、配置水合与缓存阈值订阅、服务类型和模型解析、OpenAI 兼容端点（含 MiniMax/MiMo 区域路由）、页面摘要 prompt、语言推导、凭据错误、缓存 key，以及扩展侧模型用量与翻译统计仓库，导出 translateWithCache、clear、cleanup 与用量查询。
 * 模块边界：本文件只做 broker composition，不解析 browser 消息、不实现 provider HTTP，也不管理页面队列；模型用量与翻译统计仅在扩展协议下落库，userscript 不会把统计分散写进网页 origin。
 */
import {translationProviderRegistry} from '@/src/providers/translation/registry';
import {AI_SDK_TRANSPORT_PROFILE, resolveOpenAICompatibleEndpoint} from '@/src/providers/translation/ai-sdk/endpoints';
import {config, configReady, subscribeConfig} from '@/src/services/config/store';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {resolveConfiguredModel, servicesType} from '@/src/core/config/catalog';
import {buildPageSummaryPrompt, buildPageSummarySystemPrompt} from '@/src/core/translation/prompts';
import {getTranslationLanguages} from '@/src/services/translation/languages';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {buildTranslationCacheKey, translationCache} from '@/src/services/translation/cache';
import {createTranslationCachePolicyBinding} from '@/src/services/translation/cachePolicyBinding';
import {getModelUsageRepository} from '@/src/platform/storage/modelUsageRepository';
import {getTranslationStatsRepository} from '@/src/platform/storage/translationStatsRepository';
import {getPrivacyActivityRepository} from '@/src/platform/storage/privacyActivityRepository';
import {createTranslationRequestScheduler} from '@/src/services/translation/requestScheduler';
import {createTranslationAvailability} from '@/src/services/translation/availability';
import {createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderConfigSnapshot} from '@/src/services/translation/types';

function isExtensionModelUsageRuntime(): boolean {
    const protocol = globalThis.location?.protocol;
    return protocol === 'chrome-extension:'
        || protocol === 'moz-extension:'
        || protocol === 'safari-web-extension:';
}

const cachePolicy = createTranslationCachePolicyBinding({
    ready: configReady,
    getConfig: () => config,
    subscribe: subscribeConfig,
    setLimits: (limits) => translationCache.setLimits(limits),
    warn: (error) => console.warn('[FluentRead] translation cache policy failed:', error),
});

/** 后台所有翻译入口共用的 scheduler；传入冻结快照以启用 requestScheduler 的 O(1) 引用签名备忘。 */
export const translationRequestScheduler = createTranslationRequestScheduler(
    getConfigSnapshot,
);

let cachedConfigSnapshot: TranslationProviderConfigSnapshot | undefined;
let cachedConfigSnapshotFields: unknown[] | undefined;
const snapshotObjectIds = new WeakMap<object, number>();
let nextSnapshotObjectId = 1;

function getSnapshotFieldId(value: unknown): string {
    if (value !== null && typeof value === 'object') {
        let id = snapshotObjectIds.get(value);
        if (id === undefined) {
            id = nextSnapshotObjectId++;
            snapshotObjectIds.set(value, id);
        }
        return `o:${id}`;
    }
    return `${typeof value}:${String(value)}`;
}

function readTranslationSnapshotFields(source: typeof config): unknown[] {
    return [
        source.service,
        source.from,
        source.to,
        source.useCache,
        source.enableAIContext,
        source.aiRequestTimeoutMs,
        source.maxConcurrentTranslations,
        source.translationRequestsPerSecond,
        source.translationRequestsPerMinute,
        source.freeTranslationOrder,
        source.freeTranslationMode,
        source.freeTranslationTimeoutMs,
        source.freeTranslationCooldownMs,
        source.deeplApiPlan,
        source.deeplx,
        source.deepseekApiType,
        source.azureOpenaiEndpoint,
        source.privacyProtection,
        source.privacyProtectionSecretTerms,
        source.disabledTranslationServices,
        source.glossaryEnabled,
        source.glossaryLibraries,
        source.documentGlossaryIds,
        source.videoGlossaryIds,
        source.model,
        source.customModel,
        source.modelThinking,
        source.smartRouting,
        source.customOpenAIProviders,
        source.customScriptProviders,
        source.compositeTranslationProviders,
        source.proxy,
        source.customBody,
        source.customHeaders,
        source.requestHeaderRules,
        source.serviceRequestLimits,
        source.modelRequestLimits,
        source.apiKeyRecoveryMs,
        source.apiKeyRotationEnabled,
        source.translationMaxRetries,
        source.system_role,
        source.user_role,
        source.token,
        source.apiKeys,
        source.nativeBatchTranslationEnabled,
        source.secret,
        source.serviceRegion,
        source.requireApiKey,
        source.youdaoAppKey,
        source.youdaoAppSecret,
        source.tencentSecretId,
        source.tencentSecretKey,
        source.myMemoryEmail,
    ];
}

function areSnapshotFieldsEqual(left: readonly unknown[], right: readonly unknown[]): boolean {
    for (let index = 0; index < left.length; index += 1) {
        if (!Object.is(left[index], right[index])) return false;
    }
    return true;
}

/** 仅投影翻译执行、调度与缓存身份实际消费的配置字段；基于 WeakMap 对象引用 ID 生成指纹，避免 count++ 触发 JSON.stringify(glossaryLibraries)。 */
export function computeTranslationSnapshotFingerprint(source: typeof config): string {
    return readTranslationSnapshotFields(source).map(getSnapshotFieldId).join('|');
}

subscribeConfig((nextConfig) => {
    if (!cachedConfigSnapshot || !cachedConfigSnapshotFields) return;
    const nextFields = readTranslationSnapshotFields(nextConfig);
    if (areSnapshotFieldsEqual(cachedConfigSnapshotFields, nextFields)) return;
    cachedConfigSnapshot = undefined;
    cachedConfigSnapshotFields = undefined;
});

export function getConfigSnapshot(): TranslationProviderConfigSnapshot {
    if (!cachedConfigSnapshot) {
        cachedConfigSnapshot = createTranslationProviderConfigSnapshot(config);
        cachedConfigSnapshotFields = readTranslationSnapshotFields(config);
    }
    return cachedConfigSnapshot;
}

const broker = createTranslationBroker({
    ready: cachePolicy.ready,
    getConfig: getConfigSnapshot,
    providers: translationProviderRegistry,
    cache: translationCache,
    serviceTypes: servicesType,
    endpointResolver: {
        resolveOpenAICompatibleEndpoint,
        aiSdkTransportProfile: AI_SDK_TRANSPORT_PROFILE,
    },
    promptBuilder: {
        buildPageSummaryPrompt,
        buildPageSummarySystemPrompt,
    },
    getMissingCredentialMessage,
    getTranslationLanguages,
    resolveConfiguredModel,
    buildTranslationCacheKey,
    // 在组合边界按构建能力移除统计依赖；broker 未注入的统计旁路默认不采集，代次为 0。
    // 扩展构建仍检查实际 origin，防止内容页把统计分散写入网页的 IndexedDB。
    ...(import.meta.env.BROWSER === 'userscript' ? {} : {
        captureModelUsageGeneration: () => isExtensionModelUsageRuntime()
            ? getModelUsageRepository().captureGeneration()
            : 0,
        recordModelUsage: async (events, generation) => {
            if (!isExtensionModelUsageRuntime()) return;
            getModelUsageRepository().recordBuffered(events, generation);
        },
        captureTranslationStatsGeneration: () => isExtensionModelUsageRuntime()
            ? getTranslationStatsRepository().captureGeneration()
            : 0,
        recordTranslationRequest: (event, generation) => {
            if (isExtensionModelUsageRuntime()) getTranslationStatsRepository().record(event, generation);
        },
        capturePrivacyActivityGeneration: () => isExtensionModelUsageRuntime()
            ? getPrivacyActivityRepository().captureGeneration()
            : 0,
        recordPrivacyActivity: (event, generation) => {
            if (isExtensionModelUsageRuntime()) void getPrivacyActivityRepository().record(event, generation);
        },
    }),
    requestScheduler: translationRequestScheduler,
});

/** 扩展与 userscript 共用的翻译 broker singleton。 */
export const {translateWithCache} = createTranslationAvailability({
    ready: configReady,
    getConfig: () => config,
    subscribe: subscribeConfig,
    translate: broker.translateWithCache,
});
export const clearTranslationCache = broker.clearTranslationCache;
export async function cleanupTranslationCache(): Promise<void> {
    await cachePolicy.ready;
    await broker.cleanupTranslationCache();
}

/** 管理请求等待当前阈值落地，再返回仅包含数量和容量的统计。 */
export async function getTranslationCacheStats() {
    await cachePolicy.applyLatest();
    return translationCache.getStats();
}
