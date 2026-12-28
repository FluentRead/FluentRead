/**
 * @file tests/popupZeroSwWake.test.ts
 * 文件职责：验证 PR 2（零 MV3 Service Worker 唤醒 PopupViewModelV1、后台 session 镜像、PopupPatchClient、延迟 tldts 与首绘后动态字体）的安全性、跨浏览器兼容与四维 100% 覆盖率。
 * 主要内容：覆盖非敏感视图模型投影与禁用凭据键拦截、后台最新胜出串行镜像及 configRev 单调不回退、Safari 缺失 storage.session 回退 popupBootstrap 且严禁写入 storage.local、嵌入 iframe 授权前阻断 session 读取与挂载、PopupPatchClient 字段级 CAS 与 pagehide 一次性 persistConfigBatch 交接、多级 TLD 只读匹配与写期 tldts 规范化/裸公共后缀拒收，以及 popupServicesLoader 按需加载。
 * 模块边界：所有浏览器存储、运行时消息与标签页能力通过受控端口注入，不依赖真实浏览器进程或网络。
 */

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {runInNewContext} from 'node:vm';
import {afterEach, describe, expect, it, vi} from 'vitest';

const browserMock = vi.hoisted(() => ({
    storage: {
        session: {
            get: vi.fn(async () => ({})),
        },
        onChanged: {
            addListener: vi.fn(),
            removeListener: vi.fn(),
        },
    },
    runtime: {
        sendMessage: vi.fn(async (): Promise<Record<string, unknown>> => ({success: true})),
        getManifest: vi.fn(() => ({version: '0.0.44'})),
    },
}));

vi.mock('webextension-polyfill', () => ({default: browserMock}));
vi.mock('@/src/services/config/store', () => ({
    config: {
        customOpenAIProviders: [],
        compositeTranslationProviders: [],
        customScriptProviders: [],
    },
    configReady: Promise.resolve(),
    subscribeConfig: vi.fn(() => () => {}),
    requestConfigPatch: vi.fn(async () => undefined),
    handoffPendingConfigPatches: vi.fn(async () => undefined),
}));

import {Config} from '@/src/core/config/model';
import {
    POPUP_BOOTSTRAP_MESSAGE_TYPE,
    POPUP_PERSIST_BATCH_MESSAGE,
    POPUP_PERSIST_MESSAGE,
    POPUP_VIEW_MODEL_STORAGE_KEY,
    applyPopupPatchToViewModel,
    clonePopupViewModel,
    createDefaultPopupViewModel,
    diffPopupPatch,
    findPopupQuickHotkeyConflict,
    isValidPopupViewModel,
    mergeExternalPopupViewModel,
    popupQuickActionKey,
    type PopupViewModelV1,
} from '@/src/core/config/popupViewModel';
import {
    createPopupViewModelMirror,
    projectPopupViewModel,
} from '@/src/app/background/popupViewModelMirror';
import {createPopupBootstrapHandler} from '@/src/app/background/handlers/configStorage';
import {
    createPopupVmClient,
    ensurePopupVmReady,
    getPopupVm,
    getPopupVmHydrationStatus,
    handoffPendingPopupPatches,
    refreshPopupVmFromBootstrap,
    requestPopupPatch,
    subscribePopupVm,
} from '@/src/app/popup/popupVmClient';
import {buildPopupServiceOptions, loadPopupServicesRuntime} from '@/src/app/popup/popupServicesLoader';
import {findMatchingSiteDomain} from '@/src/core/site-rules/subframeDomain';
import {createPopupPageActions} from '@/src/app/popup/pageActions';
import {isCustomOpenAIProviderId, isCustomScriptProviderId} from '@/src/core/config/catalog/services';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('PopupViewModelV1 security & pure contract (zero secrets)', () => {
    it('projects authoritative Config into strictly non-sensitive PopupViewModelV1 without tokens, headers, body, or count ops', () => {
        const cfg = new Config();
        cfg.on = true;
        cfg.uiLanguage = 'en-US';
        cfg.uiLanguageSetupCompleted = true;
        cfg.theme = 'dark';
        cfg.interfaceSkin = 'tactile';
        cfg.interfaceSkinMode = 'random-daily';
        cfg.interfaceFont = 'inter';
        cfg.animations = false;
        cfg.service = 'custom:private';
        cfg.translationSidepanelScope = 'window';
        cfg.selectionTranslatorMode = 'translation-only';
        cfg.selectionTranslatorModeBeforeDisable = 'translation-only';
        cfg.selectionTranslatorTrigger = 'unknown-trigger';
        cfg.style = 9999;
        cfg.customOpenAIProviders = [{
            id: 'custom:private',
            name: 'Private OpenAI',
            endpoint: 'https://secret-endpoint.internal/v1',
            models: ['gpt-4o-mini'],
        }];
        cfg.compositeTranslationProviders = [{
            id: 'composite:team',
            name: 'Team Router',
            strategy: 'smart',
            services: ['google', 'microsoft'],
        } as never];
        cfg.customScriptProviders = [{
            id: 'custom-script:my-js',
            name: 'My Script Provider',
            endpoint: 'https://script.example/translate',
            script: 'return text;',
        } as never];
        cfg.hoverTranslationService = 'composite:team';
        cfg.selectionTranslationService = 'custom-script:my-js';
        cfg.quickTranslationProfiles = [{
            id: 'p-hover',
            enabled: true,
            action: 'hover',
            hotkey: 'Alt+H',
            service: 'openai',
            model: '',
            targetLanguage: '',
            displayMode: 'inherit',
            fullPageMode: 'inherit',
        }, {
            id: 'p-full',
            enabled: true,
            action: 'full-page',
            hotkey: 'Alt+F',
            service: 'google',
            model: '',
            targetLanguage: '',
            displayMode: 'inherit',
            fullPageMode: 'inherit',
        }];
        cfg.token = {openai: 'sk-SUPER-SECRET-TOKEN', 'custom:private': 'sk-PRIVATE-KEY'};
        (cfg as unknown as Record<string, unknown>).deeplKey = 'deepl-secret';
        cfg.youdaoAppKey = 'youdao-secret-id';
        cfg.youdaoAppSecret = 'youdao-secret';
        cfg.tencentSecretId = 'tencent-id';
        cfg.tencentSecretKey = 'tencent-secret';
        cfg.customHeaders = {openai: [{name: 'Authorization', value: 'Bearer SECRET'}]} as never;
        cfg.customBody = {openai: '{"secret":"body"}'} as never;
        cfg.proxy = {openai: 'https://proxy.secret.internal'};
        (cfg as unknown as Record<string, unknown>).__fluentCountOperations = ['op-1', 'op-2'];

        const vm = projectPopupViewModel(cfg, 42, '0.0.44');
        expect(isValidPopupViewModel(vm, '0.0.44')).toBe(true);
        expect(isValidPopupViewModel(vm, '0.0.45')).toBe(false);
        expect(vm.configRev).toBe(42);
        expect(vm.providerSummaryModel).toBe('gpt-4o-mini');
        expect(vm.customProviderNames['custom:private']).toBe('Private OpenAI');
        expect(vm.customProviderNames['composite:team']).toBe('Team Router');
        expect(vm.customProviderNames['custom-script:my-js']).toBe('My Script Provider');
        expect(vm.serviceLabels['custom-script:my-js']).toBe('My Script Provider');
        expect(vm.styleLabel).toBe('默认样式');
        expect(vm.selectionTriggerLabel).toBe('显示图标');

        // Strictly zero sensitive data anywhere in serialized JSON
        const serialized = JSON.stringify(vm);
        for (const forbidden of [
            'sk-SUPER-SECRET-TOKEN',
            'sk-PRIVATE-KEY',
            'deepl-secret',
            'youdao-secret',
            'tencent-secret',
            'secret-endpoint.internal',
            'Bearer SECRET',
            'proxy.secret.internal',
            '__fluentCountOperations',
            'customHeaders',
            'customBody',
            'customOpenAIProviders',
        ]) {
            expect(serialized).not.toContain(forbidden);
        }

        // Disabled service warning sentinel & invalid rev / theme / selection mode fallbacks
        const disabledCfg = new Config();
        disabledCfg.service = 'openai';
        disabledCfg.disabledTranslationServices = ['openai'];
        disabledCfg.theme = 'unexpected' as never;
        disabledCfg.selectionTranslatorMode = 'invalid' as never;
        disabledCfg.selectionTranslatorModeBeforeDisable = 'invalid' as never;
        disabledCfg.translationOnlyDomains = undefined as never;
        const disabledVm = projectPopupViewModel(disabledCfg, -5, '0.0.44');
        expect(disabledVm.credentialWarning).toBe('__SERVICE_DISABLED__');
        expect(disabledVm.configRev).toBe(0);
        expect(disabledVm.theme).toBe('auto');
        expect(disabledVm.selectionTranslatorMode).toBe('bilingual');
        expect(disabledVm.selectionTranslatorModeBeforeDisable).toBe('bilingual');

        // Custom provider with empty name falls back to serviceId in serviceLabels
        const emptyNameCfg = new Config();
        emptyNameCfg.service = 'custom:noname';
        emptyNameCfg.customOpenAIProviders = [{
            id: 'custom:noname',
            name: '',
            endpoint: 'https://example.test/v1',
            models: [],
        }];
        const emptyNameVm = projectPopupViewModel(emptyNameCfg, 1, '0.0.44');
        expect(emptyNameVm.serviceLabels['custom:noname']).toBe('custom:noname');
        expect(emptyNameVm.providerSummaryModel).toBe('');
    });

    it('rejects malformed or secret-leaking payloads in isValidPopupViewModel and handles patch diff/apply/merge/hotkey conflict', () => {
        const base = createDefaultPopupViewModel('0.0.44');
        expect(isValidPopupViewModel(base, '0.0.44')).toBe(true);
        expect(isValidPopupViewModel(null)).toBe(false);
        expect(isValidPopupViewModel([])).toBe(false);
        expect(isValidPopupViewModel({...base, token: {openai: 'sk-leak'}})).toBe(false);
        expect(isValidPopupViewModel({...base, apiKeys: {openai: ['sk-leak']}})).toBe(false);
        expect(isValidPopupViewModel({...base, secret: 'top-secret'})).toBe(false);
        expect(isValidPopupViewModel({...base, privacyProtectionSecretTerms: ['ssn']})).toBe(false);
        expect(isValidPopupViewModel({...base, requestHeaderRules: []})).toBe(false);
        expect(isValidPopupViewModel({...base, compositeTranslationProviders: []})).toBe(false);
        expect(isValidPopupViewModel({...base, unexpectedExtraKey: true})).toBe(false);
        expect(isValidPopupViewModel({...base, customHeaders: {}})).toBe(false);
        expect(isValidPopupViewModel({...base, __fluentCountOperations: []})).toBe(false);
        expect(isValidPopupViewModel({...base, v: 2})).toBe(false);
        expect(isValidPopupViewModel({...base, extVersion: 123})).toBe(false);
        expect(isValidPopupViewModel({...base, configRev: -1})).toBe(false);
        expect(isValidPopupViewModel({...base, on: 'yes'})).toBe(false);
        expect(isValidPopupViewModel({...base, popupModuleOrder: [123]})).toBe(false);
        expect(isValidPopupViewModel({...base, interfaceVisibility: null})).toBe(false);
        expect(isValidPopupViewModel({...base, popupInlineToolVisibility: null})).toBe(false);
        expect(isValidPopupViewModel({...base, popupInlineToolVisibility: {...base.popupInlineToolVisibility, highlight: 'no'}})).toBe(false);
        expect(isValidPopupViewModel({...base, serviceLabels: {openai: 42}})).toBe(false);
        expect(isValidPopupViewModel({...base, serviceLabels: null})).toBe(false);
        expect(isValidPopupViewModel({...base, quickTranslationProfiles: [null]})).toBe(false);
        expect(isValidPopupViewModel({...base, quickTranslationProfiles: [{id: 'x', enabled: true, action: 'invalid', hotkey: 'Alt+A', service: 'google', model: '', serviceAvailable: true}]})).toBe(false);

        // diffPopupPatch & applyPopupPatchToViewModel
        expect(diffPopupPatch(base, {})).toBeNull();
        expect(diffPopupPatch(base, {to: undefined})).toBeNull();
        expect(diffPopupPatch(base, clonePopupViewModel(base))).toBeNull();
        const diff = diffPopupPatch(base, {to: 'en', alwaysTranslateDomains: ['example.com']});
        expect(diff).toEqual({
            changes: {to: 'en', alwaysTranslateDomains: ['example.com']},
            expected: {to: 'zh-Hans', alwaysTranslateDomains: []},
        });
        const applied = applyPopupPatchToViewModel(base, {...diff!.changes, from: undefined});
        expect(applied.to).toBe('en');
        expect(applied.alwaysTranslateDomains).toEqual(['example.com']);
        expect(diffPopupPatch(applied, {alwaysTranslateDomains: ['example.com']})).toBeNull();

        // mergeExternalPopupViewModel: rejects stale rev, preserves pending fields
        const local = {...applied, configRev: 5, display: 0};
        expect(mergeExternalPopupViewModel(local, {...base, configRev: 4}, new Set())).toBeNull();
        const incoming: PopupViewModelV1 = {...base, configRev: 6, to: 'ja', display: 1, count: 99};
        const mergedNoPending = mergeExternalPopupViewModel(local, incoming, new Set());
        expect(mergedNoPending).toMatchObject({configRev: 6, to: 'ja', display: 1, count: 99});
        const mergedWithPending = mergeExternalPopupViewModel(local, incoming, new Set(['display']));
        expect(mergedWithPending).toMatchObject({configRev: 6, to: 'ja', display: 0, count: 99});

        // Quick hotkey conflict & action key
        expect(popupQuickActionKey('full-page')).toBe('fullPage');
        expect(popupQuickActionKey('hover')).toBe('hover');
        expect(popupQuickActionKey('section')).toBe('section');
        const profiles = [{
            id: 'p1',
            enabled: true,
            action: 'full-page' as const,
            hotkey: 'Alt+T',
            service: 'google',
            model: '',
            serviceAvailable: true,
        }];
        expect(findPopupQuickHotkeyConflict(profiles, 'none')).toBeUndefined();
        expect(findPopupQuickHotkeyConflict(profiles, 'Alt+T')?.id).toBe('p1');
        expect(findPopupQuickHotkeyConflict(profiles, 'Alt+Z')).toBeUndefined();

        // Pure provider ID predicates in catalog/services
        expect(isCustomOpenAIProviderId('custom')).toBe(true);
        expect(isCustomOpenAIProviderId('custom:abc_1')).toBe(true);
        expect(isCustomOpenAIProviderId('custom:')).toBe(false);
        expect(isCustomOpenAIProviderId(123)).toBe(false);
        expect(isCustomScriptProviderId('custom-script:s1')).toBe(true);
        expect(isCustomScriptProviderId('custom-script:')).toBe(false);
        expect(isCustomScriptProviderId(null)).toBe(false);
    });
});

describe('Background PopupViewModelMirror & popupBootstrap handler', () => {
    it('updates storage.session on all write paths, coalesces latest-wins, never regresses configRev, and warns safely on session failure', async () => {
        let currentCfg = new Config();
        let currentRev = 1;
        let subscriber: ((cfg: Config) => void) | undefined;
        let releaseReady!: () => void;
        const ready = new Promise<void>(resolve => {releaseReady = resolve;});
        let releaseFirstWrite!: () => void;
        const firstWriteGate = new Promise<void>(resolve => {releaseFirstWrite = resolve;});
        const writtenRevs: number[] = [];
        const warn = vi.fn();
        let writeCount = 0;

        const sessionStorage = {
            set: vi.fn(async (items: Record<string, unknown>) => {
                const vm = items[POPUP_VIEW_MODEL_STORAGE_KEY] as PopupViewModelV1;
                writeCount += 1;
                if (writeCount === 1) await firstWriteGate;
                if (writeCount === 3) throw new Error('quota');
                writtenRevs.push(vm.configRev);
            }),
        };

        const mirror = createPopupViewModelMirror({
            ready,
            getConfig: () => currentCfg,
            getRevision: () => currentRev,
            subscribe: (fn) => {
                subscriber = fn;
                return () => {subscriber = undefined;};
            },
            getExtVersion: () => '0.0.44',
            sessionStorage,
            warn,
        });

        // Pre-ready subscription updates are ignored until ready resolves
        subscriber?.(currentCfg);
        expect(sessionStorage.set).not.toHaveBeenCalled();

        // Ready triggers initial write (rev 1)
        releaseReady();
        await vi.waitFor(() => expect(sessionStorage.set).toHaveBeenCalledTimes(1));

        // While write 1 is in flight, rev 2 then rev 3 arrive -> coalesced to rev 3 (rev 2 dropped), stale rev 2 ignored
        currentRev = 2;
        subscriber?.(currentCfg);
        currentRev = 3;
        subscriber?.(currentCfg);
        currentRev = 2;
        subscriber?.(currentCfg);

        releaseFirstWrite();
        await vi.waitFor(() => expect(writtenRevs).toEqual([1, 3]));

        // Regressing revision (< lastWrittenRev 3) is ignored
        currentRev = 2;
        subscriber?.(currentCfg);
        await Promise.resolve();
        expect(sessionStorage.set).toHaveBeenCalledTimes(2);

        // Session set failure warns without throwing
        currentRev = 4;
        await mirror.syncNow();
        expect(warn).toHaveBeenCalledOnce();
        expect(mirror.projectCurrent().configRev).toBe(4);

        // Concurrent scheduleWrite(olderRev) while a newer write (rev 6) is in flight MUST NOT overwrite rev 6 after it resolves
        let releaseRev6!: () => void;
        const rev6Gate = new Promise<void>(resolve => {releaseRev6 = resolve;});
        const raceRevs: number[] = [];
        sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
            const vm = items[POPUP_VIEW_MODEL_STORAGE_KEY] as PopupViewModelV1;
            if (vm.configRev === 6 && raceRevs.length === 0) await rev6Gate;
            raceRevs.push(vm.configRev);
        });
        currentRev = 6;
        subscriber?.(currentCfg);
        await vi.waitFor(() => expect(sessionStorage.set).toHaveBeenCalled());
        currentRev = 5;
        subscriber?.(currentCfg);
        releaseRev6();
        await vi.waitFor(() => expect(raceRevs).toEqual([6]));
        // Same-rev update (rev 6 again) writes cleanly without regressing lastWrittenRev
        currentRev = 6;
        await mirror.syncNow();
        expect(raceRevs).toEqual([6, 6]);

        // Disposed mirror stops writing
        mirror.dispose();
        currentRev = 7;
        subscriber?.(currentCfg);
        expect(raceRevs).toEqual([6, 6]);

        // Ready rejection & pre-disposed ready settle cleanly without unhandled rejection
        const disposedEarly = createPopupViewModelMirror({
            ready: Promise.resolve(),
            getConfig: () => currentCfg,
            getRevision: () => 1,
            subscribe: () => () => {},
            getExtVersion: () => '0.0.44',
            sessionStorage: {set: vi.fn()},
        });
        disposedEarly.dispose();
        const rejectedMirror = createPopupViewModelMirror({
            ready: Promise.reject(new Error('boot failed')),
            getConfig: () => currentCfg,
            getRevision: () => 1,
            subscribe: () => () => {},
            getExtVersion: () => '0.0.44',
            sessionStorage: {set: vi.fn()},
        });
        await Promise.resolve();
        rejectedMirror.dispose();
    });

    it('Safari without storage.session never writes storage.local and serves single popupBootstrap IPC only to extension senders', async () => {
        const localSet = vi.fn();
        vi.stubGlobal('browser', {storage: {local: {set: localSet}}});

        const cfg = new Config();
        cfg.uiLanguageSetupCompleted = true;
        const mirror = createPopupViewModelMirror({
            ready: Promise.resolve(),
            getConfig: () => cfg,
            getRevision: () => 7,
            subscribe: () => () => {},
            getExtVersion: () => '0.0.44',
            sessionStorage: undefined,
        });

        const handler = createPopupBootstrapHandler({
            ready: Promise.resolve(),
            getPopupViewModel: () => mirror.syncNow(),
            isExtensionUrl: (url) => url.startsWith('chrome-extension://ext-id/'),
        });

        expect(handler.type).toBe(POPUP_BOOTSTRAP_MESSAGE_TYPE);
        await expect(handler.handle({type: POPUP_BOOTSTRAP_MESSAGE_TYPE}, {
            sender: {url: 'https://evil.example/'},
        })).rejects.toThrow('无权读取菜单视图模型');
        await expect(handler.handle({type: POPUP_BOOTSTRAP_MESSAGE_TYPE}, {
            sender: {},
        })).rejects.toThrow('无权读取菜单视图模型');

        const response = await handler.handle({type: POPUP_BOOTSTRAP_MESSAGE_TYPE}, {
            sender: {url: 'chrome-extension://ext-id/popup.html'},
        }) as {success: boolean; vm: PopupViewModelV1};
        expect(response.success).toBe(true);
        expect(response.vm.configRev).toBe(7);
        expect(localSet).not.toHaveBeenCalled();
        mirror.dispose();
    });
});

describe('PopupVmClient & PopupPatchClient (zero-SW-wake hit, Safari fallback, CAS & pagehide batch handoff)', () => {
    it('hydrates directly from warm storage.session hit with ZERO runtime.sendMessage calls and merges storage.onChanged while preserving pending fields', async () => {
        const warmVm: PopupViewModelV1 = {
            ...createDefaultPopupViewModel('0.0.44'),
            configRev: 10,
            uiLanguageSetupCompleted: true,
            to: 'en',
        };
        let storageListener: ((value: unknown) => void) | undefined;
        let resolvePatch!: (value: unknown) => void;
        const sendMessage = vi.fn(() => new Promise(resolve => {resolvePatch = resolve;}));

        const client = createPopupVmClient({
            readPrestartedSessionVm: () => Promise.resolve({[POPUP_VIEW_MODEL_STORAGE_KEY]: warmVm}),
            subscribeSessionVm: (fn) => {
                storageListener = fn;
                return () => {storageListener = undefined;};
            },
            sendMessage,
            getExtVersion: () => '0.0.44',
            createClientId: () => 'popup:test-1',
        });

        const observed: PopupViewModelV1[] = [];
        const unsub = client.subscribe(vm => observed.push(vm));
        expect(client.getHydrationStatus()).toBe('loading');
        await client.ready;
        // Calling ensureReady() a second time returns the cached readyPromise immediately
        await client.ensureReady();
        expect(client.getHydrationStatus()).toBe('ready');
        expect(sendMessage).not.toHaveBeenCalled();
        expect(client.vm.to).toBe('en');

        // Empty patch & handoff send ZERO messages
        await client.requestPatch({to: 'en'});
        await client.handoffPendingPatches();
        expect(sendMessage).not.toHaveBeenCalled();

        // Start a patch (`display: 0`) and queue a second patch (`autoTranslate: true`)
        const p1 = client.requestPatch({display: 0});
        const p2 = client.requestPatch({autoTranslate: true});
        expect(client.vm.display).toBe(0);
        expect(client.vm.autoTranslate).toBe(true);
        expect(sendMessage).toHaveBeenCalledWith({
            type: POPUP_PERSIST_MESSAGE,
            mode: 'patch',
            config: {display: 0},
            expected: {display: 1},
            clientId: 'popup:test-1',
            sequence: 1,
            baseRevision: 10,
        });

        // External storage.onChanged arrives while p1 & p2 are in-flight:
        // stale rev 9 ignored, same rev 10 updates without advancing baseRevision, rev 11 updates count=55 while preserving pending display=0 & autoTranslate=true
        storageListener?.({...warmVm, configRev: 9, count: 1});
        expect(client.vm.count).toBe(0);
        storageListener?.({...warmVm, configRev: 10, count: 22});
        expect(client.vm.count).toBe(22);
        storageListener?.({...warmVm, configRev: 11, count: 55, display: 1, autoTranslate: false});
        expect(client.vm.count).toBe(55);
        expect(client.vm.display).toBe(0);
        expect(client.vm.autoTranslate).toBe(true);
        // Invalid payload ignored
        storageListener?.({v: 999});

        // Synchronous pagehide handoff emits single persistConfigBatch containing active + queued patches
        const batchSender = vi.fn(async () => ({success: true}));
        await client.handoffPendingPatches(batchSender);
        expect(batchSender).toHaveBeenCalledWith({
            type: POPUP_PERSIST_BATCH_MESSAGE,
            clientId: 'popup:test-1',
            patches: [
                {sequence: 1, config: {display: 0}, expected: {display: 1}},
                {sequence: 2, config: {autoTranslate: true}, expected: {autoTranslate: false}},
            ],
        });

        // Confirm p1 (rev 12), then reject p2 with explicit error and verify rejection path
        const nextPromise = new Promise(resolve => {
            sendMessage.mockImplementationOnce(() => nextPromise);
            resolvePatch({success: true, revision: 12});
            queueMicrotask(() => resolve({success: false, error: 'CAS mismatch'}));
        });
        await p1;
        await expect(p2).rejects.toThrow('CAS mismatch');
        // After p2 rejects, optimistic autoTranslate=true rolls back to committed false and notifies subscribers
        expect(client.vm.autoTranslate).toBe(false);
        expect(observed.at(-1)?.autoTranslate).toBe(false);

        // Rollback preserves still-queued patches when an in-flight patch fails
        let failFirst!: (value: unknown) => void;
        sendMessage.mockImplementationOnce(() => new Promise(resolve => {failFirst = resolve;}));
        sendMessage.mockImplementationOnce(async () => ({success: true, revision: 13}));
        const q1 = client.requestPatch({to: 'es'});
        const q2 = client.requestPatch({autoTranslate: true});
        expect(client.vm.to).toBe('es');
        expect(client.vm.autoTranslate).toBe(true);
        failFirst({success: false, error: 'rejected'});
        await expect(q1).rejects.toThrow('rejected');
        await q2;
        expect(client.vm.to).toBe('en');
        expect(client.vm.autoTranslate).toBe(true);

        // Also cover rejection when response has no error message, sender throws Error, and sender throws non-Error;
        // retrying the same draft afterwards still sends the patch instead of being dropped as "already synced"
        sendMessage.mockImplementationOnce(async () => ({success: false}));
        await expect(client.requestPatch({to: 'fr'})).rejects.toThrow('Popup configuration save failed');
        expect(client.vm.to).toBe('en');
        sendMessage.mockImplementationOnce(async () => ({success: true, revision: 14}));
        await client.requestPatch({to: 'fr'});
        expect(client.vm.to).toBe('fr');
        sendMessage.mockImplementationOnce(async () => {throw new Error('explicit error');});
        await expect(client.requestPatch({to: 'de'})).rejects.toThrow('explicit error');
        expect(client.vm.to).toBe('fr');
        sendMessage.mockImplementationOnce(() => Promise.reject('transport closed'));
        await expect(client.requestPatch({to: 'ja'})).rejects.toThrow('Popup configuration save failed');
        expect(client.vm.to).toBe('fr');

        // Cover raw VM (unkeyed) from prestarted session read & non-advancing revision ack
        const rawClient = createPopupVmClient({
            readPrestartedSessionVm: () => Promise.resolve(warmVm),
            sendMessage: vi.fn(async () => ({success: true, revision: 5})),
            getExtVersion: () => '0.0.44',
        });
        await rawClient.ensureReady();
        await rawClient.requestPatch({to: 'ko'});
        expect(rawClient.vm.configRev).toBe(10);
        // Regression #1: subsequent ensureReady() returns the LATEST live snapshot (not stale initial pre-onboarding snapshot)
        const latestAfterPatch = await rawClient.ensureReady();
        expect(latestAfterPatch.to).toBe('ko');
        rawClient.dispose();

        // Regression #1 + #3: onboarding handoff & Safari no-storage.session refreshFromBootstrap
        let onChangedCb: ((val: unknown) => void) | undefined;
        const onboardingVm: PopupViewModelV1 = {
            ...createDefaultPopupViewModel('0.0.44'),
            configRev: 1,
            uiLanguageSetupCompleted: false,
            uiLanguage: 'zh-CN',
        };
        const refreshSender = vi.fn(async (msg: unknown) => {
            const record = msg as {type?: string};
            if (record.type === POPUP_BOOTSTRAP_MESSAGE_TYPE) {
                return {
                    success: true,
                    vm: {
                        ...onboardingVm,
                        configRev: 3,
                        uiLanguageSetupCompleted: true,
                        uiLanguage: 'en-US',
                        service: 'openai',
                        providerSummaryModel: 'gpt-4o',
                    },
                };
            }
            return {success: true, revision: 2};
        });
        const handoffClient = createPopupVmClient({
            readSessionVm: async () => ({[POPUP_VIEW_MODEL_STORAGE_KEY]: onboardingVm}),
            subscribeSessionVm: (fn) => {onChangedCb = fn; return () => {onChangedCb = undefined;};},
            sendMessage: refreshSender,
            getExtVersion: () => '0.0.44',
        });
        const initialSnap = await handoffClient.ensureReady();
        expect(initialSnap.uiLanguageSetupCompleted).toBe(false);
        await handoffClient.requestPatch({uiLanguageSetupCompleted: true, uiLanguage: 'en-US'});
        onChangedCb?.({...onboardingVm, configRev: 2, uiLanguageSetupCompleted: true, uiLanguage: 'en-US', count: 7});
        const postHandoffSnap = await handoffClient.ensureReady();
        expect(postHandoffSnap.uiLanguageSetupCompleted).toBe(true);
        expect(postHandoffSnap.uiLanguage).toBe('en-US');
        expect(postHandoffSnap.count).toBe(7);

        // Safari refreshFromBootstrap updates live VM and returns null safely on error or after dispose
        const refreshed = await handoffClient.refreshFromBootstrap();
        expect(refreshed).toMatchObject({configRev: 3, service: 'openai', providerSummaryModel: 'gpt-4o'});
        refreshSender.mockRejectedValueOnce(new Error('offline'));
        expect(await handoffClient.refreshFromBootstrap()).toBeNull();
        handoffClient.dispose();
        expect(await handoffClient.refreshFromBootstrap()).toBeNull();

        unsub();
        client.dispose();
        expect(storageListener).toBeUndefined();
    });

    it('falls back to single popupBootstrap IPC on session miss / version mismatch / missing storage.session, and marks blocked on failure', async () => {
        const freshVm: PopupViewModelV1 = {
            ...createDefaultPopupViewModel('0.0.44'),
            configRev: 3,
            uiLanguageSetupCompleted: true,
        };
        const sendMessage = vi.fn(async () => ({success: true, vm: freshVm}));
        const client = createPopupVmClient({
            readSessionVm: async () => ({[POPUP_VIEW_MODEL_STORAGE_KEY]: {...freshVm, extVersion: '0.0.43'}}),
            subscribeSessionVm: () => {throw new Error('storage listener unavailable');},
            sendMessage,
            getExtVersion: () => '0.0.44',
        });

        const resolved = await client.ensureReady();
        expect(resolved.configRev).toBe(3);
        expect(sendMessage).toHaveBeenCalledOnce();
        expect(sendMessage).toHaveBeenCalledWith({type: POPUP_BOOTSTRAP_MESSAGE_TYPE});
        client.dispose();

        // Missing readSessionVm & session read throwing -> fallback to popupBootstrap -> blocked on bad response
        const failingClient = createPopupVmClient({
            readPrestartedSessionVm: () => Promise.reject(new Error('session unavailable')),
            sendMessage: vi.fn(async () => ({success: false})),
            getExtVersion: () => '0.0.44',
        });
        await expect(failingClient.ensureReady()).rejects.toThrow('Popup configuration is not ready');
        expect(failingClient.getHydrationStatus()).toBe('blocked');

        // Fallback when crypto.randomUUID unavailable and sendMessage throws non-Error
        vi.stubGlobal('crypto', {});
        const nonErrorClient = createPopupVmClient({
            sendMessage: vi.fn(async () => {throw 'boom';}),
            getExtVersion: () => '0.0.44',
        });
        await expect(nonErrorClient.ensureReady()).rejects.toThrow('Popup configuration is not ready');
    });
});

describe('popup-startup.js & embedded iframe privacy boundary', () => {
    const startupSource = readFileSync(resolve(process.cwd(), 'public/popup-startup.js'), 'utf8');

    it('uses storage.session.get on top-level Chrome/Firefox without calling runtime.sendMessage (zero SW wake)', async () => {
        const warmVm = createDefaultPopupViewModel('0.0.44');
        const sendMessage = vi.fn();
        const sessionGet = vi.fn(async () => ({[POPUP_VIEW_MODEL_STORAGE_KEY]: warmVm}));
        const browserCtx: Record<string, unknown> = {
            browser: {storage: {session: {get: sessionGet}}, runtime: {sendMessage}},
        };
        runInNewContext(startupSource, browserCtx);
        expect(sessionGet).toHaveBeenCalledWith(POPUP_VIEW_MODEL_STORAGE_KEY);
        expect(sendMessage).not.toHaveBeenCalled();
        expect(await (browserCtx.__fluentReadPopupVmRead as Promise<unknown>)).toEqual(warmVm);

        // Chrome callback style storage.session.get
        const chromeGet = vi.fn((_key: string, cb: (res: Record<string, unknown>) => void) => cb({[POPUP_VIEW_MODEL_STORAGE_KEY]: warmVm}));
        const chromeCtx: Record<string, unknown> = {
            chrome: {storage: {session: {get: chromeGet}}, runtime: {sendMessage}},
        };
        runInNewContext(startupSource, chromeCtx);
        expect(chromeGet).toHaveBeenCalledOnce();
        expect(sendMessage).not.toHaveBeenCalled();
        expect(await (chromeCtx.__fluentReadPopupVmRead as Promise<unknown>)).toEqual(warmVm);
    });

    it('blocks BOTH storage.session.get AND popupStartup inside any embedded iframe', () => {
        const sessionGet = vi.fn();
        const sendMessage = vi.fn();
        const iframeCtx: Record<string, unknown> = {
            parent: {},
            browser: {storage: {session: {get: sessionGet}}, runtime: {sendMessage}},
        };
        runInNewContext(startupSource, iframeCtx);
        expect(sessionGet).not.toHaveBeenCalled();
        expect(sendMessage).not.toHaveBeenCalled();
        expect(iframeCtx).not.toHaveProperty('__fluentReadPopupVmRead');
        expect(iframeCtx).not.toHaveProperty('__fluentReadPopupWarmup');
    });
});

describe('Multi-label TLD read/write parity without eager tldts on Popup open', () => {
    it('matches configured multi-label TLD on read (news.bbc.co.uk -> bbc.co.uk), canonicalizes on write, and rejects bare public suffix github.io on write', async () => {
        expect(findMatchingSiteDomain('https://news.bbc.co.uk/article', ['bbc.co.uk'])).toBe('bbc.co.uk');
        expect(findMatchingSiteDomain('https://other.co.uk/', ['bbc.co.uk'])).toBeNull();
        expect(findMatchingSiteDomain('chrome://extensions', ['bbc.co.uk'])).toBeNull();
        expect(findMatchingSiteDomain('https://news.bbc.co.uk/', [123, 'invalid host', 'bbc.co.uk'])).toBe('bbc.co.uk');

        const cfg = new Config();
        cfg.alwaysTranslateDomains = ['bbc.co.uk'];
        const state = {tabId: null as number | null, url: '', domain: '', translated: false, busy: false, savingRule: false};
        const persisted: unknown[] = [];
        let tab = {id: 1, url: 'https://news.bbc.co.uk/world'};
        const actions = createPopupPageActions({
            state,
            config: () => cfg,
            active: () => true,
            warning: () => '',
            getTab: async () => tab,
            send: async () => ({status: 'success', isTranslated: false}),
            persistRule: async (patch) => {persisted.push(patch);},
            notice: vi.fn(),
            close: vi.fn(),
            translate: k => k,
            thunderbird: false,
        });

        await actions.hydrate();
        expect(state.domain).toBe('bbc.co.uk');

        // Unconfigured multi-label TLD subdomain canonicalizes to bbc.co.uk on write
        cfg.alwaysTranslateDomains = [];
        tab = {id: 2, url: 'https://sport.bbc.co.uk/football'};
        await actions.hydrate();
        expect(state.domain).toBe('sport.bbc.co.uk');
        await actions.setDisabled(true);
        expect(state.domain).toBe('bbc.co.uk');
        expect(persisted).toEqual([{disabledExtensionDomains: ['bbc.co.uk']}]);

        // Bare public suffix github.io is rejected on write without persisting (both setAlways and setDisabled)
        tab = {id: 3, url: 'https://github.io/'};
        await actions.hydrate();
        expect(state.domain).toBe('github.io');
        await actions.setAlways(true);
        expect(state.domain).toBe('');
        expect(persisted).toHaveLength(1);

        await actions.hydrate();
        expect(state.domain).toBe('github.io');
        await actions.setDisabled(true);
        expect(state.domain).toBe('');
        expect(persisted).toHaveLength(1);

        // Missing translationOnlyDomains and malformed http URL degrade safely to empty domain on read
        const prevTranslationOnly = cfg.translationOnlyDomains;
        (cfg as {translationOnlyDomains?: string[]}).translationOnlyDomains = undefined;
        tab = {id: 31, url: 'https://[invalid'};
        await actions.hydrate();
        expect(state.domain).toBe('');
        cfg.translationOnlyDomains = prevTranslationOnly;

        // Invalidation during lazy resolveCanonicalDomain aborts cleanly without persisting
        let failAfterChecks: number | null = null;
        let checks = 0;
        const cancelState = {tabId: null as number | null, url: '', domain: '', translated: false, busy: false, savingRule: false};
        const cancelPersist = vi.fn(async () => undefined);
        const cancelActions = createPopupPageActions({
            state: cancelState,
            config: () => cfg,
            active: () => failAfterChecks === null ? true : ++checks <= failAfterChecks,
            warning: () => '',
            getTab: async () => ({id: 4, url: 'https://sub.example.org/x'}),
            send: async () => ({status: 'success', isTranslated: false}),
            persistRule: cancelPersist,
            notice: vi.fn(),
            close: vi.fn(),
            translate: k => k,
            thunderbird: false,
        });
        await cancelActions.hydrate();
        // Allow beginRule (1), target() validation (2), and post-target check (3), then invalidate inside resolveCanonicalDomain (4)
        failAfterChecks = 3;
        await cancelActions.setAlways(true);
        expect(checks).toBeGreaterThanOrEqual(4);
        expect(cancelPersist).not.toHaveBeenCalled();
    });
});

describe('Lazy popupServicesLoader option builder', () => {
    it('builds localized service options including custom OpenAI and composite providers', () => {
        const cfg = new Config();
        cfg.customOpenAIProviders = [{
            id: 'custom:my-llm',
            name: 'My Custom LLM',
            endpoint: 'https://llm.example/v1',
            models: ['m1'],
        }];
        cfg.compositeTranslationProviders = [{
            id: 'composite:chain',
            name: 'Chain Router',
            strategy: 'sequential',
            services: ['google', 'microsoft'],
        } as never];
        const result = buildPopupServiceOptions(cfg, text => `L:${text}`);
        const customItem = result.find(item => item.value === 'custom:my-llm');
        const googleItem = result.find(item => item.value === 'google');
        expect(customItem?.label).toBe('My Custom LLM');
        expect(googleItem?.label).toBe('L:谷歌翻译');
        expect(result.every(item => !item.disabled)).toBe(true);
    });

    it('loads popupServicesRuntime lazily and delegates persistPatch/handoffPending through runtime.sendMessage', async () => {
        const runtime = await loadPopupServicesRuntime();
        await runtime.persistPatch({service: 'google'});
        await runtime.handoffPending();
        expect(typeof runtime.normalize).toBe('function');
        expect(typeof runtime.subscribe).toBe('function');
        expect(typeof runtime.buildServiceOptions).toBe('function');
    });

    it('exercises default popupVmClient singleton wrappers (storage.session hit + onChanged + patch + handoff)', async () => {
        const warmVm = {
            ...createDefaultPopupViewModel('0.0.44'),
            configRev: 5,
            uiLanguageSetupCompleted: true,
        };
        browserMock.storage.session.get.mockResolvedValueOnce({[POPUP_VIEW_MODEL_STORAGE_KEY]: warmVm});
        const vm = await ensurePopupVmReady();
        expect(vm.configRev).toBe(5);
        expect(getPopupVm().configRev).toBe(5);
        expect(getPopupVmHydrationStatus()).toBe('ready');
        const unsub = subscribePopupVm(() => {});
        // Exercise storage.onChanged listener registered on browserMock
        const handler = browserMock.storage.onChanged.addListener.mock.calls.at(-1)?.[0] as ((changes: Record<string, {newValue?: unknown}>, area: string) => void) | undefined;
        handler?.({otherKey: {newValue: 1}}, 'session');
        handler?.({[POPUP_VIEW_MODEL_STORAGE_KEY]: {newValue: {...warmVm, configRev: 6, count: 12}}}, 'local');
        handler?.({[POPUP_VIEW_MODEL_STORAGE_KEY]: {newValue: {...warmVm, configRev: 6, count: 12}}}, 'session');
        expect(getPopupVm().count).toBe(12);
        await requestPopupPatch({to: 'en'});
        await handoffPendingPopupPatches();
        browserMock.runtime.sendMessage.mockResolvedValueOnce({
            success: true,
            vm: {...warmVm, configRev: 7, service: 'deepseek'},
        });
        const singletonRefreshed = await refreshPopupVmFromBootstrap();
        expect(singletonRefreshed?.service).toBe('deepseek');
        unsub();

        // Exercise default singleton fallback branches when storage.session/onChanged are missing and getManifest returns empty or throws
        vi.resetModules();
        const prevSession = browserMock.storage.session;
        const prevOnChanged = browserMock.storage.onChanged;
        (browserMock.storage as {session?: unknown}).session = undefined;
        (browserMock.storage as {onChanged?: unknown}).onChanged = undefined;
        browserMock.runtime.getManifest.mockReturnValueOnce({version: ''});
        browserMock.runtime.sendMessage.mockResolvedValueOnce({
            success: true,
            vm: {...createDefaultPopupViewModel(''), configRev: 2, uiLanguageSetupCompleted: true},
        });
        try {
            const freshClientMod = await import('@/src/app/popup/popupVmClient');
            const fallbackVm = await freshClientMod.ensurePopupVmReady();
            expect(fallbackVm.configRev).toBe(2);
            freshClientMod.disposePopupVmClient();

            // Also cover getManifest throwing + onChanged cleanup via resetModules
            vi.resetModules();
            browserMock.storage.onChanged = prevOnChanged;
            browserMock.runtime.getManifest.mockImplementationOnce(() => {throw new Error('no manifest');});
            browserMock.runtime.sendMessage.mockResolvedValueOnce({
                success: true,
                vm: {...createDefaultPopupViewModel(''), configRev: 3, uiLanguageSetupCompleted: true},
            });
            const throwingMod = await import('@/src/app/popup/popupVmClient');
            await throwingMod.ensurePopupVmReady();
            throwingMod.disposePopupVmClient();
            expect(browserMock.storage.onChanged.removeListener).toHaveBeenCalled();
        } finally {
            browserMock.storage.session = prevSession;
            browserMock.storage.onChanged = prevOnChanged;
        }
    });
});
