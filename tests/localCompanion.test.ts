/**
 * @file tests/localCompanion.test.ts
 * 文件职责：全面验证 FOCP v1.1 Local Companion 的配置与脱敏同步契约、回环客户端安全边界、统一算力路由自动降级、后台消息处理器及设置中心管理卡片（LocalCompanionSettings.vue）。
 * 主要内容：覆盖非回环 URL 与 Userscript 上下文拒绝、192-bit 配对码与掩码脱敏、明文 API Key 递归剥离、FOCP v1.1 清单校验、Companion 优先→超时/429/503/离线自动无感降级回浏览器端侧、受信任后台 sender 校验及真实 Vue 组件挂载行为与零硬编码色值门禁。
 * 模块边界：纯离线 Vitest 测试，使用桩 fetch 与 linkedom DOM，不访问真实本机端口或外部网络。
 */

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import {
    DEFAULT_LOCAL_COMPANION_BASE_URL,
    DEFAULT_LOCAL_COMPANION_PREFERENCES,
    FOCP_PROTOCOL_ID,
    LOCAL_COMPANION_MESSAGE_TYPE,
    LOCAL_COMPANION_PAIRING_STORAGE_KEY,
    LOCAL_COMPANION_PREFS_STORAGE_KEY,
    buildDesensitizedSyncEnvelope,
    isLocalCompanionAllowedContext,
    isValidCompanionPairingCode,
    isValidLocalCompanionBaseUrl,
    maskCompanionToken,
    normalizeLocalCompanionBaseUrl,
    normalizeLocalCompanionPreferences,
    parseCompanionCapabilities,
    type LocalCompanionPreferences,
} from '@/src/core/config/localCompanion';
import {
    createLocalCompanionClient,
    LocalCompanionError,
    type LocalCompanionTokenStore,
} from '@/src/platform/local-companion/client';
import {
    createLocalCompanionRouter,
    type LocalCompanionPreferencesStore,
    type LocalCompanionStatusSnapshot,
} from '@/src/services/local-companion/router';
import {
    createLocalCompanionHandler,
    getBackgroundLocalCompanionRouter,
    isCompanionEnabledFast,
    resetBackgroundLocalCompanionRuntime,
} from '@/src/app/background/localCompanionRuntime';
import LocalCompanionSettings from '@/src/features/settings/ui/LocalCompanionSettings.vue';
import {localCompanionChineseMessages, localCompanionMessages} from '@/src/core/i18n/messages/localCompanion';
import {localFirstFeaturesChineseMessages, localFirstFeaturesMessages} from '@/src/core/i18n/messages/localFirstFeatures';

const storageMap = vi.hoisted(() => new Map<string, unknown>());
const sendMessageMock = vi.hoisted(() => vi.fn());
const storageChangedListeners = vi.hoisted(() => new Set<(changes: Record<string, {newValue?: unknown}>, area: string) => void>());

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            id: 'ext-id',
            getURL: (p: string) => `chrome-extension://ext-id${p}`,
            sendMessage: sendMessageMock,
        },
        storage: {
            onChanged: {
                addListener: (fn: (changes: Record<string, {newValue?: unknown}>, area: string) => void) => {
                    storageChangedListeners.add(fn);
                },
            },
            local: {
                get: async (key: string) => ({[key]: storageMap.get(key)}),
                set: async (entries: Record<string, unknown>) => {
                    for (const [k, v] of Object.entries(entries)) storageMap.set(k, v);
                },
                remove: async (key: string) => { storageMap.delete(key); },
            },
        },
    },
}));

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}));

const VALID_PAIR_CODE = '12345678-90abcdef-12345678-90abcdef-12345678-90abcdef';
const VALID_TOKEN = 'tok_0123456789abcdefghijklmnopqrstuvwxyzABCD';

const SAMPLE_MANIFEST = {
    protocol: FOCP_PROTOCOL_ID,
    version: '1.1',
    service: {
        id: 'fluentread-companion',
        name: 'FluentRead Companion',
        version: '0.1.0',
        hardware: 'apple-silicon-mlx',
    },
    auth: {
        required: true,
        type: 'bearer',
        pairEndpoint: '/v1/fluentread/pair',
    },
    capabilities: {
        nmt: {protocol: 'focp-v1.1', endpoint: '/v1/fluentread/translate/nmt', engine: 'bergamot-native', supportsInlineMarkup: true},
        lint: {protocol: 'focp-v1.1', endpoint: '/v1/fluentread/lint', engine: 'harper-core-native', languages: ['en']},
        ocr: {protocol: 'focp-v1.1', endpoint: '/v1/fluentread/ocr', engine: 'apple-vision'},
        tts: {protocol: 'focp-v1.1', endpoint: '/bad/../path'},
        stateSync: {protocol: 'focp-v1.1', snapshotEndpoint: '/v1/fluentread/sync/snapshot'},
    },
};

function makeMemoryTokenStore(initial?: string): LocalCompanionTokenStore {
    let token = initial;
    return {
        read: async () => token,
        write: async (next: string) => { token = next; },
        clear: async () => { token = undefined; },
    };
}

function makeMemoryPrefsStore(initial: LocalCompanionPreferences = DEFAULT_LOCAL_COMPANION_PREFERENCES): LocalCompanionPreferencesStore {
    let current = initial;
    return {
        read: async () => current,
        write: async (next: LocalCompanionPreferences) => { current = next; },
    };
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {'Content-Type': 'application/json'},
    });
}

let cleanupApp: (() => void) | undefined;

afterEach(() => {
    cleanupApp?.();
    cleanupApp = undefined;
    resetBackgroundLocalCompanionRuntime();
    storageChangedListeners.clear();
    storageMap.clear();
    sendMessageMock.mockReset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('Local Companion core config, security guards, and desensitized sync', () => {
    it('strictly enforces loopback-only endpoints, blocks userscript, validates pairing codes, and masks tokens', () => {
        expect(localCompanionChineseMessages['localCompanion.title']).toBeTruthy();
        expect(Object.keys(localCompanionMessages)).toHaveLength(8);
        expect(localFirstFeaturesChineseMessages['localCompanion.title']).toBeTruthy();
        expect(Object.keys(localFirstFeaturesMessages)).toHaveLength(8);

        expect(isLocalCompanionAllowedContext('chrome')).toBe(true);
        expect(isLocalCompanionAllowedContext('firefox')).toBe(true);
        expect(isLocalCompanionAllowedContext('userscript')).toBe(false);

        expect(normalizeLocalCompanionBaseUrl('http://127.0.0.1:18745/')).toBe(DEFAULT_LOCAL_COMPANION_BASE_URL);
        expect(normalizeLocalCompanionBaseUrl('http://[::1]:18745')).toBe('http://[::1]:18745');
        expect(isValidLocalCompanionBaseUrl('http://127.0.0.1:18745')).toBe(true);

        const rejectedUrls = [
            123,
            '',
            'http://localhost:18745',
            'https://127.0.0.1:18745',
            'http://192.168.1.5:18745',
            'http://example.com:18745',
            'http://127.0.0.1',
            'http://127.0.0.1:0',
            'http://user:pass@127.0.0.1:18745',
            'http://127.0.0.1:18745/v1/extra',
            'http://127.0.0.1:18745?foo=bar',
            'http://127.0.0.1:18745#hash',
            'http://127.0.0.1:18745\n',
            'http://127.0.0.1: 18745',
            'http://127.0.0.1:99999',
            'not-a-url',
            'http://127.0.0.1:18745/' + 'a'.repeat(300),
        ];
        for (const bad of rejectedUrls) {
            expect(normalizeLocalCompanionBaseUrl(bad), String(bad)).toBe('');
            expect(isValidLocalCompanionBaseUrl(bad), String(bad)).toBe(false);
        }

        expect(isValidCompanionPairingCode(VALID_PAIR_CODE)).toBe(true);
        expect(isValidCompanionPairingCode('ABCDEFGHIJKLMNOPQRSTUVWXYZ123456')).toBe(true);
        expect(isValidCompanionPairingCode('short')).toBe(false);
        expect(isValidCompanionPairingCode(null)).toBe(false);

        expect(maskCompanionToken(VALID_TOKEN)).toBe('••••ABCD');
        expect(maskCompanionToken('short')).toBe('');
        expect(maskCompanionToken(undefined)).toBe('');

        expect(normalizeLocalCompanionPreferences(null)).toEqual(DEFAULT_LOCAL_COMPANION_PREFERENCES);
        const normalized = normalizeLocalCompanionPreferences({
            enabled: true,
            baseUrl: 'http://evil.example:9999',
            routing: {ocr: false},
        });
        expect(normalized.enabled).toBe(true);
        expect(normalized.baseUrl).toBe(DEFAULT_LOCAL_COMPANION_BASE_URL);
        expect(normalized.routing.ocr).toBe(false);
        expect(normalized.routing.nmt).toBe(true);
    });

    it('parses FOCP v1.1 manifests strictly and strips all cloud secrets from sync envelopes', () => {
        const parsed = parseCompanionCapabilities(SAMPLE_MANIFEST);
        expect(parsed?.version).toBe('1.1');
        expect(parsed?.service.hardware).toBe('apple-silicon-mlx');
        const noHardware = parseCompanionCapabilities({
            ...SAMPLE_MANIFEST,
            service: {id: 'fluentread-companion', name: 'Companion', version: '0.1.0'},
        });
        expect(noHardware?.service.hardware).toBeUndefined();
        expect(parsed?.capabilities.nmt?.supportsInlineMarkup).toBe(true);
        expect(parsed?.capabilities.lint?.languages).toEqual(['en']);
        expect(parsed?.capabilities.tts).toBeUndefined();
        expect(parsed?.capabilities.stateSync?.endpoint).toBe('/v1/fluentread/sync/snapshot');

        expect(parseCompanionCapabilities(null)).toBeNull();
        expect(parseCompanionCapabilities({...SAMPLE_MANIFEST, protocol: 'other'})).toBeNull();
        expect(parseCompanionCapabilities({...SAMPLE_MANIFEST, version: '2.0'})).toBeNull();
        expect(parseCompanionCapabilities({...SAMPLE_MANIFEST, service: {id: ''}})).toBeNull();
        expect(parseCompanionCapabilities({...SAMPLE_MANIFEST, auth: {required: true, type: 'basic', pairEndpoint: '/v1/fluentread/pair'}})).toBeNull();
        expect(parseCompanionCapabilities({...SAMPLE_MANIFEST, auth: {required: true, type: 'bearer', pairEndpoint: '/bad'}})).toBeNull();
        expect(parseCompanionCapabilities({...SAMPLE_MANIFEST, capabilities: null})).toBeNull();

        const envelope = buildDesensitizedSyncEnvelope({
            revision: 'rev-1',
            updatedAt: 1700000000,
            preferences: {
                targetLanguage: 'zh-Hans',
                theme: 'dark',
                apiKey: 'sk-secret-must-strip',
                token: {openai: 'sk-leak'},
                secret: 'top-secret',
                unknownField: 'dropped',
            },
            glossary: {
                revision: 'g-1',
                libraries: [{name: 'Tech', apiToken: 'strip-me', nested: {password: 'nope', ok: true}}],
            },
            vocabularyDelta: {
                sinceCursor: 0,
                nextCursor: 2,
                upserts: [{term: 'LLM', authToken: 'strip'}],
                deletedIds: ['id-1'],
            },
        });
        expect(envelope.schemaVersion).toBe(1);
        expect(envelope.preferences).toEqual({targetLanguage: 'zh-Hans', theme: 'dark'});
        expect(JSON.stringify(envelope)).not.toContain('sk-secret');
        expect(JSON.stringify(envelope)).not.toContain('strip-me');
        expect(JSON.stringify(envelope)).not.toContain('nope');
        expect(envelope.vocabularyDelta?.deletedIds).toEqual(['id-1']);

        const minimal = buildDesensitizedSyncEnvelope({
            revision: 'rev-2',
            updatedAt: 1,
            preferences: {apiKey: 'drop'},
            glossary: {revision: 'g-2', libraries: [{a: {b: {c: {d: {e: {f: {g: {deep: true}}}}}}}}]},
        });
        expect(minimal.preferences).toBeUndefined();
    });
});

describe('Local Companion loopback client, unified router, and background handler', () => {
    it('enforces context/loopback/endpoint security and handles all HTTP/timeout/auth outcomes in client', async () => {
        const userscriptClient = createLocalCompanionClient({
            tokenStore: makeMemoryTokenStore(),
            browserTarget: 'userscript',
            fetchImpl: vi.fn(),
        });
        await expect(userscriptClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL))
            .rejects.toMatchObject({code: 'context-blocked'});

        const tokenStore = makeMemoryTokenStore();
        const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith('/health')) return jsonResponse({name: 'fluentread-companion', version: '1.1', hardware: 'cuda'});
            if (url.endsWith('/.well-known/fluentread-capabilities.json')) return jsonResponse(SAMPLE_MANIFEST);
            if (url.endsWith('/v1/fluentread/pair')) return jsonResponse({bridgeToken: VALID_TOKEN});
            if (url.endsWith('/v1/fluentread/unpair')) return jsonResponse({paired: false});
            if (url.endsWith('/v1/fluentread/lint')) {
                expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${VALID_TOKEN}`);
                return jsonResponse({issues: []});
            }
            if (url.endsWith('/v1/fluentread/sync/snapshot')) return jsonResponse({ok: true});
            return jsonResponse({error: 'not-found'}, 404);
        });

        const client = createLocalCompanionClient({
            fetchImpl: fetchMock as unknown as typeof fetch,
            tokenStore,
            browserTarget: 'chrome',
        });

        await expect(client.probeHealth('https://evil.example')).rejects.toMatchObject({code: 'invalid-endpoint'});
        expect(await client.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL)).toMatchObject({ok: true, hardware: 'cuda'});
        expect((await client.discoverCapabilities(DEFAULT_LOCAL_COMPANION_BASE_URL)).version).toBe('1.1');

        await expect(client.invokeCapability(DEFAULT_LOCAL_COMPANION_BASE_URL, '/v1/fluentread/lint', {}))
            .rejects.toMatchObject({code: 'unpaired'});
        await expect(client.invokeCapability(DEFAULT_LOCAL_COMPANION_BASE_URL, '/etc/passwd', {}))
            .rejects.toMatchObject({code: 'invalid-endpoint'});

        await expect(client.pair(DEFAULT_LOCAL_COMPANION_BASE_URL, 'bad')).rejects.toMatchObject({code: 'invalid-pairing-code'});
        const paired = await client.pair(DEFAULT_LOCAL_COMPANION_BASE_URL, VALID_PAIR_CODE);
        expect(paired).toEqual({paired: true, maskedToken: '••••ABCD'});
        expect(await client.getPairingStatus()).toEqual({paired: true, maskedToken: '••••ABCD'});

        expect(await client.invokeCapability(DEFAULT_LOCAL_COMPANION_BASE_URL, '/v1/fluentread/lint', {text: 'hi'}))
            .toEqual({issues: []});
        expect(await client.pushSyncSnapshot(DEFAULT_LOCAL_COMPANION_BASE_URL, buildDesensitizedSyncEnvelope({revision: '1', updatedAt: 1})))
            .toEqual({ok: true});

        await client.unpair(DEFAULT_LOCAL_COMPANION_BASE_URL);
        expect(await client.getPairingStatus()).toEqual({paired: false, maskedToken: ''});

        // Error classifications: 401, 429, 503, 400, bad json, null/invalid payloads, timeout, network unreachable
        const statusTests: Array<[number, string]> = [
            [401, 'auth-failed'],
            [429, 'rate-limited'],
            [503, 'service-unavailable'],
            [400, 'invalid-response'],
        ];
        for (const [status, code] of statusTests) {
            const errClient = createLocalCompanionClient({
                fetchImpl: (async () => jsonResponse({}, status)) as unknown as typeof fetch,
                tokenStore: makeMemoryTokenStore(VALID_TOKEN),
            });
            await expect(errClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL)).rejects.toMatchObject({code});
        }

        const badJsonClient = createLocalCompanionClient({
            fetchImpl: (async () => new Response('not-json', {status: 200})) as unknown as typeof fetch,
            tokenStore: makeMemoryTokenStore(VALID_TOKEN),
        });
        await expect(badJsonClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL)).rejects.toMatchObject({code: 'invalid-response'});

        const nullHealthClient = createLocalCompanionClient({
            fetchImpl: (async () => jsonResponse(null)) as unknown as typeof fetch,
            tokenStore: makeMemoryTokenStore(VALID_TOKEN),
        });
        await expect(nullHealthClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL)).rejects.toMatchObject({code: 'invalid-response'});

        const badHealthClient = createLocalCompanionClient({
            fetchImpl: (async () => jsonResponse({})) as unknown as typeof fetch,
            tokenStore: makeMemoryTokenStore(VALID_TOKEN),
        });
        await expect(badHealthClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL)).rejects.toMatchObject({code: 'invalid-response'});
        await expect(badHealthClient.discoverCapabilities(DEFAULT_LOCAL_COMPANION_BASE_URL)).rejects.toMatchObject({code: 'invalid-response'});
        await expect(badHealthClient.pair(DEFAULT_LOCAL_COMPANION_BASE_URL, VALID_PAIR_CODE)).rejects.toMatchObject({code: 'invalid-response'});

        const badVersionClient = createLocalCompanionClient({
            fetchImpl: (async () => jsonResponse({name: 'companion', version: null})) as unknown as typeof fetch,
            tokenStore: makeMemoryTokenStore(VALID_TOKEN),
        });
        await expect(badVersionClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL)).rejects.toMatchObject({code: 'invalid-response'});
        const numVersionClient = createLocalCompanionClient({
            fetchImpl: (async () => jsonResponse({name: 'companion', version: 2})) as unknown as typeof fetch,
            tokenStore: makeMemoryTokenStore(VALID_TOKEN),
        });
        expect((await numVersionClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL)).version).toBe('2');

        const nullPairClient = createLocalCompanionClient({
            fetchImpl: (async () => jsonResponse(null)) as unknown as typeof fetch,
            tokenStore: makeMemoryTokenStore(),
        });
        await expect(nullPairClient.pair(DEFAULT_LOCAL_COMPANION_BASE_URL, VALID_PAIR_CODE)).rejects.toMatchObject({code: 'invalid-response'});
        await nullPairClient.unpair(DEFAULT_LOCAL_COMPANION_BASE_URL); // unpaired unpair skips HTTP cleanly

        const tokenFieldClient = createLocalCompanionClient({
            fetchImpl: (async () => jsonResponse({token: VALID_TOKEN})) as unknown as typeof fetch,
            tokenStore: makeMemoryTokenStore(),
        });
        expect((await tokenFieldClient.pair(DEFAULT_LOCAL_COMPANION_BASE_URL, VALID_PAIR_CODE)).paired).toBe(true);

        const unreachableClient = createLocalCompanionClient({
            fetchImpl: (async () => { throw new TypeError('ECONNREFUSED'); }) as unknown as typeof fetch,
            tokenStore: makeMemoryTokenStore(VALID_TOKEN),
        });
        await expect(unreachableClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL)).rejects.toMatchObject({code: 'unreachable'});
        await unreachableClient.unpair(DEFAULT_LOCAL_COMPANION_BASE_URL);
        expect((await unreachableClient.getPairingStatus()).paired).toBe(false);

        vi.useFakeTimers();
        const slowClient = createLocalCompanionClient({
            probeTimeoutMs: 50,
            fetchImpl: ((_url: string, init?: RequestInit) => new Promise((_res, reject) => {
                if (init?.signal?.aborted) { reject(new Error('aborted')); return; }
                init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            })) as unknown as typeof fetch,
            tokenStore: makeMemoryTokenStore(VALID_TOKEN),
        });
        const pendingTimeout = slowClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL);
        const caught = pendingTimeout.catch(err => err);
        await vi.advanceTimersByTimeAsync(60);
        expect(await caught).toMatchObject({code: 'timeout'});

        const preAborted = new AbortController();
        preAborted.abort();
        await expect(slowClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL, preAborted.signal))
            .rejects.toMatchObject({code: 'unreachable'});

        // In-flight parent AbortController abort exercises onParentAbort listener
        const inflightAbort = new AbortController();
        const inflightReq = slowClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL, inflightAbort.signal);
        inflightAbort.abort();
        await expect(inflightReq).rejects.toMatchObject({code: 'unreachable'});
    });

    it('routes compute to Companion when ready and seamlessly falls back to browser on offline/error/cooldown', async () => {
        let clock = 1_000;
        let companionOnline = true;
        const tokenStore = makeMemoryTokenStore(VALID_TOKEN);
        const prefsStore = makeMemoryPrefsStore({...DEFAULT_LOCAL_COMPANION_PREFERENCES, enabled: false});

        const client = createLocalCompanionClient({
            tokenStore,
            fetchImpl: (async (input: string | URL | Request) => {
                if (!companionOnline) throw new TypeError('offline');
                const url = String(input);
                if (url.endsWith('/.well-known/fluentread-capabilities.json')) return jsonResponse(SAMPLE_MANIFEST);
                if (url.endsWith('/v1/fluentread/pair')) return jsonResponse({bridgeToken: VALID_TOKEN});
                if (url.endsWith('/v1/fluentread/unpair')) return jsonResponse({paired: false});
                return jsonResponse({ok: true});
            }) as unknown as typeof fetch,
        });

        const router = createLocalCompanionRouter({
            client,
            prefsStore,
            capabilityCacheTtlMs: 10_000,
            failureCooldownMs: 5_000,
            now: () => clock,
        });

        // Disabled -> browser directly
        expect((await router.getStatusSnapshot()).state).toBe('disabled');
        const disabledRoute = await router.routeCompute({
            capability: 'ocr',
            invokeCompanion: async () => 'companion-ocr',
            runBrowserFallback: async () => 'browser-ocr',
        });
        expect(disabledRoute).toEqual({route: 'browser', result: 'browser-ocr', fallbackReason: 'disabled'});

        // Enable & test connection -> ready
        await router.updatePreferences({enabled: true});
        expect((await router.getStatusSnapshot()).state).toBe('disconnected');
        const readySnap = await router.testConnection();
        expect(readySnap.state).toBe('ready');
        expect(readySnap.hardware).toBe('apple-silicon-mlx');
        expect(readySnap.discoveredCapabilities).toContain('ocr');

        // Companion route succeeds (uses cached manifest)
        const companionOutcome = await router.routeCompute({
            capability: 'ocr',
            invokeCompanion: async (endpoint) => `native:${endpoint}`,
            runBrowserFallback: async () => 'browser-ocr',
        });
        expect(companionOutcome).toEqual({route: 'companion', result: 'native:/v1/fluentread/ocr'});

        // Capability disabled by user toggle -> browser
        await router.updatePreferences({routing: {...DEFAULT_LOCAL_COMPANION_PREFERENCES.routing, ocr: false}});
        const capDisabled = await router.routeCompute({
            capability: 'ocr',
            invokeCompanion: async () => 'native',
            runBrowserFallback: async () => 'browser-ocr',
        });
        expect(capDisabled).toEqual({route: 'browser', result: 'browser-ocr', fallbackReason: 'capability-disabled'});

        // Capability unsupported by companion -> fallback
        const unsupported = await router.routeCompute({
            capability: 'asr',
            invokeCompanion: async () => 'native-asr',
            runBrowserFallback: async () => 'browser-asr',
        });
        expect(unsupported).toEqual({route: 'browser-fallback', result: 'browser-asr', fallbackReason: 'capability-unsupported'});

        // Unsupported capability whose browser fallback throws must propagate once without degrading healthy companion
        const failingBrowserFallback = vi.fn(async () => { throw new Error('browser-asr-failed'); });
        await expect(router.routeCompute({
            capability: 'asr',
            invokeCompanion: async () => 'native-asr',
            runBrowserFallback: failingBrowserFallback,
        })).rejects.toThrow('browser-asr-failed');
        expect(failingBrowserFallback).toHaveBeenCalledTimes(1);
        expect((await router.getStatusSnapshot()).state).toBe('ready');

        // Caller abort during companion call propagates without poisoning companion cooldown or invoking browser fallback
        const abortController = new AbortController();
        const abortedFallback = vi.fn(async () => 'should-not-run');
        await expect(router.routeCompute({
            capability: 'lint',
            signal: abortController.signal,
            invokeCompanion: async () => {
                abortController.abort();
                throw new DOMException('Aborted', 'AbortError');
            },
            runBrowserFallback: abortedFallback,
        })).rejects.toThrow('Aborted');
        expect(abortedFallback).not.toHaveBeenCalled();
        expect((await router.getStatusSnapshot()).state).toBe('ready');

        // Companion throws 503 during invoke -> automatic fallback + cooldown + honest fallback-browser state
        const failed = await router.routeCompute({
            capability: 'lint',
            invokeCompanion: async () => { throw new LocalCompanionError('service-unavailable', 'busy', 503); },
            runBrowserFallback: async () => 'browser-lint',
        });
        expect(failed).toEqual({
            route: 'browser-fallback',
            result: 'browser-lint',
            fallbackReason: 'companion-error',
            errorCode: 'service-unavailable',
        });
        expect((await router.getStatusSnapshot()).state).toBe('fallback-browser');

        // During cooldown -> immediate browser fallback without probing
        const duringCooldown = await router.routeCompute({
            capability: 'lint',
            invokeCompanion: async () => 'native-lint',
            runBrowserFallback: async () => 'browser-lint-fast',
        });
        expect(duringCooldown).toMatchObject({route: 'browser-fallback', fallbackReason: 'cooldown'});

        // Advance past cooldown & offline testConnection
        clock += 20_000;
        companionOnline = false;
        const offlineSnap = await router.testConnection();
        expect(offlineSnap.state).toBe('fallback-browser');
        expect(offlineSnap.lastErrorCode).toBe('unreachable');

        // Unpair -> unpaired fallback
        await router.unpair();
        const unpairedOutcome = await router.routeCompute({
            capability: 'lint',
            invokeCompanion: async () => 'native',
            runBrowserFallback: async () => 'browser-unpaired',
        });
        expect(unpairedOutcome).toEqual({route: 'browser-fallback', result: 'browser-unpaired', fallbackReason: 'unpaired'});

        // Pair again while online
        companionOnline = true;
        const pairedSnap = await router.pair(VALID_PAIR_CODE);
        expect(pairedSnap.state).toBe('ready');

        // Changing baseUrl or disabling companion invalidates cache cleanly
        await router.updatePreferences({baseUrl: 'http://127.0.0.1:18746'});
        await router.updatePreferences({baseUrl: DEFAULT_LOCAL_COMPANION_BASE_URL, enabled: false});
        await router.updatePreferences({enabled: true});

        // Corrupted stored baseUrl triggers invalid-endpoint fallback cleanly
        const corruptedRouter = createLocalCompanionRouter({
            client,
            prefsStore: makeMemoryPrefsStore({
                enabled: true,
                baseUrl: 'https://corrupted.example',
                routing: DEFAULT_LOCAL_COMPANION_PREFERENCES.routing,
            }),
        });
        const invalidEpOutcome = await corruptedRouter.routeCompute({
            capability: 'lint',
            invokeCompanion: async () => 'native',
            runBrowserFallback: async () => 'browser-safe',
        });
        expect(invalidEpOutcome).toEqual({route: 'browser-fallback', result: 'browser-safe', fallbackReason: 'invalid-endpoint'});

        // Non-LocalCompanionError during testConnection and invokeCompanion + default global fetch
        const rawErrRouter = createLocalCompanionRouter({
            client: {
                ...client,
                discoverCapabilities: async () => { throw new Error('raw-probe-err'); },
            },
            prefsStore: makeMemoryPrefsStore({...DEFAULT_LOCAL_COMPANION_PREFERENCES, enabled: true}),
        });
        expect((await rawErrRouter.testConnection()).lastErrorCode).toBe('unreachable');

        // Capability discovery failure during routeCompute degrades gracefully to browser fallback
        const discoverFailRouter = createLocalCompanionRouter({
            client: {
                ...client,
                discoverCapabilities: async () => { throw new LocalCompanionError('unreachable', 'offline'); },
            },
            prefsStore: makeMemoryPrefsStore({...DEFAULT_LOCAL_COMPANION_PREFERENCES, enabled: true}),
        });
        const discoverFailOutcome = await discoverFailRouter.routeCompute({
            capability: 'lint',
            invokeCompanion: async () => 'native-lint',
            runBrowserFallback: async () => 'browser-after-discover-fail',
        });
        expect(discoverFailOutcome).toEqual({
            route: 'browser-fallback',
            result: 'browser-after-discover-fail',
            fallbackReason: 'companion-error',
            errorCode: 'unreachable',
        });

        const nonTypedErrOutcome = await router.routeCompute({
            capability: 'lint',
            invokeCompanion: async () => { throw new Error('plain-failure'); },
            runBrowserFallback: async () => 'browser-recovered',
        });
        expect(nonTypedErrOutcome).toMatchObject({route: 'browser-fallback', fallbackReason: 'companion-error', errorCode: 'unreachable'});

        vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({name: 'fluentread-companion', version: '1.1'})));
        const defaultFetchClient = createLocalCompanionClient({tokenStore: makeMemoryTokenStore()});
        expect((await defaultFetchClient.probeHealth(DEFAULT_LOCAL_COMPANION_BASE_URL)).ok).toBe(true);
    });

    it('handles background messages with trusted sender check and default storage adapter', async () => {
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith('/v1/fluentread/pair')) return jsonResponse({bridgeToken: VALID_TOKEN});
            if (url.endsWith('/.well-known/fluentread-capabilities.json')) return jsonResponse(SAMPLE_MANIFEST);
            return jsonResponse({paired: false});
        }));

        const handler = createLocalCompanionHandler();
        const untrusted = await handler.handle(
            {type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'status'},
            {sender: {id: 'other', url: 'https://evil.example'}},
        );
        expect(untrusted).toMatchObject({success: false, code: 'untrusted-sender'});

        const trustedSender = {id: 'ext-id', url: 'chrome-extension://ext-id/options.html'};
        const statusRes = await handler.handle({type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'status'}, {sender: trustedSender});
        expect(statusRes).toMatchObject({success: true, snapshot: {state: 'disabled'}});

        const updated = await handler.handle(
            {type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'updatePrefs', patch: {enabled: true}},
            {sender: trustedSender},
        );
        expect(updated).toMatchObject({success: true, snapshot: {preferences: {enabled: true}}});
        expect(storageMap.has(LOCAL_COMPANION_PREFS_STORAGE_KEY)).toBe(true);

        // Pair via default handler exercises createBrowserTokenStore.write()
        const pairedRes = await handler.handle(
            {type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'pair', code: VALID_PAIR_CODE},
            {sender: trustedSender},
        );
        expect(pairedRes).toMatchObject({success: true, snapshot: {paired: true, state: 'ready'}});
        expect(storageMap.get(LOCAL_COMPANION_PAIRING_STORAGE_KEY)).toBe(VALID_TOKEN);

        const invalidAction = await handler.handle({type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'bogus'}, {sender: trustedSender});
        expect(invalidAction).toMatchObject({success: false, code: 'invalid-action'});

        // Unpair via default handler exercises createBrowserTokenStore.clear()
        await handler.handle({type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'unpair'}, {sender: trustedSender});
        expect(storageMap.has(LOCAL_COMPANION_PAIRING_STORAGE_KEY)).toBe(false);

        // Custom router error branches
        const failingHandler = createLocalCompanionHandler({
            isTrustedSender: () => true,
            router: {
                getStatusSnapshot: async () => { throw new LocalCompanionError('timeout', '超时'); },
                testConnection: async () => { throw new Error('boom'); },
                pair: async () => ({state: 'ready', preferences: DEFAULT_LOCAL_COMPANION_PREFERENCES, paired: true, maskedToken: '••••1234', discoveredCapabilities: []}),
                unpair: async () => ({state: 'disconnected', preferences: DEFAULT_LOCAL_COMPANION_PREFERENCES, paired: false, maskedToken: '', discoveredCapabilities: []}),
                updatePreferences: async () => ({state: 'disabled', preferences: DEFAULT_LOCAL_COMPANION_PREFERENCES, paired: false, maskedToken: '', discoveredCapabilities: []}),
                routeCompute: async ({runBrowserFallback}) => ({route: 'browser', result: await runBrowserFallback()}),
            },
        });
        expect(await failingHandler.handle({type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'status'}, {sender: trustedSender}))
            .toMatchObject({success: false, code: 'timeout'});
        expect(await failingHandler.handle({type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'test'}, {sender: trustedSender}))
            .toMatchObject({success: false, code: 'unreachable'});
        expect(await failingHandler.handle({type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'pair', code: VALID_PAIR_CODE}, {sender: trustedSender}))
            .toMatchObject({success: true});
        expect(await failingHandler.handle({type: LOCAL_COMPANION_MESSAGE_TYPE, action: 'unpair'}, {sender: trustedSender}))
            .toMatchObject({success: true});
    });
});

describe('LocalCompanionSettings Vue behavior and token discipline', () => {
    function makeSnapshot(overrides: Partial<LocalCompanionStatusSnapshot> = {}): LocalCompanionStatusSnapshot {
        return {
            state: 'disabled',
            preferences: DEFAULT_LOCAL_COMPANION_PREFERENCES,
            paired: false,
            maskedToken: '',
            discoveredCapabilities: [],
            ...overrides,
        };
    }

    async function settle() {
        await vue.nextTick();
        await Promise.resolve();
        await Promise.resolve();
        await vue.nextTick();
    }

    function mountSettings(initialActive = true) {
        const dom = parseHTML('<!doctype html><html><body><div id="mount"></div></body></html>');
        const doc = dom.document;
        const handlers = new Map<Element, Record<string, (...args: unknown[]) => void>>();

        const renderer = vue.createRenderer({
            patchProp(el: any, key: string, _prev: unknown, value: any) {
                const map = handlers.get(el) ?? {};
                handlers.set(el, map);
                if (/^on[A-Z]/u.test(key)) {
                    map[key] = value;
                    return;
                }
                if (key === 'style' && value && typeof value === 'object') {
                    el.setAttribute('style', Object.entries(value).map(([k, v]) => `${k}:${v}`).join(';'));
                    return;
                }
                if (value === false || value === undefined || value === null) el.removeAttribute(key);
                else el.setAttribute(key, String(value));
            },
            insert: (child: any, parent: any, anchor: any = null) => parent.insertBefore(child, anchor),
            remove: (node: any) => node.parentNode?.removeChild(node),
            createElement: tag => doc.createElement(tag),
            createText: value => doc.createTextNode(value),
            createComment: value => doc.createComment(value),
            setText: (node: any, value) => { node.nodeValue = value; },
            setElementText: (el: any, value) => { el.textContent = value; },
            parentNode: (node: any) => node.parentNode,
            nextSibling: (node: any) => node.nextSibling,
            querySelector: selector => doc.querySelector(selector),
            setScopeId: () => {},
            cloneNode: (node: any) => node.cloneNode(true),
            insertStaticContent: (html: string, parent: any, anchor: any) => {
                const template = doc.createElement('template');
                template.innerHTML = html;
                const first = template.content.firstChild!;
                const last = template.content.lastChild!;
                parent.insertBefore(template.content, anchor);
                return [first, last];
            },
        });

        const active = vue.ref(initialActive);
        const ElSwitchStub = vue.defineComponent({
            name: 'ElSwitch',
            props: {modelValue: Boolean, disabled: Boolean},
            emits: ['update:modelValue'],
            setup(props, {emit, attrs}) {
                return () => vue.h('button', {
                    ...attrs,
                    type: 'button',
                    disabled: props.disabled,
                    onClick: () => emit('update:modelValue', !props.modelValue),
                }, props.modelValue ? 'on' : 'off');
            },
        });
        const ElButtonStub = vue.defineComponent({
            name: 'ElButton',
            props: {disabled: Boolean, loading: Boolean},
            emits: ['click'],
            setup(props, {emit, slots, attrs}) {
                return () => vue.h('button', {
                    ...attrs,
                    type: 'button',
                    disabled: props.disabled || props.loading,
                    onClick: () => emit('click'),
                }, slots.default?.());
            },
        });

        const app = renderer.createApp({
            setup: () => () => vue.h(LocalCompanionSettings, {active: active.value}),
        });
        app.component('el-switch', ElSwitchStub);
        app.component('el-button', ElButtonStub);
        const container = doc.getElementById('mount')!;
        app.mount(container);
        cleanupApp = () => app.unmount();

        const trigger = (testId: string, eventName: string, payload?: unknown) => {
            const el = container.querySelector(`[data-testid="${testId}"]`);
            expect(el, testId).not.toBeNull();
            handlers.get(el!)?.[eventName]?.(payload);
        };

        return {container, active, trigger};
    }

    it('renders honest status lamp, validates endpoint/pair code, tests connection, pairs, unpairs, and updates capability routing', async () => {
        let currentSnap = makeSnapshot();
        let failMode: '' | 'null' | 'throw' = '';
        sendMessageMock.mockImplementation(async (msg: {action: string; patch?: Partial<LocalCompanionPreferences>; code?: string}) => {
            if (failMode === 'throw') throw new Error('ipc-down');
            if (failMode === 'null') return {success: false};
            if (msg.action === 'status') return {success: true, snapshot: currentSnap};
            if (msg.action === 'updatePrefs') {
                const nextPrefs = normalizeLocalCompanionPreferences({
                    ...currentSnap.preferences,
                    ...msg.patch,
                    routing: {...currentSnap.preferences.routing, ...(msg.patch?.routing ?? {})},
                });
                currentSnap = makeSnapshot({
                    ...currentSnap,
                    state: nextPrefs.enabled ? (currentSnap.paired ? 'ready' : 'disconnected') : 'disabled',
                    preferences: nextPrefs,
                });
                return {success: true, snapshot: currentSnap};
            }
            if (msg.action === 'test') {
                currentSnap = makeSnapshot({
                    ...currentSnap,
                    state: 'ready',
                    paired: true,
                    maskedToken: '••••ABCD',
                    protocolVersion: '1.1',
                    hardware: 'apple-silicon-mlx',
                    discoveredCapabilities: ['nmt', 'lint', 'ocr'],
                });
                return {success: true, snapshot: currentSnap};
            }
            if (msg.action === 'pair') {
                currentSnap = makeSnapshot({
                    ...currentSnap,
                    state: 'ready',
                    paired: true,
                    maskedToken: '••••ABCD',
                    protocolVersion: '1.1',
                    discoveredCapabilities: ['lint', 'ocr'],
                });
                return {success: true, snapshot: currentSnap};
            }
            if (msg.action === 'unpair') {
                currentSnap = makeSnapshot({
                    ...currentSnap,
                    state: 'disconnected',
                    paired: false,
                    maskedToken: '',
                    discoveredCapabilities: [],
                });
                return {success: true, snapshot: currentSnap};
            }
            return {success: false};
        });

        const {container, active, trigger} = mountSettings(false);
        await settle();
        expect(sendMessageMock).not.toHaveBeenCalled();

        // Activating tab triggers initial status load; toggling active after load does not reload
        active.value = true;
        await settle();
        active.value = false;
        await settle();
        active.value = true;
        await settle();
        expect(container.querySelector('[data-testid="companion-status-pill"]')?.getAttribute('data-status')).toBe('disabled');

        // Enable companion
        trigger('companion-enable-switch', 'onClick');
        await settle();
        expect(container.querySelector('[data-testid="companion-body"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="companion-status-pill"]')?.getAttribute('data-status')).toBe('disconnected');

        // Invalid loopback URL shows error & blocks test/pair
        trigger('companion-endpoint-input', 'onInput', {target: {value: 'https://remote.example.com'}});
        await settle();
        expect(container.querySelector('[data-testid="companion-endpoint-error"]')).not.toBeNull();
        trigger('companion-test-btn', 'onClick');
        trigger('companion-pair-btn', 'onClick');

        // Valid loopback URL (changed port) + blur commits endpoint + Test Connection -> ready + hardware badge + capability tags
        trigger('companion-endpoint-input', 'onInput', {target: {value: 'http://127.0.0.1:18746'}});
        await settle();
        trigger('companion-endpoint-input', 'onBlur');
        await settle();
        expect(currentSnap.preferences.baseUrl).toBe('http://127.0.0.1:18746');

        trigger('companion-test-btn', 'onClick');
        await settle();
        expect(container.querySelector('[data-testid="companion-status-pill"]')?.getAttribute('data-status')).toBe('ready');
        expect(container.querySelector('[data-testid="companion-hardware-badge"]')?.textContent).toContain('apple-silicon-mlx');
        expect(container.querySelectorAll('[data-discovered-cap]').length).toBe(3);

        // Pairing code mask toggle (linear eye SVG icon, no bare circle) + safety shield icon + invalid code error + valid pair + routing switch + unpair
        const pairInput = container.querySelector('[data-testid="companion-pair-input"]')!;
        const maskToggle = container.querySelector('[data-testid="companion-mask-toggle"]')!;
        expect(pairInput.getAttribute('type')).toBe('text');
        expect(pairInput.getAttribute('data-secret-masked')).toBe('true');
        expect(pairInput.classList.contains('is-masked')).toBe(true);
        expect(maskToggle.querySelector('svg')).not.toBeNull();
        expect(maskToggle.textContent?.trim()).toBe('');
        expect(container.querySelector('[data-testid="companion-safety-note"] svg')).not.toBeNull();
        trigger('companion-mask-toggle', 'onClick');
        await settle();
        expect(pairInput.getAttribute('type')).toBe('text');
        expect(pairInput.getAttribute('data-secret-masked')).toBe('false');
        expect(pairInput.classList.contains('is-masked')).toBe(false);
        expect(maskToggle.querySelector('svg')).not.toBeNull();

        trigger('companion-pair-input', 'onInput', {target: {value: 'short'}});
        await settle();
        expect(container.querySelector('[data-testid="companion-pair-error"]')).not.toBeNull();

        trigger('companion-pair-input', 'onInput', {target: {value: VALID_PAIR_CODE}});
        await settle();
        trigger('companion-pair-btn', 'onClick');
        await settle();
        expect(container.querySelector('[data-testid="companion-token-status"]')?.textContent).toContain('••••ABCD');

        trigger('companion-route-ocr', 'onClick');
        await settle();
        expect(currentSnap.preferences.routing.ocr).toBe(false);

        // Unreachable / failed responses & throw recovery branches
        failMode = 'null';
        trigger('companion-test-btn', 'onClick');
        await settle();
        expect(container.querySelector('[data-testid="companion-feedback"]')?.textContent).toContain('unreachable');

        trigger('companion-pair-input', 'onInput', {target: {value: VALID_PAIR_CODE}});
        await settle();
        trigger('companion-pair-btn', 'onClick');
        await settle();
        expect(container.querySelector('[data-testid="companion-feedback"]')?.textContent).toContain('pairFailed');

        failMode = 'throw';
        trigger('companion-test-btn', 'onClick');
        await settle();
        trigger('companion-pair-btn', 'onClick');
        await settle();
        trigger('companion-unpair-btn', 'onClick');
        await settle();
        trigger('companion-enable-switch', 'onClick');
        await settle();

        failMode = '';
        trigger('companion-unpair-btn', 'onClick');
        await settle();
        expect(container.querySelector('[data-testid="companion-status-pill"]')?.getAttribute('data-status')).toBe('disconnected');

        // Mount with active=true and immediate load failure covers onMounted + loadStatus catch
        cleanupApp?.();
        failMode = 'throw';
        const mounted = mountSettings(true);
        await settle();
        expect(mounted.container.querySelector('[data-testid="companion-feedback"]')?.textContent).toContain('unreachable');
    });

    it('contains zero hardcoded hex colors in LocalCompanionSettings.vue style block', () => {
        const source = readFileSync(
            resolve(__dirname, '../src/features/settings/ui/LocalCompanionSettings.vue'),
            'utf8',
        );
        const styleBlock = source.match(/<style\b[^>]*>([\s\S]*?)<\/style>/u)?.[1] ?? '';
        expect(styleBlock).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
    });

    it('supports token caching, invokeCapabilityBinary, in-flight manifest dedup, exponential cooldown, and runtime fast helpers', async () => {
        const readToken = vi.fn(async () => VALID_TOKEN);
        const tokenStore: LocalCompanionTokenStore = {
            read: readToken,
            write: vi.fn(async () => undefined),
            clear: vi.fn(async () => undefined),
        };
        const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith('/.well-known/fluentread-capabilities.json')) return jsonResponse(SAMPLE_MANIFEST);
            if (url.endsWith('/v1/fluentread/ocr')) {
                const headers = init?.headers as Record<string, string>;
                if (init?.body instanceof Uint8Array) {
                    expect(headers['Content-Type']).toBe('application/octet-stream');
                    return new Response(new Uint8Array([1, 2, 3]).buffer, {status: 200});
                }
                expect(headers['Content-Type']).toBe('application/json');
                return new Response(new Uint8Array([4, 5]).buffer, {status: 200});
            }
            return jsonResponse({ok: true});
        });

        const client = createLocalCompanionClient({
            tokenStore,
            fetchImpl: fetchMock as unknown as typeof fetch,
        });
        // Token read is cached in memory until invalidated
        await client.getPairingStatus();
        await client.getPairingStatus();
        expect(readToken).toHaveBeenCalledTimes(1);
        client.invalidateTokenCache?.();
        await client.getPairingStatus();
        expect(readToken).toHaveBeenCalledTimes(2);

        // invokeCapabilityBinary supports raw Uint8Array and JSON payloads
        const binRes = await client.invokeCapabilityBinary!(
            DEFAULT_LOCAL_COMPANION_BASE_URL,
            '/v1/fluentread/ocr',
            new Uint8Array([9, 8]),
        );
        expect(new Uint8Array(binRes)).toEqual(new Uint8Array([1, 2, 3]));
        const jsonBinRes = await client.invokeCapabilityBinary!(
            DEFAULT_LOCAL_COMPANION_BASE_URL,
            '/v1/fluentread/ocr',
            {img: 'b64'},
        );
        expect(new Uint8Array(jsonBinRes)).toEqual(new Uint8Array([4, 5]));

        // Router deduplicates concurrent loadManifest calls & uses exponential cooldown (10s -> 30s -> 120s)
        let clock = 100_000;
        let discoverCalls = 0;
        let shouldFail = false;
        const parsedManifest = parseCompanionCapabilities(SAMPLE_MANIFEST)!;
        let resolveDiscover!: (m: typeof parsedManifest) => void;
        let resolveForced!: (m: typeof parsedManifest) => void;
        const router = createLocalCompanionRouter({
            now: () => clock,
            prefsStore: makeMemoryPrefsStore({...DEFAULT_LOCAL_COMPANION_PREFERENCES, enabled: true}),
            client: {
                ...client,
                discoverCapabilities: () => {
                    discoverCalls += 1;
                    if (shouldFail) return Promise.reject(new LocalCompanionError('unreachable', 'down'));
                    return new Promise((resolve) => {
                        if (discoverCalls === 1) resolveDiscover = resolve;
                        else resolveForced = resolve;
                    });
                },
            },
        });
        const r1 = router.routeCompute({capability: 'ocr', invokeCompanion: async () => 'a', runBrowserFallback: async () => 'fb'});
        const r2 = router.routeCompute({capability: 'ocr', invokeCompanion: async () => 'b', runBrowserFallback: async () => 'fb'});
        await vi.waitFor(() => expect(discoverCalls).toBe(1));
        resolveDiscover(parsedManifest);
        expect(await Promise.all([r1, r2])).toEqual([
            {route: 'companion', result: 'a'},
            {route: 'companion', result: 'b'},
        ]);
        // Force probe replaces in-flight manifest without older promise clobbering newer slot
        discoverCalls = 0;
        router.invalidateCache?.();
        const oldInFlight = router.routeCompute({capability: 'ocr', invokeCompanion: async () => 'old', runBrowserFallback: async () => 'fb'});
        await vi.waitFor(() => expect(discoverCalls).toBe(1));
        const forcedProbe = router.testConnection();
        await vi.waitFor(() => expect(discoverCalls).toBe(2));
        resolveDiscover(parsedManifest);
        resolveForced(parsedManifest);
        await Promise.all([oldInFlight, forcedProbe]);

        // Exponential cooldown progression: 1st fail = 10s, 2nd fail = 30s, 3rd fail = 120s
        shouldFail = true;
        await router.testConnection(); // fail #1 -> cooldownUntil = 110_000
        clock += 5_000;
        expect((await router.routeCompute({capability: 'ocr', invokeCompanion: async () => 'x', runBrowserFallback: async () => 'fb'})).fallbackReason).toBe('cooldown');
        clock += 6_000; // 111_000 past 10s
        await router.routeCompute({capability: 'ocr', invokeCompanion: async () => 'x', runBrowserFallback: async () => 'fb'}); // fail #2 -> +30s = 141_000
        clock += 20_000; // 131_000 still in 30s cooldown
        expect((await router.routeCompute({capability: 'ocr', invokeCompanion: async () => 'x', runBrowserFallback: async () => 'fb'})).fallbackReason).toBe('cooldown');
        clock += 11_000; // 142_000 past 30s
        await router.routeCompute({capability: 'ocr', invokeCompanion: async () => 'x', runBrowserFallback: async () => 'fb'}); // fail #3 -> +120s = 262_000
        clock += 100_000; // 242_000 still in 120s cooldown
        expect((await router.routeCompute({capability: 'ocr', invokeCompanion: async () => 'x', runBrowserFallback: async () => 'fb'})).fallbackReason).toBe('cooldown');

        // Runtime fast helpers & storage.onChanged invalidation
        expect(isCompanionEnabledFast()).toBe(false);
        const bgRouter = getBackgroundLocalCompanionRouter();
        await bgRouter.updatePreferences({enabled: true});
        expect(isCompanionEnabledFast()).toBe(true);
        for (const listener of storageChangedListeners) {
            listener({[LOCAL_COMPANION_PREFS_STORAGE_KEY]: {newValue: {enabled: false}}}, 'sync'); // ignored non-local
            listener({[LOCAL_COMPANION_PREFS_STORAGE_KEY]: {newValue: {enabled: false}}}, 'local');
            listener({[LOCAL_COMPANION_PAIRING_STORAGE_KEY]: {newValue: undefined}}, 'local');
        }
        expect(isCompanionEnabledFast()).toBe(false);
        for (const listener of storageChangedListeners) {
            listener({[LOCAL_COMPANION_PREFS_STORAGE_KEY]: {newValue: undefined}}, 'local');
        }
        expect(isCompanionEnabledFast()).toBe(false);

        // Pre-populated storage covers truthy prefs & invalid/oversized token branches in default stores
        resetBackgroundLocalCompanionRuntime();
        storageMap.set(LOCAL_COMPANION_PREFS_STORAGE_KEY, {enabled: true, baseUrl: DEFAULT_LOCAL_COMPANION_BASE_URL});
        storageMap.set(LOCAL_COMPANION_PAIRING_STORAGE_KEY, 'x'.repeat(300));
        const preloadedRouter = getBackgroundLocalCompanionRouter();
        expect(await preloadedRouter.getStatusSnapshot()).toMatchObject({
            paired: false,
            preferences: {enabled: true},
        });
        expect(isCompanionEnabledFast()).toBe(true);

        // Calling getBackgroundLocalCompanionRouter again skips re-registering listener (storageListenerInstalled=true)
        expect(getBackgroundLocalCompanionRouter()).toBe(preloadedRouter);

        // Missing storage.onChanged degrades gracefully without throwing
        const browserMod = (await import('webextension-polyfill')).default as {storage: {onChanged?: unknown}};
        const savedOnChanged = browserMod.storage.onChanged;
        try {
            browserMod.storage.onChanged = undefined;
            resetBackgroundLocalCompanionRuntime();
            storageMap.set(LOCAL_COMPANION_PAIRING_STORAGE_KEY, VALID_TOKEN);
            const noListenerRouter = getBackgroundLocalCompanionRouter();
            expect(await noListenerRouter.getStatusSnapshot()).toMatchObject({paired: true});
        } finally {
            browserMod.storage.onChanged = savedOnChanged;
        }
    });
});
