/**
 * @file tests/contentLoaderGate.test.ts
 * 文件职责：验证内容脚本轻量门控层（loaderGate）的文档过滤、配置门控、驻留唤醒、消息无损转交与卸载清理契约。
 * 主要内容：覆盖非支持文档跳过、HTML/XHTML/PDF/纯文本放行、全局关闭与站点禁用驻留、storage.onChanged 与 configStorageChanged 唤醒、显式用户操作与在途消息排队转交、读取失败放行回退、userscript 直通以及上下文失效/离页清理。
 * 模块边界：仅测试 src/app/content/loaderGate.ts 与其公开契约，不启动真实浏览器或发起网络请求。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {ContentRuntimeMessageHandler} from '@/src/app/content/messageRuntime';
import {
    extractGateConfigSnapshot,
    isSiteDisabledInGate,
    shouldSkipContentDocument,
    startContentLoaderGate,
    type ContentRuntimeModule,
    type GateBrowserLike,
    type GateStorageChange,
} from '@/src/app/content/loaderGate';

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

function createFakeWindow(href?: string) {
    const listeners = new Map<string, Set<EventListener>>();
    return {
        ...(href === undefined ? {} : {location: {href}}),
        listeners,
        addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
            if (typeof listener !== 'function') return;
            const bucket = listeners.get(type) ?? new Set<EventListener>();
            bucket.add(listener);
            listeners.set(type, bucket);
        },
        removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
            if (typeof listener !== 'function') return;
            listeners.get(type)?.delete(listener);
        },
        dispatch(type: string, event: Event) {
            for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
        },
    };
}

function createFakeContext(options: {isInvalid?: boolean; returnDetach?: boolean} = {}) {
    const callbacks = new Set<() => void>();
    const detachSpy = vi.fn();
    const ctx = {
        isInvalid: options.isInvalid ?? false,
        onInvalidated: vi.fn((cb: () => void) => {
            callbacks.add(cb);
            if (options.returnDetach === false) return undefined;
            return () => {
                detachSpy();
                callbacks.delete(cb);
            };
        }),
    };
    return {
        ctx: ctx as unknown as ContentScriptContext,
        state: ctx,
        callbacks,
        detachSpy,
        invalidate() {
            ctx.isInvalid = true;
            for (const cb of [...callbacks]) cb();
        },
    };
}

function createFakeBrowser(options: {
    localGet?: (keys: readonly string[] | string) => Promise<Record<string, unknown> | undefined>;
    sendMessage?: (message: unknown) => Promise<unknown>;
    omitStorage?: boolean;
    omitStorageOnChanged?: boolean;
    omitRuntime?: boolean;
    omitRuntimeOnMessage?: boolean;
    throwOnRemoveStorage?: boolean;
    throwOnRemoveRuntime?: boolean;
} = {}) {
    const storageListeners = new Set<(changes: Record<string, GateStorageChange>, areaName: string) => void>();
    const runtimeListeners = new Set<ContentRuntimeMessageHandler>();
    const sentMessages: unknown[] = [];

    const localGet = vi.fn(options.localGet ?? (async () => ({})));
    const sendMessage = vi.fn(async (message: unknown) => {
        sentMessages.push(message);
        return options.sendMessage ? options.sendMessage(message) : undefined;
    });

    const gateBrowser: GateBrowserLike = {
        ...(options.omitStorage ? {} : {
            storage: {
                local: {get: localGet},
                ...(options.omitStorageOnChanged ? {} : {
                    onChanged: {
                        addListener: vi.fn((listener) => { storageListeners.add(listener); }),
                        removeListener: vi.fn((listener) => {
                            storageListeners.delete(listener);
                            if (options.throwOnRemoveStorage) throw new Error('context invalidated');
                        }),
                    },
                }),
            },
        }),
        ...(options.omitRuntime ? {} : {
            runtime: {
                sendMessage,
                ...(options.omitRuntimeOnMessage ? {} : {
                    onMessage: {
                        addListener: vi.fn((listener) => { runtimeListeners.add(listener); }),
                        removeListener: vi.fn((listener) => {
                            runtimeListeners.delete(listener);
                            if (options.throwOnRemoveRuntime) throw new Error('context invalidated');
                        }),
                    },
                }),
            },
        }),
    };

    return {
        browser: gateBrowser,
        localGet,
        sendMessage,
        sentMessages,
        storageListeners,
        runtimeListeners,
        emitStorageChange(changes: Record<string, GateStorageChange>, areaName = 'local') {
            for (const listener of [...storageListeners]) listener(changes, areaName);
        },
        emitRuntimeMessage(message: unknown, sender: unknown = {id: 'ext'}) {
            const sendResponse = vi.fn();
            const results = [...runtimeListeners].map((listener) => listener(message, sender, sendResponse));
            return {handled: results.some(Boolean), results, sendResponse};
        },
    };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('content loader gatekeeper: static boundary & pure predicates', () => {
    it('keeps loaderGate.ts free of static runtime imports so content.esm.js stays ultra-thin', () => {
        const source = readFileSync(resolve(process.cwd(), 'src/app/content/loaderGate.ts'), 'utf8');
        expect(source).not.toMatch(/^import\s+(?!type\b)/mu);
        expect(source).toContain("import('./runtime')");
    });

    it('skips XML, JSON, SVG, image, media, and non-XHTML documents while allowing HTML, XHTML, PDF, and plain text', () => {
        expect(shouldSkipContentDocument(null)).toBe(false);
        expect(shouldSkipContentDocument(undefined)).toBe(false);
        expect(shouldSkipContentDocument({contentType: 'text/html', documentElement: null})).toBe(false);
        expect(shouldSkipContentDocument({contentType: 'TEXT/HTML; charset=utf-8', documentElement: null})).toBe(false);
        expect(shouldSkipContentDocument({contentType: 'application/xhtml+xml', documentElement: null})).toBe(false);
        expect(shouldSkipContentDocument({contentType: 'application/pdf', documentElement: null})).toBe(false);
        expect(shouldSkipContentDocument({contentType: 'text/plain; charset=utf-8', documentElement: null})).toBe(false);

        for (const contentType of [
            'text/xml',
            'application/xml',
            'text/xsl',
            'image/svg+xml',
            'application/rss+xml',
            'application/json',
            'image/png',
            'image/jpeg',
            'video/mp4',
            'audio/mpeg',
            'text/css',
            'application/javascript',
            'application/octet-stream',
        ]) {
            expect(shouldSkipContentDocument({contentType, documentElement: null}), contentType).toBe(true);
        }

        // Empty or non-string contentType falls back to documentElement.namespaceURI
        expect(shouldSkipContentDocument({contentType: '', documentElement: null})).toBe(false);
        expect(shouldSkipContentDocument({
            contentType: undefined as unknown as string,
            documentElement: {namespaceURI: 'http://www.w3.org/1999/xhtml'} as Element,
        })).toBe(false);
        expect(shouldSkipContentDocument({
            contentType: '',
            documentElement: {namespaceURI: 'http://www.w3.org/2000/svg'} as Element,
        })).toBe(true);
    });

    it('matches disabled domains with dot-aligned suffix rules, IP/localhost safety, and invalid input resilience', () => {
        expect(isSiteDisabledInGate('https://example.com', null)).toBe(false);
        expect(isSiteDisabledInGate('https://example.com', [])).toBe(false);
        expect(isSiteDisabledInGate('', ['example.com'])).toBe(false);
        expect(isSiteDisabledInGate('file:///tmp/index.html', ['example.com'])).toBe(false);
        expect(isSiteDisabledInGate('http://[invalid', ['example.com'])).toBe(false);
        expect(isSiteDisabledInGate('https://a*b.com', ['a*b.com'])).toBe(false);
        expect(isSiteDisabledInGate('https://...', ['example.com'])).toBe(false);

        expect(isSiteDisabledInGate('https://example.com/page', [123, '', 'ftp://example.com', 'https://Example.Com./foo'])).toBe(true);
        expect(isSiteDisabledInGate('https://sub.example.com/page', ['example.com'])).toBe(true);
        expect(isSiteDisabledInGate('https://notexample.com/page', ['example.com'])).toBe(false);

        expect(isSiteDisabledInGate('http://localhost:3000/app', ['localhost'])).toBe(true);
        expect(isSiteDisabledInGate('http://sub.localhost/app', ['localhost'])).toBe(false);

        expect(isSiteDisabledInGate('http://127.0.0.1:8080/', ['127.0.0.1'])).toBe(true);
        expect(isSiteDisabledInGate('http://a.127.0.0.1/', ['127.0.0.1'])).toBe(false);
        // WHATWG URL 拒绝非法 IPv4 字面量（999.0.0.1），无法规范化的站点与规则都不会匹配。
        expect(isSiteDisabledInGate('http://sub.999.0.0.1/', ['999.0.0.1'])).toBe(false);
        expect(isSiteDisabledInGate('http://[::1]:8080/', ['[::1]'])).toBe(true);
        expect(isSiteDisabledInGate('http://[::1]:8080/', ['example.com'])).toBe(false);
    });

    it('extracts config snapshots across publicConfigProjection, local:config, config, and flat keys', () => {
        expect(extractGateConfigSnapshot(null)).toBeNull();
        expect(extractGateConfigSnapshot([])).toBeNull();
        expect(extractGateConfigSnapshot({unrelated: true, publicConfigProjection: 'bad'})).toBeNull();
        expect(extractGateConfigSnapshot({
            publicConfigProjection: {on: false},
            config: {on: true},
        })).toEqual({on: false});
        expect(extractGateConfigSnapshot({'local:config': {on: false}})).toEqual({on: false});
        expect(extractGateConfigSnapshot({config: {on: true, disabledExtensionDomains: ['a.com']}}))
            .toEqual({on: true, disabledExtensionDomains: ['a.com']});
        expect(extractGateConfigSnapshot({on: false})).toEqual({on: false, disabledExtensionDomains: undefined});
        expect(extractGateConfigSnapshot({disabledExtensionDomains: ['a.com']}))
            .toEqual({on: undefined, disabledExtensionDomains: ['a.com']});
    });
});

describe('content loader gatekeeper: boot, parking, wake-up, message forwarding & cleanup', () => {
    it('skips non-HTML documents and invalidated contexts without touching storage or importing runtime', async () => {
        const loadRuntime = vi.fn();
        const fb = createFakeBrowser();
        const win = createFakeWindow('https://example.com/feed.xml');

        const xmlCtx = createFakeContext();
        await startContentLoaderGate(xmlCtx.ctx, undefined, {
            document: {contentType: 'application/xml', documentElement: null},
            window: win,
            browser: fb.browser,
            loadRuntime,
        });

        const invalidCtx = createFakeContext({isInvalid: true});
        await startContentLoaderGate(invalidCtx.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: win,
            browser: fb.browser,
            loadRuntime,
        });

        expect(fb.localGet).not.toHaveBeenCalled();
        expect(fb.sendMessage).not.toHaveBeenCalled();
        expect(loadRuntime).not.toHaveBeenCalled();
    });

    it('boots immediately for enabled HTML and PDF documents, and propagates boot errors on direct start', async () => {
        const startContentApp = vi.fn(async () => undefined);
        const loadRuntime = vi.fn(async () => ({startContentApp}));
        const fb = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: []}}),
        });

        for (const contentType of ['text/html', 'application/pdf']) {
            const {ctx, detachSpy} = createFakeContext();
            const win = createFakeWindow('https://example.com/doc');
            await startContentLoaderGate(ctx, undefined, {
                document: {contentType, documentElement: null},
                window: win,
                browser: fb.browser,
                loadRuntime,
            });
            expect(detachSpy).toHaveBeenCalledOnce();
            expect(win.listeners.get('pagehide')?.size ?? 0).toBe(0);
        }
        expect(startContentApp).toHaveBeenCalledTimes(2);
        expect(fb.sendMessage).not.toHaveBeenCalled();

        // Direct boot rejection propagates to caller
        const failingLoad = vi.fn(async () => ({
            startContentApp: vi.fn(async () => { throw new Error('boot boom'); }),
        }));
        const {ctx} = createFakeContext();
        await expect(startContentLoaderGate(ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fb.browser,
            loadRuntime: failingLoad,
        })).rejects.toThrow('boot boom');
    });

    it('bypasses parking in userscript mode and respects invalidation while loading runtime', async () => {
        vi.stubEnv('BROWSER', 'userscript');
        const startContentApp = vi.fn(async () => undefined);
        const {ctx} = createFakeContext();
        await startContentLoaderGate(ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            loadRuntime: async () => ({startContentApp}),
        });
        expect(startContentApp).toHaveBeenCalledOnce();

        const pendingLoad = deferred<ContentRuntimeModule>();
        const invalidating = createFakeContext();
        const run = startContentLoaderGate(invalidating.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            loadRuntime: () => pendingLoad.promise,
        });
        invalidating.state.isInvalid = true;
        pendingLoad.resolve({startContentApp});
        await run;
        expect(startContentApp).toHaveBeenCalledOnce();
    });

    it('falls back to booting runtime gracefully when storage.local and runtime config read both fail or are absent', async () => {
        const startContentApp = vi.fn(async () => undefined);
        const loadRuntime = vi.fn(async () => ({startContentApp}));

        const failingBrowser = createFakeBrowser({
            localGet: async () => { throw new Error('TRUSTED_CONTEXTS denied'); },
            sendMessage: async () => { throw new Error('SW sleeping'); },
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: failingBrowser.browser,
            loadRuntime,
        });
        expect(startContentApp).toHaveBeenCalledTimes(1);

        // Missing browser APIs (and partial storage/runtime objects) also fall back cleanly
        for (const partialBrowser of [
            undefined,
            {},
            {storage: {}, runtime: {}},
            {storage: {local: {}}, runtime: {}},
        ] as Array<GateBrowserLike | undefined>) {
            await startContentLoaderGate(createFakeContext().ctx, undefined, {
                document: {contentType: 'text/html', documentElement: null},
                window: createFakeWindow(),
                browser: partialBrowser,
                loadRuntime,
            });
        }
        expect(startContentApp).toHaveBeenCalledTimes(5);

        // Empty storage + non-success runtime response falls back cleanly
        const emptyBrowser = createFakeBrowser({
            localGet: async () => ({}),
            sendMessage: async () => ({success: false}),
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: emptyBrowser.browser,
            loadRuntime,
        });
        expect(startContentApp).toHaveBeenCalledTimes(6);

        // window.location 缺失时回退为空 href：站点停用名单不匹配，直接启动 runtime
        const snapshotBrowser = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: ['example.com']}}),
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow(),
            browser: snapshotBrowser.browser,
            loadRuntime,
        });
        expect(startContentApp).toHaveBeenCalledTimes(7);
    });

    it('uses default global document/window/browser and default dynamic import("./runtime") when deps are omitted', async () => {
        vi.resetModules();
        const startContentApp = vi.fn(async () => undefined);
        vi.doMock('@/src/app/content/runtime', () => ({startContentApp}));
        const win = createFakeWindow('https://example.com/default');
        const fb = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: []}}),
        });
        vi.stubGlobal('document', {contentType: 'text/html', documentElement: null});
        vi.stubGlobal('window', win);
        vi.stubGlobal('browser', fb.browser);

        const mod = await import('@/src/app/content/loaderGate');
        await mod.startContentLoaderGate(createFakeContext().ctx);
        expect(startContentApp).toHaveBeenCalledTimes(1);

        // Also cover typeof browser === 'undefined'
        vi.stubGlobal('browser', undefined);
        await mod.startContentLoaderGate(createFakeContext().ctx);
        expect(startContentApp).toHaveBeenCalledTimes(2);
    });

    it('parks on global OFF without importing runtime and wakes up seamlessly via storage.onChanged', async () => {
        const startContentApp = vi.fn(async () => undefined);
        const loadRuntime = vi.fn(async () => ({startContentApp}));
        const fb = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: false, disabledExtensionDomains: []}}),
        });
        const win = createFakeWindow('https://example.com/article');
        const {ctx, detachSpy} = createFakeContext();

        await startContentLoaderGate(ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: win,
            browser: fb.browser,
            loadRuntime,
        });

        expect(loadRuntime).not.toHaveBeenCalled();
        expect(fb.sentMessages).toEqual([]);
        expect(fb.storageListeners.size).toBe(1);
        expect(fb.runtimeListeners.size).toBe(1);

        // Ignored storage events: wrong area, unrelated key, still OFF
        fb.emitStorageChange({publicConfigProjection: {newValue: {on: true}}}, 'sync');
        fb.emitStorageChange({unrelatedKey: {newValue: 1}}, 'local');
        fb.emitStorageChange({publicConfigProjection: {newValue: {on: false, disabledExtensionDomains: []}}}, 'local');
        expect(loadRuntime).not.toHaveBeenCalled();

        // Flat disabledExtensionDomains update while still globally OFF updates siteDisabled & reports, remains parked
        fb.emitStorageChange({disabledExtensionDomains: {newValue: ['example.com']}}, 'local');
        expect(fb.sentMessages).toEqual([{type: 'siteExtensionDisabledState', isDisabled: true}]);
        fb.emitStorageChange({disabledExtensionDomains: {newValue: ['example.com']}}, 'local');
        expect(fb.sentMessages).toHaveLength(1);
        expect(loadRuntime).not.toHaveBeenCalled();

        // Turning global ON while site is still disabled stays parked
        fb.emitStorageChange({on: {newValue: true}}, 'local');
        expect(loadRuntime).not.toHaveBeenCalled();

        // Unblocking the domain via flat key wakes up and boots runtime
        fb.emitStorageChange({disabledExtensionDomains: {newValue: []}}, 'local');
        await vi.waitFor(() => expect(startContentApp).toHaveBeenCalledOnce());
        expect(fb.sentMessages).toEqual([
            {type: 'siteExtensionDisabledState', isDisabled: true},
            {type: 'siteExtensionDisabledState', isDisabled: false},
        ]);
        expect(fb.storageListeners.size).toBe(0);
        expect(fb.runtimeListeners.size).toBe(0);
        expect(detachSpy).toHaveBeenCalledOnce();
    });

    it('parks on Chrome MV3 TRUSTED_CONTEXTS fallback (configStorageRead) and wakes up on configStorageChanged', async () => {
        let currentConfig: Record<string, unknown> | null = {
            on: true,
            disabledExtensionDomains: ['blocked.example'],
        };
        const startContentApp = vi.fn(async () => undefined);
        const loadRuntime = vi.fn(async () => ({startContentApp}));
        const fb = createFakeBrowser({
            localGet: async () => { throw new Error('Access to storage.local denied'); },
            sendMessage: async (message) => {
                const payload = message as {type?: string};
                if (payload.type === 'configStorageRead') {
                    return currentConfig ? {success: true, value: currentConfig} : {success: true, value: null};
                }
                return undefined;
            },
        });
        const win = createFakeWindow('https://sub.blocked.example/path');
        const {ctx} = createFakeContext();

        await startContentLoaderGate(ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: win,
            browser: fb.browser,
            loadRuntime,
        });

        expect(loadRuntime).not.toHaveBeenCalled();
        expect(fb.sentMessages).toContainEqual({type: 'siteExtensionDisabledState', isDisabled: true});

        // Unrelated configStorageChanged key is ignored
        expect(fb.emitRuntimeMessage({type: 'configStorageChanged', key: 'local:configHistory'}).handled).toBe(false);
        expect(loadRuntime).not.toHaveBeenCalled();

        // Storage removal (non-record newValue) triggers recheckFromStore; still disabled -> stays parked
        fb.emitStorageChange({publicConfigProjection: {newValue: undefined}}, 'local');
        await Promise.resolve();
        await Promise.resolve();
        expect(loadRuntime).not.toHaveBeenCalled();

        // Now domain is removed -> configStorageChanged wakes up and boots runtime
        currentConfig = {on: true, disabledExtensionDomains: []};
        expect(fb.emitRuntimeMessage({type: 'configStorageChanged', key: 'local:config'}).handled).toBe(false);
        await vi.waitFor(() => expect(startContentApp).toHaveBeenCalledOnce());
        expect(fb.sentMessages).toContainEqual({type: 'siteExtensionDisabledState', isDisabled: false});
    });

    it('rechecks on storage key deletion and wakes up when snapshot becomes null', async () => {
        let snapshot: Record<string, unknown> | undefined = {on: false};
        const startContentApp = vi.fn(async () => undefined);
        const fb = createFakeBrowser({
            localGet: async () => (snapshot ? {config: snapshot} : {}),
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fb.browser,
            loadRuntime: async () => ({startContentApp}),
        });
        expect(startContentApp).not.toHaveBeenCalled();

        snapshot = undefined;
        fb.emitStorageChange({config: {newValue: null}}, 'local');
        await vi.waitFor(() => expect(startContentApp).toHaveBeenCalledOnce());
    });

    it('answers read-only queries cleanly while parked without importing runtime', async () => {
        const loadRuntime = vi.fn();
        const fb = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: ['blocked.example']}}),
        });
        const {ctx} = createFakeContext();
        await startContentLoaderGate(ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://blocked.example/page'),
            browser: fb.browser,
            loadRuntime,
        });

        // Invalid / non-object / unrelated messages return false
        expect(fb.emitRuntimeMessage(null).handled).toBe(false);
        expect(fb.emitRuntimeMessage({type: 123}).handled).toBe(false);
        expect(fb.emitRuntimeMessage({type: 'vocabularyBookChanged'}).handled).toBe(false);
        expect(fb.emitRuntimeMessage({type: 'qqMailFrameCommand'}).handled).toBe(false);
        expect(fb.emitRuntimeMessage({type: 'updateSiteExtensionDisabled', isDisabled: 'yes'}).handled).toBe(false);

        const stateQuery = fb.emitRuntimeMessage({type: 'getFullPageTranslationState'});
        expect(stateQuery.handled).toBe(true);
        expect(stateQuery.sendResponse).toHaveBeenCalledWith(expect.objectContaining({
            status: 'success',
            isTranslated: false,
            isSiteDisabled: true,
            toolbarStatus: 'idle',
            documentToken: expect.stringMatching(/^gate-/u),
        }));

        const unchangedQuery = fb.emitRuntimeMessage({type: 'getFullPageTranslationState', unchangedQueries: []});
        expect(unchangedQuery.handled).toBe(true);
        expect(unchangedQuery.sendResponse).toHaveBeenCalledWith({status: 'unavailable', reason: 'query-unavailable'});

        const highlightQuery = fb.emitRuntimeMessage({type: 'GET_INFORMATION_HIGHLIGHT_STATE'});
        expect(highlightQuery.handled).toBe(true);
        expect(highlightQuery.sendResponse).toHaveBeenCalledWith({
            success: true,
            state: {
                enabled: false,
                phase: 'idle',
                sessionId: '0',
                processedParagraphs: 0,
                queuedParagraphs: 0,
                highlightedSpans: 0,
                mode: 'smart',
            },
        });

        const fontDisabled = fb.emitRuntimeMessage({type: 'getPageTranslationFontState'});
        expect(fontDisabled.handled).toBe(true);
        expect(fontDisabled.sendResponse).toHaveBeenCalledWith({status: 'disabled'});

        const cacheCleared = fb.emitRuntimeMessage({type: 'translationCacheCleared'});
        expect(cacheCleared.handled).toBe(true);
        expect(cacheCleared.sendResponse).toHaveBeenCalledWith({status: 'success'});

        // updateSiteExtensionDisabled(true) stays parked
        const stayDisabled = fb.emitRuntimeMessage({type: 'updateSiteExtensionDisabled', isDisabled: true});
        expect(stayDisabled.handled).toBe(true);
        expect(stayDisabled.sendResponse).toHaveBeenCalledWith({status: 'success'});

        // Switch to global OFF via storage -> font query now returns unavailable and updateSiteExtensionDisabled(false) stays parked
        fb.emitStorageChange({publicConfigProjection: {newValue: {on: false, disabledExtensionDomains: ['blocked.example']}}}, 'local');
        const fontUnavailable = fb.emitRuntimeMessage({type: 'getPageTranslationFontState'});
        expect(fontUnavailable.sendResponse).toHaveBeenCalledWith({status: 'unavailable'});
        const unblockWhileGlobalOff = fb.emitRuntimeMessage({type: 'updateSiteExtensionDisabled', isDisabled: false});
        expect(unblockWhileGlobalOff.handled).toBe(true);
        expect(unblockWhileGlobalOff.sendResponse).toHaveBeenCalledWith({status: 'success'});

        expect(loadRuntime).not.toHaveBeenCalled();
    });

    it('wakes up on explicit user action or site unblock without dropping actions or mid-boot messages', async () => {
        const runtimeLoad = deferred<ContentRuntimeModule>();
        const fb = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: ['blocked.example']}}),
        });
        const {ctx} = createFakeContext();
        await startContentLoaderGate(ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://blocked.example/page'),
            browser: fb.browser,
            loadRuntime: () => runtimeLoad.promise,
        });

        // First user click triggers wake-up and keeps sendResponse alive
        const actionCall = fb.emitRuntimeMessage({type: 'contextMenuTranslate', action: 'fullPage'}, {id: 'ext'});
        expect(actionCall.handled).toBe(true);
        expect(actionCall.sendResponse).not.toHaveBeenCalled();

        // While boot is in flight: query is queued, configStorageChanged is no-op, unrelated broadcast returns false
        const midBootQuery = fb.emitRuntimeMessage({type: 'getFullPageTranslationState'});
        expect(midBootQuery.handled).toBe(true);
        expect(midBootQuery.sendResponse).not.toHaveBeenCalled();
        expect(fb.emitRuntimeMessage({type: 'configStorageChanged', key: 'local:config'}).handled).toBe(false);
        expect(fb.emitRuntimeMessage({type: 'vocabularyBookChanged'}).handled).toBe(false);

        const unhandledAction = fb.emitRuntimeMessage({type: 'openCommandPalette'});
        expect(unhandledAction.handled).toBe(true);

        const runtimeHandler = vi.fn<ContentRuntimeMessageHandler>((message, _sender, sendResponse) => {
            const payload = message as {type?: string};
            if (payload.type === 'contextMenuTranslate') {
                sendResponse({status: 'success', action: 'translated', isTranslated: true});
                return true;
            }
            if (payload.type === 'getFullPageTranslationState') {
                sendResponse({status: 'success', isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
                return true;
            }
            return false;
        });

        const startContentApp = vi.fn(async (_c, _cap, onMessageHandler?: (handler: ContentRuntimeMessageHandler) => void) => {
            onMessageHandler?.(runtimeHandler);
        });
        runtimeLoad.resolve({startContentApp});

        await vi.waitFor(() => expect(actionCall.sendResponse).toHaveBeenCalledWith({
            status: 'success',
            action: 'translated',
            isTranslated: true,
        }));
        expect(midBootQuery.sendResponse).toHaveBeenCalledWith({
            status: 'success',
            isTranslated: true,
            isSiteDisabled: false,
            toolbarStatus: 'translated',
        });
        // Handler returning false closes async sendResponse cleanly with undefined
        expect(unhandledAction.sendResponse).toHaveBeenCalledWith(undefined);
        expect(fb.runtimeListeners.size).toBe(0);

        // Also cover updateSiteExtensionDisabled(false) waking up when global ON
        const fb2 = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: ['blocked.example']}}),
        });
        const runtimeHandler2 = vi.fn<ContentRuntimeMessageHandler>((_m, _s, sendResponse) => {
            sendResponse({status: 'success'});
            return true;
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://blocked.example/page'),
            browser: fb2.browser,
            loadRuntime: async () => ({
                startContentApp: async (_c, _cap, onHandler) => { onHandler?.(runtimeHandler2); },
            }),
        });
        const unblockCall = fb2.emitRuntimeMessage({type: 'updateSiteExtensionDisabled', isDisabled: false});
        expect(unblockCall.handled).toBe(true);
        await vi.waitFor(() => expect(unblockCall.sendResponse).toHaveBeenCalledWith({status: 'success'}));
    });

    it('settles queued messages safely on boot failure, early runtime exit, invalidation, and non-persisted pagehide', async () => {
        // Case 1: loadRuntime rejects while waking up from message -> {status: 'failed'}
        const fbFail = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: false}}),
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbFail.browser,
            loadRuntime: async () => { throw new Error('chunk load failed'); },
        });
        const failedAction = fbFail.emitRuntimeMessage({type: 'contextMenuTranslate', action: 'fullPage'});
        await vi.waitFor(() => expect(failedAction.sendResponse).toHaveBeenCalledWith({status: 'failed'}));

        // Case 2: startContentApp exits without registering handler -> {status: 'unavailable'}
        const fbEarlyExit = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: false}}),
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbEarlyExit.browser,
            loadRuntime: async () => ({startContentApp: async () => undefined}),
        });
        const earlyAction = fbEarlyExit.emitRuntimeMessage({type: 'contextMenuNotice', reason: 'disabled'});
        await vi.waitFor(() => expect(earlyAction.sendResponse).toHaveBeenCalledWith({status: 'unavailable'}));

        // Case 3: invalidated mid-loadRuntime (both ctx.isInvalid and disposed via pagehide) -> {status: 'unavailable'} without calling startContentApp
        const midLoad = deferred<ContentRuntimeModule>();
        const startSpy = vi.fn(async () => undefined);
        const fbMidInvalid = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: false}}),
        });
        const midCtx = createFakeContext({returnDetach: false});
        await startContentLoaderGate(midCtx.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbMidInvalid.browser,
            loadRuntime: () => midLoad.promise,
        });
        const midAction = fbMidInvalid.emitRuntimeMessage({type: 'contextMenuTranslate', action: 'fullPage'});
        midCtx.state.isInvalid = true;
        midLoad.resolve({startContentApp: startSpy});
        await vi.waitFor(() => expect(midAction.sendResponse).toHaveBeenCalledWith({status: 'unavailable'}));
        expect(startSpy).not.toHaveBeenCalled();

        const midLoadDisposed = deferred<ContentRuntimeModule>();
        const fbMidDisposed = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: false}}),
        });
        const midDisposedWin = createFakeWindow('https://example.com/');
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: midDisposedWin,
            browser: fbMidDisposed.browser,
            loadRuntime: () => midLoadDisposed.promise,
        });
        const midDisposedAction = fbMidDisposed.emitRuntimeMessage({type: 'contextMenuTranslate', action: 'fullPage'});
        midDisposedWin.dispatch('pagehide', {isTrusted: true, persisted: false} as unknown as Event);
        midLoadDisposed.resolve({startContentApp: startSpy});
        await Promise.resolve();
        expect(midDisposedAction.sendResponse).toHaveBeenCalledWith({status: 'unavailable'});
        expect(startSpy).not.toHaveBeenCalled();

        // Case 4: pagehide (untrusted ignored, persisted bfcache ignored, non-persisted disposes) + removeListener throws
        const fbDispose = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: false}}),
            throwOnRemoveStorage: true,
            throwOnRemoveRuntime: true,
        });
        const win = createFakeWindow('https://example.com/');
        const disposeCtx = createFakeContext();
        await startContentLoaderGate(disposeCtx.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: win,
            browser: fbDispose.browser,
            loadRuntime: vi.fn(),
        });
        win.dispatch('pagehide', {isTrusted: false, persisted: false} as unknown as Event);
        win.dispatch('pagehide', {isTrusted: true, persisted: true} as unknown as Event);
        expect(fbDispose.storageListeners.size).toBe(1);
        expect(fbDispose.runtimeListeners.size).toBe(1);

        // ctx.isInvalid guard in listeners when listeners are invoked directly after invalidation
        disposeCtx.state.isInvalid = true;
        fbDispose.emitStorageChange({publicConfigProjection: {newValue: {on: true}}}, 'local');
        expect(fbDispose.emitRuntimeMessage({type: 'getFullPageTranslationState'}).handled).toBe(false);
        disposeCtx.state.isInvalid = false;

        win.dispatch('pagehide', {isTrusted: true, persisted: false} as unknown as Event);
        expect(fbDispose.storageListeners.size).toBe(0);
        expect(fbDispose.runtimeListeners.size).toBe(0);
        expect(win.listeners.get('pagehide')?.size ?? 0).toBe(0);
        // Second dispose via invalidation is idempotent
        disposeCtx.invalidate();
    });

    it('handles invalidation during initial config read, recheck race, missing listener APIs, and sync report errors', async () => {
        // Invalidation while initial storage read is pending (both callback dispose and direct ctx.isInvalid)
        const initialRead = deferred<Record<string, unknown>>();
        const loadRuntime = vi.fn();
        const fbPending = createFakeBrowser({localGet: () => initialRead.promise});
        const pendingCtx = createFakeContext();
        const starting = startContentLoaderGate(pendingCtx.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbPending.browser,
            loadRuntime,
        });
        pendingCtx.invalidate();
        initialRead.resolve({publicConfigProjection: {on: true}});
        await starting;
        expect(loadRuntime).not.toHaveBeenCalled();

        const initialRead2 = deferred<Record<string, unknown>>();
        const fbPending2 = createFakeBrowser({localGet: () => initialRead2.promise});
        const pendingCtx2 = createFakeContext();
        const starting2 = startContentLoaderGate(pendingCtx2.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbPending2.browser,
            loadRuntime,
        });
        pendingCtx2.state.isInvalid = true;
        initialRead2.resolve({publicConfigProjection: {on: true}});
        await starting2;
        expect(loadRuntime).not.toHaveBeenCalled();

        // Invalidation, direct ctx.isInvalid, and concurrent wake-up while recheckFromStore is pending
        let readCount = 0;
        const secondRead = deferred<Record<string, unknown>>();
        const fbRecheck = createFakeBrowser({
            localGet: () => {
                readCount += 1;
                return readCount === 1
                    ? Promise.resolve({publicConfigProjection: {on: false}})
                    : secondRead.promise;
            },
        });
        const recheckCtx = createFakeContext();
        await startContentLoaderGate(recheckCtx.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbRecheck.browser,
            loadRuntime,
        });
        fbRecheck.emitRuntimeMessage({type: 'configStorageChanged', key: 'local:config'});
        recheckCtx.invalidate();
        secondRead.resolve({publicConfigProjection: {on: true}});
        await Promise.resolve();
        expect(loadRuntime).not.toHaveBeenCalled();

        let readCount2 = 0;
        const secondRead2 = deferred<Record<string, unknown>>();
        const fbRecheck2 = createFakeBrowser({
            localGet: () => {
                readCount2 += 1;
                return readCount2 === 1
                    ? Promise.resolve({publicConfigProjection: {on: false}})
                    : secondRead2.promise;
            },
        });
        const recheckCtx2 = createFakeContext();
        await startContentLoaderGate(recheckCtx2.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbRecheck2.browser,
            loadRuntime,
        });
        fbRecheck2.emitRuntimeMessage({type: 'configStorageChanged', key: 'local:config'});
        recheckCtx2.state.isInvalid = true;
        secondRead2.resolve({publicConfigProjection: {on: true}});
        await Promise.resolve();
        expect(loadRuntime).not.toHaveBeenCalled();

        let readCount3 = 0;
        const secondRead3 = deferred<Record<string, unknown>>();
        const recheckStart = vi.fn(async () => undefined);
        const fbRecheck3 = createFakeBrowser({
            localGet: () => {
                readCount3 += 1;
                return readCount3 === 1
                    ? Promise.resolve({publicConfigProjection: {on: false}})
                    : secondRead3.promise;
            },
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbRecheck3.browser,
            loadRuntime: async () => ({startContentApp: recheckStart}),
        });
        fbRecheck3.emitRuntimeMessage({type: 'configStorageChanged', key: 'local:config'});
        fbRecheck3.emitRuntimeMessage({type: 'openCommandPalette'});
        secondRead3.resolve({publicConfigProjection: {on: true}});
        await vi.waitFor(() => expect(recheckStart).toHaveBeenCalledOnce());

        // Sync throw and async rejection when reporting siteExtensionDisabledState + missing listeners
        const fbSyncThrow: GateBrowserLike = {
            storage: {
                local: {get: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: ['blocked.example']}})},
            },
            runtime: {
                sendMessage: () => { throw new Error('sync send failure'); },
            },
        };
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://blocked.example/'),
            browser: fbSyncThrow,
            loadRuntime,
        });

        const fbRejectReport: GateBrowserLike = {
            storage: {
                local: {get: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: ['blocked.example']}})},
            },
            runtime: {
                sendMessage: async () => { throw new Error('async send failure'); },
            },
        };
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://blocked.example/'),
            browser: fbRejectReport,
            loadRuntime,
        });

        const fbNoSend: GateBrowserLike = {
            storage: {
                local: {get: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: ['blocked.example']}})},
            },
            runtime: {},
        };
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://blocked.example/'),
            browser: fbNoSend,
            loadRuntime,
        });
        expect(loadRuntime).not.toHaveBeenCalled();
    });

    it('dispatches fluentread-shadow-bridge-dispose when entering parked state on disabled page', async () => {
        const dispatched: string[] = [];
        class FakeCustomEvent {
            constructor(public readonly type: string) {}
        }
        const fbDisabled = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: false}}),
        });
        const loadRuntime = vi.fn(async () => ({startContentApp: vi.fn()}));
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {
                contentType: 'text/html',
                documentElement: null,
                defaultView: {CustomEvent: FakeCustomEvent},
                dispatchEvent: (event: Event) => {
                    dispatched.push(event.type);
                    return true;
                },
            } as never,
            window: createFakeWindow('https://example.com/'),
            browser: fbDisabled.browser,
            loadRuntime,
        });
        expect(dispatched).toEqual(['fluentread-shadow-bridge-dispose']);
        expect(loadRuntime).not.toHaveBeenCalled();
    });

    it('hands off full configStorageRead snapshot on boot and invalidates it on dispose, error, or mid-boot change', async () => {
        const handoffKey = '__FLUENTREAD_GATE_CONFIG_SNAPSHOT__';
        const holder = globalThis as Record<string, unknown>;
        const fullSnapshot = {on: true, disabledExtensionDomains: []};

        // 1) Immediate boot via configStorageRead hands off snapshot and clears it after startContentApp finishes
        let observedDuringBoot: unknown;
        const fbBoot = createFakeBrowser({
            localGet: async () => { throw new Error('TRUSTED_CONTEXTS denied'); },
            sendMessage: async (msg) => {
                if ((msg as {type?: string}).type === 'configStorageRead') return {success: true, value: fullSnapshot};
                return undefined;
            },
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbBoot.browser,
            loadRuntime: async () => ({
                startContentApp: async () => {
                    observedDuringBoot = holder[handoffKey];
                },
            }),
        });
        expect(observedDuringBoot).toEqual({key: 'local:config', value: fullSnapshot});
        expect(holder[handoffKey]).toBeUndefined();

        // 2) Disposed while loading runtime clears the handoff
        const pendingLoad = deferred<ContentRuntimeModule>();
        const ctxDispose = createFakeContext();
        const fbDispose = createFakeBrowser({
            localGet: async () => { throw new Error('TRUSTED_CONTEXTS denied'); },
            sendMessage: async (msg) => (msg as {type?: string}).type === 'configStorageRead' ? {success: true, value: fullSnapshot} : undefined,
        });
        const bootingDispose = startContentLoaderGate(ctxDispose.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbDispose.browser,
            loadRuntime: () => pendingLoad.promise,
        });
        await vi.waitFor(() => expect(holder[handoffKey]).toEqual({key: 'local:config', value: fullSnapshot}));
        ctxDispose.invalidate();
        expect(holder[handoffKey]).toBeUndefined();
        pendingLoad.resolve({startContentApp: vi.fn()});
        await bootingDispose;
        expect(holder[handoffKey]).toBeUndefined();

        // 3) Parked -> recheckFromStore wakes with handoff, and mid-boot configStorageChanged clears handoff
        let readCount = 0;
        const wakeLoad = deferred<ContentRuntimeModule>();
        const fbWake = createFakeBrowser({
            localGet: async () => { throw new Error('TRUSTED_CONTEXTS denied'); },
            sendMessage: async (msg) => {
                if ((msg as {type?: string}).type === 'configStorageRead') {
                    readCount += 1;
                    return {success: true, value: readCount === 1 ? {on: false, disabledExtensionDomains: []} : fullSnapshot};
                }
                return undefined;
            },
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/'),
            browser: fbWake.browser,
            loadRuntime: () => wakeLoad.promise,
        });
        fbWake.emitRuntimeMessage({type: 'configStorageChanged', key: 'local:config'});
        await vi.waitFor(() => expect(holder[handoffKey]).toEqual({key: 'local:config', value: fullSnapshot}));
        fbWake.emitRuntimeMessage({type: 'configStorageChanged', key: 'local:config'});
        expect(holder[handoffKey]).toBeUndefined();
        wakeLoad.resolve({startContentApp: vi.fn()});
        await Promise.resolve();
    });

    it('evicts normalizedDomainCache cleanly past 512 entries while matching plain hostnames', () => {
        const manyDomains = Array.from({length: 520}, (_, index) => `host-${index}.example`);
        expect(isSiteDisabledInGate('https://host-519.example/page', manyDomains)).toBe(true);
        expect(isSiteDisabledInGate('https://host-0.example/page', ['host-0.example'])).toBe(true);
        expect(isSiteDisabledInGate('https://other.example/page', ['host-0.example'])).toBe(false);
    });

    it('retries Safari transient module import failures with cache-busted query and suppresses unload aborts cleanly', async () => {
        const fb = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: true, disabledExtensionDomains: []}}),
        });

        // 1) Transient Safari module error retries with attempt=1 and recovers cleanly
        const startRecovered = vi.fn(async () => undefined);
        const attempts: number[] = [];
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/safari-stop'),
            browser: fb.browser,
            retryDelaysMs: [0, 0],
            loadRuntime: async (attempt = 0) => {
                attempts.push(attempt);
                if (attempt < 2) throw new TypeError('Importing a module script failed.');
                return {startContentApp: startRecovered};
            },
        });
        expect(attempts).toEqual([0, 1, 2]);
        expect(startRecovered).toHaveBeenCalledOnce();

        // 2) Exhausted retries on a live page still propagate the TypeError; non-object errors are not retried
        await expect(startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/safari-broken'),
            browser: fb.browser,
            retryDelaysMs: [0],
            loadRuntime: async () => { throw new TypeError('Importing a module script failed.'); },
        })).rejects.toThrow('Importing a module script failed.');
        await expect(startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/safari-primitive'),
            browser: fb.browser,
            retryDelaysMs: [0],
            loadRuntime: async () => { throw 'primitive failure'; },
        })).rejects.toBe('primitive failure');

        // 3) Unload (pagehide including BFCache persisted=true during in-flight boot) suppresses aborted import without throwing
        const pendingAbort = deferred<ContentRuntimeModule>();
        const abortWin = createFakeWindow('https://example.com/safari-nav');
        const abortLoadSpy = vi.fn(() => pendingAbort.promise);
        const bootingAbort = startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: abortWin,
            browser: fb.browser,
            retryDelaysMs: [0],
            loadRuntime: abortLoadSpy,
        });
        await vi.waitFor(() => expect(abortLoadSpy).toHaveBeenCalledOnce());
        abortWin.dispatch('pagehide', {isTrusted: true, persisted: true} as unknown as Event);
        pendingAbort.reject(new TypeError('Importing a module script failed.'));
        await expect(bootingAbort).resolves.toBeUndefined();

        // 4) Context invalidation during retry backoff cancels pending retry timer immediately and resolves cleanly
        vi.useFakeTimers();
        try {
            const retryCalls = vi.fn(async () => { throw new TypeError('Importing a module script failed.'); });
            const cancelCtx = createFakeContext();
            const bootingCancel = startContentLoaderGate(cancelCtx.ctx, undefined, {
                document: {contentType: 'text/html', documentElement: null},
                window: createFakeWindow('https://example.com/safari-cancel'),
                browser: fb.browser,
                retryDelaysMs: [500],
                loadRuntime: retryCalls,
            });
            await vi.waitFor(() => expect(retryCalls).toHaveBeenCalledTimes(1));
            cancelCtx.invalidate();
            await expect(bootingCancel).resolves.toBeUndefined();
            await vi.advanceTimersByTimeAsync(1000);
            expect(retryCalls).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }

        // 5) startContentApp rejecting after ctx becomes invalid does not rethrow
        const startFailDeferred = deferred<void>();
        const startFailSpy = vi.fn(() => startFailDeferred.promise);
        const lateInvalidCtx = createFakeContext();
        const bootingLateFail = startContentLoaderGate(lateInvalidCtx.ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/late-invalid'),
            browser: fb.browser,
            loadRuntime: async () => ({
                startContentApp: startFailSpy,
            }),
        });
        await vi.waitFor(() => expect(startFailSpy).toHaveBeenCalledOnce());
        lateInvalidCtx.state.isInvalid = true;
        startFailDeferred.reject(new Error('aborted after invalidation'));
        await expect(bootingLateFail).resolves.toBeUndefined();

        // 6) loadDefaultContentRuntime uses __FLUENTREAD_IMPORT_CONTENT_RUNTIME__ on retry and falls back to import('./runtime') when absent
        vi.resetModules();
        const defaultStart = vi.fn(async () => undefined);
        vi.doMock('@/src/app/content/runtime', () => ({startContentApp: defaultStart}));
        const retryImporter = vi.fn(async (query: string) => {
            expect(query).toBe('?fr_retry=1');
            return {startContentApp: defaultStart};
        });
        const holder = globalThis as Record<string, unknown>;
        holder.__FLUENTREAD_IMPORT_CONTENT_RUNTIME__ = retryImporter;
        try {
            const mod = await import('@/src/app/content/loaderGate');
            const retried = await mod.loadDefaultContentRuntime(1);
            expect(retryImporter).toHaveBeenCalledWith('?fr_retry=1');
            expect(retried.startContentApp).toBe(defaultStart);

            delete holder.__FLUENTREAD_IMPORT_CONTENT_RUNTIME__;
            const fallback = await mod.loadDefaultContentRuntime(1);
            expect(fallback.startContentApp).toBe(defaultStart);

            const initial = await mod.loadDefaultContentRuntime();
            expect(initial.startContentApp).toBe(defaultStart);
        } finally {
            delete holder.__FLUENTREAD_IMPORT_CONTENT_RUNTIME__;
        }
    });

    it('recovers after a transient wakeAndBoot(false) failure and isolates throwing sendResponse callbacks', async () => {
        let shouldFail = true;
        const runtimeHandler = vi.fn<ContentRuntimeMessageHandler>((_m, _s, sendResponse) => {
            sendResponse({status: 'success', recovered: true});
            return true;
        });
        const fb = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: false}}),
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/recover'),
            browser: fb.browser,
            loadRuntime: async () => {
                if (shouldFail) throw new Error('temporary wake error');
                return {
                    startContentApp: async (_c, _cap, onHandler) => { onHandler?.(runtimeHandler); },
                };
            },
        });

        // First wake fails -> replies failed AND stays attached so retry succeeds
        const firstTry = fb.emitRuntimeMessage({type: 'contextMenuTranslate', action: 'fullPage'});
        await vi.waitFor(() => expect(firstTry.sendResponse).toHaveBeenCalledWith({status: 'failed'}));
        expect(fb.storageListeners.size).toBe(1);
        expect(fb.runtimeListeners.size).toBe(1);

        // Second wake succeeds and delivers queued messages even when one sendResponse throws
        shouldFail = false;
        const secondLoad = deferred<ContentRuntimeModule>();
        const fb2 = createFakeBrowser({
            localGet: async () => ({publicConfigProjection: {on: false}}),
        });
        await startContentLoaderGate(createFakeContext().ctx, undefined, {
            document: {contentType: 'text/html', documentElement: null},
            window: createFakeWindow('https://example.com/isolate'),
            browser: fb2.browser,
            loadRuntime: () => secondLoad.promise,
        });
        const throwingSendResponse = vi.fn(() => { throw new Error('port closed'); });
        const goodSendResponse = vi.fn();
        for (const listener of [...fb2.runtimeListeners]) {
            listener({type: 'contextMenuTranslate', action: 'fullPage'}, {id: 'ext'}, throwingSendResponse);
            listener({type: 'openCommandPalette'}, {id: 'ext'}, goodSendResponse);
        }
        const handler2: ContentRuntimeMessageHandler = (msg, _s, sendResponse) => {
            if ((msg as {type?: string}).type === 'contextMenuTranslate') {
                sendResponse({status: 'success'});
                return true;
            }
            return false;
        };
        secondLoad.resolve({
            startContentApp: async (_c, _cap, onHandler) => { onHandler?.(handler2); },
        });
        await vi.waitFor(() => expect(goodSendResponse).toHaveBeenCalledWith(undefined));
        expect(throwingSendResponse).toHaveBeenCalledWith({status: 'success'});

        const secondTry = fb.emitRuntimeMessage({type: 'contextMenuTranslate', action: 'fullPage'});
        await vi.waitFor(() => expect(secondTry.sendResponse).toHaveBeenCalledWith({status: 'success', recovered: true}));
    });
});
