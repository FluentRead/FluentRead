/**
 * @file tests/edgeAiMirrorPolicy.test.ts
 * 文件职责：验证端侧 AI 镜像排序策略、存储预算判定、实时延迟测速与 modelDownloads 共享镜像偏好集成。
 * 主要内容：覆盖 normalizeCustomMirrorUrl、rankModelDownloadOrigins、hasSufficientStorage、summarizeEdgeStorage、probeEdgeMirrors 与 modelDownloadSources 的全部边界分支。
 * 模块边界：仅注入内存 fetch 与时钟替身，不发起真实网络请求或读写磁盘缓存。
 */

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
    demoteMirrorOrigin,
    isMirrorOriginDemoted,
    rememberPreferredMirrorOrigin,
    resetPreferredMirrorOrigins,
} from '@/src/core/assets/mirrors';
import {
    EDGE_MIRROR_ORIGINS,
    EDGE_MIRROR_PROBE_SESSION_KEY,
    EDGE_MIRROR_PROBE_TTL_MS,
    classifyMirrorOrigin,
    getCachedMirrorProbeResults,
    hydrateMirrorProbeResultsFromSession,
    isPublicMirrorHostname,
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
import {
    DEFAULT_MIRROR_PROBE_TIMEOUT_MS,
    isSafeMirrorProbeUrl,
    probeEdgeMirrors,
    probeSingleMirror,
} from '@/src/platform/http/mirrorProbe';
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

        // SSRF protection: reject loopback, private/reserved IPv4, non-decimal IPv4, IPv6 private/mapped, and local hostnames
        const unsafeUrls = [
            'https://localhost/hf',
            'https://sub.localhost/hf',
            'https://printer.local',
            'https://service.internal',
            'https://gateway.home.arpa',
            'https://mirror.example.com.',
            'https://singlelabel',
            'https://127.0.0.1',
            'https://127.255.0.1:8443',
            'https://0.0.0.0',
            'https://10.0.0.1',
            'https://100.64.0.1',
            'https://100.127.255.254',
            'https://169.254.169.254/latest/meta-data',
            'https://172.16.0.1',
            'https://172.31.255.254',
            'https://192.168.1.1',
            'https://192.0.0.1',
            'https://192.0.2.1',
            'https://198.18.0.1',
            'https://198.51.100.1',
            'https://203.0.113.1',
            'https://224.0.0.1',
            'https://240.0.0.1',
            'https://255.255.255.255',
            'https://0x7f000001',
            'https://2130706433',
            'https://0177.0.0.1',
            'https://127.1',
            'https://[::1]',
            'https://[::]',
            'https://[fc00::1]',
            'https://[fd12:3456::1]',
            'https://[fe80::1]',
            'https://[fec0::1]',
            'https://[ff02::1]',
            'https://[2001:db8::1]',
            'https://[::ffff:127.0.0.1]',
            'https://[::ffff:7f00:1]',
            'https://[::ffff:8.8.8.8]',
            'https://[::8.8.8.8]',
        ];
        for (const unsafe of unsafeUrls) {
            expect(normalizeCustomMirrorUrl(unsafe), unsafe).toBeUndefined();
        }
        // Public IPv4 and public global unicast IPv6 are allowed
        expect(normalizeCustomMirrorUrl('https://8.8.8.8/hf/')).toBe('https://8.8.8.8/hf');
        expect(normalizeCustomMirrorUrl('https://[2606:4700:4700::1111]/hf/')).toBe('https://[2606:4700:4700::1111]/hf');
        expect(isPublicMirrorHostname('2606:4700:4700:0:0:0:0:1111')).toBe(true);
        // Direct malformed hostname edge cases
        expect(isPublicMirrorHostname('')).toBe(false);
        expect(isPublicMirrorHostname('.example.com')).toBe(false);
        expect(isPublicMirrorHostname('a..b.com')).toBe(false);
        expect(isPublicMirrorHostname('999.1.1.1')).toBe(false);
        expect(isPublicMirrorHostname('01.2.3.4')).toBe(false);
        expect(isPublicMirrorHostname('2001::1::2')).toBe(false);
        expect(isPublicMirrorHostname('gggg::1')).toBe(false);
        expect(isPublicMirrorHostname('1:2:3')).toBe(false);
        expect(isPublicMirrorHostname('1:2:3:4:5:6:7:8::9')).toBe(false);
        expect(isPublicMirrorHostname('::ffff:999.0.0.1')).toBe(false);
        expect(isPublicMirrorHostname('::ffff:127.0.0.1')).toBe(false);
        expect(isPublicMirrorHostname('::1:2:gggg')).toBe(false);
        expect(isPublicMirrorHostname('2001:db8:1:2:3:4:5:6')).toBe(false);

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

        // Session demotion uses explicit isMirrorOriginDemoted (including TTL expiry and invalid URLs)
        resetMirrorProbeResults();
        expect(isMirrorOriginDemoted('not-a-url')).toBe(false);
        expect(isMirrorOriginDemoted(EDGE_MIRROR_ORIGINS.huggingface)).toBe(false);
        demoteMirrorOrigin(EDGE_MIRROR_ORIGINS.huggingface, 1_000);
        expect(isMirrorOriginDemoted(EDGE_MIRROR_ORIGINS.huggingface)).toBe(true);
        const demotedOrder = rankModelDownloadOrigins(base, {preference: 'auto', locale: 'en-US'});
        expect(demotedOrder.at(-1)).toBe(EDGE_MIRROR_ORIGINS.huggingface);
        // Passing options.now past the demotion cooldown expires the demotion before session ordering too
        const recoveredOrder = rankModelDownloadOrigins(base, {
            preference: 'auto',
            locale: 'en-US',
            now: Date.now() + 5_000,
        });
        expect(recoveredOrder[0]).toBe(EDGE_MIRROR_ORIGINS.huggingface);
        expect(isMirrorOriginDemoted(EDGE_MIRROR_ORIGINS.huggingface, Date.now() + 5_000)).toBe(false);

        // Promoting hf-mirror must NEVER falsely demote explicit official preference or customMirrorUrl to bucket 3
        resetPreferredMirrorOrigins();
        rememberPreferredMirrorOrigin(EDGE_MIRROR_ORIGINS['hf-mirror']);
        expect(rankModelDownloadOrigins(base, {preference: 'official', locale: 'en-US'})[0])
            .toBe(EDGE_MIRROR_ORIGINS.huggingface);
        expect(rankModelDownloadOrigins(base, {
            preference: 'auto',
            locale: 'zh-CN',
            customMirrorUrl: 'https://cdn.public-mirror.example',
        })[0]).toBe('https://cdn.public-mirror.example');

        // Respect session demotions disabled keeps original order
        demoteMirrorOrigin(EDGE_MIRROR_ORIGINS.huggingface);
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

        // Defense-in-depth SSRF re-assertion inside probeSingleMirror & isSafeMirrorProbeUrl
        expect(isSafeMirrorProbeUrl('not-a-url')).toBe(false);
        expect(isSafeMirrorProbeUrl('http://huggingface.co/')).toBe(false);
        expect(isSafeMirrorProbeUrl('https://127.0.0.1/')).toBe(false);
        expect(isSafeMirrorProbeUrl('https://huggingface.co/')).toBe(true);
        const blockedFetch = vi.fn();
        const blockedResult = await probeSingleMirror(
            {id: 'custom', origin: 'https://169.254.169.254', probeUrl: 'https://169.254.169.254/latest/meta-data'},
            100,
            blockedFetch as unknown as typeof fetch,
            () => 9_999,
        );
        expect(blockedFetch).not.toHaveBeenCalled();
        expect(blockedResult).toMatchObject({reachable: false, error: 'unsafe-mirror-host'});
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

    it('persists and hydrates mirror probe results via storage.session best-effort', async () => {
        const sessionData = new Map<string, unknown>();
        vi.stubGlobal('chrome', {
            storage: {
                session: {
                    get: vi.fn(async (key: string) => ({[key]: sessionData.get(key)})),
                    set: vi.fn(async (items: Record<string, unknown>) => {
                        for (const [k, v] of Object.entries(items)) sessionData.set(k, v);
                    }),
                    remove: vi.fn(async (key: string) => { sessionData.delete(key); }),
                },
            },
        });

        const now = 50_000;
        const probes: EdgeMirrorProbeResult[] = [
            {id: 'hf-mirror', origin: EDGE_MIRROR_ORIGINS['hf-mirror'], reachable: true, latencyMs: 25, probedAt: now - 100},
        ];
        recordMirrorProbeResults(probes);
        await Promise.resolve();
        expect(sessionData.has(EDGE_MIRROR_PROBE_SESSION_KEY)).toBe(true);

        // Simulate SW restart: clear in-memory array without wiping session storage
        const storedCopy = sessionData.get(EDGE_MIRROR_PROBE_SESSION_KEY);
        resetMirrorProbeResults();
        await Promise.resolve();
        sessionData.set(EDGE_MIRROR_PROBE_SESSION_KEY, [
            null,
            {origin: 'bad'},
            ...(storedCopy as EdgeMirrorProbeResult[]),
        ]);
        const hydrated = await hydrateMirrorProbeResultsFromSession(now);
        expect(hydrated).toHaveLength(1);
        expect(hydrated[0]?.origin).toBe(EDGE_MIRROR_ORIGINS['hf-mirror']);

        // When session returns non-array or throws, degrades safely
        sessionData.set(EDGE_MIRROR_PROBE_SESSION_KEY, 'not-an-array');
        expect(await hydrateMirrorProbeResultsFromSession(now)).toHaveLength(1);
        vi.stubGlobal('chrome', {
            storage: {session: {get: vi.fn(async () => { throw new Error('quota'); })}},
        });
        expect(await hydrateMirrorProbeResultsFromSession(now)).toHaveLength(1);

        // When session storage has valid entries while memory cache is already non-empty, keep memory cache
        sessionData.set(EDGE_MIRROR_PROBE_SESSION_KEY, storedCopy);
        vi.stubGlobal('chrome', {
            storage: {session: {get: vi.fn(async (key: string) => ({[key]: sessionData.get(key)}))}},
        });
        expect(await hydrateMirrorProbeResultsFromSession(now)).toHaveLength(1);
        // When session storage is empty (valid.length === 0)
        resetMirrorProbeResults();
        vi.stubGlobal('chrome', {
            storage: {session: {get: vi.fn(async () => ({[EDGE_MIRROR_PROBE_SESSION_KEY]: []}))}},
        });
        expect(await hydrateMirrorProbeResultsFromSession(now)).toEqual([]);

        // Session storage set/remove rejections are swallowed cleanly
        vi.stubGlobal('chrome', {
            storage: {
                session: {
                    set: vi.fn(async () => { throw new Error('session-set-fail'); }),
                    remove: vi.fn(async () => { throw new Error('session-remove-fail'); }),
                },
            },
        });
        recordMirrorProbeResults(probes);
        resetMirrorProbeResults();
        await Promise.resolve();

        // When session storage is absent altogether
        vi.unstubAllGlobals();
        expect(await hydrateMirrorProbeResultsFromSession(now)).toEqual([]);
    });
});
