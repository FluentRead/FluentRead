/**
 * @file src/services/translation/broker/cachedExecution.ts
 * 文件职责：封装翻译 broker 的页面摘要复用、单条与批量翻译持久缓存读写、在途 pending 去重及共享超时恢复逻辑。
 * 主要内容：提供 createBrokerCachedExecution 工厂，统筹短参考直通与跨请求引用计数共享的页面摘要在途去重及缓存、单条/批量缓存命中与上下文泄漏复核、AI 多段整包重算及批内去重回填落库。
 * 模块边界：仅负责缓存与在途合并执行层，底层传输调度归 providerTransport，上下文/回显恢复归 recoveryPipeline，高层请求校验与组合路由留在 broker.ts。
 * 摘要共享：同一页面摘要跨取消归属引用计数共享，任一等待者取消或超时不影响同批其他段落，仅当全部活跃等待者离开才中止并释放 pending。
 */
import type {
    TranslationBatchRequestMessage,
    TranslationBrokerDependencies,
    TranslationSingleRequestMessage,
} from '../types';
import {
    attachTranslationBatchFailedSlotObserver,
    attachTranslationProviderConfig,
    getImageLabelSlots,
    getTranslationBatchFailedSlotObserver,
    getTranslationImageInput,
    isImageTextBatch,
    type TranslationBatchFailedSlot,
} from '../requestSnapshot';
import {
    normalizeDeadlineTimeoutMs,
    TranslationProviderDeadlineError,
} from '../requestDeadline';
import type {CacheRequestMode, createTranslationIdentityPolicy} from '../requestIdentity';
import {supportsNativeTranslationBatch} from '../capabilities';
import {hasTranslationContent} from '@/src/core/translation/result';
import {PrivacyProtectionError} from '@/src/core/privacy/policy';
import {sha256Hex} from '@/src/shared/function/sha256';
import {
    buildPendingRequestKey,
    getRemainingDeadlineMs,
    isCacheableResult,
    isCacheableSingleResult,
    runWithinDeadline,
    throwIfRequestAborted,
    usesImageTextContext,
    type PageSummaryResult,
    type TranslationRequestExecution,
} from './protocol';
import type {createBrokerCacheStore} from './cacheStore';
import type {createBrokerProviderTransport} from './providerTransport';
import type {createBrokerRecoveryPipeline} from './recoveryPipeline';

const PAGE_SUMMARY_LIMIT = 1200;
// 仅一至两句短参考直接发送；不能使用摘要输出上限作阈值，否则长页逐段重复输入反而更贵。
const DIRECT_PAGE_CONTEXT_LIMIT = 240;
/** AI 多段中短于此阈值的片段（如单词/短标签）仍绑定局部邻段摘要，避免多义词跨语境误复用。 */
const AI_STANDALONE_PARAGRAPH_MIN_CHARS = 32;

export interface BrokerCachedExecutionDependencies {
    deps: TranslationBrokerDependencies;
    now: () => number;
    warn: (message: string, error: unknown) => void;
    identity: ReturnType<typeof createTranslationIdentityPolicy>;
    cacheStore: ReturnType<typeof createBrokerCacheStore>;
    providerTransport: ReturnType<typeof createBrokerProviderTransport>;
    recoveryPipeline: ReturnType<typeof createBrokerRecoveryPipeline>;
}

export function createBrokerCachedExecution(ctx: BrokerCachedExecutionDependencies) {
    const {deps, now, warn, identity, cacheStore, providerTransport, recoveryPipeline} = ctx;
    const {isAIContextEnabled, buildCacheKey} = identity;
    const failedBatchSlots = new WeakMap<readonly string[], readonly TranslationBatchFailedSlot[]>();

    async function addPageSummary(
        execution: TranslationRequestExecution,
        pageContext: string,
        useCache: boolean,
        requestGeneration: number,
        requestDeadline: number,
        modelOverride?: string,
        requestTimeoutMs?: number,
    ): Promise<PageSummaryResult> {
        if (!isAIContextEnabled(execution, modelOverride) || !pageContext.trim()) return {context: '', summarized: false};

        // 很短的参考省掉一次付费调用及首段串行等待；更长材料仍摘要并复用，控制整页累计输入。
        if (pageContext.trim().length <= DIRECT_PAGE_CONTEXT_LIMIT) return {context: pageContext.trim(), summarized: false};

        const key = cacheStore.buildPageSummaryCacheKey(execution, pageContext, modelOverride);
        if (useCache) {
            const cached = cacheStore.getPageSummaryCache(key);
            if (cached) return cached;
        }

        const summaryTimeoutMs = normalizeDeadlineTimeoutMs(requestTimeoutMs as number);
        // 摘要跨取消归属引用计数共享：任一等待者取消或超时都释放自身计数，最后一个活跃等待者离开才中止底层摘要。
        const pendingKey = `${buildPendingRequestKey(key, requestGeneration)}:cache:${useCache ? 'on' : 'off'}${cacheStore.pendingIdentitySuffix(execution, modelOverride)}`;
        return cacheStore.joinRefCountedPending(
            cacheStore.pendingPageSummaries,
            pendingKey,
            requestDeadline,
            execution.abortSignal,
            undefined,
            async (sharedSignal): Promise<PageSummaryResult> => {
                const sharedExecution: TranslationRequestExecution = {
                    ...execution,
                    ownershipKey: undefined,
                    abortSignal: sharedSignal,
                };
                const fallback: PageSummaryResult = {context: pageContext, summarized: false};
                try {
                    // 步骤 1：先读持久缓存，覆盖 MV3 service worker 重启后的重复摘要。
                    if (useCache) {
                        const persisted = await cacheStore.readCacheWithPendingValue(requestGeneration, key);
                        throwIfRequestAborted(sharedSignal);
                        if (persisted !== null) {
                            const cachedSummary: PageSummaryResult = {context: persisted, summarized: true};
                            if (requestGeneration === cacheStore.getCacheGeneration()) cacheStore.cachePageSummary(key, cachedSummary);
                            return cachedSummary;
                        }
                    }

                    // 步骤 2：缓存未命中时生成短摘要，失败时回退到原始上下文。
                    const result = await providerTransport.callProviderWithinDeadline(
                        sharedExecution,
                        attachTranslationProviderConfig({
                            origin: '',
                            context: '',
                            pageContext: '',
                            summaryPrompt: deps.promptBuilder.buildPageSummaryPrompt(pageContext),
                            summarySystemPrompt: deps.promptBuilder.buildPageSummarySystemPrompt(),
                            serviceOverride: execution.service,
                            sourceLanguage: execution.sourceLanguage,
                            targetLanguage: execution.targetLanguage,
                            modelOverride,
                            thinkingOverride: execution.thinking,
                            requestTimeoutMs: summaryTimeoutMs,
                        }, execution.config),
                    );
                    const summary = typeof result === 'string' ? result.trim().slice(0, PAGE_SUMMARY_LIMIT) : '';
                    const summarized: PageSummaryResult = summary
                        ? {context: `Page summary (AI-generated reference):\n${summary}`, summarized: true}
                        : fallback;
                    if (useCache && requestGeneration === cacheStore.getCacheGeneration()) cacheStore.cachePageSummary(key, summarized);
                    if (useCache && summarized.summarized) await cacheStore.persistCacheWrite(requestGeneration, key, summarized.context);
                    return summarized;
                } catch (error) {
                    if (sharedSignal.aborted || (error instanceof Error && error.name === 'AbortError')) {
                        throw error;
                    }
                    if (error instanceof PrivacyProtectionError) throw error;
                    warn('[FluentRead] page context summary failed; using extracted context:', error);
                    // 超时只是本次摘要预算耗尽，不能把原上下文当成成功摘要缓存，否则同 key 无法重试。
                    if (!(error instanceof TranslationProviderDeadlineError)
                        && useCache
                        && requestGeneration === cacheStore.getCacheGeneration()) {
                        cacheStore.cachePageSummary(key, fallback);
                    }
                    return fallback;
                }
            },
        );
    }

    async function translateSingleWithCache(
        execution: TranslationRequestExecution,
        message: TranslationSingleRequestMessage,
        context: string,
        pageContext: string,
        cachePageContext: string,
        useCache: boolean,
        requestGeneration: number,
        requestDeadline: number,
        _pendingBudgetMs: number,
        recoverSharedDeadline = true,
    ): Promise<string> {
        const key = buildCacheKey(
            execution,
            message.origin,
            context,
            cachePageContext,
            message.validateInlineCodeTranslation === true ? 'inline-code-v1'
                : message.markupMode === 'inline-markup' ? 'inline-markup-v1'
                    : message.validateTranslationSlots === true ? 'slot-protocol' : 'single',
            message.modelOverride,
            message.sourceLanguageDetectionText,
            message.subtitleContext,
        );
        const imageInput = getTranslationImageInput(message);
        const imageSuffix = imageInput ? `:image:${sha256Hex(imageInput)}` : '';
        const pendingKey = `${buildPendingRequestKey(key, requestGeneration)}:cache:${useCache ? 'on' : 'off'}${imageSuffix}${cacheStore.pendingIdentitySuffix(execution, message.modelOverride)}${cacheStore.pendingAnonymousConfigSuffix(execution)}${cacheStore.pendingCloudConfigSuffix(execution)}${recoverSharedDeadline ? '' : `:recovery-deadline:${requestDeadline}ms`}`;
        let joinedShared = false;
        try {
            return await cacheStore.joinRefCountedPending(
                cacheStore.pendingTranslations,
                pendingKey,
                requestDeadline,
                execution.abortSignal,
                () => {
                    joinedShared = true;
                    execution.trace.shared = true;
                },
                (sharedSignal) => {
                    const sharedExecution: TranslationRequestExecution = {
                        ...execution,
                        ownershipKey: undefined,
                        abortSignal: sharedSignal,
                    };
                    if (!useCache) {
                        return recoveryPipeline.callSingleProviderWithContextRecovery(
                            sharedExecution,
                            message,
                            context,
                            pageContext,
                            requestDeadline,
                        );
                    }
                    return (async () => {
                        // 步骤 1：先读持久缓存；未命中后只发起一次 provider 请求。
                        const cached = await runWithinDeadline(
                            () => cacheStore.readCacheWithPendingValue(requestGeneration, key),
                            requestDeadline,
                            now,
                            sharedSignal,
                        );
                        let leakedPageContext = false;
                        if (cached !== null) {
                            getRemainingDeadlineMs(requestDeadline, now);
                            // 缓存中的软重合可能是已经经过无上下文复验的合法译名；
                            // 只用明确边界/长复制信号否定旧缓存，避免每次都重译。
                            leakedPageContext = recoveryPipeline.isDefiniteRecoveryPageContextLeak(
                                sharedExecution,
                                message.origin,
                                cached,
                                pageContext,
                                message.modelOverride,
                            );
                            if (isCacheableSingleResult(sharedExecution, message, cached) && !leakedPageContext) {
                                sharedExecution.trace.cachedSegments = 1;
                                return cached;
                            }
                        }

                        const result = leakedPageContext
                            ? await recoveryPipeline.callSingleProviderWithoutPageContext(sharedExecution, message, requestDeadline, pageContext)
                            : await recoveryPipeline.callSingleProviderWithContextRecovery(sharedExecution, message, context, pageContext, requestDeadline);
                        if (isCacheableSingleResult(sharedExecution, message, result)) {
                            const cacheScope = sharedExecution.config.glossaryMatchContext?.context === 'video' ? 'video' : undefined;
                            await cacheStore.persistCacheWrite(requestGeneration, key, result, cacheScope);
                        }
                        return result;
                    })();
                },
            );
        } catch (error) {
            // 仅恢复早于自身截止时间的共享 transport 超时；普通失败和自身取消仍原样返回。
            if (!joinedShared || !recoverSharedDeadline || !(error instanceof TranslationProviderDeadlineError) || now() >= requestDeadline) throw error;
            // 恢复轮按原绝对截止时间去重；相同等待者共享一次重发，仍最多恢复一轮。
            execution.trace.shared = false;
            return translateSingleWithCache(execution, message, context, pageContext, cachePageContext, useCache,
                requestGeneration, requestDeadline, _pendingBudgetMs, false);
        }
    }

    function recordSingleMirror(mirrors: Map<string, string | null>, origin: string, value: string): void {
        const existing = mirrors.get(origin);
        mirrors.set(origin, existing === undefined || existing === value ? value : null);
    }

    function appendSingleMirrorWrites(
        execution: TranslationRequestExecution,
        mirrors: Map<string, string | null>,
        context: string,
        resolveSingleCachePageContext: (origin: string) => string,
        subtitleContext: string | undefined,
        modelOverride: string | undefined,
        entriesToWrite: Array<{key: string; value: string}>,
    ): void {
        for (const [origin, value] of mirrors) {
            if (value === null) continue;
            entriesToWrite.push({
                key: buildCacheKey(
                    execution,
                    origin,
                    context,
                    resolveSingleCachePageContext(origin),
                    'single',
                    modelOverride,
                    undefined,
                    subtitleContext,
                ),
                value,
            });
        }
    }

    async function translateBatchWithCache(
        execution: TranslationRequestExecution,
        message: TranslationBatchRequestMessage,
        context: string,
        pageContext: string,
        cachePageContext: string,
        resolveSingleCachePageContext: (origin: string) => string,
        useCache: boolean,
        requestGeneration: number,
        requestDeadline: number,
        _pendingBudgetMs: number,
        recoverSharedDeadline = true,
    ): Promise<string[]> {
        const imageContext = import.meta.env.BROWSER !== 'userscript' && usesImageTextContext(execution, message);
        const cacheMode: CacheRequestMode = imageContext ? 'image-context-v1'
            : message.aiMultiSegment === true && !supportsNativeTranslationBatch(execution.service)
            ? 'ai-multi-segment'
            : 'batch';
        const needsBatchKey = !useCache || cacheMode === 'image-context-v1';
        const batchKey = needsBatchKey
            ? buildCacheKey(
                execution,
                message.origin,
                context,
                cachePageContext,
                cacheMode,
                message.modelOverride,
                undefined,
                message.subtitleContext,
                imageContext ? getImageLabelSlots(message) : undefined,
            )
            : '';
        // 完整批次指纹仅用于 image-context-v1；普通批次和 AI 多段复用分项键生成 pending 身份，省去整批二次散列。
        const batchFingerprint = cacheMode === 'image-context-v1' ? sha256Hex(batchKey) : '';
        const neighborDependentIndexes = new Set<number>();
        let itemKeys: string[] | undefined;
        let batchPendingIdentity = batchKey;
        if (useCache) {
            const isVideoContext = execution.config.glossaryMatchContext?.context === 'video';
            const keyByOrigin = cacheMode === 'batch' || (cacheMode === 'ai-multi-segment' && isVideoContext)
                ? new Map<string, string>()
                : undefined;
            const originCounts = cacheMode === 'ai-multi-segment' && !isVideoContext ? new Map<string, number>() : undefined;
            if (originCounts) {
                for (const origin of message.origin) {
                    originCounts.set(origin, (originCounts.get(origin) ?? 0) + 1);
                }
            }
            const seenNeighborIdentities = originCounts ? new Map<string, number>() : undefined;
            itemKeys = message.origin.map((origin, index) => {
                if (keyByOrigin) {
                    const existingKey = keyByOrigin.get(origin);
                    if (existingKey !== undefined) return existingKey;
                }
                let neighborIdentity: string | undefined;
                if (originCounts) {
                    const isShort = origin.trim().length < AI_STANDALONE_PARAGRAPH_MIN_CHARS;
                    const isDuplicate = originCounts!.get(origin)! > 1;
                    if (isShort || isDuplicate) {
                        neighborDependentIndexes.add(index);
                        const prevTail = (message.origin[index - 1] ?? '').slice(-120);
                        const nextHead = (message.origin[index + 1] ?? '').slice(0, 120);
                        const baseNeighbor = `neighbor:${sha256Hex(`${prevTail}\0${nextHead}`)}`;
                        const dedupKey = `${origin}\0${baseNeighbor}`;
                        const occurrence = seenNeighborIdentities!.get(dedupKey) ?? 0;
                        seenNeighborIdentities!.set(dedupKey, occurrence + 1);
                        neighborIdentity = occurrence > 0 ? `${baseNeighbor}:${occurrence}` : baseNeighbor;
                    }
                }
                const built = cacheStore.buildBatchItemCacheKey(
                    execution, origin, index, batchFingerprint, context, cachePageContext, cacheMode, message.modelOverride,
                    message.subtitleContext, neighborIdentity,
                );
                keyByOrigin?.set(origin, built);
                return built;
            });
            if (!needsBatchKey) {
                batchPendingIdentity = itemKeys.map(itemKey => `${itemKey.length}:${itemKey}`).join(',');
            }
        }
        const pendingKey = `${buildPendingRequestKey(batchPendingIdentity, requestGeneration)}:cache:${useCache ? 'on' : 'off'}${cacheStore.pendingIdentitySuffix(execution, message.modelOverride)}${cacheStore.pendingAnonymousConfigSuffix(execution)}${cacheStore.pendingCloudConfigSuffix(execution)}${import.meta.env.BROWSER !== 'userscript' && message.documentBatch === true ? ':document-batch' : ''}${recoverSharedDeadline ? '' : `:recovery-deadline:${requestDeadline}ms`}`;
        const trackFailedSlots = isImageTextBatch(message);
        const outerFailedSlotObserver = trackFailedSlots ? getTranslationBatchFailedSlotObserver(message) : undefined;
        let joinedShared = false;
        try {
            const batchResult = await cacheStore.joinRefCountedPending(
                cacheStore.pendingBatches,
                pendingKey,
                requestDeadline,
                execution.abortSignal,
                () => {
                    joinedShared = true;
                    execution.trace.shared = true;
                },
                (sharedSignal) => {
                    const sharedExecution: TranslationRequestExecution = {
                        ...execution,
                        ownershipKey: undefined,
                        abortSignal: sharedSignal,
                    };
                    if (!useCache) {
                        if (!trackFailedSlots) {
                            return recoveryPipeline.callBatchProviderWithContextRecovery(
                                sharedExecution,
                                message,
                                context,
                                pageContext,
                                requestDeadline,
                            );
                        }
                        return (async () => {
                            const reported: TranslationBatchFailedSlot[] = [];
                            const result = await recoveryPipeline.callBatchProviderWithContextRecovery(
                                sharedExecution,
                                attachTranslationBatchFailedSlotObserver({...message}, slot => { reported.push(slot); }),
                                context,
                                pageContext,
                                requestDeadline,
                            );
                            if (reported.length) failedBatchSlots.set(result, reported);
                            return result;
                        })();
                    }
                    const resolvedItemKeys = itemKeys!;
                    return (async () => {
                        // 步骤 1：分项批量读取缓存，单次 IndexedDB 事务读取全部未命中热层的键。
                        const cached = await runWithinDeadline(
                            () => cacheStore.readCacheBatchWithPendingValues(requestGeneration, resolvedItemKeys),
                            requestDeadline,
                            now,
                            sharedSignal,
                        );
                        const leakedCachedIndexes = new Set<number>();
                        const validatedCached = cached.map((value, index) => {
                            if (!hasTranslationContent(message.origin[index] ?? '')) return message.origin[index] ?? '';
                            if (value === null || !isCacheableResult(message.origin[index]!, value, sharedExecution)) return null;
                            if (!recoveryPipeline.isDefiniteRecoveryPageContextLeak(
                                sharedExecution,
                                message.origin[index]!,
                                value,
                                pageContext,
                                message.modelOverride,
                            )) return value;
                            leakedCachedIndexes.add(index);
                            return null;
                        });
                        const missingIndexes = validatedCached
                            .map((value, index) => value === null ? index : -1)
                            .filter((index) => index >= 0);

                        if (missingIndexes.length === 0) {
                            getRemainingDeadlineMs(requestDeadline, now);
                            sharedExecution.trace.cachedSegments = message.origin.length;
                            if (sharedExecution.segmentObserver) {
                                validatedCached.forEach((value, index) => {
                                    sharedExecution.segmentObserver!(index, value as string);
                                });
                            }
                            return validatedCached as string[];
                        }

                        if (sharedExecution.segmentObserver) {
                            validatedCached.forEach((value, index) => {
                                if (value !== null) sharedExecution.segmentObserver!(index, value);
                            });
                        }

                        const missingEntries = missingIndexes.map((index) => ({index, origin: message.origin[index]}));
                        const normalMissingIndexes = missingIndexes.filter((index) => !leakedCachedIndexes.has(index));
                        if (cacheMode === 'image-context-v1' && normalMissingIndexes.length > 0) {
                            // 同图语境的邻槽本身就是 HTML 翻译输入，命中缺失时仍按完整原批次重算。
                            const translated = await recoveryPipeline.callBatchProviderWithContextRecovery(
                                sharedExecution,
                                message,
                                context,
                                pageContext,
                                requestDeadline,
                            );
                            const entriesToWrite: Array<{key: string; value: string}> = [];
                            translated.forEach((value, index) => {
                                if (isCacheableResult(message.origin[index], value, sharedExecution)) {
                                    entriesToWrite.push({key: resolvedItemKeys[index]!, value});
                                }
                            });
                            await cacheStore.persistCacheBatchWrite(requestGeneration, entriesToWrite);
                            return translated;
                        }
                        sharedExecution.trace.cachedSegments = message.origin.length - missingIndexes.length;
                        const translatedByKey = new Map<string, string>();
                        const failedKeys = new Map<string, string>();
                        const needsNeighborWindow = cacheMode === 'ai-multi-segment'
                            && normalMissingIndexes.some((index) => neighborDependentIndexes.has(index));
                        const handledLeakedIndexes = new Set<number>();
                        if (needsNeighborWindow) {
                            // 仅携带未命中多义/重复槽位所需的最小相邻窗口，既保留语境消歧又复用其余已命中段落。
                            const normalMissingSet = new Set(normalMissingIndexes);
                            const windowIndexSet = new Set<number>(normalMissingIndexes);
                            for (const index of normalMissingIndexes) {
                                if (!neighborDependentIndexes.has(index)) continue;
                                if (index - 1 >= 0) windowIndexSet.add(index - 1);
                                if (index + 1 < message.origin.length) windowIndexSet.add(index + 1);
                            }
                            const windowIndexes = [...windowIndexSet].sort((a, b) => a - b);
                            const emittedWindowSubsets = new Set<number>();
                            const windowExecution = sharedExecution.segmentObserver
                                ? {
                                    ...sharedExecution,
                                    segmentObserver: (subsetIndex: number, text: string) => {
                                        const originalIndex = windowIndexes[subsetIndex]!;
                                        if (!normalMissingSet.has(originalIndex)) return;
                                        emittedWindowSubsets.add(subsetIndex);
                                        sharedExecution.segmentObserver!(originalIndex, text);
                                    },
                                }
                                : sharedExecution;
                            const windowOrigins = windowIndexes.map((index) => message.origin[index]!);
                            const windowTranslated = await recoveryPipeline.callBatchProviderWithContextRecovery(
                                windowExecution,
                                windowIndexes.length === message.origin.length ? message : {...message, origin: windowOrigins},
                                context,
                                pageContext,
                                requestDeadline,
                            );
                            windowIndexes.forEach((originalIndex, subsetIndex) => {
                                const isLeakedNeighbor = leakedCachedIndexes.has(originalIndex);
                                if (!normalMissingSet.has(originalIndex) && !isLeakedNeighbor) return;
                                const value = windowTranslated[subsetIndex]!;
                                translatedByKey.set(resolvedItemKeys[originalIndex]!, value);
                                if (isLeakedNeighbor) handledLeakedIndexes.add(originalIndex);
                                if (sharedExecution.segmentObserver && !emittedWindowSubsets.has(subsetIndex)) {
                                    sharedExecution.segmentObserver(originalIndex, value);
                                }
                            });
                        }
                        const groups = [
                            {
                                entries: needsNeighborWindow ? [] : missingEntries.filter(({index}) => !leakedCachedIndexes.has(index)),
                                startWithoutPageContext: false,
                            },
                            {
                                entries: missingEntries.filter(({index}) => leakedCachedIndexes.has(index) && !handledLeakedIndexes.has(index)),
                                startWithoutPageContext: true,
                            },
                        ];
                        for (const group of groups) {
                            if (group.entries.length === 0) continue;
                            const uniqueEntries = [...new Map(group.entries.map(({origin, index}) => [
                                resolvedItemKeys[index],
                                origin,
                            ])).entries()];
                            const uniqueOrigins = uniqueEntries.map(([, origin]) => origin);
                            const emittedSubsets = new Set<number>();
                            const groupExecution = sharedExecution.segmentObserver
                                ? {
                                    ...sharedExecution,
                                    segmentObserver: (subsetIndex: number, text: string) => {
                                        const key = uniqueEntries[subsetIndex]![0];
                                        emittedSubsets.add(subsetIndex);
                                        for (const {index} of group.entries) {
                                            if (resolvedItemKeys[index] === key) sharedExecution.segmentObserver!(index, text);
                                        }
                                    },
                                }
                                : sharedExecution;
                            const groupMessage = trackFailedSlots
                                ? attachTranslationBatchFailedSlotObserver(
                                    {...message, origin: uniqueOrigins},
                                    ({index, error}) => {
                                        failedKeys.set(uniqueEntries[index]![0], error);
                                    },
                                )
                                : {...message, origin: uniqueOrigins};
                            const translated = await recoveryPipeline.callBatchProviderWithContextRecovery(
                                groupExecution,
                                groupMessage,
                                context,
                                pageContext,
                                requestDeadline,
                                group.startWithoutPageContext,
                            );
                            uniqueEntries.forEach(([key], index) => {
                                translatedByKey.set(key, translated[index]);
                                if (sharedExecution.segmentObserver && !emittedSubsets.has(index)) {
                                    for (const entry of group.entries) {
                                        if (resolvedItemKeys[entry.index] === key) sharedExecution.segmentObserver(entry.index, translated[index]);
                                    }
                                }
                            });
                        }

                        // 步骤 2：按原请求顺序回填结果，跳过失败回退槽的持久化缓存，并合并单次事务写入有效译文。
                        const result = [...validatedCached] as Array<string | null>;
                        const entriesToWrite: Array<{key: string; value: string}> = [];
                        const reportedFailedSlots: TranslationBatchFailedSlot[] = [];
                        // 文档批处理跳过逐段 single 镜像写入，避免长文档双倍放大 IndexedDB 写入并过早触发 10,000 条淘汰扫描。
                        const singleMirrors = cacheMode === 'ai-multi-segment' && message.documentBatch !== true
                            ? new Map<string, string | null>()
                            : undefined;
                        const writtenKeys = new Set<string>();
                        missingEntries.forEach(({index, origin}) => {
                            const itemKey = resolvedItemKeys[index]!;
                            const value = translatedByKey.get(itemKey);
                            result[index] = value as string;
                            const failedError = failedKeys.get(itemKey);
                            if (failedError !== undefined) {
                                reportedFailedSlots.push({index, error: failedError});
                                return;
                            }
                            if (!writtenKeys.has(itemKey) && isCacheableResult(origin, value, sharedExecution)) {
                                writtenKeys.add(itemKey);
                                entriesToWrite.push({key: itemKey, value});
                                if (singleMirrors) recordSingleMirror(singleMirrors, origin, value);
                            }
                        });
                        const isVideoWrite = sharedExecution.config.glossaryMatchContext?.context === 'video';
                        if (singleMirrors) {
                            appendSingleMirrorWrites(
                                sharedExecution,
                                singleMirrors,
                                context,
                                isVideoWrite ? () => '' : resolveSingleCachePageContext,
                                isVideoWrite ? undefined : message.subtitleContext,
                                message.modelOverride,
                                entriesToWrite,
                            );
                        }

                        await cacheStore.persistCacheBatchWrite(requestGeneration, entriesToWrite, isVideoWrite ? 'video' : undefined);
                        if (reportedFailedSlots.length) failedBatchSlots.set(result as string[], reportedFailedSlots);
                        return result as string[];
                    })();
                },
            );
            if (outerFailedSlotObserver) {
                const failedSlots = failedBatchSlots.get(batchResult);
                if (failedSlots) {
                    for (const slot of failedSlots) outerFailedSlotObserver(slot);
                }
            }
            return batchResult;
        } catch (error) {
            // 仅恢复早于自身截止时间的共享 transport 超时；普通失败和自身取消仍原样返回。
            if (!joinedShared || !recoverSharedDeadline || !(error instanceof TranslationProviderDeadlineError) || now() >= requestDeadline) throw error;
            // 恢复轮按原绝对截止时间去重；相同等待者共享一次重发，仍最多恢复一轮。
            execution.trace.shared = false;
            return translateBatchWithCache(execution, message, context, pageContext, cachePageContext,
                resolveSingleCachePageContext, useCache, requestGeneration, requestDeadline, _pendingBudgetMs, false);
        }
    }

    return {
        addPageSummary,
        translateSingleWithCache,
        translateBatchWithCache,
    };
}
