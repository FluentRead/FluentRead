/**
 * @file src/features/document-translation/services/readAlongController.ts
 * 文件职责：编排文档阅读器侧的听读同步（Read-Along）播放会话，经轻量 runtime.Port 与 Offscreen 流式播放器交互并协调跨文档 CSS.highlights 高亮。
 * 主要内容：管理句队列、播放代次（generation）、Ahead=2 轻量指令预取、暂停/继续/上一句/下一句/倍速与停止控制；接收 Offscreen 回传的 ~100 B JSON SpeechProgress 与状态事件驱动句/词高亮及不抢滚动的视口跟随；当本地 Kokoro 模型未下载或当前语言不支持时平滑回退至注入的 Web Speech 端口；卸载与切换章节时完整释放端口与高亮。
 * 模块边界：不直接访问 AudioContext、ONNX Worker 或浏览器的全局 window.speechSynthesis，外部传输与语音回退均通过显式端口注入以便确定性单测覆盖。
 */

import {
    parseReadAlongPortEvent,
    type ReadAlongPortCommand,
    type ReadAlongPortEvent,
} from '@/src/core/messaging/offscreen';
import {boundarySpeechProgress, type SpeechProgress} from '@/src/core/tts/speechProgress';
import {LOCAL_TTS_LANGUAGE_UNSUPPORTED_CODE, LOCAL_TTS_MODEL_NOT_DOWNLOADED_CODE} from '@/src/features/local-tts/protocol';
import {
    normalizeReadAlongRate,
    stepReadAlongIndex,
    type ReadAlongBackendLabel,
    type ReadAlongPhase,
    type ReadAlongStateSnapshot,
    type ReadAlongTrack,
    type ReadAlongUtterance,
} from '../core/readAlong';
import type {ReadAlongHighlighter} from '../ui/readAlongHighlight';

export interface ReadAlongPortLike {
    postMessage(message: ReadAlongPortCommand): void;
    onMessage: {
        addListener(listener: (message: unknown) => void): void;
        removeListener(listener: (message: unknown) => void): void;
    };
    onDisconnect: {
        addListener(listener: () => void): void;
        removeListener(listener: () => void): void;
    };
    disconnect(): void;
}

export interface ReadAlongFallbackCallbacks {
    readonly onStart: () => void;
    readonly onBoundary: (charIndex: number) => void;
    readonly onEnd: () => void;
    readonly onError: (message: string) => void;
}

export interface ReadAlongControllerPorts {
    readonly sessionId: string;
    readonly connectPort?: () => ReadAlongPortLike | null;
    readonly fallbackSpeak?: (
        utterance: ReadAlongUtterance,
        rate: number,
        callbacks: ReadAlongFallbackCallbacks,
    ) => () => void;
    readonly highlighter: Pick<ReadAlongHighlighter, 'highlight' | 'clear' | 'scrollToActive'>;
    readonly onStateChange?: (snapshot: ReadAlongStateSnapshot) => void;
    readonly onFollowPausedChange?: (paused: boolean) => void;
}

export interface ReadAlongController {
    getState(): ReadAlongStateSnapshot;
    setQueue(queue: readonly ReadAlongUtterance[]): void;
    setTrack(track: ReadAlongTrack): void;
    setRate(rate: number): void;
    setFollowViewport(enabled: boolean): void;
    markUserScrollInterrupt(): void;
    returnToActive(): boolean;
    play(startIndex?: number): void;
    pause(): void;
    resume(): void;
    stop(): void;
    step(delta: -1 | 1): void;
    dispose(): void;
}

const PREFETCH_AHEAD_UTTERANCES = 2;

export function createReadAlongController(ports: ReadAlongControllerPorts): ReadAlongController {
    let queue: ReadAlongUtterance[] = [];
    let track: ReadAlongTrack = 'bilingual-alternating';
    let rate = 1;
    let followViewport = true;
    let userScrollPaused = false;
    let phase: ReadAlongPhase = 'idle';
    let activeIndex = 0;
    let generation = 0;
    let progress: SpeechProgress | undefined;
    let backendLabel: ReadAlongBackendLabel | undefined;
    let errorMessage: string | undefined;
    let port: ReadAlongPortLike | null = null;
    let cancelFallback: (() => void) | null = null;
    let enqueuedUpTo = -1;
    let disposed = false;

    const getActiveUtterance = (): ReadAlongUtterance | undefined => queue[activeIndex];

    const getState = (): ReadAlongStateSnapshot => ({
        phase,
        track,
        rate,
        followViewport,
        activeIndex: queue.length > 0 ? activeIndex : -1,
        totalCount: queue.length,
        ...(getActiveUtterance() ? {activeUtterance: getActiveUtterance()} : {}),
        ...(progress ? {progress} : {}),
        ...(backendLabel ? {backendLabel} : {}),
        ...(errorMessage ? {errorMessage} : {}),
    });

    const emitState = () => {
        if (!disposed) ports.onStateChange?.(getState());
    };

    const setUserScrollPaused = (next: boolean) => {
        if (userScrollPaused === next) return;
        userScrollPaused = next;
        if (!disposed) ports.onFollowPausedChange?.(next);
    };

    const highlightCurrent = (shouldFollow: boolean) => {
        const utterance = getActiveUtterance()!;
        ports.highlighter.highlight(
            {
                segmentIndex: utterance.segmentIndex,
                role: utterance.role,
                sentenceText: utterance.text,
                ...(progress ? {progress} : {}),
            },
            {followViewport: shouldFollow && followViewport && !userScrollPaused},
        );
    };

    const stopFallback = () => {
        const stopFn = cancelFallback;
        cancelFallback = null;
        stopFn?.();
    };

    const handlePortMessage = (raw: unknown) => {
        if (disposed) return;
        let event: ReadAlongPortEvent;
        try {
            event = parseReadAlongPortEvent(raw);
        } catch {
            return;
        }
        if (event.sessionId !== ports.sessionId || event.generation !== generation) return;
        if (event.type === 'READ_ALONG_PROGRESS') {
            const idx = queue.findIndex(item => item.utteranceId === event.utteranceId);
            if (idx >= 0 && idx !== activeIndex) {
                activeIndex = idx;
                progress = event.progress;
                highlightCurrent(true);
                enqueueAhead();
            } else {
                progress = event.progress;
                highlightCurrent(false);
            }
            emitState();
            return;
        }

        if (event.backend === 'webgpu') backendLabel = 'kokoro-webgpu';
        else if (event.backend === 'wasm') backendLabel = 'kokoro-wasm';

        if (event.phase === 'playing') {
            phase = 'playing';
            errorMessage = undefined;
            if (event.activeUtteranceId) {
                const idx = queue.findIndex(item => item.utteranceId === event.activeUtteranceId);
                if (idx >= 0) activeIndex = idx;
            }
            highlightCurrent(true);
            enqueueAhead();
            emitState();
            return;
        }
        if (event.phase === 'buffering' || event.phase === 'preparing') {
            phase = event.phase;
            emitState();
            return;
        }
        if (event.phase === 'paused') {
            phase = 'paused';
            emitState();
            return;
        }
        if (event.phase === 'ended') {
            if (activeIndex + 1 < queue.length) {
                activeIndex += 1;
                progress = undefined;
                highlightCurrent(true);
                enqueueAhead();
                emitState();
            } else {
                phase = 'idle';
                progress = undefined;
                ports.highlighter.clear();
                emitState();
            }
            return;
        }
        if (event.phase === 'error') {
            const canFallback = Boolean(ports.fallbackSpeak) && (
                event.errorCode === LOCAL_TTS_MODEL_NOT_DOWNLOADED_CODE
                || event.errorCode === LOCAL_TTS_LANGUAGE_UNSUPPORTED_CODE
            );
            if (canFallback) {
                disconnectPort();
                startFallbackAt(activeIndex);
                return;
            }
            phase = 'error';
            errorMessage = event.error || '朗读失败';
            emitState();
            return;
        }
        phase = 'idle';
        progress = undefined;
        ports.highlighter.clear();
        emitState();
    };

    const handlePortDisconnect = () => {
        port = null;
    };

    const disconnectPort = () => {
        if (!port) return;
        const current = port;
        port = null;
        current.onMessage.removeListener(handlePortMessage);
        current.onDisconnect.removeListener(handlePortDisconnect);
        try { current.disconnect(); } catch { /* 已断开端口无需重复抛错 */ }
    };

    const ensurePort = (): ReadAlongPortLike | null => {
        if (port) return port;
        const next = ports.connectPort?.() ?? null;
        if (!next) return null;
        next.onMessage.addListener(handlePortMessage);
        next.onDisconnect.addListener(handlePortDisconnect);
        port = next;
        return next;
    };

    const enqueueAhead = () => {
        if (!port || phase === 'paused' || phase === 'idle' || phase === 'error') return;
        const limit = Math.min(queue.length - 1, activeIndex + PREFETCH_AHEAD_UTTERANCES - 1);
        for (let idx = Math.max(activeIndex, enqueuedUpTo + 1); idx <= limit; idx += 1) {
            const utterance = queue[idx]!;
            enqueuedUpTo = idx;
            port.postMessage({
                type: 'READ_ALONG_ENQUEUE',
                sessionId: ports.sessionId,
                generation,
                utteranceId: utterance.utteranceId,
                text: utterance.text,
                language: utterance.language,
                speed: rate,
            });
        }
    };

    const startFallbackAt = (index: number) => {
        stopFallback();
        const utterance = queue[index];
        if (!utterance || !ports.fallbackSpeak) {
            phase = 'idle';
            progress = undefined;
            ports.highlighter.clear();
            emitState();
            return;
        }
        const currentGeneration = generation;
        activeIndex = index;
        backendLabel = 'web-speech';
        errorMessage = undefined;
        progress = undefined;
        phase = 'preparing';
        highlightCurrent(true);
        emitState();

        cancelFallback = ports.fallbackSpeak(utterance, rate, {
            onStart: () => {
                if (disposed || generation !== currentGeneration) return;
                phase = 'playing';
                emitState();
            },
            onBoundary: (charIndex) => {
                if (disposed || generation !== currentGeneration) return;
                const nextProgress = boundarySpeechProgress(utterance.text, charIndex, 1);
                if (nextProgress) {
                    progress = nextProgress;
                    highlightCurrent(false);
                    emitState();
                }
            },
            onEnd: () => {
                if (disposed || generation !== currentGeneration) return;
                cancelFallback = null;
                if (activeIndex + 1 < queue.length) {
                    startFallbackAt(activeIndex + 1);
                } else {
                    phase = 'idle';
                    progress = undefined;
                    ports.highlighter.clear();
                    emitState();
                }
            },
            onError: (message) => {
                if (disposed || generation !== currentGeneration) return;
                cancelFallback = null;
                phase = 'error';
                errorMessage = message;
                emitState();
            },
        });
    };

    const startFromIndex = (index: number) => {
        if (disposed || queue.length === 0) return;
        const clamped = Math.max(0, Math.min(queue.length - 1, index));
        stopFallback();
        generation += 1;
        activeIndex = clamped;
        enqueuedUpTo = clamped - 1;
        progress = undefined;
        errorMessage = undefined;

        const connected = ensurePort();
        if (connected) {
            phase = 'buffering';
            highlightCurrent(true);
            enqueueAhead();
            emitState();
            return;
        }
        startFallbackAt(clamped);
    };

    const stop = () => {
        generation += 1;
        stopFallback();
        if (port) {
            try {
                port.postMessage({
                    type: 'READ_ALONG_CONTROL',
                    sessionId: ports.sessionId,
                    action: 'stop',
                    generation,
                });
            } catch {
                // 端口关闭时直接清理状态。
            }
        }
        phase = 'idle';
        progress = undefined;
        errorMessage = undefined;
        enqueuedUpTo = -1;
        setUserScrollPaused(false);
        ports.highlighter.clear();
        emitState();
    };

    return {
        getState,
        setQueue(nextQueue) {
            stop();
            queue = [...nextQueue];
            activeIndex = 0;
            emitState();
        },
        setTrack(nextTrack) {
            if (track === nextTrack) return;
            track = nextTrack;
            emitState();
        },
        setRate(nextRate) {
            rate = normalizeReadAlongRate(nextRate);
            if (port && (phase === 'playing' || phase === 'paused' || phase === 'buffering')) {
                port.postMessage({
                    type: 'READ_ALONG_CONTROL',
                    sessionId: ports.sessionId,
                    action: 'set-rate',
                    generation,
                    rate,
                });
            }
            emitState();
        },
        setFollowViewport(enabled) {
            followViewport = enabled;
            if (enabled) setUserScrollPaused(false);
            emitState();
        },
        markUserScrollInterrupt() {
            if (followViewport && (phase === 'playing' || phase === 'buffering')) {
                setUserScrollPaused(true);
            }
        },
        returnToActive() {
            setUserScrollPaused(false);
            followViewport = true;
            const scrolled = ports.highlighter.scrollToActive();
            emitState();
            return scrolled;
        },
        play(startIndex) {
            startFromIndex(startIndex ?? activeIndex);
        },
        pause() {
            if (phase !== 'playing' && phase !== 'buffering' && phase !== 'preparing') return;
            if (port) {
                port.postMessage({
                    type: 'READ_ALONG_CONTROL',
                    sessionId: ports.sessionId,
                    action: 'pause',
                    generation,
                });
            } else {
                stopFallback();
            }
            phase = 'paused';
            emitState();
        },
        resume() {
            if (phase !== 'paused') return;
            if (port) {
                port.postMessage({
                    type: 'READ_ALONG_CONTROL',
                    sessionId: ports.sessionId,
                    action: 'resume',
                    generation,
                });
                phase = 'playing';
                emitState();
                return;
            }
            startFallbackAt(activeIndex);
        },
        stop,
        step(delta) {
            const target = stepReadAlongIndex(activeIndex, delta, queue.length);
            if (target < 0) return;
            if (phase === 'idle') {
                activeIndex = target;
                highlightCurrent(true);
                emitState();
                return;
            }
            startFromIndex(target);
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            stopFallback();
            disconnectPort();
            ports.highlighter.clear();
        },
    };
}
