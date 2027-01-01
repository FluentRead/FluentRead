/**
 * @file src/services/translation/broker.ts
 * 隐私防护：provider 前统一处理正文、上下文与提示词，逐槽校验后本地恢复；开启时跳过持久翻译缓存并隔离 pending 身份，失败不得降级发送明文。
 * 字幕参考：向文档及视频字幕中的提示词 AI 传递有界相邻 cue，独立于网页摘要开关并进入缓存身份；上下文异常回退会移除字幕参考并继续复验。
 * 漫画语境：启用 AI 上下文时先对不可信网页摘要与篇章证据转义保留协议标签，再仅为受信漫画请求追加独立漫画语境标记并参与缓存隔离，剥离原始布尔字段，异常回退时一并移除。
 * 用量控制：短参考直接复用；完整 AI 批次中的少数空槽或原文回显只恢复对应槽，整包回显仍触发原有降级。
 * 同图 Google：可信且启用原生合批的图片请求保留重复位置，以整组有序指纹隔离缓存；部分缺失重算完整邻文，逐条回退仍受原截止时间和取消所有权约束。
 * 网页术语：独立的常用词槽在本地原位保留，正文沿用用户词条优先的占位回填，摘要、字幕和图像请求保持各自的保护范围。
 * Emoji 兼容：B站与硅基流动 Hunyuan-MT-7B 的单行正文占位符校验失败后，在原请求预算内尝试字面 emoji 并严格校验。
 *
 * 文件职责：编排翻译请求的配置快照、语言解析、缓存、请求去重、超时与 provider 调用，是后台翻译用例的中心服务。
 * 主要内容：createTranslationBroker 同时支持单条、批量和页面摘要，验证 provider 返回数量、类型及明显的原文回显或错语种，图片文字的内部策略接受有效原样结果并隔离缓存，空来源在本地保留；普通数组无论是否缓存都先合并完全相同的原文，再按原位置回填，AI 多段保留独立槽位与邻段语义；仅在原生批次响应结构异常时以相同取消所有权和剩余 deadline 逐段恢复，整批完成前不发布缓存；对完整多段协议逐槽修复上下文回显并拒绝空译文，以包含 Chrome auto 检测样本的完整身份构建缓存键，并按实际消费的云地域和凭据摘要、匿名额度身份、等待策略、清理代次与剩余 deadline 隔离 pending 请求；入口在等待前复制消息，ready 采用有界水合等待，之后按最终服务解析 AI 配置预算并扣除已等待时间，取消检查后沿用可信配置快照，仅未附着的公开请求复制备用配置；批次摘要与分项缓存键只构建一次并复用，重复身份只读写一次；每次公开请求累计缓存复用、上游调用次数、耗时与免费链线路尝试，结束后向注入的统计端口交付只含规模数值、服务与线路标识的事件。 可核对的公开符号包括 createTranslationBroker、聚合导出。
 * 模块边界：本文件位于翻译 application service 层，负责高层用例编排与组合路由；具体协议校验、缓存与在途存储、上游传输调度、异常恢复管线和用量统计下沉到 ./broker/* 子模块，不初始化 DOM 候选或网站规则，不挂载页面 UI，也不把供应商 HTTP 细节扩散到 feature。
 * 术语表修订号：经 memoizer 复用，避免重复序列化与哈希。
 */

import {
    TRANSLATION_REMAINING_BUDGET,
    TRANSLATION_SEGMENT_OBSERVER,
    type TranslationBatchRequestMessage,
    type TranslationBroker,
    type TranslationBrokerDependencies,
    type TranslationProviderConfigSnapshot,
    type TranslationRequestMessage,
    type TranslationSegmentObserver,
    type TranslationSingleRequestMessage,
} from './types';
import {
    allowPrivacyImageInput,
    attachTranslationImageInput,
    attachTranslationProviderConfig,
    attachTranslationRequestControl,
    attachTranslationSnapshotBase,
    createTranslationProviderConfigSnapshot,
    createTranslationRequestSnapshot,
    getTranslationGlossaryContext,
    getTranslationGlossarySourceText,
    getTranslationImageInput,
    getTranslationProviderConfig,
    getTranslationRequestControl,
    isPrivacyImageInputAllowed,
    isTranslationProviderConfigSnapshot,
    isUnchangedTranslationResultAllowed,
    seedSnapshotGlossaryEntries,
} from './requestSnapshot';
import {
    DEFAULT_PROVIDER_TIMEOUT_MS,
    getExplicitTranslationBudget,
    startTranslationRequest,
} from './requestDeadline';
import {createTranslationIdentityPolicy} from './requestIdentity';
import {createTranslationRequestScheduler} from './requestScheduler';
import {createCompositeTranslationRoutingState} from './compositeRouting';
import {
    getTranslationServiceUnavailableMessage,
    supportsNativeTranslationBatch,
    supportsTranslationGlossary,
} from './capabilities';
import {shouldKeepCommonWebTermLabel} from './glossaryProtection';
import {preparePrivacyRequest} from './privacyProtection';
import {escapePageContextDelimiters} from '@/src/core/translation/prompts';
import {escapeDynamicContextTags} from './templates';
import {SUBTITLE_CONTEXT_LIMIT} from '@/src/core/translation/subtitleContext';
import {buildPageSummaryReference} from '@/src/core/translation/pageSummaryReference';
import {discourseCacheIdentity} from './context/discourse';
import {createGlossaryRevisionMemoizer, findGlossaryMatches, resolveGlossaryEntries} from '@/src/core/glossary';
import {isNativeTranslationBatchEnabled} from '@/src/core/config/nativeBatch';
import {normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';
import {getCompositeTranslationProvider, isCompositeTranslationProviderId} from '@/src/core/config/compositeTranslation';
import {isCustomScriptProviderId} from '@/src/core/config/customScriptProvider';
import {services} from '@/src/core/config/catalog';
import {isTranslationServiceDisabled, TRANSLATION_SERVICE_DISABLED_MESSAGE} from '@/src/core/config/serviceAvailability';
import {resolveTranslationRequestModel} from '@/src/core/config/requestModel';
import {resolveModelThinkingPreference} from '@/src/core/config/modelThinking';
import {supportsVisionTransport} from '@/src/core/config/vision';
import {PrivacyProtectionError} from '@/src/core/privacy/policy';
import {measureTranslationText} from '@/src/core/stats/translationStatsMeasure';
import {
    getRemainingDeadlineMs,
    getSingleSlotProtocol,
    GlossaryRevisionChangedError,
    isCacheEnabled,
    resolveEmptyTranslationOrigin,
    runWithinDeadline,
    throwIfRequestAborted,
    validatePublicTranslationRequest,
    type TranslationRequestExecution,
    type TranslationRequestTrace,
} from './broker/protocol';
import {
    cleanModelName,
    createBrokerTelemetry,
    modelUsageOutcome,
    modelUsagePurpose,
} from './broker/telemetry';
import {createBrokerCacheStore} from './broker/cacheStore';
import {createBrokerProviderTransport} from './broker/providerTransport';
import {createBrokerRecoveryPipeline} from './broker/recoveryPipeline';
import {createBrokerCachedExecution} from './broker/cachedExecution';
import {resolveSmartRoutingPlan} from './smartRouting';

export type {
    TranslationBatchRequestMessage,
    TranslationBroker,
    TranslationBrokerDependencies,
    TranslationProviderConfigSnapshot,
    TranslationProvider,
    TranslationRequestMessage,
    TranslationSingleRequestMessage,
} from './types';

/** 保留既有 broker 公共入口，模型规则由设置页与后台共用的 core 函数维护。 */
export {resolveTranslationRequestModel};

export function createTranslationBroker(deps: TranslationBrokerDependencies): TranslationBroker {
    const now = deps.now ?? (() => Date.now());
    const readGlossaryRevision = createGlossaryRevisionMemoizer();
    const compositeRouting = createCompositeTranslationRoutingState({now});
    const logger = deps.logger ?? console;
    let readySettled = false;
    void Promise.resolve(deps.ready).then(() => { readySettled = true; }, () => undefined);
    const requestScheduler = deps.requestScheduler ?? createTranslationRequestScheduler(
        () => deps.getConfig() as unknown as {
            maxConcurrentTranslations?: unknown;
            translationRequestsPerSecond?: unknown;
            translationRequestsPerMinute?: unknown;
        },
        {now},
    );

    function warn(message: string, error: unknown): void {
        try {
            logger.warn(message, error);
        } catch {
            // 步骤 1：诊断器是旁路依赖；自定义 logger 失败不能中断用户翻译。
        }
    }

    function config() {
        return deps.getConfig();
    }

    const identity = createTranslationIdentityPolicy(deps);
    const {getSelectedModel, getEffectiveRequestModel, isPromptBasedAI, isAIContextEnabled} = identity;
    // machine 只登记内置服务；用户脚本服务使用动态 ID，需要单独识别。
    const isSupportedService = (service: string): boolean => deps.serviceTypes.machine.has(service)
        || deps.serviceTypes.isAI(service)
        || isCustomScriptProviderId(service);
    const telemetry = createBrokerTelemetry({deps, now, warn, getSelectedModel});
    const cacheStore = createBrokerCacheStore({deps, now, warn, identity});
    const providerTransport = createBrokerProviderTransport({
        deps,
        now,
        requestScheduler,
        identity,
        quotaDigest: cacheStore.quotaDigest,
        telemetry,
    });
    const recoveryPipeline = createBrokerRecoveryPipeline({
        serviceTypes: deps.serviceTypes,
        now,
        warn,
        identity,
        quotaDigest: cacheStore.quotaDigest,
        callProviderWithinDeadline: providerTransport.callProviderWithinDeadline,
    });
    const {addPageSummary, translateSingleWithCache, translateBatchWithCache} = createBrokerCachedExecution({
        deps,
        now,
        warn,
        identity,
        cacheStore,
        providerTransport,
        recoveryPipeline,
    });
    const resolvedDocumentSummaries = new Map<string, {context: string; summarized: boolean}>();
    const pendingDocumentSummaries = new Set<string>();
    const rememberSummary = (key: string, value: {context: string; summarized: boolean}) => {
        resolvedDocumentSummaries.delete(key);
        resolvedDocumentSummaries.set(key, value);
        if (resolvedDocumentSummaries.size > 16) resolvedDocumentSummaries.delete(resolvedDocumentSummaries.keys().next().value!);
    };
    const createTrace = (privacyActivityGeneration: number): TranslationRequestTrace => (
        {cachedSegments: 0, shared: false, upstreamCalls: 0, upstreamMs: 0, routeAttempts: [], privacyActivityGeneration}
    );
    const mergeChildTrace = (target: TranslationRequestTrace, child: TranslationRequestTrace) => {
        target.upstreamCalls += child.upstreamCalls;
        target.upstreamMs += child.upstreamMs;
        for (const attempt of child.routeAttempts) telemetry.collectRouteAttempt(target, attempt);
    };
    const applyChildTrace = (target: TranslationRequestTrace, child: TranslationRequestTrace, serviceId?: string) => {
        if (serviceId !== undefined) target.serviceId = serviceId;
        target.model = child.model;
        target.cachedSegments = child.cachedSegments;
        target.shared = child.shared;
    };

    async function translateWithCache(message: TranslationRequestMessage): Promise<string | string[]> {
        validatePublicTranslationRequest(message);
        const emptyResult = resolveEmptyTranslationOrigin(message.origin);
        if (emptyResult !== null) return emptyResult;

        message = createTranslationRequestSnapshot(message);
        const trace = createTrace(deps.capturePrivacyActivityGeneration?.() ?? 0);
        const startedAt = startTranslationRequest(message, now);
        const statsGeneration = deps.captureTranslationStatsGeneration?.() ?? 0;
        try {
            const result = await executeTranslation(message, trace, startedAt);
            telemetry.recordTranslationRequest(message, trace, startedAt, statsGeneration, 'success', result);
            return result;
        } catch (error) {
            telemetry.recordTranslationRequest(message, trace, startedAt, statsGeneration, modelUsageOutcome(error), undefined, error);
            throw error;
        }
    }

    async function executeTranslation(
        message: TranslationRequestMessage,
        trace: TranslationRequestTrace,
        providerStartedAt: number,
        compositeMember = false,
    ): Promise<string | string[]> {
        const requestControl = getTranslationRequestControl(message);
        throwIfRequestAborted(requestControl?.signal);
        // 入口选择也必须在水合/队列之前复制，防止上层原地编辑数组改变在途请求。
        const glossaryIds = message.glossaryIds ? Object.freeze([...message.glossaryIds]) : message.glossaryIds;

        // deadline 从公开入口开始计时（与统计开始时间共用一次时钟读取），配置水合不能让上层剩余预算重新获得完整时长。
        const explicitProviderBudget = getExplicitTranslationBudget(message);
        // 水合已完成时跳过 setTimeout / AbortController / Promise.race 分配，仅校验剩余截止时间。
        if (!readySettled) {
            await runWithinDeadline(() => deps.ready,
                providerStartedAt + (explicitProviderBudget ?? DEFAULT_PROVIDER_TIMEOUT_MS), now, requestControl?.signal);
        } else {
            getRemainingDeadlineMs(providerStartedAt + (explicitProviderBudget ?? DEFAULT_PROVIDER_TIMEOUT_MS), now);
        }
        throwIfRequestAborted(requestControl?.signal);

        // 步骤 1：圈选等受信后台事务沿用开始时的 symbol 快照；未附着的公开请求复用已冻结基线，仅在可变配置输入时复制冻结。
        let current = getTranslationProviderConfig(message, () => {
            const source = config();
            return isTranslationProviderConfigSnapshot(source)
                ? source
                : createTranslationProviderConfigSnapshot(source);
        });
        const serviceOverride = message.serviceOverride;
        const selectedService = serviceOverride || current.service;
        const providerBudget = explicitProviderBudget ?? (deps.serviceTypes.isAI(selectedService)
            ? normalizeAiRequestTimeoutMs(current.aiRequestTimeoutMs) : DEFAULT_PROVIDER_TIMEOUT_MS);
        const providerDeadline = providerStartedAt + providerBudget;
        trace.serviceId = selectedService;
        if (isTranslationServiceDisabled(current.disabledTranslationServices, selectedService)) {
            throw Object.assign(new Error(TRANSLATION_SERVICE_DISABLED_MESSAGE), {
                kind: 'bad-request', retryable: false, code: 'TRANSLATION_SERVICE_DISABLED',
            });
        }
        if (selectedService === services.chatgptPlan) {
            const unavailable = getTranslationServiceUnavailableMessage(selectedService);
            if (unavailable) throw Object.assign(new Error(unavailable), {kind: 'bad-request', retryable: false});
        }
        if (isCompositeTranslationProviderId(selectedService)) {
            const profile = getCompositeTranslationProvider(current.compositeTranslationProviders, selectedService);
            if (!profile) throw new Error('组合翻译服务已被删除，请重新选择服务');
            if (!profile.services.length) throw new Error('请先为组合翻译添加至少一个服务');
            // 受信快照也可能含旧配置；在排序前排除递归和自引用成员。
            const nonRecursiveMembers = profile.services.filter(member => !isCompositeTranslationProviderId(member));
            if (!nonRecursiveMembers.length) throw new Error('组合翻译没有可用的成员服务');
            const enabledProfile = {
                ...profile,
                services: nonRecursiveMembers.filter(member => !isTranslationServiceDisabled(current.disabledTranslationServices, member)),
            };
            if (!enabledProfile.services.length) throw Object.assign(new Error('组合翻译的所有成员都已关闭，请重新启用至少一个服务'), {
                kind: 'bad-request', retryable: false, code: 'TRANSLATION_SERVICE_DISABLED',
            });
            let lastError: unknown;
            for (const member of compositeRouting.order(enabledProfile)) {
                throwIfRequestAborted(requestControl?.signal);
                const startedAt = now();
                const remaining = Math.min(profile.timeoutMs, getRemainingDeadlineMs(providerDeadline, now));
                const child = attachTranslationProviderConfig({
                    ...message,
                    serviceOverride: member,
                    requestTimeoutMs: remaining,
                    [TRANSLATION_REMAINING_BUDGET]: true,
                }, current);
                // 组合使用成员各自的模型、Thinking 和合批偏好，入口模型不能覆盖整组。
                delete child.modelOverride;
                delete child.thinkingOverride;
                delete child.enableNativeBatch;
                if (requestControl) attachTranslationRequestControl(child, requestControl);
                const memberTrace = createTrace(trace.privacyActivityGeneration);
                try {
                    const result = await executeTranslation(child, memberTrace, startedAt, true);
                    throwIfRequestAborted(requestControl?.signal);
                    // 缓存和共享请求不代表上游响应速度，不能让它们污染智能选择。
                    if (memberTrace.upstreamCalls > 0 && !memberTrace.shared) {
                        compositeRouting.record(profile.id, member, true, now() - startedAt);
                    }
                    applyChildTrace(trace, memberTrace);
                    telemetry.collectRouteAttempt(trace, {route: member, outcome: 'success',
                        durationMs: now() - startedAt, chars: measureTranslationText(message.origin).chars});
                    return result;
                } catch (error) {
                    throwIfRequestAborted(requestControl?.signal);
                    if (error instanceof GlossaryRevisionChangedError || error instanceof PrivacyProtectionError
                        || (error instanceof Error && error.name === 'AbortError')) throw error;
                    lastError = error;
                    compositeRouting.record(profile.id, member, false, now() - startedAt);
                    telemetry.collectRouteAttempt(trace, {route: member, outcome: modelUsageOutcome(error),
                        durationMs: now() - startedAt, chars: measureTranslationText(message.origin).chars});
                } finally {
                    mergeChildTrace(trace, memberTrace);
                }
            }
            throw lastError ?? new Error('组合翻译没有可用的成员服务');
        }
        if (deps.serviceTypes.isAI(selectedService)) {
            trace.model = cleanModelName(getEffectiveRequestModel(current, selectedService, message.modelOverride));
        }
        const glossarySource = getTranslationGlossaryContext(message);
        const observePrivacy = deps.recordPrivacyActivity && glossarySource?.privateContext !== true
            ? (event: Parameters<NonNullable<TranslationBrokerDependencies['recordPrivacyActivity']>>[0]) => {
                try {
                    deps.recordPrivacyActivity!(event, trace.privacyActivityGeneration);
                } catch (error) {
                    warn('[FluentRead] privacy activity record failed:', error);
                }
            }
            : undefined;
        const imageInput = getTranslationImageInput(message);
        if (imageInput && current.privacyProtection?.enabled && !isPrivacyImageInputAllowed(message)) {
            observePrivacy?.({action: 'image-blocked', serviceId: selectedService, hitCount: 1});
            throw new PrivacyProtectionError('PRIVACY_IMAGE_BLOCKED');
        }
        // 阻止模式先检查完整输入，不能先发送无敏感词的网页摘要，再发现正文需要阻止。
        // 预检通过代表未命中任何敏感规则且无需脱敏；记录已验证字段供 providerTransport 跳过二次正则扫描。
        let privacyBlockPreflight: {
            readonly origin: string | readonly string[];
            readonly context: string;
            readonly pageContext: string;
            readonly subtitleContext: string;
            readonly discourseContext: string;
            readonly sourceLanguageDetectionText: string;
            readonly service: string;
            readonly privacyProtection: TranslationProviderConfigSnapshot['privacyProtection'];
            readonly privacyProtectionSecretTerms: TranslationProviderConfigSnapshot['privacyProtectionSecretTerms'];
            readonly system_role: TranslationProviderConfigSnapshot['system_role'];
            readonly user_role: TranslationProviderConfigSnapshot['user_role'];
            readonly customBody: TranslationProviderConfigSnapshot['customBody'];
        } | undefined;
        if (current.privacyProtection?.enabled && current.privacyProtection.mode === 'block') {
            const preflight = preparePrivacyRequest(message, current, observePrivacy);
            preflight.dispose();
            privacyBlockPreflight = {
                origin: message.origin,
                context: message.context ?? '',
                pageContext: message.pageContext ?? '',
                subtitleContext: message.subtitleContext ?? '',
                discourseContext: message.discourseContext ?? '',
                sourceLanguageDetectionText: message.sourceLanguageDetectionText ?? '',
                service: selectedService,
                privacyProtection: current.privacyProtection,
                privacyProtectionSecretTerms: current.privacyProtectionSecretTerms,
                system_role: current.system_role,
                user_role: current.user_role,
                customBody: current.customBody,
            };
        }
        if (imageInput && Array.isArray(message.origin) && message.origin.length > 0) {
            throw new Error('图片识别请求必须使用单条原文');
        }
        const selectedModel = getSelectedModel(current, selectedService, message.modelOverride);
        if (imageInput && (!deps.serviceTypes.isAI(selectedService)
            || !supportsVisionTransport(selectedService, selectedModel))) {
            throw new Error('图片识别需要支持视觉输入的 AI 翻译服务');
        }
        const {sourceLanguage, targetLanguage} = deps.getTranslationLanguages({
            sourceLanguage: message.sourceLanguage?.trim() || current.from,
            targetLanguage: message.targetLanguage?.trim() || current.to,
        });
        const supportsGlossary = supportsTranslationGlossary(selectedService, selectedModel, deps.serviceTypes);
        if (supportsGlossary && message.glossaryRevision !== undefined
            && message.glossaryRevision !== readGlossaryRevision(current.glossaryLibraries, current.glossaryEnabled)) {
            throw new GlossaryRevisionChangedError();
        }
        // 文档合批只接受受信入口的数组；保留同一分项译文缓存，pending 则按执行策略隔离。
        if (import.meta.env.BROWSER !== 'userscript' && message.documentBatch !== undefined
            && (message.documentBatch !== true || !Array.isArray(message.origin) || glossarySource?.context !== 'document')) {
            const {documentBatch: _ignored, ...withoutDocumentBatch} = message;
            message = withoutDocumentBatch as TranslationRequestMessage;
        }
        const glossaryContext = glossarySource?.context ?? message.glossaryContext ?? 'page';
        // 字幕参考独立于网页摘要开关，允许提示词型 AI 消费文档与视频字幕请求。
        const subtitleContext = !imageInput && (glossaryContext === 'document' || glossaryContext === 'video')
            && isPromptBasedAI(current, selectedService, message.modelOverride) && typeof message.subtitleContext === 'string'
            ? message.subtitleContext.trim().slice(0, SUBTITLE_CONTEXT_LIMIT) : '';
        const selectedGlossaryIds = glossaryIds ?? (glossaryContext === 'document' ? current.documentGlossaryIds
            : glossaryContext === 'video' ? current.videoGlossaryIds : null);
        const smartRoutingEligible = current.smartRouting?.enabled === true
            && !compositeMember
            && !imageInput
            && modelUsagePurpose(message) !== 'page-summary'
            && (!serviceOverride || message.allowSmartRouting === true);
        const needsSmartRoutingGlossaryHits = !supportsGlossary
            && smartRoutingEligible
            && current.smartRouting?.mode !== 'thinking-only'
            && Boolean(current.smartRouting?.deepService);
        const resolvedGlossaryEntries = current.glossaryEnabled && (supportsGlossary || needsSmartRoutingGlossaryHits)
            ? resolveGlossaryEntries(current.glossaryLibraries!, {
                text: getTranslationGlossarySourceText(message.origin),
                sourceLanguage,
                targetLanguage,
                pageUrl: glossarySource?.pageUrl,
                glossaryIds: selectedGlossaryIds ? [...selectedGlossaryIds] : null,
            }).terms
            : [];
        const matchedGlossaryTerms = resolvedGlossaryEntries.map(({source, target}) => ({source, target: target || source}));
        const glossaryTerms = supportsGlossary ? matchedGlossaryTerms : [];
        // Provider 只读取命中当前原文的词对；配置原文与域规则不会进入请求 JSON。
        // 保留原冻结基线标识，使 endpointMemo 与 quotaDigest WeakMap 跨请求复用。
        current = Object.freeze(attachTranslationSnapshotBase({
            ...current,
            glossaryTerms: Object.freeze(glossaryTerms.map(term => Object.freeze({...term}))),
            glossaryMatchContext: Object.freeze({context: glossaryContext, sourceLanguage, targetLanguage, pageUrl: glossarySource?.pageUrl,
                preserveCommonWebTerms: supportsGlossary && glossaryContext === 'page' && !imageInput && modelUsagePurpose(message) === 'translation',
                glossaryIds: selectedGlossaryIds ? Object.freeze([...selectedGlossaryIds]) : null}),
        }, current));
        if (supportsGlossary && resolvedGlossaryEntries.length) {
            seedSnapshotGlossaryEntries(current, message.origin, resolvedGlossaryEntries);
            if (Array.isArray(message.origin)) {
                const seenItems = new Set<string>();
                for (const item of message.origin) {
                    if (seenItems.has(item)) continue;
                    seenItems.add(item);
                    const sourceTexts = getTranslationGlossarySourceText(item);
                    const texts = Array.isArray(sourceTexts) ? sourceTexts : [sourceTexts];
                    const matched = new Set<typeof resolvedGlossaryEntries[number]>();
                    for (const text of texts) {
                        for (const match of findGlossaryMatches(text.normalize('NFC'), resolvedGlossaryEntries)) {
                            matched.add(match.entry);
                        }
                    }
                    seedSnapshotGlossaryEntries(
                        current,
                        item,
                        matched.size ? resolvedGlossaryEntries.filter(entry => matched.has(entry)) : [],
                    );
                }
            }
        }
        const smartRoutingPlan = smartRoutingEligible
            ? resolveSmartRoutingPlan({
                config: current,
                primaryService: selectedService,
                origin: message.origin,
                glossaryHitCount: matchedGlossaryTerms.length,
                hasDiscourseContext: Boolean(typeof message.discourseContext === 'string' && message.discourseContext.trim()),
                modelOverride: message.modelOverride,
                baseThinking: message.thinkingOverride,
                resolveSelectedModel: (service, modelOverride) => (
                    service === selectedService && modelOverride === message.modelOverride
                        ? selectedModel
                        : getSelectedModel(current, service, modelOverride)
                ),
                isServiceSupported: isSupportedService,
                getMissingCredentialMessage: (service, cfg) => deps.getMissingCredentialMessage(service, cfg),
            })
            : null;
        if (smartRoutingPlan?.applied && smartRoutingPlan.routedAwayFromPrimary) {
            const routedStartedAt = now();
            const routedDeadline = explicitProviderBudget !== undefined
                ? providerDeadline
                : Math.max(
                    providerDeadline,
                    providerStartedAt + (deps.serviceTypes.isAI(smartRoutingPlan.service)
                        ? normalizeAiRequestTimeoutMs(current.aiRequestTimeoutMs)
                        : DEFAULT_PROVIDER_TIMEOUT_MS),
                );
            const routedChild = attachTranslationProviderConfig({
                ...message,
                serviceOverride: smartRoutingPlan.service,
                thinkingOverride: smartRoutingPlan.thinking,
                requestTimeoutMs: getRemainingDeadlineMs(routedDeadline, now),
                [TRANSLATION_REMAINING_BUDGET]: true,
            }, current);
            delete routedChild.allowSmartRouting;
            delete routedChild.modelOverride;
            delete routedChild.enableNativeBatch;
            if (requestControl) attachTranslationRequestControl(routedChild, requestControl);
            const routedTrace = createTrace(trace.privacyActivityGeneration);
            const measuredChars = measureTranslationText(message.origin).chars;
            try {
                const routedResult = await executeTranslation(routedChild, routedTrace, routedStartedAt, true);
                throwIfRequestAborted(requestControl?.signal);
                applyChildTrace(trace, routedTrace, smartRoutingPlan.service);
                telemetry.collectRouteAttempt(trace, {route: smartRoutingPlan.routeTag, outcome: 'success',
                    durationMs: now() - routedStartedAt, chars: measuredChars});
                return routedResult;
            } catch (error) {
                throwIfRequestAborted(requestControl?.signal);
                telemetry.collectRouteAttempt(trace, {route: smartRoutingPlan.routeTag, outcome: modelUsageOutcome(error),
                    durationMs: now() - routedStartedAt, chars: measuredChars});
                if (!smartRoutingPlan.fallbackToPrimary
                    || error instanceof GlossaryRevisionChangedError
                    || error instanceof PrivacyProtectionError
                    || (error instanceof Error && error.name === 'AbortError')) {
                    throw error;
                }
                const fallbackStartedAt = now();
                const fallbackChild = attachTranslationProviderConfig({
                    ...message,
                    serviceOverride: smartRoutingPlan.primaryService,
                    requestTimeoutMs: getRemainingDeadlineMs(routedDeadline, now),
                    [TRANSLATION_REMAINING_BUDGET]: true,
                }, current);
                delete fallbackChild.allowSmartRouting;
                if (requestControl) attachTranslationRequestControl(fallbackChild, requestControl);
                const fallbackTrace = createTrace(trace.privacyActivityGeneration);
                const fallbackRoute = `smart:fallback:${smartRoutingPlan.primaryService}`;
                try {
                    const fallbackResult = await executeTranslation(fallbackChild, fallbackTrace, fallbackStartedAt, true);
                    throwIfRequestAborted(requestControl?.signal);
                    applyChildTrace(trace, fallbackTrace, smartRoutingPlan.primaryService);
                    telemetry.collectRouteAttempt(trace, {route: fallbackRoute, outcome: 'success',
                        durationMs: now() - fallbackStartedAt, chars: measuredChars});
                    return fallbackResult;
                } catch (fallbackError) {
                    telemetry.collectRouteAttempt(trace, {route: fallbackRoute, outcome: modelUsageOutcome(fallbackError),
                        durationMs: now() - fallbackStartedAt, chars: measuredChars});
                    throw fallbackError;
                } finally {
                    mergeChildTrace(trace, fallbackTrace);
                }
            } finally {
                mergeChildTrace(trace, routedTrace);
            }
        }
        const execution: TranslationRequestExecution = {
            config: current,
            service: selectedService,
            sourceLanguage,
            targetLanguage,
            enableAIContext: message.enableAIContext ?? current.enableAIContext,
            nativeBatchEnabled: supportsNativeTranslationBatch(selectedService) && (message.enableNativeBatch
                ?? isNativeTranslationBatchEnabled(selectedService, current.nativeBatchTranslationEnabled)),
            acceptUnchangedResult: isUnchangedTranslationResultAllowed(message),
            subtitleContextEnabled: Boolean(subtitleContext),
            compositeMember,
            thinking: smartRoutingPlan?.applied
                ? smartRoutingPlan.thinking
                : (message.thinkingOverride ?? resolveModelThinkingPreference(
                    current.modelThinking,
                    selectedService,
                    selectedModel,
                )),
            abortSignal: requestControl?.signal,
            ownershipKey: requestControl?.ownershipKey,
            privateContext: glossarySource?.privateContext,
            segmentObserver: (message as {[TRANSLATION_SEGMENT_OBSERVER]?: TranslationSegmentObserver})[TRANSLATION_SEGMENT_OBSERVER],
            trace,
            ...(privacyBlockPreflight ? {privacyBlockPreflight} : {}),
        } as TranslationRequestExecution;
        const credentialConfig = message.modelOverride
            ? {
                ...current,
                model: {...current.model, [selectedService]: message.modelOverride},
                customModel: {...current.customModel, [selectedService]: message.modelOverride},
            }
            : current;
        const missingCredentialMessage = deps.getMissingCredentialMessage(selectedService, credentialConfig);
        if (missingCredentialMessage) throw new Error(missingCredentialMessage);
        if (serviceOverride && !isSupportedService(serviceOverride)) {
            throw new Error('独立翻译服务不可用，请选择已配置的机器翻译或 AI 服务');
        }

        // 纯术语留在本地。混合批次从摘要、缓存和 provider 链路移除这些槽，结束时按原位置填回。
        const sourceBatch = Array.isArray(message.origin) ? message.origin : undefined;
        const translatedIndexes = sourceBatch && current.glossaryMatchContext?.preserveCommonWebTerms
            ? Array.from(sourceBatch).flatMap((origin, index) => shouldKeepCommonWebTermLabel(current, origin) ? [] : [index])
            : undefined;
        if (translatedIndexes?.length === 0) return message.origin;
        if (typeof message.origin === 'string' && current.glossaryMatchContext?.preserveCommonWebTerms) {
            // 富文本标签可以拆为多个原生文本槽；只有通过原协议核验的槽参与纯术语判断。
            const protocol = getSingleSlotProtocol(message as TranslationSingleRequestMessage);
            if (shouldKeepCommonWebTermLabel(current, protocol?.sources.join(' ') ?? message.origin)) return message.origin;
        }
        const filteredBatch = sourceBatch && translatedIndexes && translatedIndexes.length < sourceBatch.length
            ? translatedIndexes : undefined;

        const context = typeof message.context === 'string' ? message.context : '';
        const rawPageContext = typeof message.pageContext === 'string' ? message.pageContext : '';
        const useCache = !imageInput && isCacheEnabled(current, message);
        // clear 是缓存代次的线性化边界。清理期间进入的缓存请求必须等到所有
        // 已串联 clear 完成后再取得新代次，等待时间仍计入原始 deadline 且可取消。
        if (useCache) {
            await cacheStore.waitForCacheClearBarrier(providerDeadline, requestControl?.signal);
        }
        const requestGeneration = cacheStore.getCacheGeneration();
        // 步骤 2：摘要是 AI 上下文增强，只拿 provider deadline 的一小段预算；文档批量与全文 AI 多段首包不等待冷摘要。
        const summaryBudget = Math.min(10_000, Math.max(1_000, Math.floor(providerBudget / 4)));
        const rawSummaryContext = imageInput || glossaryContext === 'video' ? '' : rawPageContext;
        let sharedPageSummary: {context: string; summarized: boolean};
        const nonBlockingColdSummary = message.documentBatch === true
            || (message.aiMultiSegment === true && Array.isArray(message.origin));
        if (nonBlockingColdSummary && rawSummaryContext.trim().length > 240 && isAIContextEnabled(execution, message.modelOverride)) {
            const summaryCacheKey = `${cacheStore.buildPageSummaryCacheKey(execution, rawSummaryContext, message.modelOverride)}:gen:${requestGeneration}:cache:${useCache ? 1 : 0}`;
            const cachedSummary = resolvedDocumentSummaries.get(summaryCacheKey);
            if (cachedSummary) {
                sharedPageSummary = cachedSummary;
            } else {
                sharedPageSummary = {context: rawSummaryContext.trim().slice(0, 1_600), summarized: false};
                if (!pendingDocumentSummaries.has(summaryCacheKey) && pendingDocumentSummaries.size < 16) {
                    pendingDocumentSummaries.add(summaryCacheKey);
                    const bgExecution: TranslationRequestExecution = {...execution, abortSignal: undefined, ownershipKey: undefined};
                    void addPageSummary(bgExecution, rawSummaryContext, useCache, requestGeneration, providerStartedAt + summaryBudget, message.modelOverride, summaryBudget)
                        .then(result => { if (result.summarized && requestGeneration === cacheStore.getCacheGeneration()) rememberSummary(summaryCacheKey, result); },
                            error => warn('[FluentRead] background document summary failed:', error))
                        .finally(() => pendingDocumentSummaries.delete(summaryCacheKey));
                }
            }
        } else {
            sharedPageSummary = await addPageSummary(execution, rawSummaryContext, useCache, requestGeneration, providerDeadline, message.modelOverride, summaryBudget);
        }
        const summarizedPageContext = sharedPageSummary.summarized
            ? buildPageSummaryReference(sharedPageSummary.context, rawPageContext, Array.isArray(message.origin) ? message.origin : [message.origin])
            : sharedPageSummary.context;
        // 篇章证据不进入摘要缓存：每段只复用原有页面摘要，且总参考预算保持 4,000。
        const discourse = !imageInput && isAIContextEnabled(execution, message.modelOverride)
            && typeof message.discourseContext === 'string' ? message.discourseContext.slice(0, 2400) : '';
        // 先转义不可信网页上下文、篇章证据与字幕参考中的保留协议标签，再追加受信漫画标记，杜绝伪造和原样泄漏。
        const safePageContext = escapeDynamicContextTags(escapePageContextDelimiters(summarizedPageContext));
        const safeDiscourse = escapeDynamicContextTags(escapePageContextDelimiters(discourse));
        const safeCacheDiscourse = escapeDynamicContextTags(escapePageContextDelimiters(discourseCacheIdentity(discourse)));
        const safeSubtitleContext = escapeDynamicContextTags(escapePageContextDelimiters(subtitleContext));
        const mangaContext = !imageInput && isAIContextEnabled(execution, message.modelOverride) && message.mangaContext === true;
        const MAX_PAGE_CONTEXT_CHARS = 4_000;
        const STABLE_BASE_CONTEXT_CAP = 1_600;
        const formatPageContext = (basePageContext: string, discourseValue: string): string => {
            const fixedTags = [
                mangaContext ? '<manga_context />' : '',
                safeSubtitleContext ? `<subtitle_context>\n${safeSubtitleContext}\n</subtitle_context>` : '',
            ].filter(Boolean);
            const discourseTag = discourseValue ? `<discourse_evidence>\n${discourseValue}\n</discourse_evidence>` : '';
            if (!discourseTag && fixedTags.length === 0) return basePageContext;
            const fullReferences = [discourseTag, ...fixedTags].filter(Boolean).join('\n');
            if (!basePageContext) return fullReferences.slice(0, MAX_PAGE_CONTEXT_CHARS);
            if (basePageContext.length + 1 + fullReferences.length <= MAX_PAGE_CONTEXT_CHARS) {
                return `${basePageContext}\n${fullReferences}`;
            }
            // 溢出时固定裁剪基础摘要上限（与 discourseValue.length 无关），保持跨批前缀缓存逐字节稳定。
            const fixedRefsText = fixedTags.join('\n');
            const fixedRefsBudget = fixedRefsText ? fixedRefsText.length + 1 : 0;
            const stableBase = basePageContext.slice(
                0,
                Math.min(STABLE_BASE_CONTEXT_CAP, Math.max(0, MAX_PAGE_CONTEXT_CHARS - fixedRefsBudget - 1)),
            );
            const prefix = `${stableBase}\n`;
            const remaining = MAX_PAGE_CONTEXT_CHARS - prefix.length - fixedRefsBudget;
            const boundedDiscourse = discourseValue
                ? `<discourse_evidence>\n${discourseValue.slice(0, Math.max(0, remaining - '<discourse_evidence>\n\n</discourse_evidence>'.length))}\n</discourse_evidence>`
                : '';
            const refs = [boundedDiscourse, fixedRefsText].filter(Boolean).join('\n');
            return `${prefix}${refs}`.slice(0, MAX_PAGE_CONTEXT_CHARS);
        };
        const pageContext = formatPageContext(safePageContext, safeDiscourse);
        const cachePageContext = safeCacheDiscourse === safeDiscourse
            ? pageContext
            : formatPageContext(safePageContext, safeCacheDiscourse);
        const resolveSingleCachePageContext = (origin: string): string => {
            if (!sharedPageSummary.summarized) return cachePageContext;
            const singleBase = escapeDynamicContextTags(escapePageContextDelimiters(
                buildPageSummaryReference(sharedPageSummary.context, rawPageContext, [origin]),
            ));
            return formatPageContext(singleBase, safeCacheDiscourse);
        };
        const remainingProviderBudget = getRemainingDeadlineMs(providerDeadline, now);

        // 步骤 3：检测样本只属于本地翻译 auto；即使其他扩展页面手工构造该字段，
        // 也不能让重复正文扩散到任何云端 provider。
        const shouldCarryDetectionText = (selectedService === 'chromeTranslator' || selectedService === 'localTranslation')
            && sourceLanguage === 'auto'
            && Boolean(message.sourceLanguageDetectionText?.trim());
        const {discourseContext: _rawDiscourse, subtitleContext: _rawSubtitle, mangaContext: _rawMangaContext, ...withoutDiscourse} = message;
        const providerInput = shouldCarryDetectionText
            ? withoutDiscourse as TranslationRequestMessage
            : (() => {
                const {sourceLanguageDetectionText: _ignored, ...withoutDetectionText} = withoutDiscourse;
                return withoutDetectionText as TranslationRequestMessage;
            })();

        // 步骤 4：把摘要耗时从剩余 provider 请求中扣除，避免后台无限等待。
        const requestMessage = attachTranslationProviderConfig(
            {
                ...providerInput,
                origin: sourceBatch && filteredBatch ? filteredBatch.map(index => sourceBatch[index]!) : message.origin,
                ...(subtitleContext ? {subtitleContext} : {}),
                glossaryIds,
                sourceLanguage,
                targetLanguage,
                thinkingOverride: execution.thinking,
                enableNativeBatch: execution.nativeBatchEnabled,
                requestTimeoutMs: remainingProviderBudget,
            } as TranslationRequestMessage,
            current,
        );
        if (imageInput) {
            attachTranslationImageInput(requestMessage, imageInput);
            if (isPrivacyImageInputAllowed(message)) allowPrivacyImageInput(requestMessage);
        }
        // 步骤 5：根据 origin 类型进入单条或批量管线，两者共享缓存身份与 pending 去重。
        if (Array.isArray(requestMessage.origin)) {
            const translated = await translateBatchWithCache(
                execution,
                requestMessage as TranslationBatchRequestMessage,
                context,
                pageContext,
                cachePageContext,
                resolveSingleCachePageContext,
                useCache,
                requestGeneration,
                providerDeadline,
                providerBudget,
            );
            if (!sourceBatch || !filteredBatch) return translated;
            const restored = Array.from(sourceBatch, origin => origin ?? '');
            filteredBatch.forEach((index, position) => {restored[index] = translated[position]!;});
            return restored;
        }
        return translateSingleWithCache(
            execution,
            requestMessage as TranslationSingleRequestMessage,
            context,
            pageContext,
            cachePageContext,
            useCache,
            requestGeneration,
            providerDeadline,
            providerBudget,
        );
    }

    return {
        translateWithCache,
        clearTranslationCache: cacheStore.clearTranslationCache,
        cleanupTranslationCache: cacheStore.cleanupTranslationCache,
    };
}
