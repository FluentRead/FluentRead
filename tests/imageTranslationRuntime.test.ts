import {afterEach, beforeEach, describe, expect, it, vi, type Mock} from 'vitest';
import {createHash} from 'node:crypto';
import {parseHTML} from 'linkedom';
import {toRaw} from 'vue';

const client = vi.hoisted(() => ({translate: vi.fn(), prepare: vi.fn(), fetch: vi.fn(), settings: vi.fn()}));
vi.mock('@/src/platform/browser/runtimeMessages', () => ({sendRuntimeMessage: client.settings}));
const configNotifications = vi.hoisted(() => new Set<() => void>());
const rawSettings = vi.hoisted(() => ({on: true, disableImageTranslator: false, from: 'auto', to: 'zh-Hans', service: 'google', useCache: true, animations: false}));
vi.mock('@/src/features/image-translation/runtime/content/client', () => ({
    translateImageInExtension: client.translate,
    prepareImageOcrLanguages: client.prepare,
    fetchImageInExtension: client.fetch,
}));
vi.mock('@/src/services/config/store', async () => {
    const {reactive, watch} = await import('vue');
    const config = reactive(rawSettings);
    return {config, subscribeConfig: (listener: (value: typeof config) => void) => {
        const notify = () => listener(config); configNotifications.add(notify);
        const stop = watch(config, listener);
        return () => {stop(); configNotifications.delete(notify);};
    }};
});
import {createImageTranslationFailure} from '@/src/features/image-translation/failure';
import {config as settings} from '@/src/services/config/store';
import {mountImageTranslator, unmountImageTranslator, toggleContextMenuImage, toggleMangaTranslation, subscribeMangaTranslation, setMangaPeekOriginal, getMangaReadingCandidates, readMangaReadingCandidate, observeMangaReadingCandidate, registerMangaReadingOverlayHost} from '@/src/features/image-translation/content';
import type {MangaTranslationStatus} from '@/src/features/image-translation/content/mangaSession';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';
import * as controlsModule from '@/src/features/image-translation/content/controls';
import {getImageData, registerMangaReadingOpener, retryFailedMangaTranslation} from '@/src/features/image-translation/content/runtime';
import {deleteCachedRenderPlan} from '@/src/features/image-translation/content/runtimeCache';
import {runtimeStore} from '@/src/features/image-translation/content/runtimeState';
import {registerPageTitleTranslationView} from '@/src/features/full-page-translation/content/pageTitleSource';
import type {ImageRenderPlan} from '@/src/features/image-translation/core/sceneIr';
import {persistentRenderCache, type PersistentRenderPlanPayload} from '@/src/features/image-translation/runtime/content/persistentRenderCache';
import {importMangaModel,MANGA_OCR_CACHE,MANGA_TEXT_SEGMENTATION_ASSET} from '@/src/features/image-translation/runtime/offscreen/mangaOcrAssets';
import {createVirtualModelResponsePort,virtualModelBuffer} from './helpers/virtualModelResponse';

// 本文件断言非中文界面文案；扩展运行时按需加载，测试中一次注册全部语言资源包。
registerAllUiLanguageBundles();

const result = {image: 'data:image/png;base64,translated', lines: [{text: '完整译文', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: '#fff'}]};
const segmentationFallback={image:'',imageUnchanged:true as const,retryWhenSegmentationReady:true as const,lines:[{text:'完整译文',sourceText:'SOURCE',renderSkipped:true as const,bbox:{x0:0,y0:0,x1:20,y1:10},backgroundColor:'transparent'}]};
const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no;});
    return {promise, resolve, reject};
};
const flush = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
const restoreAnimationPorts: Array<() => void> = [];

function setup(bitmapSize = {width:400,height:200}) {
    const {document, window: domWindow} = parseHTML('<html><head><title>Image fixture</title></head><body><div id="clip"><img src="https://example.test/source.png" srcset="https://example.test/source.png 1x" /></div></body></html>');
    const prototype = domWindow.Element.prototype, animationPort = Object.getOwnPropertyDescriptor(prototype, 'getAnimations');
    Object.defineProperty(prototype, 'getAnimations', {configurable: true, value: () => []});
    restoreAnimationPorts.push(() => {if (animationPort) Object.defineProperty(prototype, 'getAnimations', animationPort);else Reflect.deleteProperty(prototype, 'getAnimations');});
    const originalCreate = document.createElement.bind(document);
    const image = document.querySelector('img') as HTMLImageElement;
    // linkedom 尚不实现 CSSStyleDeclaration priority；保留真实样式序列化并补足浏览器的单属性优先级语义。
    const decorateStyle = (element: HTMLElement) => {
        const actual = element.style;
        const priorities = new Map<string, string>();
        Object.defineProperty(element, 'style', {configurable: true, value: new Proxy(actual, {
            get(target, property) {
                if (property === 'getPropertyPriority') return (name: string) => priorities.get(name) || '';
                if (property === 'setProperty') return (name: string, value: string, priority = '') => {
                    priorities.set(name, priority); actual.setProperty(name, value);
                };
                if (property === 'removeProperty') return (name: string) => {priorities.delete(name); return actual.removeProperty(name);};
                const value = Reflect.get(target, property);
                return typeof value === 'function' ? value.bind(target) : value;
            },
            set(target, property, value) {priorities.delete(String(property)); return Reflect.set(target, property, value);},
        })});
    };
    decorateStyle(image);
    const parent = document.querySelector('#clip') as HTMLDivElement;
    const imageQuery = vi.spyOn(parent, 'querySelectorAll');
    let rect = {left: 20, top: 40, width: 400, height: 200, right: 420, bottom: 240};
    Object.defineProperties(image, {
        naturalWidth: {configurable: true, value: 400, writable: true},
        naturalHeight: {configurable: true, value: 200, writable: true},
        complete: {configurable: true, value: true, writable: true},
        currentSrc: {configurable: true, get: () => image.src},
        offsetWidth: {configurable: true, value: 400},
        offsetHeight: {configurable: true, value: 200},
    });
    image.getBoundingClientRect = () => rect as DOMRect;
    const imageStyle = {objectFit: 'contain', objectPosition: 'right 10px bottom 20px', paddingTop: '4px', paddingRight: '6px', paddingBottom: '8px', paddingLeft: '10px', borderTopWidth: '1px', borderRightWidth: '2px', borderBottomWidth: '3px', borderLeftWidth: '4px', borderRadius: '12px', opacity: '1', visibility: 'visible', display: 'block', filter: 'none'};
    const parentStyle = {overflowX: 'visible', overflowY: 'visible', opacity: '1'};
    const extraStyles = new Map<Element, Record<string, string>>();
    const getStyle = (element: Element) => extraStyles.has(element) ? {...extraStyles.get(element), opacity: (element as HTMLElement).style.opacity || extraStyles.get(element)!.opacity, backgroundImage: (element as HTMLElement).style.backgroundImage || extraStyles.get(element)!.backgroundImage} : element === image ? {...imageStyle, opacity: image.style.opacity || imageStyle.opacity} : element === parent ? parentStyle : {opacity: '1', overflowX: 'visible', overflowY: 'visible'};
    const draw = vi.fn();
    const canvases: HTMLCanvasElement[] = [];
    let autoEncode = true;
    const pendingPng: BlobCallback[] = [];
    const readers: Reader[] = [];
    class Reader {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readyState = 0;
        result: string | null = null;
        abort = vi.fn(() => {this.readyState = 2;});
        readAsDataURL = () => {
            this.readyState = 1;
            void Promise.resolve().then(() => {
                if (this.readyState !== 1) return;
                this.result = 'data:image/png;base64,source'; this.readyState = 2; this.onload?.();
            });
        };
        constructor() {readers.push(this);}
    }
    vi.stubGlobal('FileReader', Reader);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
        const element = originalCreate(tag);
        if (tag === 'img') decorateStyle(element as HTMLElement);
        if (tag === 'canvas') {
            const canvas = element as HTMLCanvasElement;
            decorateStyle(canvas);
            canvas.getContext = vi.fn(() => ({drawImage: draw, clearRect: vi.fn(), getImageData: vi.fn(() => ({data: new Uint8ClampedArray(8 * 8 * 4).fill(255)}))})) as never;
            canvas.toDataURL = () => 'data:image/png;base64,source';
            canvas.toBlob = vi.fn((callback: BlobCallback) => {
                if (autoEncode) callback(new Blob(['source'])); else pendingPng.push(callback);
            }) as never;
            canvases.push(canvas);
        }
        return element;
    }) as never);
    const roots: ShadowRoot[] = [];
    const elementPrototype = domWindow.Element.prototype;
    const previousAttach = elementPrototype.attachShadow;
    if (vi.isMockFunction(previousAttach)) previousAttach.mockRestore();
    const originalAttach = elementPrototype.attachShadow;
    vi.spyOn(elementPrototype, 'attachShadow').mockImplementation(function (this: Element, init: ShadowRootInit) {
        const root = originalAttach.call(this, init);
        roots.push(root);
        return root;
    });
    const decoded: HTMLImageElement[] = [];
    let autoDecode = true;
    vi.stubGlobal('Image', function () {
        const bitmap = originalCreate('img') as HTMLImageElement;
        Object.defineProperties(bitmap, {
            naturalWidth: {value: bitmapSize.width}, naturalHeight: {value: bitmapSize.height},
            src: {configurable: true, get: () => bitmap.getAttribute('src') || '', set: value => {
                bitmap.setAttribute('src', value);
                if (value && autoDecode) void Promise.resolve().then(() => bitmap.onload?.(new domWindow.Event('load')));
            }},
        });
        decoded.push(bitmap);
        return bitmap;
    });
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    const windowHandlers = new Map<string, EventListener>();
    const windowObject = {
        innerWidth: 1000, innerHeight: 800, devicePixelRatio: 2,
        setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
        clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
        requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => {frames.set(++frameId, callback); return frameId;}),
        cancelAnimationFrame: vi.fn((id: number) => frames.delete(id)),
        addEventListener: vi.fn((name: string, callback: EventListener) => windowHandlers.set(name, callback)),
        removeEventListener: vi.fn((name: string) => windowHandlers.delete(name)),
    };
    const observers: Array<{callback: MutationCallback; disconnect: Mock; observe: Mock}> = [];
    const resizeObservers: Array<{callback: ResizeObserverCallback; disconnect: Mock; observe: Mock; unobserve: Mock}> = [];
    vi.stubGlobal('MutationObserver', class {
        disconnect = vi.fn(); observe = vi.fn();
        constructor(public callback: MutationCallback) {observers.push(this);}
    });
    vi.stubGlobal('ResizeObserver', class {
        disconnect = vi.fn(); observe = vi.fn(); unobserve = vi.fn();
        constructor(public callback: ResizeObserverCallback) {resizeObservers.push(this);}
    });
    vi.stubGlobal('browser', {runtime: {id: 'test-id', onMessage: {addListener: vi.fn(), removeListener: vi.fn()}}});
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', windowObject);
    vi.stubGlobal('Node', domWindow.Node);
    vi.stubGlobal('HTMLImageElement', domWindow.HTMLImageElement);
    vi.stubGlobal('getComputedStyle', getStyle);
    function dispatch(target: Element, name: string, trusted = true, properties = {}) {
        const event = new domWindow.Event(name, {bubbles: true});
        Object.assign(event, {isTrusted: trusted, pointerType: 'mouse', ...properties});
        target.dispatchEvent(event);
    }
    const hover = () => { dispatch(image, 'pointerover'); vi.advanceTimersByTime(600); };
    const button = () => roots.at(-1)!.querySelector('.fluent-read-image-translation-button') as HTMLButtonElement;
    const click = (trusted = true) => dispatch(button(), 'click', trusted);
    const bitmap = () => roots.at(-1)?.querySelector('.fluent-read-image-translation-bitmap');
    const notify = (attributeName = 'src', type = 'attributes') => observers[0].callback([{type, attributeName, target: image} as unknown as MutationRecord], {} as MutationObserver);
    const runFrames = () => { const callbacks = Array.from(frames.values()); frames.clear(); callbacks.forEach(callback => callback(0)); };
    mountImageTranslator();
    return {image, parent, roots, decoded, canvases, draw, readers, pendingPng, imageStyle, parentStyle, observers, resizeObservers, windowObject,
        hover, button, click, bitmap, dispatch, notify, runFrames, extraStyles, imageQuery,
        addBackground: () => {
            const background = document.createElement('div'); decorateStyle(background);
            background.getBoundingClientRect = () => rect as DOMRect;
            background.style.backgroundImage = `url("${image.src}")`;
            extraStyles.set(background, {backgroundImage: background.style.backgroundImage, backgroundSize: 'cover', backgroundPosition: 'right bottom', opacity: '1', visibility: 'visible', display: 'block'});
            parent.prepend(background); imageStyle.opacity = '0';
            return background;
        },
        scroll: () => windowHandlers.get('scroll')?.(new domWindow.Event('scroll')),
        setRect: (next: typeof rect) => {rect = next;},
        setAutoDecode: (enabled: boolean) => {autoDecode = enabled;},
        setAutoEncode: (enabled: boolean) => {autoEncode = enabled;},
    };
}

function addSecondHoverImage(env: ReturnType<typeof setup>, getRect: () => DOMRect): HTMLImageElement {
    const second = env.image.ownerDocument.createElement('img') as HTMLImageElement;
    second.src = 'https://example.test/second.png';
    Object.defineProperties(second, {
        naturalWidth: {value: 400}, naturalHeight: {value: 200}, complete: {value: true},
        currentSrc: {get: () => second.src}, offsetWidth: {value: 400}, offsetHeight: {value: 200},
    });
    second.getBoundingClientRect = getRect;
    env.parent.appendChild(second);
    return second;
}

beforeEach(() => {
    vi.useFakeTimers();
    settings.imageTranslationMangaEnabled = true; settings.imageTranslationHoverEnabled = true; settings.imageTranslationContextMenuEnabled = true;
    settings.imageTranslationMangaCachePages = 12;
    settings.imageTranslationOcrEngine = 'paddle';
    settings.imageTranslationMangaDownloadConfirmed = false;
    settings.imageTranslationMangaSites = [];
    settings.from = 'auto';
    settings.uiLanguage = 'zh-CN';
    settings.on = true; settings.disableImageTranslator = false; settings.to = 'zh-Hans'; settings.useCache = true;
    settings.theme = 'auto'; settings.modelThinking = {}; settings.system_role = {}; settings.user_role = {};
    settings.imageTranslationService = ''; settings.service = 'google'; settings.model = {}; settings.customModel = {}; settings.customBody = {}; settings.proxy = {}; settings.customOpenAIProviders = []; settings.compositeTranslationProviders = []; settings.token = {};
    client.translate.mockReset().mockResolvedValue(result);
    client.prepare.mockReset().mockResolvedValue(undefined);
    client.fetch.mockReset();
    client.settings.mockReset().mockResolvedValue({success: true});
});
afterEach(() => {unmountImageTranslator();while (restoreAnimationPorts.length) restoreAnimationPorts.pop()!(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();});

describe('图片翻译前台交互与生命周期', () => {
    it.each(['original','bitmap'] as const)('缺CTD的%s回退先零OCR复用，离线导入后同图显式操作才重入一次',async kind=>{
        settings.imageTranslationOcrEngine='paddle';
        const asset=MANGA_TEXT_SEGMENTATION_ASSET,cache=new Map<string,Response>(),network=vi.fn();
        vi.stubGlobal('fetch',network);vi.stubGlobal('Response',createVirtualModelResponsePort(Response));
        vi.stubGlobal('crypto',{subtle:{digest:vi.fn(async()=>Uint8Array.from(asset.sha256.match(/../gu)!,part=>parseInt(part,16)).buffer)}});
        vi.stubGlobal('caches',{open:async(name:string)=>{expect(name).toBe(MANGA_OCR_CACHE);return{put:async(key:string,value:Response)=>{cache.set(key,value);}};}});
        client.settings.mockImplementation(async()=>({success:true,ready:true,inpaintingReady:false,segmentationReady:cache.has(asset.url),bytes:cache.has(asset.url)?asset.bytes:0}));
        const interim={...result,image:'data:image/png;base64,temporary',retryWhenSegmentationReady:true};
        client.translate.mockResolvedValueOnce(kind==='original'?segmentationFallback:interim);
        const env=setup();env.hover();env.click();await flush();
        const temporaryBitmap=env.bitmap();
        expect(Boolean(temporaryBitmap)).toBe(kind==='bitmap');
        expect(env.image.style.opacity==='0').toBe(kind==='bitmap');expect(client.settings).not.toHaveBeenCalled();
        env.click();env.click();await flush();expect(client.translate).toHaveBeenCalledOnce();
        await importMangaModel({name:asset.file,size:asset.bytes,arrayBuffer:async()=>virtualModelBuffer(asset.bytes)} as File);
        expect(cache.has(asset.url)).toBe(true);expect(client.translate).toHaveBeenCalledOnce();
        env.click();env.click();await flush();expect(client.translate).toHaveBeenCalledTimes(2);
        const bitmap=env.bitmap();expect(bitmap).toBeTruthy();expect(bitmap).not.toBe(temporaryBitmap);expect(env.image.style.opacity).toBe('0');
        expect(client.settings).toHaveBeenCalledWith({type:'fluentReadMangaModelStatus'});
        expect(client.settings).toHaveBeenCalledTimes(2);env.click();env.click();await flush();
        expect(env.bitmap()).toBe(bitmap);expect(client.translate).toHaveBeenCalledTimes(2);expect(client.settings).toHaveBeenCalledTimes(2);
        expect(network).not.toHaveBeenCalled();
    });
    it('分割资源状态读取失败时仍能切回已生成的临时译图',async()=>{
        client.translate.mockResolvedValueOnce({...result,retryWhenSegmentationReady:true});
        const env=setup();env.hover();env.click();await flush();
        const bitmap=env.bitmap();
        expect(bitmap).toBeTruthy();
        client.settings.mockRejectedValueOnce(new Error('model status unavailable'));
        env.click();env.click();await flush();
        expect(client.settings).toHaveBeenCalledOnce();
        expect(client.translate).toHaveBeenCalledOnce();
        expect(env.bitmap()).toBe(bitmap);
        expect(env.button().dataset.phase).toBe('translated');
    });
    it.each(['bitmap','safe-fallback','unchanged-text'] as const)('可选资源不探测或失效已完成%s结果',async kind=>{
        client.translate.mockResolvedValueOnce(kind==='bitmap'?result:kind==='safe-fallback'?{...segmentationFallback,retryWhenSegmentationReady:undefined}:{image:'',imageUnchanged:true,lines:[{...segmentationFallback.lines[0],text:'SOURCE',renderSkipped:undefined}]});
        const env=setup();env.hover();env.click();await flush();const bitmap=env.bitmap();
        env.click();env.click();await flush();expect(client.translate).toHaveBeenCalledOnce();expect(client.settings).not.toHaveBeenCalled();expect(env.bitmap()).toBe(bitmap);
    });
    it.each([false,true])('缺CTD当前结果的重复准备共用一次探测，缓存=%s',async useCache=>{
        settings.useCache=useCache;settings.imageTranslationOcrEngine='paddle';client.translate.mockResolvedValue(segmentationFallback);
        const create=controlsModule.createImageControls,port=vi.spyOn(controlsModule,'createImageControls').mockImplementation(actions=>create(actions));
        const env=setup();env.hover();env.click();await flush();const pending=deferred<unknown>();client.settings.mockReturnValueOnce(pending.promise);
        const actions=port.mock.calls[0][0];actions.onPrepare();actions.onPrepare();await flush();expect(client.settings).toHaveBeenCalledOnce();
        pending.resolve({success:true,segmentationReady:false});await flush();expect(client.translate).toHaveBeenCalledOnce();expect(env.button().dataset.phase).toBe('translated');
    });
    it.each(['restore','source','language','revision','unmount'] as const)('缺CTD探测在%s后迟到就绪不能重入旧图',async action=>{
        client.translate.mockResolvedValueOnce(segmentationFallback);const env=setup();env.hover();env.click();await flush();env.click();
        const pending=deferred<unknown>();client.settings.mockReturnValueOnce(pending.promise);env.click();await flush();expect(client.settings).toHaveBeenCalledOnce();
        expect(env.roots[0].querySelector('.fr-image-reader')!.textContent).toContain('完整译文');
        if(action==='restore')env.click();
        if(action==='source'){env.image.src='https://example.test/changed.png';env.notify();}
        if(action==='language')settings.to='fr';
        if(action==='revision')runtimeStore.configurationRevision += 1;
        if(action==='unmount')unmountImageTranslator();
        pending.resolve({success:true,segmentationReady:true});await flush();
        expect(client.translate).toHaveBeenCalledOnce();expect(env.bitmap()).toBeFalsy();expect(env.image.style.opacity).not.toBe('0');
        if(action==='revision'){
            expect(env.roots[0].querySelector('[role="status"]')!.textContent).toBe('翻译设置已更改，请重试');
            expect(env.button().closest('.fr-image-more')).toBeNull();
            expect(env.button().dataset.primary).toBe('true');
            expect(env.roots[0].querySelector<HTMLButtonElement>('.fr-image-service-settings')!.hidden).toBe(true);
        }
    });
    it.each([['ordinary','ready'],['ordinary','absent'],['ordinary','error'],['global','ready'],['global','absent'],['global','error']] as const)('缺CTD探测期间关闭%s后迟到%s不启动或重显普通图结果',async(mode,reply)=>{
        settings.imageTranslationMangaEnabled=true;client.translate.mockResolvedValueOnce(segmentationFallback);
        const env=setup();env.hover();env.click();await flush();env.click();
        const pending=deferred<unknown>();client.settings.mockReturnValueOnce(pending.promise);env.click();await flush();
        if(mode==='ordinary')settings.disableImageTranslator=true;else settings.on=false;
        await flush();
        if(reply==='error')pending.reject(new Error('late status failed'));else pending.resolve({success:true,segmentationReady:reply==='ready'});
        await flush();expect(client.translate).toHaveBeenCalledOnce();expect(env.image.style.opacity).not.toBe('0');expect(env.bitmap()).toBeFalsy();
        expect(env.button().dataset.phase).toBe('idle');expect(env.roots[0].querySelector<HTMLElement>('.fr-image-reader')!.hidden).toBe(true);
        if(mode==='ordinary')settings.disableImageTranslator=false;else settings.on=true;
        client.settings.mockResolvedValueOnce({success:true,segmentationReady:false});env.click();await flush();
        expect(env.button().dataset.phase).toBe('translated');expect(client.translate).toHaveBeenCalledOnce();
    });
    it('缺CTD探测等待和失败时完整阅读入口可点击且面板可见，恢复原图后关闭',async()=>{
        client.translate.mockResolvedValueOnce(segmentationFallback);const env=setup();env.hover();env.click();await flush();env.click();
        const pending=deferred<unknown>();client.settings.mockReturnValueOnce(pending.promise);env.click();await flush();
        const inspect=()=>env.roots[0].querySelector<HTMLButtonElement>('[aria-label="查看完整译文"]')!;
        const reader=env.roots[0].querySelector<HTMLElement>('.fr-image-reader')!;
        const assertReachable=()=>{
            const button=inspect();expect(button.isConnected).toBe(true);expect(button.hidden).toBe(false);
            for(let parent=button.parentElement;parent;parent=parent.parentElement){expect(parent.hidden).not.toBe(true);if(parent.tagName==='DETAILS')expect((parent as HTMLDetailsElement).open).toBe(true);}
        };
        assertReachable();env.dispatch(inspect(),'click');expect(reader.hidden).toBe(false);expect(reader.textContent).toContain('完整译文');
        pending.reject(new Error('disk status failed'));await flush();
        expect(env.button().dataset.phase).toBe('error');assertReachable();expect(reader.hidden).toBe(false);
        env.dispatch(inspect(),'click');expect(reader.hidden).toBe(true);env.dispatch(inspect(),'click');expect(reader.hidden).toBe(false);
        client.settings.mockResolvedValueOnce({success:true,segmentationReady:false});env.click();await flush();
        expect(env.button().dataset.phase).toBe('translated');env.click();expect(reader.hidden).toBe(true);expect(inspect().hidden).toBe(true);
    });
    it('缺CTD探测在关闭再启用后新动作拥有状态，旧就绪回复不抢占新检查',async()=>{
        client.translate.mockResolvedValueOnce(segmentationFallback);const env=setup();env.hover();env.click();await flush();env.click();
        const old=deferred<unknown>(),current=deferred<unknown>();client.settings.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
        env.click();await flush();settings.disableImageTranslator=true;await flush();settings.disableImageTranslator=false;
        env.click();env.click();await flush();expect(client.settings).toHaveBeenCalledTimes(2);
        old.resolve({success:true,segmentationReady:true});await flush();expect(client.translate).toHaveBeenCalledOnce();expect(env.button().dataset.phase).toBe('loading');
        current.resolve({success:true,segmentationReady:false});await flush();expect(client.translate).toHaveBeenCalledOnce();expect(env.button().dataset.phase).toBe('translated');expect(env.bitmap()).toBeFalsy();
    });
    it.each(['reject','reject-value','response-error','empty-error','undefined','missing','malformed'] as const)('缺CTD探测%s保留首因和阅读译文，下一次显式重试仍可恢复缓存',async fault=>{
        client.translate.mockResolvedValueOnce(segmentationFallback);const env=setup();env.hover();env.click();await flush();env.click();
        if(fault==='reject')client.settings.mockRejectedValueOnce(new Error('disk status failed'));
        else if(fault==='reject-value')client.settings.mockRejectedValueOnce('disk status failed');
        else client.settings.mockResolvedValueOnce(fault==='response-error'?{success:false,error:'disk status failed'}:fault==='empty-error'?{success:false,error:''}:fault==='undefined'?undefined:fault==='missing'?{success:true}:{success:true,segmentationReady:'true'});
        env.click();await flush();expect(client.translate).toHaveBeenCalledOnce();expect(env.button().dataset.phase).toBe('error');
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toContain(fault==='reject'||fault==='reject-value'||fault==='response-error'?'disk status failed':fault==='empty-error'||fault==='undefined'?'状态读取失败':'状态无效');
        expect(env.roots[0].querySelector('.fr-image-reader')!.textContent).toContain('完整译文');
        client.settings.mockResolvedValueOnce({success:true,segmentationReady:false});env.click();await flush();
        expect(env.button().dataset.phase).toBe('translated');expect(client.translate).toHaveBeenCalledOnce();expect(env.image.style.opacity).not.toBe('0');
    });
    it('缺CTD探测超时结束等待，迟到就绪不启动管线且可重试',async()=>{
        client.translate.mockResolvedValueOnce(segmentationFallback);const env=setup();env.hover();env.click();await flush();env.click();
        const pending=deferred<unknown>();client.settings.mockReturnValueOnce(pending.promise);env.click();await flush();
        await vi.advanceTimersByTimeAsync(15_000);expect(env.button().dataset.phase).toBe('error');
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toContain('图片分割模型状态读取超时');
        pending.resolve({success:true,segmentationReady:true});await flush();expect(client.translate).toHaveBeenCalledOnce();expect(env.bitmap()).toBeFalsy();
        client.settings.mockResolvedValueOnce({success:true,segmentationReady:false});env.click();await flush();expect(env.button().dataset.phase).toBe('translated');
    });
    it('缺CTD探测等待中被其他图片挤出的结果重入缓存仍遵守六张上限',async()=>{
        client.translate.mockResolvedValueOnce(segmentationFallback);const env=setup();env.hover();env.click();await flush();env.click();
        const pending=deferred<unknown>();client.settings.mockReturnValueOnce(pending.promise);env.click();await flush();
        const others:HTMLImageElement[]=[];
        const toggle=(image:HTMLImageElement)=>{env.dispatch(image,'contextmenu');expect(toggleContextMenuImage(image.src)).toBe(true);};
        for(let index=0;index<6;index++){
            const image=addSecondHoverImage(env,env.image.getBoundingClientRect);image.src+=`?${index}`;others.push(image);
            toggle(image);await flush();toggle(image);
        }
        expect(client.translate).toHaveBeenCalledTimes(7);pending.resolve({success:true,segmentationReady:false});await flush();
        toggle(others[0]);await flush();expect(client.translate).toHaveBeenCalledTimes(8);
    });
    it.each([false,true])('普通Paddle保留原图结果在同状态重复触发时直接复用，缓存=%s',async cache=>{
        settings.useCache=cache;settings.imageTranslationOcrEngine='paddle';
        const create=controlsModule.createImageControls;
        const port=vi.spyOn(controlsModule,'createImageControls').mockImplementation(actions=>create(actions));
        client.translate.mockResolvedValue({image:'',imageUnchanged:true,lines:[{text:'你好',sourceText:'Hello',renderSkipped:true,bbox:{x0:0,y0:0,x1:20,y1:10},backgroundColor:'transparent'}]});
        const env=setup();env.hover();env.click();await flush();const actions=port.mock.calls[0][0];
        for(let index=0;index<3;index++){actions.onPrepare();await flush();}
        expect(client.translate).toHaveBeenCalledOnce();expect(client.prepare).not.toHaveBeenCalled();
        expect(env.button().dataset.phase).toBe('translated');expect(env.image.style.opacity).not.toBe('0');expect(env.bitmap()).toBeFalsy();
        env.image.src='https://example.test/new-source.png';env.dispatch(env.image,'load');actions.onPrepare();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
    });

    it.each(['source','configuration'] as const)('普通Paddle真正空识别显示中性说明并保留原图，恢复缓存零额外OCR且%s变化失效',async change=>{
        settings.imageTranslationOcrEngine='paddle';
        client.translate.mockResolvedValue({image:'',imageUnchanged:true,lines:[]});
        const env=setup();env.hover();env.click();await flush();
        const expectEmpty=()=>{
            expect(env.button().dataset.phase).toBe('translated');
            expect(env.roots[0].querySelector('.fr-image-status')!.textContent).toContain('未检测到文字，已保留原图');
            expect(env.image.style.opacity).not.toBe('0');expect(env.bitmap()).toBeFalsy();expect(env.decoded).toHaveLength(0);
            expect(env.roots[0].querySelector('.fr-image-warning-button')).toBeNull();
        };
        expectEmpty();expect(client.translate).toHaveBeenCalledOnce();expect(client.prepare).not.toHaveBeenCalled();
        env.click();expect(env.button().dataset.phase).toBe('idle');expect(env.image.style.opacity).not.toBe('0');
        env.click();await flush();expectEmpty();expect(client.translate).toHaveBeenCalledOnce();
        env.click();
        if(change==='source') {env.image.src='https://example.test/empty-new-source.png';env.dispatch(env.image,'load');}
        else {settings.to='fr';await flush();}
        env.hover();env.click();await flush();expectEmpty();expect(client.translate).toHaveBeenCalledTimes(2);
        expect(client.prepare).not.toHaveBeenCalled();
    });

    it('大尺寸原图全部保留时不加载缩放译图，提示可阅读且缓存恢复不重译', async () => {
        client.translate.mockResolvedValueOnce({image:'',imageUnchanged:true,lines:[{text:'你好',sourceText:'Hello',renderSkipped:true,bbox:{x0:0,y0:0,x1:20,y1:10},backgroundColor:'transparent'}]});
        const env=setup();Object.defineProperties(env.image,{naturalWidth:{value:6000,configurable:true},naturalHeight:{value:4000,configurable:true}});
        env.hover();env.click();await flush();
        expect(env.button().dataset.phase).toBe('translated');expect(env.bitmap()).toBeFalsy();expect(env.image.style.opacity).not.toBe('0');expect(env.decoded).toHaveLength(0);
        const warning=env.roots[0].querySelector<HTMLButtonElement>('.fr-image-warning-button')!;
        expect(warning.textContent).toBe('文字');
        expect(warning.getAttribute('aria-label')).toBe('已识别文字，原图未改动 · 查看图片文字');
        expect(env.button().textContent).toBe('关闭');
        expect(env.button().getAttribute('aria-label')).toContain('关闭图片翻译提示');
        env.dispatch(warning,'click');const reader=env.roots[0].querySelector<HTMLElement>('.fr-image-reader')!;
        expect(reader.hidden).toBe(false);expect(reader.textContent).toContain('为保留原文，此译文未绘制到图片');
        env.click();expect(env.image.style.opacity).not.toBe('0');env.click();await flush();
        expect(env.image.style.opacity).not.toBe('0');expect(env.bitmap()).toBeFalsy();expect(client.translate).toHaveBeenCalledOnce();
    });
    it('关闭缓存时保留原图的结果可恢复且再次翻译不会复用旧结果',async()=>{
        settings.useCache=false;
        client.translate.mockResolvedValue({image:'',imageUnchanged:true,lines:[{text:'你好',sourceText:'Hello',renderSkipped:true,bbox:{x0:0,y0:0,x1:20,y1:10},backgroundColor:'transparent'}]});
        const env=setup();env.hover();env.click();await flush();expect(env.button().dataset.phase).toBe('translated');
        env.click();expect(env.image.style.opacity).not.toBe('0');env.click();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);expect(env.bitmap()).toBeFalsy();expect(env.image.style.opacity).not.toBe('0');
    });
    it('普通图片所有文字均未变化时仍提供触屏可达的文字入口',async()=>{
        client.translate.mockResolvedValueOnce({image:'',imageUnchanged:true,lines:[{text:'KEEP',sourceText:'KEEP',bbox:{x0:0,y0:0,x1:20,y1:10},backgroundColor:'transparent'}]});
        const env=setup();env.hover();env.click();await flush();env.dispatch(env.image,'pointerout');
        const warning=env.roots[0].querySelector<HTMLButtonElement>('.fr-image-warning-button')!;
        expect(warning.textContent).toBe('文字');expect(warning.title).toContain('已识别文字，原图未改动');expect(warning.getAttribute('aria-label')).toContain('查看图片文字');
        env.dispatch(warning,'click',true,{pointerType:'touch'});const reader=env.roots[0].querySelector<HTMLElement>('.fr-image-reader')!;
        expect(reader.hidden).toBe(false);expect(reader.textContent).toContain('KEEP');
        env.dispatch(warning,'click',true,{pointerType:'touch'});expect(reader.hidden).toBe(false);expect(env.image.style.opacity).not.toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();
    });
    it('保留原图的缓存遇到同 URL 重载或语言变化仍失效',async()=>{
        client.translate.mockResolvedValue({image:'',imageUnchanged:true,lines:[{text:'你好',sourceText:'Hello',renderSkipped:true,bbox:{x0:0,y0:0,x1:20,y1:10},backgroundColor:'transparent'}]});
        const env=setup();env.hover();env.click();await flush();env.click();
        env.dispatch(env.image,'pointerout');vi.advanceTimersByTime(200);env.dispatch(env.image,'load');env.hover();env.click();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);expect(env.image.style.opacity).not.toBe('0');
        env.click();settings.to='fr';env.click();await flush();expect(client.translate).toHaveBeenCalledTimes(3);
        expect(env.image.style.opacity).not.toBe('0');expect(env.bitmap()).toBeFalsy();
    });
    it('保留原图的结果在取消后迟到时不显示提示或文字',async()=>{
        const noPaint={image:'',imageUnchanged:true as const,lines:[{text:'你好',sourceText:'Hello',renderSkipped:true as const,bbox:{x0:0,y0:0,x1:20,y1:10},backgroundColor:'transparent'}]};
        const pending=deferred<typeof noPaint>();client.translate.mockReturnValueOnce(pending.promise);
        const env=setup();env.hover();env.click();await flush();env.click();
        pending.resolve(noPaint);await flush();
        expect(env.button().dataset.phase).toBe('idle');expect(env.image.style.opacity).not.toBe('0');expect(env.bitmap()).toBeFalsy();
        expect(env.roots[0].querySelector('.fr-image-warning-button')).toBeNull();
    });
    it('打开宿主大图后撤下被遮挡的缩略译图与文字面板，关闭后复用同一译图', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        const bitmap = env.bitmap()!;
        const overlay = bitmap.parentElement!;
        const reader = env.roots[0].querySelector<HTMLElement>('.fr-image-reader')!;
        env.dispatch(env.roots[0].querySelector('[aria-label="查看完整译文"]')!, 'click');
        expect(reader.hidden).toBe(false);
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
        document.body.append(dialog);
        Object.assign(document, {elementsFromPoint: vi.fn(() => [dialog, env.image, env.parent, document.body])});
        env.notify('', 'childList'); env.runFrames();
        expect(overlay.style.display).toBe('none');
        expect(env.image.style.opacity).not.toBe('0');
        expect(reader.hidden).toBe(true);
        expect(env.bitmap()).toBe(bitmap);
        dialog.remove();
        Object.assign(document, {elementsFromPoint: vi.fn(() => [env.image, env.parent, document.body])});
        env.notify('', 'childList'); env.runFrames();
        expect(overlay.style.display).toBe('block');
        expect(env.image.style.opacity).toBe('0');
        expect(env.bitmap()).toBe(bitmap);
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it('关闭缓存时仍将当前译图交给点击打开的同源大图，切图立即归还原图', async () => {
        settings.useCache = false;
        const env = setup(); env.hover(); env.click(); await flush();
        const thumbnail = env.bitmap()!;
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
        const preview = addSecondHoverImage(env, () => ({left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400} as DOMRect));
        preview.src = env.image.src;
        dialog.getBoundingClientRect = preview.getBoundingClientRect;
        env.dispatch(env.image, 'click', true, {button: 0});
        dialog.append(preview); document.body.append(dialog);
        Object.assign(document, {elementsFromPoint: () => [preview, dialog, env.image]});
        env.notify('', 'childList'); await flush(); env.runFrames(); env.runFrames();
        const bitmaps = () => Array.from(env.roots[0].querySelectorAll<HTMLImageElement>('.fluent-read-image-translation-bitmap'));
        expect(bitmaps().map(bitmap => bitmap.src)).toEqual([result.image, result.image]);
        expect(bitmaps()[0]).toBe(thumbnail);
        expect(thumbnail.parentElement?.style.display).toBe('none');
        expect(preview.style.opacity).toBe('0');

        preview.src = 'https://example.test/next.png';
        env.notify();
        expect(bitmaps()).toEqual([thumbnail]);
        expect(preview.style.opacity).not.toBe('0');
        dialog.remove();
        Object.assign(document, {elementsFromPoint: () => [env.image]});
        env.notify('', 'childList'); env.runFrames();
        expect(thumbnail.parentElement?.style.display).toBe('block');
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it('等待查看器开场动画后一次性交接，透明手势层和同图节点替换不撤销译图', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
        const preview = addSecondHoverImage(env, env.image.getBoundingClientRect);
        preview.src = env.image.src;
        dialog.getBoundingClientRect = preview.getBoundingClientRect;
        const gesture = document.createElement('div');
        env.extraStyles.set(gesture, {position: 'absolute', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none'});
        const finished = deferred<void>();
        const animation = {playState: 'running', finished: finished.promise, effect: {getComputedTiming: () => ({endTime: 200})}};
        vi.spyOn(dialog, 'getAnimations').mockReturnValue([animation as unknown as Animation]);
        env.dispatch(env.image, 'click', true, {button: 0});
        dialog.append(preview, gesture); document.body.append(dialog);
        Object.assign(document, {elementsFromPoint: () => [gesture, preview, dialog, env.image]});
        env.notify('', 'childList'); await flush(); env.runFrames();
        const previewBitmaps = () => Array.from(env.roots[0].querySelectorAll('.fluent-read-image-translation-bitmap'));
        expect(env.decoded).toHaveLength(2);
        expect(previewBitmaps()).toHaveLength(1);
        expect(preview.style.opacity).not.toBe('0');
        animation.playState = 'finished'; finished.resolve(); await flush(); env.runFrames();
        expect(preview.style.opacity).not.toBe('0');
        env.dispatch(preview, 'load'); env.runFrames();
        expect(previewBitmaps()).toHaveLength(2);
        expect(preview.style.opacity).toBe('0');
        const translated = previewBitmaps()[1];

        const replacement = addSecondHoverImage(env, preview.getBoundingClientRect);
        replacement.src = preview.src;
        preview.replaceWith(replacement);
        Object.assign(document, {elementsFromPoint: () => [gesture, replacement, dialog, env.image]});
        env.notify('', 'childList'); env.dispatch(replacement, 'load');
        expect(previewBitmaps()).toHaveLength(2);
        expect(previewBitmaps()[1]).toBe(translated);
        expect(replacement.style.opacity).toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it.each(['same aspect', 'cropped', 'load error'] as const)('大图切换同媒体地址时复核最终像素比例和加载结果（%s）', async outcome => {
        const env = setup();
        Object.defineProperty(document, 'location', {value: {hostname: 'x.com'}});
        const small = 'https://pbs.twimg.com/media/sample?format=jpg&name=small';
        const large = 'https://pbs.twimg.com/media/sample?format=jpg&name=large';
        env.image.src = small; env.hover(); env.click(); await flush();
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
        const preview = document.createElement('img'); preview.src = small;
        let complete = true, height = 400;
        Object.defineProperties(preview, {currentSrc: {get: () => preview.src}, complete: {get: () => complete},
            naturalWidth: {value: 800}, naturalHeight: {get: () => height}});
        preview.getBoundingClientRect = dialog.getBoundingClientRect = env.image.getBoundingClientRect;
        env.dispatch(env.image, 'click', true, {button: 0});
        dialog.append(preview); document.body.append(dialog);
        Object.assign(document, {elementsFromPoint: () => [preview, dialog]});
        env.notify('', 'childList'); env.dispatch(preview, 'load'); await flush(); env.runFrames();
        expect(preview.style.opacity).toBe('0');

        complete = false; preview.src = large;
        env.notify('src');
        expect(preview.style.opacity).toBe('0');
        complete = true; height = outcome === 'cropped' ? 800 : 400;
        env.dispatch(preview, outcome === 'load error' ? 'error' : 'load');
        if (outcome === 'same aspect') {
            expect(preview.style.opacity).toBe('0');
            // 同地址的下一次真正重载不能被当成上一轮尺寸升级。
            env.dispatch(preview, 'load');
        }
        expect(preview.style.opacity).not.toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it('大图译图解码期间切换配置时保留查看器原图', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
        const preview = addSecondHoverImage(env, env.image.getBoundingClientRect);
        preview.src = env.image.src;
        dialog.getBoundingClientRect = preview.getBoundingClientRect;
        env.setAutoDecode(false);
        env.dispatch(env.image, 'click', true, {button: 0});
        dialog.append(preview); document.body.append(dialog);
        env.notify('', 'childList'); env.runFrames();
        expect(env.decoded).toHaveLength(2);
        settings.to = 'fr';
        env.decoded[1].onload?.(new Event('load'));
        await flush(); env.runFrames();
        expect(env.roots[0].querySelectorAll('.fluent-read-image-translation-bitmap')).toHaveLength(1);
        expect(preview.style.opacity).not.toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it('网页移除并复用缩略图节点时不把原译图交给另一张大图', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
        const preview = addSecondHoverImage(env, env.image.getBoundingClientRect);
        dialog.getBoundingClientRect = preview.getBoundingClientRect;
        env.dispatch(env.image, 'click', true, {button: 0});
        env.image.remove();
        env.image.src = preview.src;
        dialog.append(preview); document.body.append(dialog);
        env.notify('', 'childList'); await flush(); env.runFrames();
        expect(env.bitmap()).toBeFalsy();
        expect(preview.style.opacity).not.toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it.each([['opacity', '0'], ['clipPath', 'inset(50%)']])('查看器祖先通过 %s 隐藏时移除大图译层，原节点重开时复用译图', async (property, hiddenValue) => {
        const env = setup(); env.hover(); env.click(); await flush();
        const thumbnail = env.bitmap()!;
        const wrapper = document.createElement('div');
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
        const preview = addSecondHoverImage(env, env.image.getBoundingClientRect);
        preview.src = env.image.src;
        dialog.getBoundingClientRect = preview.getBoundingClientRect;
        wrapper.append(dialog); dialog.append(preview);
        const wrapperStyle = {opacity: '1', clipPath: 'none'};
        env.extraStyles.set(wrapper, wrapperStyle);
        const bitmaps = () => Array.from(env.roots[0].querySelectorAll('.fluent-read-image-translation-bitmap'));
        const setViewerVisible = (visible: boolean) => {
            Object.assign(wrapperStyle, {opacity: '1', clipPath: 'none', ...(!visible && {[property]: hiddenValue})});
            Object.assign(document, {elementsFromPoint: () => visible ? [preview, dialog, wrapper, document.body] : [document.body]});
        };

        env.dispatch(env.image, 'click', true, {button: 0});
        document.body.append(wrapper);
        setViewerVisible(true);
        env.notify('style'); await flush(); env.runFrames(); env.runFrames();
        expect(bitmaps()).toHaveLength(2);
        setViewerVisible(false);
        env.notify('style'); env.runFrames();
        expect(bitmaps()).toEqual([thumbnail]);
        expect(preview.style.opacity).not.toBe('0');
        expect(thumbnail.parentElement?.style.display).toBe('block');

        env.dispatch(env.image, 'click', true, {button: 0});
        setViewerVisible(true);
        env.notify('style'); await flush(); env.runFrames(); env.runFrames();
        expect(bitmaps()).toHaveLength(2);
        expect(preview.style.opacity).toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it('宿主遮挡期间完成的请求保留结果，遮挡解除前不覆盖页面', async () => {
        const env = setup(); const pending = deferred<typeof result>();
        client.translate.mockReturnValueOnce(pending.promise);
        env.hover(); env.click(); await flush();
        const cover = document.createElement('div'); document.body.append(cover);
        Object.assign(document, {elementsFromPoint: () => [cover, env.image]});
        env.notify('', 'childList'); env.runFrames();
        pending.resolve(result); await flush();
        expect(env.bitmap()!.parentElement!.style.display).toBe('none');
        expect(env.image.style.opacity).not.toBe('0');
        cover.remove(); Object.assign(document, {elementsFromPoint: () => [env.image]});
        env.notify('', 'childList'); env.runFrames();
        expect(env.bitmap()!.parentElement!.style.display).toBe('block');
        expect(env.image.style.opacity).toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it('图片滚出视口时仍可阅读独立文字面板', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        env.dispatch(env.roots[0].querySelector('[aria-label="查看完整译文"]')!, 'click');
        const reader = env.roots[0].querySelector<HTMLElement>('.fr-image-reader')!;
        expect(reader.hidden).toBe(false);
        env.setRect({left:20, top:-300, width:400, height:200, right:420, bottom:-100});
        env.scroll(); env.runFrames();
        expect(env.bitmap()!.parentElement!.style.display).toBe('none');
        expect(reader.hidden).toBe(false);
    });

    it('译图随宿主容器挂载，遮挡时隐藏，布局不再匹配时用同一译图回退', async () => {
        const env = setup();
        const background = env.addBackground();
        env.extraStyles.get(background)!.zIndex = '2';
        Object.defineProperty(background, 'offsetParent', {value: env.parent});
        let localBounds = background.getBoundingClientRect();
        const createElement = vi.mocked(document.createElement);
        const create = createElement.getMockImplementation()!;
        createElement.mockImplementation(((name: string) => {
            const element = create(name);
            if (name === 'div') {
                Object.defineProperty(element, 'offsetParent', {get: () => element.parentElement});
                element.getBoundingClientRect = () => localBounds;
            }
            return element;
        }) as typeof document.createElement);

        env.hover();
        const button = env.button();
        env.dispatch(button, 'click');
        await flush();
        const host = env.parent.querySelector('[data-fluent-read-ui="image-translation-bitmap"]')!;
        const bitmap = env.roots[1].querySelector<HTMLImageElement>('.fluent-read-image-translation-bitmap')!;
        expect(host.parentElement).toBe(env.parent);
        expect(background.nextElementSibling).toBe(host);
        expect((host as HTMLElement).style.zIndex).toBe('2');
        expect(env.roots[0].querySelector('.fluent-read-image-translation-bitmap')).toBeNull();
        expect(background.style.opacity).toBe('0');

        const originalBounds = localBounds;
        localBounds = {...localBounds, top: -300, bottom: -100};
        env.setRect(localBounds);
        env.scroll(); env.runFrames();
        expect(background.style.opacity).toBe('0');
        expect(bitmap.style.visibility).toBe('visible');
        expect(env.roots[0].querySelector<HTMLElement>('.fluent-read-image-translation-overlay')?.style.display).toBe('none');
        localBounds = originalBounds;
        env.setRect(originalBounds);
        env.scroll(); env.runFrames();

        const cover = document.createElement('div');
        document.body.append(cover);
        Object.assign(document, {elementsFromPoint: () => [cover, background]});
        env.scroll(); env.runFrames();
        expect(bitmap.style.visibility).toBe('hidden');
        expect(background.style.opacity).not.toBe('0');
        cover.remove();
        Object.assign(document, {elementsFromPoint: () => [background]});
        localBounds = {...localBounds, width: localBounds.width + 20};
        env.scroll(); env.runFrames();
        expect(host.isConnected).toBe(false);
        expect(env.roots[0].querySelector('.fluent-read-image-translation-bitmap')).toBe(bitmap);
        expect(bitmap.style.visibility).toBe('visible');
        expect(background.style.opacity).toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();

        env.dispatch(button, 'click');
        expect(bitmap.isConnected).toBe(false);
        expect(background.style.opacity).not.toBe('0');
    });

    it('变换译图复用原生参考盒，失败布局不反复插入，样式改变后恢复且仍使用同一译图', async () => {
        const env = setup();
        const style = env.imageStyle as unknown as Record<string, unknown>;
        Object.assign(style, {transform: 'matrix(1, 0.1, 0, 1, 0, 0)', width: '380px', height: '184px', boxSizing: 'content-box',
            transformOrigin: '200px 100px', transformBox: 'content-box', getPropertyValue: (property: string) =>
                String(style[property.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] || '')});
        const offsetParent = document.body;
        const typed = vi.fn((property: string) => property === 'transform-origin' ? '50% 50%' : property.startsWith('border-') ? '2px' : undefined);
        Object.defineProperties(env.image, {offsetParent: {value: offsetParent}, offsetLeft: {value: 20}, offsetTop: {value: 40},
            computedStyleMap: {value: () => ({get: typed})}});
        let matches = true;
        const hosts: HTMLElement[] = [], createElement = vi.mocked(document.createElement), create = createElement.getMockImplementation()!;
        createElement.mockImplementation(((name: string) => {
            const element = create(name);
            if (name === 'div') {
                hosts.push(element);
                Object.defineProperty(element, 'offsetParent', {get: () => offsetParent});
                element.getBoundingClientRect = () => ({...env.image.getBoundingClientRect(), width: matches ? 400 : 420});
            }
            return element;
        }) as typeof document.createElement);
        env.hover(); const button = env.button(); env.dispatch(button, 'click'); await flush();
        const host = env.parent.querySelector<HTMLElement>('[data-fluent-read-ui="image-translation-bitmap"]')!;
        const bitmap = env.roots[1].querySelector<HTMLElement>('.fluent-read-image-translation-bitmap')!;
        expect(host.style.getPropertyValue('transform-origin')).toBe('50% 50%');
        expect(host.style.left).toBe('20px'); expect(host.style.top).toBe('40px');
        expect(bitmap.style.getPropertyValue('border-left-width')).toBe('4.001px');
        expect(env.image.style.opacity).toBe('0');
        const cover = document.createElement('div'); document.body.append(cover);
        Object.assign(document, {elementsFromPoint: () => [cover, env.image]});
        env.scroll(); env.runFrames();
        expect(bitmap.style.visibility).toBe('visible'); expect(env.image.style.opacity).toBe('0');
        expect(env.roots[0].querySelector<HTMLElement>('.fluent-read-image-translation-overlay')!.style.display).toBe('none');
        cover.remove(); Object.assign(document, {elementsFromPoint: () => [env.image]});
        matches = false; env.notify('style'); env.runFrames();
        expect(host.isConnected).toBe(false); expect(bitmap.style.visibility).toBe('hidden');
        expect(env.image.style.opacity).not.toBe('0');
        const failedCount = hosts.filter(node => node.dataset.fluentReadUi === 'image-translation-bitmap').length;
        for (let frame = 0; frame < 5; frame++) {env.notify('class'); env.runFrames();}
        expect(hosts.filter(node => node.dataset.fluentReadUi === 'image-translation-bitmap')).toHaveLength(failedCount);
        const warning = env.roots[0].querySelector<HTMLElement>('.fr-image-warning-button')!;
        expect(warning.title).toContain('当前布局无法覆盖'); env.dispatch(warning, 'click');
        expect(env.roots[0].querySelector<HTMLElement>('.fr-image-reader')!.hidden).toBe(false);
        expect(env.roots[0].querySelector('.fr-image-reader')!.textContent).toContain('完整译文');
        matches = true; style.transform = 'matrix(1, 0.2, 0, 1, 0, 0)'; env.notify('style'); env.runFrames();
        const replacement = env.parent.querySelector<HTMLElement>('[data-fluent-read-ui="image-translation-bitmap"]')!;
        expect(replacement).not.toBe(host); expect(bitmap.style.visibility).toBe('visible'); expect(env.image.style.opacity).toBe('0');
        expect(warning.hidden).toBe(true); expect(client.translate).toHaveBeenCalledOnce();
        unmountImageTranslator(); expect(replacement.isConnected).toBe(false); expect(env.image.style.opacity).not.toBe('0');
    });

    it('静态裁切祖先阻止变换译图接管，定位容器恢复后沿用已有位图且可还原', async () => {
        const env = setup();
        const style = env.imageStyle as unknown as Record<string, unknown>;
        Object.assign(style, {transform: 'matrix(1, 0.1, 0, 1, 0, 0)', width: '380px', height: '184px', boxSizing: 'content-box',
            getPropertyValue: (property: string) => String(style[property.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] || '')});
        let offsetParent = document.body;
        Object.defineProperties(env.image, {offsetParent: {get: () => offsetParent}, offsetLeft: {value: 20}, offsetTop: {value: 40}});
        env.parent.getBoundingClientRect = () => env.image.getBoundingClientRect();
        Object.defineProperties(env.parent, {clientLeft: {value: 0}, clientWidth: {value: 400}, clientTop: {value: 0}, clientHeight: {value: 200}});
        const createElement = vi.mocked(document.createElement), create = createElement.getMockImplementation()!;
        createElement.mockImplementation(((name: string) => {
            const element = create(name);
            if (name === 'div') {
                Object.defineProperty(element, 'offsetParent', {get: () => offsetParent});
                element.getBoundingClientRect = () => env.image.getBoundingClientRect();
            }
            return element;
        }) as typeof document.createElement);
        env.hover(); const button = env.button(); env.dispatch(button, 'click'); await flush();
        const host = env.parent.querySelector<HTMLElement>('[data-fluent-read-ui="image-translation-bitmap"]')!;
        const bitmap = env.roots[1].querySelector<HTMLElement>('.fluent-read-image-translation-bitmap')!;
        expect(host.isConnected).toBe(true); expect(env.image.style.opacity).toBe('0');
        env.parentStyle.overflowX = 'hidden'; env.notify('style'); env.runFrames();
        expect(host.isConnected).toBe(false); expect(bitmap.style.visibility).toBe('hidden');
        expect(env.image.style.opacity).not.toBe('0');
        const warning = env.roots[0].querySelector<HTMLElement>('.fr-image-warning-button')!;
        expect(warning.hidden).toBe(false); env.dispatch(warning, 'click');
        expect(env.roots[0].querySelector('.fr-image-reader')!.textContent).toContain('完整译文');
        offsetParent = env.parent; env.notify('style'); env.runFrames();
        const replacement = env.parent.querySelector<HTMLElement>('[data-fluent-read-ui="image-translation-bitmap"]')!;
        expect(replacement.isConnected).toBe(true); expect(bitmap.style.visibility).toBe('visible');
        expect(env.image.style.opacity).toBe('0'); expect(warning.hidden).toBe(true);
        expect(client.translate).toHaveBeenCalledOnce();
        env.dispatch(button, 'click');
        expect(replacement.isConnected).toBe(false); expect(bitmap.isConnected).toBe(false);
        expect(env.image.style.opacity).not.toBe('0');
    });

    it.each(['fixed', 'sticky'])('不支持的 %s 变换保留原图和译文入口，移除变换后直接恢复缓存译图', async position => {
        const env = setup(); Object.assign(env.imageStyle, {position, transform: 'rotate(10deg)'});
        Object.defineProperty(env.image, 'offsetParent', {value: env.parent});
        env.hover(); env.click(); await flush();
        const bitmap = env.bitmap() as HTMLElement;
        expect(bitmap.style.visibility).toBe('hidden'); expect(env.image.style.opacity).not.toBe('0');
        expect(env.roots[0].querySelector('.fr-image-warning-button')!.getAttribute('aria-label')).toContain('当前布局无法覆盖');
        Object.assign(env.imageStyle, {transform: 'matrix(0.9, 0, 0, 0.9, 10, 20)'}); env.notify('style'); env.runFrames();
        expect(bitmap.style.visibility).toBe('visible'); expect(env.image.style.opacity).toBe('0');
        Object.assign(env.imageStyle, {transform: 'none'}); env.notify('style'); env.runFrames();
        expect(bitmap.style.visibility).toBe('visible'); expect(env.image.style.opacity).toBe('0'); expect(client.translate).toHaveBeenCalledOnce();
    });

    it('翻译后离开图片隐藏操作条，回到译图恢复入口且不重复翻译', async () => {
        const env = setup();env.hover();env.click();await flush();
        const controls = env.button().closest<HTMLElement>('.fr-image-controls')!;
        const bitmap = env.bitmap();
        env.dispatch(env.image,'pointerout');expect(controls.hidden).toBe(true);expect(env.bitmap()).toBe(bitmap);
        env.hover();expect(controls.hidden).toBe(false);
        env.dispatch(env.image,'pointerout');
        const host = document.getElementById('fluent-read-image-translation-root')!;
        env.dispatch(host,'pointerover',true,{clientX:40,clientY:220});expect(controls.hidden).toBe(false);
        env.dispatch(host,'pointermove',true,{clientX:40,clientY:220});env.runFrames();expect(controls.hidden).toBe(false);
        env.dispatch(host,'pointermove',true,{clientX:220,clientY:120});env.runFrames();expect(controls.hidden).toBe(true);
        env.dispatch(host,'pointermove',true,{clientX:40,clientY:220});env.runFrames();expect(controls.hidden).toBe(false);
        env.dispatch(document.body,'pointerover');expect(controls.hidden).toBe(true);
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it('本地失败提供设置导航，用户修改图片服务后重试使用新配置', async () => {
        settings.imageTranslationService = 'localTranslation';
        client.translate.mockRejectedValueOnce(createImageTranslationFailure('图片第 2 段文字翻译失败：旧文案',{errorCode:'language'}));
        const env=setup();env.hover();env.click();await flush();
        const feedback = env.roots[0].querySelector<HTMLElement>('.fr-image-feedback')!;
        expect(feedback.querySelector('[role=status]')!.textContent).toBe('本地模型不支持此语言方向');
        expect(feedback.querySelector('[role=status]')!.textContent).not.toContain('第 2 段');
        env.dispatch(feedback.querySelector('.fr-image-model-settings')!,'click');await flush();
        expect(client.settings).toHaveBeenLastCalledWith({type:'openOptionsPage',section:'settings-services',service:'localTranslation'});
        env.dispatch(feedback.querySelector('.fr-image-service-settings')!,'click');await flush();
        expect(client.settings).toHaveBeenLastCalledWith({type:'openOptionsPage',section:'settings-image-translation'});
        expect(settings.imageTranslationService).toBe('localTranslation');expect(client.translate).toHaveBeenCalledOnce();
        settings.imageTranslationService='microsoft';env.click();await flush();expect(env.button().dataset.phase).toBe('translated');
        expect(client.translate).toHaveBeenCalledTimes(2);expect(feedback.hidden).toBe(true);
    });

    it('打开设置失败保留原图并提供手动入口，卸载后的导航失败不重建控件', async () => {
        client.translate.mockRejectedValueOnce(createImageTranslationFailure('not downloaded',{errorCode:'notDownloaded'}));
        const env=setup();env.hover();env.click();await flush();
        client.settings.mockResolvedValueOnce({success:false});
        const button = env.roots[0].querySelector('.fr-image-model-settings')!;env.dispatch(button,'click');await flush();
        expect(env.roots[0].querySelector('[role=status]')!.textContent).toContain('扩展菜单');expect(env.bitmap()).toBeNull();
        const pending = deferred<unknown>();client.settings.mockReturnValueOnce(pending.promise);env.dispatch(button,'click');
        unmountImageTranslator();pending.reject(new Error('context invalidated'));await flush();expect(document.getElementById('fluent-read-image-translation-root')).toBeNull();
    });

    it('重复挂载不重复订阅，关闭错误入口归还状态和观察器且可重新悬停', async () => {
        const env = setup(), subscriptions = configNotifications.size;
        mountImageTranslator(); expect(configNotifications.size).toBe(subscriptions);
        client.translate.mockRejectedValueOnce(new Error('temporary failure')); env.hover(); env.click(); await flush();
        const dismiss = env.roots[0].querySelector('.fr-image-dismiss')!;
        env.dispatch(dismiss, 'click'); expect(env.button()).toBeNull(); expect(env.bitmap()).toBeNull();
        expect(env.observers[0].disconnect).toHaveBeenCalled(); expect(env.image.style.opacity).not.toBe('0');
        env.hover(); expect(env.button()).not.toBeNull(); env.click(); await flush();
        expect(env.bitmap()).not.toBeNull();
    });

    it('不同图片的译文阅读器互斥，关闭后再次打开仍可读完整译文', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        const one = env.roots[0].querySelector('[aria-label="查看完整译文"]')!;
        env.dispatch(one, 'click');
        const firstReader = env.roots[0].querySelector('.fr-image-reader') as HTMLElement;
        expect(firstReader.hidden).toBe(false);
        const second = addSecondHoverImage(env, env.image.getBoundingClientRect);
        env.dispatch(env.image, 'pointerout'); env.dispatch(second, 'pointerover'); vi.advanceTimersByTime(600);
        env.dispatch(env.roots[0].querySelectorAll('.fluent-read-image-translation-button')[1], 'click'); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        const buttons = env.roots[0].querySelectorAll('[aria-label="查看完整译文"]');
        env.dispatch(buttons[1], 'click');
        const readers = env.roots[0].querySelectorAll('.fr-image-reader') as unknown as HTMLElement[];
        expect(readers[0].hidden).toBe(true); expect(readers[1].hidden).toBe(false);
        env.dispatch(buttons[1], 'click'); expect(readers[1].hidden).toBe(true);
        env.dispatch(one, 'click'); expect(firstReader.hidden).toBe(false);
        expect(firstReader.textContent).toContain('完整译文');
    });

    it('阅读入口替换后旧卸载不能撤销新入口，当前入口撤销后不再响应提示',()=>{
        const create=controlsModule.createImageControls;
        const port=vi.spyOn(controlsModule,'createImageControls').mockImplementation(actions=>create(actions));
        const env=setup();env.hover();const warning=port.mock.calls[0][0].onWarning!;
        const event={isTrusted:true} as MouseEvent,old=vi.fn(()=>true),current=vi.fn(()=>true);
        warning(event);expect(old).not.toHaveBeenCalled();
        const stopOld=registerMangaReadingOpener(old);warning(event);expect(old).toHaveBeenCalledWith(event);
        const stopCurrent=registerMangaReadingOpener(current);stopOld();warning(event);expect(current).toHaveBeenCalledOnce();
        stopCurrent();warning(event);expect(current).toHaveBeenCalledOnce();
    });
    it('迟到控件回调在卸载后不能重建状态、启动识别或读取器', async () => {
        const create = controlsModule.createImageControls;
        const port = vi.spyOn(controlsModule, 'createImageControls').mockImplementation(actions => create(actions));
        const env = setup(); env.hover(); const actions = port.mock.calls[0][0]; unmountImageTranslator();
        actions.onAction(); actions.onPrepare(); actions.onDismiss?.(); actions.onInspect?.(); await flush();
        expect(client.translate).not.toHaveBeenCalled(); expect(env.bitmap()).toBeNull(); expect(env.button()).toBeNull();
    });

    it.each([{theme: 'dark', matches: false, expected: 'dark'}, {theme: 'light', matches: true, expected: 'light'},
        {theme: 'auto', matches: true, expected: 'dark'}, {theme: 'auto', matches: false, expected: 'light'},
        {theme: 'auto', matches: undefined, expected: 'light'}] as const)(
        '阅读器主题 $theme 跟随媒体查询 $matches', ({theme, matches, expected}) => {
            const env = setup(); settings.theme = theme;
            if (matches !== undefined) Object.assign(env.windowObject, {matchMedia: () => ({matches})});
            env.hover(); expect((env.roots[0].querySelector('.fr-image-reader') as HTMLElement).dataset.theme).toBe(expected);
        },
    );

    it('没有 ResizeObserver 时仍随滚动更新，默认透明度与零布局尺寸安全回退', async () => {
        const env = setup(); vi.stubGlobal('ResizeObserver', undefined);
        env.imageStyle.opacity = ''; env.parentStyle.opacity = '';
        Object.defineProperties(env.parent, {offsetWidth: {value: 0}, offsetHeight: {value: 0}, clientLeft: {value: 0}, clientTop: {value: 0}, clientWidth: {value: 500}, clientHeight: {value: 300}});
        env.parentStyle.overflowX = 'hidden'; env.parentStyle.overflowY = 'hidden';
        env.parent.getBoundingClientRect = () => ({left: 0, top: 0, right: 500, bottom: 300, width: 500, height: 300}) as DOMRect;
        env.hover(); env.click(); await flush(); expect(env.bitmap()).not.toBeNull();
        expect(env.resizeObservers).toHaveLength(0); env.scroll(); env.runFrames();
        expect(env.bitmap()).not.toBeNull(); expect(env.image.style.opacity).toBe('0');
    });

    it('等待原图的 load 没有像素时报告加载错误，不发请求且可主动重试', async () => {
        const env = setup(); Object.defineProperties(env.image, {complete: {value: false, configurable: true}, naturalWidth: {value: 0, configurable: true}});
        env.hover(); env.click(); await flush(); env.dispatch(env.image, 'load'); await flush();
        expect(client.translate).not.toHaveBeenCalled(); expect(env.button().dataset.phase).toBe('error');
        Object.defineProperties(env.image, {complete: {value: true, configurable: true}, naturalWidth: {value: 400, configurable: true}});
        env.click(); await flush(); expect(client.translate).toHaveBeenCalledOnce();
    });

    it('角色与思考设置改变使译图身份失效，不复用其他语义的缓存', async () => {
        const env = setup(); settings.modelThinking = undefined as never; settings.system_role = undefined as never; settings.user_role = undefined as never;
        settings.customModel = {google: 'custom-model'}; settings.model = {google: 'model'};
        env.hover(); env.click(); await flush(); env.click();
        settings.modelThinking = {google: {'model': true, 'custom-model': false}};
        settings.system_role = {google: 'first role'}; settings.user_role = {google: 'first prompt'};
        env.click(); await flush(); expect(client.translate).toHaveBeenCalledTimes(2); env.click();
        settings.system_role.google = 'new role'; env.click(); await flush(); expect(client.translate).toHaveBeenCalledTimes(3);
        settings.modelThinking = undefined as never; settings.system_role = undefined as never; settings.user_role = undefined as never;
    });

    it('不可信移出、触摸移动和关闭悬浮不触发读取，非元素与 body 命中不扫描整页', () => {
        const env = setup(); env.hover(); env.dispatch(env.image, 'pointerout', false); vi.advanceTimersByTime(200);
        expect(env.button()).not.toBeNull();
        env.dispatch(document as never, 'pointerover'); env.dispatch(document.body, 'pointerover');
        const queries = vi.spyOn(document, 'querySelectorAll');
        env.dispatch(document.body, 'pointermove', true, {pointerType: 'touch'}); env.runFrames();
        settings.imageTranslationHoverEnabled = false;
        env.dispatch(env.image, 'pointermove'); env.runFrames(); vi.advanceTimersByTime(600);
        expect(client.translate).not.toHaveBeenCalled(); expect(queries).not.toHaveBeenCalled();
    });

    it.each(['on', 'disableImageTranslator'] as const)('通过 %s 关闭图片翻译时指针和右键不扫描候选', option => {
        settings[option] = option === 'disableImageTranslator';
        const env = setup();
        env.dispatch(env.parent, 'pointerover', true, {clientX: 50, clientY: 80});
        env.dispatch(env.parent, 'pointermove', true, {clientX: 50, clientY: 80});
        env.dispatch(env.parent, 'contextmenu', true, {clientX: 50, clientY: 80});
        expect(env.windowObject.requestAnimationFrame).not.toHaveBeenCalled();
        expect(env.imageQuery).not.toHaveBeenCalled();
        expect(toggleContextMenuImage(env.image.src)).toBe(false);
    });

    it('已有译图的入口切回时立即显示，不重复等待、请求或创建观察器', async () => {
        const env = setup(); env.hover(); env.click(); await flush(); const first = env.button();
        const second = addSecondHoverImage(env, env.image.getBoundingClientRect);
        env.dispatch(second, 'pointerover'); vi.advanceTimersByTime(600);
        const observed = env.resizeObservers.length;
        env.dispatch(env.image, 'pointerover'); expect(env.button()).toBe(first); expect(env.resizeObservers).toHaveLength(observed);
        expect(client.translate).toHaveBeenCalledOnce(); expect(env.bitmap()).not.toBeNull();
    });

    it('读取 PNG 期间取消不启动后台，迟到结果不覆盖原图且可正常重试', async () => {
        const env = setup(); env.setAutoEncode(false); env.hover(); env.click(); await flush();
        expect(env.button().textContent).toContain('取消'); expect(client.translate).not.toHaveBeenCalled();
        expect(env.canvases[0]).toMatchObject({width: 400, height: 200});
        expect(env.image.style.opacity).not.toBe('0');
        env.click(); await flush();
        expect(env.canvases[0]).toMatchObject({width: 0, height: 0});
        env.pendingPng.shift()!(new Blob(['late'])); await flush();
        expect(env.readers).toHaveLength(0); expect(env.bitmap()).toBeNull(); expect(client.translate).not.toHaveBeenCalled();
        expect(env.image.src).toBe('https://example.test/source.png');
        env.setAutoEncode(true); env.click(); await flush();
        expect(client.translate).toHaveBeenCalledOnce(); expect(env.bitmap()).not.toBeNull();
    });

    it.each(['换图', '卸载'])('读取 PNG 期间%s会释放画布且迟到结果不能发往后台', async action => {
        const env = setup(); env.setAutoEncode(false); env.hover(); env.click(); await flush();
        expect(env.pendingPng).toHaveLength(1);
        if (action === '换图') {env.image.src = 'https://example.test/next.png'; env.notify(); env.runFrames();}
        else unmountImageTranslator();
        await flush(); env.pendingPng.shift()!(new Blob(['late'])); await flush();
        expect(env.canvases[0]).toMatchObject({width: 0, height: 0}); expect(env.readers).toHaveLength(0);
        expect(client.translate).not.toHaveBeenCalled(); expect(env.image.style.opacity).not.toBe('0');
    });






    it('宿主持续移除 UI 根时停止恢复循环，归还原图且允许新的主动悬停', async () => {
        const env = setup(); const background = env.addBackground();
        env.hover(); env.click(); await flush();
        expect(background.style.opacity).toBe('0');
        const host = env.image.ownerDocument.getElementById('fluent-read-image-translation-root')!;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            host.remove(); env.notify('', 'childList'); env.runFrames();
            expect(host.isConnected).toBe(attempt < 2);
        }
        expect(background.style.opacity).not.toBe('0');
        expect(env.observers[0].disconnect).toHaveBeenCalled();
        const frames = env.windowObject.requestAnimationFrame.mock.calls.length;
        env.scroll(); env.runFrames();
        expect(env.windowObject.requestAnimationFrame).toHaveBeenCalledTimes(frames);
        env.hover();
        expect(env.image.ownerDocument.getElementById('fluent-read-image-translation-root')).not.toBeNull();
    });
    it('通过配置仓库通知即时更新品牌提示，不依赖配置对象的 Vue 响应式代理', () => {
        const env = setup(); env.hover();
        expect(env.button().title).toBe('流畅阅读 · 翻译图片');
        toRaw(settings).uiLanguage = 'en-US';
        configNotifications.forEach(notify => notify());
        expect(env.button().title).toBe('FluentRead · Translate image');
        expect(env.button().getAttribute('aria-label')).toBe(env.button().title);
        configNotifications.forEach(notify => notify());
        expect(env.button().title).toBe('FluentRead · Translate image');
        toRaw(settings).uiLanguage = 'zh-CN';
        configNotifications.forEach(notify => notify());
        expect(env.button().title).toBe('流畅阅读 · 翻译图片');
        expect(env.button().getAttribute('aria-label')).toBe(env.button().title);
        unmountImageTranslator(); expect(configNotifications.size).toBe(0);
    });

    it.each(['html', 'body-quirks', 'body-propagated'])('整页滚动 %s 后入口、加载和译图仍在视口内', async (mode) => {
        const env = setup();
        const doc = env.image.ownerDocument;
        const root = mode === 'html' ? doc.documentElement : doc.body;
        Object.defineProperty(doc, 'scrollingElement', {value: mode === 'body-quirks' ? doc.body : doc.documentElement});
        env.extraStyles.set(root, {overflowX: 'auto', overflowY: 'scroll', opacity: '1'});
        root.getBoundingClientRect = () => ({left: 0, top: -2622, width: 1000, height: 800, right: 1000, bottom: -1822}) as DOMRect;
        Object.defineProperties(root, {offsetWidth: {value: 1000}, offsetHeight: {value: 800}, clientWidth: {value: 1000}, clientHeight: {value: 800}, clientLeft: {value: 0}, clientTop: {value: 0}});
        const background = env.addBackground();
        const pending = deferred<typeof result>(); client.translate.mockReturnValue(pending.promise);
        env.hover();
        const overlay = env.roots[0].querySelector('.fluent-read-image-translation-overlay') as HTMLElement;
        expect(overlay.style.display).toBe('block');
        env.click(); await flush();
        expect(env.button().dataset.phase).toBe('loading');
        expect((env.roots[0].querySelector('.fr-image-feedback') as HTMLElement).hidden).toBe(false);
        expect(background.style.opacity).not.toBe('0');
        pending.resolve(result); await flush();
        expect(overlay.style.display).toBe('block');
        expect(overlay.style.clipPath).toBe('inset(0px 0px 0px 0px)');
        expect(env.bitmap()?.isConnected).toBe(true);
        expect(background.style.opacity).toBe('0');
        env.click(); expect(background.style.opacity).not.toBe('0');
    });

    it('译图在视口外完成时保留原图，重入视口再交接；宿主移除 UI 根节点后恢复挂载', async () => {
        const env = setup(); const background = env.addBackground();
        const pending = deferred<typeof result>(); client.translate.mockReturnValue(pending.promise);
        env.hover(); env.click(); await flush();
        env.setRect({left: 20, top: -400, width: 400, height: 200, right: 420, bottom: -200});
        pending.resolve(result); await flush();
        expect(background.style.opacity).not.toBe('0');
        env.setRect({left: 20, top: 40, width: 400, height: 200, right: 420, bottom: 240});
        env.scroll(); env.runFrames();
        expect(background.style.opacity).toBe('0');
        const host = env.image.ownerDocument.getElementById('fluent-read-image-translation-root')!;
        host.remove(); env.scroll(); env.runFrames();
        expect(host.isConnected).toBe(true); expect(env.bitmap()?.isConnected).toBe(true);
        env.setRect({left: 20, top: -400, width: 400, height: 200, right: 420, bottom: -200});
        env.scroll(); env.runFrames(); expect(background.style.opacity).not.toBe('0');
    });

    it('空闲不观察整页，首个覆盖层启用观察，移除后断开且下次悬停可重新启用', () => {
        const env = setup();
        expect(env.observers).toHaveLength(0);
        env.hover();
        expect(env.observers).toHaveLength(1);
        env.image.remove();
        env.notify('', 'childList');
        expect(env.observers[0].disconnect).toHaveBeenCalledOnce();
        env.parent.appendChild(env.image);
        env.hover();
        expect(env.observers).toHaveLength(2);
    });

    it('合成与触屏悬浮不创建入口，合成点击不能触发识别；小图不分配状态', async () => {
        const env = setup();
        env.dispatch(env.image, 'pointerover', false);
        env.dispatch(env.image, 'pointerover', true, {pointerType: 'touch'});
        expect(env.roots).toHaveLength(0);
        env.setRect({left: 0, top: 0, width: 20, height: 20, right: 20, bottom: 20}); env.hover();
        expect(env.roots).toHaveLength(0);
        env.setRect({left: 20, top: 40, width: 400, height: 200, right: 420, bottom: 240}); env.hover();
        env.click(false); await flush();
        expect(client.translate).not.toHaveBeenCalled();
        expect(env.image.ownerDocument.getElementById('fluent-read-image-translation-root')!.shadowRoot).toBeNull();
    });

    it('翻译、恢复、悬浮状态卸载后再翻译直接复用译图，保留原 src 与 srcset', async () => {
        const env = setup();
        const source = env.image.getAttribute('src');
        const sourceSet = env.image.getAttribute('srcset');
        env.hover(); env.click(); await flush();
        expect(env.bitmap()).toBe(env.decoded[0]);
        expect(env.button().dataset.phase).toBe('translated');
        expect(env.image.getAttribute('src')).toBe(source);
        expect(env.image.getAttribute('srcset')).toBe(sourceSet);
        env.click(); expect(env.bitmap()).toBeNull();
        env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(200);
        expect(env.roots[0].querySelector('.fluent-read-image-translation-button')).toBeNull();
        env.hover(); env.click(); await flush();
        expect(env.bitmap()).toBe(env.decoded[0]);
        expect(client.translate).toHaveBeenCalledOnce();
        expect(env.draw).toHaveBeenCalledOnce();
    });

    it('透明译图完整替代原图且保持原透明度、背景和边框，恢复时归还原样式优先级', async () => {
        const env = setup();
        env.image.style.setProperty('opacity', '0.65', 'important');
        env.image.style.setProperty('transition', 'opacity 2s ease', 'important');
        Object.assign(env.imageStyle, {backgroundColor: 'rgb(255, 255, 255)', borderLeftColor: 'rgb(255, 0, 0)', borderLeftStyle: 'solid'});
        env.hover(); env.click(); await flush();
        const bitmap = env.bitmap() as HTMLImageElement;
        expect(env.image.style.opacity).toBe('0');
        expect(env.image.style.getPropertyPriority('opacity')).toBe('important');
        expect(env.image.style.getPropertyValue('transition-property')).toBe('none');
        expect(bitmap.style.opacity).toBe('0.65'); expect(bitmap.parentElement!.style.display).toBe('block');
        expect(bitmap.style.backgroundColor).toBe('rgb(255, 255, 255)'); expect(bitmap.style.borderLeftColor).toBe('rgb(255, 0, 0)');
        expect(bitmap.style.borderLeftStyle).toBe('solid');
        env.hover(); expect(env.bitmap()).toBe(bitmap); expect(bitmap.parentElement!.style.display).toBe('block');
        env.image.style.color = 'blue'; env.click();
        expect(env.image.style.opacity).toBe('0.65'); expect(env.image.style.getPropertyPriority('opacity')).toBe('important');
        expect(env.image.style.transition).toBe('opacity 2s ease'); expect(env.image.style.getPropertyPriority('transition')).toBe('important');
        expect(env.image.style.color).toBe('blue');
    });

    it('换图、同 URL 重载和卸载时还原原图，不留下空 style 属性', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        expect(env.image.style.opacity).toBe('0');
        env.image.src = 'https://example.test/replaced.png'; env.notify();
        expect(env.image.hasAttribute('style')).toBe(false);
        env.dispatch(env.image, 'load'); // 替换图先完成首次加载，下面的 load 才是同地址重载。
        env.click(); await flush(); expect(env.image.style.opacity).toBe('0');
        env.dispatch(env.image, 'load'); expect(env.image.hasAttribute('style')).toBe(false);
        env.click(); await flush(); unmountImageTranslator();
        expect(env.image.hasAttribute('style')).toBe(false); expect(env.image.src).toBe('https://example.test/replaced.png');
    });

    it('原图仅声明 transition longhand 时也保留原声明和优先级', async () => {
        const env = setup();
        env.image.style.setProperty('transition-property', 'opacity', 'important');
        env.image.style.setProperty('transition-duration', '2s');
        env.hover(); env.click(); await flush(); env.click();
        expect(env.image.style.getPropertyValue('transition-property')).toBe('opacity');
        expect(env.image.style.getPropertyPriority('transition-property')).toBe('important');
        expect(env.image.style.getPropertyValue('transition-duration')).toBe('2s');
    });

    it.each([null, '', 'border-radius:6px', 'opacity:.65!important;transition:opacity 2s ease'])(
        '原始行内样式未被网站更新时按原始属性恢复（%s）', async original => {
            const env = setup();
            if (original === null) env.image.removeAttribute('style');
            else env.image.setAttribute('style', original);
            env.hover(); env.click(); await flush();
            expect(env.image.style.opacity).toBe('0');
            env.click();
            expect(env.image.getAttribute('style')).toBe(original);
        },
    );

    it('还原原图时保留网站更新的过渡时长及其他行内样式', async () => {
        const env = setup();
        env.image.style.setProperty('opacity', '0.65', 'important');
        env.image.style.setProperty('transition-property', 'opacity');
        env.image.style.setProperty('transition-duration', '2s');
        env.hover(); env.click(); await flush();
        expect(env.image.style.opacity).toBe('0');
        env.image.style.setProperty('transition-duration', '900ms', 'important');
        env.image.style.setProperty('color', 'blue');
        env.click();
        expect(env.image.style.getPropertyValue('opacity')).toBe('0.65');
        expect(env.image.style.getPropertyPriority('opacity')).toBe('important');
        expect(env.image.style.getPropertyValue('transition-property')).toBe('opacity');
        expect(env.image.style.getPropertyValue('transition-duration')).toBe('900ms');
        expect(env.image.style.getPropertyPriority('transition-duration')).toBe('important');
        expect(env.image.style.color).toBe('blue');
    });

    it('网站接管过渡属性时只归还仍由扩展持有的透明度', async () => {
        const env = setup();
        env.image.style.opacity = '0.75';
        env.hover(); env.click(); await flush();
        expect(env.image.style.opacity).toBe('0');
        env.image.style.setProperty('transition-property', 'transform', 'important');
        env.click();
        expect(env.image.style.opacity).toBe('0.75');
        expect(env.image.style.getPropertyValue('transition-property')).toBe('transform');
        expect(env.image.style.getPropertyPriority('transition-property')).toBe('important');
    });

    it('宿主修改 opacity 或 transition 时只归还仍属于自己的属性，不覆盖新样式', async () => {
        const env = setup(); env.image.style.setProperty('opacity', '0.8');
        env.hover(); env.click(); await flush();
        env.image.style.setProperty('opacity', '0.25'); env.image.style.setProperty('transition', 'color 1s');
        env.notify('style'); env.runFrames();
        expect(env.bitmap()).toBeNull(); expect(env.button().dataset.phase).toBe('idle');
        expect(env.image.style.opacity).toBe('0.25'); expect(env.image.style.getPropertyPriority('opacity')).toBe('');
        expect(env.image.style.transition).toBe('color 1s');
        env.click(); await flush(); env.image.style.setProperty('transition', 'transform 1s'); env.click();
        expect(env.image.style.opacity).toBe('0.25'); expect(env.image.style.transition).toBe('transform 1s');
    });

    it('取消旧请求后可以重试，旧请求的延迟返回不能覆盖新译图', async () => {
        const first = deferred<typeof result>();
        client.translate.mockReturnValueOnce(first.promise);
        const env = setup(); env.hover(); env.click(); await flush();
        const firstSignal = client.translate.mock.calls[0][3].signal as AbortSignal;
        env.click(); expect(firstSignal.aborted).toBe(true);
        env.click(); await flush();
        expect(env.button().dataset.phase).toBe('translated');
        first.resolve({...result, image: 'data:image/png;base64,obsolete'}); await flush();
        expect(env.decoded).toHaveLength(1);
        expect(env.bitmap()).toBe(env.decoded[0]);
    });

    it('src 改变立即取消在途任务并忽略旧结果，srcset 与 picture source 改变撤下译图', async () => {
        const first = deferred<typeof result>(); client.translate.mockReturnValueOnce(first.promise);
        const env = setup(); env.hover(); env.click(); await flush();
        env.image.setAttribute('src', 'https://example.test/new.png'); env.notify();
        expect(client.translate.mock.calls[0][3].signal.aborted).toBe(true);
        first.resolve(result); await flush(); expect(env.bitmap()).toBeNull();
        env.click(); await flush(); expect(env.bitmap()).not.toBeNull();
        env.image.setAttribute('srcset', 'https://example.test/new2.png 2x'); env.notify('srcset');
        expect(env.bitmap()).toBeNull(); expect(env.button().dataset.phase).toBe('idle');
        const picture = env.image.ownerDocument.createElement('picture');
        const source = env.image.ownerDocument.createElement('source'); source.setAttribute('srcset', 'https://example.test/other.png');
        env.parent.append(picture); picture.append(source, env.image); env.notify('srcset');
        env.click(); await flush(); expect(env.bitmap()).not.toBeNull();
        source.setAttribute('media', '(min-width: 800px)'); env.notify('media');
        expect(env.bitmap()).toBeNull();
    });

    it('图片独立服务切换使缓存失效，默认网页服务保持不变', async () => {
        const env = setup(); env.hover(); env.click(); await flush(); env.click();
        settings.imageTranslationService = 'microsoft'; env.click(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        expect(settings.service).toBe('google');
        env.click(); settings.imageTranslationService = ''; env.click(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);
    });

    it('单图统一走 PaddleOCR 结果保留普通图片控件，切换源语言使旧译图缓存失效', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(1);
        expect(client.translate.mock.calls.at(-1)?.[3]).not.toHaveProperty('manga');
        expect(env.button().dataset.phase).toBe('translated');
        expect(env.button().closest<HTMLElement>('.fr-image-controls')?.hidden).toBe(false);
        env.click(); settings.from = 'ja'; env.click(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
    });

    it('同 URL 重新加载与目标语言变更都使已恢复的缓存失效' , async () => {
        const env = setup(); env.hover(); env.click(); await flush(); env.click();
        env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(200);
        env.dispatch(env.image, 'load'); env.hover(); env.click(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        env.click(); settings.to = 'fr'; env.click(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);
    });

    it('禁用缓存后恢复再翻译会重新请求，在途配置变更提示重试', async () => {
        settings.useCache = false;
        const env = setup(); env.hover(); env.click(); await flush(); env.click(); env.click(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        env.click(); const pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
        env.click(); await flush(); settings.to = 'de'; pending.resolve(result); await flush();
        expect(env.bitmap()).toBeNull();
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toContain('翻译设置已更改');
    });

    it('图片服务变更立即取消旧识别，旧端口不响应时仍可按新配置重试', async () => {
        const pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
        const env = setup(); env.hover(); env.click(); await flush();
        const signal = client.translate.mock.calls[0][3].signal as AbortSignal;
        settings.to = 'de';
        expect(signal.aborted).toBe(true);
        expect(env.button().dataset.phase).toBe('error');
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toContain('翻译设置已更改');
        env.click(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        expect(env.button().dataset.phase).toBe('translated');
        pending.resolve({...result, image: 'data:image/png;base64,old'}); await flush();
        expect(env.button().dataset.phase).toBe('translated');
        expect(env.bitmap()?.getAttribute('src')).not.toBe('data:image/png;base64,old');
    });

    it('自定义服务也能立即复用译图，只有模型、端点或请求体改变才清空缓存', async () => {
        settings.service = 'custom:fixture';
        settings.model[settings.service] = 'fixture-model';
        settings.customOpenAIProviders = [{id: settings.service, name: 'Fixture', endpoint: 'https://api.example.test/v1/chat/completions?key=private-value', models: ['fixture-model']}];
        const env = setup(); env.hover(); env.click(); await flush(); env.click();
        settings.token[settings.service] = 'a-new-key'; env.click(); await flush();
        expect(client.translate).toHaveBeenCalledOnce();
        for (const mutate of [
            () => {settings.customOpenAIProviders[0].endpoint = 'https://other.example.test/v1/chat/completions';},
            () => {settings.model[settings.service] = 'other-model';},
            () => {settings.customBody[settings.service] = '{"temperature":0.1}';},
        ]) {
            env.click(); mutate(); env.click(); await flush();
        }
        expect(client.translate).toHaveBeenCalledTimes(4);
        expect(env.button().dataset.phase).toBe('translated');
    });

    it('组合成员变化清空图片结果，未选服务修改仍可复用当前译图', async () => {
        settings.service = 'composite:image';
        settings.compositeTranslationProviders = [{id: settings.service, name: '图片组合', strategy: 'sequential', services: ['google', 'custom:fixture'], timeoutMs: 12_000}];
        settings.customOpenAIProviders = [{id: 'custom:fixture', name: 'Fixture', endpoint: 'https://api.example.test/v1', models: ['fixture']}];
        settings.token['custom:fixture'] = 'synthetic-private-member';
        const env = setup(); env.hover(); env.click(); await flush(); env.click();
        settings.token.openai = 'unrelated'; env.click(); await flush();
        expect(client.translate).toHaveBeenCalledOnce();
        for (const mutate of [
            () => {settings.customOpenAIProviders[0].endpoint += '/changed';},
            () => {settings.model.google = 'changed-model';},
            () => {settings.token['custom:fixture'] = 'changed-key';},
            () => {settings.compositeTranslationProviders[0].strategy = 'smart';},
        ]) {
            env.click(); mutate(); env.click(); await flush();
        }
        expect(client.translate).toHaveBeenCalledTimes(5);
        expect(env.button().dataset.phase).toBe('translated');
    });

    it('在途端点变更即使改回原值也拒绝旧结果，卸载后停止观察配置', async () => {
        settings.service = 'custom:fixture';
        let endpoint = 'https://api.example.test/v1/chat/completions';
        let endpointReads = 0;
        settings.customOpenAIProviders = [{id: settings.service, name: 'Fixture', models: ['fixture'],
            get endpoint() {endpointReads++; return endpoint;}, set endpoint(value) {endpoint = value;},
        }];
        const pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
        const env = setup(); env.hover(); env.click(); await flush();
        settings.customOpenAIProviders[0].endpoint = 'https://other.example.test/v1';
        settings.customOpenAIProviders[0].endpoint = 'https://api.example.test/v1/chat/completions';
        pending.resolve(result); await flush();
        expect(env.bitmap()).toBeNull(); expect(env.button().dataset.phase).toBe('error');
        unmountImageTranslator(); const stoppedReads = endpointReads;
        settings.model[settings.service] = 'new-model';
        expect(endpointReads).toBe(stoppedReads);
        mountImageTranslator(); expect(endpointReads).toBeGreaterThan(stoppedReads);
    });

    it('正在加载的 srcset 图片可以在首次 load 后继续，不误判为旧请求', async () => {
        const env = setup(); Object.defineProperty(env.image, 'complete', {value: false, configurable: true, writable: true});
        env.hover(); env.click(); await flush(); expect(client.translate).not.toHaveBeenCalled();
        Object.defineProperty(env.image, 'currentSrc', {get: () => 'https://example.test/selected@2x.png', configurable: true});
        Object.defineProperty(env.image, 'complete', {value: true, configurable: true});
        env.dispatch(env.image, 'load'); await flush(); expect(client.translate).toHaveBeenCalledOnce();
        expect(env.button().dataset.phase).toBe('translated');
    });

    it('等待原图加载超时后释放等待，迟到 load 不发起识别且用户仍可重试', async () => {
        const env = setup(); Object.defineProperty(env.image, 'complete', {value: false, configurable: true});
        env.hover(); env.click(); await flush(); vi.advanceTimersByTime(15_001); await flush();
        expect(env.button().dataset.phase).toBe('error');
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toContain('图片加载超时');
        expect(client.translate).not.toHaveBeenCalled();
        Object.defineProperty(env.image, 'complete', {value: true, configurable: true});
        env.dispatch(env.image, 'load'); await flush(); expect(client.translate).not.toHaveBeenCalled();
        env.click(); await flush(); expect(env.button().dataset.phase).toBe('translated');
    });

    it('已恢复译图缓存限制为六张，最早缓存淘汰后重新请求', async () => {
        const env = setup(); env.hover(); env.click(); await flush(); env.click();
        env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(200);
        for (let index = 0; index < 6; index++) {
            const image = env.image.ownerDocument.createElement('img');
            image.src = `https://example.test/image-${index}.png`;
            Object.defineProperties(image, {
                naturalWidth: {value: 400}, naturalHeight: {value: 200}, complete: {value: true},
                currentSrc: {get: () => image.src}, offsetWidth: {value: 400}, offsetHeight: {value: 200},
            });
            image.getBoundingClientRect = env.image.getBoundingClientRect;
            env.parent.append(image); env.dispatch(image, 'pointerover'); vi.advanceTimersByTime(600); env.click(); await flush(); env.click();
            env.dispatch(image, 'pointerout'); vi.advanceTimersByTime(200);
        }
        expect(client.translate).toHaveBeenCalledTimes(7);
        env.hover(); env.click(); await flush(); expect(client.translate).toHaveBeenCalledTimes(8);
    });
    it('不足六张也按八百万译图像素淘汰；超预算单图只在当前显示、不留额外缓存',async()=>{
        const env=setup({width:2000,height:1500});env.hover();env.click();await flush();env.click();
        for(let i=0;i<2;i++) {
            const image=addSecondHoverImage(env,env.image.getBoundingClientRect);image.src+=`?${i}`;
            env.dispatch(image,'pointerover');vi.advanceTimersByTime(600);env.click();await flush();env.click();
        }
        expect(client.translate).toHaveBeenCalledTimes(3);
        env.hover();env.click();await flush();expect(client.translate).toHaveBeenCalledTimes(4);
        unmountImageTranslator();
        const oversized=setup({width:3000,height:3000});oversized.hover();oversized.click();await flush();
        expect(oversized.bitmap()).not.toBeNull();oversized.click();oversized.click();await flush();
        expect(client.translate).toHaveBeenCalledTimes(6);
    });

    it('解码期间取消和解码超时清理监听，迟到的 decode 不复活结果', async () => {
        const env = setup(); env.setAutoDecode(false); env.hover(); env.click(); await flush();
        const old = env.decoded[0]; const oldLoad = old.onload;
        env.click(); expect(old.onload).toBeNull(); expect(old.src).toBe('');
        oldLoad?.call(old, new Event('load')); await flush(); expect(env.bitmap()).toBeNull();
        env.click(); await flush(); vi.advanceTimersByTime(15_001); await flush();
        expect(env.button().dataset.phase).toBe('error'); expect(env.roots[0].querySelector('[role="status"]')!.textContent).toContain('译图加载超时');
        expect(env.decoded[1].onload).toBeNull();
    });

    it('原图加载错误清理等待监听，保留原图并允许加载完成后主动重试', async () => {
        const env = setup(); Object.defineProperty(env.image, 'complete', {value: false, configurable: true}); env.hover(); env.click(); await flush();
        env.dispatch(env.image, 'error'); await flush();
        expect(client.translate).not.toHaveBeenCalled(); expect(env.bitmap()).toBeNull();
        expect(env.button().dataset.phase).toBe('error');
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toContain('图片加载失败');
        Object.defineProperty(env.image, 'complete', {value: true, configurable: true}); env.dispatch(env.image, 'load'); await flush();
        expect(client.translate).not.toHaveBeenCalled();
        env.click(); await flush(); expect(client.translate).toHaveBeenCalledOnce();
        expect(env.button().dataset.phase).toBe('translated');
    });

    it('译图解码失败清理监听并保持原图可见，重试只安装当前译图', async () => {
        const env = setup(); env.setAutoDecode(false); env.hover(); env.click(); await flush();
        const failed = env.decoded[0]; failed.onerror?.call(failed, new Event('error'));
        await flush(); expect(env.bitmap()).toBeNull(); expect(env.image.style.opacity).not.toBe('0');
        expect(failed.onload).toBeNull(); expect(failed.onerror).toBeNull();
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toContain('图片数据无法解码');
        env.setAutoDecode(true); env.click(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2); expect(env.bitmap()).toBe(env.decoded[1]);
    });

    it('错误在悬浮时持续可见，支持重试并在离开后清理', async () => {
        client.translate.mockRejectedValueOnce(new Error('服务临时不可用'));
        const env = setup(); env.hover(); env.click(); await flush(); vi.advanceTimersByTime(4000);
        expect(env.button().dataset.phase).toBe('error');
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toBe('服务暂时无法完成翻译');
        expect(env.roots[0].querySelector('.fr-image-error-details p')!.textContent).toContain('服务临时不可用');
        env.click(); await flush(); expect(env.button().dataset.phase).toBe('translated');
        env.click(); client.translate.mockRejectedValueOnce(new Error('请求失败')); settings.useCache = false;
        env.click(); await flush(); env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(200);
        expect(env.roots[0].querySelector('.fr-image-controls')).not.toBeNull();
    });

    it.each(['ru-RU','ko-KR','ar','he'])('单图语言 %s 统一直接走 PaddleOCR，不触发 Tesseract 语言包准备',async sourceLanguage=>{
        settings.from=sourceLanguage;
        const env=setup();env.hover();env.click();await flush();
        expect(client.prepare).not.toHaveBeenCalled();
        expect(client.translate.mock.calls.map(call=>call[1])).toEqual([sourceLanguage]);
        expect(env.button().dataset.phase).toBe('translated');
    });

    it('常规翻译保持稳定简短文案并平滑推进进度条', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        expect(client.prepare).not.toHaveBeenCalled();
        expect(env.button().dataset.phase).toBe('translated');
        env.click(); settings.useCache = false; const pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
        env.click(); await flush();
        const status = () => env.roots[0].querySelector('[role="status"]')!.textContent;
        const bar = () => env.roots[0].querySelector<HTMLElement>('[role="progressbar"]')!;
        const feedback = () => env.roots[0].querySelector<HTMLElement>('.fr-image-feedback')!;
        expect(status()).toBe('翻译中…');
        expect(feedback().dataset.compact).toBe('true');
        expect(feedback().style.left).toBe('200px');
        expect(feedback().style.top).toBe('100px');
        client.translate.mock.calls.at(-1)![3].onProgress('preparing', 31);
        expect(status()).toBe('翻译中…');
        client.translate.mock.calls.at(-1)![3].onProgress('initializing');
        expect(status()).toBe('翻译中…');
        expect(bar().getAttribute('aria-valuenow')).toBe('22');
        client.translate.mock.calls.at(-1)![3].onProgress('recognizing', 37);
        expect(status()).toBe('翻译中…');
        expect(bar().getAttribute('aria-valuenow')).toBe('41');
        client.translate.mock.calls.at(-1)![3].onProgress('translating');
        expect(status()).toBe('翻译中…');
        expect(bar().getAttribute('aria-valuenow')).toBe('72');
        pending.resolve(result); await flush();
    });

    it('首次下载模型超过防闪烁阈值后显露准备进度，进入下一阶段即回到稳定翻译文案', async () => {
        const pending = deferred<typeof result>();
        client.translate.mockReturnValueOnce(pending.promise);
        const env = setup(); env.hover(); env.click(); await flush();
        const status = () => env.roots[0].querySelector('[role="status"]')!.textContent;
        const bar = () => env.roots[0].querySelector<HTMLElement>('[role="progressbar"]')!;
        const report = client.translate.mock.calls.at(-1)![3].onProgress;
        report('preparing', 14);
        expect(status()).toBe('翻译中…');
        vi.advanceTimersByTime(450);
        expect(status()).toBe('首次准备中… 14%');
        expect(bar().getAttribute('aria-valuenow')).toBe('14');
        report('preparing', 68);
        expect(status()).toBe('首次准备中… 68%');
        expect(bar().getAttribute('aria-valuenow')).toBe('68');
        report('initializing');
        expect(status()).toBe('翻译中…');
        expect(bar().getAttribute('aria-valuenow')).toBe('22');
        pending.resolve(result); await flush();
    });

    it('准备模型期间操作条显示真实下载百分比，完成后迟到的进度不再改写图片状态', async () => {
        const wait = deferred<typeof result>(); client.translate.mockReturnValueOnce(wait.promise);
        const env = setup(); env.hover(); env.click(); await flush();
        const status = () => env.roots[0].querySelector('[role="status"]')!.textContent;
        const report = client.translate.mock.calls.at(-1)![3].onProgress as (stage: string, percent?: number) => void;
        report('preparing', 43);
        vi.advanceTimersByTime(450);
        expect(status()).toBe('首次准备中… 43%');
        report('preparing', 80);
        expect(status()).toBe('首次准备中… 80%');
        wait.resolve(result); await flush();
        expect(env.button().dataset.phase).toBe('translated');
        report('preparing', 99);
        expect(env.button().dataset.phase).toBe('translated');
        expect(client.prepare).not.toHaveBeenCalled();
    });

    it('单图识别或翻译失败后直接通过重试按钮恢复，不触发语言包准备', async () => {
        client.translate.mockRejectedValueOnce(new Error('下载中断')).mockRejectedValueOnce(new Error('翻译服务暂不可用'));
        const env = setup(); env.hover(); env.click(); await flush();
        const prepare = env.roots[0].querySelector('.fr-image-prepare') as HTMLButtonElement;
        expect(prepare.hidden).toBe(true);
        expect(env.button().textContent).toBe('重试');
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toContain('下载中断');
        env.click(); await flush();
        expect(prepare.hidden).toBe(true);
        expect(env.button().textContent).toBe('重试');
        expect(env.roots[0].querySelector('[role="status"]')!.textContent).toBe('服务暂时无法完成翻译');
        expect(env.roots[0].querySelector('.fr-image-error-details p')!.textContent).toContain('翻译服务暂不可用');
        env.click(); await flush();
        expect(client.prepare).not.toHaveBeenCalled();
        expect(env.button().dataset.phase).toBe('translated');
    });

    it('滚动事件合并一帧，位图采用浏览器原生 object-fit 和盒模型，不重新读取或绘制 Canvas', async () => {
        const env = setup(); env.hover(); env.click(); await flush();
        const bitmap = env.bitmap() as HTMLImageElement;
        expect(bitmap.style.objectFit).toBe('contain'); expect(bitmap.style.objectPosition).toBe('right 10px bottom 20px');
        expect(bitmap.style.paddingLeft).toBe('10px'); expect(bitmap.style.borderBottomWidth).toBe('3px');
        for (let event = 0; event < 100; event++) env.scroll();
        expect(env.windowObject.requestAnimationFrame).toHaveBeenCalledOnce();
        env.setRect({left: 20, top: 10, width: 400, height: 200, right: 420, bottom: 210}); env.runFrames();
        expect(env.bitmap()).toBe(bitmap); expect(env.draw).toHaveBeenCalledOnce(); expect(env.canvases).toHaveLength(1);
        expect(bitmap.parentElement!.style.top).toBe('10px');
        env.imageStyle.objectFit = 'none'; env.resizeObservers[0].callback([], {} as ResizeObserver); env.runFrames();
        expect(bitmap.style.objectFit).toBe('none'); expect(env.draw).toHaveBeenCalledOnce();
        Object.assign(env.imageStyle,{clipPath:'inset(10% round 20px)',imageRendering:'pixelated'});
        env.notify('style');env.runFrames();
        expect(bitmap.style.clipPath).toBe('inset(10% round 20px)');
        expect(bitmap.style.imageRendering).toBe('pixelated');
        Object.assign(env.imageStyle,{clipPath:'none',imageRendering:'auto'});
        env.notify('style');env.runFrames();
        expect(bitmap.style.clipPath).toBe('none');
        expect(client.translate).toHaveBeenCalledOnce();
    });

    it('祖先滚动裁切、隐藏、图片移除与卸载完整清理，未完成响应不能重新挂载', async () => {
        const env = setup();
        Object.assign(env.parentStyle, {overflowX: 'hidden', overflowY: 'auto'});
        Object.defineProperties(env.parent, {offsetWidth: {value: 300}, offsetHeight: {value: 100}, clientWidth: {value: 290}, clientHeight: {value: 90}, clientLeft: {value: 5}, clientTop: {value: 5}});
        env.parent.getBoundingClientRect = () => ({left: 50, top: 70, right: 350, bottom: 170, width: 300, height: 100}) as DOMRect;
        env.hover(); env.click(); await flush();
        const overlay = env.bitmap()!.parentElement!;
        expect(overlay.style.clipPath).toBe('inset(35px 75px 75px 35px)');
        env.parentStyle.opacity = '0'; env.scroll(); env.runFrames(); expect(overlay.style.display).toBe('none');
        env.parentStyle.opacity = '1'; env.click(); const pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise); settings.useCache = false;
        env.click(); await flush(); env.image.remove(); env.notify('', 'childList');
        expect(client.translate.mock.calls.at(-1)![3].signal.aborted).toBe(true);
        expect(env.resizeObservers[0].disconnect).toHaveBeenCalledOnce();
        unmountImageTranslator(); pending.resolve(result); await flush();
        expect(env.image.ownerDocument.getElementById('fluent-read-image-translation-root')).toBeNull();
        expect(env.observers[0].disconnect).toHaveBeenCalledOnce();
        expect(env.windowObject.removeEventListener).toHaveBeenCalledTimes(4);
    });
});

describe('图片入口独立开关与右键身份', () => {
    it('X inert 图片上对应的透明链接显示悬浮入口，翻译、弹窗遮挡和恢复后仍保留宿主链接', async () => {
        const env = setup();
        const inert = document.createElement('div'); inert.setAttribute('inert', '');
        const link = document.createElement('a'); link.setAttribute('href', 'https://x.com/a16z/status/2107176509928878490/photo/1');
        env.parent.append(inert); inert.append(link); link.append(env.image);
        const cover = document.createElement('a'); cover.setAttribute('href', link.getAttribute('href')!);
        cover.setAttribute('aria-label', '查看媒体'); cover.getBoundingClientRect = env.image.getBoundingClientRect;
        env.parent.append(cover);
        env.extraStyles.set(cover, {position: 'absolute', opacity: '1', backgroundImage: 'none', backgroundColor: 'rgba(0, 0, 0, 0)'});
        const hostMarkup = env.parent.innerHTML;
        Object.assign(document, {elementsFromPoint: () => [cover, env.parent]});
        env.dispatch(cover, 'pointermove', true, {clientX: 40, clientY: 220}); env.runFrames(); vi.advanceTimersByTime(600);
        const overlay = env.button().closest<HTMLElement>('.fluent-read-image-translation-overlay')!;
        expect(overlay.style.display).toBe('block');
        env.click(); await flush(); const bitmap = env.bitmap();
        expect(bitmap).toBeTruthy(); expect(overlay.style.display).toBe('block');
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog'); document.body.append(dialog);
        Object.assign(document, {elementsFromPoint: () => [dialog, cover, env.parent]}); env.scroll(); env.runFrames();
        expect(overlay.style.display).toBe('none'); expect(env.image.style.opacity).not.toBe('0');
        dialog.remove(); Object.assign(document, {elementsFromPoint: () => [cover, env.parent]}); env.scroll(); env.runFrames();
        expect(overlay.style.display).toBe('block'); expect(env.bitmap()).toBe(bitmap);
        env.click(); expect(env.bitmap()).toBeNull(); expect(env.parent.innerHTML).toBe(hostMarkup);
        env.click(); await flush(); expect(env.bitmap()).toBeTruthy(); expect(client.translate).toHaveBeenCalledOnce();
    });

    it.each([
        {name: '指针未覆盖图片', point: {clientX: 600, clientY: 300}, hidden: false},
        {name: '图片覆盖指针但不可见', point: {clientX: 100, clientY: 100}, hidden: true},
    ])('$name 时四层嵌套容器每张图片只读取一次几何与必要样式', ({point, hidden}) => {
        const env = setup();
        let scope: Element = env.parent;
        for (let depth = 0; depth < 3; depth++) {
            const wrapper = document.createElement('div');
            scope.parentNode!.insertBefore(wrapper, scope);
            wrapper.append(scope);
            scope = wrapper;
        }
        const imageRect = env.image.getBoundingClientRect;
        const rectReads = [vi.spyOn(env.image, 'getBoundingClientRect')];
        for (let index = 1; index < 64; index++) {
            const image = document.createElement('img') as HTMLImageElement;
            const readRect = vi.fn(imageRect);
            image.getBoundingClientRect = readRect;
            rectReads.push(readRect);
            env.parent.append(image);
            if (hidden) env.extraStyles.set(image, {visibility: 'hidden', display: 'block'});
        }
        if (hidden) env.imageStyle.visibility = 'hidden';
        const styleReads = vi.fn(globalThis.getComputedStyle);
        vi.stubGlobal('getComputedStyle', styleReads);
        env.dispatch(env.parent, 'pointermove', true, point); env.runFrames();
        expect(rectReads.reduce((total, read) => total + read.mock.calls.length, 0)).toBe(64);
        expect(styleReads).toHaveBeenCalledTimes(hidden ? 64 : 0);
        vi.advanceTimersByTime(600);
        expect(env.roots).toHaveLength(0);
    });

    it('命中缓存只属于一次检查，下一帧重新读取位置和显隐变化', () => {
        const env = setup();
        const wrapper = document.createElement('div');
        env.parent.parentNode!.insertBefore(wrapper, env.parent); wrapper.append(env.parent);
        const rectReads = vi.spyOn(env.image, 'getBoundingClientRect');
        env.dispatch(env.parent, 'pointermove', true, {clientX: 600, clientY: 100}); env.runFrames();
        expect(rectReads).toHaveBeenCalledOnce();
        env.dispatch(env.parent, 'pointermove', true, {clientX: 600, clientY: 100}); env.runFrames();
        expect(rectReads).toHaveBeenCalledTimes(2);
        env.setRect({left: 500, top: 40, width: 400, height: 200, right: 900, bottom: 240});
        env.imageStyle.visibility = 'hidden';
        env.dispatch(env.parent, 'pointermove', true, {clientX: 600, clientY: 100}); env.runFrames();
        expect(rectReads).toHaveBeenCalledTimes(3);
        env.imageStyle.visibility = 'visible';
        env.dispatch(env.parent, 'pointermove', true, {clientX: 540, clientY: 220}); env.runFrames();
        vi.advanceTimersByTime(600);
        expect(env.button()).toBeTruthy();
    });

    it('多图重叠时第二个命中立即停止几何和样式读取，保持不显示入口', () => {
        const env = setup();
        const imageRect = env.image.getBoundingClientRect;
        const rectReads = [vi.spyOn(env.image, 'getBoundingClientRect')];
        for (let index = 1; index < 64; index++) {
            const readRect = vi.fn(imageRect);
            addSecondHoverImage(env, readRect);
            rectReads.push(readRect);
        }
        const styleReads = vi.fn(globalThis.getComputedStyle);
        vi.stubGlobal('getComputedStyle', styleReads);
        env.dispatch(env.parent, 'pointermove', true, {clientX: 100, clientY: 100}); env.runFrames();
        expect(rectReads.reduce((total, read) => total + read.mock.calls.length, 0)).toBe(2);
        expect(styleReads).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(600);
        expect(env.roots).toHaveLength(0);
    });

    it('同一目标下一帧新增重叠图片时取消入口，解除歧义后重新显示', () => {
        const env = setup();
        env.dispatch(env.parent, 'pointermove', true, {clientX: 40, clientY: 220}); env.runFrames();
        const overlapping = addSecondHoverImage(env, env.image.getBoundingClientRect);
        env.dispatch(env.parent, 'pointermove', true, {clientX: 40, clientY: 220}); env.runFrames();
        vi.advanceTimersByTime(600);
        expect(env.roots).toHaveLength(0);
        overlapping.remove();
        env.dispatch(env.parent, 'pointermove', true, {clientX: 40, clientY: 220}); env.runFrames();
        vi.advanceTimersByTime(600);
        expect(env.button()).toBeTruthy();
    });

    it('同一帧的指针事件合并扫描，跨相邻图片、pointerout 和卸载后重新定位', () => {
        const env = setup();
        env.dispatch(env.parent, 'pointermove', true, {clientX: 40, clientY: 220});
        env.dispatch(env.parent, 'pointermove', true, {clientX: 50, clientY: 225});
        expect(env.windowObject.requestAnimationFrame).toHaveBeenCalledOnce();
        expect(env.imageQuery).not.toHaveBeenCalled();
        env.runFrames();
        const firstScanCount = env.imageQuery.mock.calls.length;
        expect(firstScanCount).toBe(1);

        const adjacent = env.image.ownerDocument.createElement('img') as HTMLImageElement;
        adjacent.src = 'https://example.test/adjacent.png';
        Object.defineProperties(adjacent, {
            naturalWidth: {value: 400}, naturalHeight: {value: 200}, complete: {value: true},
            currentSrc: {get: () => adjacent.src}, offsetWidth: {value: 400}, offsetHeight: {value: 200},
        });
        adjacent.getBoundingClientRect = () => ({left: 500, top: 40, width: 400, height: 200, right: 900, bottom: 240}) as DOMRect;
        env.parent.append(adjacent);
        env.dispatch(env.parent, 'pointermove', true, {clientX: 540, clientY: 220});
        env.runFrames();
        expect(env.imageQuery).toHaveBeenCalledTimes(firstScanCount + 1);
        vi.advanceTimersByTime(600);
        expect(env.roots.at(-1)?.querySelector('.fluent-read-image-translation-button')).toBeTruthy();

        env.dispatch(env.parent, 'pointerout');
        env.dispatch(env.parent, 'pointermove', true, {clientX: 40, clientY: 220});
        env.runFrames();
        expect(env.imageQuery).toHaveBeenCalledTimes(firstScanCount + 2);

        const newTarget = env.image.ownerDocument.createElement('div');
        env.parent.append(newTarget);
        env.dispatch(newTarget, 'pointermove', true, {clientX: 40, clientY: 220});
        env.runFrames();
        expect(env.imageQuery).toHaveBeenCalledTimes(firstScanCount + 3);

        unmountImageTranslator();
        mountImageTranslator();
        env.dispatch(env.parent, 'pointermove', true, {clientX: 40, clientY: 220});
        env.runFrames();
        expect(env.imageQuery).toHaveBeenCalledTimes(firstScanCount + 4);
    });

    it('卸载或关闭悬浮入口会取消待处理的 pointermove 帧', () => {
        const env = setup();
        env.dispatch(env.parent, 'pointermove', true, {clientX: 100, clientY: 100});
        unmountImageTranslator();
        env.runFrames();
        expect(env.imageQuery).not.toHaveBeenCalled();

        mountImageTranslator();
        env.dispatch(env.parent, 'pointermove', true, {clientX: 100, clientY: 100});
        settings.imageTranslationHoverEnabled = false;
        configNotifications.forEach(notify => notify());
        env.runFrames();
        expect(env.imageQuery).not.toHaveBeenCalled();
    });

    it('覆盖层上的可信指针命中局部图片，移出后收起', () => {
        const env = setup();
        const cover = document.createElement('div'); env.parent.append(cover);
        env.dispatch(cover, 'pointermove', true, {clientX: 40, clientY: 220});
        env.runFrames();
        vi.advanceTimersByTime(600);
        expect(env.button()).toBeTruthy();
        env.dispatch(cover, 'pointerout'); vi.advanceTimersByTime(500);
        expect(env.roots.at(-1)?.querySelector('.fr-image-controls')).toBeNull();
    });
    it('仅鼠标移入图片左下角热区时才显示悬浮入口，浏览图片主体不弹出干扰', () => {
        const env = setup();
        env.dispatch(env.image, 'pointerover', true, {clientX: 220, clientY: 120});
        vi.advanceTimersByTime(600);
        expect(env.roots).toHaveLength(0);
        env.dispatch(env.image, 'pointermove', true, {clientX: 380, clientY: 60});
        env.runFrames(); vi.advanceTimersByTime(600);
        expect(env.roots).toHaveLength(0);
        env.dispatch(env.image, 'pointermove', true, {clientX: 40, clientY: 220});
        env.runFrames(); vi.advanceTimersByTime(600);
        expect(env.button()).toBeTruthy();
        env.dispatch(env.image, 'pointermove', true, {clientX: 220, clientY: 120});
        env.runFrames(); vi.advanceTimersByTime(200);
        expect(env.roots.at(-1)?.querySelector('.fr-image-controls')).toBeNull();
    });
    it('只启用右键时悬浮不创建入口，右键支持翻译、恢复和缓存重显', async () => {
        const env = setup(); settings.imageTranslationHoverEnabled = false;
        env.hover(); expect(env.roots).toHaveLength(0);
        env.dispatch(env.image, 'contextmenu');
        expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        expect(env.bitmap()).toBeTruthy();
        env.dispatch(env.image, 'contextmenu'); toggleContextMenuImage(env.image.src);
        expect(env.bitmap()).toBeNull();
        env.dispatch(env.image, 'contextmenu'); toggleContextMenuImage(env.image.src); await flush();
        expect(env.bitmap()).toBeTruthy(); expect(client.translate).toHaveBeenCalledTimes(1);
    });
    it('关闭右键不影响悬浮，拒绝合成右键、换图和不匹配 URL', async () => {
        const env = setup(); settings.imageTranslationContextMenuEnabled = false;
        env.hover(); expect(env.button()).toBeTruthy();
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage()).toBe(false);
        settings.imageTranslationContextMenuEnabled = true;
        env.dispatch(env.image, 'contextmenu', false); expect(toggleContextMenuImage()).toBe(false);
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage('https://wrong.test')).toBe(false);
        env.dispatch(env.image, 'contextmenu'); env.image.src += '#new'; expect(toggleContextMenuImage()).toBe(false);
        expect(client.translate).not.toHaveBeenCalled();
    });
    it('关闭悬浮开关立即撤下空闲入口', async () => {
        const env = setup(); env.hover(); settings.imageTranslationHoverEnabled = false; await flush();
        expect(env.roots.at(-1)?.querySelector('.fr-image-controls')).toBeNull();
    });
});

it('悬浮不穿透按钮或弹窗，不在同一区域多图时猜测目标；移除右键目标后拒绝执行', () => {
    const env = setup();
    const button = document.createElement('button'); env.parent.append(button);
    env.dispatch(button, 'pointerover', true, {clientX: 100, clientY: 100}); expect(env.roots).toHaveLength(0);
    const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog'); env.parent.append(dialog);
    env.dispatch(dialog, 'pointermove', true, {clientX: 100, clientY: 100}); env.runFrames(); expect(env.roots).toHaveLength(0);
    const duplicate = document.createElement('img'); duplicate.getBoundingClientRect = env.image.getBoundingClientRect; env.parent.append(duplicate);
    const cover = document.createElement('div'); env.parent.append(cover);
    env.dispatch(cover, 'pointerover', true, {clientX: 100, clientY: 100}); expect(env.roots).toHaveLength(0);
    env.dispatch(env.image, 'contextmenu'); env.image.remove(); expect(toggleContextMenuImage()).toBe(false);
});

describe('X 透明 img 与可见背景层的图片翻译', () => {
    it('登录后的 X 由透明原 img 命中鼠标时，悬浮、翻译、遮挡恢复和再次翻译都保留背景显示权', async () => {
        const env = setup(); const background = env.addBackground();
        const original = env.parent.innerHTML;
        Object.assign(document, {elementsFromPoint: () => [env.image, background, env.parent]});
        env.hover();
        const overlay = env.button().closest<HTMLElement>('.fluent-read-image-translation-overlay')!;
        expect(overlay.style.display).toBe('block');
        env.click(); await flush(); const bitmap = env.bitmap();
        expect(bitmap).toBeTruthy(); expect(overlay.style.display).toBe('block');
        env.scroll(); env.runFrames(); expect(overlay.style.display).toBe('block');
        const dialog = document.createElement('div'); document.body.append(dialog);
        Object.assign(document, {elementsFromPoint: () => [dialog, env.image, background]});
        env.scroll(); env.runFrames(); expect(overlay.style.display).toBe('none');
        expect(background.style.opacity).not.toBe('0');
        dialog.remove(); Object.assign(document, {elementsFromPoint: () => [env.image, background]});
        env.scroll(); env.runFrames(); expect(overlay.style.display).toBe('block');
        expect(env.bitmap()).toBe(bitmap); expect(background.style.opacity).toBe('0');
        env.click(); expect(env.bitmap()).toBeNull(); expect(env.parent.innerHTML).toBe(original);
        env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(600);
        env.hover(); expect(env.button().closest<HTMLElement>('.fluent-read-image-translation-overlay')!.style.display).toBe('block');
        env.click(); await flush(); expect(env.bitmap()).toBeTruthy(); expect(client.translate).toHaveBeenCalledOnce();
    });
    it('实际背景层承载入口、译图与还原，透明原 img 保持不变', async () => {
        const env = setup(); const background = env.addBackground(); const original = background.getAttribute('style');
        env.dispatch(background, 'pointerover', true, {clientX: 40, clientY: 220});
        vi.advanceTimersByTime(600);
        expect((env.button().closest('.fluent-read-image-translation-overlay') as HTMLElement).style.display).toBe('block');
        env.click(); await flush();
        const bitmap = env.bitmap() as HTMLImageElement;
        expect(bitmap.parentElement!.style.display).toBe('block'); expect(bitmap.style.opacity).toBe('1');
        expect(bitmap.style.objectFit).toBe('cover'); expect(bitmap.style.objectPosition).toBe('right bottom');
        expect(background.style.opacity).toBe('0'); expect(env.image.style.opacity).toBeUndefined();
        env.click(); expect(env.bitmap()).toBeNull(); expect(background.getAttribute('style')).toBe(original);
        env.click(); await flush(); expect(env.bitmap()).toBeTruthy(); expect(client.translate).toHaveBeenCalledTimes(1);
    });
    it('宿主独立换背景后撤下旧译图，不覆盖宿主的新背景或透明度', async () => {
        const env = setup(); const background = env.addBackground(); env.hover(); env.click(); await flush();
        background.style.backgroundImage = 'url("https://example.test/new.png")'; background.style.opacity = '0.8';
        env.notify('style'); env.runFrames();
        expect(env.bitmap()).toBeNull(); expect(background.style.opacity).toBe('0.8');
        expect(background.style.backgroundImage).toContain('new.png');
    });
    it('背景承载节点被替换后，下一帧前直接重新翻译使用新的承载节点', async () => {
        const env = setup(); const background = env.addBackground(); env.hover(); env.click(); await flush();
        env.image.src = 'https://example.test/replaced.png';
        background.remove();
        const replacement = env.addBackground();
        env.notify('src');
        env.click(); await flush();
        expect(env.bitmap()).toBeTruthy();
        expect(client.translate).toHaveBeenCalledTimes(2);
        expect(env.resizeObservers[0].unobserve).toHaveBeenCalledWith(background);
        expect(env.resizeObservers[0].observe).toHaveBeenCalledWith(replacement);
    });
    it('后台等待期间换背景，旧任务不得写入译图', async () => {
        const env = setup(); const background = env.addBackground(); const request = deferred<typeof result>(); client.translate.mockReturnValue(request.promise);
        env.hover(); env.click(); await flush(); background.style.backgroundImage = 'url("https://example.test/replaced.png")';
        request.resolve(result); await flush(); expect(env.bitmap()).toBeNull(); expect(background.style.opacity).toBeUndefined();
    });
    it('仅右键且识别失败时留下可见恢复提示，重试后继续翻译', async () => {
        const env = setup(); const background = env.addBackground(); settings.imageTranslationHoverEnabled = false;
        client.translate.mockRejectedValueOnce(new Error('本地识别模型下载中断'));
        env.dispatch(background, 'contextmenu', true, {clientX: 100, clientY: 100}); expect(toggleContextMenuImage(env.image.src)).toBe(true);
        await flush(); env.dispatch(background, 'pointerout'); vi.advanceTimersByTime(1000);
        expect((env.roots[0].querySelector('.fr-image-feedback') as HTMLElement).hidden).toBe(false);
        expect(env.button().textContent).toBe('重试');
        env.click(); await flush(); expect(client.prepare).not.toHaveBeenCalled(); expect(env.bitmap()).toBeTruthy();
    });
});


it('同图停留 600ms 才出现入口，移动不重置等待，离开和卸载取消等待', () => {
    const env = setup();
    env.dispatch(env.image, 'pointerover');
    vi.advanceTimersByTime(300);
    env.dispatch(env.image, 'pointermove'); env.runFrames();
    vi.advanceTimersByTime(299);
    expect(env.roots).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(env.button()).toBeTruthy();
    env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(200);
    env.dispatch(env.image, 'pointerover'); vi.advanceTimersByTime(300);
    env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(600);
    expect(env.roots.at(-1)?.querySelector('.fr-image-controls')).toBeNull();
    env.dispatch(env.image, 'pointerover'); unmountImageTranslator(); vi.advanceTimersByTime(600);
    expect(document.getElementById('fluent-read-image-translation-root')).toBeNull();
    expect(client.translate).not.toHaveBeenCalled();
});

it('已有译图时无关 DOM 更新不取消另一张仍在指针下的图片入口', async () => {
    const env = setup();
    env.hover(); env.click(); await flush();
    const second = addSecondHoverImage(env, () => ({left: 500, top: 40, right: 900, bottom: 240, width: 400, height: 200}) as DOMRect);
    env.dispatch(second, 'pointerover', true, {clientX: 540, clientY: 220});
    vi.advanceTimersByTime(300);
    const unrelated = env.image.ownerDocument.createElement('span');
    env.observers[0].callback([{type: 'childList', target: env.parent, addedNodes: [unrelated], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    vi.advanceTimersByTime(300);
    expect(env.roots.at(-1)?.querySelectorAll('.fr-image-controls')).toHaveLength(2);
});

it('DOM 更新使待显示的图片移出指针或变成头像时不显示入口', async () => {
    const env = setup();
    env.hover(); env.click(); await flush();
    let rect = {left: 500, top: 40, right: 900, bottom: 240, width: 400, height: 200} as DOMRect;
    const second = addSecondHoverImage(env, () => rect);
    env.dispatch(second, 'pointerover', true, {clientX: 540, clientY: 220});
    rect = {left: 100, top: 300, right: 500, bottom: 500, width: 400, height: 200} as DOMRect;
    env.observers[0].callback([{type: 'childList', target: env.parent, addedNodes: [], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    vi.advanceTimersByTime(600);
    expect(env.roots.at(-1)?.querySelectorAll('.fr-image-controls')).toHaveLength(1);

    rect = {left: 500, top: 40, right: 900, bottom: 240, width: 400, height: 200} as DOMRect;
    env.dispatch(second, 'pointerover', true, {clientX: 540, clientY: 220});
    second.className = 'avatar';
    env.observers[0].callback([{type: 'attributes', attributeName: 'class', target: second} as unknown as MutationRecord], {} as MutationObserver);
    vi.advanceTimersByTime(600);
    expect(env.roots.at(-1)?.querySelectorAll('.fr-image-controls')).toHaveLength(1);
});

it('等待期间指针在图片内移动后以最新位置判断入口', async () => {
    const env = setup();
    env.hover(); env.click(); await flush();
    let rect = {left: 500, top: 40, right: 900, bottom: 240, width: 400, height: 200} as DOMRect;
    const second = addSecondHoverImage(env, () => rect);
    env.dispatch(second, 'pointerover', true, {clientX: 540, clientY: 220});
    env.dispatch(second, 'pointermove', true, {clientX: 600, clientY: 220});
    env.runFrames();
    rect = {left: 560, top: 40, right: 960, bottom: 240, width: 400, height: 200} as DOMRect;
    vi.advanceTimersByTime(600);
    expect(env.roots.at(-1)?.querySelectorAll('.fr-image-controls')).toHaveLength(2);
});


it.each(['source', 'remove', 'disable', 'scroll'])('等待期间图片或设置变化不会冒出入口：%s', async change => {
    const env = setup();
    env.dispatch(env.image, 'pointerover'); vi.advanceTimersByTime(300);
    if (change === 'source') env.image.src += '#changed';
    if (change === 'remove') env.image.remove();
    if (change === 'scroll') env.scroll();
    if (change === 'disable') { settings.imageTranslationHoverEnabled = false; await flush(); }
    vi.advanceTimersByTime(600);
    expect(env.roots).toHaveLength(0);
    expect(client.translate).not.toHaveBeenCalled();
});


describe('图片悬浮入口过滤', () => {
    it('使用文档基地址解析尚无 currentSrc 的相对图标路径', () => {
        const env = setup();
        Object.defineProperty(document, 'baseURI', {value: 'https://example.test/assets/'});
        Object.defineProperty(env.image, 'currentSrc', {value: ''});
        env.image.src = 'icons/check.png'; env.hover();
        expect(env.roots).toHaveLength(0);
    });
    it.each([[96, 96], [119, 120], [179, 80], [600, 39], [79, 600], [0, 200]])('显示为 %s × %s 的小图不分配计时器或观察器', (width, height) => {
        const env = setup();
        env.setRect({left: 20, top: 40, width, height, right: 20 + width, bottom: 40 + height});
        env.dispatch(env.image, 'pointerover');
        expect(vi.getTimerCount()).toBe(0);
        expect(env.roots).toHaveLength(0); expect(env.observers).toHaveLength(0);
    });
    it.each([[120, 120], [180, 80], [80, 180], [400, 200]])('显示为 %s × %s 的正文图片仍可进入', (width, height) => {
        const env = setup();
        env.setRect({left: 20, top: 40, width, height, right: 20 + width, bottom: 40 + height});
        env.hover(); expect(env.button()).toBeTruthy();
    });
    it('CSS 放大的小图仍过滤，尚未加载的正文图不误当零尺寸图', () => {
        const env = setup();
        Object.assign(env.image, {naturalWidth: 64, naturalHeight: 64});
        env.hover(); expect(env.roots).toHaveLength(0);
        Object.assign(env.image, {naturalWidth: 0, naturalHeight: 0});
        env.hover(); expect(env.button()).toBeTruthy();
    });
    it.each([
        ['class', 'avatar avatar-user'], ['class', 'UserAvatar-root'], ['class', 'profileImage'],
        ['id', 'site-logo'], ['data-testid', 'UserAvatar-123'], ['itemprop', 'logo'],
        ['class', 'emoji'], ['class', 'icon-large'], ['class', 'badge'],
        ['alt', '头像'], ['alt', 'Profile picture'], ['aria-label', 'Logo'],
        ['aria-hidden', 'true'], ['role', 'presentation'], ['role', 'none'],
    ])('过滤图片的 %s=%s 标记', (attribute, value) => {
        const env = setup(); env.image.setAttribute(attribute, value);
        env.hover(); expect(env.roots).toHaveLength(0); expect(client.translate).not.toHaveBeenCalled();
    });
    it.each(['https://avatars.githubusercontent.com/u/123', 'https://www.gravatar.com/avatar/hash',
        'https://pbs.twimg.com/profile_images/123/photo.jpg', 'https://example.test/assets/icons/check.svg',
        'https://example.test/emoji/smile.png', 'https://example.test/logo.png'])('过滤明确资源地址 %s', source => {
        const env = setup(); env.image.src = source;
        env.hover(); expect(env.roots).toHaveLength(0);
    });
    it.each(['https://example.test/iconography.png?avatar=true', 'https://example.test/avatar-guide.png', 'http://[invalid'])('不按一般描述或查询参数误过滤 %s', source => {
        const env = setup(); env.image.src = source;
        env.image.className = 'iconography'; env.image.alt = 'How to change an avatar';
        env.imageStyle.borderRadius = '50%';
        env.hover(); expect(env.button()).toBeTruthy();
    });
    it.each(['avatar', 'UserAvatar', 'profile-photo'])('近邻 %s 容器内的覆盖层不能绕过过滤', className => {
        const env = setup(); env.parent.className = className;
        const cover = document.createElement('span'); env.parent.append(cover);
        env.dispatch(cover, 'pointermove', true, {clientX: 100, clientY: 100}); env.runFrames();
        vi.advanceTimersByTime(600); expect(env.roots).toHaveLength(0);
    });
    it('不使用 body 的宽泛标记过滤正文；按钮内小图与放大小图标不自动提示，文档灯箱大图截图仍可自动提示', () => {
        const env = setup(); document.body.className = 'avatar';
        env.hover(); expect(env.button()).toBeTruthy();
        env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(500);
        const button = document.createElement('button'); env.parent.append(button); button.append(env.image);
        // 小尺寸按钮内图标/缩略图仍过滤（宽 < 240 或高 < 160）
        env.setRect({left: 20, top: 40, width: 160, height: 180, right: 180, bottom: 220});
        env.hover(); expect(env.roots.at(-1)?.querySelector('.fr-image-controls')).toBeNull();
        env.setRect({left: 20, top: 40, width: 300, height: 120, right: 320, bottom: 160});
        env.hover(); expect(env.roots.at(-1)?.querySelector('.fr-image-controls')).toBeNull();
        // CSS 放大的小图在按钮内仍过滤（naturalWidth < 240 或 naturalHeight < 160）
        env.setRect({left: 20, top: 40, width: 400, height: 200, right: 420, bottom: 240});
        Object.assign(env.image, {naturalWidth: 160, naturalHeight: 200});
        env.hover(); expect(env.roots.at(-1)?.querySelector('.fr-image-controls')).toBeNull();
        Object.assign(env.image, {naturalWidth: 300, naturalHeight: 120});
        env.hover(); expect(env.roots.at(-1)?.querySelector('.fr-image-controls')).toBeNull();
        // 文档/Wiki 灯箱内大尺寸截图（>= 240x160）与尚未完成解码的灯箱大图允许自动提示
        Object.assign(env.image, {naturalWidth: 400, naturalHeight: 200});
        env.hover(); expect(env.button()).toBeTruthy();
        env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(500);
        const roleButton = document.createElement('div'); roleButton.setAttribute('role', 'button');
        env.parent.append(roleButton); roleButton.append(env.image);
        Object.assign(env.image, {naturalWidth: 0, naturalHeight: 0});
        env.hover(); expect(env.button()).toBeTruthy();
        env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(500);
        // 嵌在 <video> 内的回退图即使尺寸很大也必须排除
        const video = document.createElement('video'); env.parent.append(video); video.append(env.image);
        Object.assign(env.image, {naturalWidth: 400, naturalHeight: 200});
        env.hover(); expect(env.roots.at(-1)?.querySelector('.fr-image-controls')).toBeNull();
    });
    it('动图 GIF 排除自动悬浮入口，仍保留非 GIF data URL 与显式右键手动翻译', async () => {
        const env = setup();
        env.image.src = 'https://wiki.bambulab.com/h2/manual/1.gif?v=2';
        env.hover(); expect(env.roots).toHaveLength(0);
        env.image.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
        env.hover(); expect(env.roots).toHaveLength(0);
        env.image.src = 'data:image/png;base64,iVBORw0KGgo=';
        env.hover(); expect(env.button()).toBeTruthy();
        env.dispatch(env.image, 'pointerout'); vi.advanceTimersByTime(500);
        // 显式右键主动翻译仍可在用户明确要求时处理 GIF 并恢复原图
        env.image.src = 'https://wiki.bambulab.com/h2/manual/2.GIF';
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true);
        await flush(); expect(env.bitmap()).toBeTruthy();
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage()).toBe(true);
        expect(env.bitmap()).toBeNull(); expect(env.image.style.opacity).not.toBe('0');
    });
    it.each(['size', 'marker', 'intrinsic'])('600ms 等待中改变 %s 后不显示入口', mode => {
        const env = setup(); env.dispatch(env.image, 'pointerover');
        vi.advanceTimersByTime(300);
        if (mode === 'size') env.setRect({left: 20, top: 40, width: 64, height: 64, right: 84, bottom: 104});
        if (mode === 'marker') env.image.className = 'avatar';
        if (mode === 'intrinsic') {Object.assign(env.image, {naturalWidth: 32, naturalHeight: 32});}
        vi.advanceTimersByTime(300); expect(env.roots).toHaveLength(0);
    });
    it('已显示的空闲入口变为头像后撤下并释放观察器，去掉标记后可重入', () => {
        const env = setup(); env.hover(); env.image.className = 'avatar'; env.notify('class'); env.runFrames();
        expect(env.roots[0].querySelector('.fr-image-controls')).toBeNull();
        expect(env.observers[0].disconnect).toHaveBeenCalled();
        env.image.className = ''; env.hover(); expect(env.button()).toBeTruthy();
    });
    it('从正文图移动到图标取消旧等待', () => {
        const env = setup(); env.dispatch(env.image, 'pointerover');
        const icon = document.createElement('img'); icon.className = 'icon';
        icon.getBoundingClientRect = env.image.getBoundingClientRect; env.parent.append(icon);
        env.dispatch(icon, 'pointerover'); vi.advanceTimersByTime(600);
        expect(env.roots).toHaveLength(0);
    });
    it('头像可通过可信右键主动翻译、恢复、再翻译', async () => {
        const env = setup(); env.image.className = 'avatar'; env.hover(); expect(env.roots).toHaveLength(0);
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        expect(env.bitmap()).toBeTruthy();
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage()).toBe(true);
        expect(env.bitmap()).toBeNull();
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage()).toBe(true); await flush();
        expect(env.bitmap()).toBeTruthy(); expect(client.translate).toHaveBeenCalledTimes(1);
    });
    it('翻译期间新增头像标记不撤下进度或丢失恢复入口', async () => {
        const env = setup(); const pending = deferred<typeof result>(); client.translate.mockReturnValue(pending.promise);
        env.hover(); env.click(); await flush();
        env.image.className = 'avatar'; env.notify('class'); env.runFrames();
        expect(env.button().dataset.phase).toBe('loading');
        env.dispatch(env.image, 'pointermove'); env.runFrames();
        pending.resolve(result); await flush(); expect(env.bitmap()).toBeTruthy();
        env.click(); expect(env.bitmap()).toBeNull(); expect(env.button()).toBeTruthy();
    });
});

describe('视频预览不自动显示图片翻译', () => {
    it.each(['videoPlayer', 'videoComponent', 'video-poster', 'video-thumbnail', 'video-preview', 'video-cover', 'movie_player', 'ytp-cued-thumbnail-overlay'])('没有 video 元素时识别 %s 容器', marker => {
        const env = setup(); env.parent.setAttribute('data-testid', marker);
        env.hover(); expect(env.roots).toHaveLength(0);
    });
    it.each(['ytd-thumbnail', 'yt-thumbnail-view-model'])('识别 %s 中的视频缩略图', tag => {
        const env = setup(); const wrapper = document.createElement(tag); env.parent.append(wrapper); wrapper.append(env.image);
        env.hover(); expect(env.roots).toHaveLength(0);
    });
    it.each([
        'https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/cover.jpg',
        'https://pbs.twimg.com/amplify_video_thumb/123/img/cover.jpg',
        'https://pbs.twimg.com/tweet_video_thumb/123.jpg',
        'https://i.ytimg.com/vi/123/hqdefault.jpg',
        'https://i.ytimg.com/vi_webp/123/maxresdefault.webp',
    ])('尚无播放器时按封面来源排除 %s', source => {
        const env = setup(); env.image.src = source; env.hover(); expect(env.roots).toHaveLength(0);
    });
    it.each([
        ['https://x.com/user/status/123/video/1', false],
        ['https://twitter.com/user/status/123/video/2', false],
        ['https://www.youtube.com/watch?v=123', false],
        ['https://www.youtube.com/shorts/123', false],
        ['https://youtu.be/123', false],
        ['https://x.com/user/status/123/photo/1', true],
        ['https://www.youtube.com/@user', true],
        ['https://youtu.be/', true],
        ['https://example.test/watch?v=123', true],
        ['http://[invalid', true],
        ['', true],
    ])('视频链接 %s 的入口预期为 %s', (href, expected) => {
        const env = setup(); const anchor = document.createElement('a'); anchor.setAttribute('href', href);
        env.parent.append(anchor); anchor.append(env.image);
        env.hover(); expect(env.roots.length > 0).toBe(expected);
    });
    it('未标记播放器内重叠的视频排除封面，但旁边的视频不影响配图', () => {
        const env = setup(); const video = document.createElement('video'); env.parent.append(video);
        video.getBoundingClientRect = env.image.getBoundingClientRect;
        env.hover(); expect(env.roots).toHaveLength(0);
        video.getBoundingClientRect = () => ({left: 500, top: 40, right: 900, bottom: 240, width: 400, height: 200}) as DOMRect;
        env.hover(); expect(env.button()).toBeTruthy();
    });
    it('帖子中相邻视频不影响图片，并且普通配图不按 URL 的查询参数误判', () => {
        const env = setup();
        const article = document.createElement('article'); document.body.append(article); article.append(env.parent);
        const player = document.createElement('div'); player.setAttribute('data-testid', 'videoPlayer'); article.append(player);
        player.append(document.createElement('video'));
        env.image.src = 'https://pbs.twimg.com/media/photo.jpg?label=ext_tw_video_thumb';
        env.hover(); expect(env.button()).toBeTruthy();
    });
    it('深层视频组件在播放器初始化前排除封面', () => {
        const env = setup(); env.parent.setAttribute('data-testid', 'videoPlayer');
        let parent: Element = env.parent;
        for (let index = 0; index < 3; index++) {const nested = document.createElement('div'); parent.append(nested); parent = nested;}
        parent.append(env.image); env.hover(); expect(env.roots).toHaveLength(0);
    });
    it('远层普通容器不导致扫描整页，正常图片可以显示', () => {
        const env = setup(); let parent: Element = env.parent;
        for (let index = 0; index < 6; index++) {const nested = document.createElement('div'); parent.append(nested); parent = nested;}
        parent.append(env.image); env.hover(); expect(env.button()).toBeTruthy();
    });
    it('播放器在等待中或提示显示后接管图片时撤下自动入口', () => {
        const env = setup(); env.dispatch(env.image, 'pointerover');
        env.parent.setAttribute('data-testid', 'videoPlayer'); vi.advanceTimersByTime(600);
        expect(env.roots).toHaveLength(0);
        env.parent.removeAttribute('data-testid'); env.hover(); expect(env.button()).toBeTruthy();
        const video = document.createElement('video'); video.getBoundingClientRect = env.image.getBoundingClientRect; env.parent.append(video);
        env.notify('', 'childList'); env.runFrames();
        expect(env.roots[0].querySelector('.fr-image-controls')).toBeNull();
        video.remove(); env.hover(); expect(env.button()).toBeTruthy();
    });
    it('视频预览覆盖层不能借局部图片发现重新显示入口', () => {
        const env = setup(); env.parent.setAttribute('data-testid', 'videoPlayer');
        const cover = document.createElement('span'); env.parent.append(cover);
        env.dispatch(cover, 'pointermove', true, {clientX: 100, clientY: 100}); env.runFrames(); vi.advanceTimersByTime(600);
        expect(env.roots).toHaveLength(0);
    });
});

 describe('漫画模式复用单图翻译与显示权', () => {
    function readerPage() {
        const env = setup();
        vi.stubGlobal('Element', env.image.ownerDocument.defaultView!.Element);
        Object.assign(env.windowObject, {location: {href: 'https://mangaplus.shueisha.co.jp/viewer/1024050'}});
        env.image.className = 'zao-image'; env.parent.className = 'zao-image-container';
        return env;
    }
    it('同屏排队图片显示处理中，完成后可读取且不额外启动翻译', async () => {
        const env=readerPage(),first=deferred<typeof result>(),secondResult=deferred<typeof result>(),thirdResult=deferred<typeof result>();
        const second=addSecondHoverImage(env,()=>({left:20,right:420,top:260,bottom:460,width:400,height:200} as DOMRect));
        second.className='zao-image';
        const third=addSecondHoverImage(env,()=>({left:20,right:420,top:480,bottom:680,width:400,height:200} as DOMRect));
        third.className='zao-image';
        Object.assign(document,{elementsFromPoint:(_x:number,y:number)=>[y<250?env.image:y<470?second:third,env.parent,document.body]});
        client.translate.mockReturnValueOnce(first.promise).mockReturnValueOnce(secondResult.promise).mockReturnValueOnce(thirdResult.promise);
        mountImageTranslator();toggleMangaTranslation();await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();expect(list.status).toBe('ready');if(list.status!=='ready')throw Error('no candidates');
        expect(list.items).toHaveLength(3);expect(client.translate).toHaveBeenCalledTimes(2);
        const token=list.items[2].token,signal=new AbortController().signal;
        expect(await readMangaReadingCandidate(token,signal)).toEqual({status:'pending'});
        expect(client.translate).toHaveBeenCalledTimes(2);
        const cancelled=new AbortController();cancelled.abort();
        expect(await readMangaReadingCandidate(token,cancelled.signal)).toEqual({status:'cancelled'});
        first.resolve(result);await flush();expect(client.translate).toHaveBeenCalledTimes(3);
        expect(await readMangaReadingCandidate(token,signal)).toEqual({status:'pending'});
        secondResult.resolve(result);thirdResult.resolve(result);await flush();
        expect(await readMangaReadingCandidate(token,signal)).toMatchObject({status:'ready',lines:[{text:'完整译文'}]});
        expect(client.translate).toHaveBeenCalledTimes(3);
    });
    it.each(['source','removed','hidden','route','close','unmount'] as const)('排队图片在 %s 后不能继续报告处理中',async change=>{
        const env=readerPage(),first=deferred<typeof result>(),secondResult=deferred<typeof result>();
        const second=addSecondHoverImage(env,()=>({left:20,right:420,top:260,bottom:460,width:400,height:200} as DOMRect));second.className='zao-image';
        const third=addSecondHoverImage(env,()=>({left:20,right:420,top:480,bottom:680,width:400,height:200} as DOMRect));third.className='zao-image';
        Object.assign(document,{elementsFromPoint:(_x:number,y:number)=>[y<250?env.image:y<470?second:third,env.parent,document.body]});
        client.translate.mockReturnValueOnce(first.promise).mockReturnValueOnce(secondResult.promise);
        mountImageTranslator();toggleMangaTranslation();await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();if(list.status!=='ready')throw Error('no candidates');
        const token=list.items[2].token,signal=new AbortController().signal;
        expect(await readMangaReadingCandidate(token,signal)).toEqual({status:'pending'});
        if(change==='source')third.src='https://example.test/changed.png';
        if(change==='removed')third.remove();
        if(change==='hidden')env.extraStyles.set(third,{display:'none',visibility:'visible',opacity:'1'});
        if(change==='route')Object.assign(env.windowObject,{location:{href:'https://mangaplus.shueisha.co.jp/viewer/changed'}});
        if(change==='close')toggleMangaTranslation();
        if(change==='unmount')unmountImageTranslator();
        expect((await readMangaReadingCandidate(token,signal)).status).toBe(change==='unmount'?'unavailable':'stale');
        first.resolve(result);secondResult.resolve(result);await flush();
    });
    it('排队页开始失败后返回错误状态',async()=>{
        const env=readerPage(),first=deferred<typeof result>(),secondResult=deferred<typeof result>();
        const second=addSecondHoverImage(env,()=>({left:20,right:420,top:260,bottom:460,width:400,height:200} as DOMRect));second.className='zao-image';
        Object.assign(document,{elementsFromPoint:(_x:number,y:number)=>[y<250?env.image:second,env.parent,document.body]});
        client.translate.mockReturnValueOnce(first.promise).mockReturnValueOnce(secondResult.promise);
        mountImageTranslator();toggleMangaTranslation();await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();if(list.status!=='ready')throw Error('no candidates');
        const token=list.items[1].token,signal=new AbortController().signal;
        first.resolve(result);await flush();secondResult.reject(new Error('translation failed'));await flush();
        expect(await readMangaReadingCandidate(token,signal)).toEqual({status:'error'});
    });
    it('按需读取已显示图片，换源后拒绝旧令牌且不启动翻译', async () => {
        const env=readerPage();Object.assign(document,{elementsFromPoint:()=>[env.image,env.parent,document.body]});
        mountImageTranslator();expect(toggleMangaTranslation()).toBe(true);await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();expect(list.status).toBe('ready');
        if(list.status!=='ready')throw new Error('no candidates');
        expect(list.items).toHaveLength(1);expect(list.items[0].kind).toBe('image');
        const calls=client.translate.mock.calls.length;
        expect(await readMangaReadingCandidate(list.items[0].token,new AbortController().signal)).toMatchObject({status:'ready',lines:[{text:'完整译文'}]});
        const invalid=vi.fn(),stop=observeMangaReadingCandidate(list.items[0].token,invalid);expect(stop).toBeTypeOf('function');
        for(const [name,listener] of env.windowObject.addEventListener.mock.calls)if(name==='scroll')(listener as EventListener)(new Event('scroll'));
        expect(invalid).not.toHaveBeenCalled();
        env.image.src='https://example.test/changed.png';
        expect(await readMangaReadingCandidate(list.items[0].token,new AbortController().signal)).toEqual({status:'stale'});
        for(const [name,listener] of env.windowObject.addEventListener.mock.calls)if(name==='scroll')(listener as EventListener)(new Event('scroll'));
        env.runFrames();
        expect(invalid).toHaveBeenCalledOnce();stop!();
        expect(client.translate).toHaveBeenCalledTimes(calls);
    });
    it.each(['scroll','route','configuration','unmount'] as const)('按需图片令牌在 %s 后失效，重挂不能复活旧身份',async change=>{
        const env=readerPage();settings.useCache=false;Object.assign(document,{elementsFromPoint:()=>[env.image,env.parent,document.body]});
        mountImageTranslator();toggleMangaTranslation();await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();if(list.status!=='ready'||!list.items.length)throw Error('missing image');
        const token=list.items[0].token;
        if(change==='scroll')for(const [name,listener] of env.windowObject.addEventListener.mock.calls)if(name==='scroll')(listener as EventListener)(new Event('scroll'));
        if(change==='route')Object.assign(env.windowObject,{location:{href:'https://mangaplus.shueisha.co.jp/viewer/999'}});
        if(change==='configuration'){settings.to='en';await flush();}
        if(change==='unmount'){unmountImageTranslator();mountImageTranslator();toggleMangaTranslation();await flush();}
        expect((await readMangaReadingCandidate(token,new AbortController().signal)).status).not.toBe('ready');
    });
    it('按需遮挡只忽略扩展持有的面板，不相信网页伪造标记',async()=>{
        const env=readerPage(),owned=document.createElement('aside'),fake=document.createElement('aside');
        fake.setAttribute('data-fluent-read-ui','');document.body.append(owned,fake);
        let front=owned;Object.assign(document,{elementsFromPoint:()=>[front,env.image,env.parent,document.body]});
        const release=registerMangaReadingOverlayHost(owned);mountImageTranslator();toggleMangaTranslation();await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();if(list.status!=='ready'||!list.items.length)throw Error('missing image');
        expect((await readMangaReadingCandidate(list.items[0].token,new AbortController().signal)).status).toBe('ready');
        const releaseCurrent=registerMangaReadingOverlayHost(owned);release();
        expect((await readMangaReadingCandidate(list.items[0].token,new AbortController().signal)).status).toBe('ready');
        front=fake;expect(await readMangaReadingCandidate(list.items[0].token,new AbortController().signal)).toEqual({status:'stale'});
        releaseCurrent();owned.remove();fake.remove();
    });
    it('网页预置伪造标记的兄弟层变为前景时关闭已读快照',async()=>{
        const env=readerPage(),fake=document.createElement('aside');fake.setAttribute('data-fluent-read-ui','');document.body.append(fake);
        let covered=false;Object.assign(document,{elementsFromPoint:()=>covered?[fake,env.image,env.parent,document.body]:[env.image,env.parent,document.body]});
        toggleMangaTranslation();await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();if(list.status!=='ready'||!list.items.length)throw Error('missing image');
        expect((await readMangaReadingCandidate(list.items[0].token,new AbortController().signal)).status).toBe('ready');
        const invalid=vi.fn(),release=observeMangaReadingCandidate(list.items[0].token,invalid);expect(release).toBeTypeOf('function');
        const reader=env.observers.find(observer=>observer.observe.mock.calls[0]?.[1]?.attributeFilter?.includes('data-manga-reader'))!;
        covered=true;reader.callback([{target:fake,type:'attributes',attributeName:'style'} as unknown as MutationRecord],{} as MutationObserver);
        env.runFrames();expect(invalid).toHaveBeenCalledOnce();release!();fake.remove();
    });
    it.each(['hide','source'] as const)('网页标记祖先后 %s 仍立即关闭已读快照',async change=>{
        const env=readerPage();Object.assign(document,{elementsFromPoint:()=>[env.image,env.parent,document.body]});
        toggleMangaTranslation();await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();if(list.status!=='ready'||!list.items.length)throw Error('missing image');
        expect((await readMangaReadingCandidate(list.items[0].token,new AbortController().signal)).status).toBe('ready');
        const invalid=vi.fn(),release=observeMangaReadingCandidate(list.items[0].token,invalid);expect(release).toBeTypeOf('function');
        env.parent.setAttribute('data-fluent-read-ui','');
        if(change==='hide')env.extraStyles.set(env.parent,{display:'none',visibility:'visible',opacity:'1'});
        else env.image.src='https://example.test/changed.png';
        const reader=env.observers.find(observer=>observer.observe.mock.calls[0]?.[1]?.attributeFilter?.includes('data-manga-reader'))!;
        reader.callback([{target:change==='hide'?env.parent:env.image,type:'attributes',attributeName:change==='hide'?'style':'src'} as unknown as MutationRecord],{} as MutationObserver);
        expect(invalid).toHaveBeenCalledOnce();release!();
    });
    function cacheChapter(env: ReturnType<typeof readerPage>, count: number) {
        let current = 0, nearby = -1;
        const rect = (index: number) => ({left:20,right:420,top:current===index?40:nearby===index?900:5000,
            bottom:current===index?240:nearby===index?1100:5200,width:400,height:200}) as DOMRect;
        env.image.getBoundingClientRect=()=>rect(0);
        const pages=[env.image];
        for(let i=1;i<count;i++){const image=addSecondHoverImage(env,()=>rect(i));image.src+=`?${i}`;image.className='zao-image';pages.push(image);}
        const scroll=()=>{for(const [name,callback] of env.windowObject.addEventListener.mock.calls)if(name==='scroll')(callback as EventListener)(new Event('scroll'));env.runFrames();};
        const arrive = async (index: number, near = -1) => {current=index;nearby=near;scroll();await flush();env.runFrames();await flush();};
        // visit 表示到达后停稳；同检查点返页与附近预合成仍使用 arrive/near，不推进阅读器的停留窗口。
        return {pages, arrive, visit:async(index:number,near=-1)=>{
            await arrive(index,near);vi.advanceTimersByTime(180);env.runFrames();await flush();
        }, near:(index:number)=>{nearby=index;scroll();}};
    }
    function canvasChapter() {
        const env = readerPage();
        // 该 DOM 夹具以微任务驱动编码；原生摘要需要宿主事件循环，故仅在此控制异步端口。
        // 仍对完整 BufferSource 求真实 SHA-256，并保留子视图范围及独立的 32 字节结果。
        vi.stubGlobal('crypto', {subtle: {digest: vi.fn(async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
            expect(algorithm).toBe('SHA-256');
            const bytes = ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : new Uint8Array(data);
            return Uint8Array.from(createHash('sha256').update(bytes).digest()).buffer;
        })}});
        Object.assign(env.windowObject, {location: {href: 'https://manga.bilibili.com/mc123/456', origin: 'https://manga.bilibili.com'}});
        env.parent.innerHTML = '<div class="images-container"><div class="view-container"><div class="image-container"><div class="bullet-screen"><div class="bullet-container"></div></div></div></div></div>';
        const page = document.createElement('canvas'); page.width = 400; page.height = 200; page.getBoundingClientRect = env.image.getBoundingClientRect;
        env.parent.querySelector('.image-container')!.prepend(page);
        const interaction = env.parent.querySelector('.bullet-container')!;
        Object.assign(document, {elementFromPoint: () => interaction});
        vi.stubGlobal('createImageBitmap', vi.fn(async () => ({width: 10, height: 20, close: vi.fn()})));
        return {...env, page, interaction};
    }
    it.each(['canvas','background','segment'] as const)('漫画 %s 处理中可按需查看状态，来源改变后失效',async surface=>{
        const env=surface==='canvas'?canvasChapter():readerPage(), pending=deferred<typeof result>(), pendingSecond=deferred<typeof result>();
        vi.stubGlobal('DOMRect',class {constructor(public x:number,public y:number,public width:number,public height:number){}get left(){return this.x;}get top(){return this.y;}get right(){return this.x+this.width;}get bottom(){return this.y+this.height;}});
        let changeSource:()=>void;
        if(surface==='canvas') {
            const makeCanvas = (top: number) => {
                const canvas=document.createElement('canvas');canvas.width=400;canvas.height=200;
                canvas.getBoundingClientRect=()=>({left:20,right:420,top,bottom:top+200,width:400,height:200} as DOMRect);
                const container=document.createElement('div');container.className='image-container';container.append(canvas);
                const bullet=document.createElement('div');bullet.className='bullet-screen';const interaction=document.createElement('div');interaction.className='bullet-container';bullet.append(interaction);container.append(bullet);
                env.parent.querySelector('.view-container')!.append(container);
                return {canvas, interaction};
            };
            const second=makeCanvas(260), third=makeCanvas(480);
            Object.assign(document,{elementFromPoint:(_x:number,y:number)=>y<250?(env as ReturnType<typeof canvasChapter>).interaction:y<470?second.interaction:third.interaction});
            changeSource=()=>{third.canvas.width=401;};
        } else if(surface==='background') {
            Object.assign(env.windowObject,{location:{href:'https://comic.pixiv.net/viewer/stories/123',origin:'https://comic.pixiv.net'}});
            env.image.remove();
            const makeBg = (id: string, slug: string, top: number) => {
                const page=document.createElement('div');page.id=id;page.style.backgroundImage=`url("blob:https://comic.pixiv.net/${slug}")`;
                page.getBoundingClientRect=()=>({left:20,right:420,top,bottom:top+200,width:400,height:200} as DOMRect);env.parent.append(page);
                env.extraStyles.set(page,{display:'block',visibility:'visible',opacity:'1',backgroundImage:page.style.backgroundImage,backgroundSize:'contain',backgroundRepeat:'no-repeat',backgroundOrigin:'padding-box',backgroundPosition:'50% 50%'});
                return page;
            };
            const page=makeBg('page-1','waiting',40), second=makeBg('page-2','waiting2',260), third=makeBg('page-3','waiting3',480);
            Object.assign(document,{elementFromPoint:(_x:number,y:number)=>y<250?page:y<470?second:third});
            toggleMangaTranslation();
            for(let step=0;step<4;step++){await flush();env.runFrames();await flush();}
            changeSource=()=>{third.style.backgroundImage='url("blob:https://comic.pixiv.net/changed")';};
        } else {
            Object.defineProperty(env.image,'naturalHeight',{value:6000});env.setRect({left:20,top:-1800,width:400,height:6000,right:420,bottom:4200});
            Object.assign(env.imageStyle,{paddingTop:'0px',paddingRight:'0px',paddingBottom:'0px',paddingLeft:'0px',borderTopWidth:'0px',borderRightWidth:'0px',borderBottomWidth:'0px',borderLeftWidth:'0px',objectFit:'fill'});
            Object.assign(document,{elementFromPoint:()=>env.image});
            changeSource=()=>{env.image.src='https://example.test/changed.png';};
        }
        client.translate.mockReturnValueOnce(pending.promise).mockReturnValueOnce(pendingSecond.promise);
        expect(toggleMangaTranslation()).toBe(true);await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();if(list.status!=='ready')throw Error('no candidates');
        const matching=list.items.filter(candidate=>candidate.kind===surface);expect(matching.length).toBeGreaterThanOrEqual(2);
        const item=matching.at(-1);
        const token=item!.token,signal=new AbortController().signal,count=client.translate.mock.calls.length;
        expect(count).toBe(2);expect(await readMangaReadingCandidate(token,signal)).toEqual({status:'pending'});
        expect(client.translate).toHaveBeenCalledTimes(count);
        changeSource();expect(await readMangaReadingCandidate(token,signal)).toEqual({status:'stale'});
        pending.resolve(result);pendingSecond.resolve(result);await flush();
    });
    it('取消后的原生编码迟迟不回调，重挂也不能开始下一次读取',async()=>{
        const env=canvasChapter();client.translate.mockResolvedValue({...result,image:'',mangaPatches:{width:400,height:200,patches:[]}});
        toggleMangaTranslation();await flush();env.runFrames();await flush();
        let list=getMangaReadingCandidates();if(list.status!=='ready'||!list.items.length)throw Error('missing canvas');
        env.setAutoEncode(false);const abort=new AbortController(),pending=readMangaReadingCandidate(list.items[0].token,abort.signal);
        try {
            await flush();expect(env.pendingPng).toHaveLength(1);abort.abort();expect(await pending).toEqual({status:'cancelled'});
            for(let attempt=0;attempt<3;attempt++){
                unmountImageTranslator();mountImageTranslator();env.setAutoEncode(true);toggleMangaTranslation();await flush();env.runFrames();await flush();
                list=getMangaReadingCandidates();if(list.status!=='ready'||!list.items.length)throw Error('missing remounted canvas');
                expect(await readMangaReadingCandidate(list.items[0].token,new AbortController().signal)).toEqual({status:'unavailable'});
                expect(env.pendingPng).toHaveLength(1);
            }
            env.pendingPng[0](new Blob(['late']));await flush();
            expect((await readMangaReadingCandidate(list.items[0].token,new AbortController().signal)).status).toBe('ready');
        } finally {abort.abort();env.pendingPng[0]?.(new Blob(['cleanup']));}
    });
    it('完整入口把画布准备、阶段进度、交互遮罩和缓存复用接到同一漫画会话', async () => {
        const env = canvasChapter(), statuses: MangaTranslationStatus[] = [];
        const stop = subscribeMangaTranslation(status => statuses.push(status));
        settings.from = 'ko'; settings.imageTranslationMangaDownloadConfirmed = true;
        const packet = {...result, image: '', mangaPatches: {width: 400, height: 200, patches: [{x: 0, y: 0, width: 10, height: 20, image: 'data:image/png;base64,AQID'}]}};
        client.translate.mockImplementation(async (_image, _source, _title, options) => {
            options.onProgress('preparing', 20);
            options.onProgress('recognizing', 50);
            return packet;
        });
        expect(toggleMangaTranslation()).toBe(true); await flush(); env.runFrames(); await flush();
        expect(client.prepare).not.toHaveBeenCalled();
        expect(client.translate).toHaveBeenCalledWith(expect.any(String), 'ko', 'Image fixture', expect.objectContaining({manga: true, timeoutMs: 300_000}));
        expect(statuses).toContainEqual(expect.objectContaining({stage: 'preparing', progress: 20}));
        expect(statuses).toContainEqual(expect.objectContaining({stage: 'recognizing', progress: 50}));
        const surface = env.roots.at(-1)!.querySelector('canvas')!;
        expect(surface.style.display).toBe('block'); expect(env.page.width).toBe(400);
        const candidates=getMangaReadingCandidates();expect(candidates.status).toBe('ready');
        if(candidates.status!=='ready')throw Error('missing canvas');
        expect(candidates.items[0].kind).toBe('canvas');
        expect(await readMangaReadingCandidate(candidates.items[0].token,new AbortController().signal)).toMatchObject({status:'ready',lines:[{text:'完整译文'}]});
        toggleMangaTranslation(); await flush(); expect(surface.style.display).toBe('none');
        toggleMangaTranslation(); await flush(); expect(surface.style.display).toBe('block'); expect(client.translate).toHaveBeenCalledOnce();
        Object.assign(document, {elementFromPoint: () => document.createElement('aside')});
        for (const [name, listener] of env.windowObject.addEventListener.mock.calls) if (name === 'scroll') (listener as EventListener)(new Event('scroll'));
        env.runFrames(); await flush();
        expect(surface.style.display).toBe('none');
        stop(); unmountImageTranslator(); expect(surface).toMatchObject({width: 0, height: 0});
    });
    it('漫画画布在准备进度期间暂停后拒绝迟到进度和结果绘制', async () => {
        const env = canvasChapter(), pending = deferred<typeof result>(), statuses: MangaTranslationStatus[] = [];
        const stop = subscribeMangaTranslation(status => statuses.push(status));
        settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockReturnValue(pending.promise);
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); expect(client.translate).toHaveBeenCalledOnce();
        const {signal, onProgress} = client.translate.mock.calls[0][3] as {signal: AbortSignal; onProgress: (stage: string, progress?: number) => void};
        toggleMangaTranslation(); await flush(); const count = statuses.length;
        expect(signal.aborted).toBe(true); onProgress('preparing', 99); pending.resolve(result); await flush();
        expect(statuses.slice(count).every(status => !status.active && status.progress !== 99)).toBe(true);
        expect(client.prepare).not.toHaveBeenCalled();
        expect(env.page).toMatchObject({width: 400, height: 200}); stop();
    });
    it('完整入口探测同源背景漫画并在快照识别后复用页面缓存', async () => {
        const env = readerPage();
        Object.assign(env.windowObject, {location: {href: 'https://comic.pixiv.net/viewer/stories/123', origin: 'https://comic.pixiv.net'}});
        vi.stubGlobal('DOMRect', class {constructor(public x: number, public y: number, public width: number, public height: number) {} get left() {return this.x;} get top() {return this.y;} get right() {return this.x + this.width;} get bottom() {return this.y + this.height;}});
        env.image.remove(); const page = document.createElement('div'); page.id = 'page-1'; page.style.backgroundImage = 'url("blob:https://comic.pixiv.net/fixture")'; page.getBoundingClientRect = env.image.getBoundingClientRect; env.parent.append(page);
        env.extraStyles.set(page, {display: 'block', visibility: 'visible', opacity: '1', backgroundImage: page.style.backgroundImage, backgroundSize: 'contain', backgroundRepeat: 'no-repeat', backgroundOrigin: 'padding-box', backgroundPosition: '50% 50%'});
        Object.assign(document, {elementFromPoint: () => page});
        client.translate.mockResolvedValue({...result, lines: []});
        // The first discovery starts the image probe; its ready callback schedules the actual reader entry.
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        expect(toggleMangaTranslation()).toBe(true); await flush(); env.runFrames(); await flush();
        expect(client.translate).toHaveBeenCalledWith(expect.any(String), 'auto', 'Image fixture', expect.objectContaining({manga: true}));
        const candidates=getMangaReadingCandidates();expect(candidates.status).toBe('ready');
        if(candidates.status!=='ready')throw Error('missing background');
        expect(candidates.items[0].kind).toBe('background');
        expect(await readMangaReadingCandidate(candidates.items[0].token,new AbortController().signal)).toEqual({status:'empty'});
        toggleMangaTranslation(); await flush(); toggleMangaTranslation(); await flush(); expect(client.translate).toHaveBeenCalledOnce();
        expect(page.style.backgroundImage).toContain('blob:https://comic.pixiv.net/fixture');
        unmountImageTranslator(); expect(env.canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
    });
    it.each(['canvas','background','segment'] as const)('漫画 %s 失败复用紧凑恢复条，单页重试进入会话且暂停/卸载清理', async surface => {
        const env=surface==='canvas'?canvasChapter():readerPage(),statuses:MangaTranslationStatus[]=[];
        const stop=subscribeMangaTranslation(status=>statuses.push(status));settings.imageTranslationMangaPrefetchPages=0;
        vi.stubGlobal('DOMRect',class {constructor(public x:number,public y:number,public width:number,public height:number){}get left(){return this.x;}get top(){return this.y;}get right(){return this.x+this.width;}get bottom(){return this.y+this.height;}});
        if(surface==='background') {
            Object.assign(env.windowObject,{location:{href:'https://comic.pixiv.net/viewer/stories/123',origin:'https://comic.pixiv.net'}});
            env.image.remove();const page=document.createElement('div');page.id='page-1';page.style.backgroundImage='url("blob:https://comic.pixiv.net/recovery")';page.getBoundingClientRect=env.image.getBoundingClientRect;env.parent.append(page);
            env.extraStyles.set(page,{display:'block',visibility:'visible',opacity:'1',backgroundImage:page.style.backgroundImage,backgroundSize:'contain',backgroundRepeat:'no-repeat',backgroundOrigin:'padding-box',backgroundPosition:'50% 50%'});
            Object.assign(document,{elementFromPoint:()=>page});
            toggleMangaTranslation();await flush();env.runFrames();await flush();
        }
        if(surface==='segment') {
            Object.defineProperty(env.image,'naturalHeight',{value:6000});env.setRect({left:20,top:40,width:400,height:6000,right:420,bottom:6040});
            Object.assign(env.imageStyle,{paddingTop:'0px',paddingRight:'0px',paddingBottom:'0px',paddingLeft:'0px',borderTopWidth:'0px',borderRightWidth:'0px',borderBottomWidth:'0px',borderLeftWidth:'0px',objectFit:'fill'});
            Object.assign(document,{elementFromPoint:()=>env.image});
        }
        client.translate.mockRejectedValueOnce(createImageTranslationFailure('provider error detail',{errorCode:'language'}));
        expect(toggleMangaTranslation()).toBe(true);await flush();env.runFrames();await flush();
        const list=getMangaReadingCandidates();if(list.status!=='ready')throw Error('no candidates');
        const candidate=list.items.find(item=>item.kind===surface);expect(candidate).toBeDefined();
        expect(await readMangaReadingCandidate(candidate!.token,new AbortController().signal)).toEqual({status:'error'});
        const feedback=env.roots.at(-1)!.querySelector<HTMLElement>('.fr-image-feedback')!;
        expect(feedback.hidden).toBe(false);expect(feedback.querySelector('.fr-image-error-details')!.textContent).toContain('provider error detail');
        expect(statuses.at(-1)).toMatchObject({errors:1,pending:false});
        env.dispatch(feedback.querySelector('.fr-image-model-settings')!,'click');await flush();
        expect(client.settings).toHaveBeenLastCalledWith({type:'openOptionsPage',section:'settings-services',service:'localTranslation'});
        settings.uiLanguage='en-US';await flush();expect(feedback.querySelector('.fluent-read-image-translation-button')!.textContent).toBe('Retry');
        const pending=deferred<typeof result>();client.translate.mockReturnValueOnce(pending.promise);
        env.dispatch(feedback.querySelector('.fluent-read-image-translation-button')!,'click');await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);expect(statuses.at(-1)).toMatchObject({pending:true,errors:0});expect(feedback.isConnected).toBe(false);
        pending.resolve({...result,lines:[]});await flush();env.runFrames();await flush();
        expect(statuses.at(-1)).toMatchObject({pending:false,errors:0,completed:1});
        toggleMangaTranslation();await flush();expect(env.roots.at(-1)!.querySelector('.fr-image-feedback')).toBeNull();
        const originalCanvas=surface==='canvas'?(env as ReturnType<typeof canvasChapter>).page:undefined;
        unmountImageTranslator();expect(env.canvases.filter(canvas=>canvas!==originalCanvas).every(canvas=>canvas.width===0 && canvas.height===0)).toBe(true);
        if(originalCanvas)expect(originalCanvas).toMatchObject({width:400,height:200});stop();
    });
    it.each([
        ['https://mangalib.me/ru/1--title/read/v22/c129?p=2','ru','<div data-reader-mode="vertical"><main data-reader-info-visible="true"><div><div data-page="2" data-target></div></div></main></div>'],
        ['https://mangahub.ru/read/123?page=2','ru','<reader-viewer><reader-scan class="reader-viewer-scan" data-target></reader-scan></reader-viewer>'],
        ['https://comic.naver.com/webtoon/detail?titleId=855297&no=1','ko','<div id="sectionContWide" data-target></div>'],
    ])('自动漫画路径 %s 统一走 PaddleOCR 并使用 %s，缓存复用并尊重手动源语言', async (href,source,markup) => {
        const env=readerPage();Object.assign(env.windowObject,{location:{href}});env.parent.innerHTML=markup;
        env.parent.querySelector('[data-target]')!.appendChild(env.image);env.image.className='reader-viewer-img';env.image.id='content_image_0';
        settings.from='auto';settings.imageTranslationMangaDownloadConfirmed=true;settings.imageTranslationOcrEngine='paddle';
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();
        expect(client.prepare).not.toHaveBeenCalled();
        expect(client.translate).toHaveBeenCalledWith(expect.any(String),source,expect.any(String),expect.objectContaining({manga:true}));
        expect(settings.from).toBe('auto');expect(env.bitmap()).not.toBeNull();
        toggleMangaTranslation();await flush();expect(env.bitmap()).toBeNull();toggleMangaTranslation();await flush();
        expect(client.translate).toHaveBeenCalledOnce();expect(client.prepare).not.toHaveBeenCalled();
        settings.from='en';await flush();env.runFrames();await flush();
        expect(client.translate.mock.calls.at(-1)?.[1]).toBe('en');expect(client.prepare).not.toHaveBeenCalled();
    });
    it('已知俄语漫画页的普通图片翻译仍遵循全局自动源语言', async () => {
        const env=readerPage();Object.assign(env.windowObject,{location:{href:'https://mangalib.me/ru/1--title/read/v22/c129'}});
        env.hover();env.click();await flush();
        expect(client.translate).toHaveBeenCalledWith(expect.any(String),'auto',expect.any(String),expect.not.objectContaining({manga:true}));
    });
    it('活动的自动俄语漫画被用户规则接管后使用全局自动语言，不复用旧语言译图', async () => {
        const env=readerPage(),href='https://mangalib.me/ru/1--title/read/v22/c129';Object.assign(env.windowObject,{location:{href}});
        env.parent.innerHTML='<div data-reader-mode="vertical"><main data-reader-info-visible="true"><div><div data-page="1" data-target></div></div></main></div>';
        env.parent.querySelector('[data-target]')!.appendChild(env.image);settings.imageTranslationMangaDownloadConfirmed=true;
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();expect(client.translate.mock.calls.at(-1)?.[1]).toBe('ru');
        settings.imageTranslationMangaSites=[{hostname:'mangalib.me',pathPrefix:'/ru/1--title/read/v22/c129',selector:'.zao-image'}];
        await flush();env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);expect(client.translate.mock.calls.at(-1)?.[1]).toBe('auto');
        expect(settings.from).toBe('auto');expect(client.prepare).not.toHaveBeenCalled();
    });
    it('自动韩语漫画的长图分段快照共用有效语言，原图尺寸保留', async () => {
        vi.stubGlobal('DOMRect',class {constructor(public x:number,public y:number,public width:number,public height:number){}get left(){return this.x;}get top(){return this.y;}get right(){return this.x+this.width;}get bottom(){return this.y+this.height;}});
        const env=readerPage();Object.assign(env.windowObject,{location:{href:'https://comic.naver.com/webtoon/detail?titleId=855297&no=1'}});
        env.parent.id='sectionContWide';env.image.id='content_image_0';Object.defineProperty(env.image,'naturalHeight',{value:6000});
        Object.assign(env.imageStyle,{paddingTop:'0px',paddingRight:'0px',paddingBottom:'0px',paddingLeft:'0px',borderTopWidth:'0px',borderRightWidth:'0px',borderBottomWidth:'0px',borderLeftWidth:'0px',objectFit:'fill'});
        env.setRect({left:20,top:40,width:400,height:6000,right:420,bottom:6040});
        settings.from='auto';settings.imageTranslationMangaDownloadConfirmed=true;settings.imageTranslationMangaPrefetchPages=0;
        client.translate.mockResolvedValue({...result,lines:[]});toggleMangaTranslation();await flush(); env.runFrames(); await flush();
        expect(client.prepare).not.toHaveBeenCalled();
        expect(client.translate).toHaveBeenCalledWith(expect.any(String),'ko',expect.any(String),expect.objectContaining({manga:true,mangaViewport:{x:0,y:0,width:400,height:2048}}));
        expect(settings.from).toBe('auto');expect(env.image.naturalHeight).toBe(6000);
        Object.assign(document,{elementFromPoint:()=>env.image});env.runFrames();await flush();
        const candidates=getMangaReadingCandidates();expect(candidates.status).toBe('ready');
        if(candidates.status!=='ready')throw Error('missing segment');
        expect(candidates.items[0]).toMatchObject({kind:'segment',segment:{top:0}});
        expect(await readMangaReadingCandidate(candidates.items[0].token,new AbortController().signal)).toEqual({status:'empty'});
        unmountImageTranslator();expect(env.image.style.opacity).not.toBe('0');
    });
    it.each(['ru', 'ko-KR', 'ar', 'he'])('漫画 %s 统一走 PaddleOCR，暂停再开复用译图且不准备 Tesseract 语言包', async source => {
        const env = readerPage();settings.from = source;settings.imageTranslationOcrEngine = 'paddle';settings.imageTranslationMangaDownloadConfirmed = true;
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();
        expect(client.prepare).not.toHaveBeenCalled();
        expect(client.translate).toHaveBeenCalledWith(expect.any(String), source, expect.any(String), expect.objectContaining({manga: true}));
        expect(env.bitmap()).not.toBeNull();toggleMangaTranslation();await flush();expect(env.bitmap()).toBeNull();
        toggleMangaTranslation();await flush();expect(env.bitmap()).not.toBeNull();
        expect(client.prepare).not.toHaveBeenCalled();expect(client.translate).toHaveBeenCalledOnce();
    });
    it('漫画配置变化后的刷新帧前不发起旧请求，帧后按当前配置开始', async () => {
        const env=readerPage();settings.from='ru';settings.imageTranslationMangaDownloadConfirmed=true;
        expect(toggleMangaTranslation()).toBe(true);await flush();
        expect(client.prepare).not.toHaveBeenCalled();expect(client.translate).not.toHaveBeenCalled();
        env.runFrames();await flush();
        expect(client.prepare).not.toHaveBeenCalled();
        expect(client.translate).toHaveBeenCalledWith(expect.any(String),'ru',expect.any(String),expect.objectContaining({manga:true}));
    });
    it('漫画识别失败保留原图与重试能力，重新开启会话可恢复', async () => {
        const env = readerPage();settings.from = 'ru';client.translate.mockRejectedValueOnce(new Error('模型加载失败'));
        const listener = vi.fn(), stop = subscribeMangaTranslation(listener);
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();expect(client.prepare).not.toHaveBeenCalled();
        expect(env.bitmap()).toBeNull();expect(env.image.style.opacity).not.toBe('0');
        expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({errors: 1}));
        toggleMangaTranslation();await flush();toggleMangaTranslation();await flush();
        expect(client.prepare).not.toHaveBeenCalled();expect(client.translate).toHaveBeenCalledTimes(2);expect(env.bitmap()).not.toBeNull();stop();
    });
    it.each(['pause', 'language', 'unmount'])('漫画识别在途 %s 后不写入旧结果、不改原图', async action => {
        const env = readerPage();settings.from = 'ko';settings.imageTranslationMangaDownloadConfirmed = true;
        const wait = deferred<typeof result>();client.translate.mockReturnValueOnce(wait.promise);
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();expect(client.translate).toHaveBeenCalledOnce();
        const signal = client.translate.mock.calls[0][3].signal as AbortSignal;
        if (action === 'pause') toggleMangaTranslation();
        if (action === 'language') {client.translate.mockReturnValueOnce(deferred<typeof result>().promise); settings.from = 'ru';}
        if (action === 'unmount') unmountImageTranslator();
        await flush();wait.resolve(result);await flush();
        expect(client.prepare).not.toHaveBeenCalled();expect(env.bitmap()).toBeNull();expect(env.image.style.opacity).not.toBe('0');
        expect(signal.aborted).toBe(true);
    });
    it('漫画识别失败后通过会话重试，失败与成功同步更新页面状态', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        client.translate.mockRejectedValueOnce(new Error('first failed')).mockRejectedValueOnce(new Error('retry failed'));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        expect(statuses.at(-1)).toMatchObject({active: true, errors: 1, completed: 0, pending: false});
        const retry = env.roots.at(-1)!.querySelector('.fluent-read-image-translation-button') as HTMLButtonElement;
        expect(retry.hidden).toBe(false); env.dispatch(retry, 'click'); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        expect(statuses.at(-1)).toMatchObject({active: true, errors: 1, completed: 0, pending: false});
        expect(retry.hidden).toBe(false); env.dispatch(retry, 'click'); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3); expect(client.prepare).not.toHaveBeenCalled();
        expect(env.bitmap()).not.toBeNull();
        expect(statuses.at(-1)).toMatchObject({active: true, errors: 0, completed: 1, pending: false});
        stop();
    });
    it('漫画失败重试等待并发槽位空闲后排队执行', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        const second = addSecondHoverImage(env, () => env.image.getBoundingClientRect()); second.className = 'zao-image';
        const third = addSecondHoverImage(env, () => env.image.getBoundingClientRect()); third.className = 'zao-image';
        const waitingSecond = deferred<typeof result>(), waitingThird = deferred<typeof result>();
        client.translate.mockRejectedValueOnce(new Error('first failed')).mockReturnValueOnce(waitingSecond.promise).mockReturnValueOnce(waitingThird.promise);
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);
        expect(statuses.at(-1)).toMatchObject({active: true, errors: 1, pending: true});
        const retry = Array.from(env.roots.at(-1)!.querySelectorAll('.fluent-read-image-translation-button')).find(button => (button as HTMLButtonElement).dataset.phase === 'error') as HTMLButtonElement;
        expect(retry).toBeTruthy(); env.dispatch(retry, 'click'); await flush();
        env.dispatch(retry, 'click'); env.dispatch(retry, 'click'); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);
        waitingSecond.resolve(result); waitingThird.resolve(result); await flush(); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(4); expect(client.prepare).not.toHaveBeenCalled();
        expect(statuses.at(-1)).toMatchObject({active: true, errors: 0, completed: 3, pending: false});
        stop();
    });
    it('漫画失败重试排队后暂停不会启动旧页', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        const second = addSecondHoverImage(env, () => env.image.getBoundingClientRect()); second.className = 'zao-image';
        const third = addSecondHoverImage(env, () => env.image.getBoundingClientRect()); third.className = 'zao-image';
        const waitingSecond = deferred<typeof result>(), waitingThird = deferred<typeof result>();
        client.translate.mockRejectedValueOnce(new Error('first failed')).mockReturnValueOnce(waitingSecond.promise).mockReturnValueOnce(waitingThird.promise);
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        const signal = client.translate.mock.calls[1][3].signal as AbortSignal;
        const retry = Array.from(env.roots.at(-1)!.querySelectorAll('.fluent-read-image-translation-button')).find(button => (button as HTMLButtonElement).dataset.phase === 'error') as HTMLButtonElement;
        env.dispatch(retry, 'click'); await flush(); expect(client.translate).toHaveBeenCalledTimes(3);
        toggleMangaTranslation(); expect(signal.aborted).toBe(true); waitingSecond.resolve(result); waitingThird.resolve(result); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3); expect(client.prepare).not.toHaveBeenCalled();
    });

    it('漫画失败重试排队后切换语言，使用新语言开始处理', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        const second = addSecondHoverImage(env, () => env.image.getBoundingClientRect()); second.className = 'zao-image';
        const third = addSecondHoverImage(env, () => env.image.getBoundingClientRect()); third.className = 'zao-image';
        const waitingSecond = deferred<typeof result>(), waitingThird = deferred<typeof result>();
        client.translate.mockRejectedValueOnce(new Error('first failed')).mockReturnValueOnce(waitingSecond.promise).mockReturnValueOnce(waitingThird.promise);
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        const retry = Array.from(env.roots.at(-1)!.querySelectorAll('.fluent-read-image-translation-button')).find(button => (button as HTMLButtonElement).dataset.phase === 'error') as HTMLButtonElement;
        env.dispatch(retry, 'click'); await flush(); expect(client.translate).toHaveBeenCalledTimes(3);
        const signal = client.translate.mock.calls[1][3].signal as AbortSignal;
        settings.from = 'en'; await flush(); env.runFrames(); await flush();
        waitingSecond.resolve(result); waitingThird.resolve(result); await flush(); await flush();
        expect(signal.aborted).toBe(true); expect(client.prepare).not.toHaveBeenCalled();
        expect(client.translate.mock.calls.slice(3).length).toBeGreaterThan(0);
        expect(client.translate.mock.calls.slice(3).every(call => call[1] === 'en')).toBe(true);
    });
    it('漫画页面隐藏时拒绝失败重试，恢复可见后仍可重试', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('first failed')); toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        const retry = env.roots.at(-1)!.querySelector('.fluent-read-image-translation-button') as HTMLButtonElement;
        Object.defineProperty(document, 'hidden', {configurable: true, value: true});
        env.dispatch(retry, 'click'); await flush(); expect(client.translate).toHaveBeenCalledTimes(1);
        expect(retry.hidden).toBe(false);
        Object.defineProperty(document, 'hidden', {configurable: true, value: false});
        env.dispatch(retry, 'click'); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2); expect(client.prepare).not.toHaveBeenCalled();
        expect(env.bitmap()).not.toBeNull();
    });
    it('卸载后失效的漫画重试按钮不再发起请求', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('first failed')); toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        const retry = env.roots.at(-1)!.querySelector('.fluent-read-image-translation-button') as HTMLButtonElement;
        unmountImageTranslator(); env.dispatch(retry, 'click'); await flush();
        expect(client.translate).toHaveBeenCalledTimes(1); expect(client.prepare).not.toHaveBeenCalled();
    });
    it('漫画暂停后右键单页失败，重试按钮仍可恢复翻译', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('first failed')).mockRejectedValueOnce(new Error('second failed'));
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); expect(client.translate).toHaveBeenCalledTimes(1);
        toggleMangaTranslation(); expect(statuses.at(-1)).toMatchObject({active: false});
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        const retry = env.roots.at(-1)!.querySelector('.fluent-read-image-translation-button') as HTMLButtonElement;
        expect(retry.hidden).toBe(false); env.dispatch(retry, 'click'); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3); expect(client.prepare).not.toHaveBeenCalled();
        expect(env.bitmap()).not.toBeNull(); expect(statuses.at(-1)).toMatchObject({active: false});
        stop();
    });
    it('漫画暂停后右键失败，再切换识别语言时按新语言重新翻译', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('first failed')).mockRejectedValueOnce(new Error('second failed'));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); toggleMangaTranslation();
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        const retry = env.roots.at(-1)!.querySelector('.fluent-read-image-translation-button') as HTMLButtonElement;
        expect(retry.hidden).toBe(false); settings.from = 'en'; await flush();
        env.dispatch(retry, 'click'); await flush();
        expect(client.prepare).not.toHaveBeenCalled(); expect(client.translate).toHaveBeenCalledTimes(3);
        expect(client.translate.mock.calls[2][1]).toBe('en'); expect(env.bitmap()).not.toBeNull();
    });
    it.each(['success', 'failure'] as const)('暂停后右键任务在途重开漫画会话，%s 与会话状态同步', async outcome => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('first failed'));
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); toggleMangaTranslation();
        const pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        toggleMangaTranslation(); await flush();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: true, errors: 0, completed: 0});
        expect(client.translate).toHaveBeenCalledTimes(2);
        if (outcome === 'success') pending.resolve(result); else pending.reject(new Error('second failed'));
        await flush(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2); expect(client.prepare).not.toHaveBeenCalled();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: false, errors: outcome === 'success' ? 0 : 1, completed: outcome === 'success' ? 1 : 0});
        if (outcome === 'success') expect(env.bitmap()).not.toBeNull();
        else expect((env.roots.at(-1)!.querySelector('.fluent-read-image-translation-button') as HTMLButtonElement).hidden).toBe(false);
        stop();
    });
    async function queuedPausedManga() {
        const env = readerPage();settings.from = 'ru';settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('first failed'));
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();toggleMangaTranslation();
        const old = deferred<typeof result>();client.translate.mockReturnValueOnce(old.promise);
        env.dispatch(env.image, 'contextmenu');expect(toggleContextMenuImage(env.image.src)).toBe(true);await flush();
        toggleMangaTranslation();await flush();toggleMangaTranslation();
        env.dispatch(env.image, 'contextmenu');expect(toggleContextMenuImage(env.image.src)).toBe(true);await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        const feedback = env.roots.at(-1)!.querySelector('.fr-image-feedback') as HTMLElement;
        return {env, old, feedback};
    }
    it('暂停后右键单页等待旧任务结束时展示可取消的排队反馈', async () => {
        const {old, feedback} = await queuedPausedManga();
        expect(feedback.hidden).toBe(false);
        expect(feedback.textContent).toMatch(/等待|排队/);
        expect(Array.from(feedback.querySelectorAll('button')).some(button => !button.hidden && /取消/.test(button.textContent || ''))).toBe(true);
        old.resolve(result);await flush();await flush();
        expect(client.prepare).not.toHaveBeenCalled();expect(client.translate).toHaveBeenCalledTimes(3);
    });
    it.each(['resolve', 'reject'] as const)('取消暂停单页排队，旧任务迟到 %s 不启动待处理任务', async late => {
        const {env, old, feedback} = await queuedPausedManga();
        const cancel = Array.from(feedback.querySelectorAll('button')).find(button => !button.hidden && /取消/.test(button.textContent || ''));
        expect(cancel).toBeTruthy();env.dispatch(cancel!, 'click');await flush();
        expect(feedback.hidden).toBe(true);
        if (late === 'resolve') old.resolve(result);else old.reject(new Error('late failure'));
        await flush();await flush();env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);expect(env.bitmap()).toBeNull();
    });
    it.each(['resolve', 'reject'] as const)('取消排队后再次右键，旧任务迟到 %s 只启动新等待一次', async late => {
        const {env, old, feedback} = await queuedPausedManga();
        const cancel = Array.from(feedback.querySelectorAll('button')).find(button => !button.hidden && /取消/.test(button.textContent || ''));
        expect(cancel).toBeTruthy();env.dispatch(cancel!, 'click');await flush();
        const next = deferred<typeof result>();client.translate.mockReturnValueOnce(next.promise);
        env.dispatch(env.image, 'contextmenu');expect(toggleContextMenuImage(env.image.src)).toBe(true);await flush();
        expect(feedback.hidden).toBe(false);expect(feedback.textContent).toMatch(/等待|排队/);
        if (late === 'resolve') old.resolve(result);else old.reject(new Error('late failure'));
        await flush();await flush();expect(client.translate).toHaveBeenCalledTimes(3);expect(env.bitmap()).toBeNull();
        next.resolve(result);await flush();await flush();expect(client.translate).toHaveBeenCalledTimes(3);expect(env.bitmap()).not.toBeNull();
    });
    it.each([['source', 'resolve'], ['source', 'reject'], ['config', 'resolve'], ['config', 'reject'], ['unmount', 'resolve'], ['unmount', 'reject']] as const)(
        '暂停单页排队期间 %s，旧任务迟到 %s 不启动待处理任务', async (change, late) => {
            const {env, old} = await queuedPausedManga();
            if (change === 'source') {env.image.src = 'https://example.test/changed-page.png';env.notify();env.runFrames();}
            if (change === 'config') settings.from = 'en';
            if (change === 'unmount') unmountImageTranslator();
            await flush();
            if (late === 'resolve') old.resolve(result);else old.reject(new Error('late failure'));
            await flush();await flush();env.runFrames();await flush();
            expect(client.translate).toHaveBeenCalledTimes(2);expect(env.bitmap()).toBeNull();
        });
    it.each(['resolve', 'reject'] as const)('暂停单页排队后来源先变化而布局帧未运行，旧任务迟到 %s 也清除等待提示', async late => {
        const {env, old, feedback} = await queuedPausedManga();
        expect(feedback.hidden).toBe(false);env.image.src = 'https://example.test/changed-before-layout.png';
        if (late === 'resolve') old.resolve(result);else old.reject(new Error('late failure'));
        await flush();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        expect(feedback.hidden).toBe(true);expect(env.bitmap()).toBeNull();
    });
    it.each(['resolve', 'reject'] as const)('暂停单页排队后重开漫画，旧任务迟到 %s 只启动会话拥有的任务', async late => {
        const {env, old, feedback} = await queuedPausedManga();
        const next = deferred<typeof result>();client.translate.mockReturnValueOnce(next.promise);
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        toggleMangaTranslation();await flush();expect(statuses.at(-1)).toMatchObject({active: true, pending: true});
        expect(client.translate).toHaveBeenCalledTimes(2);
        if (late === 'resolve') old.resolve(result);else old.reject(new Error('late failure'));
        await flush();await flush();env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);expect(env.bitmap()).toBeNull();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: true});
        expect(feedback.textContent).not.toMatch(/排队/);
        next.resolve(result);await flush();await flush();expect(client.translate).toHaveBeenCalledTimes(3);
        expect(env.bitmap()).not.toBeNull();stop();
    });
    it('接管右键任务后暂停取消，旧任务迟到不清除新的单页任务', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('first failed'));
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); toggleMangaTranslation();
        const old = deferred<typeof result>(), current = deferred<typeof result>();
        let inFlight = 0, maximum = 0;
        const track = (promise: Promise<typeof result>) => {inFlight++; maximum = Math.max(maximum, inFlight);return promise.finally(() => {inFlight--;});};
        client.translate.mockImplementationOnce(() => track(old.promise)).mockImplementationOnce(() => track(current.promise));
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        const oldSignal = client.translate.mock.calls[1][3].signal as AbortSignal;
        toggleMangaTranslation(); await flush(); expect(statuses.at(-1)).toMatchObject({active: true, pending: true});
        toggleMangaTranslation(); expect(oldSignal.aborted).toBe(true);
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2); expect(inFlight).toBe(1);
        old.resolve(result); await flush(); await flush(); expect(env.bitmap()).toBeNull();
        expect(client.translate).toHaveBeenCalledTimes(3); expect(maximum).toBe(1);
        toggleMangaTranslation(); await flush();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: true, errors: 0, completed: 0});
        expect(client.translate).toHaveBeenCalledTimes(3);
        current.resolve(result); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3); expect(env.bitmap()).not.toBeNull();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: false, errors: 0, completed: 1});
        stop();
    });
    it('接管的任务忽略取消时，暂停重开须等待旧请求结束再启动新任务', async () => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('first failed'));
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); toggleMangaTranslation();
        const old = deferred<typeof result>(), next = deferred<typeof result>();
        let inFlight = 0, maximum = 0;
        const track = (promise: Promise<typeof result>) => {inFlight++; maximum = Math.max(maximum, inFlight);return promise.finally(() => {inFlight--;});};
        client.translate.mockImplementationOnce(() => track(old.promise)).mockImplementationOnce(() => track(next.promise));
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        const signal = client.translate.mock.calls[1][3].signal as AbortSignal;
        toggleMangaTranslation(); await flush(); expect(statuses.at(-1)).toMatchObject({active: true, pending: true});
        toggleMangaTranslation(); expect(signal.aborted).toBe(true); toggleMangaTranslation(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2); expect(inFlight).toBe(1);
        expect(statuses.at(-1)).toMatchObject({active: true, pending: true, errors: 0, completed: 0});
        old.resolve(result); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3); expect(maximum).toBe(1);
        expect(env.bitmap()).toBeNull();
        next.resolve(result); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3); expect(env.bitmap()).not.toBeNull();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: false, errors: 0, completed: 1});
        stop();
    });
    it.each(['resolve', 'reject'] as const)('普通单图在途时开启漫画取消旧请求，迟到 %s 不覆盖漫画结果', async late => {
        const env = readerPage(); settings.from = 'en';
        const old = deferred<typeof result>(), current = deferred<typeof result>();
        let inFlight = 0, maximum = 0;
        const track = (promise: Promise<typeof result>) => {inFlight++; maximum = Math.max(maximum, inFlight);return promise.finally(() => {inFlight--;});};
        client.translate.mockImplementationOnce(() => track(old.promise)).mockImplementationOnce(() => track(current.promise));
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        expect(client.translate).toHaveBeenCalledOnce();
        const firstOptions = client.translate.mock.calls[0][3], oldSignal = firstOptions.signal as AbortSignal;
        expect(firstOptions.manga).toBeUndefined();
        toggleMangaTranslation(); await flush();
        expect(oldSignal.aborted).toBe(true); expect(client.translate).toHaveBeenCalledOnce(); expect(inFlight).toBe(1);
        expect(statuses.at(-1)).toMatchObject({active: true, pending: true, errors: 0, completed: 0});
        if (late === 'resolve') old.resolve(result); else old.reject(new Error('late ordinary image failure'));
        await flush(); await flush(); expect(client.translate).toHaveBeenCalledOnce();
        env.runFrames(); await flush(); await flush(); expect(client.translate).toHaveBeenCalledTimes(2); expect(maximum).toBe(1);
        expect(client.translate.mock.calls[1][3].manga).toBe(true);
        expect(statuses.at(-1)).toMatchObject({active: true, pending: true, errors: 0, completed: 0});
        current.resolve(result); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2); expect(env.bitmap()).not.toBeNull();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: false, errors: 0, completed: 1});
        stop();
    });
    it('开启漫画时先撤下已完成的普通译图，漫画无可绘结果时保留原图', async () => {
        const env = readerPage();
        env.dispatch(env.image, 'contextmenu');
        expect(toggleContextMenuImage(env.image.src)).toBe(true);
        await flush();
        const ordinary = env.bitmap()!;
        expect(ordinary.isConnected).toBe(true);
        const manga = deferred<typeof result>();
        client.translate.mockReturnValueOnce(manga.promise);

        toggleMangaTranslation(); await flush();
        expect(client.translate.mock.calls[1][3].manga).toBe(true);
        expect(ordinary.isConnected).toBe(false);
        expect(env.image.style.opacity).not.toBe('0');
        manga.resolve({...result, lines: []}); await flush();
        expect(env.bitmap()).toBeNull();
        expect(env.image.style.opacity).not.toBe('0');
    });
    it.each(['hidden', 'scroll'] as const)('普通单图交接等待期间进入 %s，旧任务结束后仍等待可调度', async pause => {
        const env = readerPage(); settings.from = 'en';
        const old = deferred<typeof result>(), current = deferred<typeof result>(); client.translate.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        const signal = client.translate.mock.calls[0][3].signal as AbortSignal;
        toggleMangaTranslation(); await flush(); expect(signal.aborted).toBe(true);
        if (pause === 'hidden') {
            Object.defineProperty(document, 'hidden', {configurable: true, value: true});
            document.dispatchEvent(new document.defaultView!.Event('visibilitychange'));
        } else for (const [name, callback] of env.windowObject.addEventListener.mock.calls) {
            if (name === 'scroll') (callback as EventListener)(new Event('scroll'));
        }
        env.runFrames(); await flush(); old.resolve(result); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledOnce(); expect(env.bitmap()).toBeNull();
        if (pause === 'hidden') {
            Object.defineProperty(document, 'hidden', {configurable: true, value: false});
            document.dispatchEvent(new document.defaultView!.Event('visibilitychange'));
        } else vi.advanceTimersByTime(180);
        env.runFrames(); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2); expect(client.translate.mock.calls[1][3].manga).toBe(true);
        current.resolve(result); await flush(); await flush(); expect(env.bitmap()).not.toBeNull();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: false, errors: 0, completed: 1});
        stop();
    });
    it.each(['source', 'route'] as const)('交接等待结束后发现帧之前改变 %s，不使用旧页面身份', async change => {
        const env = readerPage(); settings.from = 'en';
        const old = deferred<typeof result>(), current = deferred<typeof result>(); client.translate.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        toggleMangaTranslation(); await flush();
        old.resolve(result); await flush(); await flush();
        expect(client.translate).toHaveBeenCalledOnce(); expect(env.bitmap()).toBeNull();
        if (change === 'source') {env.image.src = 'https://example.test/new-page.png'; env.notify();}
        else {
            (env.windowObject as typeof env.windowObject & {location: {href: string}}).location.href = 'https://mangaplus.shueisha.co.jp/viewer/1024051';
            document.dispatchEvent(new document.defaultView!.Event('fluentread-route-change'));
        }
        env.runFrames(); await flush(); await flush();
        if (change === 'route') {
            expect(client.translate).toHaveBeenCalledOnce(); expect(env.bitmap()).toBeNull();
            expect(statuses.at(-1)).toMatchObject({active: false, pending: false});
        } else {
            expect(env.image.src).toBe('https://example.test/new-page.png');
            expect(client.translate).toHaveBeenCalledTimes(2); expect(client.translate.mock.calls[1][3].manga).toBe(true);
            current.resolve(result); await flush(); await flush(); expect(env.bitmap()).not.toBeNull();
            expect(statuses.at(-1)).toMatchObject({active: true, pending: false, errors: 0, completed: 1});
        }
        stop();
    });
    it.each(['resolve', 'reject'] as const)('交接等待期间卸载重挂载，旧任务迟到 %s 不触发新 reader', async late => {
        const env = readerPage(); settings.from = 'en';
        const old = deferred<typeof result>(), current = deferred<typeof result>(); client.translate.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        toggleMangaTranslation(); await flush(); expect(client.translate).toHaveBeenCalledOnce();
        unmountImageTranslator(); mountImageTranslator(); toggleMangaTranslation(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        expect(statuses.at(-1)).toMatchObject({active: true, pending: true, errors: 0, completed: 0});
        env.windowObject.requestAnimationFrame.mockClear();
        if (late === 'resolve') old.resolve(result); else old.reject(new Error('late ordinary image failure'));
        await flush(); await flush();
        expect(env.windowObject.requestAnimationFrame).not.toHaveBeenCalled();
        expect(client.translate).toHaveBeenCalledTimes(2); expect(env.bitmap()).toBeNull();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: true, errors: 0, completed: 0});
        current.resolve(result); await flush(); await flush(); expect(env.bitmap()).not.toBeNull();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: false, errors: 0, completed: 1});
        stop();
    });
    it.each([['source', 'resolve'], ['source', 'reject'], ['language', 'resolve'], ['language', 'reject']] as const)('接管的任务在途时改变 %s，旧请求迟到 %s 不覆盖新页面', async (change, late) => {
        const env = readerPage(); settings.from = 'ru'; settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('first failed'));
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); toggleMangaTranslation();
        const pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        const oldSignal = client.translate.mock.calls[1][3].signal as AbortSignal;
        toggleMangaTranslation(); await flush(); expect(statuses.at(-1)).toMatchObject({active: true, pending: true});
        if (change === 'source') {env.image.src = 'https://example.test/new-page.png'; env.notify(); env.runFrames();}
        else settings.from = 'en';
        await flush(); expect(oldSignal.aborted).toBe(true);
        if (late === 'resolve') pending.resolve(result); else pending.reject(new Error('old request failed'));
        await flush(); env.runFrames(); await flush();
        expect(client.prepare).not.toHaveBeenCalled();
        if (change === 'language') {
            expect(client.translate).toHaveBeenCalledTimes(3); expect(client.translate.mock.calls[2][1]).toBe('en');
        } else {
            expect(env.image.src).toBe('https://example.test/new-page.png');
            expect(client.translate).toHaveBeenCalledTimes(3);
        }
        expect(env.bitmap()).not.toBeNull();
        expect(statuses.at(-1)).toMatchObject({active: true, pending: false, errors: 0, completed: 1});
        stop();
    });
    it('漫画识别失败后暂停再开可以重试，已确认状态不丢失', async () => {
        const env = readerPage();settings.from = 'ru';settings.imageTranslationMangaDownloadConfirmed = true;
        client.translate.mockRejectedValueOnce(new Error('download failed'));
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();expect(env.bitmap()).toBeNull();
        toggleMangaTranslation();await flush();toggleMangaTranslation();await flush();
        expect(client.prepare).not.toHaveBeenCalled();expect(client.translate).toHaveBeenCalledTimes(2);expect(env.bitmap()).not.toBeNull();
    });

    it('漫画右键恢复只卸下显示层，缓存画布保留；来源失效时才释放旧画布', async () => {
        const env = readerPage(); settings.imageTranslationMangaPrefetchPages = 0;
        vi.stubGlobal('createImageBitmap', vi.fn(async () => ({width: 10, height: 20, close: vi.fn()})));
        client.translate.mockResolvedValue({...result, image: '', mangaPatches: {width: 400, height: 200, patches: [{x: 0, y: 0, width: 10, height: 20, image: 'data:image/png;base64,AQID'}]}});
        toggleMangaTranslation(); await flush(); const canvas = env.bitmap() as HTMLCanvasElement;
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true);
        expect(canvas).toMatchObject({width: 400, height: 200}); expect(canvas.isConnected).toBe(false);
        env.dispatch(env.image, 'contextmenu'); expect(toggleContextMenuImage(env.image.src)).toBe(true); await flush();
        expect(env.bitmap()).toBe(canvas); expect(client.translate).toHaveBeenCalledOnce();
        env.image.src = 'https://example.test/new-page.png';
        // Both reader and overlay observers now watch style; deliver this source mutation
        // to the actual overlay observer, whose public filter also owns opacity/alt changes.
        const layout = env.observers.find(observer => observer.observe.mock.calls[0]?.[1]?.attributeFilter?.includes('alt'))!;
        layout.callback([{type: 'attributes', attributeName: 'src', target: env.image} as unknown as MutationRecord], {} as MutationObserver);
        expect(canvas).toMatchObject({width: 0, height: 0}); expect(env.image.style.opacity).not.toBe('0');
    });

    it.each([new Error('warm decode failed'), 'warm decode failed'])('附近预合成失败=%s不自动重试，返回页面仍可主动恢复', async failure => {
        const env = readerPage(); settings.imageTranslationMangaPrefetchPages = 0; settings.imageTranslationMangaCachePages = 2;
        const chapter = cacheChapter(env, 10), decode = vi.fn(async () => ({width: 10, height: 20, close: vi.fn()}));
        vi.stubGlobal('createImageBitmap', decode);
        client.translate.mockResolvedValue({...result, image: '', mangaPatches: {width: 400, height: 200, patches: [{x: 0, y: 0, width: 10, height: 20, image: 'data:image/png;base64,AQID'}]}});
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); await chapter.visit(3); await chapter.visit(6); await chapter.visit(9);
        decode.mockRejectedValueOnce(failure); const count = decode.mock.calls.length;
        await chapter.visit(9, 0); expect(decode).toHaveBeenCalledTimes(count + 1);
        for (let index = 0; index < 3; index++) {await chapter.visit(9, 0);}
        expect(decode).toHaveBeenCalledTimes(count + 1); expect(client.translate).toHaveBeenCalledTimes(4);
        await chapter.visit(0); expect(client.translate).toHaveBeenCalledTimes(5); expect(chapter.pages[0].style.opacity).toBe('0');
    });
    it('漫画状态订阅者抛错不打断卸载，原图和全部监听仍归还且能重新挂载', async () => {
        const env = readerPage(); toggleMangaTranslation(); await flush();
        expect(env.image.style.opacity).toBe('0');
        let broken = false;
        const stopBroken = subscribeMangaTranslation(() => {if (broken) throw new Error('observer failed');});
        const healthy = vi.fn(), stopHealthy = subscribeMangaTranslation(healthy);
        try {
            broken = true;
            expect(() => unmountImageTranslator()).not.toThrow();
            expect(env.image.style.opacity).not.toBe('0'); expect(env.bitmap()).toBeNull();
            expect(healthy).toHaveBeenLastCalledWith(expect.objectContaining({available: false, active: false}));
            expect(env.windowObject.removeEventListener).toHaveBeenCalled();
        } finally {
            broken = false; stopBroken(); stopHealthy();
            // 故障基线在卸载中途退出；允许此隔离用例归还残留资源后结束。
            mountImageTranslator(); unmountImageTranslator();
        }
        mountImageTranslator(); toggleMangaTranslation(); await flush();
        expect(env.image.style.opacity).toBe('0'); unmountImageTranslator();
        expect(env.image.style.opacity).not.toBe('0');
    });

    it('状态通知期间新订阅者只收到一次当前快照，不重复进入正在发送的通知', async () => {
        const env = readerPage(); const pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
        toggleMangaTranslation(); await flush(); const nested = vi.fn(); let stopNested: (() => void) | undefined;
        const stop = subscribeMangaTranslation(status => {
            if (status.stage === 'recognizing' && !stopNested) stopNested = subscribeMangaTranslation(nested);
        });
        try {
            client.translate.mock.calls[0][3].onProgress('recognizing', 42);
            expect(nested).toHaveBeenCalledOnce();
            expect(nested).toHaveBeenLastCalledWith(expect.objectContaining({stage: 'recognizing', progress: 42}));
        } finally {stop(); stopNested?.(); pending.resolve(result); await flush();}
        expect(env.bitmap()).not.toBeNull();
    });

    it('初始状态接收失败仍返回退订函数，不泄漏无法退订的订阅', () => {
        let broken = true, stop: (() => void) | undefined;
        const listener = () => {if (broken) throw new Error('initial observer failed');};
        try {
            expect(() => {stop = subscribeMangaTranslation(listener);}).not.toThrow();
            expect(stop).toBeTypeOf('function'); stop!();
        } finally {broken = false; (stop || subscribeMangaTranslation(listener))();}
    });

    it('发送期间退订尚未接收的监听器，不再向它交付当前状态', async () => {
        const env = readerPage(), pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
        toggleMangaTranslation(); await flush(); let stopNext!: () => void;
        const stopFirst = subscribeMangaTranslation(status => {if (status.stage === 'cleaning') stopNext();});
        const next = vi.fn(); stopNext = subscribeMangaTranslation(next); next.mockClear();
        try {
            client.translate.mock.calls[0][3].onProgress('cleaning', 0.5);
            expect(next).not.toHaveBeenCalled();
        } finally {stopFirst(); stopNext(); pending.resolve(result); await flush();}
        expect(env.bitmap()).not.toBeNull();
    });

    it('每个订阅获得独立状态，修改自身快照不改变其他订阅和漫画显示', async () => {
        const env = readerPage(), pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
        toggleMangaTranslation(); await flush();
        const stopMutator = subscribeMangaTranslation(status => {status.active = false; status.stage = 'preparing'; status.progress = -99;});
        const healthy = vi.fn(), stopHealthy = subscribeMangaTranslation(healthy);
        try {
            client.translate.mock.calls[0][3].onProgress('cleaning', 50);
            expect(healthy).toHaveBeenLastCalledWith(expect.objectContaining({active: true, stage: 'cleaning', progress: 83}));
        } finally {stopMutator(); stopHealthy(); pending.resolve(result); await flush();}
        expect(env.image.style.opacity).toBe('0');
    });
    it('漫画默认快速缓存可保留十二张正常页，第十三张才淘汰最早结果',async()=>{
        const env=readerPage();settings.imageTranslationMangaPrefetchPages=0;const chapter=cacheChapter(env,13);
        toggleMangaTranslation();await flush();
        for(let i=1;i<13;i++)await chapter.visit(i);
        expect(client.translate).toHaveBeenCalledTimes(13);await chapter.visit(1);expect(client.translate).toHaveBeenCalledTimes(13);
        await chapter.visit(0);expect(client.translate).toHaveBeenCalledTimes(14);
    });
    it('局部结果直接显示画布，越过快速缓存后重建只解码图块，不重做 OCR 或翻译',async()=>{
        const env=readerPage();settings.imageTranslationMangaPrefetchPages=0;settings.imageTranslationMangaCachePages=1;
        const chapter=cacheChapter(env,7),decode=vi.fn().mockImplementation(async()=>({width:10,height:20,close:vi.fn()}));vi.stubGlobal('createImageBitmap',decode);
        client.translate.mockResolvedValue({...result,image:'',mangaPatches:{width:400,height:200,patches:[{x:0,y:0,width:10,height:20,image:'data:image/png;base64,AQID'}]}});
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();expect(env.bitmap()?.tagName).toBe('CANVAS');expect(env.decoded).toHaveLength(0);
        await chapter.visit(3);await chapter.visit(6);expect(client.translate).toHaveBeenCalledTimes(3);
        const before=decode.mock.calls.length;await chapter.visit(0);expect(decode).toHaveBeenCalledTimes(before+1);expect(client.translate).toHaveBeenCalledTimes(3);
        expect(env.bitmap()?.tagName).toBe('CANVAS');expect(chapter.pages[0].style.opacity).toBe('0');
        unmountImageTranslator();expect(env.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
    });
    it('预译挤出快速缓存后预合成不能撤下当前页，另一页处理期间仍可对照原文',async()=>{
        const env=readerPage();settings.imageTranslationMangaPrefetchPages=0;settings.imageTranslationMangaCachePages=1;
        const chapter=cacheChapter(env,4),decode=vi.fn().mockImplementation(async()=>({width:10,height:20,close:vi.fn()}));vi.stubGlobal('createImageBitmap',decode);
        const translated={...result,image:'',mangaPatches:{width:400,height:200,patches:[{x:0,y:0,width:10,height:20,image:'data:image/png;base64,AQID'}]}};
        const next=deferred<typeof translated>(),third=deferred<typeof translated>(),fourth=deferred<typeof translated>();
        client.translate.mockResolvedValueOnce(translated).mockReturnValueOnce(next.promise).mockReturnValueOnce(third.promise).mockReturnValueOnce(fourth.promise);
        settings.imageTranslationMangaPrefetchPages=3;toggleMangaTranslation();await flush(); env.runFrames(); await flush();
        expect(chapter.pages[0].style.opacity).toBe('0');
        next.resolve(translated);await flush();
        const displayed=env.roots.at(-1)!.querySelector('.fluent-read-image-translation-bitmap');
        for(let i=0;i<3;i++){env.scroll();env.runFrames();await flush();env.runFrames();await flush();expect(chapter.pages[0].style.opacity).toBe('0');}
        expect(displayed!.isConnected).toBe(true);expect(client.translate).toHaveBeenCalledTimes(4);
        toggleMangaTranslation();expect(chapter.pages[0].style.opacity).not.toBe('0');
        toggleMangaTranslation();expect(chapter.pages[0].style.opacity).toBe('0');expect(client.translate).toHaveBeenCalledTimes(4);
        third.resolve(translated);fourth.resolve(translated);await flush();
    });
    it('接近视口时预合成历史页，即使关闭预译也不会额外调用翻译服务',async()=>{
        const env=readerPage();settings.imageTranslationMangaPrefetchPages=0;settings.imageTranslationMangaCachePages=2;
        const chapter=cacheChapter(env,10),decode=vi.fn().mockImplementation(async()=>({width:10,height:20,close:vi.fn()}));vi.stubGlobal('createImageBitmap',decode);
        client.translate.mockResolvedValue({...result,image:'',mangaPatches:{width:400,height:200,patches:[{x:0,y:0,width:10,height:20,image:'data:image/png;base64,AQID'}]}});
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();await chapter.visit(3);await chapter.visit(6);await chapter.visit(9);
        const before=decode.mock.calls.length;await chapter.visit(9,0);expect(decode).toHaveBeenCalledTimes(before+1);expect(chapter.pages[0].style.opacity).not.toBe('0');
        await chapter.visit(0);expect(decode).toHaveBeenCalledTimes(before+1);expect(client.translate).toHaveBeenCalledTimes(4);expect(chapter.pages[0].style.opacity).toBe('0');
    });
    it('预合成离开附近窗口后同一检查点返页，不复用已取消任务而停留在加载状态', async () => {
        const env = readerPage(); settings.imageTranslationMangaPrefetchPages = 0; settings.imageTranslationMangaCachePages = 2;
        const chapter = cacheChapter(env, 10), decode = vi.fn(async () => ({width: 10, height: 20, close: vi.fn()}));
        vi.stubGlobal('createImageBitmap', decode);
        client.translate.mockResolvedValue({...result, image: '', mangaPatches: {width: 400, height: 200, patches: [{x: 0, y: 0, width: 10, height: 20, image: 'data:image/png;base64,AQID'}]}});
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); await chapter.visit(3); await chapter.visit(6); await chapter.visit(9);
        const pending = deferred<{width: number; height: number; close: Mock<() => void>}>(); decode.mockReturnValueOnce(pending.promise);
        chapter.near(0); await flush(); const before = decode.mock.calls.length;
        chapter.near(-1); const returned = chapter.arrive(0); await returned;
        const late = {width: 10, height: 20, close: vi.fn()}; pending.resolve(late); await flush();
        expect(chapter.pages[0].style.opacity).toBe('0'); expect(decode).toHaveBeenCalledTimes(before + 1);
        expect(client.translate).toHaveBeenCalledTimes(4);
        expect(late.close).toHaveBeenCalledOnce(); expect(chapter.pages[0].style.opacity).toBe('0');
        for (let frame = 0; frame < 3; frame++) await chapter.visit(0);
        expect(decode).toHaveBeenCalledTimes(before + 1); expect(client.translate).toHaveBeenCalledTimes(4);
    });
    it('已取消的旧预合成结束不清除新任务，同页连续靠近只重建一次', async () => {
        const env = readerPage(); settings.imageTranslationMangaPrefetchPages = 0; settings.imageTranslationMangaCachePages = 2;
        const chapter = cacheChapter(env, 10), decode = vi.fn(async () => ({width: 10, height: 20, close: vi.fn()}));
        vi.stubGlobal('createImageBitmap', decode);
        client.translate.mockResolvedValue({...result, image: '', mangaPatches: {width: 400, height: 200, patches: [{x: 0, y: 0, width: 10, height: 20, image: 'data:image/png;base64,AQID'}]}});
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush(); await chapter.visit(3); await chapter.visit(6); await chapter.visit(9);
        const old = deferred<{width: number; height: number; close: Mock<() => void>}>(), current = deferred<{width: number; height: number; close: Mock<() => void>}>();
        decode.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
        chapter.near(0); await flush(); const before = decode.mock.calls.length;
        chapter.near(-1); chapter.near(0); await flush();
        for (let frame = 0; frame < 3; frame++) {chapter.near(0); await flush();}
        const stale = {width: 10, height: 20, close: vi.fn()}, valid = {width: 10, height: 20, close: vi.fn()};
        old.resolve(stale); current.resolve(valid); await flush();
        expect(decode).toHaveBeenCalledTimes(before + 1); expect(stale.close).toHaveBeenCalledOnce(); expect(valid.close).toHaveBeenCalledOnce();
        await chapter.visit(0); expect(chapter.pages[0].style.opacity).toBe('0'); expect(decode).toHaveBeenCalledTimes(before + 1);
        expect(client.translate).toHaveBeenCalledTimes(4);
    });
    it.each(['pause','source','language','route','unmount'] as const)('预合成期间 %s，迟到结果不能复活且位图释放',async change=>{
        const env=readerPage();settings.imageTranslationMangaPrefetchPages=0;settings.imageTranslationMangaCachePages=2;
        const chapter=cacheChapter(env,10),decode=vi.fn().mockImplementation(async()=>({width:10,height:20,close:vi.fn()}));vi.stubGlobal('createImageBitmap',decode);
        client.translate.mockResolvedValue({...result,image:'',mangaPatches:{width:400,height:200,patches:[{x:0,y:0,width:10,height:20,image:'data:image/png;base64,AQID'}]}});
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();await chapter.visit(3);await chapter.visit(6);await chapter.visit(9);
        const pending=deferred<{width:number;height:number;close:Mock<() => void>}>();decode.mockReturnValueOnce(pending.promise);
        chapter.near(0);await flush();
        if(change==='pause')toggleMangaTranslation();
        if(change==='source'){chapter.pages[0].src+='?new';env.scroll();env.runFrames();}
        if(change==='language')settings.to='en';
        if(change==='route'){(env.windowObject as typeof env.windowObject & {location:{href:string}}).location.href='https://mangaplus.shueisha.co.jp/viewer/1024051';document.dispatchEvent(new document.defaultView!.Event('fluentread-route-change'));env.runFrames();}
        if(change==='unmount')unmountImageTranslator();
        const bitmap={width:10,height:20,close:vi.fn()};pending.resolve(bitmap);await flush();expect(bitmap.close).toHaveBeenCalledOnce();
        expect(chapter.pages[0].style.opacity).not.toBe('0');unmountImageTranslator();expect(env.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
    });
    it('同地址重载撤下旧译图并重新识别，不能停在已完成状态',async()=>{
        const env=readerPage();settings.imageTranslationMangaPrefetchPages=0;
        toggleMangaTranslation();await flush();expect(env.bitmap()).not.toBeNull();
        env.image.dispatchEvent(new env.image.ownerDocument.defaultView!.Event('load',{bubbles:true}));
        env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);expect(env.bitmap()).not.toBeNull();
    });
    it('新源已经处理后到达首次 load 保留译图与缓存，后续同地址 load 才重新识别',async()=>{
        const env=readerPage();settings.useCache=true;settings.imageTranslationMangaPrefetchPages=0;
        toggleMangaTranslation();await flush();env.image.src='https://example.test/new-loaded.png';env.notify();env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);const translated=env.bitmap();expect(translated).not.toBeNull();
        env.image.dispatchEvent(new env.image.ownerDocument.defaultView!.Event('load',{bubbles:true}));env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);expect(env.bitmap()).toBe(translated);
        env.image.dispatchEvent(new env.image.ownerDocument.defaultView!.Event('load',{bubbles:true}));env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);
    });
    it('无文字页离开附近窗口后上下左右返回可复用零位图结果',async()=>{
        const env=readerPage();settings.useCache=true;settings.imageTranslationMangaPrefetchPages=0;
        client.translate.mockResolvedValueOnce({...result,lines:[]});
        for(let i=0;i<3;i++){const p=document.createElement('img');p.className='zao-image';env.parent.append(p);}
        let secondLeft=1400;const second=addSecondHoverImage(env,()=>({left:secondLeft,right:secondLeft+400,top:40,bottom:240,width:400,height:200}) as DOMRect);second.className='zao-image';
        const scroll=()=>{for(const [name,callback] of env.windowObject.addEventListener.mock.calls)if(name==='scroll')(callback as EventListener)(new Event('scroll'));env.runFrames();};
        toggleMangaTranslation();await flush();expect(env.bitmap()).toBeNull();
        env.setRect({left:-600,right:-200,top:40,bottom:240,width:400,height:200});secondLeft=20;scroll();await flush();
        expect(client.translate).toHaveBeenCalledOnce();vi.advanceTimersByTime(180);env.runFrames();await flush();
        env.setRect({left:20,right:420,top:40,bottom:240,width:400,height:200});secondLeft=1400;scroll();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);expect(env.bitmap()).toBeNull();
        expect(env.image.style.opacity).not.toBe('0');
    });
    it.each([true,false])('无文字页暂停后重开保留已完成结果，缓存=%s',async useCache=>{
        const env=readerPage();settings.useCache=useCache;settings.imageTranslationMangaPrefetchPages=0;
        client.translate.mockResolvedValue({...result,lines:[]});toggleMangaTranslation();await flush();
        toggleMangaTranslation();toggleMangaTranslation();await flush();
        expect(client.translate).toHaveBeenCalledTimes(1);expect(env.bitmap()).toBeNull();
    });
    it('无文字完成标记在目标语言变化和同地址重载后失效',async()=>{
        const env=readerPage();settings.useCache=true;settings.imageTranslationMangaPrefetchPages=0;
        client.translate.mockResolvedValue({...result,lines:[]});toggleMangaTranslation();await flush();
        settings.to='en';await flush();env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        env.image.dispatchEvent(new env.image.ownerDocument.defaultView!.Event('load',{bubbles:true}));env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);expect(env.bitmap()).toBeNull();
    });
    it('已有单图译图切到漫画处理后暂停，仍取消新请求并禁止迟到结果复活',async()=>{
        const env=readerPage();settings.imageTranslationMangaPrefetchPages=0;
        env.hover();env.click();await flush();expect(env.bitmap()).not.toBeNull();
        const pending=deferred<typeof result>();client.translate.mockReturnValueOnce(pending.promise);
        toggleMangaTranslation();await flush();expect(client.translate).toHaveBeenCalledTimes(2);
        toggleMangaTranslation();expect(client.translate.mock.calls[1][3].signal.aborted).toBe(true);
        pending.resolve(result);await flush();expect(env.bitmap()).toBeNull();expect(env.image.style.opacity).not.toBe('0');
    });
    it.each([true,false])('另一张处理时快速往返，最近已翻译页面保持稳定且不重做，缓存=%s', async useCache => {
        const env=readerPage();settings.useCache=useCache;settings.imageTranslationMangaPrefetchPages=0;
        let secondTop=1000;
        const second=addSecondHoverImage(env,()=>({left:20,right:420,top:secondTop,bottom:secondTop+200,width:400,height:200}) as DOMRect);second.className='zao-image';
        const scroll=()=>{for(const [name,callback] of env.windowObject.addEventListener.mock.calls) if(name==='scroll') (callback as EventListener)(new Event('scroll'));env.runFrames();};
        toggleMangaTranslation();await flush(); env.runFrames(); await flush();expect(env.image.style.opacity).toBe('0');
        const pending=deferred<typeof result>();client.translate.mockReturnValueOnce(pending.promise);
        const decodedBeforeScroll=env.decoded.length;
        env.setRect({left:20,right:420,top:-300,bottom:-100,width:400,height:200});secondTop=40;scroll();await flush();
        vi.advanceTimersByTime(179);env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledOnce();expect(env.decoded).toHaveLength(decodedBeforeScroll);
        vi.advanceTimersByTime(1);env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        for(const stage of ['preparing','recognizing','translating','cleaning','rendering'] as const) {
            env.setRect({left:20,right:420,top:40,bottom:240,width:400,height:200});secondTop=1000;scroll();await flush();
            client.translate.mock.calls[1][3].onProgress(stage,50);scroll();await flush();
            expect(env.image.style.opacity).toBe('0');expect(env.bitmap()).not.toBeNull();expect(client.translate).toHaveBeenCalledTimes(2);
            env.setRect({left:20,right:420,top:-300,bottom:-100,width:400,height:200});secondTop=40;scroll();await flush();
        }
        pending.resolve(result);await flush();env.runFrames();toggleMangaTranslation();await flush();
        expect(env.image.style.opacity).not.toBe('0');expect(second.style.opacity).not.toBe('0');
    });
    it('超过最近两张保留窗口后返回缓存页，立即显示，不等待正在识别的另一张', async () => {
        const env=readerPage();settings.useCache=true;settings.imageTranslationMangaPrefetchPages=0;
        for(let i=0;i<3;i++) {const placeholder=document.createElement('img');placeholder.className='zao-image';env.parent.append(placeholder);}
        let secondTop=1000;const second=addSecondHoverImage(env,()=>({left:20,right:420,top:secondTop,bottom:secondTop+200,width:400,height:200}) as DOMRect);second.className='zao-image';
        const scroll=()=>{for(const [name,callback] of env.windowObject.addEventListener.mock.calls) if(name==='scroll') (callback as EventListener)(new Event('scroll'));env.runFrames();};
        toggleMangaTranslation();await flush();const bitmap=env.bitmap();
        const pending=deferred<typeof result>();client.translate.mockReturnValueOnce(pending.promise);
        env.setRect({left:20,right:420,top:-300,bottom:-100,width:400,height:200});secondTop=40;scroll();await flush();
        expect(client.translate).toHaveBeenCalledOnce();vi.advanceTimersByTime(180);env.runFrames();await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        env.setRect({left:20,right:420,top:40,bottom:240,width:400,height:200});secondTop=1000;scroll();await flush();
        expect(env.image.style.opacity).toBe('0');expect(env.bitmap()).toBe(bitmap);expect(client.translate).toHaveBeenCalledTimes(2);
        pending.resolve(result);await flush();unmountImageTranslator();expect(env.image.style.opacity).not.toBe('0');
    });
    it.each(['source','language','cache','remove'] as const)('另一张尚在处理时，失效的返页结果不会被同步复用：%s', async change => {
        const env=readerPage();settings.useCache=true;settings.imageTranslationMangaPrefetchPages=0;
        for(let i=0;i<3;i++) {const placeholder=document.createElement('img');placeholder.className='zao-image';env.parent.append(placeholder);}
        let secondTop=1000;const second=addSecondHoverImage(env,()=>({left:20,right:420,top:secondTop,bottom:secondTop+200,width:400,height:200}) as DOMRect);second.className='zao-image';
        const scroll=()=>{for(const [name,callback] of env.windowObject.addEventListener.mock.calls) if(name==='scroll') (callback as EventListener)(new Event('scroll'));env.runFrames();};
        toggleMangaTranslation();await flush();
        const pending=deferred<typeof result>(),fresh=deferred<typeof result>();client.translate.mockReturnValueOnce(pending.promise).mockReturnValue(fresh.promise);
        env.setRect({left:20,right:420,top:-300,bottom:-100,width:400,height:200});secondTop=40;scroll();await flush();
        expect(client.translate).toHaveBeenCalledOnce();vi.advanceTimersByTime(180);env.runFrames();await flush();
        if(change==='source')env.image.src+='?new-source';
        if(change==='language')settings.to='en';
        if(change==='cache')settings.useCache=false;
        if(change==='remove')env.image.remove();
        env.setRect({left:20,right:420,top:40,bottom:240,width:400,height:200});secondTop=1000;scroll();await flush();
        expect(env.image.style.opacity).not.toBe('0');expect(env.bitmap()).toBeNull();
        unmountImageTranslator();pending.resolve(result);fresh.resolve(result);await flush();expect(env.bitmap()).toBeNull();
    });
    it('漫画每个处理阶段保持原图可见，提示单调平滑进度且无操作弹窗，暂停即清除', async () => {
        const env = readerPage();const pending = deferred<typeof result>();client.translate.mockReturnValueOnce(pending.promise);
        const listener=vi.fn(),stop=subscribeMangaTranslation(listener);
        toggleMangaTranslation();await flush();
        const feedback=env.roots[0].querySelector('.fr-image-feedback') as HTMLElement;
        const controls=env.roots[0].querySelector('.fr-image-controls') as HTMLElement;
        const expectedProgress = {preparing: '12', recognizing: '42', translating: '72', cleaning: '82', rendering: '94'} as const;
        for (const stage of ['preparing','recognizing','translating','cleaning','rendering'] as const) {
            client.translate.mock.calls[0][3].onProgress(stage,42);await flush();
            expect(feedback.hidden).toBe(false);expect(controls.hidden).toBe(true);expect(env.image.style.opacity).not.toBe('0');
            expect(feedback.querySelector('button')).toBeNull();
            expect(feedback.querySelector('[role=status]')!.textContent).toBe('翻译中…');
            expect(feedback.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe(expectedProgress[stage]);
            expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({pending:true,stage}));
        }
        toggleMangaTranslation();pending.resolve(result);await flush();
        expect(env.bitmap()).toBeNull();expect(feedback.hidden).toBe(true);expect(env.image.style.opacity).not.toBe('0');stop();
    });
    it('连续漫画进度不反复读取布局，异步失败无需滚动或额外DOM变化即可定位边缘恢复条', async () => {
        const env=readerPage(),pending=deferred<typeof result>();client.translate.mockReturnValueOnce(pending.promise);
        toggleMangaTranslation();await flush();env.runFrames();
        const bounds=vi.spyOn(env.image,'getBoundingClientRect');
        for(let index=0;index<100;index++)client.translate.mock.calls[0][3].onProgress('recognizing',index);
        expect(bounds).not.toHaveBeenCalled();
        pending.reject(new Error('translation unavailable'));await flush();
        expect(bounds).toHaveBeenCalledOnce();
        const feedback=env.roots[0].querySelector<HTMLElement>('.fr-image-feedback')!;
        expect(feedback.hidden).toBe(false);expect(feedback.style.left).toBe('8px');expect(feedback.style.top).toBe('8px');
        expect(env.image.style.opacity).not.toBe('0');
    });
    it.each(['button','contextmenu'] as const)('漫画失败保持原图可读，%s 重试进入会话并清除错误', async action => {
        const env=readerPage();client.translate.mockRejectedValueOnce(new Error('翻译服务暂时不可用'));
        const listener=vi.fn(),stop=subscribeMangaTranslation(listener);toggleMangaTranslation();await flush();
        const feedback = env.roots[0].querySelector('.fr-image-feedback') as HTMLElement;
        env.runFrames();
        expect(feedback.hidden).toBe(false);expect(feedback.style.left).toBe('8px');expect(feedback.style.top).toBe('8px');
        expect(feedback.contains(env.button())).toBe(true);
        expect(env.image.style.opacity).not.toBe('0');expect(env.button().textContent).toBe('重试');
        expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({errors:1,pending:false}));
        const pending=deferred<typeof result>();client.translate.mockReturnValueOnce(pending.promise);
        if(action==='button') env.click();
        else {env.dispatch(env.image,'contextmenu');expect(toggleContextMenuImage(env.image.src)).toBe(true);}
        await flush();expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({errors:0,pending:true}));
        expect(feedback.querySelector('button')).toBeNull();
        pending.resolve(result);await flush();env.runFrames();await flush();expect(env.bitmap()).not.toBeNull();
        expect(feedback.hidden).toBe(true);
        expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({errors:0,pending:false}));stop();
    });
    it.each(['pause','dismiss'] as const)('漫画失败提示跟随可见边缘，%s 后撤下且不自动重复请求', async action => {
        const env=readerPage();client.translate.mockRejectedValueOnce(new Error('翻译服务暂时不可用'));
        toggleMangaTranslation();await flush();
        const feedback=env.roots[0].querySelector('.fr-image-feedback') as HTMLElement;
        env.setRect({left:-40,right:360,top:-80,bottom:120,width:400,height:200});env.scroll();env.runFrames();
        expect(feedback.style.left).toBe('48px');expect(feedback.style.top).toBe('88px');
        expect(feedback.hidden).toBe(false);expect(env.image.style.opacity).not.toBe('0');
        if(action==='pause') {toggleMangaTranslation();expect(feedback.hidden).toBe(true);}
        else {env.dispatch(feedback.querySelector('.fr-image-dismiss')!,'click');expect(feedback.isConnected).toBe(false);}
        env.runFrames();vi.advanceTimersByTime(1000);await flush();expect(client.translate).toHaveBeenCalledOnce();
        expect(env.bitmap()).toBeNull();expect(env.image.style.opacity).not.toBe('0');
    });
    it('一次开启、原图暂停、重新开启复用已解码结果，即使持久缓存关闭', async () => {
        const env = readerPage(); settings.useCache = false;
        const listener = vi.fn(); const stop = subscribeMangaTranslation(listener);
        expect(toggleMangaTranslation()).toBe(true); await flush(); env.runFrames(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(1); expect(env.bitmap()).not.toBeNull();
        expect(env.image.style.opacity).toBe('0');
        toggleMangaTranslation(); await flush();
        expect(env.bitmap()).toBeNull(); expect(env.image.style.opacity).not.toBe('0');
        toggleMangaTranslation(); await flush();
        expect(env.bitmap()).not.toBeNull(); expect(client.translate).toHaveBeenCalledTimes(1);
        unmountImageTranslator(); expect(env.image.style.opacity).not.toBe('0');
        expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({available: false, active: false, pending: false, errors: 0, pageCount: 0}));
        expect(toggleMangaTranslation()).toBe(false); stop();
    });
    it('漫画未检测到文字时保留原图和说明，不创建空译图也不作为会话失败', async () => {
        const env=readerPage();client.translate.mockResolvedValueOnce({...result,lines:[]});
        const listener=vi.fn(),stop=subscribeMangaTranslation(listener);toggleMangaTranslation();await flush();
        expect(env.bitmap()).toBeNull();expect(env.image.style.opacity).not.toBe('0');
        expect(env.roots[0].querySelector('.fr-image-status')!.textContent).toContain('未检测到文字，已保留原图');
        expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({errors:0,completed:1,pending:false}));stop();
    });
    it('漫画使用独立模型，不准备普通图片语言包，关闭入口后恢复原图', async () => {
        const env = readerPage();
        toggleMangaTranslation(); await flush();
        expect(client.prepare).not.toHaveBeenCalled(); expect(client.translate).toHaveBeenCalledTimes(1);
        expect(client.translate.mock.calls[0][3]).toMatchObject({manga:true});
        expect(env.bitmap()).not.toBeNull();
        settings.imageTranslationMangaEnabled = false; await flush(); env.runFrames(); await flush();
        expect(env.bitmap()).toBeNull(); expect(env.image.style.opacity).not.toBe('0');
        expect(toggleMangaTranslation()).toBe(false);
    });
    it('关闭时取消未完成任务，晚到译图不能隐藏原图', async () => {
        const env = readerPage(); const pending = deferred<typeof result>(); client.translate.mockReturnValue(pending.promise);
        toggleMangaTranslation(); await flush(); toggleMangaTranslation(); pending.resolve(result); await flush();
        expect(env.bitmap()).toBeNull(); expect(env.image.style.opacity).not.toBe('0');
    });
    it('按住对照原图跨图片与画布载体无损隐藏译层并保持宿主样式租约，暂停或停用自动复位', async () => {
        const env = readerPage();
        settings.animations = true;
        env.image.setAttribute('style', 'border-radius: 4px;');
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        const bitmap = env.bitmap() as HTMLElement;
        expect(bitmap).not.toBeNull();
        expect(bitmap.style.visibility).toBe('visible');
        expect(bitmap.dataset.animations).toBe('true');
        expect(env.image.style.opacity).toBe('0');
        expect(env.roots[0].querySelector('style')!.textContent).toContain('fr-image-bitmap-reveal');

        setMangaPeekOriginal(true);
        expect(bitmap.style.visibility).toBe('hidden');
        expect(env.image.getAttribute('style')).toBe('border-radius: 4px;');
        expect(client.translate).toHaveBeenCalledOnce();

        setMangaPeekOriginal(false);
        expect(bitmap.style.visibility).toBe('visible');
        expect(env.image.style.opacity).toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();

        // 暂停或关闭漫画时自动复位对照态，重新开启后立即正常显示译图。
        setMangaPeekOriginal(true);
        expect(env.image.getAttribute('style')).toBe('border-radius: 4px;');
        toggleMangaTranslation(); await flush();
        toggleMangaTranslation(); await flush();
        expect((env.bitmap() as HTMLElement).style.visibility).toBe('visible');
        expect(env.image.style.opacity).toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();

        // 画布载体同步响应 setMangaPeekOriginal。
        unmountImageTranslator();
        const canvasEnv = canvasChapter();
        const packet = {...result, image: '', mangaPatches: {width: 400, height: 200, patches: [{x: 0, y: 0, width: 10, height: 20, image: 'data:image/png;base64,AQID'}]}};
        client.translate.mockResolvedValueOnce(packet);
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        const surface = canvasEnv.roots.at(-1)!.querySelector('canvas')!;
        expect(surface.style.display).toBe('block');
        setMangaPeekOriginal(true);
        expect(surface.style.display).toBe('none');
        setMangaPeekOriginal(false);
        expect(surface.style.display).toBe('block');
    });
    it('漫画阅读页支持双路并发流水，第三页在任一槽位释放后接续', async () => {
        const env = readerPage();
        const p1 = deferred<typeof result>(), p2 = deferred<typeof result>(), p3 = deferred<typeof result>();
        const second = addSecondHoverImage(env, () => ({left: 20, right: 420, top: 260, bottom: 460, width: 400, height: 200} as DOMRect));
        second.className = 'zao-image';
        const third = addSecondHoverImage(env, () => ({left: 20, right: 420, top: 480, bottom: 680, width: 400, height: 200} as DOMRect));
        third.className = 'zao-image';
        client.translate.mockReturnValueOnce(p1.promise).mockReturnValueOnce(p2.promise).mockReturnValueOnce(p3.promise);
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        p1.resolve(result); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);
        p2.resolve(result); p3.resolve(result); await flush();
    });
    it('关闭普通图片翻译时，漫画阅读页仍支持右键单图翻译，非漫画页保持拒绝', async () => {
        const env = readerPage();
        settings.disableImageTranslator = true;
        settings.imageTranslationMangaEnabled = true;
        env.dispatch(env.image, 'contextmenu');
        expect(toggleContextMenuImage(env.image.src)).toBe(true);
        await flush();
        expect(client.translate).toHaveBeenCalledWith(expect.any(String), 'auto', expect.any(String), expect.objectContaining({manga: true}));
        expect(env.bitmap()).not.toBeNull();

        // 非漫画页关闭普通图片翻译时拒绝右键。
        unmountImageTranslator();
        const ordinary = setup();
        settings.disableImageTranslator = true;
        settings.imageTranslationMangaEnabled = true;
        ordinary.dispatch(ordinary.image, 'contextmenu');
        expect(toggleContextMenuImage(ordinary.image.src)).toBe(false);
    });
    it('已完成漫画页默认隐藏操作条，悬停显现单页原图切换与重译，且不暂停整章会话', async () => {
        const env = readerPage();
        settings.disableImageTranslator = true;
        settings.imageTranslationHoverEnabled = false;
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        const controls = env.roots[0].querySelector<HTMLElement>('.fr-image-controls')!;
        expect(controls.dataset.mangaActions).toBe('true');
        expect(controls.hidden).toBe(true);

        // 悬停左下角显现微胶囊，移开立即隐藏。
        env.dispatch(env.image, 'pointerover', true, {clientX: 40, clientY: 220});
        expect(controls.hidden).toBe(false);
        const toggleBtn = env.button();
        const retranslateBtn = controls.querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
        expect(toggleBtn.textContent).toBe('原图');
        expect(retranslateBtn.textContent).toBe('重新翻译');

        // 点击单页原图只切换本页，不暂停漫画会话也不重新请求。
        env.dispatch(toggleBtn, 'click');
        expect((env.bitmap() as HTMLElement).style.visibility).toBe('hidden');
        expect(env.image.style.opacity).not.toBe('0');
        expect(toggleBtn.textContent).toBe('译图');
        expect(statuses.at(-1)?.active).toBe(true);

        // 再次点击切回译图，零重译。
        env.dispatch(toggleBtn, 'click');
        expect((env.bitmap() as HTMLElement).style.visibility).toBe('visible');
        expect(env.image.style.opacity).toBe('0');
        expect(client.translate).toHaveBeenCalledOnce();

        // 点击重译只清本页缓存并重新翻译本页。
        env.dispatch(retranslateBtn, 'click');
        await flush(); env.runFrames(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        expect(env.bitmap()).not.toBeNull();
        expect(statuses.at(-1)?.active).toBe(true);

        // 离开图片区域后隐藏微胶囊。
        env.dispatch(env.image, 'pointermove', true, {clientX: 250, clientY: 120});
        env.runFrames();
        expect(controls.hidden).toBe(true);
        stop();
    });
    it('宽双按钮漫画微胶囊在 Shadow DOM 重定向目标时保持可见，且重译排队立即显示加载态', async () => {
        const env = readerPage();
        settings.disableImageTranslator = true;
        settings.imageTranslationHoverEnabled = false;
        let secondTop = 2000, thirdTop = 2400;
        const second = addSecondHoverImage(env, () => ({left: 20, right: 420, top: secondTop, bottom: secondTop + 200, width: 400, height: 200}) as DOMRect);
        second.className = 'zao-image';
        const third = addSecondHoverImage(env, () => ({left: 20, right: 420, top: thirdTop, bottom: thirdTop + 200, width: 400, height: 200}) as DOMRect);
        third.className = 'zao-image';
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        const controls = env.roots[0].querySelector<HTMLElement>('.fr-image-controls')!;
        const host = document.getElementById('fluent-read-image-translation-root')!;
        // 悬停左下角后，模拟宽微胶囊超出 136px 热区（右边界到 210px），移动至“重新翻译”按钮坐标时目标被重定向到 Shadow host。
        env.dispatch(env.image, 'pointerover', true, {clientX: 40, clientY: 220});
        expect(controls.hidden).toBe(false);
        controls.getBoundingClientRect = () => ({left: 28, top: 204, width: 182, height: 28, right: 210, bottom: 232}) as DOMRect;
        env.dispatch(host, 'pointermove', true, {clientX: 195, clientY: 218});
        env.runFrames();
        expect(controls.hidden).toBe(false);

        // 两个并发槽都被其他页占满时，点击“重新翻译”立即切到 loading 反馈而非残留空 translated 微胶囊。
        const p2 = deferred<typeof result>(), p3 = deferred<typeof result>(), pRetry = deferred<typeof result>();
        client.translate.mockReturnValueOnce(p2.promise).mockReturnValueOnce(p3.promise).mockReturnValueOnce(pRetry.promise);
        secondTop = 260; thirdTop = 480;
        for (const [name, callback] of env.windowObject.addEventListener.mock.calls) if (name === 'scroll') (callback as EventListener)(new Event('scroll'));
        env.runFrames(); vi.advanceTimersByTime(180); env.runFrames(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);

        const retranslateBtn = controls.querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
        const feedback = env.roots[0].querySelector<HTMLElement>('.fr-image-feedback')!;
        env.dispatch(retranslateBtn, 'click');
        expect(controls.hidden).toBe(true);
        expect(feedback.hidden).toBe(false);
        expect(feedback.dataset.phase).toBe('loading');

        p2.resolve(result); await flush();
        expect(client.translate).toHaveBeenCalledTimes(4);
        pRetry.resolve(result); p3.resolve(result); await flush();
        expect(env.bitmap()).not.toBeNull();
    });
    it('后台预译进度不会覆盖正在处理的可见漫画页进度', async () => {
        const env = readerPage();
        settings.imageTranslationMangaPrefetchPages = 1;
        const offscreen = addSecondHoverImage(env, () => ({left: 20, right: 420, top: 2000, bottom: 2200, width: 400, height: 200} as DOMRect));
        offscreen.className = 'zao-image';
        const pVisible = deferred<typeof result>(), pPrefetch = deferred<typeof result>();
        client.translate.mockReturnValueOnce(pVisible.promise).mockReturnValueOnce(pPrefetch.promise);
        const statuses: MangaTranslationStatus[] = [], stop = subscribeMangaTranslation(status => statuses.push(status));
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);

        client.translate.mock.calls[0][3].onProgress('translating', 70);
        expect(statuses.at(-1)?.stage).toBe('translating');
        expect(statuses.at(-1)?.progress).toBe(72);

        // 后台预译上报低进度不得冲掉可见页的 translating / 72。
        client.translate.mock.calls[1][3].onProgress('preparing', 10);
        expect(statuses.at(-1)?.stage).toBe('translating');
        expect(statuses.at(-1)?.progress).toBe(72);

        // 可见页完成后，仅剩预译页在跑，预译进度正常发布。
        pVisible.resolve(result); await flush();
        client.translate.mock.calls[1][3].onProgress('recognizing', 50);
        expect(statuses.at(-1)?.prefetching).toBe(true);
        expect(statuses.at(-1)?.stage).toBe('recognizing');
        pPrefetch.resolve(result); await flush();
        stop();
    });
 });

it('正文文本新增不重复读取图片资源身份，但 picture 新 source 与移除仍立即失效', async () => {
    const env = setup();
    const picture = document.createElement('picture');
    env.parent.append(picture); picture.append(env.image);
    env.hover(); env.click(); await flush();
    expect(env.bitmap()).not.toBeNull();
    const read = vi.spyOn(env.image, 'getAttribute');
    const unrelated = document.createElement('div'); document.body.append(unrelated);
    const record = {type: 'childList', target: unrelated, addedNodes: [document.createTextNode('update')], removedNodes: []} as unknown as MutationRecord;
    for (let count = 0; count < 1000; count++) env.observers[0].callback([record], {} as MutationObserver);
    expect(read.mock.calls.filter(([name]) => name === 'srcset')).toHaveLength(0);
    expect(env.bitmap()).not.toBeNull();
    const source = document.createElement('source'); source.setAttribute('srcset', 'https://example.test/other.png'); picture.prepend(source);
    env.observers[0].callback([{type: 'childList', target: picture, addedNodes: [source], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    expect(env.bitmap()).toBeNull();
    expect(env.image.style.opacity).not.toBe('0');
    env.click(); await flush(); expect(env.bitmap()).not.toBeNull();
    picture.remove();
    env.observers[0].callback([{type: 'childList', target: env.parent, addedNodes: [], removedNodes: [picture]} as unknown as MutationRecord], {} as MutationObserver);
    expect(env.observers[0].disconnect).toHaveBeenCalled();
});

it('正文文本触发的响应式换图在下一帧复核并恢复原图', async () => {
    const env = setup(); env.hover(); env.click(); await flush();
    expect(env.bitmap()).not.toBeNull();
    Object.defineProperty(env.image, 'currentSrc', {configurable: true, get: () => 'https://example.test/reselected.png'});
    const paragraph = document.createElement('p'); document.body.append(paragraph);
    env.observers[0].callback([{type: 'childList', target: paragraph, addedNodes: [document.createTextNode('content')], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    env.runFrames();
    expect(env.bitmap()).toBeNull(); expect(env.image.style.opacity).not.toBe('0');
});

it('正文文本更新后在途结果即使先于帧返回也不能覆盖已换源的图片', async () => {
    const pending = deferred<typeof result>(); client.translate.mockReturnValueOnce(pending.promise);
    const env = setup(); env.hover(); env.click(); await flush();
    Object.defineProperty(env.image, 'currentSrc', {configurable: true, get: () => 'https://example.test/reselected.png'});
    const paragraph = document.createElement('p'); document.body.append(paragraph);
    env.observers[0].callback([{type: 'childList', target: paragraph, addedNodes: [document.createTextNode('content')], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    pending.resolve(result); await flush();
    expect(env.bitmap()).toBeNull(); expect(env.image.style.opacity).not.toBe('0');
});

it.each(['head', 'style'] as const)('%s 中新增文本仍同步复核图片资源', async tag => {
    const env = setup(); env.hover(); env.click(); await flush(); expect(env.bitmap()).not.toBeNull();
    Object.defineProperty(env.image, 'currentSrc', {configurable: true, get: () => 'https://example.test/reselected.png'});
    const target = tag === 'head' ? document.head : document.createElement('style');
    if (tag === 'style') document.body.append(target);
    env.observers[0].callback([{type: 'childList', target, addedNodes: [document.createTextNode('content')], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    expect(env.bitmap()).toBeNull(); expect(env.image.style.opacity).not.toBe('0');
});

it.each(['throw', 'missing'] as const)('正文元素 closest %s 时保守复核并继续调度布局', async mode => {
    const env = setup(); env.hover(); env.click(); await flush(); expect(env.bitmap()).not.toBeNull();
    Object.defineProperty(env.image, 'currentSrc', {configurable: true, get: () => 'https://example.test/reselected.png'});
    const target = document.createElement('p'); document.body.append(target);
    Object.defineProperty(target, 'closest', {configurable: true, value: mode === 'throw' ? () => {throw new Error('host override');} : undefined});
    expect(() => env.observers[0].callback([{type: 'childList', target, addedNodes: [document.createTextNode('content')], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver)).not.toThrow();
    expect(env.bitmap()).toBeNull(); expect(env.windowObject.requestAnimationFrame).toHaveBeenCalled();
});

it('大量文本节点的批量更新采用有界保守检查', async () => {
    const env = setup(); env.hover(); env.click(); await flush(); expect(env.bitmap()).not.toBeNull();
    Object.defineProperty(env.image, 'currentSrc', {configurable: true, get: () => 'https://example.test/reselected.png'});
    const target = document.createElement('p'); document.body.append(target);
    env.observers[0].callback([{type: 'childList', target, addedNodes: Array.from({length: 9}, () => document.createTextNode('x')), removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    expect(env.bitmap()).toBeNull();
});

it('新增纯非媒体元素跳过同步资源复核，新增媒体或样式节点立即复核', async () => {
    const env = setup(); env.hover(); env.click(); await flush(); expect(env.bitmap()).not.toBeNull();
    const read = vi.spyOn(env.image, 'getAttribute');
    const host = document.createElement('div'); document.body.append(host);
    const plainCard = document.createElement('div');
    plainCard.append(document.createElement('span'));
    env.observers[0].callback([{type: 'childList', target: host, addedNodes: [plainCard], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    expect(read.mock.calls.filter(([name]) => name === 'srcset')).toHaveLength(0);

    Object.defineProperty(env.image, 'currentSrc', {configurable: true, get: () => 'https://example.test/reselected.png'});
    const styleNode = document.createElement('style');
    env.observers[0].callback([{type: 'childList', target: host, addedNodes: [styleNode], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    expect(env.bitmap()).toBeNull();

    env.click(); await flush(); expect(env.bitmap()).not.toBeNull();
    Object.defineProperty(env.image, 'currentSrc', {configurable: true, get: () => 'https://example.test/reselected-2.png'});
    const wrapper = document.createElement('div');
    wrapper.append(document.createElement('img'));
    env.observers[0].callback([{type: 'childList', target: host, addedNodes: [wrapper], removedNodes: []} as unknown as MutationRecord], {} as MutationObserver);
    expect(env.bitmap()).toBeNull();
});

it('getImageData 对无需缩放的 data:/blob: 光栅图片走零 Canvas 直通路径，异常或需缩放时安全回退 Canvas', async () => {
    const env = setup();
    const img = document.createElement('img') as HTMLImageElement;
    Object.defineProperties(img, {
        naturalWidth: {configurable: true, value: 800, writable: true},
        naturalHeight: {configurable: true, value: 1200, writable: true},
        currentSrc: {configurable: true, get: () => img.src},
    });

    // 1. Direct raster data: URL returns immediately without touching canvas
    const jpegData = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    img.src = jpegData;
    const prevCanvasCount = env.canvases.length;
    expect(await getImageData(img)).toBe(jpegData);
    expect(env.canvases.length).toBe(prevCanvasCount);

    // 2. Non-raster data: URL (SVG) falls back to Canvas
    img.src = 'data:image/svg+xml;base64,PHN2Zy8+';
    expect(await getImageData(img)).toBe('data:image/png;base64,source');
    expect(env.canvases.length).toBe(prevCanvasCount + 1);

    // 3. Empty src falls back to Canvas
    img.src = '';
    expect(await getImageData(img)).toBe('data:image/png;base64,source');

    // 4. Direct blob: JPEG uses fetch + FileReader without creating a Canvas
    const minimalJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);
    const minimalWebp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 12, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0, 0, 0, 0]);
    const minimalPng = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10,
        0, 0, 0, 1, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0,
    ]);
    img.src = 'blob:https://mangaplus.shueisha.co.jp/page-1';
    const fetchMock = vi.fn<(...args: any[]) => Promise<any>>(async () => ({
        ok: true,
        blob: async () => new Blob([minimalJpeg], {type: 'image/jpeg'}),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const canvasBeforeBlob = env.canvases.length;
    expect(await getImageData(img)).toBe('data:image/png;base64,source');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(env.canvases.length).toBe(canvasBeforeBlob);

    // 5. Non-ok response, SVG blob, empty blob, oversize blob, and fetch error all fall back cleanly to Canvas
    for (const impl of [
        async () => ({ok: false, blob: async () => new Blob(['x'], {type: 'image/jpeg'})}),
        async () => ({ok: true, blob: async () => new Blob(['<svg/>'], {type: 'image/svg+xml'})}),
        async () => ({ok: true, blob: async () => new Blob([], {type: 'image/jpeg'})}),
        async () => ({ok: true, blob: async () => ({type: 'image/jpeg', size: 20 * 1024 * 1024})}),
        async () => { throw new TypeError('revoked blob'); },
    ]) {
        fetchMock.mockImplementationOnce(impl as never);
        const before = env.canvases.length;
        expect(await getImageData(img)).toBe('data:image/png;base64,source');
        expect(env.canvases.length).toBe(before + 1);
    }

    // 6. Scale < 1 (exceeds MAX_IMAGE_READ_EDGE) skips direct fast path and downscales via Canvas
    img.src = jpegData;
    Object.defineProperty(img, 'naturalWidth', {configurable: true, value: 9000, writable: true});
    const beforeScale = env.canvases.length;
    expect(await getImageData(img)).toBe('data:image/png;base64,source');
    expect(env.canvases.length).toBe(beforeScale + 1);

    // 7. Abort and timeout propagation on blob: fast path
    Object.defineProperty(img, 'naturalWidth', {configurable: true, value: 800, writable: true});
    img.src = 'blob:https://mangaplus.shueisha.co.jp/page-abort';
    const controller = new AbortController();
    fetchMock.mockImplementationOnce((_url: string, init?: {signal?: AbortSignal}) => new Promise((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), {name: 'AbortError'})));
    }) as never);
    const pendingAbort = getImageData(img, {signal: controller.signal});
    controller.abort();
    await expect(pendingAbort).rejects.toMatchObject({name: 'AbortError'});

    // Timeout during fetch
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
        fetchMock.mockImplementationOnce((_url: string, init?: {signal?: AbortSignal}) => new Promise((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new Error('fetch timed out')));
        }) as never);
        const pendingTimeout = getImageData(img, {timeoutMs: 10});
        vi.advanceTimersByTime(15);
        await expect(pendingTimeout).rejects.toThrow('图片读取超时');
    } finally {
        vi.useRealTimers();
    }

    // FileReader error and non-string result fall back cleanly to Canvas
    const OrigReader = globalThis.FileReader;
    class ErrorReader {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readyState = 0;
        result: unknown = null;
        abort = vi.fn();
        readAsDataURL = () => { void Promise.resolve().then(() => this.onerror?.()); };
    }
    vi.stubGlobal('FileReader', ErrorReader);
    fetchMock.mockImplementationOnce(async () => ({ok: true, blob: async () => new Blob([minimalWebp], {type: 'image/webp'})}));
    await expect(getImageData(img)).rejects.toThrow('图片数据读取失败');

    class NonStringReader {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readyState = 0;
        result: unknown = new ArrayBuffer(4);
        abort = vi.fn();
        readAsDataURL = () => { void Promise.resolve().then(() => this.onload?.()); };
    }
    vi.stubGlobal('FileReader', NonStringReader);
    fetchMock.mockImplementationOnce(async () => ({ok: true, blob: async () => new Blob([minimalPng], {type: 'image/png'})}));
    await expect(getImageData(img)).rejects.toThrow('图片数据读取失败');
    // Abort while FileReader is actively reading a blob cancels reader cleanly
    class SlowReader {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readyState = 0;
        result: unknown = null;
        abort = vi.fn(() => { this.readyState = 2; });
        readAsDataURL = () => { this.readyState = 1; };
    }
    vi.stubGlobal('FileReader', SlowReader);
    const abortDuringRead = new AbortController();
    fetchMock.mockImplementationOnce(async () => ({ok: true, blob: async () => new Blob([minimalJpeg], {type: 'image/jpeg'})}));
    const pendingReaderAbort = getImageData(img, {signal: abortDuringRead.signal});
    await flush();
    abortDuringRead.abort();
    await expect(pendingReaderAbort).rejects.toMatchObject({name: 'AbortError'});
    vi.stubGlobal('FileReader', OrigReader);

    // 8. Canvas reads (including manga pages) always encode lossless PNG without 32x32 opacity probing or JPEG re-encoding
    img.src = 'https://example.test/manga-opaque.jpg';
    const beforeCanvasRead = env.canvases.length;
    await getImageData(img);
    expect(env.canvases.length).toBe(beforeCanvasRead + 1);
    expect(env.canvases[beforeCanvasRead].toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png');
    expect(env.canvases.every(c => c.width === 0 && c.height === 0)).toBe(true);

    // Manga <img> translation also reads via lossless PNG (never lossy JPEG) so patch margins match the original <img>
    const mangaReadStart = env.canvases.length;
    vi.stubGlobal('Element', env.image.ownerDocument.defaultView!.Element);
    Object.assign(env.windowObject, {location: {href: 'https://mangaplus.shueisha.co.jp/viewer/1024050'}});
    env.image.className = 'zao-image';
    env.parent.className = 'zao-image-container';
    mountImageTranslator();
    expect(toggleMangaTranslation()).toBe(true);
    await flush(); env.runFrames(); await flush();
    const mangaReadCanvases = env.canvases.slice(mangaReadStart).filter(c => vi.mocked(c.toBlob).mock.calls.length > 0);
    expect(mangaReadCanvases.length).toBeGreaterThan(0);
    for (const c of mangaReadCanvases) {
        expect(c.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png');
    }

    // 9. retryFailedMangaTranslation returns 0 when mounted without failures and 0 when unmounted
    expect(retryFailedMangaTranslation()).toBe(0);
    unmountImageTranslator();
    expect(retryFailedMangaTranslation()).toBe(0);
});

it('普通单图翻译完成后支持按住无损对比原图与一键清除缓存重新翻译', async () => {
    const env = setup();
    mountImageTranslator();
    env.dispatch(env.image, 'pointerover', true, {clientX: 40, clientY: 220});
    vi.advanceTimersByTime(600);
    env.dispatch(env.button(), 'click');
    await flush(); env.runFrames(); await flush();
    expect(client.translate).toHaveBeenCalledOnce();
    expect((env.bitmap() as HTMLElement).style.visibility).toBe('visible');
    expect(env.image.style.opacity).toBe('0');

    // 按住原图按钮 >= 180ms 临时露出原图而不销毁译图，松开瞬间恢复译图且不触发点击还原
    const button = env.button();
    env.dispatch(button, 'pointerdown', true, {button: 0});
    vi.advanceTimersByTime(200);
    expect((env.bitmap() as HTMLElement).style.visibility).toBe('hidden');
    expect(env.image.style.opacity).not.toBe('0');
    env.dispatch(button, 'pointerup', true);
    expect((env.bitmap() as HTMLElement).style.visibility).toBe('visible');
    expect(env.image.style.opacity).toBe('0');
    env.dispatch(button, 'click', true);
    expect((env.bitmap() as HTMLElement).style.visibility).toBe('visible');

    // 点击单图重新翻译按钮清空缓存并重新发起翻译
    const retranslateBtn = env.roots[0].querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
    expect(retranslateBtn.hidden).toBe(false);
    env.dispatch(retranslateBtn, 'click', true);
    await flush(); env.runFrames(); await flush();
    expect(client.translate).toHaveBeenCalledTimes(2);
    expect(env.bitmap()).not.toBeNull();

    // 禁用图片翻译后点击重新翻译安全忽略
    settings.disableImageTranslator = true;
    env.dispatch(retranslateBtn, 'click', true);
    await flush();
    expect(client.translate).toHaveBeenCalledTimes(2);
});

it('P5 getImageData 对同源静态无旋转 http(s) 光栅图走原始字节快路径，动画与非恒等 EXIF 及跨域安全回退 Canvas', async () => {
    const env = setup();
    const ascii = (text: string) => Array.from(text, ch => ch.charCodeAt(0));
    const u16be = (v: number) => [(v >> 8) & 0xff, v & 0xff];
    const u16le = (v: number) => [v & 0xff, (v >> 8) & 0xff];
    const u32be = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    const u32le = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
    const pngChunk = (type: string, data: number[]) => [...u32be(data.length), ...ascii(type), ...data, 0, 0, 0, 0];
    const tiff = (le: boolean, entries: Array<[number, number]>) => {
        const w16 = le ? u16le : u16be;
        const w32 = le ? u32le : u32be;
        const out = [
            ...(le ? [0x49, 0x49] : [0x4d, 0x4d]),
            ...w16(42),
            ...w32(8),
            ...w16(entries.length),
        ];
        for (const [tag, value] of entries) {
            out.push(...w16(tag), ...w16(3), ...w32(1), ...w16(value), 0, 0);
        }
        return out;
    };
    const jpegWithApp1 = (payload: number[]) => new Uint8Array([
        0xff, 0xd8,
        0xff, 0xe1, ...u16be(payload.length + 2), ...payload,
        0xff, 0xda, 0x00, 0x02, 0xff, 0xd9,
    ]);
    const pngWithChunks = (chunks: number[][]) => new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10,
        ...chunks.flat(),
    ]);
    const avifWith = (brands: string[], extra: number[] = []) => {
        const ftypSize = 16 + Math.max(0, brands.length - 1) * 4;
        return new Uint8Array([
            ...u32be(ftypSize), ...ascii('ftyp'), ...ascii(brands[0]), ...u32be(0),
            ...brands.slice(1).flatMap(ascii),
            ...extra,
        ]);
    };

    const img = document.createElement('img') as HTMLImageElement;
    let currentSrcValue = 'https://same.example.test/selected.jpg';
    Object.defineProperties(img, {
        naturalWidth: {configurable: true, value: 800, writable: true},
        naturalHeight: {configurable: true, value: 1200, writable: true},
        currentSrc: {configurable: true, get: () => currentSrcValue},
    });
    img.src = 'https://same.example.test/fallback.jpg';
    vi.stubGlobal('location', {origin: 'https://same.example.test', href: 'https://same.example.test/page'});
    const fetchMock = vi.fn<(...args: any[]) => Promise<any>>();
    vi.stubGlobal('fetch', fetchMock);

    // 1. 同源静态无旋转 JPEG/PNG/WebP(VP8/VP8L/VP8X)/AVIF 走零 Canvas 快路径，且使用 currentSrc + force-cache + same-origin
    const validSamples: Array<[string, Uint8Array<ArrayBuffer>]> = [
        ['image/jpeg', jpegWithApp1([...ascii('Exif'), 0, 0, ...tiff(true, [[0x010f, 1], [0x0112, 1]])])],
        ['image/jpeg', jpegWithApp1([...ascii('Exif'), 0, 0, ...tiff(false, [[0x010f, 1]])])],
        ['image/jpeg', jpegWithApp1([...ascii('http://ns.adobe.com/')])],
        ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xff, 0xd9])],
        ['image/png', pngWithChunks([pngChunk('eXIf', tiff(true, [[0x0112, 1]])), pngChunk('IDAT', [1]), pngChunk('IEND', [])])],
        ['image/webp', new Uint8Array([...ascii('RIFF'), 12, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8 '), 0, 0, 0, 0])],
        ['image/webp', new Uint8Array([...ascii('RIFF'), 12, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8X'), 10, 0, 0, 0, 0x00, 0, 0, 0])],
        ['image/avif', avifWith(['avif', 'mif1'], [...ascii('meta'), ...ascii('ispe')])],
    ];
    for (const [mime, bytes] of validSamples) {
        fetchMock.mockResolvedValueOnce({ok: true, blob: async () => new Blob([bytes], {type: mime})});
        const before = env.canvases.length;
        expect(await getImageData(img)).toBe('data:image/png;base64,source');
        expect(env.canvases.length).toBe(before);
    }
    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://same.example.test/selected.jpg', {
        signal: expect.any(AbortSignal),
        cache: 'force-cache',
        credentials: 'same-origin',
    });

    // 大 PNG（IDAT 跨越 64KB 头窗口，但整体有效）走零 Canvas 快路径
    const bigPngHead = new Uint8Array(65_536);
    bigPngHead.set([137, 80, 78, 71, 13, 10, 26, 10, ...u32be(100_000), ...ascii('IDAT')], 0);
    fetchMock.mockResolvedValueOnce({
        ok: true,
        blob: async () => ({
            type: 'image/png',
            size: 120_000,
            slice: () => ({arrayBuffer: async () => bigPngHead.buffer}),
        }),
    });
    const beforeBigPng = env.canvases.length;
    expect(await getImageData(img)).toBe('data:image/png;base64,source');
    expect(env.canvases.length).toBe(beforeBigPng);

    // 多个小 IDAT 块填满 64KB 头但未到总长 -> 仍有效
    const multiIdatChunks: number[][] = [];
    for (let i = 0; i < 4; i++) multiIdatChunks.push(pngChunk('IDAT', new Array(8).fill(1)));
    const multiIdatHead = pngWithChunks(multiIdatChunks);
    fetchMock.mockResolvedValueOnce({
        ok: true,
        blob: async () => ({
            type: 'image/png',
            size: multiIdatHead.length + 100,
            slice: () => ({arrayBuffer: async () => multiIdatHead.buffer}),
        }),
    });
    const beforeMultiIdat = env.canvases.length;
    expect(await getImageData(img)).toBe('data:image/png;base64,source');
    expect(env.canvases.length).toBe(beforeMultiIdat);

    // 2. 动画图（APNG / 动画 WebP / 动画 AVIF）与非恒等 EXIF/旋转变换均安全回退 Canvas
    const fallbackSamples: Array<[string, Uint8Array<ArrayBuffer>]> = [
        // EXIF 非恒等方向（小端 6、大端 3）与畸形/截断 TIFF
        ['image/jpeg', jpegWithApp1([...ascii('Exif'), 0, 0, ...tiff(true, [[0x0112, 6]])])],
        ['image/jpeg', jpegWithApp1([...ascii('Exif'), 0, 0, ...tiff(false, [[0x0112, 3]])])],
        ['image/jpeg', jpegWithApp1([...ascii('Exif'), 0, 0, 1, 2, 3])],
        ['image/jpeg', jpegWithApp1([...ascii('Exif'), 0, 0, 0x58, 0x58, 0, 42, 0, 0, 0, 8])],
        ['image/jpeg', jpegWithApp1([...ascii('Exif'), 0, 0, 0x49, 0x49, 99, 0, 8, 0, 0, 0])],
        ['image/jpeg', jpegWithApp1([...ascii('Exif'), 0, 0, 0x49, 0x49, 42, 0, 2, 0, 0, 0])],
        ['image/jpeg', jpegWithApp1([...ascii('Exif'), 0, 0, 0x49, 0x49, 42, 0, 8, 0, 0, 0, 5, 0])],
        // 畸形/截断 JPEG 段
        ['image/jpeg', new Uint8Array([0x00, 0x00, 0x00, 0x00])],
        ['image/jpeg', new Uint8Array([0xff, 0xd8, 0x00, 0x00])],
        ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xff])],
        ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00])],
        ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01])],
        ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0])],
        // 动画 PNG（acTL）与非恒等 eXIf PNG 及畸形 PNG
        ['image/png', pngWithChunks([pngChunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]), pngChunk('IDAT', [1]), pngChunk('IEND', [])])],
        ['image/png', pngWithChunks([pngChunk('eXIf', tiff(true, [[0x0112, 6]])), pngChunk('IDAT', [1]), pngChunk('IEND', [])])],
        ['image/png', pngWithChunks([pngChunk('IEND', [])])],
        ['image/png', new Uint8Array([1, 2, 3, 4])],
        // 动画 WebP（VP8X bit 0x02）、带 EXIF WebP（VP8X bit 0x08）与非法 WebP
        ['image/webp', new Uint8Array([...ascii('RIFF'), 12, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8X'), 10, 0, 0, 0, 0x02, 0, 0, 0])],
        ['image/webp', new Uint8Array([...ascii('RIFF'), 12, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8X'), 10, 0, 0, 0, 0x08, 0, 0, 0])],
        ['image/webp', new Uint8Array([1, 2, 3, 4])],
        // 动画 AVIF（avis）、旋转/镜像/EXIF AVIF 及畸形 ftyp
        ['image/avif', avifWith(['avis', 'avif'])],
        ['image/avif', avifWith(['avif'], [...ascii('meta'), ...ascii('irot'), 1])],
        ['image/avif', avifWith(['avif'], [...ascii('meta'), ...ascii('Exif'), 0])],
        ['image/avif', new Uint8Array([0, 0, 0, 8, ...ascii('ftyp'), ...ascii('avif'), 0, 0, 0, 0])],
        ['image/avif', new Uint8Array([1, 2, 3, 4])],
    ];
    for (const [mime, bytes] of fallbackSamples) {
        fetchMock.mockResolvedValueOnce({ok: true, blob: async () => new Blob([bytes], {type: mime})});
        const before = env.canvases.length;
        expect(await getImageData(img)).toBe('data:image/png;base64,source');
        expect(env.canvases.length).toBe(before + 1);
    }

    // 3. 跨域 URL、null origin、缺失 location 与非法 URL 绝不调用 fetch（不发跨域凭据），直接走 Canvas
    const fetchCallsBeforeCross = fetchMock.mock.calls.length;
    currentSrcValue = 'https://other.example.test/photo.jpg';
    await getImageData(img);
    currentSrcValue = 'https://[invalid-url';
    await getImageData(img);
    vi.stubGlobal('location', {origin: 'null', href: 'about:blank'});
    currentSrcValue = 'https://same.example.test/selected.jpg';
    await getImageData(img);
    vi.stubGlobal('location', undefined);
    await getImageData(img);
    expect(fetchMock.mock.calls.length).toBe(fetchCallsBeforeCross);

    // 4. blob.slice().arrayBuffer() 期间取消或超时正确传播
    vi.stubGlobal('location', {origin: 'https://same.example.test', href: 'https://same.example.test/page'});
    const abortCtrl = new AbortController();
    fetchMock.mockResolvedValueOnce({
        ok: true,
        blob: async () => ({
            type: 'image/jpeg',
            size: 100,
            slice: () => ({arrayBuffer: async () => { abortCtrl.abort(); return new ArrayBuffer(8); }}),
        }),
    });
    await expect(getImageData(img, {signal: abortCtrl.signal})).rejects.toMatchObject({name: 'AbortError'});

    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            blob: async () => ({
                type: 'image/jpeg',
                size: 100,
                slice: () => ({arrayBuffer: () => new Promise<ArrayBuffer>(resolve => {
                    setTimeout(() => resolve(new ArrayBuffer(8)), 50);
                })}),
            }),
        });
        const pendingHeadTimeout = expect(getImageData(img, {timeoutMs: 10})).rejects.toThrow('图片读取超时');
        await vi.advanceTimersByTimeAsync(60);
        await pendingHeadTimeout;
    } finally {
        vi.useRealTimers();
    }
});

describe('Group E 性能与运行时卫生回归', () => {
    it('普通图片支持局部 dirty-patch 合成并跳过全帧图片解码，且不污染漫画轻量缓存', async () => {
        const closed = vi.fn();
        vi.stubGlobal('createImageBitmap', vi.fn(async () => ({width: 10, height: 20, close: closed})));
        const packet = {...result, image: '', mangaPatches: {width: 400, height: 200, patches: [{x: 0, y: 0, width: 10, height: 20, image: 'data:image/png;base64,AQID'}]}};
        client.translate.mockResolvedValueOnce(packet);
        const env = setup(); env.hover(); env.click(); await flush();
        const bitmap = env.bitmap();
        expect(bitmap?.tagName).toBe('CANVAS');
        expect(env.decoded).toHaveLength(0);
        expect(closed).toHaveBeenCalledOnce();
        expect(env.image.style.opacity).toBe('0');
        // 空 patches 普通结果保留原图
        const second = addSecondHoverImage(env, env.image.getBoundingClientRect);
        client.translate.mockResolvedValueOnce({...result, image: '', mangaPatches: {width: 400, height: 200, patches: []}});
        env.dispatch(second, 'contextmenu'); expect(toggleContextMenuImage(second.src)).toBe(true);
        await flush();
        expect(second.style.opacity).not.toBe('0');
    });

    it('缓存维护主动清理已从 DOM 卸载的 SPA 图片条目并释放位图，不挤出仍在 DOM 中的缓存', async () => {
        const env = setup({width: 2000, height: 2000}); // 4MP per image; budget is 8MP
        const toggle = (image: HTMLImageElement) => { env.dispatch(image, 'contextmenu'); expect(toggleContextMenuImage(image.src)).toBe(true); };
        const imgA = addSecondHoverImage(env, env.image.getBoundingClientRect); imgA.src = 'https://example.test/a.png';
        const imgB = addSecondHoverImage(env, env.image.getBoundingClientRect); imgB.src = 'https://example.test/b.png';
        const imgC = addSecondHoverImage(env, env.image.getBoundingClientRect); imgC.src = 'https://example.test/c.png';
        // 缓存 imgA (4MP) 与 imgB (4MP)，并归还原图进入空闲态（layoutObserver 断开）
        toggle(imgA); await flush(); toggle(imgA);
        toggle(imgB); await flush(); toggle(imgB);
        vi.advanceTimersByTime(300);
        expect(client.translate).toHaveBeenCalledTimes(2);
        const detachedBitmap = env.decoded[1];
        // SPA 路由切换移除 imgB，随后翻译 imgC (4MP)
        imgB.remove();
        toggle(imgC); await flush(); toggle(imgC);
        expect(client.translate).toHaveBeenCalledTimes(3);
        // imgB 的缓存位图已被回收，且 imgA 未被误淘汰（再次切换 imgA 零请求命中缓存）
        expect(detachedBitmap.src).toBe('');
        toggle(imgA); await flush();
        expect(client.translate).toHaveBeenCalledTimes(3);
    });

    it('pointermove 命中纯文本叶子、段落或文章地标容器时短路，避免扫描容器内图片', () => {
        const env = setup();
        const article = document.createElement('article');
        const pLeaf = document.createElement('p');
        pLeaf.textContent = 'Plain paragraph';
        const pWithInline = document.createElement('p');
        const spanInP = document.createElement('span');
        spanInP.textContent = 'Inline text';
        pWithInline.append(spanInP);
        const cardInArticle = document.createElement('div');
        const spanInCard = document.createElement('span');
        spanInCard.textContent = 'Card label';
        cardInArticle.append(spanInCard);
        article.append(cardInArticle, env.image);
        env.parent.append(pLeaf, pWithInline, article);
        const articleQuery = vi.spyOn(article, 'querySelectorAll');
        const pLeafQuery = vi.spyOn(pLeaf, 'querySelectorAll');
        const spanQuery = vi.spyOn(spanInP, 'querySelectorAll');

        // 1. 纯文本叶子 <p> 直接短路，零 querySelectorAll
        env.dispatch(pLeaf, 'pointermove', true, {clientX: 40, clientY: 220}); env.runFrames();
        expect(pLeafQuery).not.toHaveBeenCalled();
        expect(env.imageQuery).not.toHaveBeenCalled();

        // 2. <p><span>...</span></p> 跳过空叶 <span> 并在终端段落 <p> 停止上爬，不扫描父容器 env.parent
        env.dispatch(spanInP, 'pointermove', true, {clientX: 40, clientY: 220}); env.runFrames();
        expect(spanQuery).not.toHaveBeenCalled();
        expect(env.imageQuery).not.toHaveBeenCalled();

        // 3. <article><div><span>...</span></div><img/></article> 在地标容器 <article> 停止，不扫描整篇文章图片
        env.dispatch(spanInCard, 'pointermove', true, {clientX: 40, clientY: 220}); env.runFrames();
        expect(articleQuery).not.toHaveBeenCalled();
        expect(env.imageQuery).not.toHaveBeenCalled();
    });

    it('L3 持久化渲染计划接入：写入、L1 缺失命中回填且不重写、forceRetranslate 与 useCache=false 跳过、异步取消与配置变化守卫及 CTD 探测', async () => {
        const plan: ImageRenderPlan = {
            width: 400,
            height: 200,
            isOpaquePage: true,
            mode: 'vector-overlay',
            vectorErases: [{x: 0, y: 0, width: 120, height: 28, fill: [255, 255, 255]}],
            highlightErases: [],
            texturePatches: [],
            textBlocks: [{
                id: 1,
                text: '持久译文',
                bbox: {x0: 0, y0: 0, x1: 120, y1: 28},
                align: 'left',
                fontSize: 14,
                lineHeight: 18,
                fontWeight: 400,
                fontStyle: 'sans',
                color: 'rgb(0, 0, 0)',
            }],
        };
        const hybridResult = {
            image: '',
            lines: [{text: '持久译文', sourceText: 'Persistent', bbox: {x0: 0, y0: 0, x1: 120, y1: 28}, backgroundColor: '#fff'}],
            renderPlan: plan,
        };
        const store = new Map<string, PersistentRenderPlanPayload>();
        const l3Get = vi.spyOn(persistentRenderCache, 'get').mockImplementation(async (key) => store.get(key));
        const l3Put = vi.spyOn(persistentRenderCache, 'put').mockImplementation(async (key, payload) => {
            store.set(key, payload);
            return true;
        });

        const patchHybridCanvas = () => {
            const createSpy = vi.mocked(document.createElement);
            const prevImpl = createSpy.getMockImplementation()!;
            createSpy.mockImplementation(((tag: string) => {
                const el = prevImpl.call(document, tag);
                if (tag === 'canvas') {
                    const ctx2d = {
                        setTransform: vi.fn(), clearRect: vi.fn(), save: vi.fn(), restore: vi.fn(),
                        beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), fillRect: vi.fn(),
                        drawImage: vi.fn(), measureText: (t: string) => ({width: t.length * 8}),
                        strokeText: vi.fn(), fillText: vi.fn(),
                        getImageData: vi.fn(() => ({data: new Uint8ClampedArray(8 * 8 * 4).fill(255)})),
                    };
                    (el as HTMLCanvasElement).getContext = vi.fn(() => ctx2d) as never;
                }
                return el;
            }) as never);
        };

        const runSingle = (src: string) => {
            const env = setup();
            patchHybridCanvas();
            env.image.src = src;
            env.image.setAttribute('srcset', `${src} 1x`);
            return env;
        };

        const urls = [
            'https://example.test/l3-fresh.png',
            'https://example.test/l3-abort.png',
            'https://example.test/l3-config.png',
            'https://example.test/l3-probe-false.png',
            'https://example.test/l3-probe-reject.png',
            'https://example.test/l3-probe-true.png',
            'https://example.test/l3-probe-abort.png',
            'https://example.test/l3-probe-config.png',
            'https://example.test/l3-nocache.png',
        ];
        try {
            // 1. 首次翻译写入 L1 与 L3；清空 L1 后命中 L3 并跳过网络 IPC 且不重复写入 L3；重译按钮跳过 L3 并携带 bypass flags。
            client.translate.mockResolvedValueOnce(hybridResult);
            const env1 = runSingle(urls[0]);
            env1.hover(); env1.click(); await flush();
            expect(client.translate).toHaveBeenCalledTimes(1);
            expect(l3Get).toHaveBeenCalledTimes(1);
            expect(l3Put).toHaveBeenCalledTimes(1);
            deleteCachedRenderPlan(urls[0]);
            unmountImageTranslator();

            l3Get.mockClear(); l3Put.mockClear(); client.translate.mockClear();
            const env1Hit = runSingle(urls[0]);
            env1Hit.hover(); env1Hit.click(); await flush();
            expect(l3Get).toHaveBeenCalledTimes(1);
            expect(l3Put).not.toHaveBeenCalled();
            expect(client.translate).not.toHaveBeenCalled();

            const retranslateBtn = env1Hit.roots[0].querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
            l3Get.mockClear(); client.translate.mockResolvedValueOnce(hybridResult);
            env1Hit.dispatch(retranslateBtn, 'click'); await flush();
            expect(l3Get).not.toHaveBeenCalled();
            expect(client.translate).toHaveBeenCalledWith(
                expect.any(String),
                'auto',
                expect.any(String),
                expect.objectContaining({forceRetranslate: true, bypassTranslationCache: true}),
            );
            unmountImageTranslator();

            // 2. 等待 L3 期间取消/断开连接须安全退出且不发起 IPC。
            const abortGate = deferred<typeof hybridResult | undefined>();
            l3Get.mockReturnValueOnce(abortGate.promise.then((v) => v && {renderPlan: v.renderPlan, lines: v.lines, imageUnchanged: false}));
            client.translate.mockClear();
            const envAbort = runSingle(urls[1]);
            envAbort.hover(); envAbort.click();
            await vi.waitFor(() => expect(l3Get).toHaveBeenCalled());
            envAbort.image.remove();
            abortGate.resolve(hybridResult); await flush();
            expect(client.translate).not.toHaveBeenCalled();
            unmountImageTranslator();

            // 3. 等待 L3 期间配置版本变更须抛出并进入错误态。
            const cfgGate = deferred<undefined>();
            l3Get.mockClear();
            l3Get.mockReturnValueOnce(cfgGate.promise);
            const envCfg = runSingle(urls[2]);
            envCfg.hover(); envCfg.click();
            await vi.waitFor(() => expect(l3Get).toHaveBeenCalled());
            runtimeStore.configurationRevision += 1;
            cfgGate.resolve(undefined); await flush();
            expect(envCfg.roots[0].querySelector('.fr-image-feedback')?.textContent).toContain('翻译设置已更改');
            expect(client.translate).not.toHaveBeenCalled();
            unmountImageTranslator();

            // 4. L3 命中 retryWhenSegmentationReady：false/reject 复用，true 回落重译，abort 退出，配置变更报错。
            const retryPayload = {renderPlan: plan, lines: hybridResult.lines, imageUnchanged: false, retryWhenSegmentationReady: true as const};
            for (const [url, mode] of [
                [urls[3], 'false'],
                [urls[4], 'reject'],
                [urls[5], 'true'],
            ] as const) {
                l3Get.mockResolvedValueOnce(retryPayload);
                client.translate.mockReset().mockResolvedValueOnce(hybridResult);
                if (mode === 'false') client.settings.mockResolvedValueOnce({success: true, segmentationReady: false});
                if (mode === 'reject') client.settings.mockRejectedValueOnce(new Error('probe-down'));
                if (mode === 'true') client.settings.mockResolvedValueOnce({success: true, segmentationReady: true});
                const envProbe = runSingle(url);
                envProbe.hover(); envProbe.click(); await flush();
                expect(client.translate).toHaveBeenCalledTimes(mode === 'true' ? 1 : 0);
                unmountImageTranslator();
            }

            // abort during L3 segmentation probe
            const probeAbortGate = deferred<{success: boolean; segmentationReady: boolean}>();
            l3Get.mockResolvedValueOnce(retryPayload);
            client.settings.mockClear();
            client.settings.mockReturnValueOnce(probeAbortGate.promise);
            client.translate.mockClear();
            const envProbeAbort = runSingle(urls[6]);
            envProbeAbort.hover(); envProbeAbort.click();
            await vi.waitFor(() => expect(client.settings).toHaveBeenCalled());
            envProbeAbort.image.remove();
            probeAbortGate.resolve({success: true, segmentationReady: true}); await flush();
            expect(client.translate).not.toHaveBeenCalled();
            unmountImageTranslator();

            // config revision changed during L3 segmentation probe
            const probeCfgGate = deferred<{success: boolean; segmentationReady: boolean}>();
            l3Get.mockResolvedValueOnce(retryPayload);
            client.settings.mockClear();
            client.settings.mockReturnValueOnce(probeCfgGate.promise);
            client.translate.mockClear();
            const envProbeCfg = runSingle(urls[7]);
            envProbeCfg.hover(); envProbeCfg.click();
            await vi.waitFor(() => expect(client.settings).toHaveBeenCalled());
            runtimeStore.configurationRevision += 1;
            probeCfgGate.resolve({success: true, segmentationReady: false}); await flush();
            expect(envProbeCfg.roots[0].querySelector('.fr-image-feedback')?.textContent).toContain('翻译设置已更改');
            expect(client.translate).not.toHaveBeenCalled();
            unmountImageTranslator();

            // 5. useCache=false 完全跳过 L3 读写。
            settings.useCache = false;
            l3Get.mockClear(); l3Put.mockClear();
            client.translate.mockResolvedValueOnce(hybridResult);
            const envNoCache = runSingle(urls[8]);
            envNoCache.hover(); envNoCache.click(); await flush();
            expect(l3Get).not.toHaveBeenCalled();
            expect(l3Put).not.toHaveBeenCalled();
            expect(client.translate).toHaveBeenCalledTimes(1);
        } finally {
            for (const url of urls) deleteCachedRenderPlan(url);
        }
    });

    it('复制译图按钮复用合成/位图导出并覆盖不支持、成功写入 ClipboardItem 与拒绝回退', async () => {
        const env = setup();
        env.hover();
        env.click();
        await flush();
        const copyBtn = env.roots[0].querySelector<HTMLButtonElement>('.fr-image-copy')!;
        expect(copyBtn).not.toBeNull();
        expect(copyBtn.hidden).toBe(false);

        const clickCopy = () => env.dispatch(copyBtn, 'click', true);

        const origFetch = globalThis.fetch;
        const origClipboardItem = globalThis.ClipboardItem;
        const origClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
        const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71])], {type: 'image/png'});
        globalThis.fetch = vi.fn(async () => ({ok: true, blob: async () => pngBlob})) as unknown as typeof fetch;
        try {
            // Unsupported ClipboardItem -> flashes failed cleanly without throwing.
            vi.stubGlobal('ClipboardItem', undefined);
            clickCopy();
            await flush();
            expect(copyBtn.dataset.copyState).toBe('failed');
            expect(copyBtn.textContent).toBe('复制失败');

            // Supported ClipboardItem -> writes image/png blob and flashes copied.
            const createdItems: Record<string, Blob>[] = [];
            class FakeClipboardItem {
                constructor(public readonly data: Record<string, Blob>) {
                    createdItems.push(data);
                }
            }
            const write = vi.fn(async () => undefined);
            vi.stubGlobal('ClipboardItem', FakeClipboardItem);
            Object.defineProperty(globalThis.navigator, 'clipboard', {value: {write}, configurable: true});
            clickCopy();
            await flush();
            expect(write).toHaveBeenCalledOnce();
            expect(createdItems[0]['image/png']).toBe(pngBlob);
            expect(copyBtn.dataset.copyState).toBe('copied');
            expect(copyBtn.textContent).toBe('已复制');

            // Rejected clipboard.write -> flashes failed cleanly.
            write.mockRejectedValueOnce(new Error('permission denied'));
            clickCopy();
            await flush();
            expect(copyBtn.dataset.copyState).toBe('failed');
            expect(copyBtn.textContent).toBe('复制失败');
        } finally {
            globalThis.fetch = origFetch;
            vi.stubGlobal('ClipboardItem', origClipboardItem);
            if (origClipboard) Object.defineProperty(globalThis.navigator, 'clipboard', origClipboard);
            else delete (globalThis.navigator as {clipboard?: unknown}).clipboard;
        }
    });

    it('单图半成功保留译图与左下角微提示，切换原图/译图经缓存保留失败标记，重新翻译清缓存后恢复正常', async () => {
        const env = setup();
        const partialResult = {
            image: 'data:image/png;base64,partial',
            lines: [
                {text: '已翻译内容', sourceText: 'Translated', bbox: {x0: 0, y0: 0, x1: 80, y1: 20}, backgroundColor: '#fff'},
                {text: 'Failed segment', sourceText: 'Failed segment', bbox: {x0: 0, y0: 24, x1: 80, y1: 44}, backgroundColor: '#fff', translationFailed: true as const},
            ],
        };
        client.translate.mockResolvedValueOnce(partialResult).mockResolvedValueOnce(result);
        env.dispatch(env.image, 'contextmenu');
        expect(toggleContextMenuImage(env.image.src)).toBe(true);
        await flush(); env.runFrames(); await flush();

        const controls = env.roots[0].querySelector<HTMLElement>('.fr-image-controls')!;
        const reader = env.roots[0].querySelector<HTMLElement>('.fr-image-reader')!;
        // 悬停再离开后仍保留左下角微提示，且译图正常显示
        env.dispatch(env.image, 'pointerover', true, {clientX: 40, clientY: 220});
        env.dispatch(env.image, 'pointerout', true);
        expect(env.bitmap()).not.toBeNull();
        expect(env.image.style.opacity).toBe('0');
        expect(controls.hidden).toBe(false);
        expect(controls.dataset.partialFailure).toBe('true');
        expect(controls.dataset.expanded).toBe('false');
        const badge = controls.querySelector<HTMLButtonElement>('.fr-image-partial-failure')!;
        expect(badge.textContent).toBe('部分未译');

        // 点击微提示打开文字面板，显示失败段落说明
        env.dispatch(badge, 'click');
        expect(reader.hidden).toBe(false);
        expect(reader.textContent).toContain('此段翻译失败，已保留原文');
        expect(reader.querySelector('article.is-failed')?.textContent).toContain('Failed segment');

        // 恢复原图后再切回译图，命中缓存零请求且保留 translationFailed 与左下角微提示
        env.dispatch(env.button(), 'click');
        expect(controls.dataset.partialFailure).toBe('false');
        env.dispatch(env.button(), 'click');
        await flush(); env.runFrames(); await flush();
        expect(client.translate).toHaveBeenCalledOnce();
        expect(controls.dataset.partialFailure).toBe('true');
        expect(controls.querySelector('.fr-image-partial-failure')).not.toBeNull();

        // 点击重新翻译清除缓存并重译，全部成功后撤下部分未译微提示
        const retranslate = controls.querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
        env.dispatch(retranslate, 'click');
        await flush(); env.runFrames(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        expect(controls.dataset.partialFailure).toBe('false');
        expect(controls.querySelector('.fr-image-partial-failure')).toBeNull();
    });

    it('漫画半成功保留译图与左下角微提示，点击优先打开漫画阅读器并在缺失阅读器时回退重译', async () => {
        const env = setup();
        vi.stubGlobal('Element', env.image.ownerDocument.defaultView!.Element);
        Object.assign(env.windowObject, {location: {href: 'https://mangaplus.shueisha.co.jp/viewer/1024050'}});
        env.image.className = 'zao-image';
        env.parent.className = 'zao-image-container';
        const partialManga = {
            image: 'data:image/png;base64,manga-partial',
            lines: [
                {text: '已译对白', sourceText: 'Ok', bbox: {x0: 0, y0: 0, x1: 80, y1: 20}, backgroundColor: '#fff'},
                {text: 'Keep original', sourceText: 'Keep original', bbox: {x0: 0, y0: 24, x1: 80, y1: 44}, backgroundColor: '#fff', translationFailed: true as const},
            ],
        };
        client.translate.mockResolvedValueOnce(partialManga).mockResolvedValueOnce(result);
        toggleMangaTranslation(); await flush(); env.runFrames(); await flush();

        const controls = env.roots[0].querySelector<HTMLElement>('.fr-image-controls')!;
        expect(env.bitmap()).not.toBeNull();
        expect(controls.hidden).toBe(false);
        expect(controls.dataset.mangaActions).toBe('true');
        expect(controls.dataset.partialFailure).toBe('true');
        expect(controls.dataset.expanded).toBe('false');
        const badge = controls.querySelector<HTMLButtonElement>('.fr-image-partial-failure')!;

        // 注册漫画阅读器时点击微提示打开阅读器而不触发重译
        const openReading = vi.fn(() => true);
        const unregister = registerMangaReadingOpener(openReading);
        env.dispatch(badge, 'click');
        expect(openReading).toHaveBeenCalledOnce();
        expect(client.translate).toHaveBeenCalledOnce();
        unregister();

        // 切原图/译图保留 partialFailure 标记
        env.dispatch(env.button(), 'click');
        expect(controls.dataset.partialFailure).toBe('true');
        env.dispatch(env.button(), 'click');
        expect(controls.dataset.partialFailure).toBe('true');

        // 未注册漫画阅读器时点击微提示回退触发单页重译，重译成功后清除 partialFailure
        env.dispatch(badge, 'click');
        await flush(); env.runFrames(); await flush();
        expect(client.translate).toHaveBeenCalledTimes(2);
        expect(controls.dataset.partialFailure).toBe('false');
        expect(controls.querySelector('.fr-image-partial-failure')).toBeNull();
    });

    it('Hybrid vector-overlay 半成功保留微提示与 L1 缓存，跳过 L3 IndexedDB 持久化，重译成功后写入 L3', async () => {
        const src = 'https://example.test/hybrid-partial.png';
        const plan: ImageRenderPlan = {
            width: 400,
            height: 200,
            isOpaquePage: true,
            mode: 'vector-overlay',
            vectorErases: [{x: 0, y: 0, width: 120, height: 28, fill: [255, 255, 255]}],
            highlightErases: [],
            texturePatches: [],
            textBlocks: [{
                id: 1,
                text: '已译矢量段',
                bbox: {x0: 0, y0: 0, x1: 120, y1: 28},
                align: 'left',
                fontSize: 14,
                lineHeight: 18,
                fontWeight: 400,
                fontStyle: 'sans',
                color: 'rgb(0, 0, 0)',
            }],
        };
        const partialHybrid = {
            image: '',
            lines: [
                {text: '已译矢量段', sourceText: 'Translated vector', bbox: {x0: 0, y0: 0, x1: 120, y1: 28}, backgroundColor: '#fff'},
                {text: 'Failed vector', sourceText: 'Failed vector', bbox: {x0: 0, y0: 32, x1: 120, y1: 60}, backgroundColor: '#fff', translationFailed: true as const},
            ],
            renderPlan: plan,
        };
        const cleanHybrid = {
            image: '',
            lines: [
                {text: '已译矢量段', sourceText: 'Translated vector', bbox: {x0: 0, y0: 0, x1: 120, y1: 28}, backgroundColor: '#fff'},
            ],
            renderPlan: plan,
        };
        const l3Get = vi.spyOn(persistentRenderCache, 'get').mockResolvedValue(undefined);
        const l3Put = vi.spyOn(persistentRenderCache, 'put').mockResolvedValue(true);
        const env = setup();
        const createSpy = vi.mocked(document.createElement);
        const prevImpl = createSpy.getMockImplementation()!;
        createSpy.mockImplementation(((tag: string) => {
            const el = prevImpl.call(document, tag);
            if (tag === 'canvas') {
                const ctx2d = {
                    setTransform: vi.fn(), clearRect: vi.fn(), save: vi.fn(), restore: vi.fn(),
                    beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), fillRect: vi.fn(),
                    drawImage: vi.fn(), measureText: (t: string) => ({width: t.length * 8}),
                    strokeText: vi.fn(), fillText: vi.fn(),
                    getImageData: vi.fn(() => ({data: new Uint8ClampedArray(8 * 8 * 4).fill(255)})),
                };
                (el as HTMLCanvasElement).getContext = vi.fn(() => ctx2d) as never;
            }
            return el;
        }) as never);
        env.image.src = src;
        env.image.setAttribute('srcset', `${src} 1x`);
        client.translate.mockResolvedValueOnce(partialHybrid).mockResolvedValueOnce(cleanHybrid);
        try {
            env.hover(); env.click(); await flush();
            const controls = env.roots[0].querySelector<HTMLElement>('.fr-image-controls')!;
            expect(env.bitmap()).toBeNull();
            expect(controls.dataset.partialFailure).toBe('true');
            expect(controls.querySelector('.fr-image-partial-failure')?.textContent).toBe('部分未译');
            expect(controls.querySelector('.fr-image-export')?.textContent).toBe('保存译图');
            expect(controls.querySelector('.fr-image-copy')?.textContent).toBe('复制译图');
            expect(l3Get).toHaveBeenCalledTimes(1);
            expect(l3Put).not.toHaveBeenCalled();

            // 切回原图再切回译图命中 L1 缓存（无额外请求）且保留 partialFailure 标记
            const toggleBtn = controls.querySelector<HTMLButtonElement>('.fluent-read-image-translation-button')!;
            env.dispatch(toggleBtn, 'click');
            expect(controls.dataset.partialFailure).toBe('false');
            env.dispatch(toggleBtn, 'click');
            await flush();
            expect(client.translate).toHaveBeenCalledTimes(1);
            expect(controls.dataset.partialFailure).toBe('true');
            expect(l3Put).not.toHaveBeenCalled();

            // 重新翻译成功后清除 partialFailure 并持久化到 L3
            const retranslateBtn = controls.querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
            env.dispatch(retranslateBtn, 'click');
            await flush();
            expect(client.translate).toHaveBeenCalledTimes(2);
            expect(controls.dataset.partialFailure).toBe('false');
            expect(controls.querySelector('.fr-image-partial-failure')).toBeNull();
            expect(l3Put).toHaveBeenCalledTimes(1);
        } finally {
            deleteCachedRenderPlan(src);
        }
    });

    it('propagates articleMode through setImageReaderLines for non-manga article results', async () => {
        const {setImageReaderLines} = await import('@/src/features/image-translation/content/runtimeState');
        const setLines = vi.fn();
        setImageReaderLines({
            manga: false,
            lines: [
                {text: '标题', bbox: {x0: 0, y0: 0, x1: 100, y1: 20}, backgroundColor: 'transparent', role: 'title'},
                {text: '第一段', bbox: {x0: 0, y0: 30, x1: 100, y1: 50}, backgroundColor: 'transparent', role: 'body'},
                {text: '第二段', bbox: {x0: 0, y0: 60, x1: 100, y1: 80}, backgroundColor: 'transparent', role: 'body'},
            ],
            controls: {setLines},
        } as unknown as Parameters<typeof setImageReaderLines>[0]);
        expect(setLines).toHaveBeenCalledWith(
            expect.any(Array),
            expect.objectContaining({articleMode: true}),
        );
    });

    it('X.com 动态修改 document.title 或全文标题翻译写入期间不误判“翻译设置已更改”，且请求上下文复用页面原始标题', async () => {
        const pending = deferred<typeof result>();
        client.translate.mockReturnValueOnce(pending.promise);
        const env = setup();
        document.title = 'Home / X';
        env.hover();
        env.click();
        await flush();
        // 模拟 X.com 未读计数更新与 SPA 路由标题变化
        document.title = '(1) Home / X';
        document.title = '(2) Post by Author / X';
        pending.resolve(result);
        await flush();
        expect(env.button().dataset.phase).toBe('translated');
        expect(env.bitmap()).not.toBeNull();
        // 切回原图后再次查看译图仍命中缓存（标题已多次变化）
        env.click();
        document.title = '(5) Notifications / X';
        env.click();
        await flush();
        expect(client.translate).toHaveBeenCalledTimes(1);
        expect(env.button().dataset.phase).toBe('translated');

        // 全文标题翻译已将 document.title 改为译文时，图片翻译上下文与 title 参数回退页面原始标题
        const unregister = registerPageTitleTranslationView(() => ({
            originalTitle: 'Original Post Title / X',
            appliedTitle: '已翻译帖子标题 / X',
        }));
        try {
            document.title = '已翻译帖子标题 / X';
            settings.useCache = false;
            env.click();
            env.click();
            await flush();
            expect(client.translate).toHaveBeenCalledTimes(2);
            expect(client.translate.mock.calls[1]?.[2]).toBe('Original Post Title / X');
            expect(client.translate.mock.calls[1]?.[3]).toMatchObject({
                pageContext: expect.objectContaining({title: 'Original Post Title / X'}),
            });
        } finally {
            unregister();
        }
    });

    it('错误 CTA 层级：设置变更与瞬态超时/网络错误优先突出“重试”，服务/鉴权失败保持“切换服务”为主操作', async () => {
        // 1. 在途配置变更（watcher 路径与 post-await 路径）：主操作为“重试”，隐藏无关“切换服务”，无冗余 errorDetails
        const pendingWatch = deferred<typeof result>();
        client.translate.mockReturnValueOnce(pendingWatch.promise);
        const env = setup();
        env.hover();
        env.click();
        await flush();
        settings.to = 'de';
        await flush();
        const feedback = env.roots[0].querySelector<HTMLElement>('.fr-image-feedback')!;
        expect(feedback.querySelector('[role="status"]')!.textContent).toBe('翻译设置已更改，请重试');
        expect(env.button().closest('.fr-image-more')).toBeNull();
        expect(env.button().dataset.primary).toBe('true');
        expect(feedback.querySelector<HTMLButtonElement>('.fr-image-service-settings')!.hidden).toBe(true);
        expect(feedback.querySelector<HTMLDetailsElement>('.fr-image-error-details')!.hidden).toBe(true);

        // post-await configurationIdentity 变化路径同样走一致的 settings-changed 语义
        const pendingPost = deferred<typeof result>();
        client.translate.mockReturnValueOnce(pendingPost.promise);
        env.click();
        await flush();
        runtimeStore.configurationRevision += 1;
        pendingPost.resolve(result);
        await flush();
        expect(feedback.querySelector('[role="status"]')!.textContent).toBe('翻译设置已更改，请重试');
        expect(env.button().closest('.fr-image-more')).toBeNull();
        expect(env.button().dataset.primary).toBe('true');
        expect(feedback.querySelector<HTMLButtonElement>('.fr-image-service-settings')!.hidden).toBe(true);
        expect(feedback.querySelector<HTMLDetailsElement>('.fr-image-error-details')!.hidden).toBe(true);

        // 2. 瞬态网络/超时失败优先突出“重试”，次要平铺“切换服务”
        client.translate.mockRejectedValueOnce(new Error('Failed to fetch'));
        env.click();
        await flush();
        expect(env.button().dataset.phase).toBe('error');
        expect(env.button().dataset.primary).toBe('true');
        expect(env.button().closest('.fr-image-more')).toBeNull();
        const serviceBtn = feedback.querySelector<HTMLButtonElement>('.fr-image-service-settings')!;
        expect(serviceBtn.hidden).toBe(false);
        expect(serviceBtn.dataset.primary).toBeUndefined();
        expect(feedback.querySelector<HTMLDetailsElement>('.fr-image-more')!.hidden).toBe(true);

        // 3. 真实服务/鉴权失败以“切换服务”为主操作，次要平铺“重试”
        client.translate.mockRejectedValueOnce(new Error('401 unauthorized invalid api key'));
        env.click();
        await flush();
        expect(env.button().dataset.phase).toBe('error');
        expect(serviceBtn.hidden).toBe(false);
        expect(serviceBtn.dataset.primary).toBe('true');
        expect(env.button().dataset.primary).toBeUndefined();
        expect(feedback.querySelector<HTMLDetailsElement>('.fr-image-more')!.hidden).toBe(true);
    });

    it('切换 OCR 引擎、模型视觉覆盖或隐私保护开关立即失效缓存，修改无关模型 thinking 不误判配置变化', async () => {
        settings.service = 'openai';
        settings.model = {openai: 'gpt-4.1-mini'};
        settings.modelThinking = {openai: {'gpt-4.1-mini': false, 'other-model': false}};
        settings.modelVision = {openai: {'gpt-4.1-mini': true}};
        settings.privacyProtection = {enabled: false} as never;
        settings.imageTranslationOcrEngine = 'paddle';
        const env = setup();
        env.hover();
        env.click();
        await flush();
        expect(client.translate).toHaveBeenCalledTimes(1);

        // 修改无关模型的 modelThinking 不应失效缓存
        env.click();
        settings.modelThinking.openai['other-model'] = true;
        env.click();
        await flush();
        expect(client.translate).toHaveBeenCalledTimes(1);

        // 切换 OCR 引擎、当前模型视觉覆盖、隐私保护开关均使缓存失效并重新翻译
        for (const mutate of [
            () => {settings.imageTranslationOcrEngine = 'vision';},
            () => {settings.modelVision!.openai['gpt-4.1-mini'] = false;},
            () => {(settings.privacyProtection as {enabled: boolean}).enabled = true;},
        ]) {
            env.click();
            mutate();
            env.click();
            await flush();
        }
        expect(client.translate).toHaveBeenCalledTimes(4);
    });
});
