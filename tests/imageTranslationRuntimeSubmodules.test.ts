/**
 * @file tests/imageTranslationRuntimeSubmodules.test.ts
 * 文件职责：针对图片翻译内容运行时拆分后的六个子模块（runtimeState/runtimeCache/runtimeImageData/runtimeOverlay/runtimeInteraction/runtimeTranslation）验证边界分支、超时/取消、局部变换参考盒、预览查看器与漫画并发交接语义。
 * 主要内容：覆盖原图样式借用、压缩缓存与预热竞争、blob/CORS/超时读取、变换参考盒校准与本地宿主失配回退、指针热区与查看器接管过滤，以及漫画翻译状态切换与重入竞争。
 * 模块边界：使用 linkedom 与最小桩隔离浏览器 API 与后台客户端；不触发任何本地大模型下载或推理。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

const mocks = vi.hoisted(() => ({
    translate: vi.fn(),
    fetchInExt: vi.fn(),
    fetchCors: vi.fn(),
    encodeCanvas: vi.fn(),
    composeManga: vi.fn(),
    sendMessage: vi.fn(),
    requestConfigPatch: vi.fn(),
    notifySameLanguageSkipped: vi.fn(),
    dismissSameLanguageNotice: vi.fn(),
    configListeners: new Set<(next: typeof rawConfig) => void>(),
}));

const rawConfig = vi.hoisted(() => ({
    on: true,
    disableImageTranslator: false,
    imageTranslationMangaEnabled: true,
    imageTranslationHoverEnabled: true,
    imageTranslationContextMenuEnabled: true,
    imageTranslationMangaCachePages: 12,
    imageTranslationMangaSites: [] as unknown[],
    imageTranslationService: '',
    imageTranslationInferenceBackend: 'auto',
    from: 'auto',
    to: 'zh-Hans',
    service: 'google',
    useCache: true,
    animations: false,
    theme: 'light' as 'light' | 'dark' | 'auto',
    uiLanguage: 'zh-CN',
    glossaryEnabled: false,
    glossaryLibraries: [] as unknown[],
    model: {} as Record<string, string>,
    customModel: {} as Record<string, string>,
    modelThinking: {} as Record<string, Record<string, unknown>>,
    system_role: {} as Record<string, string>,
    user_role: {} as Record<string, string>,
    customBody: {} as Record<string, unknown>,
    proxy: {} as Record<string, string>,
    serviceRegion: {} as Record<string, string>,
    deepseekApiType: 'openai' as string,
    deepseekThinkingMode: 'off' as string,
    token: {} as Record<string, string>,
    compositeTranslationProviders: [] as Array<{id: string; name: string; strategy: 'random' | 'sequential' | 'smart'; services: string[]; timeoutMs: number}>,
    customOpenAIProviders: [] as Array<{id: string; endpoint: string}>,
}));

vi.mock('@/src/platform/browser/runtimeMessages', () => ({sendRuntimeMessage: mocks.sendMessage}));
vi.mock('@/src/features/image-translation/runtime/content/client', () => ({
    translateImageInExtension: mocks.translate,
    fetchImageInExtension: mocks.fetchInExt,
}));
vi.mock('@/src/features/image-translation/core/remoteImage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/features/image-translation/core/remoteImage')>();
    return {
        normalizeRemoteImageUrl: actual.normalizeRemoteImageUrl,
        fetchPageImageForOcr: mocks.fetchCors,
        MAX_REMOTE_IMAGE_BYTES: 1024 * 1024,
    };
});
vi.mock('@/src/features/image-translation/core/imageEncoding', () => ({
    encodeImageCanvas: mocks.encodeCanvas,
}));
vi.mock('@/src/features/image-translation/content/mangaCompositor', () => ({
    composeMangaPage: mocks.composeManga,
}));
vi.mock('@/src/services/config/store', () => ({
    config: rawConfig,
    subscribeConfig: (listener: (next: typeof rawConfig) => void) => {
        mocks.configListeners.add(listener);
        return () => mocks.configListeners.delete(listener);
    },
    requestConfigPatch: mocks.requestConfigPatch,
}));
vi.mock('@/src/features/page-notice/public', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/features/page-notice/public')>();
    return {
        ...actual,
        notifySameLanguageSkipped: mocks.notifySameLanguageSkipped,
        dismissSameLanguageNotice: mocks.dismissSameLanguageNotice,
    };
});

import {
    configurationIdentity,
    mangaSourceLanguage,
    placeImageOverlayRoot,
    readTranslationConfigurationFingerprint,
    runtimeStore,
    sourceIdentity,
    syncImageOverlayTranslatedAttribute,
    translatedImageMessage,
    withConfigurationIdentityFrame,
    withTimeout,
    type ImageTranslationState,
} from '@/src/features/image-translation/content/runtimeState';
import {
    canonicalImageCacheKey,
    clearMangaCache,
    deleteCachedRenderPlan,
    getCachedRenderPlan,
    getHybridCompositor,
    getRenderPlanCacheStats,
    hasCachedRenderPlan,
    isSurfaceReferenced,
    MAX_RENDER_PLAN_CACHE_BYTES,
    MAX_RENDER_PLAN_CACHED_IMAGES,
    pruneDisconnectedCacheEntries,
    saveCachedRenderPlan,
    saveLightResult,
    setHybridCompositor,
    storePersistentRenderPlan,
    warmMangaPage,
} from '@/src/features/image-translation/content/runtimeCache';
import {
    getImageData,
    loadImage,
    readAuthorizedImage,
    waitForImageReady,
} from '@/src/features/image-translation/content/runtimeImageData';
import {
    attachHybridCompositorToOverlay,
    computeErrorPopoverPlacement,
    getOverlayHybridCompositor,
    hideImageOverlay,
    ignorePreviewInputLayer,
    resolveSingleImageErrorLayout,
    updateOverlayPosition,
} from '@/src/features/image-translation/content/runtimeOverlay';
import {HYBRID_COMPOSITOR_HOST_ATTR, type HybridCompositorHandle} from '@/src/features/image-translation/content/hybridCompositor';
import {
    beginPendingPreview,
    clearPendingPreview,
    handleImagePreviewClick,
    handlePointerMove,
    handlePointerOut,
    handlePointerOver,
    pointerRemainsOnImage,
    syncLayoutObservation,
    updateImagePreview,
} from '@/src/features/image-translation/content/runtimeInteraction';
import {
    collectImagePageContext,
    markForceRetranslate,
    requestImageTranslation,
    restoreImageTranslation,
    restoreMangaImage,
    reuseMangaImage,
    setButtonState,
    setMangaPeekOriginal,
    showTranslatedImage,
    translateImage,
    translateMangaImage,
} from '@/src/features/image-translation/content/runtimeTranslation';
import {
    getMangaReadingCandidates,
    isImageTranslatorMounted,
    mountImageTranslator,
    observeMangaReadingCandidate,
    readMangaReadingCandidate,
    registerMangaReadingOpener,
    registerMangaReadingOverlayHost,
    retryFailedMangaTranslation,
    toggleContextMenuImage,
    toggleMangaTranslation,
    unmountImageTranslator,
} from '@/src/features/image-translation/content/runtime';

const VALID_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const makeRect = (left: number, top: number, width: number, height: number): DOMRect => ({
    left, top, width, height,
    right: left + width, bottom: top + height, x: left, y: top,
    toJSON: () => ({}),
} as DOMRect);

function setupDom(html = '<html><head><title>Submodule Test</title></head><body><div id="wrap"><img id="img" src="https://example.test/a.png" /></div></body></html>') {
    const parsed = parseHTML(html);
    const {document, window: domWindow} = parsed;
    Object.defineProperty(domWindow, 'innerWidth', {value: 1200, configurable: true});
    Object.defineProperty(domWindow, 'innerHeight', {value: 800, configurable: true});
    Object.defineProperty(domWindow, 'location', {value: new URL('https://example.test/page'), configurable: true});
    Object.defineProperty(document, 'hidden', {value: false, configurable: true});
    Object.defineProperty(document, 'scrollingElement', {value: document.documentElement, configurable: true});
    domWindow.requestAnimationFrame = ((cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 0)) as typeof domWindow.requestAnimationFrame;
    domWindow.cancelAnimationFrame = ((id: number) => window.clearTimeout(id)) as typeof domWindow.cancelAnimationFrame;
    (globalThis as unknown as Record<string, unknown>).window = domWindow;
    (globalThis as unknown as Record<string, unknown>).document = document;
    (globalThis as unknown as Record<string, unknown>).Element = domWindow.Element;
    (globalThis as unknown as Record<string, unknown>).HTMLElement = domWindow.HTMLElement;
    (globalThis as unknown as Record<string, unknown>).HTMLImageElement = domWindow.HTMLImageElement;
    (globalThis as unknown as Record<string, unknown>).Node = domWindow.Node;
    (globalThis as unknown as Record<string, unknown>).MutationObserver = domWindow.MutationObserver;
    (globalThis as unknown as Record<string, unknown>).CSS = {supports: () => true};
    (globalThis as unknown as Record<string, unknown>).Image = class MockImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        src = '';
    };
    const sampleStyle = document.createElement('div').style;
    const styleProto = Object.getPrototypeOf(sampleStyle);
    if (styleProto && !styleProto.__frPriorityPatched) {
        const priorities = new WeakMap<object, Map<string, string>>();
        const origSetProperty = styleProto.setProperty;
        const origRemoveProperty = styleProto.removeProperty;
        styleProto.setProperty = function (name: string, value: string, priority = '') {
            const res = origSetProperty.call(this, name, value, priority);
            let map = priorities.get(this);
            if (!map) priorities.set(this, map = new Map());
            if (priority) map.set(name, priority);
            else map.delete(name);
            return res;
        };
        if (typeof origRemoveProperty === 'function') {
            styleProto.removeProperty = function (name: string) {
                priorities.get(this)?.delete(name);
                return origRemoveProperty.call(this, name);
            };
        }
        styleProto.getPropertyPriority = function (name: string) {
            const tracked = priorities.get(this)?.get(name);
            if (tracked) return tracked;
            return new RegExp(`(?:^|;)\\s*${name}\\s*:[^;]*!important`, 'i').test(this.cssText || '') ? 'important' : '';
        };
        styleProto.__frPriorityPatched = true;
    }
    (globalThis as unknown as Record<string, unknown>).getComputedStyle = ((el: Element, pseudo?: string | null) => {
        if (pseudo) {
            const pContent = (el as HTMLElement).dataset?.pseudoContent;
            return {content: pContent ?? 'none'} as unknown as CSSStyleDeclaration;
        }
        const s = (el as HTMLElement).style;
        const prop = (name: string) => s.getPropertyValue(name) || '';
        return {
            display: s.display || 'block',
            visibility: s.visibility || 'visible',
            opacity: s.opacity || '1',
            position: s.position || 'static',
            zIndex: s.zIndex || 'auto',
            overflowX: s.overflowX || 'visible',
            overflowY: s.overflowY || 'visible',
            transform: s.transform || 'none',
            translate: prop('translate') || (s as unknown as Record<string, string>).translate || 'none',
            rotate: prop('rotate') || (s as unknown as Record<string, string>).rotate || 'none',
            scale: prop('scale') || (s as unknown as Record<string, string>).scale || 'none',
            perspective: prop('perspective') || s.perspective || 'none',
            zoom: prop('zoom') || (s as unknown as Record<string, string>).zoom || '1',
            transformOrigin: s.transformOrigin || '50% 50%',
            transformBox: (s as unknown as Record<string, string>).transformBox || 'border-box',
            backfaceVisibility: s.backfaceVisibility || 'visible',
            boxSizing: s.boxSizing || 'content-box',
            width: s.width || '',
            height: s.height || '',
            paddingTop: s.paddingTop ?? '',
            paddingRight: s.paddingRight ?? '',
            paddingBottom: s.paddingBottom ?? '',
            paddingLeft: s.paddingLeft ?? '',
            borderTopWidth: s.borderTopWidth ?? '',
            borderRightWidth: s.borderRightWidth ?? '',
            borderBottomWidth: s.borderBottomWidth ?? '',
            borderLeftWidth: s.borderLeftWidth ?? '',
            borderTopStyle: s.borderTopStyle || 'none',
            borderRightStyle: s.borderRightStyle || 'none',
            borderBottomStyle: s.borderBottomStyle || 'none',
            borderLeftStyle: s.borderLeftStyle || 'none',
            borderTopColor: s.borderTopColor || 'transparent',
            borderRightColor: s.borderRightColor || 'transparent',
            borderBottomColor: s.borderBottomColor || 'transparent',
            borderLeftColor: s.borderLeftColor || 'transparent',
            borderRadius: s.borderRadius || '0px',
            clipPath: s.clipPath || 'none',
            imageRendering: s.imageRendering || 'auto',
            backgroundColor: s.backgroundColor || 'transparent',
            backgroundImage: s.backgroundImage || 'none',
            boxShadow: s.boxShadow || 'none',
            filter: s.filter || 'none',
            backdropFilter: (s as unknown as Record<string, string>).backdropFilter || 'none',
            outlineWidth: s.outlineWidth || '0px',
            content: s.content ?? '',
            objectFit: s.objectFit || 'fill',
            objectPosition: s.objectPosition || '50% 50%',
            pointerEvents: s.pointerEvents || 'auto',
            getPropertyValue: (name: string) => prop(name),
        } as unknown as CSSStyleDeclaration;
    }) as typeof getComputedStyle;
    document.elementFromPoint = () => document.getElementById('img');
    document.elementsFromPoint = () => {
        const img = document.getElementById('img');
        return img ? [img] : [];
    };
    return {document, domWindow};
}

function makeImg(doc: Document, src = 'https://example.test/a.png', w = 300, h = 200): HTMLImageElement {
    const img = doc.createElement('img') as HTMLImageElement;
    img.src = src;
    Object.defineProperty(img, 'currentSrc', {value: src, configurable: true});
    Object.defineProperty(img, 'complete', {value: true, configurable: true});
    Object.defineProperty(img, 'naturalWidth', {value: w, configurable: true});
    Object.defineProperty(img, 'naturalHeight', {value: h, configurable: true});
    Object.defineProperty(img, 'offsetWidth', {value: w, configurable: true});
    Object.defineProperty(img, 'offsetHeight', {value: h, configurable: true});
    Object.defineProperty(img, 'offsetLeft', {value: 10, configurable: true});
    Object.defineProperty(img, 'offsetTop', {value: 20, configurable: true});
    img.getBoundingClientRect = () => makeRect(10, 20, w, h);
    return img;
}

function makeFakeState(img: HTMLImageElement, overrides: Partial<ImageTranslationState> = {}): ImageTranslationState {
    const state = runtimeStore.hooks.createState(img);
    Object.assign(state, overrides);
    return state;
}

const tick = async (n = 4) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
};

beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(rawConfig, {
        on: true, disableImageTranslator: false, imageTranslationMangaEnabled: true,
        imageTranslationHoverEnabled: true, imageTranslationContextMenuEnabled: true,
        useCache: true, from: 'auto', to: 'zh-Hans', service: 'google',
        deepseekApiType: 'openai', deepseekThinkingMode: 'off',
        token: {}, compositeTranslationProviders: [], model: {}, customModel: {},
    });
    setupDom();
    mountImageTranslator();
});

afterEach(() => {
    clearPendingPreview();
    unmountImageTranslator();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('runtimeState edge branches', () => {
    it('covers missing location href, null overlay host, native modal placement, pre-aborted timeout, and renderSkipped messages', async () => {
        Object.defineProperty(window, 'location', {value: undefined, configurable: true});
        expect(typeof mangaSourceLanguage()).toBe('string');

        runtimeStore.imageOverlayHost = null;
        expect(() => placeImageOverlayRoot()).not.toThrow();

        const dialog = document.createElement('dialog');
        dialog.setAttribute('open', '');
        dialog.matches = ((sel: string): boolean => sel === ':modal') as typeof dialog.matches;
        document.body.appendChild(dialog);
        const img = makeImg(document);
        document.body.appendChild(img);
        const state = makeFakeState(img);
        runtimeStore.imagePreview = {
            viewer: dialog, state, resource: {url: img.src, width: 300, height: 200},
            bitmap: img, revision: runtimeStore.configurationRevision, declaredSrc: img.src, variantLoading: false,
        };
        placeImageOverlayRoot();
        expect((runtimeStore.imageOverlayHost as HTMLDivElement | null)?.parentElement).toBe(dialog);
        runtimeStore.imagePreview = null;

        const ac = new AbortController();
        ac.abort();
        await expect(withTimeout(Promise.resolve(1), 50, 'timeout', ac.signal)).rejects.toThrow('图片翻译已取消');

        state.manga = true;
        state.lines = [{text: 'a', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff', renderSkipped: true}];
        expect(translatedImageMessage(state)).toBe('部分译文未绘制，请查看漫画文字');
        state.manga = false;
        state.translatedImage = img;
        expect(translatedImageMessage(state)).toBe('部分译文未绘制，请查看图片文字');

        // 部分失败提示不覆盖 layoutFallback 与 renderSkipped，普通半成功返回专属提示
        state.lines = [
            {text: '已译', sourceText: 'Ok', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'},
            {text: 'Fail', sourceText: 'Fail', bbox: {x0: 0, y0: 12, x1: 10, y1: 22}, backgroundColor: '#fff', translationFailed: true},
        ];
        expect(translatedImageMessage(state)).toBe('部分文字翻译失败，已保留原文，可查看文字或重新翻译');
        state.translatedImage = null;
        expect(translatedImageMessage(state, true)).toBe('部分文字翻译失败，已保留原文，可查看文字或重新翻译');
        expect(translatedImageMessage(state)).toBe('已识别文字，原图未改动');
        state.layoutFallback = true;
        expect(translatedImageMessage(state, true)).toBe('当前布局无法覆盖，请查看译文');
        state.layoutFallback = false;
        state.lines[0].renderSkipped = true;
        expect(translatedImageMessage(state, true)).toBe('部分译文未绘制，请查看图片文字');
    });
});

describe('runtimeCache edge branches', () => {
    it('covers light cache rejection, missing light page, aborted warm, identity races, zero-patch surface, schedule fallback, and warm errors', async () => {
        const img = makeImg(document, 'https://example.test/manga1.png');
        document.body.appendChild(img);
        const state = makeFakeState(img, {manga: true});

        const putSpy = vi.spyOn(runtimeStore.lightCache, 'put').mockReturnValueOnce(false);
        saveLightResult(state, {width: 10, height: 10, patches: [], lines: []}, configurationIdentity(true));
        expect(runtimeStore.lightKeys.has(img)).toBe(false);
        putSpy.mockRestore();

        await expect(warmMangaPage(img)).resolves.toBeUndefined();

        runtimeStore.mangaStatus = {available: true, active: true, pending: false, errors: 0};
        const identity = configurationIdentity(true);
        saveLightResult(state, {width: 10, height: 10, patches: [], lines: []}, identity);
        runtimeStore.warmTail = Promise.reject(new Error('prior tail error'));
        const pAbort = warmMangaPage(img);
        runtimeStore.warming.get(img)?.controller.abort();
        await pAbort;

        state.resultIdentity = identity;
        await warmMangaPage(img);
        state.resultIdentity = null;

        const scheduleSpy = vi.fn();
        runtimeStore.mangaReader = {schedule: scheduleSpy, dispose: vi.fn()} as unknown as typeof runtimeStore.mangaReader;
        state.phase = 'loading';
        await warmMangaPage(img);
        expect(scheduleSpy).toHaveBeenCalled();

        // Race: state receives resultIdentity while composeMangaPage awaits (both with canvas and undefined surface)
        const fakeCanvas = {width: 100, height: 100, tagName: 'CANVAS'} as unknown as HTMLCanvasElement;
        let resolveCompose!: (c: HTMLCanvasElement) => void;
        mocks.composeManga.mockImplementationOnce(() => new Promise<HTMLCanvasElement>((r) => {resolveCompose = r;}));
        saveLightResult(state, {width: 100, height: 100, patches: [{x: 0, y: 0, width: 10, height: 10, bytes: new Uint8Array([1])}], lines: []}, identity);
        state.resultIdentity = null;
        const pRace = warmMangaPage(img);
        await tick();
        state.resultIdentity = identity;
        resolveCompose(fakeCanvas);
        await pRace;
        expect(fakeCanvas.width).toBe(0);

        // Race with undefined surface (0 patches) when resultIdentity set mid-queue
        let resolveGate!: () => void;
        runtimeStore.warmTail = new Promise<void>((r) => {resolveGate = r;});
        saveLightResult(state, {width: 10, height: 10, patches: [], lines: []}, identity);
        state.resultIdentity = null;
        const pZeroRace = warmMangaPage(img);
        state.resultIdentity = identity;
        resolveGate();
        await pZeroRace;

        // Race: unmounted with undefined surface (0 patches) & with canvas surface
        saveLightResult(state, {width: 10, height: 10, patches: [], lines: []}, identity);
        state.resultIdentity = null;
        runtimeStore.mounted = false;
        await warmMangaPage(img);
        runtimeStore.mounted = true;

        const fakeCanvas2 = {width: 50, height: 50, tagName: 'CANVAS'} as unknown as HTMLCanvasElement;
        mocks.composeManga.mockResolvedValueOnce(fakeCanvas2);
        saveLightResult(state, {width: 50, height: 50, patches: [{x: 0, y: 0, width: 10, height: 10, bytes: new Uint8Array([1])}], lines: []}, identity);
        state.resultIdentity = null;
        runtimeStore.mounted = false;
        await warmMangaPage(img);
        expect(fakeCanvas2.width).toBe(0);
        runtimeStore.mounted = true;

        // Race: compose resolves with undefined surface when state already got resultIdentity
        mocks.composeManga.mockImplementationOnce(async () => {state.resultIdentity = identity; return undefined as unknown as HTMLCanvasElement;});
        saveLightResult(state, {width: 10, height: 10, patches: [{x: 0, y: 0, width: 1, height: 1, bytes: new Uint8Array([1])}], lines: []}, identity);
        state.resultIdentity = null;
        await warmMangaPage(img);

        // Error branches: Error with state, non-Error with state, Error without state
        mocks.composeManga.mockRejectedValueOnce(new Error('compose boom'));
        saveLightResult(state, {width: 10, height: 10, patches: [{x: 0, y: 0, width: 1, height: 1, bytes: new Uint8Array([1])}], lines: []}, identity);
        state.resultIdentity = null;
        await warmMangaPage(img);
        expect(state.phase).toBe('error');
        expect(state.errorPrimaryAction).toBe('retry');
        expect(state.errorShowServiceSettings).toBe(false);
        expect(state.errorDetails).toBeUndefined();
        expect(state.localFailure).toBeUndefined();

        mocks.composeManga.mockRejectedValueOnce('raw compose failure');
        saveLightResult(state, {width: 10, height: 10, patches: [{x: 0, y: 0, width: 1, height: 1, bytes: new Uint8Array([1])}], lines: []}, identity);
        await warmMangaPage(img);
        expect(state.phase).toBe('error');
        expect(state.errorPrimaryAction).toBe('retry');
        expect(state.errorShowServiceSettings).toBe(false);
        expect(state.errorDetails).toBeUndefined();
        expect(state.localFailure).toBeUndefined();

        mocks.composeManga.mockRejectedValueOnce(new Error('no state error'));
        saveLightResult(state, {width: 10, height: 10, patches: [{x: 0, y: 0, width: 1, height: 1, bytes: new Uint8Array([1])}], lines: []}, identity);
        runtimeStore.states.delete(img);
        await warmMangaPage(img);
        clearMangaCache();
    });
});

describe('runtimeImageData edge branches', () => {
    it('covers readAuthorizedImage errors/timeouts, blob fast-path errors/timeouts/aborts, opaque probe without ctx, waitForImageReady and loadImage pre-abort', async () => {
        const emptyImg = makeImg(document, '');
        Object.defineProperty(emptyImg, 'src', {value: '', configurable: true});
        Object.defineProperty(emptyImg, 'currentSrc', {value: '', configurable: true});
        await expect(readAuthorizedImage(emptyImg, {})).rejects.toThrow('图片地址不可用');

        const img = makeImg(document, 'http://example.test/x.png');
        mocks.fetchCors.mockRejectedValueOnce(new Error('HTTP 500'));
        await expect(readAuthorizedImage(img, {timeoutMs: 500})).rejects.toThrow('HTTP 500');

        vi.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1000).mockReturnValueOnce(2000);
        mocks.fetchCors.mockRejectedValueOnce(new TypeError('cors'));
        await expect(readAuthorizedImage(img, {timeoutMs: 100})).rejects.toThrow('图片读取超时');
        vi.restoreAllMocks();

        // 公网 HTTPS 图片在扩展环境下直接通过授权后台读取，不触发宿主页 CORS fetch（含缺省 timeoutMs 分支）
        const httpsImg = makeImg(document, 'https://images.fixture.com/x.png');
        document.body.appendChild(httpsImg);
        vi.stubGlobal('browser', {runtime: {id: 'test-id', onMessage: {addListener: vi.fn(), removeListener: vi.fn()}}});
        mocks.fetchCors.mockClear();
        mocks.fetchInExt.mockResolvedValueOnce('data:image/png;base64,ext-direct');
        await expect(readAuthorizedImage(httpsImg, {})).resolves.toBe('data:image/png;base64,ext-direct');
        expect(mocks.fetchCors).not.toHaveBeenCalled();
        expect(mocks.fetchInExt).toHaveBeenCalledWith('https://images.fixture.com/x.png', expect.objectContaining({timeoutMs: expect.any(Number)}));
        vi.unstubAllGlobals();
        // 恢复 JSDOM/linkedom 全局对象供后续用例使用
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', window);

        const blobImg = makeImg(document, 'blob:https://example.test/1', 100, 100);
        const origFetch = globalThis.fetch;
        const origFR = globalThis.FileReader;
        const origCreate = document.createElement.bind(document);
        (globalThis as unknown as Record<string, unknown>).fetch = undefined;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'canvas') {
                (el as unknown as HTMLCanvasElement).getContext = (() => ({
                    drawImage: vi.fn(),
                    getImageData: () => ({data: new Uint8ClampedArray(32 * 32 * 4).fill(255)}),
                })) as unknown as HTMLCanvasElement['getContext'];
            }
            return el;
        });
        mocks.encodeCanvas.mockResolvedValue('data:image/png;base64,ok');
        expect(await getImageData(blobImg)).toBe('data:image/png;base64,ok');
        expect(mocks.encodeCanvas).toHaveBeenLastCalledWith(
            expect.anything(),
            undefined,
            expect.not.objectContaining({mimeType: 'image/jpeg'}),
        );
        vi.restoreAllMocks();

        (globalThis as unknown as Record<string, unknown>).fetch = vi.fn();
        (globalThis as unknown as Record<string, unknown>).FileReader = class MockFR {
            readyState = 1;
            result: unknown = null;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            abort = vi.fn();
            readAsDataURL() {throw new Error('fr boom');}
        };
        vi.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(2000);
        await expect(getImageData(blobImg, {timeoutMs: 100})).rejects.toThrow('图片读取超时');
        vi.restoreAllMocks();

        const minimalPng = new Uint8Array([
            137, 80, 78, 71, 13, 10, 26, 10,
            0, 0, 0, 1, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0,
        ]);
        (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            ok: true,
            blob: async () => new Blob([minimalPng], {type: 'image/png'}),
        });
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'canvas') {
                (el as unknown as HTMLCanvasElement).getContext = (() => ({
                    drawImage: vi.fn(),
                    getImageData: () => ({data: new Uint8ClampedArray(32 * 32 * 4).fill(255)}),
                })) as unknown as HTMLCanvasElement['getContext'];
            }
            return el;
        });
        expect(await getImageData(blobImg)).toBe('data:image/png;base64,ok');

        // Abort inside readBlobAsDataUrl BEFORE new FileReader() (reader === undefined + signal.aborted === true)
        let abortedChecks = 0;
        const lateAbortSignal = {
            get aborted() {abortedChecks += 1; return abortedChecks >= 5;},
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        } as unknown as AbortSignal;
        (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            ok: true,
            blob: async () => new Blob([minimalPng], {type: 'image/png'}),
        });
        await expect(getImageData(blobImg, {signal: lateAbortSignal})).rejects.toThrow('图片翻译已取消');

        // Blob abort after fetch & after blob()
        const acFetch = new AbortController();
        (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
            acFetch.abort();
            return {ok: true, blob: async () => new Blob([minimalPng], {type: 'image/png'})};
        });
        await expect(getImageData(blobImg, {signal: acFetch.signal})).rejects.toThrow('图片翻译已取消');

        const acBlob = new AbortController();
        (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            ok: true,
            blob: async () => {acBlob.abort(); return new Blob([minimalPng], {type: 'image/png'});},
        });
        await expect(getImageData(blobImg, {signal: acBlob.signal})).rejects.toThrow('图片翻译已取消');

        // Blob timedOut after fetch & after blob()
        vi.useFakeTimers();
        (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
            vi.advanceTimersByTime(60);
            return {ok: true, blob: async () => new Blob([minimalPng], {type: 'image/png'})};
        });
        await expect(getImageData(blobImg, {timeoutMs: 50})).rejects.toThrow('图片读取超时');

        (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            ok: true,
            blob: async () => {vi.advanceTimersByTime(60); return new Blob([minimalPng], {type: 'image/png'});},
        });
        await expect(getImageData(blobImg, {timeoutMs: 50})).rejects.toThrow('图片读取超时');

        // Real fetch AbortError triggered by internal timeout must report timeout, not user cancel
        (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce((_src: string, init?: RequestInit) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), {name: 'AbortError'})));
            vi.advanceTimersByTime(60);
        }));
        await expect(getImageData(blobImg, {timeoutMs: 50})).rejects.toThrow('图片读取超时');

        // Unrelated AbortError without caller abort or timeout still maps to cancel
        (globalThis.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error('Aborted'), {name: 'AbortError'}));
        await expect(getImageData(blobImg, {timeoutMs: 50})).rejects.toThrow('图片翻译已取消');

        // FileReader remaining <= 0 and double-settle (saved onload invoked after timeout!)
        vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(10).mockReturnValueOnce(100);
        (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            ok: true,
            blob: async () => new Blob([minimalPng], {type: 'image/png'}),
        });
        await expect(getImageData(blobImg, {timeoutMs: 50})).rejects.toThrow('图片读取超时');
        vi.restoreAllMocks();

        let savedOnload: (() => void) | null = null;
        (globalThis as unknown as Record<string, unknown>).FileReader = class SlowFR {
            readyState = 1;
            result = 'data:image/png;base64,ok';
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            abort = vi.fn();
            readAsDataURL() {savedOnload = this.onload;}
        };
        (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            ok: true,
            blob: async () => new Blob([minimalPng], {type: 'image/png'}),
        });
        const pFrTimeout = getImageData(blobImg, {timeoutMs: 50});
        await tick();
        vi.advanceTimersByTime(60);
        await expect(pFrTimeout).rejects.toThrow('图片读取超时');
        (savedOnload as (() => void) | null)?.();
        vi.useRealTimers();

        const preAborted = new AbortController();
        preAborted.abort();
        await expect(waitForImageReady(img, preAborted.signal)).rejects.toThrow('图片翻译已取消');
        const brokenImg = makeImg(document, 'https://example.test/broken.png', 0, 0);
        await expect(waitForImageReady(brokenImg, new AbortController().signal)).rejects.toThrow('图片尚未加载完成');
        await expect(loadImage('data:image/png;base64,AA', preAborted.signal)).rejects.toThrow('图片翻译已取消');

        (globalThis as unknown as Record<string, unknown>).fetch = origFetch;
        (globalThis as unknown as Record<string, unknown>).FileReader = origFR;
    });
});

describe('runtimeOverlay edge branches', () => {
    it('covers transform host predicates, style normalization dedup, alignTransformedImageHost calibration, non-transform detach, modal localHost mismatch, mangaEdgeClipped, and layoutFallback recovery', () => {
        const wrap = document.getElementById('wrap') as HTMLDivElement;
        wrap.style.position = 'relative';
        Object.defineProperty(wrap, 'offsetWidth', {value: 400, configurable: true});
        Object.defineProperty(wrap, 'offsetHeight', {value: 300, configurable: true});

        const img = makeImg(document, 'https://example.test/tr.png', 300, 200);
        wrap.appendChild(img);
        Object.defineProperty(img, 'offsetParent', {value: wrap, configurable: true});
        const state = makeFakeState(img);
        const bitmap = makeImg(document, VALID_PNG, 300, 200);
        state.phase = 'translated';
        state.translatedImage = bitmap;
        document.elementFromPoint = () => img;
        document.elementsFromPoint = () => [img];

        // Style normalization deduplication (simulate CSSOM normalizing calc/decimals)
        const origSetProp = state.overlay.style.setProperty.bind(state.overlay.style);
        vi.spyOn(state.overlay.style, 'setProperty').mockImplementation((p: string, v: string | null, prio?: string) => {
            origSetProp(p, p === 'left' ? '10.0px' : (v ?? ''), prio);
        });

        // 1. Test rotate (0deg then 15deg) and scale (2 2 then -1 1) individually without perspective short-circuiting!
        img.style.setProperty('rotate', '0deg');
        img.style.setProperty('scale', '2 2');
        updateOverlayPosition(state);

        img.style.setProperty('rotate', '15deg');
        img.style.setProperty('scale', 'none');
        img.style.width = '';
        img.style.height = '';
        img.style.boxSizing = 'border-box';
        const origCreate = document.createElement.bind(document);
        let createdLocalHost: HTMLElement | null = null;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'div') {
                createdLocalHost = el;
                el.getBoundingClientRect = () => {
                    const l = Number.parseFloat(el.style.getPropertyValue('left')) || 0;
                    const t = Number.parseFloat(el.style.getPropertyValue('top')) || 0;
                    return makeRect(l + 5, t + 5, 300, 200);
                };
            }
            return el;
        });
        updateOverlayPosition(state);
        expect(createdLocalHost).not.toBeNull();
        expect(state.localBitmapHost).toBe(createdLocalHost);

        // Second call with border-box + numeric width/height, then content-box + numeric width/height + non-zero padding/border
        img.style.setProperty('rotate', 'none');
        img.style.setProperty('scale', '-1 1');
        img.style.width = '300px';
        img.style.height = '200px';
        img.style.boxSizing = 'border-box';
        updateOverlayPosition(state);
        img.style.width = '294px';
        img.style.height = '196px';
        img.style.paddingLeft = '4px';
        img.style.borderLeftWidth = '2px';
        img.style.borderTopWidth = '2px';
        img.style.boxSizing = 'content-box';
        updateOverlayPosition(state);
        // Repeat identical call to hit style dedup branch
        updateOverlayPosition(state);

        // Switch from transformed -> non-transformed detaches host having --fluent-read-bitmap-width
        img.style.setProperty('scale', 'none');
        updateOverlayPosition(state);
        expect(state.localBitmapHost).toBeNull();

        // Non-finite nextLeft/nextTop in alignTransformedImageHost
        img.style.setProperty('perspective', '500px');
        img.style.setProperty('rotate', '15deg');
        let probeStep = 0;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'div') {
                el.getBoundingClientRect = () => {
                    probeStep += 1;
                    if (probeStep === 1) return makeRect(0, 0, 300, 200);
                    if (probeStep === 2) return makeRect(1, 0, 300, 200);
                    if (probeStep === 3) return makeRect(0, 1, 300, 200);
                    return makeRect(Number.NaN, 0, 300, 200);
                };
            }
            return el;
        });
        img.style.left = 'NaNpx';
        img.getBoundingClientRect = () => makeRect(10, 20, 300, 200);
        // Set offsetLeft to NaN so nextLeft becomes NaN
        Object.defineProperty(img, 'offsetLeft', {value: Number.NaN, configurable: true});
        updateOverlayPosition(state);
        expect(state.localBitmapHost).toBeNull();
        expect(state.layoutFallback).toBe(true);
        Object.defineProperty(img, 'offsetLeft', {value: 10, configurable: true});

        // Exhaust 2 calibration attempts in alignTransformedImageHost -> hits line 112 return imageBoxMatches(...)
        state.localBitmapFailure = undefined;
        let exhaustStep = 0;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'div') {
                el.getBoundingClientRect = () => {
                    const mod = exhaustStep % 3;
                    exhaustStep += 1;
                    if (mod === 0) return makeRect(0, 0, 300, 200);
                    if (mod === 1) return makeRect(1, 0, 300, 200);
                    return makeRect(0, 1, 300, 200);
                };
            }
            return el;
        });
        updateOverlayPosition(state);
        expect(state.localBitmapHost).toBeNull();
        expect(state.layoutFallback).toBe(true);

        // Occluded + transformed + keepLocal clears layoutFallback! (Use sibling occluder, not ancestor document.body)
        state.localBitmapFailure = undefined;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'div') {
                el.getBoundingClientRect = () => makeRect(10, 20, 300, 200);
            }
            return el;
        });
        const siblingOccluder = origCreate('div');
        siblingOccluder.getBoundingClientRect = () => makeRect(0, 0, 1200, 800);
        document.body.appendChild(siblingOccluder);
        document.elementFromPoint = () => siblingOccluder;
        document.elementsFromPoint = () => [siblingOccluder];
        updateOverlayPosition(state);
        expect(state.layoutFallback).toBe(false);
        siblingOccluder.remove();

        // Existing host failing alignment detaches and prepends bitmap back to overlay
        if (state.localBitmapHost) {
            state.localBitmapHost.getBoundingClientRect = () => makeRect(500, 500, 300, 200);
        }
        document.elementFromPoint = () => img;
        document.elementsFromPoint = () => [img];
        updateOverlayPosition(state);
        expect(state.localBitmapHost).toBeNull();
        vi.restoreAllMocks();

        // localHost (native modal dialog parent): matched rect then each mismatch dimension (left/top/width/height)
        img.style.setProperty('perspective', 'none');
        img.style.setProperty('rotate', 'none');
        img.style.position = 'fixed';
        wrap.style.position = 'static';
        Object.defineProperty(img, 'offsetParent', {value: null, configurable: true});
        const modal = document.createElement('dialog');
        modal.setAttribute('open', '');
        modal.matches = ((sel: string): boolean => sel === ':modal') as typeof modal.matches;
        document.body.appendChild(modal);
        runtimeStore.imagePreview = {
            viewer: modal, state, resource: {url: img.src, width: 300, height: 200},
            bitmap, revision: runtimeStore.configurationRevision, declaredSrc: img.src, variantLoading: false,
        };
        if (runtimeStore.imageOverlayHost) {
            modal.appendChild(runtimeStore.imageOverlayHost);
            Object.defineProperty(runtimeStore.imageOverlayHost, 'offsetWidth', {value: 600, configurable: true});
            Object.defineProperty(runtimeStore.imageOverlayHost, 'offsetHeight', {value: 400, configurable: true});
            runtimeStore.imageOverlayHost.getBoundingClientRect = () => makeRect(0, 0, 1200, 800);
        }
        // Matched rect -> stays visible & hides original
        state.overlay.getBoundingClientRect = () => makeRect(10, 20, 300, 200);
        updateOverlayPosition(state);
        expect(state.overlay.style.display).toBe('block');
        // Mismatch left, top, width, height
        for (const bad of [
            makeRect(50, 20, 300, 200),
            makeRect(10, 50, 300, 200),
            makeRect(10, 20, 350, 200),
            makeRect(10, 20, 300, 250),
        ]) {
            state.overlay.getBoundingClientRect = () => bad;
            updateOverlayPosition(state);
            expect(state.overlay.style.display).toBe('none');
        }
        // Also test bitmap disconnected (else-if false branch)
        state.overlay.getBoundingClientRect = () => makeRect(10, 20, 300, 200);
        bitmap.remove();
        updateOverlayPosition(state);
        runtimeStore.imagePreview = null;

        // ignorePreviewInputLayer emptyContent branches: '', 'none', 'normal', and position: 'fixed'
        const viewer = document.createElement('div');
        const glass1 = document.createElement('div');
        glass1.style.position = 'fixed';
        glass1.style.content = 'normal';
        glass1.dataset.pseudoContent = 'none';
        const glass2 = document.createElement('div');
        glass2.style.position = 'absolute';
        glass2.style.content = '';
        glass2.dataset.pseudoContent = 'normal';
        viewer.append(glass1, glass2);
        document.body.appendChild(viewer);
        const checker = ignorePreviewInputLayer(viewer);
        expect(checker(glass1)).toBe(true);
        expect(checker(glass2)).toBe(true);

        // Disconnected surface triggers invalidateSource (match parent & backgroundImage so presentationMatchesSource passes, then isConnected=false triggers L439)
        const detachedSurface = document.createElement('div');
        detachedSurface.style.backgroundImage = `url("${img.src}")`;
        detachedSurface.style.setProperty('opacity', '0', 'important');
        wrap.appendChild(detachedSurface);
        Object.defineProperty(detachedSurface, 'isConnected', {value: false, configurable: true});
        state.presentation = {kind: 'background', element: detachedSurface, image: img} as unknown as typeof state.presentation;
        state.sourceStyleLease = {
            opacity: {value: '', priority: ''},
            transitionProperty: {value: '', priority: ''},
            computedOpacity: '1',
            originalStyleAttribute: null,
            ownedStyleAttribute: null,
        };
        updateOverlayPosition(state);
        expect(state.phase).toBe('idle');
        detachedSurface.remove();

        // Manga edge-clipped branch restores original image instead of hiding
        const img2 = makeImg(document, 'https://example.test/m-clip.png', 300, 200);
        document.body.appendChild(img2);
        const blocker = document.createElement('div');
        blocker.getBoundingClientRect = () => makeRect(0, 0, 1200, 50);
        document.body.appendChild(blocker);
        const mState = makeFakeState(img2, {manga: true, phase: 'translated', translatedImage: makeImg(document, VALID_PNG, 300, 200)});
        document.elementsFromPoint = (_x: number, y: number) => y <= 50 ? [blocker, img2] : [img2];
        document.elementFromPoint = (_x: number, y: number) => y <= 50 ? blocker : img2;
        if (runtimeStore.imageOverlayHost) document.documentElement.appendChild(runtimeStore.imageOverlayHost);
        updateOverlayPosition(mState);
        expect(mState.sourceStyleLease).toBeNull();
    });
});

describe('runtimeInteraction edge branches', () => {
    it('covers shadow host coords, fluent-read-ui target, overlay target, out-of-viewport corner, preview click guards, animations, duplicate viewer images, and layout mutations', async () => {
        const img = makeImg(document, 'https://example.test/inter.png', 300, 200);
        document.body.appendChild(img);
        const state = makeFakeState(img);
        state.phase = 'translated';
        const bmp = makeImg(document, VALID_PNG, 300, 200);
        state.translatedImage = bmp;
        state.resultIdentity = configurationIdentity();

        handlePointerOver({target: runtimeStore.imageOverlayHost, clientX: Number.NaN, clientY: Number.NaN, isTrusted: true, pointerType: 'mouse'});
        const ui = document.createElement('div');
        ui.setAttribute('data-fluent-read-ui', 'test');
        document.body.appendChild(ui);
        handlePointerOver({target: ui, clientX: 20, clientY: 190, isTrusted: true, pointerType: 'mouse'});
        handlePointerOver({target: state.overlay, clientX: 20, clientY: 190, isTrusted: true, pointerType: 'mouse'});
        handlePointerOver({target: state.controls.element, clientX: 20, clientY: 190, isTrusted: true, pointerType: 'mouse'});

        const offImg = makeImg(document, 'https://example.test/off.png', 300, 200);
        offImg.getBoundingClientRect = () => makeRect(-500, -500, 300, 200);
        document.body.appendChild(offImg);
        handlePointerOver({target: offImg, clientX: -400, clientY: -400, isTrusted: true, pointerType: 'mouse'});

        handlePointerMove({target: img, clientX: 20, clientY: 190, isTrusted: true, pointerType: 'mouse'} as unknown as PointerEvent);
        runtimeStore.pendingPointerMove = null;
        await new Promise((r) => setTimeout(r, 10));

        // handleImagePreviewClick guards: untrusted, button!=0, overlayHost, localBitmapHost connected & visible, currentSrc empty fallback, stale pending resolve/reject
        handleImagePreviewClick({isTrusted: false, button: 0, target: img, clientX: 20, clientY: 30} as unknown as MouseEvent);
        handleImagePreviewClick({isTrusted: true, button: 2, target: img, clientX: 20, clientY: 30} as unknown as MouseEvent);
        handleImagePreviewClick({isTrusted: true, button: 0, target: runtimeStore.imageOverlayHost, clientX: 20, clientY: 30} as unknown as MouseEvent);

        // Source with overlay display=none AND no localBitmapHost -> returns early
        state.overlay.style.display = 'none';
        handleImagePreviewClick({isTrusted: true, button: 0, target: img, clientX: 20, clientY: 30} as unknown as MouseEvent);
        expect(runtimeStore.pendingPreview).toBeNull();

        // Source with overlay display=none AND connected localBitmapHost with visible bitmap + empty currentSrc fallback!
        const localHostDiv = document.createElement('div');
        document.body.appendChild(localHostDiv);
        state.localBitmapHost = localHostDiv;
        bmp.style.visibility = 'visible';
        Object.defineProperty(img, 'currentSrc', {value: '', configurable: true});
        state.sourceIdentity = 'override';
        // Mismatched sourceIdentity returns early
        handleImagePreviewClick({isTrusted: true, button: 0, target: img, clientX: 20, clientY: 30} as unknown as MouseEvent);
        expect(runtimeStore.pendingPreview).toBeNull();

        // Sync sourceIdentity so click creates pendingPreview; test both stale resolve & stale reject
        runtimeStore.hooks.syncImageSource(state);
        document.body.appendChild(localHostDiv);
        state.phase = 'translated';
        state.translatedImage = bmp;
        state.localBitmapHost = localHostDiv;
        state.resultIdentity = configurationIdentity();
        let nextImgInstance: {onload: (() => void) | null; onerror: (() => void) | null} | null = null;
        const OrigImage = globalThis.Image;
        (globalThis as unknown as Record<string, unknown>).Image = class ControllableImg {
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            set src(_v: string) {nextImgInstance = this;}
        };
        handleImagePreviewClick({isTrusted: true, button: 0, target: img, clientX: 20, clientY: 30} as unknown as MouseEvent);
        expect(runtimeStore.pendingPreview).not.toBeNull();
        const imgLoad1 = nextImgInstance!;
        // Resolve FIRST, then clear synchronously before microtask runs -> hits `if (pending !== runtimeStore.pendingPreview) return;`
        imgLoad1.onload?.();
        clearPendingPreview();
        await tick();

        // Reject while pending is STILL current -> hits `if (pending === runtimeStore.pendingPreview) clearPendingPreview();`
        handleImagePreviewClick({isTrusted: true, button: 0, target: img, clientX: 20, clientY: 30} as unknown as MouseEvent);
        const imgLoad2 = nextImgInstance!;
        imgLoad2.onerror?.();
        await tick();
        expect(runtimeStore.pendingPreview).toBeNull();

        // Reject FIRST, then clear synchronously before microtask runs -> hits false branch of `if (pending === runtimeStore.pendingPreview)`
        handleImagePreviewClick({isTrusted: true, button: 0, target: img, clientX: 20, clientY: 30} as unknown as MouseEvent);
        const imgLoad3 = nextImgInstance!;
        imgLoad3.onerror?.();
        clearPendingPreview();
        await tick();
        (globalThis as unknown as Record<string, unknown>).Image = OrigImage;
        Object.defineProperty(img, 'currentSrc', {value: img.src, configurable: true});
        state.localBitmapHost = null;

        // Preview target: existingViewer skip, hidden image skip, duplicate same-image continue, duplicate diff-image abort, animation recheck after clear, occluded & out-of-viewport, replace existing imagePreview
        const viewer1 = document.createElement('div');
        viewer1.setAttribute('role', 'dialog');
        viewer1.getBoundingClientRect = () => makeRect(0, 0, 1000, 700);
        document.body.appendChild(viewer1);
        const viewer2 = document.createElement('div');
        viewer2.setAttribute('role', 'dialog');
        viewer2.getBoundingClientRect = () => makeRect(0, 0, 1000, 700);
        const hiddenPreviewImg = makeImg(document, img.src, 300, 200);
        hiddenPreviewImg.style.visibility = 'hidden';
        const vImg1 = makeImg(document, img.src, 300, 200);
        const vImg2 = makeImg(document, img.src, 300, 200);
        viewer2.append(hiddenPreviewImg, vImg1, vImg2);
        document.body.appendChild(viewer2);

        const pending = beginPendingPreview({
            sourceImage: img, lines: [],
            resource: {url: img.src, width: 300, height: 200},
            existingViewers: new Set([viewer1]), revision: runtimeStore.configurationRevision,
        });
        pending.bitmap = bmp;
        updateImagePreview(); // 2 different matching images -> returns undefined

        vImg2.remove();
        // Duplicate same image reference in querySelectorAll hits `match?.image === image`
        const origQsa = viewer2.querySelectorAll.bind(viewer2);
        vi.spyOn(viewer2, 'querySelectorAll').mockImplementationOnce(() => [vImg1, vImg1] as unknown as NodeListOf<Element>);
        let finishAnim!: () => void;
        const anim = {
            pending: false, playState: 'running',
            effect: {getComputedTiming: () => ({endTime: 300})},
            finished: new Promise<void>((r) => {finishAnim = r;}),
        };
        (vImg1 as unknown as {getAnimations: () => unknown[]}).getAnimations = () => [anim];
        updateImagePreview();
        updateImagePreview(); // already in openingAnimations
        clearPendingPreview();
        finishAnim(); // recheck after cleared -> pendingPreview?.controller !== controller
        await tick();
        vi.spyOn(viewer2, 'querySelectorAll').mockImplementation(origQsa);
        (vImg1 as unknown as {getAnimations: () => unknown[]}).getAnimations = () => [];

        // Out-of-viewport preview target returns early (visible.right <= visible.left)
        const pending2 = beginPendingPreview({
            sourceImage: img, lines: [],
            resource: {url: img.src, width: 300, height: 200},
            existingViewers: new Set([viewer1]), revision: runtimeStore.configurationRevision,
        });
        pending2.bitmap = bmp;
        vImg1.getBoundingClientRect = () => makeRect(-500, -500, 300, 200);
        updateImagePreview();
        vImg1.getBoundingClientRect = () => makeRect(10, 20, 300, 200);

        // Open existing imagePreview stays open when viewer open & contains image, then gets replaced by inheritPreviewResult!
        const prevViewerImg = makeImg(document, 'https://example.test/prev.png', 300, 200);
        viewer1.appendChild(prevViewerImg);
        const prevState = makeFakeState(prevViewerImg);
        runtimeStore.imagePreview = {
            viewer: viewer1, state: prevState, resource: {url: prevViewerImg.src, width: 300, height: 200},
            bitmap: bmp, revision: runtimeStore.configurationRevision, declaredSrc: prevViewerImg.src, variantLoading: false,
        };
        document.elementFromPoint = () => vImg1;
        document.elementsFromPoint = () => [vImg1];
        pending2.loadedImages.add(vImg1);
        updateImagePreview();
        expect(runtimeStore.imagePreview?.state.image).toBe(vImg1);

        // Inherit aborted when target already has non-idle state
        const pending3 = beginPendingPreview({
            sourceImage: img, lines: [],
            resource: {url: img.src, width: 300, height: 200},
            existingViewers: new Set([viewer1]), revision: runtimeStore.configurationRevision,
        });
        pending3.bitmap = bmp;
        pending3.loadedImages.add(vImg1);
        updateImagePreview();
        expect(runtimeStore.pendingPreview).toBeNull();

        // MutationObserver UI-only early return + attribute mutation with null attributeName + disconnected cached image
        let observerCb: ((records: MutationRecord[]) => void) | undefined;
        const OrigMO = globalThis.MutationObserver;
        (globalThis as unknown as Record<string, unknown>).MutationObserver = class CaptureMO {
            constructor(cb: (records: MutationRecord[]) => void) {observerCb = cb;}
            observe() {}
            disconnect() {}
        };
        runtimeStore.layoutObserver?.disconnect();
        runtimeStore.layoutObserver = null;
        syncLayoutObservation();
        observerCb?.([{type: 'childList', target: ui, addedNodes: [] as unknown as NodeList, removedNodes: [] as unknown as NodeList} as unknown as MutationRecord]);
        const disconnectedImg = makeImg(document, 'https://example.test/dc.png');
        runtimeStore.resultCache.set(disconnectedImg, {
            sourceIdentity: 'x', configurationIdentity: 'y', translatedImage: null,
            imageUnchanged: false, lines: [], pixels: 0, manga: false, invalidate: () => undefined,
        });
        observerCb?.([{type: 'attributes', target: img, attributeName: null} as unknown as MutationRecord]);
        observerCb?.([{type: 'attributes', target: img, attributeName: 'src'} as unknown as MutationRecord]);
        expect(runtimeStore.resultCache.has(disconnectedImg)).toBe(false);
        (globalThis as unknown as Record<string, unknown>).MutationObserver = OrigMO;
    });
});

describe('runtimeTranslation edge branches', () => {
    it('covers peek no-op, manga loading visibility, disconnected/source-changed translation guards, lightResult reuse, queued translation, and non-Error failure', async () => {
        setMangaPeekOriginal(false);
        expect(runtimeStore.mangaPeekingOriginal).toBe(false);

        const img = makeImg(document, 'https://example.test/tr2.png', 300, 200);
        document.body.appendChild(img);
        const state = makeFakeState(img, {manga: true});
        // One visible loading manga image + another hidden loading manga image -> exercises hasVisibleMangaImageLoading() true!
        const imgVis = makeImg(document, 'https://example.test/vis.png', 300, 200);
        document.body.appendChild(imgVis);
        const visState = makeFakeState(imgVis, {manga: true, phase: 'loading'});
        visState.overlay.style.display = 'block';
        state.overlay.style.display = 'none';
        runtimeStore.mangaStatus = {available: true, active: true, pending: true, errors: 0, prefetching: true};
        setButtonState(state, 'loading', '正在翻译', 50, 'recognizing', false);

        const hostDiv = document.createElement('div');
        state.localBitmapHost = hostDiv;
        state.translatedImage = makeImg(document, VALID_PNG, 300, 200);
        showTranslatedImage(state);
        state.localBitmapHost = null;

        // lightResult hit for manga page
        const imgLight = makeImg(document, 'https://example.test/light.png', 300, 200);
        document.body.appendChild(imgLight);
        const lightState = makeFakeState(imgLight, {manga: true});
        saveLightResult(lightState, {width: 10, height: 10, patches: [], lines: []}, configurationIdentity(true));
        await translateImage(lightState);

        // Stale sourceIdentity before performImageTranslation + non-Error rejection
        const imgErr = makeImg(document, 'https://example.test/err.png', 300, 200);
        document.body.appendChild(imgErr);
        const errState = makeFakeState(imgErr);
        const origCreate = document.createElement.bind(document);
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'canvas') {
                (el as unknown as HTMLCanvasElement).getContext = (() => ({
                    drawImage: vi.fn(),
                    getImageData: () => ({data: new Uint8ClampedArray(32 * 32 * 4).fill(255)}),
                })) as unknown as HTMLCanvasElement['getContext'];
            }
            return el;
        });
        mocks.encodeCanvas.mockResolvedValue('data:image/png;base64,src');
        // Mutate sourceIdentity inside hook check
        errState.sourceIdentity = 'stale-identity';
        mocks.translate.mockRejectedValueOnce('plain-string-error');
        await translateImage(errState);
        expect(errState.phase).toBe('error');

        // Trigger stale sourceIdentity inside performImageTranslation (after translateImage's 3 sourceIdentity checks)
        const imgStale2 = makeImg(document, 'https://example.test/stale2.png', 300, 200);
        document.body.appendChild(imgStale2);
        const staleState2 = makeFakeState(imgStale2);
        let srcCalls = 0;
        Object.defineProperty(imgStale2, 'currentSrc', {
            get: () => {
                srcCalls += 1;
                return srcCalls >= 4 ? 'https://example.test/stale2-changed.png' : 'https://example.test/stale2.png';
            },
            configurable: true,
        });
        mocks.translate.mockResolvedValueOnce({image: '', imageUnchanged: true, lines: []});
        await translateImage(staleState2);

        // Disconnected / removed state right after waitForImageReady resolves (L375) and during getImageData (L184 + L380)
        const imgWait = makeImg(document, 'https://example.test/wait.png', 300, 200);
        document.body.appendChild(imgWait);
        const waitState = makeFakeState(imgWait);
        const pWait = translateImage(waitState);
        runtimeStore.states.delete(imgWait);
        await pWait;
        expect(runtimeStore.states.has(imgWait)).toBe(false);

        const imgDisc = makeImg(document, 'https://example.test/disc.png', 300, 200);
        document.body.appendChild(imgDisc);
        const discState = makeFakeState(imgDisc);
        mocks.encodeCanvas.mockImplementationOnce(async () => {
            Object.defineProperty(imgDisc, 'isConnected', {value: false, configurable: true});
            return 'data:image/png;base64,x';
        });
        await translateImage(discState);
        expect(runtimeStore.states.has(imgDisc)).toBe(false);

        // Canvas result discarded when config changes (both CANVAS and non-CANVAS) and when request becomes non-current (CANVAS and non-CANVAS)
        const imgCanvas = makeImg(document, 'https://example.test/canvas.png', 300, 200);
        document.body.appendChild(imgCanvas);
        const cState = makeFakeState(imgCanvas, {manga: true});
        const c1 = {width: 40, height: 40, tagName: 'CANVAS'} as unknown as HTMLCanvasElement;
        mocks.translate.mockResolvedValueOnce({
            image: '',
            mangaPatches: {width: 40, height: 40, patches: [{x: 0, y: 0, width: 10, height: 10, image: VALID_PNG}]},
            lines: [{text: 'hi', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'}],
        });
        mocks.composeManga.mockImplementationOnce(async () => {runtimeStore.configurationRevision += 1; return c1;});
        await translateImage(cState);
        expect(c1.width).toBe(0);
        expect(cState.phase).toBe('error');

        const c2 = {width: 40, height: 40, tagName: 'CANVAS'} as unknown as HTMLCanvasElement;
        mocks.translate.mockResolvedValueOnce({
            image: '',
            mangaPatches: {width: 40, height: 40, patches: [{x: 0, y: 0, width: 10, height: 10, image: VALID_PNG}]},
            lines: [{text: 'hi', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'}],
        });
        mocks.composeManga.mockImplementationOnce(async () => {cState.abortController?.abort(); return c2;});
        await translateImage(cState);
        expect(c2.width).toBe(0);

        // Non-canvas (null / IMG) on config-change and non-current-request branches (L310 false branch!)
        mocks.translate.mockReset();
        const nmImg = makeImg(document, 'https://example.test/nm.png', 300, 200);
        document.body.appendChild(nmImg);
        const nonMangaState = makeFakeState(nmImg);
        mocks.translate.mockImplementationOnce(async () => {runtimeStore.configurationRevision += 1; return {image: '', imageUnchanged: true, lines: []};});
        await translateImage(nonMangaState);
        expect(mocks.translate).toHaveBeenCalledTimes(1);

        mocks.translate.mockReset();
        const nmAbortImg = makeImg(document, 'https://example.test/nm-abort.png', 300, 200);
        document.body.appendChild(nmAbortImg);
        const nonCanvasAbortState = makeFakeState(nmAbortImg);
        const OrigImgForAbort = globalThis.Image;
        let abortLoadFired = false;
        (globalThis as unknown as Record<string, unknown>).Image = class AbortOnLoadImg {
            tagName = 'IMG';
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            set src(_v: string) {
                queueMicrotask(() => {
                    abortLoadFired = true;
                    // Remove state from map BEFORE resolving onload so requestIsCurrent is false in finalizeTranslatedImageState
                    runtimeStore.states.delete(nonCanvasAbortState.image);
                    this.onload?.();
                });
            }
        };
        mocks.translate.mockResolvedValueOnce({image: VALID_PNG, imageUnchanged: false, lines: []});
        await translateImage(nonCanvasAbortState);
        (globalThis as unknown as Record<string, unknown>).Image = OrigImgForAbort;
        expect(abortLoadFired).toBe(true);

        // Preparing timer non-current callback & second preparing event with active timer (capture window.setTimeout directly!)
        mocks.translate.mockReset();
        const origWinSetTimeout = window.setTimeout;
        const capturedTimers: Array<() => void> = [];
        window.setTimeout = ((fn: () => void) => {capturedTimers.push(fn); return capturedTimers.length;}) as unknown as typeof window.setTimeout;
        const imgPrep = makeImg(document, 'https://example.test/prep.png', 300, 200);
        document.body.appendChild(imgPrep);
        const pState = makeFakeState(imgPrep);
        let prepCbRan = false;
        mocks.translate.mockImplementationOnce(async (_d: unknown, _s: unknown, _t: unknown, opts: {onProgress?: (stage: string, p?: number) => void}) => {
            prepCbRan = true;
            opts.onProgress?.('preparing', 10);
            opts.onProgress?.('preparing', 20);
            // Force preparing timer to fire when requestIsCurrent is false (state removed from map without aborting controller)
            runtimeStore.states.delete(imgPrep);
            capturedTimers.forEach((cb) => cb());
            return {image: '', imageUnchanged: true, lines: []};
        });
        await translateImage(pState);
        window.setTimeout = origWinSetTimeout;
        expect(prepCbRan).toBe(true);

        // Zero-patch manga result returns null translatedImage
        mocks.translate.mockReset();
        const imgZero = makeImg(document, 'https://example.test/zero.png', 300, 200);
        document.body.appendChild(imgZero);
        const zState = makeFakeState(imgZero, {manga: true});
        mocks.translate.mockResolvedValueOnce({
            image: '',
            mangaPatches: {width: 40, height: 40, patches: []},
            lines: [{text: 'hi', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'}],
        });
        await translateImage(zState);
        expect(mocks.translate).toHaveBeenCalledTimes(1);
        expect(zState.phase).toBe('translated');
        expect(zState.translatedImage).toBeNull();

        // translateImage: existing queuedTranslation, existing non-invalidated task -> restoreImageTranslation
        const imgQ = makeImg(document, 'https://example.test/q.png', 300, 200);
        document.body.appendChild(imgQ);
        const qState = makeFakeState(imgQ, {manga: true});
        const queuedPromise = Promise.resolve();
        qState.queuedTranslation = {promise: queuedPromise};
        expect(translateImage(qState)).toBe(queuedPromise);
        qState.queuedTranslation = undefined;

        let finishPrev!: () => void;
        const prevPromise = new Promise<void>((r) => {finishPrev = r;});
        qState.translationTask = {promise: prevPromise, invalidated: false, manga: false, source: 'old', identity: 'old'};
        qState.phase = 'idle';
        mocks.translate.mockResolvedValueOnce({image: '', imageUnchanged: true, lines: []});
        const qRun = translateImage(qState);
        qState.translationTask = undefined;
        finishPrev();
        await qRun;

        // translateMangaImage: previous manga task (sameMangaResume true & false branches!)
        runtimeStore.mangaStatus = {available: true, active: true, pending: false, errors: 0};
        const deferSpy = vi.fn();
        runtimeStore.mangaReader = {
            status: () => ({available: true, active: true, pending: false, errors: 0}),
            retry: vi.fn(() => false),
            deferForRefresh: deferSpy,
            dispose: vi.fn(),
        } as unknown as typeof runtimeStore.mangaReader;
        qState.translationTask = {
            promise: Promise.reject(new Error('old fail')),
            invalidated: true, manga: true, source: qState.sourceIdentity, identity: configurationIdentity(true),
        };
        expect(await translateMangaImage(imgQ)).toBe('deferred');
        expect(deferSpy).not.toHaveBeenCalled();

        qState.translationTask = {
            promise: Promise.reject(new Error('old fail 2')),
            invalidated: true, manga: false, source: 'old', identity: 'old',
        };
        expect(await translateMangaImage(imgQ)).toBe('deferred');
        expect(deferSpy).toHaveBeenCalled();

        // requestImageTranslation: hidden + mangaQueuedRetry clear
        qState.mangaQueuedRetry = true;
        qState.abortController = null;
        qState.phase = 'loading';
        Object.defineProperty(document, 'hidden', {value: true, configurable: true});
        requestImageTranslation(qState);
        Object.defineProperty(document, 'hidden', {value: false, configurable: true});
        requestImageTranslation(qState);
        expect(qState.mangaQueuedRetry).toBe(false);

        qState.phase = 'idle';
        qState.sourceIdentity = 'mismatch';
        expect(reuseMangaImage(imgQ)).toBe(false);
        vi.restoreAllMocks();
    });

    it('overlaid badge/child inside image corner does not reset 600ms hover reveal and elementsFromPoint fallback resolves underlying image safely', () => {
        vi.useFakeTimers();
        const card = document.createElement('div');
        const img = makeImg(document, 'https://example.test/card-badge.png', 400, 260);
        img.getBoundingClientRect = () => makeRect(0, 0, 400, 260);
        const badge = document.createElement('span');
        badge.className = 'alt-badge';
        badge.textContent = 'ALT';
        card.appendChild(img);
        card.appendChild(badge);
        document.body.appendChild(card);

        const showSpy = vi.spyOn(runtimeStore.hooks, 'showImageButton');
        const hideSpy = vi.spyOn(runtimeStore.hooks, 'hideImageButton');

        // Start hovering bottom-left corner of image
        handlePointerOver({target: img, clientX: 24, clientY: 230, isTrusted: true, pointerType: 'mouse'});
        expect(runtimeStore.pointerImage).toBe(img);
        expect(runtimeStore.pointerRevealTimer).not.toBeNull();

        // Crossing onto overlaid badge inside corner every 250ms MUST NOT reset timer or hide button
        vi.advanceTimersByTime(250);
        handlePointerOut({target: img, relatedTarget: badge, clientX: 24, clientY: 230, isTrusted: true} as unknown as PointerEvent);
        handlePointerOver({target: badge, clientX: 24, clientY: 230, isTrusted: true, pointerType: 'mouse'});
        expect(runtimeStore.pointerImage).toBe(img);
        expect(runtimeStore.pointerRevealTimer).not.toBeNull();
        expect(hideSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(250);
        handlePointerOut({target: badge, relatedTarget: img, clientX: 24, clientY: 230, isTrusted: true} as unknown as PointerEvent);
        handlePointerOver({target: img, clientX: 24, clientY: 230, isTrusted: true, pointerType: 'mouse'});
        expect(runtimeStore.pointerRevealTimer).not.toBeNull();

        // Remaining 100ms reaches 600ms total dwell -> reveals button!
        vi.advanceTimersByTime(100);
        expect(showSpy).toHaveBeenCalledWith(img);

        // Moving onto overlay host or state overlay/reader keeps hover active
        const state = makeFakeState(img);
        runtimeStore.pointerImage = img;
        handlePointerOut({target: img, relatedTarget: runtimeStore.imageOverlayHost, clientX: 24, clientY: 230, isTrusted: true} as unknown as PointerEvent);
        expect(runtimeStore.pointerImage).toBe(img);
        handlePointerOut({target: img, relatedTarget: state.overlay, clientX: 24, clientY: 230, isTrusted: true} as unknown as PointerEvent);
        expect(runtimeStore.pointerImage).toBe(img);
        handlePointerOut({target: img, relatedTarget: state.controls.reader, clientX: 24, clientY: 230, isTrusted: true} as unknown as PointerEvent);
        expect(runtimeStore.pointerImage).toBe(img);

        // When state.hovered dropped to false while pointerImage stayed on image (e.g. post-translate),
        // moving in corner re-reveals the restore/translate button instead of returning early
        showSpy.mockClear();
        state.hovered = false;
        handlePointerOver({target: img, clientX: 24, clientY: 230, isTrusted: true, pointerType: 'mouse'});
        expect(showSpy).toHaveBeenCalledWith(img);

        // Real controls pointerleave does not clear hover when button hid during loading or pointer stays in corner
        const realState = runtimeStore.hooks.createState(img, true);
        runtimeStore.pointerImage = img;
        realState.hovered = true;
        realState.controls.element.hidden = true;
        realState.controls.element.dispatchEvent(Object.assign(new window.Event('pointerleave'), {relatedTarget: null}));
        expect(realState.hovered).toBe(true);
        realState.controls.element.hidden = false;
        realState.controls.element.dispatchEvent(Object.assign(new window.Event('pointerleave'), {
            relatedTarget: badge, clientX: 24, clientY: 230,
        }));
        expect(realState.hovered).toBe(true);
        realState.controls.element.dispatchEvent(Object.assign(new window.Event('pointerleave'), {
            relatedTarget: null, clientX: 24, clientY: 230,
        }));
        expect(realState.hovered).toBe(false);

        // Moving outside corner hot-zone (e.g. center of image or outside card) clears hover
        handlePointerOut({target: badge, relatedTarget: img, clientX: 200, clientY: 130, isTrusted: true} as unknown as PointerEvent);
        expect(runtimeStore.pointerImage).toBeNull();
        expect(hideSpy).toHaveBeenCalledWith(img);

        // elementsFromPoint fallback resolves underlying image when badge is outside ancestor tree,
        // while skipping small/hidden images and stopping at [role="dialog"]
        const detachedBadge = document.createElement('div');
        document.body.appendChild(detachedBadge);
        const smallImg = makeImg(document, 'https://example.test/small.png', 20, 20);
        smallImg.getBoundingClientRect = () => makeRect(0, 0, 20, 20);
        const hiddenImg = makeImg(document, 'https://example.test/hidden.png', 300, 200);
        hiddenImg.style.display = 'none';
        hiddenImg.getBoundingClientRect = () => makeRect(0, 0, 300, 200);
        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'dialog');
        document.body.appendChild(smallImg);
        document.body.appendChild(hiddenImg);
        document.body.appendChild(dialog);

        const origElementsFromPoint = document.elementsFromPoint;
        try {
            // Dialog above image blocks punch-through
            document.elementsFromPoint = vi.fn(() => [detachedBadge, dialog, img]);
            handlePointerOver({target: detachedBadge, clientX: 24, clientY: 230, isTrusted: true, pointerType: 'mouse'});
            expect(runtimeStore.pointerImage).toBeNull();

            // Skips non-img, small img, hidden img, and finds eligible underlying img
            document.elementsFromPoint = vi.fn(() => [detachedBadge, smallImg, hiddenImg, img]);
            handlePointerOver({target: detachedBadge, clientX: 24, clientY: 230, isTrusted: true, pointerType: 'mouse'});
            expect(runtimeStore.pointerImage).toBe(img);
        } finally {
            document.elementsFromPoint = origElementsFromPoint;
        }

        // toggleContextMenuImage accepts connected fallbackTarget when contextImage is null, and rejects disconnected one
        runtimeStore.contextImage = null;
        const disconnected = makeImg(document, 'https://example.test/gone.png', 200, 200);
        expect(toggleContextMenuImage('https://example.test/gone.png', disconnected)).toBe(false);
        expect(toggleContextMenuImage('https://example.test/card-badge.png', img)).toBe(true);

        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('handles same-target-language image copy, one-click switch retranslation, real translation dismiss, and manga anti-spam', async () => {
        rawConfig.to = 'en';
        rawConfig.uiLanguage = 'zh-CN';
        mocks.requestConfigPatch.mockImplementation(async (patch: {to?: string}) => {
            if (patch.to) rawConfig.to = patch.to;
            return {ok: true};
        });
        mocks.sendMessage.mockResolvedValue({success: true});
        const origCreate = document.createElement.bind(document);
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'canvas') {
                (el as unknown as HTMLCanvasElement).getContext = (() => ({
                    drawImage: vi.fn(),
                    getImageData: () => ({data: new Uint8ClampedArray(32 * 32 * 4).fill(255)}),
                })) as unknown as HTMLCanvasElement['getContext'];
            }
            return el;
        });
        mocks.encodeCanvas.mockResolvedValue('data:image/png;base64,src');

        // 1. Single image same-target-language -> 1st skip stays inline, 2nd skip within 20s calls notifySameLanguageSkipped (3500ms)
        let nowMs = 100_000;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
        try {
        const singleImg = makeImg(document, 'https://example.test/en-banner.png', 300, 200);
        document.body.appendChild(singleImg);
        const singleState = makeFakeState(singleImg);
        mocks.translate.mockResolvedValueOnce({
            image: '',
            imageUnchanged: true,
            unchangedReason: 'same-target-language',
            lines: [{text: 'Modern Medical Report', sourceText: 'Modern Medical Report', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent'}],
        });
        await translateImage(singleState);
        expect(singleState.unchangedReason).toBe('same-target-language');
        expect(translatedImageMessage(singleState)).toContain('英语');
        expect(runtimeStore.resultCache.get(singleImg)?.unchangedReason).toBe('same-target-language');
        expect(mocks.notifySameLanguageSkipped).not.toHaveBeenCalled();

        // Exceeding 20s window resets the streak; target language change also starts a fresh streak
        nowMs += 20_001;
        singleState.phase = 'idle';
        await translateImage(singleState);
        expect(mocks.notifySameLanguageSkipped).not.toHaveBeenCalled();

        rawConfig.to = 'ja';
        const jaImg = makeImg(document, 'https://example.test/ja-banner.png', 300, 200);
        document.body.appendChild(jaImg);
        const jaState = makeFakeState(jaImg);
        mocks.translate.mockResolvedValueOnce({
            image: '',
            imageUnchanged: true,
            unchangedReason: 'same-target-language',
            lines: [{text: '医療レポート', sourceText: '医療レポート', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent'}],
        });
        await translateImage(jaState);
        expect(mocks.notifySameLanguageSkipped).not.toHaveBeenCalled();

        // Back to 'en': 1st skip starts streak, 2nd skip within 20s triggers compact notice
        rawConfig.to = 'en';
        singleState.phase = 'idle';
        await translateImage(singleState);
        expect(mocks.notifySameLanguageSkipped).not.toHaveBeenCalled();
        nowMs += 5_000;
        singleState.phase = 'idle';
        await translateImage(singleState);
        expect(mocks.notifySameLanguageSkipped).toHaveBeenCalledTimes(1);
        expect(mocks.notifySameLanguageSkipped).toHaveBeenCalledWith(expect.objectContaining({
            scene: 'image',
            reason: 'same-target',
            targetLanguage: 'en',
            uiLanguage: 'zh-CN',
            durationMs: 3500,
        }));

        // English UI message formatting check
        rawConfig.uiLanguage = 'en-US';
        expect(translatedImageMessage(singleState)).toContain('English');
        rawConfig.uiLanguage = 'zh-CN';

        // 2. Clicking onOpenSettings sends openOptionsPage
        const noticeOpts = mocks.notifySameLanguageSkipped.mock.calls.at(-1)?.[0] as {
            onOpenSettings: () => Promise<void>;
            onSwitchTargetLanguage: (nextTo: string) => Promise<void>;
        };
        await noticeOpts.onOpenSettings();
        expect(mocks.sendMessage).toHaveBeenCalledWith({type: 'openOptionsPage'});

        // 3. Clicking onSwitchTargetLanguage patches config, clears cache/unchangedReason, and re-triggers translation -> dismisses notice on real change
        mocks.translate.mockResolvedValueOnce({
            image: '',
            imageUnchanged: true,
            lines: [{text: '现代医学报告', sourceText: 'Modern Medical Report', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent'}],
        });
        await noticeOpts.onSwitchTargetLanguage('zh-Hans');
        await vi.waitFor(() => expect(mocks.translate).toHaveBeenCalledTimes(3));
        await tick(8);
        expect(mocks.requestConfigPatch).toHaveBeenCalledWith({to: 'zh-Hans'}, mocks.sendMessage);
        expect(singleState.unchangedReason).toBeUndefined();
        expect(mocks.dismissSameLanguageNotice).toHaveBeenCalledWith('image');

        // 4. Cached same-target-language reuse (sync cache hit) re-restores unchangedReason and completes 2-skip streak
        rawConfig.to = 'en';
        mocks.notifySameLanguageSkipped.mockClear();
        const reuseImg = makeImg(document, 'https://example.test/en-reuse.png', 300, 200);
        document.body.appendChild(reuseImg);
        const reuseState = makeFakeState(reuseImg);
        mocks.translate.mockResolvedValueOnce({
            image: '',
            imageUnchanged: true,
            unchangedReason: 'same-target-language',
            lines: [{text: 'Hello World', sourceText: 'Hello World', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent'}],
        });
        await translateImage(reuseState);
        expect(mocks.notifySameLanguageSkipped).not.toHaveBeenCalled();
        // Re-triggering translateImage hits cached entry via applySyncReuseCandidate (2nd skip -> triggers notice)
        reuseState.phase = 'idle';
        reuseState.resultIdentity = null;
        reuseState.unchangedReason = undefined;
        await translateImage(reuseState);
        expect(reuseState.unchangedReason).toBe('same-target-language');
        expect(mocks.notifySameLanguageSkipped).toHaveBeenCalledTimes(1);
        const staleOpts = mocks.notifySameLanguageSkipped.mock.calls[0][0] as {
            onSwitchTargetLanguage: (nextTo: string) => Promise<void>;
        };

        // 5. Clicking onSwitchTargetLanguage when disconnected/unmounted returns early without re-translating
        const prevTranslateCount = mocks.translate.mock.calls.length;
        reuseImg.remove();
        await staleOpts.onSwitchTargetLanguage('zh-Hans');
        expect(mocks.translate).toHaveBeenCalledTimes(prevTranslateCount);

        // 6. Manga mode: only notifies once per targetLanguage, suppresses subsequent pages, resets on clearMangaCache / config change
        rawConfig.to = 'en';
        clearMangaCache();
        mocks.notifySameLanguageSkipped.mockClear();
        const mangaImg1 = makeImg(document, 'https://example.test/manga-en-1.png', 300, 200);
        const mangaImg2 = makeImg(document, 'https://example.test/manga-en-2.png', 300, 200);
        document.body.append(mangaImg1, mangaImg2);
        const mState1 = makeFakeState(mangaImg1, {manga: true});
        const mState2 = makeFakeState(mangaImg2, {manga: true});
        mocks.translate.mockResolvedValueOnce({
            image: '',
            mangaPatches: {width: 300, height: 200, patches: []},
            unchangedReason: 'same-target-language',
            lines: [{text: 'Chapter One', sourceText: 'Chapter One', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent'}],
        });
        mocks.translate.mockResolvedValueOnce({
            image: '',
            mangaPatches: {width: 300, height: 200, patches: []},
            unchangedReason: 'same-target-language',
            lines: [{text: 'Chapter Two', sourceText: 'Chapter Two', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent'}],
        });
        await translateImage(mState1);
        await translateImage(mState2);
        expect(mState1.unchangedReason).toBe('same-target-language');
        expect(mState2.unchangedReason).toBe('same-target-language');
        expect(mocks.notifySameLanguageSkipped).toHaveBeenCalledTimes(1);
        expect(runtimeStore.mangaSameLanguageNotifiedTarget).toBe('en');

        // Reusing manga image from cache also preserves unchangedReason
        mState1.phase = 'idle';
        mState1.resultIdentity = null;
        mState1.unchangedReason = undefined;
        expect(reuseMangaImage(mangaImg1)).toBe(true);
        expect(mState1.unchangedReason).toBe('same-target-language');
        expect(mocks.notifySameLanguageSkipped).toHaveBeenCalledTimes(1);

        // Config change calls dismissSameLanguageNotice('image') and clears mangaSameLanguageNotifiedTarget
        mocks.dismissSameLanguageNotice.mockClear();
        rawConfig.to = 'ja';
        for (const listener of mocks.configListeners) listener(rawConfig);
        expect(mocks.dismissSameLanguageNotice).toHaveBeenCalledWith('image');
        expect(runtimeStore.mangaSameLanguageNotifiedTarget).toBeNull();

        // syncImageOverlayTranslatedAttribute safely no-ops when overlay host is absent
        const prevHost = runtimeStore.imageOverlayHost;
        runtimeStore.imageOverlayHost = null;
        expect(() => syncImageOverlayTranslatedAttribute()).not.toThrow();
        runtimeStore.imageOverlayHost = prevHost;
        } finally {
            nowSpy.mockRestore();
        }
    });
});

describe('content-addressed renderPlanCache, hybrid compositor, zero-boomerang, pageContext & forceRetranslate', () => {
    const samplePlan = (patchBase64 = '') => ({
        width: 300,
        height: 200,
        isOpaquePage: true,
        mode: patchBase64 ? ('dirty-patches' as const) : ('vector-overlay' as const),
        vectorErases: [{x: 0, y: 0, width: 20, height: 10, fill: [255, 255, 255] as const}],
        highlightErases: [{x: 20, y: 0, width: 10, height: 10, background: [255, 255, 255] as const, highlight: [255, 255, 0] as const}],
        texturePatches: patchBase64
            ? [{x: 0, y: 0, width: 10, height: 10, mimeType: 'image/png' as const, dataBase64: patchBase64}]
            : [],
        textBlocks: [{
            id: 1,
            text: '译文',
            bbox: {x0: 0, y0: 0, x1: 100, y1: 20},
            align: 'left' as const,
            fontSize: 16,
            lineHeight: 20,
            fontWeight: 400 as const,
            fontStyle: 'sans' as const,
            color: '#111827',
        }],
    });

    const installCanvasAndBitmapStubs = (bitmapSize = {width: 10, height: 10}) => {
        const origCreate = document.createElement.bind(document);
        const origBitmap = (globalThis as unknown as Record<string, unknown>).createImageBitmap;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'canvas') {
                (el as unknown as HTMLCanvasElement).getContext = (() => ({
                    setTransform: vi.fn(),
                    clearRect: vi.fn(),
                    fillRect: vi.fn(),
                    drawImage: vi.fn(),
                    save: vi.fn(),
                    restore: vi.fn(),
                    beginPath: vi.fn(),
                    rect: vi.fn(),
                    clip: vi.fn(),
                    measureText: (t: string) => ({width: t.length * 8}),
                    strokeText: vi.fn(),
                    fillText: vi.fn(),
                    getImageData: () => ({data: new Uint8ClampedArray(32 * 32 * 4).fill(255)}),
                    fillStyle: '',
                    strokeStyle: '',
                    font: '',
                    textBaseline: 'top',
                    textAlign: 'left',
                    lineWidth: 1,
                    lineJoin: 'round',
                })) as unknown as HTMLCanvasElement['getContext'];
            }
            if (tag === 'div' && typeof (el as HTMLElement).attachShadow !== 'function') {
                (el as unknown as Record<string, unknown>).attachShadow = () => {
                    const shadow = origCreate('div');
                    return shadow;
                };
            }
            return el;
        });
        (globalThis as unknown as Record<string, unknown>).createImageBitmap = vi.fn(async () => ({
            width: bitmapSize.width,
            height: bitmapSize.height,
            close: vi.fn(),
        }));
        return () => {
            (globalThis as unknown as Record<string, unknown>).createImageBitmap = origBitmap;
        };
    };

    it('canonicalizes URLs, hashes data URLs, enforces 100-image / 16 MiB LRU caps, survives SPA detach, and clears on reset', () => {
        expect(canonicalImageCacheKey('')).toBeNull();
        expect(canonicalImageCacheKey('blob:https://example.test/id')).toBeNull();
        expect(canonicalImageCacheKey('https://Example.COM/a.png#frag')).toBe('https://example.com/a.png');
        const dataKey = canonicalImageCacheKey('data:image/png;base64,AAAA');
        expect(dataKey).toMatch(/^data:26:/);
        expect(canonicalImageCacheKey('not a url#section')).toBe('not a url');
        expect(canonicalImageCacheKey('not-a-url-plain')).toBe('not-a-url-plain');
        expect(canonicalImageCacheKey('#only-hash')).toBeNull();

        clearMangaCache();
        const cfg = 'cfg-a';
        const lines = [{text: '译文', sourceText: 'Hi', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'}];
        const plan = samplePlan();

        // useCache=false skips reads/writes
        rawConfig.useCache = false;
        expect(saveCachedRenderPlan('https://example.test/u.png', cfg, {renderPlan: plan, lines, imageUnchanged: false})).toBe(false);
        expect(getCachedRenderPlan('https://example.test/u.png', cfg)).toBeUndefined();
        const detachedImg = makeImg(document, 'https://example.test/u.png');
        expect(hasCachedRenderPlan(detachedImg, cfg)).toBe(false);
        rawConfig.useCache = true;

        // Skips blob URL & oversized single entry (>16 MiB)
        expect(saveCachedRenderPlan('blob:https://example.test/tmp', cfg, {renderPlan: plan, lines, imageUnchanged: false})).toBe(false);
        const hugePlan = samplePlan('A'.repeat(MAX_RENDER_PLAN_CACHE_BYTES));
        expect(saveCachedRenderPlan('https://example.test/huge.png', cfg, {renderPlan: hugePlan, lines, imageUnchanged: false})).toBe(false);

        // Save, survive pruneDisconnectedCacheEntries, LRU promote, and verify optional color/sourceText branches
        const planWithColors = {
            ...samplePlan(btoa('patch')),
            textBlocks: [{...plan.textBlocks[0], backgroundColor: '#fff', strokeColor: '#000'}],
        };
        const minimalLines = [{text: '纯译文', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'}];
        expect(saveCachedRenderPlan('https://example.test/p0.png#a', cfg, {renderPlan: planWithColors, lines: minimalLines, imageUnchanged: false})).toBe(true);
        const p0Img = makeImg(document, 'https://example.test/p0.png');
        Object.defineProperty(p0Img, 'currentSrc', {value: '', configurable: true});
        expect(hasCachedRenderPlan(p0Img, cfg)).toBe(true);
        expect(hasCachedRenderPlan(makeImg(document, 'https://example.test/p0.png'), cfg)).toBe(true);
        expect(getCachedRenderPlan('blob:https://example.test/tmp', cfg)).toBeUndefined();
        expect(getCachedRenderPlan('https://example.test/missing.png', cfg)).toBeUndefined();
        deleteCachedRenderPlan('blob:https://example.test/tmp');
        pruneDisconnectedCacheEntries();
        expect(getCachedRenderPlan('https://example.test/p0.png', cfg)).toBeDefined();

        // Fill beyond MAX_RENDER_PLAN_CACHED_IMAGES (100) to trigger LRU eviction
        for (let i = 1; i <= MAX_RENDER_PLAN_CACHED_IMAGES; i++) {
            expect(saveCachedRenderPlan(`https://example.test/p${i}.png`, cfg, {renderPlan: plan, lines, imageUnchanged: false})).toBe(true);
        }
        expect(getRenderPlanCacheStats().size).toBe(MAX_RENDER_PLAN_CACHED_IMAGES);
        expect(getCachedRenderPlan('https://example.test/p0.png', cfg)).toBeUndefined();
        expect(getCachedRenderPlan('https://example.test/p1.png', cfg)).toBeDefined();

        // deleteCachedRenderPlan with configId vs across all configIds
        expect(saveCachedRenderPlan('https://example.test/p1.png', 'cfg-b', {renderPlan: plan, lines, imageUnchanged: false})).toBe(true);
        deleteCachedRenderPlan('https://example.test/p1.png', cfg);
        expect(getCachedRenderPlan('https://example.test/p1.png', cfg)).toBeUndefined();
        expect(getCachedRenderPlan('https://example.test/p1.png', 'cfg-b')).toBeDefined();
        deleteCachedRenderPlan('https://example.test/p1.png');
        expect(getCachedRenderPlan('https://example.test/p1.png', 'cfg-b')).toBeUndefined();

        clearMangaCache();
        expect(getRenderPlanCacheStats()).toEqual({size: 0, bytes: 0});
    });

    it('collects bounded sanitized pageContext (title, img.alt, figcaption) without splitting surrogate pairs', () => {
        const prevTitle = document.title;
        document.title = '  Title\u0007\nLine  ';
        const figure = document.createElement('figure');
        const img = makeImg(document, 'https://example.test/fig.png');
        img.setAttribute('alt', `${'😀'.repeat(305)}`);
        const caption = document.createElement('figcaption');
        caption.textContent = '  Caption\ttext  ';
        figure.append(img, caption);
        document.body.appendChild(figure);

        const ctx = collectImagePageContext(img);
        expect(ctx?.title).toBe('Title Line');
        expect(Array.from(ctx?.imgAlt ?? '')).toHaveLength(300);
        expect(ctx?.figcaption).toBe('Caption text');

        document.title = '   ';
        const altOnlyImg = makeImg(document, 'https://example.test/altonly.png');
        altOnlyImg.setAttribute('alt', 'Only Alt');
        expect(collectImagePageContext(altOnlyImg)).toEqual({imgAlt: 'Only Alt'});
        const bareImg = makeImg(document, 'https://example.test/bare.png');
        expect(collectImagePageContext(bareImg)).toBeUndefined();
        document.title = prevTitle;
    });

    it('mounts hybrid compositor over intact img, reuses across SPA remount, supports peek/toggle/restore/autoDestroy/fallback, and honors forceRetranslate', async () => {
        const restoreBitmap = installCanvasAndBitmapStubs();
        try {
            clearMangaCache();
            rawConfig.useCache = true;
            const img = makeImg(document, 'https://example.test/hybrid.png', 300, 200);
            document.body.appendChild(img);
            const state = makeFakeState(img);
            mocks.encodeCanvas.mockResolvedValue('data:image/png;base64,src');
            mocks.translate.mockResolvedValueOnce({
                image: '',
                lines: [{text: '译文', sourceText: 'Hello', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent'}],
                renderPlan: samplePlan(btoa('patch')),
            });
            await translateImage(state);
            const handle = getHybridCompositor(state);
            expect(handle).toBeDefined();
            expect(img.style.opacity).not.toBe('0');
            expect(state.translatedImage).toBeNull();
            expect(state.phase).toBe('translated');

            // Re-setting same handle is a no-op; calling restore hides & destroys compositor
            setHybridCompositor(state, handle);
            expect(getHybridCompositor(state)).toBe(handle);
            restoreImageTranslation(state);
            expect(handle!.isDestroyed()).toBe(true);
            expect(getHybridCompositor(state)).toBeUndefined();

            // SPA virtual-scroll: fresh <img> element with same URL hits L1 renderPlanCache with 0 translate calls
            const remountedImg = makeImg(document, 'https://example.test/hybrid.png', 300, 200);
            document.body.appendChild(remountedImg);
            const remountedState = makeFakeState(remountedImg);
            await translateImage(remountedState);
            expect(mocks.translate).toHaveBeenCalledTimes(1);
            expect(getHybridCompositor(remountedState)).toBeDefined();

            // Auto-destroy on source attribute change clears WeakMap cleanly even without runtime layoutObserver
            const remountedHandle = getHybridCompositor(remountedState)!;
            runtimeStore.layoutObserver?.disconnect();
            remountedImg.setAttribute('src', 'https://example.test/hybrid-replaced.png');
            await vi.waitFor(() => expect(remountedHandle.isDestroyed()).toBe(true));
            expect(getHybridCompositor(remountedState)).toBeUndefined();

            // Manga hybrid peek/restore path
            const mangaImg = makeImg(document, 'https://example.test/manga-hybrid.png', 300, 200);
            document.body.appendChild(mangaImg);
            const mangaState = makeFakeState(mangaImg, {manga: true});
            mocks.translate.mockResolvedValueOnce({
                image: '',
                lines: [{text: '漫画译文', sourceText: 'Comic', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent'}],
                renderPlan: samplePlan(),
            });
            await translateImage(mangaState);
            runtimeStore.mangaStatus = {available: true, active: true, pending: false, errors: 0};
            const prevElementsFromPoint = document.elementsFromPoint;
            // Occluded mangaImg stays hidden even when peek is off!
            setMangaPeekOriginal(false);
            expect(getHybridCompositor(mangaState)?.isVisible()).toBe(false);
            document.elementsFromPoint = () => [mangaImg];
            try {
                setMangaPeekOriginal(true);
                expect(getHybridCompositor(mangaState)?.isVisible()).toBe(false);
                setMangaPeekOriginal(false);
                expect(getHybridCompositor(mangaState)?.isVisible()).toBe(true);
                restoreMangaImage(mangaImg);
                expect(getHybridCompositor(mangaState)?.isVisible()).toBe(false);
            } finally {
                document.elementsFromPoint = prevElementsFromPoint;
            }

            // forceRetranslate bypasses cached result & sends flags to background
            markForceRetranslate(mangaState);
            mocks.translate.mockResolvedValueOnce({
                image: '',
                lines: [{text: '新译文', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent'}],
                renderPlan: samplePlan(),
            });
            await translateImage(mangaState);
            expect(mocks.translate).toHaveBeenLastCalledWith(
                expect.any(String),
                expect.any(String),
                expect.any(String),
                expect.objectContaining({forceRetranslate: true, bypassTranslationCache: true}),
            );

            // Fallback to result.image when hybrid patch decode fails; throws when no result.image
            const fallbackImg = makeImg(document, 'https://example.test/hybrid-fb.png', 300, 200);
            document.body.appendChild(fallbackImg);
            const fallbackState = makeFakeState(fallbackImg);
            const prevImageCtor = (globalThis as unknown as Record<string, unknown>).Image;
            (globalThis as unknown as Record<string, unknown>).Image = class AutoLoadImage {
                tagName = 'IMG';
                className = '';
                alt = '';
                dataset: Record<string, string> = {};
                style: Record<string, string> = {};
                naturalWidth = 10;
                naturalHeight = 10;
                onload: (() => void) | null = null;
                onerror: (() => void) | null = null;
                setAttribute = vi.fn();
                remove = vi.fn();
                set src(_v: string) { queueMicrotask(() => this.onload?.()); }
            };
            (globalThis as unknown as Record<string, unknown>).createImageBitmap = vi.fn(async () => ({width: 99, height: 99, close: vi.fn()}));
            mocks.translate.mockResolvedValueOnce({
                image: VALID_PNG,
                lines: [{text: '回退', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'}],
                renderPlan: samplePlan(btoa('bad-size')),
            });
            try {
                await translateImage(fallbackState);
            } finally {
                (globalThis as unknown as Record<string, unknown>).Image = prevImageCtor;
            }
            expect(fallbackState.translatedImage).not.toBeNull();

            const failImg = makeImg(document, 'https://example.test/hybrid-fail.png', 300, 200);
            document.body.appendChild(failImg);
            const failState = makeFakeState(failImg);
            mocks.translate.mockResolvedValueOnce({
                image: '',
                lines: [{text: '无回退', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'}],
                renderPlan: samplePlan(btoa('bad-size')),
            });
            await translateImage(failState);
            expect(failState.phase).toBe('error');

            // Cached plan with retryWhenSegmentationReady probes and reuses cleanly; also covers renderPlan removed mid-mount
            const retryImg = makeImg(document, 'https://example.test/hybrid-retry.png', 300, 200);
            document.body.appendChild(retryImg);
            saveCachedRenderPlan(retryImg.src, configurationIdentity(false), {
                renderPlan: samplePlan(),
                lines: [{text: '重试', sourceText: 'Retry', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'}],
                imageUnchanged: false,
                unchangedReason: 'same-target-language',
                retryWhenSegmentationReady: true,
            });
            const retryState = makeFakeState(retryImg);
            mocks.sendMessage.mockResolvedValueOnce({success: true, segmentationReady: false});
            await translateImage(retryState);
            expect(getHybridCompositor(retryState)).toBeDefined();

            // Cached plan mount error sets error phase cleanly
            const badCachedImg = makeImg(document, 'https://example.test/hybrid-bad-cached.png', 300, 200);
            document.body.appendChild(badCachedImg);
            saveCachedRenderPlan(badCachedImg.src, configurationIdentity(false), {
                renderPlan: samplePlan(btoa('bad-cached')),
                lines: [],
                imageUnchanged: false,
            });
            const badCachedState = makeFakeState(badCachedImg);
            await translateImage(badCachedState);
            expect(badCachedState.phase).toBe('error');

            // reuseCachedRenderPlan returns cleanly when state disappears mid-decode & abortController was replaced
            const cachedAbortImg = makeImg(document, 'https://example.test/hybrid-cached-abort.png', 300, 200);
            document.body.appendChild(cachedAbortImg);
            saveCachedRenderPlan(cachedAbortImg.src, configurationIdentity(false), {
                renderPlan: samplePlan(btoa('cached-slow')),
                lines: [],
                imageUnchanged: false,
            });
            const cachedAbortState = makeFakeState(cachedAbortImg);
            let resolveBitmap: ((v: {width: number; height: number; close: () => void}) => void) | undefined;
            (globalThis as unknown as Record<string, unknown>).createImageBitmap = vi.fn(() => new Promise((r) => {resolveBitmap = r;}));
            const pCachedAbort = translateImage(cachedAbortState);
            await vi.waitFor(() => expect(resolveBitmap).toBeTypeOf('function'));
            runtimeStore.states.delete(cachedAbortImg);
            cachedAbortState.abortController = new AbortController();
            resolveBitmap!({width: 10, height: 10, close: vi.fn()});
            await pCachedAbort;

            // Non-current state (with onAutoDestroy firing before WeakMap registration) and config change while mounting hybrid compositor
            const abortMountImg = makeImg(document, 'https://example.test/hybrid-abort-mount.png', 300, 200);
            document.body.appendChild(abortMountImg);
            const abortMountState = makeFakeState(abortMountImg);
            resolveBitmap = undefined;
            mocks.translate.mockResolvedValueOnce({
                image: '',
                lines: [],
                renderPlan: samplePlan(btoa('slow')),
            });
            const pAbortMount = translateImage(abortMountState);
            await vi.waitFor(() => expect(resolveBitmap).toBeTypeOf('function'));
            runtimeStore.layoutObserver?.disconnect();
            abortMountImg.setAttribute('src', 'https://example.test/hybrid-abort-mount-new.png');
            await tick();
            runtimeStore.states.delete(abortMountImg);
            resolveBitmap!({width: 10, height: 10, close: vi.fn()});
            await pAbortMount;

            // State removed mid-decode (without src mutation) causes mountHybridRenderPlan to return null cleanly
            const staleNullImg = makeImg(document, 'https://example.test/hybrid-stale-null.png', 300, 200);
            document.body.appendChild(staleNullImg);
            const staleNullState = makeFakeState(staleNullImg);
            resolveBitmap = undefined;
            mocks.translate.mockResolvedValueOnce({
                image: '',
                lines: [],
                renderPlan: samplePlan(btoa('slow')),
            });
            const pStaleNull = translateImage(staleNullState);
            await vi.waitFor(() => expect(resolveBitmap).toBeTypeOf('function'));
            runtimeStore.states.delete(staleNullImg);
            resolveBitmap!({width: 10, height: 10, close: vi.fn()});
            await pStaleNull;

            // Empty currentSrc fallback & empty pageContext during performImageTranslation
            const prevTitle2 = document.title;
            document.title = '';
            const emptyCurSrcImg = makeImg(document, 'https://example.test/empty-cur.png', 300, 200);
            Object.defineProperty(emptyCurSrcImg, 'currentSrc', {value: '', configurable: true});
            document.body.appendChild(emptyCurSrcImg);
            const emptyCurSrcState = makeFakeState(emptyCurSrcImg);
            mocks.translate.mockResolvedValueOnce({image: '', imageUnchanged: true, lines: []});
            await translateImage(emptyCurSrcState);
            document.title = prevTitle2;
            expect(emptyCurSrcState.phase).toBe('translated');

            const cfgMountImg = makeImg(document, 'https://example.test/hybrid-cfg-mount.png', 300, 200);
            document.body.appendChild(cfgMountImg);
            const cfgMountState = makeFakeState(cfgMountImg);
            resolveBitmap = undefined;
            mocks.translate.mockResolvedValueOnce({
                image: '',
                lines: [],
                renderPlan: samplePlan(btoa('slow')),
            });
            const pCfgMount = translateImage(cfgMountState);
            await vi.waitFor(() => expect(resolveBitmap).toBeTypeOf('function'));
            runtimeStore.configurationRevision += 1;
            resolveBitmap!({width: 10, height: 10, close: vi.fn()});
            await pCfgMount;
            expect(cfgMountState.phase).toBe('error');

            clearMangaCache();
        } finally {
            restoreBitmap();
        }
    });

    it('sends cross-origin srcUrl/sourceAuth directly without canvas, and falls back to fetchImageInExtension only on legacy missing-image errors', async () => {
        const restoreBitmap = installCanvasAndBitmapStubs();
        const prevBrowser = (globalThis as unknown as Record<string, unknown>).browser;
        const removeListener = vi.fn();
        (globalThis as unknown as Record<string, unknown>).browser = {
            runtime: {id: 'test-id', onMessage: {addListener: vi.fn(), removeListener}},
        };
        try {
            mocks.translate.mockReset();
            mocks.fetchInExt.mockReset();
            const createSpy = vi.mocked(document.createElement);
            createSpy.mockClear();
            const img = makeImg(document, 'https://cdn.fixture.com/diagram.jpg', 800, 600);
            img.setAttribute('alt', 'Architecture');
            document.body.appendChild(img);
            const state = makeFakeState(img);
            mocks.translate.mockResolvedValueOnce({
                image: '',
                lines: [{text: '架构', bbox: {x0: 0, y0: 0, x1: 20, y1: 10}, backgroundColor: 'transparent'}],
                renderPlan: samplePlan(),
            });
            await translateImage(state);
            expect(mocks.translate).toHaveBeenLastCalledWith('', expect.any(String), expect.any(String), expect.objectContaining({
                srcUrl: 'https://cdn.fixture.com/diagram.jpg',
                sourceAuth: expect.stringMatching(/^image-source-/),
                pageContext: expect.objectContaining({imgAlt: 'Architecture'}),
                preferRenderPlan: true,
            }));
            expect(createSpy.mock.calls.filter(([tag]) => tag === 'canvas')).toHaveLength(1); // Only hybrid compositor canvas, zero source read canvas!

            // Legacy background rejects empty image with '图片数据无效' -> falls back to fetchImageInExtension
            state.phase = 'idle';
            markForceRetranslate(state);
            mocks.translate.mockRejectedValueOnce(new Error('图片数据无效'));
            mocks.fetchInExt.mockResolvedValueOnce('data:image/jpeg;base64,/9j/');
            mocks.translate.mockResolvedValueOnce({image: '', imageUnchanged: true, lines: []});
            await translateImage(state);
            expect(mocks.fetchInExt).toHaveBeenCalledWith('https://cdn.fixture.com/diagram.jpg', expect.objectContaining({
                requestId: expect.stringMatching(/^image-source-/),
            }));
            expect(mocks.translate).toHaveBeenLastCalledWith('data:image/jpeg;base64,/9j/', expect.any(String), expect.any(String), expect.any(Object));

            // Non-legacy error does NOT call fetchImageInExtension
            mocks.fetchInExt.mockClear();
            state.phase = 'idle';
            markForceRetranslate(state);
            mocks.translate.mockRejectedValueOnce(new Error('provider 500'));
            await translateImage(state);
            expect(mocks.fetchInExt).not.toHaveBeenCalled();
            expect(state.phase).toBe('error');

            // Legacy fallback aborts cleanly if state disappears while fetchImageInExtension is in flight
            state.phase = 'idle';
            markForceRetranslate(state);
            mocks.translate.mockRejectedValueOnce(new Error('图片数据无效'));
            mocks.fetchInExt.mockImplementationOnce(async () => {
                runtimeStore.states.delete(img);
                return 'data:image/jpeg;base64,/9j/';
            });
            await translateImage(state);
            expect(removeListener).toHaveBeenCalled();

            clearMangaCache();
        } finally {
            (globalThis as unknown as Record<string, unknown>).browser = prevBrowser;
            restoreBitmap();
        }
    });
});

describe('Wave A1 hybrid overlay sync, safe interaction, lightbox synthesis & export', () => {
    const samplePlan = () => ({
        width: 200,
        height: 100,
        isOpaquePage: true,
        mode: 'vector-overlay' as const,
        vectorErases: [{x: 0, y: 0, width: 20, height: 10, fill: [255, 255, 255] as const}],
        highlightErases: [],
        texturePatches: [],
        textBlocks: [{
            id: 1,
            text: '你好',
            sourceText: 'Hello',
            bbox: {x0: 0, y0: 0, x1: 100, y1: 20},
            align: 'left' as const,
            fontSize: 14,
            lineHeight: 18,
            fontWeight: 400 as const,
            fontStyle: 'sans' as const,
            color: '#111827',
        }],
    });

    it('syncs hybrid compositor via runtimeOverlay (clip-path, occlusion, background, transform, destroyed cleanup) and keeps exportImage in moreActions', () => {
        const scroller = document.createElement('div');
        scroller.style.overflowX = 'hidden';
        scroller.style.overflowY = 'auto';
        scroller.getBoundingClientRect = () => makeRect(0, 0, 200, 150);
        Object.defineProperty(scroller, 'clientLeft', {value: 0, configurable: true});
        Object.defineProperty(scroller, 'clientTop', {value: 0, configurable: true});
        Object.defineProperty(scroller, 'clientWidth', {value: 200, configurable: true});
        Object.defineProperty(scroller, 'clientHeight', {value: 150, configurable: true});
        Object.defineProperty(scroller, 'offsetWidth', {value: 200, configurable: true});
        Object.defineProperty(scroller, 'offsetHeight', {value: 150, configurable: true});

        const img = makeImg(document, 'https://example.test/ov-hybrid.png', 300, 200);
        img.getBoundingClientRect = () => makeRect(0, 0, 300, 200);
        scroller.appendChild(img);
        document.body.appendChild(scroller);

        const prevEfp = document.elementsFromPoint;
        document.elementsFromPoint = () => [img];
        const state = makeFakeState(img);
        const host = document.createElement('div');
        host.setAttribute('data-fluent-read-ui', HYBRID_COMPOSITOR_HOST_ATTR);
        let destroyed = false;
        const syncPresentation = vi.fn();
        const setVisible = vi.fn();
        const fakeCompositor = {
            host,
            syncPresentation,
            setVisible,
            isVisible: () => true,
            isDestroyed: () => destroyed,
        } as unknown as Parameters<typeof attachHybridCompositorToOverlay>[1];

        attachHybridCompositorToOverlay(state, fakeCompositor);
        expect(getOverlayHybridCompositor(state)).toBe(fakeCompositor);

        // Unoccluded inside overflow container -> clip-path inset synced, style defaults handled
        state.phase = 'translated';
        const prevGcs = globalThis.getComputedStyle;
        globalThis.getComputedStyle = ((el: Element) => {
            const base = prevGcs(el);
            if (el === img) {
                return {
                    ...base,
                    objectFit: '', objectPosition: '',
                    borderRadius: '', filter: '', clipPath: '',
                    paddingTop: '', paddingRight: '', paddingBottom: '', paddingLeft: '',
                    borderTopWidth: '', borderRightWidth: '', borderBottomWidth: '', borderLeftWidth: '',
                    transform: '', transformOrigin: '',
                    getPropertyValue: () => '',
                } as unknown as CSSStyleDeclaration;
            }
            return base;
        }) as typeof getComputedStyle;
        updateOverlayPosition(state);
        expect(syncPresentation).toHaveBeenCalledWith(expect.objectContaining({
            visible: true,
            clipPath: 'inset(0px 100px 50px 0px)',
            borderRadius: '0px',
            objectFit: 'fill',
            objectPosition: '50% 50%',
        }));

        // Transform stage + empty transform + peekingOriginal + offsetWidth=0 + background presentation
        img.style.setProperty('rotate', '12deg');
        state.peekingOriginal = true;
        updateOverlayPosition(state);
        expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({
            visible: false,
            stageWidth: 300,
            stageHeight: 200,
        }));

        const bgSibling = document.createElement('div');
        bgSibling.style.backgroundImage = `url("${img.src}")`;
        bgSibling.style.setProperty('opacity', '0', 'important');
        Object.defineProperty(bgSibling, 'offsetWidth', {value: 0, configurable: true});
        Object.defineProperty(bgSibling, 'offsetHeight', {value: 0, configurable: true});
        bgSibling.getBoundingClientRect = () => makeRect(0, 0, 300, 200);
        scroller.appendChild(bgSibling);
        document.elementsFromPoint = () => [bgSibling];
        state.peekingOriginal = false;
        state.sourceStyleLease = {
            opacity: {value: '', priority: ''},
            transitionProperty: {value: '', priority: ''},
            computedOpacity: '1',
            originalStyleAttribute: null,
            ownedStyleAttribute: null,
        };
        state.presentation = {element: bgSibling, kind: 'background'};
        updateOverlayPosition(state);
        expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({
            stageWidth: 0,
            stageHeight: 0,
        }));
        state.sourceStyleLease = null;
        state.presentation = {element: img, kind: 'image'};
        bgSibling.remove();

        // Owned hybrid compositor host above the image must not self-occlude (normal and manga modes)
        document.elementsFromPoint = () => [host, img];
        setVisible.mockClear();
        updateOverlayPosition(state);
        expect(setVisible).not.toHaveBeenCalledWith(false);
        expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({visible: true}));

        // Real blocker beneath compositor host still hides hybrid compositor
        const blocker = document.createElement('div');
        document.body.appendChild(blocker);
        document.elementsFromPoint = () => [host, blocker, img];
        updateOverlayPosition(state);
        expect(setVisible).toHaveBeenCalledWith(false);

        // Manga mode also exempts owned compositor host while hiding on real blocker beneath it
        state.manga = true;
        setVisible.mockClear();
        document.elementsFromPoint = () => [host, img];
        updateOverlayPosition(state);
        expect(setVisible).not.toHaveBeenCalledWith(false);
        expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({visible: true}));
        document.elementsFromPoint = () => [host, blocker, img];
        updateOverlayPosition(state);
        expect(setVisible).toHaveBeenCalledWith(false);
        state.manga = false;
        blocker.remove();

        // Native <dialog> modal mounts compositor host on localHost.parentElement (the dialog), not inside closed shadow host
        const dialog = document.createElement('dialog');
        dialog.setAttribute('open', '');
        dialog.matches = ((sel: string): boolean => sel === ':modal') as typeof dialog.matches;
        document.body.appendChild(dialog);
        const origOverlayHost = runtimeStore.imageOverlayHost!;
        const prevPreview = runtimeStore.imagePreview;
        runtimeStore.imagePreview = {
            viewer: dialog,
            state,
            resource: {url: img.src, width: 300, height: 200},
            bitmap: img,
            revision: runtimeStore.configurationRevision,
            declaredSrc: img.src,
            variantLoading: false,
        };
        document.elementsFromPoint = () => [host, img];
        updateOverlayPosition(state);
        expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({container: dialog}));
        runtimeStore.imagePreview = prevPreview;
        dialog.remove();
        document.documentElement.appendChild(origOverlayHost);

        // syncImageOverlayTranslatedAttribute tracks hybrid-only translated state (translatedImage === null)
        syncImageOverlayTranslatedAttribute();
        expect(origOverlayHost.getAttribute('data-fr-has-translated-images')).toBe('true');

        // Destroyed handle auto-prunes from WeakMap and clears hasHybridCompositor
        destroyed = true;
        expect(getOverlayHybridCompositor(state)).toBeUndefined();
        expect(state.hasHybridCompositor).toBe(false);
        syncImageOverlayTranslatedAttribute();
        expect(origOverlayHost.getAttribute('data-fr-has-translated-images')).toBeNull();

        // controlsDom / controls exportImage inside moreActions
        setButtonState(state, 'translated', '已翻译', undefined, undefined, false);
        const exportBtn = state.controls.element.querySelector('.fr-image-export') as HTMLButtonElement | null;
        const moreEl = state.controls.element.querySelector('.fr-image-more') as HTMLDetailsElement;
        expect(moreEl.hidden).toBe(true); // no rendered image or compositor
        expect(exportBtn).toBeNull();

        state.translatedImage = makeImg(document, VALID_PNG, 300, 200);
        setButtonState(state, 'translated', '已翻译', undefined, undefined, false);
        const mountedExport = state.controls.element.querySelector('.fr-image-export') as HTMLButtonElement;
        expect(mountedExport).not.toBeNull();
        expect(mountedExport.textContent).toBe('保存译图');
        expect(moreEl.hidden).toBe(false);
        expect(moreEl.querySelector('.fr-image-export')).toBe(mountedExport);

        // Error state hides exportImage
        setButtonState(state, 'error', '失败', undefined, undefined, false);
        expect(state.controls.feedback.querySelector('.fr-image-export')).toBeNull();

        // Clicking exportImage triggers download in runtime.ts (legacy image path + fetch failure)
        state.phase = 'translated';
        state.translatedImage = makeImg(document, VALID_PNG, 300, 200);
        setButtonState(state, 'translated', '已翻译', undefined, undefined, false);
        moreEl.open = true;
        const origFetch = globalThis.fetch;
        const origCreateUrl = URL.createObjectURL;
        const origRevokeUrl = URL.revokeObjectURL;
        const clickSpy = vi.fn();
        const origCreateEl = document.createElement.bind(document);
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreateEl(tag);
            if (tag === 'a') el.click = clickSpy;
            return el;
        });
        globalThis.fetch = vi.fn(async () => ({ok: true, blob: async () => new Blob([new Uint8Array([1])], {type: 'image/png'})})) as unknown as typeof fetch;
        URL.createObjectURL = vi.fn(() => 'blob:mock-export');
        URL.revokeObjectURL = vi.fn();
        const exportTarget = state.controls.element.querySelector('.fr-image-export') as HTMLButtonElement;
        const clickEvent = new window.Event('click', {bubbles: true});
        Object.defineProperty(clickEvent, 'isTrusted', {value: true});
        exportTarget.dispatchEvent(clickEvent);
        expect(moreEl.open).toBe(false);

        globalThis.fetch = origFetch;
        URL.createObjectURL = origCreateUrl;
        URL.revokeObjectURL = origRevokeUrl;
        globalThis.getComputedStyle = prevGcs;
        document.elementsFromPoint = prevEfp;
        vi.restoreAllMocks();
    });

    it('whitelists HYBRID_COMPOSITOR_HOST_ATTR in pointer tracking and synthesizes lightbox preview blobs', async () => {
        const img = makeImg(document, 'https://example.test/lb-hybrid.png', 300, 200);
        document.body.appendChild(img);
        const state = makeFakeState(img);
        state.phase = 'translated';
        state.translatedImage = null;
        state.resultIdentity = configurationIdentity();
        state.overlay.style.display = 'block';

        const host = document.createElement('div');
        host.setAttribute('data-fluent-read-ui', HYBRID_COMPOSITOR_HOST_ATTR);
        const child = document.createElement('span');
        host.appendChild(child);
        document.body.appendChild(host);

        const exportMock = vi.fn(async () => new Blob([new Uint8Array([9])], {type: 'image/png'}));
        let visible = true;
        attachHybridCompositorToOverlay(state, {
            host,
            exportCompositeBlob: exportMock,
            isVisible: () => visible,
            isDestroyed: () => false,
            syncPresentation: vi.fn(),
            setVisible: vi.fn(),
        } as unknown as Parameters<typeof attachHybridCompositorToOverlay>[1]);

        expect(pointerRemainsOnImage(img, {relatedTarget: host, clientX: 10, clientY: 10} as unknown as PointerEvent)).toBe(true);
        expect(pointerRemainsOnImage(img, {relatedTarget: child, clientX: 10, clientY: 10} as unknown as PointerEvent)).toBe(true);

        // Non-matching hybrid host returns null cleanly
        const orphanHost = document.createElement('div');
        orphanHost.setAttribute('data-fluent-read-ui', HYBRID_COMPOSITOR_HOST_ATTR);
        document.body.appendChild(orphanHost);
        handlePointerOver({target: orphanHost, clientX: 10, clientY: 10, isTrusted: true, pointerType: 'mouse'});

        // Non-collapsed text selection skips lightbox preview
        const origSel = window.getSelection;
        window.getSelection = (() => ({isCollapsed: false})) as unknown as typeof window.getSelection;
        handleImagePreviewClick({isTrusted: true, button: 0, target: host, clientX: 10, clientY: 10} as unknown as MouseEvent);
        expect(runtimeStore.pendingPreview).toBeNull();
        window.getSelection = (() => ({isCollapsed: true})) as unknown as typeof window.getSelection;

        // Invisible hybrid compositor skips preview
        visible = false;
        handleImagePreviewClick({isTrusted: true, button: 0, target: host, clientX: 10, clientY: 10} as unknown as MouseEvent);
        expect(runtimeStore.pendingPreview).toBeNull();
        visible = true;

        // Missing URL.createObjectURL cancels pending preview cleanly
        const origCreateUrl = URL.createObjectURL;
        const origRevokeUrl = URL.revokeObjectURL;
        Object.defineProperty(URL, 'createObjectURL', {value: undefined, configurable: true});
        handleImagePreviewClick({isTrusted: true, button: 0, target: host, clientX: 10, clientY: 10} as unknown as MouseEvent);
        expect(runtimeStore.pendingPreview).toBeNull();

        // Successful hybrid preview blob -> objectUrl -> loadImage -> bitmap populated
        const createSpy = vi.fn(() => 'blob:preview-1');
        const revokeSpy = vi.fn();
        Object.defineProperty(URL, 'createObjectURL', {value: createSpy, configurable: true});
        Object.defineProperty(URL, 'revokeObjectURL', {value: revokeSpy, configurable: true});
        const OrigImg = globalThis.Image;
        let lastImg: {onload: (() => void) | null; onerror: (() => void) | null} | null = null;
        (globalThis as unknown as Record<string, unknown>).Image = class PreviewImg {
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            set src(_v: string) {lastImg = this;}
        };
        const prevEfp = document.elementsFromPoint;
        document.elementsFromPoint = () => [img];
        try {
        handleImagePreviewClick({isTrusted: true, button: 0, target: host, clientX: 10, clientY: 10} as unknown as MouseEvent);
        expect(runtimeStore.pendingPreview).not.toBeNull();
        await vi.waitFor(() => expect(lastImg).not.toBeNull());
        lastImg!.onload?.();
        await tick(6);
        expect(runtimeStore.pendingPreview?.bitmap).toBeDefined();
        clearPendingPreview();

        // Stale resolve after clearPendingPreview revokes objectUrl
        let resolveBlob!: (b: Blob) => void;
        exportMock.mockImplementationOnce(() => new Promise<Blob>((r) => {resolveBlob = r;}));
        handleImagePreviewClick({isTrusted: true, button: 0, target: host, clientX: 10, clientY: 10} as unknown as MouseEvent);
        clearPendingPreview();
        resolveBlob(new Blob([new Uint8Array([1])]));
        await tick(4);

        // Stale loadImage resolve after clearPendingPreview revokes objectUrl
        lastImg = null;
        handleImagePreviewClick({isTrusted: true, button: 0, target: host, clientX: 10, clientY: 10} as unknown as MouseEvent);
        await vi.waitFor(() => expect(lastImg).not.toBeNull());
        lastImg!.onload?.();
        clearPendingPreview();
        await tick(6);
        expect(revokeSpy).toHaveBeenCalledWith('blob:preview-1');

        // Rejection after createObjectURL revokes objectUrl and clears pending preview
        lastImg = null;
        revokeSpy.mockClear();
        handleImagePreviewClick({isTrusted: true, button: 0, target: host, clientX: 10, clientY: 10} as unknown as MouseEvent);
        await vi.waitFor(() => expect(lastImg).not.toBeNull());
        lastImg!.onerror?.();
        await tick(6);
        expect(revokeSpy).toHaveBeenCalledWith('blob:preview-1');
        expect(runtimeStore.pendingPreview).toBeNull();

        // Rejection before createObjectURL clears pending preview without calling revokeObjectURL
        revokeSpy.mockClear();
        exportMock.mockRejectedValueOnce(new Error('export-fail'));
        handleImagePreviewClick({isTrusted: true, button: 0, target: host, clientX: 10, clientY: 10} as unknown as MouseEvent);
        await tick(6);
        expect(revokeSpy).not.toHaveBeenCalled();
        expect(runtimeStore.pendingPreview).toBeNull();

        // Stale rejection after clearPendingPreview does not call clearPendingPreview again
        let rejectBlob!: (err: Error) => void;
        exportMock.mockImplementationOnce(() => new Promise<Blob>((_r, rej) => {rejectBlob = rej;}));
        handleImagePreviewClick({isTrusted: true, button: 0, target: host, clientX: 10, clientY: 10} as unknown as MouseEvent);
        clearPendingPreview();
        rejectBlob(new Error('late-fail'));
        await tick(4);
        } finally {
            document.elementsFromPoint = prevEfp;
        }

        (globalThis as unknown as Record<string, unknown>).Image = OrigImg;
        Object.defineProperty(URL, 'createObjectURL', {value: origCreateUrl, configurable: true});
        Object.defineProperty(URL, 'revokeObjectURL', {value: origRevokeUrl, configurable: true});
        window.getSelection = origSel;
    });

    it('covers exportHybridCompositeBlob (canvasToPngBlob, SecurityError fallback, cross-origin bypass, abort, missing ctx) and non-SecurityError rethrow', async () => {
        const origCreate = document.createElement.bind(document);
        const origBitmap = (globalThis as unknown as Record<string, unknown>).createImageBitmap;
        const origImg = globalThis.Image;
        const prevBrowser = (globalThis as unknown as Record<string, unknown>).browser;
        (globalThis as unknown as Record<string, unknown>).browser = {runtime: {id: 'test-id', onMessage: {addListener: vi.fn(), removeListener: vi.fn()}}};

        let ctxMode: 'ok' | 'null' | 'security' | 'boom' = 'ok';
        let blobMode: 'ok' | 'null' | 'missing' = 'ok';
        const makeMockCanvas = () => {
            const c = origCreate('canvas') as HTMLCanvasElement;
            c.getContext = (() => {
                if (ctxMode === 'null') return null;
                return {
                    setTransform: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
                    drawImage: () => {
                        if (ctxMode === 'security') {
                            const err = new Error('tainted');
                            err.name = 'SecurityError';
                            throw err;
                        }
                        if (ctxMode === 'boom') throw new Error('draw-boom');
                    },
                    save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
                    measureText: (t: string) => ({width: t.length * 8}),
                    strokeText: vi.fn(), fillText: vi.fn(),
                    getImageData: () => ({data: new Uint8ClampedArray(32 * 32 * 4).fill(255)}),
                    fillStyle: '', strokeStyle: '', font: '', textBaseline: 'top', textAlign: 'left', lineWidth: 1, lineJoin: 'round',
                };
            }) as unknown as HTMLCanvasElement['getContext'];
            if (blobMode === 'missing') {
                (c as unknown as {toBlob?: unknown}).toBlob = undefined;
            } else {
                c.toBlob = ((cb: BlobCallback) => {
                    cb(blobMode === 'ok' ? new Blob([new Uint8Array([4, 2])], {type: 'image/png'}) : null);
                }) as HTMLCanvasElement['toBlob'];
            }
            return c;
        };

        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            if (tag === 'canvas') return makeMockCanvas();
            const el = origCreate(tag);
            if (tag === 'div' && typeof (el as HTMLElement).attachShadow !== 'function') {
                (el as unknown as Record<string, unknown>).attachShadow = () => origCreate('div');
            }
            return el;
        });
        (globalThis as unknown as Record<string, unknown>).createImageBitmap = vi.fn(async () => ({width: 10, height: 10, close: vi.fn()}));
        (globalThis as unknown as Record<string, unknown>).Image = class OkImg {
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            set src(_v: string) {queueMicrotask(() => this.onload?.());}
        };

        try {
            const img = makeImg(document, 'data:image/png;base64,AAAA', 200, 100);
            document.body.appendChild(img);
            const state = makeFakeState(img);
            mocks.encodeCanvas.mockResolvedValue('data:image/png;base64,AAAA');
            mocks.translate.mockResolvedValueOnce({image: '', lines: [], renderPlan: samplePlan()});
            await translateImage(state);
            const compositor = getHybridCompositor(state)!;

            // 1. Normal PNG Blob export
            const exported = await compositor.exportCompositeBlob();
            expect(exported).toBeInstanceOf(Blob);

            // 2. toBlob returning null
            blobMode = 'null';
            await expect(compositor.exportCompositeBlob()).rejects.toThrow('译图编码失败');

            // 3. missing toBlob
            blobMode = 'missing';
            await expect(compositor.exportCompositeBlob()).rejects.toThrow('浏览器不支持图片导出');
            blobMode = 'ok';

            // 4. missing 2D context
            ctxMode = 'null';
            await expect(compositor.exportCompositeBlob()).rejects.toThrow('浏览器不支持图片导出');

            // 5. non-SecurityError rethrown
            ctxMode = 'boom';
            await expect(compositor.exportCompositeBlob()).rejects.toThrow('draw-boom');

            // 6. SecurityError falls back to readAuthorizedImage (without caller signal -> creates internal AbortController)
            let calls = 0;
            ctxMode = 'ok';
            vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
                if (tag === 'canvas') {
                    calls += 1;
                    ctxMode = calls === 1 ? 'security' : 'ok';
                    return makeMockCanvas();
                }
                return origCreate(tag);
            });
            mocks.fetchInExt.mockResolvedValueOnce('data:image/png;base64,FALLBACK');
            Object.defineProperty(img, 'src', {value: 'https://cdn.fixture.com/tainted.png', configurable: true});
            Object.defineProperty(img, 'currentSrc', {value: 'https://cdn.fixture.com/tainted.png', configurable: true});
            // First try with crossOrigin anonymous so shouldBypassCanvasForCrossOrigin returns false -> hits SecurityError catch!
            img.setAttribute('crossorigin', 'anonymous');
            const fallbackBlob = await compositor.exportCompositeBlob();
            expect(fallbackBlob).toBeInstanceOf(Blob);
            expect(mocks.fetchInExt).toHaveBeenCalled();

            // 7. shouldBypassCanvasForCrossOrigin=true path (with AbortSignal aborted after fetch)
            img.removeAttribute('crossorigin');
            const ac = new AbortController();
            mocks.fetchInExt.mockImplementationOnce(async () => {
                ac.abort();
                return 'data:image/png;base64,CORS';
            });
            ctxMode = 'ok';
            await expect(compositor.exportCompositeBlob(ac.signal)).rejects.toThrow('图片翻译已取消');

            // 8. shouldBypassCanvasForCrossOrigin=true success with signal
            mocks.fetchInExt.mockResolvedValueOnce('data:image/png;base64,CORS2');
            expect(await compositor.exportCompositeBlob(new AbortController().signal)).toBeInstanceOf(Blob);

            // 9. Non-matching onAutoDestroy no-op + matching onAutoDestroy cleanup
            const another = makeFakeState(makeImg(document, 'https://example.test/other.png'));
            attachHybridCompositorToOverlay(another, compositor);
            restoreImageTranslation(state);
            expect(compositor.isDestroyed()).toBe(true);
            clearMangaCache();
        } finally {
            (globalThis as unknown as Record<string, unknown>).browser = prevBrowser;
            (globalThis as unknown as Record<string, unknown>).createImageBitmap = origBitmap;
            (globalThis as unknown as Record<string, unknown>).Image = origImg;
            vi.restoreAllMocks();
        }
    });

    it('Batch 2 回归：保护 pendingPreview 位图、释放 blob URL、合成线性变换矩阵并避免自遮挡与 warmMangaPage 死锁', async () => {
        const {isSurfaceReferenced, deleteCachedResult, releaseSurface, deleteCachedRenderPlan, saveCachedRenderPlan, saveLightResult} = await import('@/src/features/image-translation/content/runtimeCache');
        const {persistentRenderCache} = await import('@/src/features/image-translation/runtime/content/persistentRenderCache');
        const {customModelString} = await import('@/src/core/config/catalog');
        const origRevoke = URL.revokeObjectURL;
        const revokeSpy = vi.fn();
        Object.defineProperty(URL, 'revokeObjectURL', {value: revokeSpy, configurable: true});
        const origGetComputed = window.getComputedStyle;
        const origEfp = document.elementsFromPoint;
        const origRaf = window.requestAnimationFrame;
        try {
            // 1. isSurfaceReferenced protects pendingPreview.bitmap & imagePreview.bitmap; clearPendingPreview revokes unreferenced blob
            const bitmap = makeImg(document, 'blob:https://example.test/preview-owned');
            const srcImg = makeImg(document, 'https://example.test/preview-src.png');
            const state = makeFakeState(srcImg);
            state.translatedImage = bitmap;
            runtimeStore.activeStates.add(state);
            runtimeStore.resultCache.set(srcImg, {
                sourceIdentity: state.sourceIdentity,
                configurationIdentity: 'cfg',
                translatedImage: bitmap,
                imageUnchanged: false,
                lines: [],
                pixels: 100,
                manga: false,
                invalidate: () => {},
            });
            runtimeStore.pendingPreview = {
                sourceImage: srcImg,
                resource: {url: srcImg.src, width: 100, height: 100},
                bitmap,
                lines: [],
                existingViewers: new Set(),
                revision: runtimeStore.configurationRevision,
                controller: new AbortController(),
                openingAnimations: new WeakSet(),
                loadedImages: new WeakSet(),
                timer: 0,
            };
            expect(isSurfaceReferenced(null)).toBe(false);
            expect(isSurfaceReferenced(bitmap)).toBe(true);
            runtimeStore.activeStates.delete(state);
            deleteCachedResult(srcImg);
            releaseSurface(state);
            expect(revokeSpy).not.toHaveBeenCalled();
            expect(bitmap.getAttribute('src')).toBe('blob:https://example.test/preview-owned');
            clearPendingPreview();
            expect(revokeSpy).toHaveBeenCalledWith('blob:https://example.test/preview-owned');

            // 2. deleteCachedRenderPlan evicts L3 and tolerates rejecting delete; customModel only applies when selected model is customModelString
            const delSpy = vi.spyOn(persistentRenderCache, 'delete').mockRejectedValueOnce(new Error('idb del fail'));
            saveCachedRenderPlan('https://example.test/l3-evict.png', 'cfg-a', {
                renderPlan: {width: 10, height: 10, isOpaquePage: true, mode: 'vector-overlay', vectorErases: [], highlightErases: [], texturePatches: [], textBlocks: []},
                lines: [],
                imageUnchanged: false,
            });
            expect(() => deleteCachedRenderPlan('https://example.test/l3-evict.png')).not.toThrow();
            expect(delSpy).toHaveBeenCalledOnce();
            rawConfig.service = 'openai';
            rawConfig.model = {openai: customModelString};
            rawConfig.customModel = {openai: 'my-custom'};
            deleteCachedRenderPlan('https://example.test/l3-evict.png', 'cfg-a');
            expect(delSpy).toHaveBeenCalledTimes(2);
            delSpy.mockRestore();

            // 3. composeLinearTransformMatrix zeros translation, composes ancestor matrix, preserves non-matrix transform
            const parent = document.createElement('div');
            const img = makeImg(document, 'https://example.test/xform.png');
            Object.defineProperty(img, 'offsetWidth', {value: 200, configurable: true});
            Object.defineProperty(img, 'offsetHeight', {value: 100, configurable: true});
            img.getBoundingClientRect = () => makeRect(10, 20, 200, 100);
            parent.appendChild(img);
            document.body.appendChild(parent);
            const xState = makeFakeState(img);
            xState.phase = 'translated';
            const syncPresentation = vi.fn();
            const host = document.createElement('div');
            const compositor = {
                host,
                setVisible: vi.fn(),
                syncPresentation,
                destroy: vi.fn(),
                isDestroyed: () => false,
                isVisible: () => true,
                showOriginal: vi.fn(),
                setRenderPlan: vi.fn(),
                update: vi.fn(),
                exportCompositeBlob: vi.fn(),
            } as unknown as HybridCompositorHandle;
            attachHybridCompositorToOverlay(xState, compositor);

            const makeStyle = (overrides: Record<string, string>) => {
                const base = origGetComputed.call(window, img);
                return {
                    ...base,
                    display: 'block',
                    visibility: 'visible',
                    opacity: '1',
                    transform: 'none',
                    translate: 'none',
                    rotate: 'none',
                    scale: 'none',
                    perspective: 'none',
                    zoom: '1',
                    overflowX: 'visible',
                    overflowY: 'visible',
                    getPropertyValue: (prop: string) => overrides[prop] ?? '',
                    ...overrides,
                } as unknown as CSSStyleDeclaration;
            };
            // Pure translation must NOT enable transform stage
            runtimeStore.mounted = true;
            document.elementsFromPoint = () => [img];
            window.getComputedStyle = ((el: Element) => el === img
                ? makeStyle({transform: 'matrix(1, 0, 0, 1, -100, -50)', translate: '40px 10px'})
                : makeStyle({})) as typeof getComputedStyle;
            updateOverlayPosition(xState);
            expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({stageWidth: 0, translate: '', transform: ''}));

            // Rotated image + translated ancestor matrix -> zeroed translation in composed matrix
            window.getComputedStyle = ((el: Element) => {
                if (el === img) return makeStyle({transform: 'matrix(0, 1, -1, 0, 50, 60)', translate: '20px 30px'});
                if (el === parent) return makeStyle({transform: 'matrix(2, 0, 0, 2, 100, 200)'});
                return makeStyle({});
            }) as typeof getComputedStyle;
            updateOverlayPosition(xState);
            expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({
                stageWidth: 200,
                transform: 'matrix(0, 2, -2, 0, 0, 0)',
                translate: '',
            }));

            // Non-matrix transform falls back cleanly (both on surface and on ancestor)
            window.getComputedStyle = ((el: Element) => el === img
                ? makeStyle({transform: 'rotate(15deg)'})
                : makeStyle({})) as typeof getComputedStyle;
            updateOverlayPosition(xState);
            expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({
                stageWidth: 200,
                transform: 'rotate(15deg)',
                translate: '',
            }));
            window.getComputedStyle = ((el: Element) => el === parent
                ? makeStyle({transform: 'skew(10deg)'})
                : makeStyle({})) as typeof getComputedStyle;
            updateOverlayPosition(xState);
            expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({
                stageWidth: 200,
                transform: 'skew(10deg)',
                translate: '',
            }));

            // Individual rotate property without transform matrix
            window.getComputedStyle = ((el: Element) => el === img
                ? makeStyle({transform: 'none', rotate: '12deg'})
                : makeStyle({})) as typeof getComputedStyle;
            updateOverlayPosition(xState);
            expect(syncPresentation).toHaveBeenLastCalledWith(expect.objectContaining({
                stageWidth: 200,
                transform: '',
                rotate: '12deg',
                translate: '',
            }));

            // 4. updateImagePreview exempts owned hybrid compositor hosts (and falls through to ignorePreviewLayer for non-owned elements)
            const viewer = document.createElement('div');
            viewer.setAttribute('role', 'dialog');
            viewer.style.position = 'fixed';
            viewer.getBoundingClientRect = () => makeRect(0, 0, 800, 600);
            const previewImg = makeImg(document, img.src);
            Object.defineProperty(previewImg, 'naturalWidth', {value: 200, configurable: true});
            Object.defineProperty(previewImg, 'naturalHeight', {value: 100, configurable: true});
            Object.defineProperty(previewImg, 'complete', {value: true, configurable: true});
            previewImg.getBoundingClientRect = () => makeRect(0, 0, 300, 200);
            const emptyLayer = document.createElement('div');
            emptyLayer.style.position = 'absolute';
            emptyLayer.style.backgroundColor = 'rgba(0, 0, 0, 0)';
            viewer.appendChild(emptyLayer);
            viewer.appendChild(previewImg);
            document.body.appendChild(viewer);
            runtimeStore.activeStates.add(xState);
            runtimeStore.pendingPreview = {
                sourceImage: srcImg,
                resource: {url: img.src, width: 200, height: 100},
                bitmap: makeImg(document, 'data:image/png;base64,ok'),
                lines: [],
                existingViewers: new Set(),
                viewer,
                revision: runtimeStore.configurationRevision,
                controller: new AbortController(),
                openingAnimations: new WeakSet(),
                loadedImages: new WeakSet([previewImg]),
                timer: 0,
            };
            window.getComputedStyle = origGetComputed;
            document.elementsFromPoint = () => [host, emptyLayer, previewImg, viewer];
            runtimeStore.mounted = true;
            window.requestAnimationFrame = ((cb: FrameRequestCallback) => {cb(0); return 1;}) as typeof requestAnimationFrame;
            updateImagePreview();
            expect(runtimeStore.imagePreview?.state.image).toBe(previewImg);

            // 5. warmMangaPage early exit resets loading phase instead of deadlocking (and falls through when cache is disabled mid-warm)
            const mangaImg = makeImg(document, 'https://example.test/manga-deadlock.png');
            document.body.appendChild(mangaImg);
            const mState = makeFakeState(mangaImg);
            mState.manga = true;
            runtimeStore.states.set(mangaImg, mState);
            runtimeStore.activeStates.add(mState);
            saveLightResult(mState, {width: 100, height: 100, patches: [], lines: []}, configurationIdentity(true));
            const hiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden');
            Object.defineProperty(document, 'hidden', {value: true, configurable: true});
            try {
                await translateImage(mState);
                expect(mState.phase).toBe('idle');
            } finally {
                if (hiddenDesc) Object.defineProperty(document, 'hidden', hiddenDesc);
                else delete (document as unknown as Record<string, unknown>).hidden;
            }
            const mangaImg2 = makeImg(document, 'https://example.test/manga-fallthrough.png');
            document.body.appendChild(mangaImg2);
            const mState2 = makeFakeState(mangaImg2);
            mState2.manga = true;
            runtimeStore.states.set(mangaImg2, mState2);
            runtimeStore.activeStates.add(mState2);
            saveLightResult(mState2, {width: 100, height: 100, patches: [], lines: []}, configurationIdentity(true));
            mocks.translate.mockRejectedValueOnce(new Error('fallthrough-ok'));
            Object.defineProperty(document, 'hidden', {value: true, configurable: true});
            try {
                const warmPromise = translateImage(mState2);
                rawConfig.useCache = false;
                await warmPromise;
                expect(mState2.phase).toBe('error');
            } finally {
                rawConfig.useCache = true;
                if (hiddenDesc) Object.defineProperty(document, 'hidden', hiddenDesc);
                else delete (document as unknown as Record<string, unknown>).hidden;
            }
            mangaImg2.remove();
            runtimeStore.states.delete(mangaImg2);
            parent.remove();
            viewer.remove();
            mangaImg.remove();
            runtimeStore.states.delete(mangaImg);
            runtimeStore.activeStates.clear();
            runtimeStore.imagePreview = null;
        } finally {
            Object.defineProperty(URL, 'revokeObjectURL', {value: origRevoke, configurable: true});
            window.getComputedStyle = origGetComputed;
            document.elementsFromPoint = origEfp;
            window.requestAnimationFrame = origRaf;
            vi.restoreAllMocks();
        }
    });

    it('routes non-local image translation failures through resolveImageErrorPresentation and silently handles no-text', async () => {
        const {document} = setupDom('<html><body></body></html>');
        const prevBrowser = (globalThis as unknown as Record<string, unknown>).browser;
        (globalThis as unknown as Record<string, unknown>).browser = {
            runtime: {id: 'test-id', onMessage: {addListener: vi.fn(), removeListener: vi.fn()}},
        };
        try {
            const img = makeImg(document, 'https://cdn.fixture.com/remote-auth.png', 240, 180);
            document.body.appendChild(img);
            const state = makeFakeState(img);
            state.phase = 'idle';
            runtimeStore.states.set(img, state);
            runtimeStore.activeStates.add(state);
            const origUseCache = rawConfig.useCache;
            rawConfig.useCache = false;
            try {
                mocks.translate.mockReset();
                mocks.translate.mockRejectedValueOnce(new Error('HTTP 401 Unauthorized from vendor'));
                await translateImage(state);
                expect(state.phase).toBe('error');
                expect(state.errorPrimaryAction).toBe('service');
                expect(state.errorShowServiceSettings).toBe(true);
                expect(state.errorDetails).toContain('HTTP 401 Unauthorized from vendor');
                expect(state.controls.status.textContent).toBe('服务凭据或权限有问题');
                expect(state.controls.feedback.querySelector<HTMLButtonElement>('.fr-image-service-settings')!.dataset.primary).toBe('true');

                state.phase = 'idle';
                const prevNav = globalThis.navigator;
                vi.stubGlobal('navigator', undefined);
                mocks.translate.mockRejectedValueOnce(new Error('服务临时不可用'));
                await translateImage(state);
                vi.stubGlobal('navigator', prevNav);
                expect(state.phase).toBe('error');
                expect(state.errorPrimaryAction).toBe('retry');
                expect(state.errorShowServiceSettings).toBe(true);
                expect(state.errorDetails).toBe('请稍后重试，或在服务设置中选择其他服务。\n服务临时不可用');
                expect(state.controls.status.textContent).toBe('服务暂时无法完成翻译');
                expect(state.controls.button.dataset.primary).toBe('true');

                state.phase = 'idle';
                mocks.translate.mockRejectedValueOnce(new Error('图片加载超时'));
                await translateImage(state);
                expect(state.phase).toBe('error');
                expect(state.errorPrimaryAction).toBe('retry');
                expect(state.errorShowServiceSettings).toBe(false);
                expect(state.errorDetails).toBeUndefined();
                expect(state.controls.feedback.querySelector<HTMLButtonElement>('.fr-image-service-settings')!.hidden).toBe(true);
                expect(state.controls.feedback.querySelector<HTMLDetailsElement>('.fr-image-error-details')!.hidden).toBe(true);

                state.phase = 'idle';
                mocks.translate.mockRejectedValueOnce(new Error('没有识别到图片文字'));
                await translateImage(state);
                expect(state.phase).toBe('translated');
                expect(state.imageUnchanged).toBe(true);
                expect(state.lines).toEqual([]);
                expect(state.errorDetails).toBeUndefined();
                expect(state.controls.feedback.hidden).toBe(true);

                state.phase = 'idle';
                state.manga = true;
                mocks.translate.mockRejectedValueOnce(new Error('没有识别到图片文字'));
                await translateImage(state);
                expect(state.phase).toBe('translated');
                expect(state.lines).toEqual([]);
                expect(state.controls.feedback.hidden).toBe(true);
            } finally {
                rawConfig.useCache = origUseCache;
            }

            img.remove();
            runtimeStore.states.delete(img);
            runtimeStore.activeStates.delete(state);
        } finally {
            (globalThis as unknown as Record<string, unknown>).browser = prevBrowser;
            vi.restoreAllMocks();
        }
    });

    it('clips hover corner zone to ancestor overflow container bounds', () => {
        const {document} = setupDom('<html><body><div id="clip"><img id="clipped" width="400" height="400"></div></body></html>');
        const domWindow = globalThis.window;
        const origGetComputed = domWindow.getComputedStyle;
        try {
            const clip = document.getElementById('clip') as HTMLElement;
            const img = document.getElementById('clipped') as HTMLImageElement;
            img.src = 'https://example.test/clipped.png';
            Object.defineProperty(img, 'complete', {value: true, configurable: true});
            Object.defineProperty(img, 'naturalWidth', {value: 400, configurable: true});
            Object.defineProperty(img, 'naturalHeight', {value: 400, configurable: true});
            Object.defineProperty(clip, 'offsetWidth', {value: 200, configurable: true});
            Object.defineProperty(clip, 'offsetHeight', {value: 200, configurable: true});
            Object.defineProperty(clip, 'clientWidth', {value: 200, configurable: true});
            Object.defineProperty(clip, 'clientHeight', {value: 200, configurable: true});
            Object.defineProperty(clip, 'clientLeft', {value: 0, configurable: true});
            Object.defineProperty(clip, 'clientTop', {value: 0, configurable: true});
            clip.getBoundingClientRect = () => makeRect(100, 100, 200, 200);
            img.getBoundingClientRect = () => makeRect(100, 100, 400, 400);
            domWindow.getComputedStyle = ((el: Element) => ({
                display: 'block',
                visibility: 'visible',
                opacity: '1',
                overflowX: el === clip ? 'hidden' : 'visible',
                overflowY: el === clip ? 'hidden' : 'visible',
                transform: 'none',
            }) as CSSStyleDeclaration) as typeof getComputedStyle;
            document.elementsFromPoint = () => [img];
            rawConfig.on = true;
            rawConfig.disableImageTranslator = false;
            rawConfig.imageTranslationHoverEnabled = true;
            runtimeStore.pointerImage = null;
            // Visible bottom-left corner of the clipped container is (100, 300), not the unclipped image bottom (500).
            handlePointerOver({
                isTrusted: true,
                pointerType: 'mouse',
                clientX: 110,
                clientY: 285,
                target: img,
            } as unknown as Parameters<typeof handlePointerOver>[0]);
            expect(runtimeStore.pointerImage).toBe(img);
            runtimeStore.pointerImage = null;
            clearPendingPreview();
        } finally {
            domWindow.getComputedStyle = origGetComputed;
            vi.restoreAllMocks();
        }
    });

    it('covers frame-scoped configurationIdentity, shared blob reference protection, fast-path local host drift, hybrid-to-manga handoff, hybrid manga hover, and runtime.ts edge paths', async () => {
        // 1. withConfigurationIdentityFrame nested call + caching
        const nested = withConfigurationIdentityFrame(() => {
            const first = configurationIdentity(true);
            const second = withConfigurationIdentityFrame(() => configurationIdentity(true));
            const single = configurationIdentity(false);
            expect(second).toBe(first);
            return {first, single};
        });
        expect(nested.first).not.toBe(nested.single);

        // 2. isSurfaceReferenced protects distinct HTMLImageElements sharing the same blob: URL
        const imgHost = makeImg(document, 'https://example.test/blob-owner.png');
        document.body.appendChild(imgHost);
        const ownerState = makeFakeState(imgHost);
        const blobUrl = 'blob:https://example.test/shared-surface';
        const imgA = makeImg(document, blobUrl);
        const imgB = makeImg(document, blobUrl);
        const otherImg = makeImg(document, 'blob:https://example.test/other');
        ownerState.translatedImage = imgA;
        expect(isSurfaceReferenced(imgB)).toBe(true);
        expect(isSurfaceReferenced(otherImg)).toBe(false);
        ownerState.translatedImage = null;
        runtimeStore.hooks.removeState(ownerState);
        imgHost.remove();

        // 3. runtimeOverlay existing && !transformed fast path detaches when surface rect drifts
        const wrap = document.getElementById('wrap') as HTMLDivElement;
        wrap.style.position = 'relative';
        Object.defineProperty(wrap, 'offsetWidth', {value: 400, configurable: true});
        Object.defineProperty(wrap, 'offsetHeight', {value: 300, configurable: true});
        const driftImg = makeImg(document, 'https://example.test/drift.png', 300, 200);
        wrap.appendChild(driftImg);
        Object.defineProperty(driftImg, 'offsetParent', {value: wrap, configurable: true});
        const driftState = makeFakeState(driftImg);
        const driftBitmap = makeImg(document, VALID_PNG, 300, 200);
        driftState.phase = 'translated';
        driftState.translatedImage = driftBitmap;
        document.elementFromPoint = () => driftImg;
        document.elementsFromPoint = () => [driftImg];
        const origCreateEl = document.createElement.bind(document);
        let hostEl: HTMLElement | null = null;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreateEl(tag);
            if (tag === 'div') {
                hostEl = el;
                Object.defineProperty(el, 'offsetParent', {value: wrap, configurable: true});
                el.getBoundingClientRect = () => makeRect(10, 20, 300, 200);
            }
            return el;
        });
        updateOverlayPosition(driftState);
        expect(driftState.localBitmapHost).toBe(hostEl);
        // Simulate surface shifting right between initial rect read and post-host verification (and empty zIndex fallback)
        const origGetCS = globalThis.getComputedStyle;
        globalThis.getComputedStyle = ((el: Element, pseudo?: string | null) => {
            const base = origGetCS(el, pseudo);
            return el === driftImg ? {...base, zIndex: ''} as unknown as CSSStyleDeclaration : base;
        }) as typeof getComputedStyle;
        let rectCalls = 0;
        driftImg.getBoundingClientRect = () => {
            rectCalls += 1;
            return rectCalls === 1 ? makeRect(10, 20, 300, 200) : makeRect(99, 20, 300, 200);
        };
        updateOverlayPosition(driftState);
        globalThis.getComputedStyle = origGetCS;
        expect(driftState.localBitmapHost).toBeNull();
        vi.restoreAllMocks();
        runtimeStore.hooks.removeState(driftState);
        driftImg.remove();

        // 4. Hybrid-composited single image -> translateMangaImage restores & destroys old hybrid compositor
        const hybridImg = makeImg(document, 'https://example.test/hybrid-to-manga.png', 300, 200);
        document.body.appendChild(hybridImg);
        const hybridState = makeFakeState(hybridImg);
        const fakeCompositor: HybridCompositorHandle = {
            host: document.createElement('div') as HTMLDivElement,
            canvas: document.createElement('canvas') as HTMLCanvasElement,
            updatePlan: vi.fn(async () => undefined),
            setVisible: vi.fn(),
            showOriginal: vi.fn(),
            isVisible: () => true,
            syncLayout: vi.fn(),
            syncPresentation: vi.fn(),
            exportCompositeBlob: vi.fn(async () => new Blob(['png'], {type: 'image/png'})),
            getStats: () => ({dpr: 1, canvasWidth: 300, canvasHeight: 200, decodedPatchCount: 0, drawCount: 1, visible: true}),
            destroy: vi.fn(),
            isDestroyed: () => false,
        };
        hybridState.phase = 'translated';
        setHybridCompositor(hybridState, fakeCompositor);
        attachHybridCompositorToOverlay(hybridState, fakeCompositor);
        mocks.translate.mockResolvedValueOnce({image: '', lines: []});
        mocks.encodeCanvas.mockResolvedValueOnce(VALID_PNG);
        const origGetCtx = document.createElement.bind(document);
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origGetCtx(tag);
            if (tag === 'canvas') {
                (el as HTMLCanvasElement).getContext = (() => ({drawImage: vi.fn()})) as unknown as HTMLCanvasElement['getContext'];
            }
            return el;
        });
        await translateMangaImage(hybridImg);
        expect(fakeCompositor.destroy).toHaveBeenCalled();
        vi.restoreAllMocks();

        // 5. Hybrid-composited manga page hover when ordinary translator is disabled + leaf pointermove skip + out-of-rect corner zone
        const mangaHybrid = makeFakeState(hybridImg, {manga: true, phase: 'translated', translatedImage: null});
        const aliveComp: HybridCompositorHandle = {
            ...fakeCompositor,
            destroy: vi.fn(),
            showOriginal: vi.fn(),
            setVisible: vi.fn(),
            isDestroyed: () => false,
        };
        setHybridCompositor(mangaHybrid, aliveComp);
        attachHybridCompositorToOverlay(mangaHybrid, aliveComp);
        rawConfig.disableImageTranslator = true;
        runtimeStore.pointerImage = null;
        handlePointerOver({
            isTrusted: true, pointerType: 'mouse', clientX: 20, clientY: 210, target: hybridImg,
        } as unknown as Parameters<typeof handlePointerOver>[0]);
        expect(runtimeStore.pointerImage).toBe(hybridImg);
        // Out-of-rect coordinates fast-reject without touching ancestors
        handlePointerOver({
            isTrusted: true, pointerType: 'mouse', clientX: 900, clientY: 900, target: hybridImg,
        } as unknown as Parameters<typeof handlePointerOver>[0]);
        expect(runtimeStore.pointerImage).toBeNull();
        rawConfig.disableImageTranslator = false;
        runtimeStore.hooks.removeState(mangaHybrid);

        // Leaf tag fast-path skip in handlePointerMove when idle AND in imageAtPointer via handlePointerOver
        Array.from(runtimeStore.activeStates).forEach((s) => runtimeStore.hooks.removeState(s));
        const pLeaf = document.createElement('p');
        document.body.appendChild(pLeaf);
        const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
        handlePointerMove({
            isTrusted: true, pointerType: 'mouse', clientX: 5, clientY: 5, target: pLeaf,
        } as unknown as PointerEvent);
        expect(rafSpy).not.toHaveBeenCalled();
        handlePointerOver({
            isTrusted: true, pointerType: 'mouse', clientX: 5, clientY: 5, target: pLeaf,
        } as unknown as Parameters<typeof handlePointerOver>[0]);
        expect(runtimeStore.pointerImage).toBeNull();
        pLeaf.remove();
        rafSpy.mockRestore();

        // 6. runtime.ts: isImageTranslatorMounted, export/copy canvas/img/error branches, controls listeners, manga reading bridge
        expect(isImageTranslatorMounted()).toBe(true);
        const rtImg = makeImg(document, 'https://example.test/export-pic.png?q=1#h', 300, 200);
        document.body.appendChild(rtImg);
        const rtState = makeFakeState(rtImg);
        const dispatchTrusted = (el: Element, type: string, extra: Record<string, unknown> = {}) => {
            const ev = new window.Event(type, {bubbles: true});
            Object.defineProperty(ev, 'isTrusted', {value: true});
            Object.assign(ev, extra);
            el.dispatchEvent(ev);
        };

        // pointerenter / pointerleave / focusin / focusout on controls.element
        vi.spyOn(rtState.controls.element, 'matches').mockReturnValue(true);
        vi.spyOn(rtState.controls.button, 'matches').mockReturnValue(true);
        vi.spyOn(document.body, 'matches').mockReturnValue(false);
        dispatchTrusted(rtState.controls.element, 'pointerenter');
        expect(rtState.hovered).toBe(true);
        runtimeStore.pointerImage = rtImg;
        rtState.controls.element.hidden = true;
        dispatchTrusted(rtState.controls.element, 'pointerleave', {relatedTarget: document.body});
        expect(rtState.hovered).toBe(true);
        rtState.controls.element.hidden = false;
        dispatchTrusted(rtState.controls.element, 'pointerleave', {relatedTarget: document.body});
        expect(rtState.hovered).toBe(false);
        dispatchTrusted(rtState.controls.element, 'focusin');
        expect(rtState.hovered).toBe(true);
        dispatchTrusted(rtState.controls.element, 'focusout', {relatedTarget: rtState.controls.button});
        expect(rtState.hovered).toBe(true);
        dispatchTrusted(rtState.controls.element, 'focusout', {relatedTarget: document.body});
        expect(rtState.hovered).toBe(false);

        // Export canvas (no toBlob, null blob, valid blob + empty filename base) & img (fetch !ok, fetch ok) & copy (no blob)
        const fakeCanvas = document.createElement('canvas') as HTMLCanvasElement;
        rtState.translatedImage = fakeCanvas;
        setButtonState(rtState, 'translated', '已翻译');
        const exportBtn = rtState.controls.element.querySelector<HTMLButtonElement>('.fr-image-export')!;
        const copyBtn = rtState.controls.element.querySelector<HTMLButtonElement>('.fr-image-copy')!;
        const origFetch = globalThis.fetch;
        const origCreateObjectUrl = URL.createObjectURL;
        const origRevokeObjectUrl = URL.revokeObjectURL;
        const origClipboardItem = (globalThis as Record<string, unknown>).ClipboardItem;
        const origNavigator = globalThis.navigator;
        try {
            URL.createObjectURL = vi.fn(() => 'blob:https://example.test/exported');
            URL.revokeObjectURL = vi.fn();
            // Phase idle -> early returns (keep buttons attached while simulating stale phase)
            rtState.phase = 'idle';
            dispatchTrusted(exportBtn, 'click');
            dispatchTrusted(copyBtn, 'click');
            // Phase translated with no surface -> exportTranslatedImageBlob returns null
            rtState.phase = 'translated';
            rtState.translatedImage = null;
            dispatchTrusted(exportBtn, 'click');
            dispatchTrusted(copyBtn, 'click');
            // Canvas without toBlob
            (fakeCanvas as unknown as {toBlob?: unknown}).toBlob = undefined;
            rtState.translatedImage = fakeCanvas;
            dispatchTrusted(exportBtn, 'click');
            await tick(6);
            // Canvas with toBlob returning null
            fakeCanvas.toBlob = ((cb: BlobCallback) => cb(null)) as HTMLCanvasElement['toBlob'];
            dispatchTrusted(exportBtn, 'click');
            await tick(6);
            // Canvas with toBlob returning valid Blob + empty src (fallback filename)
            fakeCanvas.toBlob = ((cb: BlobCallback) => cb(new Blob(['png'], {type: 'image/png'}))) as HTMLCanvasElement['toBlob'];
            Object.defineProperty(rtImg, 'currentSrc', {value: '', configurable: true});
            Object.defineProperty(rtImg, 'src', {value: '', configurable: true});
            rtState.sourceIdentity = sourceIdentity(rtImg);
            vi.useFakeTimers();
            dispatchTrusted(exportBtn, 'click');
            await tick(6);
            vi.advanceTimersByTime(1100);
            vi.useRealTimers();
            expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:https://example.test/exported');
            // Fetch !ok for HTMLImageElement surface
            const imgSurf = makeImg(document, VALID_PNG);
            rtState.translatedImage = imgSurf;
            (globalThis as Record<string, unknown>).fetch = vi.fn(async () => ({ok: false, blob: async () => new Blob()}));
            dispatchTrusted(exportBtn, 'click');
            await tick(6);
            // Fetch ok + named URL + copy success & rejection while state removed
            Object.defineProperty(rtImg, 'currentSrc', {value: 'https://example.test/hero-photo.jpg?size=large', configurable: true});
            rtState.sourceIdentity = sourceIdentity(rtImg);
            (globalThis as Record<string, unknown>).fetch = vi.fn(async () => ({ok: true, blob: async () => new Blob(['ok'], {type: 'image/png'})}));
            (globalThis as Record<string, unknown>).ClipboardItem = class {constructor(public items: Record<string, Blob>) {}};
            const write = vi.fn(async () => undefined);
            vi.stubGlobal('navigator', {clipboard: {write}});
            dispatchTrusted(exportBtn, 'click');
            dispatchTrusted(copyBtn, 'click');
            await tick(6);
            expect(write).toHaveBeenCalled();
            // Rejecting copy when state already removed does not throw
            write.mockRejectedValueOnce(new Error('denied'));
            dispatchTrusted(copyBtn, 'click');
            runtimeStore.hooks.removeState(rtState);
            await tick(6);
            // Rejecting export when state already removed does not throw
            const rtState2 = makeFakeState(rtImg);
            rtState2.translatedImage = imgSurf;
            setButtonState(rtState2, 'translated', '已翻译');
            (globalThis as Record<string, unknown>).fetch = vi.fn(async () => ({ok: false, blob: async () => new Blob()}));
            const exp2 = rtState2.controls.element.querySelector<HTMLButtonElement>('.fr-image-export')!;
            dispatchTrusted(exp2, 'click');
            runtimeStore.hooks.removeState(rtState2);
            await tick(6);
        } finally {
            globalThis.fetch = origFetch;
            URL.createObjectURL = origCreateObjectUrl;
            URL.revokeObjectURL = origRevokeObjectUrl;
            if (origClipboardItem === undefined) delete (globalThis as Record<string, unknown>).ClipboardItem;
            else (globalThis as Record<string, unknown>).ClipboardItem = origClipboardItem;
            vi.stubGlobal('navigator', origNavigator);
        }

        // onAction / onPeekOriginal / onRetranslate / onDismiss / onInspect / onSettings / onPrepare edge guards
        const guardImg = makeImg(document, 'https://example.test/guard.png', 300, 200);
        document.body.appendChild(guardImg);
        const guardState = makeFakeState(guardImg);
        // Trigger manga hybrid toggle with translationFailed line
        guardState.manga = true;
        guardState.lines = [{text: 'Fail', sourceText: 'Fail', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff', translationFailed: true}];
        setHybridCompositor(guardState, aliveComp);
        setButtonState(guardState, 'translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译');
        const retranslateBtn = guardState.controls.element.querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
        dispatchTrusted(guardState.controls.button, 'click');
        expect(guardState.mangaOriginalShown).toBe(true);
        // Manga retranslate while disabled returns early; ordinary retranslate while disabled returns early
        rawConfig.imageTranslationMangaEnabled = false;
        dispatchTrusted(retranslateBtn, 'click');
        rawConfig.imageTranslationMangaEnabled = true;
        guardState.manga = false;
        rawConfig.disableImageTranslator = true;
        dispatchTrusted(retranslateBtn, 'click');
        rawConfig.disableImageTranslator = false;
        // onAction when state missing / disallowed
        rawConfig.on = false;
        dispatchTrusted(guardState.controls.button, 'click');
        rawConfig.on = true;
        runtimeStore.hooks.removeState(guardState);
        // Click buttons after removeState -> state missing guards
        dispatchTrusted(guardState.controls.button, 'click');
        dispatchTrusted(retranslateBtn, 'click');

        // Manga reading bridge edge paths: non-image controllers null, image states (loading/error/unavailable/overBudget/empty/ready/aborted/clipping)
        const readingReg = registerMangaReadingOverlayHost(document.createElement('div'));
        const openerReg = registerMangaReadingOpener(() => true);
        const savedCanvas = runtimeStore.mangaCanvas;
        const savedBg = runtimeStore.mangaBackground;
        const savedSeg = runtimeStore.mangaSegments;
        const savedReader = runtimeStore.mangaReader;
        try {
            // Exercise getters when mangaReader is null
            runtimeStore.mangaReader = null;
            expect(toggleMangaTranslation()).toBe(false);
            expect(retryFailedMangaTranslation()).toBe(0);
            expect(getMangaReadingCandidates()).toEqual({status: 'unavailable'});
            const aborted = new AbortController();
            aborted.abort();
            expect(await readMangaReadingCandidate({}, aborted.signal)).toEqual({status: 'cancelled'});
            expect(await readMangaReadingCandidate({}, new AbortController().signal)).toEqual({status: 'unavailable'});
            expect(observeMangaReadingCandidate({}, () => undefined)).toBeUndefined();
        } finally {
            runtimeStore.mangaCanvas = savedCanvas;
            runtimeStore.mangaBackground = savedBg;
            runtimeStore.mangaSegments = savedSeg;
            runtimeStore.mangaReader = savedReader;
            openerReg();
            readingReg();
        }

        // Unmount check for isImageTranslatorMounted
        unmountImageTranslator();
        expect(isImageTranslatorMounted()).toBe(false);
        mountImageTranslator();
        hybridImg.remove();
        rtImg.remove();
        guardImg.remove();
    });

    it('covers remaining runtime.ts lifecycle, export/copy/peek, showImageButton, manga reading bridge, and config watch branches', async () => {
        const dispatchTrusted = (el: EventTarget, type: string, extra: Record<string, unknown> = {}) => {
            const ev = new window.Event(type, {bubbles: true});
            Object.defineProperty(ev, 'isTrusted', {value: true});
            Object.assign(ev, extra);
            el.dispatchEvent(ev);
        };

        // 1. removeState with null imageLoadHandler
        const noHandlerImg = makeImg(document, 'https://example.test/no-handler.png', 300, 200);
        document.body.appendChild(noHandlerImg);
        const noHandlerState = makeFakeState(noHandlerImg);
        noHandlerState.imageLoadHandler = null;
        runtimeStore.hooks.removeState(noHandlerState);
        noHandlerImg.remove();

        // 2. syncImageSource preview variant match when state.resultIdentity is null
        const origDocLocation = Object.getOwnPropertyDescriptor(document, 'location');
        Object.defineProperty(document, 'location', {value: new URL('https://x.com/home'), configurable: true});
        const previewImg = makeImg(document, 'https://pbs.twimg.com/media/abc?format=jpg&name=small', 300, 200);
        document.body.appendChild(previewImg);
        const previewState = makeFakeState(previewImg);
        const previewBitmap = makeImg(document, VALID_PNG, 300, 200);
        previewState.phase = 'translated';
        previewState.translatedImage = previewBitmap;
        previewState.resultIdentity = null;
        runtimeStore.imagePreview = {
            viewer: document.body,
            state: previewState,
            resource: {url: 'https://pbs.twimg.com/media/abc?format=jpg&name=small', width: 300, height: 200},
            bitmap: previewBitmap,
            revision: runtimeStore.configurationRevision,
            declaredSrc: 'https://pbs.twimg.com/media/abc?format=jpg&name=small',
            variantLoading: false,
        };
        previewImg.src = 'https://pbs.twimg.com/media/abc?format=jpg&name=large';
        Object.defineProperty(previewImg, 'currentSrc', {value: 'https://pbs.twimg.com/media/abc?format=jpg&name=large', configurable: true});
        runtimeStore.hooks.syncImageSource(previewState);
        expect(previewState.phase).toBe('translated');
        runtimeStore.imagePreview = null;
        runtimeStore.hooks.removeState(previewState);
        previewImg.remove();
        if (origDocLocation) Object.defineProperty(document, 'location', origDocLocation);
        else delete (document as unknown as {location?: unknown}).location;

        // 3. exportTranslatedImageBlob compositor path, document.body fallback, copy resolve after removeState
        const expImg = makeImg(document, 'https://example.test/comp-export.png', 300, 200);
        document.body.appendChild(expImg);
        const expState = makeFakeState(expImg);
        const compHandle: HybridCompositorHandle = {
            host: document.createElement('div') as HTMLDivElement,
            canvas: document.createElement('canvas') as HTMLCanvasElement,
            updatePlan: vi.fn(async () => undefined),
            setVisible: vi.fn(),
            showOriginal: vi.fn(),
            isVisible: () => true,
            syncLayout: vi.fn(),
            syncPresentation: vi.fn(),
            exportCompositeBlob: vi.fn(async () => new Blob(['png'], {type: 'image/png'})),
            getStats: () => ({dpr: 1, canvasWidth: 300, canvasHeight: 200, decodedPatchCount: 0, drawCount: 1, visible: true}),
            destroy: vi.fn(),
            isDestroyed: () => false,
        };
        setHybridCompositor(expState, compHandle);
        setButtonState(expState, 'translated', '已翻译');
        const origCreateUrl = URL.createObjectURL;
        const origRevokeUrl = URL.revokeObjectURL;
        const origClipboardItem = (globalThis as Record<string, unknown>).ClipboardItem;
        const origNav = globalThis.navigator;
        const origBody = document.body;
        try {
            URL.createObjectURL = vi.fn(() => 'blob:https://example.test/comp-out');
            URL.revokeObjectURL = vi.fn();
            const exportBtn = expState.controls.element.querySelector<HTMLButtonElement>('.fr-image-export')!;
            const copyBtn = expState.controls.element.querySelector<HTMLButtonElement>('.fr-image-copy')!;
            // document.body null fallback -> document.documentElement.append
            Object.defineProperty(document, 'body', {value: null, configurable: true});
            dispatchTrusted(exportBtn, 'click');
            await tick(6);
            Object.defineProperty(document, 'body', {value: origBody, configurable: true});
            expect(compHandle.exportCompositeBlob).toHaveBeenCalled();

            // Copy resolves after state removed -> skips flashCopyResult cleanly
            (globalThis as Record<string, unknown>).ClipboardItem = class {constructor(public items: Record<string, Blob>) {}};
            const write = vi.fn(async () => undefined);
            vi.stubGlobal('navigator', {clipboard: {write}});
            dispatchTrusted(copyBtn, 'click');
            runtimeStore.hooks.removeState(expState);
            await tick(6);
            expect(write).toHaveBeenCalled();
        } finally {
            Object.defineProperty(document, 'body', {value: origBody, configurable: true});
            URL.createObjectURL = origCreateUrl;
            URL.revokeObjectURL = origRevokeUrl;
            if (origClipboardItem === undefined) delete (globalThis as Record<string, unknown>).ClipboardItem;
            else (globalThis as Record<string, unknown>).ClipboardItem = origClipboardItem;
            vi.stubGlobal('navigator', origNav);
        }
        expImg.remove();

        // 4. onPeekOriginal (duplicate peeking & missing surface guards) + onRetranslate (!state & src fallback) + onSettings (!state)
        const peekImg = makeImg(document, 'https://example.test/peek.png', 300, 200);
        document.body.appendChild(peekImg);
        const peekState = makeFakeState(peekImg);
        peekState.translatedImage = makeImg(document, VALID_PNG, 300, 200);
        setButtonState(peekState, 'translated', '已翻译');
        peekState.peekingOriginal = true;
        vi.useFakeTimers();
        dispatchTrusted(peekState.controls.button, 'pointerdown', {button: 0});
        vi.advanceTimersByTime(220);
        // Remove translatedImage before pointerup so onPeekOriginal(false) hits (!translatedImage && !compositor)
        peekState.translatedImage = null;
        dispatchTrusted(peekState.controls.button, 'pointerup');
        vi.useRealTimers();
        // Retranslate with empty currentSrc falls back to image.src
        peekState.translatedImage = makeImg(document, VALID_PNG, 300, 200);
        setButtonState(peekState, 'translated', '已翻译');
        Object.defineProperty(peekImg, 'currentSrc', {value: '', configurable: true});
        const retransBtn = peekState.controls.element.querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
        mocks.translate.mockResolvedValueOnce({image: '', lines: []});
        dispatchTrusted(retransBtn, 'click');
        await tick(4);
        // Trigger onRetranslate when state is missing from map (while retranslate button is attached)
        peekState.translatedImage = makeImg(document, VALID_PNG, 300, 200);
        setButtonState(peekState, 'translated', '已翻译');
        runtimeStore.states.delete(peekImg);
        dispatchTrusted(retransBtn, 'click');
        // Trigger onSettings when state is missing from map (while serviceSettings button is attached)
        runtimeStore.states.set(peekImg, peekState);
        setButtonState(peekState, 'error', 'err');
        const svcBtn = peekState.controls.feedback.querySelector<HTMLButtonElement>('.fr-image-service-settings')!;
        runtimeStore.states.delete(peekImg);
        dispatchTrusted(svcBtn, 'click');
        runtimeStore.hooks.removeState(peekState);
        peekImg.remove();

        // 5. showImageButton guards (!config.on, ineligible hover, too-small rect on translated existing state)
        const smallImg = makeImg(document, 'https://example.test/small.png', 300, 200);
        document.body.appendChild(smallImg);
        rawConfig.on = false;
        runtimeStore.hooks.showImageButton(smallImg);
        expect(runtimeStore.states.get(smallImg)).toBeUndefined();
        rawConfig.on = true;
        const btnWrap = document.createElement('button');
        const iconImg = makeImg(document, 'https://example.test/icon.png', 16, 16);
        btnWrap.appendChild(iconImg);
        document.body.appendChild(btnWrap);
        runtimeStore.hooks.showImageButton(iconImg);
        expect(runtimeStore.states.get(iconImg)).toBeUndefined();
        const smallState = makeFakeState(smallImg);
        smallState.phase = 'translated';
        smallState.hovered = false;
        smallImg.getBoundingClientRect = () => makeRect(10, 20, 20, 20);
        runtimeStore.hooks.showImageButton(smallImg);
        expect(smallState.hovered).toBe(false);
        runtimeStore.hooks.removeState(smallState);
        btnWrap.remove();
        smallImg.remove();

        // 6. handlePreviewAnimationEnd (neither, pendingPreview, imagePreview)
        runtimeStore.pendingPreview = null;
        runtimeStore.imagePreview = null;
        document.dispatchEvent(new window.Event('transitionend'));
        runtimeStore.pendingPreview = {} as unknown as NonNullable<typeof runtimeStore.pendingPreview>;
        document.dispatchEvent(new window.Event('transitionend'));
        runtimeStore.pendingPreview = null;
        runtimeStore.imagePreview = {} as unknown as NonNullable<typeof runtimeStore.imagePreview>;
        document.dispatchEvent(new window.Event('animationend'));
        runtimeStore.imagePreview = null;

        // 7. stopLanguageWatch (mangaPeekingOriginal reset & unmounted renderWithUiLanguageBundle guard)
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        runtimeStore.mangaPeekingOriginal = true;
        rawConfig.on = false;
        mocks.configListeners.forEach((listener) => listener({...rawConfig}));
        expect(runtimeStore.mangaPeekingOriginal).toBe(false);
        rawConfig.on = true;
        runtimeStore.mounted = false;
        mocks.configListeners.forEach((listener) => listener({...rawConfig, uiLanguage: 'zh-TW'}));
        runtimeStore.mounted = true;
        mocks.configListeners.forEach((listener) => listener({...rawConfig, uiLanguage: 'zh-CN'}));
        warnSpy.mockRestore();

        // 8. Manga reading bridge (image clip X/Y, elementsFromPoint missing, load states, non-image canvas controller & version)
        //    + recovery.retry when mangaReader is null + mangaSegments.readSource callback
        const origWinLocation = Object.getOwnPropertyDescriptor(window, 'location');
        Object.defineProperty(window, 'location', {value: new URL('https://shonenjumpplus.com/episode/12345'), configurable: true});
        const pageArea = document.createElement('div');
        pageArea.className = 'page-area';
        const clipX = document.createElement('div');
        clipX.style.overflowX = 'hidden';
        clipX.getBoundingClientRect = () => makeRect(0, 0, 500, 500);
        const clipY = document.createElement('div');
        clipY.style.overflowY = 'hidden';
        clipY.getBoundingClientRect = () => makeRect(0, 0, 500, 500);
        const mImg = makeImg(document, 'https://example.test/m-bridge.png', 300, 400);
        mImg.className = 'page-image';
        mImg.getBoundingClientRect = () => makeRect(10, 20, 300, 400);
        clipY.appendChild(mImg);
        clipX.appendChild(clipY);
        pageArea.appendChild(clipX);

        const mCv = document.createElement('canvas') as HTMLCanvasElement;
        mCv.className = 'page-image';
        mCv.width = 300;
        mCv.height = 400;
        mCv.getBoundingClientRect = () => makeRect(10, 440, 300, 400);
        const cvPixels = new Uint8ClampedArray(300 * 400 * 4);
        for (let i = 0; i < cvPixels.length; i += 4) {cvPixels[i] = i % 255; cvPixels[i + 1] = 100; cvPixels[i + 2] = 200; cvPixels[i + 3] = 255;}
        mCv.getContext = (() => ({
            getImageData: () => ({data: cvPixels, width: 300, height: 400}),
            drawImage: vi.fn(),
        })) as unknown as HTMLCanvasElement['getContext'];
        pageArea.appendChild(mCv);
        document.body.appendChild(pageArea);

        const origElementsFromPoint = document.elementsFromPoint;
        const origElementFromPoint = document.elementFromPoint;
        const origCreateEl = document.createElement.bind(document);
        const origAttachShadow = HTMLElement.prototype.attachShadow;
        const capturedShadows: ShadowRoot[] = [];
        HTMLElement.prototype.attachShadow = function (init: ShadowRootInit) {
            const sr = origAttachShadow.call(this, init);
            capturedShadows.push(sr);
            return sr;
        };
        document.elementsFromPoint = (_x: number, y: number) => (y < 430 ? [mImg] : [mCv]);
        document.elementFromPoint = (_x: number, y: number) => (y < 430 ? mImg : mCv);
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreateEl(tag);
            if (tag === 'canvas') {
                (el as HTMLCanvasElement).getContext = (() => ({
                    drawImage: vi.fn(),
                    getImageData: () => ({data: new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255]), width: 2, height: 1}),
                })) as unknown as HTMLCanvasElement['getContext'];
            }
            return el;
        });
        mocks.encodeCanvas.mockResolvedValue(VALID_PNG);
        mocks.translate.mockImplementation(async () => ({
            image: '',
            lines: [],
        }));

        runtimeStore.mangaReader?.schedule();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(toggleMangaTranslation()).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 40));
        const list = getMangaReadingCandidates();
        expect(list.status).toBe('ready');
        if (list.status === 'ready') {
            const imgItem = list.items.find((it) => it.kind === 'image')!;
            const cvItem = list.items.find((it) => it.kind === 'canvas')!;
            expect(imgItem).toBeDefined();
            expect(cvItem).toBeDefined();

            const imgState = runtimeStore.states.get(mImg)!;
            imgState.phase = 'translated';
            imgState.resultIdentity = configurationIdentity(true);
            imgState.lines = [{text: '译文', sourceText: 'Src', bbox: {x0: 0, y0: 0, x1: 20, y1: 20}, backgroundColor: '#fff'}];

            // Ready + observe (version hit) + overflow-x / overflow-y clipping in live()
            const readyRes = await readMangaReadingCandidate(imgItem.token, new AbortController().signal);
            expect(readyRes.status).toBe('ready');
            const stopObs = observeMangaReadingCandidate(imgItem.token, () => undefined);
            expect(stopObs).toBeTypeOf('function');
            stopObs?.();

            // Empty
            imgState.lines = [];
            expect((await readMangaReadingCandidate(imgItem.token, new AbortController().signal)).status).toBe('empty');

            // OverBudget (>512 lines)
            imgState.lines = Array.from({length: 513}, (_, idx) => ({
                text: `L${idx}`, bbox: {x0: 0, y0: idx, x1: 10, y1: idx + 1}, backgroundColor: '#fff',
            }));
            expect((await readMangaReadingCandidate(imgItem.token, new AbortController().signal)).status).toBe('overBudget');

            // Invalid line -> 'error'
            imgState.lines = [{text: 'bad', bbox: {x0: -5, y0: 0, x1: 10, y1: 10}, backgroundColor: '#fff'}];
            expect((await readMangaReadingCandidate(imgItem.token, new AbortController().signal)).status).toBe('error');

            // Phase loading -> pending; error -> error; idle -> unavailable & version undefined
            imgState.phase = 'loading';
            expect((await readMangaReadingCandidate(imgItem.token, new AbortController().signal)).status).toBe('pending');
            imgState.phase = 'error';
            expect((await readMangaReadingCandidate(imgItem.token, new AbortController().signal)).status).toBe('error');
            imgState.phase = 'idle';
            expect((await readMangaReadingCandidate(imgItem.token, new AbortController().signal)).status).toBe('unavailable');
            expect(observeMangaReadingCandidate(imgItem.token, () => undefined)).toBeUndefined();

            // !state.manga during async load -> hits line 585
            imgState.phase = 'translated';
            imgState.lines = [{text: '译文', bbox: {x0: 0, y0: 0, x1: 20, y1: 20}, backgroundColor: '#fff'}];
            const pNonManga = readMangaReadingCandidate(imgItem.token, new AbortController().signal);
            imgState.manga = false;
            await pNonManga;
            imgState.manga = true;

            // Missing document.elementsFromPoint -> live() returns false
            (document as unknown as {elementsFromPoint?: unknown}).elementsFromPoint = undefined;
            expect((await readMangaReadingCandidate(imgItem.token, new AbortController().signal)).status).toBe('stale');
            document.elementsFromPoint = (_x: number, y: number) => (y < 430 ? [mImg] : [mCv]);

            // Canvas candidate: version (non-image), load when mangaCanvas becomes null, live when mangaCanvas is null
            observeMangaReadingCandidate(cvItem.token, () => undefined);
            const savedCvCtrl = runtimeStore.mangaCanvas;
            const pCvLoad = readMangaReadingCandidate(cvItem.token, new AbortController().signal);
            runtimeStore.mangaCanvas = null;
            await pCvLoad;
            expect((await readMangaReadingCandidate(cvItem.token, new AbortController().signal)).status).toBe('stale');
            runtimeStore.mangaCanvas = savedCvCtrl;
        }

        // recovery.retry when mangaReader is null (trigger canvas error -> click retry button in shadow root)
        mocks.translate.mockRejectedValueOnce(new Error('canvas fail'));
        const failCv = document.createElement('canvas') as HTMLCanvasElement;
        failCv.width = 300;
        failCv.height = 400;
        failCv.getBoundingClientRect = () => makeRect(10, 20, 300, 400);
        failCv.getContext = (() => ({
            getImageData: () => ({data: cvPixels, width: 300, height: 400}),
            drawImage: vi.fn(),
        })) as unknown as HTMLCanvasElement['getContext'];
        document.body.appendChild(failCv);
        await runtimeStore.mangaCanvas!.translate(failCv).catch(() => undefined);
        const retryBtn = capturedShadows
            .map((sr) => sr.querySelector<HTMLButtonElement>('.fluent-read-image-translation-button'))
            .find((b): b is HTMLButtonElement => Boolean(b));
        expect(retryBtn).toBeDefined();
        if (retryBtn) {
            const savedReader = runtimeStore.mangaReader;
            runtimeStore.mangaReader = null;
            dispatchTrusted(retryBtn, 'click');
            runtimeStore.mangaReader = savedReader;
        }
        failCv.remove();

        // mangaSegments.readSource callback via SecurityError fallback on tall image
        vi.restoreAllMocks();
        const tallImg = makeImg(document, 'https://example.test/tall-strip.png', 800, 5000);
        tallImg.getBoundingClientRect = () => makeRect(0, 0, 800, 5000);
        document.body.appendChild(tallImg);
        const segMap = runtimeStore.mangaSegments!.prepare([tallImg]);
        const seg = segMap.get(tallImg)?.[0];
        expect(seg).toBeDefined();
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = origCreateEl(tag);
            if (tag === 'canvas') {
                (el as HTMLCanvasElement).getContext = (() => ({
                    drawImage: vi.fn(),
                    getImageData: () => {
                        const err = new Error('tainted');
                        err.name = 'SecurityError';
                        throw err;
                    },
                })) as unknown as HTMLCanvasElement['getContext'];
            }
            return el;
        });
        mocks.fetchCors.mockRejectedValueOnce(new Error('cors blocked'));
        await runtimeStore.mangaSegments!.translate(seg!).catch(() => undefined);
        expect(mocks.fetchCors).toHaveBeenCalled();

        // Cleanup
        vi.restoreAllMocks();
        HTMLElement.prototype.attachShadow = origAttachShadow;
        document.elementsFromPoint = origElementsFromPoint;
        document.elementFromPoint = origElementFromPoint;
        toggleMangaTranslation();
        tallImg.remove();
        pageArea.remove();
        if (origWinLocation) Object.defineProperty(window, 'location', origWinLocation);
    });

    it('keeps 3-way parity across configurationIdentity, readTranslationConfigurationFingerprint, and L3 renderPlan key for DeepSeek and composite providers', async () => {
        const readSnapshot = async () => {
            let l3Key = '';
            const fakeCache = {
                get: vi.fn(async () => undefined),
                put: vi.fn(async (key: string) => {l3Key = key; return true;}),
                delete: vi.fn(async () => true),
                clear: vi.fn(async () => true),
            };
            await storePersistentRenderPlan('https://example.test/parity.png', {
                renderPlan: {
                    width: 100, height: 100, isOpaquePage: true, mode: 'vector-overlay',
                    vectorErases: [], highlightErases: [], texturePatches: [], textBlocks: [],
                },
                lines: [],
                imageUnchanged: false,
            }, {cache: fakeCache});
            return {
                identity: configurationIdentity(false),
                fingerprint: readTranslationConfigurationFingerprint(),
                l3Key,
            };
        };

        rawConfig.service = 'deepseek';
        rawConfig.deepseekApiType = 'openai';
        rawConfig.deepseekThinkingMode = 'off';
        const baseRevision = runtimeStore.configurationRevision;
        const snap0 = await readSnapshot();

        // 1. Mutating deepseekApiType without bumping configurationRevision updates all 3
        rawConfig.deepseekApiType = 'anthropic';
        const snap1 = await readSnapshot();
        expect(runtimeStore.configurationRevision).toBe(baseRevision);
        expect(snap1.identity).not.toBe(snap0.identity);
        expect(snap1.fingerprint).not.toBe(snap0.fingerprint);
        expect(snap1.l3Key).not.toBe(snap0.l3Key);

        // 2. Mutating deepseekThinkingMode without bumping configurationRevision updates all 3
        rawConfig.deepseekThinkingMode = 'on';
        const snap2 = await readSnapshot();
        expect(runtimeStore.configurationRevision).toBe(baseRevision);
        expect(snap2.identity).not.toBe(snap1.identity);
        expect(snap2.fingerprint).not.toBe(snap1.fingerprint);
        expect(snap2.l3Key).not.toBe(snap1.l3Key);

        // 3. Mutating a composite provider member config updates all 3 without exposing raw secrets in configurationIdentity
        rawConfig.service = 'composite:demo';
        rawConfig.compositeTranslationProviders = [{
            id: 'composite:demo', name: 'Demo', strategy: 'sequential', services: ['openai'], timeoutMs: 8000,
        }];
        rawConfig.model = {openai: 'gpt-4.1-mini'};
        rawConfig.token = {openai: 'sk-secret-alpha'};
        const snap3 = await readSnapshot();
        rawConfig.model = {openai: 'gpt-4.1'};
        const snap4 = await readSnapshot();
        expect(runtimeStore.configurationRevision).toBe(baseRevision);
        expect(snap4.identity).not.toBe(snap3.identity);
        expect(snap4.fingerprint).not.toBe(snap3.fingerprint);
        expect(snap4.l3Key).not.toBe(snap3.l3Key);

        rawConfig.token = {openai: 'sk-secret-beta'};
        const snap5 = await readSnapshot();
        expect(snap5.identity).not.toBe(snap4.identity);
        expect(snap5.fingerprint).not.toBe(snap4.fingerprint);
        expect(snap5.l3Key).not.toBe(snap4.l3Key);
        expect(snap5.identity).not.toContain('sk-secret-beta');
        expect(snap5.identity).toContain('composite-v1:');
    });

    it('resolves 3-tier single-image error layout and 4-side popover placement fallback', () => {
        expect(resolveSingleImageErrorLayout(500, 200)).toBe('wide');
        expect(resolveSingleImageErrorLayout(380, 88)).toBe('wide');
        expect(resolveSingleImageErrorLayout(379, 120)).toBe('compact');
        expect(resolveSingleImageErrorLayout(220, 88)).toBe('compact');
        expect(resolveSingleImageErrorLayout(219, 200)).toBe('popover');
        expect(resolveSingleImageErrorLayout(400, 87)).toBe('popover');

        const vw = {width: 800, height: 600};
        const size = {width: 300, height: 100};
        expect(computeErrorPopoverPlacement({left: 200, top: 100, right: 320, bottom: 180}, vw, size))
            .toEqual({placement: 'bottom', left: 110, top: 188});
        expect(computeErrorPopoverPlacement({left: 200, top: 440, right: 320, bottom: 520}, vw, size))
            .toEqual({placement: 'top', left: 110, bottom: 168});
        expect(computeErrorPopoverPlacement({left: 40, top: 60, right: 160, bottom: 540}, vw, size))
            .toEqual({placement: 'right', left: 168, top: 250});
        expect(computeErrorPopoverPlacement({left: 640, top: 60, right: 760, bottom: 540}, vw, size))
            .toEqual({placement: 'left', left: 332, top: 250});
        expect(computeErrorPopoverPlacement({left: 100, top: 40, right: 220, bottom: 560}, {width: 340, height: 580}, size))
            .toEqual({placement: 'bottom', left: 10, top: 472});
    });

    it('portals tiny single-image error feedback, hides it when offscreen, and restores it for wide/loading states', () => {
        const {document} = setupDom('<html><body></body></html>');
        const domWindow = globalThis.window;
        Object.defineProperty(domWindow, 'innerWidth', {value: 800, configurable: true});
        Object.defineProperty(domWindow, 'innerHeight', {value: 600, configurable: true});
        const img = makeImg(document, 'https://example.test/tiny-err.png', 160, 70);
        document.body.appendChild(img);
        let rect = makeRect(200, 100, 160, 70);
        img.getBoundingClientRect = () => rect;

        const state = makeFakeState(img);
        expect(state.controls.errorBadge.parentElement).toBe(state.overlay);
        state.phase = 'error';
        state.controls.update('error', '无法连接翻译服务', {serviceSettings: true});
        updateOverlayPosition(state);

        // Tiny image -> popover portaled to image overlay root (bottom placement)
        const root = runtimeStore.imageOverlayContainer!;
        expect(state.controls.feedback.parentElement).toBe(root);
        expect(state.controls.feedback.dataset.errorLayout).toBe('popover');
        expect(state.controls.feedback.dataset.placement).toBe('bottom');
        expect(state.controls.errorBadge.hidden).toBe(false);
        expect(state.controls.errorBadge.dataset.theme).toBe('light');

        // Re-updating while already portaled keeps feedback in root and switches to top placement
        rect = makeRect(200, 480, 160, 70);
        Object.defineProperty(state.controls.feedback, 'offsetHeight', {value: 90, configurable: true});
        updateOverlayPosition(state);
        expect(state.controls.feedback.parentElement).toBe(root);
        expect(state.controls.feedback.dataset.placement).toBe('top');
        expect(state.controls.feedback.style.bottom).not.toBe('');
        expect(state.controls.feedback.style.top).toBe('');

        // Triggering onLayoutChange via trusted badge click schedules viewport layout cleanly
        const badgeClick = new domWindow.Event('click', {bubbles: true});
        Object.defineProperty(badgeClick, 'isTrusted', {value: true});
        state.controls.errorBadge.dispatchEvent(badgeClick);

        // hideImageOverlay hides portaled feedback too
        hideImageOverlay(state);
        expect(state.controls.feedback.style.display).toBe('none');

        // Growing to wide returns feedback back into state.overlay and clears placement/display
        rect = makeRect(40, 40, 480, 240);
        updateOverlayPosition(state);
        expect(state.controls.feedback.parentElement).toBe(state.overlay);
        expect(state.controls.feedback.dataset.errorLayout).toBe('wide');
        expect(state.controls.feedback.dataset.placement).toBeUndefined();
        expect(state.controls.feedback.style.display).toBe('');

        // Shrinking to compact stays inside overlay
        rect = makeRect(40, 40, 300, 160);
        updateOverlayPosition(state);
        expect(state.controls.feedback.parentElement).toBe(state.overlay);
        expect(state.controls.feedback.dataset.errorLayout).toBe('compact');

        // Leaving error from a portaled popover returns feedback back to overlay cleanly
        rect = makeRect(200, 100, 160, 70);
        updateOverlayPosition(state);
        expect(state.controls.feedback.parentElement).toBe(root);
        state.phase = 'loading';
        state.controls.update('loading', '重试中…');
        updateOverlayPosition(state);
        expect(state.controls.feedback.parentElement).toBe(state.overlay);
        expect(state.controls.feedback.dataset.errorLayout).toBeUndefined();
        expect(state.controls.feedback.style.display).toBe('');

        // Transformed localHost branch coverage for popover coordinate scaling
        const modal = document.createElement('dialog');
        modal.setAttribute('open', '');
        modal.matches = ((sel: string): boolean => sel === ':modal') as typeof modal.matches;
        Object.defineProperty(modal, 'offsetWidth', {value: 400, configurable: true});
        Object.defineProperty(modal, 'offsetHeight', {value: 300, configurable: true});
        modal.getBoundingClientRect = () => makeRect(20, 30, 800, 600);
        document.body.appendChild(modal);
        const origHost = runtimeStore.imageOverlayHost!;
        modal.appendChild(origHost);
        modal.appendChild(img);
        runtimeStore.imagePreview = {
            viewer: modal, state, resource: {url: img.src, width: 160, height: 70},
            bitmap: img, revision: runtimeStore.configurationRevision, declaredSrc: img.src, variantLoading: false,
        };
        state.phase = 'error';
        state.controls.update('error', '无法连接翻译服务', {serviceSettings: true});
        rect = makeRect(100, 100, 160, 70);
        updateOverlayPosition(state);
        expect(state.controls.feedback.dataset.errorLayout).toBe('popover');
        expect(state.controls.feedback.parentElement).toBe(root);
        runtimeStore.imagePreview = null;
        document.documentElement.appendChild(origHost);
        document.body.appendChild(img);
        modal.remove();

        runtimeStore.hooks.removeState(state);
    });
});
