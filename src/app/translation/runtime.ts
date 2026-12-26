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
import {createTranslationIdentityPolicy, type CacheRequestMode, type TranslationRequestIdentityContext} from '@/src/services/translation/requestIdentity';
import {isCacheableResult} from '@/src/services/translation/broker/protocol';
import {supportsNativeTranslationBatch, supportsTranslationGlossary} from '@/src/services/translation/capabilities';
import {getModelUsageRepository} from '@/src/platform/storage/modelUsageRepository';
import {getTranslationStatsRepository} from '@/src/platform/storage/translationStatsRepository';
import {getPrivacyActivityRepository} from '@/src/platform/storage/privacyActivityRepository';
import {createTranslationRequestScheduler} from '@/src/services/translation/requestScheduler';
import {createTranslationAvailability} from '@/src/services/translation/availability';
import {
    attachTranslationSnapshotBase,
    createTranslationProviderConfigSnapshot,
    getTranslationGlossarySourceText,
    seedSnapshotGlossaryEntries,
} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderConfigSnapshot} from '@/src/services/translation/types';
import type {TranslationCacheBulkLookupRequest, VideoTranslationCacheBulkLookupRequest} from '@/src/app/background/handlers/translationCache';
import {isCompositeTranslationProviderId} from '@/src/core/config/compositeTranslation';
import {isNativeTranslationBatchEnabled} from '@/src/core/config/nativeBatch';
import {resolveModelThinkingPreference} from '@/src/core/config/modelThinking';
import {isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
import {findGlossaryMatches, resolveGlossaryEntries} from '@/src/core/glossary';
import {buildPageSummaryReference} from '@/src/core/translation/pageSummaryReference';
import {escapePageContextDelimiters} from '@/src/core/translation/prompts';
import {hasTranslationContent} from '@/src/core/translation/result';
import {SUBTITLE_CONTEXT_LIMIT} from '@/src/core/translation/subtitleContext';
import {sha256Hex} from '@/src/shared/function/sha256';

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

const bulkLookupIdentity = createTranslationIdentityPolicy({
    resolveConfiguredModel,
    serviceTypes: servicesType,
    endpointResolver: {
        resolveOpenAICompatibleEndpoint,
        aiSdkTransportProfile: AI_SDK_TRANSPORT_PROFILE,
    },
    buildTranslationCacheKey,
});

const BULK_LOOKUP_DIRECT_PAGE_CONTEXT_LIMIT = 240;
const BULK_LOOKUP_MAX_PAGE_CONTEXT_CHARS = 4_000;
const BULK_LOOKUP_AI_STANDALONE_MIN_CHARS = 32;

async function runBulkLookupTranslationCache(
    request: TranslationCacheBulkLookupRequest,
    forcedVideo: boolean,
): Promise<Array<string | null>> {
    const origins = request.origins;
    if (origins.length === 0) return [];
    await cachePolicy.ready;
    let current = getConfigSnapshot();
    const selectedService = request.serviceOverride || current.service;
    if (
        !current.useCache
        || current.privacyProtection?.enabled
        || isTranslationServiceDisabled(current.disabledTranslationServices, selectedService)
        || isCompositeTranslationProviderId(selectedService)
    ) {
        return origins.map(() => null);
    }
    const {sourceLanguage, targetLanguage} = getTranslationLanguages({
        sourceLanguage: request.sourceLanguage?.trim() || current.from,
        targetLanguage: request.targetLanguage?.trim() || current.to,
    });
    const selectedModel = bulkLookupIdentity.getSelectedModel(current, selectedService, request.modelOverride);
    const glossaryContext = forcedVideo ? 'video' : (request.documentBatch === true ? 'document' : 'page');
    const supportsGlossary = supportsTranslationGlossary(selectedService, selectedModel, servicesType);
    const selectedGlossaryIds = request.glossaryIds ?? (
        glossaryContext === 'document' ? current.documentGlossaryIds
            : glossaryContext === 'video' ? current.videoGlossaryIds : null
    );
    const resolvedGlossaryEntries = current.glossaryEnabled && supportsGlossary
        ? resolveGlossaryEntries(current.glossaryLibraries!, {
            text: getTranslationGlossarySourceText([...origins]),
            sourceLanguage,
            targetLanguage,
            glossaryIds: selectedGlossaryIds ? [...selectedGlossaryIds] : null,
        }).terms
        : [];
    const glossaryTerms = resolvedGlossaryEntries.map(({source, target}) => ({source, target: target || source}));
    current = Object.freeze(attachTranslationSnapshotBase({
        ...current,
        glossaryTerms: Object.freeze(glossaryTerms.map(term => Object.freeze({...term}))),
        glossaryMatchContext: Object.freeze({
            context: glossaryContext,
            sourceLanguage,
            targetLanguage,
            preserveCommonWebTerms: supportsGlossary && glossaryContext === 'page',
            glossaryIds: selectedGlossaryIds ? Object.freeze([...selectedGlossaryIds]) : null,
        }),
    }, current));
    if (supportsGlossary && resolvedGlossaryEntries.length) {
        seedSnapshotGlossaryEntries(current, [...origins], resolvedGlossaryEntries);
        const seenItems = new Set<string>();
        for (const item of origins) {
            if (seenItems.has(item)) continue;
            seenItems.add(item);
            const matched = new Set<typeof resolvedGlossaryEntries[number]>();
            for (const match of findGlossaryMatches(item.normalize('NFC'), resolvedGlossaryEntries)) {
                matched.add(match.entry);
            }
            seedSnapshotGlossaryEntries(
                current,
                item,
                matched.size ? resolvedGlossaryEntries.filter(entry => matched.has(entry)) : [],
            );
        }
    }
    const subtitleContext = !forcedVideo && glossaryContext === 'document'
        && bulkLookupIdentity.isPromptBasedAI(current, selectedService, request.modelOverride)
        && typeof request.subtitleContext === 'string'
        ? request.subtitleContext.trim().slice(0, SUBTITLE_CONTEXT_LIMIT)
        : '';
    const execution: TranslationRequestIdentityContext = {
        config: current,
        service: selectedService,
        sourceLanguage,
        targetLanguage,
        enableAIContext: forcedVideo ? false : (request.enableAIContext ?? current.enableAIContext),
        nativeBatchEnabled: supportsNativeTranslationBatch(selectedService) && (request.enableNativeBatch
            ?? isNativeTranslationBatchEnabled(selectedService, current.nativeBatchTranslationEnabled)),
        thinking: resolveModelThinkingPreference(current.modelThinking, selectedService, selectedModel),
    };
    const rawPageContext = !forcedVideo && typeof request.pageContext === 'string' ? request.pageContext : '';
    let basePageContext = '';
    if (!forcedVideo && bulkLookupIdentity.isAIContextEnabled(execution, request.modelOverride) && rawPageContext.trim()) {
        if (rawPageContext.trim().length <= BULK_LOOKUP_DIRECT_PAGE_CONTEXT_LIMIT) {
            basePageContext = rawPageContext.trim();
        } else {
            const summaryKey = buildTranslationCacheKey({
                requestMode: 'page-summary',
                pageSummaryPolicy: {version: 2},
                sourceLanguage: current.from,
                targetLanguage: '',
                sourceText: rawPageContext,
                service: selectedService,
                model: selectedModel,
                modelThinking: execution.thinking,
                endpoint: bulkLookupIdentity.getProviderEndpoint(current, selectedService),
                customBody: current.customBody[selectedService] || '',
                ...(current.customHeaders?.[selectedService] ? {customHeaders: current.customHeaders[selectedService]} : {}),
                transportProfile: servicesType.isAiSdk(selectedService) ? AI_SDK_TRANSPORT_PROFILE : undefined,
            });
            const cachedSummary = await translationCache.get(summaryKey);
            if (!cachedSummary) return origins.map(() => null);
            basePageContext = buildPageSummaryReference(cachedSummary, rawPageContext, [...origins]);
        }
    }
    const safePageContext = escapePageContextDelimiters(basePageContext);
    const safeSubtitleContext = escapePageContextDelimiters(subtitleContext);
    const subtitleTag = safeSubtitleContext ? `<subtitle_context>\n${safeSubtitleContext}\n</subtitle_context>` : '';
    const formatPageContext = (base: string): string => {
        if (!subtitleTag) return base;
        if (!base) return subtitleTag.slice(0, BULK_LOOKUP_MAX_PAGE_CONTEXT_CHARS);
        return `${base}\n${subtitleTag}`.slice(0, BULK_LOOKUP_MAX_PAGE_CONTEXT_CHARS);
    };
    const cachePageContext = formatPageContext(safePageContext);
    const context = typeof request.context === 'string' ? request.context : '';
    const effectiveSubtitleContext = subtitleContext || undefined;
    // 视频字幕统一查规范 single 键：覆盖 LLM 单条、LLM 批译 singleMirrors，以及确定性机翻统一的 batch/single 键。
    const cacheMode: CacheRequestMode = forcedVideo
        ? 'single'
        : request.aiMultiSegment === true && !supportsNativeTranslationBatch(selectedService)
            ? 'ai-multi-segment'
            : 'batch';
    const originCounts = cacheMode === 'ai-multi-segment' ? new Map<string, number>() : undefined;
    if (originCounts) {
        for (const origin of origins) originCounts.set(origin, (originCounts.get(origin) ?? 0) + 1);
    }
    const seenNeighborIdentities = originCounts ? new Map<string, number>() : undefined;
    const keyByOrigin = originCounts ? undefined : new Map<string, string>();
    const keys = origins.map((origin, index) => {
        if (!hasTranslationContent(origin)) return '';
        if (keyByOrigin) {
            const cachedKey = keyByOrigin.get(origin);
            if (cachedKey !== undefined) return cachedKey;
        }
        let sourceIdentity: string | string[] = origin;
        if (originCounts) {
            const isShort = origin.trim().length < BULK_LOOKUP_AI_STANDALONE_MIN_CHARS;
            const isDuplicate = originCounts.get(origin)! > 1;
            if (isShort || isDuplicate) {
                const prevTail = (origins[index - 1] ?? '').slice(-120);
                const nextHead = (origins[index + 1] ?? '').slice(0, 120);
                const baseNeighbor = `neighbor:${sha256Hex(`${prevTail}\0${nextHead}`)}`;
                const dedupKey = `${origin}\0${baseNeighbor}`;
                const occurrence = seenNeighborIdentities!.get(dedupKey) ?? 0;
                seenNeighborIdentities!.set(dedupKey, occurrence + 1);
                const neighborIdentity = occurrence > 0 ? `${baseNeighbor}:${occurrence}` : baseNeighbor;
                sourceIdentity = ['para', origin, neighborIdentity];
            }
        }
        const built = bulkLookupIdentity.buildCacheKey(
            execution,
            sourceIdentity,
            context,
            cachePageContext,
            cacheMode,
            request.modelOverride,
            undefined,
            effectiveSubtitleContext,
        );
        keyByOrigin?.set(origin, built);
        return built;
    });
    const lookupKeys = keys.filter(Boolean);
    if (lookupKeys.length === 0) return [...origins];
    const uniqueKeys = [...new Set(lookupKeys)];
    const values = await translationCache.getMany(uniqueKeys);
    const valueByKey = new Map(uniqueKeys.map((key, index) => [key, values[index] ?? null]));
    const validationContext = {
        ...execution,
        acceptUnchangedResult: false,
        subtitleContextEnabled: Boolean(subtitleContext),
        privateContext: undefined,
        trace: {cachedSegments: 0, shared: false, upstreamCalls: 0, upstreamMs: 0, routeAttempts: [], privacyActivityGeneration: 0},
    };
    return origins.map((origin, index) => {
        if (!hasTranslationContent(origin)) return origin;
        const value = valueByKey.get(keys[index]!) ?? null;
        return value !== null && isCacheableResult(origin, value, validationContext) ? value : null;
    });
}

/**
 * 与 broker / cachedExecution / requestIdentity 完全同源的批量缓存预查，
 * 让文档翻译在启动网络 worker 前用 1–2 次批量 IDB 读取解析已缓存段落。
 */
export function bulkLookupTranslationCache(
    request: TranslationCacheBulkLookupRequest,
): Promise<Array<string | null>> {
    return runBulkLookupTranslationCache(request, false);
}

/** 视频字幕批量规范缓存预查：强制 video 语境，单次 getMany 事务命中 LLM/MT 历史译文。 */
export function bulkLookupVideoTranslationCache(
    request: VideoTranslationCacheBulkLookupRequest,
): Promise<Array<string | null>> {
    return runBulkLookupTranslationCache({
        origins: request.origins,
        serviceOverride: request.serviceOverride,
        sourceLanguage: request.sourceLanguage,
        targetLanguage: request.targetLanguage,
        modelOverride: request.modelOverride,
        enableNativeBatch: request.enableNativeBatch,
        context: request.context,
        glossaryIds: request.glossaryIds ?? undefined,
    }, true);
}
