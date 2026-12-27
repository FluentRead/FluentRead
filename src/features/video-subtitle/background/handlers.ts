/**
 * @file src/features/video-subtitle/background/handlers.ts
 * 文件职责：承载视频字幕本地 Whisper 的后台所有权、代际取消和 Offscreen 调度。
 * 主要内容：按共享消息 DTO 校验外部输入与离屏回复，校验 tab/stream/generation 与预下载来源偏好，串行转发识别、预热与取消请求，在等待旧代取消时忽略离屏文档已消失的接收端错误以免阻塞新代启动，并在向 Offscreen 派发前及响应返回后复验当前所有者，阻止已取消或被接管的旧代工作重新启动；用真实缓存键核对模型下载登记后的可用状态。
 * 模块边界：只编排视频字幕与平台 Offscreen client，不实现 Whisper 推理，也不关闭共享 Offscreen 文档。
 */
import {parseMessage} from '@/src/core/messaging/validation';
import {isVideoBackgroundInput, NATIVE_QWEN_ASR_MODEL, type VideoBackgroundInput} from '@/src/core/messaging/video';
import type {VideoTranscriptionProvider} from '@/src/core/config/model';
import {transcribeNativeQwenPcm16} from './nativeTranscription';
import {sendOffscreenRequest, sendOffscreenRequestIfPresent} from '@/src/platform/offscreen/requests';
import type {OffscreenClient} from '@/src/platform/offscreen/client';
import {VIDEO_LOCAL_TRANSCRIPTION_MODELS, VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY, VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE, getVideoLocalTranscriptionRequestTimeoutMs, normalizeVideoLocalTranscriptionModels, normalizeVideoLocalTranscriptionModel} from '@/src/features/video-subtitle/transcription';
import {VideoAiCanceledGenerationRegistry} from '@/src/features/video-subtitle/content/video-ai/generationRegistry';
import {readCachedVideoAiModelState} from '@/src/features/video-subtitle/offscreen/modelCache';
import {cancelUnreadResponseBody} from '@/src/platform/http/runtime';
import {canUseBilibiliAudioReferrer, isEligibleBilibiliAudioUrl, withBilibiliAudioReferrer, withBilibiliAudioReferrerLease} from './bilibiliReferrer';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';

type Owner = {tabId: number; streamId: string; generation: number};
type ActiveOwner = Owner & {provider: VideoTranscriptionProvider; nativeBaseUrl: string; model: string; sourceLanguage: string; controller: AbortController};
type Context = {sender?: {id?: string; url?: string; frameId?: number; tab?: {id?: number}}};
type Store = {get(key: string): Promise<Record<string, unknown>>; set(value: Record<string, unknown>): Promise<void>};
let releaseOwnerForTab: ((tabId: number) => void) | undefined;

export interface VideoSubtitleBackgroundDependencies {
    readonly offscreen: OffscreenClient;
    readonly storage: Store;
    readonly runtimeId?: string;
    readonly offscreenUrl?: string;
    readonly sendTabMessage?: (tabId: number, message: unknown, options?: {frameId?: number}) => Promise<unknown>;
    readonly closeWhenIdle?: () => Promise<void>;
    readonly readNativeSettings?: () => {enabled: boolean; provider: VideoTranscriptionProvider; baseUrl: string; sourceLanguage: string};
    readonly nativeTranscribe?: typeof transcribeNativeQwenPcm16;
    readonly bilibiliReferrer?: typeof withBilibiliAudioReferrer;
    readonly hasBilibiliReferrerSupport?: () => boolean;
    readonly fetch?: typeof fetch;
}

function tabId(context: Context): number { return typeof context.sender?.tab?.id === 'number' ? context.sender.tab.id : -1; }
function validGeneration(value: number | undefined): number { return value === undefined ? 0 : Math.max(0, Math.floor(value)); }
function stream(value: string | undefined): string { return value === undefined ? '' : value.trim(); }
function key(owner: Owner): string { return `${owner.tabId}:${owner.streamId}:${owner.generation}`; }
function workerStream(owner: Owner): string { return `tab:${owner.tabId}:${owner.streamId}:generation:${owner.generation}`; }
function ownerFrom(message: {streamId?: string; generation?: number}, context: Context): Owner {
    const result = {tabId: tabId(context), streamId: stream(message.streamId), generation: validGeneration(message.generation)};
    if (!result.streamId || result.generation <= 0) throw new Error('本地视频 AI 字幕缺少流标识');
    return result;
}

function isMissingOffscreenReceiverError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('Receiving end does not exist')
        || message.includes('Could not establish connection')
        || message.includes('message port closed before a response was received');
}

const MODEL_STATE_READ_TIMEOUT_MS = 10_000;
export const MAX_NATIVE_CONCURRENCY = 3;

interface NativeWorkEntry {
    readonly owner: ActiveOwner;
    readonly work: Promise<unknown>;
}

interface NativeWaiter {
    readonly owner: ActiveOwner;
    readonly start: () => void;
    readonly cancel: () => void;
}

function parseVideoBackgroundMessage(value: unknown): VideoBackgroundInput {
    return parseMessage(value, isVideoBackgroundInput, '本地视频 AI');
}

export function createVideoSubtitleBackgroundHandlers(dependencies: VideoSubtitleBackgroundDependencies): readonly BackgroundMessageHandler<Context>[] {
    const offscreen = dependencies.offscreen;
    const cancelled = new VideoAiCanceledGenerationRegistry();
    let owner: ActiveOwner | null = null;
    const nativeActive = new Set<NativeWorkEntry>();
    const nativeWaiters: NativeWaiter[] = [];
    let activeModelRequests = 0;
    let removingModel = false;
    const cancelNativeWaiters = (target: ActiveOwner): void => {
        for (let index = nativeWaiters.length - 1; index >= 0; index -= 1) {
            if (nativeWaiters[index]!.owner === target) {
                const [waiter] = nativeWaiters.splice(index, 1);
                waiter!.cancel();
            }
        }
    };
    const drainNativeActiveForOwner = async (target: ActiveOwner): Promise<void> => {
        const pending = [...nativeActive].filter(entry => entry.owner === target).map(entry => entry.work);
        if (pending.length > 0) await Promise.allSettled(pending);
    };
    const canStartNativeFor = (target: ActiveOwner): boolean => (
        nativeActive.size < MAX_NATIVE_CONCURRENCY
        && [...nativeActive].every(entry => entry.owner === target)
    );
    const pumpNativeWaiters = (): void => {
        while (nativeWaiters.length > 0 && canStartNativeFor(nativeWaiters[0]!.owner)) {
            nativeWaiters.shift()!.start();
        }
    };
    const enqueueNativeTask = <T>(requestOwner: ActiveOwner, task: () => Promise<T>): Promise<T> => (
        new Promise<T>((resolve, reject) => {
            const start = () => {
                let entry!: NativeWorkEntry;
                const work = Promise.resolve().then(task).catch((error) => {
                    // Cancel sibling waiters before finally pumps the queue.
                    cancelled.mark(requestOwner);
                    requestOwner.controller.abort();
                    cancelNativeWaiters(requestOwner);
                    if (owner === requestOwner) owner = null;
                    throw error;
                }).finally(() => {
                    nativeActive.delete(entry);
                    pumpNativeWaiters();
                });
                entry = {owner: requestOwner, work};
                nativeActive.add(entry);
                work.then(resolve, reject);
            };
            if (canStartNativeFor(requestOwner)) {
                start();
                return;
            }
            nativeWaiters.push({
                owner: requestOwner,
                start,
                cancel: () => reject(new Error('本地视频 AI 字幕 generation 已取消')),
            });
        })
    );
    releaseOwnerForTab = (tab: number) => {
        if (owner?.tabId !== tab) return;
        const previous = owner;
        owner = null;
        void cancelOwner(previous).catch(() => undefined);
    };
    const readStore = dependencies.storage;
    let stateWriteQueue: Promise<void> = Promise.resolve();
    let stateWriteDepth = 0;
    const mutateDownloadedModels = async (
        update: (current: ReturnType<typeof normalizeVideoLocalTranscriptionModels>) => ReturnType<typeof normalizeVideoLocalTranscriptionModels>,
    ): Promise<ReturnType<typeof normalizeVideoLocalTranscriptionModels>> => {
        let models: ReturnType<typeof normalizeVideoLocalTranscriptionModels> = [];
        stateWriteDepth += 1;
        const write = stateWriteQueue.then(async () => {
            try {
                const stored = await readStore.get(VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY);
                models = update(normalizeVideoLocalTranscriptionModels(stored[VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY]));
                await readStore.set({[VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY]: models});
            } finally {
                stateWriteDepth -= 1;
            }
        });
        stateWriteQueue = write.then(() => undefined, () => undefined);
        await write;
        return models;
    };
    const rememberDownloadedModel = (model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>) =>
        mutateDownloadedModels(current => normalizeVideoLocalTranscriptionModels([...current, model]));
    const forgetDownloadedModel = (model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>) =>
        mutateDownloadedModels(current => current.filter(item => item !== model));

    const assertOwner = (next: Owner) => {
        if (cancelled.has(next)) throw new Error('本地视频 AI 字幕 generation 已取消');
        if (owner && (owner.tabId !== next.tabId || owner.streamId !== next.streamId)) throw new Error('另一个标签页正在使用本地 AI 字幕，请先停止后再试');
        if (owner && owner.generation !== next.generation) return owner;
        return null;
    };
    const cancelOwner = async (next: ActiveOwner) => {
        cancelled.mark(next);
        next.controller.abort();
        if (next.provider === 'native-qwen') {
            cancelNativeWaiters(next);
            await drainNativeActiveForOwner(next);
            return;
        }
        try {
            await sendOffscreenRequestIfPresent(offscreen, {type: 'VIDEO_AI_CANCEL', streamId: workerStream(next)}, {timeoutMs: 5_000});
        } catch (error) {
            if (!isMissingOffscreenReceiverError(error)) throw error;
        }
    };
    const claimOwner = (next: Owner, message: VideoBackgroundInput): ActiveOwner => {
        const provider = message.provider || 'browser';
        const nativeBaseUrl = provider === 'native-qwen' ? (message.nativeBaseUrl || '').trim() : '';
        const model = provider === 'native-qwen' ? NATIVE_QWEN_ASR_MODEL : normalizeVideoLocalTranscriptionModel(message.model);
        const sourceLanguage = message.sourceLanguage?.trim() || 'auto';
        if (provider === 'native-qwen' && message.model !== NATIVE_QWEN_ASR_MODEL) throw new Error('原生转写模型与请求不一致');
        if (owner && key(owner) === key(next)) {
            if (owner.provider !== provider || owner.nativeBaseUrl !== nativeBaseUrl
                || (provider === 'native-qwen' && (owner.model !== model || owner.sourceLanguage !== sourceLanguage))) {
                throw new Error('识别配置已改变，请重新请求 AI 字幕');
            }
            return owner;
        }
        return {...next, provider, nativeBaseUrl, model, sourceLanguage, controller: new AbortController()};
    };
    const assertNativeSettings = (target: ActiveOwner): void => {
        const settings = dependencies.readNativeSettings?.();
        if (!settings?.enabled || settings.provider !== 'native-qwen'
            || settings.baseUrl !== target.nativeBaseUrl || settings.sourceLanguage !== target.sourceLanguage) {
            throw new Error('本机转写选择、地址或语言已改变，请重新请求 AI 字幕');
        }
    };
    const assertCurrentOwner = (requestOwner: Owner): void => {
        if (cancelled.has(requestOwner) || owner !== requestOwner) throw new Error('本地视频 AI 字幕 generation 已取消');
    };
    const transcribe: BackgroundMessageHandler<Context> = {
        type: 'fluentReadTranscribeLocalVideoAudio',
        async handle(input: unknown, context) {
            const message = parseVideoBackgroundMessage(input);
            const next = ownerFrom(message, context);
            const previous = assertOwner(next);
            const requestOwner = claimOwner(next, message);
            owner = requestOwner;
            try {
                if (previous) await cancelOwner(previous);
                assertCurrentOwner(requestOwner);
                if (requestOwner.provider === 'native-qwen') {
                    assertNativeSettings(requestOwner);
                    if (!message.audioPcm16Base64) throw new Error('原生转写需要 PCM16 音频');
                    return await enqueueNativeTask(requestOwner, async () => {
                        assertCurrentOwner(requestOwner);
                        assertNativeSettings(requestOwner);
                        const result = await (dependencies.nativeTranscribe || transcribeNativeQwenPcm16)(message.audioPcm16Base64!, {
                            baseUrl: requestOwner.nativeBaseUrl, signal: requestOwner.controller.signal,
                            sourceLanguage: requestOwner.sourceLanguage.toLowerCase().replaceAll('_', '-').split('-')[0],
                        });
                        assertCurrentOwner(requestOwner);
                        assertNativeSettings(requestOwner);
                        const timingSource = result.segments?.length ? 'model' : 'audio-window';
                        return {...result, success: true, provider: 'native-qwen', timingSource};
                    });
                }
                const response = await sendOffscreenRequest(offscreen, {type: 'VIDEO_AI_TRANSCRIBE', streamId: workerStream(next), model: normalizeVideoLocalTranscriptionModel(message.model), sourceLanguage: message.sourceLanguage, audioPcm16Base64: message.audioPcm16Base64, audioBase64: message.audioBase64}, {signal: requestOwner.controller.signal, timeoutMs: getVideoLocalTranscriptionRequestTimeoutMs(message.model), cancelMessage: {type: 'VIDEO_AI_CANCEL', streamId: workerStream(next)}});
                assertCurrentOwner(requestOwner);
                return response;
            } catch (error) {
                cancelled.mark(requestOwner);
                requestOwner.controller.abort();
                if (requestOwner.provider === 'native-qwen') cancelNativeWaiters(requestOwner);
                if (owner === requestOwner) owner = null;
                throw error;
            }
        },
    };
    const prepare: BackgroundMessageHandler<Context> = {
        type: 'fluentReadPrepareLocalVideoModel',
        async handle(input: unknown, context) {
            const message = parseVideoBackgroundMessage(input);
            const keepWarm = message.keepWarm === true;
            if (!keepWarm) {
                if (message.provider === 'native-qwen') throw new Error('原生模型由本机服务管理，不通过浏览器下载');
                const model = normalizeVideoLocalTranscriptionModel(message.model);
                const preference = message.preference === 'official' || message.preference === 'mirror' ? message.preference : 'auto';
                // 下载器总预算十分钟；RPC 留出关闭流和返回错误的余量，避免任务先丢失回包。
                const response = await sendOffscreenRequest(offscreen, {type: 'VIDEO_AI_PREPARE', model, keepWarm: false, preference}, {timeoutMs: 630_000});
                if (response?.success !== true) return response;
                const models = await rememberDownloadedModel(model);
                return {...response, model, models};
            }
            const next = ownerFrom(message, context);
            const previous = assertOwner(next);
            const requestOwner = claimOwner(next, message);
            owner = requestOwner;
            try {
                if (previous) await cancelOwner(previous);
                assertCurrentOwner(requestOwner);
                if (requestOwner.provider === 'native-qwen') {
                    assertNativeSettings(requestOwner);
                    return {success: true, model: NATIVE_QWEN_ASR_MODEL, provider: 'native-qwen', preparation: 'client-only'};
                }
                const model = normalizeVideoLocalTranscriptionModel(message.model);
                const canonicalStreamId = workerStream(next);
                const response = await sendOffscreenRequest(offscreen, {type: 'VIDEO_AI_PREPARE', streamId: canonicalStreamId, model, keepWarm: true}, {signal: requestOwner.controller.signal, timeoutMs: model === 'small' ? 600_000 : 120_000, cancelMessage: {type: 'VIDEO_AI_CANCEL', streamId: canonicalStreamId}});
                if (response?.success !== true) {
                    cancelled.mark(requestOwner);
                    requestOwner.controller.abort();
                    if (owner === requestOwner) owner = null;
                    return response;
                }
                assertCurrentOwner(requestOwner);
                const models = await rememberDownloadedModel(model);
                assertCurrentOwner(requestOwner);
                return {...response, model, models, workerStreamId: canonicalStreamId};
            } catch (error) {
                // Retire shared work before dropping the handle needed to cancel it.
                cancelled.mark(requestOwner);
                requestOwner.controller.abort();
                if (owner === requestOwner) owner = null;
                throw error;
            }
        },
    };
    const cancel: BackgroundMessageHandler<Context> = {
        type: 'fluentReadCancelLocalVideoTranscription',
        async handle(input: unknown, context) {
            const message = parseVideoBackgroundMessage(input);
            const next = ownerFrom(message, context);
            cancelled.mark(next);
            if (!owner || key(owner) !== key(next)) return {success: true, stale: true};
            const target = owner;
            owner = null;
            if (target.provider === 'native-qwen') {
                if (message.reason !== 'complete') target.controller.abort();
                cancelNativeWaiters(target);
                await drainNativeActiveForOwner(target);
                return message.reason === 'complete' ? {success: true, completed: true} : {success: true};
            }
            if (message.reason === 'complete') {
                await sendOffscreenRequestIfPresent(offscreen, {type: 'VIDEO_AI_CANCEL', streamId: workerStream(next), reason: 'complete'}, {timeoutMs: 5_000});
                return {success: true, completed: true};
            }
            target.controller.abort();
            await sendOffscreenRequestIfPresent(offscreen, {type: 'VIDEO_AI_CANCEL', streamId: workerStream(next)}, {timeoutMs: 5_000});
            await dependencies.closeWhenIdle?.();
            return {success: true};
        },
    };
    const modelState: BackgroundMessageHandler<Context> = {
        type: VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE,
        handle() {
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('无法读取模型缓存（读取超时），请重试')), MODEL_STATE_READ_TIMEOUT_MS);
                const finish = (callback: () => void) => {
                    clearTimeout(timer);
                    callback();
                };
                void (async () => {
                    if (stateWriteDepth > 0) await stateWriteQueue;
                    const stored = await readStore.get(VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY);
                    const state = await readCachedVideoAiModelState(stored[VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY]);
                    const models = state.models;
                    finish(() => resolve({
                        success: true,
                        models,
                        localModels: state.localModels,
                        sharedModels: state.sharedModels,
                        available: Object.fromEntries(VIDEO_LOCAL_TRANSCRIPTION_MODELS.map(({value}) => [value, models.includes(value)])),
                    }));
                })().catch(error => finish(() => reject(error)));
            });
        },
    };
    const activeDownloads: BackgroundMessageHandler<Context> = {
        type: 'fluentReadGetActiveLocalVideoModelDownloads',
        async handle() {
            try {
                const response = await offscreen.sendIfPresent<{
                    success?: boolean;
                    downloads?: Array<{model?: unknown; progress?: unknown}>;
                }>({type: 'VIDEO_AI_ACTIVE_DOWNLOADS'}, {timeoutMs: 3_000});
                if (!response?.success || !Array.isArray(response.downloads)) {
                    return {success: true, downloads: []};
                }
                return {success: true, downloads: response.downloads};
            } catch (error) {
                if (isMissingOffscreenReceiverError(error)) return {success: true, downloads: []};
                throw error;
            }
        },
    };
    const cancelPrepare: BackgroundMessageHandler<Context> = {
        type: 'fluentReadCancelLocalVideoModelPrepare',
        async handle(input: unknown) {
            const message = parseVideoBackgroundMessage(input);
            const model = message.model === undefined ? undefined : normalizeVideoLocalTranscriptionModel(message.model);
            try {
                const response = await offscreen.sendIfPresent<{success?: boolean; cancelled?: boolean}>(
                    {type: 'VIDEO_AI_CANCEL_PREPARE', ...(model ? {model} : {})},
                    {timeoutMs: 5_000},
                );
                return {success: true, cancelled: Boolean(response?.cancelled)};
            } catch (error) {
                if (isMissingOffscreenReceiverError(error)) return {success: true, cancelled: false};
                throw error;
            }
        },
    };
    const removeModel: BackgroundMessageHandler<Context> = {
        type: 'fluentReadRemoveLocalVideoModel',
        async handle(input: unknown) {
            const message = parseVideoBackgroundMessage(input);
            if (!VIDEO_LOCAL_TRANSCRIPTION_MODELS.some(item => item.value === message.model)) throw new Error('无效的本地字幕模型');
            if (owner || activeModelRequests || removingModel) throw new Error('模型正在使用或下载，请结束后再清除');
            removingModel = true;
            const model = normalizeVideoLocalTranscriptionModel(message.model);
            try {
                // 只把轻量存储写入放进 stateWriteQueue，避免长时间 Offscreen 清理阻塞模型状态读取。
                await stateWriteQueue;
                const response = await sendOffscreenRequest(offscreen, {type: 'VIDEO_AI_REMOVE_MODEL', model}, {timeoutMs: 30_000});
                if (!response?.success) throw new Error(response?.error || '模型清除失败');
                const models = await forgetDownloadedModel(model);
                return {success: true, models};
            } finally { removingModel = false; }
        },
    };
    const moveModelToShared: BackgroundMessageHandler<Context> = {
        type: 'fluentReadMoveLocalVideoModelToShared',
        async handle(input: unknown) {
            const message = parseVideoBackgroundMessage(input);
            if (!VIDEO_LOCAL_TRANSCRIPTION_MODELS.some(item => item.value === message.model)) throw new Error('无效的本地字幕模型');
            if (owner || activeModelRequests || removingModel) throw new Error('模型正在使用或下载，请结束后再迁移');
            removingModel = true;
            const model = normalizeVideoLocalTranscriptionModel(message.model);
            try {
                // 迁移可达数分钟，不得占用 stateWriteQueue 阻断设置页和 X 播放器的模型状态读取。
                await stateWriteQueue;
                const response = await sendOffscreenRequest(offscreen, {type: 'VIDEO_AI_SHARE_MODEL', model}, {timeoutMs: 630_000});
                if (!response.success) throw new Error(response.error);
                const models = await forgetDownloadedModel(model);
                return {success: true, models};
            } finally { removingModel = false; }
        },
    };
    const guardModelRequest = (handler: BackgroundMessageHandler<Context>): BackgroundMessageHandler<Context> => ({
        ...handler,
        async handle(message, context) {
            if (removingModel) throw new Error('正在清除模型，请稍后重试');
            activeModelRequests += 1;
            try { return await handler.handle(message, context); }
            finally { activeModelRequests -= 1; }
        },
    });
    const MAX_BILIBILI_CHUNK_BYTES = 4 * 1024 * 1024;
    const isDnrAvailable = () => (dependencies.hasBilibiliReferrerSupport ? dependencies.hasBilibiliReferrerSupport() : canUseBilibiliAudioReferrer());
    const runWithBilibiliReferrer = dependencies.bilibiliReferrer ?? withBilibiliAudioReferrer;
    const runWithBilibiliStreamReferrer = dependencies.bilibiliReferrer ?? withBilibiliAudioReferrerLease;
    const fetchImpl = dependencies.fetch ?? fetch;
    const encodeBase64 = (bytes: Uint8Array): string => {
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.length, offset + 0x8000)));
        }
        return btoa(binary);
    };
    const fetchBilibiliAudioChunk: BackgroundMessageHandler<Context> = {
        type: 'fluentReadFetchBilibiliAudioChunk',
        async handle(input: unknown) {
            const payload = (input && typeof input === 'object' ? input : {}) as {
                url?: unknown;
                rangeStart?: unknown;
                rangeEnd?: unknown;
                maxBytes?: unknown;
            };
            const url = typeof payload.url === 'string' ? payload.url : '';
            if (!isEligibleBilibiliAudioUrl(url)) throw new Error('无效的 B 站官方音频地址');
            if (!isDnrAvailable()) {
                return {success: true, fallback: 'content-script-range', reason: 'dnr-unavailable'};
            }
            const headers: Record<string, string> = {};
            if (payload.rangeStart !== undefined) {
                const start = payload.rangeStart;
                const end = payload.rangeEnd;
                if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0
                    || (end !== undefined && (typeof end !== 'number' || !Number.isSafeInteger(end) || end < start))) {
                    throw new Error('无效的 B 站音轨字节范围');
                }
                headers.Range = `bytes=${start}-${end === undefined ? '' : end}`;
            }
            const rawMax = typeof payload.maxBytes === 'number' && Number.isSafeInteger(payload.maxBytes) && payload.maxBytes > 0
                ? payload.maxBytes
                : MAX_BILIBILI_CHUNK_BYTES;
            const limit = Math.min(MAX_BILIBILI_CHUNK_BYTES, rawMax);
            const response = await runWithBilibiliReferrer(url, () => fetchImpl(url, {
                method: 'GET',
                credentials: 'omit',
                redirect: 'error',
                headers,
            }));
            if (response.status === 401 || response.status === 403) {
                cancelUnreadResponseBody(response);
                return {success: true, fallback: 'content-script-range', reason: 'http-auth-required', status: response.status};
            }
            if (!response.ok || Number(response.headers.get('content-length')) > limit) {
                cancelUnreadResponseBody(response);
                throw new Error('视频音轨响应无效或过大');
            }
            const contentRange = response.headers.get('content-range');
            const totalMatch = contentRange?.match(/\/(\d+)\s*$/);
            const totalBytes = totalMatch && Number.isSafeInteger(Number(totalMatch[1])) ? Number(totalMatch[1]) : undefined;
            const buffer = new Uint8Array(await response.arrayBuffer());
            if (buffer.byteLength > limit) throw new Error('视频音轨超过读取上限');
            return {
                success: true,
                status: response.status,
                ...(totalBytes !== undefined ? {totalBytes} : {}),
                audioBase64: encodeBase64(buffer),
            };
        },
    };
    const validateDirectMediaDescriptor = (input: unknown):
        | {ok: true; kind: 'bilibili-dash'; candidateUrls: string[]; dnrAvailable: true}
        | {ok: true; kind: 'url' | 'hls'; url: string; candidateUrls: string[]; dnrAvailable: false}
        | {ok: false; mode: 'content-script-range' | 'playback'; reason: string; candidateUrls?: string[]} => {
        const payload = (input && typeof input === 'object' ? input : {}) as {
            kind?: unknown;
            url?: unknown;
            candidateUrls?: unknown;
        };
        if (payload.kind === 'bilibili-dash') {
            const rawCandidates = Array.isArray(payload.candidateUrls) ? payload.candidateUrls : [];
            const candidateUrls = rawCandidates.filter((item): item is string => typeof item === 'string' && isEligibleBilibiliAudioUrl(item));
            if (!isDnrAvailable()) {
                return {ok: false, mode: 'content-script-range', reason: 'dnr-unavailable', candidateUrls};
            }
            if (candidateUrls.length === 0) {
                return {ok: false, mode: 'content-script-range', reason: 'no-valid-candidate-url', candidateUrls: []};
            }
            return {ok: true, kind: 'bilibili-dash', candidateUrls, dnrAvailable: true};
        }
        if (payload.kind === 'url' || payload.kind === 'hls') {
            const url = typeof payload.url === 'string' ? payload.url : '';
            if (!url || /^(?:blob|data):/i.test(url)) {
                return {ok: false, mode: 'playback', reason: 'ephemeral-url'};
            }
            try {
                const parsed = new URL(url);
                if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
                    return {ok: false, mode: 'playback', reason: 'unsupported-protocol'};
                }
            } catch {
                return {ok: false, mode: 'playback', reason: 'invalid-url'};
            }
            const candidateUrls = Array.isArray(payload.candidateUrls)
                ? payload.candidateUrls.filter((item): item is string => typeof item === 'string' && /^https?:/i.test(item))
                : [];
            return {ok: true, kind: payload.kind, url, candidateUrls, dnrAvailable: false};
        }
        throw new Error('无效的直连媒体流描述符');
    };
    const prepareDirectMediaStream: BackgroundMessageHandler<Context> = {
        type: 'fluentReadPrepareDirectMediaStream',
        async handle(input: unknown) {
            const validated = validateDirectMediaDescriptor(input);
            if (!validated.ok) {
                return {
                    success: true,
                    mode: validated.mode,
                    reason: validated.reason,
                    ...(validated.candidateUrls !== undefined ? {candidateUrls: validated.candidateUrls} : {}),
                };
            }
            if (validated.kind === 'bilibili-dash') {
                return {success: true, mode: 'offscreen', dnrAvailable: true, candidateUrls: validated.candidateUrls};
            }
            return {success: true, mode: 'offscreen', dnrAvailable: false, url: validated.url, candidateUrls: validated.candidateUrls};
        },
    };
    const DIRECT_MEDIA_STREAM_TIMEOUT_MS = 600_000;
    const streamDirectMediaAsr: BackgroundMessageHandler<Context> = {
        type: 'fluentReadStreamDirectMediaAsr',
        async handle(input: unknown, context) {
            const validated = validateDirectMediaDescriptor(input);
            if (!validated.ok) {
                return {success: true, handled: false, fallback: 'whole-file', fallbackReason: validated.reason};
            }
            const payload = input as Record<string, unknown>;
            const next = ownerFrom(
                {
                    streamId: typeof payload.streamId === 'string' ? payload.streamId : undefined,
                    generation: typeof payload.generation === 'number' ? payload.generation : undefined,
                },
                context,
            );
            const previous = assertOwner(next);
            const requestOwner = claimOwner(next, {
                provider: 'browser',
                model: typeof payload.model === 'string' ? payload.model : undefined,
                sourceLanguage: typeof payload.sourceLanguage === 'string' ? payload.sourceLanguage : undefined,
            });
            owner = requestOwner;
            const targetTabId = tabId(context);
            const targetFrameId = typeof context.sender?.frameId === 'number' ? context.sender.frameId : undefined;
            const canonicalStreamId = workerStream(next);
            let headers: Record<string, string> | undefined;
            if (payload.headers && typeof payload.headers === 'object' && !Array.isArray(payload.headers)) {
                headers = {};
                for (const [k, v] of Object.entries(payload.headers as Record<string, unknown>)) {
                    if (typeof v === 'string') headers[k] = v;
                }
            }
            const sharedFields = {
                type: 'VIDEO_AI_STREAM_DIRECT_MEDIA' as const,
                target: 'offscreen' as const,
                workerStreamId: canonicalStreamId,
                targetTabId,
                ...(targetFrameId !== undefined ? {targetFrameId} : {}),
                streamId: next.streamId,
                generation: next.generation,
                model: requestOwner.model,
                sourceLanguage: requestOwner.sourceLanguage,
                ...(typeof payload.seekToMs === 'number' ? {seekToMs: payload.seekToMs} : {}),
                ...(typeof payload.enableVad === 'boolean' ? {enableVad: payload.enableVad} : {}),
                ...(typeof payload.firstWindowMs === 'number' ? {firstWindowMs: payload.firstWindowMs} : {}),
                ...(typeof payload.windowMs === 'number' ? {windowMs: payload.windowMs} : {}),
                ...(typeof payload.overlapMs === 'number' ? {overlapMs: payload.overlapMs} : {}),
                ...(typeof payload.expectedDurationMs === 'number' ? {expectedDurationMs: payload.expectedDurationMs} : {}),
                ...(typeof payload.probeSubtitles === 'boolean' ? {probeSubtitles: payload.probeSubtitles} : {}),
            };
            const sendOptions = {
                signal: requestOwner.controller.signal,
                timeoutMs: DIRECT_MEDIA_STREAM_TIMEOUT_MS,
                cancelMessage: {type: 'VIDEO_AI_CANCEL', streamId: canonicalStreamId},
            };
            try {
                if (previous) await cancelOwner(previous);
                assertCurrentOwner(requestOwner);
                if (validated.kind === 'bilibili-dash') {
                    let lastResult: Record<string, unknown> = {
                        success: true,
                        handled: false,
                        fallback: 'whole-file',
                        fallbackReason: 'no-valid-candidate-url',
                    };
                    for (const candidateUrl of validated.candidateUrls) {
                        assertCurrentOwner(requestOwner);
                        const response = await runWithBilibiliStreamReferrer(candidateUrl, () => offscreen.send<Record<string, unknown>>(
                            {
                                ...sharedFields,
                                kind: 'bilibili-dash',
                                dnrAvailable: true,
                                candidateUrls: [candidateUrl],
                            },
                            sendOptions,
                        ));
                        assertCurrentOwner(requestOwner);
                        if (response?.handled === true) return {success: true, ...response};
                        lastResult = response?.success === true
                            ? response
                            : {success: false, handled: false, fallback: 'whole-file', fallbackReason: typeof response?.error === 'string' ? response.error : 'stream-failed'};
                    }
                    return {success: true, ...lastResult};
                }
                const response = await offscreen.send<Record<string, unknown>>(
                    {
                        ...sharedFields,
                        kind: validated.kind,
                        dnrAvailable: false,
                        url: validated.url,
                        candidateUrls: validated.candidateUrls,
                        ...(headers ? {headers} : {}),
                    },
                    sendOptions,
                );
                assertCurrentOwner(requestOwner);
                if (response?.success === false) {
                    return {
                        success: false,
                        handled: false,
                        fallback: 'whole-file',
                        fallbackReason: typeof response.error === 'string' ? response.error : 'stream-failed',
                    };
                }
                return {success: true, ...response};
            } catch (error) {
                cancelled.mark(requestOwner);
                requestOwner.controller.abort();
                if (owner === requestOwner) owner = null;
                throw error;
            }
        },
    };
    const directMediaCueDeltaRelay: BackgroundMessageHandler<Context> = {
        type: 'fluentReadDirectMediaCueDeltaRelay',
        async handle(input: unknown, context) {
            const sender = context.sender;
            if (dependencies.runtimeId !== undefined && sender?.id !== dependencies.runtimeId) {
                return {success: true, forwarded: false};
            }
            if (dependencies.offscreenUrl !== undefined && sender?.url !== dependencies.offscreenUrl) {
                return {success: true, forwarded: false};
            }
            const payload = (input && typeof input === 'object' ? input : {}) as {
                workerStreamId?: unknown;
                targetTabId?: unknown;
                targetFrameId?: unknown;
                streamId?: unknown;
                generation?: unknown;
                delta?: unknown;
            };
            if (!owner
                || typeof payload.workerStreamId !== 'string'
                || workerStream(owner) !== payload.workerStreamId
                || typeof payload.targetTabId !== 'number'
                || payload.targetTabId < 0
                || typeof payload.streamId !== 'string'
                || typeof payload.generation !== 'number'
                || !dependencies.sendTabMessage) {
                return {success: true, forwarded: false};
            }
            const options = typeof payload.targetFrameId === 'number'
                ? {frameId: payload.targetFrameId}
                : undefined;
            await dependencies.sendTabMessage(
                payload.targetTabId,
                {
                    type: 'fluentReadDirectMediaCueDelta',
                    streamId: payload.streamId,
                    generation: payload.generation,
                    delta: payload.delta,
                },
                options,
            );
            return {success: true, forwarded: true};
        },
    };
    return [
        guardModelRequest(transcribe),
        guardModelRequest(prepare),
        guardModelRequest(streamDirectMediaAsr),
        directMediaCueDeltaRelay,
        cancel,
        cancelPrepare,
        activeDownloads,
        modelState,
        removeModel,
        moveModelToShared,
        fetchBilibiliAudioChunk,
        prepareDirectMediaStream,
    ];
}

export function releaseVideoSubtitleOwnerForTab(tabId: number): void {
    releaseOwnerForTab?.(tabId);
}
