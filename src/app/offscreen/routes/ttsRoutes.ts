/**
 * @file src/app/offscreen/routes/ttsRoutes.ts
 *
 * 文件职责：路由 Offscreen 划词朗读播放控制与本地神经网络 TTS 模型准备、状态查询、清理及可取消音频合成消息。
 * 主要内容：提供 createTtsRoutes，校验划词朗读控制发送方同扩展无 tab 身份、串联一次性播放许可握手，并将本地 TTS 音频二进制分块编码为 Base64 与词级句段时间。
 * 模块边界：仅负责 TTS 域消息校验与分派，不直接实例化 Audio 元素或加载推理 Worker。
 */

import {
    isLocalTtsPreparation,
    isLocalTtsStatus,
    parseOffscreenRequest,
    type LocalTtsSerializedAudio,
} from '@/src/core/messaging/offscreen';
import {parseSpeechCues} from '@/src/core/tts/speechProgress';
import {createSelectionTtsClientRequestId} from '@/src/features/selection-translation/protocol';
import {localTtsErrorCode, type LocalTtsAudio, type LocalTtsStreamChunk} from '@/src/features/local-tts/protocol';
import {OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE} from '@/src/platform/offscreen/client';
import {createSelectionTtsPlaybackAdmission} from '../ttsPlaybackAdmission';
import {
    clearOffscreenTtsAudioHandles,
    registerOffscreenTtsAudioHandle,
    resolveOffscreenTtsAudioHandle,
    type SelectionTtsStreamPlaybackController,
} from '../ttsPlayback';
import {
    cancelRequest,
    createCancellableRequestTracker,
    errorMessage,
    isRecord,
    requiredRequestId,
    requiredString,
    respondWith,
    runCancellableRequest,
    validatedResult,
    type OffscreenMessageDependencies,
    type OffscreenRouteHandler,
    type OffscreenRouteMap,
} from './shared';

function toAudioBytes(value: unknown, operation: string): Uint8Array {
    const bytes = value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : null;
    if (!bytes) throw new Error(`${operation}音频结果无效`);
    return bytes;
}

type Uint8ArrayWithToBase64 = Uint8Array & {toBase64?: () => string};

function encodeBytesToBase64(bytes: Uint8Array): string {
    const nativeToBase64 = (bytes as Uint8ArrayWithToBase64).toBase64;
    if (typeof nativeToBase64 === 'function') return nativeToBase64.call(bytes);
    // 数秒 WAV 即达数十万字节；按块转换避免逐字节拼接字符串，同时不超过函数参数上限。
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
}

const MAX_OFFSCREEN_AUDIO_HANDLES = 8;
const OFFSCREEN_AUDIO_HANDLE_TTL_MS = 60_000;
const OFFSCREEN_STREAM_CLAIM_TIMEOUT_MS = 15_000;

interface OffscreenBufferHandle {
    readonly kind: 'buffer';
    readonly audio: ArrayBuffer;
    readonly contentType: string;
    readonly expiresAt: number;
}

interface OffscreenStreamHandle {
    readonly kind: 'stream';
    readonly contentType: string;
    readonly expiresAt: number;
    readonly chunks: LocalTtsStreamChunk[];
    readonly abort: () => void;
    readonly completion: Promise<void>;
    claimed: boolean;
    finished: boolean;
    error?: unknown;
    claimTimer?: ReturnType<typeof setTimeout>;
    controller?: SelectionTtsStreamPlaybackController;
}

type OffscreenAudioHandleEntry = OffscreenBufferHandle | OffscreenStreamHandle;

function stitchWavBuffers(chunks: readonly ArrayBuffer[]): ArrayBuffer {
    if (chunks.length === 1) return chunks[0]!;
    let totalDataBytes = 0;
    for (const chunk of chunks) totalDataBytes += chunk.byteLength - 44;
    const merged = new ArrayBuffer(44 + totalDataBytes);
    const bytes = new Uint8Array(merged);
    bytes.set(new Uint8Array(chunks[0]!, 0, 44), 0);
    const view = new DataView(merged);
    view.setUint32(4, 36 + totalDataBytes, true);
    view.setUint32(40, totalDataBytes, true);
    let offset = 44;
    for (const chunk of chunks) {
        const pcm = new Uint8Array(chunk, 44);
        bytes.set(pcm, offset);
        offset += pcm.byteLength;
    }
    return merged;
}

function serializeLocalTtsAudio(value: LocalTtsAudio, preferHandle: boolean): LocalTtsSerializedAudio {
    const {audio, ...metadata} = value;
    const bytes = toAudioBytes(audio, '本地 TTS 合成');
    const handle = preferHandle ? registerOffscreenTtsAudioHandle(bytes, metadata.contentType) : null;
    return {
        ...metadata,
        ...(value.timings === undefined ? {} : {timings: parseSpeechCues(value.timings)}),
        audioBase64: handle ?? encodeBytesToBase64(bytes),
    };
}

export function createTtsRoutes(dependencies: OffscreenMessageDependencies): OffscreenRouteMap {
    const ttsAdmission = createSelectionTtsPlaybackAdmission();
    const localTtsRequests = createCancellableRequestTracker(256);
    const activeLocalTts = localTtsRequests.active;
    const offscreenHandles = new Map<string, OffscreenAudioHandleEntry>();

    const disposeHandleEntry = (entry: OffscreenAudioHandleEntry): void => {
        if (entry.kind === 'stream') {
            clearTimeout(entry.claimTimer);
            entry.claimTimer = undefined;
            if (!entry.finished) entry.abort();
        }
    };

    const pruneHandles = (): void => {
        const now = Date.now();
        for (const [id, entry] of offscreenHandles) {
            if (now >= entry.expiresAt) {
                offscreenHandles.delete(id);
                disposeHandleEntry(entry);
            }
        }
    };

    const storeHandle = (entry: OffscreenAudioHandleEntry): string => {
        pruneHandles();
        while (offscreenHandles.size >= MAX_OFFSCREEN_AUDIO_HANDLES) {
            const oldestId = offscreenHandles.keys().next().value!;
            const oldest = offscreenHandles.get(oldestId)!;
            offscreenHandles.delete(oldestId);
            disposeHandleEntry(oldest);
        }
        const id = createSelectionTtsClientRequestId();
        offscreenHandles.set(id, entry);
        return id;
    };

    const getHandle = (id: string): OffscreenAudioHandleEntry | undefined => {
        pruneHandles();
        return offscreenHandles.get(id);
    };

    const releaseHandle = (id: string): void => {
        const entry = offscreenHandles.get(id);
        if (!entry) return;
        offscreenHandles.delete(id);
        disposeHandleEntry(entry);
    };

    const clearAllHandles = (): void => {
        for (const entry of offscreenHandles.values()) disposeHandleEntry(entry);
        offscreenHandles.clear();
        clearOffscreenTtsAudioHandles();
    };

    const guardedSelectionControl = (handler: OffscreenRouteHandler): OffscreenRouteHandler =>
        (message, sender, sendResponse) => {
            if (dependencies.runtimeId !== undefined
                && (!isRecord(sender) || sender.id !== dependencies.runtimeId || sender.tab !== undefined)) {
                sendResponse({success: false, error: 'TTS 播放控制发送方无效'});
                return true;
            }
            return handler(message, sender, sendResponse);
        };

    return {
        READ_SELECTION_TTS_REVISION: guardedSelectionControl((_message, _sender, sendResponse) => {
            respondWith(async () => ttsAdmission.read(), sendResponse, (snapshot) => ({success: true, ...(snapshot as object)}));
            return true;
        }),
        RESERVE_SELECTION_TTS: guardedSelectionControl((message, _sender, sendResponse) => {
            respondWith(async () => ttsAdmission.reserve(message), sendResponse, (playbackToken) =>
                playbackToken === undefined ? {success: false, conflict: true} : {success: true, playbackToken});
            return true;
        }),
        PLAY_SELECTION_TTS: guardedSelectionControl((message, _sender, sendResponse) => {
            respondWith(async () => {
                // 消费许可与进入真实播放器连续执行；拒绝旧 PLAY 时尚未创建/停止 Audio。
                if (!ttsAdmission.consume(message)) {
                    return {
                        success: false,
                        error: 'TTS 播放许可已失效',
                        errorCode: 'selection-tts-permit-invalid',
                        receiverId: ttsAdmission.read().receiverId,
                    };
                }
                const handleId = typeof message.offscreenAudioId === 'string' && message.offscreenAudioId
                    ? message.offscreenAudioId
                    : undefined;
                if (handleId) {
                    const entry = getHandle(handleId);
                    if (!entry) {
                        return {
                            success: false,
                            error: '本地 TTS 音频句柄已失效',
                            errorCode: 'offscreen-audio-missing',
                        };
                    }
                    const {offscreenAudioId: _unused, ...playPayload} = message;
                    if (entry.kind === 'buffer') {
                        await dependencies.ttsPlayer.play({
                            ...playPayload,
                            audioBytes: new Uint8Array(entry.audio),
                            contentType: typeof playPayload.contentType === 'string' ? playPayload.contentType : entry.contentType,
                        });
                        return {success: true};
                    }
                    entry.claimed = true;
                    clearTimeout(entry.claimTimer);
                    entry.claimTimer = undefined;
                    const firstChunk = entry.chunks[0]!;
                    let controller: SelectionTtsStreamPlaybackController;
                    try {
                        controller = await dependencies.ttsPlayer.playStream!(
                            {
                                ...playPayload,
                                contentType: typeof playPayload.contentType === 'string' ? playPayload.contentType : entry.contentType,
                            },
                            {
                                audioBytes: new Uint8Array(firstChunk.audio),
                                contentType: entry.contentType,
                                durationSeconds: firstChunk.durationSeconds,
                                ...(firstChunk.timings === undefined ? {} : {timings: firstChunk.timings}),
                            },
                            {onCancel: entry.abort},
                        );
                    } catch (error) {
                        entry.claimed = false;
                        if (!entry.finished && offscreenHandles.has(handleId)) {
                            entry.claimTimer = setTimeout(() => {
                                releaseHandle(handleId);
                            }, OFFSCREEN_STREAM_CLAIM_TIMEOUT_MS);
                        }
                        throw error;
                    }
                    offscreenHandles.delete(handleId);
                    entry.controller = controller;
                    for (let index = 1; index < entry.chunks.length; index += 1) {
                        const queued = entry.chunks[index]!;
                        controller.appendChunk({
                            audioBytes: new Uint8Array(queued.audio),
                            contentType: entry.contentType,
                            durationSeconds: queued.durationSeconds,
                            ...(queued.timings === undefined ? {} : {timings: queued.timings}),
                        });
                    }
                    if (entry.error !== undefined) controller.fail(entry.error);
                    else if (entry.finished) controller.finish();
                    return {success: true};
                }
                await dependencies.ttsPlayer.play(message);
                return {success: true};
            }, sendResponse, (response) => response);
            return true;
        }),
        STOP_SELECTION_TTS: guardedSelectionControl((message, _sender, sendResponse) => {
            respondWith(async () => {
                ttsAdmission.stop(message);
                return dependencies.ttsPlayer.stop(message);
            }, sendResponse, () => ({success: true}));
            return true;
        }),
        SEEK_SELECTION_TTS: guardedSelectionControl((message, _sender, sendResponse) => {
            respondWith(async () => dependencies.ttsPlayer.seek(message), sendResponse, (seeked) => ({success: true, seeked}));
            return true;
        }),
        PAUSE_SELECTION_TTS: guardedSelectionControl((message, _sender, sendResponse) => {
            respondWith(async () => Boolean(dependencies.ttsPlayer.pause?.(message)), sendResponse, (paused) => ({success: true, paused}));
            return true;
        }),
        RESUME_SELECTION_TTS: guardedSelectionControl((message, _sender, sendResponse) => {
            respondWith(async () => Boolean(await dependencies.ttsPlayer.resume?.(message)), sendResponse, (resumed) => ({success: true, resumed}));
            return true;
        }),
        SET_RATE_SELECTION_TTS: guardedSelectionControl((message, _sender, sendResponse) => {
            respondWith(async () => Boolean(dependencies.ttsPlayer.setRate?.(message)), sendResponse, (updated) => ({success: true, updated}));
            return true;
        }),
        LOCAL_TTS_PREPARE: (message, _sender, sendResponse) => {
            if (!dependencies.localTts) { sendResponse({success: false, error: '本地 TTS 未启用'}); return true; }
            respondWith(
                () => dependencies.localTts!.prepare(parseOffscreenRequest('LOCAL_TTS_PREPARE', message)),
                sendResponse,
                (result) => ({success: true, ...validatedResult(result, isLocalTtsPreparation, '本地 TTS 模型')}),
            );
            return true;
        },
        LOCAL_TTS_STATUS: (_message, _sender, sendResponse) => {
            if (!dependencies.localTts) { sendResponse({success: false, error: '本地 TTS 未启用'}); return true; }
            respondWith(
                () => dependencies.localTts!.status(),
                sendResponse,
                (result) => ({success: true, ...validatedResult(result, isLocalTtsStatus, '本地 TTS 模型状态')}),
            );
            return true;
        },
        LOCAL_TTS_REMOVE_MODEL: (message, _sender, sendResponse) => {
            if (!dependencies.localTts) { sendResponse({success: false, error: '本地 TTS 未启用'}); return true; }
            clearAllHandles();
            respondWith(
                () => dependencies.localTts!.removeModel(parseOffscreenRequest('LOCAL_TTS_REMOVE_MODEL', message)),
                sendResponse,
                () => ({success: true}),
            );
            return true;
        },
        LOCAL_TTS_READ_AUDIO_HANDLE: (message, _sender, sendResponse) => {
            respondWith(async () => {
                const {offscreenAudioId} = parseOffscreenRequest('LOCAL_TTS_READ_AUDIO_HANDLE', message);
                const entry = getHandle(offscreenAudioId);
                if (!entry) {
                    return {success: false, error: '本地 TTS 音频句柄已失效', errorCode: 'offscreen-audio-missing'};
                }
                if (entry.kind === 'buffer') {
                    return {
                        success: true,
                        audioBase64: encodeBytesToBase64(toAudioBytes(entry.audio, '本地 TTS 合成')),
                        contentType: entry.contentType,
                    };
                }
                clearTimeout(entry.claimTimer);
                entry.claimTimer = undefined;
                await entry.completion;
                if (entry.error !== undefined) {
                    offscreenHandles.delete(offscreenAudioId);
                    throw entry.error;
                }
                const merged = stitchWavBuffers(entry.chunks.map(chunk => chunk.audio));
                offscreenHandles.set(offscreenAudioId, {
                    kind: 'buffer',
                    audio: merged,
                    contentType: entry.contentType,
                    expiresAt: Date.now() + OFFSCREEN_AUDIO_HANDLE_TTL_MS,
                });
                return {
                    success: true,
                    audioBase64: encodeBytesToBase64(toAudioBytes(merged, '本地 TTS 合成')),
                    contentType: entry.contentType,
                };
            }, sendResponse, (response) => response);
            return true;
        },
        LOCAL_TTS_RELEASE_AUDIO_HANDLE: (message, _sender, sendResponse) => {
            respondWith(async () => {
                const {offscreenAudioId} = parseOffscreenRequest('LOCAL_TTS_RELEASE_AUDIO_HANDLE', message);
                releaseHandle(offscreenAudioId);
                return {success: true};
            }, sendResponse, (response) => response);
            return true;
        },
        LOCAL_TTS_SYNTHESIZE: (message, _sender, sendResponse) => {
            if (!dependencies.localTts) { sendResponse({success: false, error: '本地 TTS 未启用'}); return true; }
            let requestId: string;
            try {
                requestId = requiredRequestId(message.requestId);
                if (localTtsRequests.consumeCancellation(requestId)) {
                    sendResponse({success: false, cancelled: true, requestId, error: '本地 TTS 请求已取消'});
                    return true;
                }
                if (activeLocalTts.has(requestId)) throw new Error('Offscreen 本地 TTS requestId 正在执行');
                requiredString(message.text, 'text');
                requiredString(message.language, 'language');
                requiredString(message.voice, 'voice');
            } catch (error) {
                sendResponse({success: false, error: errorMessage(error)});
                return true;
            }

            const preferHandle = message.preferHandle === true;
            runCancellableRequest(
                activeLocalTts,
                requestId,
                sendResponse,
                '本地 TTS 请求已取消',
                async (signal): Promise<{kind: 'audio'; value: LocalTtsAudio} | {kind: 'serialized'; value: LocalTtsSerializedAudio}> => {
                    const parsed = parseOffscreenRequest('LOCAL_TTS_SYNTHESIZE', message);
                    if (parsed.preferHandle === true) {
                        const synthesizeWavStream = dependencies.localTts!.synthesizeWavStream;
                        if (synthesizeWavStream && typeof dependencies.ttsPlayer.playStream === 'function') {
                            const serialized = await new Promise<LocalTtsSerializedAudio>((resolve, reject) => {
                                const streamAbort = new AbortController();
                                let firstChunkSettled = false;
                                const onRequestAbort = () => streamAbort.abort();
                                signal.addEventListener('abort', onRequestAbort, {once: true});
                                const chunks: LocalTtsStreamChunk[] = [];
                                let entry: OffscreenStreamHandle | null = null;
                                let handleId = '';
                                const finishCompletion = (() => {
                                    let resolveDone!: () => void;
                                    const completion = new Promise<void>((done) => { resolveDone = done; });
                                    return {completion, resolveDone};
                                })();

                                void synthesizeWavStream(parsed, (chunk) => {
                                    chunks.push(chunk);
                                    if (!firstChunkSettled) {
                                        firstChunkSettled = true;
                                        signal.removeEventListener('abort', onRequestAbort);
                                        const streamEntry: OffscreenStreamHandle = {
                                            kind: 'stream',
                                            contentType: 'audio/wav',
                                            expiresAt: Date.now() + OFFSCREEN_AUDIO_HANDLE_TTL_MS,
                                            chunks,
                                            abort: () => streamAbort.abort(),
                                            completion: finishCompletion.completion,
                                            claimed: false,
                                            finished: false,
                                        };
                                        entry = streamEntry;
                                        handleId = storeHandle(streamEntry);
                                        streamEntry.claimTimer = setTimeout(() => {
                                            releaseHandle(handleId);
                                        }, OFFSCREEN_STREAM_CLAIM_TIMEOUT_MS);
                                        resolve({
                                            offscreenAudioId: handleId,
                                            contentType: 'audio/wav',
                                            voice: chunk.voice,
                                            ...(chunk.timings === undefined ? {} : {timings: parseSpeechCues(chunk.timings)}),
                                            ...(chunk.backend === undefined ? {} : {backend: chunk.backend}),
                                        });
                                        return;
                                    }
                                    entry!.controller?.appendChunk({
                                        audioBytes: new Uint8Array(chunk.audio),
                                        contentType: 'audio/wav',
                                        durationSeconds: chunk.durationSeconds,
                                        ...(chunk.timings === undefined ? {} : {timings: chunk.timings}),
                                    });
                                }, streamAbort.signal).then(() => {
                                    signal.removeEventListener('abort', onRequestAbort);
                                    if (!firstChunkSettled) {
                                        firstChunkSettled = true;
                                        reject(new Error('本地 TTS 未返回音频'));
                                        return;
                                    }
                                    entry!.finished = true;
                                    entry!.controller?.finish();
                                    finishCompletion.resolveDone();
                                }, (error) => {
                                    signal.removeEventListener('abort', onRequestAbort);
                                    if (!firstChunkSettled) {
                                        firstChunkSettled = true;
                                        reject(error);
                                        return;
                                    }
                                    entry!.error = error;
                                    entry!.finished = true;
                                    entry!.controller?.fail(error);
                                    finishCompletion.resolveDone();
                                });
                            });
                            return {kind: 'serialized', value: serialized};
                        }
                    }
                    return {kind: 'audio', value: await dependencies.localTts!.synthesize(parsed, signal)};
                },
                (result) => ({
                    success: true,
                    ...(result.kind === 'audio' ? serializeLocalTtsAudio(result.value, preferHandle) : result.value),
                    requestId,
                }),
                // 错误码是本地模型不可用的跨消息契约；后台策略据此回退在线朗读。
                (error) => ({success: false, error: errorMessage(error), errorCode: localTtsErrorCode(error), requestId}),
            );
            return true;
        },
        [OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE]: (message, _sender, sendResponse) => {
            cancelRequest(activeLocalTts, message, sendResponse, localTtsRequests.rememberCancellation);
            return true;
        },
        READ_LOCAL_TTS_HANDLE: (message, _sender, sendResponse) => {
            let handleId: string;
            try {
                handleId = requiredString(message.handleId, 'handleId');
            } catch (error) {
                sendResponse({success: false, error: errorMessage(error)});
                return true;
            }
            const resolved = resolveOffscreenTtsAudioHandle(handleId);
            if (!resolved) {
                sendResponse({success: false, error: 'Offscreen 音频句柄已失效'});
                return true;
            }
            sendResponse({
                success: true,
                audioBase64: encodeBytesToBase64(resolved.bytes),
                ...(resolved.contentType === undefined ? {} : {contentType: resolved.contentType}),
            });
            return true;
        },
        LOCAL_TTS_PLAY_STREAM: (message, _sender, sendResponse) => {
            if (!dependencies.localTts?.synthesizeStream || !dependencies.progressiveTtsPlayer) {
                sendResponse({success: false, error: '本地流式 TTS 播放未启用'});
                return true;
            }
            let requestId: string;
            let text: string;
            let language: string;
            let voice: string;
            try {
                requestId = requiredRequestId(message.requestId);
                if (localTtsRequests.consumeCancellation(requestId)) {
                    sendResponse({success: false, cancelled: true, requestId, error: '本地 TTS 请求已取消'});
                    return true;
                }
                if (activeLocalTts.has(requestId)) throw new Error('Offscreen 本地 TTS requestId 正在执行');
                text = requiredString(message.text, 'text');
                language = requiredString(message.language, 'language');
                voice = requiredString(message.voice, 'voice');
            } catch (error) {
                sendResponse({success: false, error: errorMessage(error)});
                return true;
            }
            const speed = typeof message.speed === 'number' && Number.isFinite(message.speed) ? message.speed : 1;
            const rate = typeof message.rate === 'number' && Number.isFinite(message.rate) ? message.rate : 1;
            const player = dependencies.progressiveTtsPlayer;
            player.startSession(rate);
            runCancellableRequest(
                activeLocalTts,
                requestId,
                sendResponse,
                '本地 TTS 请求已取消',
                async (signal) => {
                    const timings: Array<import('@/src/core/tts/speechProgress').SpeechCue> = [];
                    const result = await dependencies.localTts!.synthesizeStream!(
                        {
                            text,
                            language,
                            preferredVoice: voice,
                            speed,
                            generation: 1,
                            utteranceId: requestId,
                            immediateFirstChunk: true,
                        },
                        (packet) => {
                            timings.push(packet.cue);
                            player.enqueueChunk(packet);
                        },
                        signal,
                    );
                    player.finish();
                    return {...result, timings};
                },
                (result) => ({success: true, ...result, requestId}),
                (error) => {
                    player.stop(false);
                    return {success: false, error: errorMessage(error), errorCode: localTtsErrorCode(error), requestId};
                },
            );
            return true;
        },
        READ_ALONG_ENQUEUE: guardedSelectionControl((message, _sender, sendResponse) => {
            if (!dependencies.readAlongPlayer) { sendResponse({success: false, error: '流式听读播放器未启用'}); return true; }
            respondWith(
                () => {
                    const payload = parseOffscreenRequest('READ_ALONG_ENQUEUE', message);
                    return dependencies.readAlongPlayer!.enqueue({type: 'READ_ALONG_ENQUEUE', ...payload});
                },
                sendResponse,
                (result) => ({success: true, ...result}),
            );
            return true;
        }),
        READ_ALONG_CONTROL: guardedSelectionControl((message, _sender, sendResponse) => {
            if (!dependencies.readAlongPlayer) { sendResponse({success: false, error: '流式听读播放器未启用'}); return true; }
            respondWith(
                async () => {
                    const payload = parseOffscreenRequest('READ_ALONG_CONTROL', message);
                    const applied = await dependencies.readAlongPlayer!.control({type: 'READ_ALONG_CONTROL', ...payload});
                    return {applied};
                },
                sendResponse,
                (result) => ({success: true, ...result}),
            );
            return true;
        }),
    };
}
