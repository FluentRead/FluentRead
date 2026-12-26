/**
 * @file src/features/video-subtitle/content/video-ai/audioWindow.ts
 * 文件职责：维护 16 kHz 音频窗口、流式抗混叠重采样、语音活动检测与 PCM 编码。
 * 主要内容：单声道零拷贝快速路径、高倍降采样因果盒式抗混叠预滤波、跨 AudioContext 回调的连续采样相位、数字静音与环境底噪静音判断，以及小块安全的 PCM16 Base64 编码。
 * 模块边界：只处理音频数值与窗口策略，不创建播放器节点，也不发起识别请求。
 */
import { WHISPER_DIGITAL_SILENCE_PEAK } from '@/src/features/video-subtitle/transcription';

export const VIDEO_AI_SAMPLE_RATE = 16_000;
const AMBIENT_SILENCE_MAX_RMS = 0.0018;
const AMBIENT_SILENCE_MAX_PEAK = 0.008;
const AMBIENT_SILENCE_MAX_ACTIVE_FRAME_RATIO = 0.02;
const AMBIENT_SILENCE_ACTIVE_FRAME_RMS = 0.0025;
const BASE64_CODES = new Uint8Array(64);
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
for (let index = 0; index < 64; index += 1) BASE64_CODES[index] = BASE64_ALPHABET.charCodeAt(index);
const ASCII_DECODER = new TextDecoder('ascii');

function toPcm16(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  if (raw <= -1) return -0x8000;
  if (raw >= 1) return 0x7fff;
  return raw < 0 ? Math.round(raw * 0x8000) : Math.round(raw * 0x7fff);
}

export interface VideoAiSpeechActivity {
  active: boolean;
  peak: number;
  rms: number;
  activeFrameRatio: number;
}

/**
 * 有状态线性重采样器。与逐块从相位 0 开始不同，它保存下一输出采样点的
 * 全局小数位置、抗混叠预滤波历史和上一块尾样本，避免长视频累计四舍五入漂移及块边界断裂。
 */
export class VideoAiStreamingResampler {
  private sourceSampleRate = 0;
  private totalInputSamples = 0;
  private nextOutputSourcePosition = 0;
  private previousSample = 0;
  private filterHistory = new Float32Array(0);
  private filterHistoryCount = 0;
  private monoScratch = new Float32Array(0);
  private smoothedScratch = new Float32Array(0);

  reset(): void {
    this.sourceSampleRate = 0;
    this.totalInputSamples = 0;
    this.nextOutputSourcePosition = 0;
    this.previousSample = 0;
    this.filterHistory = new Float32Array(0);
    this.filterHistoryCount = 0;
    this.monoScratch = new Float32Array(0);
    this.smoothedScratch = new Float32Array(0);
  }

  process(
    channels: readonly Float32Array[],
    sourceSampleRate: number,
    targetSampleRate = VIDEO_AI_SAMPLE_RATE,
  ): Float32Array {
    const sourceLength = channels.reduce((longest, channel) => Math.max(longest, channel.length), 0);
    if (channels.length === 0 || sourceLength === 0) return new Float32Array();
    const normalizedSourceRate = Number.isFinite(sourceSampleRate) && sourceSampleRate > 0
      ? sourceSampleRate
      : targetSampleRate;
    if (this.sourceSampleRate !== normalizedSourceRate) {
      this.reset();
      this.sourceSampleRate = normalizedSourceRate;
    }

    const willResample = normalizedSourceRate !== targetSampleRate;
    let mono: Float32Array;
    if (channels.length === 1) {
      mono = channels[0];
    } else {
      if (willResample) {
        if (this.monoScratch.length < sourceLength) this.monoScratch = new Float32Array(sourceLength);
        mono = this.monoScratch.subarray(0, sourceLength);
      } else {
        mono = new Float32Array(sourceLength);
      }
      if (channels.length === 2 && channels[0].length === sourceLength && channels[1].length === sourceLength) {
        const left = channels[0];
        const right = channels[1];
        for (let index = 0; index < sourceLength; index += 1) {
          mono[index] = ((left[index] || 0) + (right[index] || 0)) * 0.5;
        }
      } else {
        for (let index = 0; index < sourceLength; index += 1) {
          let sample = 0;
          for (const channel of channels) sample += channel[index] || 0;
          mono[index] = sample / channels.length;
        }
      }
    }

    if (!willResample) {
      this.totalInputSamples += sourceLength;
      this.previousSample = mono[sourceLength - 1];
      this.nextOutputSourcePosition = this.totalInputSamples;
      return mono;
    }

    const ratio = normalizedSourceRate / targetSampleRate;
    let filtered = mono;
    if (ratio >= 2) {
      const taps = Math.min(8, Math.floor(ratio));
      const prevCount = taps - 1;
      if (this.filterHistory.length !== prevCount) {
        this.filterHistory = new Float32Array(prevCount);
        this.filterHistoryCount = 0;
      }
      const history = this.filterHistory;
      const historyCount = this.filterHistoryCount;
      if (this.smoothedScratch.length < sourceLength) this.smoothedScratch = new Float32Array(sourceLength);
      const smoothed = this.smoothedScratch.subarray(0, sourceLength);
      const boundaryEnd = Math.min(sourceLength, prevCount);
      for (let index = 0; index < boundaryEnd; index += 1) {
        const windowCount = Math.min(taps, historyCount + index + 1);
        let sum = 0;
        for (let tap = 0; tap < windowCount; tap += 1) {
          const pos = index - tap;
          sum += pos >= 0 ? mono[pos] : history[historyCount + pos];
        }
        smoothed[index] = sum / windowCount;
      }
      if (taps === 3) {
        for (let index = boundaryEnd; index < sourceLength; index += 1) {
          smoothed[index] = (mono[index] + mono[index - 1] + mono[index - 2]) / 3;
        }
      } else {
        for (let index = boundaryEnd; index < sourceLength; index += 1) {
          let sum = 0;
          for (let tap = 0; tap < taps; tap += 1) sum += mono[index - tap];
          smoothed[index] = sum / taps;
        }
      }
      const nextCount = Math.min(prevCount, historyCount + sourceLength);
      const keepHistory = nextCount - Math.min(nextCount, sourceLength);
      if (keepHistory > 0) {
        history.copyWithin(0, historyCount - keepHistory, historyCount);
      }
      for (let index = keepHistory; index < nextCount; index += 1) {
        history[index] = mono[sourceLength - (nextCount - index)];
      }
      this.filterHistoryCount = nextCount;
      filtered = smoothed;
    }

    const chunkStart = this.totalInputSamples;
    const chunkEnd = chunkStart + sourceLength - 1;
    const estimatedLength = this.nextOutputSourcePosition <= chunkEnd
      ? Math.floor((chunkEnd - this.nextOutputSourcePosition) / ratio) + 1
      : 0;
    const output = new Float32Array(Math.max(0, estimatedLength));
    let outputLength = 0;
    let position = this.nextOutputSourcePosition;
    const limit = chunkEnd + 1e-7;
    const previous = this.previousSample;

    while (position <= limit && outputLength < output.length) {
      const leftIndex = Math.floor(position);
      const rightIndex = leftIndex < chunkEnd ? leftIndex + 1 : chunkEnd;
      const fraction = position - leftIndex;
      const left = leftIndex < chunkStart ? previous : filtered[leftIndex - chunkStart];
      const right = filtered[rightIndex - chunkStart];
      output[outputLength] = left + (right - left) * fraction;
      outputLength += 1;
      position += ratio;
    }

    this.nextOutputSourcePosition = position;
    this.totalInputSamples += sourceLength;
    this.previousSample = filtered[sourceLength - 1];
    return output.subarray(0, outputLength);
  }
}

/**
 * 与 Worker 输入共用数字静音门；active 仅判断是否存在超过数字静音步长的非零声音，
 * activeFrameRatio 按环境底噪帧门统计，供环境底噪静音过滤使用。
 */
export function measureVideoAiSpeechActivity(
  audio: Float32Array,
  sampleRate = VIDEO_AI_SAMPLE_RATE,
): VideoAiSpeechActivity {
  if (audio.length === 0) return { active: false, peak: 0, rms: 0, activeFrameRatio: 0 };

  let peak = 0;
  let energy = 0;
  const frameSize = Math.max(1, Math.round(sampleRate * 0.02));
  let activeFrames = 0;
  let frameCount = 0;

  for (let frameStart = 0; frameStart < audio.length; frameStart += frameSize) {
    const frameEnd = Math.min(audio.length, frameStart + frameSize);
    let frameEnergy = 0;
    for (let index = frameStart; index < frameEnd; index += 1) {
      const sample = Number.isFinite(audio[index]) ? audio[index] : 0;
      const magnitude = Math.abs(sample);
      if (magnitude > peak) peak = magnitude;
      const squared = sample * sample;
      frameEnergy += squared;
      energy += squared;
    }
    const frameRms = Math.sqrt(frameEnergy / Math.max(1, frameEnd - frameStart));
    if (frameRms > AMBIENT_SILENCE_ACTIVE_FRAME_RMS) activeFrames += 1;
    frameCount += 1;
  }

  const rms = Math.sqrt(energy / audio.length);
  const activeFrameRatio = activeFrames / frameCount;
  return {
    active: peak > WHISPER_DIGITAL_SILENCE_PEAK,
    peak,
    rms,
    activeFrameRatio,
  };
}

/** 识别平坦低能量环境底噪静音，保留保守余量以避免误杀轻声人声。 */
export function isVideoAiAmbientSilence(activity: VideoAiSpeechActivity): boolean {
  return !activity.active
    || (activity.rms < AMBIENT_SILENCE_MAX_RMS
      && activity.peak < AMBIENT_SILENCE_MAX_PEAK
      && activity.activeFrameRatio < AMBIENT_SILENCE_MAX_ACTIVE_FRAME_RATIO);
}

/** 将 Float32 PCM 压成 16-bit little-endian，减少扩展消息约一半体积。 */
export function encodeVideoAiPcm16Base64(audio: Float32Array): string {
  const length = audio.length;
  if (length === 0) return '';
  const out = new Uint8Array(Math.ceil((length * 2) / 3) * 4);
  const fullTriples = length - (length % 3);
  let outOffset = 0;
  for (let index = 0; index < fullTriples; index += 3) {
    const s0 = toPcm16(audio[index]);
    const s1 = toPcm16(audio[index + 1]);
    const s2 = toPcm16(audio[index + 2]);
    const n0 = ((s0 & 0xff) << 16) | (((s0 >>> 8) & 0xff) << 8) | (s1 & 0xff);
    const n1 = (((s1 >>> 8) & 0xff) << 16) | ((s2 & 0xff) << 8) | ((s2 >>> 8) & 0xff);
    out[outOffset] = BASE64_CODES[n0 >>> 18];
    out[outOffset + 1] = BASE64_CODES[(n0 >>> 12) & 63];
    out[outOffset + 2] = BASE64_CODES[(n0 >>> 6) & 63];
    out[outOffset + 3] = BASE64_CODES[n0 & 63];
    out[outOffset + 4] = BASE64_CODES[n1 >>> 18];
    out[outOffset + 5] = BASE64_CODES[(n1 >>> 12) & 63];
    out[outOffset + 6] = BASE64_CODES[(n1 >>> 6) & 63];
    out[outOffset + 7] = BASE64_CODES[n1 & 63];
    outOffset += 8;
  }
  const remainder = length - fullTriples;
  if (remainder === 1) {
    const s0 = toPcm16(audio[fullTriples]);
    const n = ((s0 & 0xff) << 16) | (((s0 >>> 8) & 0xff) << 8);
    out[outOffset] = BASE64_CODES[n >>> 18];
    out[outOffset + 1] = BASE64_CODES[(n >>> 12) & 63];
    out[outOffset + 2] = BASE64_CODES[(n >>> 6) & 63];
    out[outOffset + 3] = 61;
  } else if (remainder === 2) {
    const s0 = toPcm16(audio[fullTriples]);
    const s1 = toPcm16(audio[fullTriples + 1]);
    const n0 = ((s0 & 0xff) << 16) | (((s0 >>> 8) & 0xff) << 8) | (s1 & 0xff);
    const b3 = (s1 >>> 8) & 0xff;
    out[outOffset] = BASE64_CODES[n0 >>> 18];
    out[outOffset + 1] = BASE64_CODES[(n0 >>> 12) & 63];
    out[outOffset + 2] = BASE64_CODES[(n0 >>> 6) & 63];
    out[outOffset + 3] = BASE64_CODES[n0 & 63];
    out[outOffset + 4] = BASE64_CODES[b3 >>> 2];
    out[outOffset + 5] = BASE64_CODES[(b3 & 3) << 4];
    out[outOffset + 6] = 61;
    out[outOffset + 7] = 61;
  }
  return ASCII_DECODER.decode(out);
}
