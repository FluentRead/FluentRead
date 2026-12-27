/**
 * @file tests/videoLocalMediaTranscription.test.ts
 * 文件职责：验证本地音视频导入校验、Web Audio 16 kHz PCM 解码切片、离线 Whisper/Qwen3 转写会话、并发翻译及多格式导出。
 * 主要内容：覆盖 mediaValidation、audioDecoder 与 transcriptionService 全部正常与异常分支，验证取消信号释放后台推理流、防迟到回写、失败补译以及 SRT/WebVTT/Markdown 导出契约。
 * 模块边界：仅注入解码、消息传输与翻译端口，不依赖真实浏览器音频硬件或远程翻译接口。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    classifyLocalMediaKind,
    formatMediaBytes,
    formatMediaTimestamp,
    MAX_LOCAL_MEDIA_DURATION_SECONDS,
    MAX_LOCAL_MEDIA_FILE_BYTES,
    validateLocalMediaFile,
} from '@/src/features/video-subtitle/local-media/mediaValidation';
import {
    decodeLocalMediaToPcm16k,
    sliceLocalMediaWindows,
} from '@/src/features/video-subtitle/local-media/audioDecoder';
import {
    buildLocalMediaExport,
    LocalMediaTranscriptionSession,
    type LocalMediaSessionSnapshot,
} from '@/src/features/video-subtitle/local-media/transcriptionService';
import {isVideoAiAmbientSilence, measureVideoAiSpeechActivity, VIDEO_AI_SAMPLE_RATE} from '@/src/features/video-subtitle/content/video-ai/audioWindow';

afterEach(() => {
    vi.unstubAllGlobals();
});

function makeSpeechPcm(seconds: number, sampleRate = VIDEO_AI_SAMPLE_RATE): Float32Array {
    const length = Math.round(seconds * sampleRate);
    const pcm = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
        pcm[i] = Math.sin((i / sampleRate) * 440 * Math.PI * 2) * 0.25;
    }
    return pcm;
}

function makeAudioBuffer(pcm: Float32Array, sampleRate = VIDEO_AI_SAMPLE_RATE, channels = 1, durationOverride?: number): AudioBuffer {
    const duration = durationOverride ?? pcm.length / sampleRate;
    return {
        duration,
        length: pcm.length,
        numberOfChannels: channels,
        sampleRate,
        getChannelData: () => pcm,
    } as unknown as AudioBuffer;
}

describe('本地音视频格式校验与格式化', () => {
    it('校验支持的音视频扩展名、MIME、空文件与体积上限', () => {
        expect(classifyLocalMediaKind({name: 'talk.MP4', type: 'video/mp4'})).toBe('video');
        expect(classifyLocalMediaKind({name: 'clip.webm', type: 'audio/webm'})).toBe('audio');
        expect(classifyLocalMediaKind({name: 'song.mp3', type: 'audio/mpeg'})).toBe('audio');
        expect(classifyLocalMediaKind({name: 'podcast.m4a', type: ''})).toBe('audio');
        expect(classifyLocalMediaKind({name: 'movie.mp4', type: 'application/octet-stream'})).toBe('video');
        expect(classifyLocalMediaKind({name: 'noext', type: 'audio/flac; codecs=flac'})).toBe('audio');
        expect(classifyLocalMediaKind({name: 'notes.mp4', type: 'text/plain'})).toBeNull();
        expect(classifyLocalMediaKind({name: 'weird.txt', type: 'audio/mpeg'})).toBeNull();
        expect(classifyLocalMediaKind({name: 'noext', type: 'application/octet-stream'})).toBeNull();
        expect(classifyLocalMediaKind({name: 'noext', type: 'text/plain'})).toBeNull();
        expect(classifyLocalMediaKind({name: 'doc.pdf', type: 'application/pdf'})).toBeNull();

        expect(validateLocalMediaFile({name: 'a.mp3', type: 'audio/mpeg', size: 0})).toEqual({
            ok: false,
            code: 'empty',
            maxBytes: MAX_LOCAL_MEDIA_FILE_BYTES,
        });
        expect(validateLocalMediaFile({name: 'a.mp3', type: 'audio/mpeg', size: MAX_LOCAL_MEDIA_FILE_BYTES + 1})).toEqual({
            ok: false,
            code: 'tooLarge',
            maxBytes: MAX_LOCAL_MEDIA_FILE_BYTES,
        });
        expect(validateLocalMediaFile({name: 'a.txt', type: 'text/plain', size: 12})).toEqual({
            ok: false,
            code: 'unsupportedFormat',
            maxBytes: MAX_LOCAL_MEDIA_FILE_BYTES,
        });
        expect(validateLocalMediaFile({name: 'lecture.flac', type: '', size: 1024})).toEqual({
            ok: true,
            kind: 'audio',
            extension: '.flac',
            baseName: 'lecture',
        });
        expect(validateLocalMediaFile({name: 'untitled', type: 'audio/ogg', size: 2048})).toEqual({
            ok: true,
            kind: 'audio',
            extension: '',
            baseName: 'untitled',
        });
        expect(validateLocalMediaFile({name: '   ', type: 'audio/wav', size: 64})).toEqual({
            ok: true,
            kind: 'audio',
            extension: '',
            baseName: 'local-media',
        });
    });

    it('正确格式化字节大小与时间戳', () => {
        expect(formatMediaBytes(0)).toBe('0 B');
        expect(formatMediaBytes(NaN)).toBe('0 B');
        expect(formatMediaBytes(512)).toBe('512 B');
        expect(formatMediaBytes(2048)).toBe('2.0 KB');
        expect(formatMediaBytes(5 * 1024 * 1024)).toBe('5.0 MB');

        expect(formatMediaTimestamp(-100)).toBe('00:00');
        expect(formatMediaTimestamp(NaN)).toBe('00:00');
        expect(formatMediaTimestamp(65_000)).toBe('01:05');
        expect(formatMediaTimestamp(3_661_000)).toBe('1:01:01');
    });
});

describe('本地音视频 Web Audio 解码与窗口切片', () => {
    it('优先使用 OfflineAudioContext，并支持 AudioContext/webkitAudioContext 回退与降采样', async () => {
        const speech = makeSpeechPcm(2, 16_000);
        const offlineDecode = vi.fn(async () => makeAudioBuffer(speech, 16_000, 1));
        vi.stubGlobal('OfflineAudioContext', class {
            decodeAudioData = offlineDecode;
        });

        const file = {arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer};
        const offlineResult = await decodeLocalMediaToPcm16k(file, new AbortController().signal);
        expect(offlineResult.durationMs).toBe(2000);
        expect(offlineDecode).toHaveBeenCalledOnce();

        // 无 OfflineAudioContext 时回退 AudioContext 并在 finally 中关闭
        vi.stubGlobal('OfflineAudioContext', undefined);
        const close = vi.fn(async () => { throw new Error('close ignored'); });
        const decodeAudioData = vi.fn(async () => makeAudioBuffer(speech, 16_000, 1));
        vi.stubGlobal('AudioContext', class {
            state = 'running';
            decodeAudioData = decodeAudioData;
            close = close;
        });

        const result = await decodeLocalMediaToPcm16k(file, new AbortController().signal);
        expect(result.durationMs).toBe(2000);
        expect(result.pcm.length).toBe(speech.length);
        expect(close).toHaveBeenCalledOnce();

        // 立体声 48 kHz 重采样为 16 kHz 单声道，且处理已关闭上下文和 webkitAudioContext 回退
        const stereo = makeSpeechPcm(1, 48_000);
        vi.stubGlobal('AudioContext', undefined);
        vi.stubGlobal('webkitAudioContext', class {
            state = 'closed';
            decodeAudioData = async () => makeAudioBuffer(stereo, 48_000, 2);
            close = vi.fn();
        });
        const resampled = await decodeLocalMediaToPcm16k(file, new AbortController().signal);
        expect(resampled.durationMs).toBe(1000);
        expect(resampled.pcm.length).toBe(16_000);

        // 浏览器缺少 AudioContext 时报错
        vi.stubGlobal('webkitAudioContext', undefined);
        await expect(decodeLocalMediaToPcm16k(file, new AbortController().signal)).rejects.toThrow('Web Audio');
    });

    it('拒绝空字节、异常时长、超 20 分钟、无声道、静音及文件读取/解码各阶段取消', async () => {
        const preAborted = new AbortController();
        preAborted.abort(new Error('already aborted'));
        await expect(decodeLocalMediaToPcm16k({arrayBuffer: async () => new ArrayBuffer(4)}, preAborted.signal)).rejects.toThrow('already aborted');

        // arrayBuffer 挂起期间立即取消
        const hangRead = new AbortController();
        const pendingRead = decodeLocalMediaToPcm16k({arrayBuffer: () => new Promise<ArrayBuffer>(() => undefined)}, hangRead.signal);
        hangRead.abort('cancelled during read');
        await expect(pendingRead).rejects.toMatchObject({name: 'AbortError'});

        const midRead = new AbortController();
        await expect(decodeLocalMediaToPcm16k({
            arrayBuffer: async () => {
                Object.defineProperty(midRead.signal, 'aborted', {value: true, configurable: true});
                return new ArrayBuffer(4);
            },
        }, midRead.signal)).rejects.toMatchObject({name: 'AbortError'});

        await expect(decodeLocalMediaToPcm16k({arrayBuffer: async () => new ArrayBuffer(0)}, new AbortController().signal)).rejects.toThrow('为空');

        const midDecode = new AbortController();
        let decodeStarted!: () => void;
        const decodeStartedPromise = new Promise<void>(resolve => { decodeStarted = resolve; });
        const pendingDecode = decodeLocalMediaToPcm16k(
            {arrayBuffer: async () => new ArrayBuffer(8)},
            midDecode.signal,
            {
                decodeAudioData: () => {
                    decodeStarted();
                    return new Promise<AudioBuffer>(() => undefined);
                },
            },
        );
        await decodeStartedPromise;
        midDecode.abort();
        await expect(pendingDecode).rejects.toMatchObject({name: 'AbortError'});

        const postDecodeAbort = new AbortController();
        await expect(decodeLocalMediaToPcm16k(
            {arrayBuffer: async () => new ArrayBuffer(8)},
            postDecodeAbort.signal,
            {
                decodeAudioData: async () => {
                    const fakeSignal = postDecodeAbort.signal;
                    Object.defineProperty(fakeSignal, 'aborted', {value: true, configurable: true});
                    return makeAudioBuffer(makeSpeechPcm(1));
                },
            },
        )).rejects.toMatchObject({name: 'AbortError'});

        const file = {arrayBuffer: async () => new ArrayBuffer(8)};
        await expect(decodeLocalMediaToPcm16k(file, new AbortController().signal, {
            decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(1), 16_000, 1, 0),
        })).rejects.toThrow('音频轨');

        await expect(decodeLocalMediaToPcm16k(file, new AbortController().signal, {
            decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(1), 16_000, 1, MAX_LOCAL_MEDIA_DURATION_SECONDS + 1),
        })).rejects.toThrow('20 分钟');

        await expect(decodeLocalMediaToPcm16k(file, new AbortController().signal, {
            decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(1), 16_000, 0, 2),
        })).rejects.toThrow('声道');

        await expect(decodeLocalMediaToPcm16k(file, new AbortController().signal, {
            decodeAudioData: async () => makeAudioBuffer(new Float32Array(16_000), 16_000, 1, 1),
        })).rejects.toThrow('有效语音');
    });

    it('按模型窗口长度切片，处理静音段、环境底噪、停顿边界与短尾窗口', () => {
        expect(sliceLocalMediaWindows(new Float32Array(), 'small')).toEqual([]);

        // 非 tiny 模型使用 12s 首窗 + 26s 稳态窗（1.2s 重叠），tiny 保持 10s 固定窗
        const underBoundary = makeSpeechPcm(36.7);
        expect(sliceLocalMediaWindows(underBoundary, 'base').map(w => [w.startMs, w.endMs, w.overlapMs])).toEqual([
            [0, 12_000, 0],
            [10_800, 36_700, 1_200],
        ]);
        const exactBoundary = makeSpeechPcm(36.8);
        expect(sliceLocalMediaWindows(exactBoundary, 'base').map(w => [w.startMs, w.endMs, w.overlapMs])).toEqual([
            [0, 12_000, 0],
            [10_800, 36_800, 1_200],
            [35_600, 36_800, 1_200],
        ]);
        const smallSixty = sliceLocalMediaWindows(makeSpeechPcm(60), 'small');
        expect(smallSixty.map(w => [w.startMs, w.endMs, w.overlapMs])).toEqual([
            [0, 12_000, 0],
            [10_800, 36_800, 1_200],
            [35_600, 60_000, 1_200],
        ]);
        const tinySixty = sliceLocalMediaWindows(makeSpeechPcm(60), 'tiny');
        expect(tinySixty.length).toBe(7);
        expect(tinySixty[0]).toMatchObject({startMs: 0, endMs: 10_000, overlapMs: 0});
        expect(tinySixty[1]).toMatchObject({startMs: 8_800, endMs: 18_800, overlapMs: 1_200});

        // 含长停顿的语音：命中停顿边界并产生 overlapMs = 0 的下一段，非 tiny 后续切到 26s 稳态窗
        const withPause = new Float32Array(15 * VIDEO_AI_SAMPLE_RATE);
        withPause.set(makeSpeechPcm(7), 0);
        withPause.set(makeSpeechPcm(5), 9 * VIDEO_AI_SAMPLE_RATE);
        const pausedTiny = sliceLocalMediaWindows(withPause, 'tiny');
        expect(pausedTiny.length).toBeGreaterThanOrEqual(2);
        expect(pausedTiny.some(w => w.overlapMs === 0)).toBe(true);

        const basePaused = new Float32Array(36 * VIDEO_AI_SAMPLE_RATE);
        basePaused.set(makeSpeechPcm(7), 0);
        basePaused.set(makeSpeechPcm(26), 10 * VIDEO_AI_SAMPLE_RATE);
        const pausedBase = sliceLocalMediaWindows(basePaused, 'base');
        expect(pausedBase.length).toBe(3);
        expect(pausedBase[0].endMs).toBeLessThan(12_000);
        expect(pausedBase[1].overlapMs).toBe(0);
        expect(pausedBase[1].endMs - pausedBase[1].startMs).toBe(26_000);

        // 全静音窗被跳过，仅保留尾部有效语音窗
        const leadingSilence = new Float32Array(10.5 * VIDEO_AI_SAMPLE_RATE);
        leadingSilence.set(makeSpeechPcm(0.4), 10 * VIDEO_AI_SAMPLE_RATE);
        const tailOnly = sliceLocalMediaWindows(leadingSilence, 'tiny');
        expect(tailOnly.length).toBe(1);

        // 末尾纯静音尾窗被跳过
        const trailingSilence = new Float32Array(11 * VIDEO_AI_SAMPLE_RATE);
        trailingSilence.set(makeSpeechPcm(5), 0);
        const noSilentTail = sliceLocalMediaWindows(trailingSilence, 'tiny');
        expect(noSilentTail.length).toBe(1);

        // 平坦低能量环境底噪（active 为 true 但 isVideoAiAmbientSilence 为 true）在整窗与尾窗均被跳过
        const ambientThenSpeechThenAmbient = new Float32Array(39 * VIDEO_AI_SAMPLE_RATE);
        ambientThenSpeechThenAmbient.fill(0.00002);
        // 首窗 (0-12s) 仅含单个微弱咔哒声 -> active=true 但属于环境底噪静音
        ambientThenSpeechThenAmbient[1_000] = 0.004;
        // 中间稳态窗 (10.8s-36.8s) 含真实人声
        ambientThenSpeechThenAmbient.set(makeSpeechPcm(10), 15 * VIDEO_AI_SAMPLE_RATE);
        // 尾窗 (35.6s-39s) 仅含单个微弱咔哒声 -> active=true 但属于环境底噪静音
        ambientThenSpeechThenAmbient[37 * VIDEO_AI_SAMPLE_RATE] = 0.004;

        const firstSlice = ambientThenSpeechThenAmbient.subarray(0, 12 * VIDEO_AI_SAMPLE_RATE);
        expect(measureVideoAiSpeechActivity(firstSlice).active).toBe(true);
        expect(isVideoAiAmbientSilence(measureVideoAiSpeechActivity(firstSlice))).toBe(true);

        const filtered = sliceLocalMediaWindows(ambientThenSpeechThenAmbient, 'small');
        expect(filtered.length).toBe(1);
        expect(filtered[0]).toMatchObject({startMs: 10_800, overlapMs: 1_200});
        const tailSlice = ambientThenSpeechThenAmbient.subarray(Math.floor(filtered[0].endMs * VIDEO_AI_SAMPLE_RATE / 1000));
        expect(measureVideoAiSpeechActivity(tailSlice).active).toBe(true);
        expect(isVideoAiAmbientSilence(measureVideoAiSpeechActivity(tailSlice))).toBe(true);
    });
});

describe('本地音视频离线转写与导出会话', () => {
    function createSessionFixture(overrides: Partial<{
        provider: 'browser' | 'native-qwen';
        model: 'tiny' | 'base' | 'small';
        target: string;
        pcmSeconds: number;
    }> = {}) {
        const snapshots: LocalMediaSessionSnapshot[] = [];
        const speech = makeSpeechPcm(overrides.pcmSeconds ?? 5);
        const send = vi.fn<(msg: unknown) => Promise<unknown>>(async (msg: unknown) => {
            const payload = msg as {type: string};
            if (payload.type === 'fluentReadGetLocalVideoModelState') {
                return {success: true, models: ['small', 'tiny'], available: {tiny: true, base: false, small: true}};
            }
            if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                return {
                    success: true,
                    text: 'This is a complete English sentence for testing subtitles. And here is another full English sentence.',
                    segments: [
                        {startMs: 0, endMs: 1400, text: 'This is a complete English sentence for testing subtitles.'},
                        {startMs: 2800, endMs: 4600, text: 'And here is another full English sentence.'},
                    ],
                };
            }
            return {success: true};
        });
        const translate = vi.fn(async (text: string) => `译:${text}`);
        const session = new LocalMediaTranscriptionSession({
            send,
            translate,
            getModel: () => overrides.model ?? 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => overrides.target ?? 'zh-Hans',
            getProvider: () => overrides.provider ?? 'browser',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            decode: {decodeAudioData: async () => makeAudioBuffer(speech)},
            onUpdate: snap => snapshots.push(snap),
        });
        const file = {arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer};
        return {session, send, translate, snapshots, file};
    }

    it('完成 Whisper 离线转写、并发翻译、目标语言跳过及多格式导出', async () => {
        const f = createSessionFixture();
        const ok = await f.session.transcribe(f.file, true);
        expect(ok).toBe(true);
        const final = f.session.getSnapshot();
        expect(final.phase).toBe('ready');
        expect(final.totalCues).toBe(2);
        expect(final.translatedCount).toBe(2);
        expect(final.cues[0].translation).toBe('译:This is a complete English sentence for testing subtitles.');
        expect(f.send).toHaveBeenCalledWith(expect.objectContaining({
            type: 'fluentReadCancelLocalVideoTranscription',
            reason: 'complete',
        }));

        // 测试 buildLocalMediaExport 的三种模式与三种格式
        const bilingualSrt = buildLocalMediaExport('My Talk (1)', final.cues, 'bilingual', 'srt');
        expect(bilingualSrt.filename).toBe('My Talk (1)-bilingual.srt');
        expect(bilingualSrt.text).toContain('This is a complete English sentence for testing subtitles.\n译:This is a complete English sentence for testing subtitles.');

        const origVtt = buildLocalMediaExport('My Talk', final.cues, 'original', 'vtt');
        expect(origVtt.filename).toBe('My Talk-original.vtt');
        expect(origVtt.text).toContain('WEBVTT');

        const transMd = buildLocalMediaExport('My Talk', [
            ...final.cues,
            {startMs: 4000, durationMs: 1000, text: 'Same', translation: 'Same'},
            {startMs: 5000, durationMs: 1000, text: 'Missing'},
        ], 'translated', 'md');
        expect(transMd.filename).toBe('My Talk-translated.md');
        expect(transMd.text).not.toContain('Missing');

        const dedupBilingual = buildLocalMediaExport('Dedup', [{startMs: 0, durationMs: 1000, text: '中文', translation: '中文'}], 'bilingual', 'srt');
        expect(dedupBilingual.text).not.toContain('中文\n中文');

        // 控制字符和纯点/斜杠文件名安全回退为 local-media，不泄漏 youtube-subtitles
        expect(buildLocalMediaExport('...\u0000///', final.cues, 'original', 'srt').filename).toBe('local-media-original.srt');
        expect(buildLocalMediaExport('clip\u0007name', final.cues, 'original', 'srt').filename).toBe('clipname-original.srt');
    });

    it('支持本机 Qwen3 ASR、多窗重置与仅原文模式，并可后续补译与失败重试', async () => {
        const withPause = new Float32Array(15 * VIDEO_AI_SAMPLE_RATE);
        withPause.set(makeSpeechPcm(7), 0);
        withPause.set(makeSpeechPcm(5), 9 * VIDEO_AI_SAMPLE_RATE);

        const f = createSessionFixture({provider: 'native-qwen', model: 'tiny'});
        let call = 0;
        f.send.mockImplementation(async (msg: unknown) => {
            const payload = msg as {type: string};
            if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                call += 1;
                return {
                    success: true,
                    text: call === 1 ? 'Window one first. Window one second.' : 'Window two final.',
                    segments: call === 1
                        ? [
                            {startMs: 0, endMs: 1800, text: 'Window one first.'},
                            {startMs: 2200, endMs: 4200, text: 'Window one second.'},
                        ]
                        : [{startMs: 0, endMs: 2500, text: 'Window two final.'}],
                };
            }
            return {success: true};
        });
        const session = new LocalMediaTranscriptionSession({
            send: f.send,
            translate: vi.fn()
                .mockRejectedValueOnce(new Error('rate limit'))
                .mockRejectedValueOnce('plain failure')
                .mockResolvedValue('补译完成'),
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'native-qwen',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            decode: {decodeAudioData: async () => makeAudioBuffer(withPause)},
            onUpdate: snap => f.snapshots.push(snap),
        });

        expect(await session.transcribe(f.file, false)).toBe(true);
        expect(session.getSnapshot().translatedCount).toBe(0);

        // 动态回调在转写完成后实时求值：识别期间切到仅原文（回调返回 false）时跳过翻译，返回 true 时执行翻译
        let shouldTranslate = true;
        const dynamicFalse = createSessionFixture();
        dynamicFalse.send.mockImplementation(async (msg: unknown) => {
            const payload = msg as {type: string};
            if (payload.type === 'fluentReadGetLocalVideoModelState') {
                return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
            }
            if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                shouldTranslate = false;
                return {success: true, text: 'Dynamic sentence.', segments: [{startMs: 0, endMs: 1800, text: 'Dynamic sentence.'}]};
            }
            return {success: true};
        });
        expect(await dynamicFalse.session.transcribe(dynamicFalse.file, () => shouldTranslate)).toBe(true);
        expect(dynamicFalse.translate).not.toHaveBeenCalled();
        expect(dynamicFalse.session.getSnapshot().translatedCount).toBe(0);

        const dynamicTrue = createSessionFixture();
        expect(await dynamicTrue.session.transcribe(dynamicTrue.file, () => true)).toBe(true);
        expect(dynamicTrue.translate).toHaveBeenCalled();
        expect(dynamicTrue.session.getSnapshot().translatedCount).toBe(2);

        // 首次补译遇到错误，记录失败计数；再次补译全部成功
        expect(await session.translatePending()).toBe(true);
        expect(session.getSnapshot().failedTranslationCount).toBeGreaterThan(0);

        expect(await session.translatePending()).toBe(true);
        expect(session.getSnapshot().failedTranslationCount).toBe(0);
        expect(session.getSnapshot().translatedCount).toBe(session.getSnapshot().totalCues);

        // 全部已译时再调 translatePending 直接完成
        expect(await session.translatePending()).toBe(true);
    });

    it('跳过目标语言字幕翻译、拦截未下载模型/空识别/后台错误/被跳过请求', async () => {
        const sameLang = createSessionFixture({target: 'en'});
        expect(await sameLang.session.transcribe(sameLang.file, true)).toBe(true);
        expect(sameLang.translate).not.toHaveBeenCalled();

        // 未下载所选模型
        const missingModel = createSessionFixture({model: 'base'});
        expect(await missingModel.session.transcribe(missingModel.file, true)).toBe(false);
        expect(missingModel.session.getSnapshot().phase).toBe('error');
        expect(missingModel.session.getSnapshot().error).toContain('Whisper');

        // 后台返回失败
        const failed = createSessionFixture();
        failed.send.mockImplementation(async (msg: unknown) => {
            const payload = msg as {type: string};
            if (payload.type === 'fluentReadGetLocalVideoModelState') return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
            if (payload.type === 'fluentReadTranscribeLocalVideoAudio') return {success: false, error: ''};
            return {success: true};
        });
        expect(await failed.session.transcribe(failed.file, true)).toBe(false);
        expect(failed.session.getSnapshot().error).toContain('离线识别失败');

        // 后台返回 skipped
        const skipped = createSessionFixture();
        skipped.send.mockImplementation(async (msg: unknown) => {
            const payload = msg as {type: string};
            if (payload.type === 'fluentReadGetLocalVideoModelState') return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
            if (payload.type === 'fluentReadTranscribeLocalVideoAudio') return {success: true, text: '', skipped: true};
            return {success: true};
        });
        expect(await skipped.session.transcribe(skipped.file, true)).toBe(false);
        expect(skipped.session.getSnapshot().error).toContain('打断');

        // 空字幕
        const empty = createSessionFixture();
        empty.send.mockImplementation(async (msg: unknown) => {
            const payload = msg as {type: string};
            if (payload.type === 'fluentReadGetLocalVideoModelState') return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
            if (payload.type === 'fluentReadTranscribeLocalVideoAudio') return {success: true, text: '   ', segments: []};
            return {success: true};
        });
        expect(await empty.session.transcribe(empty.file, true)).toBe(false);
        expect(empty.session.getSnapshot().error).toContain('未识别出可读字幕');

        // 非 Error 异常走默认文案
        const nonError = createSessionFixture();
        nonError.send.mockImplementation(async (msg: unknown) => {
            const payload = msg as {type: string};
            if (payload.type === 'fluentReadGetLocalVideoModelState') {
                return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
            }
            if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                throw 'network down';
            }
            return {success: true};
        });
        expect(await nonError.session.transcribe(nonError.file, true)).toBe(false);
        expect(nonError.session.getSnapshot().error).toBe('本地音视频转写失败');
    });

    it('解码前预热本地模型，容忍预热异常并在解码取消/失败时释放后台流', async () => {
        const events: string[] = [];
        const sentMessages: Array<Record<string, unknown>> = [];
        const speech = makeSpeechPcm(4);
        const file = {arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer};

        const session = new LocalMediaTranscriptionSession({
            send: async (msg: unknown) => {
                const payload = msg as Record<string, unknown>;
                sentMessages.push(payload);
                events.push(String(payload.type));
                if (payload.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
                }
                if (payload.type === 'fluentReadPrepareLocalVideoModel') {
                    throw new Error('prewarm failed safely');
                }
                if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                    return {
                        success: true,
                        text: 'Prewarm test line.',
                        segments: [{startMs: 0, endMs: 1600, text: 'Prewarm test line.'}],
                    };
                }
                return {success: true};
            },
            translate: async text => `译:${text}`,
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            decode: {
                decodeAudioData: async () => {
                    events.push('decodeAudioData');
                    return makeAudioBuffer(speech);
                },
            },
            onUpdate: () => undefined,
        });

        expect(await session.transcribe(file, false)).toBe(true);
        expect(events).toEqual([
            'fluentReadGetLocalVideoModelState',
            'fluentReadPrepareLocalVideoModel',
            'decodeAudioData',
            'fluentReadTranscribeLocalVideoAudio',
            'fluentReadCancelLocalVideoTranscription',
        ]);
        const prepareMsg = sentMessages.find(m => m.type === 'fluentReadPrepareLocalVideoModel')!;
        const transcribeMsg = sentMessages.find(m => m.type === 'fluentReadTranscribeLocalVideoAudio')!;
        expect(prepareMsg).toMatchObject({
            streamId: transcribeMsg.streamId,
            generation: transcribeMsg.generation,
            model: 'small',
            sourceLanguage: 'en',
            provider: 'browser',
            nativeBaseUrl: 'http://127.0.0.1:8000',
            keepWarm: true,
        });

        // 解码期间取消：必须用相同身份发送 cancel 释放已预热的后台流
        const cancelMessages: Array<Record<string, unknown>> = [];
        let decodeStarted!: () => void;
        const decodeStartedPromise = new Promise<void>(resolve => { decodeStarted = resolve; });
        const cancelDuringDecode = new LocalMediaTranscriptionSession({
            send: async (msg: unknown) => {
                const payload = msg as Record<string, unknown>;
                cancelMessages.push(payload);
                if (payload.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
                }
                return {success: true};
            },
            translate: async text => text,
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            decode: {
                decodeAudioData: () => {
                    decodeStarted();
                    return new Promise<AudioBuffer>(() => undefined);
                },
            },
            onUpdate: () => undefined,
        });
        const pendingCancel = cancelDuringDecode.transcribe(file, false);
        await decodeStartedPromise;
        cancelDuringDecode.cancel();
        expect(await pendingCancel).toBe(false);
        const prewarmBeforeCancel = cancelMessages.find(m => m.type === 'fluentReadPrepareLocalVideoModel')!;
        const cancelDuringDecodeMsg = cancelMessages.find(m => m.type === 'fluentReadCancelLocalVideoTranscription')!;
        expect(cancelDuringDecodeMsg).toMatchObject({
            streamId: prewarmBeforeCancel.streamId,
            generation: prewarmBeforeCancel.generation,
            reason: 'cancel',
        });

        // 解码报错同样释放已预热的后台流
        const errorMessages: Array<Record<string, unknown>> = [];
        const decodeErrorSession = new LocalMediaTranscriptionSession({
            send: async (msg: unknown) => {
                const payload = msg as Record<string, unknown>;
                errorMessages.push(payload);
                return {success: true};
            },
            translate: async text => text,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'native-qwen',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            decode: {
                decodeAudioData: async () => { throw new Error('corrupt audio'); },
            },
            onUpdate: () => undefined,
        });
        expect(await decodeErrorSession.transcribe(file, false)).toBe(false);
        expect(decodeErrorSession.getSnapshot().error).toBe('corrupt audio');
        expect(errorMessages.map(m => m.type)).toEqual([
            'fluentReadPrepareLocalVideoModel',
            'fluentReadCancelLocalVideoTranscription',
        ]);
        expect(errorMessages[0]).toMatchObject({model: 'Qwen/Qwen3-ASR-1.7B', provider: 'native-qwen', keepWarm: true});
        expect(errorMessages[1]).toMatchObject({
            streamId: errorMessages[0].streamId,
            generation: errorMessages[0].generation,
            reason: 'cancel',
        });
    });

    it('翻译阶段按规范化空白去重并扇出译文/错误，同时维持并发上限 3 与进度', async () => {
        const speech = makeSpeechPcm(11);
        const file = {arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer};
        const progressValues: number[] = [];
        let active = 0;
        let maxActive = 0;
        const translate = vi.fn(async (text: string) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise(resolve => setTimeout(resolve, 10));
            active -= 1;
            if (text === 'Fail repeated for error fanout test.') throw new Error('quota exceeded');
            return `译:${text}`;
        });

        const session = new LocalMediaTranscriptionSession({
            send: async (msg: unknown) => {
                const payload = msg as {type: string};
                if (payload.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
                }
                if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                    return {
                        success: true,
                        text: 'Repeated line. Fail repeated. Distinct three. Distinct four. Repeated line. Fail repeated. Distinct five.',
                        segments: [
                            {startMs: 0, endMs: 1200, text: 'Repeated   line for deduplication test.'},
                            {startMs: 1500, endMs: 2700, text: 'Fail   repeated for error fanout test.'},
                            {startMs: 3000, endMs: 4200, text: 'Distinct sentence number three here.'},
                            {startMs: 4500, endMs: 5700, text: 'Distinct sentence number four here.'},
                            {startMs: 6000, endMs: 7200, text: 'Repeated line for deduplication test.'},
                            {startMs: 7500, endMs: 8700, text: 'Fail repeated for error fanout test.'},
                            {startMs: 9000, endMs: 10200, text: 'Distinct sentence number five here.'},
                        ],
                    };
                }
                return {success: true};
            },
            translate,
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            decode: {decodeAudioData: async () => makeAudioBuffer(speech)},
            onUpdate: snap => {
                if (snap.phase === 'translating') progressValues.push(snap.progress);
            },
        });

        expect(await session.transcribe(file, true)).toBe(true);
        // 7 条字幕包含 5 条去重文本，翻译仅调用 5 次且最大并发不超过 3
        expect(translate).toHaveBeenCalledTimes(5);
        expect(maxActive).toBeLessThanOrEqual(3);
        expect(maxActive).toBeGreaterThan(1);
        expect(progressValues.at(-1)).toBeCloseTo(1, 5);

        const snap = session.getSnapshot();
        expect(snap.totalCues).toBe(7);
        expect(snap.translatedCount).toBe(5);
        expect(snap.failedTranslationCount).toBe(2);
        expect(snap.cues[0].translation).toBe('译:Repeated line for deduplication test.');
        expect(snap.cues[4].translation).toBe('译:Repeated line for deduplication test.');
        expect(snap.cues[1].translationError).toBe('quota exceeded');
        expect(snap.cues[5].translationError).toBe('quota exceeded');

        // 失败补译同样去重：2 条相同失败字幕仅重试 1 次并同时恢复
        translate.mockClear();
        translate.mockResolvedValue('补译成功');
        expect(await session.translatePending()).toBe(true);
        expect(translate).toHaveBeenCalledTimes(1);
        expect(translate).toHaveBeenCalledWith('Fail repeated for error fanout test.', expect.any(AbortSignal), 'en');
        const healed = session.getSnapshot();
        expect(healed.failedTranslationCount).toBe(0);
        expect(healed.translatedCount).toBe(7);
        expect(healed.cues[1].translation).toBe('补译成功');
        expect(healed.cues[5].translation).toBe('补译成功');
    });

    it('取消、重置与销毁均中止在途任务并拒绝迟到回写', async () => {
        const f = createSessionFixture();
        expect(await f.session.translatePending()).toBe(false);

        let resolveTranscribe!: (v: unknown) => void;
        f.send.mockImplementation((msg: unknown) => {
            const payload = msg as {type: string};
            if (payload.type === 'fluentReadGetLocalVideoModelState') {
                return Promise.resolve({success: true, models: ['small'], available: {tiny: false, base: false, small: true}});
            }
            if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                return new Promise(resolve => { resolveTranscribe = resolve; });
            }
            return Promise.reject(new Error('cancel message failed'));
        });

        const running = f.session.transcribe(f.file, true);
        await vi.waitFor(() => expect(resolveTranscribe).toBeTypeOf('function'));
        f.session.cancel();
        expect(f.session.getSnapshot().phase).toBe('idle');
        resolveTranscribe({success: true, text: 'Late text'});
        expect(await running).toBe(false);

        // 在检查模型阶段被取消
        let resolveModel!: (v: unknown) => void;
        f.send.mockImplementationOnce(() => new Promise(resolve => { resolveModel = resolve; }));
        const checking = f.session.transcribe(f.file, true);
        await vi.waitFor(() => expect(resolveModel).toBeTypeOf('function'));
        f.session.reset();
        resolveModel({success: true, models: ['small'], available: {tiny: false, base: false, small: true}});
        expect(await checking).toBe(false);

        // 在翻译阶段被取消（保留已有原文字幕并恢复 ready）
        const f2 = createSessionFixture();
        const resolvers: Array<(v: string) => void> = [];
        f2.translate.mockImplementation(() => new Promise<string>(resolve => { resolvers.push(resolve); }));
        const translating = f2.session.transcribe(f2.file, true);
        await vi.waitFor(() => expect(resolvers.length).toBeGreaterThan(0));
        f2.session.cancel();
        expect(f2.session.getSnapshot().phase).toBe('ready');
        resolvers.splice(0).forEach(resolve => resolve('late translation'));
        expect(await translating).toBe(false);

        // 在独立 translatePending 期间被取消并拒绝 AbortError
        const rejectors: Array<(reason: unknown) => void> = [];
        f2.translate.mockImplementation(() => new Promise<string>((_res, rej) => { rejectors.push(rej); }));
        const pendingRetry = f2.session.translatePending();
        await vi.waitFor(() => expect(rejectors.length).toBeGreaterThan(0));
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        f2.session.cancel();
        rejectors.splice(0).forEach(reject => reject(abortErr));
        expect(await pendingRetry).toBe(false);

        // 在解码阶段被取消（触发 AbortError 捕获分支）
        let startDecode!: () => void;
        const decodeStarted = new Promise<void>(resolve => { startDecode = resolve; });
        const fDecodeAbort = new LocalMediaTranscriptionSession({
            send: async () => ({success: true, models: ['small'], available: {tiny: false, base: false, small: true}}),
            translate: async text => text,
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            decode: {
                decodeAudioData: () => {
                    startDecode();
                    return new Promise<AudioBuffer>(() => undefined);
                },
            },
            onUpdate: () => undefined,
        });
        const decodingTask = fDecodeAbort.transcribe(f.file, true);
        await decodeStarted;
        fDecodeAbort.cancel();
        expect(await decodingTask).toBe(false);

        // 在进入识别循环和翻译循环前立即取消（通过 onUpdate 钩子覆盖循环入口与解码后守卫）
        for (const cancelPhase of ['decoding', 'transcribing', 'translating'] as const) {
            let sessionRef!: LocalMediaTranscriptionSession;
            let triggered = false;
            sessionRef = new LocalMediaTranscriptionSession({
                send: async (msg: unknown) => {
                    const payload = msg as {type: string};
                    if (payload.type === 'fluentReadGetLocalVideoModelState') {
                        return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
                    }
                    if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                        return {success: true, text: 'Hello world.', segments: [{startMs: 0, endMs: 1500, text: 'Hello world.'}]};
                    }
                    return {success: true};
                },
                translate: async text => `译:${text}`,
                getModel: () => 'small',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => 'http://127.0.0.1:8000',
                decode: {
                    decodeAudioData: async () => {
                        const buf = makeAudioBuffer(makeSpeechPcm(3));
                        if (cancelPhase === 'decoding' && !triggered) {
                            triggered = true;
                            queueMicrotask(() => sessionRef.cancel());
                        }
                        return buf;
                    },
                },
                onUpdate: snap => {
                    if (!triggered && snap.phase === cancelPhase && cancelPhase !== 'decoding') {
                        triggered = true;
                        sessionRef.cancel();
                    }
                },
            });
            expect(await sessionRef.transcribe(f.file, true)).toBe(false);
        }

        // destroy 后所有操作均安全忽略
        f2.session.destroy();
        f2.session.cancel();
        f2.session.reset();
        expect(await f2.session.transcribe(f2.file, true)).toBe(false);
        expect(await f2.session.translatePending()).toBe(false);
    });

    it('翻译进度推送按 150ms 节流合并并在计时器触发、超窗直推、完成和取消时正确收敛与清理', async () => {
        vi.useFakeTimers();
        try {
            const speech = makeSpeechPcm(10);
            const file = {arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer};
            const translatingSnaps: LocalMediaSessionSnapshot[] = [];
            const resolvers: Array<(value: string) => void> = [];

            const session = new LocalMediaTranscriptionSession({
                send: async (msg: unknown) => {
                    const payload = msg as {type: string};
                    if (payload.type === 'fluentReadGetLocalVideoModelState') {
                        return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
                    }
                    if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                        return {
                            success: true,
                            text: 'One. Two. Three. Four. Five.',
                            segments: [
                                {startMs: 0, endMs: 1500, text: 'Throttle sentence one here.'},
                                {startMs: 1800, endMs: 3300, text: 'Throttle sentence two here.'},
                                {startMs: 3600, endMs: 5100, text: 'Throttle sentence three here.'},
                                {startMs: 5400, endMs: 6900, text: 'Throttle sentence four here.'},
                                {startMs: 7200, endMs: 8700, text: 'Throttle sentence five here.'},
                            ],
                        };
                    }
                    return {success: true};
                },
                translate: () => new Promise<string>(resolve => { resolvers.push(resolve); }),
                getModel: () => 'small',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => 'http://127.0.0.1:8000',
                decode: {decodeAudioData: async () => makeAudioBuffer(speech)},
                onUpdate: snap => {
                    if (snap.phase === 'translating') translatingSnaps.push(snap);
                },
            });

            const flushMicrotasks = async () => {
                for (let i = 0; i < 12; i += 1) await Promise.resolve();
            };
            const task = session.transcribe(file, true);
            await flushMicrotasks();
            expect(resolvers.length).toBe(3);
            // 进入 translating 阶段立刻推送 1 次初始快照
            expect(translatingSnaps).toHaveLength(1);

            // 同一 150ms 窗口内连续完成 2 条：仅排队 1 次节流计时器，不立刻克隆推送
            resolvers.shift()!('译1');
            resolvers.shift()!('译2');
            await flushMicrotasks();
            expect(resolvers.length).toBe(3);
            expect(translatingSnaps).toHaveLength(1);

            // 推进 150ms 后节流计时器触发，合并推送 1 次
            vi.advanceTimersByTime(150);
            expect(translatingSnaps).toHaveLength(2);
            expect(translatingSnaps[1].translatedCount).toBe(2);

            // 再次在窗口内完成 2 条并先推进 150ms 触发节流汇总，再等待 150ms 超过节流间隔，最后 1 条直接推送且结束时不重复推送
            resolvers.shift()!('译3');
            resolvers.shift()!('译4');
            await flushMicrotasks();
            vi.advanceTimersByTime(150);
            expect(translatingSnaps).toHaveLength(3);
            expect(translatingSnaps[2].translatedCount).toBe(4);
            vi.advanceTimersByTime(150);
            const countBeforeLast = translatingSnaps.length;
            resolvers.shift()!('译5');
            expect(await task).toBe(true);
            expect(translatingSnaps).toHaveLength(countBeforeLast + 1);
            expect(translatingSnaps.at(-1)?.translatedCount).toBe(5);

            // 取消在途翻译时同步清除待触发的节流计时器，不再泄漏迟到推送
            const cancelResolvers: Array<(value: string) => void> = [];
            const cancelSnaps: LocalMediaSessionSnapshot[] = [];
            const cancelSession = new LocalMediaTranscriptionSession({
                send: async (msg: unknown) => {
                    const payload = msg as {type: string};
                    if (payload.type === 'fluentReadGetLocalVideoModelState') {
                        return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
                    }
                    if (payload.type === 'fluentReadTranscribeLocalVideoAudio') {
                        return {
                            success: true,
                            text: 'Cancel one. Cancel two.',
                            segments: [
                                {startMs: 0, endMs: 1500, text: 'Cancel timer sentence one.'},
                                {startMs: 1800, endMs: 3300, text: 'Cancel timer sentence two.'},
                            ],
                        };
                    }
                    return {success: true};
                },
                translate: () => new Promise<string>(resolve => { cancelResolvers.push(resolve); }),
                getModel: () => 'small',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => 'http://127.0.0.1:8000',
                decode: {decodeAudioData: async () => makeAudioBuffer(speech)},
                onUpdate: snap => cancelSnaps.push(snap),
            });
            const cancelTask = cancelSession.transcribe(file, true);
            await flushMicrotasks();
            expect(cancelResolvers.length).toBe(2);
            cancelResolvers.shift()!('译A');
            await flushMicrotasks();
            cancelSession.cancel();
            const countAfterCancel = cancelSnaps.length;
            vi.advanceTimersByTime(500);
            expect(cancelSnaps).toHaveLength(countAfterCancel);
            cancelResolvers.shift()!('译B');
            expect(await cancelTask).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('B3 集成链路：真实串联 handlers.ts + offscreen/transcription.ts + transcriptionService.ts，BroadcastChannel 携带规范 workerStreamId 无死锁完成并释放', async () => {
        const [{createVideoSubtitleBackgroundHandlers}, offscreenMod, serviceMod, residencyMod] = await Promise.all([
            import('@/src/features/video-subtitle/background/handlers'),
            import('@/src/features/video-subtitle/offscreen/transcription'),
            import('@/src/features/video-subtitle/local-media/transcriptionService'),
            import('@/src/shared/onnx/modelResidency'),
        ]);
        const peers = new Map<string, Set<MockBroadcastChannel>>();
        class MockBroadcastChannel {
            onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
            constructor(readonly name: string) {
                if (!peers.has(name)) peers.set(name, new Set());
                peers.get(name)!.add(this);
            }
            postMessage(data: unknown): void {
                const payload = structuredClone(data);
                queueMicrotask(() => {
                    for (const peer of peers.get(this.name) ?? []) {
                        if (peer !== this) peer.onmessage?.({data: payload} as MessageEvent<unknown>);
                    }
                });
            }
            close(): void {
                peers.get(this.name)?.delete(this);
                this.onmessage = null;
            }
        }
        class FakeWhisperWorker {
            onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
            onerror: ((event: ErrorEvent) => void) | null = null;
            terminated = false;
            postMessage(message: {requestId: number; type: string; model?: string}): void {
                queueMicrotask(() => {
                    if (message.type === 'prepare') {
                        this.onmessage?.({data: {requestId: message.requestId, success: true, model: message.model ?? 'tiny', backend: 'wasm', threads: 2}} as MessageEvent<unknown>);
                    } else {
                        this.onmessage?.({
                            data: {
                                requestId: message.requestId,
                                success: true,
                                model: message.model ?? 'tiny',
                                text: 'Canonical stream integration passed.',
                                segments: [{startMs: 0, endMs: 1800, text: 'Canonical stream integration passed.'}],
                                backend: 'wasm',
                                threads: 2,
                            },
                        } as MessageEvent<unknown>);
                    }
                });
            }
            terminate(): void { this.terminated = true; }
        }
        vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);
        vi.stubGlobal('Worker', FakeWhisperWorker);
        vi.stubGlobal('window', {location: {href: 'chrome-extension://test/offscreen.html'}, setTimeout, clearTimeout});

        const observedDirectStreamIds: string[] = [];
        const channelName = `fr-b3-integration-${crypto.randomUUID()}`;
        const originalDirect = serviceMod.createDirectBinaryTranscriptionTransport(channelName, 200, 5_000)!;
        const wrappedDirect: import('@/src/features/video-subtitle/local-media/transcriptionService').LocalMediaDirectBinaryTransport = {
            transcribePcm16(request) {
                observedDirectStreamIds.push(request.streamId);
                return originalDirect.transcribePcm16(request);
            },
            close: () => originalDirect.close(),
        };
        expect(offscreenMod.installLocalMediaBinaryChannel(channelName)).toBe(true);

        const offscreenClient = {
            hasDocument: vi.fn(async () => true),
            ensureDocument: vi.fn(async () => undefined),
            send: vi.fn(async (message: {type: string; model?: string; streamId?: string; reason?: 'cancel' | 'complete'}) => {
                if (message.type === 'VIDEO_AI_PREPARE') {
                    const prepared = await offscreenMod.prepareLocalVideoTranscriptionModel(message.model, {keepWarm: true, streamId: message.streamId});
                    return {success: true, ...prepared};
                }
                if (message.type === 'VIDEO_AI_CANCEL') {
                    await offscreenMod.cancelLocalVideoTranscription(message.streamId, message.reason ?? 'cancel');
                    return {success: true};
                }
                throw new Error(`unexpected offscreen call: ${message.type}`);
            }),
            sendIfPresent: vi.fn(async (message: {type: string; streamId?: string; reason?: 'cancel' | 'complete'}) => {
                if (message.type === 'VIDEO_AI_CANCEL') {
                    await offscreenMod.cancelLocalVideoTranscription(message.streamId, message.reason ?? 'cancel');
                }
                return {success: true};
            }),
        } as unknown as import('@/src/platform/offscreen/client').OffscreenClient;

        const storageData: Record<string, unknown> = {fluentReadVideoLocalTranscriptionModels: ['tiny']};
        const handlers = createVideoSubtitleBackgroundHandlers({
            offscreen: offscreenClient,
            storage: {
                get: async (k) => ({[k]: storageData[k]}),
                set: async (patch) => { Object.assign(storageData, patch); },
            },
        });
        const findHandler = (type: string) => handlers.find(item => item.type === type)!;
        const sentToBg: Array<Record<string, unknown>> = [];
        let preparedResponse: Record<string, unknown> | undefined;

        try {
            const session = new serviceMod.LocalMediaTranscriptionSession({
                send: async (raw) => {
                    const message = raw as Record<string, unknown>;
                    sentToBg.push(message);
                    if (message.type === 'fluentReadGetLocalVideoModelState') {
                        return {success: true, models: ['tiny'], available: {tiny: true, base: false, small: false}};
                    }
                    const handler = findHandler(String(message.type));
                    const reply = await handler.handle(raw as Parameters<typeof handler.handle>[0], {sender: {tab: {id: 7}}});
                    if (message.type === 'fluentReadPrepareLocalVideoModel') {
                        preparedResponse = reply as Record<string, unknown>;
                    }
                    return reply;
                },
                translate: async text => text,
                getModel: () => 'tiny',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => '',
                directBinary: wrappedDirect,
                decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(3))},
                onUpdate: () => undefined,
            });

            const ok = await session.transcribe({arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer}, false);
            expect(ok).toBe(true);
            const canonicalStreamId = preparedResponse?.workerStreamId as string;
            expect(canonicalStreamId).toMatch(/^tab:7:local-media:.+:generation:1$/u);
            // BroadcastChannel 二进制直传使用后台返回的规范 workerStreamId，无 Base64 SW 回退。
            expect(observedDirectStreamIds).toEqual([canonicalStreamId]);
            expect(sentToBg.some(m => m.type === 'fluentReadTranscribeLocalVideoAudio')).toBe(false);
            expect(session.getSnapshot().cues[0]?.text).toBe('Canonical stream integration passed.');
            // 结束取消同样携带规范 workerStreamId 并释放流级租约。
            await vi.waitFor(() => {
                expect(sentToBg.find(m => m.type === 'fluentReadCancelLocalVideoTranscription')).toMatchObject({
                    workerStreamId: canonicalStreamId,
                    reason: 'complete',
                });
            });
            await vi.waitFor(() => {
                expect(residencyMod.sharedLocalModelResidency.getSnapshot().entries.find(e => e.id === 'video-transcription')?.activeCount ?? 0).toBe(0);
            });

            // prepare 返回合法响应但不含 workerStreamId 时，安全回退为 session 原始 streamId。
            const fallbackObserved: string[] = [];
            const fallbackSession = new serviceMod.LocalMediaTranscriptionSession({
                send: async (raw) => {
                    const message = raw as Record<string, unknown>;
                    if (message.type === 'fluentReadGetLocalVideoModelState') {
                        return {success: true, models: ['tiny'], available: {tiny: true, base: false, small: false}};
                    }
                    if (message.type === 'fluentReadPrepareLocalVideoModel') {
                        return {success: true, model: 'tiny'};
                    }
                    return {success: true};
                },
                translate: async text => text,
                getModel: () => 'tiny',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => '',
                directBinary: {
                    transcribePcm16: async (req) => {
                        fallbackObserved.push(req.streamId);
                        return {text: 'Fallback stream ok.', segments: [{startMs: 0, endMs: 1500, text: 'Fallback stream ok.'}]};
                    },
                    close: () => undefined,
                },
                decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(3))},
                onUpdate: () => undefined,
            });
            expect(await fallbackSession.transcribe({arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer}, false)).toBe(true);
            expect(fallbackObserved[0]).toMatch(/^local-media:/u);

            // 等待 prepare 返回 workerStreamId 期间取消，不派发 BroadcastChannel 转写帧。
            let resolveDelayedPrepare!: (value: unknown) => void;
            const cancelDirectSpy = vi.fn(async () => ({text: 'should not run', segments: []}));
            const cancelSession = new serviceMod.LocalMediaTranscriptionSession({
                send: async (raw) => {
                    const message = raw as Record<string, unknown>;
                    if (message.type === 'fluentReadGetLocalVideoModelState') {
                        return {success: true, models: ['tiny'], available: {tiny: true, base: false, small: false}};
                    }
                    if (message.type === 'fluentReadPrepareLocalVideoModel') {
                        return new Promise(resolve => { resolveDelayedPrepare = resolve; });
                    }
                    return {success: true};
                },
                translate: async text => text,
                getModel: () => 'tiny',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => '',
                directBinary: {transcribePcm16: cancelDirectSpy, close: () => undefined},
                decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(3))},
                onUpdate: () => undefined,
            });
            const pendingCancel = cancelSession.transcribe({arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer}, false);
            await vi.waitFor(() => expect(resolveDelayedPrepare).toBeTypeOf('function'));
            cancelSession.cancel();
            resolveDelayedPrepare({success: true, model: 'tiny', workerStreamId: 'tab:7:local-media:cancelled:generation:1'});
            expect(await pendingCancel).toBe(false);
            expect(cancelDirectSpy).not.toHaveBeenCalled();
        } finally {
            wrappedDirect.close();
            offscreenMod.disposeLocalMediaBinaryChannel();
            offscreenMod.disposeLocalVideoTranscriber();
            residencyMod.sharedLocalModelResidency.reset();
        }
    });

    it('增量合并过滤 partial cue 并在重叠窗口覆盖既有 cueId 时安全回滚', async () => {
        const snapshots: number[] = [];
        let callIndex = 0;
        const session = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const message = raw as Record<string, unknown>;
                if (message.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['base'], available: {tiny: false, base: true, small: false}};
                }
                if (message.type === 'fluentReadTranscribeLocalVideoAudio') {
                    callIndex += 1;
                    if (callIndex === 1) {
                        return {
                            success: true,
                            text: 'First stable sentence is ready now. We opened the lab',
                            segments: [
                                {startMs: 0, endMs: 2_500, text: 'First stable sentence is ready now.'},
                                {startMs: 10_000, endMs: 11_900, text: 'We opened the lab'},
                            ],
                        };
                    }
                    return {
                        success: true,
                        text: 'We opened the lab every morning',
                        segments: [{startMs: 0, endMs: 2_200, text: 'We opened the lab every morning'}],
                    };
                }
                return {success: true};
            },
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            directBinary: null,
            decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(24))},
            onUpdate: (snapshot) => {
                if (snapshot.phase === 'transcribing') snapshots.push(snapshot.cues.length);
            },
        });

        expect(await session.transcribe({arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer}, false)).toBe(true);
        expect(callIndex).toBe(2);
        const cues = session.getSnapshot().cues;
        expect(cues.some(cue => cue.text.includes('every morning'))).toBe(true);
        expect(cues.filter(cue => cue.text.includes('We opened the lab'))).toHaveLength(1);
        expect(snapshots.length).toBeGreaterThan(0);
    });

    it('支持本地媒体 Blob 缓存命中跳过解码/ASR、未命中写回缓存，并容忍指纹或缓存读写异常', async () => {
        const blob = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6])], {type: 'audio/wav'});
        const cachedCues = [
            {startMs: 0, durationMs: 1200, text: 'Cached sentence one.'},
            {startMs: 1500, durationMs: 1400, text: 'Cached sentence two.'},
        ];
        const decodeSpy = vi.fn(async () => makeAudioBuffer(makeSpeechPcm(4)));
        const hitSend = vi.fn(async (raw: unknown) => {
            const msg = raw as {type: string; source?: {mediaId?: string}};
            if (msg.type === 'fluentReadGetVideoAiSubtitleCache') {
                expect(msg.source?.mediaId).toMatch(/^local:6:[0-9a-f]{64}$/u);
                return {success: true, hit: true, cues: cachedCues};
            }
            throw new Error(`should not send ${msg.type} on cache hit`);
        });
        const hitSession = new LocalMediaTranscriptionSession({
            send: hitSend,
            translate: async text => `译:${text}`,
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            decode: {decodeAudioData: decodeSpy},
            onUpdate: () => undefined,
        });
        expect(await hitSession.transcribe(blob, true)).toBe(true);
        expect(decodeSpy).not.toHaveBeenCalled();
        expect(hitSession.getSnapshot().translatedCount).toBe(2);
        expect(hitSession.getSnapshot().durationMs).toBe(2900);

        // Cache hit with translateAfter: false skips translation and returns ready immediately.
        const hitNoTranslate = new LocalMediaTranscriptionSession({
            send: hitSend,
            translate: vi.fn(async () => 'unused'),
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            onUpdate: () => undefined,
        });
        expect(await hitNoTranslate.transcribe(blob, () => false)).toBe(true);
        expect(hitNoTranslate.getSnapshot().translatedCount).toBe(0);

        // Cache miss runs ASR and writes completed cues via fluentReadSetVideoAiSubtitleCache.
        const savedMessages: Array<Record<string, unknown>> = [];
        const missSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as Record<string, unknown>;
                if (msg.type === 'fluentReadGetVideoAiSubtitleCache') return {success: true, hit: false, cues: []};
                if (msg.type === 'fluentReadSetVideoAiSubtitleCache') {
                    savedMessages.push(msg);
                    throw new Error('cache write ignored');
                }
                if (msg.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
                }
                if (msg.type === 'fluentReadTranscribeLocalVideoAudio') {
                    return {success: true, text: 'Fresh transcript.', segments: [{startMs: 0, endMs: 1800, text: 'Fresh transcript.'}]};
                }
                return {success: true};
            },
            translate: async text => `译:${text}`,
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'native-qwen',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(4))},
            onUpdate: () => undefined,
        });
        expect(await missSession.transcribe(blob, false)).toBe(true);
        await vi.waitFor(() => expect(savedMessages).toHaveLength(1));
        expect(savedMessages[0]).toMatchObject({
            model: 'Qwen/Qwen3-ASR-1.7B',
            provider: 'native-qwen',
            nativeBaseUrl: 'http://127.0.0.1:8000',
            source: {mediaId: expect.stringMatching(/^local:6:/u)},
        });

        // Cache get rejecting or returning malformed cues falls through gracefully to ASR.
        for (const badResponse of [
            () => Promise.reject(new Error('cache get down')),
            () => Promise.resolve({success: true, hit: true, cues: [null]}),
            () => Promise.resolve({success: true, hit: true, cues: [{startMs: NaN, durationMs: 1000, text: 'bad'}]}),
        ]) {
            const fallbackSession = new LocalMediaTranscriptionSession({
                send: async (raw) => {
                    const msg = raw as {type: string};
                    if (msg.type === 'fluentReadGetVideoAiSubtitleCache') return badResponse();
                    if (msg.type === 'fluentReadGetLocalVideoModelState') {
                        return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
                    }
                    if (msg.type === 'fluentReadTranscribeLocalVideoAudio') {
                        return {success: true, text: 'Fallback ok.', segments: [{startMs: 0, endMs: 1500, text: 'Fallback ok.'}]};
                    }
                    return {success: true};
                },
                translate: async text => text,
                getModel: () => 'small',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => '',
                decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(3))},
                onUpdate: () => undefined,
            });
            expect(await fallbackSession.transcribe(blob, false)).toBe(true);
        }

        // Blob.slice failure in fingerprint computation is ignored gracefully.
        const brokenBlob = new Blob([new Uint8Array([1, 2, 3])]);
        Object.defineProperty(brokenBlob, 'slice', {value: () => { throw new Error('slice failed'); }});
        const brokenSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['small'], available: {tiny: false, base: false, small: true}};
                }
                if (msg.type === 'fluentReadTranscribeLocalVideoAudio') {
                    return {success: true, text: 'No fingerprint.', segments: [{startMs: 0, endMs: 1500, text: 'No fingerprint.'}]};
                }
                return {success: true};
            },
            translate: async text => text,
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(3))},
            onUpdate: () => undefined,
        });
        expect(await brokenSession.transcribe(brokenBlob, false)).toBe(true);

        // Cancelling during cache lookup or cache-hit translation returns false safely.
        let resolveCacheGet!: (value: unknown) => void;
        const cancelGetSession = new LocalMediaTranscriptionSession({
            send: (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetVideoAiSubtitleCache') {
                    return new Promise(resolve => { resolveCacheGet = resolve; });
                }
                return Promise.resolve({success: true});
            },
            translate: async text => text,
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            onUpdate: () => undefined,
        });
        const pendingGet = cancelGetSession.transcribe(blob, false);
        await vi.waitFor(() => expect(resolveCacheGet).toBeTypeOf('function'));
        cancelGetSession.cancel();
        resolveCacheGet({success: true, hit: true, cues: cachedCues});
        expect(await pendingGet).toBe(false);

        const cachedTranslateResolvers: Array<(value: string) => void> = [];
        const cancelHitTrans = new LocalMediaTranscriptionSession({
            send: hitSend,
            translate: () => new Promise<string>(resolve => { cachedTranslateResolvers.push(resolve); }),
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            onUpdate: () => undefined,
        });
        const pendingHitTrans = cancelHitTrans.transcribe(blob, true);
        await vi.waitFor(() => expect(cachedTranslateResolvers.length).toBeGreaterThan(0));
        cancelHitTrans.cancel();
        cachedTranslateResolvers.splice(0).forEach(resolve => resolve('late'));
        expect(await pendingHitTrans).toBe(false);
    });

    it('多窗口云端翻译与 ASR 流水线并行，本地翻译在低内存或本地 ASR 时严格分阶段隔离', async () => {
        const makeTwoWindowSend = (releaseSecond: Promise<void>, onSecondStart: () => void) => {
            let calls = 0;
            return async (raw: unknown) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['base'], available: {tiny: false, base: true, small: false}};
                }
                if (msg.type === 'fluentReadTranscribeLocalVideoAudio') {
                    calls += 1;
                    if (calls === 1) {
                        return {
                            success: true,
                            text: 'Window one finalized sentence. Trailing partial',
                            segments: [
                                {startMs: 0, endMs: 1_500, text: 'Window one finalized sentence.'},
                                {startMs: 2_800, endMs: 4_300, text: 'Another finalized line here.'},
                                {startMs: 5_600, endMs: 7_100, text: 'Third finalized line here.'},
                                {startMs: 9_000, endMs: 11_500, text: 'Fourth finalized line here.'},
                            ],
                        };
                    }
                    onSecondStart();
                    await releaseSecond;
                    return {
                        success: true,
                        text: 'Window two final sentence.',
                        segments: [{startMs: 0, endMs: 2_500, text: 'Window two final sentence.'}],
                    };
                }
                return {success: true};
            };
        };

        let releaseWin2!: () => void;
        const win2Gate = new Promise<void>(resolve => { releaseWin2 = resolve; });
        let win2Started!: () => void;
        const win2StartedPromise = new Promise<void>(resolve => { win2Started = resolve; });
        let resolvePipelineFail!: (reason?: unknown) => void;
        const pipelineCalls: string[] = [];
        const cloudSession = new LocalMediaTranscriptionSession({
            send: makeTwoWindowSend(win2Gate, () => win2Started()),
            translate: async (text) => {
                pipelineCalls.push(text);
                if (text.includes('Another finalized')) {
                    await new Promise<void>((_r, reject) => { resolvePipelineFail = reject; });
                }
                if (text.includes('Third finalized')) {
                    throw 'non-error pipeline failure';
                }
                return `云译:${text}`;
            },
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            getTranslationService: () => 'openai',
            directBinary: null,
            decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(24))},
            onUpdate: () => undefined,
        });

        const cloudTask = cloudSession.transcribe({arrayBuffer: async () => new Uint8Array([1, 2]).buffer}, true);
        await win2StartedPromise;
        // Cloud translation already started for window-1 finalized cues BEFORE window-2 ASR completes!
        await vi.waitFor(() => expect(pipelineCalls.length).toBeGreaterThanOrEqual(2));
        await vi.waitFor(() => expect(resolvePipelineFail).toBeTypeOf('function'));
        resolvePipelineFail(new Error('pipeline rate limit'));
        releaseWin2();
        expect(await cloudTask).toBe(true);
        const cloudSnap = cloudSession.getSnapshot();
        expect(cloudSnap.failedTranslationCount).toBe(2);
        expect(cloudSnap.cues.find(c => c.text.includes('Window one'))?.translation).toBe('云译:Window one finalized sentence.');

        // Local MT ('localTranslation' / 'chromeTranslator') MUST phase-separate from browser ASR (0 calls during window 2).
        let localRelease!: () => void;
        const localGate = new Promise<void>(resolve => { localRelease = resolve; });
        let localWin2Started!: () => void;
        const localWin2StartedPromise = new Promise<void>(resolve => { localWin2Started = resolve; });
        const localTranslate = vi.fn(async (text: string) => `本地:${text}`);
        const localSession = new LocalMediaTranscriptionSession({
            send: makeTwoWindowSend(localGate, () => localWin2Started()),
            translate: localTranslate,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            getTranslationService: () => 'localTranslation',
            directBinary: null,
            decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(24))},
            onUpdate: () => undefined,
        });
        const localTask = localSession.transcribe({arrayBuffer: async () => new Uint8Array([1, 2]).buffer}, true);
        await localWin2StartedPromise;
        await Promise.resolve();
        expect(localTranslate).not.toHaveBeenCalled();
        localRelease();
        expect(await localTask).toBe(true);
        expect(localTranslate).toHaveBeenCalled();

        // Cancel while pipelined cloud translation is active aborts cleanly and hits abort error branch.
        let cancelWin2Release!: () => void;
        const cancelWin2Gate = new Promise<void>(resolve => { cancelWin2Release = resolve; });
        let cancelWin2Started!: () => void;
        const cancelWin2Promise = new Promise<void>(resolve => { cancelWin2Started = resolve; });
        const cancelPipelineTranslate = vi.fn((_text: string, signal: AbortSignal) => new Promise<string>((_r, reject) => {
            signal.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
            }, {once: true});
        }));
        const cancelPipelineSession = new LocalMediaTranscriptionSession({
            send: makeTwoWindowSend(cancelWin2Gate, () => cancelWin2Started()),
            translate: cancelPipelineTranslate,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            getTranslationService: () => 'openai',
            directBinary: null,
            decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(24))},
            onUpdate: () => undefined,
        });
        const cancelTask = cancelPipelineSession.transcribe({arrayBuffer: async () => new Uint8Array([1, 2]).buffer}, true);
        await cancelWin2Promise;
        await vi.waitFor(() => expect(cancelPipelineTranslate).toHaveBeenCalled());
        cancelPipelineSession.cancel();
        cancelWin2Release();
        expect(await cancelTask).toBe(false);

        // Native-qwen + localTranslation on <=4GB deviceMemory (residency limit 1) also phase-separates.
        const origNav = globalThis.navigator;
        vi.stubGlobal('navigator', {...origNav, deviceMemory: 4});
        let qwenRelease!: () => void;
        const qwenGate = new Promise<void>(resolve => { qwenRelease = resolve; });
        let qwenWin2Started!: () => void;
        const qwenWin2Promise = new Promise<void>(resolve => { qwenWin2Started = resolve; });
        const qwenTranslate = vi.fn(async (text: string) => `本地:${text}`);
        const qwenSession = new LocalMediaTranscriptionSession({
            send: makeTwoWindowSend(qwenGate, () => qwenWin2Started()),
            translate: qwenTranslate,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'native-qwen',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            getTranslationService: () => 'chromeTranslator',
            directBinary: null,
            decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(24))},
            onUpdate: () => undefined,
        });
        const qwenTask = qwenSession.transcribe({arrayBuffer: async () => new Uint8Array([1, 2]).buffer}, true);
        await qwenWin2Promise;
        await Promise.resolve();
        expect(qwenTranslate).not.toHaveBeenCalled();
        qwenRelease();
        expect(await qwenTask).toBe(true);
        expect(qwenTranslate).toHaveBeenCalled();

        // Pipeline skipped when translateAfter callback returns false.
        const skipPipelineTranslate = vi.fn(async (text: string) => text);
        let skipWin2Release!: () => void;
        const skipWin2Gate = new Promise<void>(resolve => { skipWin2Release = resolve; });
        let skipWin2Started!: () => void;
        const skipWin2Promise = new Promise<void>(resolve => { skipWin2Started = resolve; });
        const skipSession = new LocalMediaTranscriptionSession({
            send: makeTwoWindowSend(skipWin2Gate, () => skipWin2Started()),
            translate: skipPipelineTranslate,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            getTranslationService: () => 'openai',
            directBinary: null,
            decode: {decodeAudioData: async () => makeAudioBuffer(makeSpeechPcm(24))},
            onUpdate: () => undefined,
        });
        const skipTask = skipSession.transcribe({arrayBuffer: async () => new Uint8Array([1, 2]).buffer}, () => false);
        await skipWin2Promise;
        skipWin2Release();
        expect(await skipTask).toBe(true);
        expect(skipPipelineTranslate).not.toHaveBeenCalled();
    });

    it('在指纹计算阶段和流水线排空阶段取消均安全收敛为 false', async () => {
        // Cancel during fingerprint slice().arrayBuffer() returns false before sending cache GET.
        const slowBlob = new Blob([new Uint8Array([1, 2, 3])]);
        let resolveSlice!: (buffer: ArrayBuffer) => void;
        Object.defineProperty(slowBlob, 'slice', {
            value: () => ({arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { resolveSlice = resolve; })}),
        });
        const cancelFpSend = vi.fn(async () => ({success: true}));
        const cancelFpSession = new LocalMediaTranscriptionSession({
            send: cancelFpSend,
            translate: async text => text,
            getModel: () => 'small',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            onUpdate: () => undefined,
        });
        const pendingFp = cancelFpSession.transcribe(slowBlob, false);
        await vi.waitFor(() => expect(resolveSlice).toBeTypeOf('function'));
        cancelFpSession.cancel();
        resolveSlice(new Uint8Array([1, 2, 3]).buffer);
        expect(await pendingFp).toBe(false);
        expect(cancelFpSend).not.toHaveBeenCalled();

        // Cancel while waitForPipelineDrain() awaits an in-flight window-1 translation after ASR finishes.
        const pcm24 = makeSpeechPcm(24);
        let drainWin2Release!: () => void;
        const drainWin2Gate = new Promise<void>(resolve => { drainWin2Release = resolve; });
        let drainWin2Started!: () => void;
        const drainWin2Promise = new Promise<void>(resolve => { drainWin2Started = resolve; });
        const drainResolvers: Array<(value: string) => void> = [];
        let calls = 0;
        let drainCancelled = false;
        let drainSession!: LocalMediaTranscriptionSession;
        drainSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['base'], available: {tiny: false, base: true, small: false}};
                }
                if (msg.type === 'fluentReadTranscribeLocalVideoAudio') {
                    calls += 1;
                    if (calls === 1) {
                        return {
                            success: true,
                            text: 'Drain window one sentence. Another line.',
                            segments: [
                                {startMs: 0, endMs: 1_500, text: 'Drain window one sentence.'},
                                {startMs: 9_000, endMs: 11_500, text: 'Drain trailing partial.'},
                            ],
                        };
                    }
                    drainWin2Started();
                    await drainWin2Gate;
                    return {
                        success: true,
                        text: 'Drain window two sentence.',
                        segments: [{startMs: 0, endMs: 2_500, text: 'Drain window two sentence.'}],
                    };
                }
                if (msg.type === 'fluentReadCancelLocalVideoTranscription' && !drainCancelled) {
                    drainCancelled = true;
                    queueMicrotask(() => drainSession.cancel());
                }
                return {success: true};
            },
            translate: () => new Promise<string>(resolve => { drainResolvers.push(resolve); }),
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            getTranslationService: () => 'openai',
            directBinary: null,
            decode: {decodeAudioData: async () => makeAudioBuffer(pcm24)},
            onUpdate: () => undefined,
        });
        const pendingDrain = drainSession.transcribe({arrayBuffer: async () => new Uint8Array([1, 2]).buffer}, true);
        await drainWin2Promise;
        await vi.waitFor(() => expect(drainResolvers.length).toBeGreaterThan(0));
        drainWin2Release();
        await vi.waitFor(() => expect(drainCancelled).toBe(true));
        await Promise.resolve();
        drainResolvers.splice(0).forEach(resolve => resolve('late'));
        expect(await pendingDrain).toBe(false);
    });
    it('支持流式本地媒体放宽 200 MiB 校验、零拷贝 Blob 流式传输、内嵌软字幕零 ASR 与 Int16Array 回退', async () => {
        const [{validateLocalMediaForStreaming}, {createBlobStreamClient, createDirectBinaryTranscriptionTransport, LOCAL_MEDIA_DIRECT_MEDIA_CHANNEL_NAME}] = await Promise.all([
            import('@/src/features/video-subtitle/local-media/mediaValidation'),
            import('@/src/features/video-subtitle/local-media/transcriptionService'),
        ]);
        expect(validateLocalMediaForStreaming({name: 'long-lecture.mp4', type: 'video/mp4', size: MAX_LOCAL_MEDIA_FILE_BYTES + 100_000_000})).toEqual({
            ok: true,
            kind: 'video',
            extension: '.mp4',
            baseName: 'long-lecture',
        });
        expect(validateLocalMediaForStreaming({name: 'empty.mp4', type: 'video/mp4', size: 0})).toMatchObject({ok: false, code: 'empty'});
        expect(validateLocalMediaForStreaming({name: 'bad.txt', type: 'text/plain', size: 100})).toMatchObject({ok: false, code: 'unsupportedFormat'});

        // createBlobStreamClient: ping/pong、window、result、忽略无关消息、超时、abort、close
        const posted: Array<Record<string, unknown>> = [];
        const endpoint = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => {
                const msg = data as Record<string, unknown>;
                posted.push(msg);
                if (msg.kind === 'stream-blob-ping') {
                    queueMicrotask(() => {
                        endpoint.onmessage?.({data: null} as MessageEvent<unknown>);
                        endpoint.onmessage?.({data: {kind: 'stream-blob-pong', requestId: 'unknown'}} as MessageEvent<unknown>);
                        endpoint.onmessage?.({data: {kind: 'stream-blob-pong', requestId: msg.requestId}} as MessageEvent<unknown>);
                    });
                } else if (msg.kind === 'stream-blob') {
                    queueMicrotask(() => {
                        endpoint.onmessage?.({data: {kind: 'noop', requestId: msg.requestId}} as MessageEvent<unknown>);
                        endpoint.onmessage?.({data: {kind: 'stream-blob-window', requestId: msg.requestId, window: {startMs: 0, endMs: 1_000, pcm: new Float32Array([0.2]), sequence: 0}}} as MessageEvent<unknown>);
                        endpoint.onmessage?.({data: {kind: 'stream-blob-result', requestId: msg.requestId, result: {handled: true, durationMs: 1_000}}} as MessageEvent<unknown>);
                    });
                }
            },
            close: vi.fn(),
        };
        const client = createBlobStreamClient(endpoint, 50, 1_000);
        const windowsSeen: number[] = [];
        const file = new Blob([new Uint8Array([1, 2, 3])], {type: 'video/mp4'});
        const res = await client.streamBlob({
            streamId: 's1', file, model: 'tiny', sourceLanguage: 'en', seekToMs: 100,
            signal: new AbortController().signal,
            onWindow: (w) => {
                windowsSeen.push(w.sequence);
                return Promise.reject(new Error('ignored window error'));
            },
        });
        expect(res).toEqual({handled: true, durationMs: 1_000});
        expect(windowsSeen).toEqual([0]);
        expect(await client.streamBlob({streamId: 's1', file, model: 'tiny', sourceLanguage: 'en', signal: new AbortController().signal})).toEqual({handled: true, durationMs: 1_000});

        // 二次调用复用 readyPromise 并测试握手后 abort
        const midAbort = new AbortController();
        let sentStreamBlob!: () => void;
        const streamBlobSent = new Promise<void>(resolve => { sentStreamBlob = resolve; });
        const hangingEndpoint = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => {
                const msg = data as {kind: string; requestId: string};
                if (msg.kind === 'stream-blob-ping') {
                    queueMicrotask(() => hangingEndpoint.onmessage?.({data: {kind: 'stream-blob-pong', requestId: msg.requestId}} as MessageEvent<unknown>));
                } else if (msg.kind === 'stream-blob') {
                    sentStreamBlob();
                }
            },
            close: vi.fn(),
        };
        const hangingClient = createBlobStreamClient(hangingEndpoint, 50, 40);
        const abortedMid = hangingClient.streamBlob({streamId: 's', file, model: 'tiny', sourceLanguage: 'en', signal: midAbort.signal});
        await streamBlobSent;
        midAbort.abort();
        expect(await abortedMid).toBeNull();
        // 复用已完成握手的 readyPromise 并覆盖 close() 清理 pending
        const pendingClose = hangingClient.streamBlob({streamId: 's', file, model: 'tiny', sourceLanguage: 'en', signal: new AbortController().signal});
        await Promise.resolve();
        hangingClient.close();
        expect(await pendingClose).toBeNull();

        const aborted = new AbortController();
        aborted.abort();
        expect(await client.streamBlob({streamId: 's1', file, model: 'tiny', sourceLanguage: 'en', signal: aborted.signal})).toBeNull();
        client.close();
        client.close();
        expect(await client.streamBlob({streamId: 's1', file, model: 'tiny', sourceLanguage: 'en', signal: new AbortController().signal})).toBeNull();

        // 握手超时与请求超时
        vi.useFakeTimers();
        const silentEndpoint = {onmessage: null, postMessage: vi.fn(), close: vi.fn()};
        const silentClient = createBlobStreamClient(silentEndpoint, 20, 50);
        const pingTimeout = silentClient.streamBlob({streamId: 's1', file, model: 'tiny', sourceLanguage: 'en', signal: new AbortController().signal});
        await vi.advanceTimersByTimeAsync(25);
        expect(await pingTimeout).toBeNull();
        const reqTimeoutEndpoint = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => {
                const msg = data as {kind: string; requestId: string};
                if (msg.kind === 'stream-blob-ping') {
                    queueMicrotask(() => reqTimeoutEndpoint.onmessage?.({data: {kind: 'stream-blob-pong', requestId: msg.requestId}} as MessageEvent<unknown>));
                }
            },
            close: vi.fn(),
        };
        const reqTimeoutClient = createBlobStreamClient(reqTimeoutEndpoint, 20, 30);
        const reqTimeout = reqTimeoutClient.streamBlob({streamId: 's1', file, model: 'tiny', sourceLanguage: 'en', signal: new AbortController().signal});
        await vi.advanceTimersByTimeAsync(40);
        expect(await reqTimeout).toBeNull();
        reqTimeoutClient.close();
        vi.useRealTimers();

        // BroadcastChannel lazy streamBlob + close
        const peers = new Map<string, Set<MockCh>>();
        class MockCh {
            onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
            constructor(readonly name: string) {
                if (!peers.has(name)) peers.set(name, new Set());
                peers.get(name)!.add(this);
            }
            postMessage(data: unknown) {
                queueMicrotask(() => {
                    for (const peer of peers.get(this.name) ?? []) {
                        if (peer !== this) peer.onmessage?.({data} as MessageEvent<unknown>);
                    }
                });
            }
            close() {
                peers.get(this.name)?.delete(this);
                this.onmessage = null;
            }
        }
        vi.stubGlobal('BroadcastChannel', MockCh);
        const responder = new MockCh(LOCAL_MEDIA_DIRECT_MEDIA_CHANNEL_NAME);
        responder.onmessage = (event) => {
            const msg = event.data as {kind: string; requestId: string};
            if (msg.kind === 'stream-blob-ping') responder.postMessage({kind: 'stream-blob-pong', requestId: msg.requestId});
            if (msg.kind === 'stream-blob') responder.postMessage({kind: 'stream-blob-result', requestId: msg.requestId, result: {handled: false, fallback: 'whole-file'}});
        };
        const transport = createDirectBinaryTranscriptionTransport(`pcm-${crypto.randomUUID()}`, 50, 200)!;
        expect(await transport.streamBlob!({streamId: 's', file, model: 'tiny', sourceLanguage: 'en', signal: new AbortController().signal})).toEqual({handled: false, fallback: 'whole-file'});
        transport.close();
        expect(await transport.streamBlob!({streamId: 's', file, model: 'tiny', sourceLanguage: 'en', signal: new AbortController().signal})).toBeNull();
        responder.close();

        // 会话级：内嵌软字幕零 ASR 跳过
        const baseSend = async (raw: unknown) => {
            const msg = raw as {type: string};
            if (msg.type === 'fluentReadGetLocalVideoModelState') {
                return {success: true, models: ['tiny'], available: {tiny: true, base: false, small: false}};
            }
            if (msg.type === 'fluentReadPrepareLocalVideoModel') return {success: true, model: 'tiny'};
            return {success: true};
        };
        const subtitleSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => `[ZH]${text}`,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            directBinary: {
                transcribePcm16: vi.fn(async () => null),
                streamBlob: async () => ({
                    handled: true,
                    subtitles: [{startMs: 0, endMs: 1_500, text: 'Embedded line'}],
                }),
                close: vi.fn(),
            },
            decode: {decodeAudioData: vi.fn()},
            onUpdate: () => undefined,
        });
        expect(await subtitleSession.transcribe(file, true)).toBe(true);
        expect(subtitleSession.getSnapshot().cues).toEqual([{startMs: 0, durationMs: 1_500, text: 'Embedded line', translation: '[ZH]Embedded line', translationError: undefined}]);

        // 会话级：流式音频窗（2 窗触发 pipeline 翻译）
        const pcm2 = makeSpeechPcm(2);
        const streamedSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['tiny'], available: {tiny: true, base: false, small: false}};
                }
                if (msg.type === 'fluentReadPrepareLocalVideoModel') return {success: true, model: 'tiny', workerStreamId: 'ws:1'};
                return {success: true, text: 'Streamed speech.', segments: [{startMs: 0, endMs: 1_200, text: 'Streamed speech.'}]};
            },
            translate: async text => `TR:${text}`,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            directBinary: {
                transcribePcm16: async () => ({text: 'Streamed speech.', segments: [{startMs: 0, endMs: 1_200, text: 'Streamed speech.'}]}),
                streamBlob: async (req) => {
                    await req.onWindow?.({startMs: 0, endMs: 2_000, pcm: pcm2, sequence: 0});
                    await req.onWindow?.({startMs: 2_000, endMs: 4_000, pcm: pcm2, sequence: 1});
                    return {handled: true, durationMs: 4_000};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await streamedSession.transcribe(file, true)).toBe(true);
        expect(streamedSession.getSnapshot().cues.some(c => c.text.includes('Streamed speech.'))).toBe(true);

        // 会话级：streamBlob 返回 handled: false 自动回退 decodeLocalMediaToPcm16k
        const decodeFallback = vi.fn(async () => makeAudioBuffer(pcm2));
        const fallbackSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            directBinary: {
                transcribePcm16: async () => ({text: 'Fallback ok.', segments: [{startMs: 0, endMs: 1_000, text: 'Fallback ok.'}]}),
                streamBlob: async () => ({handled: false, fallback: 'whole-file'}),
                close: vi.fn(),
            },
            decode: {decodeAudioData: decodeFallback},
            onUpdate: () => undefined,
        });
        expect(await fallbackSession.transcribe(file, false)).toBe(true);
        expect(decodeFallback).toHaveBeenCalledOnce();

        // 会话级：streamBlob onWindow 内出错中止
        const errorSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['tiny'], available: {tiny: true, base: false, small: false}};
                }
                if (msg.type === 'fluentReadPrepareLocalVideoModel') return {success: true, model: 'tiny'};
                return {success: false, error: 'stream window boom'};
            },
            translate: async text => text,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            directBinary: {
                transcribePcm16: async () => null,
                streamBlob: async (req) => {
                    await req.onWindow?.({startMs: 0, endMs: 2_000, pcm: pcm2, sequence: 0});
                    await req.onWindow?.({startMs: 2_000, endMs: 4_000, pcm: pcm2, sequence: 1});
                    return {handled: true};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await errorSession.transcribe(file, false)).toBe(false);
        expect(errorSession.getSnapshot().error).toBe('stream window boom');

        // 会话级：streamBlob 内无 segments 且在第二窗取消、以及 streamBlob 返回后已取消
        let cancelAfterWin!: LocalMediaTranscriptionSession;
        cancelAfterWin = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            directBinary: {
                transcribePcm16: async () => {
                    cancelAfterWin.cancel();
                    return {text: 'Cancelled win'};
                },
                streamBlob: async (req) => {
                    await req.onWindow?.({startMs: 0, endMs: 2_000, pcm: pcm2, sequence: 0});
                    await req.onWindow?.({startMs: 2_000, endMs: 4_000, pcm: pcm2, sequence: 1});
                    return {handled: true};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await cancelAfterWin.transcribe(file, false)).toBe(false);

        const noSegSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            directBinary: {
                transcribePcm16: vi.fn()
                    .mockResolvedValueOnce({text: ''})
                    .mockResolvedValueOnce({text: 'Partial trailing words'})
                    .mockResolvedValueOnce({text: 'Plain text only.'}),
                streamBlob: async (req) => {
                    await req.onWindow?.({startMs: 0, endMs: 2_000, pcm: pcm2, sequence: 0});
                    await req.onWindow?.({startMs: 2_000, endMs: 4_000, pcm: pcm2, sequence: 1});
                    await req.onWindow?.({startMs: 4_000, endMs: 6_000, pcm: pcm2, sequence: 2});
                    return {handled: true};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await noSegSession.transcribe(file, false)).toBe(true);
        expect(noSegSession.getSnapshot().cues.some(c => c.text.includes('Plain text only.'))).toBe(true);
    });

    it('createBlobStreamClient 支持滑动空闲超时、stream-blob-ack、stream-blob-cancel 与 spliceMap 段/词时间轴回映', async () => {
        const {createBlobStreamClient} = await import('@/src/features/video-subtitle/local-media/transcriptionService');
        const file = new Blob([new Uint8Array([1, 2, 3])]);
        const posted: Array<Record<string, unknown>> = [];
        let endpointRef!: {onmessage: ((event: MessageEvent<unknown>) => void) | null};
        const endpoint = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => {
                const msg = data as Record<string, unknown>;
                posted.push(msg);
                if (msg.kind === 'stream-blob-ping') {
                    queueMicrotask(() => {
                        endpointRef.onmessage?.({data: {kind: 'stream-blob-pong', requestId: msg.requestId}} as MessageEvent<unknown>);
                    });
                }
            },
            close: vi.fn(),
        };
        endpointRef = endpoint;

        // 1. 滑动空闲超时：每收到一个 stream-blob-window 都会重置空闲计时器
        vi.useFakeTimers();
        const client = createBlobStreamClient(endpoint, 20, 50);
        const acked: number[] = [];
        const streamPromise = client.streamBlob({
            streamId: 's-idle',
            file,
            model: 'tiny',
            sourceLanguage: 'en',
            signal: new AbortController().signal,
            onWindow: async (w) => { acked.push(w.sequence); },
        });
        await vi.advanceTimersByTimeAsync(1);
        const streamMsg = posted.find(m => m.kind === 'stream-blob')!;
        expect(streamMsg.enableVad).toBe(true);
        expect(streamMsg.backpressure).toBe(true);
        const requestId = streamMsg.requestId as string;

        // 在 30ms、60ms、90ms 依次到达窗口，总耗时超过 50ms 但未超空闲上限
        for (let seq = 0; seq < 3; seq += 1) {
            await vi.advanceTimersByTimeAsync(30);
            endpoint.onmessage?.({
                data: {
                    kind: 'stream-blob-window',
                    requestId,
                    window: {startMs: seq * 1_000, endMs: (seq + 1) * 1_000, pcm: new Float32Array([0.1]), sequence: seq},
                },
            } as MessageEvent<unknown>);
            await vi.advanceTimersByTimeAsync(0);
        }
        expect(acked).toEqual([0, 1, 2]);
        expect(posted.filter(m => m.kind === 'stream-blob-ack').map(m => m.sequence)).toEqual([0, 1, 2]);
        endpoint.onmessage?.({
            data: {kind: 'stream-blob-result', requestId, result: {handled: true, durationMs: 3_000}},
        } as MessageEvent<unknown>);
        expect(await streamPromise).toEqual({handled: true, durationMs: 3_000});

        // 2. abort 时主动发送 stream-blob-cancel
        const abortController = new AbortController();
        const cancelPromise = client.streamBlob({
            streamId: 's-cancel',
            file,
            model: 'tiny',
            sourceLanguage: 'en',
            signal: abortController.signal,
        });
        await vi.advanceTimersByTimeAsync(1);
        const cancelReqId = posted.filter(m => m.kind === 'stream-blob')[1]!.requestId as string;
        abortController.abort();
        expect(await cancelPromise).toBeNull();
        expect(posted.some(m => m.kind === 'stream-blob-cancel' && m.requestId === cancelReqId)).toBe(true);
        client.close();
        vi.useRealTimers();

        // 3. 会话级：携带 spliceMap 的窗口回映段落与逐词时间戳，跳过 alignVideoAiSegmentsToSpeech
        const spliceMap = {
            pieces: [
                {packedStartMs: 0, packedEndMs: 1_000, sourceStartMs: 10_000, sourceEndMs: 11_000},
                {packedStartMs: 1_000, packedEndMs: 2_000, sourceStartMs: 15_000, sourceEndMs: 16_000},
            ],
            packedDurationMs: 2_000,
            sourceStartMs: 10_000,
            sourceEndMs: 16_000,
        };
        const pcm2 = makeSpeechPcm(2);
        const spliceSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['tiny'], available: {tiny: true, base: false, small: false}};
                }
                if (msg.type === 'fluentReadPrepareLocalVideoModel') return {success: true, model: 'tiny'};
                return {success: true};
            },
            translate: async text => text,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            directBinary: {
                transcribePcm16: vi.fn()
                    .mockResolvedValueOnce({
                        text: 'First clause. Second clause.',
                        segments: [
                            {
                                startMs: 100,
                                endMs: 900,
                                text: 'First clause.',
                                words: [
                                    {text: 'First', startMs: 100, endMs: 450},
                                    {text: 'clause.', startMs: 500, endMs: 900},
                                ],
                            },
                            {
                                startMs: 1_200,
                                endMs: 1_800,
                                text: 'Second clause.',
                            },
                        ],
                    })
                    .mockResolvedValueOnce({text: 'Plain fallback cue.'}),
                streamBlob: async (req) => {
                    await req.onWindow?.({
                        startMs: 10_000,
                        endMs: 16_000,
                        pcm: pcm2,
                        sequence: 0,
                        spliceMap,
                        strippedSilenceMs: 4_000,
                    });
                    await req.onWindow?.({
                        startMs: 20_000,
                        endMs: 26_000,
                        pcm: pcm2,
                        sequence: 1,
                        spliceMap: {
                            pieces: [{packedStartMs: 0, packedEndMs: 2_000, sourceStartMs: 20_000, sourceEndMs: 22_000}],
                            packedDurationMs: 2_000,
                            sourceStartMs: 20_000,
                            sourceEndMs: 22_000,
                        },
                        strippedSilenceMs: 4_000,
                    });
                    return {handled: true, durationMs: 26_000};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await spliceSession.transcribe(file, false)).toBe(true);
        const cues = spliceSession.getSnapshot().cues;
        expect(cues.some(c => c.text.includes('First clause.') && c.startMs >= 10_000)).toBe(true);
        expect(cues.some(c => c.text.includes('Second clause.') && c.startMs >= 15_000)).toBe(true);
        expect(cues.some(c => c.text.includes('Plain fallback cue.') && c.startMs >= 20_000)).toBe(true);
    });

    it('translateBatch 支持 LLM/MT 分块批译、目标语跳过、空项/长度不匹配/异常单句回退及流水线批排空', async () => {
        const makeStreamPorts = (subtitles: Array<{startMs: number; endMs: number; text: string}>) => ({
            send: async (raw: unknown) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['tiny'], available: {tiny: true, base: false, small: false}};
                }
                if (msg.type === 'fluentReadPrepareLocalVideoModel') return {success: true, model: 'tiny'};
                return {success: true};
            },
            directBinary: {
                transcribePcm16: async () => null,
                streamBlob: async () => ({handled: true, subtitles, durationMs: 30_000}),
                close: vi.fn(),
            },
        });
        const blobFile = new Blob([new Uint8Array([1, 2, 3])]);

        const mtSegs = [
            {startMs: 0, endMs: 200, text: '已经是中文句子。'},
            ...Array.from({length: 25}, (_, i) => ({startMs: (i + 1) * 500, endMs: (i + 1) * 500 + 400, text: `Line ${i}.`})),
        ];
        const mtBatches: string[][] = [];
        const mtScalars: string[] = [];
        const mtSession = new LocalMediaTranscriptionSession({
            ...makeStreamPorts(mtSegs),
            translate: async text => { mtScalars.push(text); return `S:${text}`; },
            translateBatch: async texts => {
                mtBatches.push(texts);
                return texts.map((t, i) => (i === 1 ? '   ' : `B:${t}`));
            },
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            getTranslationService: () => 'google',
            onUpdate: () => undefined,
        });
        expect(await mtSession.transcribe(blobFile, true)).toBe(true);
        expect(mtBatches.map(b => b.length)).toEqual([24]);
        expect(mtScalars).toEqual(expect.arrayContaining(['Line 24.', 'Line 1.']));

        const llmSegs = Array.from({length: 22}, (_, i) => ({startMs: i * 500, endMs: i * 500 + 400, text: `AI ${i}.`}));
        const llmBatches: number[] = [];
        const llmSession = new LocalMediaTranscriptionSession({
            ...makeStreamPorts(llmSegs),
            translate: async text => {
                if (text === 'AI 21.') throw new Error('scalar fail');
                return `AS:${text}`;
            },
            translateBatch: async texts => {
                llmBatches.push(texts.length);
                if (texts.length === 20) return ['mismatch'];
                throw new Error('batch fail');
            },
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            getTranslationService: () => 'openai',
            onUpdate: () => undefined,
        });
        expect(await llmSession.transcribe(blobFile, true)).toBe(true);
        expect(llmBatches).toEqual([20, 2]);
        expect(llmSession.getSnapshot().failedTranslationCount).toBe(1);

        const pcm5 = makeSpeechPcm(5);
        const file = new Blob([new Uint8Array([1, 2, 3])]);
        const pipeBatches: string[][] = [];
        const baseSend = async (raw: unknown) => {
            const msg = raw as {type: string};
            if (msg.type === 'fluentReadGetLocalVideoModelState') {
                return {success: true, models: ['tiny'], available: {tiny: true, base: false, small: false}};
            }
            if (msg.type === 'fluentReadPrepareLocalVideoModel') return {success: true, model: 'tiny'};
            return {success: true};
        };
        const pipeSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => {
                if (text === 'Fail scalar.' || text === 'Throw batch.') throw new Error('pipe scalar fail');
                return `PS:${text}`;
            },
            translateBatch: async texts => {
                pipeBatches.push(texts);
                if (texts.includes('Throw batch.')) throw new Error('pipe batch fail');
                return texts.map(t => (t === 'Blank item.' || t === 'Fail scalar.' ? '' : `PB:${t}`));
            },
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            getTranslationService: () => 'openai',
            directBinary: {
                transcribePcm16: vi.fn()
                    .mockResolvedValueOnce({text: 'Warmup.', segments: [{startMs: 0, endMs: 1_000, text: 'Warmup.'}]})
                    .mockResolvedValueOnce({
                        text: 'First pipe. Blank item. Fail scalar.',
                        segments: [
                            {startMs: 0, endMs: 600, text: 'First pipe.'},
                            {startMs: 1_600, endMs: 2_200, text: 'Blank item.'},
                            {startMs: 3_200, endMs: 3_800, text: 'Fail scalar.'},
                        ],
                    })
                    .mockResolvedValueOnce({
                        text: 'Throw batch. Next item.',
                        segments: [
                            {startMs: 0, endMs: 600, text: 'Throw batch.'},
                            {startMs: 1_800, endMs: 2_400, text: 'Next item.'},
                        ],
                    }),
                streamBlob: async req => {
                    await req.onWindow?.({startMs: 0, endMs: 5_000, pcm: pcm5, sequence: 0});
                    await req.onWindow?.({startMs: 5_000, endMs: 10_000, pcm: pcm5, sequence: 1});
                    await req.onWindow?.({startMs: 10_000, endMs: 15_000, pcm: pcm5, sequence: 2});
                    return {handled: true, durationMs: 15_000};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await pipeSession.transcribe(file, true)).toBe(true);
        expect(pipeBatches.length).toBeGreaterThan(0);
        const snap = pipeSession.getSnapshot();
        expect(snap.cues.some(c => c.translation === 'PB:First pipe.' || c.translation === 'PS:First pipe.')).toBe(true);
        expect(snap.cues.some(c => c.translation === 'PS:Blank item.')).toBe(true);

        // Mid-loop abort in both pumpPipeline scalar fallbacks stops remaining dispatches.
        const runAbortTest = async (mode: 'blank' | 'error') => {
            let session!: LocalMediaTranscriptionSession;
            const scalars: string[] = [];
            const targetA = mode === 'blank' ? 'Blank alpha.' : 'Error alpha.';
            const targetB = mode === 'blank' ? 'Blank beta.' : 'Error beta.';
            session = new LocalMediaTranscriptionSession({
                send: baseSend,
                translate: async text => {
                    scalars.push(text);
                    if (text === targetA) session.cancel();
                    return `S:${text}`;
                },
                translateBatch: async texts => {
                    if (mode === 'error') throw new Error('batch err');
                    return texts.map(() => '');
                },
                getModel: () => 'tiny',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => '',
                getTranslationService: () => 'openai',
                directBinary: {
                    transcribePcm16: vi.fn()
                        .mockResolvedValueOnce({text: 'Warmup cue.', segments: [{startMs: 0, endMs: 800, text: 'Warmup cue.'}]})
                        .mockResolvedValueOnce({
                            text: `${targetA} ${targetB}`,
                            segments: [{startMs: 0, endMs: 600, text: targetA}, {startMs: 1_600, endMs: 2_200, text: targetB}],
                        })
                        .mockResolvedValueOnce({text: 'Tail cue.', segments: [{startMs: 0, endMs: 600, text: 'Tail cue.'}]}),
                    streamBlob: async req => {
                        await req.onWindow?.({startMs: 0, endMs: 5_000, pcm: pcm5, sequence: 0});
                        await req.onWindow?.({startMs: 5_000, endMs: 10_000, pcm: pcm5, sequence: 1});
                        await req.onWindow?.({startMs: 10_000, endMs: 15_000, pcm: pcm5, sequence: 2});
                        return {handled: true, durationMs: 15_000};
                    },
                    close: vi.fn(),
                },
                onUpdate: () => undefined,
            });
            expect(await session.transcribe(file, true)).toBe(false);
            expect(scalars).not.toContain(targetB);
            expect(scalars).toContain(targetA);
        };
        await runAbortTest('blank');
        await runAbortTest('error');

        // pumpPipeline: mismatched batch length (validBatch === false), non-Error rejection ('翻译失败'), and AbortError scalar/batch rejections.
        let mismatchSession!: LocalMediaTranscriptionSession;
        const mismatchScalars: string[] = [];
        mismatchSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => {
                mismatchScalars.push(text);
                if (text === 'NonErr item.') throw 'raw-boom';
                if (text === 'Abort scalar.') {
                    const err = new Error('aborted');
                    err.name = 'AbortError';
                    throw err;
                }
                return `MS:${text}`;
            },
            translateBatch: async texts => {
                if (texts.includes('Abort batch.')) {
                    const err = new Error('batch aborted');
                    err.name = 'AbortError';
                    throw err;
                }
                return ['only-one'];
            },
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            getTranslationService: () => 'openai',
            directBinary: {
                transcribePcm16: vi.fn()
                    .mockResolvedValueOnce({text: 'Warmup mismatch.', segments: [{startMs: 0, endMs: 800, text: 'Warmup mismatch.'}]})
                    .mockResolvedValueOnce({
                        text: 'NonErr item. Abort scalar.',
                        segments: [
                            {startMs: 0, endMs: 600, text: 'NonErr item.'},
                            {startMs: 1_600, endMs: 2_200, text: 'Abort scalar.'},
                        ],
                    })
                    .mockResolvedValueOnce({
                        text: 'Abort batch. Other batch.',
                        segments: [
                            {startMs: 0, endMs: 600, text: 'Abort batch.'},
                            {startMs: 1_600, endMs: 2_200, text: 'Other batch.'},
                        ],
                    }),
                streamBlob: async req => {
                    await req.onWindow?.({startMs: 0, endMs: 5_000, pcm: pcm5, sequence: 0});
                    await req.onWindow?.({startMs: 5_000, endMs: 10_000, pcm: pcm5, sequence: 1});
                    await req.onWindow?.({startMs: 10_000, endMs: 15_000, pcm: pcm5, sequence: 2});
                    return {handled: true, durationMs: 15_000};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await mismatchSession.transcribe(file, true)).toBe(true);
        expect(mismatchScalars).toEqual(expect.arrayContaining(['NonErr item.', 'Abort scalar.']));
        expect(mismatchSession.getSnapshot().cues.some(c => c.translationError === '翻译失败')).toBe(true);

        // runTranslationPass (via streamBlob subtitles): cancel between chunks, while batch pending, on batch reject, and during fallback loop.
        const makeRunPassCancel = async (scenario: 'between-chunks' | 'pending-resolve' | 'pending-reject' | 'fallback-loop') => {
            const count = scenario === 'between-chunks' ? 81 : 22;
            const subtitles = Array.from({length: count}, (_, i) => ({startMs: i * 500, endMs: i * 500 + 400, text: `Cancel ${scenario} ${i}.`}));
            let session!: LocalMediaTranscriptionSession;
            let batchCalls = 0;
            let scalarCalls = 0;
            session = new LocalMediaTranscriptionSession({
                send: baseSend,
                translate: async text => {
                    scalarCalls += 1;
                    if (scenario === 'fallback-loop' && scalarCalls === 1) session.cancel();
                    return `CS:${text}`;
                },
                translateBatch: async texts => {
                    batchCalls += 1;
                    if (scenario === 'between-chunks' && batchCalls === 1) {
                        session.cancel();
                        return texts.map(t => `CB:${t}`);
                    }
                    if (scenario === 'pending-resolve') {
                        session.cancel();
                        return texts.map(t => `CB:${t}`);
                    }
                    if (scenario === 'pending-reject') {
                        const err = new Error('cancelled batch');
                        err.name = 'AbortError';
                        throw err;
                    }
                    return ['mismatch'];
                },
                getModel: () => 'tiny',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => '',
                getTranslationService: () => 'openai',
                directBinary: {
                    transcribePcm16: async () => null,
                    streamBlob: async () => ({handled: true, subtitles, durationMs: 60_000}),
                    close: vi.fn(),
                },
                onUpdate: () => undefined,
            });
            const ok = await session.transcribe(blobFile, true);
            if (scenario === 'pending-reject') {
                expect(ok).toBe(true);
                expect(scalarCalls).toBe(0);
            } else {
                expect(ok).toBe(false);
                if (scenario === 'fallback-loop') expect(scalarCalls).toBe(1);
            }
        };
        await makeRunPassCancel('between-chunks');
        await makeRunPassCancel('pending-resolve');
        await makeRunPassCancel('pending-reject');
        await makeRunPassCancel('fallback-loop');
    });

    it('支持 stream-blob-asr JSON cue delta（0 B PCM IPC）、有界断点续传、异常与不匹配清理及 >200 MB 回退保护', async () => {
        const mod = await import('@/src/features/video-subtitle/local-media/transcriptionService');
        const {
            LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY,
            LOCAL_MEDIA_DIRECT_MEDIA_CHANNEL_NAME,
            MAX_LOCAL_MEDIA_CHECKPOINT_AGE_MS,
            MAX_LOCAL_MEDIA_CHECKPOINT_BYTES,
            MAX_LOCAL_MEDIA_CHECKPOINT_CUES,
            MAX_LOCAL_MEDIA_CHECKPOINTS,
            LocalMediaTranscriptionSession,
            buildLocalMediaCheckpointKey,
            createBlobStreamClient,
            createDirectBinaryTranscriptionTransport,
            createLocalMediaCheckpointStore,
        } = mod;
        const file = new Blob([new Uint8Array([1, 2, 3, 4])], {type: 'video/mp4'});

        // 1. createBlobStreamClient: pong without supportsStreamBlobAsr -> returns null
        const legacyEndpoint = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => {
                const msg = data as {kind: string; requestId: string};
                if (msg.kind === 'stream-blob-ping') {
                    queueMicrotask(() => legacyEndpoint.onmessage?.({data: {kind: 'stream-blob-pong', requestId: msg.requestId}} as MessageEvent<unknown>));
                }
            },
            close: vi.fn(),
        };
        const legacyClient = createBlobStreamClient(legacyEndpoint, 50, 1_000);
        expect(await legacyClient.streamBlobAsr({
            streamId: 's', file, model: 'base', sourceLanguage: 'en', signal: new AbortController().signal,
        })).toBeNull();
        legacyClient.close();

        // 2. createBlobStreamClient: supportsStreamBlobAsr: true, all optional fields, cue delta chain, idle timer reset, pre-abort/closed
        const postedAsr: Array<Record<string, unknown>> = [];
        let asrEndpointRef!: {onmessage: ((event: MessageEvent<unknown>) => void) | null};
        const asrEndpoint = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => {
                const msg = data as Record<string, unknown>;
                postedAsr.push(msg);
                if (msg.kind === 'stream-blob-ping') {
                    queueMicrotask(() => {
                        asrEndpointRef.onmessage?.({
                            data: {kind: 'stream-blob-pong', requestId: msg.requestId, supportsStreamBlobAsr: true},
                        } as MessageEvent<unknown>);
                    });
                }
            },
            close: vi.fn(),
        };
        asrEndpointRef = asrEndpoint;
        vi.useFakeTimers();
        const asrClient = createBlobStreamClient(asrEndpoint, 20, 50);
        const preAbort = new AbortController();
        preAbort.abort();
        expect(await asrClient.streamBlobAsr({streamId: 's', file, model: 'base', sourceLanguage: 'en', signal: preAbort.signal})).toBeNull();
        const seenDeltas: number[] = [];
        const asrPromise = asrClient.streamBlobAsr({
            streamId: 's-asr',
            file,
            model: 'sensevoice-small',
            sourceLanguage: 'auto',
            seekToMs: 2_000,
            enableVad: false,
            probeSubtitles: false,
            firstWindowMs: 8_000,
            windowMs: 20_000,
            overlapMs: 1_000,
            expectedDurationMs: 60_000,
            signal: new AbortController().signal,
            onCueDelta: async (delta) => {
                seenDeltas.push(delta.sequence);
                if (delta.sequence === 1) throw new Error('delta ignored by transport');
            },
        });
        await vi.advanceTimersByTimeAsync(1);
        const asrMsg = postedAsr.find(m => m.kind === 'stream-blob-asr')!;
        expect(asrMsg).toMatchObject({
            kind: 'stream-blob-asr',
            streamId: 's-asr',
            model: 'sensevoice-small',
            sourceLanguage: 'auto',
            seekToMs: 2_000,
            enableVad: false,
            probeSubtitles: false,
            firstWindowMs: 8_000,
            windowMs: 20_000,
            overlapMs: 1_000,
            expectedDurationMs: 60_000,
        });
        const reqId = asrMsg.requestId as string;
        await vi.advanceTimersByTimeAsync(30);
        asrEndpoint.onmessage?.({
            data: {
                kind: 'stream-blob-cue-delta',
                requestId: reqId,
                delta: {sequence: 0, windowStartMs: 2_000, windowEndMs: 4_000, cues: [{startMs: 2_000, endMs: 3_000, text: 'Hi'}]},
            },
        } as MessageEvent<unknown>);
        await vi.advanceTimersByTimeAsync(30);
        asrEndpoint.onmessage?.({
            data: {
                kind: 'stream-blob-cue-delta',
                requestId: reqId,
                delta: {sequence: 1, windowStartMs: 4_000, windowEndMs: 6_000, cues: [{startMs: 4_000, endMs: 5_000, text: 'There'}]},
            },
        } as MessageEvent<unknown>);
        asrEndpoint.onmessage?.({
            data: {kind: 'stream-blob-result', requestId: reqId, result: {handled: true, durationMs: 6_000, windowCount: 2}},
        } as MessageEvent<unknown>);
        await vi.advanceTimersByTimeAsync(1);
        expect(await asrPromise).toEqual({handled: true, durationMs: 6_000, windowCount: 2});
        expect(seenDeltas).toEqual([0, 1]);
        // Optional callback omitted branch & defaults
        const asrPromiseNoCb = asrClient.streamBlobAsr({
            streamId: 's-asr-2', file, model: 'base', sourceLanguage: 'en', signal: new AbortController().signal,
        });
        await vi.advanceTimersByTimeAsync(1);
        const asrMsg2 = postedAsr.filter(m => m.kind === 'stream-blob-asr')[1]!;
        expect(asrMsg2.enableVad).toBe(true);
        expect(asrMsg2.probeSubtitles).toBe(true);
        asrEndpoint.onmessage?.({
            data: {
                kind: 'stream-blob-cue-delta',
                requestId: asrMsg2.requestId,
                delta: {sequence: 0, windowStartMs: 0, windowEndMs: 1_000, cues: []},
            },
        } as MessageEvent<unknown>);
        asrEndpoint.onmessage?.({
            data: {kind: 'stream-blob-result', requestId: asrMsg2.requestId, result: {handled: true}},
        } as MessageEvent<unknown>);
        expect(await asrPromiseNoCb).toEqual({handled: true});
        // Handshake failure & closed path
        asrClient.close();
        expect(await asrClient.streamBlobAsr({streamId: 's', file, model: 'base', sourceLanguage: 'en', signal: new AbortController().signal})).toBeNull();
        vi.useRealTimers();

        const failHandshakeClient = createBlobStreamClient({onmessage: null, postMessage: vi.fn(), close: vi.fn()}, 10, 50);
        expect(await failHandshakeClient.streamBlobAsr({streamId: 's', file, model: 'base', sourceLanguage: 'en', signal: new AbortController().signal})).toBeNull();
        failHandshakeClient.close();

        // BroadcastChannel streamBlobAsr lazy creation + closed
        const peers = new Map<string, Set<MockCh>>();
        class MockCh {
            onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
            constructor(readonly name: string) {
                if (!peers.has(name)) peers.set(name, new Set());
                peers.get(name)!.add(this);
            }
            postMessage(data: unknown) {
                queueMicrotask(() => {
                    for (const peer of peers.get(this.name) ?? []) {
                        if (peer !== this) peer.onmessage?.({data} as MessageEvent<unknown>);
                    }
                });
            }
            close() {
                peers.get(this.name)?.delete(this);
                this.onmessage = null;
            }
        }
        vi.stubGlobal('BroadcastChannel', MockCh);
        const responder = new MockCh(LOCAL_MEDIA_DIRECT_MEDIA_CHANNEL_NAME);
        responder.onmessage = (event) => {
            const msg = event.data as {kind: string; requestId: string};
            if (msg.kind === 'stream-blob-ping') responder.postMessage({kind: 'stream-blob-pong', requestId: msg.requestId, supportsStreamBlobAsr: true});
            if (msg.kind === 'stream-blob-asr') responder.postMessage({kind: 'stream-blob-result', requestId: msg.requestId, result: {handled: true, durationMs: 1_000}});
        };
        const transport = createDirectBinaryTranscriptionTransport(`pcm-asr-${crypto.randomUUID()}`, 50, 200)!;
        expect(await transport.streamBlobAsr!({streamId: 's', file, model: 'base', sourceLanguage: 'en', signal: new AbortController().signal})).toEqual({handled: true, durationMs: 1_000});
        transport.close();
        expect(await transport.streamBlobAsr!({streamId: 's', file, model: 'base', sourceLanguage: 'en', signal: new AbortController().signal})).toBeNull();
        responder.close();

        // 3. createLocalMediaCheckpointStore: keys, bounds, invalid/expired filtering, quota errors, null storage, throwing localStorage getter
        expect(buildLocalMediaCheckpointKey({fingerprint: 'fp', provider: 'native-qwen', model: 'Qwen/Qwen3-ASR-1.7B', sourceLanguage: 'en'})).toContain('""');
        expect(buildLocalMediaCheckpointKey({fingerprint: 'fp', provider: 'native-qwen', model: 'Qwen/Qwen3-ASR-1.7B', sourceLanguage: 'en', nativeBaseUrl: 'http://127.0.0.1:8000'})).toContain('127.0.0.1');
        const nullStore = createLocalMediaCheckpointStore(null);
        expect(nullStore.load('k')).toBeNull();
        nullStore.save({version: 1, key: 'k', fingerprint: 'fp', provider: 'browser', model: 'base', sourceLanguage: 'en', resumeAtMs: 1000, windowIndex: 1, durationMs: 5000, cues: [{startMs: 0, durationMs: 500, text: 'a'}], updatedAt: 1});
        nullStore.remove('k');

        const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
        Object.defineProperty(globalThis, 'localStorage', {configurable: true, get() { throw new Error('blocked'); }});
        try {
            const blockedStore = createLocalMediaCheckpointStore();
            expect(blockedStore.load('k')).toBeNull();
        } finally {
            if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
            else delete (globalThis as Record<string, unknown>).localStorage;
        }
        const defaultBacking = new Map<string, string>();
        Object.defineProperty(globalThis, 'localStorage', {
            configurable: true,
            value: {
                getItem: (k: string) => defaultBacking.get(k) ?? null,
                setItem: (k: string, v: string) => { defaultBacking.set(k, v); },
            },
        });
        try {
            const defaultStore = createLocalMediaCheckpointStore();
            const defaultEntryKey = buildLocalMediaCheckpointKey({fingerprint: 'fp-def', provider: 'browser', model: 'base', sourceLanguage: 'en'});
            defaultStore.save({version: 1, key: defaultEntryKey, fingerprint: 'fp-def', provider: 'browser', model: 'base', sourceLanguage: 'en', resumeAtMs: 1_000, windowIndex: 1, durationMs: 5_000, cues: [{startMs: 0, durationMs: 500, text: 'def'}], updatedAt: Date.now()});
            expect(defaultStore.load(defaultEntryKey)?.cues[0]?.text).toBe('def');
        } finally {
            if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
            else delete (globalThis as Record<string, unknown>).localStorage;
        }

        let currentNow = 1_000_000;
        const backing = new Map<string, string>();
        let failGet = false;
        let failSet = false;
        const fakeStorage: Pick<Storage, 'getItem' | 'setItem'> = {
            getItem: (k) => { if (failGet) throw new Error('get failed'); return backing.get(k) ?? null; },
            setItem: (k, v) => { if (failSet) throw new Error('quota'); backing.set(k, v); },
        };
        const store = createLocalMediaCheckpointStore(fakeStorage, () => currentNow);
        const makeEntry = (idx: number, overrides: Partial<import('@/src/features/video-subtitle/local-media/transcriptionService').LocalMediaPartialCheckpoint> = {}) => {
            const base = {fingerprint: `fp-${idx}`, provider: 'browser' as const, model: 'base' as const, sourceLanguage: 'en'};
            const key = buildLocalMediaCheckpointKey(base);
            return {
                version: 1 as const,
                key,
                ...base,
                resumeAtMs: 2_000,
                windowIndex: 1,
                durationMs: 10_000,
                cues: [{startMs: 0, durationMs: 1_000, text: `Line ${idx}`}],
                updatedAt: currentNow,
                ...overrides,
            };
        };
        // getItem throw, corrupt JSON, array JSON
        failGet = true;
        expect(store.load('x')).toBeNull();
        failGet = false;
        backing.set(LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY, '{bad json');
        expect(store.load('x')).toBeNull();
        backing.set(LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY, '[]');
        expect(store.load('x')).toBeNull();
        backing.delete(LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY);
        // Invalid entries rejected on save and filtered on read
        const invalidEntry = makeEntry(0);
        store.save({...invalidEntry, version: 2 as 1});
        store.save({...invalidEntry, fingerprint: ''});
        store.save({...invalidEntry, provider: 'unknown' as 'browser'});
        store.save({...invalidEntry, model: '' as 'base'});
        store.save({...invalidEntry, sourceLanguage: ''});
        store.save({...invalidEntry, resumeAtMs: 0});
        store.save({...invalidEntry, windowIndex: -1});
        store.save({...invalidEntry, durationMs: -1});
        store.save({...invalidEntry, updatedAt: Number.NaN});
        store.save({...invalidEntry, updatedAt: currentNow - MAX_LOCAL_MEDIA_CHECKPOINT_AGE_MS - 1});
        store.save({...invalidEntry, cues: []});
        store.save({...invalidEntry, cues: [null as unknown as {startMs: number; durationMs: number; text: string}]});
        store.save({...invalidEntry, cues: [{startMs: Number.NaN, durationMs: 100, text: 'bad'}]});
        store.save({...invalidEntry, cues: [{startMs: 0, durationMs: 100, text: '   '}]});
        store.save({...invalidEntry, cues: Array.from({length: MAX_LOCAL_MEDIA_CHECKPOINT_CUES + 1}, (_, i) => ({startMs: i, durationMs: 1, text: 'x'}))});
        store.save({...invalidEntry, cues: [{startMs: 0, durationMs: 100, text: 'a'.repeat(MAX_LOCAL_MEDIA_CHECKPOINT_BYTES + 10)}]});
        expect(store.load(invalidEntry.key)).toBeNull();
        backing.set(LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY, JSON.stringify({nullVal: null, [invalidEntry.key]: {...invalidEntry, version: 2}}));
        expect(store.load(invalidEntry.key)).toBeNull();
        backing.delete(LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY);
        // LRU eviction by count and by byte budget
        for (let i = 0; i < MAX_LOCAL_MEDIA_CHECKPOINTS + 2; i += 1) {
            currentNow = 1_000_000 + i * 10;
            store.save(makeEntry(i));
        }
        expect(store.load(makeEntry(0).key)).toBeNull();
        expect(store.load(makeEntry(MAX_LOCAL_MEDIA_CHECKPOINTS + 1).key)?.cues[0]?.text).toBe(`Line ${MAX_LOCAL_MEDIA_CHECKPOINTS + 1}`);
        // Byte budget eviction
        backing.delete(LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY);
        const bigText = 'b'.repeat(Math.floor(MAX_LOCAL_MEDIA_CHECKPOINT_BYTES * 0.6));
        currentNow = 2_000_000;
        const big1 = makeEntry(101, {cues: [{startMs: 0, durationMs: 100, text: bigText}]});
        store.save(big1);
        currentNow = 2_000_010;
        const big2 = makeEntry(102, {cues: [{startMs: 0, durationMs: 100, text: bigText}]});
        store.save(big2);
        expect(store.load(big1.key)).toBeNull();
        expect(store.load(big2.key)).not.toBeNull();
        // setItem quota failure ignored & remove missing/existing
        failSet = true;
        store.save(makeEntry(103));
        failSet = false;
        store.remove('missing-key');
        store.remove(big2.key);
        expect(store.load(big2.key)).toBeNull();

        // 4. LocalMediaTranscriptionSession: streamBlobAsr 0 B PCM, checkpoint save/resume/clear/mismatch, fallbacks & >200 MB guard
        const baseSend = async (raw: unknown) => {
            const msg = raw as {type: string};
            if (msg.type === 'fluentReadGetLocalVideoModelState') {
                return {success: true, models: ['tiny', 'base'], available: {tiny: true, base: true, small: false}};
            }
            if (msg.type === 'fluentReadPrepareLocalVideoModel') return {success: true, model: 'base'};
            return {success: true};
        };
        const memMap = new Map<string, import('@/src/features/video-subtitle/local-media/transcriptionService').LocalMediaPartialCheckpoint>();
        const memCheckpoints: import('@/src/features/video-subtitle/local-media/transcriptionService').LocalMediaCheckpointStore = {
            load: (k) => memMap.get(k) ?? null,
            save: (cp) => { memMap.set(cp.key, cp); },
            remove: (k) => { memMap.delete(k); },
        };
        // 4a. streamBlobAsr happy path (embedded subtitles + multi-delta JSON cue deltas + clear on completion)
        const embeddedAsrSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => `[ZH]${text}`,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: memCheckpoints,
            directBinary: {
                transcribePcm16: vi.fn(async () => { throw new Error('must not send PCM'); }),
                streamBlobAsr: async () => ({handled: true, subtitles: [{startMs: 0, endMs: 1_200, text: 'Soft sub'}]}),
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await embeddedAsrSession.transcribe(file, false)).toBe(true);
        expect(embeddedAsrSession.getSnapshot().cues[0]?.text).toBe('Soft sub');

        // 4b. streamBlobAsr saves checkpoint on cancel & resumes with seekToMs, then clears on complete
        const seenSeeks: Array<number | undefined> = [];
        let runNumber = 0;
        let resumableSession!: LocalMediaTranscriptionSession;
        resumableSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => `ZH:${text}`,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: memCheckpoints,
            directBinary: {
                transcribePcm16: vi.fn(async () => { throw new Error('must not send PCM'); }),
                streamBlobAsr: async (req) => {
                    runNumber += 1;
                    seenSeeks.push(req.seekToMs);
                    if (runNumber === 1) {
                        await req.onCueDelta?.({
                            sequence: 0,
                            windowStartMs: 0,
                            windowEndMs: 3_000,
                            cues: [{startMs: 0, endMs: 2_000, text: 'First completed sentence.', words: [{text: 'First', startMs: 0, endMs: 400}]}],
                        });
                        resumableSession.cancel();
                        await req.onCueDelta?.({
                            sequence: 1,
                            windowStartMs: 3_000,
                            windowEndMs: 6_000,
                            cues: [{startMs: 3_000, endMs: 4_000, text: 'Ignored after cancel.'}],
                        });
                        return {handled: true, durationMs: 6_000};
                    }
                    await req.onCueDelta?.({
                        sequence: 0,
                        windowStartMs: 3_000,
                        windowEndMs: 6_000,
                        cues: [
                            {startMs: 3_000, endMs: 4_500, text: 'Second resumed sentence.'},
                            {startMs: 4_600, endMs: 5_200, text: ''},
                        ],
                    });
                    return {handled: true, durationMs: 6_000};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await resumableSession.transcribe(file, false)).toBe(false);
        expect(memMap.size).toBe(1);
        // reset({clearCheckpoint: false}) preserves checkpoint; resume picks up seekToMs=3000
        resumableSession.reset({clearCheckpoint: false});
        expect(memMap.size).toBe(1);
        expect(await resumableSession.transcribe(file, true)).toBe(true);
        expect(seenSeeks).toEqual([undefined, 3_000]);
        expect(memMap.size).toBe(0);
        const resumedTexts = resumableSession.getSnapshot().cues.map(c => c.text).join(' ');
        expect(resumedTexts).toContain('First completed sentence.');
        expect(resumedTexts).toContain('Second resumed sentence.');

        // 4c. explicit reset() clears checkpoint; cache hit clears stale checkpoint; identity mismatch clears checkpoint
        const mismatchKey = buildLocalMediaCheckpointKey({
            fingerprint: await (await import('@/src/features/video-subtitle/transcriptionCache')).computeLocalMediaCacheFingerprint(file),
            provider: 'browser',
            model: 'base',
            sourceLanguage: 'en',
        });
        memMap.set(mismatchKey, {
            version: 1, key: mismatchKey, fingerprint: 'wrong', provider: 'browser', model: 'base', sourceLanguage: 'en',
            resumeAtMs: 5_000, windowIndex: 1, durationMs: 10_000, cues: [{startMs: 0, durationMs: 1_000, text: 'Stale'}], updatedAt: Date.now(),
        });
        const mismatchSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: memCheckpoints,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlobAsr: async (req) => {
                    expect(req.seekToMs).toBeUndefined();
                    await req.onCueDelta?.({sequence: 0, windowStartMs: 0, windowEndMs: 2_000, cues: [{startMs: 0, endMs: 1_500, text: 'Fresh completed sentence.'}]});
                    await req.onCueDelta?.({sequence: 1, windowStartMs: 2_000, windowEndMs: 4_000, cues: [{startMs: 2_000, endMs: 3_500, text: 'Second delta sentence.'}]});
                    return {handled: true};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        const mismatchOk = await mismatchSession.transcribe(file, false);
        expect(mismatchSession.getSnapshot().error).toBe('');
        expect(mismatchOk).toBe(true);
        expect(memMap.size).toBe(0);

        // duration mismatch clears checkpoint and errors
        memMap.set(mismatchKey, {
            version: 1,
            key: mismatchKey,
            fingerprint: await (await import('@/src/features/video-subtitle/transcriptionCache')).computeLocalMediaCacheFingerprint(file),
            provider: 'browser',
            model: 'base',
            sourceLanguage: 'en',
            resumeAtMs: 50_000,
            windowIndex: 2,
            durationMs: 60_000,
            cues: [{startMs: 0, durationMs: 1_000, text: 'Too far'}],
            updatedAt: Date.now(),
        });
        const durMismatchSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: memCheckpoints,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlobAsr: async () => ({handled: true, durationMs: 10_000}),
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await durMismatchSession.transcribe(file, false)).toBe(false);
        expect(durMismatchSession.getSnapshot().error).toContain('断点与当前媒体时长不匹配');
        expect(memMap.size).toBe(0);

        // explicit reset removes active checkpoint
        memMap.set(mismatchKey, {
            version: 1,
            key: mismatchKey,
            fingerprint: await (await import('@/src/features/video-subtitle/transcriptionCache')).computeLocalMediaCacheFingerprint(file),
            provider: 'browser',
            model: 'base',
            sourceLanguage: 'en',
            resumeAtMs: 2_000,
            windowIndex: 1,
            durationMs: 10_000,
            cues: [{startMs: 0, durationMs: 1_000, text: 'Keep until reset'}],
            updatedAt: Date.now(),
        });
        const resetSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: memCheckpoints,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlobAsr: async () => { throw new Error('stop after binding key'); },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await resetSession.transcribe(file, false)).toBe(false);
        expect(memMap.size).toBe(1);
        resetSession.reset();
        expect(memMap.size).toBe(0);

        // full cache hit clears stale checkpoint
        memMap.set(mismatchKey, {
            version: 1,
            key: mismatchKey,
            fingerprint: await (await import('@/src/features/video-subtitle/transcriptionCache')).computeLocalMediaCacheFingerprint(file),
            provider: 'browser',
            model: 'base',
            sourceLanguage: 'en',
            resumeAtMs: 2_000,
            windowIndex: 1,
            durationMs: 10_000,
            cues: [{startMs: 0, durationMs: 1_000, text: 'Stale before cache'}],
            updatedAt: Date.now(),
        });
        const cacheHitSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetVideoAiSubtitleCache') {
                    return {success: true, hit: true, cues: [{startMs: 0, durationMs: 1_000, text: 'Cached!'}]};
                }
                return baseSend(raw);
            },
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: memCheckpoints,
            onUpdate: () => undefined,
        });
        expect(await cacheHitSession.transcribe(file, false)).toBe(true);
        expect(memMap.size).toBe(0);

        // 4d. streamBlobAsr error propagation (onCueDelta throws, non-fallback fallbackReason throws)
        const nonFallbackErrSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: null,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlobAsr: async () => ({handled: false, fallbackReason: 'model-load-failed'}),
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await nonFallbackErrSession.transcribe(file, false)).toBe(false);
        expect(nonFallbackErrSession.getSnapshot().error).toBe('model-load-failed');

        const deltaErrSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: null,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlobAsr: async (req) => {
                    await req.onCueDelta?.({sequence: 0, windowStartMs: 0, windowEndMs: 1_000, cues: [{startMs: 0, endMs: 500, text: 'Boom'}]});
                    return {handled: true};
                },
                close: vi.fn(),
            },
            onUpdate: (snap) => {
                if (snap.phase === 'transcribing') throw new Error('ui delta boom');
            },
        });
        expect(await deltaErrSession.transcribe(file, false)).toBe(false);
        expect(deltaErrSession.getSnapshot().error).toBe('ui delta boom');

        // 4e. fallback: pcm16 -> streamBlob (with seekToMs), whole-file -> skips streamBlob, >200 MB rejected cleanly
        const pcm2 = makeSpeechPcm(2);
        const streamBlobFallbackSpy = vi.fn(async (req: import('@/src/features/video-subtitle/local-media/transcriptionService').LocalMediaBlobStreamRequest) => {
            await req.onWindow?.({startMs: 2_000, endMs: 4_000, pcm: pcm2, sequence: 0});
            return {handled: true, durationMs: 4_000};
        });
        memMap.set(mismatchKey, {
            version: 1,
            key: mismatchKey,
            fingerprint: await (await import('@/src/features/video-subtitle/transcriptionCache')).computeLocalMediaCacheFingerprint(file),
            provider: 'browser',
            model: 'base',
            sourceLanguage: 'en',
            resumeAtMs: 2_000,
            windowIndex: 1,
            durationMs: 4_000,
            cues: [{startMs: 0, durationMs: 1_000, text: 'Seeded'}],
            updatedAt: Date.now(),
        });
        const pcm16FallbackSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: memCheckpoints,
            directBinary: {
                transcribePcm16: async () => ({text: 'Blob fallback.', segments: [{startMs: 0, endMs: 1_000, text: 'Blob fallback.'}]}),
                streamBlobAsr: async () => ({handled: false, fallbackReason: 'asr-orchestrator-unavailable'}),
                streamBlob: streamBlobFallbackSpy,
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await pcm16FallbackSession.transcribe(file, false)).toBe(true);
        expect(streamBlobFallbackSpy).toHaveBeenCalledOnce();
        expect(streamBlobFallbackSpy.mock.calls[0]?.[0].seekToMs).toBe(2_000);

        const skipBlobSpy = vi.fn(async () => ({handled: true}));
        const decodeWhole = vi.fn(async () => makeAudioBuffer(makeSpeechPcm(24)));
        const wholeFallbackSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadTranscribeLocalVideoAudio') {
                    return {success: true, text: 'Second window.', segments: [{startMs: 0, endMs: 1_000, text: 'Second window.'}]};
                }
                return baseSend(raw);
            },
            translate: async text => text,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: memCheckpoints,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlobAsr: async () => ({handled: false, fallback: 'whole-file', fallbackReason: 'unsupported-codec'}),
                streamBlob: skipBlobSpy,
                close: vi.fn(),
            },
            decode: {decodeAudioData: decodeWhole},
            onUpdate: () => undefined,
        });
        // Seed checkpoint covering first window (tiny = 10_000ms) so whole-file fallback skips window 0
        const tinyKey = buildLocalMediaCheckpointKey({
            fingerprint: await (await import('@/src/features/video-subtitle/transcriptionCache')).computeLocalMediaCacheFingerprint(file),
            provider: 'browser',
            model: 'tiny',
            sourceLanguage: 'en',
        });
        memMap.set(tinyKey, {
            version: 1,
            key: tinyKey,
            fingerprint: await (await import('@/src/features/video-subtitle/transcriptionCache')).computeLocalMediaCacheFingerprint(file),
            provider: 'browser',
            model: 'tiny',
            sourceLanguage: 'en',
            resumeAtMs: 11_000,
            windowIndex: 1,
            durationMs: 24_000,
            cues: [{startMs: 0, durationMs: 1_000, text: 'Already done.'}],
            updatedAt: Date.now(),
        });
        expect(await wholeFallbackSession.transcribe(file, false)).toBe(true);
        expect(skipBlobSpy).not.toHaveBeenCalled();
        expect(decodeWhole).toHaveBeenCalledOnce();
        expect(wholeFallbackSession.getSnapshot().cues.some(c => c.text.includes('Already done.'))).toBe(true);

        // >200 MB file falling back to whole-file decode throws clear actionable error
        const oversizedFakeFile = {
            size: MAX_LOCAL_MEDIA_FILE_BYTES + 1,
            type: 'video/mp4',
            slice: () => new Blob([new Uint8Array([1])]),
            arrayBuffer: vi.fn(async () => new ArrayBuffer(0)),
        };
        Object.setPrototypeOf(oversizedFakeFile, Blob.prototype);
        const oversizedSession = new LocalMediaTranscriptionSession({
            send: baseSend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: null,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlobAsr: async () => ({handled: false, fallback: 'whole-file', fallbackReason: 'unsupported'}),
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await oversizedSession.transcribe(oversizedFakeFile as unknown as Blob, false)).toBe(false);
        expect(oversizedSession.getSnapshot().error).toContain('200 MB');
        expect(oversizedFakeFile.arrayBuffer).not.toHaveBeenCalled();

        // native-qwen checkpoint identity mismatch branch (covers nativeBaseUrl in buildLocalMediaCheckpointKey + matchesCheckpointIdentity)
        const qwenFingerprint = await (await import('@/src/features/video-subtitle/transcriptionCache')).computeLocalMediaCacheFingerprint(file);
        const qwenKey = buildLocalMediaCheckpointKey({
            fingerprint: qwenFingerprint,
            provider: 'native-qwen',
            model: 'Qwen/Qwen3-ASR-1.7B',
            sourceLanguage: 'en',
            nativeBaseUrl: 'http://127.0.0.1:8000',
        });
        memMap.set(qwenKey, {
            version: 1,
            key: qwenKey,
            fingerprint: qwenFingerprint,
            provider: 'native-qwen',
            model: 'Qwen/Qwen3-ASR-1.7B',
            sourceLanguage: 'en',
            nativeBaseUrl: 'http://127.0.0.1:9999',
            resumeAtMs: 1_000,
            windowIndex: 1,
            durationMs: 2_000,
            cues: [{startMs: 0, durationMs: 500, text: 'Old qwen'}],
            updatedAt: Date.now(),
        });
        const qwenSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadTranscribeLocalVideoAudio') {
                    return {success: true, text: 'Qwen line.', segments: [{startMs: 0, endMs: 1_000, text: 'Qwen line.'}]};
                }
                return baseSend(raw);
            },
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'native-qwen',
            getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            checkpoints: memCheckpoints,
            decode: {decodeAudioData: async () => makeAudioBuffer(pcm2)},
            onUpdate: () => undefined,
        });
        expect(await qwenSession.transcribe(file, false)).toBe(true);
    });

    it('close() 发送 active stream-blob-cancel、onCueDelta/onWindow 抛错中止流、解码完成时若已取消立即返回 false', async () => {
        const {createBlobStreamClient} = await import('@/src/features/video-subtitle/local-media/transcriptionService');
        // 1. close() posts stream-blob-cancel for active non-ping requestIds and NOT for blob-ping:*
        const posted: Array<{kind: string; requestId?: string}> = [];
        const endpoint = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: vi.fn((data: {kind: string; requestId?: string}) => {
                posted.push(data);
                if (data.kind === 'stream-blob-ping') {
                    queueMicrotask(() => endpoint.onmessage?.({
                        data: {kind: 'stream-blob-pong', requestId: data.requestId, supportsStreamBlobAsr: true},
                    } as MessageEvent<unknown>));
                }
            }),
            close: vi.fn(),
        };
        const client = createBlobStreamClient(endpoint, 50, 500);
        const activeBlobPromise = client.streamBlobAsr({
            streamId: 's-close',
            file: new Blob([new Uint8Array([1, 2])], {type: 'video/mp4'}),
            model: 'base',
            sourceLanguage: 'en',
            signal: new AbortController().signal,
        });
        await vi.waitFor(() => expect(posted.some(m => m.kind === 'stream-blob-asr')).toBe(true));
        const activeRequestId = posted.find(m => m.kind === 'stream-blob-asr')!.requestId!;
        client.close();
        expect(await activeBlobPromise).toBeNull();
        expect(posted).toContainEqual({kind: 'stream-blob-cancel', requestId: activeRequestId});
        expect(endpoint.close).toHaveBeenCalledTimes(1);

        // Close while handshake ping is pending must NOT send stream-blob-cancel for blob-ping:*
        const pingPosted: Array<{kind: string; requestId?: string}> = [];
        const pingClient = createBlobStreamClient({
            onmessage: null,
            postMessage: (d: {kind: string; requestId?: string}) => { pingPosted.push(d); },
            close: vi.fn(),
        }, 50, 500);
        const pingPromise = pingClient.streamBlobAsr({
            streamId: 's-ping',
            file: new Blob([new Uint8Array([1])], {type: 'video/mp4'}),
            model: 'base',
            sourceLanguage: 'en',
            signal: new AbortController().signal,
        });
        pingClient.close();
        expect(await pingPromise).toBeNull();
        expect(pingPosted.some(m => m.kind === 'stream-blob-cancel')).toBe(false);

        const readySend = async (raw: unknown) => {
            const msg = raw as {type: string};
            if (msg.type === 'fluentReadGetLocalVideoModelState') {
                return {success: true, models: ['base'], available: {base: true}};
            }
            return {success: true};
        };

        // 2. onCueDelta throw aborts the per-stream AbortSignal
        const asrAbortEvents: boolean[] = [];
        const deltaThrowSession = new LocalMediaTranscriptionSession({
            send: readySend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: null,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlobAsr: async (req) => {
                    req.signal.addEventListener('abort', () => asrAbortEvents.push(true));
                    await req.onCueDelta?.({
                        sequence: 0,
                        windowStartMs: 0,
                        windowEndMs: 1000,
                        cues: null as unknown as Array<{startMs: number; endMs: number; text: string}>,
                    });
                    return {handled: false, fallback: 'whole-file'};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await deltaThrowSession.transcribe(new Blob([new Uint8Array([1])], {type: 'video/mp4'}), false)).toBe(false);
        expect(asrAbortEvents.length).toBeGreaterThanOrEqual(1);

        // 3. onWindow throw aborts the per-stream AbortSignal
        let windowAborted = false;
        const winThrowSession = new LocalMediaTranscriptionSession({
            send: async (raw) => {
                const msg = raw as {type: string};
                if (msg.type === 'fluentReadGetLocalVideoModelState') {
                    return {success: true, models: ['base'], available: {base: true}};
                }
                throw new Error('window transcribe boom');
            },
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: null,
            directBinary: {
                transcribePcm16: async () => { throw new Error('window transcribe boom'); },
                streamBlob: async (req) => {
                    req.signal.addEventListener('abort', () => { windowAborted = true; });
                    await req.onWindow?.({startMs: 0, endMs: 1000, pcm: new Float32Array(1600), sequence: 0});
                    return {handled: true, durationMs: 1000};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await winThrowSession.transcribe(new Blob([new Uint8Array([1])], {type: 'video/mp4'}), false)).toBe(false);
        expect(windowAborted).toBe(true);

        // 4. Parent cancel during streamBlobAsr & decodeLocalMediaToPcm16k returns false immediately
        let parentAbortForwarded = false;
        const cancelDuringAsr = new LocalMediaTranscriptionSession({
            send: readySend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: null,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlobAsr: async (req) => {
                    req.signal.addEventListener('abort', () => { parentAbortForwarded = true; });
                    cancelDuringAsr.cancel();
                    return {handled: false};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await cancelDuringAsr.transcribe(new Blob([new Uint8Array([1])], {type: 'video/mp4'}), false)).toBe(false);
        expect(parentAbortForwarded).toBe(true);

        let parentAbortLegacy = false;
        const cancelDuringLegacy = new LocalMediaTranscriptionSession({
            send: readySend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: null,
            directBinary: {
                transcribePcm16: async () => null,
                streamBlob: async (req) => {
                    req.signal.addEventListener('abort', () => { parentAbortLegacy = true; });
                    cancelDuringLegacy.cancel();
                    return {handled: false};
                },
                close: vi.fn(),
            },
            onUpdate: () => undefined,
        });
        expect(await cancelDuringLegacy.transcribe(new Blob([new Uint8Array([1])], {type: 'video/mp4'}), false)).toBe(false);
        expect(parentAbortLegacy).toBe(true);

        const cancelAfterDecode = new LocalMediaTranscriptionSession({
            send: readySend,
            translate: async text => text,
            getModel: () => 'base',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            checkpoints: null,
            decode: {
                decodeAudioData: async () => {
                    cancelAfterDecode.cancel();
                    return makeAudioBuffer(new Float32Array(16_000).fill(0.2));
                },
            },
            onUpdate: () => undefined,
        });
        expect(await cancelAfterDecode.transcribe(new Blob([new Uint8Array([1])], {type: 'video/mp4'}), false)).toBe(false);

        // Stale revision returned normally from decodeLocalMediaToPcm16k hits post-decode isCurrent() guard
        vi.resetModules();
        let onDecoded!: () => void;
        vi.doMock('@/src/features/video-subtitle/local-media/audioDecoder', async (importOriginal) => {
            const actual = await importOriginal<typeof import('@/src/features/video-subtitle/local-media/audioDecoder')>();
            return {
                ...actual,
                decodeLocalMediaToPcm16k: async () => {
                    onDecoded();
                    return {pcm: new Float32Array(16_000).fill(0.2), durationMs: 1_000};
                },
            };
        });
        try {
            const {LocalMediaTranscriptionSession: MockedSession} = await import('@/src/features/video-subtitle/local-media/transcriptionService');
            const staleSession = new MockedSession({
                send: readySend,
                translate: async text => text,
                getModel: () => 'base',
                getSourceLanguage: () => 'en',
                getTargetLanguage: () => 'zh-Hans',
                getProvider: () => 'browser',
                getNativeBaseUrl: () => '',
                checkpoints: null,
                onUpdate: () => undefined,
            });
            onDecoded = () => staleSession.cancel();
            expect(await staleSession.transcribe(new Blob([new Uint8Array([1])], {type: 'video/mp4'}), false)).toBe(false);
        } finally {
            vi.doUnmock('@/src/features/video-subtitle/local-media/audioDecoder');
            vi.resetModules();
        }
    });
});
