import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  consolidateVideoAiFullCues,
  VideoAiFullCaptureController,
} from '@/src/features/video-subtitle/content/video-ai/fullCapture';
import {normalizeCompletedVideoAiSubtitleCues} from '@/src/features/video-subtitle/transcriptionCache';
import type { VideoAiAudioChunk, VideoAiFullCaptureOptions } from '@/src/features/video-subtitle/content/video-ai/fullCapture';
import {registerVideoPcmWorklet, type PcmWorkletScope} from '@/src/features/video-subtitle/content/video-ai/pcmWorklet';
import {VideoAiTranscriptStabilizer, type VideoAiStabilizedCue} from '@/src/features/video-subtitle/content/video-ai/streamingTranscript';
import {mergeVideoAiSubtitleCues, normalizeVideoAiSubtitleTimeline} from '@/src/features/video-subtitle/content/video-ai/cueTimeline';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('PCM AudioWorklet renderer', () => {
  it('batches variable stereo quanta into transferred mono PCM and keeps absent inputs silent', () => {
    const postMessage = vi.fn(); let Processor!: new () => {process(inputs: Float32Array[][]): boolean};
    const scope: PcmWorkletScope = {sampleRate: 16000, AudioWorkletProcessor: class {port = {postMessage};},
      registerProcessor(name, value) {expect(name).toBe('fluent-read-video-pcm'); Processor = value;}};
    registerVideoPcmWorklet(scope); const processor = new Processor();
    expect(processor.process([])).toBe(true); expect(processor.process([[]])).toBe(true);
    processor.process([[new Float32Array(128).fill(.6), new Float32Array(128).fill(.2)]]);
    expect(postMessage).not.toHaveBeenCalled();
    processor.process([[new Float32Array(4096 - 128).fill(.4), new Float32Array(4096 - 128).fill(.4)]]);
    expect(postMessage).toHaveBeenCalledTimes(2);
    const first = postMessage.mock.calls[0]!, second = postMessage.mock.calls[1]!;
    expect(first[0].sampleRate).toBe(16000); expect(first[0].pcm.length).toBe(2048);
    expect(first[0].pcm[0]).toBeCloseTo(.4); expect(first[0].pcm[2047]).toBeCloseTo(.4);
    expect(first[1]).toEqual([first[0].pcm.buffer]); expect(second[0].pcm).not.toBe(first[0].pcm);
  });

  it('uses mono fast-path and flushes partial buffered samples only on explicit flush message', () => {
    const postMessage = vi.fn();
    const port: {postMessage: typeof postMessage; onmessage?: ((event: {data?: unknown}) => void) | null} = {postMessage};
    let Processor!: new () => {process(inputs: Float32Array[][]): boolean};
    const scope: PcmWorkletScope = {
      sampleRate: 16000,
      AudioWorkletProcessor: class {port = port;},
      registerProcessor(_name, value) {Processor = value;},
    };
    registerVideoPcmWorklet(scope);
    const processor = new Processor();
    port.onmessage?.({data: {type: 'noop'}});
    port.onmessage?.({data: {type: 'flush'}});
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenLastCalledWith({type: 'flushed'});

    postMessage.mockClear();
    processor.process([[new Float32Array(300).fill(0.25)]]);
    expect(postMessage).not.toHaveBeenCalled();
    port.onmessage?.({data: {type: 'flush'}});
    expect(postMessage).toHaveBeenCalledTimes(2);
    const flushed = postMessage.mock.calls[0]!;
    expect(flushed[0].pcm).toHaveLength(300);
    expect(flushed[0].pcm[0]).toBeCloseTo(0.25);
    expect(flushed[1]).toEqual([flushed[0].pcm.buffer]);
    expect(postMessage.mock.calls[1]).toEqual([{type: 'flushed'}]);
    port.onmessage?.({data: {type: 'flush'}});
    expect(postMessage).toHaveBeenCalledTimes(3);
    expect(postMessage).toHaveBeenLastCalledWith({type: 'flushed'});
  });
});

describe('本地 AI 完整视频字幕合并', () => {
  it('含标点的跨窗原文只提交新增部分，最终合并与时间轴不重复旧句尾', () => {
    const stabilizer = new VideoAiTranscriptStabilizer({mode: 'complete'});
    const first = stabilizer.ingest({startMs: 0, durationMs: 2000, availableAtMs: 2000, text: '早安，今天晴朗。'});
    const second = stabilizer.ingest({startMs: 1000, durationMs: 4000, availableAtMs: 5000, text: '嗯，早安，今天晴朗。接着出发。'});
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0].text).toBe('接着出发。');
    expect(second[0].cueId).not.toBe(first[0].cueId);
    const merged = mergeVideoAiSubtitleCues([...first, ...second]).map(cue => {
      if (!('availableAtMs' in cue) || typeof cue.availableAtMs !== 'number'
        || !('spokenEndMs' in cue) || typeof cue.spokenEndMs !== 'number') {
        throw new Error('合并字幕丢失稳定时间元数据');
      }
      return {...cue, availableAtMs: cue.availableAtMs, spokenEndMs: cue.spokenEndMs};
    });
    const finalized = normalizeVideoAiSubtitleTimeline(consolidateVideoAiFullCues(merged));
    expect(finalized.map(cue => cue.text)).toEqual(['早安，今天晴朗。', '接着出发。']);
  });

  it('完整模式只合并有校正证据的重叠句子', () => {
    const cues = consolidateVideoAiFullCues([
      {
        startMs: 15_000,
        durationMs: 3_800,
        spokenEndMs: 18_200,
        availableAtMs: 0,
        text: 'Back inside, the team compared both models and recorded every observation.',
      },
      {
        startMs: 15_300,
        durationMs: 2_000,
        spokenEndMs: 17_000,
        availableAtMs: 0,
        partial: true,
        text: 'Back in some parts of the window,',
      },
    ]);

    expect(cues).toHaveLength(2);
    expect(cues.map((cue) => cue.text)).toEqual([
      'Back inside, the team compared both models and recorded every observation.',
      'Back in some parts of the window,',
    ]);

    const corrected = consolidateVideoAiFullCues([
      {
        startMs: 15_000,
        durationMs: 3_800,
        spokenEndMs: 18_200,
        availableAtMs: 0,
        text: 'Back inside, the team compared both models and recorded every observation.',
      },
      {
        startMs: 15_300,
        durationMs: 2_000,
        spokenEndMs: 17_000,
        availableAtMs: 0,
        partial: true,
        text: 'Back inside, the team compared both models and recorded every observation',
      },
    ]);
    expect(corrected).toHaveLength(1);
    expect(corrected[0].text).toContain('compared both models');

    const shorterCorrection = consolidateVideoAiFullCues([
      {
        startMs: 20_000,
        durationMs: 3_800,
        spokenEndMs: 23_800,
        availableAtMs: 0,
        text: 'At Sunrise, the research team opened the lab and checked the new system.',
      },
      {
        startMs: 20_300,
        durationMs: 1_200,
        spokenEndMs: 21_500,
        availableAtMs: 0,
        partial: true,
        text: 'At Sunrise, the research team opened 11.',
      },
    ]);
    expect(shorterCorrection).toHaveLength(1);
    expect(shorterCorrection[0].text).toContain('checked the new system');

    const longerCorrection = consolidateVideoAiFullCues([
      {
        startMs: 25_000,
        durationMs: 1_200,
        spokenEndMs: 26_200,
        availableAtMs: 0,
        partial: true,
        text: 'The team compared both models.',
      },
      {
        startMs: 25_300,
        durationMs: 3_800,
        spokenEndMs: 29_100,
        availableAtMs: 0,
        text: 'The team compared both models carefully and recorded every observation.',
      },
    ]);
    expect(longerCorrection).toHaveLength(1);
    expect(longerCorrection[0].text).toContain('carefully and recorded');
  });

  it('does not merge common-first-word sentences or semantic numeric/negation changes', () => {
    const cases = [
      ['The system is ready for the next experiment.', 'The results are available on the screen.'],
      ['Opened 11 windows today for review.', 'Opened 12 windows today for review.'],
      ['We can release the local model today.', 'We cannot release the local model today.'],
    ];
    for (const [first, second] of cases) {
      const cues = consolidateVideoAiFullCues([
        {startMs: 1_000, durationMs: 2_000, spokenEndMs: 3_000, availableAtMs: 0, text: first},
        {startMs: 1_400, durationMs: 2_000, spokenEndMs: 3_400, availableAtMs: 0, text: second},
      ]);
      expect(cues.map((cue) => cue.text)).toEqual([first, second]);
    }
  });

  it('完整模式合并时处理无效起点、空文本和缺少 spokenEnd 的 cue', () => {
    const cues = consolidateVideoAiFullCues([
      { startMs: Number.NaN, durationMs: 1_000, text: '', availableAtMs: 0, spokenEndMs: 0 },
      { startMs: 0, durationMs: 1_000, spokenEndMs: 1_000, text: 'A distinct sentence.', availableAtMs: 0 },
      { startMs: 100, durationMs: 1_000, spokenEndMs: 1_100, text: 'A much longer distinct sentence with more words.', availableAtMs: 0 },
      { startMs: 2_000, durationMs: 1_000, spokenEndMs: 3_000, text: 'Another sentence.', availableAtMs: 0 },
      { startMs: 4_000, durationMs: 1_000, text: 'Fallback spoken end sentence.', availableAtMs: 0, spokenEndMs: Number.NaN },
      { startMs: 6_000, durationMs: 1_000, spokenEndMs: 7_000, text: '!!!', availableAtMs: 0 },
      { startMs: 6_100, durationMs: 1_000, spokenEndMs: 7_100, text: '!!! more', availableAtMs: 0 },
    ]);
    expect(cues.map((cue) => cue.text)).toEqual([
      'A distinct sentence.',
      'A much longer distinct sentence with more words.',
      'Another sentence.',
      'Fallback spoken end sentence.',
      '!!!',
      '!!! more',
    ]);
  });
});

describe('本地 AI 完整生成控制器的安全边界', () => {
  it('浏览器不支持采集时立即进入错误态，不会显示生成中', () => {
    const errors: Error[] = [];
    const states: string[] = [];
    const controller = new VideoAiFullCaptureController({
      getVideo: () => null,
      getModel: () => 'tiny',
      isSupported: () => false,
      transcribe: async () => ({ text: '' }),
      onTranscriptionComplete: async () => undefined,
      onError: (error) => errors.push(error),
      onStateChange: () => states.push(controller.getPhase()),
    });

    expect(controller.start()).toBe(false);
    expect(controller.getPhase()).toBe('error');
    expect(controller.isRequested()).toBe(false);
    expect(errors[0]?.message).toContain('完整采集');
    expect(states).not.toContain('capturing');
  });

  it('公开状态查询在初始和失败状态返回快照', () => {
    const controller = new VideoAiFullCaptureController({
      getVideo: () => null,
      getModel: () => 'tiny',
      isSupported: () => false,
      transcribe: async () => ({ text: '' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.getSessionId()).toBe(0);
    expect(controller.getProgress()).toMatchObject({ phase: 'idle', progress: 0 });
    expect(controller.getError()).toBe('');
    expect(controller.isActive()).toBe(false);
    controller.start();
    expect(controller.getError()).toContain('完整采集');
    expect(controller.isActive()).toBe(false);
    controller.destroy();
    const idle = new VideoAiFullCaptureController({
      getVideo: () => null,
      getModel: () => 'tiny',
      isSupported: () => false,
      transcribe: async () => ({ text: '' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    idle.cancel();
    idle.destroy();
  });

  it('可直接读取完整媒体时跳过 1x 扫描并保持回放时间轴', async () => {
    const speech = Float32Array.from(
      { length: 3 * 16_000 },
      (_, index) => 0.04 * Math.sin(2 * Math.PI * 220 * index / 16_000),
    );
    const decoded = {
      numberOfChannels: 1,
      sampleRate: 16_000,
      duration: 3,
      getChannelData: () => speech,
    };
    const contextOptions: AudioContextOptions[] = [];
    class FastAudioContext {
      state: AudioContextState = 'running';

      constructor(options: AudioContextOptions) { contextOptions.push(options); }

      async decodeAudioData(): Promise<AudioBuffer> {
        return decoded as unknown as AudioBuffer;
      }

      async close(): Promise<void> {
        this.state = 'closed';
      }
    }
    const videoState = {
      currentSrc: 'data:video/webm;base64,fixture',
      src: 'data:video/webm;base64,fixture',
      duration: 3,
      currentTime: 0,
      paused: false,
      playbackRate: 1,
      muted: false,
      volume: 1,
      captureStream: () => ({ getAudioTracks: () => [] }),
      pause: vi.fn(),
      play: vi.fn(async () => undefined),
    };
    const transcribe = vi.fn(async () => ({
      text: 'A fast decoded sentence without punctuation',
      segments: [{ startMs: 0, endMs: 1_000, text: 'A fast decoded sentence without punctuation' }],
    }));
    const onTranscriptionComplete = vi.fn(async (_cues: import('@/src/features/video-subtitle/content/video-ai/streamingTranscript').VideoAiStabilizedCue[]) => undefined);
    const progress: Array<{ captureMode?: string; phase: string }> = [];
    vi.stubGlobal('window', {
      AudioContext: FastAudioContext,
      setTimeout,
      clearTimeout,
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(4))));

    const controller = new VideoAiFullCaptureController({
      getVideo: () => videoState as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete,
      onError: (error) => { throw error; },
      onStateChange: () => undefined,
      onProgress: (next) => progress.push({ captureMode: next.captureMode, phase: next.phase }),
    });

    expect(controller.start()).toBe(true);
    for (let index = 0; index < 30 && controller.getPhase() !== 'ready'; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(controller.getPhase()).toBe('ready');
    expect(fetch).toHaveBeenCalledWith('data:video/webm;base64,fixture', expect.objectContaining({
      credentials: 'same-origin',
    }));
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(contextOptions).toEqual([{sampleRate: 16_000}]);
    expect(onTranscriptionComplete).toHaveBeenCalledTimes(1);
    const completedCues = onTranscriptionComplete.mock.calls[0][0];
    expect(completedCues.length).toBeGreaterThan(0);
    expect(completedCues.every(cue => cue.partial === false)).toBe(true);
    expect(normalizeCompletedVideoAiSubtitleCues(completedCues)).toHaveLength(completedCues.length);
    expect(progress.some((item) => item.captureMode === 'fast-decode')).toBe(true);
    // 快速解码不应改写用户 video 的播放位置或主动播放。
    expect(videoState.currentTime).toBe(0);
    expect(videoState.pause).not.toHaveBeenCalled();
    expect(videoState.play).not.toHaveBeenCalled();
  });

  it('快速解码等待期间取消后，迟到结果不会写回或触碰用户 video', async () => {
    let resolveFetch!: (value: Response) => void;
    const pendingFetch = new Promise<Response>((resolve) => { resolveFetch = resolve; });
    const videoState = {
      currentSrc: 'https://video.twimg.com/video.mp4',
      src: 'https://video.twimg.com/video.mp4',
      duration: 3,
      currentTime: 1.25,
      paused: false,
      playbackRate: 1.5,
      muted: true,
      volume: 0.35,
      captureStream: () => ({ getAudioTracks: () => [] }),
      pause: vi.fn(),
      play: vi.fn(async () => undefined),
    };
    class FastAudioContext {
      state: AudioContextState = 'running';

      async close(): Promise<void> { this.state = 'closed'; }
    }
    const onTranscriptionComplete = vi.fn(async () => undefined);
    vi.stubGlobal('window', { AudioContext: FastAudioContext, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(() => pendingFetch));

    const controller = new VideoAiFullCaptureController({
      getVideo: () => videoState as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'must be discarded' }),
      onTranscriptionComplete,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });

    expect(controller.start()).toBe(true);
    controller.cancel();
    resolveFetch(new Response(new Uint8Array(4)));
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.getPhase()).toBe('idle');
    expect(onTranscriptionComplete).not.toHaveBeenCalled();
    expect(videoState.currentTime).toBe(1.25);
    expect(videoState.playbackRate).toBe(1.5);
    expect(videoState.muted).toBe(true);
    expect(videoState.volume).toBe(0.35);
    expect(videoState.pause).not.toHaveBeenCalled();
    expect(videoState.play).not.toHaveBeenCalled();
  });

  it('优先使用注入的 HLS PCM，跳过 blob fetch 和 1x 扫描', async () => {
    const speech = Float32Array.from(
      { length: 3 * 16_000 },
      (_, index) => 0.04 * Math.sin(2 * Math.PI * 220 * index / 16_000),
    );
    class AudioContextStub {
      state: AudioContextState = 'running';
      async close(): Promise<void> { this.state = 'closed'; }
    }
    const videoState = {
      currentSrc: 'blob:https://x.com/mse',
      src: '',
      duration: 3,
      currentTime: 12,
      paused: false,
      playbackRate: 1,
      muted: false,
      volume: 1,
      captureStream: () => ({ getAudioTracks: () => [] }),
      pause: vi.fn(),
      play: vi.fn(async () => undefined),
    };
    const transcribe = vi.fn(async () => ({ text: 'HLS audio works.' }));
    const onTranscriptionComplete = vi.fn(async () => undefined);
    const getAudio = vi.fn(async (_video: HTMLMediaElement, signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      return speech;
    });
    vi.stubGlobal('window', { AudioContext: AudioContextStub, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fetch must not run'); }));

    const controller = new VideoAiFullCaptureController({
      getVideo: () => videoState as unknown as HTMLVideoElement,
      getAudio,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete,
      onError: vi.fn(),
      onStateChange: () => undefined,
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 30 && controller.getPhase() !== 'ready'; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(controller.getPhase()).toBe('ready');
    expect(getAudio).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(videoState.currentTime).toBe(12);
    expect(videoState.pause).not.toHaveBeenCalled();
    expect(videoState.play).not.toHaveBeenCalled();
  });
});

describe('本地 AI 完整模式重叠窗口的句首对齐', () => {
  it('重叠窗口重新带上前句词尾时，下一句从其后的停顿之后起声', async () => {
    // 复现 X 夹具：三句话之间各有约 1.4 秒停顿，停顿内的编码底噪起伏使第一窗
    // 不按停顿切开，第二窗因此从 8.8 秒重叠起步并带上第二句最后 190 ms。
    const speechRanges = [[0, 3_830], [5_230, 8_990], [10_410, 13_700]];
    const audio = new Float32Array(13_740 * 16);
    for (let frame = 0; frame * 320 < audio.length; frame += 1) {
      audio.fill(frame % 2 ? 0.0013 : 0.001, frame * 320, (frame + 1) * 320);
    }
    for (const [start, end] of speechRanges) audio.fill(0.1, start * 16, end * 16);
    class AudioContextStub {
      state: AudioContextState = 'running';
      async close(): Promise<void> { this.state = 'closed'; }
    }
    const chunks: VideoAiAudioChunk[] = [];
    const transcribe = vi.fn(async (chunk: VideoAiAudioChunk) => {
      chunks.push({...chunk, pcm: new Float32Array()});
      return chunk.startMs === 0
        ? {text: 'At sunrise the team opened the lab. A few moments later the results appeared.', segments: [
          {startMs: 0, endMs: 4_160, text: 'At sunrise the team opened the lab.'},
          {startMs: 4_160, endMs: 9_000, text: 'A few moments later the results appeared.'},
        ]}
        : {text: 'The speaker reviewed the numbers carefully.', segments: [
          {startMs: 0, endMs: chunk.durationMs, text: 'The speaker reviewed the numbers carefully.'},
        ]};
    });
    let completed: {startMs: number; spokenEndMs: number; text: string}[] = [];
    vi.stubGlobal('window', { AudioContext: AudioContextStub, setTimeout, clearTimeout });
    const controller = new VideoAiFullCaptureController({
      getVideo: () => ({
        currentSrc: 'blob:https://x.com/mse', src: '', duration: 13.74, currentTime: 0, paused: true,
        playbackRate: 1, muted: false, volume: 1,
        captureStream: () => ({ getAudioTracks: () => [] }), pause: vi.fn(), play: vi.fn(async () => undefined),
      }) as unknown as HTMLVideoElement,
      getAudio: async () => audio,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: async (cues) => {
        completed = cues.map(({startMs, spokenEndMs, text}) => ({startMs, spokenEndMs, text}));
      },
      onError: vi.fn(),
      onStateChange: () => undefined,
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 60 && controller.getPhase() !== 'ready'; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(controller.getPhase()).toBe('ready');
    expect(chunks.map(chunk => [chunk.startMs, chunk.durationMs])).toEqual([[0, 10_000], [8_800, 4_940]]);
    expect(completed).toEqual([
      {startMs: 0, spokenEndMs: 3_880, text: 'At sunrise the team opened the lab.'},
      {startMs: 5_180, spokenEndMs: 9_040, text: 'A few moments later the results appeared.'},
      {startMs: 10_360, spokenEndMs: 13_740, text: 'The speaker reviewed the numbers carefully.'},
    ]);
  });
});

class FullFakeNode {
  connect(): this { return this; }
  disconnect(): void {}
}

class FullFakeProcessor extends FullFakeNode {
  onaudioprocess: ((event: AudioProcessingEvent) => void) | null = null;

  emit(samples: Float32Array): void {
    this.onaudioprocess?.({
      inputBuffer: {
        numberOfChannels: 1,
        sampleRate: 16_000,
        getChannelData: () => samples,
      },
    } as unknown as AudioProcessingEvent);
  }
}

class FullFakeGain extends FullFakeNode {
  gain = { value: 1 };
}

class FullFakeTrack {
  private readonly listeners = new Set<() => void>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type !== 'ended') return;
    this.listeners.add(() => {
      if (typeof listener === 'function') listener(new Event('ended'));
      else listener.handleEvent(new Event('ended'));
    });
  }

  removeEventListener(): void {}
  stop(): void {}
  clone(): MediaStreamTrack { return this as unknown as MediaStreamTrack; }
  emitEnded(): void { this.listeners.forEach((listener) => listener()); }
}

class FullFakeMediaStream {
  constructor(private readonly tracks: FullFakeTrack[] = []) {}
  getAudioTracks(): MediaStreamTrack[] { return this.tracks as unknown as MediaStreamTrack[]; }
  getTracks(): MediaStreamTrack[] { return this.getAudioTracks(); }
}

class FullFakeContext {
  static instances: FullFakeContext[] = [];
  static mediaElementError: unknown = null;
  static processorError: unknown = null;
  static mediaStreamError: unknown = null;
  static resumeGate: { promise: Promise<void>; resolve: () => void } | null = null;
  static worklet: {addModule: (url: string) => Promise<void>} | undefined;
  get audioWorklet() { return FullFakeContext.worklet; }
  state: AudioContextState = 'running';
  readonly destination = new FullFakeNode();
  readonly processor = new FullFakeProcessor();
  readonly source = new FullFakeNode();
  readonly gain = new FullFakeGain();

  constructor() {
    FullFakeContext.instances.push(this);
  }

  createMediaElementSource(): MediaElementAudioSourceNode {
    if (FullFakeContext.mediaElementError !== null) throw FullFakeContext.mediaElementError;
    return this.source as unknown as MediaElementAudioSourceNode;
  }

  createMediaStreamSource(): MediaStreamAudioSourceNode {
    if (FullFakeContext.mediaStreamError !== null) throw FullFakeContext.mediaStreamError;
    return this.source as unknown as MediaStreamAudioSourceNode;
  }

  createScriptProcessor(): ScriptProcessorNode {
    if (FullFakeContext.processorError !== null) throw FullFakeContext.processorError;
    return this.processor as unknown as ScriptProcessorNode;
  }

  createGain(): GainNode {
    return this.gain as unknown as GainNode;
  }

  async resume(): Promise<void> {
    await FullFakeContext.resumeGate?.promise;
  }

  async close(): Promise<void> { this.state = 'closed'; }
}

class FullFakeVideo {
  currentTime = 0;
  duration = 12;
  ended = false;
  muted = false;
  volume = 1;
  playbackRate = 1;
  readyState = 4;
  src = 'blob:scan';
  currentSrc = 'blob:scan';
  crossOrigin = '';
  private sourceObject: MediaStream | null = null;
  srcObjectError: unknown = null;
  mozCaptureStream: (() => MediaStream) | undefined;
  playError: unknown = null;
  pauseError: unknown = null;
  captureStream = () => ({ getAudioTracks: () => [] }) as unknown as MediaStream;
  audioTrack = new FullFakeTrack();
  style = { cssText: '' };
  private readonly listeners = new Map<string, Map<EventListenerOrEventListenerObject, () => void>>();

  get srcObject(): MediaStream | null { return this.sourceObject; }
  set srcObject(value: MediaStream | null) {
    if (this.srcObjectError !== null) throw this.srcObjectError;
    this.sourceObject = value;
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const callback = () => {
      if (typeof listener === 'function') listener(new Event(type));
      else listener.handleEvent(new Event(type));
    };
    const set = this.listeners.get(type) || new Map<EventListenerOrEventListenerObject, () => void>();
    set.set(listener, callback);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    this.listeners.get(type)?.forEach((listener) => listener());
  }

  listenerCount(type: string): number { return this.listeners.get(type)?.size || 0; }
  firstListener(type: string): (() => void) | undefined { return this.listeners.get(type)?.values().next().value; }

  async play(): Promise<void> {
    if (this.playError !== null) throw this.playError;
  }
  pause(): void {
    if (this.pauseError !== null) throw this.pauseError;
  }
  load(): void {}
  setAttribute(): void {}
  remove(): void {}
}

beforeEach(() => {
  FullFakeContext.instances = [];
  FullFakeContext.mediaElementError = null;
  FullFakeContext.processorError = null;
  FullFakeContext.mediaStreamError = null;
  FullFakeContext.resumeGate = null;
  FullFakeContext.worklet = undefined;
});

describe('本地 AI 完整生成控制器扫描与收尾', () => {
  it('通过隐藏扫描副本采集、排队重叠窗口并在视频结束后完成识别', async () => {
    vi.useFakeTimers();
    FullFakeContext.instances = [];
    const sourceVideo = new FullFakeVideo();
    sourceVideo.duration = 0;
    const scanVideo = new FullFakeVideo();
    const transcribe = vi.fn(async () => ({
      text: 'The complete hidden scan sentence is ready.',
      segments: [{ startMs: 0, endMs: 1_500, text: 'The complete hidden scan sentence is ready.' }],
      inferenceMs: 100,
    }));
    const onTranscriptionComplete = vi.fn(async () => undefined);
    const onError = vi.fn();
    const progress: string[] = [];
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));

    const controller = new VideoAiFullCaptureController({
      getVideo: () => sourceVideo as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => scanVideo as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete,
      onError,
      onStateChange: vi.fn(),
      onProgress: (next) => progress.push(next.phase),
    });

    expect(controller.start()).toBe(true);
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    scanVideo.currentTime = 10;
    FullFakeContext.instances.at(-1)?.processor.emit(new Float32Array(160_000).fill(0.04));
    scanVideo.emit('ended');
    vi.advanceTimersByTime(420);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();

    await vi.waitFor(() => expect(controller.getPhase()).toBe('ready'));
    expect(controller.getPhase()).toBe('ready');
    expect(transcribe).toHaveBeenCalled();
    expect(onTranscriptionComplete).toHaveBeenCalledTimes(1);
    expect(progress).toContain('transcribing');
    expect(progress).toContain('ready');
    expect(onError).not.toHaveBeenCalled();
    controller.destroy();
    vi.useRealTimers();
  });

  it('超过 30 秒时按绝对采集位置排队后续窗口并保留正确 start/duration', async () => {
    vi.useFakeTimers();
    FullFakeContext.instances = [];
    const sourceVideo = new FullFakeVideo();
    sourceVideo.duration = 35;
    const scanVideo = new FullFakeVideo();
    scanVideo.duration = 35;
    const chunks: VideoAiAudioChunk[] = [];
    const transcribe = vi.fn(async (chunk: VideoAiAudioChunk) => {
      chunks.push(chunk);
      return { text: `Window ${chunk.sequence} is complete.` };
    });
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));
    const controller = new VideoAiFullCaptureController({
      getVideo: () => sourceVideo as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => scanVideo as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: async () => undefined,
      onError: (error) => { throw error; },
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    for (const duration of [10, 10, 10, 5]) {
      scanVideo.currentTime += duration;
      FullFakeContext.instances.at(-1)?.processor.emit(new Float32Array(duration * 16_000).fill(0.04));
    }
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    scanVideo.emit('ended');
    vi.advanceTimersByTime(420);
    for (let index = 0; index < 30; index += 1) await Promise.resolve();

    await vi.waitFor(() => expect(controller.getPhase()).toBe('ready'));
    expect(controller.getPhase()).toBe('ready');
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.map((chunk) => Math.round(chunk.startMs))).toEqual(
      expect.arrayContaining([0, 8_800, 17_600]),
    );
    expect(chunks.every((chunk) => chunk.durationMs > 0 && chunk.durationMs <= 10_000)).toBe(true);
    controller.destroy();
    vi.useRealTimers();
  });
});

describe('本地 AI 完整模式快速解码边界', () => {
  it('拒绝错误响应、过大响应、空数据、解码异常和时长不匹配', async () => {
    vi.useFakeTimers();
    const cases = [
      { response: new Response(null, {status: 403}), decode: 'ok' },
      { response: new Response(null, {headers: {'content-length': String(60 * 1024 * 1024)}}), decode: 'ok' },
      { response: new Response(new Uint8Array(0)), decode: 'ok' },
      { response: new Response(new Uint8Array(4)), decode: 'reject' },
      { response: new Response(new Uint8Array(4)), decode: 'mismatch' },
      { response: new Response(new Uint8Array(4)), decode: 'noduration' },
      { response: new Response(new Uint8Array(4)), decode: 'empty' },
    ] as const;
    for (const item of cases) {
      class DecodeContext {
        state: AudioContextState = 'running';

        async decodeAudioData(): Promise<AudioBuffer> {
          if (item.decode === 'reject') throw new Error('decode failed');
          const length = item.decode === 'mismatch' ? 16_000 : 48_000;
          return {
            numberOfChannels: item.decode === 'empty' ? 0 : 1,
            sampleRate: 16_000,
            getChannelData: () => new Float32Array(length).fill(0.04),
          } as unknown as AudioBuffer;
        }

        async close(): Promise<void> { this.state = 'closed'; }
      }
      const video = {
        currentSrc: item.decode === 'noduration' ? '' : 'data:video/webm;base64:fixture',
        src: 'data:video/webm;base64:fixture',
        duration: item.decode === 'noduration' ? 0 : 3,
        currentTime: 0,
        paused: false,
        ended: false,
        playbackRate: 1,
        muted: false,
        volume: 1,
        captureStream: () => ({ getAudioTracks: () => [] }),
      };
      vi.stubGlobal('window', { AudioContext: DecodeContext, setTimeout, clearTimeout });
      vi.stubGlobal('fetch', vi.fn(async () => item.response));
      const controller = new VideoAiFullCaptureController({
        getVideo: () => video as unknown as HTMLVideoElement,
        getModel: () => 'tiny',
        isSupported: () => true,
        transcribe: async () => ({ text: 'unused' }),
        onTranscriptionComplete: async () => undefined,
        onError: vi.fn(),
        onStateChange: vi.fn(),
      });
      expect(controller.start()).toBe(true);
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
      expect(['capturing', 'transcribing', 'error']).toContain(controller.getPhase());
      controller.cancel();
      vi.unstubAllGlobals();
    }
    vi.useRealTimers();
  });
});

describe('本地 AI 完整模式入口与隐藏副本边界', () => {
  it('拒绝缺少视频、音频源和超长视频', () => {
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    const make = (video: unknown, supported = true) => new VideoAiFullCaptureController({
      getVideo: () => video as HTMLVideoElement | null,
      getModel: () => 'tiny',
      isSupported: () => supported,
      transcribe: async () => ({ text: '' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(make(null).start()).toBe(false);
    expect(make({ duration: 1, currentSrc: '', src: '' }).start()).toBe(false);
    expect(make({ duration: 1_201, currentSrc: 'data:x', src: 'data:x' }).start()).toBe(false);
    const longVideo = new FullFakeVideo();
    longVideo.duration = 1_201;
    expect(make(longVideo).start()).toBe(false);
    const noContextVideo = new FullFakeVideo();
    vi.stubGlobal('window', {});
    expect(make(noContextVideo).start()).toBe(false);
    vi.unstubAllGlobals();
  });

  it('快速解码处理 src fallback、非媒体 URL、超大 data URL 和缺少 AudioContext', async () => {
    const cases = [
      { currentSrc: '', src: 'data:video/webm;base64:fixture' },
      { currentSrc: 'ftp://invalid', src: '' },
      { currentSrc: `data:${'x'.repeat(72 * 1024 * 1024 + 1)}`, src: '' },
    ];
    for (const source of cases) {
      const video = new FullFakeVideo();
      video.currentSrc = source.currentSrc;
      video.src = source.src;
      vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));
      const controller = new VideoAiFullCaptureController({
        getVideo: () => video as unknown as HTMLVideoElement,
        getAudio: async () => null,
        getModel: () => 'tiny',
        isSupported: () => true,
        transcribe: async () => ({ text: 'unused' }),
        onTranscriptionComplete: async () => undefined,
        onError: vi.fn(),
        onStateChange: vi.fn(),
      });
      expect(controller.start()).toBe(true);
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      controller.cancel();
      vi.unstubAllGlobals();
    }

    const emptySource = new FullFakeVideo();
    emptySource.currentSrc = '';
    emptySource.src = '';
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    const emptySourceController = new VideoAiFullCaptureController({
      getVideo: () => emptySource as unknown as HTMLVideoElement,
      getAudio: async () => null,
      getIsolatedVideo: async () => new FullFakeVideo() as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(emptySourceController.start()).toBe(true);
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    emptySourceController.cancel();
    vi.unstubAllGlobals();

    const noContext = new FullFakeVideo();
    vi.stubGlobal('window', {});
    const controller = new VideoAiFullCaptureController({
      getVideo: () => noContext as unknown as HTMLVideoElement,
      getAudio: async () => null,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    controller.cancel();
    vi.unstubAllGlobals();
  });

  it('支持 webkit AudioContext 和无有效视频时长的注入音频路径', async () => {
    const video = new FullFakeVideo();
    video.duration = 0;
    const completed = vi.fn(async () => undefined);
    const errors = vi.fn();
    vi.stubGlobal('window', { webkitAudioContext: FullFakeContext, setTimeout, clearTimeout });
    const controller = new VideoAiFullCaptureController({
      getVideo: () => video as unknown as HTMLVideoElement,
      getAudio: async () => new Float32Array(16_000).fill(0.04),
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'The webkit audio sentence.' }),
      onTranscriptionComplete: completed,
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 16 && controller.getPhase() !== 'ready'; index += 1) await Promise.resolve();
    expect(controller.getPhase()).toBe('ready');
    expect(completed).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('无独立注入器时可用 createScanVideo 建立隐藏副本', async () => {
    vi.useFakeTimers();
    const sourceVideo = new FullFakeVideo();
    const scanVideo = new FullFakeVideo();
    const documentStub = {
      createElement: () => scanVideo,
      documentElement: { appendChild: vi.fn() },
    };
    vi.stubGlobal('document', documentStub);
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));
    const controller = new VideoAiFullCaptureController({
      getVideo: () => sourceVideo as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'hidden copy sentence.' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    controller.cancel();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('隐藏副本等待 loadedmetadata 后继续，超时则清理并报错', async () => {
    vi.useFakeTimers();
    const sourceVideo = new FullFakeVideo();
    sourceVideo.crossOrigin = 'anonymous';
    sourceVideo.srcObject = {} as MediaStream;
    const scanVideo = new FullFakeVideo();
    scanVideo.readyState = 0;
    const documentStub = {
      createElement: vi.fn(() => scanVideo),
      documentElement: { appendChild: vi.fn() },
    };
    vi.stubGlobal('document', documentStub);
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));
    const controller = new VideoAiFullCaptureController({
      getVideo: () => sourceVideo as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    scanVideo.readyState = 1;
    scanVideo.emit('loadedmetadata');
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    controller.cancel();

    const timeoutVideo = new FullFakeVideo();
    timeoutVideo.readyState = 0;
    documentStub.createElement = vi.fn(() => timeoutVideo);
    const timeoutController = new VideoAiFullCaptureController({
      getVideo: () => sourceVideo as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(timeoutController.start()).toBe(true);
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    vi.advanceTimersByTime(2_500);
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    expect(timeoutController.getError()).toContain('超时');
    timeoutController.cancel();

    const errorVideo = new FullFakeVideo();
    errorVideo.readyState = 0;
    documentStub.createElement = vi.fn(() => errorVideo);
    const errorController = new VideoAiFullCaptureController({
      getVideo: () => sourceVideo as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(errorController.start()).toBe(true);
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    errorVideo.emit('error');
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    expect(errorController.getError()).toContain('加载');
    errorController.cancel();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('注入的 isolated video 返回 null 时回退到 createScanVideo', async () => {
    vi.useFakeTimers();
    const sourceVideo = new FullFakeVideo();
    const scanVideo = new FullFakeVideo();
    const documentStub = {
      createElement: vi.fn(() => scanVideo),
      documentElement: { appendChild: vi.fn() },
    };
    vi.stubGlobal('document', documentStub);
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));
    const controller = new VideoAiFullCaptureController({
      getVideo: () => sourceVideo as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => null,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    controller.cancel();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('MediaElementSource 失败时回退 captureStream，并响应音轨 ended', async () => {
    vi.useFakeTimers();
    FullFakeContext.instances = [];
    FullFakeContext.mediaElementError = new Error('media element blocked');
    const sourceVideo = new FullFakeVideo();
    const scanVideo = new FullFakeVideo();
    sourceVideo.captureStream = () => new FullFakeMediaStream() as unknown as MediaStream;
    sourceVideo.srcObject = new FullFakeMediaStream([scanVideo.audioTrack]) as unknown as MediaStream;
    scanVideo.captureStream = () => new FullFakeMediaStream([scanVideo.audioTrack]) as unknown as MediaStream;
    const errors = vi.fn();
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));
    const controller = new VideoAiFullCaptureController({
      getVideo: () => sourceVideo as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => scanVideo as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'fallback sentence is complete.' }),
      onTranscriptionComplete: async () => undefined,
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(controller.getPhase()).toBe('capturing');
    expect(scanVideo.listenerCount('ended')).toBe(1);
    sourceVideo.duration = 0;
    scanVideo.duration = 0;
    FullFakeContext.instances.at(-1)?.processor.emit(new Float32Array(16_000).fill(0.04));
    const timers=vi.spyOn(window,'setTimeout');scanVideo.emit('ended');const staleFinalize=timers.mock.calls.find(([,delay])=>delay===420)![0] as ()=>void;timers.mockRestore();
    scanVideo.audioTrack.emitEnded();
    expect(controller.getError()).toContain('音轨');
    controller.cancel();
    scanVideo.audioTrack.emitEnded();staleFinalize();expect(errors).toHaveBeenCalledOnce();
    expect(scanVideo.listenerCount('ended')).toBe(0);
    FullFakeContext.mediaElementError = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('隐藏副本 play 失败和超大播放头会清理图并停止采集', async () => {
    vi.useFakeTimers();
    const sourceVideo = new FullFakeVideo();
    const scanVideo = new FullFakeVideo();
    scanVideo.playError = new Error('play blocked');
    scanVideo.pauseError = new Error('pause blocked');
    scanVideo.srcObjectError = new Error('readonly srcObject');
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));
    const errors = vi.fn();
    const controller = new VideoAiFullCaptureController({
      getVideo: () => sourceVideo as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => scanVideo as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(controller.getError()).toContain('play blocked');
    controller.cancel();

    const overflowVideo = new FullFakeVideo();
    const overflowScan = new FullFakeVideo();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));
    const overflow = new VideoAiFullCaptureController({
      getVideo: () => overflowVideo as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => overflowScan as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(overflow.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    overflowScan.currentTime = 1_500_000;
    FullFakeContext.instances.at(-1)?.processor.emit(new Float32Array(100).fill(0.04));
    expect(errors).toHaveBeenCalled();
    overflow.cancel();

    FullFakeContext.processorError = new Error('processor blocked');
    const graphErrorVideo = new FullFakeVideo();
    const graphErrorScan = new FullFakeVideo();
    const graphError = new VideoAiFullCaptureController({
      getVideo: () => graphErrorVideo as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => graphErrorScan as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(graphError.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(graphError.getError()).toContain('processor blocked');
    graphError.cancel();
    FullFakeContext.processorError = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('完整模式捕获到静音和跳过结果时进入错误态', async () => {
    const video = new FullFakeVideo();
    const make = (audio: Float32Array, result: Record<string, unknown>) => {
      vi.stubGlobal('window', { webkitAudioContext: FullFakeContext, setTimeout, clearTimeout });
      const errors = vi.fn();
      const controller = new VideoAiFullCaptureController({
        getVideo: () => video as unknown as HTMLVideoElement,
        getAudio: async () => audio,
        getModel: () => 'tiny',
        isSupported: () => true,
        transcribe: async () => result,
        onTranscriptionComplete: async () => undefined,
        onError: errors,
        onStateChange: vi.fn(),
      });
      return { controller, errors };
    };
    const silent = make(new Float32Array(16_000), { text: '' });
    expect(silent.controller.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(silent.controller.getError()).toContain('音频');
    vi.unstubAllGlobals();

    const skipped = make(new Float32Array(16_000).fill(0.04), { skipped: true });
    expect(skipped.controller.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(skipped.controller.getError()).toContain('跳过');
    vi.unstubAllGlobals();
  });

  it('翻译完成回调失败时转为完整识别错误并释放音频', async () => {
    const video = new FullFakeVideo();
    const errors = vi.fn();
    vi.stubGlobal('window', { webkitAudioContext: FullFakeContext, setTimeout, clearTimeout });
    const controller = new VideoAiFullCaptureController({
      getVideo: () => video as unknown as HTMLVideoElement,
      getAudio: async () => new Float32Array(16_000).fill(0.04),
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'The callback failure sentence.' }),
      onTranscriptionComplete: async () => { throw { failed: true }; },
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 16; index += 1) await Promise.resolve();
    expect(controller.getPhase()).toBe('error');
    expect(controller.getError()).toBe('本地视频完整 AI 字幕失败');
    controller.cancel();
    vi.unstubAllGlobals();
  });

  it('字符串失败值也会经过统一错误归一化', async () => {
    const video = new FullFakeVideo();
    const errors = vi.fn();
    vi.stubGlobal('window', { webkitAudioContext: FullFakeContext, setTimeout, clearTimeout });
    const controller = new VideoAiFullCaptureController({
      getVideo: () => video as unknown as HTMLVideoElement,
      getAudio: async () => new Float32Array(16_000).fill(0.04),
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'The string failure sentence.' }),
      onTranscriptionComplete: async () => { throw 'string failure'; },
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 16; index += 1) await Promise.resolve();
    expect(controller.getPhase()).toBe('error');
    expect(controller.getError()).toBe('string failure');
    controller.cancel();
    vi.unstubAllGlobals();
  });

  it('覆盖启动状态、取消回调、legacy 源和处理器边界', async () => {
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    const video = new FullFakeVideo();
    const invalidates = vi.fn();
    const controller = new VideoAiFullCaptureController({
      getVideo: () => video as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => new FullFakeVideo() as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'A complete state sentence.' }),
      onTranscriptionComplete: async () => undefined,
      onInvalidate: invalidates,
      onSessionStart: vi.fn(),
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.isActive()).toBe(false);
    expect(controller.start()).toBe(true);
    expect(controller.isActive()).toBe(true);
    expect(controller.start()).toBe(true);
    controller.cancel();
    expect(invalidates).toHaveBeenCalledWith('cancel', 1);

    const destroyInvalidate = vi.fn();
    const destroyController = new VideoAiFullCaptureController({
      getVideo: () => new FullFakeVideo() as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onInvalidate: destroyInvalidate,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(destroyController.start()).toBe(true);
    destroyController.destroy();
    expect(destroyInvalidate).toHaveBeenCalledWith('destroy', 1);

    const legacy = new FullFakeVideo();
    legacy.captureStream = undefined as unknown as () => MediaStream;
    legacy.mozCaptureStream = () => new FullFakeMediaStream() as unknown as MediaStream;
    const legacyController = new VideoAiFullCaptureController({
      getVideo: () => legacy as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(legacyController.start()).toBe(true);
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    legacyController.cancel();

    const emptyPcm = new FullFakeVideo();
    const emptyController = new VideoAiFullCaptureController({
      getVideo: () => emptyPcm as unknown as HTMLVideoElement,
      getAudio: async () => new Float32Array(),
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: '' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(emptyController.start()).toBe(true);
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    emptyController.cancel();
    vi.unstubAllGlobals();
  });

  it('取消 getAudio 等待会让 startAudioGraph 丢弃已中止 session', async () => {
    let resolveAudio!: (audio: Float32Array | null) => void;
    const pendingAudio = new Promise<Float32Array | null>((resolve) => { resolveAudio = resolve; });
    const video = new FullFakeVideo();
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    const controller = new VideoAiFullCaptureController({
      getVideo: () => video as unknown as HTMLVideoElement,
      getAudio: async () => pendingAudio,
      getIsolatedVideo: async () => new FullFakeVideo() as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    controller.cancel();
    resolveAudio(new Float32Array(16_000).fill(0.04));
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(controller.getPhase()).toBe('idle');
    vi.unstubAllGlobals();
  });

  it('resume 未完成时取消会丢弃旧 epoch，processor stale callback 与空 PCM 不写回', async () => {
    let resolveResume!: () => void;
    FullFakeContext.resumeGate = {
      promise: new Promise<void>((resolve) => { resolveResume = resolve; }),
      resolve: () => resolveResume(),
    };
    const video = new FullFakeVideo();
    const scan = new FullFakeVideo();
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 403})));
    const controller = new VideoAiFullCaptureController({
      getVideo: () => video as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => scan as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: 'unused' }),
      onTranscriptionComplete: async () => undefined,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    const context = FullFakeContext.instances.at(-1)!;
    const staleProcessor = context.processor.onaudioprocess;
    const staleEnded = scan.firstListener('ended');
    scan.currentTime = Number.NaN;
    staleProcessor?.({
      inputBuffer: {
        numberOfChannels: 1,
        sampleRate: 16_000,
        getChannelData: () => new Float32Array([0.04]),
      },
    } as unknown as AudioProcessingEvent);
    staleProcessor?.({
      inputBuffer: {
        numberOfChannels: 1,
        sampleRate: 16_000,
        getChannelData: () => new Float32Array(),
      },
    } as unknown as AudioProcessingEvent);
    controller.cancel();
    staleProcessor?.({
      inputBuffer: {
        numberOfChannels: 1,
        sampleRate: 16_000,
        getChannelData: () => new Float32Array(),
      },
    } as unknown as AudioProcessingEvent);
    staleProcessor?.({
      inputBuffer: {
        numberOfChannels: 1,
        sampleRate: 16_000,
        getChannelData: () => new Float32Array(),
      },
    } as unknown as AudioProcessingEvent);
    staleEnded?.();
    resolveResume();
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    expect(controller.getPhase()).toBe('idle');
    vi.unstubAllGlobals();
  });

  it('无独立 capture 源和空音轨都返回明确错误', async () => {
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    vi.stubGlobal('window', { AudioContext: FullFakeContext, setTimeout, clearTimeout });
    FullFakeContext.mediaElementError = new Error('blocked');
    const video = new FullFakeVideo();
    video.captureStream = undefined as unknown as () => MediaStream;
    const errors = vi.fn();
    const controller = new VideoAiFullCaptureController({
      getVideo: () => video as unknown as HTMLVideoElement,
      getAudio: async () => null,
      getIsolatedVideo: async () => new FullFakeVideo() as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: '' }),
      onTranscriptionComplete: async () => undefined,
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(controller.getError()).toContain('独立音频源');
    controller.cancel();

    FullFakeContext.mediaElementError = new Error('blocked');
    const noTracks = new FullFakeVideo();
    noTracks.captureStream = () => new FullFakeMediaStream() as unknown as MediaStream;
    const noTracksController = new VideoAiFullCaptureController({
      getVideo: () => noTracks as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => new FullFakeVideo() as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: '' }),
      onTranscriptionComplete: async () => undefined,
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(noTracksController.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(noTracksController.getError()).toContain('音轨');
    noTracksController.cancel();

    FullFakeContext.mediaStreamError = new Error('stream source blocked');
    const streamErrorVideo = new FullFakeVideo();
    streamErrorVideo.captureStream = () => new FullFakeMediaStream() as unknown as MediaStream;
    streamErrorVideo.srcObject = new FullFakeMediaStream([streamErrorVideo.audioTrack]) as unknown as MediaStream;
    const streamErrorController = new VideoAiFullCaptureController({
      getVideo: () => streamErrorVideo as unknown as HTMLVideoElement,
      getIsolatedVideo: async () => new FullFakeVideo() as unknown as HTMLVideoElement,
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({ text: '' }),
      onTranscriptionComplete: async () => undefined,
      onError: errors,
      onStateChange: vi.fn(),
    });
    expect(streamErrorController.start()).toBe(true);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(streamErrorController.getError()).toContain('stream source blocked');
    streamErrorController.cancel();
    vi.unstubAllGlobals();
  });
});

describe('完整识别缓存恢复', () => {
  const cues = [{startMs: 400, durationMs: 1600, text: '오늘은 좋은 날입니다.'}];
  function fixture(complete = vi.fn().mockResolvedValue(undefined)) {
    const options = {
      getVideo: vi.fn(() => null), getModel: () => 'tiny', isSupported: vi.fn(() => true),
      getAudio: vi.fn(), transcribe: vi.fn(), onTranscriptionComplete: complete,
      onError: vi.fn(), onStateChange: vi.fn(), onProgress: vi.fn(), onSessionStart: vi.fn(), onInvalidate: vi.fn(),
    };
    return {controller: new VideoAiFullCaptureController(options), options};
  }
  it('只恢复原语言文本和时间轴，翻译完成后 ready，重复触发不读取音频或预热模型', async () => {
    const {controller, options} = fixture();
    expect(controller.restore(cues)).toBe(true);
    expect(controller.restore(cues)).toBe(true);
    expect(controller.getPhase()).toBe('translating');
    await vi.waitFor(() => expect(controller.getPhase()).toBe('ready'));
    expect(options.onTranscriptionComplete).toHaveBeenCalledOnce();
    expect(options.onTranscriptionComplete).toHaveBeenCalledWith([
      {startMs: 400, durationMs: 1600, text: cues[0].text, availableAtMs: 0, spokenEndMs: 2000},
    ], controller.getSessionId());
    expect(controller.getProgress()).toMatchObject({progress: 1, durationMs: 2000});
    expect(options.getVideo).not.toHaveBeenCalled();
    expect(options.getAudio).not.toHaveBeenCalled();
    expect(options.transcribe).not.toHaveBeenCalled();
    expect(options.onSessionStart).not.toHaveBeenCalled();
    controller.destroy();
  });
  it('空字幕和不支持的页面不能制造 ready 状态', () => {
    const {controller, options} = fixture();
    expect(controller.restore([])).toBe(false);
    options.isSupported.mockReturnValue(false);
    expect(controller.restore(cues)).toBe(false);
    expect(options.onTranscriptionComplete).not.toHaveBeenCalled();
    expect(controller.getPhase()).toBe('idle');
  });
  it('恢复期间取消后，迟到翻译成功和失败均不能回写', async () => {
    for (const reject of [false, true]) {
      let resolve!: () => void;
      let fail!: (error: Error) => void;
      const complete = vi.fn(() => new Promise<void>((yes, no) => {resolve = yes; fail = no;}));
      const {controller, options} = fixture(complete);
      controller.restore(cues);
      controller.cancel();
      if (reject) fail(new Error('late'));
      else resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(controller.getPhase()).toBe('idle');
      expect(options.onError).not.toHaveBeenCalled();
    }
  });
  it('缓存翻译失败进入可重试错误状态，不重复识别音频', async () => {
    const {controller, options} = fixture(vi.fn().mockRejectedValue(new Error('Translation unavailable')));
    controller.restore(cues);
    await vi.waitFor(() => expect(controller.getPhase()).toBe('error'));
    expect(controller.isRequested()).toBe(false);
    expect(controller.getError()).toBe('Translation unavailable');
    expect(options.transcribe).not.toHaveBeenCalled();
    options.onTranscriptionComplete.mockResolvedValue(undefined);
    expect(controller.restore(cues)).toBe(true);
    await vi.waitFor(() => expect(controller.getPhase()).toBe('ready'));
    controller.destroy();
  });
});

describe('HTML live and long-media playback capture', () => {
  function live(extra: Partial<VideoAiFullCaptureOptions> = {}) {
    const source = new FullFakeVideo(); source.duration = Infinity; source.currentTime = 70;
    const capturedTrack = new FullFakeTrack();
    source.captureStream = () => new FullFakeMediaStream([capturedTrack]) as unknown as MediaStream;
    const play = vi.spyOn(source, 'play'), pause = vi.spyOn(source, 'pause'), stop = vi.spyOn(capturedTrack, 'stop');
    vi.stubGlobal('window', {AudioContext: FullFakeContext, setTimeout, clearTimeout});
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    const complete = vi.fn(async (_cues: {startMs: number}[]) => undefined), error = vi.fn(), progress = vi.fn();
    const controller = new VideoAiFullCaptureController({getVideo: () => source as unknown as HTMLMediaElement,
      capturePlayback: () => true, getModel: () => 'tiny', isSupported: () => true,
      transcribe: vi.fn(async () => ({text: 'A live spoken sentence.', segments: [{startMs: 0, endMs: 1500, text: 'A live spoken sentence.'}]})),
      onTranscriptionComplete: complete, onError: error, onStateChange: vi.fn(), onCuesProgress: progress, ...extra});
    return {source, controller, complete, error, progress, play, pause, stop, capturedTrack};
  }
  class Worklet extends FullFakeNode {
    static last: Worklet;
    port = {onmessage: null as ((event: {data: {pcm: Float32Array; sampleRate: number}}) => void) | null, close: vi.fn()};
    onprocessorerror: (() => void) | null = null;
    constructor(..._args: unknown[]) {super(); Worklet.last = this;}
  }
  function worklet(extra: Partial<VideoAiFullCaptureOptions> = {}) {
    const f = live({pcmWorkletUrl: 'chrome-extension://fixture/videoPcmWorklet.js', ...extra});
    FullFakeContext.worklet = {addModule: vi.fn(async () => undefined)};
    vi.stubGlobal('AudioWorkletNode', Worklet); return f;
  }
  it('uses transferred worklet PCM and releases its port without touching original playback', async () => {
    const f = worklet(); f.controller.start();
    await vi.waitFor(() => expect(Worklet.last.port.onmessage).toBeTypeOf('function'));
    expect(FullFakeContext.worklet!.addModule).toHaveBeenCalledWith('chrome-extension://fixture/videoPcmWorklet.js');
    const message = Worklet.last.port.onmessage!, error = Worklet.last.onprocessorerror!;
    message({data: {pcm: new Float32Array(160000).fill(.04), sampleRate: 16000}});
    f.controller.finishPlaybackCapture(); await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
    expect(Worklet.last.port.onmessage).toBeNull(); expect(Worklet.last.port.close).toHaveBeenCalledOnce();
    expect(f.complete).toHaveBeenCalledOnce(); expect(f.play).not.toHaveBeenCalled(); expect(f.pause).not.toHaveBeenCalled();
    f.controller.cancel(); error(); message({data: {pcm: new Float32Array(1), sampleRate: 16000}});
    expect(f.error).not.toHaveBeenCalled(); f.controller.destroy();
  });
  it('reports worklet processing failure and disconnects its graph', async () => {
    const f = worklet(); f.controller.start(); await vi.waitFor(() => expect(Worklet.last.onprocessorerror).toBeTypeOf('function'));
    Worklet.last.onprocessorerror!(); expect(f.error).toHaveBeenCalledOnce();
    expect(Worklet.last.port.close).toHaveBeenCalledOnce(); expect(Worklet.last.onprocessorerror).toBeNull(); f.controller.destroy();
  });
  it.each(['worklet', 'constructor', 'module'])('falls back to ScriptProcessor when %s is unavailable, and fails only when ScriptProcessor is also missing', async missing => {
    const f = worklet();
    if (missing === 'worklet') FullFakeContext.worklet = undefined;
    if (missing === 'constructor') vi.stubGlobal('AudioWorkletNode', undefined);
    if (missing === 'module') FullFakeContext.worklet!.addModule = vi.fn(async () => {throw new Error('Module denied');});
    const legacy = vi.spyOn(FullFakeContext.prototype, 'createScriptProcessor');
    f.controller.start();
    await vi.waitFor(() => expect(legacy).toHaveBeenCalledOnce());
    expect(f.error).not.toHaveBeenCalled();
    expect(f.controller.getPhase()).toBe('capturing');
    f.controller.destroy();
    legacy.mockRestore();

    const noFallback = worklet();
    if (missing === 'worklet') FullFakeContext.worklet = undefined;
    if (missing === 'constructor') vi.stubGlobal('AudioWorkletNode', undefined);
    if (missing === 'module') FullFakeContext.worklet!.addModule = vi.fn(async () => {throw new Error('Module denied');});
    const originalCreate = FullFakeContext.prototype.createScriptProcessor;
    (FullFakeContext.prototype as unknown as {createScriptProcessor?: unknown}).createScriptProcessor = undefined;
    try {
      noFallback.controller.start();
      await vi.waitFor(() => expect(noFallback.error).toHaveBeenCalledOnce());
      expect(FullFakeContext.instances.at(-1)!.state).toBe('closed');
      noFallback.controller.destroy();
    } finally {
      FullFakeContext.prototype.createScriptProcessor = originalCreate;
    }
  });
  it('uses shorter initial playback window (4.5s) then 8s steady windows, routes Firefox mozCaptureStream audio to destination at default sampleRate, and falls back to default AudioContext sampleRate when 16kHz is unsupported', async () => {
    const chunks: VideoAiAudioChunk[] = [];
    const f = live({
      transcribe: vi.fn(async chunk => {
        chunks.push({...chunk, pcm: new Float32Array()});
        return {text: `Window ${chunk.sequence} spoken.`, segments: [{startMs: 0, endMs: 1_000, text: `Window ${chunk.sequence} spoken.`}]};
      }),
    });
    const connectSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const mozContextOptions: Array<AudioContextOptions | undefined> = [];
    class RecordingContext extends FullFakeContext {
      constructor(options?: AudioContextOptions) {
        mozContextOptions.push(options);
        super();
        connectSpies.push(vi.spyOn(this.source, 'connect'));
      }
    }
    vi.stubGlobal('window', {AudioContext: RecordingContext, setTimeout, clearTimeout});
    f.source.captureStream = undefined as unknown as () => MediaStream;
    f.source.mozCaptureStream = () => new FullFakeMediaStream([f.capturedTrack]) as unknown as MediaStream;
    f.source.currentTime = 4.5;
    expect(f.controller.start()).toBe(true);
    for (let n = 0; n < 8; n++) await Promise.resolve();
    const context = FullFakeContext.instances.at(-1)!;
    // Firefox mozCaptureStream routes directly to destination; must NOT lock AudioContext to 16 kHz.
    expect(mozContextOptions).toEqual([{latencyHint: 'playback'}]);
    expect(connectSpies[0]).toHaveBeenCalledWith(context.destination);

    // Emit 4.5s: triggers first playback window immediately without waiting 10s.
    context.processor.emit(new Float32Array(4.5 * 16_000).fill(0.04));
    await vi.waitFor(() => expect(chunks).toHaveLength(1));
    expect(chunks[0].durationMs).toBe(4_500);

    // Emit 8s more: triggers steady 8s window starting at 3.3s.
    f.source.currentTime = 12.5;
    context.processor.emit(new Float32Array(8 * 16_000).fill(0.04));
    await vi.waitFor(() => expect(chunks).toHaveLength(2));
    expect(chunks[1].durationMs).toBe(8_000);
    f.controller.finishPlaybackCapture();
    await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
    f.controller.destroy();

    // Standard captureStream requests 16 kHz and gracefully falls back to default AudioContext when unsupported.
    const fallbackAttempts: Array<AudioContextOptions | undefined> = [];
    class FallbackRateContext extends FullFakeContext {
      constructor(options?: AudioContextOptions) {
        fallbackAttempts.push(options);
        if (options?.sampleRate === 16_000) throw new DOMException('Unsupported sampleRate', 'NotSupportedError');
        super();
      }
    }
    const std = live();
    vi.stubGlobal('window', {AudioContext: FallbackRateContext, setTimeout, clearTimeout});
    expect(std.controller.start()).toBe(true);
    for (let n = 0; n < 8; n++) await Promise.resolve();
    expect(fallbackAttempts).toEqual([{sampleRate: 16_000, latencyHint: 'playback'}, undefined]);
    std.controller.destroy();
  });
  it('rejects a worklet module failure that finishes after cancellation without falling back to ScriptProcessor', async () => {
    const f = worklet(); let rejectModule!: (error: Error) => void;
    FullFakeContext.worklet!.addModule = vi.fn(() => new Promise<void>((_yes, no) => {rejectModule = no;}));
    const legacy = vi.spyOn(FullFakeContext.prototype, 'createScriptProcessor');
    f.controller.start(); await vi.waitFor(() => expect(rejectModule).toBeTypeOf('function'));
    f.controller.cancel(); rejectModule(new Error('late module failure')); await new Promise(yes => setTimeout(yes, 0));
    expect(legacy).not.toHaveBeenCalled();
    expect(f.error).not.toHaveBeenCalled();
    f.controller.destroy();
    legacy.mockRestore();
  });
  it('rejects a worklet module that finishes loading after cancellation', async () => {
    const f = worklet(); let resolve!: () => void;
    FullFakeContext.worklet!.addModule = vi.fn(() => new Promise<void>(yes => {resolve = yes;}));
    f.controller.start(); await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    f.controller.cancel(); resolve(); await new Promise(yes => setTimeout(yes, 0));
    expect(f.error).not.toHaveBeenCalled(); expect(f.complete).not.toHaveBeenCalled();
    expect(FullFakeContext.instances.at(-1)!.state).toBe('closed'); f.controller.destroy();
  });
  it('captures the current range with original timestamps and leaves visible playback untouched', async () => {
    const f = live(); f.source.volume = .6;
    expect(f.controller.start()).toBe(true);
    for (let n = 0; n < 8; n++) await Promise.resolve();
    FullFakeContext.instances.at(-1)!.processor.emit(new Float32Array(160000).fill(.04));
    for (let n = 0; n < 12; n++) await Promise.resolve();
    expect(f.controller.finishPlaybackCapture()).toBe(true);
    await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
    const cues = f.complete.mock.calls[0]![0] as {startMs: number}[];
    expect(cues[0]!.startMs).toBeGreaterThanOrEqual(60000);
    expect(f.source.volume).toBe(.6); expect(f.source.muted).toBe(false);
    expect(f.play).not.toHaveBeenCalled(); expect(f.pause).not.toHaveBeenCalled();
    expect(f.controller.finishPlaybackCapture()).toBe(false);
    expect(f.stop).toHaveBeenCalled(); expect(f.error).not.toHaveBeenCalled();
    f.controller.destroy();
  });
  it('finalizes a naturally ended live audio track as a captured range', async () => {
    const f = live(); f.controller.start(); for (let n = 0; n < 8; n++) await Promise.resolve();
    FullFakeContext.instances.at(-1)!.processor.emit(new Float32Array(160000).fill(.04));
    f.capturedTrack.emitEnded(); await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
    expect(f.complete).toHaveBeenCalledOnce(); expect(f.error).not.toHaveBeenCalled(); f.controller.destroy();
  });
  it('flushes and preserves cues on seek and supported ratechange, rejects out-of-range ratechange, and ignores no-op ratechange', async () => {
    const chunks: VideoAiAudioChunk[] = [];
    const previews: Array<Array<{startMs: number; text: string}>> = [];
    const f = live({
      transcribe: vi.fn(async chunk => {
        chunks.push({...chunk, pcm: new Float32Array()});
        const text = `Segment ${chunk.sequence} spoken.`;
        return {text, segments: [{startMs: 200, endMs: 1_200, text}]};
      }),
      onCuesProgress: cues => previews.push(cues.map(cue => ({startMs: cue.startMs, text: cue.text}))),
    });
    f.source.currentTime = 10;
    f.controller.start();
    for (let n = 0; n < 8; n++) await Promise.resolve();
    expect(f.source.listenerCount('seeking')).toBe(1);
    expect(f.source.listenerCount('ratechange')).toBe(1);
    const processor = FullFakeContext.instances.at(-1)!.processor;

    // 4.5s at 1x -> window 1 at startMs=10_000 (media time [10s, 14.5s])
    f.source.currentTime = 14.5;
    processor.emit(new Float32Array(4.5 * 16_000).fill(0.04));
    await vi.waitFor(() => expect(chunks).toHaveLength(1));
    expect(chunks[0]).toMatchObject({startMs: 10_000, durationMs: 4_500, audioDurationMs: 4_500, playbackRate: 1});

    // No-op ratechange does not flush or fail.
    f.source.emit('ratechange');
    expect(f.controller.getPhase()).toBe('capturing');
    expect(f.error).not.toHaveBeenCalled();

    // Emit 2s more at 1x, then seek to 120s: flushes pre-seek audio (13.3s..16.5s) and preserves cues!
    f.source.currentTime = 16.5;
    processor.emit(new Float32Array(2 * 16_000).fill(0.04));
    f.source.currentTime = 120;
    f.source.emit('seeking');
    await vi.waitFor(() => expect(chunks).toHaveLength(2));
    expect(chunks[1]).toMatchObject({startMs: 13_300, durationMs: 3_200, audioDurationMs: 3_200, playbackRate: 1});
    expect(f.controller.getPhase()).toBe('capturing');
    expect(f.error).not.toHaveBeenCalled();

    // Empty seek (no buffered samples) and seek with non-finite currentTime also re-anchor cleanly without error.
    f.source.currentTime = Number.NaN;
    f.source.emit('seeking');
    f.source.currentTime = 120;
    f.source.emit('seeking');

    // Switch rate mid-session to 2x, emit 8s steady wall-clock PCM (16s media time) at [120s, 136s].
    f.source.playbackRate = 2;
    f.source.emit('ratechange');
    f.source.currentTime = 136;
    processor.emit(new Float32Array(8 * 16_000).fill(0.04));
    await vi.waitFor(() => expect(chunks).toHaveLength(3));
    expect(chunks[2]).toMatchObject({startMs: 120_000, durationMs: 16_000, audioDurationMs: 8_000, playbackRate: 2});

    // Seek with a short (<900ms) overlapped tail drops the redundant tiny tail cleanly.
    f.source.currentTime = 137;
    processor.emit(new Float32Array(0.5 * 16_000).fill(0.04));
    f.source.currentTime = 200;
    f.source.emit('seeking');

    // Out-of-range ratechange fails cleanly and removes listeners.
    f.source.playbackRate = 3;
    f.source.emit('ratechange');
    expect(f.controller.getPhase()).toBe('error');
    expect(f.error).toHaveBeenCalledOnce();
    expect(f.error.mock.calls[0]![0].message).toContain('0.5–2.5 倍速');
    expect(f.source.listenerCount('seeking')).toBe(0);
    expect(f.source.listenerCount('ratechange')).toBe(0);
    expect(previews.length).toBeGreaterThan(0);
    expect(f.play).not.toHaveBeenCalled();
    expect(f.pause).not.toHaveBeenCalled();
    f.controller.destroy();
  });
  it('preserves pre-seek cues when finishing right after a seek with no further audio and handles silent seek flush', async () => {
    const transcribe = vi.fn(async (chunk: VideoAiAudioChunk) => ({
      text: `Kept cue ${chunk.sequence}.`,
      segments: [{startMs: 0, endMs: 1_000, text: `Kept cue ${chunk.sequence}.`}],
    }));
    const f = live({transcribe});
    f.source.currentTime = 4.5;
    f.controller.start();
    for (let n = 0; n < 8; n++) await Promise.resolve();
    const processor = FullFakeContext.instances.at(-1)!.processor;
    processor.emit(new Float32Array(4.5 * 16_000).fill(0.04));
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
    f.source.currentTime = 90;
    f.source.emit('seeking');
    expect(f.controller.finishPlaybackCapture()).toBe(true);
    await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
    const cues = f.complete.mock.calls[0]![0] as Array<{startMs: number; text: string}>;
    expect(cues.some(cue => cue.text === 'Kept cue 1.')).toBe(true);
    expect(f.error).not.toHaveBeenCalled();
    f.controller.destroy();
  });
  it('releases flushed playback window buffers on cancel and handles late seeking/ratechange after cancel', async () => {
    let resolveFirst!: (value: {text: string; segments: Array<{startMs: number; endMs: number; text: string}>}) => void;
    const f = live({
      transcribe: vi.fn(() => new Promise<{text: string; segments: Array<{startMs: number; endMs: number; text: string}>}>(resolve => { resolveFirst = resolve; })),
    });
    f.source.currentTime = 4.5;
    f.controller.start();
    for (let n = 0; n < 8; n++) await Promise.resolve();
    const processor = FullFakeContext.instances.at(-1)!.processor;
    processor.emit(new Float32Array(4.5 * 16_000).fill(0.04));
    await vi.waitFor(() => expect(resolveFirst).toBeTypeOf('function'));
    // Buffer a second window and seek while window 1 is still in flight -> queues flushedPlaybackWindows
    f.source.currentTime = 8;
    processor.emit(new Float32Array(3.5 * 16_000).fill(0.04));
    f.source.currentTime = 60;
    f.source.emit('seeking');
    f.controller.cancel();
    resolveFirst({text: 'Cancelled window.', segments: [{startMs: 0, endMs: 1_000, text: 'Cancelled window.'}]});
    for (let n = 0; n < 8; n++) await Promise.resolve();
    expect(f.controller.getPhase()).toBe('idle');
    expect(f.complete).not.toHaveBeenCalled();
    // Stale direct calls to flushAndReanchorPlaybackSegment after cancel are ignored
    (f.controller as unknown as {flushAndReanchorPlaybackSegment: (epoch: number, video: HTMLMediaElement, rate: number) => void})
      .flushAndReanchorPlaybackSegment(0, f.source as unknown as HTMLMediaElement, 1);
    f.controller.destroy();
  });
  it('ignores seeking and ratechange callbacks when phase is no longer capturing', async () => {
    const f = live();
    f.controller.start();
    for (let n = 0; n < 8; n++) await Promise.resolve();
    // Flip phase while listener is still registered before finishCapture completes
    (f.controller as unknown as {phase: string}).phase = 'transcribing';
    f.source.playbackRate = 2;
    f.source.emit('ratechange');
    f.source.emit('seeking');
    expect(f.error).not.toHaveBeenCalled();
    f.controller.destroy();
  });
  it.each([false, true])('reads cloned srcObject audio when captureStream is %s and keeps the original track alive', async emptyCapture => {
    const f = live(); const original = new FullFakeTrack(), clone = new FullFakeTrack();
    const originalStop = vi.spyOn(original, 'stop'), cloneStop = vi.spyOn(clone, 'stop');
    vi.spyOn(original, 'clone').mockReturnValue(clone as unknown as MediaStreamTrack);
    f.source.srcObject = new FullFakeMediaStream([original]) as unknown as MediaStream;
    f.source.captureStream = emptyCapture ? () => new FullFakeMediaStream([]) as unknown as MediaStream : undefined as any;
    const capture = emptyCapture ? vi.spyOn(f.source, 'captureStream') : undefined;
    expect(f.controller.start()).toBe(true); for (let n = 0; n < 8; n++) await Promise.resolve();
    FullFakeContext.instances.at(-1)!.processor.emit(new Float32Array(160000).fill(.04));
    f.controller.finishPlaybackCapture(); await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
    expect(originalStop).not.toHaveBeenCalled(); expect(cloneStop).toHaveBeenCalled(); expect(capture?.mock.calls.length || 0).toBe(0); f.controller.destroy();
  });
  it('reports media without an audio track and releases its graph', async () => {
    const f = live(); f.source.captureStream = () => new FullFakeMediaStream([]) as unknown as MediaStream;
    f.controller.start(); await vi.waitFor(() => expect(f.error).toHaveBeenCalledOnce());
    expect(f.error.mock.calls[0]![0].message).toContain('音轨'); expect(f.complete).not.toHaveBeenCalled(); f.controller.destroy();
  });
  it('rejects an empty supplied stream when no capture API can provide audio', async () => {
    const f = live(); f.source.srcObject = new FullFakeMediaStream([]) as unknown as MediaStream;
    f.source.captureStream = undefined as any; f.controller.start();
    await vi.waitFor(() => expect(f.error).toHaveBeenCalledOnce());
    expect(f.error.mock.calls[0]![0].message).toContain('音轨'); expect(f.complete).not.toHaveBeenCalled(); f.controller.destroy();
  });
  it('stops a growing inference backlog without modifying visible playback', async () => {
    const f = live(); f.controller.start(); for (let n = 0; n < 8; n++) await Promise.resolve();
    FullFakeContext.instances.at(-1)!.processor.emit(new Float32Array(61 * 16000).fill(.04));
    expect(f.error.mock.calls[0]![0].message).toContain('跟不上播放'); expect(f.pause).not.toHaveBeenCalled(); f.controller.destroy();
  });
  it('continues a live playback session past twenty minutes with bounded rolling windows until finished', async () => {
    const f = live(); f.source.currentTime = 0; f.controller.start(); for (let n = 0; n < 8; n++) await Promise.resolve();
    const block = new Float32Array(160000).fill(.04); const processor = FullFakeContext.instances.at(-1)!.processor;
    for (let n = 0; n < 125; n++) {
      f.source.currentTime = (n + 1) * 10; processor.emit(block);
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      // 与真实媒体一样让出宏任务，允许有界识别 producer 的公平调度继续消费。
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(f.controller.getPhase()).toBe('capturing');
    expect(f.error).not.toHaveBeenCalled();
    expect(f.controller.finishPlaybackCapture()).toBe(true);
    await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
    expect(f.complete).toHaveBeenCalledOnce(); expect(f.error).not.toHaveBeenCalled(); expect(f.pause).not.toHaveBeenCalled(); f.controller.destroy();
  });
  it('supports 0.5x–2.5x playback rates by scaling chunk and segment timestamps, and rejects out-of-range rates', async () => {
    for (const rate of [0.5, 1.5, 2.5]) {
      const chunks: VideoAiAudioChunk[] = [];
      const f = live({
        transcribe: vi.fn(async chunk => {
          chunks.push({...chunk, pcm: new Float32Array()});
          return {
            text: `Scaled at ${rate}x.`,
            segments: [
              {startMs: 1_000, endMs: 3_000, text: `Scaled at ${rate}x.`},
              {startMs: Number.NaN, endMs: Number.NaN, text: ''},
            ],
          };
        }),
      });
      f.source.playbackRate = rate;
      f.source.currentTime = 10 + 4.5 * rate;
      expect(f.controller.start()).toBe(true);
      for (let n = 0; n < 8; n++) await Promise.resolve();
      FullFakeContext.instances.at(-1)!.processor.emit(new Float32Array(4.5 * 16_000).fill(0.04));
      await vi.waitFor(() => expect(chunks).toHaveLength(1));
      expect(chunks[0]).toMatchObject({
        startMs: 10_000,
        durationMs: 4_500 * rate,
        audioDurationMs: 4_500,
        playbackRate: rate,
      });
      f.controller.finishPlaybackCapture();
      await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
      const cues = f.complete.mock.calls[0]![0] as Array<{startMs: number; spokenEndMs: number; text: string}>;
      expect(cues[0]!.startMs).toBeCloseTo(10_000 + 1_000 * rate, 1);
      expect(cues[0]!.spokenEndMs).toBeCloseTo(10_000 + 3_000 * rate, 1);
      expect(f.source.playbackRate).toBe(rate);
      f.controller.destroy();
    }

    // Exercise non-finite startMs and endMs passthrough in scalePlaybackSegments when aligned segments lie in silence.
    const prefixSilence = new Float32Array(4.5 * 16_000);
    prefixSilence.fill(0.04, 2 * 16_000);
    const nonFiniteStart = live({
      transcribe: vi.fn(async () => ({
        text: 'Non-finite start.',
        segments: [
          {startMs: Number.NaN, endMs: 1_000, text: ''},
          {startMs: 2_000, endMs: 3_500, text: 'Non-finite start.'},
        ],
      })),
    });
    nonFiniteStart.source.playbackRate = 1.5;
    expect(nonFiniteStart.controller.start()).toBe(true);
    for (let n = 0; n < 8; n++) await Promise.resolve();
    FullFakeContext.instances.at(-1)!.processor.emit(prefixSilence);
    nonFiniteStart.controller.finishPlaybackCapture();
    await vi.waitFor(() => expect(nonFiniteStart.controller.getPhase()).toBe('ready'));
    nonFiniteStart.controller.destroy();

    const suffixSilence = new Float32Array(4.5 * 16_000);
    suffixSilence.fill(0.04, 0, 2 * 16_000);
    const nonFiniteEnd = live({
      transcribe: vi.fn(async () => ({
        text: 'Non-finite end.',
        segments: [
          {startMs: 0, endMs: 1_500, text: 'Non-finite end.'},
          {startMs: 3_000, endMs: undefined, text: ''},
        ],
      })),
    });
    nonFiniteEnd.source.playbackRate = 1.5;
    expect(nonFiniteEnd.controller.start()).toBe(true);
    for (let n = 0; n < 8; n++) await Promise.resolve();
    FullFakeContext.instances.at(-1)!.processor.emit(suffixSilence);
    nonFiniteEnd.controller.finishPlaybackCapture();
    await vi.waitFor(() => expect(nonFiniteEnd.controller.getPhase()).toBe('ready'));
    nonFiniteEnd.controller.destroy();

    // Exercise skipping a <900ms digitally silent tail on seek after the first window completes at a pause boundary.
    const silentTail = live({
      transcribe: vi.fn(async () => ({
        text: 'Speech before silent tail.',
        segments: [{startMs: 0, endMs: 1_000, text: 'Speech before silent tail.'}],
      })),
    });
    silentTail.source.currentTime = 4.5;
    expect(silentTail.controller.start()).toBe(true);
    for (let n = 0; n < 8; n++) await Promise.resolve();
    const silentTailProcessor = FullFakeContext.instances.at(-1)!.processor;
    const withPause = new Float32Array(4.5 * 16_000);
    withPause.fill(0.05, 0, 3 * 16_000);
    silentTailProcessor.emit(withPause);
    await vi.waitFor(() => expect(silentTail.controller.getProgress().windowCount).toBe(1));
    // Remaining 750ms tail (3.75s..4.5s) is pure digital silence (<900ms) -> dropped on seek without queuing a window.
    silentTail.source.currentTime = 120;
    silentTail.source.emit('seeking');
    expect(silentTail.controller.getProgress().windowCount).toBe(1);
    silentTail.controller.finishPlaybackCapture();
    await vi.waitFor(() => expect(silentTail.controller.getPhase()).toBe('ready'));
    silentTail.controller.destroy();

    for (const invalidRate of [0.25, 3, Number.NaN]) {
      const f = live();
      f.source.playbackRate = invalidRate;
      expect(f.controller.start()).toBe(false);
      expect(f.error.mock.calls[0]![0].message).toContain('0.5–2.5 倍速');
      f.controller.destroy();
    }
  });

  it('falls back to read-only playback capture on X MSE blob at 1.5x rate and rejects unsupported rate >2.5x', async () => {
    const source = new FullFakeVideo();
    source.currentSrc = 'blob:https://x.com/mse-video';
    source.src = 'blob:https://x.com/mse-video';
    source.duration = 45;
    source.playbackRate = 1.5;
    const capturedTrack = new FullFakeTrack();
    source.captureStream = () => new FullFakeMediaStream([capturedTrack]) as unknown as MediaStream;
    vi.stubGlobal('window', {AudioContext: FullFakeContext, setTimeout, clearTimeout});
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    const chunks: VideoAiAudioChunk[] = [];
    const transcribe = vi.fn(async (chunk: VideoAiAudioChunk) => {
      chunks.push({...chunk, pcm: new Float32Array()});
      return {text: 'Fallback speech.', segments: [{startMs: 0, endMs: 1_500, text: 'Fallback speech.'}]};
    });
    const complete = vi.fn(async () => undefined);
    const error = vi.fn();
    const controller = new VideoAiFullCaptureController({
      getVideo: () => source as unknown as HTMLVideoElement,
      getAudio: async () => null,
      fallbackToPlayback: media => /^blob:/i.test(media.currentSrc || media.src),
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError: error,
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    for (let n = 0; n < 8; n += 1) await Promise.resolve();
    expect(controller.getProgress().captureMode).toBe('playback');
    FullFakeContext.instances.at(-1)!.processor.emit(new Float32Array(5 * 16_000).fill(0.05));
    await vi.waitFor(() => expect(chunks).toHaveLength(1));
    expect(chunks[0]!.playbackRate).toBe(1.5);
    expect(chunks[0]!.durationMs).toBe(4_500 * 1.5);
    controller.finishPlaybackCapture();
    await vi.waitFor(() => expect(controller.getPhase()).toBe('ready'));
    expect(complete).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
    controller.destroy();

    // 回退到只读播放采集时若倍速超出 0.5–2.5x，给出明确错误提示且不篡改倍速。
    source.playbackRate = 3;
    const fastError = vi.fn();
    const fastRateController = new VideoAiFullCaptureController({
      getVideo: () => source as unknown as HTMLVideoElement,
      getAudio: async () => null,
      fallbackToPlayback: () => true,
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: vi.fn(async () => undefined),
      onError: fastError,
      onStateChange: vi.fn(),
    });
    expect(fastRateController.start()).toBe(true);
    await vi.waitFor(() => expect(fastError).toHaveBeenCalledOnce());
    expect(fastError.mock.calls[0]![0].message).toContain('0.5–2.5 倍速');
    expect(source.playbackRate).toBe(3);
    fastRateController.destroy();
  });

  it('splits fast-decode audio into independent ArrayBuffers so trimming releases consumed blocks', async () => {
    vi.stubGlobal('window', {AudioContext: FullFakeContext, setTimeout, clearTimeout});
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    const audio = new Float32Array(65 * 16_000).fill(0.04);
    const source = new FullFakeVideo();
    source.duration = 65;
    let initialBlocks: Float32Array[] = [];
    let resolveTranscribe!: () => void;
    const controller = new VideoAiFullCaptureController({
      getVideo: () => source as unknown as HTMLVideoElement,
      getAudio: async () => audio,
      getModel: () => 'base',
      isSupported: () => true,
      transcribe: vi.fn(async () => {
        await new Promise<void>(resolve => { resolveTranscribe = resolve; });
        return {text: 'Block speech.', segments: [{startMs: 0, endMs: 1_000, text: 'Block speech.'}]};
      }),
      onTranscriptionComplete: vi.fn(async () => undefined),
      onError: vi.fn(),
      onProgress: progress => {
        if (progress.captureMode === 'fast-decode' && initialBlocks.length === 0) {
          initialBlocks = [...(controller as unknown as {audioBlocks: Float32Array[]}).audioBlocks];
        }
      },
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    await vi.waitFor(() => expect(resolveTranscribe).toBeTypeOf('function'));
    expect(initialBlocks).toHaveLength(3);
    for (const block of initialBlocks) {
      expect(block.buffer).not.toBe(audio.buffer);
      expect(block.byteLength).toBe(block.buffer.byteLength);
    }
    expect(new Set(initialBlocks.map(block => block.buffer)).size).toBe(3);
    const remainingBlocks = (controller as unknown as {audioBlocks: Float32Array[]}).audioBlocks;
    expect(remainingBlocks.length).toBeLessThan(initialBlocks.length);
    controller.cancel();
    controller.destroy();
  });

  it('yields between windows via MessageChannel and closes both ports on completion and abort', async () => {
    const channels: Array<{
      port1: {onmessage: (() => void) | null; close: ReturnType<typeof vi.fn>};
      port2: {postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>};
    }> = [];
    class FakeMessageChannel {
      port1 = {onmessage: null as (() => void) | null, close: vi.fn()};
      port2 = {
        postMessage: vi.fn(() => {
          queueMicrotask(() => this.port1.onmessage?.());
        }),
        close: vi.fn(),
      };
      constructor() {
        channels.push(this);
      }
    }
    vi.stubGlobal('window', {AudioContext: FullFakeContext, MessageChannel: FakeMessageChannel, setTimeout, clearTimeout});
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    const audio = new Float32Array(60 * 16_000).fill(0.04);
    const source = new FullFakeVideo();
    source.duration = 60;
    const transcribe = vi.fn(async (chunk: VideoAiAudioChunk) => ({
      text: `MC ${chunk.sequence}.`,
      segments: [{startMs: 0, endMs: 1_000, text: `MC ${chunk.sequence}.`}],
    }));
    const controller = new VideoAiFullCaptureController({
      getVideo: () => source as unknown as HTMLVideoElement,
      getAudio: async () => audio,
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: vi.fn(async () => undefined),
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    await vi.waitFor(() => expect(controller.getPhase()).toBe('ready'));
    expect(channels.length).toBeGreaterThan(0);
    for (const channel of channels) {
      expect(channel.port2.postMessage).toHaveBeenCalledOnce();
      expect(channel.port1.onmessage).toBeNull();
      expect(channel.port1.close).toHaveBeenCalledOnce();
      expect(channel.port2.close).toHaveBeenCalledOnce();
    }
    controller.destroy();

    // Cancel during an active MessageChannel yield closes both ports and ignores a late onmessage delivery.
    const captured: {onMessage: (() => void) | null} = {onMessage: null};
    const abortChannels: Array<{
      port1: {onmessage: (() => void) | null; close: ReturnType<typeof vi.fn>};
      port2: {postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>};
    }> = [];
    class ManualMessageChannel {
      port1 = {onmessage: null as (() => void) | null, close: vi.fn()};
      port2 = {
        postMessage: vi.fn(() => { captured.onMessage = this.port1.onmessage; }),
        close: vi.fn(),
      };
      constructor() {
        abortChannels.push(this);
      }
    }
    vi.stubGlobal('window', {AudioContext: FullFakeContext, MessageChannel: ManualMessageChannel, setTimeout, clearTimeout});
    const abortController = new AbortController();
    const pendingYield = (controller as unknown as {yieldFullTranscription: (signal: AbortSignal) => Promise<void>})
      .yieldFullTranscription(abortController.signal);
    expect(abortChannels).toHaveLength(1);
    abortController.abort();
    await pendingYield;
    captured.onMessage?.();
    expect(abortChannels[0].port1.onmessage).toBeNull();
    expect(abortChannels[0].port1.close).toHaveBeenCalledOnce();
    expect(abortChannels[0].port2.close).toHaveBeenCalledOnce();
  });

  it('skips ambient background noise windows without calling Whisper while still transcribing speech windows', async () => {
    vi.stubGlobal('window', {AudioContext: FullFakeContext, setTimeout, clearTimeout});
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    // 26 秒音频：前 12 秒含极稀疏微弱底噪脉冲（active=true，但 rms/peak/activeFrameRatio 低于环境底噪门），后段含清晰人声。
    const audio = new Float32Array(26_000 * 16);
    audio.fill(0.002, 0, 320);
    audio.fill(0.08, 13_000 * 16, 25_000 * 16);
    const source = new FullFakeVideo();
    source.currentSrc = 'blob:https://x.com/ambient';
    source.src = 'blob:https://x.com/ambient';
    source.duration = 26;
    const transcribe = vi.fn(async (_chunk: VideoAiAudioChunk) => ({text: 'Clear speech after silence.', segments: [{startMs: 2_200, endMs: 12_000, text: 'Clear speech after silence.'}]}));
    const complete = vi.fn(async () => undefined);
    const controller = new VideoAiFullCaptureController({
      getVideo: () => source as unknown as HTMLVideoElement,
      getAudio: async () => audio,
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    await vi.waitFor(() => expect(controller.getPhase()).toBe('ready'));
    // 首窗（0..12s）被环境底噪过滤直接跳过，只对第 2 窗调用 Whisper。
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe.mock.calls[0]![0].startMs).toBe(10_800);
    expect(complete).toHaveBeenCalledOnce();
    controller.destroy();
  });

  it('flushes AudioWorklet trailing PCM before stopping audio graph on finishPlaybackCapture', async () => {
    const f = worklet();
    expect(f.controller.start()).toBe(true);
    await vi.waitFor(() => expect(Worklet.last.port.onmessage).toBeTypeOf('function'));
    const port = Worklet.last.port as {postMessage?: ReturnType<typeof vi.fn>; onmessage: ((ev: {data: unknown}) => void) | null};
    const inflight = new Float32Array(2048).fill(0.06);
    const flushed = new Float32Array(512).fill(0.08);
    port.postMessage = vi.fn((msg: {type: string}) => {
      if (msg.type === 'flush') {
        port.onmessage?.({data: {pcm: inflight, sampleRate: 16_000}});
        port.onmessage?.({data: {pcm: flushed, sampleRate: 16_000}});
        port.onmessage?.({data: {type: 'flushed'}});
      }
    });
    port.onmessage?.({data: {type: 'flushed'}});
    port.onmessage?.({data: {pcm: new Float32Array(160_000).fill(0.04), sampleRate: 16_000}});
    expect(f.controller.finishPlaybackCapture()).toBe(true);
    await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
    expect(port.postMessage).toHaveBeenCalledWith({type: 'flush'});
    f.controller.destroy();
  });

  it('completes flushWorklet promptly if previous onmessage throws on an in-flight chunk', async () => {
    const f = worklet();
    expect(f.controller.start()).toBe(true);
    await vi.waitFor(() => expect(Worklet.last.port.onmessage).toBeTypeOf('function'));
    const port = Worklet.last.port as {postMessage?: ReturnType<typeof vi.fn>; onmessage: ((ev: {data: unknown}) => void) | null};
    port.onmessage?.({data: {pcm: new Float32Array(160_000).fill(0.04), sampleRate: 16_000}});
    port.onmessage = () => { throw new Error('consumer failure'); };
    port.postMessage = vi.fn((msg: {type: string}) => {
      if (msg.type === 'flush') {
        port.onmessage?.({data: {pcm: new Float32Array(128).fill(0.05), sampleRate: 16_000}});
        port.onmessage?.({data: {type: 'flushed'}});
      }
    });
    expect(f.controller.finishPlaybackCapture()).toBe(true);
    await vi.waitFor(() => expect(f.controller.getPhase()).toBe('ready'));
    f.controller.destroy();
  });

  it('rolls back incremental cue progress cleanly when a partial cue is updated on the next window', async () => {
    vi.stubGlobal('window', {AudioContext: FullFakeContext, setTimeout, clearTimeout});
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    const progressSnapshots: VideoAiStabilizedCue[][] = [];
    const complete = vi.fn<(cues: VideoAiStabilizedCue[], sessionId: number) => Promise<void>>(async () => undefined);
    const transcribe = vi.fn()
      .mockResolvedValueOnce({
        text: 'First stable sentence is ready now. We opened the lab.',
        segments: [
          { startMs: 0, endMs: 2_500, text: 'First stable sentence is ready now.' },
          { startMs: 10_800, endMs: 11_900, text: 'We opened the lab.' },
        ],
      })
      .mockResolvedValueOnce({
        text: 'We opened the lab every morning.',
        segments: [
          { startMs: 0, endMs: 2_200, text: 'We opened the lab every morning.' },
        ],
      });
    const controller = new VideoAiFullCaptureController({
      getVideo: () => ({ duration: 24, currentSrc: 'https://video.example/demo.mp4', src: '' } as unknown as HTMLMediaElement),
      getAudio: async () => new Float32Array(24 * 16_000).fill(0.08),
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onCuesProgress: (cues) => progressSnapshots.push(cues),
      onTranscriptionComplete: complete,
      onError: vi.fn(),
      onStateChange: vi.fn(),
    });
    expect(controller.start()).toBe(true);
    await vi.waitFor(() => expect(controller.getPhase()).toBe('ready'));
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(complete).toHaveBeenCalledOnce();
    const finalCues = complete.mock.calls[0]![0] as VideoAiStabilizedCue[];
    expect(finalCues.some((cue) => cue.text.includes('every morning'))).toBe(true);
    expect(finalCues.filter((cue) => cue.text.includes('We opened the lab'))).toHaveLength(1);
    expect(progressSnapshots.length).toBeGreaterThan(0);
    controller.destroy();
  });
  it('lifts 20m/48MB caps for streamAudio, forwards seekToMs, skips ambient silence, and enforces 20m cap on Tier 3 fallback', async () => {
    vi.stubGlobal('window', {AudioContext: FullFakeContext, setTimeout, clearTimeout});
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    const speech = new Float32Array(16_000).fill(0.08);
    const silence = new Float32Array(16_000);
    const complete = vi.fn<(cues: VideoAiStabilizedCue[], sessionId: number) => Promise<void>>(async () => undefined);
    const onError = vi.fn();
    const onCuesProgress = vi.fn();
    const transcribe = vi.fn(async () => ({text: 'Long streamed line.', segments: [{startMs: 0, endMs: 1_000, text: 'Long streamed line.'}]}));
    const seenSeek: Array<number | undefined> = [];

    const controller = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 3_600, currentSrc: 'https://video.example/long.mp4', src: ''} as unknown as HTMLMediaElement),
      streamAudio: async (_video, _signal, opts) => {
        seenSeek.push(opts.seekToMs);
        await opts.onWindow({startMs: 0, endMs: 1_000, pcm: silence, sequence: 0});
        await opts.onWindow({startMs: 1_000, endMs: 2_000, pcm: speech, sequence: 1});
        return {handled: true};
      },
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onCuesProgress,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    controller.seekToMs(12_000);
    expect(controller.start()).toBe(true);
    await vi.waitFor(() => expect(controller.getPhase()).not.toBe('capturing'));
    await vi.waitFor(() => expect(controller.getPhase()).not.toBe('transcribing'));
    await vi.waitFor(() => expect(controller.getPhase()).not.toBe('translating'));
    expect(controller.getError()).toBe('');
    expect(controller.getPhase()).toBe('ready');
    expect(seenSeek).toEqual([12_000]);
    expect(transcribe).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    expect(controller.getProgress().durationMs).toBe(3_600_000);
    controller.destroy();

    // seekToMs option callback and empty/silent streamAudio failure
    const silentCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 2_000, currentSrc: 'https://video.example/silent.mp4', src: ''} as unknown as HTMLMediaElement),
      seekToMs: () => 500,
      streamAudio: async (_video, _signal, opts) => {
        seenSeek.push(opts.seekToMs);
        await opts.onWindow({startMs: 500, endMs: 1_500, pcm: silence, sequence: 0});
        return {handled: true};
      },
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    silentCtrl.seekToMs(-10);
    expect(silentCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(silentCtrl.getPhase()).toBe('error'));
    expect(seenSeek[1]).toBe(500);
    expect(silentCtrl.getError()).toContain('没有捕获到可识别的视频音频');
    silentCtrl.destroy();

    // streamAudio returns skipped -> error; returns unhandled on >20m -> Tier 3 cap error
    const skippedCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 10, currentSrc: 'https://video.example/a.mp4', src: ''} as unknown as HTMLMediaElement),
      streamAudio: async (_video, _signal, opts) => {
        await opts.onWindow({startMs: 0, endMs: 1_000, pcm: speech, sequence: 0});
        return {handled: true};
      },
      getModel: () => 'base',
      isSupported: () => true,
      transcribe: async () => ({skipped: true}),
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(skippedCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(skippedCtrl.getPhase()).toBe('error'));
    expect(skippedCtrl.getError()).toContain('跳过');
    skippedCtrl.destroy();

    const fallbackLongCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 1_800, currentSrc: 'https://video.example/long.mp4', src: ''} as unknown as HTMLMediaElement),
      streamAudio: async () => ({handled: false, fallbackReason: 'av-drift'}),
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(fallbackLongCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(fallbackLongCtrl.getPhase()).toBe('error'));
    expect(fallbackLongCtrl.getError()).toContain('20 分钟');
    fallbackLongCtrl.destroy();

    const fallbackShortComplete = vi.fn();
    const fallbackShortCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 60, currentSrc: 'https://video.example/short.mp4', src: ''} as unknown as HTMLMediaElement),
      streamAudio: async () => ({handled: false, fallbackReason: 'decoder-unavailable'}),
      getAudio: async () => speech,
      getModel: () => 'base',
      isSupported: () => true,
      transcribe: async () => ({text: 'short fallback line'}),
      onTranscriptionComplete: fallbackShortComplete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(fallbackShortCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(fallbackShortCtrl.getPhase()).toBe('ready'));
    expect(fallbackShortComplete).toHaveBeenCalledOnce();
    fallbackShortCtrl.destroy();

    const streamingFlagOnlyCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 1_800, currentSrc: 'https://video.example/long.mp4', src: ''} as unknown as HTMLMediaElement),
      streaming: true,
      getAudio: async () => speech,
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(streamingFlagOnlyCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(streamingFlagOnlyCtrl.getPhase()).toBe('error'));
    expect(streamingFlagOnlyCtrl.getError()).toContain('20 分钟');
    streamingFlagOnlyCtrl.destroy();

    // 取消中断 streamAudio（onWindow 内与返回后）
    const abortCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 60, currentSrc: 'https://video.example/a.mp4', src: ''} as unknown as HTMLMediaElement),
      streamAudio: async (_video, signal, opts) => {
        await opts.onWindow({startMs: 0, endMs: 1_000, pcm: speech, sequence: 0});
        expect(signal.aborted).toBe(true);
        return {handled: true};
      },
      getModel: () => 'base',
      isSupported: () => true,
      transcribe: async () => {
        abortCtrl.cancel();
        return {text: 'late'};
      },
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(abortCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(abortCtrl.getPhase()).toBe('idle'));
    abortCtrl.destroy();

    const preAbortWindowCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: NaN, currentSrc: 'https://video.example/a.mp4', src: ''} as unknown as HTMLMediaElement),
      streamAudio: async (_video, _signal, opts) => {
        preAbortWindowCtrl.cancel();
        await opts.onWindow({startMs: 0, endMs: 1_000, pcm: speech, sequence: 0});
        return {handled: true};
      },
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(preAbortWindowCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(preAbortWindowCtrl.getPhase()).toBe('idle'));
    preAbortWindowCtrl.destroy();

    const abortAfterStreamCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: NaN, currentSrc: 'https://video.example/a.mp4', src: ''} as unknown as HTMLMediaElement),
      streamAudio: async () => {
        abortAfterStreamCtrl.cancel();
        return {handled: true};
      },
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(abortAfterStreamCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(abortAfterStreamCtrl.getPhase()).toBe('idle'));
    abortAfterStreamCtrl.destroy();

    // 无时长（NaN）与空字幕结果
    const noCueCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: NaN, currentSrc: 'https://video.example/a.mp4', src: ''} as unknown as HTMLMediaElement),
      streamAudio: async (_video, _signal, opts) => {
        await opts.onWindow({startMs: 0, endMs: 1_000, pcm: speech, sequence: 0});
        return {handled: true};
      },
      getModel: () => 'tiny',
      isSupported: () => true,
      transcribe: async () => ({text: '', segments: []}),
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(noCueCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(noCueCtrl.getPhase()).toBe('error'));
    expect(noCueCtrl.getError()).toContain('Base');
    noCueCtrl.destroy();
  });

  it('supports streamDirectAsr JSON cue deltas (0 B PCM IPC), embedded subtitles, cancellation, and transparent fallback', async () => {
    vi.stubGlobal('window', {AudioContext: FullFakeContext, setTimeout, clearTimeout});
    vi.stubGlobal('MediaStream', FullFakeMediaStream);
    const complete = vi.fn<(cues: VideoAiStabilizedCue[], sessionId: number) => Promise<void>>(async () => undefined);
    const onCuesProgress = vi.fn();
    const onError = vi.fn();
    const transcribe = vi.fn(async () => { throw new Error('must not invoke PCM transcribe'); });
    const seenSeeks: Array<number | undefined> = [];

    // 1. Happy path: 0 B PCM IPC, >20m video allowed, words/cue deltas streamed and finalized
    const directCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 3_600, currentSrc: 'https://video.example/long.mp4', src: ''} as unknown as HTMLMediaElement),
      streamDirectAsr: async (_video, _signal, opts) => {
        seenSeeks.push(opts.seekToMs);
        opts.onCueDelta({
          sequence: 0,
          windowStartMs: 0,
          windowEndMs: 2_000,
          cues: [{startMs: 0, endMs: 1_500, text: 'First streamed sentence.', words: [{text: 'First', startMs: 0, endMs: 300}]}],
        });
        opts.onCueDelta({
          sequence: 1,
          windowStartMs: 2_000,
          windowEndMs: 4_000,
          cues: [{startMs: 2_000, endMs: 3_000, text: '   '}],
        });
        return {handled: true, durationMs: 4_000, windowCount: 2};
      },
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onCuesProgress,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    directCtrl.seekToMs(500);
    expect(directCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(directCtrl.getPhase()).toBe('ready'));
    expect(seenSeeks).toEqual([500]);
    expect(transcribe).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
    expect(directCtrl.getProgress().durationMs).toBe(3_600_000);
    directCtrl.destroy();

    // 1b. No video duration (NaN) branch for progress & durationMs fallback
    const noDurCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: NaN, currentSrc: 'https://video.example/live.mp4', src: ''} as unknown as HTMLMediaElement),
      streamDirectAsr: async (_video, _signal, opts) => {
        opts.onCueDelta({
          sequence: 0,
          windowStartMs: 0,
          windowEndMs: 2_000,
          cues: [{startMs: 0, endMs: 1_200, text: 'Live line.'}],
        });
        return {handled: true};
      },
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(noDurCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(noDurCtrl.getPhase()).toBe('ready'));
    noDurCtrl.destroy();

    // 2. Embedded subtitles short-circuit (zero ASR)
    const embeddedComplete = vi.fn(async () => undefined);
    const embeddedCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 60, currentSrc: 'https://video.example/sub.mp4', src: ''} as unknown as HTMLMediaElement),
      streamDirectAsr: async () => ({
        handled: true,
        subtitles: [{startMs: 0, endMs: 1_000, text: 'Embedded subtitle line.'}],
      }),
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: embeddedComplete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(embeddedCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(embeddedCtrl.getPhase()).toBe('ready'));
    expect(embeddedComplete).toHaveBeenCalledOnce();
    embeddedCtrl.destroy();

    const embeddedDurCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 60, currentSrc: 'https://video.example/sub2.mp4', src: ''} as unknown as HTMLMediaElement),
      streamDirectAsr: async () => ({
        handled: true,
        durationMs: 12_000,
        subtitles: [{startMs: 0, endMs: 1_000, text: 'With explicit duration.'}],
      }),
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: embeddedComplete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(embeddedDurCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(embeddedDurCtrl.getPhase()).toBe('ready'));
    embeddedDurCtrl.destroy();

    // 3. Empty/silent handled response -> error
    const silentDirectCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 20, currentSrc: 'https://video.example/silent.mp4', src: ''} as unknown as HTMLMediaElement),
      streamDirectAsr: async () => ({handled: true}),
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(silentDirectCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(silentDirectCtrl.getPhase()).toBe('error'));
    expect(silentDirectCtrl.getError()).toContain('没有捕获到可识别的视频音频');
    silentDirectCtrl.destroy();

    // 4. Transparent fallback: unhandled -> streamAudio -> getAudio; >20m without streamAudio -> 20m error
    const fallbackAudio = vi.fn(async (_video: HTMLMediaElement, _signal: AbortSignal, _opts: unknown) => ({handled: true}));
    const fallbackStreamCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 60, currentSrc: 'https://video.example/fb.mp4', src: ''} as unknown as HTMLMediaElement),
      streamDirectAsr: async () => ({handled: false, fallbackReason: 'cors'}),
      streamAudio: async (video, signal, opts) => {
        await fallbackAudio(video, signal, opts);
        await opts.onWindow({startMs: 0, endMs: 1_000, pcm: new Float32Array(16_000).fill(0.08), sequence: 0});
        return {handled: true};
      },
      getModel: () => 'base',
      isSupported: () => true,
      transcribe: async () => ({text: 'StreamAudio fallback.'}),
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(fallbackStreamCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(fallbackStreamCtrl.getPhase()).toBe('ready'));
    expect(fallbackAudio).toHaveBeenCalledOnce();
    fallbackStreamCtrl.destroy();

    const longFallbackCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 1_800, currentSrc: 'https://video.example/long-fb.mp4', src: ''} as unknown as HTMLMediaElement),
      streamDirectAsr: async () => ({handled: false, fallbackReason: 'unsupported'}),
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(longFallbackCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(longFallbackCtrl.getPhase()).toBe('error'));
    expect(longFallbackCtrl.getError()).toContain('20 分钟');
    longFallbackCtrl.destroy();

    // 5. Cancel inside onCueDelta and right after streamDirectAsr resolves
    const abortDeltaCtrl = new VideoAiFullCaptureController({
      getVideo: () => ({duration: 60, currentSrc: 'https://video.example/ab.mp4', src: ''} as unknown as HTMLMediaElement),
      streamDirectAsr: async (_video, _signal, opts) => {
        abortDeltaCtrl.cancel();
        opts.onCueDelta({sequence: 0, windowStartMs: 0, windowEndMs: 1_000, cues: [{startMs: 0, endMs: 500, text: 'Late.'}]});
        return {handled: true};
      },
      getModel: () => 'base',
      isSupported: () => true,
      transcribe,
      onTranscriptionComplete: complete,
      onError,
      onStateChange: vi.fn(),
    });
    expect(abortDeltaCtrl.start()).toBe(true);
    await vi.waitFor(() => expect(abortDeltaCtrl.getPhase()).toBe('idle'));
    abortDeltaCtrl.destroy();

    // 6. webStreamAudio: resolveWebDirectMediaDescriptor & createWebDirectAsrStreamer (X, Bilibili, HTML5, filtering, abort, errors)
    const {
      DIRECT_MEDIA_CUE_DELTA_MESSAGE,
      PREPARE_DIRECT_MEDIA_STREAM_MESSAGE,
      STREAM_DIRECT_MEDIA_ASR_MESSAGE,
      createWebDirectAsrStreamer,
      resolveWebDirectMediaDescriptor,
    } = await import('@/src/features/video-subtitle/content/video-ai/webStreamAudio');
    const httpVideo = {currentSrc: 'https://cdn.example/video.mp4', src: '', duration: 120} as unknown as HTMLMediaElement;
    const hlsVideo = {currentSrc: '', src: 'https://cdn.example/master.m3u8?token=1', duration: NaN} as unknown as HTMLMediaElement;
    const blobVideo = {currentSrc: 'blob:https://x.com/123', src: '', duration: 60} as unknown as HTMLMediaElement;
    const aborted = new AbortController();
    aborted.abort();
    expect(await resolveWebDirectMediaDescriptor(httpVideo, aborted.signal)).toBeNull();
    expect(await resolveWebDirectMediaDescriptor(httpVideo, new AbortController().signal)).toEqual({kind: 'url', url: 'https://cdn.example/video.mp4'});
    expect(await resolveWebDirectMediaDescriptor(hlsVideo, new AbortController().signal)).toEqual({kind: 'hls', url: 'https://cdn.example/master.m3u8?token=1'});
    expect(await resolveWebDirectMediaDescriptor(blobVideo, new AbortController().signal)).toBeNull();
    expect(await resolveWebDirectMediaDescriptor({currentSrc: 'not-a-url', src: ''} as unknown as HTMLMediaElement, new AbortController().signal)).toBeNull();
    expect(await resolveWebDirectMediaDescriptor({currentSrc: 'ftp://cdn.example/v.mp4', src: ''} as unknown as HTMLMediaElement, new AbortController().signal)).toBeNull();
    expect(await resolveWebDirectMediaDescriptor({currentSrc: '', src: ''} as unknown as HTMLMediaElement, new AbortController().signal)).toBeNull();

    // X descriptor: HLS + extra candidate, MP4-only, empty, null
    expect(await resolveWebDirectMediaDescriptor(blobVideo, new AbortController().signal, {
      resolveXDescriptor: async () => ({
        candidates: [
          {url: 'blob:skip', manifestText: null},
          {url: 'https://video.twimg.com/a.m3u8', manifestText: '#EXTM3U'},
          {url: 'https://video.twimg.com/a.mp4', manifestText: null},
        ],
      }),
    })).toEqual({kind: 'hls', url: 'https://video.twimg.com/a.m3u8', candidateUrls: ['https://video.twimg.com/a.mp4']});
    expect(await resolveWebDirectMediaDescriptor(blobVideo, new AbortController().signal, {
      resolveXDescriptor: async () => ({candidates: [{url: 'https://video.twimg.com/only.m3u8', manifestText: '#EXTM3U'}]}),
    })).toEqual({kind: 'hls', url: 'https://video.twimg.com/only.m3u8'});
    expect(await resolveWebDirectMediaDescriptor(blobVideo, new AbortController().signal, {
      resolveXDescriptor: async () => ({candidates: [{url: 'https://video.twimg.com/only.mp4', manifestText: null}]}),
    })).toEqual({kind: 'url', url: 'https://video.twimg.com/only.mp4'});
    expect(await resolveWebDirectMediaDescriptor(blobVideo, new AbortController().signal, {
      resolveXDescriptor: async () => ({candidates: []}),
    })).toBeNull();
    expect(await resolveWebDirectMediaDescriptor(blobVideo, new AbortController().signal, {
      resolveXDescriptor: async () => null,
    })).toBeNull();

    // Bilibili descriptor: valid, empty, null
    expect(await resolveWebDirectMediaDescriptor(blobVideo, new AbortController().signal, {
      resolveBilibiliDescriptor: async () => ({candidateUrls: ['https://upos.bilivideo.com/a.m4s', 'data:bad']}),
    })).toEqual({kind: 'bilibili-dash', candidateUrls: ['https://upos.bilivideo.com/a.m4s']});
    expect(await resolveWebDirectMediaDescriptor(blobVideo, new AbortController().signal, {
      resolveBilibiliDescriptor: async () => ({candidateUrls: ['blob:bad']}),
    })).toBeNull();
    expect(await resolveWebDirectMediaDescriptor(blobVideo, new AbortController().signal, {
      resolveBilibiliDescriptor: async () => null,
    })).toBeNull();

    // createWebDirectAsrStreamer full lifecycle
    const listeners = new Set<(message: unknown) => void>();
    const messageTarget = {
      addListener: vi.fn((fn: (message: unknown) => void) => { listeners.add(fn); }),
      removeListener: vi.fn((fn: (message: unknown) => void) => { listeners.delete(fn); }),
    };
    const emitMsg = (msg: unknown) => { for (const fn of listeners) fn(msg); };
    const deltas: number[] = [];
    const sent: Array<Record<string, unknown>> = [];
    const baseIdentity = {streamId: 'web:1', generation: 2, model: 'base', sourceLanguage: 'en', provider: 'browser' as const};
    const streamer = createWebDirectAsrStreamer({
      send: async (raw) => {
        const msg = raw as Record<string, unknown>;
        sent.push(msg);
        if (msg.type === PREPARE_DIRECT_MEDIA_STREAM_MESSAGE) {
          return {success: true, mode: 'offscreen', url: 'https://cdn.example/video.mp4'};
        }
        if (msg.type === STREAM_DIRECT_MEDIA_ASR_MESSAGE) {
          emitMsg(null);
          emitMsg({type: 'other'});
          emitMsg({type: DIRECT_MEDIA_CUE_DELTA_MESSAGE, streamId: 'wrong', generation: 2, delta: {sequence: 9, windowStartMs: 0, windowEndMs: 1_000, cues: []}});
          emitMsg({type: DIRECT_MEDIA_CUE_DELTA_MESSAGE, streamId: 'web:1', generation: 2, delta: null});
          emitMsg({type: DIRECT_MEDIA_CUE_DELTA_MESSAGE, streamId: 'web:1', generation: 2, delta: {sequence: 0, windowStartMs: 0, windowEndMs: 2_000, cues: [{startMs: 0, endMs: 1_000, text: 'Ok'}]}} );
          return {success: true, handled: true, subtitles: [{startMs: 0, endMs: 1_000, text: 'Sub'}], language: 'en', durationMs: 120_000, windowCount: 1};
        }
        return {success: true};
      },
      getRequestIdentity: (id) => (id === 1 ? baseIdentity : id === 2 ? {...baseIdentity, provider: 'native-qwen'} : null),
      resolveDescriptor: async (video) => (video === httpVideo ? {kind: 'url', url: 'https://cdn.example/video.mp4', headers: {'X-Test': '1'}} : video === hlsVideo ? {kind: 'hls', url: 'https://cdn.example/master.m3u8?token=1', candidateUrls: ['https://cdn.example/alt.m3u8']} : null),
      messageTarget,
    });
    expect(await streamer(httpVideo, aborted.signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'aborted'});
    expect(await streamer(httpVideo, new AbortController().signal, {sessionId: 99, onCueDelta: () => undefined})).toBeNull();
    expect(await streamer(httpVideo, new AbortController().signal, {sessionId: 2, onCueDelta: () => undefined})).toBeNull();
    expect(await streamer(blobVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toBeNull();
    expect(await streamer(httpVideo, new AbortController().signal, {sessionId: 1, seekToMs: 1_000, onCueDelta: (d) => deltas.push(d.sequence)})).toEqual({
      handled: true, subtitles: [{startMs: 0, endMs: 1_000, text: 'Sub'}], language: 'en', durationMs: 120_000, windowCount: 1,
    });
    expect(deltas).toEqual([0]);
    expect(listeners.size).toBe(0);
    expect(sent.find(m => m.type === STREAM_DIRECT_MEDIA_ASR_MESSAGE)).toMatchObject({seekToMs: 1_000, expectedDurationMs: 120_000, headers: {'X-Test': '1'}});

    // minimal handled: true response without optional fields
    const minimalOkStreamer = createWebDirectAsrStreamer({
      send: async (raw) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === PREPARE_DIRECT_MEDIA_STREAM_MESSAGE) return {success: true, mode: 'offscreen', url: 'https://cdn.example/v.mp4'};
        return {success: true, handled: true};
      },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'url', url: 'https://cdn.example/v.mp4'}),
    });
    expect(await minimalOkStreamer(hlsVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: true});

    // prepare error (Error and string), prepare abort, prepare declined, empty candidateUrls
    const prepCtrl = new AbortController();
    const prepErrStreamer = createWebDirectAsrStreamer({
      send: async () => { throw new Error('prep boom'); },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'bilibili-dash', candidateUrls: ['https://upos.bilivideo.com/a.m4s']}),
    });
    expect(await prepErrStreamer(httpVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'prep boom'});
    const prepStrErrStreamer = createWebDirectAsrStreamer({
      send: async () => { throw 'prep string boom'; },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'url', url: 'https://cdn.example/v.mp4'}),
    });
    expect(await prepStrErrStreamer(httpVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'prep string boom'});
    const prepAbortErrStreamer = createWebDirectAsrStreamer({
      send: async () => { prepCtrl.abort(); throw new Error('late'); },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'url', url: 'https://cdn.example/v.mp4'}),
    });
    expect(await prepAbortErrStreamer(httpVideo, prepCtrl.signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'aborted'});
    const prepAbortOkCtrl = new AbortController();
    const prepAbortOkStreamer = createWebDirectAsrStreamer({
      send: async () => { prepAbortOkCtrl.abort(); return {success: true, mode: 'offscreen'}; },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'url', url: 'https://cdn.example/v.mp4'}),
    });
    expect(await prepAbortOkStreamer(httpVideo, prepAbortOkCtrl.signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'aborted'});
    const prepDeclineStreamer = createWebDirectAsrStreamer({
      send: async () => ({success: true, mode: 'playback'}),
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'url', url: 'https://cdn.example/v.mp4'}),
    });
    expect(await prepDeclineStreamer(httpVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'prepare-declined'});
    const prepEmptyBiliStreamer = createWebDirectAsrStreamer({
      send: async () => ({success: true, mode: 'offscreen', candidateUrls: []}),
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'bilibili-dash', candidateUrls: []}),
    });
    expect(await prepEmptyBiliStreamer(httpVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'no-valid-candidate-url'});

    // bili & hls prepared candidate forwarding + stream unhandled + stream error + stream abort + messageTarget listener abort guard
    const biliOkStreamer = createWebDirectAsrStreamer({
      send: async (raw) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === PREPARE_DIRECT_MEDIA_STREAM_MESSAGE) return {success: true, mode: 'offscreen', candidateUrls: ['https://upos.bilivideo.com/b.m4s']};
        return {success: true, handled: false, fallback: 'whole-file', fallbackReason: 'dnr-unavailable'};
      },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'bilibili-dash', candidateUrls: ['https://upos.bilivideo.com/a.m4s']}),
    });
    expect(await biliOkStreamer(hlsVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallback: 'whole-file', fallbackReason: 'dnr-unavailable'});
    const hlsFallbackStreamer = createWebDirectAsrStreamer({
      send: async (raw) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === PREPARE_DIRECT_MEDIA_STREAM_MESSAGE) return {success: true, mode: 'offscreen', url: 'bad-url', candidateUrls: ['https://cdn.example/c.m3u8']};
        return {success: false};
      },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'hls', url: 'https://cdn.example/m.m3u8'}),
    });
    expect(await hlsFallbackStreamer(hlsVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'stream-direct-asr-failed'});
    const biliFallbackNoPrepStreamer = createWebDirectAsrStreamer({
      send: async (raw) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === PREPARE_DIRECT_MEDIA_STREAM_MESSAGE) return {success: true, mode: 'offscreen'};
        return {success: true, handled: false};
      },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'bilibili-dash', candidateUrls: ['https://upos.bilivideo.com/a.m4s']}),
    });
    expect(await biliFallbackNoPrepStreamer(hlsVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false});
    const streamCtrl = new AbortController();
    const streamAbortStreamer = createWebDirectAsrStreamer({
      send: async (raw) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === PREPARE_DIRECT_MEDIA_STREAM_MESSAGE) return {success: true, mode: 'offscreen', url: 'https://cdn.example/v.mp4'};
        if (msg.type === STREAM_DIRECT_MEDIA_ASR_MESSAGE) {
          streamCtrl.abort();
          emitMsg({type: DIRECT_MEDIA_CUE_DELTA_MESSAGE, streamId: 'web:1', generation: 2, delta: {sequence: 0, windowStartMs: 0, windowEndMs: 1_000, cues: []}});
          return {success: true, handled: true};
        }
        return Promise.reject(new Error('cancel error ignored'));
      },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'hls', url: 'https://cdn.example/v.m3u8'}),
      messageTarget,
    });
    expect(await streamAbortStreamer(httpVideo, streamCtrl.signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'aborted'});
    const streamThrowStreamer = createWebDirectAsrStreamer({
      send: async (raw) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === PREPARE_DIRECT_MEDIA_STREAM_MESSAGE) return {success: true, mode: 'offscreen', url: 'https://cdn.example/v.mp4'};
        throw 'raw string boom';
      },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'url', url: 'https://cdn.example/v.mp4'}),
    });
    expect(await streamThrowStreamer(httpVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'raw string boom'});
    const streamErrObjStreamer = createWebDirectAsrStreamer({
      send: async (raw) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === PREPARE_DIRECT_MEDIA_STREAM_MESSAGE) return {success: true, mode: 'offscreen', url: 'https://cdn.example/v.mp4'};
        throw new Error('network boom');
      },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'url', url: 'https://cdn.example/v.mp4'}),
    });
    expect(await streamErrObjStreamer(httpVideo, new AbortController().signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'network boom'});
    const streamAbortThrowCtrl = new AbortController();
    const streamAbortThrowStreamer = createWebDirectAsrStreamer({
      send: async (raw) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === PREPARE_DIRECT_MEDIA_STREAM_MESSAGE) return {success: true, mode: 'offscreen', url: 'https://cdn.example/v.mp4'};
        if (msg.type === STREAM_DIRECT_MEDIA_ASR_MESSAGE) {
          streamAbortThrowCtrl.abort();
          throw new Error('aborted during request');
        }
        return {success: true};
      },
      getRequestIdentity: () => baseIdentity,
      resolveDescriptor: async () => ({kind: 'url', url: 'https://cdn.example/v.mp4'}),
    });
    expect(await streamAbortThrowStreamer(httpVideo, streamAbortThrowCtrl.signal, {sessionId: 1, onCueDelta: () => undefined})).toEqual({handled: false, fallbackReason: 'aborted'});
  });
});
