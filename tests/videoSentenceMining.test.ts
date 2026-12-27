import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    captureVideoAudioClip,
    captureVideoFrameSnapshot,
    computeScaledDimensions,
    detectBlackBarCropRect,
    mineVideoSentence,
    toVocabularyUpsertInput,
} from '@/src/features/video-subtitle/content/videoSentenceMining';

function makeRgbaFrame(width: number, height: number, contentRect?: {x: number; y: number; w: number; h: number}): Uint8ClampedArray {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const idx = (y * width + x) * 4;
            const inside = contentRect
                && x >= contentRect.x && x < contentRect.x + contentRect.w
                && y >= contentRect.y && y < contentRect.y + contentRect.h;
            if (inside) {
                data[idx] = 200;
                data[idx + 1] = 180;
                data[idx + 2] = 160;
                data[idx + 3] = 255;
            } else {
                data[idx] = 4;
                data[idx + 1] = 4;
                data[idx + 2] = 4;
                data[idx + 3] = x === 0 && y === 0 ? 0 : 255;
            }
        }
    }
    return data;
}

function makeFakeCanvas(options: {
    ctxNull?: boolean;
    throwDraw?: boolean;
    throwGetImageData?: boolean;
    throwToDataUrl?: boolean;
    pixels?: Uint8ClampedArray;
    dataUrl?: string;
} = {}) {
    const canvas = {
        width: 0,
        height: 0,
        getContext: vi.fn(() => {
            if (options.ctxNull) return null;
            return {
                drawImage: vi.fn(() => {
                    if (options.throwDraw) throw new Error('draw failed');
                }),
                getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
                    if (options.throwGetImageData) throw new DOMException('Tainted canvas', 'SecurityError');
                    return {data: options.pixels ?? makeRgbaFrame(w, h, {x: 0, y: 0, w, h})};
                }),
            };
        }),
        toDataURL: vi.fn(() => {
            if (options.throwToDataUrl) throw new DOMException('Tainted canvas', 'SecurityError');
            return options.dataUrl ?? 'data:image/jpeg;base64,ZmFrZQ==';
        }),
    };
    return canvas as unknown as HTMLCanvasElement;
}

class FakeMediaRecorder {
    state: RecordingState = 'inactive';
    mimeType: string;
    ondataavailable: ((event: BlobEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onstop: (() => void) | null = null;
    throwOnStart = false;
    throwOnStop = false;
    emitDataOnStop: Blob | null = new Blob(['audio-bytes'], {type: 'audio/webm'});

    constructor(public readonly stream: MediaStream, options?: MediaRecorderOptions) {
        this.mimeType = options?.mimeType ?? '';
    }

    start = vi.fn(() => {
        if (this.throwOnStart) throw new Error('start failed');
        this.state = 'recording';
    });

    stop = vi.fn(() => {
        if (this.throwOnStop) throw new Error('stop failed');
        this.state = 'inactive';
        if (this.emitDataOnStop) {
            this.ondataavailable?.({data: this.emitDataOnStop} as BlobEvent);
        }
        this.onstop?.();
    });
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('videoSentenceMining frame snapshot & black-bar crop', () => {
    it('computes aspect-preserving scaled dimensions without upscaling', () => {
        expect(computeScaledDimensions(1920, 1080, 1280, 720)).toEqual({width: 1280, height: 720});
        expect(computeScaledDimensions(640, 360, 1280, 720)).toEqual({width: 640, height: 360});
        expect(computeScaledDimensions(1920, 1080, 0, 0)).toEqual({width: 1920, height: 1080});
    });

    it('detects letterbox/pillarbox black bars and falls back safely on all-black or invalid buffers', () => {
        expect(detectBlackBarCropRect(new Uint8ClampedArray(0), 0, 0)).toEqual({x: 0, y: 0, width: 0, height: 0});
        expect(detectBlackBarCropRect(new Uint8ClampedArray(4), 4, 4)).toEqual({x: 0, y: 0, width: 4, height: 4});

        const letterboxed = makeRgbaFrame(10, 8, {x: 2, y: 1, w: 6, h: 5});
        expect(detectBlackBarCropRect(letterboxed, 10, 8)).toEqual({x: 2, y: 1, width: 6, height: 5});

        // High-resolution frame exercises adaptive stride sampling accurately
        const hdLetterboxed = makeRgbaFrame(320, 180, {x: 20, y: 18, w: 280, h: 144});
        expect(detectBlackBarCropRect(hdLetterboxed, 320, 180)).toEqual({x: 20, y: 18, width: 280, height: 144});

        const allBlack = makeRgbaFrame(6, 6);
        expect(detectBlackBarCropRect(allBlack, 6, 6)).toEqual({x: 0, y: 0, width: 6, height: 6});
    });

    it('captures scaled/cropped snapshots and degrades cleanly on unready video or tainted cross-origin canvas', () => {
        expect(captureVideoFrameSnapshot(null)).toMatchObject({dataUrl: null, error: 'video-not-ready'});
        const unready = {videoWidth: 0, videoHeight: 0} as HTMLVideoElement;
        expect(captureVideoFrameSnapshot(unready)).toMatchObject({dataUrl: null, error: 'video-not-ready'});

        const video = {videoWidth: 10, videoHeight: 8} as HTMLVideoElement;

        // No 2d context
        expect(captureVideoFrameSnapshot(video, {
            createCanvas: () => makeFakeCanvas({ctxNull: true}),
        })).toMatchObject({dataUrl: null, error: 'canvas-context-unavailable'});

        // drawImage throws
        expect(captureVideoFrameSnapshot(video, {
            createCanvas: () => makeFakeCanvas({throwDraw: true}),
        })).toMatchObject({dataUrl: null, tainted: true, error: 'draw-failed'});

        // getImageData throws (tainted cross-origin)
        expect(captureVideoFrameSnapshot(video, {
            createCanvas: () => makeFakeCanvas({throwGetImageData: true}),
        })).toMatchObject({dataUrl: null, tainted: true, error: 'tainted-canvas'});

        // toDataURL throws when trimBlackBars is false
        expect(captureVideoFrameSnapshot(video, {
            trimBlackBars: false,
            createCanvas: () => makeFakeCanvas({throwToDataUrl: true}),
        })).toMatchObject({dataUrl: null, tainted: true, error: 'tainted-canvas'});

        // Black-bar crop succeeds
        const canvases = [
            makeFakeCanvas({pixels: makeRgbaFrame(10, 8, {x: 1, y: 2, w: 8, h: 4})}),
            makeFakeCanvas({dataUrl: 'data:image/jpeg;base64,Y3JvcA=='}),
        ];
        let call = 0;
        const cropped = captureVideoFrameSnapshot(video, {createCanvas: () => canvases[call++]});
        expect(cropped).toEqual({
            dataUrl: 'data:image/jpeg;base64,Y3JvcA==',
            width: 8,
            height: 4,
            tainted: false,
            cropped: true,
        });

        // Cropped canvas lacks 2d context -> gracefully falls back to uncropped canvas
        const fallbackCanvases = [
            makeFakeCanvas({pixels: makeRgbaFrame(10, 8, {x: 1, y: 2, w: 8, h: 4})}),
            makeFakeCanvas({ctxNull: true}),
        ];
        let fbCall = 0;
        const uncroppedFallback = captureVideoFrameSnapshot(video, {createCanvas: () => fallbackCanvases[fbCall++]});
        expect(uncroppedFallback).toMatchObject({width: 10, height: 8, cropped: false, tainted: false});

        // No black bars + default document.createElement('canvas')
        vi.stubGlobal('document', {createElement: () => makeFakeCanvas()});
        const direct = captureVideoFrameSnapshot(video);
        expect(direct).toMatchObject({width: 10, height: 8, cropped: false, tainted: false});
    });
});

describe('videoSentenceMining audio capture & card packaging', () => {
    it('captures audio clips when supported and degrades cleanly on DRM/unsupported environments', async () => {
        vi.useFakeTimers();

        expect(await captureVideoAudioClip(null, 1000)).toMatchObject({blob: null, unavailableReason: 'invalid-audio-range'});
        expect(await captureVideoAudioClip({} as HTMLMediaElement, 0)).toMatchObject({blob: null, unavailableReason: 'invalid-audio-range'});
        expect(await captureVideoAudioClip({} as HTMLMediaElement, 1000)).toMatchObject({blob: null, unavailableReason: 'capture-stream-unsupported'});

        const fakeStream = {getAudioTracks: () => [{kind: 'audio'}]} as unknown as MediaStream;
        const mediaWithMoz = {mozCaptureStream: () => fakeStream} as unknown as HTMLMediaElement;

        // No MediaRecorder global
        vi.stubGlobal('MediaRecorder', undefined);
        expect(await captureVideoAudioClip(mediaWithMoz, 1000)).toMatchObject({blob: null, unavailableReason: 'media-recorder-unsupported'});

        // DRM / captureStream throws
        const drmVideo = {captureStream: () => { throw new DOMException('DRM', 'SecurityError'); }} as unknown as HTMLMediaElement;
        expect(await captureVideoAudioClip(drmVideo, 1000, {
            createMediaRecorder: (s, o) => new FakeMediaRecorder(s, o) as unknown as MediaRecorder,
        })).toMatchObject({blob: null, unavailableReason: 'drm-or-capture-blocked'});

        // No audio tracks -> stops raw video tracks
        const stopSilentVideo = vi.fn();
        const silentVideo = {
            captureStream: () => ({
                getAudioTracks: () => [],
                getTracks: () => [{kind: 'video', stop: stopSilentVideo}],
            }),
        } as unknown as HTMLMediaElement;
        expect(await captureVideoAudioClip(silentVideo, 1000, {
            createMediaRecorder: (s, o) => new FakeMediaRecorder(s, o) as unknown as MediaRecorder,
        })).toMatchObject({blob: null, unavailableReason: 'no-audio-track'});
        expect(stopSilentVideo).toHaveBeenCalledTimes(1);

        // Stops unused video tracks immediately and stops audio tracks + clears recorder handlers on every exit
        const makeTrackedStream = () => {
            const audioStop = vi.fn();
            const videoStop = vi.fn();
            const audioTrack = {kind: 'audio', stop: audioStop};
            const videoTrack = {kind: 'video', stop: videoStop};
            const stream = {
                getAudioTracks: () => [audioTrack],
                getVideoTracks: () => [videoTrack],
                getTracks: () => [audioTrack, videoTrack],
            } as unknown as MediaStream;
            return {stream, audioStop, videoStop};
        };

        const initFail = makeTrackedStream();
        expect(await captureVideoAudioClip({captureStream: () => initFail.stream} as unknown as HTMLMediaElement, 1000, {
            createMediaRecorder: () => { throw new Error('unsupported mime'); },
        })).toMatchObject({blob: null, unavailableReason: 'recorder-init-failed'});
        expect(initFail.videoStop).toHaveBeenCalled();
        expect(initFail.audioStop).toHaveBeenCalledTimes(1);

        const startFail = makeTrackedStream();
        let startFailRec!: FakeMediaRecorder;
        expect(await captureVideoAudioClip({captureStream: () => startFail.stream} as unknown as HTMLMediaElement, 1000, {
            createMediaRecorder: (s, o) => {
                startFailRec = new FakeMediaRecorder(s, o);
                startFailRec.throwOnStart = true;
                return startFailRec as unknown as MediaRecorder;
            },
        })).toMatchObject({blob: null, unavailableReason: 'recorder-start-failed'});
        expect(startFail.videoStop).toHaveBeenCalled();
        expect(startFail.audioStop).toHaveBeenCalledTimes(1);
        expect(startFailRec.ondataavailable).toBeNull();
        expect(startFailRec.onerror).toBeNull();
        expect(startFailRec.onstop).toBeNull();

        // Abort while recorder.stop() throws hits settled guard inside finish() without changing result
        const abortStopFail = new AbortController();
        const abortStopPromise = captureVideoAudioClip(mediaWithMoz, 500, {
            signal: abortStopFail.signal,
            createMediaRecorder: (s, o) => {
                const r = new FakeMediaRecorder(s, o);
                r.throwOnStop = true;
                return r as unknown as MediaRecorder;
            },
        });
        abortStopFail.abort();
        expect(await abortStopPromise).toMatchObject({blob: null, unavailableReason: 'aborted'});

        // Recorder init throws
        expect(await captureVideoAudioClip(mediaWithMoz, 1000, {
            createMediaRecorder: () => { throw new Error('unsupported mime'); },
        })).toMatchObject({blob: null, unavailableReason: 'recorder-init-failed'});

        // Already-aborted signal
        const preAborted = new AbortController();
        preAborted.abort();
        expect(await captureVideoAudioClip(mediaWithMoz, 1000, {
            signal: preAborted.signal,
            createMediaRecorder: (s, o) => new FakeMediaRecorder(s, o) as unknown as MediaRecorder,
        })).toMatchObject({blob: null, unavailableReason: 'aborted'});

        // Recorder start throws
        expect(await captureVideoAudioClip(mediaWithMoz, 1000, {
            createMediaRecorder: (s, o) => {
                const r = new FakeMediaRecorder(s, o);
                r.throwOnStart = true;
                return r as unknown as MediaRecorder;
            },
        })).toMatchObject({blob: null, unavailableReason: 'recorder-start-failed'});

        // Recorder stop throws
        const stopErrPromise = captureVideoAudioClip(mediaWithMoz, 500, {
            createMediaRecorder: (s, o) => {
                const r = new FakeMediaRecorder(s, o);
                r.throwOnStop = true;
                return r as unknown as MediaRecorder;
            },
        });
        vi.advanceTimersByTime(500);
        expect(await stopErrPromise).toMatchObject({blob: null, unavailableReason: 'recorder-stop-failed'});

        // Recorder error event
        let activeRecorder!: FakeMediaRecorder;
        const errPromise = captureVideoAudioClip(mediaWithMoz, 500, {
            createMediaRecorder: (s, o) => {
                activeRecorder = new FakeMediaRecorder(s, o);
                return activeRecorder as unknown as MediaRecorder;
            },
        });
        activeRecorder.onerror?.(new Event('error'));
        expect(await errPromise).toMatchObject({blob: null, unavailableReason: 'recorder-error'});

        // Empty audio clip
        const emptyPromise = captureVideoAudioClip(mediaWithMoz, 500, {
            createMediaRecorder: (s, o) => {
                const r = new FakeMediaRecorder(s, o);
                r.emitDataOnStop = null;
                return r as unknown as MediaRecorder;
            },
        });
        vi.advanceTimersByTime(500);
        expect(await emptyPromise).toMatchObject({blob: null, unavailableReason: 'empty-audio-clip'});

        // Abort mid-recording & inactive-state stopRecorder + empty chunk branch
        const midAbort = new AbortController();
        let abortRecorder!: FakeMediaRecorder;
        const abortPromise = captureVideoAudioClip(mediaWithMoz, 2000, {
            signal: midAbort.signal,
            createMediaRecorder: (s, o) => {
                abortRecorder = new FakeMediaRecorder(s, o);
                return abortRecorder as unknown as MediaRecorder;
            },
        });
        abortRecorder.ondataavailable?.({data: new Blob([], {type: 'audio/webm'})} as BlobEvent);
        abortRecorder.state = 'inactive';
        midAbort.abort();
        abortRecorder.onerror?.(new Event('error'));
        expect(await abortPromise).toMatchObject({blob: null, unavailableReason: 'aborted'});

        // Successful clip using global MediaRecorder & MediaStream
        vi.stubGlobal('MediaStream', class { constructor(public tracks: MediaStreamTrack[]) {} });
        vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
        const okPromise = captureVideoAudioClip(mediaWithMoz, 1200, {mimeType: 'audio/webm'});
        vi.advanceTimersByTime(1200);
        const okClip = await okPromise;
        expect(okClip.blob).toBeInstanceOf(Blob);
        expect(okClip.mimeType).toBe('audio/webm');
        expect(okClip.durationMs).toBe(1200);
    });

    it('packages MinedVideoSentenceCard and VocabularyUpsertInput cleanly', async () => {
        vi.useFakeTimers();
        const fakeStream = {getAudioTracks: () => [{kind: 'audio'}]} as unknown as MediaStream;
        const video = {
            tagName: 'VIDEO',
            videoWidth: 10,
            videoHeight: 8,
            duration: 10,
            captureStream: () => fakeStream,
        } as unknown as HTMLVideoElement;

        const miningPromise = mineVideoSentence({
            video,
            source: '  Hello world!  ',
            translation: '  你好世界！ ',
            cueStartMs: 1000,
            cueEndMs: 3000,
            padMs: 250,
            videoTitle: 'Demo Video',
            videoUrl: 'https://www.youtube.com/watch?v=abc123',
            platform: 'youtube',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            previousText: 'Prev line.',
            nextText: 'Next line.',
            word: 'world',
            definition: 'the earth',
        }, {
            captureScreenshot: true,
            captureAudio: true,
            screenshotOptions: {createCanvas: () => makeFakeCanvas()},
            audioOptions: {
                createMediaRecorder: (s, o) => new FakeMediaRecorder(s, o) as unknown as MediaRecorder,
            },
            now: () => 1_700_000_000_000,
        });

        vi.advanceTimersByTime(2500);
        const card = await miningPromise;

        expect(card.id).toBe('fr-mined-youtube-750-3250-1700000000000');
        expect(card.startMs).toBe(750);
        expect(card.endMs).toBe(3250);
        expect(card.screenshot?.dataUrl).toBe('data:image/jpeg;base64,ZmFrZQ==');
        expect(card.audioClip?.blob).toBeInstanceOf(Blob);
        expect(card.vocabularyInput).toEqual({
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            term: 'world',
            kind: 'expression',
            translation: '你好世界！',
            note: 'world: the earth',
            context: {
                text: 'Prev line.\nHello world!\nNext line.',
                sourceUrl: 'https://www.youtube.com/watch?v=abc123',
                pageTitle: 'Demo Video',
                video: {platform: 'youtube', startMs: 750, endMs: 3250},
            },
        });

        // Sentence-only card without screenshot/audio and unknown duration
        const audioOnlyCard = await mineVideoSentence({
            video: {tagName: 'AUDIO', duration: Number.NaN} as unknown as HTMLAudioElement,
            source: 'Just a sentence.',
            translation: '只是一句话。',
            cueStartMs: 100,
            cueEndMs: 900,
            videoTitle: 'Podcast',
            platform: 'web',
            definition: 'contextual note',
        }, {captureScreenshot: false, captureAudio: false, now: () => 42});
        expect(audioOnlyCard.screenshot).toBeNull();
        expect(audioOnlyCard.audioClip).toBeNull();
        expect(audioOnlyCard.startMs).toBe(0);
        expect(audioOnlyCard.endMs).toBe(1150);
        expect(audioOnlyCard.vocabularyInput.kind).toBe('sentence');
        expect(audioOnlyCard.vocabularyInput.note).toBe('contextual note');

        // Word without definition branch & default options.now / empty definition
        const wordOnlyInput = toVocabularyUpsertInput({
            source: 'Sentence.',
            translation: '翻译',
            startMs: 0,
            endMs: 1000,
            videoTitle: 'T',
            platform: 'web',
            word: 'term',
        });
        expect(wordOnlyInput.note).toBe('term');

        const defaultNowCard = await mineVideoSentence({
            video: null,
            source: 'Plain line',
            translation: '普通句',
            cueStartMs: 0,
            cueEndMs: 1000,
            videoTitle: 'NoVideo',
            platform: 'web',
        });
        expect(defaultNowCard.minedAt).toBeGreaterThan(0);
        expect(defaultNowCard.vocabularyInput.note).toBe('');
    });
});
