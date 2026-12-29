/**
 * @file src/app/offscreen/routes/translationRoutes.ts
 *
 * 文件职责：路由 Offscreen Chrome 内置翻译与本地神经网络翻译（模型准备、暂停、状态、清除与单条/批量可取消翻译）消息。
 * 主要内容：导出 createTranslationRoutes 及批量消息常量，维护独立的在途请求取消表，支持 CHROME_TRANSLATE_BATCH 与 LOCAL_TRANSLATE_BATCH 在单次 IPC 往返中传递最多 32 条文本，保留逐项取消、排序、部分错误及 Chrome 结构化错误码，并在未注入批量执行器时优雅回退到单条调用。
 * 模块边界：仅做参数校验、取消协调与错误格式化，不实现具体翻译推理或模型下载。
 */

import type {LocalTranslationModelId} from '@/src/core/config/localTranslation';
import {
    isLocalTranslationSnapshot,
    isLocalTranslationStatus,
    parseOffscreenRequest,
    type LocalTranslationFormat,
    type LocalTranslationPriority,
} from '@/src/core/messaging/offscreen';
import {
    OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE,
    OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE,
} from '@/src/platform/offscreen/client';
import {isChromePreparationRequiredError} from '../chromeTranslationErrors';
import {
    bindRouteDisposer,
    cancelRequest,
    createCancellableRequestTracker,
    errorMessage,
    isRecord,
    requiredLocalTranslationModel,
    requiredRequestId,
    requiredString,
    respondWith,
    runCancellableRequest,
    validatedResult,
    type OffscreenMessageDependencies,
    type OffscreenRouteMap,
} from './shared';

export const CHROME_TRANSLATE_BATCH_MESSAGE_TYPE = 'CHROME_TRANSLATE_BATCH' as const;
export const LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE = 'LOCAL_TRANSLATE_BATCH' as const;
export const OFFSCREEN_TRANSLATE_BATCH_MAX_ITEMS = 32;

export interface ChromeBatchTranslationRouteInput {
    readonly id?: string;
    readonly data: unknown;
    readonly signal?: AbortSignal;
}

export type ChromeBatchTranslationRouteResult =
    | {readonly index: number; readonly id?: string; readonly success: true; readonly result: string}
    | {readonly index: number; readonly id?: string; readonly success: false; readonly cancelled?: true; readonly error: Error};

export interface LocalBatchTranslationRouteInput {
    readonly id?: string;
    readonly model: LocalTranslationModelId;
    readonly text: string;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly sourceLanguageDetectionText?: string;
    readonly format?: LocalTranslationFormat;
    readonly priority?: LocalTranslationPriority;
    readonly signal?: AbortSignal;
}

export type LocalBatchTranslationRouteResult =
    | {readonly index: number; readonly id?: string; readonly success: true; readonly result: string; readonly loadMs?: number}
    | {readonly index: number; readonly id?: string; readonly success: false; readonly cancelled?: true; readonly error: string};

export interface TranslationRouteDependencies extends OffscreenMessageDependencies {
    readonly translateBatch?: (
        items: readonly ChromeBatchTranslationRouteInput[],
        signal: AbortSignal,
        options?: {readonly maxConcurrency?: number},
    ) => Promise<ChromeBatchTranslationRouteResult[]>;
    readonly localTranslation?: NonNullable<OffscreenMessageDependencies['localTranslation']> & {
        readonly translateBatch?: (
            items: readonly LocalBatchTranslationRouteInput[],
            options: {readonly signal: AbortSignal; readonly priority?: LocalTranslationPriority; readonly onModelLoad?: (ms: number) => void},
        ) => Promise<LocalBatchTranslationRouteResult[]>;
    };
}

function resolveOffscreenBatchConcurrency(
    requested?: number,
    cores: number = globalThis.navigator?.hardwareConcurrency ?? 1,
): number {
    const hardware = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 1;
    const cap = Math.min(4, Math.max(1, Math.floor(hardware / 2)));
    if (typeof requested === 'number' && Number.isFinite(requested) && requested >= 1) {
        return Math.min(cap, Math.floor(requested));
    }
    return cap;
}

function parseOptionalMaxConcurrency(value: unknown): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        throw new TypeError('Offscreen maxConcurrency 必须是正整数');
    }
    return Math.floor(value);
}

function parseOptionalPriority(value: unknown): LocalTranslationPriority | undefined {
    if (value === undefined) return undefined;
    if (value !== 'interactive' && value !== 'batch') {
        throw new TypeError('Offscreen priority 无效');
    }
    return value;
}

function validateBatchItemsArray(value: unknown): unknown[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new TypeError('Offscreen items 必须是非空数组');
    }
    if (value.length > OFFSCREEN_TRANSLATE_BATCH_MAX_ITEMS) {
        throw new TypeError(`Offscreen items 数量不能超过 ${OFFSCREEN_TRANSLATE_BATCH_MAX_ITEMS}`);
    }
    return value;
}

function validateOptionalItemId(
    rawId: unknown,
    batchRequestId: string,
    seenIds: Set<string>,
    active: Map<string, AbortController>,
    label: string,
): string | undefined {
    if (rawId === undefined) return undefined;
    const id = requiredRequestId(rawId);
    if (id === batchRequestId || seenIds.has(id)) {
        throw new Error(`Offscreen ${label} 批量子项 requestId 重复`);
    }
    if (active.has(id)) {
        throw new Error(`Offscreen ${label} requestId 正在执行`);
    }
    seenIds.add(id);
    return id;
}

function registerBatchItemController(
    active: Map<string, AbortController>,
    id: string | undefined,
    batchSignal: AbortSignal,
): {controller: AbortController; cleanup: () => void} {
    const controller = new AbortController();
    const onBatchAbort = () => controller.abort();
    batchSignal.addEventListener('abort', onBatchAbort, {once: true});
    if (id !== undefined) active.set(id, controller);
    return {
        controller,
        cleanup: () => {
            batchSignal.removeEventListener('abort', onBatchAbort);
            if (id !== undefined && active.get(id) === controller) active.delete(id);
        },
    };
}

function chromeTranslationErrorResponse(error: unknown): Record<string, unknown> {
    const response: Record<string, unknown> = {success: false, error: errorMessage(error)};
    if (isChromePreparationRequiredError(error)) {
        response.errorCode = error.code;
        response.errorName = error.name;
        response.sourceLanguage = error.sourceLanguage;
        response.targetLanguage = error.targetLanguage;
    } else if (error instanceof Error && error.name === 'ChromeModelUnavailableError') {
        response.errorCode = 'model-unavailable';
        response.errorName = error.name;
    } else if (error instanceof Error && error.name === 'BrowserTranslationApiUnavailableError') {
        response.errorCode = 'api-unavailable';
        response.errorName = error.name;
    }
    return response;
}

function formatChromeBatchItemResult(
    index: number,
    id: string | undefined,
    entry: ChromeBatchTranslationRouteResult,
): Record<string, unknown> {
    const idField = id !== undefined ? {id} : {};
    if (entry.success) {
        if (typeof entry.result !== 'string') {
            return {index, ...idField, success: false, error: 'Chrome 翻译结果无效'};
        }
        return {index, ...idField, success: true, result: entry.result};
    }
    if (entry.cancelled) {
        return {index, ...idField, success: false, cancelled: true, error: errorMessage(entry.error)};
    }
    return {index, ...idField, ...chromeTranslationErrorResponse(entry.error)};
}

function isLocalBatchItemCancelledError(error: unknown, signal: AbortSignal): boolean {
    return signal.aborted || (error instanceof Error && error.name === 'AbortError');
}

export function createTranslationRoutes(dependencies: TranslationRouteDependencies): OffscreenRouteMap {
    const chromeRequests = createCancellableRequestTracker(256);
    const localRequests = createCancellableRequestTracker(256);
    const activeChromeTranslations = chromeRequests.active;
    const activeLocalTranslations = localRequests.active;

    return bindRouteDisposer({
        CHROME_TRANSLATE_OFFSCREEN: (message, _sender, sendResponse) => {
            let requestId: string;
            try {
                requestId = requiredRequestId(message.requestId);
                if (chromeRequests.consumeCancellation(requestId)) {
                    sendResponse({success: false, cancelled: true, requestId, error: 'Chrome 翻译请求已取消'});
                    return true;
                }
                if (activeChromeTranslations.has(requestId)) {
                    throw new Error('Offscreen Chrome 翻译 requestId 正在执行');
                }
            } catch (error) {
                sendResponse({success: false, error: errorMessage(error)});
                return true;
            }

            runCancellableRequest(
                activeChromeTranslations,
                requestId,
                sendResponse,
                'Chrome 翻译请求已取消',
                (signal) => dependencies.translate(message.data, signal),
                (result) => {
                    if (typeof result !== 'string') throw new Error('Chrome 翻译结果无效');
                    return {success: true, result, requestId};
                },
                (error) => ({...chromeTranslationErrorResponse(error), requestId}),
            );
            return true;
        },
        [CHROME_TRANSLATE_BATCH_MESSAGE_TYPE]: (message, _sender, sendResponse) => {
            let requestId: string;
            let maxConcurrency: number | undefined;
            let parsedItems: Array<{index: number; id?: string; data: unknown}>;
            try {
                requestId = requiredRequestId(message.requestId);
                if (chromeRequests.consumeCancellation(requestId)) {
                    sendResponse({success: false, cancelled: true, requestId, error: 'Chrome 翻译请求已取消'});
                    return true;
                }
                if (activeChromeTranslations.has(requestId)) {
                    throw new Error('Offscreen Chrome 翻译 requestId 正在执行');
                }
                maxConcurrency = parseOptionalMaxConcurrency(message.maxConcurrency);
                const rawItems = validateBatchItemsArray(message.items);
                const seenIds = new Set<string>();
                parsedItems = rawItems.map((raw, index) => {
                    if (!isRecord(raw)) throw new TypeError('Offscreen Chrome 批量子项必须是对象');
                    const id = validateOptionalItemId(raw.id, requestId, seenIds, activeChromeTranslations, 'Chrome 翻译');
                    return {index, ...(id !== undefined ? {id} : {}), data: raw.data};
                });
            } catch (error) {
                sendResponse({success: false, error: errorMessage(error)});
                return true;
            }

            runCancellableRequest(
                activeChromeTranslations,
                requestId,
                sendResponse,
                'Chrome 翻译请求已取消',
                async (batchSignal) => {
                    const results = new Array<Record<string, unknown>>(parsedItems.length);
                    const activeEntries: Array<{index: number; id?: string; data: unknown; controller: AbortController; cleanup: () => void}> = [];
                    for (const item of parsedItems) {
                        if (item.id !== undefined && chromeRequests.consumeCancellation(item.id)) {
                            results[item.index] = {
                                index: item.index,
                                id: item.id,
                                success: false,
                                cancelled: true,
                                error: 'Chrome 翻译请求已取消',
                            };
                            continue;
                        }
                        const registered = registerBatchItemController(activeChromeTranslations, item.id, batchSignal);
                        activeEntries.push({...item, ...registered});
                    }
                    try {
                        if (activeEntries.length === 0) return results;
                        if (dependencies.translateBatch) {
                            const batchResults = await dependencies.translateBatch(
                                activeEntries.map((entry) => ({
                                    ...(entry.id !== undefined ? {id: entry.id} : {}),
                                    data: entry.data,
                                    signal: entry.controller.signal,
                                })),
                                batchSignal,
                                maxConcurrency !== undefined ? {maxConcurrency} : undefined,
                            );
                            if (!Array.isArray(batchResults) || batchResults.length !== activeEntries.length) {
                                throw new Error('Chrome 翻译批量结果无效');
                            }
                            activeEntries.forEach((entry, offset) => {
                                results[entry.index] = formatChromeBatchItemResult(entry.index, entry.id, batchResults[offset]!);
                            });
                            return results;
                        }
                        let cursor = 0;
                        const workerCount = Math.min(resolveOffscreenBatchConcurrency(maxConcurrency), activeEntries.length);
                        await Promise.all(Array.from({length: workerCount}, async () => {
                            while (cursor < activeEntries.length) {
                                const entry = activeEntries[cursor++]!;
                                const idField = entry.id !== undefined ? {id: entry.id} : {};
                                if (batchSignal.aborted) return;
                                if (entry.controller.signal.aborted) {
                                    results[entry.index] = {index: entry.index, ...idField, success: false, cancelled: true, error: 'Chrome 翻译请求已取消'};
                                    continue;
                                }
                                try {
                                    const translated = await dependencies.translate(entry.data, entry.controller.signal);
                                    if (typeof translated !== 'string') throw new Error('Chrome 翻译结果无效');
                                    results[entry.index] = {index: entry.index, ...idField, success: true, result: translated};
                                } catch (error) {
                                    if (batchSignal.aborted) return;
                                    results[entry.index] = entry.controller.signal.aborted
                                        ? {index: entry.index, ...idField, success: false, cancelled: true, error: 'Chrome 翻译请求已取消'}
                                        : {index: entry.index, ...idField, ...chromeTranslationErrorResponse(error)};
                                }
                            }
                        }));
                        return results;
                    } finally {
                        for (const entry of activeEntries) entry.cleanup();
                    }
                },
                (results) => ({success: true, requestId, results}),
                (error) => ({...chromeTranslationErrorResponse(error), requestId}),
            );
            return true;
        },
        [OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE]: (message, _sender, sendResponse) => {
            cancelRequest(activeChromeTranslations, message, sendResponse, chromeRequests.rememberCancellation);
            return true;
        },
        LOCAL_TRANSLATION_PREPARE: (message, _sender, sendResponse) => {
            if (!dependencies.localTranslation) { sendResponse({success: false, error: '本地翻译未启用'}); return true; }
            respondWith(
                () => {
                    requiredLocalTranslationModel(message.model);
                    return dependencies.localTranslation!.prepare(parseOffscreenRequest('LOCAL_TRANSLATION_PREPARE', message));
                },
                sendResponse,
                (result) => ({success: true, ...validatedResult(result, isLocalTranslationSnapshot, '本地翻译模型')}),
            );
            return true;
        },
        LOCAL_TRANSLATION_PAUSE: (message, _sender, sendResponse) => {
            if (!dependencies.localTranslation?.pause) { sendResponse({success: false, error: 'LOCAL_TRANSLATION_UNAVAILABLE'}); return true; }
            respondWith(
                () => {
                    requiredLocalTranslationModel(message.model);
                    return dependencies.localTranslation!.pause!(parseOffscreenRequest('LOCAL_TRANSLATION_PAUSE', {model: message.model}));
                },
                sendResponse,
                (result) => ({success: true, ...validatedResult(result, isLocalTranslationSnapshot, 'local translation')}),
            );
            return true;
        },
        LOCAL_TRANSLATION_STATUS: (_message, _sender, sendResponse) => {
            if (!dependencies.localTranslation) { sendResponse({success: false, error: '本地翻译未启用'}); return true; }
            respondWith(
                () => dependencies.localTranslation!.status(),
                sendResponse,
                (result) => ({success: true, ...validatedResult(result, isLocalTranslationStatus, '本地翻译模型状态')}),
            );
            return true;
        },
        LOCAL_TRANSLATION_REMOVE_MODEL: (message, _sender, sendResponse) => {
            if (!dependencies.localTranslation) { sendResponse({success: false, error: '本地翻译未启用'}); return true; }
            respondWith(
                () => {
                    requiredLocalTranslationModel(message.model);
                    return dependencies.localTranslation!.removeModel(parseOffscreenRequest('LOCAL_TRANSLATION_REMOVE_MODEL', message));
                },
                sendResponse,
                () => ({success: true}),
            );
            return true;
        },
        LOCAL_TRANSLATION_TRANSLATE: (message, _sender, sendResponse) => {
            if (!dependencies.localTranslation) { sendResponse({success: false, error: '本地翻译未启用'}); return true; }
            let requestId: string;
            try {
                requestId = requiredRequestId(message.requestId);
                if (localRequests.consumeCancellation(requestId)) {
                    sendResponse({success: false, cancelled: true, requestId, error: '本地翻译请求已取消'});
                    return true;
                }
                if (activeLocalTranslations.has(requestId)) throw new Error('Offscreen 本地翻译 requestId 正在执行');
                requiredLocalTranslationModel(message.model);
                requiredString(message.text, 'text');
                requiredString(message.sourceLanguage, 'sourceLanguage');
                requiredString(message.targetLanguage, 'targetLanguage');
                if (message.sourceLanguageDetectionText !== undefined
                    && typeof message.sourceLanguageDetectionText !== 'string') {
                    throw new Error('Offscreen sourceLanguageDetectionText 必须为字符串');
                }
            } catch (error) {
                sendResponse({success: false, error: errorMessage(error)});
                return true;
            }

            let loadMs: number | undefined;
            runCancellableRequest(
                activeLocalTranslations,
                requestId,
                sendResponse,
                '本地翻译请求已取消',
                (signal) => dependencies.localTranslation!.translate(parseOffscreenRequest('LOCAL_TRANSLATION_TRANSLATE', message), signal, ms => {loadMs = ms;}),
                (result) => {
                    if (typeof result !== 'string') throw new Error('本地翻译结果无效');
                    return {success: true, result, requestId, ...(loadMs !== undefined ? {loadMs} : {})};
                },
                (error) => ({success: false, error: errorMessage(error), requestId}),
            );
            return true;
        },
        [LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE]: (message, _sender, sendResponse) => {
            if (!dependencies.localTranslation) { sendResponse({success: false, error: '本地翻译未启用'}); return true; }
            let requestId: string;
            let batchPriority: LocalTranslationPriority | undefined;
            let parsedItems: Array<{index: number; id?: string; request: ReturnType<typeof parseOffscreenRequest<'LOCAL_TRANSLATION_TRANSLATE'>>}>;
            try {
                requestId = requiredRequestId(message.requestId);
                if (localRequests.consumeCancellation(requestId)) {
                    sendResponse({success: false, cancelled: true, requestId, error: '本地翻译请求已取消'});
                    return true;
                }
                if (activeLocalTranslations.has(requestId)) throw new Error('Offscreen 本地翻译 requestId 正在执行');
                batchPriority = parseOptionalPriority(message.priority);
                const rawItems = validateBatchItemsArray(message.items);
                const seenIds = new Set<string>();
                parsedItems = rawItems.map((raw, index) => {
                    if (!isRecord(raw)) throw new TypeError('Offscreen 本地翻译批量子项必须是对象');
                    const id = validateOptionalItemId(raw.id, requestId, seenIds, activeLocalTranslations, '本地翻译');
                    const model = requiredLocalTranslationModel(raw.model ?? message.model);
                    const text = requiredString(raw.text, 'text');
                    const sourceLanguage = requiredString(raw.sourceLanguage ?? message.sourceLanguage, 'sourceLanguage');
                    const targetLanguage = requiredString(raw.targetLanguage ?? message.targetLanguage, 'targetLanguage');
                    const format = raw.format ?? message.format;
                    const priority = raw.priority ?? batchPriority;
                    if (raw.sourceLanguageDetectionText !== undefined
                        && typeof raw.sourceLanguageDetectionText !== 'string') {
                        throw new Error('Offscreen sourceLanguageDetectionText 必须为字符串');
                    }
                    const request = parseOffscreenRequest('LOCAL_TRANSLATION_TRANSLATE', {
                        requestId: id ?? requestId,
                        model,
                        text,
                        sourceLanguage,
                        targetLanguage,
                        ...(raw.sourceLanguageDetectionText !== undefined
                            ? {sourceLanguageDetectionText: raw.sourceLanguageDetectionText}
                            : {}),
                        ...(format !== undefined ? {format} : {}),
                        ...(priority !== undefined ? {priority} : {}),
                    });
                    return {index, ...(id !== undefined ? {id} : {}), request};
                });
            } catch (error) {
                sendResponse({success: false, error: errorMessage(error)});
                return true;
            }

            let loadMs: number | undefined;
            runCancellableRequest(
                activeLocalTranslations,
                requestId,
                sendResponse,
                '本地翻译请求已取消',
                async (batchSignal) => {
                    const results = new Array<Record<string, unknown>>(parsedItems.length);
                    const activeEntries: Array<typeof parsedItems[number] & {controller: AbortController; cleanup: () => void}> = [];
                    for (const item of parsedItems) {
                        if (item.id !== undefined && localRequests.consumeCancellation(item.id)) {
                            results[item.index] = {
                                index: item.index,
                                id: item.id,
                                success: false,
                                cancelled: true,
                                error: '本地翻译请求已取消',
                            };
                            continue;
                        }
                        const registered = registerBatchItemController(activeLocalTranslations, item.id, batchSignal);
                        activeEntries.push({...item, ...registered});
                    }
                    try {
                        if (activeEntries.length === 0) return results;
                        if (dependencies.localTranslation!.translateBatch) {
                            const batchResults = await dependencies.localTranslation!.translateBatch(
                                activeEntries.map((entry) => ({
                                    ...(entry.id !== undefined ? {id: entry.id} : {}),
                                    model: entry.request.model,
                                    text: entry.request.text,
                                    sourceLanguage: entry.request.sourceLanguage,
                                    targetLanguage: entry.request.targetLanguage,
                                    ...(entry.request.sourceLanguageDetectionText !== undefined
                                        ? {sourceLanguageDetectionText: entry.request.sourceLanguageDetectionText}
                                        : {}),
                                    ...(entry.request.format !== undefined ? {format: entry.request.format} : {}),
                                    ...(entry.request.priority !== undefined ? {priority: entry.request.priority} : {}),
                                    ...(entry.id !== undefined ? {signal: entry.controller.signal} : {}),
                                })),
                                {
                                    signal: batchSignal,
                                    ...(batchPriority !== undefined ? {priority: batchPriority} : {}),
                                    onModelLoad: (ms) => { if (loadMs === undefined) loadMs = ms; },
                                },
                            );
                            if (!Array.isArray(batchResults) || batchResults.length !== activeEntries.length) {
                                throw new Error('本地翻译批量结果无效');
                            }
                            activeEntries.forEach((entry, offset) => {
                                const itemResult = batchResults[offset]!;
                                const idField = entry.id !== undefined ? {id: entry.id} : {};
                                if (itemResult.success) {
                                    if (typeof itemResult.result !== 'string') {
                                        results[entry.index] = {index: entry.index, ...idField, success: false, error: '本地翻译结果无效'};
                                    } else {
                                        if (itemResult.loadMs !== undefined && loadMs === undefined) loadMs = itemResult.loadMs;
                                        results[entry.index] = {
                                            index: entry.index,
                                            ...idField,
                                            success: true,
                                            result: itemResult.result,
                                            ...(itemResult.loadMs !== undefined ? {loadMs: itemResult.loadMs} : {}),
                                        };
                                    }
                                } else if (itemResult.cancelled) {
                                    results[entry.index] = {index: entry.index, ...idField, success: false, cancelled: true, error: itemResult.error};
                                } else {
                                    results[entry.index] = {index: entry.index, ...idField, success: false, error: itemResult.error};
                                }
                            });
                            return results;
                        }
                        for (const entry of activeEntries) {
                            if (batchSignal.aborted) return results;
                            const idField = entry.id !== undefined ? {id: entry.id} : {};
                            if (entry.controller.signal.aborted) {
                                results[entry.index] = {index: entry.index, ...idField, success: false, cancelled: true, error: '本地翻译请求已取消'};
                                continue;
                            }
                            let itemLoadMs: number | undefined;
                            try {
                                const translated = await dependencies.localTranslation!.translate(
                                    entry.request,
                                    entry.controller.signal,
                                    (ms) => {
                                        itemLoadMs = ms;
                                        if (loadMs === undefined) loadMs = ms;
                                    },
                                );
                                if (typeof translated !== 'string') throw new Error('本地翻译结果无效');
                                results[entry.index] = {
                                    index: entry.index,
                                    ...idField,
                                    success: true,
                                    result: translated,
                                    ...(itemLoadMs !== undefined ? {loadMs: itemLoadMs} : {}),
                                };
                            } catch (error) {
                                if (batchSignal.aborted) return results;
                                results[entry.index] = isLocalBatchItemCancelledError(error, entry.controller.signal)
                                    ? {index: entry.index, ...idField, success: false, cancelled: true, error: errorMessage(error)}
                                    : {index: entry.index, ...idField, success: false, error: errorMessage(error)};
                            }
                        }
                        return results;
                    } finally {
                        for (const entry of activeEntries) entry.cleanup();
                    }
                },
                (results) => ({success: true, requestId, results, ...(loadMs !== undefined ? {loadMs} : {})}),
                (error) => ({success: false, error: errorMessage(error), requestId}),
            );
            return true;
        },
        [OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE]: (message, _sender, sendResponse) => {
            cancelRequest(activeLocalTranslations, message, sendResponse, localRequests.rememberCancellation);
            return true;
        },
    }, () => {
        chromeRequests.dispose();
        localRequests.dispose();
    });
}
