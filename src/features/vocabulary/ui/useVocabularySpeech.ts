/**
 * @file src/features/vocabulary/ui/useVocabularySpeech.ts
 * 文件职责：封装学习中心收藏词条与句子的朗读状态机、音频解码播放、两级有限回退及取消清理逻辑。
 * 主要内容：协调后台 selectionTts / selectionTtsGoogle 消息与离屏播放所有权，管理 AudioContext、HTMLAudioElement 与浏览器 SpeechSynthesisUtterance 的代次校验、倍速校正、看门狗定时器和错误合并提示，在切换页面、隐藏或卸载时确定性释放全部资源。
 * 模块边界：只通过 selection-translation/speech 公开契约与注入的消息/配置端口协作，不直接读写 Dexie 存储或挂载 Vue 模板；组件负责绑定按钮交互与生命周期钩子。
 */
import {ref, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import {asArrayBufferBytes} from '@/src/shared/function/arrayBufferBytes';
import type {TranslationParams} from '@/src/core/i18n';
import {normalizeLocalTtsMode, type LocalTtsMode} from '@/src/core/config/localTts';
import {normalizeSelectionTtsRate} from '@/src/core/config/selectionTts';
import {
    createSelectionTtsClientRequestId,
    createSelectionTtsContentController,
    loadBrowserSpeechVoices,
    normalizeSpeechLanguage,
    selectBrowserSpeechVoice,
} from '@/src/features/selection-translation/speech/public';
import type {VocabularyEntry} from '../learningModel';

export type VocabularySpeechPhase = 'idle' | 'requesting' | 'playing';
export type VocabularySpeechEntry = Pick<VocabularyEntry, 'id' | 'term' | 'sourceLanguage'>;

export interface UseVocabularySpeechOptions {
    findEntry: (id: string) => VocabularySpeechEntry | undefined;
    getSpeechRate: () => number;
    getTtsMode: () => LocalTtsMode | string | undefined;
    t: (key: string, params?: TranslationParams) => string;
    showToast: (message: string, durationMs?: number) => void;
    sendMessage?: (message: Record<string, unknown>) => Promise<unknown>;
    watchdogMs?: number;
}

export interface VocabularySpeechController {
    readonly playingEntryId: Ref<string>;
    readonly speechPhase: Ref<VocabularySpeechPhase>;
    toggle(entry: VocabularySpeechEntry): Promise<void>;
    stop(notifyRemote?: boolean): void;
    handleRemoteState(message: unknown): undefined;
    dispose(): void;
}

interface SelectionTtsRemoteResponse {
    success?: boolean;
    transport?: 'offscreen' | 'page';
    audioBase64?: string;
    contentType?: string;
    source?: unknown;
    synthesizedRate?: unknown;
    error?: string;
    errorCode?: string;
}

const DEFAULT_WATCHDOG_MS = 8_000;
const SPEECH_ERROR_TOAST_MS = 10_000;

function speechErrorText(cause: unknown): string {
    if (cause instanceof Error) return cause.message || cause.name;
    return String(cause || '未知错误');
}

function decodeBase64Bytes(base64: string): Uint8Array {
    const binary = atob(base64);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function clampPlaybackRate(rate: number): number {
    return Math.round(Math.min(4, Math.max(0.25, rate)) * 100) / 100;
}

/** 创建收藏词条朗读控制器，供 VocabularyBook / VocabularyStudy 等组件复用。 */
export function useVocabularySpeech(options: UseVocabularySpeechOptions): VocabularySpeechController {
    const sendMessage = options.sendMessage ?? ((message: Record<string, unknown>) => browser.runtime.sendMessage(message));
    const watchdogMs = options.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    const playingEntryId = ref('');
    const speechPhase = ref<VocabularySpeechPhase>('idle');

    const speechController = createSelectionTtsContentController({
        createClientRequestId: () => createSelectionTtsClientRequestId(),
        stopRemote: (clientRequestId) => sendMessage({type: 'selectionTtsStop', clientRequestId}),
    });

    let entryAudio: HTMLAudioElement | null = null;
    let entryAudioUrl = '';
    let entryAudioContext: AudioContext | null = null;
    let entryAudioSource: AudioBufferSourceNode | null = null;
    let entryUtterance: SpeechSynthesisUtterance | null = null;
    let speechRequestGeneration = 0;
    let entrySpeechWatchdog: number | null = null;

    function currentSpeechRate(): number {
        return normalizeSelectionTtsRate(options.getSpeechRate());
    }

    function currentTtsMode(): LocalTtsMode {
        return normalizeLocalTtsMode(options.getTtsMode());
    }

    function clearWatchdog(): void {
        if (entrySpeechWatchdog !== null) {
            window.clearTimeout(entrySpeechWatchdog);
            entrySpeechWatchdog = null;
        }
    }

    function releaseEntryAudio(): void {
        if (entryAudioSource) {
            try {
                entryAudioSource.stop();
            } catch {
                /* 音源可能已经结束 */
            }
            entryAudioSource.disconnect();
            entryAudioSource = null;
        }
        if (entryAudio) {
            entryAudio.pause();
            entryAudio.removeAttribute('src');
            entryAudio = null;
        }
        if (entryAudioUrl) {
            URL.revokeObjectURL(entryAudioUrl);
            entryAudioUrl = '';
        }
    }

    function prepareEntryAudioContext(): AudioContext | null {
        try {
            if (!entryAudioContext || entryAudioContext.state === 'closed') {
                entryAudioContext = new window.AudioContext();
            }
            // 必须在用户点击的同步调用栈内 resume；合成网络请求完成后再创建上下文会失去手势授权。
            void entryAudioContext.resume().catch(() => undefined);
            return entryAudioContext;
        } catch {
            return null;
        }
    }

    function stop(notifyRemote = true): void {
        speechRequestGeneration += 1;
        clearWatchdog();
        speechController.stop(notifyRemote);
        releaseEntryAudio();
        if (entryUtterance && 'speechSynthesis' in window) window.speechSynthesis.cancel();
        entryUtterance = null;
        playingEntryId.value = '';
        speechPhase.value = 'idle';
    }

    function startBrowserEntryUtterance(
        entry: VocabularySpeechEntry,
        voices: readonly SpeechSynthesisVoice[],
        generation: number,
        failureContext: string,
    ): boolean {
        try {
            const utterance = new SpeechSynthesisUtterance(entry.term);
            utterance.lang = normalizeSpeechLanguage(entry.sourceLanguage);
            utterance.rate = currentSpeechRate();
            utterance.voice = selectBrowserSpeechVoice(voices, utterance.lang) ?? null;
            utterance.onstart = () => {
                if (entryUtterance !== utterance) return;
                speechPhase.value = 'playing';
                clearWatchdog();
            };
            utterance.onend = () => {
                if (entryUtterance === utterance) stop(false);
            };
            utterance.onerror = (event) => {
                if (entryUtterance === utterance) {
                    stop(false);
                    options.showToast(options.t('learning.collection.speechBrowserStartFailed', {
                        error: event.error ? `：${event.error}` : '',
                        details: failureContext ? `；${failureContext}` : '',
                    }), SPEECH_ERROR_TOAST_MS);
                }
            };
            entryUtterance = utterance;
            playingEntryId.value = entry.id;
            window.speechSynthesis.speak(utterance);
            entrySpeechWatchdog = window.setTimeout(() => {
                window.speechSynthesis.cancel();
                entryUtterance = null;
                playingEntryId.value = '';
                speechPhase.value = 'idle';
                entrySpeechWatchdog = null;
                options.showToast(options.t('learning.collection.speechBrowserNotStarted', {
                    details: failureContext ? `；${failureContext}` : '',
                }), SPEECH_ERROR_TOAST_MS);
            }, watchdogMs);
            return true;
        } catch (cause) {
            if (generation === speechRequestGeneration) {
                entryUtterance = null;
                playingEntryId.value = '';
                speechPhase.value = 'idle';
                options.showToast(options.t('learning.collection.speechBrowserCallFailed', {
                    error: speechErrorText(cause),
                    details: failureContext ? `；${failureContext}` : '',
                }), SPEECH_ERROR_TOAST_MS);
            }
            return false;
        }
    }

    function speakEntryWithBrowser(
        entry: VocabularySpeechEntry,
        generation = speechRequestGeneration,
        failureContext = '',
    ): boolean {
        if (currentTtsMode() === 'local-only') {
            stop(false);
            options.showToast('本地语音生成失败，请重试');
            return false;
        }
        // 远端失败后的结束消息或 page.play 的迟到拒绝不能再停止或重复当前浏览器回退。
        speechController.stop(false);
        releaseEntryAudio();
        if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
            stop(false);
            options.showToast('当前环境无法朗读，请稍后重试。');
            return false;
        }
        const synth = window.speechSynthesis;
        const initialVoices = synth.getVoices?.() ?? [];
        if (initialVoices.length > 0 || typeof synth.addEventListener !== 'function') {
            return startBrowserEntryUtterance(entry, initialVoices, generation, failureContext);
        }
        playingEntryId.value = entry.id;
        speechPhase.value = 'requesting';
        void loadBrowserSpeechVoices(synth).then((voices) => {
            if (generation !== speechRequestGeneration || entryUtterance) return;
            startBrowserEntryUtterance(entry, voices, generation, failureContext);
        });
        return true;
    }

    async function playEntryAudioBytes(
        bytes: Uint8Array,
        contentType: string,
        generation: number,
        fallback: 'google' | 'browser',
        playbackRate: number,
    ): Promise<'playing' | 'stale' | 'fallback'> {
        const safePlaybackRate = clampPlaybackRate(playbackRate);
        if (entryAudioContext && entryAudioContext.state !== 'closed') {
            await entryAudioContext.resume();
            if (generation !== speechRequestGeneration) return 'stale';
            const encoded = new Uint8Array(bytes.byteLength);
            encoded.set(bytes);
            const buffer = await entryAudioContext.decodeAudioData(encoded.buffer as ArrayBuffer);
            if (generation !== speechRequestGeneration) return 'stale';
            const source = entryAudioContext.createBufferSource();
            source.buffer = buffer;
            if (source.playbackRate) source.playbackRate.value = safePlaybackRate;
            source.connect(entryAudioContext.destination);
            source.onended = () => {
                if (entryAudioSource === source) stop(false);
            };
            entryAudioSource = source;
            source.start();
            speechPhase.value = 'playing';
            return 'playing';
        }
        const audioUrl = URL.createObjectURL(new Blob([asArrayBufferBytes(bytes)], {type: contentType}));
        entryAudioUrl = audioUrl;
        const audio = new Audio(audioUrl);
        audio.playbackRate = safePlaybackRate;
        entryAudio = audio;
        audio.onended = () => {
            if (entryAudio === audio) stop(false);
        };
        let failureHandled = false;
        const handleFailure = (cause: unknown): void => {
            if (failureHandled || entryAudio !== audio || generation !== speechRequestGeneration) return;
            failureHandled = true;
            const entry = options.findEntry(playingEntryId.value);
            if (!entry) {
                stop(false);
                return;
            }
            // 同一次播放的 error 事件和 play() 拒绝共享一次交接；Google 音频失败后直接进入浏览器回退。
            if (fallback === 'browser') speakEntryWithBrowser(entry, generation, speechErrorText(cause));
            else void fallbackEntrySpeech(entry, generation, speechErrorText(cause));
        };
        audio.onerror = () => handleFailure(new Error(options.t('learning.collection.speechPageAudioNotStarted')));
        try {
            await audio.play();
        } catch (cause) {
            handleFailure(cause);
        }
        if (failureHandled) return 'fallback';
        if (generation !== speechRequestGeneration || entryAudio !== audio) return 'stale';
        speechPhase.value = 'playing';
        return 'playing';
    }

    async function speakEntryWithGoogle(entry: VocabularySpeechEntry, generation: number): Promise<string | null> {
        releaseEntryAudio();
        const rate = currentSpeechRate();
        const remote = speechController.beginRemoteRequest();
        try {
            const response = await sendMessage({
                type: 'selectionTtsGoogle',
                text: entry.term,
                language: normalizeSpeechLanguage(entry.sourceLanguage),
                rate,
                clientRequestId: remote.clientRequestId,
            }) as SelectionTtsRemoteResponse;
            const result = speechController.completeRemoteRequest(remote, response);
            if (generation !== speechRequestGeneration || result === 'stale') return options.t('learning.collection.speechCancelled');
            if (result === 'offscreen') {
                playingEntryId.value = entry.id;
                speechPhase.value = 'playing';
                return null;
            }
            if (result === 'page' && response.audioBase64) {
                const bytes = decodeBase64Bytes(response.audioBase64);
                const playback = await playEntryAudioBytes(bytes, response.contentType || 'audio/mpeg', generation, 'browser', rate);
                return playback === 'stale' ? options.t('learning.collection.speechCancelled') : null;
            }
            return response.error || options.t('learning.collection.speechGoogleNoAudio');
        } catch (cause) {
            speechController.rejectRemoteRequest(remote);
            return speechErrorText(cause);
        }
    }

    async function fallbackEntrySpeech(entry: VocabularySpeechEntry, generation: number, primaryError: string): Promise<void> {
        if (currentTtsMode() === 'local-only') {
            stop(false);
            options.showToast(primaryError || options.t('learning.collection.speechFailed'), SPEECH_ERROR_TOAST_MS);
            return;
        }
        const googleError = await speakEntryWithGoogle(entry, generation);
        if (googleError === null || generation !== speechRequestGeneration) return;
        const failureContext = [
            primaryError ? options.t('learning.collection.speechOnlineSynthesis', {error: primaryError}) : '',
            options.t('learning.collection.speechGoogleFallback', {error: googleError}),
        ].filter(Boolean).join('；');
        if (!speakEntryWithBrowser(entry, generation, failureContext)) {
            options.showToast(options.t('learning.collection.speechFailedDetail', {details: failureContext}), SPEECH_ERROR_TOAST_MS);
        }
    }

    async function toggle(entry: VocabularySpeechEntry): Promise<void> {
        const wasPlaying = playingEntryId.value === entry.id;
        stop();
        if (wasPlaying) return;
        prepareEntryAudioContext();
        const generation = speechRequestGeneration;
        const rate = currentSpeechRate();
        playingEntryId.value = entry.id;
        speechPhase.value = 'requesting';
        const remote = speechController.beginRemoteRequest();
        try {
            const response = await sendMessage({
                type: 'selectionTts',
                text: entry.term,
                language: normalizeSpeechLanguage(entry.sourceLanguage),
                rate,
                clientRequestId: remote.clientRequestId,
            }) as SelectionTtsRemoteResponse;
            const result = speechController.completeRemoteRequest(remote, response);
            if (result === 'stale' || generation !== speechRequestGeneration) return;
            if (result === 'offscreen') {
                speechPhase.value = 'playing';
                return;
            }
            if (result === 'failed' || !response.audioBase64) {
                const primaryError = response.error && !/取消|已取消|aborted|cancelled/iu.test(response.error)
                    ? response.error
                    : options.t('learning.collection.speechOnlineNoAudio');
                await fallbackEntrySpeech(entry, generation, primaryError);
                return;
            }
            const bytes = decodeBase64Bytes(response.audioBase64);
            const bakedRate = typeof response.synthesizedRate === 'number'
                && Number.isFinite(response.synthesizedRate)
                && response.synthesizedRate > 0
                ? response.synthesizedRate
                : (response.source === 'youdao' || response.source === 'google' ? 1 : rate);
            const effectivePlaybackRate = Math.min(4, Math.max(0.25, rate / bakedRate));
            await playEntryAudioBytes(bytes, response.contentType || 'audio/mpeg', generation, 'google', effectivePlaybackRate);
        } catch (cause) {
            const current = speechController.rejectRemoteRequest(remote);
            if (current && generation === speechRequestGeneration) {
                await fallbackEntrySpeech(
                    entry,
                    generation,
                    options.t('learning.collection.speechOnlineRequestFailed', {error: speechErrorText(cause)}),
                );
            }
        }
    }

    function handleRemoteState(message: unknown): undefined {
        const state = speechController.matchRemoteState(message);
        if (state === 'error') {
            const entry = options.findEntry(playingEntryId.value);
            if (entry) speakEntryWithBrowser(entry);
            else stop(false);
        } else if (state === 'ended' || state === 'stopped') {
            stop(false);
        }
        return undefined;
    }

    function dispose(): void {
        stop();
        if (entryAudioContext && entryAudioContext.state !== 'closed') {
            void entryAudioContext.close().catch(() => undefined);
        }
        entryAudioContext = null;
    }

    return {
        playingEntryId,
        speechPhase,
        toggle,
        stop,
        handleRemoteState,
        dispose,
    };
}
