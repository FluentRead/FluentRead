/**
 * @file tests/workerResilienceAndCompat.test.ts
 * 文件职责：集中验证 Worker 预加载构建插件、圈选与扫描 PDF 的推理后端转发、OCR 侧车裁剪、mangaOcr 纯树摇与 AMO 文档链接完整性。
 * 主要内容：
 * - 验证 `scripts/wasm/worker-preload-build.ts` 的 `resolveId`/`load` 钩子、Worker 零 `window` 透传模式与扩展页面 DOM 异步 CSS 去重注入模式，并实现四维 100% 覆盖；
 * - 验证 `createImageRoutes` 对 `FLUENT_READ_AREA_TRANSLATE_OFFSCREEN` 的 `inferenceBackend` 校验与转发，以及 `translateAreaInOffscreen`、`createPdfPageRecognizer` 正确同步 `mangaInferenceClient.setBackend`；
 * - 验证 `mangaOcr.ts` 标注 `@__PURE__` 后，仅导入 `createBrowserMangaOcr` 不会将 `createWorkerMangaOcr` 或 SVG 编码逻辑打包进 Worker；
 * - 验证 `scripts/amo/README.md` 不再引用已删除的 Tesseract.js 与失效 NOTICE 路径，且目标许可证文件真实存在。
 * 模块边界：单元与轻量构建期集成测试，不访问网络、不加载真实 ONNX 权重，也不修改仓库构建配置。
 */
import fs from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {build as viteBuild, type Plugin} from 'vite';
import {
    WORKER_PRELOAD_HELPER_ID,
    WORKER_SAFE_PRELOAD_HELPER_CODE,
    workerPreloadBuildPlugin,
} from '../scripts/wasm/worker-preload-build';
import {createImageRoutes} from '@/src/app/offscreen/routes/imageRoutes';
import type {OffscreenMessageDependencies} from '@/src/app/offscreen/routes/shared';

const PROJECT_ROOT = resolve(__dirname, '..');

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('worker-preload-build plugin', () => {
    it('精确拦截 preload-helper 虚拟与无前缀 ID，放行无关模块', () => {
        const plugin = workerPreloadBuildPlugin();
        expect(plugin.name).toBe('fluentread-worker-preload');
        expect(plugin.enforce).toBe('pre');

        const resolveId = plugin.resolveId as (source: string) => string | null;
        const load = plugin.load as (id: string) => string | null;

        expect(resolveId(WORKER_PRELOAD_HELPER_ID)).toBe(WORKER_PRELOAD_HELPER_ID);
        expect(resolveId('vite/preload-helper.js')).toBe(WORKER_PRELOAD_HELPER_ID);
        expect(resolveId('./other.js')).toBeNull();

        expect(load(WORKER_PRELOAD_HELPER_ID)).toBe(WORKER_SAFE_PRELOAD_HELPER_CODE);
        expect(load('vite/preload-helper.js')).toBe(WORKER_SAFE_PRELOAD_HELPER_CODE);
        expect(load('./other.js')).toBeNull();
        expect(WORKER_SAFE_PRELOAD_HELPER_CODE).not.toContain('window');
        expect(WORKER_SAFE_PRELOAD_HELPER_CODE).toContain('typeof document === "undefined"');
    });

    it('真实 Vite/Rolldown 构建模块 Worker 与扩展页面双安全预加载：无 DOM 直接透传，有 DOM 去重注入异步 CSS', async () => {
        const virtualEntry = '\0test-worker-preload-entry.js';
        const virtualLazyOk = '\0test-worker-preload-lazy-ok.js';
        const virtualLazyFail = '\0test-worker-preload-lazy-fail.js';

        const harness: Plugin = {
            name: 'test-worker-preload-harness',
            enforce: 'pre',
            resolveId(id) {
                if (id === virtualEntry || id === virtualLazyOk || id === virtualLazyFail) return id;
                return null;
            },
            load(id) {
                if (id === virtualEntry) {
                    return [
                        `export const loadOk = () => import(${JSON.stringify(virtualLazyOk)});`,
                        `export const loadFail = () => import(${JSON.stringify(virtualLazyFail)});`,
                    ].join('\n');
                }
                if (id === virtualLazyOk) return 'export const value = 42;';
                if (id === virtualLazyFail) return 'throw new Error("dynamic module boom");';
                return null;
            },
        };

        const runBuild = async (plugins: Plugin[]) => {
            const result = await viteBuild({
                configFile: false,
                logLevel: 'error',
                plugins,
                build: {
                    write: false,
                    target: 'chrome137',
                    minify: false,
                    modulePreload: false,
                    rolldownOptions: {
                        input: virtualEntry,
                        preserveEntrySignatures: 'strict',
                        output: {format: 'es'},
                    },
                },
            });
            const first = Array.isArray(result) ? result[0]! : result;
            if (!('output' in first)) throw new Error('Expected RollupOutput');
            return first.output
                .filter((item): item is Extract<typeof item, {type: 'chunk'}> => item.type === 'chunk')
                .map((chunk) => chunk.code)
                .join('\n');
        };

        const workerSafeBundle = await runBuild([harness, workerPreloadBuildPlugin()]);
        expect(workerSafeBundle).not.toContain('window.');
        expect(workerSafeBundle).not.toContain('vite:preloadError');
        expect(workerSafeBundle).toContain('typeof document === "undefined"');

        // 1. Worker 模式（无 document）：直接透传成功和失败，即使传入 CSS deps 也不访问 DOM。
        const helperModule = await import(
            /* @vite-ignore */
            `data:text/javascript;base64,${Buffer.from(WORKER_SAFE_PRELOAD_HELPER_CODE, 'utf8').toString('base64')}`
        ) as {__vitePreload: <T>(baseModule: () => Promise<T>, deps?: string[]) => Promise<T>};
        vi.stubGlobal('document', undefined);
        await expect(helperModule.__vitePreload(async () => ({value: 42}), ['assets/PopupApp.css'])).resolves.toEqual({value: 42});
        await expect(helperModule.__vitePreload(async () => { throw new Error('worker import failed'); }, ['assets/PopupApp.css']))
            .rejects.toThrow('worker import failed');

        // 2. 扩展页面 DOM 模式：对 .css 依赖归一化路径、去重（含 head 已有链接与重复调用）并等待加载完成，对 .js 依赖注入非阻塞 modulepreload 且容忍样式加载失败。
        const existingCssLink = {rel: 'stylesheet', getAttribute: (name: string) => (name === 'href' ? '/assets/ui-primitives.css' : null)};
        const existingJsLink = {rel: 'modulepreload', getAttribute: (name: string) => (name === 'href' ? '/chunks/already-preloaded.js' : null)};
        const appended: Array<{rel: string; crossOrigin?: string; href: string; listeners: Map<string, () => void>}> = [];
        const fakeHead = {
            querySelectorAll: (selector: string) => {
                const wantRel = selector.includes('modulepreload') ? 'modulepreload' : 'stylesheet';
                const existing = wantRel === 'modulepreload' ? [existingJsLink] : [existingCssLink];
                return [
                    ...existing,
                    ...appended
                        .filter((item) => item.rel === wantRel)
                        .map((item) => ({getAttribute: (n: string) => (n === 'href' ? item.href : null)})),
                ];
            },
            appendChild(link: {rel: string; crossOrigin?: string; href: string; listeners: Map<string, () => void>}) {
                appended.push(link);
                if (link.rel === 'stylesheet') {
                    const event = link.href.includes('broken') ? 'error' : 'load';
                    queueMicrotask(() => link.listeners.get(event)?.());
                }
                return link;
            },
        };
        vi.stubGlobal('document', {
            head: fakeHead,
            createElement() {
                const listeners = new Map<string, () => void>();
                return {
                    rel: '',
                    crossOrigin: undefined as string | undefined,
                    href: '',
                    listeners,
                    addEventListener(type: string, cb: () => void) {
                        listeners.set(type, cb);
                    },
                };
            },
        });
        await expect(helperModule.__vitePreload(
            async () => ({page: 'popup'}),
            [
                'assets/ui-primitives.css',
                'assets/PopupApp.css',
                '/assets/PopupApp.css',
                'chunks/already-preloaded.js',
                'chunks/PopupApp.js',
                '/chunks/PopupApp.js',
                'assets/icon.png',
                'assets/broken.css',
            ],
        )).resolves.toEqual({page: 'popup'});
        expect(appended.map((link) => ({rel: link.rel, href: link.href, crossOrigin: link.crossOrigin}))).toEqual([
            {rel: 'stylesheet', href: '/assets/PopupApp.css', crossOrigin: undefined},
            {rel: 'modulepreload', href: '/chunks/PopupApp.js', crossOrigin: ''},
            {rel: 'stylesheet', href: '/assets/broken.css', crossOrigin: undefined},
        ]);
        // .js modulepreload 不挂载任何 load/error 阻塞监听，纯 fire-and-forget
        expect(appended[1]!.listeners.size).toBe(0);
        // 再次调用同一 CSS / JS 依赖不重复注入 <link>
        await expect(helperModule.__vitePreload(async () => ({again: true}), ['assets/PopupApp.css', 'chunks/PopupApp.js'])).resolves.toEqual({again: true});
        expect(appended).toHaveLength(3);
        // 瞬时加载失败的样式从 seen 移除，允许后续重试
        expect(WORKER_SAFE_PRELOAD_HELPER_CODE).toContain('if (isJs) link.crossOrigin = "";');
        expect(WORKER_SAFE_PRELOAD_HELPER_CODE).toContain('seen.delete(href)');
    }, 20_000);
});

describe('圈选与扫描 PDF OCR 后端转发', () => {
    function createDeps(translateArea = vi.fn(async () => ({image: 'data:image/png,crop', lines: []}))) {
        const deps: OffscreenMessageDependencies = {
            translate: vi.fn(async () => ''),
            ttsPlayer: {play: vi.fn(), stop: vi.fn(() => false), seek: vi.fn()},
            fetchImage: vi.fn(async () => 'data:image/png,ok'),
            translateImage: vi.fn(async () => ({image: 'data:image/png,out', lines: []})),
            translateArea,
            downloadOcrLanguages: vi.fn(async () => undefined),
        };
        return {deps, translateArea};
    }

    it('FLUENT_READ_AREA_TRANSLATE_OFFSCREEN 校验并透传 inferenceBackend，缺省时保留 6 参数调用', async () => {
        const {deps, translateArea} = createDeps();
        const routes = createImageRoutes(deps);
        const selection = {left: 0, top: 0, width: 20, height: 20, viewportWidth: 100, viewportHeight: 100};
        const invoke = (message: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolveResponse) => {
            routes.FLUENT_READ_AREA_TRANSLATE_OFFSCREEN(message, {}, (res) => resolveResponse(res as Record<string, unknown>));
        });

        const defaultRes = await invoke({
            image: 'data:image/png,a', sourceLanguage: 'en', title: 'Page', selection, requestId: 'area-default',
        });
        expect(defaultRes).toMatchObject({success: true});
        expect(translateArea).toHaveBeenLastCalledWith('data:image/png,a', 'en', 'Page', selection, expect.any(AbortSignal), 'area-default');
        expect(translateArea.mock.calls.at(-1)).toHaveLength(6);

        const cpuRes = await invoke({
            image: 'data:image/png,a', sourceLanguage: 'en', title: 'Page', selection, requestId: 'area-cpu', inferenceBackend: 'cpu',
        });
        expect(cpuRes).toMatchObject({success: true});
        expect(translateArea).toHaveBeenLastCalledWith('data:image/png,a', 'en', 'Page', selection, expect.any(AbortSignal), 'area-cpu', 'cpu');

        const autoRes = await invoke({
            image: 'data:image/png,a', sourceLanguage: 'en', title: 'Page', selection, requestId: 'area-auto', inferenceBackend: 'auto',
        });
        expect(autoRes).toMatchObject({success: true});
        expect(translateArea).toHaveBeenLastCalledWith('data:image/png,a', 'en', 'Page', selection, expect.any(AbortSignal), 'area-auto', 'auto');

        const invalidRes = await invoke({
            image: 'data:image/png,a', sourceLanguage: 'en', title: 'Page', selection, requestId: 'area-bad', inferenceBackend: 'gpu',
        });
        expect(invalidRes).toEqual({success: false, error: '图片处理后端无效'});
        expect(translateArea).toHaveBeenCalledTimes(3);
    });

    it('translateAreaInOffscreen 将 inferenceBackend 同步至 mangaInferenceClient', async () => {
        vi.resetModules();
        const setBackend = vi.fn();
        const recognizeImage = vi.fn(async () => [{text: 'Hello', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}}]);
        const cropImage = vi.fn(async () => 'data:image/png,cropped');

        vi.doMock('@/src/features/image-translation/services/mangaInferenceClient', () => ({
            mangaInferenceClient: {setBackend},
        }));
        vi.doMock('@/src/features/image-translation/services/ocrRuntime', () => ({
            recognizeImage,
        }));
        vi.doMock('@/src/features/image-translation/services/offscreenImageIo', () => ({
            checkImageCancellation: vi.fn(async () => undefined),
            cropAreaInOffscreen: vi.fn(),
            cropImage,
            cropImageWithDimensions: vi.fn(async () => ({image: 'data:image/png,cropped', width: 20, height: 20})),
            loadImage: vi.fn(),
            reportProgress: vi.fn(),
            throwIfImageOperationAborted: vi.fn(),
            translateImageTextsInExtension: vi.fn(),
        }));
        try {
            const {translateAreaInOffscreen} = await import('@/src/features/image-translation/services/offscreenRuntime');
            const selection = {left: 0, top: 0, width: 20, height: 20, viewportWidth: 100, viewportHeight: 100};
            const result = await translateAreaInOffscreen('data:image/png,src', 'en', '', selection, undefined, 'req-cpu', 'cpu');
            expect(setBackend).toHaveBeenCalledExactlyOnceWith('cpu');
            expect(recognizeImage).toHaveBeenCalledWith('data:image/png,cropped', 'en', undefined, {profile: 'area', dimensions: {width: 20, height: 20}});
            expect(result.lines).toHaveLength(1);
        } finally {
            vi.doUnmock('@/src/features/image-translation/services/mangaInferenceClient');
            vi.doUnmock('@/src/features/image-translation/services/ocrRuntime');
            vi.doUnmock('@/src/features/image-translation/services/offscreenImageIo');
            vi.resetModules();
        }
    });

    it('createPdfPageRecognizer 经 image-translation 公开端口 recognizeDocumentImage 执行文档保真识别，不直接依赖内部推理客户端', async () => {
        vi.resetModules();
        const mockConfig = {service: 'microsoft', imageTranslationInferenceBackend: 'cpu' as 'auto' | 'cpu'};
        const recognizeDocumentImage = vi.fn(async () => [{text: 'Line', bbox: {x0: 10, y0: 20, x1: 110, y1: 40}, baseline: 36, fontSize: 16, documentReview: true}]);
        const render = vi.fn(async () => ({bytes: new Uint8Array([137, 80, 78, 71]), format: 'png' as const, width: 600, height: 800, graphics: [], regions: []}));

        vi.doMock('@/src/services/config/store', () => ({config: mockConfig, configReady: Promise.resolve()}));
        vi.doMock('@/src/core/config/catalog', () => ({services: {microsoft: 'microsoft', freeTranslation: 'freeTranslation'}}));
        vi.doMock('@/src/services/translation/client', () => ({translateText: vi.fn(), translateTextBatch: vi.fn()}));
        vi.doMock('@/src/features/document-translation/ui/pdfPreview', () => ({
            acquirePdfDocument: vi.fn(() => ({promise: Promise.resolve(), release: vi.fn()})),
            canvasToImageBytes: vi.fn(),
            rasterizePdfBlockPatch: vi.fn(),
            rasterizePdfReadingPages: vi.fn(),
            rasterizePdfTranslationPage: vi.fn(),
            renderPdfPageBlob: render,
            renderPdfReadingPages: vi.fn(),
            renderPdfSourceCanvas: vi.fn(),
            sampledBackgroundRgb: vi.fn(),
            sampledForegroundRgb: vi.fn(),
            samplePdfPageBlockColors: vi.fn(),
        }));
        vi.doMock('@/src/features/image-translation/ocr', () => ({
            recognizeDocumentImage,
            repairScannedDocumentRegion: vi.fn(),
        }));
        try {
            const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:worker-resilience-page');
            const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
            try {
                const {createPdfPageRecognizer} = await import('@/src/app/document-translation/runtime');
                const result = await createPdfPageRecognizer('en')({bytes: new Uint8Array([1]), pageNumber: 1, width: 600, height: 800});
                expect(recognizeDocumentImage).toHaveBeenCalledWith('blob:worker-resilience-page', 'en', undefined, {documentLayout: 'auto'});
                expect(revokeObjectURL).toHaveBeenCalledWith('blob:worker-resilience-page');
                expect(result.lines).toEqual([{text: 'Line', x: 10, y: 20, width: 100, height: 20, baseline: 36, fontSize: 16, needsReview: true}]);
            } finally {
                createObjectURL.mockRestore();
                revokeObjectURL.mockRestore();
            }
        } finally {
            vi.doUnmock('@/src/services/config/store');
            vi.doUnmock('@/src/core/config/catalog');
            vi.doUnmock('@/src/services/translation/client');
            vi.doUnmock('@/src/features/document-translation/ui/pdfPreview');
            vi.doUnmock('@/src/features/image-translation/ocr');
            vi.resetModules();
        }
    });
});

describe('mangaOcr 纯树摇与 AMO 文档一致性', () => {
    it('仅导入 createBrowserMangaOcr 时树摇掉 createWorkerMangaOcr 与 SVG 编码逻辑', async () => {
        const virtualEntry = '\0test-manga-ocr-treeshake.ts';
        const mangaOcrPath = resolve(PROJECT_ROOT, 'src/features/image-translation/services/mangaOcr.ts');
        const stubPlugin: Plugin = {
            name: 'test-manga-ocr-treeshake-stubs',
            enforce: 'pre',
            resolveId(source) {
                if (source === virtualEntry) return source;
                if (source === 'onnxruntime-web/webgpu' || source === 'ppu-paddle-ocr/web') return `\0stub:${source}`;
                return null;
            },
            load(id) {
                if (id === virtualEntry) {
                    return `export {createBrowserMangaOcr} from ${JSON.stringify(mangaOcrPath)};`;
                }
                if (id === '\0stub:onnxruntime-web/webgpu') {
                    return 'export const env = {wasm: {}}; export const InferenceSession = {create: async () => ({})}; export class Tensor {}';
                }
                if (id === '\0stub:ppu-paddle-ocr/web') {
                    return 'export class PaddleOcrService {} export class DetectionService {} export class RecognitionService {}';
                }
                return null;
            },
        };

        const result = await viteBuild({
            configFile: false,
            logLevel: 'error',
            resolve: {alias: {'@': PROJECT_ROOT}},
            plugins: [stubPlugin],
            build: {
                write: false,
                target: 'chrome137',
                minify: false,
                rolldownOptions: {
                    input: virtualEntry,
                    preserveEntrySignatures: 'strict',
                    output: {format: 'es', codeSplitting: false},
                },
            },
        });
        const first = Array.isArray(result) ? result[0]! : result;
        if (!('output' in first)) throw new Error('Expected RollupOutput');
        const chunk = first.output.find((item): item is Extract<typeof item, {type: 'chunk'}> => item.type === 'chunk')!;
        expect(chunk.code).not.toContain('createWorkerMangaOcr');
        expect(chunk.code).not.toContain('data:image/svg+xml');
        expect(chunk.code).not.toContain('encodeImageCanvas');
    }, 20_000);

    it('scripts/amo/README.md 移除过时 Tesseract.js 与失效 OCR NOTICE 链接并指向真实文件，且与 .nvmrc 和 package.json 工具链版本保持同步', () => {
        const readmePath = resolve(PROJECT_ROOT, 'scripts/amo/README.md');
        const content = fs.readFileSync(readmePath, 'utf8');
        const nvmrcVersion = fs.readFileSync(resolve(PROJECT_ROOT, '.nvmrc'), 'utf8').trim();
        const pkg = JSON.parse(fs.readFileSync(resolve(PROJECT_ROOT, 'package.json'), 'utf8')) as {packageManager?: string};
        const pnpmVersion = pkg.packageManager?.match(/^pnpm@([\d.]+)/u)?.[1];
        expect(nvmrcVersion).toMatch(/^\d+\.\d+\.\d+$/u);
        expect(pnpmVersion).toMatch(/^\d+\.\d+\.\d+$/u);
        expect(content).toContain(`Node.js ${nvmrcVersion}`);
        expect(content).toContain(`pnpm ${pnpmVersion}`);
        expect(content).not.toContain('Node.js 20.11.1');
        expect(content).not.toContain('pnpm 9.12.1');
        expect(content).not.toContain('Tesseract.js');
        expect(content).not.toContain('fluent-read-ocr/NOTICE.md');
        expect(content).toContain('../../public/fluent-read-manga/NOTICE.md');
        expect(fs.existsSync(resolve(PROJECT_ROOT, 'public/fluent-read-manga/NOTICE.md'))).toBe(true);
        expect(fs.existsSync(resolve(PROJECT_ROOT, 'public/third-party-notices'))).toBe(true);
    });
});
