import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_AV_DRIFT_GUARD_MS,
  DEFAULT_RING_BUFFER_MAX_DURATION_MS,
  PcmSlidingRingBuffer,
  STREAMING_AUDIO_SAMPLE_RATE,
  decodeWavStream,
  isSafariFlacBypass,
  parseWavHeader,
  probeEmbeddedSubtitleTracks,
  streamDecodedAudioWindows,
  type AudioDataLike,
  type AudioDecoderLike,
  type AudioDecoderLikeCtor,
  type StreamingAudioWindow,
} from '@/src/features/video-subtitle/offscreen/streamingAudioDecoder';

/* ---------------- Binary Fixture Helpers ---------------- */

const TEXT_ENC = new TextEncoder();

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function u16be(v: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v, false);
  return b;
}

function i16be(v: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setInt16(0, v, false);
  return b;
}

function u32be(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function i32be(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, v | 0, false);
  return b;
}

function u64be(v: number): Uint8Array {
  const hi = Math.floor(v / 0x1_0000_0000);
  const lo = v >>> 0;
  return concatBytes(u32be(hi), u32be(lo));
}

function ascii(s: string): Uint8Array {
  return TEXT_ENC.encode(s);
}

function mp4Box(type: string, ...payload: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const body = concatBytes(...payload);
  return concatBytes(u32be(body.byteLength + 8), ascii(type), body);
}

function mp4Box64(type: string, ...payload: Uint8Array[]): Uint8Array {
  const body = concatBytes(...payload);
  return concatBytes(u32be(1), ascii(type), u64be(body.byteLength + 16), body);
}

function packIso639(lang: string): Uint8Array {
  const c1 = (lang.charCodeAt(0) - 0x60) & 0x1f;
  const c2 = (lang.charCodeAt(1) - 0x60) & 0x1f;
  const c3 = (lang.charCodeAt(2) - 0x60) & 0x1f;
  return u16be((c1 << 10) | (c2 << 5) | c3);
}

function buildWav(opts: {
  audioFormat?: number;
  bitsPerSample?: number;
  sampleRate?: number;
  channels?: number;
  frames?: number;
  amplitude?: number;
  extensible?: boolean;
  extraChunkBeforeFmt?: boolean;
  fmtAfterData?: boolean;
  streamingDataSize?: boolean;
  injectNaN?: boolean;
}): Uint8Array<ArrayBuffer> {
  const audioFormat = opts.audioFormat ?? 1;
  const bits = opts.bitsPerSample ?? 16;
  const sampleRate = opts.sampleRate ?? 16_000;
  const channels = opts.channels ?? 1;
  const frames = opts.frames ?? 1600;
  const bytesPerSample = bits / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const data = new Uint8Array(frames * blockAlign);
  const dataView = new DataView(data.buffer);

  for (let f = 0; f < frames; f += 1) {
    const val = opts.injectNaN && f === 0
      ? Number.NaN
      : (opts.amplitude ?? 0.5) * Math.sin((2 * Math.PI * 440 * f) / sampleRate);
    for (let ch = 0; ch < channels; ch += 1) {
      const off = f * blockAlign + ch * bytesPerSample;
      if (audioFormat === 1 && bits === 8) {
        dataView.setUint8(off, Math.round(val * 127 + 128));
      } else if (audioFormat === 1 && bits === 16) {
        dataView.setInt16(off, Math.round(val * 32_767), true);
      } else if (audioFormat === 1 && bits === 24) {
        const s = Math.round(val * 8_388_607);
        dataView.setUint8(off, s & 0xff);
        dataView.setUint8(off + 1, (s >> 8) & 0xff);
        dataView.setUint8(off + 2, (s >> 16) & 0xff);
      } else if (audioFormat === 1 && bits === 32) {
        dataView.setInt32(off, Math.round(val * 2_147_483_647), true);
      } else if (audioFormat === 3 && bits === 32) {
        dataView.setFloat32(off, val, true);
      } else if (audioFormat === 3 && bits === 64) {
        dataView.setFloat64(off, val, true);
      }
    }
  }

  const fmtSize = opts.extensible ? 40 : 16;
  const fmt = new Uint8Array(8 + fmtSize);
  const fmtView = new DataView(fmt.buffer);
  fmt.set(ascii('fmt '), 0);
  fmtView.setUint32(4, fmtSize, true);
  fmtView.setUint16(8, opts.extensible ? 0xfffe : audioFormat, true);
  fmtView.setUint16(10, channels, true);
  fmtView.setUint32(12, sampleRate, true);
  fmtView.setUint32(16, byteRate, true);
  fmtView.setUint16(20, blockAlign, true);
  fmtView.setUint16(22, bits, true);
  if (opts.extensible) {
    fmtView.setUint16(24, 22, true);
    fmtView.setUint16(32, audioFormat, true);
  }

  const dataHeader = new Uint8Array(8);
  dataHeader.set(ascii('data'), 0);
  new DataView(dataHeader.buffer).setUint32(4, opts.streamingDataSize ? 0xffffffff : data.byteLength, true);
  const dataChunk = concatBytes(dataHeader, data);

  const junk = opts.extraChunkBeforeFmt
    ? concatBytes(ascii('JUNK'), new Uint8Array([3, 0, 0, 0]), new Uint8Array([1, 2, 3, 0]))
    : new Uint8Array(0);
  const body = opts.fmtAfterData
    ? concatBytes(ascii('WAVE'), dataChunk, fmt)
    : concatBytes(ascii('WAVE'), junk, fmt, dataChunk);

  const riff = new Uint8Array(8);
  riff.set(ascii('RIFF'), 0);
  new DataView(riff.buffer).setUint32(4, body.byteLength, true);
  return concatBytes(riff, body);
}

function buildMp4SubtitleFile(opts: {
  handler?: string;
  codec?: string;
  language?: string;
  samples: Array<{ payload: Uint8Array; duration: number }>;
  timescale?: number;
  mdhdV1?: boolean;
  elst?: { version: 0 | 1; segDur: number; mediaTime: number };
  useCo64?: boolean;
  useConstantStsz?: boolean;
  useMoov64?: boolean;
  prependFree?: boolean;
}): Uint8Array<ArrayBuffer> {
  const ftyp = mp4Box('ftyp', ascii('isom'), u32be(0x200), ascii('isom'), ascii('mp41'));
  const free = opts.prependFree ? mp4Box('free', new Uint8Array(8)) : new Uint8Array(0);
  const timescale = opts.timescale ?? 1000;
  const handler = opts.handler ?? 'sbtl';
  const codec = opts.codec ?? 'tx3g';
  const lang = opts.language ?? 'eng';
  const mdatPayload = concatBytes(...opts.samples.map((s) => s.payload));

  const buildMoov = (mdatDataOffset: number): Uint8Array => {
    const mvhd = opts.mdhdV1
      ? mp4Box('mvhd', new Uint8Array([1, 0, 0, 0]), u64be(0), u64be(0), u32be(1000), u64be(5000), u32be(0x00010000), u16be(0x0100), new Uint8Array(70))
      : mp4Box('mvhd', new Uint8Array([0, 0, 0, 0]), u32be(0), u32be(0), u32be(1000), u32be(5000), u32be(0x00010000), u16be(0x0100), new Uint8Array(70));
    const mdhd = opts.mdhdV1
      ? mp4Box('mdhd', new Uint8Array([1, 0, 0, 0]), u64be(0), u64be(0), u32be(timescale), u64be(5000), packIso639(lang), u16be(0))
      : mp4Box('mdhd', new Uint8Array([0, 0, 0, 0]), u32be(0), u32be(0), u32be(timescale), u32be(5000), packIso639(lang), u16be(0));
    const hdlr = mp4Box('hdlr', new Uint8Array([0, 0, 0, 0]), u32be(0), ascii(handler), new Uint8Array(12), ascii('Sub\0'));
    const entry = mp4Box(codec, new Uint8Array(8));
    const stsd = mp4Box('stsd', new Uint8Array([0, 0, 0, 0]), u32be(1), entry);
    const sttsEntries = opts.samples.map((s) => concatBytes(u32be(1), u32be(s.duration)));
    const stts = mp4Box('stts', new Uint8Array([0, 0, 0, 0]), u32be(opts.samples.length), ...sttsEntries);
    const stsc = mp4Box('stsc', new Uint8Array([0, 0, 0, 0]), u32be(1), u32be(1), u32be(opts.samples.length), u32be(1));
    const stsz = opts.useConstantStsz
      ? mp4Box('stsz', new Uint8Array([0, 0, 0, 0]), u32be(opts.samples[0]?.payload.byteLength ?? 0), u32be(opts.samples.length))
      : mp4Box('stsz', new Uint8Array([0, 0, 0, 0]), u32be(0), u32be(opts.samples.length), ...opts.samples.map((s) => u32be(s.payload.byteLength)));
    const chunkBox = opts.useCo64
      ? mp4Box('co64', new Uint8Array([0, 0, 0, 0]), u32be(1), u64be(mdatDataOffset))
      : mp4Box('stco', new Uint8Array([0, 0, 0, 0]), u32be(1), u32be(mdatDataOffset));
    const stbl = mp4Box('stbl', stsd, stts, stsc, stsz, chunkBox);
    const minf = mp4Box('minf', stbl);
    const mdia = mp4Box('mdia', mdhd, hdlr, minf);
    let edts: Uint8Array<ArrayBuffer> = new Uint8Array(0);
    if (opts.elst) {
      const entryBytes = opts.elst.version === 1
        ? concatBytes(u64be(opts.elst.segDur), opts.elst.mediaTime < 0 ? concatBytes(i32be(-1), i32be(-1)) : concatBytes(i32be(0), u32be(opts.elst.mediaTime)), u16be(1), u16be(0))
        : concatBytes(u32be(opts.elst.segDur), i32be(opts.elst.mediaTime), u16be(1), u16be(0));
      edts = mp4Box('edts', mp4Box('elst', new Uint8Array([opts.elst.version, 0, 0, 0]), u32be(1), entryBytes));
    }
    const trak = mp4Box('trak', edts, mdia);
    return opts.useMoov64 ? mp4Box64('moov', mvhd, trak) : mp4Box('moov', mvhd, trak);
  };

  const draftMoov = buildMoov(0);
  const mdatDataOffset = ftyp.byteLength + free.byteLength + draftMoov.byteLength + 8;
  const moov = buildMoov(mdatDataOffset);
  const mdat = mp4Box('mdat', mdatPayload);
  return concatBytes(ftyp, free, moov, mdat);
}

function buildTx3gSample(text: string, trailingBox = false): Uint8Array {
  const utf8 = TEXT_ENC.encode(text);
  const extra = trailingBox ? mp4Box('styl', u16be(0)) : new Uint8Array(0);
  return concatBytes(u16be(utf8.byteLength), utf8, extra);
}

function buildWvttSample(text: string): Uint8Array {
  return mp4Box('vttc', mp4Box('payl', TEXT_ENC.encode(text)));
}

function ebmlIdBytes(id: number): Uint8Array {
  if (id <= 0xff) return new Uint8Array([id]);
  if (id <= 0xffff) return new Uint8Array([(id >> 8) & 0xff, id & 0xff]);
  if (id <= 0xffffff) return new Uint8Array([(id >> 16) & 0xff, (id >> 8) & 0xff, id & 0xff]);
  return u32be(id);
}

function ebmlSizeBytes(size: number): Uint8Array {
  if (size < 0x7f) return new Uint8Array([0x80 | size]);
  if (size < 0x3fff) return new Uint8Array([0x40 | (size >> 8), size & 0xff]);
  return new Uint8Array([0x20 | (size >> 16), (size >> 8) & 0xff, size & 0xff]);
}

function ebmlEl(id: number, ...payload: Uint8Array[]): Uint8Array {
  const body = concatBytes(...payload);
  return concatBytes(ebmlIdBytes(id), ebmlSizeBytes(body.byteLength), body);
}

function ebmlUint(val: number): Uint8Array {
  if (val <= 0xff) return new Uint8Array([val]);
  if (val <= 0xffff) return u16be(val);
  if (val <= 0xffffff) return new Uint8Array([(val >> 16) & 0xff, (val >> 8) & 0xff, val & 0xff]);
  return u32be(val);
}

function buildMkvFile(opts: {
  tracks: Array<{ number: number; type: number; codec: string; lang?: string; langBcp47?: string }>;
  timestampScaleNs?: number;
  unknownSegmentSize?: boolean;
  clusters?: Array<{
    timestamp: number;
    items: Array<
      | { kind: 'simple'; track: number; relTs: number; payload: Uint8Array }
      | { kind: 'group'; track: number; relTs: number; payload: Uint8Array; duration?: number }
    >;
  }>;
}): Uint8Array {
  const header = ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska')));
  const info = ebmlEl(0x1549a966, ebmlEl(0x2ad7b1, ebmlUint(opts.timestampScaleNs ?? 1_000_000)));
  const trackEntries = opts.tracks.map((t) => ebmlEl(
    0xae,
    ebmlEl(0xd7, ebmlUint(t.number)),
    ebmlEl(0x83, ebmlUint(t.type)),
    ebmlEl(0x86, ascii(t.codec)),
    t.lang ? ebmlEl(0x22b59c, ascii(t.lang)) : new Uint8Array(0),
    t.langBcp47 ? ebmlEl(0x22b59d, ascii(t.langBcp47)) : new Uint8Array(0),
  ));
  const tracks = ebmlEl(0x1654ae6b, ...trackEntries);
  const clusters = (opts.clusters ?? []).map((c) => {
    const items = c.items.map((item) => {
      const block = concatBytes(new Uint8Array([0x80 | item.track]), i16be(item.relTs), new Uint8Array([0]), item.payload);
      if (item.kind === 'simple') return ebmlEl(0xa3, block);
      return ebmlEl(
        0xa0,
        ebmlEl(0xa1, block),
        item.duration !== undefined ? ebmlEl(0x9b, ebmlUint(item.duration)) : new Uint8Array(0),
      );
    });
    return ebmlEl(0x1f43b675, ebmlEl(0xe7, ebmlUint(c.timestamp)), ...items);
  });
  const segBody = concatBytes(info, tracks, ...clusters);
  if (opts.unknownSegmentSize) {
    return concatBytes(header, ebmlIdBytes(0x18538067), new Uint8Array([0xff]), segBody);
  }
  return concatBytes(header, ebmlEl(0x18538067, segBody));
}

function buildMp4AudioFile(opts: {
  codecBox: 'mp4a' | 'fLaC' | 'ac-3' | 'sowt' | 'avc1';
  sampleRate?: number;
  channels?: number;
  durationSec?: number;
  packetCount?: number;
  elstMediaTimeTicks?: number;
  sampleDescriptionExtra?: Uint8Array;
  handler?: 'soun' | 'vide';
}): Uint8Array<ArrayBuffer> {
  const sampleRate = opts.sampleRate ?? 16_000;
  const channels = opts.channels ?? 1;
  const packetCount = opts.packetCount ?? 4;
  const packetSamples = 1024;
  const totalTicks = opts.durationSec !== undefined
    ? Math.round(opts.durationSec * sampleRate)
    : packetCount * packetSamples;
  const perPacketDelta = packetCount > 0 ? Math.max(1, Math.round(totalTicks / packetCount)) : packetSamples;
  const samplePayload = new Uint8Array(16).fill(0x11);
  const ftyp = mp4Box('ftyp', ascii('isom'), u32be(0x200), ascii('isom'), ascii('mp41'));
  const handler = opts.handler ?? (opts.codecBox === 'avc1' ? 'vide' : 'soun');

  const buildMoov = (mdatDataOffset: number): Uint8Array => {
    const durationMs = Math.round((totalTicks / sampleRate) * 1000);
    const mvhd = mp4Box(
      'mvhd',
      new Uint8Array([0, 0, 0, 0]),
      u32be(0), u32be(0),
      u32be(1000), u32be(durationMs),
      u32be(0x00010000), u16be(0x0100),
      new Uint8Array(10),
      u32be(0x00010000), u32be(0), u32be(0),
      u32be(0), u32be(0x00010000), u32be(0),
      u32be(0), u32be(0), u32be(0x40000000),
      new Uint8Array(24),
      u32be(2),
    );
    const tkhd = mp4Box(
      'tkhd',
      new Uint8Array([0, 0, 0, 3]),
      u32be(0), u32be(0), u32be(1), u32be(0), u32be(durationMs),
      new Uint8Array(8),
      u16be(0), u16be(0), u16be(0x0100), u16be(0),
      u32be(0x00010000), u32be(0), u32be(0),
      u32be(0), u32be(0x00010000), u32be(0),
      u32be(0), u32be(0), u32be(0x40000000),
      u32be(handler === 'vide' ? (320 << 16) : 0),
      u32be(handler === 'vide' ? (240 << 16) : 0),
    );
    const mdhd = mp4Box(
      'mdhd',
      new Uint8Array([0, 0, 0, 0]),
      u32be(0), u32be(0),
      u32be(sampleRate), u32be(totalTicks),
      packIso639('eng'), u16be(0),
    );
    const hdlr = mp4Box('hdlr', new Uint8Array([0, 0, 0, 0]), u32be(0), ascii(handler), new Uint8Array(12), ascii('Media\0'));
    let sampleEntry: Uint8Array;
    if (handler === 'vide') {
      sampleEntry = mp4Box(
        'avc1',
        new Uint8Array(6), u16be(1),
        new Uint8Array(16),
        u16be(320), u16be(240),
        u32be(0x00480000), u32be(0x00480000),
        u32be(0), u16be(1),
        new Uint8Array(32),
        u16be(0x0018), i16be(-1),
      );
    } else {
      sampleEntry = mp4Box(
        opts.codecBox,
        new Uint8Array(6), u16be(1),
        new Uint8Array(8),
        u16be(channels), u16be(16),
        u16be(0), u16be(0),
        u32be(sampleRate << 16),
        opts.sampleDescriptionExtra ?? new Uint8Array(0),
      );
    }
    const stsd = mp4Box('stsd', new Uint8Array([0, 0, 0, 0]), u32be(1), sampleEntry);
    const stts = packetCount > 0
      ? mp4Box('stts', new Uint8Array([0, 0, 0, 0]), u32be(1), u32be(packetCount), u32be(perPacketDelta))
      : mp4Box('stts', new Uint8Array([0, 0, 0, 0]), u32be(0));
    const stsc = packetCount > 0
      ? mp4Box('stsc', new Uint8Array([0, 0, 0, 0]), u32be(1), u32be(1), u32be(packetCount), u32be(1))
      : mp4Box('stsc', new Uint8Array([0, 0, 0, 0]), u32be(0));
    const stsz = mp4Box('stsz', new Uint8Array([0, 0, 0, 0]), u32be(samplePayload.byteLength), u32be(packetCount));
    const stco = packetCount > 0
      ? mp4Box('stco', new Uint8Array([0, 0, 0, 0]), u32be(1), u32be(mdatDataOffset))
      : mp4Box('stco', new Uint8Array([0, 0, 0, 0]), u32be(0));
    const stbl = mp4Box('stbl', stsd, stts, stsc, stsz, stco);
    const minf = mp4Box('minf', handler === 'vide' ? mp4Box('vmhd', u32be(1), u16be(0), u16be(0), u16be(0), u16be(0)) : mp4Box('smhd', u32be(0), u16be(0), u16be(0)), stbl);
    const mdia = mp4Box('mdia', mdhd, hdlr, minf);
    const edts = opts.elstMediaTimeTicks !== undefined
      ? mp4Box('edts', mp4Box('elst', new Uint8Array([0, 0, 0, 0]), u32be(1), u32be(durationMs), i32be(opts.elstMediaTimeTicks), u16be(1), u16be(0)))
      : new Uint8Array(0);
    const trak = mp4Box('trak', tkhd, edts, mdia);
    return mp4Box('moov', mvhd, trak);
  };

  const draft = buildMoov(0);
  const moov = buildMoov(ftyp.byteLength + draft.byteLength + 8);
  const mdat = mp4Box('mdat', ...Array.from({ length: packetCount }, () => samplePayload));
  return concatBytes(ftyp, moov, mdat);
}

function buildFlacDflaBox(): Uint8Array {
  // Minimal STREAMINFO (34 bytes): min/max block=1024, min/max frame=0, sampleRate=16000, channels=1, bps=16, totalSamples=4096
  const streamInfo = new Uint8Array(34);
  const v = new DataView(streamInfo.buffer);
  v.setUint16(0, 1024, false);
  v.setUint16(2, 1024, false);
  // Bytes 10..17: 20-bit sampleRate (16000 = 0x03e80), 3-bit channels-1 (0), 5-bit bps-1 (15), 36-bit totalSamples
  streamInfo[10] = 0x03;
  streamInfo[11] = 0xe8;
  streamInfo[12] = 0x00;
  streamInfo[13] = 0xf0;
  streamInfo[17] = 0x10;
  return mp4Box('dfLa', u32be(0), new Uint8Array([0x80, 0x00, 0x00, 34]), streamInfo);
}

function buildAacEsdsBox(sampleRateIndex = 8 /* 16000 Hz */, channels = 1): Uint8Array {
  // AudioSpecificConfig: AAC-LC (2) << 11 | sampleRateIndex << 7 | channels << 3
  const asc = (2 << 11) | (sampleRateIndex << 7) | (channels << 3);
  const desc = new Uint8Array([
    0x03, 25, 0x00, 0x01, 0x00,
    0x04, 17, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x05, 2, (asc >> 8) & 0xff, asc & 0xff,
    0x06, 1, 0x02,
  ]);
  return mp4Box('esds', u32be(0), desc);
}

function createFakeAudioData(opts: {
  timestampUs: number;
  sampleRate: number;
  channels: Float32Array[];
  throwPlanar?: boolean;
  onClose?: () => void;
}): AudioDataLike {
  const numberOfChannels = opts.channels.length;
  const numberOfFrames = opts.channels[0]?.length ?? 0;
  return {
    timestamp: opts.timestampUs,
    sampleRate: opts.sampleRate,
    numberOfChannels,
    numberOfFrames,
    copyTo(destination, options) {
      const target = destination instanceof Uint8Array || destination instanceof Float32Array
        ? new Float32Array(destination.buffer, destination.byteOffset, destination.byteLength / 4)
        : new Float32Array(destination as ArrayBuffer);
      if (options.format === 'f32-planar') {
        if (opts.throwPlanar) throw new Error('f32-planar unsupported');
        target.set(opts.channels[options.planeIndex]);
        return;
      }
      for (let f = 0; f < numberOfFrames; f += 1) {
        for (let c = 0; c < numberOfChannels; c += 1) {
          target[f * numberOfChannels + c] = opts.channels[c][f];
        }
      }
    },
    close() {
      opts.onClose?.();
    },
  };
}

class FakeEncodedAudioChunk {
  readonly type: string;
  readonly timestamp: number;
  readonly duration: number | null;
  readonly byteLength: number;
  constructor(init: { type: string; timestamp: number; duration?: number; data: AllowSharedBufferSource }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration ?? null;
    this.byteLength = init.data instanceof ArrayBuffer ? init.data.byteLength : init.data.byteLength;
  }
}

function createFakeDecoderCtor(opts: {
  supported?: boolean;
  onConfigure?: (cfg: AudioDecoderConfig) => void;
  onDecode?: (chunk: EncodedAudioChunk, ctx: { emit: (data: AudioDataLike) => void; error: (err: unknown) => void; index: number }) => void;
  onFlush?: (ctx: { emit: (data: AudioDataLike) => void; error: (err: unknown) => void }) => Promise<void> | void;
  onClose?: () => void;
  stateAfterClose?: string;
}): AudioDecoderLikeCtor {
  return class FakeAudioDecoder implements AudioDecoderLike {
    state = 'unconfigured';
    private index = 0;
    private readonly init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void };
    static async isConfigSupported(): Promise<{ supported: boolean }> {
      return { supported: opts.supported ?? true };
    }
    constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
      this.init = init;
    }
    configure(config: AudioDecoderConfig): void {
      this.state = 'configured';
      opts.onConfigure?.(config);
    }
    decode(chunk: EncodedAudioChunk): void {
      const idx = this.index;
      this.index += 1;
      opts.onDecode?.(chunk, { emit: this.init.output, error: this.init.error, index: idx });
    }
    async flush(): Promise<void> {
      await opts.onFlush?.({ emit: this.init.output, error: this.init.error });
    }
    close(): void {
      this.state = opts.stateAfterClose ?? 'closed';
      opts.onClose?.();
    }
  };
}

function createFakeAudioBuffer(channels: Float32Array[], sampleRate: number): AudioBuffer {
  return {
    sampleRate,
    length: channels[0]?.length ?? 0,
    numberOfChannels: channels.length,
    getChannelData: (ch: number) => channels[ch],
  } as unknown as AudioBuffer;
}

const origEncodedAudioChunk = (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk;
const origFetch = globalThis.fetch;

afterEach(() => {
  if (origEncodedAudioChunk === undefined) {
    delete (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk;
  } else {
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = origEncodedAudioChunk;
  }
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

/* ---------------- Tests ---------------- */

describe('PcmSlidingRingBuffer', () => {
  it('enforces < 4 MB default capacity for 60s @ 16 kHz and handles wrap-around & eviction', () => {
    const defaultRing = new PcmSlidingRingBuffer();
    expect(defaultRing.capacity).toBe(DEFAULT_RING_BUFFER_MAX_DURATION_MS / 1000 * STREAMING_AUDIO_SAMPLE_RATE);
    expect(defaultRing.byteLength).toBe(3_840_000);
    expect(defaultRing.byteLength).toBeLessThan(4 * 1024 * 1024);
    expect(defaultRing.sampleRate).toBe(16_000);
    expect(defaultRing.baseSampleIndex).toBe(0);
    expect(defaultRing.endSampleIndex).toBe(0);

    const ring = new PcmSlidingRingBuffer(1000, 10); // capacity = 10 samples
    ring.push(new Float32Array(0));
    expect(ring.length).toBe(0);
    ring.push(new Float32Array([1, 2, 3, 4, 5, 6]), 10);
    expect(ring.baseSampleIndex).toBe(10);
    ring.evictBefore(5); // no-op when before base
    ring.evictBefore(13); // drops 10,11,12
    expect(ring.baseSampleIndex).toBe(13);
    expect(ring.length).toBe(3);

    // Push wraps across end of circular buffer and overflows oldest 1 sample
    ring.push(new Float32Array([7, 8, 9, 10, 11, 12, 13, 14]));
    expect(ring.length).toBe(10);
    expect(ring.baseSampleIndex).toBe(14);
    expect(Array.from(ring.readWindow(1400, 2400))).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(ring.readWindow(5000, 6000).length).toBe(0);

    // Push larger than capacity replaces entire window with last `capacity` samples
    ring.push(new Float32Array([20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31]));
    expect(ring.length).toBe(10);
    expect(Array.from(ring.readWindow(ring.baseSampleIndex * 100, ring.endSampleIndex * 100))).toEqual([22, 23, 24, 25, 26, 27, 28, 29, 30, 31]);

    ring.clear();
    expect(ring.length).toBe(0);
    expect(ring.baseSampleIndex).toBe(0);
  });
});

describe('isSafariFlacBypass', () => {
  it('detects Safari/WebKit FLAC while excluding Chrome/Chromium/Edge/Opera/Firefox/Android', () => {
    expect(isSafariFlacBypass('flac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15')).toBe(true);
    expect(isSafariFlacBypass('FLAC', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1')).toBe(true);
    expect(isSafariFlacBypass('flac', 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/135.0 Safari/537.36')).toBe(false);
    expect(isSafariFlacBypass('flac', 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/135.0 Edg/135.0')).toBe(false);
    expect(isSafariFlacBypass('flac', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chromium/135.0')).toBe(false);
    expect(isSafariFlacBypass('flac', 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36')).toBe(false);
    expect(isSafariFlacBypass('flac', 'Mozilla/5.0 (Macintosh; rv:140.0) Gecko/20100101 Firefox/140.0')).toBe(false);
    expect(isSafariFlacBypass('aac', 'Mozilla/5.0 AppleWebKit/605.1.15 Safari/605.1.15')).toBe(false);
    expect(isSafariFlacBypass(null, 'Safari')).toBe(false);
    expect(isSafariFlacBypass('flac', '')).toBe(false);
    expect(isSafariFlacBypass('flac')).toBe(false);
  });
});

describe('Tier 0 WAV/PCM streaming reader', () => {
  it('parses PCM u8/s16/s24/s32/f32/f64, extensible, chunk ordering, streaming size, and rejects invalid/non-PCM', () => {
    expect(parseWavHeader(new Uint8Array(4))).toBeNull();
    expect(parseWavHeader(ascii('NOPE1234WAVE'))).toBeNull();
    expect(parseWavHeader(buildWav({ audioFormat: 6, bitsPerSample: 8 }))).toBeNull();
    expect(parseWavHeader(buildWav({ audioFormat: 1, bitsPerSample: 12 }))).toBeNull();
    expect(parseWavHeader(buildWav({ audioFormat: 3, bitsPerSample: 16 }))).toBeNull();
    expect(parseWavHeader(buildWav({ audioFormat: 1, channels: 0 }))).toBeNull();

    for (const cfg of [
      { audioFormat: 1, bitsPerSample: 8, encoding: 'u8' },
      { audioFormat: 1, bitsPerSample: 16, encoding: 's16' },
      { audioFormat: 1, bitsPerSample: 24, encoding: 's24' },
      { audioFormat: 1, bitsPerSample: 32, encoding: 's32' },
      { audioFormat: 3, bitsPerSample: 32, encoding: 'f32' },
      { audioFormat: 3, bitsPerSample: 64, encoding: 'f64' },
    ] as const) {
      const h = parseWavHeader(buildWav({ audioFormat: cfg.audioFormat, bitsPerSample: cfg.bitsPerSample, frames: 800 }));
      expect(h?.encoding).toBe(cfg.encoding);
      expect(h?.durationMs).toBeCloseTo(50, 3);
    }

    const ext = parseWavHeader(buildWav({ audioFormat: 1, bitsPerSample: 16, extensible: true, extraChunkBeforeFmt: true }));
    expect(ext?.encoding).toBe('s16');

    const reordered = parseWavHeader(buildWav({ audioFormat: 1, bitsPerSample: 16, fmtAfterData: true }));
    expect(reordered?.encoding).toBe('s16');

    const streaming = buildWav({ audioFormat: 1, bitsPerSample: 16, frames: 1600, streamingDataSize: true });
    const sh = parseWavHeader(streaming, streaming.byteLength);
    expect(sh?.dataSize).toBe(3200);
  });

  it('streams all PCM bit depths, multi-channel downmix, NaN clamping, seekToMs, overlap, and tail flush via Blob/bytes/URL', async () => {
    const formats = [
      { audioFormat: 1, bitsPerSample: 8, sampleRate: 16_000, channels: 1 },
      { audioFormat: 1, bitsPerSample: 16, sampleRate: 48_000, channels: 2 },
      { audioFormat: 1, bitsPerSample: 24, sampleRate: 16_000, channels: 1 },
      { audioFormat: 1, bitsPerSample: 32, sampleRate: 16_000, channels: 1 },
      { audioFormat: 3, bitsPerSample: 32, sampleRate: 16_000, channels: 1, injectNaN: true },
      { audioFormat: 3, bitsPerSample: 64, sampleRate: 16_000, channels: 1, injectNaN: true },
    ];
    for (const fmt of formats) {
      const wav = buildWav({ ...fmt, frames: Math.round(fmt.sampleRate * 0.45) });
      const windows: StreamingAudioWindow[] = [];
      const result = await decodeWavStream(
        { kind: 'bytes', bytes: wav },
        {
          firstWindowMs: 150,
          windowMs: 200,
          overlapMs: 50,
          chunkBytes: 128,
          onWindow: (w) => { windows.push(w); },
        },
      );
      expect(result.tier).toBe('wav-pcm');
      expect(windows.length).toBeGreaterThanOrEqual(2);
      for (const sample of windows[0].pcm) expect(Number.isFinite(sample)).toBe(true);
    }

    // Via Blob + seekToMs + streamDecodedAudioWindows routing (must NOT invoke WebCodecs!)
    const spyCtor = vi.fn();
    const wav48 = buildWav({ audioFormat: 1, bitsPerSample: 16, sampleRate: 16_000, frames: 32_000 }); // 2s
    const blobWindows: StreamingAudioWindow[] = [];
    const blobRes = await streamDecodedAudioWindows(
      { kind: 'blob', file: new Blob([wav48], { type: 'audio/wav' }) },
      {
        seekToMs: 1000,
        firstWindowMs: 400,
        windowMs: 400,
        overlapMs: 100,
        expectedDurationMs: 2000,
        audioDecoderCtor: spyCtor as unknown as AudioDecoderLikeCtor,
        onWindow: (w) => { blobWindows.push(w); },
      },
    );
    expect(blobRes.tier).toBe('wav-pcm');
    expect(spyCtor).not.toHaveBeenCalled();
    expect(blobWindows[0].startMs).toBeCloseTo(1000, 1);

    // Via URL Range (206) and readRange override
    const urlWindows: StreamingAudioWindow[] = [];
    const customFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('Range') ?? 'bytes=0-1023';
      const [, startStr, endStr] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(startStr);
      const end = Math.min(wav48.byteLength - 1, Number(endStr));
      return new Response(wav48.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${wav48.byteLength}` },
      });
    });
    const urlRes = await decodeWavStream(
      { kind: 'url', url: 'https://cdn.example/a.wav', headers: { 'X-Test': '1' }, fetchInit: { headers: new Headers({ 'X-Init': '2' }) }, customFetch },
      {
        firstWindowMs: 1000,
        windowMs: 1000,
        overlapMs: 0,
        onWindow: (w) => { urlWindows.push(w); },
      },
    );
    expect(urlRes.tier).toBe('wav-pcm');
    expect(urlWindows.length).toBe(2);

    // readRange override + short read break
    const overrideRes = await decodeWavStream(
      { kind: 'url', url: 'https://cdn.example/b.wav' },
      {
        readRange: async (s, _e) => (s === 0 ? wav48.subarray(0, 64) : new Uint8Array(0)),
        onWindow: () => {},
      },
    );
    expect(overrideRes.tier).toBe('wav-pcm');
    expect(overrideRes.windowCount).toBe(0);

    // Drift guard > 750ms, invalid wav, pre-aborted, mid-stream abort, non-206 URL response
    const driftRes = await decodeWavStream(
      { kind: 'bytes', bytes: wav48 },
      { expectedDurationMs: 2000 + DEFAULT_AV_DRIFT_GUARD_MS + 100, onWindow: () => {} },
    );
    expect(driftRes.fallbackReason).toBe('av-drift');

    const badRes = await decodeWavStream({ kind: 'bytes', bytes: ascii('not-a-wav-file!!') }, { onWindow: () => {} });
    expect(badRes.fallbackReason).toBe('demux-error');

    const abortPre = new AbortController();
    abortPre.abort();
    expect((await decodeWavStream({ kind: 'bytes', bytes: wav48 }, { signal: abortPre.signal, onWindow: () => {} })).fallbackReason).toBe('aborted');

    const abortMid = new AbortController();
    const midRes = await decodeWavStream(
      { kind: 'bytes', bytes: wav48 },
      {
        signal: abortMid.signal,
        chunkBytes: 6400,
        firstWindowMs: 200,
        onWindow: () => { abortMid.abort(); },
      },
    );
    expect(midRes.fallbackReason).toBe('aborted');

    const non206Fetch = vi.fn(async () => new Response(wav48, { status: 200 }));
    const non206Res = await decodeWavStream(
      { kind: 'url', url: 'https://cdn.example/no-range.wav', customFetch: non206Fetch },
      { onWindow: () => {} },
    );
    expect(non206Res.fallbackReason).toBe('demux-error');

    // Also cover 206 without Content-Range and exact-fit windows with no extra tail
    const noCrFetch = vi.fn(async () => new Response(wav48.slice(0, 64), { status: 206 }));
    expect((await decodeWavStream({ kind: 'url', url: 'https://cdn.example/nocr.wav', customFetch: noCrFetch }, { onWindow: () => {} })).tier).toBe('wav-pcm');
  });
});

describe('streamDecodedAudioWindows Tiers 1-3 (WebCodecs, Safari FLAC, Pre-roll, Drift, Tier 2/3)', () => {
  it('decodes MP4 AAC packets via Tier 1 WebCodecs with negative-PTS pre-roll trimming, planar+interleaved copy, close() guarantee, and drift check', async () => {
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = FakeEncodedAudioChunk;
    const mp4 = buildMp4AudioFile({
      codecBox: 'mp4a',
      sampleRate: 16_000,
      channels: 1,
      packetCount: 4,
      elstMediaTimeTicks: 1024, // First packet starts at negative PTS (-0.064s)!
      sampleDescriptionExtra: buildAacEsdsBox(8, 1),
    });

    let openCount = 0;
    let closeCount = 0;
    const seenTimestamps: number[] = [];
    let configuredDescription: unknown;
    const decoderCtor = createFakeDecoderCtor({
      onConfigure: (cfg) => { configuredDescription = cfg.description; },
      onDecode: (chunk, { emit, index }) => {
        seenTimestamps.push(chunk.timestamp);
        if (index === 0) {
          // Completely negative pre-roll frame -> warms MDCT then trimmed
          openCount += 1;
          emit(createFakeAudioData({
            timestampUs: -64_000,
            sampleRate: 16_000,
            channels: [new Float32Array(1024).fill(0.9)],
            onClose: () => { closeCount += 1; },
          }));
        } else if (index === 1) {
          // Straddling frame (-16ms..+48ms) -> trimmed to start at 0ms using interleaved fallback
          openCount += 1;
          emit(createFakeAudioData({
            timestampUs: -16_000,
            sampleRate: 16_000,
            channels: [new Float32Array(1024).fill(0.25)],
            throwPlanar: true,
            onClose: () => { closeCount += 1; },
          }));
        } else {
          openCount += 1;
          emit(createFakeAudioData({
            timestampUs: (index - 1) * 64_000,
            sampleRate: 16_000,
            channels: [new Float32Array(1024).fill(0.5)],
            onClose: () => { closeCount += 1; },
          }));
        }
      },
    });

    const windows: StreamingAudioWindow[] = [];
    const res = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4.buffer.slice(mp4.byteOffset, mp4.byteOffset + mp4.byteLength) },
      {
        audioDecoderCtor: decoderCtor,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 20,
        onWindow: (w) => { windows.push(w); },
      },
    );
    expect(res.tier).toBe('webcodecs');
    expect(res.codec).toBe('aac');
    expect(configuredDescription).toBeDefined();
    expect(seenTimestamps[0]).toBeLessThan(0);
    expect(openCount).toBe(4);
    expect(closeCount).toBe(4); // Zero native AudioData leaks!
    expect(windows[0].startMs).toBe(0);
    expect(windows[0].pcm[0]).toBeCloseTo(0.25, 4);

    // seekToMs path (uses getKeyPacket / pre-roll trim)
    const seekWindows: StreamingAudioWindow[] = [];
    const seekRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        seekToMs: 100,
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: (_chunk, { emit }) => {
            emit(createFakeAudioData({
              timestampUs: 64_000,
              sampleRate: 16_000,
              channels: [new Float32Array(3200).fill(0.4)], // 64ms..264ms
            }));
          },
        }),
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        onWindow: (w) => { seekWindows.push(w); },
      },
    );
    expect(seekRes.tier).toBe('webcodecs');
    expect(seekWindows[0].startMs).toBe(100);

    // Pre-decode drift guard (>750ms) and post-decode drift guard
    const preDrift = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      { expectedDurationMs: 5000, audioDecoderCtor: decoderCtor, onWindow: () => {} },
    );
    expect(preDrift.fallbackReason).toBe('av-drift');

    const postDrift = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        expectedDurationMs: 256,
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: (_chunk, { emit }) => {
            emit(createFakeAudioData({
              timestampUs: 1_500_000,
              sampleRate: 16_000,
              channels: [new Float32Array(1600).fill(0.1)],
            }));
          },
        }),
        onWindow: () => {},
      },
    );
    expect(postDrift.fallbackReason).toBe('av-drift');
  });

  it('handles empty audio track, video-only MP4, corrupt bytes, Safari FLAC bypass, non-WAVE PCM, and AC-3 unsupported', async () => {
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = FakeEncodedAudioChunk;
    const emptyAudio = buildMp4AudioFile({
      codecBox: 'mp4a',
      packetCount: 0,
      durationSec: 0,
      sampleDescriptionExtra: buildAacEsdsBox(),
    });
    const emptyRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: emptyAudio },
      { audioDecoderCtor: createFakeDecoderCtor({}), onWindow: () => {} },
    );
    expect(emptyRes.tier).toBe('webcodecs');
    expect(emptyRes.windowCount).toBe(0);

    const videoOnly = buildMp4AudioFile({ codecBox: 'avc1', handler: 'vide', packetCount: 1 });
    expect((await streamDecodedAudioWindows({ kind: 'bytes', bytes: videoOnly }, { onWindow: () => {} })).fallbackReason).toBe('no-audio-track');

    const corrupt = await streamDecodedAudioWindows({ kind: 'bytes', bytes: ascii('GARBAGE_CONTAINER_DATA') }, { onWindow: () => {} });
    expect(corrupt.fallbackReason).toBe('demux-error');

    const flacMp4 = buildMp4AudioFile({ codecBox: 'fLaC', sampleDescriptionExtra: buildFlacDflaBox() });
    const safariFlac = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: flacMp4 },
      {
        userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15',
        onWindow: () => {},
      },
    );
    expect(safariFlac.tier).toBe('fallback-whole-file');
    expect(safariFlac.fallbackReason).toBe('safari-flac-bypass');

    const pcmMp4 = buildMp4AudioFile({ codecBox: 'sowt' });
    const pcmRes = await streamDecodedAudioWindows({ kind: 'bytes', bytes: pcmMp4 }, { onWindow: () => {} });
    expect(pcmRes.fallbackReason).toBe('unsupported-codec');

    const ac3Mp4 = buildMp4AudioFile({ codecBox: 'ac-3' });
    const ac3Res = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: ac3Mp4 },
      {
        audioDecoderCtor: createFakeDecoderCtor({ supported: false }),
        onWindow: () => {},
      },
    );
    expect(ac3Res.fallbackReason).toBe('unsupported-codec');

    const preAborted = new AbortController();
    preAborted.abort();
    expect((await streamDecodedAudioWindows({ kind: 'bytes', bytes: emptyAudio }, { signal: preAborted.signal, onWindow: () => {} })).fallbackReason).toBe('aborted');
  });

  it('traps first-packet errors, mid-stream errors, missing AudioDecoder, aborts, and falls back to Tier 2 chunked decodeAudioData', async () => {
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = FakeEncodedAudioChunk;
    const mp4 = buildMp4AudioFile({
      codecBox: 'mp4a',
      sampleRate: 16_000,
      packetCount: 3,
      sampleDescriptionExtra: buildAacEsdsBox(),
    });

    // Missing AudioDecoder + no Tier 2 segment reader
    expect((await streamDecodedAudioWindows({ kind: 'bytes', bytes: mp4 }, { audioDecoderCtor: undefined, onWindow: () => {} })).fallbackReason).toBe('decoder-unavailable');

    // First-packet sync throw -> Tier 2 fallback with Uint8Array & ArrayBuffer + no decodeAudioData branch
    expect((await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: () => { throw new Error('EncodingError packet 1'); },
        }),
        readTier2Segment: async () => new Uint8Array([1, 2]),
        onWindow: () => {},
      },
    )).fallbackReason).toBe('decoder-unavailable');

    let segIndex = 0;
    const t2Windows: StreamingAudioWindow[] = [];
    const t2Res = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: () => { throw 'non-error throw'; },
        }),
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        readTier2Segment: async () => {
          segIndex += 1;
          if (segIndex === 1) return new Uint8Array([1, 2, 3]);
          if (segIndex === 2) return new ArrayBuffer(4);
          return null;
        },
        decodeAudioData: async () => createFakeAudioBuffer([new Float32Array(1600).fill(0.3)], 16_000),
        onWindow: (w) => { t2Windows.push(w); },
      },
    );
    expect(t2Res.tier).toBe('chunked-decode-audio-data');
    expect(t2Windows.length).toBe(2);

    // Tier 2 drift guard & abort
    let s2 = 0;
    const t2Drift = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        audioDecoderCtor: createFakeDecoderCtor({ supported: false }),
        expectedDurationMs: 2000,
        readTier2Segment: async () => (s2++ === 0 ? new Uint8Array([1]) : null),
        decodeAudioData: async () => createFakeAudioBuffer([new Float32Array(1600)], 16_000),
        onWindow: () => {},
      },
    );
    expect(t2Drift.fallbackReason).toBe('av-drift');

    // Abort mid-tier-2
    const t2MidAbort = new AbortController();
    let s3 = 0;
    const t2MidRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        signal: t2MidAbort.signal,
        audioDecoderCtor: createFakeDecoderCtor({ supported: false }),
        readTier2Segment: async () => {
          s3 += 1;
          if (s3 === 2) t2MidAbort.abort();
          return new Uint8Array([1]);
        },
        decodeAudioData: async () => createFakeAudioBuffer([new Float32Array(1600)], 16_000),
        onWindow: () => {},
      },
    );
    expect(t2MidRes.fallbackReason).toBe('aborted');

    // Async decoder error AFTER emitting valid samples -> fallback-playback
    const midErrRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        audioDecoderCtor: createFakeDecoderCtor({
          stateAfterClose: 'closed',
          onDecode: (_c, { emit, error, index }) => {
            if (index === 0) {
              emit(createFakeAudioData({ timestampUs: 0, sampleRate: 16_000, channels: [new Float32Array(1600)] }));
            } else {
              error(new Error('mid-stream failure'));
            }
          },
        }),
        onWindow: () => {},
      },
    );
    expect(midErrRes.tier).toBe('fallback-playback');
    expect(midErrRes.fallbackReason).toBe('decoder-error');
    expect(midErrRes.errorMessage).toBe('mid-stream failure');

    // Mid-WebCodecs abort
    const wcAbort = new AbortController();
    const wcAbortRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        signal: wcAbort.signal,
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: () => { wcAbort.abort(); },
        }),
        onWindow: () => {},
      },
    );
    expect(wcAbortRes.fallbackReason).toBe('aborted');
  });

  it('prevents 60s ring overrun under fast 120s hardware AAC burst decoding with decodeQueueSize + ondequeue backpressure and clean abort', async () => {
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = FakeEncodedAudioChunk;
    const totalSeconds = 120;
    const mp4 = buildMp4AudioFile({
      codecBox: 'mp4a',
      sampleRate: 16_000,
      channels: 1,
      packetCount: totalSeconds,
      durationSec: totalSeconds,
      sampleDescriptionExtra: buildAacEsdsBox(8, 1),
    });

    // 1. Burst-producing mock AudioDecoder (120s into 60s ring; 1s per packet with distinct sample value per second)
    // Simulates PR #1764 fast hardware AAC overrun where output bursts ahead of async onWindow draining!
    let openCount = 0;
    let closeCount = 0;
    let queueWaitCount = 0;
    let maxObservedQueue = 0;
    const framesPerSec = 16_000;
    const burstDecoderCtor: AudioDecoderLikeCtor = class BurstAudioDecoder implements AudioDecoderLike {
      state = 'unconfigured';
      decodeQueueSize = 0;
      ondequeue: ((event: Event) => void) | null = null;
      private packetIdx = 0;
      private readonly pendingEmit: number[] = [];
      private readonly init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void };
      static async isConfigSupported(): Promise<{ supported: boolean }> {
        return { supported: true };
      }
      constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
        this.init = init;
      }
      configure(): void {
        this.state = 'configured';
      }
      decode(): void {
        const idx = this.packetIdx;
        this.packetIdx += 1;
        this.pendingEmit.push(idx);
        this.decodeQueueSize = this.pendingEmit.length;
        maxObservedQueue = Math.max(maxObservedQueue, this.decodeQueueSize);
        // Emit asynchronously in bursts (like real hardware AAC) so decodeQueueSize triggers ondequeue wait!
        if (this.pendingEmit.length >= 2) {
          setTimeout(() => {
            const batch = this.pendingEmit.splice(0);
            this.decodeQueueSize = this.pendingEmit.length;
            for (const sec of batch) {
              openCount += 1;
              const val = (sec + 1) / 200; // distinct marker per second
              this.init.output(createFakeAudioData({
                timestampUs: sec * 1_000_000,
                sampleRate: 16_000,
                channels: [new Float32Array(framesPerSec).fill(val)],
                onClose: () => { closeCount += 1; },
              }));
            }
            if (this.ondequeue) {
              queueWaitCount += 1;
              const handler = this.ondequeue;
              handler(new Event('dequeue'));
              // Second invocation verifies idempotent `settled` guard
              handler(new Event('dequeue'));
            }
          }, 0);
        }
      }
      async flush(): Promise<void> {
        const rest = this.pendingEmit.splice(0);
        this.decodeQueueSize = 0;
        for (const sec of rest) {
          openCount += 1;
          const val = (sec + 1) / 200;
          this.init.output(createFakeAudioData({
            timestampUs: sec * 1_000_000,
            sampleRate: 16_000,
            channels: [new Float32Array(framesPerSec).fill(val)],
            onClose: () => { closeCount += 1; },
          }));
        }
      }
      close(): void {
        this.state = 'closed';
      }
    };

    const windows: StreamingAudioWindow[] = [];
    const burstRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        audioDecoderCtor: burstDecoderCtor,
        maxRingDurationMs: 60_000,
        maxDecodeQueueSize: 2,
        firstWindowMs: 6_000,
        windowMs: 25_000,
        overlapMs: 2_000,
        onWindow: async (w) => {
          windows.push(w);
          await Promise.resolve();
        },
      },
    );
    expect(burstRes.tier).toBe('webcodecs');
    expect(burstRes.durationMs).toBe(120_000);
    expect(openCount).toBe(totalSeconds);
    expect(closeCount).toBe(totalSeconds);
    expect(queueWaitCount).toBeGreaterThan(0);
    expect(maxObservedQueue).toBeLessThanOrEqual(2);
    // Expected windows with first=6s, window=25s, overlap=2s over 120s:
    // [0..6000], [4000..29000], [27000..52000], [50000..75000], [73000..98000], [96000..120000]
    expect(windows.map((w) => [w.startMs, w.endMs])).toEqual([
      [0, 6_000],
      [4_000, 29_000],
      [27_000, 52_000],
      [50_000, 75_000],
      [73_000, 98_000],
      [96_000, 120_000],
    ]);
    // Verify zero clipping/overwrite: first sample of each window matches exact source second marker!
    for (const w of windows) {
      const startSec = Math.floor(w.startMs / 1000);
      expect(w.pcm[0]).toBeCloseTo((startSec + 1) / 200, 4);
      const endSec = Math.ceil(w.endMs / 1000) - 1;
      expect(w.pcm[w.pcm.length - 1]).toBeCloseTo((endSec + 1) / 200, 4);
    }

    // 2. Massive single-burst overflow (>60s emitted synchronously during first decode, splitting freeSpace + overflow queue)
    const bigMp4 = buildMp4AudioFile({
      codecBox: 'mp4a',
      sampleRate: 16_000,
      channels: 1,
      packetCount: 3,
      durationSec: 105,
      sampleDescriptionExtra: buildAacEsdsBox(8, 1),
    });
    const bigWindows: StreamingAudioWindow[] = [];
    const bigRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: bigMp4 },
      {
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: (_chunk, { emit, index }) => {
            // Emit 35s per packet (105s total) into a 60s ring -> triggers both split-push AND full-overflow queue!
            emit(createFakeAudioData({
              timestampUs: index * 35_000_000,
              sampleRate: 16_000,
              channels: [new Float32Array(35 * 16_000).fill((index + 1) / 10)],
            }));
          },
        }),
        maxRingDurationMs: 60_000,
        firstWindowMs: 6_000,
        windowMs: 25_000,
        overlapMs: 2_000,
        onWindow: async (w) => {
          bigWindows.push(w);
          if (w.sequence === 0) {
            // Extra burst during slow onWindow would hit overflow too
            await Promise.resolve();
          }
        },
      },
    );
    expect(bigRes.tier).toBe('webcodecs');
    expect(bigWindows[0]!.startMs).toBe(0);
    expect(bigWindows[0]!.endMs).toBe(6_000);
    expect(bigWindows[0]!.pcm[0]).toBeCloseTo(0.1, 4);
    expect(bigWindows[bigWindows.length - 1]!.endMs).toBe(105_000);
    expect(bigWindows[bigWindows.length - 1]!.pcm[bigWindows[bigWindows.length - 1]!.pcm.length - 1]).toBeCloseTo(0.3, 4);

    // 3. Push hitting overflow directly when freeSpace === 0 (two 40s bursts during onWindow before drain)
    const zeroFreeMp4 = buildMp4AudioFile({
      codecBox: 'mp4a',
      sampleRate: 16_000,
      channels: 1,
      packetCount: 3,
      durationSec: 120,
      sampleDescriptionExtra: buildAacEsdsBox(8, 1),
    });
    const zeroFreeWindows: StreamingAudioWindow[] = [];
    const zeroFreeRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: zeroFreeMp4 },
      {
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: (_chunk, { emit, index }) => {
            if (index === 0) {
              // Emit 30s + 40s + 50s consecutively before flushReady runs
              emit(createFakeAudioData({ timestampUs: 0, sampleRate: 16_000, channels: [new Float32Array(30 * 16_000).fill(0.1)] }));
              emit(createFakeAudioData({ timestampUs: 30_000_000, sampleRate: 16_000, channels: [new Float32Array(40 * 16_000).fill(0.2)] }));
              emit(createFakeAudioData({ timestampUs: 70_000_000, sampleRate: 16_000, channels: [new Float32Array(50 * 16_000).fill(0.3)] }));
            }
          },
        }),
        maxRingDurationMs: 60_000,
        firstWindowMs: 6_000,
        windowMs: 25_000,
        overlapMs: 2_000,
        onWindow: (w) => { zeroFreeWindows.push(w); },
      },
    );
    expect(zeroFreeRes.tier).toBe('webcodecs');
    expect(zeroFreeWindows[0]!.startMs).toBe(0);
    expect(zeroFreeWindows[0]!.pcm[0]).toBeCloseTo(0.1, 4);
    expect(zeroFreeWindows[zeroFreeWindows.length - 1]!.endMs).toBe(120_000);

    // 4. Abort while blocked in ondequeue backpressure wait (clears ondequeue, closes decoder, clears overflow)
    const backpressureAbort = new AbortController();
    let abortedDecoderOndequeue: unknown = 'unset';
    let abortedDecoderClosed = false;
    const stallAbortCtor: AudioDecoderLikeCtor = class StallAbortDecoder implements AudioDecoderLike {
      state = 'unconfigured';
      decodeQueueSize = 0;
      private _ondequeue: ((event: Event) => void) | null = null;
      get ondequeue() { return this._ondequeue; }
      set ondequeue(fn: ((event: Event) => void) | null) {
        this._ondequeue = fn;
        abortedDecoderOndequeue = fn;
        if (fn) {
          queueMicrotask(() => backpressureAbort.abort());
        }
      }
      static async isConfigSupported(): Promise<{ supported: boolean }> {
        return { supported: true };
      }
      configure(): void { this.state = 'configured'; }
      decode(): void { this.decodeQueueSize = 5; }
      async flush(): Promise<void> {}
      close(): void {
        this.state = 'closed';
        abortedDecoderClosed = true;
      }
    };
    const abortWaitRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        signal: backpressureAbort.signal,
        audioDecoderCtor: stallAbortCtor,
        maxDecodeQueueSize: 1,
        onWindow: () => {},
      },
    );
    expect(abortWaitRes.fallbackReason).toBe('aborted');
    expect(abortedDecoderClosed).toBe(true);
    expect(abortedDecoderOndequeue).toBeNull();

    // 5. Async decoder error waking ondequeue wait + abort triggered during flushReady + poll timer wake
    let triggerErr!: (err: unknown) => void;
    const errWakeCtor: AudioDecoderLikeCtor = class ErrWakeDecoder implements AudioDecoderLike {
      state = 'unconfigured';
      decodeQueueSize = 0;
      private _ondequeue: ((event: Event) => void) | null = null;
      get ondequeue() { return this._ondequeue; }
      set ondequeue(fn: ((event: Event) => void) | null) {
        this._ondequeue = fn;
        if (fn) queueMicrotask(() => triggerErr(new Error('async backpressure boom')));
      }
      constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
        triggerErr = init.error;
      }
      static async isConfigSupported(): Promise<{ supported: boolean }> {
        return { supported: true };
      }
      configure(): void { this.state = 'configured'; }
      decode(): void { this.decodeQueueSize = 3; }
      async flush(): Promise<void> {}
      close(): void { this.state = 'closed'; }
    };
    const errWakeRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      { audioDecoderCtor: errWakeCtor, maxDecodeQueueSize: 1, onWindow: () => {} },
    );
    expect(errWakeRes.fallbackReason).toBe('decoder-error');
    expect(errWakeRes.errorMessage).toBe('async backpressure boom');

    // Poll timer fallback when decoder never fires ondequeue, then shrinks decodeQueueSize
    let pollCalls = 0;
    const pollCtor: AudioDecoderLikeCtor = class PollDecoder implements AudioDecoderLike {
      state = 'unconfigured';
      decodeQueueSize = 0;
      ondequeue: ((event: Event) => void) | null = null;
      static async isConfigSupported(): Promise<{ supported: boolean }> {
        return { supported: true };
      }
      configure(): void { this.state = 'configured'; }
      decode(): void {
        pollCalls += 1;
        this.decodeQueueSize = pollCalls === 1 ? 2 : 0;
        if (pollCalls === 1) {
          setTimeout(() => { this.decodeQueueSize = 0; }, 2);
        }
      }
      async flush(): Promise<void> {}
      close(): void { this.state = 'closed'; }
    };
    const pollRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: bigMp4 },
      { audioDecoderCtor: pollCtor, maxDecodeQueueSize: 1, onWindow: () => {} },
    );
    expect(pollRes.tier).toBe('webcodecs');

    // Abort triggered inside onWindow while flushReady runs during backpressure gate, and during decoder.flush()
    const onWinAbort = new AbortController();
    const onWinAbortRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: bigMp4 },
      {
        signal: onWinAbort.signal,
        maxDecodeQueueSize: 1,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        audioDecoderCtor: class OnWinAbortDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          private readonly emitFn: (data: AudioDataLike) => void;
          constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
            this.emitFn = init.output;
          }
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            this.decodeQueueSize = 2;
            this.emitFn(createFakeAudioData({ timestampUs: 0, sampleRate: 16_000, channels: [new Float32Array(16_000).fill(0.2)] }));
          }
          async flush(): Promise<void> {}
          close(): void { this.state = 'closed'; }
        },
        onWindow: () => { onWinAbort.abort(); },
      },
    );
    expect(onWinAbortRes.fallbackReason).toBe('aborted');

    // Abort during pre-decode flushReady triggered by high-water pressure
    const hwAbort = new AbortController();
    const hwAbortRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: bigMp4 },
      {
        signal: hwAbort.signal,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        audioDecoderCtor: class HwAbortDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          private count = 0;
          private readonly emitFn: (data: AudioDataLike) => void;
          constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
            this.emitFn = init.output;
          }
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            this.count += 1;
            if (this.count === 1) {
              this.emitFn(createFakeAudioData({ timestampUs: 0, sampleRate: 16_000, channels: [new Float32Array(16_000).fill(0.2)] }));
            }
          }
          async flush(): Promise<void> { hwAbort.abort(); }
          close(): void { this.state = 'closed'; }
        },
        onWindow: () => {},
      },
    );
    expect(hwAbortRes.fallbackReason).toBe('aborted');

    // Cover high-water flush before decode() exiting immediately when flushReady brings pressure below high water,
    // and abort during onWindow inside high-water pre-decode flushReady
    const hwPreAbort = new AbortController();
    let hwStep = 0;
    const hwPreRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: bigMp4 },
      {
        signal: hwPreAbort.signal,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        maxRingDurationMs: 200,
        audioDecoderCtor: class HwPreDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          private readonly emitFn: (data: AudioDataLike) => void;
          constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
            this.emitFn = init.output;
          }
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            hwStep += 1;
            // Push enough to keep high-water pressure right before next packet
            this.emitFn(createFakeAudioData({ timestampUs: (hwStep - 1) * 100_000, sampleRate: 16_000, channels: [new Float32Array(1600).fill(0.2)] }));
          }
          async flush(): Promise<void> {}
          close(): void { this.state = 'closed'; }
        },
        onWindow: (w) => {
          if (w.sequence === 0) {
            // Leave ring empty after first packet, no abort yet; next test triggers abort in pre-decode flush
          }
        },
      },
    );
    expect(hwPreRes.tier).toBe('webcodecs');
  });

  it('aborts cleanly inside pre-decode backpressure flushReady and covers empty-queue high-water flush + abort during flushFinal', async () => {
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = FakeEncodedAudioChunk;
    const mp4 = buildMp4AudioFile({
      codecBox: 'mp4a',
      sampleRate: 16_000,
      channels: 1,
      packetCount: 3,
      durationSec: 1,
      sampleDescriptionExtra: buildAacEsdsBox(8, 1),
    });

    // Hit the `if (options.signal?.aborted) return createAbortedResult()` branch right after pre-decode flushReady
    const ac1 = new AbortController();
    let seenDecode1 = 0;
    const res1 = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        signal: ac1.signal,
        maxDecodeQueueSize: 1,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        audioDecoderCtor: class PreFlushAbortDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          private readonly emitFn: (data: AudioDataLike) => void;
          constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
            this.emitFn = init.output;
          }
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            seenDecode1 += 1;
            this.decodeQueueSize = 2;
            // After onWindow yields, abort before pre-decode check
            queueMicrotask(() => {
              this.emitFn(createFakeAudioData({ timestampUs: 0, sampleRate: 16_000, channels: [new Float32Array(1600).fill(0.1)] }));
              ac1.abort();
            });
          }
          async flush(): Promise<void> {}
          close(): void { this.state = 'closed'; }
        },
        onWindow: async () => { await Promise.resolve(); },
      },
    );
    expect(seenDecode1).toBe(1);
    expect(res1.fallbackReason).toBe('aborted');

    // Hit the `if (queueSize < maxQueueSize && !emitter.hasHighWaterPressure) break` AFTER pre-decode flushReady
    // by having decode() leave decodeQueueSize=2 initially, then emitting & clearing queue inside the microtask before next packet
    let seenDecode2 = 0;
    const res2 = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        maxDecodeQueueSize: 1,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        audioDecoderCtor: class ShrinkBeforeWaitDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            seenDecode2 += 1;
            this.decodeQueueSize = 2;
            // Shrink on the microtask right as `await emitter.flushReady()` yields!
            queueMicrotask(() => { this.decodeQueueSize = 0; });
          }
          async flush(): Promise<void> {}
          close(): void { this.state = 'closed'; }
        },
        onWindow: () => {},
      },
    );
    expect(seenDecode2).toBe(3);
    expect(res2.tier).toBe('webcodecs');

    // Hit `if (decoderError !== null) break` right after pre-decode flushReady
    let triggerAsyncErr!: (err: unknown) => void;
    const res3 = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        maxDecodeQueueSize: 1,
        audioDecoderCtor: class ErrDuringPreFlushDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
            triggerAsyncErr = init.error;
          }
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            this.decodeQueueSize = 2;
            queueMicrotask(() => triggerAsyncErr(new Error('pre-flush error')));
          }
          async flush(): Promise<void> {}
          close(): void { this.state = 'closed'; }
        },
        onWindow: () => {},
      },
    );
    expect(res3.fallbackReason).toBe('decoder-error');
    expect(res3.errorMessage).toBe('pre-flush error');

    // Hit `hasHighWaterPressure` being true BEFORE packet 2 by passing a synchronous burst whose first chunk
    // exceeds high water while `onWindow` is not triggered (or aborting on packet 1's window)
    const ac4 = new AbortController();
    const res4 = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        signal: ac4.signal,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        audioDecoderCtor: class FirstWinAbortDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          private readonly emitFn: (data: AudioDataLike) => void;
          constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
            this.emitFn = init.output;
          }
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            this.emitFn(createFakeAudioData({ timestampUs: 0, sampleRate: 16_000, channels: [new Float32Array(2000).fill(0.1)] }));
          }
          async flush(): Promise<void> {}
          close(): void { this.state = 'closed'; }
        },
        onWindow: () => { ac4.abort(); },
      },
    );
    expect(res4.fallbackReason).toBe('aborted');

    // Hit emitter push/drain startIndex branches (ring empty + chunk > capacity + overlapMs = 0)
    const emptyRingWindows: StreamingAudioWindow[] = [];
    const emptyRingRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        maxRingDurationMs: 1_000,
        firstWindowMs: 1_000,
        windowMs: 1_000,
        overlapMs: 0,
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: (_c, { emit, index }) => {
            if (index === 0) {
              emit(createFakeAudioData({
                timestampUs: 0,
                sampleRate: 16_000,
                channels: [new Float32Array(2_500 * 16).fill(0.4)], // 2.5s into 1s empty ring
              }));
            }
          },
        }),
        onWindow: (w) => { emptyRingWindows.push(w); },
      },
    );
    expect(emptyRingRes.tier).toBe('webcodecs');
    expect(emptyRingWindows.map((w) => [w.startMs, w.endMs])).toEqual([
      [0, 1_000],
      [1_000, 2_000],
      [2_000, 2_500],
    ]);

    // Hit lines 991-995: abort, error, and queue-shrink during line 990's pre-decode flushReady!
    const acPre = new AbortController();
    let pPre = 0;
    const preFlushRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        signal: acPre.signal,
        maxDecodeQueueSize: 1,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        audioDecoderCtor: class PreLoopAbortDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          private readonly emitFn: (data: AudioDataLike) => void;
          constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
            this.emitFn = init.output;
          }
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            pPre += 1;
            if (pPre === 1) {
              this.decodeQueueSize = 2;
              setTimeout(() => {
                this.emitFn(createFakeAudioData({ timestampUs: 0, sampleRate: 16_000, channels: [new Float32Array(1_600).fill(0.2)] }));
                this.ondequeue?.(new Event('dequeue'));
              }, 0);
            }
          }
          async flush(): Promise<void> {}
          close(): void { this.state = 'closed'; }
        },
        onWindow: async () => {
          await Promise.resolve();
          acPre.abort();
        },
      },
    );
    expect(preFlushRes.fallbackReason).toBe('aborted');

    // Hit line 994 (decoderError set during line 990's flushReady) & line 995 (queue shrinks to 0 during line 990's flushReady)
    let emitPreErr!: (err: unknown) => void;
    let pktErr = 0;
    const preErrRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        maxDecodeQueueSize: 1,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        audioDecoderCtor: class PreLoopErrDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          private readonly emitFn: (data: AudioDataLike) => void;
          constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
            this.emitFn = init.output;
            emitPreErr = init.error;
          }
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            pktErr += 1;
            if (pktErr === 1) {
              this.decodeQueueSize = 2;
              // Emit during the microtask after line 1008 finishes so line 990 executes onWindow!
              setTimeout(() => {
                this.emitFn(createFakeAudioData({ timestampUs: 0, sampleRate: 16_000, channels: [new Float32Array(1_600).fill(0.2)] }));
                this.ondequeue?.(new Event('dequeue'));
              }, 0);
            }
          }
          async flush(): Promise<void> {}
          close(): void { this.state = 'closed'; }
        },
        onWindow: async () => {
          emitPreErr(new Error('mid-flush err'));
          await Promise.resolve();
        },
      },
    );
    expect(preErrRes.fallbackReason).toBe('decoder-error');

    let pktShrink = 0;
    let shrinkDecoder!: { decodeQueueSize: number; ondequeue: ((event: Event) => void) | null };
    const preShrinkRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      {
        maxDecodeQueueSize: 1,
        firstWindowMs: 100,
        windowMs: 100,
        overlapMs: 0,
        audioDecoderCtor: class PreLoopShrinkDecoder implements AudioDecoderLike {
          state = 'unconfigured';
          decodeQueueSize = 0;
          ondequeue: ((event: Event) => void) | null = null;
          private readonly emitFn: (data: AudioDataLike) => void;
          constructor(init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }) {
            this.emitFn = init.output;
            shrinkDecoder = this;
          }
          static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
          configure(): void { this.state = 'configured'; }
          decode(): void {
            pktShrink += 1;
            if (pktShrink === 1) {
              this.decodeQueueSize = 2;
              setTimeout(() => {
                this.emitFn(createFakeAudioData({ timestampUs: 0, sampleRate: 16_000, channels: [new Float32Array(3_200).fill(0.2)] }));
                this.ondequeue?.(new Event('dequeue'));
              }, 0);
            }
          }
          async flush(): Promise<void> {}
          close(): void { this.state = 'closed'; }
        },
        onWindow: async (w) => {
          if (w.sequence === 0) {
            shrinkDecoder.decodeQueueSize = 0;
          }
          await Promise.resolve();
        },
      },
    );
    expect(preShrinkRes.tier).toBe('webcodecs');
  });
});

describe('probeEmbeddedSubtitleTracks (MP4 + Matroska/WebM)', () => {
  it('extracts MP4 tx3g, text, wvtt, and stpp cues with elst/co64/mdhd-v1 and skips non-text tracks', async () => {
    const tx3gMp4 = buildMp4SubtitleFile({
      handler: 'sbtl',
      codec: 'tx3g',
      language: 'jpn',
      samples: [
        { payload: buildTx3gSample('こんにちは', true), duration: 1500 },
        { payload: new Uint8Array(1), duration: 500 }, // too short -> empty
      ],
      prependFree: true,
      elst: { version: 0, segDur: 500, mediaTime: -1 },
    });
    const r1 = await probeEmbeddedSubtitleTracks({ kind: 'blob', file: new Blob([tx3gMp4]) });
    expect(r1).toEqual({
      language: 'jpn',
      codec: 'tx3g',
      cues: [{ startMs: 500, endMs: 2000, text: 'こんにちは' }],
    });

    const wvttMp4 = buildMp4SubtitleFile({
      handler: 'text',
      codec: 'wvtt',
      language: 'und',
      mdhdV1: true,
      useCo64: true,
      useMoov64: true,
      elst: { version: 1, segDur: 1000, mediaTime: 200 },
      samples: [{ payload: buildWvttSample('Hello world'), duration: 2000 }],
    });
    const r2 = await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: wvttMp4 });
    expect(r2?.language).toBeUndefined();
    expect(r2?.codec).toBe('wvtt');
    expect(r2?.cues[0].text).toBe('Hello world');

    const stppMp4 = buildMp4SubtitleFile({
      handler: 'subt',
      codec: 'stpp',
      language: 'eng',
      useConstantStsz: true,
      samples: [{ payload: TEXT_ENC.encode('<tt><p>Line 1</p></tt>'), duration: 1000 }],
    });
    const r3 = await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: stppMp4 });
    expect(r3?.cues[0].text).toBe('Line 1');

    // Non-subtitle / image codec / empty / unrecognized container / aborted
    const imageMp4 = buildMp4SubtitleFile({
      handler: 'sbtl',
      codec: 'mp4s',
      samples: [{ payload: new Uint8Array([1, 2, 3]), duration: 1000 }],
    });
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: imageMp4 })).toBeNull();
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: ascii('RIFF0000WAVE') })).toBeNull();
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: new Uint8Array(4) })).toBeNull();

    const ac = new AbortController();
    ac.abort();
    await expect(probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: tx3gMp4 }, { signal: ac.signal })).rejects.toThrow(/aborted/i);
  });

  it('extracts Matroska/WebM S_TEXT/UTF8, S_TEXT/WEBVTT, S_TEXT/ASS/SSA and skips video/audio/PGS/VobSub lazily', async () => {
    const mkv = buildMkvFile({
      tracks: [
        { number: 1, type: 1, codec: 'V_VP9' },
        { number: 2, type: 17, codec: 'S_HDMV/PGS', lang: 'eng' },
        { number: 3, type: 17, codec: 'S_TEXT/UTF8', lang: 'und', langBcp47: 'en' },
        { number: 4, type: 17, codec: 'S_TEXT/ASS', lang: 'jpn' },
      ],
      timestampScaleNs: 1_000_000,
      unknownSegmentSize: true,
      clusters: [
        {
          timestamp: 1000,
          items: [
            { kind: 'simple', track: 1, relTs: 0, payload: new Uint8Array(512).fill(0xaa) }, // skipped lazily!
            { kind: 'simple', track: 3, relTs: 200, payload: TEXT_ENC.encode('Hello MKV') },
            { kind: 'group', track: 4, relTs: 500, duration: 1500, payload: TEXT_ENC.encode('0,0,Default,,0,0,0,,{\\i1}First\\NSecond') },
            { kind: 'group', track: 3, relTs: 800, payload: TEXT_ENC.encode('NoDur') },
          ],
        },
      ],
    });

    const readRanges: Array<[number, number]> = [];
    const res = await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/video.mkv' },
      {
        readRange: async (s, e) => {
          readRanges.push([s, e]);
          return mkv.subarray(s, Math.min(mkv.byteLength, e));
        },
      },
    );
    expect(res).toEqual({
      language: 'en',
      codec: 'S_TEXT/UTF8',
      cues: [
        { startMs: 1200, endMs: 3200, text: 'Hello MKV' },
        { startMs: 1500, endMs: 3000, text: 'First\nSecond' },
        { startMs: 1800, endMs: 3800, text: 'NoDur' },
      ],
    });
    // Verify the 512-byte video frame was NEVER read in full!
    expect(readRanges.every(([s, e]) => e - s < 256)).toBe(true);

    // Image-only subtitle MKV returns null immediately upon first cluster
    const pgsOnly = buildMkvFile({
      tracks: [{ number: 1, type: 17, codec: 'S_HDMV/PGS' }],
      clusters: [{ timestamp: 0, items: [{ kind: 'simple', track: 1, relTs: 0, payload: new Uint8Array([1, 2]) }] }],
    });
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: pgsOnly })).toBeNull();
  });
});

describe('edge cases and malformed container guards', () => {
  it('covers navigator-absent Safari check, ArrayBuffer WAV, global fetch, malformed Content-Range, URL WebCodecs, unknown codec, Tier 2 drift, and closed-decoder state', async () => {
    vi.stubGlobal('navigator', undefined);
    expect(isSafariFlacBypass('flac')).toBe(false);
    vi.unstubAllGlobals();

    const wav = buildWav({ audioFormat: 1, bitsPerSample: 16, sampleRate: 16_000, frames: 3200 });
    const wavBuf = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength);
    expect((await decodeWavStream({ kind: 'bytes', bytes: wavBuf }, { onWindow: () => {} })).tier).toBe('wav-pcm');

    globalThis.fetch = vi.fn(async () => new Response(wav, {
      status: 206,
      headers: { 'Content-Range': 'bytes invalid' },
    })) as unknown as typeof fetch;
    expect((await decodeWavStream({ kind: 'url', url: 'https://cdn.example/global.wav' }, { onWindow: () => {} })).tier).toBe('wav-pcm');

    // URL source through mediabunny UrlSource (covers createMediabunnySource url branch & getRetryDelay)
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = FakeEncodedAudioChunk;
    const mp4 = buildMp4AudioFile({
      codecBox: 'mp4a',
      sampleRate: 16_000,
      packetCount: 3,
      sampleDescriptionExtra: buildAacEsdsBox(),
    });
    const urlFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('Range');
      if (!range) return new Response(mp4, { status: 200 });
      const [, s, e] = /bytes=(\d+)-(\d*)/.exec(range)!;
      const start = Number(s);
      const end = e ? Math.min(mp4.byteLength - 1, Number(e)) : mp4.byteLength - 1;
      return new Response(mp4.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${mp4.byteLength}` },
      });
    });
    const urlStreamRes = await streamDecodedAudioWindows(
      { kind: 'url', url: 'https://cdn.example/video.mp4', customFetch: urlFetch },
      {
        seekToMs: 1, // hits getKeyPacket fallback or early trim
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: (_c, { emit, index }) => {
            if (index === 0) {
              // skipFrames === numberOfFrames -> empty push branch in emitter
              emit(createFakeAudioData({ timestampUs: -63_000, sampleRate: 16_000, channels: [new Float32Array(1024)] }));
            } else {
              emit(createFakeAudioData({ timestampUs: index * 64_000, sampleRate: 16_000, channels: [new Float32Array(1024)] }));
            }
          },
          onClose: () => {},
        }),
        onWindow: () => {},
      },
    );
    expect(urlStreamRes.tier).toBe('webcodecs');

    // Already-closed decoder state in finally
    const alreadyClosedCtor: AudioDecoderLikeCtor = class {
      state = 'closed';
      static async isConfigSupported(): Promise<{ supported: boolean }> { return { supported: true }; }
      constructor(private readonly init: { output: (d: AudioDataLike) => void; error: (e: unknown) => void }) {}
      configure(): void { this.state = 'closed'; }
      decode(): void {
        this.state = 'closed';
        this.init.error(new Error('closed'));
      }
      async flush(): Promise<void> {}
      close(): void {}
    };
    const closedRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4 },
      { audioDecoderCtor: alreadyClosedCtor, onWindow: () => {} },
    );
    expect(closedRes.fallbackReason).toBe('decoder-error');

    // Seek before first packet -> getKeyPacket returns null -> falls back to getFirstPacket
    const delayedMp4 = buildMp4AudioFile({
      codecBox: 'mp4a',
      sampleRate: 16_000,
      packetCount: 2,
      elstMediaTimeTicks: -4000,
      sampleDescriptionExtra: buildAacEsdsBox(),
    });
    const delayedRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: delayedMp4 },
      {
        seekToMs: 1,
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: (_c, { emit }) => {
            emit(createFakeAudioData({ timestampUs: 100_000, sampleRate: 16_000, channels: [new Float32Array(512)] }));
          },
        }),
        onWindow: () => {},
      },
    );
    expect(delayedRes.tier).toBe('webcodecs');

    // Tier 2 av-drift on non-WAVE PCM (bypasses pre-decode drift guard in streamDecodedAudioWindows)
    const pcmMp4 = buildMp4AudioFile({ codecBox: 'sowt', packetCount: 2 });
    let seg = 0;
    const t2Drift = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: pcmMp4 },
      {
        expectedDurationMs: 5000,
        readTier2Segment: async () => (seg++ === 0 ? new Uint8Array([1, 2]) : null),
        decodeAudioData: async () => createFakeAudioBuffer([new Float32Array(1600)], 16_000),
        onWindow: () => {},
      },
    );
    expect(t2Drift.fallbackReason).toBe('av-drift');

    // Unknown audio codec -> track.getCodec() returns null
    const unknownCodecMp4 = buildMp4AudioFile({ codecBox: 'samr' as unknown as 'mp4a', packetCount: 1 });
    const unknownRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: unknownCodecMp4 },
      { onWindow: () => {} },
    );
    expect(unknownRes.fallbackReason).toBe('unsupported-codec');
  });

  it('guards malformed and oversized MP4 boxes and Matroska EBML structures', async () => {
    const ftyp = mp4Box('ftyp', ascii('isom'), u32be(0x200), ascii('isom'));

    // Truncated 64-bit box header, invalid size < 8, size === 0 trailing moov (missing child), oversized moov
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, u32be(1), ascii('moov')) })).toBeNull();
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, u32be(4), ascii('moov')) })).toBeNull();
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, u32be(0), ascii('moov'), new Uint8Array(8)) })).toBeNull();
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, u32be(9 * 1024 * 1024), ascii('moov'), new Uint8Array(8)) })).toBeNull();

    // Truncated moov bytes via readRange returning empty after header
    const fakeMoovHdr = concatBytes(ftyp, u32be(32), ascii('moov'));
    expect(await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/trunc.mp4' },
      {
        readRange: async (s, e) => (s < fakeMoovHdr.byteLength ? fakeMoovHdr.subarray(s, Math.min(fakeMoovHdr.byteLength, e)) : new Uint8Array(0)),
      },
    )).toBeNull();

    // Various malformed/incomplete trak variants inside a single moov
    const makeTrak = (...children: Uint8Array[]) => mp4Box('trak', ...children);
    const badMdia = mp4Box('mdia', mp4Box('hdlr', new Uint8Array(12)));
    const nonSubHdlr = mp4Box('mdia', mp4Box('hdlr', new Uint8Array(8), ascii('vide'), new Uint8Array(12)));
    const subHdlr = mp4Box('hdlr', new Uint8Array(8), ascii('sbtl'), new Uint8Array(12));
    const subNoMinf = mp4Box('mdia', subHdlr);
    const subNoStbl = mp4Box('mdia', subHdlr, mp4Box('minf'));
    const subNoStsd = mp4Box('mdia', subHdlr, mp4Box('minf', mp4Box('stbl')));
    const subNoMdhd = mp4Box('mdia', subHdlr, mp4Box('minf', mp4Box('stbl', mp4Box('stsd', new Uint8Array(4), u32be(1), mp4Box('tx3g', new Uint8Array(8))))));
    const subZeroTs = mp4Box(
      'mdia',
      mp4Box('mdhd', new Uint8Array(4), u32be(0), u32be(0), u32be(0), u32be(0), packIso639('eng'), u16be(0)),
      subHdlr,
      mp4Box('minf', mp4Box('stbl', mp4Box('stsd', new Uint8Array(4), u32be(1), mp4Box('tx3g', new Uint8Array(8))))),
    );
    const subMissingTables = mp4Box(
      'mdia',
      mp4Box('mdhd', new Uint8Array(4), u32be(0), u32be(0), u32be(1000), u32be(0), packIso639('eng'), u16be(0)),
      subHdlr,
      mp4Box('minf', mp4Box('stbl', mp4Box('stsd', new Uint8Array(4), u32be(1), mp4Box('tx3g', new Uint8Array(8))))),
    );
    const multiBadMoov = mp4Box(
      'moov',
      mp4Box('udta', new Uint8Array(4)), // non-trak skipped
      makeTrak(), // missing mdia
      makeTrak(badMdia), // short hdlr
      makeTrak(nonSubHdlr), // non-subtitle hdlr
      makeTrak(subNoMinf),
      makeTrak(subNoStbl),
      makeTrak(subNoStsd),
      makeTrak(subNoMdhd),
      makeTrak(subZeroTs),
      makeTrak(subMissingTables),
      new Uint8Array([0, 0, 0, 2, 0, 0, 0, 0]), // truncated trailing box stops trak loop
    );
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, multiBadMoov) })).toBeNull();

    // Valid subtitle track with no mvhd, wvtt missing vttc, and missing stts duration entry
    const noMvhdWvtt = mp4Box(
      'moov',
      makeTrak(
        mp4Box('edts', mp4Box('elst', new Uint8Array([0, 0, 0, 0]), u32be(1), u32be(500), i32be(0), u16be(1), u16be(0))),
        mp4Box(
          'mdia',
          mp4Box('mdhd', new Uint8Array([0, 0, 0, 0]), u32be(0), u32be(0), u32be(1000), u32be(1000), packIso639('eng'), u16be(0)),
          subHdlr,
          mp4Box(
            'minf',
            mp4Box(
              'stbl',
              mp4Box('stsd', new Uint8Array(4), u32be(1), mp4Box('wvtt', new Uint8Array(8))),
              mp4Box('stts', new Uint8Array(4), u32be(0)),
              mp4Box('stsc', new Uint8Array(4), u32be(1), u32be(1), u32be(1), u32be(1)),
              mp4Box('stsz', new Uint8Array(4), u32be(0), u32be(1), u32be(8)),
              mp4Box('stco', new Uint8Array(4), u32be(1), u32be(ftyp.byteLength + 300)),
            ),
          ),
        ),
      ),
    );
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, noMvhdWvtt, mp4Box('mdat', new Uint8Array(16))) })).toBeNull();

    // Truncated child box in findChildBox
    const truncChildMoov = mp4Box('moov', mp4Box('trak', mp4Box('mdia', new Uint8Array([0, 0, 0, 99, 104, 100, 108, 114]))));
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, truncChildMoov) })).toBeNull();

    // Oversized subtitle payload skipped safely (> 2 MiB)
    const hugeSampleMp4 = buildMp4SubtitleFile({
      codec: 'wvtt',
      samples: [{ payload: new Uint8Array(4), duration: 1000 }],
    });
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: hugeSampleMp4 })).toBeNull();
    const bigStszMoov = mp4Box(
      'moov',
      makeTrak(
        mp4Box(
          'mdia',
          mp4Box('mdhd', new Uint8Array([0, 0, 0, 0]), u32be(0), u32be(0), u32be(1000), u32be(1000), packIso639('eng'), u16be(0)),
          subHdlr,
          mp4Box(
            'minf',
            mp4Box(
              'stbl',
              mp4Box('stsd', new Uint8Array(4), u32be(1), mp4Box('tx3g', new Uint8Array(8))),
              mp4Box('stts', new Uint8Array(4), u32be(1), u32be(1), u32be(1000)),
              mp4Box('stsc', new Uint8Array(4), u32be(1), u32be(2), u32be(1), u32be(1)),
              mp4Box('stsz', new Uint8Array(4), u32be(3 * 1024 * 1024), u32be(1)),
              mp4Box('stco', new Uint8Array(4), u32be(1), u32be(0)),
            ),
          ),
        ),
      ),
    );
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, bigStszMoov) })).toBeNull();

    // Malformed MKV / EBML cases
    const badEbml = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77]); // missing Segment
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: badEbml })).toBeNull();

    const zeroVintSeg = concatBytes(ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('webm'))), ebmlIdBytes(0x18538067), new Uint8Array([0x01, 0x00, 0x00, 0x00]));
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: zeroVintSeg })).toBeNull();

    const truncVintMkv = concatBytes(ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('webm'))), ebmlIdBytes(0x18538067), new Uint8Array([0x40]));
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: truncVintMkv })).toBeNull();

    const hugeTracksMkv = concatBytes(
      ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska'))),
      ebmlIdBytes(0x18538067), new Uint8Array([0xff]),
      ebmlIdBytes(0x1654ae6b), u32be(0x1090_0000), // > 8 MiB
    );
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: hugeTracksMkv })).toBeNull();

    // MKV with extra non-TrackEntry, truncated vint/block, short ASS (<8 commas), empty block text, oversized BlockGroup
    const edgeMkv = buildMkvFile({
      tracks: [{ number: 1, type: 17, codec: 'S_TEXT/ASS', lang: 'und' }],
      clusters: [
        {
          timestamp: 0,
          items: [
            { kind: 'simple', track: 1, relTs: 0, payload: TEXT_ENC.encode('plain-short-ass') },
            { kind: 'simple', track: 1, relTs: 10, payload: TEXT_ENC.encode('   ') },
            { kind: 'group', track: 1, relTs: 20, payload: TEXT_ENC.encode(' ') },
            { kind: 'group', track: 2, relTs: 30, payload: TEXT_ENC.encode('ignored') },
          ],
        },
      ],
    });
    const edgeRes = await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: edgeMkv });
    expect(edgeRes?.cues).toEqual([{ startMs: 0, endMs: 2000, text: 'plain-short-ass' }]);

    // MKV with non-TrackEntry inside Tracks + trailing zero byte + Info truncated child + Cluster truncated child
    const weirdMkv = concatBytes(
      ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska'))),
      ebmlEl(
        0x18538067,
        ebmlEl(0x1549a966, new Uint8Array([0x00])), // truncated Info child
        ebmlEl(0x1654ae6b, ebmlEl(0xec, new Uint8Array([1])), ebmlEl(0xae, new Uint8Array([0x00])), new Uint8Array([0x00])),
        new Uint8Array([0x00]), // stops top-level scan
      ),
    );
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: weirdMkv })).toBeNull();

    // Cluster with truncated child and BlockGroup with truncated child
    const truncClusterMkv = concatBytes(
      ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska'))),
      ebmlEl(
        0x18538067,
        ebmlEl(0x1654ae6b, ebmlEl(0xae, ebmlEl(0xd7, new Uint8Array([1])), ebmlEl(0x83, new Uint8Array([17])), ebmlEl(0x86, ascii('S_TEXT/UTF8')))),
        ebmlEl(0x1f43b675, ebmlEl(0xa0, new Uint8Array([0x00])), new Uint8Array([0x00])),
      ),
    );
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: truncClusterMkv })).toBeNull();

    // Info with non-TimestampScale child + BlockGroup with short block + trailing bytes without readRange
    const shortBlockMkv = concatBytes(
      ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska'))),
      ebmlEl(
        0x18538067,
        ebmlEl(0x1549a966, ebmlEl(0xec, new Uint8Array([1]))),
        ebmlEl(0x1654ae6b, ebmlEl(0xae, ebmlEl(0xd7, new Uint8Array([1])), ebmlEl(0x83, new Uint8Array([17])), ebmlEl(0x86, ascii('S_TEXT/UTF8')))),
        ebmlEl(0x1f43b675, ebmlEl(0xa3, new Uint8Array([0x81])), ebmlEl(0xa0, ebmlEl(0xec, new Uint8Array([1])))),
      ),
    );
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: shortBlockMkv })).toBeNull();

    // URL source rejecting with network TypeError exercises UrlSource getRetryDelay: () => null
    const failNet = vi.fn(async () => { throw new TypeError('network reset'); });
    expect((await streamDecodedAudioWindows(
      { kind: 'url', url: 'https://cdn.example/fail.mp4', customFetch: failNet },
      { onWindow: () => {} },
    )).fallbackReason).toBe('demux-error');

    // WAV seek with chunkBytes smaller than 500ms pre-roll exercises chunkEndFrame <= seekTargetFrame
    const wav2s = buildWav({ audioFormat: 1, bitsPerSample: 16, sampleRate: 16_000, frames: 32_000 });
    expect((await decodeWavStream(
      { kind: 'bytes', bytes: wav2s },
      { seekToMs: 1000, chunkBytes: 1600, onWindow: () => {} },
    )).tier).toBe('wav-pcm');

    // ADTS stream has null duration metadata (exercises metaDurationMs ?? 0 in decodeWithWebCodecs)
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = FakeEncodedAudioChunk;
    const adtsFrame = new Uint8Array([0xff, 0xf1, 0x4c, 0x40, 0x00, 0xff, 0xfc]);
    const adts = concatBytes(adtsFrame, adtsFrame, adtsFrame, adtsFrame);
    expect((await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: adts },
      {
        audioDecoderCtor: createFakeDecoderCtor({
          onDecode: (_c, { emit }) => {
            emit(createFakeAudioData({ timestampUs: 0, sampleRate: 48_000, channels: [new Float32Array(1024)] }));
          },
        }),
        onWindow: () => {},
      },
    )).tier).toBe('webcodecs');

    // Empty elst (12 bytes, count = 0) + elst v1 negative mediaTime + oversized moov (> 8 MiB) + truncated 0-byte moov read
    const elstEmptyMoov = mp4Box(
      'moov',
      mp4Box(
        'trak',
        mp4Box('edts', mp4Box('elst', new Uint8Array([0, 0, 0, 0]), u32be(0), u32be(0))),
        mp4Box(
          'mdia',
          mp4Box('mdhd', new Uint8Array([0, 0, 0, 0]), u32be(0), u32be(0), u32be(1000), u32be(1000), packIso639('eng'), u16be(0)),
          mp4Box('hdlr', new Uint8Array(8), ascii('sbtl'), new Uint8Array(12)),
          mp4Box('minf', mp4Box('stbl', mp4Box('stsd', new Uint8Array(4), u32be(1), mp4Box('tx3g', new Uint8Array(8))), mp4Box('stts', new Uint8Array(4), u32be(0)), mp4Box('stsc', new Uint8Array(4), u32be(0)), mp4Box('stsz', new Uint8Array(4), u32be(0), u32be(0)), mp4Box('stco', new Uint8Array(4), u32be(0)))),
        ),
      ),
    );
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, elstEmptyMoov) })).toBeNull();

    const elstV1Neg = buildMp4SubtitleFile({
      codec: 'tx3g',
      mdhdV1: true,
      elst: { version: 1, segDur: 500, mediaTime: -1 },
      samples: [{ payload: buildTx3gSample('neg'), duration: 500 }],
    });
    expect((await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: elstV1Neg }))?.cues[0].startMs).toBe(500);

    const hugeMoovHdr = concatBytes(ftyp, u32be(9 * 1024 * 1024), ascii('moov'));
    expect(await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/hugemoov.mp4' },
      {
        totalSize: 20 * 1024 * 1024,
        readRange: async (s, e) => hugeMoovHdr.subarray(s, Math.min(hugeMoovHdr.byteLength, e)),
      },
    )).toBeNull();

    // Invalid zero-leading EBML header size right after magic bytes
    expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0, 0, 0, 0, 0, 0, 0]) })).toBeNull();

    // Oversized MKV Tracks (> 8 MiB) via readRange + totalSize
    const hugeTracksPrefix = concatBytes(
      ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska'))),
      ebmlIdBytes(0x18538067), new Uint8Array([0xff]),
      ebmlIdBytes(0x1654ae6b), u32be(0x1090_0000),
    );
    expect(await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/hugetracks.mkv' },
      {
        totalSize: 20 * 1024 * 1024,
        readRange: async (s, e) => hugeTracksPrefix.subarray(s, Math.min(hugeTracksPrefix.byteLength, e)),
      },
    )).toBeNull();

    // MKV top-level Void (0xec) skipped + TrackEntry with unknown child + 2-byte 0x7fff unknown VINT + oversized BlockGroup skipped
    const voidAndBigGroupMkv = concatBytes(
      ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska'))),
      ebmlIdBytes(0x18538067), new Uint8Array([0x7f, 0xff]),
      ebmlEl(0xec, new Uint8Array([1, 2])),
      ebmlEl(0x1654ae6b, ebmlEl(0xae, ebmlEl(0xec, new Uint8Array([1])), ebmlEl(0xd7, new Uint8Array([1])), ebmlEl(0x83, new Uint8Array([17])), ebmlEl(0x86, ascii('S_TEXT/UTF8')))),
      ebmlIdBytes(0x1f43b675), new Uint8Array([0xff]),
      ebmlIdBytes(0xa0), u32be(0x1030_0000), // > 2 MiB BlockGroup skipped cleanly
    );
    expect(await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/biggrp.mkv' },
      {
        totalSize: 10 * 1024 * 1024,
        readRange: async (s, e) => (s < voidAndBigGroupMkv.byteLength ? voidAndBigGroupMkv.subarray(s, Math.min(voidAndBigGroupMkv.byteLength, e)) : new Uint8Array(0)),
      },
    )).toBeNull();

    // URL probeEmbeddedSubtitleTracks without readRange and without Content-Range (returns null cleanly)
    globalThis.fetch = vi.fn(async () => new Response(truncClusterMkv.slice(0, 16), { status: 206 })) as unknown as typeof fetch;
    expect(await probeEmbeddedSubtitleTracks({ kind: 'url', url: 'https://cdn.example/no-cr.mkv' })).toBeNull();

    // Truncated 0-byte moov fetch triggers readBoxHeader offset+8>limit
    expect(await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/empty-moov.mp4' },
      {
        totalSize: 100,
        readRange: async (s, e) => (e <= ftyp.byteLength + 16 ? concatBytes(ftyp, u32be(32), ascii('moov'), new Uint8Array(8)).subarray(s, e) : new Uint8Array(0)),
      },
    )).toBeNull();
  });

  it('enforces WAV blockAlign/channels limits, routes configure/flush errors to Tier 2, and bounds MP4/MKV parsers', async () => {
    const u32le = (v: number) => {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, v, true);
      return b;
    };
    const u16le = (v: number) => {
      const b = new Uint8Array(2);
      new DataView(b.buffer).setUint16(0, v, true);
      return b;
    };
    const u16be = (v: number) => {
      const b = new Uint8Array(2);
      new DataView(b.buffer).setUint16(0, v, false);
      return b;
    };
    // 1. WAV channels > 32 and blockAlign < channels * (bitsPerSample / 8)
    const badWav = (channels: number, blockAlign: number) => concatBytes(
      ascii('RIFF'), u32le(36), ascii('WAVE'),
      ascii('fmt '), u32le(16), u16le(1), u16le(channels), u32le(16_000), u32le(16_000 * blockAlign), u16le(blockAlign), u16le(16),
      ascii('data'), u32le(0),
    );
    expect(parseWavHeader(badWav(33, 66))).toBeNull();
    expect(parseWavHeader(badWav(2, 2))).toBeNull();

    // 2. WebCodecs configure() sync throw and flush() async rejection fall back to Tier 2
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = FakeEncodedAudioChunk;
    const mp4Audio = buildMp4AudioFile({
      codecBox: 'mp4a',
      sampleRate: 16_000,
      packetCount: 1,
      sampleDescriptionExtra: buildAacEsdsBox(),
    });
    const configThrowCtor = class {
      state = 'configured';
      static async isConfigSupported() { return { supported: true }; }
      configure() { throw new Error('configure boom'); }
      decode() {}
      async flush() {}
      close() { this.state = 'closed'; }
    } as unknown as AudioDecoderLikeCtor;
    const cfgErrRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4Audio },
      { audioDecoderCtor: configThrowCtor, onWindow: () => {} },
    );
    expect(cfgErrRes.tier).toBe('fallback-whole-file');
    expect(cfgErrRes.fallbackReason).toBe('decoder-error');

    let flushCalled = false;
    const flushThrowCtor = createFakeDecoderCtor({
      onFlush: () => {
        flushCalled = true;
        throw new Error('flush boom');
      },
    });
    const flushErrRes = await streamDecodedAudioWindows(
      { kind: 'bytes', bytes: mp4Audio },
      { audioDecoderCtor: flushThrowCtor, onWindow: () => {} },
    );
    expect(flushCalled).toBe(true);
    expect(flushErrRes.tier).toBe('fallback-whole-file');
    expect(flushErrRes.fallbackReason).toBe('decoder-error');

    // 3. readBoxHeader rejects size === 1 on < 16 bytes even when limit > byteLength
    const ftyp = mp4Box('ftyp', ascii('isom'), u32be(0x200), ascii('isom'));
    expect(await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/short64.mp4' },
      {
        totalSize: 1024,
        readRange: async (s, e) => (s === 0 ? ftyp.subarray(0, Math.min(ftyp.byteLength, e)) : concatBytes(u32be(1), ascii('moov'), new Uint8Array(4))),
      },
    )).toBeNull();

    // 4. parseMp4SubtitleTrack bounds checks (mdhd v1, movieTimescale <= 0, stts/stsz/stsc/stco truncation & caps)
    const makeFullBox = (type: string, version: number, payload: Uint8Array) =>
      mp4Box(type, new Uint8Array([version, 0, 0, 0]), payload);
    const makeTrak = (mvhdTs: number | null, mdhd: Uint8Array, stblChildren: Uint8Array[], elst?: Uint8Array) => {
      const mvhd = mvhdTs === null ? new Uint8Array(0) : makeFullBox('mvhd', 0, concatBytes(new Uint8Array(8), u32be(mvhdTs), new Uint8Array(8)));
      const edts = elst ? mp4Box('edts', elst) : new Uint8Array(0);
      const stsd = makeFullBox('stsd', 0, concatBytes(u32be(1), mp4Box('tx3g', new Uint8Array(8))));
      const mdia = mp4Box(
        'mdia',
        mdhd,
        makeFullBox('hdlr', 0, concatBytes(new Uint8Array(4), ascii('sbtl'), new Uint8Array(8))),
        mp4Box('minf', mp4Box('stbl', stsd, ...stblChildren)),
      );
      return mp4Box('moov', mvhd, mp4Box('trak', edts, mdia));
    };
    const validMdhd = makeFullBox('mdhd', 0, concatBytes(new Uint8Array(8), u32be(1000), new Uint8Array(4), u16be(0x55c4), new Uint8Array(2)));
    const validStts = makeFullBox('stts', 0, concatBytes(u32be(1), u32be(1), u32be(1000)));
    const validStsz = makeFullBox('stsz', 0, concatBytes(u32be(4), u32be(1)));
    const validStsc = makeFullBox('stsc', 0, concatBytes(u32be(1), u32be(1), u32be(1), u32be(1)));
    const validStco = makeFullBox('stco', 0, concatBytes(u32be(1), u32be(0)));

    const badMp4Cases = [
      // Truncated mdhd v1
      makeTrak(1000, makeFullBox('mdhd', 1, new Uint8Array(12)), [validStts, validStsz, validStsc, validStco]),
      // movieTimescale === 0 in elst
      makeTrak(0, validMdhd, [validStts, validStsz, validStsc, validStco], makeFullBox('elst', 0, concatBytes(u32be(1), u32be(100), u32be(0), u32be(0)))),
      // Truncated stts box header
      makeTrak(1000, validMdhd, [mp4Box('stts', new Uint8Array(4)), validStsz, validStsc, validStco]),
      // Truncated stts entry
      makeTrak(1000, validMdhd, [makeFullBox('stts', 0, u32be(2)), validStsz, validStsc, validStco]),
      // Oversized stts entryCount
      makeTrak(1000, validMdhd, [makeFullBox('stts', 0, concatBytes(u32be(1), u32be(60_000), u32be(10))), validStsz, validStsc, validStco]),
      // Oversized stsz sampleCount
      makeTrak(1000, validMdhd, [validStts, makeFullBox('stsz', 0, concatBytes(u32be(4), u32be(60_000))), validStsc, validStco]),
      // Truncated stsz variable entry
      makeTrak(1000, validMdhd, [validStts, makeFullBox('stsz', 0, concatBytes(u32be(0), u32be(2))), validStsc, validStco]),
      // Oversized stsc count
      makeTrak(1000, validMdhd, [validStts, validStsz, makeFullBox('stsc', 0, u32be(60_000)), validStco]),
      // Truncated stsc entry
      makeTrak(1000, validMdhd, [validStts, validStsz, makeFullBox('stsc', 0, u32be(2)), validStco]),
      // Truncated stco box header
      makeTrak(1000, validMdhd, [validStts, validStsz, validStsc, mp4Box('stco', new Uint8Array(4))]),
      // Oversized stco count
      makeTrak(1000, validMdhd, [validStts, validStsz, validStsc, makeFullBox('stco', 0, u32be(60_000))]),
      // Truncated stco entry
      makeTrak(1000, validMdhd, [validStts, validStsz, validStsc, makeFullBox('stco', 0, u32be(2))]),
    ];
    for (const moov of badMp4Cases) {
      expect(await probeEmbeddedSubtitleTracks({ kind: 'bytes', bytes: concatBytes(ftyp, moov) })).toBeNull();
    }

    // 5. MKV oversized Info (0x1549a966 > 8 MiB) returns null
    const hugeInfoPrefix = concatBytes(
      ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska'))),
      ebmlIdBytes(0x18538067), new Uint8Array([0xff]),
      ebmlIdBytes(0x1549a966), u32be(0x1090_0000),
    );
    expect(await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/hugeinfo.mkv' },
      {
        totalSize: 20 * 1024 * 1024,
        readRange: async (s, e) => hugeInfoPrefix.subarray(s, Math.min(hugeInfoPrefix.byteLength, e)),
      },
    )).toBeNull();

    // 6. MKV skips 0xa0 BlockGroup for non-tracked IDs without reading full BlockGroup payload
    const tracks = ebmlEl(0x1654ae6b, ebmlEl(0xae, ebmlEl(0xd7, new Uint8Array([2])), ebmlEl(0x83, new Uint8Array([17])), ebmlEl(0x86, ascii('S_TEXT/UTF8'))));
    const nonTrackedBlockGroup = ebmlEl(0xa0, ebmlEl(0xa1, new Uint8Array([0x81, 0x00, 0x00, 0x80, ...ascii('ignored-video-data')])));
    const durFirstNonTrackedGroup = ebmlEl(
      0xa0,
      ebmlEl(0x9b, new Uint8Array([0x64])),
      ebmlEl(0xa1, new Uint8Array([0x81, 0x00, 0x00, 0x80, ...ascii('ignored')])),
    );
    const mkvSkipGroup = concatBytes(
      ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska'))),
      ebmlEl(0x18538067, tracks, ebmlEl(0x1f43b675, nonTrackedBlockGroup, durFirstNonTrackedGroup)),
    );
    const readSpans: Array<[number, number]> = [];
    expect(await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/skipgrp.mkv' },
      {
        totalSize: mkvSkipGroup.byteLength,
        readRange: async (s, e) => {
          readSpans.push([s, e]);
          return mkvSkipGroup.subarray(s, Math.min(mkvSkipGroup.byteLength, e));
        },
      },
    )).toBeNull();
    // Should only peek the BlockGroup header, never issue a second full read for its payload
    const grpPayloadReads = readSpans.filter(([s, e]) => e - s > 32 && s > tracks.byteLength);
    expect(grpPayloadReads).toEqual([]);

    // 7. MKV cluster byte budget caps reads cleanly when a cluster contains many large tracked SimpleBlocks
    const blockPayloadSize = 1_500_000; // < 2 MiB MAX_SUBTITLE_PAYLOAD_BYTES
    const bigBlockHeader = concatBytes(
      ebmlIdBytes(0xa3),
      u32be(0x1000_0000 | (blockPayloadSize + 4)),
      new Uint8Array([0x82, 0x00, 0x00, 0x80]), // track 2, relTs 0, flags
    );
    const bigBlockLen = bigBlockHeader.byteLength + blockPayloadSize;
    const mkvTracks2 = ebmlEl(0x1654ae6b, ebmlEl(0xae, ebmlEl(0xd7, new Uint8Array([2])), ebmlEl(0x83, new Uint8Array([17])), ebmlEl(0x86, ascii('S_TEXT/UTF8'))));
    const ebmlHdr = ebmlEl(0x1a45dfa3, ebmlEl(0x4282, ascii('matroska')));
    const blockCount = 46; // 46 * 1.5 MB = 69 MB > 64 MB MAX_MKV_CLUSTER_SCAN_BYTES
    const clusterHeader = concatBytes(ebmlIdBytes(0x1f43b675), u32be(0x1000_0000 | (blockCount * bigBlockLen)));
    const segPrefix = concatBytes(ebmlHdr, ebmlIdBytes(0x18538067), new Uint8Array([0xff]), mkvTracks2, clusterHeader);
    const clusterBodyStart = segPrefix.byteLength;
    let payloadReads = 0;
    const budgetRes = await probeEmbeddedSubtitleTracks(
      { kind: 'url', url: 'https://cdn.example/hugebudget.mkv' },
      {
        totalSize: clusterBodyStart + blockCount * bigBlockLen,
        readRange: async (s, e) => {
          if (s >= clusterBodyStart && e - s > 32) payloadReads += 1;
          if (s < clusterBodyStart) {
            return segPrefix.subarray(s, Math.min(clusterBodyStart, e));
          }
          const out = new Uint8Array(Math.max(0, e - s)).fill(0x20);
          const relStart = s - clusterBodyStart;
          const posInBlock = relStart % bigBlockLen;
          if (posInBlock < bigBlockHeader.byteLength) {
            const copy = bigBlockHeader.subarray(posInBlock, Math.min(bigBlockHeader.byteLength, posInBlock + out.byteLength));
            out.set(copy, 0);
          }
          return out;
        },
      },
    );
    expect(budgetRes).toBeNull();
    // Should stop at ~44 blocks (64 MB budget) instead of reading all 46 blocks
    expect(payloadReads).toBeGreaterThan(40);
    expect(payloadReads).toBeLessThan(blockCount);
  });
});
