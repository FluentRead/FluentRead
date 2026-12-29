/**
 * @file src/platform/offscreen/client.ts
 *
 * 文件职责：统一管理扩展自有 DOM 的创建、复用与消息发送，为 OCR、内置翻译和音频等后台能力提供基础设施客户端。
 * 主要内容：为 requests.ts 的已知消息端口及其它能力提供同一底层传输，定义 runtime/document 依赖端口和 OffscreenClient，串行创建文档、以有上限指数退避等待接收端 ready 握手；通过单调递增的 documentEpoch 保护就绪状态，仅在无文档变更且 epoch 一致的 READY 握手确认后置位，已确认就绪且无在途准备时 send() 走快速路径直发消息，跳过重复的 getContexts 与 READY 探测；而在接收端丢失、准备失败、文档重建、变更或查询到空文档集合时立即失效就绪标记并递增 epoch，sendIfPresent 不提升就绪状态，接收端丢失或消息端口异常关闭时受控重建一次，恢复请求的取消信号贯穿排队和文档变更边界；ensureDocument() 仍执行权威探测；准备超时后继续持有未结束的原生创建或关闭操作，避免迟到文档与后续重建重叠。默认 chromeOffscreenClient 连接浏览器 API。
 * 模块边界：只封装文档生命周期与消息可靠性；默认连接 Chrome Offscreen，Firefox 注入文档容器与查询端口，不复制任务调度或业务逻辑。
 */

import {createAbortError as createNamedAbortError, isAbortError} from '@/src/shared/function/abort';
import {getErrorMessage as errorMessage} from '@/src/shared/function/guards';

export interface OffscreenMessage {
    readonly type: string;
    readonly target?: string;
}

export const OFFSCREEN_READY_MESSAGE_TYPE = 'FLUENT_READ_OFFSCREEN_READY' as const;
export const OFFSCREEN_BOOTSTRAPPED_MESSAGE_TYPE = 'OFFSCREEN_BOOTSTRAPPED' as const;
export const OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE = 'CANCEL_CHROME_TRANSLATE_OFFSCREEN' as const;
export const OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE = 'CANCEL_LOCAL_TRANSLATION_OFFSCREEN' as const;
export const OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE = 'CANCEL_LOCAL_TTS_OFFSCREEN' as const;
export const OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE = 'CANCEL_IMAGE_OPERATION_OFFSCREEN' as const;

export interface OffscreenRuntimeApi {
    readonly lastError?: {readonly message?: string};
    getContexts?(filter: {contextTypes: ['OFFSCREEN_DOCUMENT']}): Promise<unknown[]>;
    readonly onMessage?: {
        addListener(listener: (message: unknown) => void): void;
        removeListener(listener: (message: unknown) => void): void;
    };
    sendMessage(
        message: unknown,
        callback: (response: unknown) => void,
    ): void;
}

export interface OffscreenDocumentApi {
    createDocument(options: {
        url: string;
        reasons: string[];
        justification: string;
    }): Promise<void>;
    closeDocument?(): Promise<void>;
}

export interface OffscreenClientDependencies {
    readonly getRuntime: () => OffscreenRuntimeApi;
    readonly getOffscreen: () => OffscreenDocumentApi | undefined;
    /** 替代文档容器的查询端口；未提供时使用 Chrome runtime.getContexts。 */
    readonly getDocumentContexts?: () => Promise<unknown[]>;
    readonly documentUrl?: string;
    readonly readyRetryAttempts?: number;
    readonly readyRetryDelay?: () => Promise<void>;
    readonly preparationTimeoutMs?: number;
    readonly messageTimeoutMs?: number;
}

export interface OffscreenSendOptions {
    /** AbortSignal 只留在后台进程，绝不能进入 runtime message 的结构化克隆边界。 */
    readonly signal?: AbortSignal;
    /** 整次 prepare/rebuild/send 共用的相对预算，client 会在入口换算成绝对截止时间。 */
    readonly timeoutMs?: number;
    /** 请求取消或超时时尽力发送的纯数据清理消息。 */
    readonly cancelMessage?: OffscreenMessage & Readonly<Record<string, unknown>>;
}

export interface OffscreenClient {
    getDocumentEpoch(): number;
    hasDocument(): Promise<boolean>;
    ensureDocument(options?: Omit<OffscreenSendOptions, 'cancelMessage'>): Promise<void>;
    send<
        TResponse,
        TMessage extends OffscreenMessage = OffscreenMessage & Readonly<Record<string, unknown>>,
    >(message: TMessage, options?: OffscreenSendOptions): Promise<TResponse>;
    sendIfPresent<
        TResponse,
        TMessage extends OffscreenMessage = OffscreenMessage & Readonly<Record<string, unknown>>,
    >(
        message: TMessage,
        options?: Omit<OffscreenSendOptions, 'cancelMessage'>,
    ): Promise<TResponse | undefined>;
}

const DEFAULT_PREPARATION_TIMEOUT_MS = 10_000;
const DEFAULT_READY_RETRY_ATTEMPTS = 14;
const DEFAULT_READY_RETRY_BASE_MS = 10;
const DEFAULT_READY_RETRY_MAX_MS = 400;
// 大模型下载可以显式申请十分钟加三十秒收尾；默认准备及其他请求的较短预算保持独立。
const MAX_OFFSCREEN_TIMEOUT_MS = 630_000;

type RecoverableOffscreenError = Error & {unresponsiveExistingDocument?: true};

function isUnresponsiveExistingDocumentError(error: unknown): boolean {
    return error instanceof Error && (error as RecoverableOffscreenError).unresponsiveExistingDocument === true;
}

const PORT_CLOSED_ERROR_TEXT = 'message port closed before a response was received';
const PORT_CLOSED_PROBE_TIMEOUT_MS = 1_500;

function isPortClosedError(error: unknown): boolean {
    return errorMessage(error).includes(PORT_CLOSED_ERROR_TEXT);
}

function isMissingReceiverError(error: unknown): boolean {
    const message = errorMessage(error);
    return message.includes('Receiving end does not exist')
        || message.includes('Could not establish connection')
        || message.includes(PORT_CLOSED_ERROR_TEXT);
}

function normalizeTimeoutMs(value: number | undefined, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(MAX_OFFSCREEN_TIMEOUT_MS, Math.max(1, Math.floor(value)));
}

const createAbortError = (): Error => createNamedAbortError('Offscreen 请求已取消');

function throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw createAbortError();
}

/** 原生 Offscreen 与 Firefox 后台容器共享的生命周期和 callback 消息客户端。 */
export function createOffscreenClient(dependencies: OffscreenClientDependencies): OffscreenClient {
    type DocumentPreparationResult = {createdDocument: boolean};
    let preparingDocument: {
        forceRecreate: boolean;
        ownerSignal?: AbortSignal;
        promise: Promise<DocumentPreparationResult>;
    } | null = null;
    let documentMutation: Promise<void> | null = null;
    let documentReady = false;
    let documentEpoch = 0;
    const invalidateDocumentReady = (): void => {
        documentReady = false;
        documentEpoch += 1;
    };
    const readyRetryAttempts = Math.max(1, Math.floor(dependencies.readyRetryAttempts ?? DEFAULT_READY_RETRY_ATTEMPTS));
    const customReadyRetryDelay = dependencies.readyRetryDelay;
    const preparationTimeoutMs = normalizeTimeoutMs(
        dependencies.preparationTimeoutMs,
        DEFAULT_PREPARATION_TIMEOUT_MS,
    );
    const messageTimeoutMs = dependencies.messageTimeoutMs === undefined
        ? undefined
        : normalizeTimeoutMs(dependencies.messageTimeoutMs, MAX_OFFSCREEN_TIMEOUT_MS);

    const runWithinDeadline = <T>(
        operation: () => Promise<T>,
        deadlineAt: number | undefined,
        timeoutMessage: string,
        signal?: AbortSignal,
        onCancel?: () => void,
    ): Promise<T> => new Promise((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
            if (timer !== undefined) clearTimeout(timer);
            signal?.removeEventListener('abort', handleAbort);
        };
        const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            cleanup();
            callback();
        };
        const cancel = (error: Error) => finish(() => {
            onCancel?.();
            reject(error);
        });
        const handleAbort = () => cancel(createAbortError());

        if (signal?.aborted) {
            handleAbort();
            return;
        }
        if (deadlineAt !== undefined) {
            const remainingMs = deadlineAt - Date.now();
            if (remainingMs <= 0) {
                cancel(new Error(timeoutMessage));
                return;
            }
            timer = setTimeout(() => cancel(new Error(timeoutMessage)), remainingMs);
        }
        signal?.addEventListener('abort', handleAbort, {once: true});
        try {
            void operation().then(
                (value) => finish(() => resolve(value)),
                (error) => finish(() => reject(error)),
            );
        } catch (error) {
            finish(() => reject(error));
        }
    });

    const getExistingContexts = async (): Promise<unknown[]> => {
        if (dependencies.getDocumentContexts) return dependencies.getDocumentContexts();
        const getContexts = dependencies.getRuntime().getContexts;
        if (typeof getContexts !== 'function') {
            throw new Error('当前浏览器不支持查询 Offscreen 文档');
        }
        return getContexts.call(dependencies.getRuntime(), {contextTypes: ['OFFSCREEN_DOCUMENT']});
    };

    const hasDocumentWithoutDeadline = async (): Promise<boolean> => {
        const runtime = dependencies.getRuntime();
        if (!dependencies.getOffscreen()
            || (!dependencies.getDocumentContexts && typeof runtime.getContexts !== 'function')) return false;
        const contexts = await getExistingContexts();
        if (contexts.length === 0) invalidateDocumentReady();
        return contexts.length > 0;
    };

    const hasDocument = (): Promise<boolean> => runWithinDeadline(
        hasDocumentWithoutDeadline,
        Date.now() + preparationTimeoutMs,
        '查询 Offscreen 文档超时',
    );

    const dispatchMessage = <TResponse, TMessage extends OffscreenMessage>(
        message: TMessage,
    ): Promise<TResponse> => new Promise((resolve, reject) => {
        const runtime = dependencies.getRuntime();
        try {
            runtime.sendMessage({...message, target: 'offscreen'}, (response) => {
                const runtimeError = dependencies.getRuntime().lastError;
                if (runtimeError) {
                    const error = new Error(runtimeError.message || 'Offscreen 消息发送失败');
                    if (isMissingReceiverError(error)) invalidateDocumentReady();
                    reject(error);
                } else {
                    resolve(response as TResponse);
                }
            });
        } catch (error) {
            reject(error);
        }
    });

    const sendWithoutCreating = <TResponse, TMessage extends OffscreenMessage>(
        message: TMessage,
        deadlineAt: number | undefined,
        signal?: AbortSignal,
        onCancel?: () => void,
    ): Promise<TResponse> => runWithinDeadline(
        () => dispatchMessage<TResponse, TMessage>(message),
        deadlineAt,
        'Offscreen 消息响应超时',
        signal,
        onCancel,
    );

    const readyBackoffMs = (attempt: number): number => Math.min(
        DEFAULT_READY_RETRY_MAX_MS,
        DEFAULT_READY_RETRY_BASE_MS * (2 ** Math.min(attempt, 6)),
    );

    const waitForReadyBackoff = (attempt: number, deadlineAt: number, signal: AbortSignal): Promise<void> => {
        if (customReadyRetryDelay) {
            return runWithinDeadline(customReadyRetryDelay, deadlineAt, 'Offscreen 文档准备超时', signal);
        }
        const backoffMs = readyBackoffMs(attempt);
        let delayTimer: ReturnType<typeof setTimeout> | undefined;
        return runWithinDeadline(
            () => new Promise<void>((resolve) => {
                delayTimer = setTimeout(() => {
                    delayTimer = undefined;
                    resolve();
                }, backoffMs);
            }),
            deadlineAt,
            'Offscreen 文档准备超时',
            signal,
            () => {
                clearTimeout(delayTimer);
                delayTimer = undefined;
            },
        );
    };

    const createBootstrapWaiter = (): {
        readonly promise: Promise<void>;
        readonly isResolved: () => boolean;
        readonly cleanup: () => void;
    } | undefined => {
        const onMessage = dependencies.getRuntime().onMessage;
        if (typeof onMessage?.addListener !== 'function' || typeof onMessage?.removeListener !== 'function') {
            return undefined;
        }
        let resolved = false;
        let resolvePromise!: () => void;
        const promise = new Promise<void>((resolve) => { resolvePromise = resolve; });
        const listener = (message: unknown) => {
            if (message && typeof message === 'object'
                && (message as {type?: unknown}).type === OFFSCREEN_BOOTSTRAPPED_MESSAGE_TYPE) {
                resolved = true;
                cleanup();
                resolvePromise();
            }
        };
        let cleaned = false;
        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            try { onMessage.removeListener(listener); } catch { /* 清理失败不影响主流程。 */ }
        };
        onMessage.addListener(listener);
        return {promise, isResolved: () => resolved, cleanup};
    };

    const waitForReceiverPolling = async (signal: AbortSignal, deadlineAt: number, isBootstrapped: () => boolean): Promise<void> => {
        let lastError: unknown = new Error('Offscreen 文档尚未就绪');
        for (let attempt = 0; attempt < readyRetryAttempts; attempt += 1) {
            const epoch = documentEpoch;
            try {
                const response = await sendWithoutCreating<{
                    success?: boolean;
                    ready?: boolean;
                }, OffscreenMessage>({type: OFFSCREEN_READY_MESSAGE_TYPE}, deadlineAt, signal);
                if (response?.success === true && response.ready === true) {
                    if (documentEpoch === epoch) documentReady = true;
                    return;
                }
                lastError = new Error('Offscreen 文档未确认接收端就绪');
            } catch (error) {
                if (isBootstrapped()) return;
                if (!isMissingReceiverError(error)) throw error;
                lastError = error;
            }
            if (attempt + 1 < readyRetryAttempts) {
                if (!customReadyRetryDelay && isMissingReceiverError(lastError)
                    && Date.now() + readyBackoffMs(attempt) >= deadlineAt) {
                    throw lastError;
                }
                await waitForReadyBackoff(attempt, deadlineAt, signal);
            }
        }
        throw lastError;
    };

    const waitForReceiver = async (
        signal: AbortSignal,
        deadlineAt: number,
        bootstrapWaiter?: ReturnType<typeof createBootstrapWaiter>,
    ): Promise<void> => {
        if (!bootstrapWaiter) {
            await waitForReceiverPolling(signal, deadlineAt, () => false);
            return;
        }
        const epoch = documentEpoch;
        const pollController = new AbortController();
        const forwardAbort = () => pollController.abort();
        signal.addEventListener('abort', forwardAbort, {once: true});
        const onBootstrapped = bootstrapWaiter.promise.then(() => {
            if (documentEpoch === epoch) documentReady = true;
            pollController.abort();
        });
        const polling = waitForReceiverPolling(pollController.signal, deadlineAt, bootstrapWaiter.isResolved);
        // 吞掉另一路被主动取消时产生的拒绝，防止 unhandled rejection。
        void polling.catch(() => undefined);
        try {
            await Promise.race([onBootstrapped, polling]);
        } finally {
            signal.removeEventListener('abort', forwardAbort);
            pollController.abort();
            bootstrapWaiter.cleanup();
        }
    };

    const mutateDocument = (operation: () => Promise<void>): Promise<void> => {
        invalidateDocumentReady();
        const pending = operation().finally(() => {
            // 准备队列等待实际文档操作结束后才准入下一次变更。
            documentMutation = null;
        });
        documentMutation = pending;
        return pending;
    };

    const prepareDocument = async (
        forceRecreate: boolean,
        signal: AbortSignal,
        deadlineAt: number,
        state: {checkingExistingReceiver: boolean},
    ): Promise<DocumentPreparationResult> => {
        const offscreen = dependencies.getOffscreen();
        if (!offscreen || typeof offscreen.createDocument !== 'function') {
            throw new Error('当前浏览器不支持扩展 Offscreen 文档');
        }

        if (documentMutation) {
            try {
                await documentMutation;
            } catch {
                // 上一轮已按自身预算报告失败；重新查询实际文档，再决定是否重试。
            }
            throwIfAborted(signal);
        }

        const contexts = await getExistingContexts();
        throwIfAborted(signal);
        if (forceRecreate && contexts.length > 0) {
            if (typeof offscreen.closeDocument !== 'function') {
                throw new Error('当前浏览器无法重建失去接收端的 Offscreen 文档');
            }
            await mutateDocument(() => offscreen.closeDocument!());
            throwIfAborted(signal);
        }
        const createdDocument = forceRecreate || contexts.length === 0;
        let bootstrapWaiter: ReturnType<typeof createBootstrapWaiter>;
        try {
            if (createdDocument) {
                bootstrapWaiter = createBootstrapWaiter();
                await mutateDocument(() => offscreen.createDocument({
                    url: dependencies.documentUrl || 'offscreen.html',
                    reasons: ['DOM_SCRAPING', 'AUDIO_PLAYBACK', 'WORKERS'],
                    justification: 'FluentRead needs an extension-owned DOM for Translation API, OCR, local video transcription workers, and CSP-independent TTS playback',
                }));
                throwIfAborted(signal);
            }
            if (!createdDocument) state.checkingExistingReceiver = true;
            await waitForReceiver(signal, deadlineAt, bootstrapWaiter);
        } finally {
            bootstrapWaiter?.cleanup();
        }
        state.checkingExistingReceiver = false;
        return {createdDocument};
    };

    const runDocumentPreparation = async (
        forceRecreate: boolean,
        rebuildSignal?: AbortSignal,
    ): Promise<DocumentPreparationResult> => {
        if (forceRecreate) invalidateDocumentReady();
        const currentPreparation = preparingDocument;
        if (currentPreparation) {
            // 强制重建可以同时满足普通探测，但业务消息丢失接收端后，普通探测绝不能
            // 消耗其重建请求。
            if (!forceRecreate || currentPreparation.forceRecreate) {
                try {
                    return await currentPreparation.promise;
                } catch (error) {
                    // 强制恢复的所有者取消后，存活的共享调用方重新查询实际文档。
                    // 只接管已确认的所有者取消；真实准备错误仍按原路径报告。
                    if (!isAbortError(error) || !currentPreparation.ownerSignal?.aborted
                        || rebuildSignal?.aborted) throw error;
                    return runDocumentPreparation(forceRecreate, rebuildSignal);
                }
            }
            try {
                const result = await currentPreparation.promise;
                // 如果普通准备流程已经创建并确认新 document，就已完成排队的重建。
                // 再次关闭它可能中断由同一次准备流程释放的调用方。
                if (result.createdDocument) return result;
            } catch {
                // 下方的强制重建会取代已失败的普通就绪探测。
            }
            if (rebuildSignal?.aborted) throw createAbortError();
            return runDocumentPreparation(true, rebuildSignal);
        }

        const controller = new AbortController();
        // 初始准备是共享资源；强制重建属于触发恢复的请求。取消恢复必须穿过
        // 排队、getContexts、closeDocument 和 createDocument 的每个 await 边界。
        // 文档准备是共享资源，不能继承首个调用方可能只剩数毫秒的业务预算。
        const deadlineAt = Date.now() + preparationTimeoutMs;
        const state = {checkingExistingReceiver: false};
        const promise = runWithinDeadline(
            () => prepareDocument(forceRecreate, controller.signal, deadlineAt, state),
            deadlineAt,
            'Offscreen 文档准备超时',
            rebuildSignal,
            () => controller.abort(),
        ).catch((error) => {
            documentReady = false;
            const offscreen = dependencies.getOffscreen();
            if (state.checkingExistingReceiver && !forceRecreate
                && typeof offscreen?.closeDocument === 'function'
                && error instanceof Error && !isAbortError(error) && !isMissingReceiverError(error)
                && new Set(['Offscreen 消息响应超时', 'Offscreen 文档准备超时', 'Offscreen 文档未确认接收端就绪']).has(error.message)) {
                (error as RecoverableOffscreenError).unresponsiveExistingDocument = true;
            }
            throw error;
        }).finally(() => {
            // 在途准备只能被复用或等待；只有本次 finally 可以释放槽位。
            preparingDocument = null;
        });
        preparingDocument = {forceRecreate, ownerSignal: rebuildSignal, promise};
        return promise;
    };

    const rebuildDocument = async (signal?: AbortSignal): Promise<void> => {
        await runDocumentPreparation(true, signal);
    };

    const ensureDocumentWithin = async (
        deadlineAt: number,
        signal?: AbortSignal,
        onCancel?: () => void,
    ): Promise<void> => {
        try {
            await runWithinDeadline(
                () => runDocumentPreparation(false),
                deadlineAt,
                'Offscreen 文档准备超时',
                signal,
                onCancel,
            );
        } catch (error) {
            if (isAbortError(error)) throw error;
            if (!isMissingReceiverError(error) && !isUnresponsiveExistingDocumentError(error)) {
                throw new Error(`无法创建 Offscreen 文档：${errorMessage(error)}`);
            }
            try {
                await runWithinDeadline(
                    () => rebuildDocument(signal),
                    deadlineAt,
                    'Offscreen 文档准备超时',
                    signal,
                    onCancel,
                );
            } catch (rebuildError) {
                if (isAbortError(rebuildError)) throw rebuildError;
                throw new Error(`无法创建 Offscreen 文档：${errorMessage(rebuildError)}`);
            }
        }
    };

    const ensureDocument = (options: Omit<OffscreenSendOptions, 'cancelMessage'> = {}): Promise<void> => {
        const timeoutMs = normalizeTimeoutMs(options.timeoutMs, preparationTimeoutMs);
        return ensureDocumentWithin(Date.now() + timeoutMs, options.signal);
    };

    const sendCancellation = (message: OffscreenMessage | undefined): void => {
        if (!message) return;
        try {
            dependencies.getRuntime().sendMessage({...message, target: 'offscreen'}, () => {
                // 读取 lastError 可避免 Chrome 为“取消时文档已消失”输出未处理告警。
                void dependencies.getRuntime().lastError;
            });
        } catch {
            // 取消消息是尽力而为；调用方仍必须按本地 AbortSignal 立即结束等待。
        }
    };

    return {
        getDocumentEpoch: () => documentEpoch,
        hasDocument,
        ensureDocument,
        async send<TResponse, TMessage extends OffscreenMessage>(
            message: TMessage,
            options: OffscreenSendOptions = {},
        ): Promise<TResponse> {
            const timeoutMs = options.timeoutMs === undefined
                ? messageTimeoutMs
                : normalizeTimeoutMs(options.timeoutMs, MAX_OFFSCREEN_TIMEOUT_MS);
            const deadlineAt = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
            const maxPreparationBudgetMs = preparationTimeoutMs * 2;
            const preparationDeadlineAt = deadlineAt === undefined
                ? Date.now() + maxPreparationBudgetMs
                : Math.min(deadlineAt, Date.now() + maxPreparationBudgetMs);
            const cancel = () => sendCancellation(options.cancelMessage);
            if (!documentReady || preparingDocument) {
                await ensureDocumentWithin(preparationDeadlineAt, options.signal, cancel);
            }
            try {
                return await sendWithoutCreating<TResponse, TMessage>(message, deadlineAt, options.signal, cancel);
            } catch (error) {
                if (options.signal?.aborted || isAbortError(error)) throw error;
                if (!isMissingReceiverError(error)) throw error;
                if (isPortClosedError(error)) {
                    const probeEpoch = documentEpoch;
                    const probeBudgetEnd = Date.now() + PORT_CLOSED_PROBE_TIMEOUT_MS;
                    const probeDeadlineAt = deadlineAt === undefined
                        ? probeBudgetEnd
                        : Math.min(deadlineAt, probeBudgetEnd);
                    let alive = false;
                    try {
                        const probe = await sendWithoutCreating<{
                            success?: boolean;
                            ready?: boolean;
                        }, OffscreenMessage>({type: OFFSCREEN_READY_MESSAGE_TYPE}, probeDeadlineAt, options.signal);
                        alive = probe?.success === true && probe.ready === true;
                    } catch (probeError) {
                        if (options.signal?.aborted || isAbortError(probeError)) throw probeError;
                    }
                    if (alive) {
                        if (documentEpoch === probeEpoch) documentReady = true;
                        throw error;
                    }
                }
                invalidateDocumentReady();
                const rebuildDeadlineAt = deadlineAt ?? Date.now() + preparationTimeoutMs;
                await runWithinDeadline(
                    () => rebuildDocument(options.signal),
                    rebuildDeadlineAt,
                    'Offscreen 文档准备超时',
                    options.signal,
                    cancel,
                );
                return sendWithoutCreating<TResponse, TMessage>(message, deadlineAt, options.signal, cancel);
            }
        },
        async sendIfPresent<TResponse, TMessage extends OffscreenMessage>(
            message: TMessage,
            options: Omit<OffscreenSendOptions, 'cancelMessage'> = {},
        ): Promise<TResponse | undefined> {
            const timeoutMs = options.timeoutMs === undefined
                ? messageTimeoutMs
                : normalizeTimeoutMs(options.timeoutMs, MAX_OFFSCREEN_TIMEOUT_MS);
            const deadlineAt = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
            const lookupDeadlineAt = deadlineAt ?? Date.now() + preparationTimeoutMs;
            const present = await runWithinDeadline(
                hasDocumentWithoutDeadline,
                lookupDeadlineAt,
                '查询 Offscreen 文档超时',
                options.signal,
            );
            if (!present) return undefined;
            return sendWithoutCreating<TResponse, TMessage>(message, deadlineAt, options.signal);
        },
    };
}

export const chromeOffscreenClient = /* @__PURE__ */ createOffscreenClient({
    getRuntime: () => chrome.runtime as OffscreenRuntimeApi,
    getOffscreen: () => chrome.offscreen as unknown as OffscreenDocumentApi | undefined,
});
