import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {translate, translateLegacyText, type UiLanguage} from '@/src/core/i18n';
import {createImageOperationRegistry, createImageTranslationBackgroundHandlers, IMAGE_TRANSLATE_MESSAGE_TYPE, IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, IMAGE_CANCEL_MESSAGE_TYPE} from '@/src/features/image-translation/background/handlers';
import {IMAGE_PROGRESS_MESSAGE_TYPE, imageLoadingProgress, isImageTranslationStage, normalizeImageProgress} from '@/src/features/image-translation/progress';
import {createOpenOptionsPageHandler} from '@/src/features/settings/background';
import {IMAGE_LOCAL_FAILURES, imageLocalFailureMessage, imageTranslationFailureCode, imageTranslationFailureResponse, createImageTranslationFailure} from '@/src/features/image-translation/failure';
import {createImageControls, IMAGE_CONTROLS_CSS} from '@/src/features/image-translation/content/controls';
import {resolveImageErrorPresentation} from '@/src/features/image-translation/content/errorPresentation';
import {IMAGE_READER_CSS} from '@/src/features/image-translation/content/textReader';
import {sendCancellableImageOperation, prepareImageOcrLanguages} from '@/src/features/image-translation/runtime/content/client';
import {imageTranslationProgressTransport} from '@/src/features/image-translation/background/offscreenAdapter';
import {getImageLabelSlots, getTranslationRequestControl, attachTranslationGlossaryContext} from '@/src/services/translation/requestSnapshot';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';
import {Config} from '@/src/core/config/model';
import {normalizePrivacyPolicy} from '@/src/core/privacy/policy';
import {createTranslationBroker} from '@/src/services/translation/broker';
import type {TranslationProviderRequest, TranslationRequestMessage} from '@/src/services/translation/types';

// 扩展运行时按需加载界面语言；本文件验证全部语言的文案契约，因此一次注册全部资源包。
registerAllUiLanguageBundles();

const deferred = <T>() => {let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((r,j) => {resolve=r;reject=j;}); return {promise,resolve,reject};};
function setup(extra = {}) {
    const dependencies = {assertLanguagesDownloaded: vi.fn(async()=>{}), translateImage:vi.fn(async()=>({image:'data:image/png,x',lines:[]})),fetchImage:vi.fn(async()=>''),getTranslationService:()=> 'google',supportsBatchTranslation:()=>false,translateTexts:vi.fn(async(request:{origin:string|string[]})=>`译:${request.origin}`),downloadLanguages:vi.fn(async()=>{}),markLanguagesDownloaded:vi.fn(async()=>[]), ...extra};
    const handlers=createImageTranslationBackgroundHandlers(dependencies);
    return {dependencies, handler:(type:string)=>handlers.find(h=>h.type===type)!};
}

it('同栏标签随筛选后的数组重新定位，缺少真实相邻位置时不携带标签标记', async () => {
    const translateTexts = vi.fn(async ({origin}: {origin: string[]}) => origin.map(() => '译文'));
    const type = IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE;
    const h = setup({supportsBatchTranslation: () => true, translateTexts});
    const texts = ['123', 'Look at the notary stamp.', 'CHECK THE SEAL', 'Compare the stamp.'];
    await expect(h.handler(type).handle({type, texts, imageLabelSlots: [2]})).resolves.toMatchObject({success: true});
    expect(translateTexts.mock.calls[0][0].origin).toEqual(texts.slice(1));
    expect(getImageLabelSlots(translateTexts.mock.calls[0][0])).toEqual([1]);
    await expect(h.handler(type).handle({type, texts: [texts[1], '123', ...texts.slice(2)], imageLabelSlots: [2]}))
        .resolves.toMatchObject({success: true});
    expect(getImageLabelSlots(translateTexts.mock.calls[1][0])).toBeUndefined();
    await expect(h.handler(type).handle({type, texts, imageLabelSlots: [2, 2, 2, 2, 2]})).resolves.toMatchObject({success: true});
    expect(getImageLabelSlots(translateTexts.mock.calls[2][0])).toBeUndefined();
});

it.each(['ru-RU','ko-KR','ar-SA','he-IL'])('单图语言 %s 统一走 PaddleOCR，不触发 Tesseract 语言包预检',async sourceLanguage=>{
    const assertLanguagesDownloaded=vi.fn(async()=>{});
    const translateImage=vi.fn(async (..._args:unknown[])=>({image:'data:image/png,fixture',lines:[]}));
    const current=setup({getImageOcrEngine:()=> 'paddle',assertLanguagesDownloaded,translateImage});
    const type=IMAGE_TRANSLATE_MESSAGE_TYPE;
    const request={type,sourceLanguage,image:'data:image/png;base64,fixture'};
    await expect(current.handler(type).handle(request)).resolves.toMatchObject({success:true});
    expect(assertLanguagesDownloaded).not.toHaveBeenCalled();
    const options=translateImage.mock.calls[0]?.[3];
    expect(options).toMatchObject({ocrEngine:'paddle'});
    expect(options).not.toHaveProperty('manga');
});

it.each(['mask','block','damaged'] as const)('图片编号说明与真实broker隐私边界兼容：%s',async mode=>{
    const config=new Config();config.service='google';config.from='en';config.to='zh-Hans';
    config.privacyProtection=normalizePrivacyPolicy({enabled:true,mode:mode==='block'?'block':'mask'});
    const convert=(text:string)=>text.replaceAll('FIELD SKETCH','现场速写').replaceAll('Contact','请联系');
    const provider=vi.fn(async(request:TranslationProviderRequest)=>{
        const translate=(text:string)=>mode==='damaged'?'已翻译':convert(text);
        return Array.isArray(request.origin)?request.origin.map(translate):translate(request.origin);
    });
    const cache={get:vi.fn(async()=>null),set:vi.fn(async()=>true),clear:vi.fn(async()=>{}),cleanup:vi.fn(async()=>{})};
    const broker=createTranslationBroker({ready:Promise.resolve(),getConfig:()=>config,providers:{google:provider},cache,
        serviceTypes:{machine:new Set(['google']),isAI:()=>false,isAiSdk:()=>false,isUseAIContext:()=>false},
        endpointResolver:{resolveOpenAICompatibleEndpoint:()=>({endpoint:'https://translation.invalid/v1'}),aiSdkTransportProfile:'test'},
        promptBuilder:{buildPageSummaryPrompt:text=>text,buildPageSummarySystemPrompt:()=>''},getMissingCredentialMessage:()=>null,
        getTranslationLanguages:override=>({sourceLanguage:override?.sourceLanguage??config.from,targetLanguage:override?.targetLanguage??config.to}),
        resolveConfiguredModel:(selected,custom)=>custom||selected||'',buildTranslationCacheKey:identity=>JSON.stringify(identity)});
    const current=setup({supportsBatchTranslation:()=>true,getGlossaryConfig:()=>config,
        translateTexts:(request:TranslationRequestMessage)=>broker.translateWithCache(request)});
    const texts=['FIELD SKETCH 09','Contact one@example.test','Contact two@example.test','FIELD SKETCH 09'];
    const outcome=await current.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts,title:'Image notes'})
        .then(value=>({value,error:undefined}),error=>({value:undefined,error}));
    if(mode==='mask'){
        expect(outcome.error).toBeUndefined();
        expect(outcome.value).toEqual({success:true,translations:texts.map(convert),targetLanguage:'zh-Hans'});
        expect(provider).toHaveBeenCalledOnce();
    }else{
        expect(outcome.error).toBeInstanceOf(Error);
        expect(String(outcome.error)).toContain(mode==='block'?'敏感内容':'隐私标记');
        expect(String(outcome.error)).not.toContain('@example.test');
        expect(provider).toHaveBeenCalledTimes(mode==='block'?0:1);
    }
    for(const [request] of provider.mock.calls)expect(JSON.stringify(request)).not.toContain('@example.test');
    expect(cache.get).not.toHaveBeenCalled();expect(cache.set).not.toHaveBeenCalled();
    expect(texts).toEqual(['FIELD SKETCH 09','Contact one@example.test','Contact two@example.test','FIELD SKETCH 09']);
});

it('单段翻译携带相邻原文参考，保留已是目标语言的标题且不混入待译正文', async () => {
    const current = setup({getGlossaryConfig: () => ({glossaryEnabled:false,glossaryLibraries:[],from:'auto',to:'zh-CN'})});
    const texts = ['银行服务', 'Account', 'Close', 'Your account will be closed.', 'Contact support', 'Unrelated footer'];
    const response = await current.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts,title:'Bank settings'});
    expect(response).toMatchObject({success:true,targetLanguage:'zh-CN'});
    const requests = current.dependencies.translateTexts.mock.calls.map(call => call[0]) as unknown as Array<{origin:string;context:string;pageContext:string}>;
    const close = requests.find(request => request.origin === 'Close')!;
    expect(close.context).toBe('Bank settings\nOther text from the same image (reference only):\n银行服务\nAccount\nYour account will be closed.\nContact support');
    expect(close.pageContext).toBe('');
    expect(requests.some(request => request.origin === '银行服务')).toBe(false);
    expect(close.context).not.toContain('Unrelated footer');
});

it('图片上下文限制为四个邻段和标题，批译不重复附送整图正文', async () => {
    const current = setup();
    const texts = Array.from({length:8},(_,index)=>`Sentence ${index}: `+'word '.repeat(600));
    await current.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts,title:'T'.repeat(1000)});
    for (const [request] of current.dependencies.translateTexts.mock.calls as unknown as Array<[{context:string}]>) {
        expect(request.context.length).toBeLessThanOrEqual(2300);
        expect(request.context.startsWith('T'.repeat(320)+'\n')).toBe(true);
    }
    const batch = setup({supportsBatchTranslation:()=>true,translateTexts:vi.fn(async(request:{origin:string[]})=>request.origin.map(text=>'译:'+text))});
    await batch.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts:['One','Two'],title:'Title'});
    expect(batch.dependencies.translateTexts).toHaveBeenCalledWith(expect.objectContaining({origin:['One','Two'],context:'Title'}));
    const single = setup();
    await single.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts:['One'],title:''});
    expect(single.dependencies.translateTexts).toHaveBeenCalledWith(expect.objectContaining({origin:'One',context:''}));
});

it('本地 PaddleOCR 链路透传 forceRetranslate 与 pageContext 给同 requestId 的 Offscreen 文本批译', async () => {
    const translateTexts = vi.fn(async (req: {origin: string | string[]; useCache?: boolean; discourseContext?: string}) => (
        Array.isArray(req.origin) ? req.origin.map(item => `译:${item}`) : `译:${req.origin}`
    ));
    let offscreenTextResult: unknown;
    const current = setup({
        getImageOcrEngine: () => 'paddle',
        isOffscreenSender: (ctx: {sender?: {url?: string}}) => ctx.sender?.url === 'chrome-extension://ext/offscreen.html',
        supportsAIMultiSegment: () => true,
        isTextContextEnabled: () => true,
        translateTexts,
        translateImage: vi.fn(async (_img: string, _lang: string, _title: string, options: {requestId: string}) => {
            offscreenTextResult = await current.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({
                type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
                requestId: options.requestId,
                texts: ['Hello world'],
            }, {sender: {url: 'chrome-extension://ext/offscreen.html'}});
            return {image: 'data:image/png;base64,ok', lines: []};
        }),
    });
    await expect(current.handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle({
        type: IMAGE_TRANSLATE_MESSAGE_TYPE,
        image: 'data:image/png;base64,src',
        sourceLanguage: 'en',
        requestId: 'local-ctx-1',
        forceRetranslate: true,
        pageContext: {alt: 'Chart alt', figcaption: 'Chart caption'},
    })).resolves.toMatchObject({success: true});
    expect(offscreenTextResult).toMatchObject({success: true, translations: ['译:Hello world']});
    expect(translateTexts).toHaveBeenCalledWith(expect.objectContaining({
        useCache: false,
        pageContext: expect.stringContaining('Chart alt'),
    }));

    // 默认不绕过缓存且保留 Offscreen 显式传入的 pageContext
    let offscreenExplicitResult: unknown;
    const explicitCtx = setup({
        getImageOcrEngine: () => 'paddle',
        isOffscreenSender: (ctx: {sender?: {url?: string}}) => ctx.sender?.url === 'chrome-extension://ext/offscreen.html',
        supportsAIMultiSegment: () => true,
        isTextContextEnabled: () => true,
        translateTexts,
        translateImage: vi.fn(async (_img: string, _lang: string, _title: string, options: {requestId: string}) => {
            offscreenExplicitResult = await explicitCtx.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({
                type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
                requestId: options.requestId,
                texts: ['Second line'],
                pageContext: {alt: 'Explicit alt'},
            }, {sender: {url: 'chrome-extension://ext/offscreen.html'}});
            return {image: 'data:image/png;base64,ok2', lines: []};
        }),
    });
    await expect(explicitCtx.handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle({
        type: IMAGE_TRANSLATE_MESSAGE_TYPE,
        image: 'data:image/png;base64,src',
        sourceLanguage: 'en',
        requestId: 'local-ctx-2',
    })).resolves.toMatchObject({success: true});
    expect(offscreenExplicitResult).toMatchObject({success: true, translations: ['译:Second line']});
    expect(translateTexts).toHaveBeenLastCalledWith(expect.objectContaining({
        useCache: true,
        pageContext: expect.stringContaining('Explicit alt'),
    }));
});

it('AI 图片邻文走篇章通道，重复短句保留各自位置且已是目标语言的正文不重译', async () => {
    const translateTexts = vi.fn(async (request: {origin:string;discourseContext:string}) => {
        const reference = JSON.parse(request.discourseContext);
        return `译区${String(reference.position).replace('region:', '')}`;
    });
    const current = setup({getTranslationService:()=> 'openai',supportsBatchTranslation:()=>true,isTextContextEnabled:()=>true,translateTexts,
        getGlossaryConfig:()=>({glossaryEnabled:false,glossaryLibraries:[],from:'en',to:'zh-CN'})});
    const texts = ['路线说明', 'TURN TOWARD THE EAST.', 'RIGHT.', 'LATER AT THE QUIZ.', 'IS YOUR ANSWER CORRECT?', 'RIGHT.'];
    await expect(current.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts,title:'Unrelated webpage title'}))
        .resolves.toMatchObject({success:true,translations:['路线说明','译区2','译区3','译区4','译区5','译区6']});
    const calls = translateTexts.mock.calls.map(([request])=>request);
    expect(calls.filter(request=>request.origin==='RIGHT.')).toHaveLength(2);
    expect(JSON.parse(calls[1].discourseContext)).toMatchObject({
        version: 1,
        section: 'image-ocr',
        position: 'region:3',
        evidence: [
            {kind: 'nearby', blockId: 'region-1', position: 'region:1', source: '路线说明'},
            {kind: 'nearby', blockId: 'region-2', position: 'region:2', source: 'TURN TOWARD THE EAST.'},
            {kind: 'nearby', blockId: 'region-4', position: 'region:4', source: 'LATER AT THE QUIZ.'},
            {kind: 'nearby', blockId: 'region-5', position: 'region:5', source: 'IS YOUR ANSWER CORRECT?'},
        ],
    });
    expect(JSON.parse(calls[4].discourseContext)).toMatchObject({
        version: 1,
        section: 'image-ocr',
        position: 'region:6',
        evidence: [
            {kind: 'nearby', blockId: 'region-4', position: 'region:4', source: 'LATER AT THE QUIZ.'},
            {kind: 'nearby', blockId: 'region-5', position: 'region:5', source: 'IS YOUR ANSWER CORRECT?'},
        ],
    });
    for (const request of calls) {
        expect(request).toMatchObject({pageContext:'',enableAIContext:true});
        expect(request.discourseContext).not.toContain('Unrelated webpage title');
    }
});

it.each(['fresh','cached','repeated'] as const)('AI 图片译文出现邻文边界时恢复完整译文：%s',async mode=>{
    const config=Object.assign(new Config(),{service:'openai',from:'en',to:'zh-Hans',enableAIContext:true,useCache:true});
    const stored=new Map<string,string>();
    const cache={
        get:vi.fn(async(key:string)=>stored.get(key)??null),
        set:vi.fn(async(key:string,value:string)=>{stored.set(key,value);return true;}),
        clear:vi.fn(async()=>{}),cleanup:vi.fn(async()=>{}),
    };
    const clean='向右转。';
    const echoed=mode==='repeated'?'向右转。</DISCOURSE_EVIDENCE>':'向右转。<discourse_evidence>路线</discourse_evidence>';
    const provider=vi.fn(async(request:TranslationProviderRequest)=>
        mode==='repeated'||(mode==='fresh'&&request.pageContext)?echoed:clean);
    const broker=createTranslationBroker({
        ready:Promise.resolve(),getConfig:()=>config,providers:{openai:provider},cache,
        serviceTypes:{machine:new Set(),isAI:service=>service==='openai',isAiSdk:()=>false,isUseAIContext:()=>true},
        endpointResolver:{resolveOpenAICompatibleEndpoint:()=>({endpoint:'https://translation.invalid/v1'}),aiSdkTransportProfile:'test'},
        promptBuilder:{buildPageSummaryPrompt:text=>text,buildPageSummarySystemPrompt:()=>''},
        getMissingCredentialMessage:()=>null,getTranslationLanguages:()=>({sourceLanguage:config.from,targetLanguage:config.to}),
        resolveConfiguredModel:(selected,custom)=>custom||selected||'',buildTranslationCacheKey:identity=>JSON.stringify(identity),
        logger:{warn:vi.fn()},
    });
    const current=setup({
        getTranslationService:()=> 'openai',getGlossaryConfig:()=>config,
        isTextContextEnabled:()=>true,translateTexts:(request:TranslationRequestMessage)=>broker.translateWithCache(request),
    });
    const type=IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE;
    const call=()=>current.handler(type).handle({type,texts:['路线说明','TURN RIGHT.'],title:'Image directions'});
    const expected={success:true,translations:['路线说明',clean],targetLanguage:'zh-Hans'};
    if(mode==='cached'){
        await expect(call()).resolves.toEqual(expected);
        expect(stored.size).toBe(1);
        const key=stored.keys().next().value!;
        stored.set(key,echoed);
        provider.mockClear();cache.set.mockClear();
    }
    if(mode==='repeated'){
        await expect(call()).rejects.toThrow('图片第 2 段文字翻译失败');
        expect(cache.set).toHaveBeenCalledTimes(0);
    }else{
        await expect(call()).resolves.toEqual(expected);
        expect([...stored.values()]).toEqual([clean]);
        expect(cache.set).toHaveBeenCalledExactlyOnceWith(expect.any(String),clean);
        await expect(call()).resolves.toEqual(expected);
    }
    const calls=provider.mock.calls.map(([request])=>request);
    expect(calls).toHaveLength(mode==='cached'?1:2);
    if(mode!=='cached'){
        expect(calls[0].pageContext).toContain('<discourse_evidence>');
        expect(calls[0].pageContext).toContain('路线说明');
    }
    expect(calls.at(-1)).toMatchObject({origin:'TURN RIGHT.',context:'',pageContext:''});
});

it('图片篇章证据限制 JSON 编码预算且不截断 Unicode 码点，单独一段不添加参考', async () => {
    const translateTexts = vi.fn(async () => '译文');
    const current = setup({isTextContextEnabled:()=>true,translateTexts});
    const texts = ['Emoji '+ '😀'.repeat(500), 'Control '+ '\u0001'.repeat(500), 'CURRENT SENTENCE.', 'Long '+ 'x'.repeat(500), 'Short text.'];
    await current.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts});
    for (const [request] of translateTexts.mock.calls as unknown as Array<[{discourseContext:string}]>) {
        expect(request.discourseContext.length).toBeLessThan(2401);
        const reference = JSON.parse(request.discourseContext);
        expect(reference.version).toBe(1);
        for (const row of reference.evidence) {
            expect(row.kind).toBe('nearby');
            expect(row.source.length).toBeLessThanOrEqual(240);
            expect(/[\uD800-\uDBFF]$/u.test(row.source)).toBe(false);
        }
    }
    translateTexts.mockClear();
    await current.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts:['Only one sentence.']});
    expect(translateTexts).toHaveBeenCalledWith(expect.objectContaining({discourseContext:'',pageContext:''}));
});

it('AI 图片上下文开关在任务开始读取一次，关闭时继续数组与重复去重', async () => {
    let enabled = false;
    const isTextContextEnabled = vi.fn(()=>enabled);
    const translateTexts = vi.fn(async (request: {origin:string|string[]}) => {
        enabled = false;
        return Array.isArray(request.origin) ? request.origin.map(()=> '译文') : '译文';
    });
    const current = setup({getTranslationService:()=> 'openai',supportsBatchTranslation:()=>true,isTextContextEnabled,translateTexts});
    const message = {type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts:['First sentence.','Second sentence.','First sentence.']};
    await current.handler(message.type).handle(message);
    expect(translateTexts).toHaveBeenCalledWith(expect.objectContaining({origin:['First sentence.','Second sentence.']}));
    expect(translateTexts.mock.calls[0][0]).not.toHaveProperty('discourseContext');
    translateTexts.mockClear(); isTextContextEnabled.mockClear(); enabled = true;
    await current.handler(message.type).handle(message);
    expect(translateTexts).toHaveBeenCalledTimes(3); expect(isTextContextEnabled).toHaveBeenCalledOnce();
    for (const [request] of translateTexts.mock.calls) expect(request).toHaveProperty('discourseContext');
});

it('AI 相同短句按位置乱序完成仍正确回填，失败显示真实位置并取消同一图片余下请求', async () => {
    const waits = new Map<number,ReturnType<typeof deferred<string>>>(), requests: object[] = [];
    const translateTexts = vi.fn((request: {discourseContext:string}) => {
        const index = Number(String(JSON.parse(request.discourseContext).position).replace('region:', ''));
        const wait = deferred<string>(); waits.set(index,wait); requests.push(request); return wait.promise;
    });
    const current = setup({supportsBatchTranslation:()=>true,isTextContextEnabled:()=>true,translateTexts});
    const message = {type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts:['RIGHT.','QUESTION ONE.','RIGHT.','QUESTION TWO.','RIGHT.']};
    const pending = current.handler(message.type).handle(message);
    await vi.waitFor(()=>expect(waits.size).toBe(3));
    waits.get(3)!.resolve('第三处'); await vi.waitFor(()=>expect(waits.has(4)).toBe(true));
    waits.get(1)!.resolve('第一处'); await vi.waitFor(()=>expect(waits.has(5)).toBe(true));
    waits.get(5)!.resolve('第五处'); waits.get(4)!.resolve('问题二'); waits.get(2)!.resolve('问题一');
    await expect(pending).resolves.toMatchObject({success:true,translations:['第一处','问题一','第三处','问题二','第五处']});
    waits.clear(); requests.length = 0;
    const failure = current.handler(message.type).handle(message);
    await vi.waitFor(()=>expect(waits.size).toBe(3));
    waits.get(3)!.reject(new Error('provider failure'));
    await expect(failure).rejects.toThrow('图片第 3 段文字翻译失败');
    for (const request of requests) expect(getTranslationRequestControl(request)!.signal.aborted).toBe(true);
    waits.get(1)!.resolve('迟到'); waits.get(2)!.resolve('迟到');
    expect(waits.size).toBe(3);
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

function mockProgressClient(sendMessage: ReturnType<typeof vi.fn>) {
    const listeners = new Set<(value: unknown) => void>();
    const addListener = vi.fn((listener: (value: unknown) => void) => listeners.add(listener));
    const removeListener = vi.fn((listener: (value: unknown) => void) => listeners.delete(listener));
    vi.stubGlobal('browser', {runtime: {sendMessage, onMessage: {addListener, removeListener}}});
    return {listeners, addListener, removeListener};
}

describe('图片失败恢复和控件可见性', () => {
    it.each(['resolve','reject'] as const)('重复身份被拒绝，取消后的迟到 %s 不释放重试任务', async outcome => {
        const registry = createImageOperationRegistry(), old = deferred<unknown>(), next = deferred<unknown>();
        const request = {requestId: 'registry-reuse'};
        const first = registry.run(request, () => old.promise);
        const duplicate = vi.fn(async () => 'duplicate');
        await expect(registry.run(request, duplicate)).rejects.toThrow('正在执行');
        expect(duplicate).not.toHaveBeenCalled();
        const canceled = expect(first).rejects.toMatchObject({name: 'AbortError'});
        registry.cancel(request.requestId); await canceled;
        let signal!: AbortSignal;
        const retry = registry.run(request, options => {signal = options.signal; return next.promise;});
        if (outcome === 'resolve') old.resolve('stale'); else old.reject(new Error('stale failure'));
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(signal.aborted).toBe(false);
        const canceledRetry = expect(retry).rejects.toMatchObject({name: 'AbortError'});
        registry.cancel(request.requestId); await canceledRetry;
        expect(signal.aborted).toBe(true); next.resolve('late retry');
    });
    it.each(['auto', 'cpu'] as const)('图片与漫画从后台配置读取 %s 后端，不接受页面覆盖', async inferenceBackend => {
        for (const manga of [false, true]) {
            const {dependencies, handler} = setup({getImageInferenceBackend: () => inferenceBackend});
            await handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_MESSAGE_TYPE, image: 'data:image/png,x', sourceLanguage: 'en', manga,
                inferenceBackend: inferenceBackend === 'cpu' ? 'auto' : 'cpu'} as never);
            expect(dependencies.translateImage).toHaveBeenCalledWith('data:image/png,x', 'en', '', expect.objectContaining({inferenceBackend}));
        }
    });
    it.each([undefined,{x:2,y:3,width:100,height:50},null,0,false])('handler只透传viewport原值，普通图片模式与请求预算不变 %#',async mangaViewport=>{
        const {dependencies,handler}=setup();
        await expect(handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_MESSAGE_TYPE,image:'data:image/png,x',sourceLanguage:'en',
            requestId:'viewport-handler',timeoutMs:5000,mangaViewport:mangaViewport as never})).resolves.toMatchObject({success:true});
        expect(dependencies.translateImage).toHaveBeenCalledOnce();
        const options=(dependencies.translateImage.mock.calls as unknown[][])[0][3] as Record<string,unknown>;
        expect(options).toMatchObject({requestId:'viewport-handler',timeoutMs:5000,signal:expect.any(AbortSignal)});
        expect(options).not.toHaveProperty('manga');expect(options.ocrEngine).toBe('paddle');
        expect(Object.hasOwn(options,'mangaViewport')).toBe(mangaViewport!==undefined);expect(options.mangaViewport).toEqual(mangaViewport);
    });
    it('模型入口定位到本地服务编辑区，拒绝无效服务与错误分区', async () => {
        const openSection=vi.fn(async()=>{}),openDefaultPage=vi.fn(async()=>{});
        const handler=createOpenOptionsPageHandler({openSection,openDefaultPage});
        await handler.handle({type:'openOptionsPage',section:'settings-services',service:'localTranslation'});
        expect(openSection).toHaveBeenCalledWith('settings-services','localTranslation');expect(openDefaultPage).not.toHaveBeenCalled();
        for (const request of [{section:'settings-services',service:'invalid'},{section:'settings-services',service:2},{section:'settings-image-translation',service:'localTranslation'}]) {
            await expect(handler.handle({type:'openOptionsPage',...request})).rejects.toThrow('无效');
        }
    });

    it('本地错误通过文本后台、Offscreen 和整图后台保留原因，未知错误不冒充模型问题', async () => {
        for (const code of IMAGE_LOCAL_FAILURES) {
            const key = code === 'failed' ? 'settings.localTranslation.trialError' : `settings.localTranslation.error.${code}`;
            const {handler} = setup({translateTexts: vi.fn(async () => {throw Object.assign(new Error('localized provider error'), {localTranslationErrorKey: key});})});
            const response = await handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['Hello']});
            expect(response).toMatchObject({success: false, errorCode: code});
            const offscreenError = createImageTranslationFailure('wrapped error', response);
            const whole = setup({translateImage: vi.fn(async () => {throw offscreenError;})});
            expect(await whole.handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_MESSAGE_TYPE, image: 'data:image/png,x', sourceLanguage: 'en'}))
                .toEqual(imageTranslationFailureResponse(offscreenError));
            expect(imageTranslationFailureCode(offscreenError)).toBe(code);
            for (const language of ['en-US','ja-JP','ko-KR','fr-FR','ru-RU','es-ES'] as UiLanguage[]) {
                expect(translateLegacyText(imageLocalFailureMessage(code), language)).not.toBe(imageLocalFailureMessage(code));
            }
        }
        for (const value of [null, 'language', {}, {errorCode: 'unexpected'}, {localTranslationErrorKey: 'other.language'}, {localTranslationErrorKey: 'settings.localTranslation.error.invalid'}]) {
            expect(imageTranslationFailureCode(value)).toBeUndefined();
            expect(createImageTranslationFailure('unknown', value)).not.toHaveProperty('errorCode');
        }
        expect(imageTranslationFailureResponse('offline')).toEqual({success:false,error:'offline'});
    });

    it('短词借助同图文字，明确语言的正文和非本地服务不使用这段判断上下文', async () => {
        const texts = ['Hype', 'Quality', 'This is a long enough English sentence for reliable language detection.'];
        const local = setup({getTranslationService: () => 'localTranslation'});
        await local.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts, title: '页面标题不属于图片'});
        const requests = local.dependencies.translateTexts.mock.calls.map(call => call[0] as any);
        expect(requests.find(request => request.origin === 'Quality').sourceLanguageDetectionText).toBe(texts.join('\n'));
        expect(requests.find(request => request.origin === texts[2])).not.toHaveProperty('sourceLanguageDetectionText');
        const mixed = setup({getTranslationService: () => 'localTranslation'});
        await mixed.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['Quality','这是图片里的中文介绍，需要保留其中的英文短词。']});
        for (const call of mixed.dependencies.translateTexts.mock.calls) expect(call[0]).not.toHaveProperty('sourceLanguageDetectionText');
        const remote = setup();
        await remote.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts});
        for (const call of remote.dependencies.translateTexts.mock.calls) expect(call[0]).not.toHaveProperty('sourceLanguageDetectionText');
    });

    it('模型/服务导航拒绝合成点击，离开译图隐藏并保留键盘焦点和文字面板', () => {
        const {document,window} = parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
        const onSettings = vi.fn();
        const ui = createImageControls({onAction(){},onPrepare(){},onSettings});document.body.append(ui.element,ui.feedback);
        const click = (target: Element, trusted = true) => {const event = new window.Event('click',{bubbles:true});Object.defineProperty(event,'isTrusted',{value:trusted});target.dispatchEvent(event);};
        ui.update('error',imageLocalFailureMessage('language'),{modelSettings:true,serviceSettings:true,errorDetails:'original failure'});
        const model = ui.feedback.querySelector<HTMLButtonElement>('.fr-image-model-settings')!;
        const service = ui.feedback.querySelector<HTMLButtonElement>('.fr-image-service-settings')!;
        click(model,false);expect(onSettings).not.toHaveBeenCalled();click(model);click(service);
        expect(onSettings.mock.calls).toEqual([['settings-services'],['settings-image-translation']]);
        ui.setLines([{text:'译文',sourceText:'Source'}]);ui.update('translated','完成');ui.setHovered(false);
        expect(ui.element.hidden).toBe(true);ui.setHovered(true);expect(ui.element.hidden).toBe(false);
        vi.spyOn(ui.button,'matches').mockImplementation(selector => selector === ':focus-visible');
        ui.button.dispatchEvent(new window.Event('focusin',{bubbles:true}));ui.setHovered(false);expect(ui.element.hidden).toBe(false);
        for (const target of [ui.button,ui.reader,document.body]) {
            if (target !== document.body) vi.spyOn(target,'matches').mockImplementation(selector => selector === ':focus-visible');
            const event = new window.Event('focusout',{bubbles:true});Object.defineProperty(event,'relatedTarget',{value:target});
            ui.button.dispatchEvent(event);expect(ui.element.hidden).toBe(target === document.body);
        }
        ui.button.dispatchEvent(new window.Event('focusout',{bubbles:true}));expect(ui.element.hidden).toBe(true);
        ui.setHovered(true);click(ui.element.querySelector<HTMLButtonElement>('[aria-expanded]')!);ui.setHovered(false);expect(ui.element.hidden).toBe(false);
        ui.hideReader();expect(ui.element.hidden).toBe(true);ui.dispose();click(model);expect(onSettings).toHaveBeenCalledTimes(2);
    });
});

it('键盘焦点在操作条与文字面板之间转移后继续保留入口，离开二者才隐藏', () => {
    const {document, window} = parseHTML('<html><body></body></html>');
    vi.stubGlobal('document', document);
    const ui = createImageControls({onAction(){}, onPrepare(){}});
    document.body.append(ui.element, ui.feedback);
    ui.setLines([{text:'译文'}]); ui.update('translated','已翻译'); ui.setHovered(false);
    expect(ui.element.hidden).toBe(true);
    const readerButton = ui.reader.querySelector('button')!;
    vi.spyOn(ui.button, 'matches').mockImplementation(selector => selector === ':focus-visible');
    vi.spyOn(readerButton, 'matches').mockImplementation(selector => selector === ':focus-visible');
    const moveFocus = (relatedTarget: Element | null) => {
        const event = new window.Event('focusout', {bubbles: true});
        Object.defineProperty(event,'relatedTarget',{value: relatedTarget}); ui.button.dispatchEvent(event);
    };
    moveFocus(ui.button); expect(ui.element.hidden).toBe(false);
    moveFocus(readerButton); expect(ui.element.hidden).toBe(false);
    moveFocus(document.body); expect(ui.element.hidden).toBe(true);
    moveFocus(null); expect(ui.element.hidden).toBe(true);
    ui.dispose();
});

it.each([
    ['hideReader', 'resolve'], ['hideReader', 'reject'], ['phase', 'resolve'], ['phase', 'reject'],
] as const)('文字面板经 %s 隐藏后重开，旧复制 %s 不影响反馈或焦点', async (action, outcome) => {
    const {document, window} = parseHTML('<html><body></body></html>');vi.stubGlobal('document', document);
    vi.useFakeTimers();const operation = deferred<void>();
    vi.stubGlobal('navigator', {clipboard:{writeText:vi.fn(() => operation.promise)}});
    const ui = createImageControls({onAction(){},onPrepare(){}});document.body.append(ui.element,ui.feedback,ui.reader);
    const click = (target: Element) => {const event=new window.Event('click',{bubbles:true});Object.defineProperty(event,'isTrusted',{value:true});target.dispatchEvent(event);};
    ui.setLines([{text:'译文',sourceText:'Source'}]);ui.update('translated','完成');
    const inspect=ui.element.querySelector<HTMLButtonElement>('[aria-expanded]')!;
    const focus=vi.spyOn(inspect,'focus');click(inspect);click(ui.reader.querySelector('footer button')!);
    if (action === 'hideReader') ui.hideReader();else {ui.update('loading','正在处理');ui.update('translated','完成');}
    expect(ui.reader.hidden).toBe(true);expect(focus).not.toHaveBeenCalled();click(inspect);
    expect(ui.reader.hidden).toBe(false);
    if (outcome === 'resolve') operation.resolve();else operation.reject(new Error('late clipboard failure'));
    await Promise.resolve();
    expect(ui.reader.querySelector('[role=status]')!.textContent).toContain('识别内容仅供参考');
    expect(vi.getTimerCount()).toBe(0);ui.dispose();
});

describe('图片翻译流程优化',()=>{
    it.each(['ru', 'ko-KR', 'ar-SA', 'iw'])('漫画 %s 统一走 PaddleOCR 并携带漫画模式，不触发 Tesseract 语言包预检', async sourceLanguage => {
        const {handler, dependencies} = setup({getImageOcrEngine: () => 'paddle'});
        const message = {type: IMAGE_TRANSLATE_MESSAGE_TYPE, image: 'data:image/png,x', sourceLanguage, manga: true};
        await handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle(message);
        expect(dependencies.assertLanguagesDownloaded).not.toHaveBeenCalled();
        expect(dependencies.downloadLanguages).not.toHaveBeenCalled();
        expect(dependencies.translateImage).toHaveBeenCalledWith(message.image, sourceLanguage, '', expect.objectContaining({manga: true, ocrEngine: 'paddle'}));
    });
    it('专用漫画路径跳过 Tesseract 包预检，模型管理沿用后台消息',async()=>{
        const getMangaModelStatus=vi.fn(async()=>({ready:true,bytes:123,inpaintingReady:false})),removeMangaModels=vi.fn(async()=>{});
        const {handler,dependencies}=setup({getMangaModelStatus,removeMangaModels});
        expect(await handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_MESSAGE_TYPE,image:'data:image/png,x',sourceLanguage:'en',manga:true})).toMatchObject({success:true});
        expect(dependencies.assertLanguagesDownloaded).not.toHaveBeenCalled();
        expect(dependencies.translateImage).toHaveBeenCalledWith('data:image/png,x','en','',expect.objectContaining({manga:true}));
        expect(await handler('fluentReadMangaModelStatus').handle({type:'fluentReadMangaModelStatus'})).toEqual({success:true,ready:true,bytes:123,inpaintingReady:false});
        expect(await handler('fluentReadMangaModelRemove').handle({type:'fluentReadMangaModelRemove'})).toEqual({success:true});expect(removeMangaModels).toHaveBeenCalledOnce();
        await expect(handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_MESSAGE_TYPE,image:'data:image/png,x',sourceLanguage:'en',manga:'true'} as never)).rejects.toThrow('漫画翻译模式无效');
    });
    it('识别进度接受有效百分比，支持平滑阶段换算与隐藏文本百分比，语言刷新保留数值，完成或失败清除百分比', () => {
        for (const invalid of [undefined, null, '50', NaN, Infinity, -1, 101]) expect(normalizeImageProgress(invalid)).toBeUndefined();
        expect(normalizeImageProgress(0)).toBe(0); expect(normalizeImageProgress(100)).toBe(100);
        expect(imageLoadingProgress()).toBe(8);
        expect(imageLoadingProgress('preparing')).toBe(12);
        expect(imageLoadingProgress('initializing', undefined, 12)).toBe(22);
        expect(imageLoadingProgress('recognizing', undefined, 22)).toBe(38);
        expect(imageLoadingProgress('recognizing', 50, 38)).toBe(45);
        expect(imageLoadingProgress('recognizing', 0, 45)).toBe(45);
        expect(imageLoadingProgress('translating', undefined, 45)).toBe(72);
        expect(imageLoadingProgress('cleaning', undefined, 72)).toBe(82);
        expect(imageLoadingProgress('cleaning', 100, 82)).toBe(90);
        expect(imageLoadingProgress('rendering', undefined, 90)).toBe(94);
        const {document} = parseHTML('<html><body></body></html>'); vi.stubGlobal('document', document);
        let language: UiLanguage = 'en-US';
        const ui = createImageControls({onAction(){},onPrepare(){},translate:source=>translateLegacyText(source,language)});
        ui.update('loading','首次准备中…',{progress:42.9});
        expect(ui.status.textContent).toContain('42%');
        language='ja-JP';ui.refreshLanguage();expect(ui.status.textContent).toContain('42%');
        ui.update('loading','翻译中…',{progress:72, showPercent:false});
        expect(ui.status.textContent).not.toContain('%');
        expect(ui.feedback.querySelector<HTMLElement>('[role=progressbar]')!.hidden).toBe(false);
        expect(ui.feedback.querySelector('[role=progressbar]')!.getAttribute('aria-valuenow')).toBe('72');
        ui.update('loading','翻译中…');expect(ui.status.textContent).not.toContain('%');
        ui.update('error','识别失败',{progress:42});expect(ui.status.textContent).not.toContain('%');
        ui.dispose();
    });

    it('漫画处理显示边缘轻量进度，单图加载把取消整合进左下角轻胶囊，完成和原图撤下', () => {
        const {document} = parseHTML('<html><body></body></html>');vi.stubGlobal('document', document);
        const ui = createImageControls({onAction(){},onPrepare(){}});
        ui.update('loading', '翻译中…', {quiet:true, progress:42, showPercent:false});
        expect(ui.feedback.hidden).toBe(false);expect(ui.element.hidden).toBe(true);
        expect(ui.element.getAttribute('aria-busy')).toBe('true');expect(ui.status.textContent).toBe('翻译中…');
        const bar=ui.feedback.querySelector<HTMLElement>('[role=progressbar]')!;
        expect(bar.hidden).toBe(false);expect(bar.getAttribute('aria-valuenow')).toBe('42');
        ui.update('loading','翻译中…',{quiet:true});expect(ui.feedback.hidden).toBe(false);
        expect(bar.hidden).toBe(true);expect(bar.getAttribute('aria-valuenow')).toBeNull();expect(ui.status.textContent).not.toContain('%');
        ui.update('error', '翻译失败', {quiet:true});
        expect(ui.feedback.hidden).toBe(false);expect(ui.element.hidden).toBe(true);
        expect(ui.button.parentElement!.parentElement).toBe(ui.feedback);expect(ui.button.textContent).toBe('重试');
        expect(ui.feedback.querySelector('.fr-image-feedback-title')).toBeNull();
        ui.setLines([{text:'译文'}]);ui.update('translated', '查看译图', {quiet:true});expect(ui.element.hidden).toBe(true);expect(ui.feedback.hidden).toBe(true);
        ui.update('idle','查看译图',{quiet:true});expect(ui.feedback.hidden).toBe(true);expect(ui.element.hidden).toBe(true);
        ui.update('loading', '翻译中…', {progress:22, showPercent:false});
        expect(ui.feedback.hidden).toBe(false);expect(ui.element.hidden).toBe(true);
        expect(bar.hidden).toBe(false);expect(bar.getAttribute('aria-valuenow')).toBe('22');
        expect(ui.button.parentElement!.parentElement).toBe(ui.feedback);expect(ui.button.textContent).toBe('取消');
        ui.update('idle','翻译图片');expect(ui.button.parentElement!.parentElement).toBe(ui.element);
        ui.dispose();
    });

    it('漫画单页排队时提供取消操作，开始处理后恢复普通轻量进度', () => {
        const {document} = parseHTML('<html><body></body></html>');vi.stubGlobal('document', document);
        const ui = createImageControls({onAction(){},onPrepare(){},translate:source=>translateLegacyText(source,'en-US')});
        ui.update('loading', '排队中…', {quiet:true, queued:true});
        expect(ui.feedback.hidden).toBe(false);expect(ui.feedback.dataset.queued).toBe('true');
        expect(ui.status.textContent).toBe('Queued…');
        expect(ui.button.parentElement!.parentElement).toBe(ui.feedback);expect(ui.button.textContent).toBe('Cancel');
        ui.update('loading', '翻译中…', {quiet:true});
        expect(ui.feedback.dataset.queued).toBe('false');expect(ui.feedback.querySelector('button')).toBeNull();
        expect(ui.button.parentElement!.parentElement).toBe(ui.element);ui.dispose();
    });

    it.each([
        {options: {prepare: true, modelSettings: true, serviceSettings: true}, primary: 'fr-image-prepare', visible: ['fr-image-prepare', 'fluent-read-image-translation-button', 'fr-image-service-settings', 'fr-image-model-settings']},
        {options: {modelSettings: true, serviceSettings: true}, primary: 'fr-image-model-settings', visible: ['fr-image-model-settings', 'fluent-read-image-translation-button', 'fr-image-service-settings']},
        {options: {serviceSettings: true}, primary: 'fr-image-service-settings', visible: ['fr-image-service-settings', 'fluent-read-image-translation-button']},
        {options: {serviceSettings: true, primaryAction: 'retry' as const}, primary: 'fluent-read-image-translation-button', visible: ['fluent-read-image-translation-button', 'fr-image-service-settings']},
        {options: {modelSettings: true, serviceSettings: true, primaryAction: 'model' as const}, primary: 'fr-image-model-settings', visible: ['fr-image-model-settings', 'fluent-read-image-translation-button', 'fr-image-service-settings']},
        {options: {serviceSettings: true, primaryAction: 'service' as const}, primary: 'fr-image-service-settings', visible: ['fr-image-service-settings', 'fluent-read-image-translation-button']},
        {options: {prepare: true, serviceSettings: true, primaryAction: 'prepare' as const}, primary: 'fr-image-prepare', visible: ['fr-image-prepare', 'fluent-read-image-translation-button', 'fr-image-service-settings']},
        {options: {}, primary: 'fluent-read-image-translation-button', visible: ['fluent-read-image-translation-button']},
    ])('错误态直接平铺主操作 $primary 与必要次操作，关闭移入标题栏且在恢复加载后归位', ({options, primary, visible}) => {
        const {document}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
        const ui=createImageControls({onAction(){},onPrepare(){}});
        ui.update('error','需要恢复',options);
        const row=ui.feedback.querySelector('.fr-image-actions')!,more=ui.feedback.querySelector<HTMLDetailsElement>('.fr-image-more')!;
        const shown=Array.from(row.children).filter(n=>n.tagName==='BUTTON'&&!(n as HTMLButtonElement).hidden) as HTMLButtonElement[];
        expect(shown.map(n=>n.className)).toEqual(visible);
        expect(shown[0].className).toBe(primary);
        expect(shown[0].dataset.primary).toBe('true');
        expect(shown.slice(1).every(n=>n.dataset.primary===undefined)).toBe(true);
        expect(more.hidden).toBe(true);expect(more.open).toBe(false);
        expect(ui.feedback.querySelector('.fr-image-feedback-header')).toBeNull();
        expect(ui.dismiss.parentElement).toBe(ui.feedback);
        expect(ui.dismiss.hidden).toBe(Boolean(options.prepare));
        ui.update('loading','翻译中…');
        expect(more.hidden).toBe(true);
        expect(ui.button.parentElement).toBe(row);expect(ui.dismiss.parentElement).toBe(row);
        expect(row.parentElement).toBe(ui.feedback);expect(row.firstElementChild).toBe(ui.button);
        ui.update('idle','翻译图片');expect(row.parentElement).toBe(ui.element);ui.dispose();
    });

    it('错误卡片支持顶部关闭按钮和 Escape 关闭，短文案保留完整可访问名称', () => {
        const {document,window}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
        const onDismiss=vi.fn();
        const ui=createImageControls({onAction(){},onPrepare(){},onDismiss,translate:source=>translateLegacyText(source,'en-US')});
        document.body.append(ui.feedback,ui.element);
        ui.update('error','无法连接翻译服务',{modelSettings:true,serviceSettings:true,primaryAction:'retry',errorDetails:'detail'});
        expect(ui.feedback.querySelector('.fr-image-model-settings')!.textContent).toBe('Local model');
        expect(ui.feedback.querySelector('.fr-image-model-settings')!.getAttribute('aria-label')).toBe('Adjust local model');
        expect(ui.feedback.querySelector('.fr-image-service-settings')!.textContent).toBe('Switch service');
        expect(ui.feedback.querySelector('.fr-image-service-settings')!.getAttribute('aria-label')).toBe('Change image translation service');
        const errorSummary=ui.feedback.querySelector<HTMLElement>('.fr-image-error-details > summary')!;
        expect(errorSummary.textContent).toBe('Details');
        expect(errorSummary.title).toBe('View error details');
        expect(errorSummary.getAttribute('aria-label')).toBe('View error details');
        const moreSummary=ui.feedback.querySelector<HTMLElement>('.fr-image-more > summary')!;
        expect(moreSummary.title).toBe(translateLegacyText('更多操作','en-US'));
        expect(moreSummary.getAttribute('aria-label')).toBe(moreSummary.title);
        const click=new window.Event('click',{bubbles:true});Object.defineProperty(click,'isTrusted',{value:true});
        ui.dismiss.dispatchEvent(click);expect(onDismiss).toHaveBeenCalledOnce();
        const hostKey=vi.fn();document.body.addEventListener('keydown',hostKey);
        const synthEsc=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperty(synthEsc,'key',{value:'Escape'});Object.defineProperty(synthEsc,'isTrusted',{value:false});
        ui.feedback.dispatchEvent(synthEsc);expect(onDismiss).toHaveBeenCalledOnce();expect(hostKey).not.toHaveBeenCalled();
        const enterKey=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperty(enterKey,'key',{value:'Enter'});Object.defineProperty(enterKey,'isTrusted',{value:true});
        ui.feedback.dispatchEvent(enterKey);expect(onDismiss).toHaveBeenCalledOnce();
        const esc=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperty(esc,'key',{value:'Escape'});Object.defineProperty(esc,'isTrusted',{value:true});
        ui.feedback.dispatchEvent(esc);expect(onDismiss).toHaveBeenCalledTimes(2);expect(esc.defaultPrevented).toBe(true);expect(hostKey).not.toHaveBeenCalled();
        const rowEsc=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperty(rowEsc,'key',{value:'Escape'});Object.defineProperty(rowEsc,'isTrusted',{value:true});
        ui.feedback.querySelector('.fr-image-service-settings')!.dispatchEvent(rowEsc);expect(onDismiss).toHaveBeenCalledTimes(3);expect(rowEsc.defaultPrevented).toBe(true);expect(hostKey).not.toHaveBeenCalled();
        const dismissEsc=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperty(dismissEsc,'key',{value:'Escape'});Object.defineProperty(dismissEsc,'isTrusted',{value:true});
        ui.dismiss.dispatchEvent(dismissEsc);expect(onDismiss).toHaveBeenCalledTimes(4);expect(dismissEsc.defaultPrevented).toBe(true);expect(hostKey).not.toHaveBeenCalled();
        ui.dispose();
    });

    it('resolveImageErrorPresentation 准确区分本地模型、无文字、本地图片阶段与服务诊断错误', () => {
        for (const code of IMAGE_LOCAL_FAILURES) {
            const summary = imageLocalFailureMessage(code);
            expect(resolveImageErrorPresentation(Object.assign(new Error('raw local detail'), {errorCode: code}))).toEqual({
                kind: 'error', message: summary, localFailure: code, primaryAction: 'model', showServiceSettings: true, errorDetails: 'raw local detail',
            });
            expect(resolveImageErrorPresentation(Object.assign(new Error(summary), {errorCode: code}))).toEqual({
                kind: 'error', message: summary, localFailure: code, primaryAction: 'model', showServiceSettings: true,
            });
        }
        expect(resolveImageErrorPresentation(new Error('没有识别到图片文字'))).toEqual({kind: 'no-text'});
        expect(resolveImageErrorPresentation(new Error('图片翻译失败：图片中没有可翻译文字'))).toEqual({kind: 'no-text'});
        expect(resolveImageErrorPresentation(new Error('图片加载超时'))).toEqual({
            kind: 'error', message: '图片加载超时', primaryAction: 'retry', showServiceSettings: false,
        });
        expect(resolveImageErrorPresentation(new Error('图片翻译失败：翻译设置已更改，请重试'))).toEqual({
            kind: 'error', message: '翻译设置已更改，请重试', primaryAction: 'retry', showServiceSettings: false, errorDetails: '图片翻译失败：翻译设置已更改，请重试',
        });
        expect(resolveImageErrorPresentation(new Error('Failed to fetch'), {online: true, locale: 'zh-CN'})).toMatchObject({
            kind: 'error', message: '无法连接翻译服务', primaryAction: 'retry', showServiceSettings: true,
        });
        expect(resolveImageErrorPresentation(new Error('Failed to fetch'), {online: true, locale: 'zh-CN'})).toMatchObject({
            errorDetails: expect.stringContaining('Failed to fetch'),
        });
        expect(resolveImageErrorPresentation(new Error('图片文字批量翻译失败：HTTP 401 Unauthorized'), {locale: 'zh-CN'})).toMatchObject({
            kind: 'error', message: '服务凭据或权限有问题', primaryAction: 'service', showServiceSettings: true,
        });
        expect(resolveImageErrorPresentation(Object.assign(new Error('图片第 1 段文字翻译失败：bad request'), {statusCode: 400, kind: 'bad-request', code: 'invalid_req', retryAfterMs: 1000, status: 400, name: 'ApiError'}), {locale: 'zh-CN'})).toMatchObject({
            kind: 'error', primaryAction: 'service', showServiceSettings: true,
        });
        expect(resolveImageErrorPresentation(new Error('当前图片翻译服务模型不支持 AI 视觉识图'), {locale: 'zh-CN'})).toMatchObject({
            kind: 'error', message: '当前图片翻译服务模型不支持 AI 视觉识图', primaryAction: 'service', showServiceSettings: true,
        });
        expect(resolveImageErrorPresentation('图片翻译失败：未知供应商异常', {locale: 'zh-CN'})).toEqual({
            kind: 'error', message: '未知供应商异常', primaryAction: 'retry', showServiceSettings: true, errorDetails: '图片翻译失败：未知供应商异常',
        });
        expect(resolveImageErrorPresentation('图片翻译失败：', {locale: 'zh-CN'})).toMatchObject({
            kind: 'error', primaryAction: 'retry', showServiceSettings: true,
        });
        expect(resolveImageErrorPresentation('服务临时不可用', {locale: 'zh-CN'})).toMatchObject({
            kind: 'error', message: '服务暂时无法完成翻译', primaryAction: 'retry', showServiceSettings: true,
        });
        expect(resolveImageErrorPresentation(new Error('图片文字批量翻译失败：网络连接失败：Failed to fetch'), {online: true, locale: 'zh-CN'})).toMatchObject({
            kind: 'error', message: '无法连接翻译服务', primaryAction: 'retry', showServiceSettings: true,
            errorDetails: expect.stringContaining('Failed to fetch'),
        });
        expect(resolveImageErrorPresentation(new Error('当前翻译服务的 API Key 无效、已过期或没有模型访问权限（HTTP 401）。请检查服务配置。'), {locale: 'zh-CN'})).toMatchObject({
            kind: 'error', message: '服务凭据或权限有问题', primaryAction: 'service', showServiceSettings: true,
        });
        expect(resolveImageErrorPresentation(new Error('completely opaque error'), {locale: 'zh-CN'})).toEqual({
            kind: 'error', message: '翻译未完成', primaryAction: 'retry', showServiceSettings: true, errorDetails: 'completely opaque error',
        });
        expect(resolveImageErrorPresentation({message: '图片翻译失败：upstream failure'}, {locale: 'zh-CN'})).toEqual({
            kind: 'error', message: '翻译未完成', primaryAction: 'retry', showServiceSettings: true, errorDetails: '图片翻译失败：upstream failure',
        });
    });

    it('漫画错误恢复保留详情、键盘和设置入口，拒绝合成动作且不触发宿主翻页快捷键', () => {
        const {document,window} = parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
        const onAction=vi.fn(),onDismiss=vi.fn(),onSettings=vi.fn();
        const ui=createImageControls({onAction,onDismiss,onSettings,onPrepare(){}});document.body.append(ui.feedback,ui.element);
        ui.update('error','翻译服务暂时不可用',{quiet:true,modelSettings:true,serviceSettings:true,errorDetails:'精确错误详情'});
        const details=ui.feedback.querySelector<HTMLDetailsElement>('.fr-image-error-details')!;
        expect(details.hidden).toBe(false);expect(details.textContent).toContain('精确错误详情');expect(details.open).toBe(false);
        const hostInput=vi.fn();
        for(const type of ['click','pointerdown','keydown','keyup','wheel']) {
            document.body.addEventListener(type,hostInput);
            details.querySelector('summary')!.dispatchEvent(new window.Event(type,{bubbles:true}));
            expect(hostInput).not.toHaveBeenCalled();
        }
        const click=(target:Element,trusted:boolean)=>{const event=new window.Event('click',{bubbles:true});Object.defineProperty(event,'isTrusted',{value:trusted});target.dispatchEvent(event);};
        click(ui.button,false);expect(onAction).not.toHaveBeenCalled();click(ui.button,true);expect(onAction).toHaveBeenCalledOnce();
        const service=ui.feedback.querySelector<HTMLButtonElement>('.fr-image-service-settings')!;
        expect(service.hidden).toBe(false);click(service,true);expect(onSettings).toHaveBeenCalledWith('settings-image-translation');
        click(ui.dismiss,true);expect(onDismiss).toHaveBeenCalledOnce();expect(hostInput).not.toHaveBeenCalled();
        ui.update('idle','翻译图片',{quiet:true});expect(ui.feedback.hidden).toBe(true);
        const orphan=document.createElement('div');orphan.append(ui.feedback);document.body.append(orphan);ui.dispose();
        orphan.append(ui.feedback);details.querySelector('summary')!.dispatchEvent(new window.Event('keydown',{bubbles:true}));
        expect(hostInput).toHaveBeenCalledOnce();
    });

    it.each([true,false])('展开长错误详情时恢复动作先进入键盘顺序，详情与本地化更新不挤走恢复入口：quiet=%s', quiet => {
        const {document}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
        const action=vi.fn(),ui=createImageControls({onAction:action,onPrepare(){}});
        const longDetail=Array.from({length:80},(_,index)=>`Failure ${index}: the source request could not be completed.`).join('\n');
        ui.update('error','翻译服务暂时不可用',{quiet,serviceSettings:true,errorDetails:longDetail});
        const details=ui.feedback.querySelector<HTMLDetailsElement>('.fr-image-error-details')!,row=ui.feedback.querySelector('.fr-image-actions')!;
        const recoveryBeforeDetails=()=>expect(Array.from(ui.feedback.children).indexOf(row))
            .toBeLessThan(Array.from(ui.feedback.children).indexOf(details));
        recoveryBeforeDetails();details.open=true;ui.refreshLanguage();
        expect(details.open).toBe(true);expect(details.querySelector('p')!.textContent).toBe(longDetail);
        expect(ui.button.parentElement).toBe(row);expect(ui.dismiss.parentElement).toBe(ui.feedback);expect(row.parentElement).toBe(ui.feedback);
        recoveryBeforeDetails();
        ui.update('loading','翻译中…',{quiet});expect(details.hidden).toBe(true);expect(details.open).toBe(false);
        expect(row.parentElement).toBe(quiet ? ui.element : ui.feedback);
        ui.update('error','仍未完成',{quiet,errorDetails:'new exact error'});recoveryBeforeDetails();
        expect(details.querySelector('p')!.textContent).toBe('new exact error');ui.dispose();
    });

    it('紧凑漫画错误保留完整可访问正文和悬浮全文，切换语言后同步且重新处理时撤下全文提示', () => {
        const {document}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
        let language:UiLanguage='zh-CN';
        const ui=createImageControls({onAction(){},onPrepare(){},translate:source=>translateLegacyText(source,language)});
        const message=imageLocalFailureMessage('failed');ui.update('error',message,{quiet:true,modelSettings:true,serviceSettings:true,errorDetails:'原始错误详情'});
        const text=ui.status.querySelector<HTMLSpanElement>('span:last-child')!;
        expect(text.textContent).toBe(message);expect(text.title).toBe(message);
        language='en-US';ui.refreshLanguage();expect(text.textContent).toBe(translateLegacyText(message,language));expect(text.title).toBe(text.textContent);
        expect(ui.feedback.querySelector('.fr-image-error-details')!.textContent).toContain('原始错误详情');
        ui.update('loading','正在识别图片文字…',{quiet:true});expect(text.title).toBe('');ui.dispose();
    });

    it('有限并发乱序完成后仍按原顺序返回，重复文字只请求一次',async()=>{
        const waits=new Map<string,ReturnType<typeof deferred<string>>>();
        const translateTexts=vi.fn((r:{origin:string|string[]})=>{const d=deferred<string>(); waits.set(r.origin as string,d);return d.promise;});
        const {handler}=setup({translateTexts});
        const pending=handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts:['a','b','a','c','d']});
        await vi.waitFor(()=>expect(waits.size).toBe(3));
        waits.get('c')!.resolve('丙');
        await vi.waitFor(()=>expect(waits.size).toBe(4));
        waits.get('d')!.resolve('丁'); waits.get('b')!.resolve('乙');waits.get('a')!.resolve('甲');
        await expect(pending).resolves.toEqual({success:true,translations:['甲','乙','甲','丙','丁']});
        expect(translateTexts).toHaveBeenCalledTimes(4);
    });
    it('图片批译只发送可翻译文字，符号、数字、网址和模型名按原行保留', async () => {
        const translateTexts = vi.fn(async (request: {origin: string[]}) => request.origin.map(text => `译:${text}`));
        const {handler} = setup({supportsBatchTranslation: () => true, translateTexts});
        const texts = ['—', '1', 'docs.sglang.io/cookbook', 'Decisions API', 'SGLang 0.5.21', 'Decisions API', 'Read docs.sglang.io/cookbook'];
        await expect(handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts}))
            .resolves.toEqual({success: true, translations: ['—', '1', 'docs.sglang.io/cookbook', '译:Decisions API', 'SGLang 0.5.21', '译:Decisions API', '译:Read docs.sglang.io/cookbook']});
        expect(translateTexts).toHaveBeenCalledOnce();
        expect(translateTexts.mock.calls[0][0].origin).toEqual(['Decisions API', 'Decisions API', 'Read docs.sglang.io/cookbook']);
    });
    it('只有不可翻译标识时无需请求供应商，重试也保留全部原文', async () => {
        const {handler, dependencies} = setup();
        const message = {type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['©', '22%', 'docs.sglang.io/cookbook'], requestId: 'identifiers'};
        for (let attempt = 0; attempt < 2; attempt++) {
            await expect(handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle(message))
                .resolves.toEqual({success: true, translations: message.texts});
        }
        expect(dependencies.translateTexts).not.toHaveBeenCalled();
    });
    it.each([false,true])('编号全大写多词说明交给现有服务判断，保留原文顺序与明确技术标识，batch=%s',async batch=>{
        const requested:string[]=[];
        const translateTexts=vi.fn(async(request:{origin:string|string[]})=>{
            const convert=(text:string)=>{requested.push(text);return text==='FIELD SKETCH 09'?'现场速写 09':text==='CHECK POINT 12'?'检查点 12':text;};
            return Array.isArray(request.origin)?request.origin.map(convert):convert(request.origin);
        });
        const {handler}=setup({supportsBatchTranslation:()=>batch,translateTexts,getGlossaryConfig:()=>({glossaryEnabled:false,glossaryLibraries:[],from:'auto',to:'zh-CN'})});
        const texts=['FIELD SKETCH 09','GPT-6','CHECK POINT 12','OpenAI GPT-6','FIELD SKETCH 09','NVIDIA RTX 5090','22%','https://example.com','INTEL CORE 9'];
        const response=await handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts});
        expect(response).toEqual({success:true,translations:['现场速写 09','GPT-6','检查点 12','OpenAI GPT-6','现场速写 09','NVIDIA RTX 5090','22%','https://example.com','INTEL CORE 9'],targetLanguage:'zh-CN'});
        expect(requested).toEqual(batch?['FIELD SKETCH 09','CHECK POINT 12','FIELD SKETCH 09','INTEL CORE 9']:['FIELD SKETCH 09','CHECK POINT 12','INTEL CORE 9']);
        // 普通词加整数也可能是名称；供应商原样返回时仍保留原文，不能声称语法能辨认所有品牌。
        expect(texts[0]).toBe('FIELD SKETCH 09');
    });
    it('逐条服务也跳过标识，保留单字、多语正文和重复行的对应位置', async () => {
        const {handler, dependencies} = setup();
        const texts = ['©', 'Read docs.sglang.io/cookbook', '1', 'a', '字', 'あ', 'Read docs.sglang.io/cookbook'];
        await expect(handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts}))
            .resolves.toEqual({success: true, translations: ['©', '译:Read docs.sglang.io/cookbook', '1', '译:a', '译:字', '译:あ', '译:Read docs.sglang.io/cookbook']});
        expect(dependencies.translateTexts).toHaveBeenCalledTimes(4);
    });
    it('明确的固定译名优先于技术标识跳过，其他标识仍保持原文', async () => {
        const {handler, dependencies} = setup({getGlossaryConfig: () => ({glossaryEnabled: true, from: 'en', to: 'zh-Hans',
            glossaryLibraries: [{id: 'identifiers', name: '技术标识', enabled: true, sourceLanguage: '', targetLanguage: '', domains: [],
                entries: [{id: 'url', source: 'docs.sglang.io/cookbook', target: '文档地址', caseSensitive: false}]}],
        })});
        const texts = ['docs.sglang.io/cookbook', '22%'];
        await expect(handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts}))
            .resolves.toEqual({success: true, translations: ['译:docs.sglang.io/cookbook', '22%'], targetLanguage:'zh-Hans'});
        expect(dependencies.translateTexts).toHaveBeenCalledOnce();
    });
    it('技术标识的固定译名仍受可信页面和源语言范围限制', async () => {
        const {handler, dependencies} = setup({getGlossaryConfig: () => ({glossaryEnabled: true, from: 'ja', to: 'zh-Hans',
            glossaryLibraries: [{id: 'site', name: '文档站', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-Hans', domains: ['docs.example.com'],
                entries: [{id: 'url', source: 'docs.sglang.io/cookbook', target: '文档地址', caseSensitive: false}]}],
        })});
        const message = {type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['docs.sglang.io/cookbook'], sourceLanguage: 'en', glossaryRevision: 'revision'};
        await expect(handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle(message))
            .resolves.toEqual({success: true, translations: message.texts, targetLanguage:'zh-Hans'});
        expect(dependencies.translateTexts).not.toHaveBeenCalled();
        const trusted = attachTranslationGlossaryContext(message, {pageUrl: 'https://docs.example.com/article', context: 'page'});
        await expect(handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle(trusted))
            .resolves.toEqual({success: true, translations: ['译:docs.sglang.io/cookbook'], targetLanguage:'zh-Hans'});
        expect(dependencies.translateTexts).toHaveBeenCalledOnce();
    });
    it('图片读取服务配置时取消同一任务，批量和逐条模式都不得启动翻译', async () => {
        for (const batch of [true, false]) {
            let cancel!: () => void;
            const {handler, dependencies} = setup({supportsBatchTranslation: () => batch, getTranslationService: () => {cancel(); return 'google';}});
            cancel = () => {void handler(IMAGE_CANCEL_MESSAGE_TYPE).handle({type: IMAGE_CANCEL_MESSAGE_TYPE, requestId: 'config-cancel'});};
            await expect(handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['Hello'], requestId: 'config-cancel'}))
                .rejects.toMatchObject({name: 'AbortError'});
            expect(dependencies.translateTexts).not.toHaveBeenCalled();
        }
    });
    it('失败会取消同批在途请求且不启动余下段落；空白结果也视为失败',async()=>{
        const requests:any[]=[]; const first=deferred<string>();
        const {handler}=setup({translateTexts:vi.fn((r:any)=>{requests.push(r);return first.promise;})});
        const pending=handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts:['a','b','c','d']});
        await vi.waitFor(()=>expect(requests).toHaveLength(3));
        const failed=expect(pending).rejects.toThrow('空白译文'); first.resolve(' ');await failed;
        expect(requests).toHaveLength(3); expect(requests.every(r=>getTranslationRequestControl(r)?.signal?.aborted)).toBe(true);
        const batch=setup({supportsBatchTranslation:()=>true,translateTexts:vi.fn(async()=>[' '])});
        await expect(batch.handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts:['a']})).rejects.toThrow('非空字符串数组');
    });
    it('batch 去重仍恢复原行映射，并检查取消后返回',async()=>{
        const wait=deferred<string[]>(); const translateTexts=vi.fn(()=>wait.promise);
        const {handler}=setup({getTranslationService:()=> 'microsoft',supportsBatchTranslation:()=>true,translateTexts});
        const pending=handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts:['a','a'],requestId:'batch'});
        await vi.waitFor(()=>expect(translateTexts).toHaveBeenCalledOnce());
        expect((translateTexts.mock.calls[0] as any)[0].origin).toEqual(['a']);
        const failed=expect(pending).rejects.toThrow('取消');
        await handler(IMAGE_CANCEL_MESSAGE_TYPE).handle({type:IMAGE_CANCEL_MESSAGE_TYPE,requestId:'batch'});
        wait.resolve(['甲']);await failed;
    });
    it('真实进度只允许 Offscreen 发送且只转交仍在处理的请求所属页',async()=>{
        const wait=deferred<any>(); const sendProgress=vi.fn(async()=>{});
        const {handler}=setup({translateImage:()=>wait.promise,sendProgress,isOffscreenSender:(c:any)=>c.sender?.url==='offscreen'});
        const owner={sender:{tab:{id:3},frameId:4}};
        const pending=handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle({type:IMAGE_TRANSLATE_MESSAGE_TYPE,image:'data:image/png,x',sourceLanguage:'en',requestId:'task'},owner);
        await new Promise(r=>setTimeout(r,0));
        const notify=handler(IMAGE_PROGRESS_MESSAGE_TYPE);
        const message={type:IMAGE_PROGRESS_MESSAGE_TYPE,requestId:'task',stage:'recognizing',progress:37} as const;
        await expect(notify.handle(message)).resolves.toEqual({success:false});
        await expect(notify.handle({...message,stage:'fake'},{sender:{url:'offscreen'}})).resolves.toEqual({success:false});
        await notify.handle(message,{sender:{url:'offscreen'}});
        expect(sendProgress).toHaveBeenCalledWith(owner,message);
        wait.resolve({image:'data:image/png,x',lines:[]});await pending;
        await notify.handle(message,{sender:{url:'offscreen'}});expect(sendProgress).toHaveBeenCalledOnce();
        const optional=setup(); await expect(optional.handler(IMAGE_PROGRESS_MESSAGE_TYPE).handle(message)).resolves.toEqual({success:false});
        expect(['preparing','recognizing','translating','cleaning','rendering'].every(isImageTranslationStage)).toBe(true);
        expect(isImageTranslationStage(null)).toBe(false);
    });
    it('客户端按请求过滤进度并在成功/取消后移除监听，准备使用当前源语言',async()=>{
        const wait=deferred<any>(); const listeners=new Set<(v:unknown)=>void>();
        const sendMessage=vi.fn(()=>wait.promise); const addListener=vi.fn((l:any)=>listeners.add(l)); const removeListener=vi.fn((l:any)=>listeners.delete(l));
        vi.stubGlobal('browser',{runtime:{sendMessage,onMessage:{addListener,removeListener}}});
        const onProgress=vi.fn();const pending=sendCancellableImageOperation({}, {requestId:'request',onProgress},'timeout');
        const callback=[...listeners][0];
        for (const v of [null,1,{}, {type:IMAGE_PROGRESS_MESSAGE_TYPE,requestId:'other',stage:'rendering'}, {type:IMAGE_PROGRESS_MESSAGE_TYPE,requestId:'request',stage:'bad'}]) callback(v);
        callback({type:IMAGE_PROGRESS_MESSAGE_TYPE,requestId:'request',stage:'rendering'});expect(onProgress).toHaveBeenCalledWith('rendering', undefined);
        callback({type:IMAGE_PROGRESS_MESSAGE_TYPE,requestId:'request',stage:'recognizing',progress:37});expect(onProgress).toHaveBeenLastCalledWith('recognizing',37);
        wait.resolve({success:true});await pending; expect(listeners.size).toBe(0); callback(null);
        await prepareImageOcrLanguages('ja');expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({languages:['jpn','eng']}));
        sendMessage.mockResolvedValueOnce({success:false,error:'network'});await expect(prepareImageOcrLanguages('en')).rejects.toThrow('network');
        sendMessage.mockResolvedValueOnce(undefined);await expect(prepareImageOcrLanguages('en')).rejects.toThrow('语言包准备失败');
    });
    it('准备语言包时只统计缺失的语言包，把依次下载合并成不倒退的百分比，结束或失败后取消订阅',async()=>{
        const wait=deferred<any>(); const storageListeners=new Set<(changes:Record<string,{newValue?:unknown}>,area:string)=>void>();
        const sendMessage=vi.fn((message:{type:string})=>message.type==='fluentReadImageOcrStatus'?Promise.resolve({success:true,languages:['chi_tra','unknown']}):wait.promise);
        vi.stubGlobal('browser',{runtime:{sendMessage,onMessage:{addListener:vi.fn(),removeListener:vi.fn()}},
            storage:{onChanged:{addListener:(l:any)=>storageListeners.add(l),removeListener:(l:any)=>storageListeners.delete(l)}}});
        const emit=(changes:Record<string,{newValue?:unknown}>)=>{for(const listener of storageListeners)listener(changes,'local');};
        const key=(language:string)=>`fluentReadDownloadProgress:ocr-language:${language}`;
        const onProgress=vi.fn();const pending=prepareImageOcrLanguages('auto',undefined,onProgress);
        await vi.waitFor(()=>expect(storageListeners.size).toBe(1));
        // 自动检测需要简繁英日四个包；繁体已下载，其余三个各占三分之一。
        emit({[key('chi_tra')]:{newValue:{loaded:1,total:2}}});expect(onProgress).not.toHaveBeenCalled();
        emit({[key('chi_sim')]:{newValue:{loaded:1,total:2}}});expect(onProgress).toHaveBeenLastCalledWith(16);
        emit({[key('chi_sim')]:{}});expect(onProgress).toHaveBeenLastCalledWith(33);
        emit({[key('eng')]:{newValue:{loaded:0,total:6}}});expect(onProgress).toHaveBeenLastCalledWith(33);
        emit({[key('eng')]:{newValue:{loaded:6,total:6}},[key('jpn')]:{newValue:{loaded:2,total:4}}});expect(onProgress).toHaveBeenLastCalledWith(83);
        expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({type:'fluentReadImageOcrDownload',languages:['chi_sim','chi_tra','eng','jpn']}));
        wait.resolve({success:true});await pending;expect(storageListeners.size).toBe(0);
        // 状态读取失败时按全部所需语言包统计，下载失败后同样取消订阅。
        const second=deferred<any>();
        sendMessage.mockRejectedValueOnce(new Error('status unavailable')).mockReturnValueOnce(second.promise);
        const failed=prepareImageOcrLanguages('en',undefined,onProgress);
        const rejection=expect(failed).rejects.toThrow('network');
        await vi.waitFor(()=>expect(storageListeners.size).toBe(1));
        emit({[key('eng')]:{newValue:{loaded:1,total:4}}});expect(onProgress).toHaveBeenLastCalledWith(25);
        second.resolve({success:false,error:'network'});await rejection;expect(storageListeners.size).toBe(0);
        // 状态读取同步抛错（例如扩展上下文失效）也不阻断下载请求。
        sendMessage.mockImplementationOnce(()=>{throw new Error('Extension context invalidated.');}).mockResolvedValueOnce({success:true});
        await expect(prepareImageOcrLanguages('en',undefined,onProgress)).resolves.toBeUndefined();expect(storageListeners.size).toBe(0);
    });
    it('操作条有可见阶段、取消、准备和完整文字，拒绝宿主页合成点击',()=>{
        const {document,window}=parseHTML('<html></html>');vi.stubGlobal('document',document);
        const onAction=vi.fn(),onPrepare=vi.fn(),onDismiss=vi.fn(),onInspect=vi.fn();const ui=createImageControls({onAction,onPrepare,onDismiss,onInspect});document.body.append(ui.feedback, ui.element);
        const click=(target:Element,trusted:boolean)=>{const e=new window.Event('click',{bubbles:true});Object.defineProperty(e,'isTrusted',{value:trusted});target.dispatchEvent(e);};
        ui.update('loading','正在识别文字');expect(ui.button.textContent).toBe('取消');expect(ui.status.hidden).toBe(false);
        expect(ui.element.className).toBe('fr-image-controls');
        expect(ui.feedback.hidden).toBe(false);
        expect(ui.spinner.getAttribute('aria-hidden')).toBe('true');
        ui.update('loading','正在识别文字',{animations:false});expect(ui.spinner.dataset.animated).toBe('true');
        click(ui.button,false);expect(onAction).not.toHaveBeenCalled();click(ui.button,true);expect(onAction).toHaveBeenCalledOnce();
        ui.update('error','首次使用需准备识别语言包，下载后自动继续',{prepare:true});const buttons=ui.feedback.querySelectorAll('button');expect(buttons).toHaveLength(6);const prepare=ui.feedback.querySelector<HTMLButtonElement>('.fr-image-prepare')!;expect(prepare.hidden).toBe(false);expect(prepare.textContent).toBe('下载语言包并翻译');expect(ui.button.textContent).toBe('关闭');expect(ui.element.dataset.preparation).toBe('true');expect(ui.feedback.querySelector('.fr-image-actions')).not.toBeNull();click(prepare,true);expect(onPrepare).toHaveBeenCalledOnce();click(ui.button,true);expect(onDismiss).toHaveBeenCalledOnce();
        expect(ui.feedback.hidden).toBe(false);
        ui.update('error','图片翻译失败：网络错误');expect(ui.dismiss.hidden).toBe(false);click(ui.dismiss,true);expect(onDismiss).toHaveBeenCalledTimes(2);
        ui.setLines([{text:'完整译文 <script>不执行</script>'}]);ui.update('translated','已翻译');expect(ui.status.hidden).toBe(true);const inspect=ui.element.querySelector<HTMLButtonElement>('[aria-label="查看完整译文"]')!;click(inspect,true);expect(inspect.getAttribute('aria-expanded')).toBe('true');expect(ui.element.querySelector('script')).toBeNull();expect(onInspect).toHaveBeenCalledOnce();
        expect(ui.feedback.hidden).toBe(true);
        ui.element.dispatchEvent(new window.Event('wheel',{bubbles:true}));ui.update('idle','翻译图片');ui.setLines([]);ui.dispose();click(ui.button,true);expect(onAction).toHaveBeenCalledOnce();expect(ui.element.isConnected).toBe(false);
        const optional=createImageControls({onAction,onPrepare});optional.setLines([{text:'x'}]);optional.update('translated','完成');click(optional.element.querySelectorAll('button')[2],true);optional.dispose();
        const noDismiss = createImageControls({onAction, onPrepare});
        document.body.append(noDismiss.feedback, noDismiss.element);
        noDismiss.update('error', '首次使用需准备识别语言包，下载后自动继续', {prepare: true});
        expect(() => click(noDismiss.button, true)).not.toThrow();
        noDismiss.update('error', '图片翻译失败：网络错误');
        expect(() => click(noDismiss.dismiss, true)).not.toThrow();
        noDismiss.dispose();
    });

    it('连续识别进度只更新状态文字，保留取消按钮节点、父级和焦点', () => {
        const {document, window} = parseHTML('<html><body></body></html>');
        vi.stubGlobal('document', document);
        const ui = createImageControls({onAction() {}, onPrepare() {}});
        document.body.append(ui.feedback, ui.element);
        ui.update('loading', '正在识别图片文字…', {progress: 10});
        const row = ui.button.parentElement!;
        const append = vi.spyOn(ui.feedback, 'append');
        const insertBefore = vi.spyOn(row, 'insertBefore');
        let focusEvents = 0;
        let blurEvents = 0;
        ui.button.addEventListener('focus', () => { focusEvents += 1; });
        ui.button.addEventListener('blur', () => { blurEvents += 1; });
        ui.button.dispatchEvent(new window.Event('focus'));
        const focusEventsBeforeProgress = focusEvents;
        const blurEventsBeforeProgress = blurEvents;

        ui.update('loading', '翻译中…', {progress: 40, showPercent: false});
        ui.update('loading', '翻译中…', {progress: 70, showPercent: false});

        expect(row.parentElement).toBe(ui.feedback);
        expect(ui.button.parentElement).toBe(row);
        expect(ui.feedback.contains(ui.button)).toBe(true);
        expect(focusEvents).toBe(focusEventsBeforeProgress);
        expect(blurEvents).toBe(blurEventsBeforeProgress);
        expect(append).not.toHaveBeenCalled();
        expect(insertBefore).not.toHaveBeenCalled();
        ui.dispose();
    });

    it('进度回调异常不影响后续进度或业务成功', async () => {
        const result = deferred<unknown>();
        const {listeners} = mockProgressClient(vi.fn(() => result.promise));
        const onProgress = vi.fn().mockImplementationOnce(() => {throw new Error('detached UI');});
        const pending = sendCancellableImageOperation({}, {requestId: 'callback', onProgress}, 'timeout');
        const notify = [...listeners][0];
        expect(() => notify({type: IMAGE_PROGRESS_MESSAGE_TYPE, requestId: 'callback', stage: 'recognizing'})).not.toThrow();
        notify({type: IMAGE_PROGRESS_MESSAGE_TYPE, requestId: 'callback', stage: 'translating'});
        result.resolve({success: true});
        await expect(pending).resolves.toEqual({success: true});
        expect(onProgress).toHaveBeenCalledTimes(2);
        expect(listeners.size).toBe(0);
    });

    it('后台收到文字任务后立即取消，调度微任务不得再启动供应商请求', async () => {
        const translateTexts = vi.fn(async () => '不应调用');
        const {handler} = setup({translateTexts});
        const pending = handler(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE).handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['first', 'second'], requestId: 'before-dispatch',
        });
        const rejected = expect(pending).rejects.toMatchObject({name: 'AbortError'});
        await handler(IMAGE_CANCEL_MESSAGE_TYPE).handle({type: IMAGE_CANCEL_MESSAGE_TYPE, requestId: 'before-dispatch'});
        await rejected;
        await Promise.resolve();
        expect(translateTexts).not.toHaveBeenCalled();
    });

    it('同步消息发送异常立即清理进度、取消监听和超时计时器', async () => {
        vi.useFakeTimers();
        const {listeners} = mockProgressClient(vi.fn(() => {throw new Error('Extension context invalidated');}));
        const controller = new AbortController();
        const removeAbort = vi.spyOn(controller.signal, 'removeEventListener');
        await expect(sendCancellableImageOperation({}, {
            requestId: 'send-failed', signal: controller.signal, onProgress: vi.fn(),
        }, 'timeout')).rejects.toThrow('Extension context invalidated');
        expect(listeners.size).toBe(0);
        expect(removeAbort).toHaveBeenCalledWith('abort', expect.any(Function));
        expect(vi.getTimerCount()).toBe(0);
    });

    it('上下文失效使取消通知同步失败时，本地取消仍立即结束', async () => {
        vi.useFakeTimers();
        let abortListener!: () => void;
        const signal = {
            aborted: false,
            addEventListener: (_type: string, listener: () => void) => {abortListener = listener;},
            removeEventListener: vi.fn(),
        } as unknown as AbortSignal;
        const sendMessage = vi.fn()
            .mockImplementationOnce(() => new Promise(() => undefined))
            .mockImplementationOnce(() => {throw new Error('Extension context invalidated');});
        const {listeners} = mockProgressClient(sendMessage);
        const pending = sendCancellableImageOperation({}, {requestId: 'abort', signal, onProgress: vi.fn()}, 'timeout');
        const rejected = expect(pending).rejects.toMatchObject({name: 'AbortError'});
        expect(() => abortListener()).not.toThrow();
        await rejected;
        expect(sendMessage).toHaveBeenLastCalledWith({type: 'fluentReadImageCancel', requestId: 'abort'});
        expect(listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('超时或后台异步失败都会清理进度，迟到的识别进度不再更新界面', async () => {
        vi.useFakeTimers();
        const result = deferred<unknown>();
        const sendMessage = vi.fn().mockReturnValueOnce(result.promise).mockRejectedValueOnce(new Error('cancel unavailable'));
        const {listeners} = mockProgressClient(sendMessage);
        const onProgress = vi.fn();
        const timedOut = sendCancellableImageOperation({}, {requestId: 'timeout', onProgress, timeoutMs: 20}, '图片翻译超时');
        const notify = [...listeners][0];
        const rejected = expect(timedOut).rejects.toMatchObject({name: 'TimeoutError', message: '图片翻译超时'});
        await vi.advanceTimersByTimeAsync(20);
        await rejected;
        notify({type: IMAGE_PROGRESS_MESSAGE_TYPE, requestId: 'timeout', stage: 'rendering'});
        expect(onProgress).not.toHaveBeenCalled();
        expect(listeners.size).toBe(0);
        result.resolve({success: true});
        await Promise.resolve();
        sendMessage.mockRejectedValueOnce(new Error('background failed'));
        await expect(sendCancellableImageOperation({}, {onProgress}, 'timeout')).rejects.toThrow('background failed');
        expect(listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('取消图片时立即删除进度路由，同标识重试不被旧请求迟到结束清除', async () => {
        const oldResult = deferred<unknown>();
        const newResult = deferred<unknown>();
        const translateImage = vi.fn().mockReturnValueOnce(oldResult.promise).mockReturnValueOnce(newResult.promise);
        const sendProgress = vi.fn(async () => undefined);
        const {handler} = setup({translateImage, sendProgress, isOffscreenSender: () => true});
        const message = {type: IMAGE_TRANSLATE_MESSAGE_TYPE, image: 'data:image/png,x', sourceLanguage: 'en', requestId: 'retry'} as const;
        const oldOwner = {sender: {tab: {id: 1}}};
        const newOwner = {sender: {tab: {id: 2}}};
        const oldRequest = handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle(message, oldOwner);
        await vi.waitFor(() => expect(translateImage).toHaveBeenCalledOnce());
        const oldRejected = expect(oldRequest).rejects.toMatchObject({name: 'AbortError'});
        await handler(IMAGE_CANCEL_MESSAGE_TYPE).handle({type: IMAGE_CANCEL_MESSAGE_TYPE, requestId: 'retry'});
        await oldRejected;
        const progress = {type: IMAGE_PROGRESS_MESSAGE_TYPE, requestId: 'retry', stage: 'rendering'} as const;
        await handler(IMAGE_PROGRESS_MESSAGE_TYPE).handle(progress);
        expect(sendProgress).not.toHaveBeenCalled();
        const retry = handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle(message, newOwner);
        await vi.waitFor(() => expect(translateImage).toHaveBeenCalledTimes(2));
        oldResult.resolve({image: 'old', lines: []});
        await new Promise(resolve => setTimeout(resolve, 0));
        await handler(IMAGE_PROGRESS_MESSAGE_TYPE).handle(progress);
        expect(sendProgress).toHaveBeenCalledWith(newOwner, progress);
        newResult.resolve({image: 'new', lines: []});
        await expect(retry).resolves.toEqual({success: true, image: 'new', lines: []});
        await handler(IMAGE_PROGRESS_MESSAGE_TYPE).handle(progress);
        expect(sendProgress).toHaveBeenCalledOnce();
    });

    it('翻译失败清理路由，缺省进度发送器不影响图片操作', async () => {
        const failedResult = deferred<unknown>();
        const translateImage = vi.fn(() => failedResult.promise);
        const sendProgress = vi.fn(async () => undefined);
        const {handler} = setup({translateImage, sendProgress, isOffscreenSender: () => true});
        const message = {type: IMAGE_TRANSLATE_MESSAGE_TYPE, image: 'data:image/png,x', sourceLanguage: 'en', requestId: 'failed'} as const;
        const pending = handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle(message);
        await vi.waitFor(() => expect(translateImage).toHaveBeenCalledOnce());
        const rejected = expect(pending).rejects.toThrow('render failed');
        failedResult.reject(new Error('render failed'));
        await rejected;
        await handler(IMAGE_PROGRESS_MESSAGE_TYPE).handle({type: IMAGE_PROGRESS_MESSAGE_TYPE, requestId: 'failed', stage: 'rendering'});
        expect(sendProgress).not.toHaveBeenCalled();

        const waiting = deferred<unknown>();
        const optional = setup({translateImage: () => waiting.promise, isOffscreenSender: () => true});
        const operation = optional.handler(IMAGE_TRANSLATE_MESSAGE_TYPE).handle(message);
        await new Promise(resolve => setTimeout(resolve, 0));
        await expect(optional.handler(IMAGE_PROGRESS_MESSAGE_TYPE).handle({type: IMAGE_PROGRESS_MESSAGE_TYPE, requestId: 'failed', stage: 'rendering'})).resolves.toEqual({success: true});
        waiting.resolve({image: 'result', lines: []});
        await operation;
    });

    it('操作条只隔离所属输入，详情重复开合并在原图和空译文时正确隐藏', () => {
        const {document, window} = parseHTML('<html><body></body></html>');
        vi.stubGlobal('document', document);
        const clicks: Array<(event: MouseEvent) => void> = [];
        const originalCreate = document.createElement.bind(document);
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const element = originalCreate(tag);
            const add = element.addEventListener.bind(element);
            element.addEventListener = ((event: string, listener: EventListener) => {
                if (event === 'click') clicks.push(listener as (event: MouseEvent) => void);
                add(event, listener);
            }) as typeof element.addEventListener;
            return element;
        });
        const onAction = vi.fn();
        const ui = createImageControls({onAction, onPrepare: vi.fn()});
        document.body.append(ui.feedback, ui.element);
        const inspect = ui.element.querySelectorAll<HTMLButtonElement>('.fr-image-actions button')[2];
        ui.update('translated', '完成');
        expect(inspect.hidden).toBe(true);
        ui.setLines([{text: '完整译文'}]);
        expect(inspect.hidden).toBe(false);
        const click = {isTrusted: true, stopPropagation: vi.fn(), target: inspect} as unknown as MouseEvent;
        const event = new window.Event('click', {bubbles: true});
        Object.defineProperty(event, 'isTrusted', {value: true});
        inspect.dispatchEvent(event);
        expect(inspect.getAttribute('aria-expanded')).toBe('true');
        inspect.dispatchEvent(event);
        expect(inspect.getAttribute('aria-expanded')).toBe('false');
        ui.setLines([]);
        expect(inspect.hidden).toBe(true);
        const hostInput = vi.fn();
        for (const type of ['pointerdown', 'keydown', 'keyup', 'wheel']) {
            document.body.addEventListener(type, hostInput);
            ui.element.dispatchEvent(new window.Event(type, {bubbles: true}));
            expect(hostInput).not.toHaveBeenCalled();
            document.body.dispatchEvent(new window.Event(type, {bubbles: true}));
            expect(hostInput).toHaveBeenCalledOnce();
            hostInput.mockClear();
        }
        ui.dispose();
        clicks[0]({...click, target: ui.button});
        expect(onAction).not.toHaveBeenCalled();
    });
});


describe('图片进度平台传输', () => {
    it('限定隔离文档来源并向原frame投递，页面关闭的失败安全结束', async () => {
        const sendMessage = vi.fn(async () => undefined);
        vi.stubGlobal('browser', {runtime: {getURL: () => 'chrome-extension://id/offscreen.html'}, tabs: {sendMessage}});
        expect(imageTranslationProgressTransport.isOffscreenSender({})).toBe(false);
        expect(imageTranslationProgressTransport.isOffscreenSender({sender: {url: 'https://example.com'}})).toBe(false);
        expect(imageTranslationProgressTransport.isOffscreenSender({sender: {url: 'chrome-extension://id/offscreen.html'}})).toBe(true);
        const message = {type: IMAGE_PROGRESS_MESSAGE_TYPE, requestId: 'id', stage: 'rendering'} as const;
        await imageTranslationProgressTransport.sendProgress({}, message);
        await imageTranslationProgressTransport.sendProgress({sender: {}}, message);
        expect(sendMessage).not.toHaveBeenCalled();
        await imageTranslationProgressTransport.sendProgress({sender: {tab: {id: 0}}}, message);
        expect(sendMessage).toHaveBeenLastCalledWith(0, message, {frameId: 0});
        sendMessage.mockRejectedValueOnce(new Error('tab closed'));
        await imageTranslationProgressTransport.sendProgress({sender: {tab: {id: 2}, frameId: 3}}, message);
        expect(sendMessage).toHaveBeenLastCalledWith(2, message, {frameId: 3});
    });
});


describe('图片控件界面语言', () => {
    it.each(['zh-CN', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'] as const)('品牌通过现有旧文案端口按 %s 本地化', language => {
        const {document} = parseHTML('<html><body></body></html>');
        vi.stubGlobal('document', document);
        const ui = createImageControls({onAction() {}, onPrepare() {}, translate: source => translateLegacyText(source, language)});
        try {
            const brand = translate('common.brand', language);
            expect(translateLegacyText('流畅阅读', language)).toBe(brand);
            expect(ui.feedback.querySelector('.fr-image-feedback-title')).toBeNull();
            expect(ui.button.title).toBe(`${brand} · ${translateLegacyText('翻译图片', language)}`);
            expect(ui.button.getAttribute('aria-label')).toBe(ui.button.title);
            ui.update('loading', '正在识别图片文字…', {progress: 42});
            expect(ui.status.textContent).toContain('42%');
            expect(ui.button.title).toBe(`${brand} · ${translateLegacyText('取消图片翻译', language)}`);
        } finally {ui.dispose();}
    });
    it('语言刷新只修改控件与状态，保留展开状态和原始译文', () => {
        const {document} = parseHTML('<html><body></body></html>');
        vi.stubGlobal('document', document);
        let language: UiLanguage = 'en-US';
        const controls = createImageControls({onAction() {}, onPrepare() {}, translate: source => translateLegacyText(source, language)});
        controls.update('error', '没有识别到圈选区域文字', {prepare: true});
        expect(controls.status.textContent).toBe('No text was recognized in the selected region.');
        expect(controls.feedback.querySelector('.fr-image-prepare')!.textContent).toBe('Download language pack and translate');
        controls.setLines([{text: '原文'}]);
        controls.update('translated', '翻译完成');
        const details = controls.element.querySelector('pre')!;
        details.hidden = false;
        language = 'ja-JP'; controls.refreshLanguage();
        expect(controls.button.textContent).toBe('元画像');
        expect(controls.button.title).toBe('FluentRead · 元画像に戻す');
        expect(details.textContent).toBe('原文');
        expect(details.hidden).toBe(false);
        language = 'zh-CN'; controls.refreshLanguage();
        expect(controls.button.textContent).toBe('原图');
        expect(controls.button.title).toBe('流畅阅读 · 恢复原图');
        expect(details.textContent).toBe('原文');
        controls.dispose();
    });
});


describe('图片结果面板所有权', () => {
    it('打开另一图片可隐藏旧面板，关闭文字面板恢复入口的展开状态', () => {
        const {document,window}=parseHTML('<html></html>');vi.stubGlobal('document',document);
        const ui=createImageControls({onAction() {},onPrepare() {}});
        document.body.append(ui.element);
        const click=(node:Element)=>{const e=new window.Event('click',{bubbles:true});Object.defineProperty(e,'isTrusted',{value:true});node.dispatchEvent(e);};
        ui.setLines([{text:'译文',sourceText:'Source'}]);ui.update('translated','完成');
        const inspect=ui.element.querySelectorAll<HTMLButtonElement>('.fr-image-actions button')[2];
        click(inspect);expect(ui.reader.hidden).toBe(false);
        ui.hideReader();expect(ui.reader.hidden).toBe(true);expect(inspect.getAttribute('aria-expanded')).toBe('false');
        click(inspect);click(ui.reader.querySelector('.fr-image-reader-close')!);
        expect(ui.reader.hidden).toBe(true);expect(inspect.getAttribute('aria-expanded')).toBe('false');
        ui.dispose();
    });
});


it('漫画未绘制提示在安静完成状态仍可见并在恢复后撤下',()=>{
    const {document}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
    const ui=createImageControls({onAction:()=>{},onPrepare:()=>{}});
    ui.update('translated','部分译文未绘制，请查看漫画文字',{quiet:true,warning:true,warningAction:true});
    expect(ui.feedback.hidden).toBe(false);expect(ui.status.hidden).toBe(true);
    const warning=ui.feedback.querySelector('.fr-image-warning-button')!;
    expect(warning.textContent).toBe('未绘制');expect(warning.getAttribute('aria-label')).toBe('部分译文未绘制，请查看漫画文字');
    ui.update('idle','翻译图片',{quiet:true});expect(ui.feedback.hidden).toBe(true);ui.dispose();
});


it('纯识别状态以短文案显示并保留完整无障碍说明',()=>{
    const {document}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
    const ui=createImageControls({onAction:()=>{},onPrepare:()=>{}});
    ui.update('translated','已识别文字，原图未改动',{quiet:true,warning:true});
    expect(ui.feedback.hidden).toBe(false);expect(ui.status.textContent).toBe('已识别');
    expect(ui.status.getAttribute('aria-label')).toBe('已识别文字，原图未改动');ui.dispose();
});


it('警示按钮只对可信点击调用阅读入口',()=>{
    const {document,window}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
    const onWarning=vi.fn(),ui=createImageControls({onAction:()=>{},onPrepare:()=>{},onWarning});
    ui.update('translated','部分译文未绘制，请查看漫画文字',{quiet:true,warning:true,warningAction:true});
    const warning=ui.feedback.querySelector('.fr-image-warning-button')!;
    for(const trusted of [false,true]){const event=new window.Event('click',{bubbles:true});Object.defineProperty(event,'isTrusted',{value:trusted});warning.dispatchEvent(event);}
    expect(onWarning).toHaveBeenCalledOnce();ui.dispose();
});

it('普通图片未绘制译文时显示可操作提示，并在文字面板标明对应段落',()=>{
    const {document,window}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
    const ui=createImageControls({onAction(){},onPrepare(){}});document.body.append(ui.element,ui.feedback);
    ui.setLines([{text:'你好',sourceText:'Hello',renderSkipped:true},{text:'KEEP',sourceText:'KEEP'}]);
    ui.update('translated','部分译文未绘制，请查看图片文字',{warning:true,warningAction:true});
    const warning=ui.feedback.querySelector<HTMLButtonElement>('.fr-image-warning-button')!;
    expect(ui.feedback.hidden).toBe(false);expect(warning?.hidden).toBe(false);
    expect(warning.getAttribute('aria-label')).toBe('部分译文未绘制，请查看图片文字');
    const click=(trusted:boolean)=>{const event=new window.Event('click',{bubbles:true});Object.defineProperty(event,'isTrusted',{value:trusted});warning.dispatchEvent(event);};
    click(false);expect(ui.reader.hidden).toBe(true);click(true);expect(ui.reader.hidden).toBe(false);
    expect(ui.reader.textContent).toContain('为保留原文，此译文未绘制到图片');expect(ui.reader.textContent).toContain('你好');
    const host=vi.fn();for(const type of ['touchstart','touchmove','touchend','touchcancel'])document.body.addEventListener(type,host);
    for(const type of ['touchstart','touchmove','touchend','touchcancel']){const event=new window.Event(type,{bubbles:true,cancelable:true});ui.reader.dispatchEvent(event);expect(event.defaultPrevented).toBe(false);}
    expect(host).not.toHaveBeenCalled();
    ui.dispose();
});

it('普通窄图提示使用短图标和完整本地化名称，键盘与触摸输入不冒泡',()=>{
    const {document,window}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
    const ui=createImageControls({onAction(){},onPrepare(){},translate:source=>translateLegacyText(source,'fr-FR')});document.body.append(ui.element,ui.feedback);
    ui.feedback.style.maxWidth='64px';ui.setLines([{text:'Bonjour',sourceText:'Hello',renderSkipped:true}]);
    ui.update('translated','部分译文未绘制，请查看图片文字',{warning:true,warningAction:true});
    const warning=ui.feedback.querySelector<HTMLButtonElement>('.fr-image-warning-button')!;
    expect(warning.textContent).toBe('!');expect(warning.getAttribute('aria-label')).toBe(translateLegacyText('部分译文未绘制，请查看图片文字','fr-FR'));
    const host=vi.fn();for(const type of ['keydown','touchstart','touchend'])document.body.addEventListener(type,host);
    for(const type of ['keydown','touchstart','touchend']){const event=new window.Event(type,{bubbles:true,cancelable:true});warning.dispatchEvent(event);expect(event.defaultPrevented).toBe(false);}
    expect(host).not.toHaveBeenCalled();const click=new window.Event('click',{bubbles:true});Object.defineProperty(click,'isTrusted',{value:true});warning.dispatchEvent(click);
    expect(ui.reader.hidden).toBe(false);expect(ui.reader.textContent).toContain(translateLegacyText('为保留原文，此译文未绘制到图片','fr-FR'));ui.dispose();
});

it('普通图片文字提示在明暗面板背景上保持可读对比度',()=>{
    const light=IMAGE_READER_CSS.match(/--fr-image-muted:#([\da-f]{6})/)?.[1],dark=IMAGE_READER_CSS.match(/\[data-theme=dark\][^{]*\{[^}]*--fr-image-muted:#([\da-f]{6})/)?.[1];
    const luminance=(hex:string)=>{const rgb=hex.match(/[\da-f]{2}/gi)!.map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return .2126*rgb[0]+.7152*rgb[1]+.0722*rgb[2];};
    const contrast=(a:string,b:string)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
    expect(light).toBeDefined();expect(dark).toBeDefined();expect(contrast(light!,'ffffff')).toBeGreaterThanOrEqual(4.5);expect(contrast(dark!,'2b2630')).toBeGreaterThanOrEqual(4.5);
});

it.each(['en-US','ja-JP','ko-KR','fr-FR','ru-RU','es-ES'] as const)('普通图片保留原文提示使用 %s 界面文案',language=>{
    for(const message of ['部分译文未绘制，请查看图片文字','为保留原文，此译文未绘制到图片','查看图片文字']) expect(translateLegacyText(message,language)).not.toBe(message);
});

describe('普通图片提示入口的焦点与恢复', () => {
    it.each(['loading','error'] as const)('已有结果在%s时保留主操作条文字入口，真实点击与Escape继续可达',phase=>{
        const {document,window}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
        const ui=createImageControls({onAction(){},onPrepare(){}});document.body.append(ui.element,ui.feedback);
        ui.setLines([{text:'完整旧译文',sourceText:'SOURCE',renderSkipped:true}]);ui.update(phase,'状态检查',{retainedReading:true});
        const inspect=document.querySelector<HTMLButtonElement>('[aria-label="查看完整译文"]')!;
        expect(inspect.hidden).toBe(false);expect(inspect.closest('.fr-image-more')).toBeNull();expect(ui.feedback.hidden).toBe(false);expect(ui.feedback.contains(inspect)).toBe(true);
        let active:Element=inspect;Object.defineProperty(document,'activeElement',{configurable:true,get:()=>active});
        vi.spyOn(ui.reader,'focus').mockImplementation(()=>{active=ui.reader;});const focus=vi.spyOn(inspect,'focus').mockImplementation(()=>{active=inspect;});
        const click=()=>{const event=new window.Event('click',{bubbles:true});Object.defineProperties(event,{isTrusted:{value:true},detail:{value:0}});inspect.dispatchEvent(event);};
        click();expect(ui.reader.hidden).toBe(false);expect(ui.reader.textContent).toContain('完整旧译文');expect(active).toBe(ui.reader);
        ui.update(phase,'仍在检查',{retainedReading:true});expect(ui.reader.hidden).toBe(false);
        ui.setLines([{text:'完整旧译文更新'}]);expect(inspect.hidden).toBe(false);
        const escape=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperties(escape,{isTrusted:{value:true},key:{value:'Escape'}});ui.reader.dispatchEvent(escape);
        expect(ui.reader.hidden).toBe(true);expect(focus).toHaveBeenCalledOnce();expect(active).toBe(inspect);
        click();expect(ui.reader.hidden).toBe(false);ui.update(phase,'没有保留结果');expect(ui.reader.hidden).toBe(true);expect(inspect.hidden).toBe(true);
        ui.setLines([]);ui.update(phase,'空结果',{retainedReading:true});expect(inspect.hidden).toBe(true);click();expect(ui.reader.hidden).toBe(true);
        ui.dispose();
    });
    it('idle不能借保留结果选项打开隐藏阅读器',()=>{
        const {document,window}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
        const ui=createImageControls({onAction(){},onPrepare(){}});document.body.append(ui.element,ui.feedback);ui.setLines([{text:'旧译文'}]);ui.update('idle','翻译图片',{retainedReading:true});
        const inspect=document.querySelector<HTMLButtonElement>('[aria-label="查看完整译文"]')!;expect(inspect.hidden).toBe(true);
        const event=new window.Event('click',{bubbles:true});Object.defineProperty(event,'isTrusted',{value:true});inspect.dispatchEvent(event);expect(ui.reader.hidden).toBe(true);ui.dispose();
    });
    function fixture() {
        const {document,window}=parseHTML('<html><body><button id="outside">外部</button></body></html>');vi.stubGlobal('document',document);
        const onAction=vi.fn(),ui=createImageControls({onAction,onPrepare(){}});document.body.append(ui.element,ui.feedback);
        ui.setLines([{sourceText:'Hello',text:'你好',renderSkipped:true}]);ui.update('translated','部分译文未绘制，请查看图片文字',{warning:true,warningAction:true});ui.setHovered(false);
        const warning=ui.feedback.querySelector<HTMLButtonElement>('.fr-image-warning-button')!,inspect=ui.element.querySelector<HTMLButtonElement>('[aria-expanded]')!,outside=document.querySelector<HTMLButtonElement>('#outside')!;
        let active:Element|null=null;Object.defineProperty(document,'activeElement',{configurable:true,get:()=>active});
        const readerFocus=vi.spyOn(ui.reader,'focus').mockImplementation(()=>{if(!ui.element.hidden)active=ui.reader;});
        const warningFocus=vi.spyOn(warning,'focus').mockImplementation(()=>{active=warning;});
        const inspectFocus=vi.spyOn(inspect,'focus').mockImplementation(()=>{active=inspect;});
        const click=(node:Element,detail=0)=>{const e=new window.Event('click',{bubbles:true,cancelable:true});Object.defineProperties(e,{isTrusted:{value:true},detail:{value:detail}});node.dispatchEvent(e);};
        const key=(node:Element,name:string)=>{const e=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperties(e,{isTrusted:{value:true},key:{value:name}});node.dispatchEvent(e);return e;};
        return {document,window,ui,warning,inspect,outside,readerFocus,warningFocus,inspectFocus,onAction,click,key,setActive:(element:Element|null)=>{active=element;},active:()=>active};
    }
    it.each([['keyboard',0],['pointer',1]] as const)('%s 从非悬停警示打开时先显示祖先，再聚焦阅读器并由 Escape 返回入口',(_kind,detail)=>{
        const f=fixture();expect(f.ui.element.hidden).toBe(true);f.setActive(f.warning);f.click(f.warning,detail);
        expect(f.ui.element.hidden).toBe(false);expect(f.active()).toBe(f.ui.reader);expect(f.readerFocus).toHaveBeenCalledOnce();
        expect(f.key(f.ui.reader,'Escape').defaultPrevented).toBe(true);expect(f.ui.reader.hidden).toBe(true);expect(f.active()).toBe(f.warning);expect(f.warningFocus).toHaveBeenCalledOnce();expect(f.inspectFocus).not.toHaveBeenCalled();f.ui.dispose();
    });
    it('打开时焦点已在外部控件，不抢走焦点；关闭时也不抢回入口',()=>{
        const f=fixture();f.setActive(f.outside);f.click(f.warning,1);expect(f.ui.reader.hidden).toBe(false);expect(f.active()).toBe(f.outside);expect(f.readerFocus).not.toHaveBeenCalled();
        f.click(f.ui.reader.querySelector('.fr-image-reader-close')!);expect(f.ui.reader.hidden).toBe(true);expect(f.active()).toBe(f.outside);expect(f.warningFocus).not.toHaveBeenCalled();expect(f.inspectFocus).not.toHaveBeenCalled();f.ui.dispose();
    });
    it('工具栏文字入口打开后关闭时归还到该入口',()=>{
        const f=fixture();f.ui.setHovered(true);f.setActive(f.inspect);f.click(f.inspect);
        expect(f.active()).toBe(f.ui.reader);f.key(f.ui.reader,'Escape');
        expect(f.active()).toBe(f.inspect);expect(f.inspectFocus).toHaveBeenCalledOnce();expect(f.warningFocus).not.toHaveBeenCalled();f.ui.dispose();
    });
    it('已脱离页面的入口触发时不移动焦点',()=>{
        const f=fixture();f.setActive(f.outside);f.warning.remove();f.click(f.warning);
        expect(f.readerFocus).not.toHaveBeenCalled();expect(f.active()).toBe(f.outside);f.ui.dispose();
    });
    it('焦点离开阅读器后关闭不抢回；入口移除后归还同一结果的可见文字按钮',()=>{
        const f=fixture();f.setActive(f.warning);f.click(f.warning);expect(f.active()).toBe(f.ui.reader);f.setActive(f.outside);
        f.click(f.ui.reader.querySelector('.fr-image-reader-close')!);expect(f.active()).toBe(f.outside);expect(f.warningFocus).not.toHaveBeenCalled();
        f.setActive(f.warning);f.click(f.warning);f.warning.remove();f.key(f.ui.reader,'Escape');expect(f.warningFocus).not.toHaveBeenCalled();expect(f.inspectFocus).toHaveBeenCalledOnce();expect(f.active()).toBe(f.inspect);expect(f.ui.element.hidden).toBe(false);f.ui.dispose();
    });
    it.each(['pointer','keyboard'] as const)('原警示隐藏后 %s 关闭，焦点退回可见文字入口且保留到离开',kind=>{
        const f=fixture();f.setActive(f.warning);f.click(f.warning,1);
        f.ui.update('translated','已识别文字，原图未改动');
        expect(f.warning.isConnected).toBe(false);
        if(kind==='pointer')f.click(f.ui.reader.querySelector('.fr-image-reader-close')!);else f.key(f.ui.reader,'Escape');
        expect(f.active()).toBe(f.inspect);expect(f.inspectFocus).toHaveBeenCalledOnce();expect(f.ui.element.hidden).toBe(false);
        const blur=new f.window.Event('focusout',{bubbles:true});Object.defineProperty(blur,'relatedTarget',{value:f.outside});f.setActive(f.outside);f.inspect.dispatchEvent(blur);
        expect(f.ui.element.hidden).toBe(true);f.ui.dispose();
    });
    it('鼠标关闭触发同步焦点事件时，回退入口的祖先始终可见',()=>{
        const f=fixture();f.setActive(f.warning);f.click(f.warning,1);f.ui.update('translated','已识别文字，原图未改动');
        vi.spyOn(f.inspect,'matches').mockReturnValue(false);
        f.inspectFocus.mockImplementation(()=>{
            const out=new f.window.Event('focusout',{bubbles:true});Object.defineProperty(out,'relatedTarget',{value:f.inspect});f.ui.reader.dispatchEvent(out);
            if(f.ui.element.hidden){f.setActive(f.document.body);return;}
            f.setActive(f.inspect);f.inspect.dispatchEvent(new f.window.Event('focusin',{bubbles:true}));
            if(f.ui.element.hidden)f.setActive(f.document.body);
        });
        f.click(f.ui.reader.querySelector('.fr-image-reader-close')!,1);
        expect(f.active()).toBe(f.inspect);expect(f.ui.element.hidden).toBe(false);expect(f.inspectFocus).toHaveBeenCalledOnce();f.ui.dispose();
    });
    it.each(['empty','removed','hidden'] as const)('不存在可用的同结果入口时不把焦点交给隐藏或断开的元素：%s',state=>{
        const f=fixture();f.setActive(f.warning);f.click(f.warning);
        if(state==='empty')f.ui.setLines([]);
        else {f.warning.remove();if(state==='removed')f.inspect.remove();else f.inspect.hidden=true;}
        f.key(f.ui.reader,'Escape');expect(f.warningFocus).not.toHaveBeenCalled();expect(f.inspectFocus).not.toHaveBeenCalled();f.ui.dispose();
    });
    it('原图动作仍按可信点击执行，阅读面板触摸事件不阻止默认且不冒泡',()=>{
        const f=fixture();f.setActive(f.warning);f.click(f.warning);const host=vi.fn();f.document.body.addEventListener('touchstart',host);
        const touch=new f.window.Event('touchstart',{bubbles:true,cancelable:true});f.ui.reader.dispatchEvent(touch);expect(touch.defaultPrevented).toBe(false);expect(host).not.toHaveBeenCalled();
        f.key(f.ui.reader,'Escape');f.click(f.ui.button);expect(f.onAction).toHaveBeenCalledOnce();f.ui.dispose();
    });
});

describe('图片文字面板 Shadow DOM 焦点边界',()=>{
    function fixture() {
        const {document,window}=parseHTML('<html><body><div id="host"></div><button id="external">外部</button></body></html>');vi.stubGlobal('document',document);
        const host=document.querySelector<HTMLElement>('#host')!,external=document.querySelector<HTMLElement>('#external')!,shadow=host.attachShadow({mode:'closed'});
        const ui=createImageControls({onAction(){},onPrepare(){}});shadow.append(ui.element,ui.feedback);ui.setLines([{sourceText:'Hello',text:'你好',renderSkipped:true}]);ui.update('translated','部分译文未绘制，请查看图片文字',{warning:true,warningAction:true});ui.setHovered(false);
        const warning=ui.feedback.querySelector<HTMLButtonElement>('.fr-image-warning-button')!;
        let docActive:Element|null=host,shadowActive:Element|null=warning;
        Object.defineProperty(document,'activeElement',{configurable:true,get:()=>docActive});Object.defineProperty(shadow,'activeElement',{configurable:true,get:()=>shadowActive});
        const readerFocus=vi.spyOn(ui.reader,'focus').mockImplementation(()=>{if(!ui.element.hidden){docActive=host;shadowActive=ui.reader;}});
        const warningFocus=vi.spyOn(warning,'focus').mockImplementation(()=>{docActive=host;shadowActive=warning;});
        const click=(node:Element)=>{const e=new window.Event('click',{bubbles:true,cancelable:true});Object.defineProperty(e,'isTrusted',{value:true});node.dispatchEvent(e);};
        const key=(node:Element)=>{const e=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperties(e,{isTrusted:{value:true},key:{value:'Escape'}});node.dispatchEvent(e);};
        return {document,ui,shadow,warning,host,external,readerFocus,warningFocus,click,key,docActive:()=>docActive,shadowActive:()=>shadowActive,setFocus:(doc:Element|null,inner:Element|null)=>{docActive=doc;shadowActive=inner;}};
    }
    it('封闭 ShadowRoot 内的入口可聚焦面板，Escape 将焦点归还该入口',()=>{
        const f=fixture();f.click(f.warning);expect(f.shadowActive()).toBe(f.ui.reader);expect(f.docActive()).toBe(f.host);
        f.key(f.ui.reader);expect(f.shadowActive()).toBe(f.warning);expect(f.warningFocus).toHaveBeenCalledOnce();f.ui.dispose();
    });
    it('提示打开前或阅读中焦点已转到宿主其他控件，不主动转移或归还',()=>{
        const f=fixture();f.setFocus(f.external,null);f.click(f.warning);expect(f.readerFocus).not.toHaveBeenCalled();expect(f.docActive()).toBe(f.external);
        f.click(f.ui.reader.querySelector('.fr-image-reader-close')!);expect(f.docActive()).toBe(f.external);expect(f.warningFocus).not.toHaveBeenCalled();f.ui.dispose();
    });
    it('封闭根仍保留内部活动值，但Document焦点已在外部时关闭也不归还',()=>{
        const f=fixture();f.click(f.warning);expect(f.shadowActive()).toBe(f.ui.reader);
        f.setFocus(f.external,f.ui.reader);f.key(f.ui.reader);
        expect(f.docActive()).toBe(f.external);expect(f.warningFocus).not.toHaveBeenCalled();f.ui.dispose();
    });
    it('页面没有焦点时可将焦点移入面板，但 body 内存在隐藏焦点时不抢占',()=>{
        const f=fixture();const matches=vi.spyOn(f.document.body,'matches').mockImplementation(selector=>selector===':focus-within' ? false : false);
        f.setFocus(f.document.body,null);f.click(f.warning);expect(f.shadowActive()).toBe(f.ui.reader);f.key(f.ui.reader);
        matches.mockReturnValue(true);f.setFocus(f.document.body,null);f.click(f.warning);expect(f.shadowActive()).toBeNull();expect(f.readerFocus).toHaveBeenCalledTimes(1);f.ui.dispose();
    });
});


it('同一文字入口打开和关闭面板时各通知一次',()=>{
    const {document,window}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
    const onInspect=vi.fn(),ui=createImageControls({onAction(){},onPrepare(){},onInspect});document.body.append(ui.element,ui.feedback);ui.setLines([{text:'译文'}]);ui.update('translated','完成');
    const inspect=ui.element.querySelector<HTMLButtonElement>('[aria-expanded]')!;
    const click=()=>{const event=new window.Event('click',{bubbles:true});Object.defineProperty(event,'isTrusted',{value:true});inspect.dispatchEvent(event);};
    click();expect(onInspect).toHaveBeenCalledTimes(1);expect(ui.reader.hidden).toBe(false);
    click();expect(onInspect).toHaveBeenCalledTimes(2);expect(ui.reader.hidden).toBe(true);ui.dispose();
});

it.each(['hide','dispose'] as const)('文字入口通知同步 %s 本面板时每次打开只通知一次',action=>{
    const {document,window}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
    const onInspect=vi.fn(()=>{if(action==='hide')ui.hideReader();else ui.dispose();});
    const ui=createImageControls({onAction(){},onPrepare(){},onInspect});document.body.append(ui.element,ui.feedback);ui.setLines([{text:'译文'}]);ui.update('translated','完成');
    const inspect=ui.element.querySelector<HTMLButtonElement>('[aria-expanded]')!;
    const click=new window.Event('click',{bubbles:true});Object.defineProperty(click,'isTrusted',{value:true});inspect.dispatchEvent(click);
    expect(onInspect).toHaveBeenCalledOnce();
    if(action==='hide'){expect(ui.reader.hidden).toBe(true);expect(inspect.getAttribute('aria-expanded')).toBe('false');ui.dispose();}
    else expect(ui.element.isConnected).toBe(false);
});

it('关闭阅读器归还焦点时若同步卸载，不再改写已经失效的操作条',()=>{
    const {document,window}=parseHTML('<html><body></body></html>');vi.stubGlobal('document',document);
    const ui=createImageControls({onAction(){},onPrepare(){}});document.body.append(ui.element,ui.feedback);
    ui.setLines([{text:'译文'}]);ui.update('translated','完成');
    const inspect=ui.element.querySelector<HTMLButtonElement>('[aria-expanded]')!;
    const click=new window.Event('click',{bubbles:true});Object.defineProperty(click,'isTrusted',{value:true});inspect.dispatchEvent(click);
    ui.setHovered(false);
    Object.defineProperty(document,'activeElement',{configurable:true,get:()=>ui.reader});
    const focus=vi.spyOn(inspect,'focus').mockImplementation(()=>{ui.dispose();ui.element.hidden=true;});
    const close=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperties(close,{isTrusted:{value:true},key:{value:'Escape'}});
    ui.reader.dispatchEvent(close);
    expect(focus).toHaveBeenCalledOnce();expect(ui.element.isConnected).toBe(false);expect(ui.element.hidden).toBe(true);
});

describe('图片文字面板嵌套 ShadowRoot 所有权',()=>{
    it.each(['owned','document-moved','middle-moved'] as const)('两层根只在完整链仍拥有面板时归还：%s',scenario=>{
        const {document,window}=parseHTML('<html><body><div id="outer"></div><button id="external">外部</button></body></html>');vi.stubGlobal('document',document);
        const outerHost=document.querySelector<HTMLElement>('#outer')!,external=document.querySelector<HTMLElement>('#external')!,outer=outerHost.attachShadow({mode:'closed'});
        const innerHost=document.createElement('div'),middleExternal=document.createElement('button');outer.append(innerHost,middleExternal);const inner=innerHost.attachShadow({mode:'closed'});
        const ui=createImageControls({onAction(){},onPrepare(){}});inner.append(ui.element,ui.feedback);ui.setLines([{text:'译文',sourceText:'Source'}]);ui.update('translated','部分译文未绘制，请查看图片文字',{warning:true,warningAction:true});ui.setHovered(false);
        const warning=ui.feedback.querySelector<HTMLButtonElement>('.fr-image-warning-button')!;
        let docActive:Element|null=outerHost,outerActive:Element|null=innerHost,innerActive:Element|null=warning;
        Object.defineProperty(document,'activeElement',{configurable:true,get:()=>docActive});Object.defineProperty(outer,'activeElement',{configurable:true,get:()=>outerActive});Object.defineProperty(inner,'activeElement',{configurable:true,get:()=>innerActive});
        const readerFocus=vi.spyOn(ui.reader,'focus').mockImplementation(()=>{docActive=outerHost;outerActive=innerHost;innerActive=ui.reader;});
        const warningFocus=vi.spyOn(warning,'focus').mockImplementation(()=>{docActive=outerHost;outerActive=innerHost;innerActive=warning;});
        const click=new window.Event('click',{bubbles:true});Object.defineProperty(click,'isTrusted',{value:true});warning.dispatchEvent(click);expect(readerFocus).toHaveBeenCalledOnce();
        if(scenario==='document-moved')docActive=external;else if(scenario==='middle-moved')outerActive=middleExternal;
        const close=new window.Event('keydown',{bubbles:true,cancelable:true});Object.defineProperties(close,{isTrusted:{value:true},key:{value:'Escape'}});ui.reader.dispatchEvent(close);
        expect(ui.reader.hidden).toBe(true);
        if(scenario==='owned'){expect(warningFocus).toHaveBeenCalledOnce();expect(innerActive).toBe(warning);}
        else {expect(warningFocus).not.toHaveBeenCalled();expect(docActive).toBe(scenario==='document-moved'?external:outerHost);expect(outerActive).toBe(scenario==='middle-moved'?middleExternal:innerHost);}
        ui.dispose();
    });
});

describe('漫画单页悬停微胶囊与深色样式', () => {
    it('已完成漫画单页在未悬停时隐藏，悬停或键盘聚焦显现原图/译图切换与重新翻译，离开恢复隐藏', () => {
        const {document, window} = parseHTML('<html><body></body></html>');
        vi.stubGlobal('document', document);
        let language: UiLanguage = 'zh-CN';
        const onAction = vi.fn(), onRetranslate = vi.fn();
        const ui = createImageControls({onAction, onPrepare() {}, onRetranslate, translate: source => translateLegacyText(source, language)});
        document.body.append(ui.element, ui.feedback);
        ui.setHovered(false);
        ui.setLines([{text: '译文'}]);
        ui.update('translated', '已翻译 · 点击恢复原图', {quiet: true, mangaActions: true, mangaOriginalShown: false});
        expect(ui.element.dataset.mangaActions).toBe('true');
        expect(ui.element.dataset.mangaOriginal).toBe('false');
        expect(ui.element.hidden).toBe(true);
        expect(ui.element.querySelector<HTMLButtonElement>('.fr-image-inspect')!.hidden).toBe(true);
        const retranslate = ui.element.querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
        expect(retranslate.hidden).toBe(false);
        expect(ui.button.textContent).toBe('原图');
        expect(retranslate.textContent).toBe('重新翻译');

        ui.setHovered(true);
        expect(ui.element.hidden).toBe(false);
        const click = (target: Element, trusted = true) => {
            const event = new window.Event('click', {bubbles: true});
            Object.defineProperty(event, 'isTrusted', {value: trusted});
            target.dispatchEvent(event);
        };
        click(retranslate, false); expect(onRetranslate).not.toHaveBeenCalled();
        click(retranslate, true); expect(onRetranslate).toHaveBeenCalledOnce();
        click(ui.button, true); expect(onAction).toHaveBeenCalledOnce();

        // 切到原图态并再次更新时保持单一重译按钮节点，本地化同步生效。
        ui.update('translated', '已翻译 · 点击恢复原图', {quiet: true, mangaActions: true, mangaOriginalShown: true});
        expect(ui.element.querySelectorAll('.fr-image-retranslate')).toHaveLength(1);
        expect(ui.button.textContent).toBe('译图');
        expect(ui.button.title).toContain('查看译图');
        language = 'en-US'; ui.refreshLanguage();
        expect(ui.button.textContent).toBe(translateLegacyText('译图', 'en-US'));
        expect(retranslate.textContent).toBe(translateLegacyText('重新翻译', 'en-US'));

        // 键盘焦点在移出指针后保持微胶囊可见。
        vi.spyOn(ui.button, 'matches').mockImplementation(selector => selector === ':focus-visible');
        ui.button.dispatchEvent(new window.Event('focusin', {bubbles: true}));
        ui.setHovered(false);
        expect(ui.element.hidden).toBe(false);
        ui.button.dispatchEvent(new window.Event('focusout', {bubbles: true}));
        expect(ui.element.hidden).toBe(true);

        // 退出漫画单页态后移除重译按钮，保证错误态按钮数量不变。
        ui.update('error', '翻译失败', {quiet: true});
        expect(ui.feedback.querySelector('.fr-image-retranslate')).toBeNull();
        expect(ui.element.hidden).toBe(true);
        ui.dispose();

        // 未传入 onRetranslate 时点击安全无异常。
        const optional = createImageControls({onAction() {}, onPrepare() {}});
        document.body.append(optional.element, optional.feedback);
        optional.update('translated', '已翻译', {quiet: true, mangaActions: true});
        expect(() => click(optional.element.querySelector('.fr-image-retranslate')!, true)).not.toThrow();
        optional.dispose();
    });

    it('漫画错误卡片与未绘制徽章包含深色模式与磨砂胶囊样式，单页悬停微胶囊声明独立样式', () => {
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-feedback[data-theme=dark][data-manga=true][data-phase=error]');
        expect(IMAGE_CONTROLS_CSS).toContain('@media (prefers-color-scheme: dark)');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-feedback[data-manga=true][data-warning=true] .fr-image-warning-button');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls[data-manga-actions=true]');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls:not([data-manga-actions=true]) .fr-image-retranslate');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls[data-peeking=true] .fluent-read-image-translation-button');
        expect(IMAGE_CONTROLS_CSS).toContain('opacity:.28');
        expect(IMAGE_CONTROLS_CSS).toContain('filter:grayscale(1) brightness(1.06)');
        expect(IMAGE_CONTROLS_CSS).toContain('filter:grayscale(.38)');
        expect(IMAGE_CONTROLS_CSS).toContain('opacity:.46');
        expect(IMAGE_CONTROLS_CSS).toContain('@media (forced-colors: active)');
    });

    it('普通单图译后支持按住原图按钮无损对比原图、松开抑制点击恢复译图以及一键重新翻译', () => {
        vi.useFakeTimers();
        try {
            const {document, window} = parseHTML('<html><body></body></html>');
            vi.stubGlobal('document', document);
            const onAction = vi.fn(), onRetranslate = vi.fn(), onPeekOriginal = vi.fn();
            const ui = createImageControls({onAction, onPrepare() {}, onRetranslate, onPeekOriginal});
            document.body.append(ui.element, ui.feedback);
            ui.setLines([{text: '译文'}]);
            ui.update('translated', '已翻译 · 点击恢复原图', {retranslate: true, peekable: true});

            const retranslate = ui.element.querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
            expect(retranslate.hidden).toBe(false);
            const fire = (target: Element, type: string, init: {trusted?: boolean; button?: number} = {}) => {
                const event = new window.Event(type, {bubbles: true});
                Object.defineProperty(event, 'isTrusted', {value: init.trusted ?? true});
                if (init.button !== undefined) Object.defineProperty(event, 'button', {value: init.button});
                target.dispatchEvent(event);
            };

            // 非可信、右键或不可 peek 时忽略按住事件
            fire(ui.button, 'pointerdown', {trusted: false, button: 0});
            fire(ui.button, 'pointerdown', {trusted: true, button: 2});
            vi.advanceTimersByTime(200);
            expect(onPeekOriginal).not.toHaveBeenCalled();

            // 短按未达 180ms 提前松开，不触发对比且正常响应点击
            fire(ui.button, 'pointerdown', {trusted: true, button: 0});
            vi.advanceTimersByTime(80);
            fire(ui.button, 'pointerup');
            expect(onPeekOriginal).not.toHaveBeenCalled();
            fire(ui.button, 'click');
            expect(onAction).toHaveBeenCalledOnce();

            // 长按 >= 180ms 进入对比态，重复 update 保持 peeking 标记，松开后退出对比并抑制紧随其后的 click
            fire(ui.button, 'pointerdown', {trusted: true, button: 0});
            vi.advanceTimersByTime(200);
            expect(onPeekOriginal).toHaveBeenLastCalledWith(true);
            expect(ui.element.dataset.peeking).toBe('true');
            ui.update('translated', '已翻译 · 点击恢复原图', {retranslate: true, peekable: true});
            expect(ui.element.dataset.peeking).toBe('true');
            fire(ui.button, 'pointerup');
            expect(onPeekOriginal).toHaveBeenLastCalledWith(false);
            expect(ui.element.dataset.peeking).toBe('false');
            fire(ui.button, 'click');
            expect(onAction).toHaveBeenCalledOnce();

            // 长按期间移出按钮（pointerleave）退出对比但不抑制后续正常点击
            fire(ui.button, 'pointerdown', {trusted: true, button: 0});
            vi.advanceTimersByTime(200);
            fire(ui.button, 'pointerleave');
            expect(ui.element.dataset.peeking).toBe('false');
            fire(ui.button, 'click');
            expect(onAction).toHaveBeenCalledTimes(2);

            // 点击单图重新翻译
            fire(retranslate, 'click');
            expect(onRetranslate).toHaveBeenCalledOnce();

            // 切到非 peekable 态自动取消对比态，dispose 后不再响应
            fire(ui.button, 'pointerdown', {trusted: true, button: 0});
            vi.advanceTimersByTime(200);
            ui.update('idle', '翻译图片');
            expect(ui.element.dataset.peeking).toBe('false');
            expect(ui.element.querySelector('.fr-image-retranslate')).toBeNull();
            fire(ui.button, 'pointerdown', {trusted: true, button: 0});
            ui.dispose();
            fire(ui.button, 'pointerdown', {trusted: true, button: 0});
        } finally {
            vi.useRealTimers();
        }
    });

    it('译后菜单提供复制译图按钮，支持成功/失败反馈、重复点击重置与卸载清理计时器', () => {
        vi.useFakeTimers();
        try {
            const {document, window} = parseHTML('<html><body></body></html>');
            vi.stubGlobal('document', document);
            const onCopyImage = vi.fn();
            const ui = createImageControls({onAction() {}, onPrepare() {}, onCopyImage});
            document.body.append(ui.element, ui.feedback);
            const more = ui.element.querySelector<HTMLDetailsElement>('.fr-image-more')!;
            const fireClick = (target: Element) => {
                const event = new window.Event('click', {bubbles: true});
                Object.defineProperty(event, 'isTrusted', {value: true});
                target.dispatchEvent(event);
            };

            ui.update('translated', '已翻译', {exportable: false});
            expect(ui.element.querySelector('.fr-image-copy')).toBeNull();

            ui.update('translated', '已翻译', {exportable: true});
            const exportBtn = ui.element.querySelector<HTMLButtonElement>('.fr-image-export')!;
            const copyBtn = ui.element.querySelector<HTMLButtonElement>('.fr-image-copy')!;
            expect(more.hidden).toBe(false);
            expect(more.querySelector('button')).toBe(exportBtn);
            expect(copyBtn.hidden).toBe(false);
            expect(copyBtn.textContent).toBe('复制译图');
            expect(copyBtn.dataset.copyState).toBe('idle');

            more.open = true;
            fireClick(copyBtn);
            expect(onCopyImage).toHaveBeenCalledOnce();
            expect(more.open).toBe(true);

            // 成功反馈 1800ms 后自动复原；再次触发会先清除旧计时器
            ui.flashCopyResult(true);
            expect(copyBtn.textContent).toBe('已复制');
            expect(copyBtn.dataset.copyState).toBe('copied');
            vi.advanceTimersByTime(1000);
            ui.flashCopyResult(false);
            expect(copyBtn.textContent).toBe('复制失败');
            expect(copyBtn.dataset.copyState).toBe('failed');
            expect(copyBtn.title).toContain('复制译图失败，请保存后重试');
            vi.advanceTimersByTime(1800);
            expect(copyBtn.textContent).toBe('复制译图');
            expect(copyBtn.dataset.copyState).toBe('idle');

            // 切换到不可导出态或错误态会清除计时器并移除按钮
            ui.flashCopyResult(true);
            ui.update('error', '失败');
            expect(ui.feedback.querySelector('.fr-image-copy')).toBeNull();
            expect(vi.getTimerCount()).toBe(0);

            // dispose 清理在途计时器并忽略迟到回调
            ui.update('translated', '已翻译', {exportable: true});
            ui.flashCopyResult(true);
            expect(vi.getTimerCount()).toBe(1);
            ui.dispose();
            expect(vi.getTimerCount()).toBe(0);
            ui.flashCopyResult(false);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('图片翻译半成功（部分未译）左下角微提示与多语契约', () => {
    it('单图半成功时未悬停保留左下角微提示，悬停/聚焦展开操作条，点击打开文字面板并按所有权归还焦点', () => {
        const {document, window} = parseHTML('<html><body><button id="outside">外部</button></body></html>');
        vi.stubGlobal('document', document);
        let language: UiLanguage = 'zh-CN';
        const ui = createImageControls({
            onAction() {},
            onPrepare() {},
            onRetranslate() {},
            translate: source => translateLegacyText(source, language),
        });
        document.body.append(ui.element, ui.feedback);
        ui.setLines([
            {sourceText: 'Hello', text: '你好'},
            {sourceText: 'Failed line', text: 'Failed line', translationFailed: true},
        ]);
        ui.setHovered(false);
        ui.update('translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', {
            partialFailure: true,
            retranslate: true,
            peekable: true,
            animations: false,
        });

        expect(ui.element.hidden).toBe(false);
        expect(ui.element.dataset.partialFailure).toBe('true');
        expect(ui.element.dataset.expanded).toBe('false');
        expect(ui.element.dataset.animations).toBe('false');
        const badge = ui.element.querySelector<HTMLButtonElement>('.fr-image-partial-failure')!;
        expect(badge).not.toBeNull();
        expect(badge.hidden).toBe(false);
        expect(badge.textContent).toBe('部分未译');
        expect(badge.getAttribute('aria-label')).toBe('部分文字翻译失败，已保留原文，可查看文字或重新翻译');
        expect(ui.element.querySelector('.fr-image-actions')?.firstElementChild).toBe(badge);

        // 重复 update 保持单一微提示节点，并与左上角 renderSkipped warning 共存不冲突
        ui.update('translated', '部分译文未绘制，请查看图片文字', {
            partialFailure: true,
            warning: true,
            warningAction: true,
            retranslate: true,
            peekable: true,
        });
        expect(ui.element.querySelectorAll('.fr-image-partial-failure')).toHaveLength(1);
        expect(ui.feedback.hidden).toBe(false);
        expect(ui.feedback.querySelector<HTMLButtonElement>('.fr-image-warning-button')?.getAttribute('aria-label'))
            .toBe('部分译文未绘制，请查看图片文字');
        expect(badge.getAttribute('aria-label')).toBe('部分文字翻译失败，已保留原文，可查看文字或重新翻译');

        // 从错误态切回半成功且可导出时，保留 badge → 原图 → … → 重译 → 更多（保存译图、复制译图）顺序
        ui.update('error', '失败', {serviceSettings: true});
        expect(ui.element.querySelector('.fr-image-partial-failure')).toBeNull();
        ui.update('translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', {
            partialFailure: true,
            retranslate: true,
            exportable: true,
        });
        const actions = ui.element.querySelector('.fr-image-actions')!;
        const retranslate = ui.element.querySelector<HTMLButtonElement>('.fr-image-retranslate')!;
        const more = ui.element.querySelector<HTMLDetailsElement>('.fr-image-more')!;
        const exportBtn = ui.element.querySelector<HTMLButtonElement>('.fr-image-export')!;
        const copyBtn = ui.element.querySelector<HTMLButtonElement>('.fr-image-copy')!;
        expect(actions.firstElementChild).toBe(badge);
        expect(retranslate.nextElementSibling).toBe(more);
        expect(actions.lastElementChild).toBe(more);
        expect(more.querySelectorAll('button')).toHaveLength(2);
        expect(more.querySelectorAll('button')[0]).toBe(exportBtn);
        expect(more.querySelectorAll('button')[1]).toBe(copyBtn);
        expect(exportBtn.textContent).toBe('保存译图');
        expect(copyBtn.textContent).toBe('复制译图');

        // 悬停、更多菜单展开或键盘聚焦时展开完整操作条
        more.open = true;
        ui.setHovered(false);
        expect(ui.element.dataset.expanded).toBe('true');
        more.open = false;
        ui.setHovered(true);
        expect(ui.element.dataset.expanded).toBe('true');
        ui.setHovered(false);
        expect(ui.element.dataset.expanded).toBe('false');

        // 同一半成功可导出态重复 update 不改变顺序且保持幂等
        ui.update('translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', {
            partialFailure: true,
            retranslate: true,
            exportable: true,
        });
        expect(actions.firstElementChild).toBe(badge);
        expect(retranslate.nextElementSibling).toBe(more);

        const click = (target: Element, trusted = true) => {
            const event = new window.Event('click', {bubbles: true});
            Object.defineProperty(event, 'isTrusted', {value: trusted});
            target.dispatchEvent(event);
        };
        const esc = () => {
            const event = new window.Event('keydown', {bubbles: true, cancelable: true});
            Object.defineProperties(event, {isTrusted: {value: true}, key: {value: 'Escape'}});
            ui.reader.dispatchEvent(event);
        };

        let active: Element | null = badge;
        Object.defineProperty(document, 'activeElement', {configurable: true, get: () => active});
        const readerFocus = vi.spyOn(ui.reader, 'focus').mockImplementation(() => {active = ui.reader;});
        const badgeFocus = vi.spyOn(badge, 'focus').mockImplementation(() => {active = badge;});
        const inspect = ui.element.querySelector<HTMLButtonElement>('[aria-expanded]')!;
        const inspectFocus = vi.spyOn(inspect, 'focus').mockImplementation(() => {active = inspect;});

        // 非可信点击忽略；可信点击打开文字面板并归还焦点到微提示
        click(badge, false);
        expect(ui.reader.hidden).toBe(true);
        click(badge, true);
        expect(ui.reader.hidden).toBe(false);
        expect(ui.element.dataset.expanded).toBe('true');
        expect(ui.reader.textContent).toContain('此段翻译失败，已保留原文');
        expect(readerFocus).toHaveBeenCalledOnce();
        expect(active).toBe(ui.reader);
        // 阅读器已打开时再次点击微提示保持打开
        click(badge, true);
        expect(ui.reader.hidden).toBe(false);

        esc();
        expect(ui.reader.hidden).toBe(true);
        expect(badgeFocus).toHaveBeenCalledOnce();
        expect(active).toBe(badge);

        // 打开面板后若微提示被移除但 hidden 为 false，关闭时回退到同一结果的文字按钮
        click(badge, true);
        badge.remove();
        esc();
        expect(inspectFocus).toHaveBeenCalledOnce();
        expect(active).toBe(inspect);

        // 打开面板后若 partialFailure 清除（hidden=true），关闭时回退到文字按钮
        ui.update('translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', {partialFailure: true, retranslate: true});
        active = badge;
        click(badge, true);
        ui.update('translated', '已翻译 · 点击恢复原图', {partialFailure: false, retranslate: true});
        expect(ui.element.querySelector('.fr-image-partial-failure')).toBeNull();
        esc();
        expect(inspectFocus).toHaveBeenCalledTimes(2);
        expect(ui.element.hidden).toBe(false);

        // 切换界面语言同步更新标签与提示
        ui.update('translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', {partialFailure: true, retranslate: true});
        language = 'en-US';
        ui.refreshLanguage();
        expect(badge.textContent).toBe(translateLegacyText('部分未译', 'en-US'));
        expect(badge.title).toBe(translateLegacyText('部分文字翻译失败，已保留原文，可查看文字或重新翻译', 'en-US'));
        ui.dispose();
    });

    it('漫画半成功时未悬停保留微提示，悬停展开原图/重译，点击优先调用漫画阅读入口并支持回退重译', () => {
        const {document, window} = parseHTML('<html><body></body></html>');
        vi.stubGlobal('document', document);
        const onWarning = vi.fn(() => true);
        const onRetranslate = vi.fn();
        const ui = createImageControls({onAction() {}, onPrepare() {}, onWarning, onRetranslate});
        document.body.append(ui.element, ui.feedback);
        ui.setHovered(false);
        ui.update('translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', {
            quiet: true,
            mangaActions: true,
            partialFailure: true,
        });
        expect(ui.element.hidden).toBe(false);
        expect(ui.element.dataset.manga).toBe('true');
        expect(ui.element.dataset.mangaActions).toBe('true');
        expect(ui.element.dataset.partialFailure).toBe('true');
        expect(ui.element.dataset.expanded).toBe('false');
        const badge = ui.element.querySelector<HTMLButtonElement>('.fr-image-partial-failure')!;
        expect(badge.hidden).toBe(false);

        const click = (target: Element) => {
            const event = new window.Event('click', {bubbles: true});
            Object.defineProperty(event, 'isTrusted', {value: true});
            target.dispatchEvent(event);
        };

        // 漫画阅读入口可用（返回 true）时不触发重译
        click(badge);
        expect(onWarning).toHaveBeenCalledOnce();
        expect(onRetranslate).not.toHaveBeenCalled();

        // 漫画阅读入口不可用（返回 false）时回退触发重译
        onWarning.mockReturnValueOnce(false);
        click(badge);
        expect(onWarning).toHaveBeenCalledTimes(2);
        expect(onRetranslate).toHaveBeenCalledOnce();

        // 悬停展开操作条，且无 mangaActions 但有 partialFailure 时也保持可见
        ui.setHovered(true);
        expect(ui.element.dataset.expanded).toBe('true');
        ui.setHovered(false);
        ui.update('translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', {
            quiet: true,
            mangaActions: false,
            partialFailure: true,
        });
        expect(ui.element.hidden).toBe(false);
        ui.dispose();

        // 未传入 onWarning 时直接回退 onRetranslate；二者皆省略也不抛错
        const fallbackOnly = createImageControls({onAction() {}, onPrepare() {}, onRetranslate});
        document.body.append(fallbackOnly.element, fallbackOnly.feedback);
        fallbackOnly.update('translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', {quiet: true, mangaActions: true, partialFailure: true});
        click(fallbackOnly.element.querySelector('.fr-image-partial-failure')!);
        expect(onRetranslate).toHaveBeenCalledTimes(2);
        fallbackOnly.dispose();

        const minimal = createImageControls({onAction() {}, onPrepare() {}});
        document.body.append(minimal.element, minimal.feedback);
        minimal.update('translated', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', {quiet: true, mangaActions: true, partialFailure: true});
        expect(() => click(minimal.element.querySelector('.fr-image-partial-failure')!)).not.toThrow();
        minimal.dispose();
    });

    it('半成功微提示样式覆盖明暗主题、漫画态、收起 .fr-image-more 与无障碍规则，文本阅读器标注 is-failed', () => {
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls .fr-image-actions > .fr-image-partial-failure');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls[data-partial-failure=true][data-expanded=false]:not(:hover):not(:focus-within) .fr-image-actions > button:not(.fr-image-partial-failure)');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls[data-partial-failure=true][data-expanded=false]:not(:hover):not(:focus-within) .fr-image-actions > .fr-image-more');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls[data-manga=true][data-partial-failure=true]');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls[data-theme=dark]:not([data-manga=true]) .fr-image-actions > .fr-image-partial-failure');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls[data-theme=dark]:not([data-manga=true])[data-partial-failure=true] .fr-image-actions > button.fr-image-partial-failure:hover');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls:not([data-theme=light]):not([data-manga=true]) .fr-image-actions > .fr-image-partial-failure');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls:not([data-theme=light]):not([data-manga=true])[data-partial-failure=true] .fr-image-actions > button.fr-image-partial-failure:hover');
        expect(IMAGE_READER_CSS).toContain('.fr-image-reader article.is-failed');
    });

    it.each(['zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'] as const)('半成功全部新增文案在 %s 下均已本地化', language => {
        for (const source of ['部分未译', '部分文字翻译失败，已保留原文，可查看文字或重新翻译', '此段翻译失败，已保留原文']) {
            const translated = translateLegacyText(source, language);
            expect(translated, `${language}: ${source}`).not.toBe(source);
            expect(translated.trim()).not.toBe('');
        }
    });

    it('单图错误指令胶囊锚定底部居中、暗色主按钮保持白字渐变高光，阅读面板消除布局过渡', () => {
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-feedback[data-phase=error]:not([data-manga=true]) {top:auto;bottom:10px;left:50%;transform:translateX(-50%);display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;column-gap:6px;row-gap:6px;width:max-content;max-width:calc(100% - 16px);');
        expect(IMAGE_CONTROLS_CSS).toContain('--fr-image-cta-ink:#ffffff;');
        expect(IMAGE_CONTROLS_CSS).toContain('--fr-image-cta-gradient:var(--fr-color-brand-action-gradient,');
        expect(IMAGE_CONTROLS_CSS).toContain('animation:fr-image-dock-in');
        expect(IMAGE_CONTROLS_CSS).toContain('animation:fr-image-popover-in');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-feedback[data-animations=false][data-phase=error]:not([data-manga=true])');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-controls[data-phase=translated][data-animations=false] .fr-image-more[open] > div');
        expect(IMAGE_CONTROLS_CSS).toContain('[data-reduced-motion="true"]');
        expect(IMAGE_CONTROLS_CSS).toContain('backdrop-filter:blur(16px) saturate(160%)');
        // 暗色模式下主错误操作必须使用不变纯白文字变量，不得回退到会翻黑的 --fr-image-on-brand
        expect(IMAGE_CONTROLS_CSS).not.toContain('.fr-image-feedback[data-theme=dark][data-phase=error] .fr-image-actions > button[data-primary=true] {color:var(--fr-image-on-brand);}');
        expect(IMAGE_CONTROLS_CSS).not.toContain('.fr-image-feedback:not([data-theme=light])[data-phase=error] .fr-image-actions > button[data-primary=true] {color:var(--fr-image-on-brand);}');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-feedback[data-theme=dark][data-phase=error] .fr-image-actions > button[data-primary=true] {color:var(--fr-image-cta-ink);}');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-feedback:not([data-theme=light])[data-phase=error] .fr-image-actions > button[data-primary=true] {color:var(--fr-image-cta-ink);}');
        expect(IMAGE_READER_CSS).toContain('animation:fr-image-reader-in');
        expect(IMAGE_READER_CSS).not.toContain('padding-right 140ms');
    });

    it('三级响应式错误反馈支持 wide / compact / popover 切换、徽章开关、外部点击与 Escape 收起及清理', () => {
        const {document, window} = parseHTML('<html><body><button id="outside">外部</button></body></html>');
        vi.stubGlobal('document', document);
        const onDismiss = vi.fn();
        const onLayoutChange = vi.fn();
        const outside = document.getElementById('outside')!;
        const ui = createImageControls({onAction() {}, onPrepare() {}, onDismiss, onLayoutChange});
        document.body.append(ui.element, ui.errorBadge, ui.feedback);

        // 非错误态下 setErrorLayout 不显示徽章
        ui.setErrorLayout('popover');
        expect(ui.errorBadge.hidden).toBe(true);
        expect(ui.feedback.dataset.errorLayout).toBeUndefined();

        // 进入错误态后默认展开 tiny popover
        ui.update('error', '无法连接翻译服务', {serviceSettings: true, errorDetails: 'detail'});
        expect(ui.errorBadge.title).toContain('无法连接翻译服务');
        ui.setErrorLayout('popover');
        expect(ui.feedback.dataset.errorLayout).toBe('popover');
        expect(ui.errorBadge.hidden).toBe(false);
        expect(ui.errorBadge.getAttribute('aria-expanded')).toBe('true');
        expect(ui.feedback.hidden).toBe(false);

        // 重复设置 popover 幂等，不重复绑定监听；错误态内刷新 update 保持收起状态
        const firePointerDown = (target: Element) => {
            const ev = new window.Event('pointerdown', {bubbles: true, cancelable: true});
            Object.defineProperty(ev, 'composedPath', {value: () => [target, document.body]});
            document.dispatchEvent(ev);
        };
        // 点击 feedback 或 badge 内部不收起
        firePointerDown(ui.feedback);
        firePointerDown(ui.errorBadge);
        expect(ui.feedback.hidden).toBe(false);

        // 点击外部收起 popover
        firePointerDown(outside);
        expect(ui.feedback.hidden).toBe(true);
        expect(ui.errorBadge.getAttribute('aria-expanded')).toBe('false');
        ui.update('error', '仍无法连接', {serviceSettings: true});
        expect(ui.feedback.hidden).toBe(true);

        // 非可信点击 badge 被忽略；可信点击 badge 切换展开并通知 onLayoutChange
        const click = (target: Element, trusted = true) => {
            const ev = new window.Event('click', {bubbles: true});
            Object.defineProperty(ev, 'isTrusted', {value: trusted});
            target.dispatchEvent(ev);
        };
        click(ui.errorBadge, false);
        expect(ui.feedback.hidden).toBe(true);
        expect(onLayoutChange).not.toHaveBeenCalled();
        click(ui.errorBadge, true);
        expect(ui.feedback.hidden).toBe(false);
        expect(ui.errorBadge.getAttribute('aria-expanded')).toBe('true');
        expect(onLayoutChange).toHaveBeenCalledOnce();

        // popover 态按 Escape 只收起并聚焦 badge，不调用 onDismiss；点击 × 仍彻底关闭
        const badgeFocus = vi.spyOn(ui.errorBadge, 'focus');
        const esc = new window.Event('keydown', {bubbles: true, cancelable: true});
        Object.defineProperties(esc, {isTrusted: {value: true}, key: {value: 'Escape'}});
        ui.feedback.dispatchEvent(esc);
        expect(esc.defaultPrevented).toBe(true);
        expect(ui.feedback.hidden).toBe(true);
        expect(badgeFocus).toHaveBeenCalledOnce();
        expect(onDismiss).not.toHaveBeenCalled();

        click(ui.errorBadge, true);
        click(ui.dismiss, true);
        expect(onDismiss).toHaveBeenCalledOnce();

        // 切回 compact / wide 隐藏 badge 并保持 feedback 可见
        ui.setErrorLayout('compact');
        expect(ui.errorBadge.hidden).toBe(true);
        expect(ui.feedback.dataset.errorLayout).toBe('compact');
        expect(ui.feedback.hidden).toBe(false);
        ui.setErrorLayout('wide');
        expect(ui.feedback.dataset.errorLayout).toBe('wide');
        expect(ui.feedback.hidden).toBe(false);

        // 在非 popover 态点击 badge 被忽略
        click(ui.errorBadge, true);
        expect(ui.feedback.hidden).toBe(false);

        // setErrorLayout(null) 清除布局与 placement 属性
        ui.feedback.dataset.placement = 'top';
        ui.setErrorLayout(null);
        expect(ui.feedback.dataset.errorLayout).toBeUndefined();
        expect(ui.feedback.dataset.placement).toBeUndefined();

        // 离开错误态重置 tinyPopoverOpen 与布局；dispose 移除 badge 与外部监听
        ui.setErrorLayout('popover');
        ui.update('loading', '重试中…');
        expect(ui.errorBadge.hidden).toBe(true);
        expect(ui.feedback.dataset.errorLayout).toBeUndefined();
        ui.update('error', '再次失败');
        ui.setErrorLayout('popover');
        expect(ui.feedback.hidden).toBe(false);
        ui.dispose();
        expect(ui.errorBadge.isConnected).toBe(false);
        click(ui.errorBadge, true);
        firePointerDown(outside);

        // 验证三级样式契约与无障碍守卫
        expect(IMAGE_CONTROLS_CSS).toContain('[data-error-layout="compact"]');
        expect(IMAGE_CONTROLS_CSS).toContain('[data-error-layout="popover"]');
        expect(IMAGE_CONTROLS_CSS).toContain('[data-placement="bottom"]');
        expect(IMAGE_CONTROLS_CSS).toContain('[data-placement="top"]');
        expect(IMAGE_CONTROLS_CSS).toContain('[data-placement="right"]');
        expect(IMAGE_CONTROLS_CSS).toContain('[data-placement="left"]');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-error-badge');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-error-badge[data-theme=dark]');
        expect(IMAGE_CONTROLS_CSS).toContain('.fr-image-error-badge:not([data-theme=light])');
        expect(IMAGE_CONTROLS_CSS).toContain('grid-column:1/-1;margin-left:0;justify-self:start;border-left:0;padding-left:0;');
        expect(IMAGE_CONTROLS_CSS).toContain('background:color-mix(in srgb,var(--fr-image-danger) 12%,var(--fr-image-pill-bg));');
    });

    it('closed Shadow DOM 内点击 popover / 徽章不误收起，点击同根其他元素或宿主页外部均正确收起', () => {
        const {document, window} = parseHTML('<html><body><div id="host"></div><button id="page">页面</button></body></html>');
        vi.stubGlobal('document', document);
        const host = document.getElementById('host')!;
        const page = document.getElementById('page')!;
        const shadow = host.attachShadow({mode: 'closed'});
        const sibling = document.createElement('button');
        const ui = createImageControls({onAction() {}, onPrepare() {}});
        shadow.append(ui.element, ui.errorBadge, ui.feedback, sibling);
        ui.update('error', '无法连接翻译服务', {serviceSettings: true});
        ui.setErrorLayout('popover');
        expect(ui.feedback.hidden).toBe(false);

        // 模拟 closed shadow 下 document.pointerdown 的 composedPath 在 host 处被截断
        const dispatchClosedPointerDown = (internalPath: EventTarget[], hitHost: boolean) => {
            if (hitHost) {
                const shadowEvent = new window.Event('pointerdown', {bubbles: true, cancelable: true});
                Object.defineProperty(shadowEvent, 'composedPath', {value: () => [...internalPath, shadow, host, document.body]});
                shadow.dispatchEvent(shadowEvent);
            }
            const docEvent = new window.Event('pointerdown', {bubbles: true, cancelable: true});
            Object.defineProperty(docEvent, 'composedPath', {value: () => hitHost ? [host, document.body] : [page, document.body]});
            document.dispatchEvent(docEvent);
        };

        // 点击 popover 或 badge 内部保持展开
        dispatchClosedPointerDown([ui.button, ui.feedback], true);
        expect(ui.feedback.hidden).toBe(false);
        dispatchClosedPointerDown([ui.errorBadge], true);
        expect(ui.feedback.hidden).toBe(false);

        // 点击同一 shadow root 内其他控件收起
        dispatchClosedPointerDown([sibling], true);
        expect(ui.feedback.hidden).toBe(true);
        expect(ui.errorBadge.getAttribute('aria-expanded')).toBe('false');

        // 重新展开后点击宿主页外部也收起
        const click = new window.Event('click', {bubbles: true});
        Object.defineProperty(click, 'isTrusted', {value: true});
        ui.errorBadge.dispatchEvent(click);
        expect(ui.feedback.hidden).toBe(false);
        dispatchClosedPointerDown([], false);
        expect(ui.feedback.hidden).toBe(true);
        ui.dispose();
    });
});
