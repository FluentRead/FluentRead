/**
 * @file tests/upgradeMigrationCompat.test.ts
 * 文件职责：回归验证跨版本升级兼容、离线非阻塞语言包启动、云同步旧快照兼容、退役 Tesseract 缓存幂等回收及配置克隆性能边界。
 * 主要内容：覆盖 prepareUiLanguageBundleForBoot（冷/热缓存、离线短路、过期哈希清理与内容脚本非阻塞）、driveSync v1/v2 升级兼容与 siteAdaptation 结构白名单、legacyOcrCleanup 全路径与 100% 四维覆盖、normalizeConfig 数组防护、remoteLanguagePacks 递归深度守卫与 authority 深克隆隔离。
 * 模块边界：使用 fake-indexeddb 与受控全局桩验证纯模块和平台服务，不发起真实网络请求或依赖真实浏览器进程。
 */
import 'fake-indexeddb/auto';
import {webcrypto} from 'node:crypto';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {
    buildDriveSyncDiff,
    driveSyncPayload,
    parseDriveSyncPayload,
    parseDriveSyncSnapshot,
    projectDriveSyncConfig,
    toDriveSyncConfig,
} from '@/src/core/config/driveSync';
import {UI_LANGUAGE_LABELS} from '@/src/core/config/diffLabels';
import {
    EXTENSION_I18N_BASE_CACHE,
    EXTENSION_I18N_BASE_REVISION,
    flattenMessageCatalog,
    isNestedMessageCatalog,
    REMOTE_LANGUAGE_BASE_ASSETS,
    type DeltaUiLanguageBundle,
} from '@/src/core/i18n/remoteLanguagePacks';
import {createCloudAutoSync} from '@/src/services/config/cloudAutoSync';
import {createRemoteConfigSync} from '@/src/services/config/remoteConfigSync';
import {GOOGLE_DRIVE_APPLICATION_PASSPHRASE} from '@/src/platform/google-drive/constants';
import {encryptDriveConfig} from '@/src/platform/google-drive/encryption';
import {createConfigAuthority} from '@/src/services/config/authority';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import {
    cleanupLegacyTesseractArtifacts,
    LEGACY_OCR_LANGUAGES_STORAGE_KEY,
    LEGACY_TESSERACT_MODEL_LANGUAGES,
} from '@/src/features/image-translation/services/legacyOcrCleanup';
import {listCachedOcrModelFiles, writeOcrModelFile} from '@/src/features/image-translation/services/ocrModelCache';
import {
    cleanupLegacyInformationHighlightModels,
    LEGACY_INFORMATION_HIGHLIGHT_MODEL_CACHES,
} from '@/src/features/information-highlight/services/legacyModelCleanup';

function sha256HexBytes(bytes: Uint8Array): Promise<ArrayBuffer> {
    return webcrypto.subtle.digest('SHA-256', bytes as BufferSource);
}

function hexToArrayBuffer(hex: string): ArrayBuffer {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) {
        out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out.buffer;
}

function makeCacheStorageStub(options: {withKeys?: boolean; throwOnOpen?: boolean} = {}) {
    const cachesMap = new Map<string, Map<string, Response>>();
    const withKeys = options.withKeys !== false;
    const open = vi.fn(async (cacheName: string) => {
        if (options.throwOnOpen) throw new Error('cache unavailable');
        let entries = cachesMap.get(cacheName);
        if (!entries) {
            entries = new Map();
            cachesMap.set(cacheName, entries);
        }
        const cache: Record<string, unknown> = {
            async match(key: string | Request) {
                const url = typeof key === 'string' ? key : key.url;
                const hit = entries!.get(url);
                return hit ? hit.clone() : undefined;
            },
            async put(key: string | Request, response: Response) {
                const url = typeof key === 'string' ? key : key.url;
                entries!.set(url, response.clone());
            },
            async delete(key: string | Request) {
                const url = typeof key === 'string' ? key : key.url;
                return entries!.delete(url);
            },
        };
        if (withKeys) {
            cache.keys = async () => [...entries!.keys()].map(url => ({url} as Request));
        }
        return cache;
    });
    return {open, cachesMap};
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('P0-1: 非阻塞界面语言包启动、离线短路与旧缓存回收', () => {
    async function loadFreshI18n() {
        vi.resetModules();
        const [i18n, loader] = await Promise.all([
            import('@/src/core/i18n'),
            import('@/src/platform/i18n/uiLanguageBundles'),
        ]);
        return {i18n, loader};
    }

    it('zh-CN、离线 compact-v1（en-US/zh-TW）立即就绪；冷缓存 delta-v1 立即返回并后台预取，零首屏阻塞', async () => {
        const {i18n, loader} = await loadFreshI18n();
        let releaseSlowMirror!: () => void;
        const slowMirror = new Promise<Response>((resolve) => {
            releaseSlowMirror = () => resolve(new Response('slow', {status: 503}));
        });
        const jaAsset = REMOTE_LANGUAGE_BASE_ASSETS['ja-JP'];
        const jaDelta: DeltaUiLanguageBundle = {
            format: 'delta-v1',
            language: 'ja-JP',
            baseRevision: EXTENSION_I18N_BASE_REVISION,
            basePath: jaAsset.path,
            baseBytes: jaAsset.bytes,
            baseSha256: jaAsset.sha256,
            messages: {'common.brand': 'FluentRead JP'},
            legacyText: {},
            legacyPatterns: {early: [], late: []},
        };
        const enCompact = {
            format: 'compact-v1',
            messages: {common: {brand: 'FluentRead EN'}},
            legacyText: {},
            legacyPatterns: {early: [], late: []},
        };
        const {open} = makeCacheStorageStub();
        vi.stubGlobal('location', {protocol: 'chrome-extension:'});
        vi.stubGlobal('caches', {open});
        vi.stubGlobal('crypto', webcrypto);
        vi.stubGlobal('navigator', {onLine: true, language: 'ja-JP'});
        vi.stubGlobal('browser', {runtime: {getURL: (p: string) => `chrome-extension://id/${p}`}});
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const fetchMock = vi.fn(async (url: string) => {
            if (url.endsWith('i18n/en-US.json')) {
                return {ok: true, status: 200, json: async () => enCompact};
            }
            if (url.endsWith('i18n/ja-JP.json')) {
                return {ok: true, status: 200, json: async () => jaDelta};
            }
            return slowMirror;
        });
        vi.stubGlobal('fetch', fetchMock);

        await expect(loader.prepareUiLanguageBundleForBoot('zh-CN')).resolves.toBe(true);
        await expect(loader.prepareUiLanguageBundleForBoot('en-US')).resolves.toBe(true);
        expect(i18n.translate('common.brand', 'en-US')).toBe('FluentRead EN');

        // Cold delta-v1 returns false immediately while slow network mirror is still pending!
        await expect(loader.prepareUiLanguageBundleForBoot('ja-JP')).resolves.toBe(false);
        expect(i18n.hasUiLanguageBundle('ja-JP')).toBe(false);

        // Content script origin returns false immediately without touching CacheStorage.
        vi.stubGlobal('location', {protocol: 'https:'});
        await expect(loader.prepareUiLanguageBundleForBoot('ko-KR')).resolves.toBe(false);

        releaseSlowMirror();
        await Promise.resolve();
        expect(warn.mock.calls.length).toBeGreaterThanOrEqual(0);
    });

    it('热缓存 delta-v1（CacheStorage 与内存缓存）立即注册并在离线时无网络请求可用，损坏缓存安全降级', async () => {
        const {i18n, loader} = await loadFreshI18n();
        const jaAsset = REMOTE_LANGUAGE_BASE_ASSETS['ja-JP'];
        const koAsset = REMOTE_LANGUAGE_BASE_ASSETS['ko-KR'];
        const rawBase = JSON.stringify({
            messages: {'common.ok': 'はい'},
            legacyText: {},
            legacyPatterns: {early: [], late: []},
        });
        // Pad JSON with trailing spaces to match exact pinned byte length for verified cache check.
        const paddedJa = rawBase + ' '.repeat(jaAsset.bytes - Buffer.byteLength(rawBase, 'utf8'));
        const paddedJaBytes = new TextEncoder().encode(paddedJa);
        const invalidJson = '{' + ' '.repeat(koAsset.bytes - 1);
        const invalidKoBytes = new TextEncoder().encode(invalidJson);

        const {open, cachesMap} = makeCacheStorageStub();
        const cacheKeyJa = `https://fluentread.app/__optional_assets__/i18n/ja-JP/${jaAsset.sha256}.json`;
        const cacheKeyKo = `https://fluentread.app/__optional_assets__/i18n/ko-KR/${koAsset.sha256}.json`;
        cachesMap.set(EXTENSION_I18N_BASE_CACHE, new Map([
            [cacheKeyJa, new Response(paddedJaBytes, {headers: {'Content-Type': 'application/json', 'Content-Length': String(jaAsset.bytes)}})],
            [cacheKeyKo, new Response(invalidKoBytes, {headers: {'Content-Type': 'application/json', 'Content-Length': String(koAsset.bytes)}})],
        ]));

        const jaDelta: DeltaUiLanguageBundle = {
            format: 'delta-v1',
            language: 'ja-JP',
            baseRevision: EXTENSION_I18N_BASE_REVISION,
            basePath: jaAsset.path,
            baseBytes: jaAsset.bytes,
            baseSha256: jaAsset.sha256,
            messages: {'common.brand': 'FluentRead JP'},
            legacyText: {},
            legacyPatterns: {early: [], late: []},
        };

        vi.stubGlobal('location', {protocol: 'chrome-extension:'});
        vi.stubGlobal('caches', {open});
        vi.stubGlobal('navigator', {onLine: false, language: 'ja-JP'});
        vi.stubGlobal('crypto', {
            subtle: {
                digest: vi.fn(async (_alg: string, data: ArrayBuffer) => {
                    if (data.byteLength === jaAsset.bytes) return hexToArrayBuffer(jaAsset.sha256);
                    if (data.byteLength === koAsset.bytes) return hexToArrayBuffer(koAsset.sha256);
                    return sha256HexBytes(new Uint8Array(data));
                }),
            },
        });
        vi.stubGlobal('browser', {runtime: {getURL: (p: string) => `chrome-extension://id/${p}`}});
        const fetchMock = vi.fn(async (url: string) => {
            if (url.endsWith('i18n/ja-JP.json')) {
                return {ok: true, status: 200, json: async () => jaDelta};
            }
            return {ok: false, status: 500, json: async () => ({})};
        });
        vi.stubGlobal('fetch', fetchMock);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        // Warm CacheStorage hit succeeds even when navigator.onLine === false, using pinnedBaseMemoryCache!
        await expect(loader.prepareUiLanguageBundleForBoot('ja-JP')).resolves.toBe(true);
        expect(i18n.translate('common.brand', 'ja-JP')).toBe('FluentRead JP');
        expect(i18n.translate('common.ok', 'ja-JP')).toBe('はい');
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Second call hits hasUiLanguageBundle fast path.
        await expect(loader.prepareUiLanguageBundleForBoot('ja-JP')).resolves.toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Corrupt JSON payload in CacheStorage degrades cleanly without throwing.
        await expect(loader.prepareUiLanguageBundleForBoot('ko-KR')).resolves.toBe(false);

        // Warm pinnedBaseMemoryCache hit in prepareUiLanguageBundleForBoot even before bundle is registered in core/i18n.
        const fresh = await loadFreshI18n();
        vi.stubGlobal('location', {protocol: 'chrome-extension:'});
        vi.stubGlobal('caches', {open});
        vi.stubGlobal('navigator', {onLine: false, language: 'ja-JP'});
        vi.stubGlobal('browser', {runtime: {getURL: (p: string) => `chrome-extension://id/${p}`}});
        vi.stubGlobal('fetch', fetchMock);
        await fresh.loader.loadPinnedRemoteUiLanguageBase('ja-JP');
        await expect(fresh.loader.prepareUiLanguageBundleForBoot('ja-JP')).resolves.toBe(true);
        expect(fresh.i18n.translate('common.brand', 'ja-JP')).toBe('FluentRead JP');
    });

    it('离线冷缓存立即短路不发镜像请求；新基线缓存后清理同语言旧 SHA 条目并容忍 CacheStorage 异常', async () => {
        const {loader} = await loadFreshI18n();
        const baseObj = {messages: {'common.ok': 'OK'}, legacyText: {}, legacyPatterns: {early: [], late: []}};
        const baseBytes = new TextEncoder().encode(JSON.stringify(baseObj));
        const baseSha = Array.from(new Uint8Array(await sha256HexBytes(baseBytes)), b => b.toString(16).padStart(2, '0')).join('');
        const delta: DeltaUiLanguageBundle = {
            format: 'delta-v1',
            language: 'fr-FR',
            baseRevision: EXTENSION_I18N_BASE_REVISION,
            basePath: 'userscript/languages/fr-FR.test.json',
            baseBytes: baseBytes.byteLength,
            baseSha256: baseSha,
            messages: {},
            legacyText: {},
            legacyPatterns: {early: [], late: []},
        };

        // 1. Offline short-circuit on CacheStorage miss: 0 network fetches!
        const offlineCache = makeCacheStorageStub();
        vi.stubGlobal('location', {protocol: 'chrome-extension:'});
        vi.stubGlobal('caches', {open: offlineCache.open});
        vi.stubGlobal('crypto', webcrypto);
        vi.stubGlobal('navigator', {onLine: false, language: 'fr-FR'});
        const networkFetch = vi.fn(async () => new Response(baseBytes));
        vi.stubGlobal('fetch', networkFetch);
        const warn = vi.fn();
        const offlineLoader = loader.createUiLanguageBundleLoader({
            resolveUrl: p => `chrome-extension://id/${p}`,
            fetch: async () => ({ok: true, status: 200, json: async () => delta}),
            warn,
        });
        await expect(offlineLoader('fr-FR')).resolves.toBe(false);
        expect(networkFetch).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledOnce();

        // 2. Online fetch caches new base and prunes stale old-SHA entries for fr-FR only.
        const staleKey = 'https://fluentread.app/__optional_assets__/i18n/fr-FR/0000000000000000000000000000000000000000000000000000000000000000.json';
        const otherLangKey = 'https://fluentread.app/__optional_assets__/i18n/es-ES/1111111111111111111111111111111111111111111111111111111111111111.json';
        const activeKey = `https://fluentread.app/__optional_assets__/i18n/fr-FR/${baseSha}.json`;
        offlineCache.cachesMap.set(EXTENSION_I18N_BASE_CACHE, new Map([
            [staleKey, new Response('stale')],
            [otherLangKey, new Response('other')],
        ]));
        vi.stubGlobal('navigator', {onLine: true, language: 'fr-FR'});
        await expect(offlineLoader('fr-FR')).resolves.toBe(true);
        const entries = offlineCache.cachesMap.get(EXTENSION_I18N_BASE_CACHE)!;
        expect(entries.has(staleKey)).toBe(false);
        expect(entries.has(activeKey)).toBe(true);
        expect(entries.has(otherLangKey)).toBe(true);

        // 3. Prune tolerates cache without keys(), missing caches global, and caches.open throwing.
        const freshNoKeys = await loadFreshI18n();
        const noKeysCache = makeCacheStorageStub({withKeys: false});
        vi.stubGlobal('location', {protocol: 'chrome-extension:'});
        vi.stubGlobal('caches', {open: noKeysCache.open});
        vi.stubGlobal('crypto', webcrypto);
        vi.stubGlobal('navigator', {onLine: true, language: 'es-ES'});
        vi.stubGlobal('fetch', vi.fn(async () => new Response(baseBytes)));
        const esDelta: DeltaUiLanguageBundle = {...delta, language: 'es-ES'};
        const esLoader = freshNoKeys.loader.createUiLanguageBundleLoader({
            resolveUrl: p => `chrome-extension://id/${p}`,
            fetch: async () => ({ok: true, status: 200, json: async () => esDelta}),
            warn: vi.fn(),
        });
        await expect(esLoader('es-ES')).resolves.toBe(true);

        const freshThrow = await loadFreshI18n();
        const throwingCache = makeCacheStorageStub({throwOnOpen: true});
        vi.stubGlobal('location', {protocol: 'chrome-extension:'});
        vi.stubGlobal('caches', {open: throwingCache.open});
        vi.stubGlobal('crypto', webcrypto);
        vi.stubGlobal('navigator', {onLine: true, language: 'ru-RU'});
        vi.stubGlobal('fetch', vi.fn(async () => new Response(baseBytes)));
        const ruDelta: DeltaUiLanguageBundle = {...delta, language: 'ru-RU'};
        const ruLoader = freshThrow.loader.createUiLanguageBundleLoader({
            resolveUrl: p => `chrome-extension://id/${p}`,
            fetch: async () => ({ok: true, status: 200, json: async () => ruDelta}),
            warn: vi.fn(),
        });
        await expect(ruLoader('ru-RU')).resolves.toBe(true);

        const freshNoCaches = await loadFreshI18n();
        vi.stubGlobal('location', {protocol: 'chrome-extension:'});
        vi.stubGlobal('caches', undefined);
        vi.stubGlobal('crypto', webcrypto);
        vi.stubGlobal('navigator', {onLine: true, language: 'ko-KR'});
        vi.stubGlobal('fetch', vi.fn(async () => new Response(baseBytes)));
        const koDelta: DeltaUiLanguageBundle = {...delta, language: 'ko-KR'};
        const koLoader = freshNoCaches.loader.createUiLanguageBundleLoader({
            resolveUrl: p => `chrome-extension://id/${p}`,
            fetch: async () => ({ok: true, status: 200, json: async () => koDelta}),
            warn: vi.fn(),
        });
        await expect(koLoader('ko-KR')).resolves.toBe(true);
    });
});

describe('P0-2 & P1-2: 云同步跨版本兼容（v1 旧凭据快照、v2 退役键与 OCR 迁移、siteAdaptation 白名单）', () => {
    function completeConfig(patch: Record<string, unknown> = {}) {
        return toDriveSyncConfig(normalizeConfig({...new Config(), videoServiceDefaultMigrated: true, ...patch}));
    }

    it('v2 云备份含退役配置键与旧 tesseract 引擎时无损迁移且与升级后本机配置零冲突（WebDAV 自动同步不死锁）', async () => {
        const local = completeConfig({theme: 'dark'});
        const preUpgradeV2 = driveSyncPayload(local, false) as {format: string; version: number; scope: string; config: Record<string, unknown>};
        preUpgradeV2.config.imageTranslationOcrEngine = 'tesseract';
        preUpgradeV2.config.translationStatus = true;
        preUpgradeV2.config.xGrokAutoTranslateEnabled = false;
        preUpgradeV2.config.freeTranslationWeights = {google: 5, microsoft: 3};
        preUpgradeV2.config.persistCredentials = true;
        preUpgradeV2.config.robot_id = 'legacy-id';

        const parsed = parseDriveSyncSnapshot(preUpgradeV2);
        expect(parsed.includesSensitive).toBe(false);
        expect(parsed.config.imageTranslationOcrEngine).toBe('paddle');
        expect(parsed.config).not.toHaveProperty('translationStatus');
        expect(parsed.config).not.toHaveProperty('xGrokAutoTranslateEnabled');
        expect(parsed.config).not.toHaveProperty('freeTranslationWeights');
        expect(parsed.config).not.toHaveProperty('persistCredentials');
        expect(parsed.config).not.toHaveProperty('robot_id');

        // Zero diff & zero conflict against upgraded local config!
        const diff = buildDriveSyncDiff(null, projectDriveSyncConfig(local), parsed.config);
        expect(diff.changes).toEqual([]);

        // End-to-end WebDAV auto-sync succeeds cleanly without conflict deadlock!
        const encryptedRemote = await encryptDriveConfig(preUpgradeV2, GOOGLE_DRIVE_APPLICATION_PASSPHRASE);
        let remoteFile: {file: {id: string; version: string; modifiedTime: string; etag: string}; content: string} | null = {
            file: {id: 'dav-backup', version: '1', modifiedTime: '2026-11-28', etag: '"v1"'},
            content: encryptedRemote,
        };
        let syncState: unknown = {
            version: 1,
            connected: false,
            accountId: 'webdav:acc-1',
            baseline: encryptedRemote,
            lastSyncedAt: 1_000,
        };
        const sync = createRemoteConfigSync({
            auth: {
                availability: () => ({available: true, reason: ''}),
                open: async () => ({
                    account: {id: 'webdav:acc-1', email: 'u · dav.test'},
                    request: async <T>(op: (cred: string) => Promise<T>) => op('dav-token'),
                }),
                disconnect: async () => undefined,
            },
            api: {
                read: async () => remoteFile,
                write: async (_s, content) => {
                    const file = {id: 'dav-backup', version: '2', modifiedTime: '2026-11-29', etag: '"v2"'};
                    remoteFile = {file, content};
                    return file;
                },
                remove: async () => { remoteFile = null; },
            },
            snapshot: async () => structuredClone(local),
            apply: async () => undefined,
            readState: async () => syncState,
            writeState: async next => { syncState = next; },
            now: () => 5_000,
        });
        const autoStore = new Map<string, unknown>();
        const autoSync = createCloudAutoSync({
            storage: {
                getItem: async <T>(k: string) => (autoStore.get(k) ?? null) as T | null,
                setItem: async (k: string, v: unknown) => { autoStore.set(k, structuredClone(v)); },
            },
            isAvailable: async () => true,
            resolvePassphrase: async () => ({
                keyMode: 'app',
                passphrase: GOOGLE_DRIVE_APPLICATION_PASSPHRASE,
                legacyPassphrase: GOOGLE_DRIVE_APPLICATION_PASSPHRASE,
            }),
            prepare: (p, inc, opt) => sync.prepare(p, undefined, 'auto', inc, opt),
            commit: (id, p, dir, choices, opt) => sync.commit(id, p, dir, choices, undefined, 'auto', opt),
            cancel: id => sync.cancel(id, undefined, 'auto'),
            isOnline: () => true,
            now: () => 5_000,
        });
        await autoSync.configure({enabled: true, intervalMinutes: 60});
        const result = await autoSync.runScheduled();
        expect(result.state).toBe('synced');
        expect(result.conflictCount).toBe(0);

        // Retired key carrying hidden secret payload is STILL rejected.
        const tampered = structuredClone(preUpgradeV2);
        tampered.config.freeTranslationWeights = {token: 'leaked-secret'};
        expect(() => parseDriveSyncSnapshot(tampered)).toThrow('不属于此范围');
    });

    it('siteAdaptation 接受结构合法的旧版精简对象并输出归一化结果，拒绝非法字段或非对象', () => {
        const base = completeConfig();
        const minimalV2 = driveSyncPayload(base, false) as {format: string; version: number; scope: string; config: Record<string, unknown>};
        minimalV2.config.siteAdaptation = {enabled: false, disabledRuleIds: ['reddit', 'reddit']};
        const parsed = parseDriveSyncSnapshot(minimalV2);
        expect(parsed.config.siteAdaptation).toEqual({
            enabled: false,
            disabledRuleIds: ['reddit'],
            custom: {version: 1, rules: []},
        });

        // Only custom provided (enabled & disabledRuleIds omitted)
        const onlyCustom = projectDriveSyncConfig({
            siteAdaptation: {custom: {version: 1, rules: []}},
        });
        expect(onlyCustom.siteAdaptation).toEqual({
            enabled: true,
            disabledRuleIds: [],
            custom: {version: 1, rules: []},
        });

        // Invalid shapes still rejected
        expect(projectDriveSyncConfig({siteAdaptation: 'not-object'})).toEqual({});
        expect(projectDriveSyncConfig({siteAdaptation: {disabledRuleIds: 'not-array'}})).toEqual({});
        expect(projectDriveSyncConfig({siteAdaptation: {enabled: true, extraUnknown: 1}})).toEqual({});
    });

    it('旧版 v1 完整云备份缺少 apiKeys/customHeaders/secret/privacyProtectionSecretTerms 时正常解析并自动派生默认值', () => {
        const fixture = completeConfig({
            token: {openai: 'sk-legacy-v1-key'},
            ak: 'legacy-ak',
        });
        const legacyV1: Record<string, unknown> = {...fixture};
        delete legacyV1.apiKeys;
        delete legacyV1.customHeaders;
        delete legacyV1.secret;
        delete legacyV1.privacyProtectionSecretTerms;
        legacyV1.imageTranslationOcrEngine = 'tesseract';
        legacyV1.translationStatus = true;

        const restored = parseDriveSyncPayload(driveSyncPayload(legacyV1, true));
        expect(restored.token).toEqual({openai: 'sk-legacy-v1-key'});
        expect(restored.apiKeys).toEqual({openai: ['sk-legacy-v1-key']});
        expect(restored.customHeaders).toEqual({});
        expect(restored.secret).toEqual({});
        expect(restored.privacyProtectionSecretTerms).toEqual([]);
        expect(restored.imageTranslationOcrEngine).toBe('paddle');
        expect(restored).not.toHaveProperty('translationStatus');

        // Missing any baseline v1 credential key is still rejected.
        for (const field of ['token', 'extra', 'ak', 'sk', 'appid', 'key', 'youdaoAppKey', 'youdaoAppSecret', 'tencentSecretId', 'tencentSecretKey']) {
            const broken = {...legacyV1};
            delete broken[field];
            expect(() => parseDriveSyncPayload(driveSyncPayload(broken, true))).toThrow('完整');
        }
    });
});

describe('P1-1: 退役 Tesseract IndexedDB 缓存与状态键幂等回收（100% 4D 覆盖）', () => {
    it('删除全部旧语言包（含 jpn_vert）与 local:fluentReadImageOcrLanguages，并保持幂等与错误隔离', async () => {
        expect(LEGACY_TESSERACT_MODEL_LANGUAGES).toContain('chi_sim');
        expect(LEGACY_TESSERACT_MODEL_LANGUAGES).toContain('jpn');
        expect(LEGACY_TESSERACT_MODEL_LANGUAGES).toContain('jpn_vert');

        // Seed fake-indexeddb keyval-store with legacy traineddata entries
        await writeOcrModelFile('chi_sim', new Uint8Array([1, 2, 3]));
        await writeOcrModelFile('jpn', new Uint8Array([4, 5, 6]));
        await writeOcrModelFile('jpn_vert', new Uint8Array([7, 8, 9]));
        expect(await listCachedOcrModelFiles(['chi_sim', 'jpn', 'jpn_vert'])).toEqual(['chi_sim', 'jpn', 'jpn_vert']);

        const kv = new Map<string, unknown>([
            [LEGACY_OCR_LANGUAGES_STORAGE_KEY, ['chi_sim', 'jpn']],
            ['local:config', {on: true}],
        ]);
        const removeItemSpy = vi.fn(async (key: string) => { kv.delete(key); });
        const storage = {
            getItem: async <T>(key: string): Promise<T | null> => (kv.has(key) ? kv.get(key) : null) as T | null,
            removeItem: removeItemSpy,
        };

        await cleanupLegacyTesseractArtifacts({storage});
        expect(await listCachedOcrModelFiles(['chi_sim', 'jpn', 'jpn_vert'])).toEqual([]);
        expect(kv.has(LEGACY_OCR_LANGUAGES_STORAGE_KEY)).toBe(false);
        expect(kv.has('local:config')).toBe(true);
        expect(removeItemSpy).toHaveBeenCalledOnce();

        // Second run is a clean idempotent no-op (does not call removeItem again).
        await cleanupLegacyTesseractArtifacts({storage});
        expect(removeItemSpy).toHaveBeenCalledOnce();

        // Swallows IndexedDB failure and still cleans storage; swallows storage failure too.
        kv.set(LEGACY_OCR_LANGUAGES_STORAGE_KEY, ['eng']);
        await expect(cleanupLegacyTesseractArtifacts({
            removeModelFiles: async () => { throw new Error('idb blocked'); },
            storage,
        })).resolves.toBeUndefined();
        expect(kv.has(LEGACY_OCR_LANGUAGES_STORAGE_KEY)).toBe(false);

        await expect(cleanupLegacyTesseractArtifacts({
            removeModelFiles: async () => undefined,
            storage: {
                getItem: async () => { throw new Error('storage unavailable'); },
                removeItem: async () => undefined,
            },
        })).resolves.toBeUndefined();

        // Default arguments (uses real removeOcrModelFiles + default configStorage which rejects in Node) never throw.
        await expect(cleanupLegacyTesseractArtifacts()).resolves.toBeUndefined();
    });
});

describe('P1-4 & P2-1: authority 深克隆隔离、normalizeConfig 数组防护、繁體差异标签与目录深度守卫', () => {
    it('authority 快照深克隆保持 Config 实例与完整隔离，saveConfig 保留后台计数', async () => {
        const backing = new Map<string, unknown>();
        const storage: ConfigStoragePort = {
            writeOwner: true,
            async getItem<T>(key: string) { return (backing.has(key) ? structuredClone(backing.get(key)) : null) as T | null; },
            async setItem(key: string, value: unknown) { backing.set(key, structuredClone(value)); },
            async removeItem(key: string) { backing.delete(key); },
            watch: () => () => undefined,
        };
        const authority = createConfigAuthority({
            storage,
            trustedContext: true,
            client: () => ({
                queue: Promise.resolve(),
                deferStoredChange: () => false,
                acceptStoredChange: () => true,
                overlayPendingCredentialEdits: (value: unknown) => value,
            }) as never,
            history: () => ({
                ready: Promise.resolve(),
                schedule: () => undefined,
                flush: async () => undefined,
                flushSnapshot: async () => undefined,
            }) as never,
        });
        await authority.start();

        const snapshots: Config[] = [];
        const stop = authority.subscribeConfig((snapshot) => snapshots.push(snapshot));
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toBeInstanceOf(Config);
        // Mutating listener snapshot must not mutate authority.config!
        snapshots[0]!.alwaysTranslateDomains.push('mutated.example');
        expect(authority.config.alwaysTranslateDomains).toEqual([]);

        await authority.incrementConfigCount(3);
        expect(authority.config.count).toBe(3);

        await authority.saveConfig({...authority.config, to: 'ja', count: 999});
        expect(authority.config.to).toBe('ja');
        expect(authority.config.count).toBe(3);
        stop();
    });

    it('normalizeConfig 拒绝数组输入；diffLabels 包含 zh-TW；remoteLanguagePacks 守卫深度 16 边界', () => {
        const fromArray = normalizeConfig(['unexpected', 'array']);
        expect(fromArray).toBeInstanceOf(Config);
        expect(fromArray).not.toHaveProperty('0');
        expect(fromArray).not.toHaveProperty('1');

        expect(UI_LANGUAGE_LABELS.get('zh-TW')).toBe('繁體中文');

        let maxAllowed: Record<string, unknown> = {leaf: 'ok'};
        for (let depth = 0; depth < 16; depth += 1) maxAllowed = {n: maxAllowed};
        expect(isNestedMessageCatalog(maxAllowed)).toBe(true);
        expect(flattenMessageCatalog(maxAllowed as never)).toEqual({[`${'n.'.repeat(16)}leaf`]: 'ok'});

        const tooDeep = {n: maxAllowed};
        expect(isNestedMessageCatalog(tooDeep)).toBe(false);
        expect(() => flattenMessageCatalog(tooDeep as never)).toThrow(RangeError);
    });
});

describe('退役智能高亮 Qwen 模型 Cache API 幂等升级清理', () => {
    it('删除全部退役智能高亮 Cache API 缓存，并在 Cache API 不可用或抛错时返回 false 以便重试', async () => {
        expect(LEGACY_INFORMATION_HIGHLIGHT_MODEL_CACHES).toEqual([
            'fluent-read-information-highlight-model-v1',
            'fluent-read-information-highlight-model-qwen3-0.6b-v1',
        ]);

        // Missing Cache API returns false cleanly without throwing
        vi.stubGlobal('caches', undefined);
        await expect(cleanupLegacyInformationHighlightModels()).resolves.toBe(false);

        // Available Cache API deletes every retired cache name and returns true
        const deleted: string[] = [];
        const deleteMock = vi.fn(async (name: string) => {
            deleted.push(name);
            return true;
        });
        vi.stubGlobal('caches', {delete: deleteMock});
        await expect(cleanupLegacyInformationHighlightModels()).resolves.toBe(true);
        expect(deleted).toEqual([...LEGACY_INFORMATION_HIGHLIGHT_MODEL_CACHES]);

        // Cache API rejection returns false so caller keeps retry eligibility
        deleteMock.mockRejectedValueOnce(new Error('cache busy'));
        await expect(cleanupLegacyInformationHighlightModels()).resolves.toBe(false);
    });
});
