import {beforeEach, describe, expect, it, vi} from 'vitest';
import {customModelString} from '@/src/core/config/catalog';
import type {ImageTranslationBackgroundDependencies} from '@/src/features/image-translation/background/handlers';
import type {CompositeTranslationProvider} from '@/src/core/config/compositeTranslation';

const ports = vi.hoisted(()=>({
    config:{enableAIContext:false,service:'google',imageTranslationService:'',imageTranslationOcrEngine:'paddle',imageTranslationInferenceBackend:'auto',
        model:{} as Record<string,string>|undefined,customModel:{} as Record<string,string>|undefined,
        featureModels:{} as Record<string,Record<string,string>>,
        compositeTranslationProviders:[] as CompositeTranslationProvider[],disabledTranslationServices:[] as string[]},
    capabilities:{offscreenDocument:true},
    create:vi.fn(()=>[]),translate:vi.fn(),ocr:vi.fn(),offscreenFetch:vi.fn(),sourceFetch:vi.fn(),authorize:vi.fn(),progress:vi.fn(),
}));
vi.mock('@/src/platform/browser/capabilities',()=>({browserCapabilities:ports.capabilities}));
vi.mock('@/src/services/config/store',()=>({config:ports.config}));
vi.mock('@/src/app/translation/runtime',()=>({translateWithCache:ports.translate}));
vi.mock('@/src/app/background/handlers/imageTranslation',()=>({createImageTranslationBackgroundHandlers:ports.create}));
vi.mock('@/src/features/image-translation/background', async importOriginal => ({
    ...await importOriginal<typeof import('@/src/features/image-translation/background')>(),
    imageTranslationOffscreenAdapter:{translateImage:ports.ocr,fetchImage:ports.offscreenFetch},
    imageTranslationSourceTransport:{fetchImage:ports.sourceFetch,assertImageSource:ports.authorize},
    imageTranslationProgressTransport:{sendProgress:ports.progress},
}));
import {createImageTranslationRuntime, encodeVisionUploadInBackground} from '@/src/app/background/imageTranslationRuntime';

beforeEach(()=>{
    vi.clearAllMocks();Object.assign(ports.config,{enableAIContext:false,service:'google',imageTranslationService:'',imageTranslationOcrEngine:'paddle',imageTranslationInferenceBackend:'auto',
        model:{},customModel:{},featureModels:{},compositeTranslationProviders:[],disabledTranslationServices:[]});
});
function setup() {
    const languages={assertDownloaded:vi.fn(async()=>{}),getDownloaded:vi.fn(async()=>[]),markDownloaded:vi.fn(async()=>[]),markRemoved:vi.fn(async()=>[])};
    createImageTranslationRuntime(languages);
    return {languages,dependencies:(ports.create.mock.calls as unknown as [[ImageTranslationBackgroundDependencies]])[0][0]};
}
describe('图片后台依赖装配',()=>{
    it('沿用可信图片来源、OCR、进度、翻译与语言仓库端口，并跟随所选图片服务', async () => {
        const {languages,dependencies}=setup();
        expect(dependencies).toMatchObject({translateTexts:ports.translate,translateImage:ports.ocr,fetchImage:ports.sourceFetch,
            assertImageSource:ports.authorize,sendProgress:ports.progress,assertLanguagesDownloaded:languages.assertDownloaded,
            getDownloadedLanguages:languages.getDownloaded,markLanguagesDownloaded:languages.markDownloaded,markLanguagesRemoved:languages.markRemoved});
        expect(dependencies.getTranslationService()).toBe('google');ports.config.imageTranslationService='openai';
        expect(dependencies.getTranslationService()).toBe('openai');expect(dependencies.getGlossaryConfig!()).toBe(ports.config);
        expect(dependencies.getTranslationModel!('openai')).toBeUndefined();
        ports.config.featureModels={image:{openai:'gpt-5.4-mini'}};
        expect(dependencies.getTranslationModel!('openai')).toBe('gpt-5.4-mini');
        expect(dependencies.getImageOcrEngine!()).toBe('paddle');ports.config.imageTranslationOcrEngine='tesseract';
        expect(dependencies.getImageOcrEngine!()).toBe('tesseract');expect(dependencies.supportsBatchTranslation('google')).toBe(true);
        expect(dependencies.getImageInferenceBackend!()).toBe('auto');ports.config.imageTranslationInferenceBackend='cpu';
        expect(dependencies.getImageInferenceBackend!()).toBe('cpu');
        expect(dependencies.isVisionOcrConfigured!()).toBe(true);
        ports.config.featureModels={};
        expect(dependencies.isVisionOcrConfigured!()).toBe(false);
        ports.config.imageTranslationService='openai';ports.config.model={openai:'gpt-5-mini'};
        expect(dependencies.isVisionOcrConfigured!()).toBe(true);
        expect('recognizeWithVision' in dependencies).toBe(false);
        expect(typeof dependencies.translateWithVision).toBe('function');
        expect(dependencies.isPrivacyImageAllowed!()).toBe(true);
        (ports.config as {privacyProtection?: {enabled: boolean}}).privacyProtection = {enabled: true};
        expect(dependencies.isPrivacyImageAllowed!()).toBe(false);
        (ports.config as {privacyProtection?: {enabled: boolean}}).privacyProtection = undefined;
        ports.capabilities.offscreenDocument = true;
        expect(dependencies.getWasmThreads!()).toBeGreaterThanOrEqual(1);
        ports.capabilities.offscreenDocument = false;
        expect(dependencies.getWasmThreads!()).toBe(1);
        ports.capabilities.offscreenDocument = true;
        expect(dependencies.isCrossOriginIsolated!()).toBe(false);
        vi.stubGlobal('crossOriginIsolated', true);
        expect(dependencies.isCrossOriginIsolated!()).toBe(true);
        vi.unstubAllGlobals();
        ports.translate.mockResolvedValueOnce(JSON.stringify({regions: []}));
        await expect(dependencies.translateWithVision!(`data:image/png;base64,${Buffer.from('rt').toString('base64')}`, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            requestId: 'rt-1',
        })).resolves.toMatchObject({regions: []});
        // encodeImage: 预中止、非 base64 数据、正常 JPEG 编码、解码途中中止、异常回退
        const preAborted = new AbortController();
        preAborted.abort();
        const atobSpy = vi.spyOn(globalThis, 'atob');
        const createBitmapSpy = vi.fn(async () => ({width: 100, height: 100, close: vi.fn()}));
        vi.stubGlobal('createImageBitmap', createBitmapSpy);
        vi.stubGlobal('OffscreenCanvas', class {});
        await expect(encodeVisionUploadInBackground('data:image/png;base64,AA==', {
            maxSide: 1536, quality: 0.85, mimeType: 'image/jpeg',
        }, preAborted.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(atobSpy).not.toHaveBeenCalled();
        expect(createBitmapSpy).not.toHaveBeenCalled();
        atobSpy.mockRestore();
        vi.unstubAllGlobals();
        await expect(dependencies.translateWithVision!('data:image/png;base64,AA==', {
            sourceLanguage: 'en', targetLanguage: 'zh-Hans', requestId: 'rt-pre-abort', signal: preAborted.signal,
        })).rejects.toMatchObject({name: 'AbortError'});
        const close = vi.fn();
        const convertToBlob = vi.fn(async () => new Blob([new Uint8Array([0xff, 0xd8])], {type: 'image/jpeg'}));
        const fillRect = vi.fn();
        vi.stubGlobal('OffscreenCanvas', class {
            width = 0;
            height = 0;
            constructor(w: number, h: number) { this.width = w; this.height = h; }
            getContext() { return {fillStyle: '', fillRect, drawImage: vi.fn()}; }
            convertToBlob = convertToBlob;
        });
        vi.stubGlobal('createImageBitmap', vi.fn(async () => ({width: 3072, height: 1536, close})));
        ports.translate.mockResolvedValueOnce(JSON.stringify({regions: []}));
        await dependencies.translateWithVision!('data:image/png;base64,AA==', {
            sourceLanguage: 'en', targetLanguage: 'zh-Hans', requestId: 'rt-jpeg', bypassCache: true,
        });
        expect(fillRect).toHaveBeenCalledWith(0, 0, 1536, 768);
        expect(convertToBlob).toHaveBeenCalledWith({type: 'image/jpeg', quality: 0.85});
        expect(close).toHaveBeenCalledOnce();
        await expect(dependencies.translateWithVision!('data:image/svg+xml,<svg/>', {
            sourceLanguage: 'en', targetLanguage: 'zh-Hans', requestId: 'rt-non-b64', bypassCache: true,
        })).rejects.toThrow('图片输入必须是 PNG、JPEG 或 WebP 的有效 base64 data image');
        const midAbort = new AbortController();
        vi.stubGlobal('createImageBitmap', vi.fn(async () => {
            midAbort.abort();
            return {width: 100, height: 100, close};
        }));
        await expect(dependencies.translateWithVision!('data:image/png;base64,AA==', {
            sourceLanguage: 'en', targetLanguage: 'zh-Hans', requestId: 'rt-mid-abort', signal: midAbort.signal, bypassCache: true,
        })).rejects.toMatchObject({name: 'AbortError'});
        vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('decode failed'); }));
        ports.translate.mockResolvedValueOnce(JSON.stringify({regions: []}));
        await expect(dependencies.translateWithVision!('data:image/png;base64,AA==', {
            sourceLanguage: 'en', targetLanguage: 'zh-Hans', requestId: 'rt-decode-fail', bypassCache: true,
        })).resolves.toMatchObject({regions: []});
        vi.unstubAllGlobals();
        expect(dependencies.supportsNativeBatch!('google')).toBe(true);
        expect(dependencies.supportsNativeBatch!('freeTranslation')).toBe(true);
        expect(dependencies.supportsNativeBatch!('localTranslation')).toBe(true);
        expect(dependencies.supportsNativeBatch!('openai')).toBe(false);
    });
    it('只有开启上下文的提示词型 AI 才启用邻文，专用翻译模型和机器服务不被误启用',()=>{
        const {dependencies}=setup(),enabled=dependencies.isTextContextEnabled!;
        expect(enabled('openai')).toBe(false);ports.config.enableAIContext=true;
        expect(enabled('openai')).toBe(true);expect(enabled('google')).toBe(false);
        ports.config.model={tongyi:customModelString};ports.config.customModel={tongyi:'qwen-mt-plus'};
        expect(enabled('tongyi')).toBe(false);ports.config.customModel.tongyi='qwen-plus';expect(enabled('tongyi')).toBe(true);
        ports.config.model=undefined;ports.config.customModel=undefined;expect(enabled('openai')).toBe(true);
    });
    it('组合仅由启用的 AI 成员提供上下文能力，成员关闭和全局开关立即生效',()=>{
        const {dependencies}=setup(),enabled=dependencies.isTextContextEnabled!;
        ports.config.enableAIContext=true;
        ports.config.compositeTranslationProviders=[{id:'composite:images',name:'Images',strategy:'sequential',services:['google','openai'],timeoutMs:12000}];
        expect(enabled('composite:images')).toBe(true);
        ports.config.disabledTranslationServices=['openai'];expect(enabled('composite:images')).toBe(false);
        ports.config.disabledTranslationServices=[];ports.config.enableAIContext=false;expect(enabled('composite:images')).toBe(false);
    });
});
