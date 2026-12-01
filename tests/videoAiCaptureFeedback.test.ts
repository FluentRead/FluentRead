import {describe, expect, it} from 'vitest';
import {VideoAiCaptureFeedback} from '@/src/features/video-subtitle/content/video-ai/captureFeedback';

describe('AI capture feedback shared by the player and menu', () => {
    it('keeps the last window on failure, but never reuses its error or counters for the next session', () => {
        const feedback = new VideoAiCaptureFeedback();
        const idle = {...feedback.progress};
        expect(feedback.phase).toBe('idle');
        feedback.reset('capturing');
        const lastWindow = {phase: 'transcribing', progress: .5, durationMs: 8_000,
            capturedMs: 8_000, transcribedMs: 4_000, windowIndex: 1, windowCount: 2} as const;
        feedback.updateProgress(lastWindow);
        expect(feedback.phase).toBe('transcribing');
        expect(feedback.progress.captureMode).toBe('realtime-scan');
        feedback.updateProgress({...lastWindow, captureMode: 'fast-decode'});
        feedback.fail('video.aiYoutubeAudioUnavailable', false);
        expect(feedback.progress).toEqual({...lastWindow, phase: 'error', progress: 0, captureMode: 'fast-decode'});
        expect(feedback.error).toBe('video.aiYoutubeAudioUnavailable');

        feedback.reset('capturing');
        expect(feedback.error).toBe('');
        expect(feedback.progress).toEqual({...idle, phase: 'capturing', captureMode: 'realtime-scan'});
        feedback.updateProgress({...lastWindow, phase: 'ready', captureMode: undefined});
        expect(feedback.progress.captureMode).toBeUndefined();
        feedback.reset('idle');
        expect(feedback.progress).toEqual(idle);
    });

    it.each([
        [true, '没有可复制的音频源', '暂时无法生成 AI 字幕，可尝试打开帖子或刷新页面后重试'],
        [false, '没有可复制的音频源', '没有可复制的音频源'],
        [true, 'Audio data unavailable', '当前视频音频格式暂不支持，请重试或使用桌面版 Chrome/Edge'],
    ] as const)('keeps the right site feedback for X=%s: %s', (isX, message, expected) => {
        const feedback = new VideoAiCaptureFeedback();
        feedback.fail(message, isX);
        expect(feedback.error).toBe(expected);
        expect(feedback.phase).toBe('error');
    });
});
