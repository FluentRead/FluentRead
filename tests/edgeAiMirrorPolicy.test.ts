/**
 * @file tests/edgeAiMirrorPolicy.test.ts
 * 文件职责：验证端侧 AI 镜像排序策略、存储预算判定、实时延迟测速与 modelDownloads 共享镜像偏好集成。
 * 主要内容：覆盖 normalizeCustomMirrorUrl、rankModelDownloadOrigins、hasSufficientStorage、summarizeEdgeStorage、probeEdgeMirrors 与 modelDownloadSources 的全部边界分支。
 * 模块边界：仅注入内存 fetch 与时钟替身，不发起真实网络请求或读写磁盘缓存。
 */

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {demoteMirrorOrigin, rememberPreferredMirrorOrigin, resetPreferredMirrorOrigins} from '@/src/core/assets/mirrors';
import {
    EDGE_MIRROR_ORIGINS,
    EDGE_MIRROR_PROBE_TTL_MS,
    classifyMirrorOrigin,
    getCachedMirrorProbeResults,
    normalizeCustomMirrorUrl,
    normalizeEdgeMirrorPreference,
    rankModelDownloadOrigins,
    recordMirrorProbeResults,
    resetMirrorProbeResults,
} from '@/src/core/edge-ai/mirrorPolicy';
import {
    DEFAULT_STORAGE_RESERVE_BYTES,
    hasSufficientStorage,
    summarizeEdgeStorage,
} from '@/src/core/edge-ai/storageBudget';
import type {EdgeModelInventoryItem, EdgeMirrorProbeResult} from '@/src/core/edge-ai/types';
import {DEFAULT_MIRROR_PROBE_TIMEOUT_MS, probeEdgeMirrors} from '@/src/platform/http/mirrorProbe';
import {
    getSharedModelMirrorPreferences,
    huggingFaceDownloadOrigins,
    modelDownloadSources,
    resetSharedModelMirrorPreferences,
    setSharedModelMirrorPreferences,
} from '@/src/platform/http/modelDownloads';

beforeEach(() => {
    resetPreferredMirrorOrigins();
    resetMirrorProbeResults();
    resetSharedModelMirrorPreferences();
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    resetPreferredMirrorOrigins();
    resetMirrorProbeResults();
    resetSharedModelMirrorPreferences();
});

describe('edge AI mirror policy and storage budget', () => {
    it('normalizes custom HTTPS mirror URLs strictly and classifies known origins', () => {
        expect(normalizeCustomMirrorUrl('https://mirror.example.com///')).toBe('https://mirror.example.com');
        expect(normalizeCustomMirrorUrl('https://mirror.example.com/hf/')).toBe('https://mirror.example.com/hf');
        expect(normalizeCustomMirrorUrl('')).toBeUndefined();
        expect(normalizeCustomMirrorUrl('   ')).toBeUndefined();
        expect(normalizeCustomMirrorUrl(123)).toBeUndefined();
        expect(normalizeCustomMirrorUrl('http://insecure.example.com')).toBeUndefined();
        expect(normalizeCustomMirrorUrl('https://user:pass@mirror.example.com')).toBeUndefined();
        expect(normalizeCustomMirrorUrl('https://mirror.example.com?token=1')).toBeUndefined();
        expect(normalizeCustomMirrorUrl('https://mirror.example.com#hash')).toBeUndefined();
        expect(normalizeCustomMirrorUrl('not-a-url')).toBeUndefined();

        expect(normalizeEdgeMirrorPreference('mirror')).toBe('mirror');
        expect(normalizeEdgeMirrorPreference('official')).toBe('official');
        expect(normalizeEdgeMirrorPreference('invalid')).toBe('auto');

        expect(classifyMirrorOrigin(EDGE_MIRROR_ORIGINS.huggingface)).toBe('huggingface');
        expect(classifyMirrorOrigin(EDGE_MIRROR_ORIGINS['hf-mirror'])).toBe('hf-mirror');
        expect(classifyMirrorOrigin(EDGE_MIRROR_ORIGINS.modelscope)).toBe('modelscope');
        expect(classifyMirrorOrigin('https://custom.example.com')).toBe('custom');
    });

    it('ranks candidate origins by preference, custom mirror, probe latency TTL, and session demotions', () => {
        const base = [
            EDGE_MIRROR_ORIGINS.huggingface,
            EDGE_MIRROR_ORIGINS['hf-mirror'],
            EDGE_MIRROR_ORIGINS.modelscope,
        ];

        expect(rankModelDownloadOrigins([])).toEqual([]);
        expect(rankModelDownloadOrigins([EDGE_MIRROR_ORIGINS.huggingface])).toEqual([EDGE_MIRROR_ORIGINS.huggingface]);
        expect(rankModelDownloadOrigins(['http://invalid', 'not-a-url', EDGE_MIRROR_ORIGINS.huggingface]))
            .toEqual([EDGE_MIRROR_ORIGINS.huggingface]);

        // Auto mode follows locale when no probes exist
        expect(rankModelDownloadOrigins(base, {preference: 'auto', locale: 'zh-CN'})[0])
            .toBe(EDGE_MIRROR_ORIGINS['hf-mirror']);
        expect(rankModelDownloadOrigins(base, {preference: 'auto', locale: 'en-US'})[0])
            .toBe(EDGE_MIRROR_ORIGINS.huggingface);

        // Explicit mirror / official preference
        expect(rankModelDownloadOrigins(base, {preference: 'official', locale: 'zh-CN'})[0])
            .toBe(EDGE_MIRROR_ORIGINS.huggingface);
        expect(rankModelDownloadOrigins(base, {preference: 'mirror', locale: 'en-US'})[0])
            .toBe(EDGE_MIRROR_ORIGINS['hf-mirror']);

        // Valid custom mirror is prioritized first unless unreachable
        expect(rankModelDownloadOrigins(base, {
            preference: 'official',
            customMirrorUrl: 'https://fast-custom.example.com/',
        })[0]).toBe('https://fast-custom.example.com');

        // Fresh probe latencies rank fastest reachable mirror first and push unreachable to end
        const now = 100_000;
        const probes: EdgeMirrorProbeResult[] = [
            {id: 'huggingface', origin: EDGE_MIRROR_ORIGINS.huggingface, reachable: false, latencyMs: null, probedAt: now - 1000},
            {id: 'hf-mirror', origin: EDGE_MIRROR_ORIGINS['hf-mirror'], reachable: true, latencyMs: 180, probedAt: now - 1000},
            {id: 'modelscope', origin: EDGE_MIRROR_ORIGINS.modelscope, reachable: true, latencyMs: 42, probedAt: now - 1000},
            {id: 'custom', origin: 'not-valid', reachable: true, latencyMs: 5, probedAt: now - 1000},
        ];
        expect(rankModelDownloadOrigins(base, {preference: 'auto', probes, now})).toEqual([
            EDGE_MIRROR_ORIGINS.modelscope,
            EDGE_MIRROR_ORIGINS['hf-mirror'],
            EDGE_MIRROR_ORIGINS.huggingface,
        ]);

        // Expired probes fall back to preference + locale
        recordMirrorProbeResults(probes);
        expect(getCachedMirrorProbeResults(now)).toHaveLength(4);
        expect(getCachedMirrorProbeResults(now + EDGE_MIRROR_PROBE_TTL_MS + 1)).toEqual([]);

        // Session demotion moves demoted origin behind healthy peers
        resetMirrorProbeResults();
        demoteMirrorOrigin(EDGE_MIRROR_ORIGINS.huggingface);
        const demotedOrder = rankModelDownloadOrigins(base, {preference: 'auto', locale: 'en-US'});
        expect(demotedOrder.at(-1)).toBe(EDGE_MIRROR_ORIGINS.huggingface);

        // Respect session demotions disabled keeps original order
        expect(rankModelDownloadOrigins(base, {
            preference: 'auto',
            locale: 'en-US',
            respectSessionDemotions: false,
        })[0]).toBe(EDGE_MIRROR_ORIGINS.huggingface);

        rememberPreferredMirrorOrigin(EDGE_MIRROR_ORIGINS.modelscope);
        expect(rankModelDownloadOrigins(base, {preference: 'mirror', locale: 'zh-CN'})[0])
            .toBe(EDGE_MIRROR_ORIGINS.modelscope);
    });

    it('checks storage sufficiency with 32MiB reserve and summarizes per-engine storage', () => {
        expect(DEFAULT_STORAGE_RESERVE_BYTES).toBe(32 * 1024 * 1024);
        expect(hasSufficientStorage(null, 100)).toBe(true);
        expect(hasSufficientStorage(undefined, 100)).toBe(true);
        expect(hasSufficientStorage({quota: 0, usage: 0}, 100)).toBe(true);
        expect(hasSufficientStorage({quota: 100, usage: 90}, 0)).toBe(true);
        expect(hasSufficientStorage({quota: 100, usage: 90}, Number.NaN)).toBe(true);
        expect(hasSufficientStorage({quota: 100 * 1024 * 1024, usage: 20 * 1024 * 1024}, 40 * 1024 * 1024)).toBe(true);
        expect(hasSufficientStorage({quota: 100 * 1024 * 1024, usage: 50 * 1024 * 1024}, 30 * 1024 * 1024)).toBe(false);
        expect(hasSufficientStorage({quota: 1000, usage: -10}, 500, -1)).toBe(true);

        const items: EdgeModelInventoryItem[] = [
            {
                id: 'local-translation:opus',
                engine: 'local-translation',
                modelId: 'opus',
                label: 'OPUS',
                phase: 'ready',
                downloaded: true,
                downloadedBytes: 100,
                totalBytes: 250,
                canPause: true,
                canCancel: false,
                canRemove: true,
            },
            {
                id: 'local-ocr:ocr',
                engine: 'local-ocr',
                modelId: 'ocr',
                label: 'OCR',
                phase: 'downloading',
                downloaded: false,
                downloadedBytes: 50,
                totalBytes: 300,
                canPause: false,
                canCancel: false,
                canRemove: true,
            },
            {
                id: 'bad:1',
                engine: 'unknown-engine' as EdgeModelInventoryItem['engine'],
                modelId: 'bad',
                label: 'Bad',
                phase: 'idle',
                downloaded: false,
                downloadedBytes: -5,
                totalBytes: -10,
                canPause: false,
                canCancel: false,
                canRemove: false,
            },
        ];

        const withQuota = summarizeEdgeStorage(items, {quota: 1000, usage: 400});
        expect(withQuota.edgeUsedBytes).toBe(300);
        expect(withQuota.byEngine['local-translation']).toBe(250);
        expect(withQuota.byEngine['local-ocr']).toBe(50);
        expect(withQuota.availableBytes).toBe(600);
        expect(withQuota.ratio).toBe(0.4);

        const quotaWithoutUsage = summarizeEdgeStorage(items, {quota: 1000});
        expect(quotaWithoutUsage.usageBytes).toBe(300);
        expect(quotaWithoutUsage.availableBytes).toBe(700);

        const withoutQuota = summarizeEdgeStorage(items, null);
        expect(withoutQuota.quotaBytes).toBeNull();
        expect(withoutQuota.usageBytes).toBeNull();
        expect(withoutQuota.availableBytes).toBeNull();
        expect(withoutQuota.ratio).toBeNull();

        const zeroTotalDownloaded = summarizeEdgeStorage([{
            ...items[0]!,
            downloadedBytes: -1,
            totalBytes: -1,
        }], null);
        expect(zeroTotalDownloaded.edgeUsedBytes).toBe(0);
    });

    it('probes mirrors concurrently with HEAD, 405 Range fallback, timeout, abort, and custom mirror', async () => {
        let clock = 1000;
        const now = () => {
            clock += 25;
            return clock;
        };
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.startsWith(EDGE_MIRROR_ORIGINS.huggingface)) {
                return new Response(null, {status: 200});
            }
            if (url.startsWith(EDGE_MIRROR_ORIGINS['hf-mirror'])) {
                if (init?.method === 'HEAD') return new Response(null, {status: 405});
                expect(init?.headers).toEqual({Range: 'bytes=0-0'});
                return new Response('a', {status: 206});
            }
            if (url.startsWith(EDGE_MIRROR_ORIGINS.modelscope)) {
                return new Response(null, {status: 503});
            }
            throw new Error('dns failure');
        });

        const results = await probeEdgeMirrors({
            customMirrorUrl: 'https://custom.mirror.test/',
            fetchImpl: fetchMock as unknown as typeof fetch,
            now,
            timeoutMs: DEFAULT_MIRROR_PROBE_TIMEOUT_MS,
        });

        expect(results).toHaveLength(4);
        expect(results.find(item => item.id === 'huggingface')?.reachable).toBe(true);
        expect(results.find(item => item.id === 'hf-mirror')?.reachable).toBe(true);
        expect(results.find(item => item.id === 'modelscope')).toMatchObject({reachable: false, error: 'HTTP_503'});
        expect(results.find(item => item.id === 'custom')).toMatchObject({reachable: false, error: 'dns failure'});

        // Duplicate custom mirror matching a built-in origin is not probed twice
        fetchMock.mockClear();
        const deduped = await probeEdgeMirrors({
            customMirrorUrl: EDGE_MIRROR_ORIGINS.huggingface,
            fetchImpl: fetchMock as unknown as typeof fetch,
            now,
        });
        expect(deduped).toHaveLength(3);

        // Already-aborted external signal returns aborted immediately without fetch
        const aborted = new AbortController();
        aborted.abort();
        fetchMock.mockClear();
        const abortedResults = await probeEdgeMirrors({
            signal: aborted.signal,
            fetchImpl: fetchMock as unknown as typeof fetch,
            now,
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(abortedResults.every(item => item.error === 'aborted')).toBe(true);

        // Timeout aborts hanging request and reports timeout
        vi.useFakeTimers();
        const hangingFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
        }));
        const pending = probeEdgeMirrors({
            timeoutMs: 50,
            fetchImpl: hangingFetch as unknown as typeof fetch,
            now: () => Date.now(),
        });
        await vi.advanceTimersByTimeAsync(60);
        const timedOut = await pending;
        expect(timedOut.every(item => !item.reachable && item.error === 'timeout')).toBe(true);

        // External abort during in-flight fetch reports aborted, and non-Error throw stringifies cleanly
        const midAbort = new AbortController();
        const midFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej('non-error-abort'));
        }));
        const midPending = probeEdgeMirrors({
            timeoutMs: 0,
            signal: midAbort.signal,
            fetchImpl: midFetch as unknown as typeof fetch,
            now: () => Date.now(),
        });
        midAbort.abort();
        const midResults = await midPending;
        expect(midResults.every(item => item.error === 'aborted')).toBe(true);

        const stringErrorResults = await probeEdgeMirrors({
            fetchImpl: (async () => { throw 'raw-network-error'; }) as unknown as typeof fetch,
            now: () => 5000,
        });
        expect(stringErrorResults.every(item => item.error === 'raw-network-error')).toBe(true);

        // Uses default globalThis.fetch and Date.now when omitted
        vi.useRealTimers();
        vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 200})));
        const defaultResults = await probeEdgeMirrors();
        expect(defaultResults).toHaveLength(3);
        expect(defaultResults.every(item => item.reachable)).toBe(true);
    });

    it('wires shared mirror preferences and custom mirror into modelDownloads', () => {
        vi.stubGlobal('navigator', {language: 'en-US'});
        setSharedModelMirrorPreferences({preference: 'auto'});
        setSharedModelMirrorPreferences({preference: 'mirror', customMirrorUrl: 'https://cdn.custom.example/'});
        expect(getSharedModelMirrorPreferences()).toEqual({
            preference: 'mirror',
            customMirrorUrl: 'https://cdn.custom.example',
        });

        const origins = huggingFaceDownloadOrigins();
        expect(origins[0]).toBe('https://cdn.custom.example');
        expect(origins[1]).toBe(EDGE_MIRROR_ORIGINS['hf-mirror']);
        expect(huggingFaceDownloadOrigins('auto', 'https://explicit.example/')[0]).toBe('https://explicit.example');

        const whisperSources = modelDownloadSources(
            'https://modelscope.cn/models/onnx-community/whisper-small/resolve/master/tokenizer.json',
        );
        expect(whisperSources[0]).toBe('https://cdn.custom.example/onnx-community/whisper-small/resolve/main/tokenizer.json');
        expect(whisperSources).toContain('https://modelscope.cn/models/onnx-community/whisper-small/resolve/master/tokenizer.json');
        expect(modelDownloadSources(
            'https://modelscope.cn/models/onnx-community/whisper-small/resolve/master/tokenizer.json',
            'auto',
            'https://explicit.example/',
        )[0]).toBe('https://explicit.example/onnx-community/whisper-small/resolve/main/tokenizer.json');

        vi.stubGlobal('navigator', undefined);
        expect(modelDownloadSources(
            'https://modelscope.cn/models/onnx-community/whisper-small/resolve/master/tokenizer.json',
        ).length).toBeGreaterThan(0);

        setSharedModelMirrorPreferences({customMirrorUrl: 'http://invalid'});
        expect(getSharedModelMirrorPreferences().customMirrorUrl).toBe('');
    });
});
