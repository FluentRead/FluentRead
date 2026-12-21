import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('@huggingface/transformers', () => ({
    env: {version: '3.8.1', backends: {onnx: {wasm: {}}}},
    InterruptableStoppingCriteria: class { interrupted = false; interrupt(): void { this.interrupted = true; } },
    Tensor: class { constructor(public readonly type: string, public readonly data: Float32Array | BigInt64Array, public readonly dims: number[]) {} dispose(): void {} },
    pipeline: vi.fn(),
}));
import {createOffscreenMessageListener} from '@/src/app/offscreen/messageRouter';
import {
    clearOffscreenTtsAudioHandles,
    createSelectionTtsPlayer,
    isOffscreenTtsAudioHandle,
    OFFSCREEN_TTS_AUDIO_HANDLE_PREFIX,
    OFFSCREEN_TTS_HANDLE_MAX_BYTES,
    OFFSCREEN_TTS_HANDLE_MAX_ENTRIES,
    OFFSCREEN_TTS_HANDLE_MIN_BYTES,
    OFFSCREEN_TTS_HANDLE_TTL_MS,
    registerOffscreenTtsAudioHandle,
    resolveOffscreenTtsAudioHandle,
    type SelectionAudioPort,
} from '@/src/app/offscreen/ttsPlayback';
import {
    createLocalTtsOffscreenAdapter,
    getOffscreenTtsAudioHandle,
} from '@/src/features/local-tts/background/offscreenAdapter';
import {validateAndEncodeWav} from '@/src/features/local-tts/offscreen/tts.worker';
import {
    createSelectionTtsBackgroundHandlers,
    SELECTION_TTS_MESSAGE_TYPE,
    type SelectionTtsContext,
} from '@/src/features/selection-translation/background/ttsHandler';
import {createBackgroundMessageRouter, type BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {createSelectionTtsOffscreenAdapter} from '@/src/features/selection-translation/background/offscreenAdapter';
import type {OffscreenClient} from '@/src/platform/offscreen/client';
import {
    forceSingleThreadInference,
    localCooperativePacerOptions,
    localHighThroughputWasmThreads,
} from '@/src/shared/onnx/resources';
import {
    generateDocumentArchive,
    spliceDocumentArchive,
    spliceDocumentArchiveBlob,
} from '@/src/features/document-translation/services/archive';
import {analyzeDocxInlineParagraph} from '@/src/features/document-translation/core/docxInline';
import {parseDocx, renderDocx} from '@/src/features/document-translation/services/docxBinary';
import {parseEpub, renderEpub} from '@/src/features/document-translation/services/epubBinary';
import {filterClippedFormTextAtoms} from '@/src/features/document-translation/services/pdfParse';
import {tokenizePdfContentStream} from '@/src/features/document-translation/core/pdfContentStrip';
import {createImageTextSegmentationInput, createImageTextSegmentationInputAsync} from '@/src/features/image-translation/services/imageTextSegmentation';
import {createMangaInferenceClient, type MangaInferenceResponse} from '@/src/features/image-translation/services/mangaInferenceClient';
import {parseDictionaryFiles} from '@/src/features/selection-translation/dictionary/imports';
import {invalidateLocalDictionaryCache, lookupDictionaryRecipe} from '@/src/features/selection-translation/dictionary/service';
import {DictionaryRepository} from '@/src/platform/storage/dictionaryRepository';
import {EMPTY_DICTIONARY_FIELDS, type DictionaryRecipe} from '@/src/core/config/dictionaryWorkspace';
import {VideoAiStreamingResampler} from '@/src/features/video-subtitle/content/video-ai/audioWindow';
import {createExpressionIndex, type ReencounterEntry} from '@/src/features/vocabulary/domain/reencounter';
import {scanReadingExpressionsWork} from '@/src/features/vocabulary/content/readingText';
import {installReencounterScanner} from '@/src/features/vocabulary/content/scanner';

afterEach(() => {
    clearOffscreenTtsAudioHandles();
    invalidateLocalDictionaryCache();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('Wave 0+1 Heavy Compute: Local TTS Zero-Copy Handle & Fast WAV Writer', () => {
    it('registers, resolves, LRU-evicts, TTL-expires, and bounds Offscreen audio handles', () => {
        expect(isOffscreenTtsAudioHandle('not-a-handle')).toBe(false);
        expect(isOffscreenTtsAudioHandle(OFFSCREEN_TTS_AUDIO_HANDLE_PREFIX)).toBe(false);
        expect(resolveOffscreenTtsAudioHandle('invalid')).toBeNull();
        expect(resolveOffscreenTtsAudioHandle(`${OFFSCREEN_TTS_AUDIO_HANDLE_PREFIX}missing`)).toBeNull();

        // Below min or above max returns null.
        expect(registerOffscreenTtsAudioHandle(new Uint8Array(OFFSCREEN_TTS_HANDLE_MIN_BYTES - 1))).toBeNull();
        expect(registerOffscreenTtsAudioHandle(new Uint8Array(OFFSCREEN_TTS_HANDLE_MAX_BYTES + 1))).toBeNull();

        const t0 = 10_000;
        const buf = new ArrayBuffer(OFFSCREEN_TTS_HANDLE_MIN_BYTES);
        new Uint8Array(buf).fill(7);
        const h1 = registerOffscreenTtsAudioHandle(buf, undefined, t0)!;
        expect(isOffscreenTtsAudioHandle(h1)).toBe(true);
        const resolved = resolveOffscreenTtsAudioHandle(h1, t0 + 100);
        expect(resolved?.bytes.byteLength).toBe(OFFSCREEN_TTS_HANDLE_MIN_BYTES);
        expect(resolved?.contentType).toBeUndefined();

        // TTL expiry removes handle on resolve and during prune.
        expect(resolveOffscreenTtsAudioHandle(h1, t0 + OFFSCREEN_TTS_HANDLE_TTL_MS)).toBeNull();
        const h2 = registerOffscreenTtsAudioHandle(new Uint8Array(OFFSCREEN_TTS_HANDLE_MIN_BYTES), 'audio/wav', t0)!;
        const h3 = registerOffscreenTtsAudioHandle(new Uint8Array(OFFSCREEN_TTS_HANDLE_MIN_BYTES), 'audio/wav', t0 + OFFSCREEN_TTS_HANDLE_TTL_MS + 1)!;
        expect(resolveOffscreenTtsAudioHandle(h2, t0 + OFFSCREEN_TTS_HANDLE_TTL_MS + 1)).toBeNull();
        expect(resolveOffscreenTtsAudioHandle(h3, t0 + OFFSCREEN_TTS_HANDLE_TTL_MS + 2)?.contentType).toBe('audio/wav');

        // Entry count eviction (max 8 entries) and byte budget eviction (max 16 MiB).
        clearOffscreenTtsAudioHandles();
        const handles: string[] = [];
        for (let i = 0; i < OFFSCREEN_TTS_HANDLE_MAX_ENTRIES + 2; i++) {
            handles.push(registerOffscreenTtsAudioHandle(new Uint8Array(OFFSCREEN_TTS_HANDLE_MIN_BYTES), 'audio/wav', t0 + i)!);
        }
        expect(resolveOffscreenTtsAudioHandle(handles[0]!, t0 + 20)).toBeNull();
        expect(resolveOffscreenTtsAudioHandle(handles[1]!, t0 + 20)).toBeNull();
        expect(resolveOffscreenTtsAudioHandle(handles[2]!, t0 + 20)).not.toBeNull();

        clearOffscreenTtsAudioHandles();
        const big1 = registerOffscreenTtsAudioHandle(new Uint8Array(10 * 1024 * 1024), 'audio/wav', t0)!;
        const big2 = registerOffscreenTtsAudioHandle(new Uint8Array(10 * 1024 * 1024), 'audio/wav', t0 + 1)!;
        expect(resolveOffscreenTtsAudioHandle(big1, t0 + 2)).toBeNull();
        expect(resolveOffscreenTtsAudioHandle(big2, t0 + 2)).not.toBeNull();
    });

    it('plays large local TTS audio end-to-end via zero-copy handle and falls back to READ_LOCAL_TTS_HANDLE for page playback', async () => {
        const rawWav = new Uint8Array(OFFSCREEN_TTS_HANDLE_MIN_BYTES + 256);
        for (let i = 0; i < rawWav.length; i++) rawWav[i] = i & 0xff;
        const decodeBase64 = vi.fn(() => { throw new Error('should not decode base64 on handle path'); });
        const createdBlobs: Array<{bytes: Uint8Array; contentType: string}> = [];
        const player = createSelectionTtsPlayer({
            createAudio: () => ({
                currentTime: 0, duration: 2, preload: '', src: '', onended: null, onerror: null,
                play: vi.fn(async () => undefined), pause: vi.fn(), load: vi.fn(), removeAttribute: vi.fn(),
            } as SelectionAudioPort),
            decodeBase64,
            createObjectUrl: (bytes, contentType) => { createdBlobs.push({bytes, contentType}); return 'blob:zero-copy'; },
            revokeObjectUrl: vi.fn(),
            notify: vi.fn(),
        });
        const offscreen = createOffscreenMessageListener({
            ttsPlayer: player,
            translate: vi.fn(),
            fetchImage: vi.fn(),
            translateImage: vi.fn(),
            translateArea: vi.fn(),
            downloadOcrLanguages: vi.fn(),
            localTts: {
                synthesize: vi.fn(async () => ({audio: rawWav.buffer, contentType: 'audio/wav' as const, voice: 'zf_001', backend: 'wasm' as const})),
                prepare: vi.fn(async () => ({warm: false})),
                status: vi.fn(async () => ({models: []})),
                removeModel: vi.fn(async () => undefined),
            },
        });
        const messages: Record<string, unknown>[] = [];
        const send = vi.fn(async (msg: Record<string, unknown>) => {
            messages.push(msg);
            return new Promise((resolve) => {
                expect(offscreen({...msg, target: 'offscreen'}, {}, resolve)).toBe(true);
            });
        });
        const client = {send, sendIfPresent: send} as unknown as OffscreenClient;
        const localAdapter = createLocalTtsOffscreenAdapter(client);
        const playbackAdapter = createSelectionTtsOffscreenAdapter(client);
        const router = createBackgroundMessageRouter<SelectionTtsContext>(
            createSelectionTtsBackgroundHandlers({
                getPreferredVoices: () => ['zf_001'],
                synthesize: (_t, _l, _v, signal) => localAdapter.synthesize('你好世界', 'zh-CN', 'zf_001', signal),
                playWithOffscreen: playbackAdapter.play,
                stopWithOffscreen: playbackAdapter.stop,
                seekWithOffscreen: playbackAdapter.seek,
                sendTabMessage: vi.fn(async () => undefined),
            }) as Array<BackgroundMessageHandler<SelectionTtsContext>>,
        );

        // 1) Offscreen playback: zero base64 encode/decode across IPC.
        const offscreenRes = await router.dispatch(
            {type: SELECTION_TTS_MESSAGE_TYPE, text: '你好世界', language: 'zh-CN', clientRequestId: 'zc-1'},
            {sender: {tab: {id: 1}}},
        );
        expect(offscreenRes).toEqual({handled: true, response: {success: true, transport: 'offscreen', voice: 'zf_001'}});
        expect(decodeBase64).not.toHaveBeenCalled();
        const playMsg = messages.find(m => m.type === 'PLAY_SELECTION_TTS')!;
        expect(isOffscreenTtsAudioHandle(String(playMsg.audioBase64))).toBe(true);
        expect(createdBlobs[0]?.bytes).toEqual(rawWav);

        // 2) Page fallback (no tab): lazily materializes Base64 via READ_LOCAL_TTS_HANDLE.
        const pageRes = await router.dispatch(
            {type: SELECTION_TTS_MESSAGE_TYPE, text: '你好世界', language: 'zh-CN', clientRequestId: 'zc-2'},
            {},
        );
        expect(pageRes.handled).toBe(true);
        const payload = (pageRes as {handled: true; response: {transport: string; audioBase64: string}}).response;
        expect(payload.transport).toBe('page');
        expect(Buffer.from(payload.audioBase64, 'base64')).toEqual(Buffer.from(rawWav));

        // 3) READ_LOCAL_TTS_HANDLE validation & evicted-handle error paths.
        const invalidHandleRes = await send({type: 'READ_LOCAL_TTS_HANDLE', handleId: ''});
        expect(invalidHandleRes).toMatchObject({success: false});
        const missingHandleRes = await send({type: 'READ_LOCAL_TTS_HANDLE', handleId: `${OFFSCREEN_TTS_AUDIO_HANDLE_PREFIX}gone`});
        expect(missingHandleRes).toEqual({success: false, error: 'Offscreen 音频句柄已失效'});

        // 4) Handle without contentType in READ_LOCAL_TTS_HANDLE & evicted handle in player.play / adapter.readBase64.
        const noCtHandle = registerOffscreenTtsAudioHandle(rawWav)!;
        const noCtRead = await send({type: 'READ_LOCAL_TTS_HANDLE', handleId: noCtHandle});
        expect(noCtRead).toMatchObject({success: true});
        expect(noCtRead).not.toHaveProperty('contentType');

        // 5) Handle without request.contentType uses registered contentType; evicted handle errors in player.play & adapter.readBase64.
        const synth = await localAdapter.synthesize('你好', 'zh-CN', 'zf_001');
        const ref = getOffscreenTtsAudioHandle(synth.audio)!;
        await player.play({audioBase64: ref.handle, tabId: 1, clientRequestId: 'default-ct'});
        clearOffscreenTtsAudioHandles();
        await expect(player.play({audioBase64: ref.handle, tabId: 1, clientRequestId: 'evicted'})).rejects.toThrow('Offscreen 音频句柄已失效');
        await expect(ref.readBase64()).rejects.toThrow('Offscreen 音频句柄已失效');

        // 6) Non-object / empty-error response from READ_LOCAL_TTS_HANDLE uses default message.
        const badClient = {
            send: vi.fn()
                .mockResolvedValueOnce({success: true, audioBase64: `${OFFSCREEN_TTS_AUDIO_HANDLE_PREFIX}x`, voice: 'zf_001'})
                .mockResolvedValueOnce(null),
        } as unknown as OffscreenClient;
        const badSynth = await createLocalTtsOffscreenAdapter(badClient).synthesize('hi', 'en-US', 'zf_001', undefined, 1.2);
        await expect(getOffscreenTtsAudioHandle(badSynth.audio)!.readBase64()).rejects.toThrow('Offscreen 音频句柄读取失败');
        const failClient = {send: vi.fn(async () => ({success: false, error: ''}))} as unknown as OffscreenClient;
        const failAdapter = createLocalTtsOffscreenAdapter(failClient);
        await expect(failAdapter.prepare()).rejects.toThrow('本地 TTS 模型下载失败');
        await expect(failAdapter.status()).rejects.toThrow('无法读取本地 TTS 模型状态');
        await expect(failAdapter.remove()).rejects.toThrow('本地 TTS 模型清除失败');
        player.dispose();
    });

    it('produces byte-identical WAV output between little-endian Int16Array fast path and DataView fallback', () => {
        const samples = new Float32Array([-1.5, -1, -0.5, 0, 0.25, 1, 1.5]);
        const fast = new Uint8Array(validateAndEncodeWav([samples], 24000, true));
        const fallback = new Uint8Array(validateAndEncodeWav([samples], 24000, false));
        expect(fast).toEqual(fallback);
        expect(() => validateAndEncodeWav([new Float32Array([0, NaN])], 24000, true)).toThrow('无效音频');
        expect(() => validateAndEncodeWav([new Float32Array([0, NaN])], 24000, false)).toThrow('无效音频');
        expect(() => validateAndEncodeWav([new Float32Array([0, 0])], 24000, false)).toThrow('静音音频');
    });
});

describe('Wave 0+1 Heavy Compute: Local AI Threading & Cooperative Pacer Helpers', () => {
    it('selects WebGPU skipRest, multicore cooperative yield, and high-throughput WASM threads safely', async () => {
        expect(localCooperativePacerOptions(true, 2)).toEqual({skipRest: true});
        expect(localCooperativePacerOptions(false, 8)).toEqual({maxRestMs: 16});
        expect(localCooperativePacerOptions(false, 4)).toEqual({});
        expect(localCooperativePacerOptions(false, Number.NaN)).toEqual({});
        vi.stubGlobal('navigator', {hardwareConcurrency: 8, deviceMemory: 8});
        expect(localCooperativePacerOptions(false)).toEqual({maxRestMs: 16});
        vi.stubGlobal('navigator', undefined);
        expect(localCooperativePacerOptions(false)).toEqual({});
        vi.stubGlobal('crossOriginIsolated', true);
        vi.stubGlobal('SharedArrayBuffer', class {});
        expect(localHighThroughputWasmThreads()).toBe(1);
        vi.stubGlobal('navigator', {hardwareConcurrency: 8, deviceMemory: 8});

        vi.stubGlobal('crossOriginIsolated', false);
        expect(localHighThroughputWasmThreads(16, 16)).toBe(1);
        vi.stubGlobal('crossOriginIsolated', true);
        vi.stubGlobal('SharedArrayBuffer', class {});
        expect(localHighThroughputWasmThreads(16, 16)).toBe(6);
        expect(localHighThroughputWasmThreads(8, 8)).toBe(4);
        expect(localHighThroughputWasmThreads(4, 8)).toBe(2);
        expect(localHighThroughputWasmThreads(8, 4)).toBe(1);
        expect(localHighThroughputWasmThreads(2, 16)).toBe(1);
        expect(localHighThroughputWasmThreads(Number.NaN, 16)).toBe(1);
        expect(localHighThroughputWasmThreads()).toBe(4);

        vi.resetModules();
        const fresh = await import('@/src/shared/onnx/resources');
        fresh.forceSingleThreadInference();
        expect(fresh.localHighThroughputWasmThreads(16, 16)).toBe(1);
        void forceSingleThreadInference;
    });
});

describe('Wave 0+1 Heavy Compute: Raw ZIP Central-Directory Splicer & DOCX/EPUB Fast Paths', () => {
    it('splices unchanged STORE & DEFLATE entries zero-copy, enforces EPUB mimetype first, and produces Blob directly', async () => {
        const zip = new JSZip();
        const media = new Uint8Array(8192);
        let seed = 0x12345678;
        for (let i = 0; i < media.length; i++) {
            seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
            media[i] = seed & 0xff;
        }
        zip.file('media/img.png', media, {compression: 'STORE'});
        zip.file('styles.xml', '<style>keep</style>'.repeat(50), {compression: 'DEFLATE'});
        zip.file('doc.xml', '<p>old</p>', {compression: 'DEFLATE'});
        zip.file('mimetype', 'application/epub+zip', {compression: 'STORE'});
        // Add extra entries to trigger progress reporting modulus (index & 7) === 7.
        for (let i = 0; i < 8; i++) zip.file(`extra/${i}.txt`, `payload-${i}`, {compression: 'DEFLATE'});
        const source = await generateDocumentArchive(zip, {compression: 'DEFLATE'});

        const progress: number[] = [];
        const replacements = new Map([
            ['doc.xml', {data: '<p>new translated</p>', compression: 'DEFLATE' as const}],
            ['mimetype', {data: 'application/epub+zip', compression: 'STORE' as const}],
            ['added.txt', {data: new Uint8Array([65, 66, 67]), compression: 'STORE' as const}],
        ]);
        const spliced = spliceDocumentArchive(source, replacements, {
            firstEntryName: 'mimetype',
            compressionLevel: 3,
        }, {onProgress: p => progress.push(p)})!;
        expect(spliced).not.toBeNull();
        expect(progress.at(-1)).toBe(100);
        // Verify mimetype is local record #0 uncompressed.
        const view = new DataView(spliced.buffer, spliced.byteOffset, spliced.byteLength);
        expect(view.getUint16(8, true)).toBe(0);
        expect(new TextDecoder().decode(spliced.subarray(30, 38))).toBe('mimetype');

        const reloaded = await JSZip.loadAsync(spliced);
        expect(await reloaded.file('doc.xml')!.async('string')).toBe('<p>new translated</p>');
        expect(await reloaded.file('added.txt')!.async('string')).toBe('ABC');
        expect(await reloaded.file('media/img.png')!.async('uint8array')).toEqual(media);
        expect(await reloaded.file('styles.xml')!.async('string')).toBe('<style>keep</style>'.repeat(50));

        // Blob splicer returns valid Blob without final contiguous copy (both explicit and default mimeType).
        const blob = spliceDocumentArchiveBlob(source, replacements, {mimeType: 'application/epub+zip', firstEntryName: 'mimetype'})!;
        expect(blob).toBeInstanceOf(Blob);
        expect(blob.type).toBe('application/epub+zip');
        expect(new Uint8Array(await blob.arrayBuffer())).toEqual(spliced);
        expect(spliceDocumentArchiveBlob(source, replacements)?.type).toBe('application/zip');
        expect(spliceDocumentArchiveBlob(new Uint8Array(), replacements)).toBeNull();
    });

    it('returns null on malformed/duplicate/encrypted/ZIP64-entry archives and respects abort & safety limits', async () => {
        const zip = new JSZip().file('a.txt', 'hello');
        const source = await generateDocumentArchive(zip, {compression: 'DEFLATE'});
        const controller = new AbortController();
        controller.abort(new Error('aborted early'));
        expect(() => spliceDocumentArchive(source, new Map(), {}, {signal: controller.signal})).toThrow('aborted early');

        // Abort mid-splice via onProgress.
        const multiZip = new JSZip();
        for (let i = 0; i < 16; i++) multiZip.file(`f${i}.txt`, `v${i}`);
        const multiSource = await generateDocumentArchive(multiZip);
        const midController = new AbortController();
        expect(() => spliceDocumentArchive(multiSource, new Map(), {}, {
            signal: midController.signal,
            onProgress: () => midController.abort(new Error('mid-abort')),
        })).toThrow('mid-abort');

        // Encrypted flag -> null fallback.
        const encrypted = source.slice();
        const end = encrypted.length - 22;
        const cdStart = new DataView(encrypted.buffer).getUint32(end + 16, true);
        new DataView(encrypted.buffer).setUint16(cdStart + 8, 0x1, true);
        expect(spliceDocumentArchive(encrypted, new Map())).toBeNull();

        // Bad local header signature -> null fallback.
        const badLh = source.slice();
        new DataView(badLh.buffer).setUint32(0, 0xdeadbeef, true);
        expect(spliceDocumentArchive(badLh, new Map())).toBeNull();

        // Out-of-bounds local compressed data -> null fallback.
        const badComp = source.slice();
        new DataView(badComp.buffer).setUint32(cdStart + 20, source.length + 100, true);
        expect(spliceDocumentArchive(badComp, new Map())).toBeNull();

        // ZIP64 extra field tag (0x0001) and 0xffffffff sentinel -> null fallback.
        const withZip64 = source.slice();
        new DataView(withZip64.buffer).setUint32(cdStart + 24, 0xffffffff, true);
        expect(spliceDocumentArchive(withZip64, new Map())).toBeNull();
        const utf8Zip = await generateDocumentArchive(new JSZip().file('中文.txt', 'v'));
        const utf8Cd = new DataView(utf8Zip.buffer).getUint32(utf8Zip.length - 6, true);
        const utf8Extra = utf8Cd + 46 + new DataView(utf8Zip.buffer).getUint16(utf8Cd + 28, true);
        const withZip64Tag = utf8Zip.slice();
        new DataView(withZip64Tag.buffer).setUint16(utf8Extra, 0x0001, true);
        expect(spliceDocumentArchive(withZip64Tag, new Map())).toBeNull();

        // Empty archive -> null.
        const emptyZip = await generateDocumentArchive(new JSZip());
        expect(spliceDocumentArchive(emptyZip, new Map())).toBeNull();
    });

    it('uses fast single-run DOCX inline path identically to SaxesParser and round-trips DOCX & EPUB via splicer', async () => {
        const plain = '<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>Hello world</w:t></w:r></w:p>';
        expect(analyzeDocxInlineParagraph(plain)).toEqual({
            kind: 'free',
            source: 'Hello world',
            prefix: '<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr>',
            properties: '<w:rPr><w:b/></w:rPr>',
            spans: [],
        });
        // Revision change in rPr falls through to SaxesParser -> preserve.
        const tracked = '<w:p><w:r><w:rPr><w:rPrChange w:id="1"/></w:rPr><w:t>Hello</w:t></w:r></w:p>';
        expect(analyzeDocxInlineParagraph(tracked)).toEqual({kind: 'preserve'});

        // DOCX round-trip through parseDocx -> renderDocx (splicer + inline cache hit).
        const docxZip = new JSZip();
        docxZip.file('[Content_Types].xml', '<Types/>');
        docxZip.file('word/document.xml', `<w:document><w:body>${plain}</w:body></w:document>`);
        const docxBytes = await generateDocumentArchive(docxZip);
        const parsedDocx = await parseDocx('sample.docx', docxBytes);
        const exportedDocx = await renderDocx(parsedDocx, ['你好世界'], 'translated', {});
        const exportedDocxXml = await (await JSZip.loadAsync(exportedDocx)).file('word/document.xml')!.async('string');
        expect(exportedDocxXml).toContain('你好世界');

        // EPUB round-trip through parseEpub -> renderEpub (splicer + cached chapter parse + no-heading skip).
        const epubZip = new JSZip();
        epubZip.file('mimetype', 'application/epub+zip', {compression: 'STORE'});
        epubZip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>');
        epubZip.file('OEBPS/content.opf', '<package version="3.0"><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>');
        epubZip.file('OEBPS/ch1.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Hello epub.</p></body></html>');
        const epubBytes = await generateDocumentArchive(epubZip);
        const parsedEpub = await parseEpub('book.epub', epubBytes);
        const exportedEpub = await renderEpub(parsedEpub, ['你好电子书。'], 'bilingual', {});
        expect(await (await JSZip.loadAsync(exportedEpub)).file('OEBPS/ch1.xhtml')!.async('string')).toContain('你好电子书。');
        // Cloned chapter objects miss WeakMap cache and re-parse cleanly.
        const clonedEpub = {
            ...parsedEpub,
            binary: parsedEpub.binary?.kind === 'epub'
                ? {...parsedEpub.binary, chapters: parsedEpub.binary.chapters.map(c => ({...c}))}
                : parsedEpub.binary,
        };
        expect(await (await JSZip.loadAsync(await renderEpub(clonedEpub, ['再次译文'], 'translated', {}))).file('OEBPS/ch1.xhtml')!.async('string')).toContain('再次译文');

        // Duplicate-entry archive forces spliceDocumentArchive -> null, verifying seamless JSZip fallback in renderDocx & renderEpub.
        const makeDuplicateZip = (raw: Uint8Array): Uint8Array => {
            const copy = raw.slice();
            const enc = new TextEncoder();
            for (let i = 0; i < copy.length - 5; i++) {
                if (new TextDecoder().decode(copy.subarray(i, i + 5)) === 'a.bin' || new TextDecoder().decode(copy.subarray(i, i + 5)) === 'b.bin') {
                    copy.set(enc.encode('d.bin'), i);
                }
            }
            return copy;
        };
        docxZip.file('a.bin', '1').file('b.bin', '2');
        const dupDocxBytes = makeDuplicateZip(await generateDocumentArchive(docxZip));
        const dupDocx = await parseDocx('dup.docx', dupDocxBytes);
        expect(await (await JSZip.loadAsync(await renderDocx(dupDocx, ['回退译文'], 'translated', {}))).file('word/document.xml')!.async('string')).toContain('回退译文');

        epubZip.file('a.bin', '1').file('b.bin', '2');
        const dupEpubBytes = makeDuplicateZip(await generateDocumentArchive(epubZip));
        const dupEpub = await parseEpub('dup.epub', dupEpubBytes);
        expect(await (await JSZip.loadAsync(await renderEpub(dupEpub, ['回退电子书'], 'translated', {}))).file('OEBPS/ch1.xhtml')!.async('string')).toContain('回退电子书');
    });
});

describe('Wave 0+1 Heavy Compute: PDF Form Filter & Content Strip Fast Paths', () => {
    it('hash-buckets clipped form atoms in O(A + C) with exact matching semantics', () => {
        const atoms = [
            {text: 'Hello World', x: 10, y: 10, width: 50, height: 10, fontFamily: 'sans', baseline: 20, fontSize: 10},
            {text: 'Hello World', x: 200, y: 10, width: 50, height: 10, fontFamily: 'sans', baseline: 20, fontSize: 10},
            {text: 'Keep Me', x: 10, y: 40, width: 40, height: 10, fontFamily: 'sans', baseline: 50, fontSize: 10},
            {text: '   ', x: 10, y: 60, width: 5, height: 10, fontFamily: 'sans', baseline: 70, fontSize: 10},
        ];
        const clipped = [
            {text: 'Hello  World', x: 11, y: 21},
            {text: 'HelloWorld', x: 500, y: 500},
        ];
        const remaining = filterClippedFormTextAtoms(atoms, clipped);
        expect(remaining.map(a => `${a.text}@${a.x}`)).toEqual(['Hello World@200', 'Keep Me@10', '   @10']);
    });

    it('preserves exact byte-to-charCode mapping in chunked asciiSlice for long PDF content strings', () => {
        const prefix = new TextEncoder().encode('BT /F1 12 Tf (');
        const rawBytes = new Uint8Array(10_000);
        for (let i = 0; i < rawBytes.length; i++) rawBytes[i] = 0x41 + (i % 26);
        // Include raw 0x80..0x9F bytes (must NOT be windows-1252 remapped!).
        rawBytes[100] = 0x80;
        rawBytes[101] = 0x9f;
        const suffix = new TextEncoder().encode(') Tj ET');
        const stream = new Uint8Array(prefix.length + rawBytes.length + suffix.length);
        stream.set(prefix, 0);
        stream.set(rawBytes, prefix.length);
        stream.set(suffix, prefix.length + rawBytes.length);

        const statements = tokenizePdfContentStream(stream)!;
        const tj = statements.find(s => s.op === 'Tj')!;
        const str = (tj.operands[0] as {kind: 'string'; text: string}).text;
        expect(str.length).toBe(10_000);
        expect(str.charCodeAt(100)).toBe(0x80);
        expect(str.charCodeAt(101)).toBe(0x9f);
    });

    it('renders PDF figure regions asynchronously via renderPdfFigureBlob without blocking main thread', async () => {
        vi.resetModules();
        vi.stubGlobal('window', {addEventListener: vi.fn(), removeEventListener: vi.fn()});
        vi.stubGlobal('document', {
            createElement: () => ({
                width: 0,
                height: 0,
                getContext: () => ({fillStyle: '', fillRect: vi.fn()}),
                toDataURL: () => 'data:image/png;base64,AQID',
                toBlob: (cb: (b: Blob | null) => void) => cb(new Blob([new Uint8Array([1, 2, 3])], {type: 'image/png'})),
            }),
        });
        const fakePage = {
            getViewport: ({scale}: {scale: number}) => ({width: 100 * scale, height: 100 * scale}),
            render: () => ({promise: Promise.resolve(), cancel: vi.fn()}),
            cleanup: vi.fn(),
        };
        vi.doMock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
            GlobalWorkerOptions: {workerSrc: ''},
            getDocument: vi.fn(() => ({
                promise: Promise.resolve({getPage: vi.fn(async () => fakePage)}),
                destroy: vi.fn(async () => undefined),
            })),
        }));
        try {
            const {renderPdfFigureBlob, renderPdfFigureImage} = await import('@/src/features/document-translation/ui/pdfPreview');
            const bytes = new Uint8Array([37, 80, 68, 70]);
            const blobResult = await renderPdfFigureBlob({bytes, pageNumber: 1, rect: {x: 10, y: 10, width: 40, height: 40}});
            expect(blobResult.format).toBe('png');
            expect(blobResult.bytes).toEqual(new Uint8Array([1, 2, 3]));
            const imgResult = await renderPdfFigureImage({bytes, pageNumber: 1, rect: {x: 10, y: 10, width: 40, height: 40}});
            expect(imgResult.image).toBe('data:image/png;base64,AQID');
        } finally {
            vi.doUnmock('pdfjs-dist/legacy/build/pdf.mjs');
        }
    });
});

describe('Wave 0+1 Heavy Compute: Image / Manga Transferables & GPU Resize', () => {
    it('transfers inpaint patch.image buffer zero-copy when CPU backend is locked', async () => {
        const postMessage = vi.fn();
        const worker = {onmessage: null as any, onerror: null as any, postMessage, terminate: vi.fn()};
        const client = createMangaInferenceClient(() => worker as unknown as Worker);
        client.setBackend('cpu');
        const patch = {image: new Float32Array(3 * 64 * 64), mask: new Float32Array(64 * 64), width: 64, height: 64};
        const req = client.request<Float32Array>({type: 'inpaint', patch});
        await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
        expect(postMessage.mock.calls[0]?.[1]).toEqual([patch.image.buffer]);
        const msg = postMessage.mock.calls[0]![0];
        worker.onmessage({data: {requestId: msg.requestId, success: true, result: new Float32Array(3)} as MangaInferenceResponse});
        await expect(req).resolves.toBeInstanceOf(Float32Array);
        client.dispose();
    });

    it('uses createImageBitmap + OffscreenCanvas fast resize path when available and falls back cleanly on error or absence', async () => {
        const pixels = new Uint8ClampedArray(4 * 4 * 4).fill(255);
        // Without createImageBitmap/OffscreenCanvas -> JS fallback matches sync path.
        const fallback = await createImageTextSegmentationInputAsync(pixels, 4, 4);
        expect(fallback).toEqual(createImageTextSegmentationInput(pixels, 4, 4));
        await expect(createImageTextSegmentationInputAsync(new Uint8ClampedArray(3), 4, 4)).rejects.toThrow('原始像素无效');

        // With mocked createImageBitmap + OffscreenCanvas -> uses GPU resize path.
        const close = vi.fn();
        vi.stubGlobal('ImageData', class { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} });
        vi.stubGlobal('createImageBitmap', vi.fn(async () => ({close})));
        vi.stubGlobal('OffscreenCanvas', class {
            constructor(public width: number, public height: number) {}
            getContext() {
                return {
                    fillStyle: '',
                    fillRect: vi.fn(),
                    drawImage: vi.fn(),
                    getImageData: (_x: number, _y: number, w: number, h: number) => ({data: new Uint8ClampedArray(w * h * 4).fill(255)}),
                };
            }
        });
        const gpuRes = await createImageTextSegmentationInputAsync(pixels, 4, 4);
        expect(close).toHaveBeenCalledOnce();
        expect(gpuRes[0]).toBeCloseTo(1, 5);

        // When OffscreenCanvas.getContext returns null or createImageBitmap throws, falls back cleanly.
        vi.stubGlobal('OffscreenCanvas', class {
            constructor(public width: number, public height: number) {}
            getContext() { return null; }
        });
        expect(await createImageTextSegmentationInputAsync(pixels, 4, 4)).toEqual(fallback);
        vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('resize unsupported'); }));
        const recovered = await createImageTextSegmentationInputAsync(pixels, 4, 4);
        expect(recovered).toEqual(fallback);
    });
});

describe('Wave 0+1 Heavy Compute: Dictionary Import/Lookup & Vocabulary Reencounter', () => {
    it('computes UTF-8 byte lengths across 1/2/3/4-byte code points and unpaired surrogates without TextEncoder allocs', async () => {
        const dsl = 'word\n\tASCII café 中文 😀 \ud800x\n';
        const bytes = new TextEncoder().encode(dsl);
        const parsed = await parseDictionaryFiles([{name: 'test.dsl', bytes}]);
        expect(parsed.entries).toHaveLength(1);
        expect(parsed.entries[0]!.word).toBe('word');

        // Unterminated UTF-16 key in MDict v1 triggers Reader.zero(2) error path.
        const headerStr = '<Dictionary GeneratedByEngineVersion="1.2" Encoding="UTF-16" Encrypted="0"/>';
        const headerBytes = new Uint8Array(headerStr.length * 2);
        for (let i = 0; i < headerStr.length; i++) headerBytes[i * 2] = headerStr.charCodeAt(i);
        const keyBlock = new Uint8Array(8 + 4 + 4); // 8-byte method(0) header + 4-byte offset + 4 non-zero UTF-16 bytes
        keyBlock.set([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 65, 0, 66, 0]);
        const keyInfo = new Uint8Array(4 + 1 + 2 + 1 + 2 + 4 + 4); // size=1, firstLen=0(1b)+0, lastLen=0(1b)+0, comp=16, exp=8
        const kiView = new DataView(keyInfo.buffer);
        kiView.setUint32(0, 1, false);
        kiView.setUint8(4, 0);
        kiView.setUint8(5, 0);
        kiView.setUint32(6, keyBlock.length, false);
        kiView.setUint32(10, 8, false);
        const infoSlice = keyInfo.subarray(0, 14);
        const mdx = new Uint8Array(4 + headerBytes.length + 4 + 4 * 4 + infoSlice.length + keyBlock.length);
        const v = new DataView(mdx.buffer);
        let p = 0;
        v.setUint32(p, headerBytes.length, false); p += 4;
        mdx.set(headerBytes, p); p += headerBytes.length;
        p += 4; // adler32
        v.setUint32(p, 1, false); p += 4; // blockCount
        v.setUint32(p, 1, false); p += 4; // count
        v.setUint32(p, infoSlice.length, false); p += 4; // infoSize
        v.setUint32(p, keyBlock.length, false); p += 4; // keyBlocksSize
        mdx.set(infoSlice, p); p += infoSlice.length;
        mdx.set(keyBlock, p);
        await expect(parseDictionaryFiles([{name: 'bad-utf16.mdx', bytes: mdx}])).rejects.toThrow('Unterminated dictionary key');
    });

    it('caches local dictionary lookups with batched resources and invalidates on remove or explicit invalidation', async () => {
        const db = new DictionaryRepository();
        const id = `perf-local-${crypto.randomUUID()}`;
        const recipe: DictionaryRecipe = {
            id: 'r-local', name: 'Local', kind: 'local', url: '',
            fields: EMPTY_DICTIONARY_FIELDS, headers: {}, script: '', localId: id,
        };
        try {
            await db.install(id, {
                name: 'Local', format: 'DSL', css: '',
                entries: Array.from({length: 70}, (_, i) => ({
                    key: `term${i}`, word: `term${i}`, html: `<p>def ${i}</p>`, definition: `def ${i}`, phonetic: '',
                })),
                resources: [],
            });
            // Warm cache + trigger 64-entry LRU eviction + hit path + miss cache path.
            for (let i = 0; i < 66; i++) {
                const card = await lookupDictionaryRecipe(`term${i}`, recipe);
                expect(card?.dictionaryEntry?.definition).toBe(`def ${i}`);
            }
            // Cache hit for recent term65 and miss for absent word.
            expect((await lookupDictionaryRecipe('term65', recipe))?.dictionaryEntry?.definition).toBe('def 65');
            expect(await lookupDictionaryRecipe('absentword', recipe)).toBeNull();
            expect(await lookupDictionaryRecipe('absentword', recipe)).toBeNull();
            invalidateLocalDictionaryCache('unrelated-dict');
            invalidateLocalDictionaryCache(id);
            invalidateLocalDictionaryCache();
        } finally {
            await db.remove(id);
            db.close();
        }
    });

    it('handles direct ShadowRoot text click hit-testing and non-highlighted element zero-reflow skips', async () => {
        vi.useFakeTimers();
        const {document, window} = parseHTML('<html><head></head><body><p id="plain">unrelated text</p><div id="host"></div></body></html>');
        Object.assign(window, {
            innerHeight: 800,
            CSS: {highlights: new Map()},
            Highlight: class extends Set {},
            getComputedStyle: () => ({display: 'block', visibility: 'visible'}),
        });
        window.HTMLElement.prototype.getBoundingClientRect = () => ({top: 100, bottom: 140, left: 0, right: 100, width: 100, height: 40} as DOMRect);
        const getRectsSpy = vi.fn(() => [{left: 0, right: 100, top: 100, bottom: 120, width: 100, height: 20}]);
        document.createRange = (() => {
            const range = {
                startContainer: null as unknown as Text, endContainer: null as unknown as Text, startOffset: 0, endOffset: 0,
                setStart(node: Text, offset: number) { range.startContainer = node; range.startOffset = offset; },
                setEnd(node: Text, offset: number) { range.endContainer = node; range.endOffset = offset; },
                getClientRects: getRectsSpy,
            };
            return range;
        }) as unknown as typeof document.createRange;
        document.getSelection = (() => ({isCollapsed: true})) as unknown as typeof document.getSelection;
        const host = document.getElementById('host')!;
        const shadow = host.attachShadow({mode: 'open'});
        shadow.appendChild(document.createTextNode('art direct and art again'));
        const open = vi.fn();
        const scanner = installReencounterScanner(document as unknown as Document, {changed: vi.fn(), open});
        const entries: ReencounterEntry[] = [{id: 'art', term: 'art', sourceLanguage: 'en', reference: '', savedSentence: '', savedTitle: ''}];
        scanner.setEntries(entries);
        await vi.advanceTimersByTimeAsync(180);
        getRectsSpy.mockClear();

        // Clicking unrelated element triggers ZERO getClientRects calls.
        const ev = new window.Event('click', {bubbles: true, composed: true});
        Object.assign(ev, {button: 0, clientX: 10, clientY: 110});
        document.getElementById('plain')!.dispatchEvent(ev);
        expect(getRectsSpy).not.toHaveBeenCalled();

        // Non-ASCII paragraph falls back cleanly to streaming Unicode matcher in scanReadingExpressionsWork.
        const p = document.getElementById('plain')!;
        p.textContent = '中文 art 测试';
        const work = scanReadingExpressionsWork(document as unknown as Document, entries, createExpressionIndex(entries));
        let step = work.next();
        while (!step.done) step = work.next();
        expect(step.value.occurrences.length).toBeGreaterThanOrEqual(1);
        scanner.dispose();
    });
});

describe('Wave 0+1 Heavy Compute: Video Whisper Language Lock & Resampler Scratch Reuse', () => {
    it('locks language after 2 consecutive >=0.90 detections, rechecks every 10 windows, and resets cleanly', async () => {
        vi.stubGlobal('self', {location: {href: 'chrome-extension://test/worker.js'}, postMessage: vi.fn(), addEventListener: vi.fn(), setTimeout, clearTimeout});
        const {createWhisperAutoLanguageLock} = await import('@/src/features/video-subtitle/offscreen/transcription.worker');
        const lock = createWhisperAutoLanguageLock();
        expect(lock.resolve(undefined)).toBeNull();
        expect(lock.resolve('s1')).toBeNull();
        lock.observe(undefined, 'en', 0.99);
        lock.observe('s1', 'en', 0.85);
        expect(lock.resolve('s1')).toBeNull();
        lock.observe('s1', 'en', 0.95);
        expect(lock.resolve('s1')).toBeNull();
        lock.observe('s1', 'en', 0.96);
        for (let i = 0; i < 9; i++) expect(lock.resolve('s1')).toEqual({language: 'en', confidence: 0.96});
        // 10th window triggers periodic recheck.
        expect(lock.resolve('s1')).toBeNull();
        // Low confidence clears lock.
        lock.observe('s1', 'en', 0.5);
        expect(lock.resolve('s1')).toBeNull();
        // Reset single session vs all sessions.
        lock.observe('s1', 'ja', 0.99);
        lock.observe('s1', 'ja', 0.99);
        expect(lock.resolve('s1')?.language).toBe('ja');
        lock.reset('s1');
        expect(lock.resolve('s1')).toBeNull();
        lock.observe('s2', 'zh', 0.99);
        lock.observe('s2', 'zh', 0.99);
        lock.reset();
        expect(lock.resolve('s2')).toBeNull();
    });

    it('reuses internal scratch buffers across stereo/multichannel resampling chunks without aliasing output', () => {
        const resampler = new VideoAiStreamingResampler();
        const ch1 = Float32Array.from({length: 480}, (_, i) => Math.sin(i * 0.1));
        const ch2 = Float32Array.from({length: 480}, (_, i) => Math.cos(i * 0.1));
        const out1 = resampler.process([ch1, ch2], 48_000, 16_000);
        const snapshot1 = out1.slice();
        // Second call with larger buffer grows scratch cleanly and must not mutate out1.
        const chBig1 = Float32Array.from({length: 960}, (_, i) => Math.sin(i * 0.2));
        const chBig2 = Float32Array.from({length: 960}, (_, i) => Math.cos(i * 0.2));
        const out2 = resampler.process([chBig1, chBig2], 48_000, 16_000);
        // Third call with smaller buffer reuses existing monoScratch & smoothedScratch without reallocation.
        const out3 = resampler.process([ch1, ch2], 48_000, 16_000);
        expect(out1).toEqual(snapshot1);
        expect(out2.length).toBeGreaterThan(0);
        expect(out3.length).toBeGreaterThan(0);
        // Same-rate stereo returns independent buffer (not scratch).
        const sameRate1 = resampler.process([ch1, ch2], 16_000, 16_000);
        const sameRate2 = resampler.process([chBig1, chBig2], 16_000, 16_000);
        expect(sameRate1.length).toBe(480);
        expect(sameRate2.length).toBe(960);
    });

    it('Batch 4: covers assertArchiveSafetyFromBytes, readArchiveEntryTextFromBytes, pako fallback, and Office/EPUB JSZip fallbacks', async () => {
        const {
            assertArchiveSafetyFromBytes,
            readArchiveEntryTextFromBytes,
            spliceDocumentArchiveAsync,
        } = await import('@/src/features/document-translation/services/archive');
        const archiveMod = await import('@/src/features/document-translation/services/archive');
        const {renderPptx, renderXlsx, parsePptx, parseXlsx} = await import('@/src/features/document-translation/services/officeBinary');
        const {renderEpub, parseEpub} = await import('@/src/features/document-translation/services/epubBinary');
        const JSZipMod = (await import('jszip')).default;

        // Malformed / empty archive -> false / null
        const bad = new Uint8Array([1, 2, 3, 4]);
        expect(assertArchiveSafetyFromBytes(bad, 'DOCX')).toBe(false);
        expect(await readArchiveEntryTextFromBytes(bad, 'a.xml')).toBeNull();
        expect(await spliceDocumentArchiveAsync(bad, new Map())).toBeNull();

        // Valid standard archive with STORE and DEFLATE entries
        const zip = new JSZipMod();
        zip.file('plain.txt', 'hello-store', {compression: 'STORE'});
        zip.file('xml/part.xml', '<root>hello-deflate</root>', {compression: 'DEFLATE'});
        const stdBytes = await zip.generateAsync({type: 'uint8array'});
        expect(assertArchiveSafetyFromBytes(stdBytes, 'DOCX')).toBe(true);
        expect(await readArchiveEntryTextFromBytes(stdBytes, 'plain.txt')).toBe('hello-store');
        expect(await readArchiveEntryTextFromBytes(stdBytes, 'xml/part.xml')).toBe('<root>hello-deflate</root>');
        expect(await readArchiveEntryTextFromBytes(stdBytes, 'missing.xml')).toBeNull();

        // DecompressionStream absent -> null fallback
        const origDecomp = globalThis.DecompressionStream;
        const origComp = globalThis.CompressionStream;
        try {
            vi.stubGlobal('DecompressionStream', undefined);
            expect(await readArchiveEntryTextFromBytes(stdBytes, 'xml/part.xml')).toBeNull();
            // CompressionStream absent -> pako deflateRaw fallback in spliceDocumentArchiveAsync
            vi.stubGlobal('CompressionStream', undefined);
            const fallbackBytes = await spliceDocumentArchiveAsync(
                stdBytes,
                new Map([
                    ['xml/part.xml', {data: '<root>pako</root>', compression: 'DEFLATE'}],
                    ['plain.txt', {data: new TextEncoder().encode('s'), compression: 'STORE'}],
                ]),
            );
            expect(fallbackBytes).not.toBeNull();
            const reopened = await JSZipMod.loadAsync(fallbackBytes!);
            expect(await reopened.file('xml/part.xml')!.async('string')).toBe('<root>pako</root>');
            expect(await reopened.file('plain.txt')!.async('string')).toBe('s');
        } finally {
            vi.stubGlobal('DecompressionStream', origDecomp);
            vi.stubGlobal('CompressionStream', origComp);
        }

        // Abort inside spliceDocumentArchiveAsync
        const aborter = new AbortController();
        aborter.abort(new Error('splice-cancelled'));
        await expect(spliceDocumentArchiveAsync(stdBytes, new Map(), {}, {signal: aborter.signal})).rejects.toThrow('splice-cancelled');

        // Safety limits: oversized entry, entry count limit, oversized total, zip-bomb ratio
        const fakeOversized = stdBytes.slice();
        const cdStart = new DataView(fakeOversized.buffer).getUint32(fakeOversized.length - 6, true);
        // Set uncompressedSize of first CD entry above ARCHIVE_TEXT_ENTRY_BYTES_LIMIT (64 MiB + 1)
        new DataView(fakeOversized.buffer).setUint32(cdStart + 24, 65 * 1024 * 1024, true);
        expect(() => assertArchiveSafetyFromBytes(fakeOversized, 'DOCX')).toThrow('单个内容项过大');

        // Corrupt entry count in EOCD > 12_000 -> parse fails or throws entry limit
        const encrypted = stdBytes.slice();
        new DataView(encrypted.buffer).setUint16(cdStart + 8, 0x0801, true);
        expect(assertArchiveSafetyFromBytes(encrypted, 'DOCX')).toBe(false);
        expect(await readArchiveEntryTextFromBytes(encrypted, 'plain.txt')).toBeNull();

        // Bad local header offset -> readArchiveEntryTextFromBytes returns null
        const badLocal = stdBytes.slice();
        new DataView(badLocal.buffer).setUint32(cdStart + 42, badLocal.length, true);
        expect(await readArchiveEntryTextFromBytes(badLocal, 'plain.txt')).toBeNull();

        // Unknown compression method (99) -> readArchiveEntryTextFromBytes returns null
        const badMethod = stdBytes.slice();
        new DataView(badMethod.buffer).setUint16(cdStart + 10, 99, true);
        expect(await readArchiveEntryTextFromBytes(badMethod, 'plain.txt')).toBeNull();

        // Compressed ratio check (> 64 MiB total with tiny compressed archive) using media entries (< 250 MiB each)
        const ratioZip = new JSZipMod();
        ratioZip.file('media/a.bin', new Uint8Array(10));
        const ratioBytes = await ratioZip.generateAsync({type: 'uint8array'});
        const rCd = new DataView(ratioBytes.buffer).getUint32(ratioBytes.length - 6, true);
        new DataView(ratioBytes.buffer).setUint32(rCd + 24, 100 * 1024 * 1024, true);
        expect(() => assertArchiveSafetyFromBytes(ratioBytes, 'DOCX')).toThrow('压缩比异常过高');

        // PPTX & XLSX JSZip fallback branches when assertArchiveSafetyFromBytes returns false
        const pptxZip = new JSZipMod()
            .file('[Content_Types].xml', '<Types/>')
            .file('ppt/presentation.xml', '<p:presentation/>')
            .file('ppt/slides/slide1.xml', '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Hello</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>');
        const pptxDoc = await parsePptx('deck.pptx', await pptxZip.generateAsync({type: 'uint8array'}));
        const xlsxZip = new JSZipMod()
            .file('[Content_Types].xml', '<Types/>')
            .file('xl/workbook.xml', '<workbook><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>')
            .file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>')
            .file('xl/sharedStrings.xml', '<sst count="1" uniqueCount="1"><si><t>Cell Hello</t></si></sst>')
            .file('xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>');
        const xlsxDoc = await parseXlsx('book.xlsx', await xlsxZip.generateAsync({type: 'uint8array'}));
        const bypass = vi.spyOn(archiveMod, 'assertArchiveSafetyFromBytes').mockReturnValue(false);
        try {
            const pptxOut = await renderPptx(pptxDoc, ['幻灯片你好'], 'translated', {});
            expect(await (await JSZipMod.loadAsync(pptxOut)).file('ppt/slides/slide1.xml')!.async('string')).toContain('幻灯片你好');
            const xlsxOut = await renderXlsx(xlsxDoc, ['单元格你好'], 'translated', {});
            expect(await (await JSZipMod.loadAsync(xlsxOut)).file('xl/sharedStrings.xml')!.async('string')).toContain('单元格你好');

            // EPUB fallback with missing opf & nav/ncx
            const epubZip = new JSZipMod()
                .file('mimetype', 'application/epub+zip', {compression: 'STORE'})
                .file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>')
                .file('OPS/book.opf', '<package version="3.0"><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>')
                .file('OPS/nav.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><nav><ol><li><a href="c1.xhtml#h1">One</a></li></ol></nav></body></html>')
                .file('OPS/c1.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1 id="h1">One</h1><p>Body text</p></body></html>');
            const epubDoc = await parseEpub('book.epub', await epubZip.generateAsync({type: 'uint8array'}));
            const epubOut = await renderEpub(epubDoc, ['第一', '正文'], 'translated', {});
            const reopenedEpub = await JSZipMod.loadAsync(epubOut);
            expect(await reopenedEpub.file('OPS/c1.xhtml')!.async('string')).toContain('正文');
        } finally {
            bypass.mockRestore();
        }

        // Entry-count limit (> 12_000) via compact raw central directory
        const makeCdZip = (entries: Array<{name: string; uncompressedSize: number}>): Uint8Array => {
            const enc = new TextEncoder();
            const rawEntries = entries.map(e => ({...e, rawName: enc.encode(e.name)}));
            const cdLen = rawEntries.reduce((n, e) => n + 46 + e.rawName.length, 0);
            const out = new Uint8Array(cdLen + 22);
            const view = new DataView(out.buffer);
            let off = 0;
            for (const e of rawEntries) {
                view.setUint32(off, 0x02014b50, true);
                view.setUint16(off + 8, 0x800, true);
                view.setUint32(off + 24, e.uncompressedSize, true);
                view.setUint16(off + 28, e.rawName.length, true);
                out.set(e.rawName, off + 46);
                off += 46 + e.rawName.length;
            }
            view.setUint32(off, 0x06054b50, true);
            view.setUint16(off + 8, rawEntries.length, true);
            view.setUint16(off + 10, rawEntries.length, true);
            view.setUint32(off + 12, cdLen, true);
            view.setUint32(off + 16, 0, true);
            return out;
        };
        expect(() => assertArchiveSafetyFromBytes(
            makeCdZip(Array.from({length: 12_001}, (_, i) => ({name: `f${i}`, uncompressedSize: 0}))),
            'DOCX',
        )).toThrow('包含过多压缩项');
        expect(() => assertArchiveSafetyFromBytes(
            makeCdZip([
                {name: 'media/1.bin', uncompressedSize: 220 * 1024 * 1024},
                {name: 'media/2.bin', uncompressedSize: 220 * 1024 * 1024},
                {name: 'media/3.bin', uncompressedSize: 220 * 1024 * 1024},
            ]),
            'DOCX',
        )).toThrow('解压后内容过大');

        // Streaming zip-bomb ratio rejection inside readArchiveEntryTextFromBytes (>16 MiB inflated, >100x ratio)
        const bombZip = new JSZipMod();
        bombZip.file('bomb.xml', new Uint8Array(17 * 1024 * 1024), {compression: 'DEFLATE', compressionOptions: {level: 1}});
        const bombBytes = await bombZip.generateAsync({type: 'uint8array'});
        await expect(readArchiveEntryTextFromBytes(bombBytes, 'bomb.xml')).rejects.toThrow('压缩项实际解压内容过大');

        // Truncated compressedSize -> readArchiveEntryTextFromBytes returns null
        const truncatedEntry = stdBytes.slice();
        new DataView(truncatedEntry.buffer).setUint32(cdStart + 20, truncatedEntry.length, true);
        expect(await readArchiveEntryTextFromBytes(truncatedEntry, 'plain.txt')).toBeNull();

        // Mid-splice abort inside spliceDocumentArchiveAsync Promise.all map (covers line 554 on second entry)
        const midAbort = new AbortController();
        const midMap = new Map([
            ['xml/part.xml', {data: '<root>abort-1</root>', compression: 'DEFLATE' as const}],
            ['xml/part2.xml', {data: '<root>abort-2</root>', compression: 'DEFLATE' as const}],
        ]);
        const origBlob = globalThis.Blob;
        class AbortingBlob extends origBlob {
            constructor(parts?: BlobPart[], opts?: BlobPropertyBag) {
                super(parts, opts);
                if (!midAbort.signal.aborted) midAbort.abort(new Error('mid-async-abort'));
            }
        }
        vi.stubGlobal('Blob', AbortingBlob);
        try {
            await expect(spliceDocumentArchiveAsync(stdBytes, midMap, {}, {signal: midAbort.signal})).rejects.toThrow('mid-async-abort');
        } finally {
            vi.stubGlobal('Blob', origBlob);
        }

        // STORE entry exceeding ARCHIVE_TEXT_ENTRY_BYTES_LIMIT (64 MiB + 1)
        const hugeLen = 64 * 1024 * 1024 + 1;
        const hugeName = new TextEncoder().encode('huge.txt');
        const hugeArchive = new Uint8Array(30 + hugeName.length + hugeLen + 46 + hugeName.length + 22);
        const hv = new DataView(hugeArchive.buffer);
        hv.setUint32(0, 0x04034b50, true);
        hv.setUint16(6, 0x800, true);
        hv.setUint32(18, hugeLen, true);
        hv.setUint32(22, hugeLen, true);
        hv.setUint16(26, hugeName.length, true);
        hugeArchive.set(hugeName, 30);
        const hCdOff = 30 + hugeName.length + hugeLen;
        hv.setUint32(hCdOff, 0x02014b50, true);
        hv.setUint16(hCdOff + 8, 0x800, true);
        hv.setUint32(hCdOff + 20, hugeLen, true);
        hv.setUint32(hCdOff + 24, hugeLen, true);
        hv.setUint16(hCdOff + 28, hugeName.length, true);
        hugeArchive.set(hugeName, hCdOff + 46);
        const hEocd = hCdOff + 46 + hugeName.length;
        hv.setUint32(hEocd, 0x06054b50, true);
        hv.setUint16(hEocd + 8, 1, true);
        hv.setUint16(hEocd + 10, 1, true);
        hv.setUint32(hEocd + 12, 46 + hugeName.length, true);
        hv.setUint32(hEocd + 16, hCdOff, true);
        await expect(readArchiveEntryTextFromBytes(hugeArchive, 'huge.txt')).rejects.toThrow('压缩项实际解压内容过大');

        // Rejecting reader.cancel inside finally handlers (covers archive.ts:289,358)
        const readerProto = Object.getPrototypeOf(new ReadableStream<Uint8Array>().getReader()) as {cancel: () => Promise<void>};
        const cancelSpy = vi.spyOn(readerProto, 'cancel').mockRejectedValue(new Error('cancel rejected'));
        try {
            expect(await readArchiveEntryTextFromBytes(stdBytes, 'xml/part.xml')).toBe('<root>hello-deflate</root>');
            const res = await spliceDocumentArchiveAsync(
                stdBytes,
                new Map([['xml/part.xml', {data: '<root>cancel-safe</root>', compression: 'DEFLATE'}]]),
            );
            expect(res).not.toBeNull();
        } finally {
            cancelSpy.mockRestore();
        }

        // renderPptx/renderXlsx/renderDocx/renderEpub JSZip fallback when canSplice is true but spliceDocumentArchiveAsync returns null
        const {renderDocx, parseDocx} = await import('@/src/features/document-translation/services/docxBinary');
        const docxZip = new JSZipMod()
            .file('[Content_Types].xml', '<Types/>')
            .file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Docx Hello</w:t></w:r></w:p></w:body></w:document>');
        const docxDoc = await parseDocx('sample.docx', await docxZip.generateAsync({type: 'uint8array'}));
        const epubBytesForFallback = await new JSZipMod()
            .file('mimetype', 'application/epub+zip', {compression: 'STORE'})
            .file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>')
            .file('OPS/book.opf', '<package version="3.0"><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>')
            .file('OPS/c1.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Body text</p></body></html>')
            .generateAsync({type: 'uint8array'});
        const epubDocForFallback = await parseEpub('sample.epub', epubBytesForFallback);
        const nullSplice = vi.spyOn(archiveMod, 'spliceDocumentArchiveAsync').mockResolvedValue(null);
        try {
            const pptxOut2 = await renderPptx(pptxDoc, ['回退幻灯片'], 'translated', {});
            expect(await (await JSZipMod.loadAsync(pptxOut2)).file('ppt/slides/slide1.xml')!.async('string')).toContain('回退幻灯片');
            const xlsxOut2 = await renderXlsx(xlsxDoc, ['回退单元格'], 'translated', {});
            expect(await (await JSZipMod.loadAsync(xlsxOut2)).file('xl/sharedStrings.xml')!.async('string')).toContain('回退单元格');
            const docxOut2 = await renderDocx(docxDoc, ['回退正文'], 'translated', {});
            expect(await (await JSZipMod.loadAsync(docxOut2)).file('word/document.xml')!.async('string')).toContain('回退正文');
            const epubOut2 = await renderEpub(epubDocForFallback, ['回退章节'], 'translated', {});
            expect(await (await JSZipMod.loadAsync(epubOut2)).file('OPS/c1.xhtml')!.async('string')).toContain('回退章节');
        } finally {
            nullSplice.mockRestore();
        }

        // epubBinary.ts:58,186 — renderEpub JSZip fallback when container.xml is absent
        const noContainerBytes = await new JSZipMod()
            .file('mimetype', 'application/epub+zip', {compression: 'STORE'})
            .file('OPS/c1.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Body text</p></body></html>')
            .generateAsync({type: 'uint8array'});
        const bypassNoContainer = vi.spyOn(archiveMod, 'assertArchiveSafetyFromBytes').mockReturnValue(false);
        try {
            const noContainerOut = await renderEpub(
                {...epubDocForFallback, binary: {kind: 'epub', bytes: noContainerBytes, chapters: epubDocForFallback.binary!.kind === 'epub' ? epubDocForFallback.binary!.chapters : []}},
                ['无容器译文'],
                'translated',
                {},
            );
            expect(await (await JSZipMod.loadAsync(noContainerOut)).file('OPS/c1.xhtml')!.async('string')).toContain('无容器译文');
        } finally {
            bypassNoContainer.mockRestore();
        }

        // epubBinary.ts:63,103 — parseEpub when container.xml references a missing OPF entry
        const missingOpfBytes = await new JSZipMod()
            .file('mimetype', 'application/epub+zip', {compression: 'STORE'})
            .file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/missing.opf"/></rootfiles></container>')
            .generateAsync({type: 'uint8array'});
        await expect(parseEpub('missing-opf.epub', missingOpfBytes)).rejects.toThrow('找不到内容清单 OPF');
    });
});
