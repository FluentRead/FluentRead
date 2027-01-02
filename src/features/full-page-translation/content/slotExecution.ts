/**
 * @file src/features/full-page-translation/content/slotExecution.ts
 * 文件职责：执行单候选文本槽的底层翻译策略，涵盖逐槽并发翻译、数组批量校验、会话槽缓存去重与内部槽协议回退。
 * 主要内容：为本地与 Chrome 引擎按需复用整段检测样本并在多语种混排时隔离独立槽语种；对原生批译服务执行槽缓存增量补齐；对通用 AI 服务执行序列化槽协议并在格式不合法时回退逐槽。
 * 模块边界：仅负责单候选文本数组的翻译执行，不负责跨候选合批队列、页面篇章上下文调度或 DOM 节点操作。
 */
import {services, servicesType} from '@/src/core/config/catalog';
import {LOCAL_TRANSLATION_MODEL_IDS} from '@/src/core/config/localTranslation';
import {isCompositeTranslationProviderId} from '@/src/core/config/compositeTranslation';
import {parseTranslationSlots, serializeTranslationSlots} from '@/src/core/translation/public';
import {config} from '@/src/services/config/store';
import {normalizeMaxConcurrentTranslations} from '@/src/core/config/scheduling';
import {identifyTextLanguage} from '@/src/core/language/identify';
import * as translationClient from '@/src/services/translation/client';
import {supportsNativeTranslationBatch, supportsTranslationBatch} from '@/src/services/translation/capabilities';
import {validateNativeBatchResults} from '@/src/core/translation/nativeBatch';
import {
    cancelTranslationQueueSession,
    type TranslationQueueSession,
} from '@/src/services/translation/queue';
import type {FullPageTranslationConfigSnapshot} from './translationConfigSnapshot';
import {getPageSourceTitle} from './pageTitleSource';
import {
    createAbortError,
    createCacheKey,
    createSnapshotTranslateOptions,
    rememberTranslation,
    throwIfAborted,
    type FullPageTranslationSessionCache,
    type SnapshotTranslateExecutionOptions,
} from './requestCache';

export async function translateSlotsIndividually(
    origins: readonly string[],
    snapshot: FullPageTranslationConfigSnapshot,
    signal?: AbortSignal,
    queueSession?: TranslationQueueSession,
    context = getPageSourceTitle(),
    discourseContext?: string,
    skipLanguageDetection = false,
): Promise<string[]> {
    throwIfAborted(signal);
    const translations = new Array<string>(origins.length);
    let nextIndex = 0;
    // 浏览器本地模型串行生成。不要让一段中的多个链接占满全部客户端槽，阻塞手动翻译。
    const workerCount = Math.min(
        snapshot.service === services.localTranslation && snapshot.priority === 'batch'
            ? 1 : normalizeMaxConcurrentTranslations(config.maxConcurrentTranslations),
        origins.length,
    );
    // 本地自动检测沿用整段来源；Chrome 槽协议损坏后也不能退回不可靠的短标题检测。
    // 只有同一候选包含不同已识别语种（如日文槽与英文槽混排）时，已独立识别的槽改用自身语种，避免被另一语种覆盖。
    const joinedDetectionText = snapshot.sourceLanguage === 'auto'
        && (snapshot.service === services.localTranslation || snapshot.service === services.chromeTranslator)
        ? origins.join('\n') : undefined;
    const slotIdentifications = joinedDetectionText !== undefined && origins.length > 1
        ? origins.map(origin => identifyTextLanguage(origin)) : undefined;
    const hasConflictingSlotLanguages = new Set(
        slotIdentifications?.flatMap(item => item.status === 'identified' && item.languages.length === 1 ? item.languages : []) ?? [],
    ).size > 1;
    let failed = false;
    let firstError: unknown;
    let hasFirstError = false;
    const siblingController = new AbortController();
    const abortSiblings = () => {
        siblingController.abort();
        if (queueSession) cancelTranslationQueueSession(queueSession, createAbortError());
    };
    signal?.addEventListener('abort', abortSiblings, {once: true});
    const workers = Array.from({length: workerCount}, async () => {
        while (!failed && nextIndex < origins.length) {
            throwIfAborted(siblingController.signal);
            const index = nextIndex++;
            const slotOrigin = origins[index] ?? '';
            const sourceLanguageDetectionText = joinedDetectionText !== undefined
                && (!hasConflictingSlotLanguages || slotIdentifications?.[index]?.status !== 'identified')
                ? joinedDetectionText : undefined;
            try {
                translations[index] = await translationClient.translateText(slotOrigin, context,
                    createSnapshotTranslateOptions(snapshot, {
                        discourseContext,
                        ...(skipLanguageDetection ? {skipLanguageDetection: true} : {}),
                        signal: siblingController.signal,
                        queueSession,
                        ...(sourceLanguageDetectionText !== undefined
                            ? {sourceLanguageDetectionText}
                            : {}),
                    }));
            } catch (error) {
                if (!hasFirstError) {
                    hasFirstError = true;
                    firstError = error;
                }
                failed = true;
                siblingController.abort();
                if (queueSession) cancelTranslationQueueSession(queueSession, firstError);
                throw error;
            }
        }
    });
    try {
        const outcomes = await Promise.allSettled(workers);
        if (hasFirstError) throw firstError;
        const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
        if (rejected) throw rejected.reason;
        return translations;
    } finally {
        signal?.removeEventListener('abort', abortSiblings);
    }
}

export async function translateArrayWithValidation(
    origins: readonly string[],
    snapshot: FullPageTranslationConfigSnapshot,
    options: SnapshotTranslateExecutionOptions,
    context = getPageSourceTitle(),
    discourseContext?: string,
): Promise<string[]> {
    const translations = await translationClient.translateTextBatch([...origins], context,
        createSnapshotTranslateOptions(snapshot, {...options, discourseContext}));
    // 原生响应恢复只由 broker 在同一总 deadline 内执行；最终失败不得在前端重获预算。
    return supportsNativeTranslationBatch(snapshot.service)
        ? validateNativeBatchResults(origins, translations, '批量翻译返回结构异常')
        : translations;
}

/** 仅合并短英文半句；独立不定冠词的中文量词无法从受保护的代码推断。 */
function localPhraseSample(snapshot: FullPageTranslationConfigSnapshot, origins: readonly string[]): string | undefined {
    if (snapshot.model !== LOCAL_TRANSLATION_MODEL_IDS.hunyuan3 || !/^zh(?:-Hans|-CN)?$/iu.test(snapshot.targetLanguage)
        || !/^(?:auto|en(?:-.+)?)$/iu.test(snapshot.sourceLanguage) || origins.length < 2 || origins.length > 9) return;
    const sample = origins.join('\n');
    if (sample.length < 32 || sample.length > 400 || /^(?:a|an)\n/iu.test(sample)
        || !origins.every(text => /[a-z]/iu.test(text) && !/[§\r\n]|[^\p{ASCII}\p{P}\p{Z}]/u.test(text))
        || !origins.some(text => text.length <= 48 && !/[.!?]$/u.test(text))) return;
    if (snapshot.sourceLanguage === 'auto') {
        const detected = identifyTextLanguage(sample);
        if (detected.status === 'identified' && !detected.languages.includes('en')) return;
    }
    return sample;
}

export async function translateTextSlotsDirectly(
    origins: readonly string[],
    snapshot: FullPageTranslationConfigSnapshot,
    signal?: AbortSignal,
    queueSession?: TranslationQueueSession,
    fullPageSession?: FullPageTranslationSessionCache,
    onSlotProtocolInvalid?: () => void,
    context = getPageSourceTitle(),
    discourseContext?: string,
    skipLanguageDetection = false,
    onTokenDelta?: (delta: string, accumulated: string) => void,
): Promise<string[]> {
    throwIfAborted(signal);
    // 代码、链接之间的半句需要同一句中的上下文。只有实测的 Hy-MT3 短英文段落使用分隔符；
    // 仍使用普通槽协议做缓存和结果校验，模型本身只看到原文与简短序号，不包含代码。
    const local = snapshot.service === services.localTranslation;
    const sample = local ? localPhraseSample(snapshot, origins) : undefined;
    if (local && !sample) {
        return translateSlotsIndividually(origins, snapshot, signal, queueSession, context, discourseContext, skipLanguageDetection);
    }
    const isOnDeviceSlotService = local || snapshot.service === services.chromeTranslator;
    const batchFriendly = !isOnDeviceSlotService && !sample && (
        isCompositeTranslationProviderId(snapshot.service)
        || supportsNativeTranslationBatch(snapshot.service)
        || snapshot.service === services.freeTranslation
        || snapshot.service === services.bilibili
        || (servicesType.isMachine(snapshot.service) && supportsTranslationBatch(snapshot.service))
    );
    if (batchFriendly) {
        const batchOptions: SnapshotTranslateExecutionOptions = {
            signal,
            queueSession,
            ...(skipLanguageDetection ? {skipLanguageDetection: true} : {}),
        };
        if (!fullPageSession?.active || fullPageSession.retainSettledResults === false) {
            return translateArrayWithValidation(origins, snapshot, batchOptions, context, discourseContext);
        }

        const resultPromises = new Array<Promise<string | undefined>>(origins.length);
        // 缺失条目复用首次按入口复制快照生成的键；只在本次批译内携带，不跨调用记忆快照。
        const missing = new Map<string, {key: string; origin: string; indexes: number[]}>();
        for (const [index, origin] of origins.entries()) {
            const key = createCacheKey(origin, snapshot);
            const cached = fullPageSession.translationSlotCache.get(key);
            // 未结算的逐槽 promise 仍属于创建它的整请求取消域。只复用稳定结果；
            // 完全相同的重挂请求由外层 request cache 安全合并并统计 waiter。
            if (cached?.settled) {
                resultPromises[index] = cached.promise;
                continue;
            }
            const entry = missing.get(key);
            if (entry) entry.indexes.push(index);
            else missing.set(key, {key, origin, indexes: [index]});
        }

        if (missing.size > 0) {
            const entries = [...missing.values()];
            const providerRequest = translateArrayWithValidation(
                entries.map(({origin}) => origin),
                snapshot,
                batchOptions,
                context,
                discourseContext,
            ).then((translations) =>
                Array.isArray(translations) && translations.length === entries.length
                && Array.from(translations).every((translation) => typeof translation === 'string')
                    ? translations
                    : null,
            );
            entries.forEach(({key, indexes}, entryIndex) => {
                const result = providerRequest.then((translations) => translations?.[entryIndex]);
                rememberTranslation(fullPageSession, key, result);
                indexes.forEach((index) => {
                    resultPromises[index] = result;
                });
            });
        }

        const translations = await Promise.all(resultPromises);
        if (translations.some((translation) => typeof translation !== 'string')) {
            fullPageSession.translationSlotCache.clear();
            return [];
        }
        return translations as string[];
    }
    if (origins.length === 1) {
        const singleOptions = createSnapshotTranslateOptions(snapshot, {
            discourseContext,
            ...(skipLanguageDetection ? {skipLanguageDetection: true} : {}),
            signal,
            queueSession,
        });
        const singleOrigin = origins[0] ?? '';
        const translateStreaming = 'translateTextStreaming' in translationClient
            ? translationClient.translateTextStreaming
            : undefined;
        const translation = onTokenDelta && typeof translateStreaming === 'function'
            ? await translateStreaming(singleOrigin, context, singleOptions, onTokenDelta)
            : await translationClient.translateText(singleOrigin, context, singleOptions);
        return [translation];
    }

    // 只有支持通用提示词的模型使用内部槽协议；单串机器接口不得承担标记分界。
    if (!sample && (servicesType.isMachine(snapshot.service)
        || (servicesType.isAI(snapshot.service) && !servicesType.isUseAIContext(snapshot.service, snapshot.model)))) {
        return translateSlotsIndividually(origins, snapshot, signal, queueSession, context, discourseContext, skipLanguageDetection);
    }
    const packet = serializeTranslationSlots(origins);
    const combined = await translationClient.translateText(packet.payload, context, createSnapshotTranslateOptions(snapshot, {
        discourseContext,
        ...(sample ? {sourceLanguageDetectionText: sample} : {}),
        skipLanguageDetection: true,
        validateTranslationSlots: true,
        signal,
        queueSession,
    }));
    throwIfAborted(signal);
    const parsed = parseTranslationSlots(packet, combined);
    if (parsed?.length === origins.length) return parsed;
    onSlotProtocolInvalid?.();
    return translateSlotsIndividually(origins, snapshot, signal, queueSession, context, discourseContext, skipLanguageDetection);
}
