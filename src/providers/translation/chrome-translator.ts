/**
 * @file src/providers/translation/chrome-translator.ts
 *
 * 文件职责：适配 Chrome 和 Edge 的 Translator API，通过离屏文档执行浏览器内置翻译。
 * 主要内容：createChromeTranslator 注入能力、OffscreenClient 与待准备语言存储，校验响应身份和实际缺包语言对，在未取消时保存待准备记录，默认实例使用请求级语言 payload；额外导出 createChromeBatchTranslator、translateChromeBatch 与兼容原生批处理契约的 translateChromeTextBatch，通过 CHROME_TRANSLATE_BATCH 单次 IPC 传递最多 32 条文本，并在旧离屏接收端缺失响应时回退单条调用。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为外部或浏览器服务协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。
 */

import {abortErrorFromSignal} from '@/src/platform/http/runtime';
import {requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import {BROWSER_TRANSLATOR_UNAVAILABLE_MESSAGE} from '@/src/services/translation/capabilities';
import {BROWSER_TRANSLATION_PREPARATION_REQUIRED, BROWSER_TRANSLATION_UNAVAILABLE} from '@/src/services/translation/errors';
import {
    browserCapabilities,
    type BrowserCapabilities,
} from '@/src/platform/browser/capabilities';
import {
    chromeOffscreenClient,
    OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE,
    type OffscreenClient,
} from '@/src/platform/offscreen/client';
import {
    chromeTranslationPreparationStore,
    isChromeTranslationPreparationRequest,
} from '@/src/platform/browser/chromeTranslationPreparationRequest';
import {translateNativeTextBatch} from './native-batch';
import {
    buildChromeOffscreenTranslationData,
    type ChromeOffscreenTranslationData,
    type ChromeTranslatorMessage,
} from './chromeTranslatorRequest';

interface ChromeTranslationOffscreenResponse {
    readonly success?: boolean;
    readonly result?: unknown;
    readonly error?: string;
    readonly errorCode?: string;
    readonly errorName?: string;
    readonly sourceLanguage?: string;
    readonly targetLanguage?: string;
    readonly requestId?: unknown;
}

interface ChromeBatchItemOffscreenResponse extends ChromeTranslationOffscreenResponse {
    readonly index?: number;
    readonly id?: string;
    readonly cancelled?: boolean;
}

interface ChromeBatchTranslationOffscreenResponse {
    readonly success?: boolean;
    readonly results?: unknown;
    readonly error?: string;
    readonly errorCode?: string;
    readonly errorName?: string;
    readonly sourceLanguage?: string;
    readonly targetLanguage?: string;
    readonly requestId?: unknown;
}

// 首次创建语言包可能包含下载；与 Offscreen client 的受控上限保持一致。
const DEFAULT_CHROME_TRANSLATION_TIMEOUT_MS = 300_000;
export const CHROME_TRANSLATE_BATCH_MESSAGE_TYPE = 'CHROME_TRANSLATE_BATCH' as const;
export const CHROME_TRANSLATE_BATCH_SIZE = 32;

export interface ChromeTranslatorDependencies {
    readonly capabilities: Pick<BrowserCapabilities, 'browserTranslation'>;
    readonly offscreenClient: Pick<OffscreenClient, 'send'> & Partial<Pick<OffscreenClient, 'sendIfPresent'>>;
    readonly createRequestId: () => string;
    readonly preparationStore?: Pick<typeof chromeTranslationPreparationStore, 'set'>;
}

export interface ChromeTranslatorBatchOptions {
    readonly maxItems?: number;
    readonly maxConcurrency?: number;
}

export type ChromeTranslatorBatchItemResult =
    | {readonly success: true; readonly result: string}
    | {readonly success: false; readonly cancelled?: true; readonly error: Error};

export function createChromeTranslationRequestId(): string {
    return crypto.randomUUID();
}

function wrapChromeError(error: unknown): Error {
    const message = error instanceof Error ? error.message : '未知错误';
    if (error instanceof Error && 'retryable' in error && error.retryable === false) return error;
    const wrapped = new Error(`浏览器内置翻译失败：${message}`);
    if (error instanceof Error) wrapped.name = error.name;
    return wrapped;
}

async function mapChromeErrorResponse(
    response: ChromeTranslationOffscreenResponse | undefined,
    preparationStore: Pick<typeof chromeTranslationPreparationStore, 'set'>,
    signal?: AbortSignal,
): Promise<Error> {
    if (response?.errorCode === 'preparation-required') {
        const preparation = {
            sourceLanguage: response.sourceLanguage,
            targetLanguage: response.targetLanguage,
        };
        if (!signal?.aborted && isChromeTranslationPreparationRequest(preparation)) {
            await preparationStore.set(preparation);
        }
        return Object.assign(
            new Error(response.error || '请在「浏览器内置翻译」中点击「准备语言包」后重试。'),
            {code: BROWSER_TRANSLATION_PREPARATION_REQUIRED, retryable: false},
        );
    }
    const unavailable = new Error(response?.error || '无效的翻译响应');
    if (response?.errorCode === 'model-unavailable' || response?.errorCode === 'api-unavailable') {
        Object.assign(unavailable, {
            name: response.errorName || 'ChromeModelUnavailableError',
            code: BROWSER_TRANSLATION_UNAVAILABLE,
            retryable: false,
        });
    }
    return unavailable;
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

function attachChromeItemCancelListeners(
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
                type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE,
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

function resolveBatchTimeoutMs(messages: readonly ChromeTranslatorMessage[]): number {
    let maxTimeoutMs: number | undefined;
    for (const item of messages) {
        if (typeof item.requestTimeoutMs === 'number' && Number.isFinite(item.requestTimeoutMs)) {
            const normalized = Math.max(1, item.requestTimeoutMs);
            maxTimeoutMs = maxTimeoutMs === undefined ? normalized : Math.max(maxTimeoutMs, normalized);
        }
    }
    return maxTimeoutMs ?? DEFAULT_CHROME_TRANSLATION_TIMEOUT_MS;
}

/** 原生翻译 provider，沿用已有服务 ID 和离屏消息协议。 */
export function createChromeTranslator(dependencies: ChromeTranslatorDependencies) {
    const preparationStore = dependencies.preparationStore || chromeTranslationPreparationStore;
    return async (message: ChromeTranslatorMessage): Promise<string> => {
        if (typeof message.origin !== 'string' || !message.origin.trim()) {
            throw new Error('翻译文本不能为空');
        }
        if (!dependencies.capabilities.browserTranslation) {
            throw Object.assign(new Error(BROWSER_TRANSLATOR_UNAVAILABLE_MESSAGE), {
                code: BROWSER_TRANSLATION_UNAVAILABLE, retryable: false,
            });
        }

        try {
            if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
            const current = requireTranslationProviderConfig(message);
            const requestId = dependencies.createRequestId();
            const response = await dependencies.offscreenClient.send<ChromeTranslationOffscreenResponse>({
                type: 'CHROME_TRANSLATE_OFFSCREEN',
                requestId,
                data: buildChromeOffscreenTranslationData(message, {
                    sourceLanguage: current.from,
                    targetLanguage: current.to,
                }),
            }, {
                signal: message.abortSignal,
                timeoutMs: typeof message.requestTimeoutMs === 'number'
                    ? message.requestTimeoutMs
                    : DEFAULT_CHROME_TRANSLATION_TIMEOUT_MS,
                cancelMessage: {
                    type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE,
                    requestId,
                },
            });
            if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
            if (response?.requestId !== requestId) throw new Error('Offscreen 翻译响应 requestId 不匹配');
            if (!response.success || typeof response.result !== 'string') {
                throw await mapChromeErrorResponse(response, preparationStore, message.abortSignal);
            }
            return response.result;
        } catch (error) {
            throw wrapChromeError(error);
        }
    };
}

/** 通过 CHROME_TRANSLATE_BATCH 单次 IPC 翻译最多 32 条文本，保持顺序、部分错误与旧端单条回退。 */
export function createChromeBatchTranslator(dependencies: ChromeTranslatorDependencies) {
    const preparationStore = dependencies.preparationStore || chromeTranslationPreparationStore;
    const translateSingle = createChromeTranslator(dependencies);
    return async (
        messages: readonly ChromeTranslatorMessage[],
        options: ChromeTranslatorBatchOptions = {},
    ): Promise<ChromeTranslatorBatchItemResult[]> => {
        if (messages.length === 0) return [];
        if (!dependencies.capabilities.browserTranslation) {
            throw Object.assign(new Error(BROWSER_TRANSLATOR_UNAVAILABLE_MESSAGE), {
                code: BROWSER_TRANSLATION_UNAVAILABLE, retryable: false,
            });
        }
        const chunkSize = Math.min(
            CHROME_TRANSLATE_BATCH_SIZE,
            Math.max(1, Math.floor(options.maxItems ?? CHROME_TRANSLATE_BATCH_SIZE)),
        );
        const results = new Array<ChromeTranslatorBatchItemResult>(messages.length);
        const valid: Array<{index: number; id: string; message: ChromeTranslatorMessage; data: ChromeOffscreenTranslationData}> = [];
        for (let index = 0; index < messages.length; index += 1) {
            const message = messages[index]!;
            if (typeof message.origin !== 'string' || !message.origin.trim()) {
                results[index] = {success: false, error: wrapChromeError(new Error('翻译文本不能为空'))};
                continue;
            }
            if (message.abortSignal?.aborted) {
                results[index] = {success: false, cancelled: true, error: wrapChromeError(abortErrorFromSignal(message.abortSignal))};
                continue;
            }
            try {
                const current = requireTranslationProviderConfig(message);
                const data = buildChromeOffscreenTranslationData(message, {
                    sourceLanguage: current.from,
                    targetLanguage: current.to,
                });
                valid.push({index, id: dependencies.createRequestId(), message, data});
            } catch (error) {
                results[index] = {success: false, error: wrapChromeError(error)};
            }
        }

        for (let offset = 0; offset < valid.length; offset += chunkSize) {
            const chunk = valid.slice(offset, offset + chunkSize);
            const batchRequestId = dependencies.createRequestId();
            const chunkSignal = deriveChunkSignal(chunk.map((item) => item.message.abortSignal));
            const cleanupItemCancels = attachChromeItemCancelListeners(
                dependencies.offscreenClient,
                chunk.map((item) => ({id: item.id, signal: item.message.abortSignal})),
            );
            try {
                const response = await dependencies.offscreenClient.send<ChromeBatchTranslationOffscreenResponse | undefined>({
                    type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE,
                    requestId: batchRequestId,
                    items: chunk.map((item) => ({id: item.id, data: item.data})),
                    ...(options.maxConcurrency !== undefined ? {maxConcurrency: options.maxConcurrency} : {}),
                }, {
                    signal: chunkSignal.signal,
                    timeoutMs: resolveBatchTimeoutMs(chunk.map((item) => item.message)),
                    cancelMessage: {
                        type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE,
                        requestId: batchRequestId,
                    },
                });
                if (response === undefined) {
                    for (const item of chunk) {
                        try {
                            const translated = await translateSingle(item.message);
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
                    const mapped = await mapChromeErrorResponse(response, preparationStore, chunkSignal.signal);
                    const wrapped = wrapChromeError(mapped);
                    for (const item of chunk) {
                        results[item.index] = {success: false, error: wrapped};
                    }
                    continue;
                }
                const itemsByIndex = response.results as ChromeBatchItemOffscreenResponse[];
                for (let localIndex = 0; localIndex < chunk.length; localIndex += 1) {
                    const entry = chunk[localIndex]!;
                    const itemResponse = itemsByIndex[localIndex];
                    if (entry.message.abortSignal?.aborted) {
                        results[entry.index] = {
                            success: false,
                            cancelled: true,
                            error: wrapChromeError(abortErrorFromSignal(entry.message.abortSignal)),
                        };
                        continue;
                    }
                    if (itemResponse?.success && typeof itemResponse.result === 'string') {
                        results[entry.index] = {success: true, result: itemResponse.result};
                        continue;
                    }
                    const mapped = await mapChromeErrorResponse(itemResponse, preparationStore, entry.message.abortSignal);
                    results[entry.index] = {
                        success: false,
                        ...(itemResponse?.cancelled ? {cancelled: true} : {}),
                        error: wrapChromeError(mapped),
                    };
                }
            } catch (error) {
                const wrapped = wrapChromeError(error);
                for (const item of chunk) {
                    const cancelled = item.message.abortSignal?.aborted === true
                        || wrapped.name === 'AbortError';
                    results[item.index] = {
                        success: false,
                        ...(cancelled ? {cancelled: true} : {}),
                        error: wrapped,
                    };
                }
            } finally {
                cleanupItemCancels();
                chunkSignal.cleanup();
            }
        }
        return results;
    };
}

const chromeTranslator = /* @__PURE__ */ createChromeTranslator({
    capabilities: browserCapabilities,
    offscreenClient: chromeOffscreenClient,
    createRequestId: createChromeTranslationRequestId,
    preparationStore: chromeTranslationPreparationStore,
});

export const translateChromeBatch = /* @__PURE__ */ createChromeBatchTranslator({
    capabilities: browserCapabilities,
    offscreenClient: chromeOffscreenClient,
    createRequestId: createChromeTranslationRequestId,
    preparationStore: chromeTranslationPreparationStore,
});

/** 兼容 translateNativeTextBatch 契约的多文本 Chrome 内置翻译入口。 */
export async function translateChromeTextBatch(
    message: Omit<ChromeTranslatorMessage, 'origin'> & {readonly origin: readonly string[]},
    options: ChromeTranslatorBatchOptions = {},
): Promise<string[]> {
    return await translateNativeTextBatch(
        message.origin,
        async (origins) => {
            const outcomes = await translateChromeBatch(
                origins.map((origin) => ({...message, origin})),
                options,
            );
            const firstFailure = outcomes.find((item): item is Extract<ChromeTranslatorBatchItemResult, {success: false}> => !item.success);
            if (firstFailure) throw firstFailure.error;
            return outcomes.map((item) => (item as {readonly success: true; readonly result: string}).result);
        },
        message.abortSignal,
        '浏览器内置翻译批量返回格式异常，已切换为逐段翻译',
        true,
        {
            maxItems: Math.min(CHROME_TRANSLATE_BATCH_SIZE, Math.max(1, Math.floor(options.maxItems ?? CHROME_TRANSLATE_BATCH_SIZE))),
            maxCharacters: Number.POSITIVE_INFINITY,
            maxConcurrency: 1,
        },
    ) as string[];
}

export default chromeTranslator;
