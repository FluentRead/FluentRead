/**
 * @file src/features/selection-translation/services/openAiRealtimeTts.ts
 * 文件职责：通过 OpenAI Realtime 会话把文本合成为语音，替代官方已停服且没有替代模型的 /v1/audio/speech 路径。
 * 主要内容：由官方语音端点派生 client_secrets 与 WebSocket 地址；用 API Key 换取短效 client secret，再以子协议携带该 secret 建立会话，下发朗读指令与文本，收集 response.output_audio.delta 的 PCM16 音频并封装为 WAV。
 * 模块边界：本文件属于划词朗读在线合成服务层，只依赖 core/config/selectionTts 的模型、音色、语速规则和 platform/http 边界；不读取扩展配置、不管理播放状态、不处理第三方兼容端点（仍由 openAiTts 的 REST 路径负责）。API Key 只用于换取 client secret，不会进入 WebSocket。
 */
import {
    SELECTION_TTS_OPENAI_REALTIME_MODEL,
    SELECTION_TTS_OPENAI_REALTIME_SAMPLE_RATE,
    resolveSelectionTtsOpenAiRealtimeSpeed,
    resolveSelectionTtsOpenAiRealtimeVoice,
} from '@/src/core/config/selectionTts';
import {createHttpStatusError} from '@/src/platform/http/errors';
import {
    cancelUnreadResponseBody,
    createRuntimeAbortContext,
    runtimeFetch,
} from '@/src/platform/http/runtime';
import type {OpenAiTtsAudio, OpenAiTtsOptions} from './openAiTts';

const DEFAULT_OPENAI_REALTIME_TIMEOUT_MS = 20_000;
/** client secret 的有效期下限是 10 秒；一次合成远小于该值，取较短有效期降低泄露风险。 */
const CLIENT_SECRET_TTL_SECONDS = 60;
const CLIENT_SECRET_REQUEST_FAILED = 'OpenAI Realtime client secret request failed';
/** 只要求模型照读文本，不回答、不翻译、不补充说明。 */
const NARRATOR_INSTRUCTIONS = 'You are a text-to-speech narrator. Read the user text aloud exactly as written, in the language it is written. Never answer, translate, summarize, or add commentary.';

/** Realtime 连接在本模块需要的最小 WebSocket 形态，便于测试注入替身。 */
export interface OpenAiRealtimeSocket {
    onopen: (() => void) | null;
    onmessage: ((event: {data: unknown}) => void) | null;
    onerror: ((event: unknown) => void) | null;
    onclose: (() => void) | null;
    send(data: string): void;
    close(): void;
}

export interface OpenAiRealtimeTtsDependencies {
    readonly fetch?: typeof runtimeFetch;
    readonly createSocket?: (url: string, protocols: string[]) => OpenAiRealtimeSocket;
}

interface RealtimeServerEvent {
    type?: unknown;
    delta?: unknown;
    response?: {status?: unknown};
    error?: {message?: unknown};
}

function createAbortError(): Error {
    const error = new Error('语音合成已取消');
    error.name = 'AbortError';
    return error;
}

function createTimeoutError(message: string): Error {
    const error = new Error(message);
    error.name = 'TimeoutError';
    return error;
}

function createBrowserSocket(url: string, protocols: string[]): OpenAiRealtimeSocket {
    if (typeof WebSocket === 'undefined') {
        throw new Error('当前环境不支持 OpenAI Realtime 语音合成，请改用其他朗读来源');
    }
    return new WebSocket(url, protocols) as unknown as OpenAiRealtimeSocket;
}

/** 判断合成端点是否指向 OpenAI 官方；只有官方端点才停服了 /v1/audio/speech。 */
export function isOfficialOpenAiTtsEndpoint(speechUrl: string): boolean {
    try {
        const parsed = new URL(speechUrl);
        return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'api.openai.com';
    } catch {
        return false;
    }
}

/** 由 /audio/speech 端点派生 client_secrets 地址。 */
export function resolveOpenAiRealtimeClientSecretsUrl(speechUrl: string): string {
    return `${new URL(speechUrl).origin}/v1/realtime/client_secrets`;
}

/** 由 /audio/speech 端点派生 Realtime WebSocket 地址，协议由 https 换为 wss。 */
export function resolveOpenAiRealtimeSocketUrl(speechUrl: string, model: string): string {
    const parsed = new URL(speechUrl);
    parsed.protocol = 'wss:';
    parsed.pathname = '/v1/realtime';
    parsed.search = '';
    parsed.hash = '';
    parsed.searchParams.set('model', model);
    return parsed.toString();
}

/** 把 PCM16 单声道采样封装为可被 <audio> 播放的 WAV。 */
export function encodePcm16Wav(chunks: readonly Uint8Array[], sampleRate: number): ArrayBuffer {
    const dataLength = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
    const view = new DataView(new ArrayBuffer(44 + dataLength));
    const writeAscii = (offset: number, value: string) => {
        for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index));
    };
    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataLength, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, dataLength, true);
    let offset = 44;
    for (const chunk of chunks) {
        for (let index = 0; index < chunk.byteLength; index += 1) view.setUint8(offset + index, chunk[index]!);
        offset += chunk.byteLength;
    }
    return view.buffer;
}

function decodeAudioDelta(delta: unknown): Uint8Array {
    if (typeof delta !== 'string' || delta.length === 0) return new Uint8Array(0);
    const binary = atob(delta);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
}

async function requestClientSecret(
    clientSecretsUrl: string,
    apiKey: string,
    voice: string,
    speed: number,
    signal: AbortSignal,
    fetch: typeof runtimeFetch,
): Promise<string> {
    const response = await fetch(clientSecretsUrl, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`},
        signal,
        body: JSON.stringify({
            expires_after: {anchor: 'created_at', seconds: CLIENT_SECRET_TTL_SECONDS},
            session: {
                type: 'realtime',
                model: SELECTION_TTS_OPENAI_REALTIME_MODEL,
                output_modalities: ['audio'],
                instructions: NARRATOR_INSTRUCTIONS,
                audio: {
                    input: {
                        format: {type: 'audio/pcm', rate: SELECTION_TTS_OPENAI_REALTIME_SAMPLE_RATE},
                        turn_detection: null,
                    },
                    output: {
                        format: {type: 'audio/pcm', rate: SELECTION_TTS_OPENAI_REALTIME_SAMPLE_RATE},
                        voice,
                        speed,
                    },
                },
            },
        }),
    });
    if (!response.ok) {
        cancelUnreadResponseBody(response);
        throw createHttpStatusError(response, CLIENT_SECRET_REQUEST_FAILED);
    }
    const payload: unknown = await response.json().catch(() => undefined);
    const value = (payload as {value?: unknown} | null | undefined)?.value;
    if (typeof value !== 'string' || !value) {
        throw new Error('OpenAI Realtime 未返回可用的 client secret');
    }
    return value;
}

function collectSessionAudio(
    socket: OpenAiRealtimeSocket,
    text: string,
    voice: string,
    speed: number,
    abortSignal: AbortSignal,
): Promise<ArrayBuffer> {
    return new Promise<ArrayBuffer>((resolve, reject) => {
        const chunks: Uint8Array[] = [];
        let settled = false;
        const finish = (error: Error | undefined, result?: ArrayBuffer) => {
            if (settled) return;
            settled = true;
            abortSignal.removeEventListener('abort', onAbort);
            socket.onopen = null;
            socket.onmessage = null;
            socket.onerror = null;
            socket.onclose = null;
            socket.close();
            if (error) reject(error);
            else resolve(result!);
        };
        const onAbort = () => finish(new Error('OpenAI Realtime 语音合成已中止'));

        // 已中止的 signal 不会再派发 abort 事件，需在注册监听前先判断，避免连接悬挂。
        if (abortSignal.aborted) {
            onAbort();
            return;
        }
        abortSignal.addEventListener('abort', onAbort, {once: true});
        socket.onerror = () => finish(new Error('OpenAI Realtime 语音连接失败'));
        socket.onclose = () => finish(new Error('OpenAI Realtime 语音连接在合成完成前被关闭'));
        socket.onopen = () => {
            // 会话参数已随 client secret 下发；这里再确认一次，保证指令、音色与语速与本次请求一致。
            socket.send(JSON.stringify({
                type: 'session.update',
                session: {
                    type: 'realtime',
                    instructions: NARRATOR_INSTRUCTIONS,
                    output_modalities: ['audio'],
                    audio: {output: {voice, speed}},
                },
            }));
        };
        socket.onmessage = (event) => {
            let message: RealtimeServerEvent | null = null;
            try {
                message = JSON.parse(String(event.data)) as RealtimeServerEvent;
            } catch {
                message = null;
            }
            if (!message || typeof message.type !== 'string') return;
            switch (message.type) {
                case 'session.updated':
                    socket.send(JSON.stringify({
                        type: 'conversation.item.create',
                        item: {type: 'message', role: 'user', content: [{type: 'input_text', text}]},
                    }));
                    socket.send(JSON.stringify({type: 'response.create', response: {output_modalities: ['audio']}}));
                    return;
                case 'response.output_audio.delta':
                    chunks.push(decodeAudioDelta(message.delta));
                    return;
                case 'error':
                    finish(new Error(`OpenAI Realtime 语音合成失败：${String(message.error?.message ?? '未知错误')}`));
                    return;
                case 'response.done':
                    if (message.response?.status !== 'completed') {
                        finish(new Error('OpenAI Realtime 未完成语音合成'));
                        return;
                    }
                    finish(
                        chunks.some((chunk) => chunk.byteLength > 0) ? undefined : new Error('OpenAI TTS returned empty audio'),
                        encodePcm16Wav(chunks, SELECTION_TTS_OPENAI_REALTIME_SAMPLE_RATE),
                    );
                    return;
            }
        };
    });
}

export async function synthesizeOpenAiRealtimeTts(
    text: string,
    options: OpenAiTtsOptions,
    speechUrl: string,
    signal?: AbortSignal,
    dependencies: OpenAiRealtimeTtsDependencies = {},
): Promise<OpenAiTtsAudio> {
    const trimmedText = text.trim();
    const apiKey = String(options.apiKey ?? '').trim();
    if (!trimmedText) throw new Error('OpenAI TTS 文本为空');
    if (!apiKey) throw new Error('OpenAI Realtime 语音合成需要 API Key');

    const voice = resolveSelectionTtsOpenAiRealtimeVoice(options.voice);
    const speed = resolveSelectionTtsOpenAiRealtimeSpeed(options.rate);
    const abortContext = createRuntimeAbortContext(options.timeoutMs ?? DEFAULT_OPENAI_REALTIME_TIMEOUT_MS, signal);

    try {
        const clientSecret = await requestClientSecret(
            resolveOpenAiRealtimeClientSecretsUrl(speechUrl),
            apiKey,
            voice,
            speed,
            abortContext.signal,
            dependencies.fetch ?? runtimeFetch,
        );
        const socket = (dependencies.createSocket ?? createBrowserSocket)(
            resolveOpenAiRealtimeSocketUrl(speechUrl, SELECTION_TTS_OPENAI_REALTIME_MODEL),
            ['realtime', `openai-insecure-api-key.${clientSecret}`],
        );
        const audio = await collectSessionAudio(socket, trimmedText, voice, speed, abortContext.signal);
        return {audio, contentType: 'audio/wav', voice: `OpenAI · ${voice}`, source: 'openai'};
    } catch (error) {
        if (signal?.aborted) throw createAbortError();
        if (abortContext.didTimeout()) throw createTimeoutError('OpenAI TTS 请求超时');
        throw error;
    } finally {
        abortContext.cleanup();
    }
}
