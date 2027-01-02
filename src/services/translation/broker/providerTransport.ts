/**
 * @file src/services/translation/broker/providerTransport.ts
 * 文件职责：封装翻译 broker 对单个 provider 的调度入场、超时取消、API Key 轮换、隐私与术语保护及观测采集。
 * 主要内容：实现 provider 适配器解析（含自定义 OpenAI 兼容回退）、多 Key 轮换与 B站/硅基流动 Hunyuan-MT-7B 字面 emoji 严格校验重试、调度租约持有（端侧翻译如浏览器内置翻译与本地模型翻译默认豁免全局 HTTP RPS/RPM 限流，仅显式配置对应服务或模型限流时计入速率）、紧凑 JSON 批次封装解析，以及成功/失败后的模型用量口径校准与持久化。
 * 模块边界：负责单次上游调用的传输生命周期，依赖 broker/protocol 与 broker/telemetry 及翻译调度器，不处理持久化翻译缓存、在途去重或语义级上下文泄漏重译。
 * 用量写入：在调度任务内发起但不占用并发槽等待，调用方返回前仍等待写入结束。
 */

import {
    TRANSLATION_COMPACT_BATCH,
    TRANSLATION_COMPACT_BATCH_STREAM,
    TRANSLATION_STREAM_OBSERVER,
    type TranslationBrokerDependencies,
    type TranslationModelUsageObservation,
    type TranslationProvider,
    type TranslationRequestMessage,
} from '../types';
import {
    attachTranslationModelUsageObserver,
    attachTranslationProviderConfig,
    attachTranslationRequestScheduler,
    attachTranslationRouteObserver,
    getTranslationImageInput,
    getTranslationProviderConfig,
    getTranslationGlossarySourceSlots,
} from '../requestSnapshot';
import {createIncrementalJsonlSegmentParser, parseCompactBatch} from '../compactBatch';
import {normalizeDeadlineTimeoutMs, TranslationProviderDeadlineError} from '../requestDeadline';
import {prepareGlossaryRequest, prepareLiteralEmojiRetry} from '../glossaryProtection';
import {runWithApiKeyRotation} from '../apiKeyRotation';
import {
    type TranslationRequestLease,
    type TranslationRequestScheduler,
    TranslationRequestSchedulerDeadlineError,
} from '../requestScheduler';
import {serializeTranslationError} from '../errors';
import {preparePrivacyRequest} from '../privacyProtection';
import {currentConfiguredModel} from '../templates';
import {isLocalOpenAIService} from '../modelThinking';
import {normalizeMaxConcurrentTranslations} from '@/src/core/config/scheduling';
import type {createTranslationIdentityPolicy} from '../requestIdentity';
import {isCustomOpenAIProviderId, LEGACY_CUSTOM_OPENAI_PROVIDER_ID} from '@/src/core/config/customOpenAI';
import {getCustomScriptRegistryKey} from '@/src/core/config/customScriptProvider';
import {services} from '@/src/core/config/catalog';
import {LOCAL_TRANSLATION_MODEL_IDS} from '@/src/core/config/localTranslation';
import {decodeHunyuanPhrase} from '@/src/core/translation/localInference';
import {rebuildTranslationSlots} from '@/src/core/translation/slotProtocol';
import {createTokenStreamPreviewFilter} from '@/src/core/translation/streamPreviewFilter';
import {isDoubaoSeedTranslationModel} from '@/src/core/config/doubaoSeedTranslation';
import {
    getRemainingDeadlineMs,
    requestAbortError,
    throwIfRequestAborted,
    type PrivacyBlockPreflight,
    type TranslationRequestExecution,
} from './protocol';
import {modelUsageOutcome, type BrokerTelemetry} from './telemetry';

type IdentityPolicy = Pick<
    ReturnType<typeof createTranslationIdentityPolicy>,
    'getSelectedModel' | 'getEffectiveRequestModel'
>;

export interface BrokerProviderTransportOptions {
    readonly deps: TranslationBrokerDependencies;
    readonly now: () => number;
    readonly requestScheduler: TranslationRequestScheduler;
    readonly identity: IdentityPolicy;
    readonly quotaDigest: (execution: TranslationRequestExecution, model: string, transport?: boolean) => string;
    readonly telemetry: BrokerTelemetry;
}

function sameOriginPayload(left: string | readonly string[], right: string | readonly string[]): boolean {
    if (left === right) return true;
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => item === right[index]);
}

function canReuseCleanBlockPreflight(
    execution: TranslationRequestExecution,
    providerMessage: TranslationRequestMessage,
): boolean {
    const preflight = (execution as TranslationRequestExecution & {privacyBlockPreflight?: PrivacyBlockPreflight}).privacyBlockPreflight;
    if (!preflight) return false;
    if ('summaryPrompt' in providerMessage && providerMessage.summaryPrompt) return false;
    return preflight.service === execution.service
        && preflight.privacyProtection === execution.config.privacyProtection
        && preflight.privacyProtectionSecretTerms === execution.config.privacyProtectionSecretTerms
        && preflight.system_role === execution.config.system_role
        && preflight.user_role === execution.config.user_role
        && preflight.customBody === execution.config.customBody
        && sameOriginPayload(preflight.origin, providerMessage.origin)
        && preflight.context === providerMessage.context
        && preflight.pageContext === providerMessage.pageContext
        && preflight.subtitleContext === (providerMessage.subtitleContext ?? '')
        && preflight.discourseContext === (providerMessage.discourseContext ?? '')
        && preflight.sourceLanguageDetectionText === (providerMessage.sourceLanguageDetectionText ?? '');
}

const DEFAULT_LOCAL_LLM_CONCURRENCY = 4;

export function createLocalConcurrencyGate(
    now: () => number,
    maxConcurrency: number | (() => number),
) {
    let active = 0;
    const waiters: Array<() => void> = [];
    const resolveLimit = () => Math.max(1, typeof maxConcurrency === 'function' ? maxConcurrency() : maxConcurrency);

    const drain = () => {
        while (active < resolveLimit() && waiters.length > 0) {
            const wake = waiters.shift()!;
            wake();
        }
    };

    const acquire = (signal?: AbortSignal, deadlineAt?: number): Promise<void> => {
        if (signal?.aborted) return Promise.reject(requestAbortError());
        if (deadlineAt !== undefined && now() >= deadlineAt) {
            return Promise.reject(new TranslationRequestSchedulerDeadlineError());
        }
        if (active < resolveLimit()) {
            active += 1;
            return Promise.resolve();
        }
        return new Promise<void>((resolve, reject) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = (cb: () => void) => {
                if (settled) return;
                settled = true;
                if (timer !== undefined) clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                cb();
            };
            const onAbort = () => finish(() => reject(requestAbortError()));
            const wake = () => finish(() => {
                active += 1;
                resolve();
            });
            signal?.addEventListener('abort', onAbort, {once: true});
            if (deadlineAt !== undefined) {
                timer = setTimeout(
                    () => finish(() => reject(new TranslationRequestSchedulerDeadlineError())),
                    Math.max(0, deadlineAt - now()),
                );
            }
            waiters.push(wake);
        });
    };

    return {
        async run<T>(
            task: (lease: TranslationRequestLease) => Promise<T>,
            options: {signal?: AbortSignal; deadlineAt?: number},
        ): Promise<T> {
            await acquire(options.signal, options.deadlineAt);
            const holds: Promise<void>[] = [];
            const lease: TranslationRequestLease = {
                holdUntil: (settlement) => {
                    holds.push(Promise.resolve(settlement).then(() => undefined, () => undefined));
                },
            };
            try {
                return await task(lease);
            } finally {
                await Promise.all(holds);
                active -= 1;
                drain();
            }
        },
    };
}

export function createBrokerProviderTransport(options: BrokerProviderTransportOptions) {
    const {deps, now, requestScheduler, identity, quotaDigest, telemetry} = options;
    const {getSelectedModel, getEffectiveRequestModel} = identity;
    const localGates = new Map<string, ReturnType<typeof createLocalConcurrencyGate>>();

    function getLocalScheduler(service: string): TranslationRequestScheduler {
        let gate = localGates.get(service);
        if (!gate) {
            gate = createLocalConcurrencyGate(
                now,
                () => Math.min(
                    DEFAULT_LOCAL_LLM_CONCURRENCY,
                    normalizeMaxConcurrentTranslations(
                        (deps.getConfig() as {maxConcurrentTranslations?: number}).maxConcurrentTranslations,
                    ),
                ),
            );
            localGates.set(service, gate);
        }
        return {
            schedule: requestScheduler.schedule.bind(requestScheduler),
            scheduleAttempt: (task, opts) => gate!.run(task, {signal: opts?.signal, deadlineAt: opts?.deadlineAt}),
            observeResponse: requestScheduler.observeResponse.bind(requestScheduler),
        };
    }

    function getTranslationService(serviceName: string): TranslationProvider {
        const scriptKey = getCustomScriptRegistryKey(serviceName);
        const service = deps.providers[serviceName]
            || (isCustomOpenAIProviderId(serviceName)
                ? deps.providers[LEGACY_CUSTOM_OPENAI_PROVIDER_ID]
                : undefined)
            || (scriptKey ? deps.providers[scriptKey] : undefined);
        if (!service) throw new Error(`未找到翻译服务适配器: ${serviceName}`);
        return service;
    }

    /**
     * 把 requestTimeoutMs 落实为 broker 拥有的 provider 截止时间。
     *
     * content 端停止等待 runtime message 并不会取消 background 中的 fetch；如果只把
     * timeout 数字传给 provider，未实现 AbortSignal 的旧适配器会让 pending Map 永久
     * 保留。这里无论 provider 是否主动消费 abortSignal，都会在截止时间释放调用方和
     * pending 所有权；支持 AbortSignal 的适配器还能同步停止底层请求。
     */
    async function callProviderAttemptWithinDeadline(
        execution: TranslationRequestExecution,
        message: TranslationRequestMessage,
        compactBatch: boolean,
        restoreLiteralEmoji?: (result: unknown) => string,
    ): Promise<unknown> {
        throwIfRequestAborted(execution.abortSignal);
        const timeoutMs = normalizeDeadlineTimeoutMs(message.requestTimeoutMs as number);
        const providerDeadline = now() + timeoutMs;
        const model = getTranslationImageInput(message)
            ? getEffectiveRequestModel({...execution.config, customBody: {}}, execution.service, message.modelOverride)
            : getEffectiveRequestModel(execution.config, execution.service, message.modelOverride);
        const isAiSdk = deps.serviceTypes.isAiSdk(execution.service)
            && !(execution.service === services.doubao && isDoubaoSeedTranslationModel(
                currentConfiguredModel(execution.config, execution.service, message.modelOverride),
            ));
        const isOnDevice = execution.service === services.chromeTranslator
            || execution.service === services.localTranslation;
        const hasExplicitServiceOrModelLimit = Boolean(execution.config.serviceRequestLimits?.[execution.service]?.enabled)
            || Boolean(model && execution.config.modelRequestLimits?.[execution.service]?.[model]?.enabled);
        const hasExplicitLimit = isOnDevice && hasExplicitServiceOrModelLimit;
        const useLocalScheduler = isAiSdk
            && isLocalOpenAIService(execution.config, execution.service)
            && !hasExplicitServiceOrModelLimit;
        const effectiveAttemptScheduler = useLocalScheduler
            ? getLocalScheduler(execution.service)
            : requestScheduler;
        const identityScope = {
            service: execution.service, model,
            ...(deps.serviceTypes.isAI(execution.service) ? {quotaScope: quotaDigest(execution, model, true)} : {}),
        };

        // 用量写入可能等待存储屏障：任务内立即发起但不占用并发槽等待，调用方返回前仍等写入结束。
        let usageWrite: Promise<void> | undefined;
        try {
            return await requestScheduler.schedule(async (lease) => {
                const controller = new AbortController();
                const externalAbortListenerCleanup = new AbortController();
                const externalAbort = new Promise<never>((_resolve, reject) => {
                    if (!execution.abortSignal) return;
                    execution.abortSignal.addEventListener(
                        'abort',
                        () => {
                            controller.abort();
                            reject(execution.abortSignal?.reason instanceof TranslationProviderDeadlineError
                                ? execution.abortSignal.reason
                                : requestAbortError());
                        },
                        {once: true, signal: externalAbortListenerCleanup.signal},
                    );
                });

                try {
                    // 外部取消先取得监听所有权，再执行可能同步触发依赖回调的 provider 准备步骤。
                    const provider = getTranslationService(execution.service);
                    const remainingTimeoutMs = getRemainingDeadlineMs(providerDeadline, now);
                    const startedAt = now();
                    execution.trace.upstreamCalls += 1;
                    const usageGeneration = deps.captureModelUsageGeneration?.() ?? 0;
                    const observations: TranslationModelUsageObservation[] = [];
                    const providerMessage = attachTranslationRequestScheduler(attachTranslationRouteObserver(
                        attachTranslationModelUsageObserver({
                            ...message,
                            // 外层排队已消费预算；传给内部 freepool/数组 worker 的只能是入场后剩余值。
                            requestTimeoutMs: remainingTimeoutMs,
                            abortSignal: controller.signal,
                        }, (observation) => observations.push({...observation})),
                        (observation) => telemetry.collectRouteAttempt(execution.trace, observation),
                    ), effectiveAttemptScheduler, identityScope, isAiSdk ? undefined : lease, providerDeadline);

                    let timer: ReturnType<typeof setTimeout>;
                    const timeout = new Promise<never>((_resolve, reject) => {
                        timer = setTimeout(() => {
                            controller.abort();
                            reject(new TranslationProviderDeadlineError());
                        }, remainingTimeoutMs);
                    });
                    const operation = Promise.resolve().then(async () => {
                        throwIfRequestAborted(execution.abortSignal);
                        const observePrivacy = deps.recordPrivacyActivity && execution.privateContext !== true
                            ? (event: Parameters<NonNullable<TranslationBrokerDependencies['recordPrivacyActivity']>>[0]) => {
                                deps.recordPrivacyActivity!(event, execution.trace.privacyActivityGeneration);
                            }
                            : undefined;
                        const privacy = canReuseCleanBlockPreflight(execution, providerMessage)
                            ? {
                                message: providerMessage,
                                config: execution.config,
                                restore: (result: unknown) => result,
                                restoreSlot: (_index: number, result: unknown) => result,
                                dispose() {},
                            }
                            : preparePrivacyRequest(providerMessage, execution.config, observePrivacy);
                        try {
                            if (restoreLiteralEmoji) return restoreLiteralEmoji(privacy.restore(await provider({...privacy.message})));
                            if (execution.service === services.localTranslation && model === LOCAL_TRANSLATION_MODEL_IDS.hunyuan3
                                && privacy.message.validateTranslationSlots && typeof privacy.message.origin === 'string') {
                                const slots = getTranslationGlossarySourceSlots(privacy.message.origin);
                                if (!slots) return '';
                                const origin = slots.texts.map((text, i) => i ? ` §${i - 1}§ ${text}` : text).join('');
                                const request = prepareGlossaryRequest({...privacy.message, origin}, privacy.config);
                                const result = request.restore(await provider({...request.message}));
                                const values = decodeHunyuanPhrase(result, slots.texts, execution.targetLanguage);
                                const restored = values && rebuildTranslationSlots(slots.packet, values);
                                return restored ? privacy.restore(restored) : '';
                            }
                            const protectedRequest = prepareGlossaryRequest(privacy.message, privacy.config);
                            const sources = protectedRequest.message.origin;
                            if (compactBatch && Array.isArray(sources)) {
                                const segmentObserver = execution.segmentObserver;
                                if (segmentObserver) {
                                    let sawStreamDelta = false;
                                    const parser = createIncrementalJsonlSegmentParser(sources.length, (index, rawText) => {
                                        try {
                                            const restoredSlot = privacy.restoreSlot(
                                                index,
                                                protectedRequest.restoreSlot(index, rawText),
                                            );
                                            if (typeof restoredSlot === 'string' && restoredSlot) {
                                                segmentObserver(index, restoredSlot);
                                            }
                                        } catch {
                                            // 单槽占位符或隐私恢复异常时跳过提前推送，交由完整结果校验统一处理或回退。
                                        }
                                    });
                                    const compact = attachTranslationProviderConfig({
                                        ...protectedRequest.message,
                                        origin: JSON.stringify(sources),
                                        [TRANSLATION_STREAM_OBSERVER]: (delta: string) => {
                                            sawStreamDelta = true;
                                            parser.push(delta);
                                        },
                                    }, Object.freeze({
                                        ...getTranslationProviderConfig(protectedRequest.message, privacy.config),
                                        [TRANSLATION_COMPACT_BATCH]: true as const,
                                        [TRANSLATION_COMPACT_BATCH_STREAM]: true as const,
                                    }));
                                    const rawResult = await provider(compact);
                                    const translated = sawStreamDelta
                                        ? parser.finish()
                                        : parseCompactBatch(rawResult, sources.length);
                                    return privacy.restore(protectedRequest.restore(translated));
                                }
                                const compact = attachTranslationProviderConfig({
                                    ...protectedRequest.message, origin: JSON.stringify(sources.map((text, index) => [index, text])),
                                }, Object.freeze({
                                    ...getTranslationProviderConfig(protectedRequest.message, privacy.config),
                                    [TRANSLATION_COMPACT_BATCH]: true as const,
                                }));
                                const translated = parseCompactBatch(await provider(compact), sources.length);
                                return privacy.restore(protectedRequest.restore(translated));
                            }
                            const tokenObserver = execution.tokenObserver;
                            const canStreamTokens = Boolean(
                                tokenObserver
                                && typeof sources === 'string'
                                && !getTranslationImageInput(providerMessage)
                                && !('summaryPrompt' in providerMessage && providerMessage.summaryPrompt)
                                && providerMessage.validateTranslationSlots !== true
                                && providerMessage.validateInlineCodeTranslation !== true
                                && protectedRequest.message.origin === privacy.message.origin
                                && privacy.message.origin === providerMessage.origin,
                            );
                            if (canStreamTokens) {
                                const previewFilter = createTokenStreamPreviewFilter();
                                const rawResult = await provider({
                                    ...protectedRequest.message,
                                    [TRANSLATION_STREAM_OBSERVER]: (delta: string, reset?: boolean) => {
                                        if (controller.signal.aborted) return;
                                        if (reset) previewFilter.reset();
                                        const safeDelta = previewFilter.push(delta);
                                        if (safeDelta) tokenObserver!(safeDelta, reset || undefined);
                                        else if (reset) tokenObserver!('', true);
                                    },
                                });
                                if (!controller.signal.aborted) {
                                    const tail = previewFilter.flush();
                                    if (tail) tokenObserver!(tail);
                                }
                                return privacy.restore(protectedRequest.restore(rawResult));
                            }
                            return privacy.restore(protectedRequest.restore(await provider({...protectedRequest.message})));
                        } finally {privacy.dispose();}
                    });
                    // 调度调用方可能已因 deadline/取消收到结果，但真实 provider transport
                    // 仍需结束后才能释放后台并发槽，避免旧请求与新请求叠加。
                    lease.holdUntil(operation);

                    try {
                        const result = await Promise.race([operation, timeout, externalAbort]);
                        clearTimeout(timer!);
                        telemetry.addUpstreamElapsed(execution.trace, startedAt);
                        usageWrite = telemetry.persistModelUsage(execution, message, observations, startedAt, 'success', usageGeneration);
                        return result;
                    } catch (error) {
                        clearTimeout(timer!);
                        telemetry.addUpstreamElapsed(execution.trace, startedAt);
                        const lastObservation = observations.at(-1);
                        const errorOutcome = modelUsageOutcome(error);
                        const outcome = errorOutcome === 'error' && lastObservation?.statusCode === 408
                            ? 'timeout'
                            : errorOutcome;
                        // Broker 自有 deadline 会先 abort transport；HTTP 408 也可能被第三方适配器先记为普通失败。
                        // 两者都校准为 timeout，避免同一种超时被拆成不同统计口径。
                        // 不覆盖更早的 success：批量下一项可能在真正 fetch 前就耗尽预算。
                        if (
                            outcome === 'timeout'
                            && (lastObservation?.outcome === 'cancelled' || lastObservation?.outcome === 'error')
                        ) {
                            lastObservation.outcome = 'timeout';
                        }
                        usageWrite = telemetry.persistModelUsage(execution, message, observations, startedAt, outcome, usageGeneration);
                        throw error;
                    }
                } finally {
                    externalAbortListenerCleanup.abort();
                }
            }, {
                signal: execution.abortSignal,
                deadlineAt: providerDeadline,
                identity: identityScope,
                priority: message.priority,
                countRate: !isAiSdk && (!isOnDevice || hasExplicitLimit),
                countConcurrency: !isAiSdk,
            });
        } catch (error) {
            if (error instanceof TranslationRequestSchedulerDeadlineError) {
                throw new TranslationProviderDeadlineError();
            }
            throw error;
        } finally {
            await usageWrite;
        }
    }

    async function callProviderWithinDeadline(
        execution: TranslationRequestExecution,
        message: TranslationRequestMessage,
        compactBatch = false,
    ): Promise<unknown> {
        const deadlineAt = now() + normalizeDeadlineTimeoutMs(message.requestTimeoutMs as number);
        const model = getSelectedModel(execution.config, execution.service, message.modelOverride);
        let emittedPreview = false;
        let resetPending = false;
        const trackedTokenObserver = execution.tokenObserver
            ? (delta: string, reset?: boolean) => {
                const shouldReset = Boolean(reset || resetPending);
                resetPending = false;
                emittedPreview = true;
                execution.tokenObserver!(delta, shouldReset || undefined);
            }
            : undefined;
        const invoke = (restoreLiteralEmoji?: (result: unknown) => string) => runWithApiKeyRotation(
            execution.config, execution.service,
            (selected, attempt) => {
                if (emittedPreview) {
                    resetPending = true;
                    emittedPreview = false;
                }
                return callProviderAttemptWithinDeadline(
                    {...execution, config: selected, tokenObserver: trackedTokenObserver},
                    attachTranslationProviderConfig({
                        ...message,
                        enableNativeBatch: message.enableNativeBatch ?? execution.nativeBatchEnabled,
                        requestTimeoutMs: attempt.attemptTimeoutMs ?? getRemainingDeadlineMs(deadlineAt, now),
                    }, selected),
                    compactBatch,
                    restoreLiteralEmoji,
                );
            },
            {signal: execution.abortSignal, deadlineAt, now, model},
        );
        try {
            return await invoke();
        } catch (error) {
            // B站也可能删除正文内 emoji 的占位符；仅在已有严格字面校验允许时重试一次。
            if ((execution.service !== services.bilibili && (execution.service !== services.siliconCloud
                || getEffectiveRequestModel(execution.config, execution.service, message.modelOverride) !== 'tencent/Hunyuan-MT-7B'))
                || serializeTranslationError(error).code !== 'GLOSSARY_PLACEHOLDER_INVALID'
                || getTranslationImageInput(message)) throw error;
            const restoreLiteralEmoji = prepareLiteralEmojiRetry(message, execution.config);
            if (!restoreLiteralEmoji) throw error;
            return invoke(restoreLiteralEmoji);
        }
    }

    return {
        callProviderWithinDeadline,
    };
}
