/**
 * @file src/providers/translation/local-translation.ts
 *
 * 文件职责：把统一翻译请求适配到浏览器内本地模型翻译服务。
 * 主要内容：解析当前模型和语言对，通过 Offscreen Worker 执行单条或批量本地翻译（LOCAL_TRANSLATE_BATCH 单次 IPC 传递最多 32 条并在旧端缺失响应时回退单条调用），并保留稳定失败原因供图片恢复入口使用；不把本地模型请求发送到云端。
 * 模块边界：只负责 provider 输入转换，模型缓存、Worker 生命周期和取消由 local-translation feature 管理。
 */
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {abortErrorFromSignal} from '@/src/platform/http/runtime';
import {getTranslationProviderLanguages, requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderRequest} from '@/src/services/translation/types';
import {resolveConfiguredModel, services} from '@/src/core/config/catalog';
import {normalizeLocalTranslationModel, localTranslationErrorKey} from '@/src/core/config/localTranslation';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {ensureUiLanguageBundle} from '@/src/platform/i18n/uiLanguageBundles';
import {
    OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE,
    type OffscreenClient,
} from '@/src/platform/offscreen/client';
import {extensionDomClient} from '@/src/platform/offscreen/extensionClient';
import {localTranslationOffscreenAdapter} from '@/src/platform/offscreen/localTranslation';
import {translateNativeTextBatch} from './native-batch';

export const LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE = 'LOCAL_TRANSLATE_BATCH' as const;
export const LOCAL_TRANSLATE_BATCH_SIZE = 32;

export interface LocalTranslationBatchOptions {
    readonly maxItems?: number;
    readonly offscreenClient?: Pick<OffscreenClient, 'send'> & Partial<Pick<OffscreenClient, 'sendIfPresent'>>;
    readonly createRequestId?: () => string;
}

export type LocalTranslationBatchItemResult =
    | {readonly success: true; readonly result: string}
    | {readonly success: false; readonly cancelled?: true; readonly error: Error};

interface LocalBatchItemOffscreenResponse {
    readonly success?: boolean;
    readonly result?: unknown;
    readonly cancelled?: boolean;
    readonly error?: string;
}

interface LocalBatchOffscreenResponse {
    readonly success?: boolean;
    readonly requestId?: unknown;
    readonly results?: unknown;
    readonly error?: string;
}

const NON_RETRYABLE_LOCAL_ERROR_CODES = [
    'LOCAL_TRANSLATION_NOT_DOWNLOADED',
    'LOCAL_TRANSLATION_LANGUAGE_UNSUPPORTED',
    'LOCAL_TRANSLATION_BROWSER_UNSUPPORTED',
    'LOCAL_TRANSLATION_MODEL_REMOVED',
    'LOCAL_TRANSLATION_REPETITION',
    'LOCAL_TRANSLATION_OUTPUT_LIMIT',
    'LOCAL_TRANSLATION_INVALID_REQUEST',
    'LOCAL_TRANSLATION_INVALID_MODEL',
] as const;

function isNonRetryableLocalError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error || '');
    return NON_RETRYABLE_LOCAL_ERROR_CODES.some((code) => message.includes(code));
}

function unsupportedBrowserError(): Error {
    return Object.assign(new Error('当前浏览器不支持本地模型翻译，请切换到其他翻译服务'), {
        localTranslationErrorKey: 'settings.localTranslation.error.browser',
        retryable: false,
    });
}

function buildLocalTranslationPayload(message: TranslationProviderRequest<string>) {
    const current = requireTranslationProviderConfig(message);
    const model = normalizeLocalTranslationModel(resolveConfiguredModel(
        message.modelOverride || current.model[services.localTranslation],
        current.customModel[services.localTranslation],
    ));
    const {sourceLanguage, targetLanguage} = getTranslationProviderLanguages(message);
    const timeoutMs = typeof message.requestTimeoutMs === 'number' && Number.isFinite(message.requestTimeoutMs)
        ? Math.max(1, message.requestTimeoutMs)
        : 120_000;
    return {
        uiLanguage: current.uiLanguage,
        timeoutMs,
        payload: {
            model,
            text: message.origin,
            sourceLanguage,
            targetLanguage,
            ...(sourceLanguage === 'auto' && typeof message.sourceLanguageDetectionText === 'string'
                && message.sourceLanguageDetectionText.trim()
                ? {sourceLanguageDetectionText: message.sourceLanguageDetectionText}
                : {}),
            ...(message.markupMode !== undefined ? {format: message.markupMode} : {}),
            ...(message.priority !== undefined ? {priority: message.priority} : {}),
        },
    };
}

async function localizeLocalTranslationError(error: unknown, uiLanguage: unknown): Promise<Error> {
    if (error instanceof Error && error.name === 'AbortError') return error;
    const language = normalizeUiLanguage(uiLanguage);
    await ensureUiLanguageBundle(language);
    const errorKey = localTranslationErrorKey(error);
    return Object.assign(
        new Error(translate(errorKey, language)),
        {
            localTranslationErrorKey: errorKey,
            ...(isNonRetryableLocalError(error) ? {retryable: false} : {}),
        },
    );
}

function attachItemCancelListeners(
    client: Pick<OffscreenClient, 'send'> & Partial<Pick<OffscreenClient, 'sendIfPresent'>>,
    items: ReadonlyArray<{readonly id: string; readonly signal?: AbortSignal}>,
): () => void {
    if (typeof client.sendIfPresent !== 'function') return () => undefined;
    const sendIfPresent = client.sendIfPresent;
    const cleanups: Array<() => void> = [];
    for (const item of items) {
        const signal = item.signal;
        if (!signal) continue;
        const onAbort = () => {
            void sendIfPresent({
                type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE,
                requestId: item.id,
            }).catch(() => undefined);
        };
        signal.addEventListener('abort', onAbort, {once: true});
        cleanups.push(() => signal.removeEventListener('abort', onAbort));
    }
    return () => {
        for (const cleanup of cleanups) cleanup();
    };
}

function deriveChunkSignal(
    signals: ReadonlyArray<AbortSignal | undefined>,
): {signal?: AbortSignal; cleanup: () => void} {
    if (signals.every((item) => item === signals[0])) {
        return {signal: signals[0], cleanup: () => undefined};
    }
    if (signals.some((item) => item === undefined)) {
        return {signal: undefined, cleanup: () => undefined};
    }
    const controller = new AbortController();
    const definedSignals = signals as AbortSignal[];
    const checkAllAborted = () => {
        if (definedSignals.every((item) => item.aborted)) controller.abort();
    };
    for (const item of definedSignals) item.addEventListener('abort', checkAllAborted, {once: true});
    return {
        signal: controller.signal,
        cleanup: () => {
            for (const item of definedSignals) item.removeEventListener('abort', checkAllAborted);
        },
    };
}

async function localTranslation(message: TranslationProviderRequest<string>): Promise<string> {
    if (import.meta.env.BROWSER === 'userscript' || !browserCapabilities.extensionDom) {
        throw unsupportedBrowserError();
    }
    const {uiLanguage, timeoutMs, payload} = buildLocalTranslationPayload(message);
    return localTranslationOffscreenAdapter.translate(payload, {
        signal: message.abortSignal,
        timeoutMs,
    }).catch(async (error) => {
        throw await localizeLocalTranslationError(error, uiLanguage);
    });
}

/** 通过 LOCAL_TRANSLATE_BATCH 单次 IPC 传递最多 32 条本地翻译请求，保留顺序、部分错误与旧端单条回退。 */
export async function translateLocalTranslationBatch(
    messages: readonly TranslationProviderRequest<string>[],
    options: LocalTranslationBatchOptions = {},
): Promise<LocalTranslationBatchItemResult[]> {
    if (messages.length === 0) return [];
    if (import.meta.env.BROWSER === 'userscript' || !browserCapabilities.extensionDom) {
        throw unsupportedBrowserError();
    }
    const client = options.offscreenClient ?? extensionDomClient;
    const createRequestId = options.createRequestId ?? (() => crypto.randomUUID());
    const chunkSize = Math.min(
        LOCAL_TRANSLATE_BATCH_SIZE,
        Math.max(1, Math.floor(options.maxItems ?? LOCAL_TRANSLATE_BATCH_SIZE)),
    );
    const results = new Array<LocalTranslationBatchItemResult>(messages.length);
    const valid: Array<{
        index: number;
        id: string;
        message: TranslationProviderRequest<string>;
        uiLanguage: unknown;
        timeoutMs: number;
        payload: ReturnType<typeof buildLocalTranslationPayload>['payload'];
    }> = [];
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index]!;
        if (message.abortSignal?.aborted) {
            results[index] = {success: false, cancelled: true, error: abortErrorFromSignal(message.abortSignal)};
            continue;
        }
        const built = buildLocalTranslationPayload(message);
        valid.push({index, id: createRequestId(), message, ...built});
    }

    for (let offset = 0; offset < valid.length; offset += chunkSize) {
        const chunk = valid.slice(offset, offset + chunkSize);
        const batchRequestId = createRequestId();
        const chunkSignal = deriveChunkSignal(chunk.map((item) => item.message.abortSignal));
        const cleanupItemCancels = attachItemCancelListeners(
            client,
            chunk.map((item) => ({id: item.id, signal: item.message.abortSignal})),
        );
        const timeoutMs = chunk.reduce((max, item) => Math.max(max, item.timeoutMs), 1);
        try {
            const response = await client.send<LocalBatchOffscreenResponse | undefined>({
                type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
                requestId: batchRequestId,
                items: chunk.map((item) => ({id: item.id, ...item.payload})),
            }, {
                signal: chunkSignal.signal,
                timeoutMs,
                cancelMessage: {
                    type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE,
                    requestId: batchRequestId,
                },
            });
            if (response === undefined) {
                for (const item of chunk) {
                    try {
                        const translated = await localTranslation(item.message);
                        results[item.index] = {success: true, result: translated};
                    } catch (error) {
                        const cancelled = item.message.abortSignal?.aborted === true
                            || (error instanceof Error && error.name === 'AbortError');
                        results[item.index] = {
                            success: false,
                            ...(cancelled ? {cancelled: true} : {}),
                            error: error as Error,
                        };
                    }
                }
                continue;
            }
            if (response.requestId !== batchRequestId) {
                throw new Error('Offscreen 翻译响应 requestId 不匹配');
            }
            if (!response.success || !Array.isArray(response.results) || response.results.length !== chunk.length) {
                const rawError = new Error(response.error || '本地翻译批量响应无效');
                for (const item of chunk) {
                    results[item.index] = {
                        success: false,
                        error: await localizeLocalTranslationError(rawError, item.uiLanguage),
                    };
                }
                continue;
            }
            const itemsByIndex = response.results as LocalBatchItemOffscreenResponse[];
            for (let localIndex = 0; localIndex < chunk.length; localIndex += 1) {
                const entry = chunk[localIndex]!;
                const itemResponse = itemsByIndex[localIndex];
                if (entry.message.abortSignal?.aborted) {
                    results[entry.index] = {
                        success: false,
                        cancelled: true,
                        error: abortErrorFromSignal(entry.message.abortSignal),
                    };
                    continue;
                }
                if (itemResponse?.success && typeof itemResponse.result === 'string') {
                    results[entry.index] = {success: true, result: itemResponse.result};
                    continue;
                }
                if (itemResponse?.cancelled) {
                    results[entry.index] = {
                        success: false,
                        cancelled: true,
                        error: Object.assign(new Error(itemResponse.error || '本地翻译请求已取消'), {name: 'AbortError'}),
                    };
                    continue;
                }
                results[entry.index] = {
                    success: false,
                    error: await localizeLocalTranslationError(
                        new Error(itemResponse?.error || '本地翻译未返回有效译文'),
                        entry.uiLanguage,
                    ),
                };
            }
        } catch (error) {
            for (const item of chunk) {
                const localized = await localizeLocalTranslationError(error, item.uiLanguage);
                const cancelled = item.message.abortSignal?.aborted === true || localized.name === 'AbortError';
                results[item.index] = {
                    success: false,
                    ...(cancelled ? {cancelled: true} : {}),
                    error: localized,
                };
            }
        } finally {
            cleanupItemCancels();
            chunkSignal.cleanup();
        }
    }
    return results;
}

/** 兼容 translateNativeTextBatch 契约的多文本本地模型翻译入口。 */
export async function translateLocalTextBatch(
    message: TranslationProviderRequest<readonly string[]>,
    options: LocalTranslationBatchOptions = {},
): Promise<string[]> {
    return await translateNativeTextBatch(
        message.origin,
        async (origins) => {
            const outcomes = await translateLocalTranslationBatch(
                origins.map((origin) => ({...message, origin})),
                options,
            );
            const firstFailure = outcomes.find((item): item is Extract<LocalTranslationBatchItemResult, {success: false}> => !item.success);
            if (firstFailure) throw firstFailure.error;
            return outcomes.map((item) => (item as {readonly success: true; readonly result: string}).result);
        },
        message.abortSignal,
        '本地翻译批量返回格式异常，已切换为逐段翻译',
        true,
        {maxItems: Math.min(LOCAL_TRANSLATE_BATCH_SIZE, Math.max(1, Math.floor(options.maxItems ?? LOCAL_TRANSLATE_BATCH_SIZE))), maxConcurrency: 1},
    ) as string[];
}

export default localTranslation;
