/**
 * @file tests/upgradeLifecycleResilience.test.ts
 * 文件职责：验证扩展升级/重载/重注入、经典内容脚本加载器容错、后台 Service Worker 启动故障隔离与内容脚本视频字幕按需懒加载契约。
 * 主要内容：
 * - 执行经 sharedContentScriptBuildPlugin 变换后的真实 WXT custom-events/content-script-context/location-watcher，验证按 contentScriptName 隔离事件命名空间且无 :html:wxt:；
 * - 验证经典加载器在可重入多次注入时每次执行 __fluentReadBoot 且 initPlugins 仅执行一次，并验证 dead proxy、opaque origin 与非 2xx CSS 响应容错；
 * - 验证 youtubeEmbedBootstrap 在 executeScript 返回 injected:true 后按有界定时器核验真实启动状态；
 * - 验证 background/runtime 与 messageRuntime 的消息优先注册与子系统故障隔离；
 * - 验证 content/runtime 在普通非视频页不触发视频字幕动态导入，并在视频页按需加载及清理。
 * 模块边界：纯单元测试与受控沙箱执行，不启动真实浏览器或发起外部网络请求。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {runInNewContext} from 'node:vm';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {sharedContentScriptBuildPlugin} from '@/scripts/testing/wxt-vite-helpers';
import {
    VIDEO_SUBTITLE_FRAME_INJECT_MESSAGE,
    VIDEO_SUBTITLE_FRAME_STARTED_KEY,
} from '@/src/features/video-subtitle/frameProtocol';

const PROJECT_ROOT = resolve(__dirname, '..');

function buildSharedEntries() {
    return [
        {name: 'content', type: 'content-script', inputPath: '/repo/entrypoints/content.ts', options: {cssInjectionMode: 'ui'}},
        {name: 'neteaseMailFrame', type: 'content-script', inputPath: '/repo/entrypoints/neteaseMailFrame.ts', options: {cssInjectionMode: 'ui'}},
        {name: 'supportedFrame', type: 'content-script', inputPath: '/repo/entrypoints/supportedFrame.ts', options: {cssInjectionMode: 'ui'}},
        {name: 'videoSubtitleFrame', type: 'content-script', inputPath: '/repo/entrypoints/videoSubtitleFrame.ts', options: {cssInjectionMode: 'manual'}},
    ];
}

function generateClassicLoaders(isProduction = false, withEntryCss = false): Record<string, string> {
    const entries = buildSharedEntries();
    const plugin = sharedContentScriptBuildPlugin(entries, isProduction);
    const emitted: Array<{type: 'asset'; fileName: string; source: string}> = [];
    const bundle: Record<string, any> = Object.fromEntries(entries.map(entry => [
        `content-scripts/chunks/${entry.name}.esm.js`,
        {
            type: 'chunk',
            fileName: `content-scripts/chunks/${entry.name}.esm.js`,
            imports: [],
            dynamicImports: [],
            viteMetadata: {importedCss: new Set(withEntryCss && entry.name === 'content' ? ['assets/cs-content.css'] : [])},
        },
    ]));
    if (withEntryCss) {
        bundle['assets/cs-content.css'] = {type: 'asset', fileName: 'assets/cs-content.css', source: '.fr-ok{color:green}'};
    }
    plugin.generateBundle.handler.call({emitFile: (file) => emitted.push(file)}, {}, bundle);
    return Object.fromEntries(emitted.map(item => [item.fileName, item.source]));
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('P0-1: WXT ContentScriptContext shared ESM event namespace', () => {
    it('按 this.contentScriptName 隔离启动与路由事件，不残留 :html:wxt:', () => {
        const plugin = sharedContentScriptBuildPlugin(buildSharedEntries(), true);
        const customEventsRaw = readFileSync(resolve(PROJECT_ROOT, 'node_modules/wxt/dist/utils/internal/custom-events.mjs'), 'utf8');
        const contextRaw = readFileSync(resolve(PROJECT_ROOT, 'node_modules/wxt/dist/utils/content-script-context.mjs'), 'utf8');
        const watcherRaw = readFileSync(resolve(PROJECT_ROOT, 'node_modules/wxt/dist/utils/internal/location-watcher.mjs'), 'utf8');

        const customEventsCode = plugin.transform.handler(customEventsRaw, '/repo/node_modules/wxt/dist/utils/internal/custom-events.mjs')!.code;
        const contextCode = plugin.transform.handler(contextRaw, '/repo/node_modules/wxt/dist/utils/content-script-context.mjs')!.code;
        const watcherCode = plugin.transform.handler(watcherRaw, '/repo/node_modules/wxt/dist/utils/internal/location-watcher.mjs')!.code;

        expect(customEventsCode).not.toContain('import.meta.env.ENTRYPOINT');
        expect(contextCode).not.toContain('import.meta.env.ENTRYPOINT');

        const stripModuleSyntax = (code: string) => code
            .replace(/^import\s+[\s\S]*?;\s*$/gmu, '')
            .replace(/^export\s+\{[\s\S]*?\};\s*$/gmu, '');

        const doc = new EventTarget();
        const win = new EventTarget();
        const dispatchedDocTypes: string[] = [];
        const postedMessages: unknown[] = [];
        const origDispatch = doc.dispatchEvent.bind(doc);
        doc.dispatchEvent = (event: Event) => {
            dispatchedDocTypes.push(event.type);
            return origDispatch(event);
        };
        const sandbox: Record<string, unknown> = {
            browser: {runtime: {id: 'ext-123'}},
            logger: {debug: () => undefined},
            document: doc,
            window: Object.assign(win, {postMessage: (msg: unknown) => postedMessages.push(msg)}),
            location: {href: 'https://example.com/a'},
            globalThis: {},
            Event,
            CustomEvent,
            AbortController,
            URL,
            setInterval,
            clearInterval,
            setTimeout,
            clearTimeout,
        };
        const combined = [
            stripModuleSyntax(customEventsCode),
            stripModuleSyntax(watcherCode),
            stripModuleSyntax(contextCode),
            'globalThis.__exports = { ContentScriptContext, WxtLocationChangeEvent, getUniqueEventName };',
        ].join('\n');
        runInNewContext(combined, sandbox);

        const {ContentScriptContext: Ctx, WxtLocationChangeEvent, getUniqueEventName} = (sandbox.globalThis as any).__exports;
        expect(getUniqueEventName('wxt:content-script-started', 'content')).toBe('ext-123:content:wxt:content-script-started');
        expect(getUniqueEventName('wxt:content-script-started', 'supportedFrame')).toBe('ext-123:supportedFrame:wxt:content-script-started');

        const firstContent = new Ctx('content');
        const firstSupported = new Ctx('supportedFrame');
        const contentInvalidated = vi.fn();
        const supportedInvalidated = vi.fn();
        firstContent.onInvalidated(contentInvalidated);
        firstSupported.onInvalidated(supportedInvalidated);

        const onLocationChange = vi.fn();
        firstContent.addEventListener(win, 'wxt:locationchange', onLocationChange);
        win.dispatchEvent(new WxtLocationChangeEvent(new URL('https://example.com/b'), new URL('https://example.com/a'), 'supportedFrame'));
        expect(onLocationChange).not.toHaveBeenCalled();
        win.dispatchEvent(new WxtLocationChangeEvent(new URL('https://example.com/b'), new URL('https://example.com/a'), 'content'));
        expect(onLocationChange).toHaveBeenCalledOnce();

        // 启动新的 content 实例应只使旧 content 实例失效，不影响 supportedFrame
        const secondContent = new Ctx('content');
        expect(contentInvalidated).toHaveBeenCalledOnce();
        expect(supportedInvalidated).not.toHaveBeenCalled();
        expect(firstContent.isInvalid).toBe(true);
        expect(firstSupported.isInvalid).toBe(false);
        expect(secondContent.isInvalid).toBe(false);
        expect(dispatchedDocTypes).toEqual([
            'ext-123:content:wxt:content-script-started',
            'ext-123:supportedFrame:wxt:content-script-started',
            'ext-123:content:wxt:content-script-started',
        ]);
        expect(dispatchedDocTypes.some(type => type.includes(':html:wxt:'))).toBe(false);
        expect(postedMessages.every((msg: any) => !String(msg.type).includes(':html:wxt:'))).toBe(true);

        firstSupported.notifyInvalidated();
        secondContent.notifyInvalidated();
    });
});

describe('P0-2 & P1-1: Reentrant ESM boot & hardened classic loader', () => {
    it('变换后的虚拟入口导出可重入 __fluentReadBoot，重复调用每次执行 main 且 initPlugins 仅一次', async () => {
        const plugin = sharedContentScriptBuildPlugin(buildSharedEntries(), true);
        const virtualRaw = readFileSync(
            resolve(PROJECT_ROOT, 'node_modules/wxt/dist/virtual/content-script-isolated-world-entrypoint.mjs'),
            'utf8',
        );
        const transformed = plugin.transform.handler(
            virtualRaw,
            '\0virtual:wxt-content-script-isolated-world-entrypoint?/repo/entrypoints/videoSubtitleFrame.ts',
        )!.code;

        const initPlugins = vi.fn();
        const main = vi.fn(async (ctx: {name: string}) => ctx.name);
        class FakeCtx {
            constructor(public readonly name: string, public readonly options: unknown) {}
        }
        const stripped = transformed
            .replace(/^import\s+[\s\S]*?;\s*$/gmu, '')
            .replaceAll('import.meta.env.MODE', '"production"')
            .replace('export async function __fluentReadBoot()', 'async function __fluentReadBoot()')
            .replace('export default __fluentReadBoot;', 'globalThis.__boot = __fluentReadBoot;');
        const sandbox: Record<string, unknown> = {
            definition: {main, registration: 'runtime'},
            ContentScriptContext: FakeCtx,
            initPlugins,
            console,
            globalThis: {},
        };
        runInNewContext(stripped, sandbox);
        const boot = (sandbox.globalThis as any).__boot as () => Promise<string>;
        expect(main).not.toHaveBeenCalled();
        expect(initPlugins).not.toHaveBeenCalled();

        expect(await boot()).toBe('videoSubtitleFrame');
        expect(await boot()).toBe('videoSubtitleFrame');
        expect(initPlugins).toHaveBeenCalledOnce();
        expect(main).toHaveBeenCalledTimes(2);
    });

    it('classic loader 安全处理失效代理、opaque origin 与非 2xx CSS 响应，并放行正常源真实错误', async () => {
        const loaders = generateClassicLoaders(false);
        const contentLoader = loaders['content-scripts/content.js']!;
        const videoLoader = loaders['content-scripts/videoSubtitleFrame.js']!;

        const runLoader = (
            code: string,
            env: {
                browser?: unknown;
                chrome?: unknown;
                origin?: string;
                fetch?: unknown;
                importImpl?: (url: string) => Promise<unknown>;
            },
        ) => {
            const importCalls: string[] = [];
            const mocked = code.replace('import(u)', '__mockImport(u)');
            const globalObj: Record<string, unknown> = {
                location: {origin: env.origin ?? 'https://example.com'},
            };
            const warnings: unknown[][] = [];
            const context: Record<string, unknown> = {
                browser: env.browser,
                chrome: env.chrome,
                fetch: env.fetch,
                console: {warn: (...args: unknown[]) => warnings.push(args)},
                globalThis: globalObj,
                __mockImport: (url: string) => {
                    importCalls.push(url);
                    return env.importImpl ? env.importImpl(url) : Promise.resolve({});
                },
            };
            runInNewContext(mocked, context);
            return {importCalls, globalObj, warnings};
        };

        // 1. 代理读取 r.id 直接抛错时不产生同步异常或导入调用
        const deadProxyRuntime = Object.defineProperty({}, 'id', {
            get() { throw new Error('Extension context invalidated'); },
        });
        expect(() => runLoader(videoLoader, {browser: {runtime: deadProxyRuntime}})).not.toThrow();

        // 2. 重复执行 classic loader 每次都会触发 __fluentReadBoot()
        const boot = vi.fn();
        const liveBrowser = {runtime: {id: 'ext-id', getURL: (p: string) => `chrome-extension://ext-id/${p.replace(/^\//u, '')}`}};
        const first = runLoader(videoLoader, {browser: liveBrowser, importImpl: async () => ({__fluentReadBoot: boot})});
        const second = runLoader(videoLoader, {browser: liveBrowser, importImpl: async () => ({__fluentReadBoot: boot})});
        await Promise.resolve();
        await Promise.resolve();
        expect(first.importCalls).toEqual(['chrome-extension://ext-id/content-scripts/chunks/videoSubtitleFrame.esm.js']);
        expect(second.importCalls).toEqual(['chrome-extension://ext-id/content-scripts/chunks/videoSubtitleFrame.esm.js']);
        expect(boot).toHaveBeenCalledTimes(2);

        // 3. opaque origin ("null") 导入失败时不产生未处理拒绝
        const opaqueRejected = vi.fn();
        process.once('unhandledRejection', opaqueRejected);
        runLoader(videoLoader, {
            browser: liveBrowser,
            origin: 'null',
            importImpl: () => Promise.reject(new TypeError('Failed to fetch dynamically imported module')),
        });
        await new Promise(r => setTimeout(r, 10));
        process.off('unhandledRejection', opaqueRejected);
        expect(opaqueRejected).not.toHaveBeenCalled();

        // 4. 异步导入期间代理失效（catch 内读取 r.id 抛错）不产生未处理拒绝
        let alive = true;
        const dyingRuntime = {
            get id() {
                if (!alive) throw new Error('Extension context invalidated');
                return 'ext-id';
            },
            getURL: (p: string) => `chrome-extension://ext-id/${p}`,
        };
        const dyingRejected = vi.fn();
        process.once('unhandledRejection', dyingRejected);
        runLoader(videoLoader, {
            browser: {runtime: dyingRuntime},
            importImpl: () => {
                alive = false;
                return Promise.reject(new Error('network abort'));
            },
        });
        await new Promise(r => setTimeout(r, 10));
        process.off('unhandledRejection', dyingRejected);
        expect(dyingRejected).not.toHaveBeenCalled();

        // 5. loadCss：校验 hasEntryCss=false 零请求快路径，以及 hasEntryCss=true 的 r.id 失效、非 2xx 响应及成功缓存
        const zeroCssFetch = vi.fn();
        const zeroCssRun = runLoader(contentLoader, {
            browser: {runtime: {id: 'ext-id', getURL: (p: string) => `chrome-extension://ext-id/${p.replace(/^\//u, '')}`}},
            fetch: zeroCssFetch,
            importImpl: async () => ({__fluentReadBoot: vi.fn()}),
        });
        const zeroCssHelper = (zeroCssRun.globalObj.__FLUENTREAD_CONTENT_UI_CSS__ as Record<string, {loadCss: () => Promise<string>}>).content!;
        expect(await zeroCssHelper.loadCss()).toBe('');
        expect(zeroCssFetch).not.toHaveBeenCalled();
        expect(zeroCssRun.warnings).toHaveLength(0);

        const contentWithCssLoader = generateClassicLoaders(false, true)['content-scripts/content.js']!;
        let cssRuntimeAlive: boolean | 'throw' = true;
        const cssRuntime = {
            get id() {
                if (cssRuntimeAlive === 'throw') throw new Error('invalidated');
                return cssRuntimeAlive ? 'ext-id' : undefined;
            },
            getURL: (p: string) => `chrome-extension://ext-id/${p.replace(/^\//u, '')}`,
        };
        const fetchMock = vi.fn();
        const uiRun = runLoader(contentWithCssLoader, {
            browser: {runtime: cssRuntime},
            fetch: fetchMock,
            importImpl: async () => ({__fluentReadBoot: vi.fn()}),
        });
        const cssHelper = (uiRun.globalObj.__FLUENTREAD_CONTENT_UI_CSS__ as Record<string, {loadCss: () => Promise<string>}>).content!;
        // 非 2xx 响应不写入缓存，后续仍可恢复；成功响应在扩展存活期间复用缓存
        fetchMock.mockResolvedValueOnce({ok: false, status: 404, text: async () => '<html>404</html>'});
        expect(await cssHelper.loadCss()).toBe('');
        expect(uiRun.warnings.length).toBe(1);

        fetchMock.mockResolvedValueOnce({ok: true, status: 200, text: async () => '.ok{color:green}'});
        expect(await cssHelper.loadCss()).toBe('.ok{color:green}');
        expect(await cssHelper.loadCss()).toBe('.ok{color:green}');
        expect(fetchMock).toHaveBeenCalledTimes(2);

        // Safari CSP 拦截内容脚本直接 fetch(content.css) 时，通过后台 loadContentUiCss 安全回退恢复样式
        const sendMessageMock = vi.fn()
            .mockRejectedValueOnce(new Error('background unavailable'))
            .mockResolvedValueOnce({success: true, css: '.fr-recovered{position:fixed}'});
        const cspRun = runLoader(contentWithCssLoader, {
            browser: {runtime: {...cssRuntime, sendMessage: sendMessageMock}},
            fetch: vi.fn().mockRejectedValue(new TypeError('Load failed')),
            importImpl: async () => ({__fluentReadBoot: vi.fn()}),
        });
        const cspCssHelper = (cspRun.globalObj.__FLUENTREAD_CONTENT_UI_CSS__ as Record<string, {loadCss: () => Promise<string>}>).content!;
        expect(await cspCssHelper.loadCss()).toBe('');
        expect(cspRun.warnings.length).toBe(1);

        expect(await cspCssHelper.loadCss()).toBe('.fr-recovered{position:fixed}');
        expect(await cspCssHelper.loadCss()).toBe('.fr-recovered{position:fixed}');
        expect(sendMessageMock).toHaveBeenCalledTimes(2);
        expect(sendMessageMock).toHaveBeenCalledWith({type: 'loadContentUiCss', path: '/content-scripts/content.css'});
        expect(cspRun.warnings.length).toBe(1);

        cssRuntimeAlive = false;
        fetchMock.mockClear();
        expect(await cssHelper.loadCss()).toBe('');
        expect(fetchMock).not.toHaveBeenCalled();

        cssRuntimeAlive = 'throw';
        expect(await cssHelper.loadCss()).toBe('');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('classic loader 在 Safari 模块导入被中断时以缓存穿透参数重试恢复，并在 pagehide 离页时静默止损', async () => {
        const loaders = generateClassicLoaders(true);
        const contentLoader = loaders['content-scripts/content.js']!;

        const runWithLifecycle = (importImpl: (url: string) => Promise<unknown>) => {
            const importCalls: string[] = [];
            const listeners = new Map<string, Set<(event: unknown) => void>>();
            const mocked = contentLoader.replace('import(u)', '__mockImport(u)');
            const globalObj: Record<string, unknown> = {
                location: {origin: 'https://example.com', protocol: 'https:'},
                addEventListener(type: string, fn: (event: unknown) => void) {
                    const set = listeners.get(type) ?? new Set();
                    set.add(fn);
                    listeners.set(type, set);
                },
                removeEventListener(type: string, fn: (event: unknown) => void) {
                    listeners.get(type)?.delete(fn);
                },
            };
            const liveBrowser = {
                runtime: {
                    id: 'org.fluentread.safari',
                    getURL: (p: string) => `safari-web-extension://uuid/${p.replace(/^\//u, '')}`,
                },
            };
            runInNewContext(mocked, {
                browser: liveBrowser,
                document: {contentType: 'text/html', documentElement: null},
                globalThis: globalObj,
                setTimeout: (fn: () => void) => { fn(); return 0; },
                __mockImport: (url: string) => {
                    importCalls.push(url);
                    return importImpl(url);
                },
            });
            return {
                importCalls,
                listeners,
                dispatch(type: string, event: unknown) {
                    for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
                },
            };
        };

        // 1) Safari window.stop() / stopLoading() 中断首次 import -> 用 ?fr_retry=1 穿透 WebKit ModuleMap 并恢复启动
        const bootRecovered = vi.fn(async () => undefined);
        const retryRun = runWithLifecycle(async (url) => {
            if (!url.includes('fr_retry=')) throw new TypeError('Importing a module script failed.');
            return {__fluentReadBoot: bootRecovered};
        });
        await vi.waitFor(() => expect(bootRecovered).toHaveBeenCalledOnce());
        expect(retryRun.importCalls).toEqual([
            'safari-web-extension://uuid/content-scripts/chunks/content.esm.js',
            'safari-web-extension://uuid/content-scripts/chunks/content.esm.js?fr_retry=1',
        ]);
        expect(retryRun.listeners.get('pagehide')?.size ?? 0).toBe(0);

        // 2) 真实 pagehide（isTrusted: true）触发时：中止的 import 静默结束，不重试、不抛出未处理拒绝
        const pagehideRejected = vi.fn();
        process.once('unhandledRejection', pagehideRejected);
        let rejectPending!: (reason?: unknown) => void;
        const hideRun = runWithLifecycle(() => new Promise((_res, rej) => { rejectPending = rej; }));
        // 非受信任 pagehide 不应误拦截
        hideRun.dispatch('pagehide', {isTrusted: false});
        expect(hideRun.importCalls).toHaveLength(1);
        hideRun.dispatch('pagehide', {isTrusted: true});
        rejectPending(new TypeError('Importing a module script failed.'));
        await new Promise((r) => setTimeout(r, 15));
        process.off('unhandledRejection', pagehideRejected);
        expect(pagehideRejected).not.toHaveBeenCalled();
        expect(hideRun.importCalls).toHaveLength(1);
        expect(hideRun.listeners.get('pagehide')?.size ?? 0).toBe(0);
    });
});

describe('P0-2: youtubeEmbedBootstrap startup verification & bounded retry', () => {
    it('executeScript 返回 injected:true 但运行时未启动时按有界延迟重试，启动标记出现后自动停止', async () => {
        vi.resetModules();
        vi.useFakeTimers();
        const sendMessage = vi.fn().mockResolvedValue({injected: true});
        const page = Object.assign(new EventTarget(), {
            top: {} as unknown,
            location: new URL('https://www.youtube.com/embed/abcdefghijk'),
        }) as unknown as Record<string, unknown>;
        const doc = Object.assign(new EventTarget(), {readyState: 'complete', referrer: '', visibilityState: 'visible'});
        vi.stubGlobal('window', page);
        vi.stubGlobal('document', doc);
        vi.stubGlobal('browser', {runtime: {sendMessage}});

        const {startYoutubeEmbedBootstrap} = await import('@/src/app/content/youtubeEmbedBootstrap');
        const context = {isInvalid: false, onInvalidated: () => () => undefined} as unknown as ContentScriptContext;

        // Case 1: injected:true 但运行时未启动 -> 1500ms 后自动重试（最多 MAX_INJECT_RETRIES=2 次，共 3 次）
        await startYoutubeEmbedBootstrap(context);
        expect(sendMessage).toHaveBeenCalledTimes(1);
        expect(sendMessage).toHaveBeenCalledWith({type: VIDEO_SUBTITLE_FRAME_INJECT_MESSAGE});

        await vi.advanceTimersByTimeAsync(1500);
        expect(sendMessage).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(1500);
        expect(sendMessage).toHaveBeenCalledTimes(3);

        // 达到上限后不再继续重试
        await vi.advanceTimersByTimeAsync(5000);
        expect(sendMessage).toHaveBeenCalledTimes(3);

        // Case 2: 核验窗口内运行时设置启动标记 -> 定时器回调直接清理且不再重试
        sendMessage.mockClear();
        sendMessage.mockResolvedValue({injected: true});
        await startYoutubeEmbedBootstrap(context);
        expect(sendMessage).toHaveBeenCalledTimes(1);
        page[VIDEO_SUBTITLE_FRAME_STARTED_KEY] = true;
        await vi.advanceTimersByTimeAsync(1500);
        expect(sendMessage).toHaveBeenCalledTimes(1);

        // Case 3: executeScript 同步期间运行时已标记启动 -> 立即完成，零额外定时器
        delete page[VIDEO_SUBTITLE_FRAME_STARTED_KEY];
        sendMessage.mockClear();
        sendMessage.mockImplementationOnce(async () => {
            page[VIDEO_SUBTITLE_FRAME_STARTED_KEY] = true;
            return {injected: true};
        });
        await startYoutubeEmbedBootstrap(context);
        expect(sendMessage).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(5000);
        expect(sendMessage).toHaveBeenCalledTimes(1);
    });
});

describe('P0-3: Background SW fault isolation & early message registration', () => {
    it('startBackgroundApp 优先安装消息运行时并隔离所有非核心子系统异常', async () => {
        vi.resetModules();
        const callOrder: string[] = [];
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const updateMenu = vi.fn();
        const updateBadge = vi.fn();
        let capturedOnFullPageStateChanged: ((tabId: number) => void) | undefined;

        vi.doMock('@/src/app/background/messageRuntime', () => ({
            installBackgroundMessageRuntime: vi.fn((opts: {onFullPageStateChanged?: (tabId: number) => void}) => {
                callOrder.push('message');
                capturedOnFullPageStateChanged = opts.onFullPageStateChanged;
            }),
        }));
        vi.doMock('@/src/app/background/requestHeaderRuntime', () => ({
            installRequestHeaderRuntime: vi.fn(() => {
                callOrder.push('requestHeader');
                throw new Error('DNR unavailable');
            }),
        }));
        vi.doMock('@/src/app/background/thunderbirdMessageRuntime', () => ({
            installThunderbirdMessageRuntime: vi.fn(() => {
                callOrder.push('thunderbird');
                throw new Error('Thunderbird API missing');
            }),
        }));
        vi.doMock('@/src/app/background/contextMenuRuntime', () => ({
            installBackgroundContextMenus: vi.fn(() => {
                callOrder.push('contextMenus');
                return {isSupported: true, update: updateMenu};
            }),
        }));
        vi.doMock('@/src/app/background/toolbarActionRuntime', () => ({
            installToolbarActionRuntime: vi.fn(() => {
                callOrder.push('toolbarAction');
                throw new Error('action unavailable');
            }),
        }));
        vi.doMock('@/src/app/background/badgeRuntime', () => ({
            installBackgroundBadge: vi.fn(() => {
                callOrder.push('badge');
                return {isSupported: true, update: updateBadge};
            }),
        }));
        vi.doMock('@/src/app/background/maintenanceRuntime', () => ({
            installBackgroundMaintenance: vi.fn(() => {
                callOrder.push('maintenance');
                throw new Error('alarms unavailable');
            }),
        }));
        vi.stubGlobal('browser', {});

        const {startBackgroundApp} = await import('@/src/app/background/runtime');
        expect(() => startBackgroundApp()).not.toThrow();
        expect(callOrder[0]).toBe('message');
        expect(callOrder).toEqual(['message', 'requestHeader', 'thunderbird', 'contextMenus', 'toolbarAction', 'badge', 'maintenance']);
        expect(errorSpy).toHaveBeenCalledTimes(4);

        capturedOnFullPageStateChanged?.(42);
        expect(updateMenu).toHaveBeenCalledWith(42);
        expect(updateBadge).toHaveBeenCalledWith(42);
    });

    it('installBackgroundMessageRuntime 隔离辅助子运行时故障，保留核心 onMessage 监听注册', async () => {
        vi.doUnmock('@/src/app/background/messageRuntime');
        vi.resetModules();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const addMessageListener = vi.fn();
        const browserMock = {
            runtime: {
                id: 'ext-id',
                getURL: (path: string) => `chrome-extension://ext-id/${path.replace(/^\//u, '')}`,
                getManifest: () => ({version: '0.0.45', action: {default_popup: 'popup.html'}}),
                sendMessage: vi.fn(),
                onMessage: {addListener: addMessageListener},
                onConnect: {addListener: vi.fn()},
            },
            tabs: {
                sendMessage: vi.fn(),
                onRemoved: {addListener: vi.fn(() => {
                    if (addMessageListener.mock.calls.length > 0) throw new Error('tabs.onRemoved failed');
                })},
                onUpdated: {addListener: vi.fn()},
            },
            commands: {onCommand: {addListener: vi.fn()}},
            storage: {
                local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)},
                onChanged: {addListener: vi.fn()},
            },
            alarms: {
                onAlarm: {addListener: vi.fn()},
                get: vi.fn(async () => undefined),
                create: vi.fn(async () => undefined),
            },
            extension: {inIncognitoContext: false},
        };
        vi.stubGlobal('browser', browserMock);
        vi.doMock('webextension-polyfill', () => ({default: browserMock}));
        vi.doMock('@/src/services/config/store', async (importOriginal) => {
            const actual = await importOriginal<typeof import('@/src/services/config/store')>();
            return {
                ...actual,
                config: {
                    ...actual.config,
                    on: true, from: 'auto', to: 'zh-CN', service: 'google',
                    glossaryLibraries: [], glossaryEnabled: false,
                    vocabularyBookEnabled: false, vocabularyReencounterEnabled: false,
                },
                configReady: Promise.resolve(),
                subscribeConfig: vi.fn(() => () => undefined),
            };
        });
        vi.doMock('@/src/features/vocabulary/repository', () => ({vocabularyBook: {}, vocabularyBookDb: {}}));
        vi.doMock('@/src/app/translation/runtime', () => ({
            bulkLookupTranslationCache: vi.fn(),
            bulkLookupVideoTranslationCache: vi.fn(),
            clearTranslationCache: vi.fn(),
            getTranslationCacheStats: vi.fn(),
            translateWithCache: vi.fn(),
        }));

        vi.doMock('@/src/app/background/materialRuntimes', () => ({
            installMaterialRuntimes: vi.fn(() => { throw new Error('material failed'); }),
        }));
        vi.doMock('@/src/app/background/writingRuntime', () => ({
            installWritingBackgroundRuntime: vi.fn(() => { throw new Error('writing failed'); }),
        }));
        vi.doMock('@/src/app/background/harnessRuntime', () => ({
            installHarnessBackgroundRuntime: vi.fn(() => { throw new Error('harness failed'); }),
        }));
        vi.doMock('@/src/app/background/configStorageRuntime', () => ({
            createConfigImageOcrLanguageStorage: vi.fn(() => ({load: vi.fn(), save: vi.fn()})),
            installBrowserTabBroadcastRuntime: vi.fn(() => { throw new Error('tabBroadcast failed'); }),
            installBrowserConfigStorageBroadcast: vi.fn(() => { throw new Error('configBroadcast failed'); }),
        }));
        vi.doMock('@/src/features/selection-translation/background/pageZoomHandler', () => ({
            createSelectionPageZoomBrowserPort: vi.fn(() => ({
                getZoom: vi.fn(async () => 1),
                installZoomChangeListener: vi.fn(() => { throw new Error('zoom failed'); }),
            })),
            createSelectionPageZoomHandler: vi.fn(() => ({type: 'selectionPageZoom', handle: vi.fn()})),
        }));

        const {installBackgroundMessageRuntime} = await import('@/src/app/background/messageRuntime');
        const {TabTranslationStateStore} = await import('@/src/app/background/tabTranslationState');
        addMessageListener.mockClear();
        errorSpy.mockClear();
        expect(() => installBackgroundMessageRuntime({
            tabTranslationStates: new TabTranslationStateStore(),
            onFullPageStateChanged: vi.fn(),
        })).not.toThrow();
        expect(addMessageListener).toHaveBeenCalledOnce();
        expect(errorSpy.mock.calls.length).toBeGreaterThanOrEqual(6);

        // Exercise the installed listener: a hub-only lazy type list used to drop settings messages.
        const send = addMessageListener.mock.calls[0][0];
        const settings = {id: browserMock.runtime.id, url: browserMock.runtime.getURL('/options.html')};
        await expect(send({type: 'fluentReadCancelLocalTranslationTrial', requestId: 'trial'}, settings))
            .resolves.toEqual({success: true});
        await expect(send({type: 'fluentReadTryLocalTranslation', model: 'unknown'}, settings))
            .resolves.toMatchObject({error: 'LOCAL_TRANSLATION_INVALID_MODEL'});
        const sender = {id: browserMock.runtime.id, tab: {id: 1}};
        await expect(send({type: 'fluentReadGetVideoAiSubtitleCache', source: {}}, sender))
            .resolves.toMatchObject({success: true, hit: false});
        await expect(send({type: 'fluentReadCancelVideoReading', requestId: 'reading-1'}, sender))
            .resolves.toEqual({success: true, cancelled: false});
        await expect(send({type: 'fluentReadAnnotateVideoReading', requestId: 'reading-1', text: '中文', language: 'zh'}, sender))
            .resolves.toMatchObject({success: false, error: '读音标注已取消'});
        await expect(send({type: 'getTranslationCacheStats'}, {id: browserMock.runtime.id, url: 'https://example.com', tab: {id: 1}}))
            .resolves.toMatchObject({success: false, error: expect.stringContaining('无权读取')});
        await expect(send({type: 'clearTranslationCache'}, {id: 'foreign-ext', url: 'https://example.com', tab: {id: 1}}))
            .resolves.toMatchObject({success: false, error: expect.stringContaining('无权清理')});
        await expect(send({type: 'clearTranslationCache'}, {id: browserMock.runtime.id, url: 'https://example.com/article', tab: {id: 1}}))
            .resolves.toEqual({success: true});
    });

    it('installBackgroundMessageRuntime 向 harness 传入 writingRuntime.cancelAll 而非破坏性 dispose', async () => {
        vi.doUnmock('@/src/app/background/messageRuntime');
        vi.resetModules();
        const addMessageListener = vi.fn();
        const browserMock = {
            runtime: {
                id: 'ext-id',
                getURL: (path: string) => `chrome-extension://ext-id/${path.replace(/^\//u, '')}`,
                getManifest: () => ({version: '0.0.45', action: {default_popup: 'popup.html'}}),
                sendMessage: vi.fn(),
                onMessage: {addListener: addMessageListener},
                onConnect: {addListener: vi.fn()},
            },
            tabs: {
                sendMessage: vi.fn(),
                onRemoved: {addListener: vi.fn()},
                onUpdated: {addListener: vi.fn()},
            },
            commands: {onCommand: {addListener: vi.fn()}},
            storage: {
                local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)},
                onChanged: {addListener: vi.fn()},
            },
            alarms: {
                onAlarm: {addListener: vi.fn()},
                get: vi.fn(async () => undefined),
                create: vi.fn(async () => undefined),
            },
            extension: {inIncognitoContext: false},
        };
        vi.stubGlobal('browser', browserMock);
        vi.doMock('webextension-polyfill', () => ({default: browserMock}));
        vi.doMock('@/src/services/config/store', async (importOriginal) => {
            const actual = await importOriginal<typeof import('@/src/services/config/store')>();
            return {
                ...actual,
                config: {
                    ...actual.config,
                    on: true, from: 'auto', to: 'zh-CN', service: 'google',
                    glossaryLibraries: [], glossaryEnabled: false,
                    vocabularyBookEnabled: false, vocabularyReencounterEnabled: false,
                },
                configReady: Promise.resolve(),
                subscribeConfig: vi.fn(() => () => undefined),
            };
        });
        vi.doMock('@/src/features/vocabulary/repository', () => ({vocabularyBook: {}, vocabularyBookDb: {}}));
        vi.doMock('@/src/app/translation/runtime', () => ({
            bulkLookupTranslationCache: vi.fn(),
            bulkLookupVideoTranslationCache: vi.fn(),
            clearTranslationCache: vi.fn(),
            getTranslationCacheStats: vi.fn(),
            translateWithCache: vi.fn(),
        }));
        vi.doMock('@/src/app/background/materialRuntimes', () => ({
            installMaterialRuntimes: vi.fn(),
        }));
        const writingDispose = vi.fn();
        const writingCancelAll = vi.fn();
        const writingHandle = Object.assign(writingDispose, {cancelAll: writingCancelAll});
        vi.doMock('@/src/app/background/writingRuntime', () => ({
            installWritingBackgroundRuntime: vi.fn(() => writingHandle),
        }));
        let receivedCancelWriting: (() => void) | undefined;
        vi.doMock('@/src/app/background/harnessRuntime', () => ({
            installHarnessBackgroundRuntime: vi.fn((cancelWriting?: () => void) => {
                receivedCancelWriting = cancelWriting;
                return {type: 'fluentReadHarness', handle: vi.fn()};
            }),
        }));
        vi.doMock('@/src/app/background/configStorageRuntime', () => ({
            createConfigImageOcrLanguageStorage: vi.fn(() => ({load: vi.fn(), save: vi.fn()})),
            installBrowserTabBroadcastRuntime: vi.fn(() => ({
                registerContentReceiver: vi.fn(),
                queryTabs: vi.fn(async () => []),
                sendTabMessage: vi.fn(async () => undefined),
                broadcastTabMessage: vi.fn(async () => undefined),
                removeTab: vi.fn(async () => undefined),
            })),
            installBrowserConfigStorageBroadcast: vi.fn(),
        }));
        vi.doMock('@/src/features/selection-translation/background/pageZoomHandler', () => ({
            createSelectionPageZoomBrowserPort: vi.fn(() => ({
                getZoom: vi.fn(async () => 1),
                installZoomChangeListener: vi.fn(),
            })),
            createSelectionPageZoomHandler: vi.fn(() => ({type: 'selectionPageZoom', handle: vi.fn()})),
        }));

        const {installBackgroundMessageRuntime} = await import('@/src/app/background/messageRuntime');
        const {TabTranslationStateStore} = await import('@/src/app/background/tabTranslationState');
        installBackgroundMessageRuntime({
            tabTranslationStates: new TabTranslationStateStore(),
            onFullPageStateChanged: vi.fn(),
        });

        expect(receivedCancelWriting).toBe(writingCancelAll);
        expect(receivedCancelWriting).not.toBe(writingDispose);
        receivedCancelWriting?.();
        expect(writingCancelAll).toHaveBeenCalledOnce();
        expect(writingDispose).not.toHaveBeenCalled();
    });

    it.each([
        {browser: 'firefox', manifestVersion: 2 as const, scheme: 'moz-extension'},
        {browser: 'safari', manifestVersion: 2 as const, scheme: 'safari-web-extension'},
        {browser: 'chrome', manifestVersion: 3 as const, scheme: 'chrome-extension'},
    ])('installBackgroundMessageRuntime 在 $browser MV$manifestVersion 按契约注册、直投并清理零 IPC 页面监听', async ({browser, manifestVersion, scheme}) => {
        vi.doUnmock('@/src/app/background/messageRuntime');
        vi.resetModules();
        const addMessageListener = vi.fn();
        const sendMessage = vi.fn(async () => undefined);
        const clearTranslationCache = vi.fn(async () => undefined);
        const browserMock = {
            runtime: {
                id: `ext-${browser}`,
                getURL: (path: string) => `${scheme}://ext-${browser}/${path.replace(/^\//u, '')}`,
                getManifest: () => ({version: '0.0.45', action: {default_popup: 'popup.html'}}),
                sendMessage,
                onMessage: {addListener: addMessageListener},
                onConnect: {addListener: vi.fn()},
            },
            tabs: {
                sendMessage: vi.fn(),
                onRemoved: {addListener: vi.fn()},
                onUpdated: {addListener: vi.fn()},
            },
            commands: {onCommand: {addListener: vi.fn()}},
            storage: {
                local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)},
                onChanged: {addListener: vi.fn()},
            },
            alarms: {
                onAlarm: {addListener: vi.fn()},
                get: vi.fn(async () => undefined),
                create: vi.fn(async () => undefined),
            },
            extension: {inIncognitoContext: false},
        };
        const bgWindow = new EventTarget() as EventTarget & {__fluentReadExtensionPageMessage?: unknown};
        const addEventListenerSpy = vi.spyOn(bgWindow, 'addEventListener');
        vi.stubGlobal('window', bgWindow);
        vi.stubGlobal('browser', browserMock);
        vi.doMock('webextension-polyfill', () => ({default: browserMock}));
        vi.doMock('@/src/platform/storage/configStorageRuntime', () => ({
            configStorage: {
                writeOwner: true,
                getItem: vi.fn(async () => null),
                setItem: vi.fn(async () => undefined),
                removeItem: vi.fn(async () => undefined),
                watch: vi.fn(() => () => undefined),
            },
            createBrowserPublicConfigProjectionPort: vi.fn(() => ({
                read: vi.fn(async () => null),
                write: vi.fn(async () => undefined),
            })),
            isBackgroundContext: () => true,
        }));
        vi.doMock('@/src/services/config/store', async (importOriginal) => {
            const actual = await importOriginal<typeof import('@/src/services/config/store')>();
            return {
                ...actual,
                config: {
                    ...actual.config,
                    on: true, from: 'auto', to: 'zh-CN', service: 'google',
                    glossaryLibraries: [], glossaryEnabled: false,
                    vocabularyBookEnabled: false, vocabularyReencounterEnabled: false,
                },
                configReady: Promise.resolve(),
                subscribeConfig: vi.fn(() => () => undefined),
            };
        });
        vi.doMock('@/src/features/vocabulary/repository', () => ({vocabularyBook: {}, vocabularyBookDb: {}}));
        vi.doMock('@/src/app/translation/runtime', () => ({
            bulkLookupTranslationCache: vi.fn(),
            bulkLookupVideoTranslationCache: vi.fn(),
            clearTranslationCache,
            getTranslationCacheStats: vi.fn(),
            translateWithCache: vi.fn(),
        }));
        vi.doMock('@/src/app/background/materialRuntimes', () => ({installMaterialRuntimes: vi.fn()}));
        vi.doMock('@/src/app/background/writingRuntime', () => ({installWritingBackgroundRuntime: vi.fn()}));
        vi.doMock('@/src/app/background/harnessRuntime', () => ({installHarnessBackgroundRuntime: vi.fn(() => null)}));
        vi.doMock('@/src/app/background/configStorageRuntime', () => ({
            createConfigImageOcrLanguageStorage: vi.fn(() => ({load: vi.fn(), save: vi.fn()})),
            installBrowserTabBroadcastRuntime: vi.fn(() => ({
                registerContentReceiver: vi.fn(),
                queryTabs: vi.fn(async () => []),
                sendTabMessage: vi.fn(async () => undefined),
                broadcastTabMessage: vi.fn(async () => undefined),
                removeTab: vi.fn(async () => undefined),
            })),
            installBrowserConfigStorageBroadcast: vi.fn(),
        }));
        vi.doMock('@/src/features/selection-translation/background/pageZoomHandler', () => ({
            createSelectionPageZoomBrowserPort: vi.fn(() => ({
                getZoom: vi.fn(async () => 1),
                installZoomChangeListener: vi.fn(),
            })),
            createSelectionPageZoomHandler: vi.fn(() => ({type: 'selectionPageZoom', handle: vi.fn()})),
        }));

        try {
            const {resolveBrowserCapabilities} = await import('@/src/platform/browser/capabilities');
            const {createExtensionPageRuntime} = await import('@/src/platform/offscreen/extensionPageMessaging');
            const {installBackgroundMessageRuntime} = await import('@/src/app/background/messageRuntime');
            const {TabTranslationStateStore} = await import('@/src/app/background/tabTranslationState');
            addMessageListener.mockClear();
            sendMessage.mockClear();
            installBackgroundMessageRuntime({
                capabilities: resolveBrowserCapabilities({browser, manifestVersion}),
                tabTranslationStates: new TabTranslationStateStore(),
                onFullPageStateChanged: vi.fn(),
            });

            // extensionDom 目标会注册 readAlongPortRelay 与主消息路由两个 onMessage 监听。
            expect(addMessageListener).toHaveBeenCalledTimes(2);
            const routerListener = addMessageListener.mock.calls[1]![0];
            if (browser === 'chrome') {
                expect(bgWindow.__fluentReadExtensionPageMessage).toBeUndefined();
                expect(addEventListenerSpy).not.toHaveBeenCalledWith('pagehide', expect.any(Function), expect.anything());
                return;
            }
            expect(bgWindow.__fluentReadExtensionPageMessage).toBe(routerListener);
            expect(addEventListenerSpy).toHaveBeenCalledWith('pagehide', expect.any(Function), {once: true});
            const pageRuntime = createExtensionPageRuntime(
                () => ({id: browserMock.runtime.id}),
                () => bgWindow as {__fluentReadExtensionPageMessage?: any},
                () => browserMock.runtime.getURL('/offscreen.html'),
            );
            await expect(new Promise((resolveResponse) => {
                pageRuntime.sendMessage({type: 'clearTranslationCache'}, resolveResponse);
            })).resolves.toEqual({success: true});
            expect(clearTranslationCache).toHaveBeenCalledOnce();
            expect(sendMessage).not.toHaveBeenCalled();

            bgWindow.dispatchEvent(new Event('pagehide'));
            expect(bgWindow.__fluentReadExtensionPageMessage).toBeUndefined();
        } finally {
            vi.doUnmock('@/src/platform/storage/configStorageRuntime');
        }
    });
});

describe('P1-2: Content script lazy video-subtitle loading', () => {
    it('普通非视频页不动态导入 video-subtitle 主包；YouTube 播放页按需导入并随清理卸载', async () => {
        vi.resetModules();
        const videoPublicLoad = vi.fn();
        const unmountVideo = vi.fn();
        const mountVideo = vi.fn(() => unmountVideo);

        vi.doMock('@/src/features/video-subtitle/public', () => {
            videoPublicLoad();
            return {mountVideoSubtitleTranslation: mountVideo};
        });
        vi.doMock('@/src/features/video-subtitle/content/htmlMedia', () => ({
            isExcludedHtmlMediaHost: () => false,
            mountWhenHtmlMediaPresent: vi.fn(() => vi.fn()),
        }));
        vi.doMock('@/src/services/config/store', () => ({
            config: {
                on: true, uiLanguage: 'zh-CN', autoTranslate: false, alwaysTranslateDomains: [], disabledExtensionDomains: [],
                disableFloatingBall: true, disableSelectionTranslator: true, disableImageTranslator: true,
                selectionAreaEnabled: false, translationProgressPanelEnabled: false, imageTranslationMangaEnabled: false,
                vocabularyReencounterEnabled: false, personalCorrectionsEnabled: false, commandPaletteEnabled: false,
                inputBoxTranslationTrigger: 'disabled', paragraphCopyEnabled: false, videoTranslationEnabled: true,
                writing: {enabled: false}, siteAdaptation: {}, informationHighlight: {enabled: false},
            },
            configReady: Promise.resolve(),
            subscribeConfig: () => () => undefined,
        }));
        vi.doMock('@/src/platform/i18n/uiLanguageBundles', () => ({ensureUiLanguageBundle: vi.fn().mockResolvedValue(true), prepareUiLanguageBundleForBoot: vi.fn().mockResolvedValue(true)}));
        vi.doMock('@/src/app/content/features', () => ({
            autoTranslateEnglishPage: vi.fn(),
            cancelPendingHoverTranslation: vi.fn(),
            createInputTranslationContentFeature: () => ({mount: vi.fn(), invalidate: vi.fn()}),
            handleTranslation: vi.fn(),
            inputBoxTranslationConfigKey: () => 'k',
            installWholePageTranslateHotkey: vi.fn(),
            isFullPageTranslationActive: () => false,
            noteBilingualHostGesture: vi.fn(),
            mountHoverTranslationContentFeature: () => vi.fn(),
            mountParagraphCopyContentFeature: vi.fn(),
            mountSectionTranslationContentFeature: vi.fn(),
            translateSelectionFromRange: vi.fn(),
            restoreOriginalContent: vi.fn(),
            resetFullPageTranslationRouteState: vi.fn(),
            resetWholePageBarState: vi.fn(),
            createPageTranslationDisplayModeSync: (_initial: unknown, apply: (next: unknown) => void) => apply,
        }));
        vi.doMock('@/src/app/content/learningFeatures', () => ({
            createLearningContentFeatures: () => [],
            isLazyWritingAssistantMounted: () => false,
            mountLazyWritingAssistant: vi.fn(),
            unmountLazyWritingAssistant: vi.fn(),
        }));
        vi.doMock('@/src/app/content/readerFeatures', () => ({createReaderContentFeatures: () => []}));
        vi.doMock('@/src/app/content/commandPaletteFeature', () => ({
            createCommandPaletteContentFeature: () => ({id: 'command-palette', isEnabled: () => false, mount: vi.fn(), unmount: vi.fn()}),
        }));
        vi.doMock('@/src/app/content/informationHighlight', () => ({
            createPageInformationHighlightRuntime: () => ({
                updatePreferences: vi.fn(), routeChanged: vi.fn(), getState: vi.fn(), setEnabled: vi.fn(),
                feature: {id: 'information-highlight', isEnabled: () => false, mount: vi.fn(), unmount: vi.fn()},
            }),
        }));
        vi.doMock('@/src/app/content/pageStyles', () => ({installPageStyles: () => vi.fn()}));
        vi.doMock('@/src/app/content/pageTranslationFont', () => ({
            createPageTranslationFontRuntime: () => ({read: () => false, set: vi.fn(), reset: vi.fn(), dispose: vi.fn()}),
        }));
        vi.doMock('@/src/app/content/hotkeyRuntime', () => ({
            createContentHotkeyRuntime: () => ({installFloatingBallHotkey: () => vi.fn(), selectionShortcutPorts: {}}),
        }));
        vi.doMock('@/src/app/content/quickTranslationRuntime', () => ({mountConfiguredQuickTranslation: vi.fn()}));
        vi.doMock('@/src/app/content/qqMailFrameRuntime', () => ({installQqMailTopFrameBridge: vi.fn(), installNeteaseMailTopFrameBridge: vi.fn()}));
        vi.doMock('@/src/app/content/embeddedFrameRuntime', () => ({installEmbeddedTopFrameBridge: vi.fn()}));
        vi.doMock('@/src/app/content/mainWorldBridgeLifecycle', () => ({setMainWorldBridgesEnabled: vi.fn()}));
        vi.doMock('@/src/app/content/messageRuntime', () => ({createContentRuntimeMessageHandler: () => vi.fn()}));
        vi.doMock('@/src/app/content/bilingualSentenceHighlight', () => ({syncBilingualSentenceHighlight: vi.fn()}));
        vi.doMock('@/src/app/content/siteAdaptationRuntime', () => ({
            createContentSiteAdaptationRuntime: () => ({routeChanged: vi.fn(), update: vi.fn()}),
            applyCoreTranslationPreferences: vi.fn(),
        }));
        vi.doMock('@/src/services/translation/client', () => ({cancelAllTranslations: vi.fn()}));
        vi.doMock('@/src/services/translation/context', () => ({resetPageTranslationContextCache: vi.fn()}));
        vi.doMock('@/src/services/translation/legacyPageCache', () => ({clearLegacyPageTranslationCache: vi.fn()}));
        vi.doMock('@/src/features/writing-assistant/shortcutRuntime', () => ({mountWritingShortcut: vi.fn()}));
        vi.doMock('wxt/utils/content-script-ui/shadow-root', () => ({createShadowRootUi: vi.fn()}));

        const setupPage = (href: string) => {
            const page = Object.assign(new EventTarget(), {location: new URL(href)});
            const doc = Object.assign(new EventTarget(), {
                contentType: 'text/html',
                readyState: 'complete',
                documentElement: {},
                defaultView: page,
                getElementById: () => null,
            });
            vi.stubGlobal('window', page);
            vi.stubGlobal('document', doc);
            vi.stubGlobal('navigator', {});
            vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
            vi.stubGlobal('browser', {
                extension: {inIncognitoContext: false},
                runtime: {sendMessage: vi.fn().mockResolvedValue(undefined), onMessage: {addListener: vi.fn(), removeListener: vi.fn()}},
            });
        };

        const {startContentApp} = await import('@/src/app/content/runtime');

        // 1. 普通非视频页：不动态加载 video-subtitle/public
        setupPage('https://example.com/article');
        let invalidateArticle!: () => void;
        await startContentApp({isInvalid: false, onInvalidated: (cb: () => void) => { invalidateArticle = cb; }} as never);
        await Promise.resolve();
        expect(videoPublicLoad).not.toHaveBeenCalled();
        expect(mountVideo).not.toHaveBeenCalled();
        invalidateArticle();

        // 2. YouTube 播放页：按需动态加载并挂载，失效时卸载
        setupPage('https://www.youtube.com/watch?v=abcdefghijk');
        let invalidateYoutube!: () => void;
        await startContentApp({isInvalid: false, onInvalidated: (cb: () => void) => { invalidateYoutube = cb; }} as never);
        await vi.waitFor(() => expect(mountVideo).toHaveBeenCalledOnce());
        expect(videoPublicLoad).toHaveBeenCalledOnce();
        invalidateYoutube();
        expect(unmountVideo).toHaveBeenCalledOnce();
    });
});
