import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    consumePendingCloudAutoSyncAlarm,
    createLazyBackgroundHandlers,
    createLazySingleBackgroundHandler,
    createLazySingleBackgroundHandlerHandle,
    markPendingCloudAutoSyncAlarm,
} from '@/src/app/background/lazyMessageHandlers';
import {
    captureReaderArticle,
    extractArxivHtmlPaperIndex,
    extractLatexFromMathElement,
    loadReadablePageExtractor,
    mountArxivHtmlPaperOverlay,
} from '@/userscript/unsupportedCapabilities';
import {userscriptAliases} from '@/userscript/vite.config';
import {computeDefaultMaxWorkers, DEFAULT_MAX_WORKERS} from '@/scripts/testing/run-resource-safe.mjs';
import {SHARED_CONTENT_BRIDGE_TARGETS} from '@/scripts/testing/wxt-vite-helpers';

const root = resolve(__dirname, '..');
const readSource = (relativePath: string) => readFileSync(resolve(root, relativePath), 'utf8');

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Wave 2B–3: lazyMessageHandlers & cold-wake cloud auto-sync alarms', () => {
    it('defers instantiation until first dispatch, caches single handler, and retries after construction failure', async () => {
        let attempt = 0;
        const innerHandle = vi.fn(async (msg: {type: string; value?: number}) => ({ok: true, value: msg.value}));
        const create = vi.fn(() => {
            attempt += 1;
            if (attempt === 1) throw new Error('transient init error');
            return {type: 'coldSingle', handle: innerHandle};
        });
        const handle = createLazySingleBackgroundHandlerHandle('coldSingle', create);
        expect(handle.handler.type).toBe('coldSingle');
        expect(handle.isLoaded()).toBe(false);
        expect(create).not.toHaveBeenCalled();

        expect(() => handle.handler.handle({type: 'coldSingle'}, {})).toThrow('transient init error');
        expect(handle.isLoaded()).toBe(false);

        const [first, second] = await Promise.all([
            handle.handler.handle({type: 'coldSingle', value: 1} as never, {}),
            handle.handler.handle({type: 'coldSingle', value: 2} as never, {}),
        ]);
        expect(first).toEqual({ok: true, value: 1});
        expect(second).toEqual({ok: true, value: 2});
        expect(handle.isLoaded()).toBe(true);
        expect(create).toHaveBeenCalledTimes(2);
        expect(handle.preload()).toMatchObject({type: 'coldSingle'});
        expect(create).toHaveBeenCalledTimes(2);
    });

    it('wraps createLazySingleBackgroundHandler and createLazyBackgroundHandlers with failure recovery and missing-type guard', async () => {
        const single = createLazySingleBackgroundHandler('one', () => ({
            type: 'one',
            handle: async () => 'single-ok',
        }));
        expect(await single.handle({type: 'one'}, {})).toBe('single-ok');

        let failedOnce = false;
        const createFamily = vi.fn(() => {
            if (!failedOnce) {
                failedOnce = true;
                throw new Error('family init failed');
            }
            return [{type: 'a', handle: async () => 'result-a'}];
        });
        const handlers = createLazyBackgroundHandlers(['a', 'missing'], createFamily);
        expect(handlers.map(h => h.type)).toEqual(['a', 'missing']);
        expect(createFamily).not.toHaveBeenCalled();

        expect(() => handlers[0]!.handle({type: 'a'}, {})).toThrow('family init failed');
        expect(await handlers[0]!.handle({type: 'a'}, {})).toBe('result-a');
        expect(() => handlers[1]!.handle({type: 'missing'}, {})).toThrow('Lazy background handler not found for message type: missing');
        expect(createFamily).toHaveBeenCalledTimes(2);
    });

    it('tracks one-shot pending cloud auto-sync alarms without double-consuming', () => {
        expect(consumePendingCloudAutoSyncAlarm('fluentread-cloud-auto-sync:test')).toBe(false);
        markPendingCloudAutoSyncAlarm('fluentread-cloud-auto-sync:test');
        expect(consumePendingCloudAutoSyncAlarm('fluentread-cloud-auto-sync:test')).toBe(true);
        expect(consumePendingCloudAutoSyncAlarm('fluentread-cloud-auto-sync:test')).toBe(false);
    });
});

describe('Wave 2B–3: Background SW static cold-import hygiene & alarm bridge', () => {
    it('uses zero MV3-disallowed dynamic import() in SW boot files while wiring deferred instantiation and stream Port hooks', () => {
        for (const swFile of [
            'src/app/background/lazyMessageHandlers.ts',
            'src/app/background/configMessageHandlers.ts',
            'src/app/background/messageRuntime.ts',
            'src/app/background/maintenanceRuntime.ts',
        ]) {
            const stripped = readSource(swFile).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, '');
            expect(stripped, swFile).not.toMatch(/\bimport\s*\(/u);
        }

        const configHandlers = readSource('src/app/background/configMessageHandlers.ts');
        expect(configHandlers).toContain('createLazySingleBackgroundHandlerHandle');
        expect(configHandlers).toContain('createLazySingleBackgroundHandler');

        const messageRuntime = readSource('src/app/background/messageRuntime.ts');
        expect(messageRuntime).toContain('createLazySingleBackgroundHandler');
        expect(messageRuntime).toContain('createLazyBackgroundHandlers');
        expect(messageRuntime).toContain('createTranslationPageContextRegistry');
        expect(messageRuntime).toContain('createTranslationPageContextRegisterHandler');
        expect(messageRuntime).toContain('createTranslationStreamPortHandler');
    });

    it('lazy-loads cloud auto-sync runtimes on cold alarm wake and clears pending mark on preload failure', async () => {
        vi.resetModules();
        const alarmListeners: Array<(alarm: {name?: string}) => void> = [];
        const webDavFactory = vi.fn(() => {
            expect(consumePendingCloudAutoSyncAlarm('fluentread-cloud-auto-sync')).toBe(true);
            return {type: 'webDavConfigBackup', handle: vi.fn()};
        });
        const gistFactory = vi.fn(() => {
            throw new Error('gist preload boom');
        });
        vi.stubGlobal('browser', {
            runtime: {id: 'ext', getURL: (p: string) => `chrome-extension://ext${p}`},
            alarms: {onAlarm: {addListener: (fn: (alarm: {name?: string}) => void) => alarmListeners.push(fn)}},
        });
        vi.doMock('@/src/services/config/store', () => ({
            config: {uiLanguageSetupCompleted: true},
            configReady: Promise.resolve(),
            configHistoryReady: Promise.resolve(),
            getConfigRevision: () => 1,
            prepareConfigSaveRequest: vi.fn(),
            prepareConfigPatchRequest: vi.fn(),
            saveConfig: vi.fn(),
            subscribeConfig: vi.fn(() => () => {}),
            incrementConfigCount: vi.fn(),
            applyConfigHistoryAction: vi.fn(),
        }));
        vi.doMock('@/src/services/config/autoBackupStore', () => ({
            configAutoBackupsReady: Promise.resolve(),
            restoreConfigAutoBackup: vi.fn(),
        }));
        vi.doMock('@/src/platform/storage/configStorageRuntime', () => ({
            configStorage: {getItem: vi.fn()},
        }));
        vi.doMock('@/src/app/background/googleDriveSyncRuntime', () => ({createGoogleDriveSyncRuntime: vi.fn()}));
        vi.doMock('@/src/app/background/oneDriveSyncRuntime', () => ({createOneDriveSyncRuntime: vi.fn()}));
        vi.doMock('@/src/app/background/dropboxSyncRuntime', () => ({createDropboxSyncRuntime: vi.fn()}));
        vi.doMock('@/src/app/background/browserSyncRuntime', () => ({createBrowserSyncRuntime: vi.fn()}));
        vi.doMock('@/src/app/background/fluentReadCloudRuntime', () => ({createFluentReadCloudRuntime: vi.fn()}));
        vi.doMock('@/src/app/background/webDavBackupRuntime', () => ({createWebDavBackupRuntime: webDavFactory}));
        vi.doMock('@/src/app/background/githubGistSyncRuntime', () => ({createGitHubGistSyncRuntime: gistFactory}));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        const [{createConfigBackgroundHandlers}, lazyMod] = await Promise.all([
            import('@/src/app/background/configMessageHandlers'),
            import('@/src/app/background/lazyMessageHandlers'),
        ]);
        webDavFactory.mockImplementation(() => {
            expect(lazyMod.consumePendingCloudAutoSyncAlarm('fluentread-cloud-auto-sync')).toBe(true);
            return {type: 'webDavConfigBackup', handle: vi.fn()};
        });
        createConfigBackgroundHandlers();
        expect(alarmListeners).toHaveLength(1);

        // Unrelated or malformed alarms are ignored
        alarmListeners[0]!({});
        alarmListeners[0]!({name: 'unrelated-alarm'});
        expect(webDavFactory).not.toHaveBeenCalled();

        // Matching cold alarm preloads WebDAV and sets pending mark
        alarmListeners[0]!({name: 'fluentread-cloud-auto-sync'});
        await vi.waitFor(() => expect(webDavFactory).toHaveBeenCalledOnce());

        // Second alarm while warm does not re-mark or re-load
        alarmListeners[0]!({name: 'fluentread-cloud-auto-sync'});
        expect(lazyMod.consumePendingCloudAutoSyncAlarm('fluentread-cloud-auto-sync')).toBe(false);
        expect(webDavFactory).toHaveBeenCalledOnce();

        // Preload failure warns and clears the pending mark
        alarmListeners[0]!({name: 'fluentread-cloud-auto-sync:github-gist'});
        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[FluentRead] 云自动同步运行时按需初始化失败', expect.any(Error)));
        expect(lazyMod.consumePendingCloudAutoSyncAlarm('fluentread-cloud-auto-sync:github-gist')).toBe(false);

        vi.doUnmock('@/src/services/config/store');
        vi.doUnmock('@/src/services/config/autoBackupStore');
        vi.doUnmock('@/src/platform/storage/configStorageRuntime');
        vi.doUnmock('@/src/app/background/googleDriveSyncRuntime');
        vi.doUnmock('@/src/app/background/oneDriveSyncRuntime');
        vi.doUnmock('@/src/app/background/dropboxSyncRuntime');
        vi.doUnmock('@/src/app/background/browserSyncRuntime');
        vi.doUnmock('@/src/app/background/fluentReadCloudRuntime');
        vi.doUnmock('@/src/app/background/webDavBackupRuntime');
        vi.doUnmock('@/src/app/background/githubGistSyncRuntime');
    });

    it('replays pending cold-wake cloud auto-sync alarms inside cloudSyncRuntimeSupport and fluentReadCloudRuntime', async () => {
        vi.resetModules();
        const runScheduled = vi.fn(async () => ({}));
        const runAutoSync = vi.fn(async () => true);
        const browserStub = {
            runtime: {id: 'ext', getURL: (p: string) => `chrome-extension://ext${p}`},
            storage: {session: undefined},
            alarms: {onAlarm: {addListener: vi.fn()}, get: vi.fn(), create: vi.fn(), clear: vi.fn()},
        };
        vi.stubGlobal('browser', browserStub);
        vi.doMock('webextension-polyfill', () => ({default: browserStub}));
        vi.doMock('@/src/platform/storage/configStorageRuntime', () => ({
            configStorage: {getItem: vi.fn(async () => null), setItem: vi.fn(async () => undefined)},
        }));
        vi.doMock('@/src/services/config/store', () => ({
            config: {uiLanguageSetupCompleted: true},
            configReady: Promise.resolve(),
            prepareHydratedConfigForExport: vi.fn(async () => ({})),
            saveConfig: vi.fn(async () => undefined),
        }));
        vi.doMock('@/src/features/vocabulary/repository', () => ({vocabularyBook: {}}));
        vi.doMock('@/src/features/vocabulary/materialRepository', () => ({MaterialRepository: class {}}));
        vi.doMock('@/src/platform/storage/personalCorrectionRepository', () => ({PersonalCorrectionRepository: class {}}));
        vi.doMock('@/src/services/config/cloudAutoSync', () => ({
            cloudAutoSyncAlarmName: (p: string) => (p === 'webdav' ? 'fluentread-cloud-auto-sync' : `fluentread-cloud-auto-sync:${p}`),
            cloudAutoSyncClientId: (p: string) => `client:${p}`,
            cloudAutoSyncStateKey: (p: string) => `local:auto:${p}`,
            createCloudAutoSync: () => ({
                install: vi.fn(async () => undefined),
                runScheduled,
            }),
        }));
        vi.doMock('@/src/services/config/fluentReadCloudSync', () => ({
            checkFirefoxPiiDataCollectionConsent: vi.fn(async () => true),
            createFluentReadCloudSync: () => ({
                installAutoSync: vi.fn(async () => undefined),
                runAutoSync,
            }),
        }));
        vi.doMock('@/src/app/background/handlers/fluentReadCloudSync', () => ({
            createFluentReadCloudSyncHandler: () => ({type: 'fluentReadCloudSync', handle: vi.fn()}),
        }));

        const lazyMod = await import('@/src/app/background/lazyMessageHandlers');
        const {installCloudAutoSyncRuntime} = await import('@/src/app/background/cloudSyncRuntimeSupport');
        const {createFluentReadCloudRuntime} = await import('@/src/app/background/fluentReadCloudRuntime');

        lazyMod.markPendingCloudAutoSyncAlarm('fluentread-cloud-auto-sync');
        installCloudAutoSyncRuntime({
            provider: 'webdav',
            service: {prepare: vi.fn(), commit: vi.fn(), cancel: vi.fn()},
            passphrases: {resolveForSync: vi.fn()} as never,
            isAvailable: async () => true,
        });
        await vi.waitFor(() => expect(runScheduled).toHaveBeenCalledOnce());

        lazyMod.markPendingCloudAutoSyncAlarm('fluentread-cloud-sync-auto');
        createFluentReadCloudRuntime({run: (fn) => fn()});
        await vi.waitFor(() => expect(runAutoSync).toHaveBeenCalledOnce());

        for (const mod of [
            'webextension-polyfill',
            '@/src/platform/storage/configStorageRuntime',
            '@/src/services/config/store',
            '@/src/features/vocabulary/repository',
            '@/src/features/vocabulary/materialRepository',
            '@/src/platform/storage/personalCorrectionRepository',
            '@/src/services/config/cloudAutoSync',
            '@/src/services/config/fluentReadCloudSync',
            '@/src/app/background/handlers/fluentReadCloudSync',
        ]) {
            vi.doUnmock(mod);
        }
    });

    it('invokes lazily imported cleanupLegacyTesseractArtifacts when legacy base cleanup runs', async () => {
        vi.resetModules();
        const ocrCleanup = vi.fn(async () => undefined);
        const highlightCleanup = vi.fn(async () => true);
        const browserStub = {
            storage: {local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)}},
        };
        vi.stubGlobal('browser', browserStub);
        vi.doMock('webextension-polyfill', () => ({default: browserStub}));
        vi.doMock('@/src/services/config/autoBackupStore', () => ({
            captureConfigAutoBackup: vi.fn(),
            configAutoBackupsReady: Promise.resolve(),
            getConfigAutoBackupsLastSavedAt: vi.fn(),
            getConfigAutoBackupsSnapshot: vi.fn(),
        }));
        vi.doMock('@/src/app/translation/runtime', () => ({cleanupTranslationCache: vi.fn()}));
        vi.doMock('@/src/features/image-translation/adapters/legacyOcrCleanup', () => ({
            cleanupLegacyTesseractArtifacts: ocrCleanup,
        }));
        vi.doMock('@/src/features/information-highlight/services/legacyModelCleanup', () => ({
            cleanupLegacyInformationHighlightModels: highlightCleanup,
        }));

        const {installBackgroundMaintenance} = await import('@/src/app/background/maintenanceRuntime');
        installBackgroundMaintenance();
        await vi.waitFor(() => expect(ocrCleanup).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(highlightCleanup).toHaveBeenCalledOnce());

        vi.doUnmock('webextension-polyfill');
        vi.doUnmock('@/src/services/config/autoBackupStore');
        vi.doUnmock('@/src/app/translation/runtime');
        vi.doUnmock('@/src/features/image-translation/adapters/legacyOcrCleanup');
        vi.doUnmock('@/src/features/information-highlight/services/legacyModelCleanup');
    });
});

describe('Wave 2B–3: Userscript size relief, cs-text-processing split, and dynamic Vitest workers', () => {
    it('provides extension-only userscript aliases and safe no-op capability stubs', async () => {
        const findPatterns = userscriptAliases.map(alias => String(alias.find));
        expect(findPatterns.some(pattern => pattern.includes('LocalTtsSettings'))).toBe(true);
        expect(findPatterns.some(pattern => pattern.includes('ToolbarClickSetting'))).toBe(true);
        expect(findPatterns.some(pattern => pattern.includes('readerArticleCapture'))).toBe(true);
        expect(findPatterns.some(pattern => pattern.includes('arxivHtmlPaperOverlay'))).toBe(true);
        expect(findPatterns.some(pattern => pattern.includes('readableExtractor'))).toBe(true);

        await expect(captureReaderArticle()).resolves.toBeNull();
        const unmountOverlay = mountArxivHtmlPaperOverlay();
        expect(typeof unmountOverlay).toBe('function');
        expect(unmountOverlay()).toBeUndefined();
        const index = extractArxivHtmlPaperIndex();
        expect(index.formulas.size).toBe(0);
        expect(index.citations.size).toBe(0);
        expect(index.bibliography.size).toBe(0);
        expect(index.acronyms.size).toBe(0);
        expect(extractLatexFromMathElement()).toBe('');
        await expect(loadReadablePageExtractor()).resolves.toBeNull();
    });

    it('separates shared-text-processing cleanly from shared-core without overlapping local files', () => {
        const core = SHARED_CONTENT_BRIDGE_TARGETS.find(t => t.entryName === 'shared-core');
        const textProc = SHARED_CONTENT_BRIDGE_TARGETS.find(t => t.entryName === 'shared-text-processing');
        expect(core).toBeDefined();
        expect(textProc).toBeDefined();
        const coreSet = new Set(core!.localFiles);
        for (const file of textProc!.localFiles ?? []) {
            expect(coreSet.has(file)).toBe(false);
        }
    });

    it('scales Vitest default max workers dynamically between 2 and 6 based on CPU parallelism', () => {
        expect(computeDefaultMaxWorkers(1)).toBe(2);
        expect(computeDefaultMaxWorkers(4)).toBe(2);
        expect(computeDefaultMaxWorkers(8)).toBe(4);
        expect(computeDefaultMaxWorkers(12)).toBe(6);
        expect(computeDefaultMaxWorkers(32)).toBe(6);
        expect(computeDefaultMaxWorkers(Number.NaN)).toBe(2);
        expect(DEFAULT_MAX_WORKERS).toBeGreaterThanOrEqual(2);
        expect(DEFAULT_MAX_WORKERS).toBeLessThanOrEqual(6);
    });
});
