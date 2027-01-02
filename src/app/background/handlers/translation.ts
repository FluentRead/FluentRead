/**
 * @file src/app/background/handlers/translation.ts
 * 字幕协议：相邻 cue 为受长度限制的字符串，行内代码协议不允许混入此参考。
 * 文件职责：解析没有显式 type 的翻译请求，并把它作为后台消息路由的受控 fallback 接入共享翻译 broker。
 * 主要内容：校验 origin、clientRequestId、原生合批冻结偏好、AI 多段、文档合批、内部槽和行内代码标记校验与检测样本；文档合批仅从真实扩展文档页的数组请求保留，以发送者和随机 ID 管理 AbortController，并提供精确取消 handler。
 * 模块边界：本文件只承担协议验证与 fallback 适配，不选择 provider、不缓存结果、不读取配置或凭据；真正的翻译执行由注入的 translateWithCache 完成。
 */
import type {BackgroundFallbackHandler, BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {createTranslationAbortError, TRANSLATION_ERROR_MARKER, TranslationRequestError} from '@/src/services/translation/errors';
import {attachTranslationGlossaryContext, attachTranslationRequestControl, translationPrivacyContext} from '@/src/services/translation/requestSnapshot';
import type {
    TranslationCancelMessage,
    TranslationCancelResponse,
    TranslationRegisterPageContextMessage,
    TranslationRegisterPageContextResponse,
    TranslationRequestMessage,
    TranslationRequestMessageBase,
    TranslationStreamPortClientMessage,
    TranslationStreamPortEvent,
} from '@/src/services/translation/types';
import {
    TRANSLATION_CANCEL_MESSAGE_TYPE,
    TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE,
    TRANSLATION_REGISTER_PAGE_CONTEXT_MESSAGE,
    TRANSLATION_SEGMENT_OBSERVER,
    TRANSLATION_TOKEN_OBSERVER,
} from '@/src/services/translation/types';
import {isModelThinkingPreference} from '@/src/core/config/modelThinking';
import {MAX_TRANSLATION_MAX_RETRIES, MIN_TRANSLATION_MAX_RETRIES} from '@/src/core/config/scheduling';
import {isValidInlineCodeSource} from '@/src/core/translation/inlineCodeMarkers';
import {SUBTITLE_CONTEXT_LIMIT} from '@/src/core/translation/subtitleContext';

interface TranslationRequestCandidate extends Record<string, unknown> {
    origin: unknown;
}

export interface TranslationRequestHandlerDependencies {
    translate(message: TranslationRequestMessage): Promise<string | string[]>;
    serializeError(error: unknown): unknown;
}

export interface TranslationRequestContext {
    sender?: {
        id?: string;
        url?: string;
        frameId?: number;
        documentId?: string;
        tab?: {id?: number; incognito?: boolean};
    };
}

export interface TranslationRequestRegistry {
    run<T>(clientRequestId: string, context: TranslationRequestContext, operation: (
        signal: AbortSignal,
        ownershipKey: string,
    ) => Promise<T>): Promise<T>;
    cancel(clientRequestId: unknown, context: TranslationRequestContext): TranslationCancelResponse;
}

const STRING_FIELDS = [
    'context',
    'pageContext',
    'pageContextId',
    'discourseContext',
    'subtitleContext',
    'serviceOverride',
    'modelOverride',
    'sourceLanguage',
    'targetLanguage',
    'sourceLanguageDetectionText',
    'glossaryRevision',
] as const satisfies readonly (keyof TranslationRequestMessageBase)[];
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const PAGE_CONTEXT_ID_PATTERN = /^[a-f0-9]{16}$/u;
const GLOSSARY_REVISION_PATTERN = /^glossary-v1:(?:disabled|[a-f0-9]{64})$/u;
const GLOSSARY_CONTEXTS: ReadonlySet<string> = new Set(['page', 'document', 'video']);
const REQUEST_HISTORY_LIMIT = 512;
const PAGE_CONTEXT_REGISTRY_LIMIT = 128;
const PAGE_CONTEXT_MAX_CHARS = 4_000;

export interface TranslationPageContextRegistry {
    register(pageContextId: unknown, pageContext: unknown, context: TranslationRequestContext): string;
    resolve(pageContextId: string, context: TranslationRequestContext): string | undefined;
}

/** 按发送者作用域有界缓存会话级 pageContext，避免同页面每段重复经 IPC 传输 4KB 上下文。 */
export function createTranslationPageContextRegistry(
    maxEntries = PAGE_CONTEXT_REGISTRY_LIMIT,
): TranslationPageContextRegistry {
    const entries = new Map<string, string>();
    return {
        register(pageContextId, pageContext, context) {
            if (typeof pageContextId !== 'string' || !PAGE_CONTEXT_ID_PATTERN.test(pageContextId)) {
                throw new TypeError('翻译请求 pageContextId 格式无效');
            }
            if (typeof pageContext !== 'string' || !pageContext.trim()) {
                throw new TypeError('翻译请求 pageContext 必须是非空字符串');
            }
            const owner = requestOwnerKey(context);
            const key = `${owner.length}:${owner}:${pageContextId}`;
            const bounded = pageContext.trim().slice(0, PAGE_CONTEXT_MAX_CHARS);
            entries.delete(key);
            entries.set(key, bounded);
            if (entries.size > maxEntries) {
                entries.delete(entries.keys().next().value!);
            }
            return pageContextId;
        },
        resolve(pageContextId, context) {
            const owner = requestOwnerKey(context);
            const key = `${owner.length}:${owner}:${pageContextId}`;
            const value = entries.get(key);
            if (value !== undefined) {
                entries.delete(key);
                entries.set(key, value);
            }
            return value;
        },
    };
}

function hasOwn(value: object, key: PropertyKey): boolean {
    return Object.prototype.hasOwnProperty.call(value, key);
}

function isTranslationRequestCandidate(message: unknown): message is TranslationRequestCandidate {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
    if (!hasOwn(message, 'origin') || hasOwn(message, 'type')) return false;
    return true;
}

function parseClientRequestId(value: unknown, optional = false): string | undefined {
    if (value === undefined && optional) return undefined;
    if (typeof value !== 'string' || !CLIENT_REQUEST_ID_PATTERN.test(value)) {
        throw new TypeError('翻译请求 clientRequestId 格式无效');
    }
    return value;
}

function requestOwnerKey(context: TranslationRequestContext): string {
    const sender = context?.sender;
    const extensionId = typeof sender?.id === 'string' ? sender.id : '';
    const tabId = Number.isSafeInteger(sender?.tab?.id) ? sender!.tab!.id : '-';
    const frameId = Number.isSafeInteger(sender?.frameId) ? sender!.frameId : '-';
    const documentId = typeof sender?.documentId === 'string' ? sender.documentId.slice(0, 128) : '';
    if (tabId !== '-') return `extension:${extensionId}:tab:${tabId}:frame:${frameId}:document:${documentId}`;
    const url = typeof sender?.url === 'string' ? sender.url.slice(0, 512) : '';
    return `extension:${extensionId}:url:${url}:frame:${frameId}:document:${documentId}`;
}

function translationAbortError(): Error {
    return createTranslationAbortError('翻译请求已取消');
}

/** 有界保存 cancel-before-start/已用 ID，同时用 sender scope 防止跨页面误取消。 */
export function createTranslationRequestRegistry(): TranslationRequestRegistry {
    const active = new Map<string, AbortController>();
    const cancelledBeforeStart = new Set<string>();
    const completed = new Set<string>();
    const remember = (set: Set<string>, key: string) => {
        if (set.has(key)) return;
        set.add(key);
        // Set 的插入顺序即当前记录的 FIFO；已消费取消不再占容量或淘汰同 ID 的新一代记录。
        if (set.size > REQUEST_HISTORY_LIMIT) set.delete(set.values().next().value!);
    };

    return {
        async run(clientRequestId, context, operation) {
            const owner = requestOwnerKey(context);
            const key = `${owner.length}:${owner}:${clientRequestId}`;
            if (cancelledBeforeStart.delete(key)) {
                remember(completed, key);
                throw translationAbortError();
            }
            if (active.has(key) || completed.has(key)) {
                throw new Error('翻译请求 clientRequestId 已在使用');
            }
            const controller = new AbortController();
            active.set(key, controller);
            try {
                return await operation(controller.signal, key);
            } finally {
                // 同 key 在 active/completed 中时拒绝重入，cancel 只终止 controller；本轮是唯一删除者。
                active.delete(key);
                remember(completed, key);
            }
        },
        cancel(clientRequestIdValue, context) {
            const clientRequestId = parseClientRequestId(clientRequestIdValue)!;
            const owner = requestOwnerKey(context);
            const key = `${owner.length}:${owner}:${clientRequestId}`;
            const controller = active.get(key);
            if (controller) controller.abort();
            else if (!completed.has(key)) remember(cancelledBeforeStart, key);
            return {success: true, cancelled: Boolean(controller), clientRequestId};
        },
    };
}

export function parseTranslationRequest(candidate: TranslationRequestCandidate): TranslationRequestMessage {
    // 步骤 1：origin 是无 type 翻译协议的判别字段；批量请求只能包含字符串。
    let origin: string | string[];
    if (typeof candidate.origin === 'string') {
        origin = candidate.origin;
    } else if (Array.isArray(candidate.origin)) {
        const rawOrigin = candidate.origin;
        const denseOrigin = new Array<string>(rawOrigin.length);
        for (let i = 0; i < rawOrigin.length; i += 1) {
            const item = rawOrigin[i];
            if (typeof item !== 'string') {
                throw new TypeError('翻译请求 origin 必须是字符串或字符串数组');
            }
            denseOrigin[i] = item;
        }
        origin = denseOrigin;
    } else {
        throw new TypeError('翻译请求 origin 必须是字符串或字符串数组');
    }

    // 步骤 2：单趟校验并复制版本化协议允许的字段，避免未知 payload 直接流入 provider。
    parseClientRequestId(candidate.clientRequestId, true);
    const base: TranslationRequestMessageBase = {};
    for (let i = 0; i < STRING_FIELDS.length; i += 1) {
        const field = STRING_FIELDS[i]!;
        const value = candidate[field];
        if (value !== undefined) {
            if (typeof value !== 'string') {
                throw new TypeError(`翻译请求字段 ${field} 必须是字符串`);
            }
            base[field] = value;
        }
    }
    if (candidate.useCache !== undefined) {
        if (typeof candidate.useCache !== 'boolean') {
            throw new TypeError('翻译请求字段 useCache 必须是布尔值');
        }
        base.useCache = candidate.useCache;
    }
    if (candidate.enableAIContext !== undefined) {
        if (typeof candidate.enableAIContext !== 'boolean') {
            throw new TypeError('翻译请求字段 enableAIContext 必须是布尔值');
        }
        base.enableAIContext = candidate.enableAIContext;
    }
    if (base.subtitleContext !== undefined && base.subtitleContext.length > SUBTITLE_CONTEXT_LIMIT) {
        throw new TypeError('翻译请求字段 subtitleContext 必须是不超过 1200 字符的字符串');
    }
    if (candidate.aiMultiSegment !== undefined) {
        if (typeof candidate.aiMultiSegment !== 'boolean') {
            throw new TypeError('翻译请求字段 aiMultiSegment 必须是布尔值');
        }
        base.aiMultiSegment = candidate.aiMultiSegment;
    }
    if (import.meta.env.BROWSER !== 'userscript' && candidate.documentBatch !== undefined) {
        if (typeof candidate.documentBatch !== 'boolean') {
            throw new TypeError('翻译请求字段 documentBatch 必须是布尔值');
        }
        if (candidate.documentBatch) base.documentBatch = true;
    }
    if (candidate.validateTranslationSlots !== undefined) {
        if (typeof candidate.validateTranslationSlots !== 'boolean') {
            throw new TypeError('翻译请求字段 validateTranslationSlots 必须是布尔值');
        }
        base.validateTranslationSlots = candidate.validateTranslationSlots;
    }
    if (candidate.validateInlineCodeTranslation !== undefined) {
        if (typeof candidate.validateInlineCodeTranslation !== 'boolean') {
            throw new TypeError('翻译请求字段 validateInlineCodeTranslation 必须是布尔值');
        }
        base.validateInlineCodeTranslation = candidate.validateInlineCodeTranslation;
    }
    if (base.validateInlineCodeTranslation === true && (
        typeof origin !== 'string' || !isValidInlineCodeSource(origin) || base.validateTranslationSlots === true ||
        base.aiMultiSegment === true || candidate.documentBatch === true || base.enableAIContext !== false ||
        Boolean(base.context) || Boolean(base.pageContext) || Boolean(base.discourseContext) || Boolean(base.subtitleContext) ||
        (candidate.glossaryContext !== undefined && candidate.glossaryContext !== 'page')
    )) throw new TypeError('行内代码翻译请求格式无效');
    if (candidate.markupMode !== undefined) {
        if (candidate.markupMode !== 'plain' && candidate.markupMode !== 'inline-markup') {
            throw new TypeError('翻译请求字段 markupMode 必须是 plain 或 inline-markup');
        }
        base.markupMode = candidate.markupMode;
    }
    if (candidate.priority !== undefined) {
        if (candidate.priority !== 'interactive' && candidate.priority !== 'batch') {
            throw new TypeError('翻译请求字段 priority 必须是 interactive 或 batch');
        }
        base.priority = candidate.priority;
    }
    if (candidate.enableNativeBatch !== undefined) {
        if (typeof candidate.enableNativeBatch !== 'boolean') {
            throw new TypeError('翻译请求字段 enableNativeBatch 必须是布尔值');
        }
        base.enableNativeBatch = candidate.enableNativeBatch;
    }
    if (candidate.thinkingOverride !== undefined) {
        if (!isModelThinkingPreference(candidate.thinkingOverride)) {
            throw new TypeError('翻译请求字段 thinkingOverride 必须是合法的 Thinking 偏好');
        }
        base.thinkingOverride = candidate.thinkingOverride;
    }
    if (candidate.allowSmartRouting !== undefined) {
        if (typeof candidate.allowSmartRouting !== 'boolean') {
            throw new TypeError('翻译请求字段 allowSmartRouting 必须是布尔值');
        }
        if (candidate.allowSmartRouting) base.allowSmartRouting = true;
    }
    if (base.pageContextId !== undefined && !PAGE_CONTEXT_ID_PATTERN.test(base.pageContextId)) {
        throw new TypeError('翻译请求 pageContextId 格式无效');
    }
    if (base.glossaryRevision !== undefined && !GLOSSARY_REVISION_PATTERN.test(base.glossaryRevision)) {
        throw new TypeError('翻译请求 glossaryRevision 格式无效');
    }
    if (candidate.glossaryContext !== undefined) {
        if (typeof candidate.glossaryContext !== 'string' || !GLOSSARY_CONTEXTS.has(candidate.glossaryContext)) {
            throw new TypeError('翻译请求 glossaryContext 无效');
        }
        base.glossaryContext = candidate.glossaryContext as TranslationRequestMessageBase['glossaryContext'];
    }
    if (candidate.glossaryIds === null) {
        base.glossaryIds = null;
    } else if (candidate.glossaryIds !== undefined) {
        if (!Array.isArray(candidate.glossaryIds) || candidate.glossaryIds.length > 100) {
            throw new TypeError('翻译请求 glossaryIds 必须是有限字符串数组或 null');
        }
        const rawIds = candidate.glossaryIds;
        const copiedIds = new Array<string>(rawIds.length);
        for (let i = 0; i < rawIds.length; i += 1) {
            const id = rawIds[i];
            if (typeof id !== 'string' || id.length > 128) {
                throw new TypeError('翻译请求 glossaryIds 必须是有限字符串数组或 null');
            }
            copiedIds[i] = id;
        }
        base.glossaryIds = Object.freeze(copiedIds);
    }
    if (candidate.requestTimeoutMs !== undefined) {
        if (typeof candidate.requestTimeoutMs !== 'number' || !Number.isFinite(candidate.requestTimeoutMs)) {
            throw new TypeError('翻译请求字段 requestTimeoutMs 必须是有限数字');
        }
        base.requestTimeoutMs = candidate.requestTimeoutMs;
    }
    if (candidate.maxRetries !== undefined) {
        if (typeof candidate.maxRetries !== 'number' || !Number.isInteger(candidate.maxRetries)
            || candidate.maxRetries < MIN_TRANSLATION_MAX_RETRIES || candidate.maxRetries > MAX_TRANSLATION_MAX_RETRIES) {
            throw new TypeError(`翻译请求字段 maxRetries 必须是 ${MIN_TRANSLATION_MAX_RETRIES} 到 ${MAX_TRANSLATION_MAX_RETRIES} 的整数`);
        }
        base.maxRetries = candidate.maxRetries;
    }
    return typeof origin === 'string' ? {...base, origin} : {...base, origin};
}

function hydratePageContextFromRegistry(
    message: TranslationRequestMessage,
    context: TranslationRequestContext,
    pageContextRegistry?: TranslationPageContextRegistry,
): void {
    if (!message.pageContextId) return;
    if (message.pageContext) {
        // 首次随单携带 pageContext + pageContextId 时顺带登记，省去额外注册往返。
        pageContextRegistry?.register(message.pageContextId, message.pageContext, context);
        return;
    }
    const resolved = pageContextRegistry?.resolve(message.pageContextId, context);
    if (resolved === undefined) {
        throw new TranslationRequestError({
            marker: TRANSLATION_ERROR_MARKER,
            message: '页面上下文尚未注册或已失效，请重新注册',
            kind: 'bad-request',
            retryable: true,
            code: TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE,
        });
    }
    message.pageContext = resolved;
}

function prepareParsedTranslationMessage(
    candidate: TranslationRequestCandidate,
    context: TranslationRequestContext | undefined,
    pageContextRegistry?: TranslationPageContextRegistry,
): TranslationRequestMessage {
    const message = parseTranslationRequest(candidate);
    hydratePageContextFromRegistry(message, context ?? {}, pageContextRegistry);
    const senderUrl = context?.sender?.url;
    const isDocument = typeof senderUrl === 'string'
        && /^(?:chrome|moz|safari-web)-extension:\/\/[^/]+\/document\.html(?:[?#]|$)/u.test(senderUrl);
    if (import.meta.env.BROWSER !== 'userscript' && message.documentBatch !== undefined
        && (!isDocument || !Array.isArray(message.origin) || message.glossaryContext !== 'document')) {
        delete message.documentBatch;
    }
    attachTranslationGlossaryContext(message, {
        ...translationPrivacyContext(context),
        pageUrl: typeof senderUrl === 'string' && /^https?:\/\//u.test(senderUrl) ? senderUrl : undefined,
        context: message.glossaryContext === 'document' && isDocument ? 'document'
            : message.glossaryContext === 'video' ? 'video' : 'page',
    });
    return message;
}

/**
 * 普通翻译消息是历史上的无 `type` 协议，因此只能作为 typed router 的最后一个 fallback。
 * 所有带 `type` 的未知消息必须保持未处理，不能误送到翻译 provider。
 */
export function createTranslationRequestFallback<TContext = undefined>(
    dependencies: TranslationRequestHandlerDependencies & {
        requestRegistry?: TranslationRequestRegistry;
        pageContextRegistry?: TranslationPageContextRegistry;
    },
): BackgroundFallbackHandler<TContext, TranslationRequestCandidate> {
    const requestRegistry = dependencies.requestRegistry ?? createTranslationRequestRegistry();
    return {
        canHandle: isTranslationRequestCandidate,
        async handle(candidate, context) {
            try {
                const requestContext = context as TranslationRequestContext | undefined;
                const message = prepareParsedTranslationMessage(candidate, requestContext, dependencies.pageContextRegistry);
                const clientRequestId = parseClientRequestId(candidate.clientRequestId, true);
                if (!clientRequestId) return await dependencies.translate(message);
                return await requestRegistry.run(
                    clientRequestId,
                    requestContext ?? {},
                    (signal, ownershipKey) => dependencies.translate(attachTranslationRequestControl(message, {
                        signal,
                        ownershipKey,
                    })),
                );
            } catch (error) {
                return dependencies.serializeError(error);
            }
        },
    };
}

export function createTranslationPageContextRegisterHandler<TContext extends TranslationRequestContext>(
    pageContextRegistry: TranslationPageContextRegistry,
): BackgroundMessageHandler<TContext, TranslationRegisterPageContextMessage, TranslationRegisterPageContextResponse> {
    return {
        type: TRANSLATION_REGISTER_PAGE_CONTEXT_MESSAGE,
        handle: (message, context) => ({
            success: true,
            pageContextId: pageContextRegistry.register(message.pageContextId, message.pageContext, context),
        }),
    };
}

export interface TranslationStreamPortLike {
    readonly sender?: TranslationRequestContext['sender'];
    postMessage(message: TranslationStreamPortEvent): void;
    onMessage: {addListener(listener: (message: unknown) => void): void};
    onDisconnect: {addListener(listener: () => void): void};
}

/** 持久标签流式翻译 Port 处理器：逐段推送 AI 多段 SSE 结果，断开时立即中止全部在途请求。 */
export function createTranslationStreamPortHandler(
    dependencies: TranslationRequestHandlerDependencies & {
        pageContextRegistry?: TranslationPageContextRegistry;
    },
): (port: TranslationStreamPortLike) => void {
    return (port) => {
        const activeControllers = new Map<string, AbortController>();
        let disconnected = false;
        const safePost = (event: TranslationStreamPortEvent) => {
            if (disconnected) return;
            try {
                port.postMessage(event);
            } catch {
                disconnected = true;
            }
        };
        const context: TranslationRequestContext = {sender: port.sender};
        const owner = requestOwnerKey(context);

        port.onDisconnect.addListener(() => {
            disconnected = true;
            for (const controller of activeControllers.values()) {
                controller.abort();
            }
            activeControllers.clear();
        });

        port.onMessage.addListener((raw) => {
            if (disconnected || !raw || typeof raw !== 'object') return;
            const msg = raw as Partial<TranslationStreamPortClientMessage>;
            if (msg.type === 'cancel') {
                if (typeof msg.requestId === 'string') {
                    activeControllers.get(msg.requestId)?.abort();
                }
                return;
            }
            if (msg.type !== 'translate' || typeof msg.requestId !== 'string' || !CLIENT_REQUEST_ID_PATTERN.test(msg.requestId)) {
                return;
            }
            const requestId = msg.requestId;
            if (activeControllers.has(requestId)) {
                safePost({type: 'error', requestId, error: dependencies.serializeError(new Error('翻译请求 clientRequestId 已在使用'))});
                return;
            }
            const controller = new AbortController();
            activeControllers.set(requestId, controller);
            void (async () => {
                try {
                    const candidate = msg.message;
                    if (!isTranslationRequestCandidate(candidate)) {
                        throw new TypeError('流式翻译请求消息格式无效');
                    }
                    const parsed = prepareParsedTranslationMessage(candidate, context, dependencies.pageContextRegistry);
                    const withControl = attachTranslationRequestControl(parsed, {
                        signal: controller.signal,
                        ownershipKey: `${owner.length}:${owner}:port:${requestId}`,
                    });
                    if (Array.isArray(parsed.origin)) {
                        Object.defineProperty(withControl, TRANSLATION_SEGMENT_OBSERVER, {
                            value: (index: number, text: string) => {
                                if (controller.signal.aborted) return;
                                safePost({type: 'segment', requestId, index, text});
                            },
                        });
                    } else {
                        Object.defineProperty(withControl, TRANSLATION_TOKEN_OBSERVER, {
                            value: (delta: string, reset?: boolean) => {
                                if (controller.signal.aborted) return;
                                safePost(reset
                                    ? {type: 'delta', requestId, delta, reset: true}
                                    : {type: 'delta', requestId, delta});
                            },
                        });
                    }
                    const result = await dependencies.translate(withControl);
                    safePost({type: 'done', requestId, result});
                } catch (error) {
                    safePost({type: 'error', requestId, error: dependencies.serializeError(error)});
                } finally {
                    activeControllers.delete(requestId);
                }
            })();
        });
    };
}

export function createTranslationCancelHandler<TContext extends TranslationRequestContext>(
    requestRegistry: TranslationRequestRegistry,
): BackgroundMessageHandler<TContext, TranslationCancelMessage, TranslationCancelResponse> {
    return {
        type: TRANSLATION_CANCEL_MESSAGE_TYPE,
        handle: (message, context) => requestRegistry.cancel(message.clientRequestId, context),
    };
}
