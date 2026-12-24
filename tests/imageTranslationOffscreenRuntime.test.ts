import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {mangaMaskBoxes} from '@/src/features/image-translation/mangaPatchResult';
import type {ImageTextRegion} from '@/src/features/image-translation/paragraphs';
import {recordMangaBubblePlacement,bindMangaBubblePlacements} from '@/src/features/image-translation/services/mangaBubblePlacement';
import type {MangaRegion} from '@/src/features/image-translation/services/mangaRegions';
import type {ImageViewport} from '@/src/shared/image/types';
import {page,word} from './helpers/imageTypographyFixture';

const mocks = vi.hoisted(() => ({recognize: vi.fn(), inpaint: vi.fn(), background: vi.fn(), draw: vi.fn(), mangaRecognize:vi.fn(), repair:vi.fn(), prewarm:vi.fn(), mangaDraw:vi.fn(), sampleManga:vi.fn(), alphaProtection:vi.fn(), encode:vi.fn(), setBackend:vi.fn()}));
function drawArguments(index = 0) {
    const args = mocks.draw.mock.calls[index].slice(1, 14);
    while (args.length && args.at(-1) === undefined) args.pop();
    return args;
}

const prepareRareFont = vi.hoisted(() => vi.fn());
vi.mock('@/src/features/image-translation/services/imageTextFont', async importOriginal => ({
    ...await importOriginal<typeof import('@/src/features/image-translation/services/imageTextFont')>(),
    prepareRareImageFont: prepareRareFont,
}));
vi.mock('@/src/features/image-translation/services/mangaAlphaProtection',async importOriginal=>({...await importOriginal<typeof import('@/src/features/image-translation/services/mangaAlphaProtection')>(),planMangaAlphaProtection:mocks.alphaProtection}));
vi.mock('@/src/features/image-translation/services/imageEncoding',()=>({encodeImageCanvas:mocks.encode}));
vi.mock('@/src/features/image-translation/services/mangaOcr',()=>({mangaOcrRuntime:{recognize:mocks.mangaRecognize}}));
vi.mock('@/src/features/image-translation/services/mangaInpainting',()=>({mangaInpaintingRuntime:{repair:mocks.repair,prewarm:mocks.prewarm}}));
vi.mock('@/src/features/image-translation/services/mangaInferenceClient',()=>({mangaInferenceClient:{prepareTextSegmentation:vi.fn(async()=>false),segmentText:vi.fn(),setBackend:mocks.setBackend}}));
vi.mock('@/src/features/image-translation/services/mangaRendering',async importOriginal=>({...await importOriginal<typeof import('@/src/features/image-translation/services/mangaRendering')>(),drawMangaTranslations:mocks.mangaDraw,sampleMangaBackgrounds:mocks.sampleManga}));
vi.mock('@/src/features/image-translation/services/ocrRuntime', () => ({recognizeImage: mocks.recognize}));
vi.mock('@/src/features/image-translation/services/inpainting', async importOriginal => ({...(await importOriginal()), inpaintTextRegions: mocks.inpaint}));
vi.mock('@/src/features/image-translation/services/rendering', async importOriginal => ({...await importOriginal<typeof import('@/src/features/image-translation/services/rendering')>(),
    getImageTextBackgroundColor: mocks.background, drawTranslatedImageText: mocks.draw,
}));

import {
    configureImageOffscreenBackgroundRuntime,
    cropAreaInOffscreen,
    translateAreaInOffscreen,
    translateImageInOffscreen,
    translateImageTextsInExtension,
} from '@/src/features/image-translation/services/offscreenRuntime';

interface ImageOptions {
    width?: number;
    height?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    mode?: 'load' | 'error' | 'pending' | 'throw';
}

const imageOptions: ImageOptions[] = [];
const images: TestImage[] = [];
class TestImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    width: number;
    height: number;
    naturalWidth: number;
    naturalHeight: number;
    private value = '';
    private options: ImageOptions;
    constructor() {
        this.options = imageOptions.shift() || {};
        this.width = this.options.width ?? 32;
        this.height = this.options.height ?? 16;
        this.naturalWidth = this.options.naturalWidth ?? this.width;
        this.naturalHeight = this.options.naturalHeight ?? this.height;
        images.push(this);
    }
    get src() { return this.value; }
    set src(value: string) {
        this.value = value;
        if (!value || this.options.mode === 'pending') return;
        if (this.options.mode === 'throw') throw new Error('source rejected');
        queueMicrotask(() => this.options.mode === 'error' ? this.onerror?.() : this.onload?.());
    }
}

const canvases: ReturnType<typeof createCanvasStub>[] = [];
let nullContext = false;
function createCanvasStub() {
    const canvas = {
        width: 0,
        height: 0,
        lang: '',
        context: {
            font:'',textAlign:'left',textBaseline:'alphabetic',save:vi.fn(),restore:vi.fn(),
            measureText:vi.fn((text:string)=>{
                const size=Number(/^400 ([\d.e+-]+)px/u.exec(canvas.context.font)?.[1]??10),width=text.length*size*.5;
                const left=canvas.context.textAlign==='center'?width/2:canvas.context.textAlign==='right'?width:0;
                return {width,actualBoundingBoxLeft:left-1,actualBoundingBoxRight:width-left-1,actualBoundingBoxAscent:size*.45,actualBoundingBoxDescent:size*.45};
            }),
            drawImage: vi.fn(),
            // 生命周期用例的普通已解码图为不透明底；透明准入另用显式原像素fixture。
            getImageData: vi.fn(() => ({data: opaqueAlphaPixels(canvas.width,canvas.height)})),
            putImageData: vi.fn(),
        },
        getContext: vi.fn(() => nullContext ? null : canvas.context),
        toDataURL: vi.fn(() => 'data:image/png;base64,translated'),
    };
    return canvas;
}

function makeCanvas() {
    const canvas = createCanvasStub();
    canvases.push(canvas);
    return canvas;
}

const sendMessage = vi.fn();
const runtime: {sendMessage: typeof sendMessage; lastError?: {message: string}} = {sendMessage};
const lines = [{text: 'Hello', bbox: {x0: 3, y0: 3, x1: 29, y1: 13}}];
const selection = {left: 0, top: 0, width: 20, height: 10, viewportWidth: 40, viewportHeight: 20};

async function flushMicrotasks() { for (let index = 0; index < 8; index += 1) await Promise.resolve(); }

function ordinaryAlphaCanvas(width:number,height:number,pixels:ReturnType<typeof opaqueAlphaPixels>,configure?:(canvas:ReturnType<typeof createCanvasStub>)=>void) {
    imageOptions.push({width,height});
    vi.stubGlobal('document',{createElement:vi.fn(()=>{
        const canvas=makeCanvas();canvas.context.getImageData.mockReturnValue({data:pixels});configure?.(canvas);return canvas;
    })});
}
function opaqueAlphaPixels(width:number,height:number,alpha=255) {
    const pixels=new Uint8ClampedArray(width*height*4);
    for(let offset=0;offset<pixels.length;offset+=4)pixels.set([255,250,230,alpha],offset);
    return pixels;
}
function ordinaryFitFixture(configure?:(canvas:ReturnType<typeof createCanvasStub>)=>void,lineOptions:Partial<ImageTextRegion>={},text='FIT') {
    const pixels=opaqueAlphaPixels(200,80);pixels.set([17,53,191,96],(30*200+62)*4);
    ordinaryAlphaCanvas(200,80,pixels,configure);
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'ORIGINAL',bbox:{x0:20,y0:20,x1:180,y1:50},fontSize:30,...lineOptions}]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:[text]}:undefined));
}

beforeEach(() => {
    vi.resetAllMocks();
    prepareRareFont.mockResolvedValue(undefined);
    mocks.encode.mockResolvedValue('data:image/png;base64,translated');
    mocks.sampleManga.mockReturnValue([{color:'rgb(255,255,255)',uniform:false}]);
    imageOptions.length = 0;
    images.length = 0;
    canvases.length = 0;
    nullContext = false;
    runtime.lastError = undefined;
    mocks.recognize.mockResolvedValue(lines);
    mocks.mangaRecognize.mockResolvedValue(lines);
    mocks.inpaint.mockImplementation((pixels, _width, _height, _lines, inPlace) => inPlace ? pixels : new Uint8ClampedArray(pixels));
    mocks.prewarm.mockResolvedValue(undefined);
    mocks.background.mockReturnValue('rgb(240,240,240)');
    sendMessage.mockImplementation((message, callback) => {
        callback(message.type === 'fluentReadImageTranslateTexts' ? {success: true, translations: ['你好']} : undefined);
    });
    vi.stubGlobal('Image', TestImage);
    vi.stubGlobal('document', {createElement: vi.fn(() => makeCanvas())});
    vi.stubGlobal('chrome', {runtime});
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('普通译图保留原文字体度量，并使用本次译文语言绘制',async()=>{
    const measurements:Array<[string,string]>=[];
    vi.stubGlobal('document',{createElement:()=>{
        const canvas=makeCanvas(),measure=canvas.context.measureText.getMockImplementation()!;
        canvas.context.measureText.mockImplementation(text=>{
            measurements.push([text,canvas.lang]);
            return measure(text);
        });
        return canvas;
    }});
    mocks.draw.mockImplementation(()=>expect(canvases[0].lang).toBe('ja'));
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
        ? {success:true,translations:['直進'],targetLanguage:'ja'}:undefined));
    const result=await translateImageInOffscreen('localized-image','en','Page');
    expect(measurements).toContainEqual(['Hello','']);
    expect(mocks.draw).toHaveBeenCalledOnce();
    expect(result.lines[0]).toMatchObject({sourceText:'Hello',text:'直進'});
});

it('漫画先采集原文字形，再以同一译文语言排版和绘制图块',async()=>{
    mocks.mangaRecognize.mockResolvedValue([{...lines[0],fontSize:10}]);
    mocks.repair.mockImplementation(async pixels=>pixels);
    mocks.sampleManga.mockImplementation(()=>{
        expect(canvases[0].lang).toBe('');
        return [{color:'rgb(255,255,255)',uniform:false}];
    });
    mocks.mangaDraw.mockImplementation(()=>expect(canvases[0].lang).toBe('zh-Hant'));
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
        ? {success:true,translations:['直行'],targetLanguage:'zh-Hant'}:undefined));
    const result=await translateImageInOffscreen('localized-manga','en','Page',undefined,undefined,true);
    expect(mocks.sampleManga).toHaveBeenCalledOnce();
    expect(mocks.mangaDraw).toHaveBeenCalledOnce();
    expect(result.lines[0]).toMatchObject({sourceText:'Hello',text:'直行'});
});

it.each([false, true])('等待扩展字形时还未开始度量或清字，cancelled=%s', async cancelled => {
    const controller = new AbortController();
    let announcePreparation!: () => void;
    let finishPreparation!: () => void;
    const started = new Promise<void>(resolve => { announcePreparation = resolve; });
    prepareRareFont.mockImplementationOnce(() => {
        announcePreparation();
        return new Promise<void>(resolve => { finishPreparation = resolve; });
    });
    sendMessage.mockImplementation((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
        ? {success: true, translations: ['𠀀']} : undefined));
    const result = translateImageInOffscreen('rare-han-image', 'en', 'Page', controller.signal);
    await started;
    expect(prepareRareFont).toHaveBeenCalledExactlyOnceWith(controller.signal);
    expect(canvases).toHaveLength(0);
    expect(mocks.inpaint).not.toHaveBeenCalled();
    if (cancelled) controller.abort();
    finishPreparation();
    if (cancelled) {
        await expect(result).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.draw).not.toHaveBeenCalled();
        expect(canvases).toHaveLength(0);
    } else {
        const rendered = await result;
        expect(rendered.lines[0]).toMatchObject({text: '𠀀', sourceText: 'Hello'});
        expect(mocks.draw.mock.calls[0][1]).toBe('𠀀');
    }
});

it.each([false,true])('倾斜原字在清字前核对并传到对应绘制入口，manga=%s',async manga=>{
    const p=page(),source={...word(p),fontSize:21},before=structuredClone(source),pixels=p.pixels.slice();
    ordinaryAlphaCanvas(p.width,p.height,p.pixels,canvas=>canvas.context.measureText.mockImplementation(()=>({width:600,actualBoundingBoxLeft:0,actualBoundingBoxRight:600,actualBoundingBoxAscent:105,actualBoundingBoxDescent:0})));
    if(manga){
        mocks.mangaRecognize.mockResolvedValueOnce([source]);mocks.repair.mockImplementationOnce(async pixels=>pixels);
        const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/mangaRendering')>('@/src/features/image-translation/services/mangaRendering');mocks.sampleManga.mockImplementationOnce(actual.sampleMangaBackgrounds);
    }else mocks.mangaRecognize.mockResolvedValueOnce([source]);
    const result=await translateImageInOffscreen('oriented-source','en','Page',undefined,'oriented-source',manga);
    const geometry=manga?mocks.mangaDraw.mock.calls[0][6][0].sourceTypography:mocks.draw.mock.calls[0][13];
    expect(geometry.sourceText).toBe('SOURCE');expect(geometry.radians).toBeCloseTo(-Math.PI/36,2);expect(geometry.owner.bbox).toEqual(source.bbox);
    const size=manga?mocks.mangaDraw.mock.calls[0][6][0].sourceFontSize:mocks.draw.mock.calls[0][7];expect(size).toBeGreaterThan(19);expect(size).toBeLessThan(22);
    const repair=manga?mocks.repair:mocks.inpaint;expect(repair.mock.calls[0][3][0]).toMatchObject({text:'你好',bbox:source.bbox,fontSize:21});
    expect(canvases[0].context.measureText.mock.invocationCallOrder.at(-1)!).toBeLessThan(repair.mock.invocationCallOrder[0]);
    expect(source).toEqual(before);expect(p.pixels).toEqual(pixels);expect(manga?result.mangaPatches:result.image).toBeTruthy();
});

describe('旋转窄标签先预检完整译文再清字',()=>{
    const bbox={x0:42,y0:15,x1:64,y1:125};
    const source:MangaRegion={text:'OPEN PANEL',fontSize:22,bbox,sourceBoxes:[bbox],quarterTurn:1,textAlign:'center'};
    function prepare(manga:boolean,translation:string,recognition:MangaRegion[]= [source],targetLanguage?:string){
        imageOptions.push({width:180,height:150});
        mocks.mangaRecognize.mockResolvedValueOnce(recognition);
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
            ?{success:true,translations:recognition.map((_,index)=>index===0?translation:'下一页'),targetLanguage}:undefined));
        return ()=>translateImageInOffscreen('spine','en','Page',undefined,'rotate',manga,'paddle');
    }
    it.each([false,true])('字形可完整顺原方向放回后才清理紧框，manga=%s',async manga=>{
        const result=await prepare(manga,'面板',[source],'zh-Hans')();
        const repair=manga?mocks.repair:mocks.inpaint;
        expect(repair.mock.calls[0][3]).toEqual([{...source,text:'面板'}]);
        expect(canvases[0].lang).toBe('zh-Hans');
        expect(canvases[0].context.measureText.mock.invocationCallOrder.at(-1)!).toBeLessThan(repair.mock.invocationCallOrder[0]);
        expect(result.lines[0].renderSkipped).toBeUndefined();
        expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        if(!manga){
            expect(mocks.draw.mock.calls[0].slice(1,6)).toEqual(['面板',42,15,22,110]);
            expect(mocks.draw.mock.calls[0][13].radians).toBe(-Math.PI/2);
        }else expect(mocks.mangaDraw).toHaveBeenCalledOnce();
    });
    it.each([true,false])('只在实际恢复旋转笔画后取消漫画均匀填色，restored=%s',async restored=>{
        const run=prepare(true,'面板');
        mocks.sampleManga.mockReturnValueOnce([{uniform:true,color:'rgb(32,34,49)'}]);
        mocks.repair.mockReset().mockImplementationOnce(async(pixels,_w,_h,_regions,_signal,_prepare,_progress,backgrounds,options)=>{
            expect(backgrounds[0].uniform).toBe(true);
            expect(options.onRotatedLabelRestored).toBeTypeOf('function');
            if(restored)options.onRotatedLabelRestored(0);
            return pixels;
        });
        await run();
        expect(mocks.mangaDraw.mock.calls[0][6][0]).toMatchObject({uniform:!restored,color:'rgb(32,34,49)'});
    });
    it.each([
        [false,'长译文'.repeat(50)],
        [true,'第一行\n第二行'],
        [true,'太长'.repeat(200)],
    ] as const)('全文在紧框内无法保持一行可读时留在文字面板，manga=%s',async(manga,translation)=>{
        const result=await prepare(manga,translation)();
        expect(result.lines[0]).toMatchObject({text:translation,sourceText:source.text,renderSkipped:true});
        expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
        expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
        expect(canvases).toHaveLength(1);
        expect(canvases[0]).toMatchObject({width:0,height:0});
    });
    it('原样保留的粗框仍阻止相邻译文擦盖，远处正常绘制',async()=>{
        const coarse:MangaRegion={text:'COARSE',fontSize:22,bbox:{x0:25,y0:10,x1:67,y1:125},preserveSource:true};
        const near:MangaRegion={text:'NEAR',fontSize:8,bbox:{x0:68,y0:20,x1:94,y1:28}};
        const far:MangaRegion={text:'FAR',fontSize:10,bbox:{x0:108,y0:35,x1:164,y1:46}};
        const result=await prepare(false,'粗略',[coarse,near,far])();
        expect(result.lines.map(r=>r.renderSkipped===true)).toEqual([true,true,false]);
        expect(mocks.inpaint.mock.calls[0][3].map((r:ImageTextRegion)=>r.bbox)).toEqual([far.bbox]);
    });
    it('稀有字先等待可用字体，首个预检画布无法创建时释放资源',async()=>{
        nullContext=true;
        await expect(prepare(false,'𠀀')()).rejects.toThrow('浏览器不支持图片处理');
        expect(prepareRareFont).toHaveBeenCalledOnce();
        expect(canvases[0]).toMatchObject({width:0,height:0});
        expect(mocks.inpaint).not.toHaveBeenCalled();
    });
    it('透明保护改变旋转标签的物理空间时保留该页原图',async()=>{
        const run=prepare(false,'面板');
        imageOptions.pop();
        const pixels=opaqueAlphaPixels(180,150);
        for(let y=64;y<67;y++)for(let x=53;x<55;x++)pixels.set([17,53,191,0],(y*180+x)*4);
        ordinaryAlphaCanvas(180,150,pixels);
        const result=await run();
        expect(result).toMatchObject({imageUnchanged:true,lines:[{sourceText:source.text,text:'面板',renderSkipped:true}]});
        expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
    });
    it.each([false,true])('过长标签不耗尽另一条短标签的预检额度，manga=%s',async manga=>{
        const box={x0:108,y0:15,x1:131,y1:125};
        const short:MangaRegion={text:'READ MAP',fontSize:23,bbox:box,sourceBoxes:[box],quarterTurn:-1,textAlign:'center'};
        const long='这段译文在文字面板内查看'.repeat(16);
        const result=await prepare(manga,long,[source,short])();
        expect(result.lines.map(line=>[line.text,line.renderSkipped===true])).toEqual([[long,true],['下一页',false]]);
        const measures=canvases[0].context.measureText.mock.calls;
        expect(measures.filter(([text])=>text===long)).toHaveLength(1);
        expect(measures.length).toBeLessThan(80);
        const repair=manga?mocks.repair:mocks.inpaint;
        expect(repair.mock.calls[0][3]).toEqual([{...short,text:'下一页'}]);
    });
    it('一行宽度足够但字形厚度低于可读字号时仍保留原图',async()=>{
        const thin={...bbox,x1:bbox.x0+8};
        const result=await prepare(false,'面板',[{...source,bbox:thin,sourceBoxes:[thin],fontSize:8}])();
        expect(result).toMatchObject({imageUnchanged:true,lines:[{text:'面板',renderSkipped:true}]});
        expect(mocks.inpaint).not.toHaveBeenCalled();
    });
});

it.each(['gradient','flat'])('普通图%s源色沿用旧绘字框和清字框，字号采用真实墨迹',async kind=>{
    const width=240,height=120,pixels=new Uint8ClampedArray(width*height*4),source={text:'SOURCE',bbox:{x0:40,y0:40,x1:160,y1:64},...(kind==='gradient'?{textAlign:'right' as const}:{})};
    for(let y=0;y<height;y++)for(let x=0;x<width;x++)pixels.set(kind==='gradient'?[30+x*.2,40+y*.1,70,255]:[20,30,50,255],(y*width+x)*4);
    for(let y=45;y<60;y++)for(let x=50;x<100;x++)pixels.set([245,245,250,255],(y*width+x)*4);
    ordinaryAlphaCanvas(width,height,pixels);mocks.mangaRecognize.mockResolvedValueOnce([source]);
    const result=await translateImageInOffscreen('gradient-style','en','Page');expect(result.image).toBeTruthy();
    const observedSize=(50/(6*50-2)*100+15/90*100)/2;
    expect(drawArguments()).toEqual(['你好',38,36,124,32,kind==='gradient'?'rgb(240,240,240)':'rgb(20,30,50)',observedSize,kind==='gradient'?'right':'left',undefined,'rgb(245,245,250)',kind==='gradient'?'#111827':undefined,{x0:50,y0:45,x1:100,y1:60}]);
    expect(mocks.inpaint.mock.calls[0][3][0].bbox).toEqual(source.bbox);
});

it('漫画源字号在修补前用原文字观察，译文长度与源框/清字字号保持独立',async()=>{
    const width=240,height=120,pixels=new Uint8ClampedArray(width*height*4).fill(255),bbox={x0:40,y0:40,x1:160,y1:64},source={text:'SOURCE',bbox,fontSize:24,sourceBoxes:[bbox]},before=structuredClone(source);
    for(let y=45;y<60;y++)for(let x=50;x<100;x++)pixels.set([25,48,75,255],(y*width+x)*4);
    ordinaryAlphaCanvas(width,height,pixels);mocks.mangaRecognize.mockResolvedValueOnce([source]);mocks.repair.mockImplementationOnce(async pixels=>pixels);
    const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/mangaRendering')>('@/src/features/image-translation/services/mangaRendering');mocks.sampleManga.mockImplementationOnce(actual.sampleMangaBackgrounds);
    const result=await translateImageInOffscreen('source-size','en','Page',undefined,'source-size',true);
    expect(result.mangaPatches).toBeDefined();expect(mocks.sampleManga.mock.calls[0][3][0].text).toBe('SOURCE');expect(mocks.sampleManga.mock.calls[0][4]).toBe(canvases[0].context);
    expect(mocks.mangaDraw.mock.calls[0][6][0].sourceFontSize).toBeCloseTo((50/(6*50-2)*100+15/90*100)/2);
    expect(mocks.mangaDraw.mock.calls[0][4][0]).toMatchObject({text:'你好',fontSize:24,bbox,sourceBoxes:[bbox]});
    expect(mocks.repair.mock.calls[0][3][0]).toMatchObject({fontSize:24,bbox,sourceBoxes:[bbox]});expect(source).toEqual(before);
    expect(canvases[0].context.getImageData).toHaveBeenCalledOnce();expect(mocks.sampleManga.mock.invocationCallOrder[0]).toBeLessThan(mocks.repair.mock.invocationCallOrder[0]);
});

it('漫画修补模型资源失败时回退确定性清字，非资源错误或已取消时继续抛出',async()=>{
    const {MangaModelAssetError}=await import('@/src/features/image-translation/services/mangaOcrAssets');
    const source={text:'SOURCE',bbox:{x0:40,y0:40,x1:160,y1:64},fontSize:24,sourceBoxes:[{x0:40,y0:40,x1:160,y1:64}]};
    const makePixels=()=>new Uint8ClampedArray(240*120*4).fill(255);
    // 1. 复杂背景模型下载失败时回退确定性 inpaintTextRegions 并正常渲染译文
    ordinaryAlphaCanvas(240,120,makePixels());
    mocks.mangaRecognize.mockResolvedValueOnce([source]);
    mocks.sampleManga.mockReturnValueOnce([{uniform:false,color:'rgb(255,255,255)'}]);
    mocks.repair.mockRejectedValueOnce(new MangaModelAssetError('LaMa 下载超时'));
    const fallbackPixels=makePixels();
    mocks.inpaint.mockReturnValueOnce(fallbackPixels);
    const complexResult=await translateImageInOffscreen('asset-fallback-complex','en','Page',undefined,'asset-fallback-complex',true);
    expect(complexResult.mangaPatches).toBeDefined();
    expect(mocks.inpaint).toHaveBeenCalledOnce();
    expect(mocks.mangaDraw).toHaveBeenCalledOnce();
    // 2. 全均匀背景在修补抛出资产错误时跳过确定性复杂清字，仍正常出图
    mocks.inpaint.mockClear();mocks.mangaDraw.mockClear();
    ordinaryAlphaCanvas(240,120,makePixels());
    mocks.mangaRecognize.mockResolvedValueOnce([source]);
    mocks.sampleManga.mockReturnValueOnce([{uniform:true,color:'rgb(255,255,255)'}]);
    mocks.repair.mockRejectedValueOnce(new MangaModelAssetError('LaMa 下载超时'));
    const uniformResult=await translateImageInOffscreen('asset-fallback-uniform','en','Page',undefined,'asset-fallback-uniform',true);
    expect(uniformResult.mangaPatches).toBeDefined();
    expect(mocks.inpaint).not.toHaveBeenCalled();
    expect(mocks.mangaDraw).toHaveBeenCalledOnce();
    // 3. 普通运行错误继续抛出
    ordinaryAlphaCanvas(240,120,makePixels());
    mocks.mangaRecognize.mockResolvedValueOnce([source]);
    mocks.sampleManga.mockReturnValueOnce([{uniform:false,color:'rgb(255,255,255)'}]);
    mocks.repair.mockRejectedValueOnce(new Error('GPU boom'));
    await expect(translateImageInOffscreen('asset-rethrow-generic','en','Page',undefined,'asset-rethrow-generic',true)).rejects.toThrow('GPU boom');
    // 4. 已取消时即使收到资产错误也继续抛出
    const abort=new AbortController();
    ordinaryAlphaCanvas(240,120,makePixels());
    mocks.mangaRecognize.mockResolvedValueOnce([source]);
    mocks.sampleManga.mockReturnValueOnce([{uniform:false,color:'rgb(255,255,255)'}]);
    mocks.repair.mockImplementationOnce(async()=>{abort.abort();throw new MangaModelAssetError('aborted asset');});
    await expect(translateImageInOffscreen('asset-rethrow-aborted','en','Page',abort.signal,'asset-rethrow-aborted',true)).rejects.toThrow('aborted asset');
});

it.each(['clear','art','retained','retained-physical','far-retained','fits','wrap'] as const)('普通图源色与空白行高的实际编排：%s',async mode=>{
    const width=240,height=120,pixels=new Uint8ClampedArray(width*height*4).fill(255);
    for(let y=45;y<60;y++)for(let x=50;x<100;x++)pixels.set([25,48,75,255],(y*width+x)*4);
    if(mode==='art')pixels.set([220,30,60,255],(25*width+50)*4);
    const source={text:'SOURCE',bbox:{x0:40,y0:40,x1:160,y1:64}};
    const retained={text:'CONTROL',bbox:{x0:40,y0:20,x1:150,y1:24}};
    const physical={...retained,bbox:{x0:180,y0:90,x1:220,y1:100},sourceBoxes:[retained.bbox]};
    const rows=mode==='retained'?[source,retained]:mode==='retained-physical'?[source,physical]
        :mode==='far-retained'?[source,{...retained,bbox:{x0:180,y0:90,x1:220,y1:100}}]:[source],before=pixels.slice();
    const target=mode==='fits'?'一':mode==='wrap'?'这是一句需要换行的完整译文':'你好';
    ordinaryAlphaCanvas(width,height,pixels,canvas=>canvas.context.measureText.mockImplementation(()=>{
        const reference=canvas.context.font.includes('100px Arial');
        return {width:reference?250:mode==='wrap'?300:96,actualBoundingBoxLeft:0,actualBoundingBoxRight:reference?250:mode==='wrap'?300:96,
            actualBoundingBoxAscent:reference?50:mode==='fits'?20:40,actualBoundingBoxDescent:reference?0:mode==='fits'?4:8};
    }));
    mocks.mangaRecognize.mockResolvedValueOnce(rows);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:message.texts.map((text:string)=>text==='SOURCE'?target:text)}:undefined));
    const result=await translateImageInOffscreen('source-style','en','Page');expect(result.image).toBeTruthy();
    expect(mocks.draw).toHaveBeenCalledOnce();
    const expanded=mode==='clear'||mode==='far-retained';
    expect(drawArguments()).toEqual([target,38,expanded?25:36,124,expanded?54:32,'rgb(255,255,255)',48,'left',undefined,'rgb(25,48,75)']);
    expect(mocks.inpaint.mock.calls[0][3][0].bbox).toEqual(source.bbox);expect(pixels).toEqual(before);
    expect(result.lines.find(line=>line.sourceText==='SOURCE')).not.toHaveProperty('renderSkipped');
});

it.each(['flat','gradient'] as const)('竖排原色沿用居中和原有绘字范围，不借横排单行高度规则扩框：%s',async background=>{
    const width=120,height=140,pixels=new Uint8ClampedArray(width*height*4).fill(255);
    if(background==='gradient')for(let y=0;y<height;y++)for(let x=0;x<width;x++)pixels.set([30+x*.2,40+y*.1,70,255],(y*width+x)*4);
    const ink=background==='gradient'?[245,245,250,255]:[25,48,75,255];
    for(let y=35;y<80;y++)for(let x=45;x<60;x++)pixels.set(ink,(y*width+x)*4);
    const source={text:'風',bbox:{x0:40,y0:20,x1:64,y1:100},vertical:true as const},before=pixels.slice();
    ordinaryAlphaCanvas(width,height,pixels);mocks.mangaRecognize.mockResolvedValueOnce([source]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['风']}:undefined));
    const result=await translateImageInOffscreen('vertical-source-style','ja','Page');
    expect(result.image).toBeTruthy();expect(mocks.draw).toHaveBeenCalledOnce();
    expect(drawArguments()).toEqual(background==='gradient'
        ?['风',37,18,30,84,'rgb(240,240,240)',Infinity,'center',undefined,'rgb(245,245,250)','#111827']
        :['风',37,18,30,84,'rgb(255,255,255)',Infinity,'center',undefined,'rgb(25,48,75)']);
    expect(mocks.inpaint.mock.calls[0][3][0].bbox).toEqual(source.bbox);expect(pixels).toEqual(before);
});

it.each(['flat','gradient'])('竖排%s源色保持居中和原清字范围，不套横排字号估计',async kind=>{
    const width=240,height=160,pixels=new Uint8ClampedArray(width*height*4),source={text:'天地玄黄',vertical:true as const,fontSize:24,bbox:{x0:80,y0:30,x1:110,y1:120}};
    for(let y=0;y<height;y++)for(let x=0;x<width;x++)pixels.set(kind==='gradient'?[30+x*.2,40+y*.1,70,255]:[20,30,50,255],(y*width+x)*4);
    for(let y=38;y<112;y++)for(let x=86;x<102;x++)pixels.set([245,245,250,255],(y*width+x)*4);
    ordinaryAlphaCanvas(width,height,pixels);mocks.mangaRecognize.mockResolvedValueOnce([source]);
    const result=await translateImageInOffscreen('vertical-style','ja','Page');expect(result.image).toBeTruthy();
    expect(mocks.draw.mock.calls[0][7]).toBe(Infinity);expect(mocks.draw.mock.calls[0][8]).toBe('center');expect(mocks.draw.mock.calls[0][10]).toBe('rgb(245,245,250)');
    expect(mocks.draw.mock.calls[0][11]).toBe(kind==='gradient'?'#111827':undefined);expect(mocks.inpaint.mock.calls[0][3][0].bbox).toEqual(source.bbox);
});

it.each([128,255])('普通图外周alpha=%s时保护原孔RGBA与明确matte，完整译文在单个无孔框内绘制',async backgroundAlpha=>{
    const width=64,height=48,pixels=opaqueAlphaPixels(width,height,backgroundAlpha);
    const holes=[{x0:24,y0:15,x1:26,y1:20,rgba:[17,53,191,0]},{x0:38,y0:20,x1:40,y1:24,rgba:[255,250,230,96]}];
    for(const hole of holes)for(let y=hole.y0;y<hole.y1;y++)for(let x=hole.x0;x<hole.x1;x++)pixels.set(hole.rgba,(y*width+x)*4);
    const before=pixels.slice(),line={text:'ORIGINAL',bbox:{x0:8,y0:10,x1:56,y1:30},fontSize:20},translation='完整翻译不得裁掉';
    ordinaryAlphaCanvas(width,height,pixels);mocks.mangaRecognize.mockResolvedValueOnce([line]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:[translation]}:undefined));
    const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/inpainting')>('@/src/features/image-translation/services/inpainting');
    mocks.inpaint.mockImplementation(actual.inpaintTextRegions);
    const result=await translateImageInOffscreen('ordinary-alpha','en','Page');
    expect(result.lines).toMatchObject([{sourceText:'ORIGINAL',text:translation}]);expect(mocks.draw).toHaveBeenCalledOnce();
    const [,text,x,y,w,h]=mocks.draw.mock.calls[0];expect(text).toBe(translation);
    expect(x).toBeGreaterThanOrEqual(6);expect(y).toBeGreaterThanOrEqual(6);expect(x+w).toBeLessThanOrEqual(58);expect(y+h).toBeLessThanOrEqual(34);
    for(const hole of holes)expect(x+w<=hole.x0||x>=hole.x1||y+h<=hole.y0||y>=hole.y1).toBe(true);
    for(let y=0;y<height;y++)for(let x=0;x<width;x++){
        const hole=holes.find(h=>x>=h.x0&&x<h.x1&&y>=h.y0&&y<h.y1),offset=(y*width+x)*4;
        expect(Array.from(pixels.subarray(offset,offset+4))).toEqual(hole?Array.from(before.subarray(offset,offset+4)):[255,250,230,backgroundAlpha]);
    }
    expect(canvases[0].context.getImageData).toHaveBeenCalledOnce();expect(canvases[0].context.putImageData).toHaveBeenCalledOnce();expect(mocks.encode).toHaveBeenCalledOnce();
    expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
});

it('普通opaque图沿用原修补和原绘字坐标，不因alpha保护增加裁剪或改译文',async()=>{
    const pixels=opaqueAlphaPixels(64,48),line={text:'ORIGINAL',bbox:{x0:8,y0:10,x1:56,y1:30},fontSize:20};
    ordinaryAlphaCanvas(64,48,pixels);mocks.mangaRecognize.mockResolvedValueOnce([line]);
    await translateImageInOffscreen('ordinary-opaque','en','Page');
    expect(drawArguments()).toEqual(['你好',6,6,52,28,'rgb(240,240,240)',24,'left']);
    const {pixels: backdrop, width, height, remaining} = mocks.draw.mock.calls[0][14];
    expect(backdrop === pixels).toBe(true);
    expect([width,height,remaining]).toEqual([64,48,8192]);
    expect(mocks.inpaint).toHaveBeenCalledWith(pixels,64,48,[{...line,text:'你好'}],true);
});

it.each([
    {name:'非有限字号',options:{fontSize:NaN}},
    {name:'图外合并框但源框在图内',options:{bbox:{x0:100,y0:12,x1:120,y1:30},sourceBoxes:[{x0:12,y0:12,x1:40,y1:30}]}},
    {name:'图下合并框但源框在图内',options:{bbox:{x0:12,y0:100,x1:40,y1:120},sourceBoxes:[{x0:12,y0:12,x1:40,y1:30}]}},
])('普通图$name不发布擦除后无法完整绘字的结果',async({options})=>{
    ordinaryAlphaCanvas(64,48,opaqueAlphaPixels(64,48));
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'ORIGINAL',fontSize:20,bbox:{x0:12,y0:12,x1:40,y1:30},...options}]);
    const result=await translateImageInOffscreen('invalid-write-footprint','en','Page');
    expect(result).toMatchObject({image:'',imageUnchanged:true,lines:[{sourceText:'ORIGINAL',text:'你好',renderSkipped:true}]});
    expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
    expect(canvases[0].context.putImageData).not.toHaveBeenCalled();
});

it('普通图无字号元数据时透明完整预检沿用原框高度，不引入猜测字号',async()=>{
    ordinaryFitFixture(undefined,{fontSize:undefined});
    const result=await translateImageInOffscreen('alpha-fallback-size','en','Page');
    expect(result.image).toBeTruthy();expect(mocks.draw.mock.calls[0][7]).toBe(36);
    expect(mocks.draw.mock.calls[0][9].lines).toEqual(['FIT']);
});

it('普通图完全被已确认透明孔覆盖时原子保留原图和完整译文，不编码部分译图',async()=>{
    const pixels=opaqueAlphaPixels(64,48),line={text:'ORIGINAL',bbox:{x0:8,y0:10,x1:56,y1:30},fontSize:10};
    for(let y=8;y<32;y++)for(let x=6;x<58;x++)pixels.set([0,0,0,0],(y*64+x)*4);
    ordinaryAlphaCanvas(64,48,pixels);mocks.mangaRecognize.mockResolvedValueOnce([line]);
    const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/inpainting')>('@/src/features/image-translation/services/inpainting');
    mocks.inpaint.mockImplementation(actual.inpaintTextRegions);
    const result=await translateImageInOffscreen('ordinary-no-space','en','Page');
    expect(result).toMatchObject({image:'',imageUnchanged:true,lines:[{sourceText:'ORIGINAL',text:'你好',renderSkipped:true}]});
    expect(mocks.draw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
    expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);expect(images[0].src).toBe('');
});

it('普通图后续区域共用alpha布局预算，整页预检失败时不启动修补或绘字',async()=>{
    const width=64,height=150,pixels=opaqueAlphaPixels(width,height);
    const rows=[{text:'FIRST',bbox:{x0:8,y0:10,x1:56,y1:30},fontSize:20},{text:'SECOND',bbox:{x0:8,y0:60,x1:56,y1:80},fontSize:20},{text:'KEEP',bbox:{x0:8,y0:110,x1:56,y1:130},fontSize:20}];
    pixels.set([0,0,0,0],(20*width+28)*4);pixels.set([17,53,191,96],(70*width+28)*4);
    ordinaryAlphaCanvas(width,height,pixels);mocks.mangaRecognize.mockResolvedValueOnce(rows);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['完整第一段','完整第二段','KEEP']}:undefined));
    const imported=await import('@/src/features/image-translation/services/mangaAlphaProtection');
    const actual=await vi.importActual<typeof imported>('@/src/features/image-translation/services/mangaAlphaProtection');
    let shared:{remaining:number}|undefined;
    vi.spyOn(imported,'mangaAlphaClearRects').mockImplementation((protection,bounds,budget)=>{
        if(!shared){shared=budget!;const result=actual.mangaAlphaClearRects(protection,bounds,budget);shared.remaining=0;return result;}
        expect(budget).toBe(shared);return actual.mangaAlphaClearRects(protection,bounds,budget);
    });
    const result=await translateImageInOffscreen('ordinary-alpha-budget','en','Page');
    expect(result).toMatchObject({image:'',imageUnchanged:true});
    expect(result.lines.map(line=>[line.sourceText,line.text,line.renderSkipped===true])).toEqual([['FIRST','完整第一段',true],['SECOND','完整第二段',true],['KEEP','KEEP',false]]);
    expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
    expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);expect(images[0].src).toBe('');
});

it('普通图alpha规划超预算仍保留完整文本，取消在保护修补后仍优先于文本回退',async()=>{
    const line={text:'ORIGINAL',bbox:{x0:8,y0:10,x1:56,y1:30},fontSize:20};
    ordinaryAlphaCanvas(64,48,opaqueAlphaPixels(64,48));mocks.mangaRecognize.mockResolvedValueOnce([{...line,sourceBoxes:Array(8193).fill(line.bbox)}]);
    await expect(translateImageInOffscreen('ordinary-plan-budget','en','Page')).resolves.toMatchObject({image:'',imageUnchanged:true,lines:[{sourceText:'ORIGINAL',text:'你好',renderSkipped:true}]});
    expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();expect(canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
    const pixels=opaqueAlphaPixels(64,48),offset=(20*64+28)*4,controller=new AbortController();pixels.set([17,53,191,96],offset);
    ordinaryAlphaCanvas(64,48,pixels);mocks.mangaRecognize.mockResolvedValueOnce([line]);
    const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/inpainting')>('@/src/features/image-translation/services/inpainting');
    mocks.inpaint.mockImplementation((data,w,h,lines,inPlace,protection)=>{const result=actual.inpaintTextRegions(data,w,h,lines,inPlace,protection);controller.abort();return result;});
    await expect(translateImageInOffscreen('ordinary-alpha-cancel','en','Page',controller.signal)).rejects.toThrow('已取消');
    expect(Array.from(pixels.subarray(offset,offset+4))).toEqual([17,53,191,96]);expect(mocks.draw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
    expect(canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
});

it.each([
    {name:'left',textAlign:'left' as const},{name:'right',textAlign:'right' as const},
    {name:'center',textAlign:'center' as const},{name:'vertical-middle',vertical:true as const},
])('alpha预检按原$name对齐和middle基线验证，负bearing及空行不误丢译文',async options=>{
    ordinaryFitFixture(undefined,options,'AB\n\nCD');
    const result=await translateImageInOffscreen('alpha-bearing','en','Page');
    expect(result.image).toBeTruthy();expect(mocks.draw).toHaveBeenCalledOnce();
    const prepared=mocks.draw.mock.calls[0][9];expect(prepared.lines).toEqual(['AB','','CD']);
    expect(mocks.draw.mock.calls[0][8]).toBe('vertical' in options?'center':options.textAlign);
    expect(canvases[0].context.textBaseline).toBe('middle');
});

it('alpha只校验孔确实改变的行，prepared复用后未受影响行仍用原绘字参数',async()=>{
    const pixels=opaqueAlphaPixels(200,150);pixels.set([17,53,191,96],(30*200+62)*4);ordinaryAlphaCanvas(200,150,pixels);
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'FIRST',bbox:{x0:20,y0:20,x1:180,y1:50},fontSize:30},{text:'SECOND',bbox:{x0:20,y0:100,x1:180,y1:130},fontSize:30}]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['AB','CD']}:undefined));
    const rendering=await import('@/src/features/image-translation/services/rendering');
    const original=await vi.importActual<typeof rendering>('@/src/features/image-translation/services/rendering');
    const layout=vi.spyOn(rendering,'layoutImageTranslationText').mockImplementation(original.layoutImageTranslationText);
    await translateImageInOffscreen('alpha-unchanged-bounds','en','Page');
    expect(layout).toHaveBeenCalledOnce();
    expect(drawArguments()).toHaveLength(9);expect(drawArguments(1)).toHaveLength(8);
    expect([mocks.draw.mock.calls[0][14],mocks.draw.mock.calls[1][14]].every(value=>value===undefined)).toBe(true);
});

it('面积更大的400×6细带不能只凭完整metadata放行，实际字形不fit时保留完整文本',async()=>{
    const pixels=opaqueAlphaPixels(450,60);
    for(let y=12;y<54;y++)for(let x=20;x<412;x++)pixels.set([0,0,0,0],(y*450+x)*4);
    ordinaryAlphaCanvas(450,60,pixels,canvas=>{
        const native=canvas.context.measureText.getMockImplementation()!;
        canvas.context.measureText.mockImplementation(text=>({...native(text),actualBoundingBoxAscent:6,actualBoundingBoxDescent:6}));
    });
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'ORIGINAL',bbox:{x0:10,y0:10,x1:410,y1:50},fontSize:20}]);
    const rendering=await import('@/src/features/image-translation/services/rendering'),original=await vi.importActual<typeof rendering>('@/src/features/image-translation/services/rendering');
    const layout=vi.spyOn(rendering,'layoutImageTranslationText').mockImplementation(original.layoutImageTranslationText);
    const result=await translateImageInOffscreen('alpha-thin-strip','en','Page');
    expect(layout).toHaveBeenCalledOnce();expect(layout.mock.calls[0][1]).toBe(400);expect(layout.mock.calls[0][2]).toBe(5.4);
    expect(result).toMatchObject({image:'',imageUnchanged:true,lines:[{sourceText:'ORIGINAL',text:'你好',renderSkipped:true}]});
    expect(mocks.draw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();expect(canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
});

it.each([
    {name:'missing metrics',change:{actualBoundingBoxAscent:NaN}},
    {name:'inverted horizontal ink',change:{actualBoundingBoxLeft:-20,actualBoundingBoxRight:10}},
    {name:'inverted vertical ink',change:{actualBoundingBoxAscent:-20,actualBoundingBoxDescent:10}},
    {name:'advance over width',change:{width:1000}},
    {name:'left overhang',change:{actualBoundingBoxLeft:200}},
    {name:'right overhang',change:{actualBoundingBoxRight:200}},
    {name:'top overhang',change:{actualBoundingBoxAscent:200}},
    {name:'bottom overhang',change:{actualBoundingBoxDescent:200}},
])('alpha $name 明确回退原图和全译文，不发布裁切glyph',async({change})=>{
    ordinaryFitFixture(canvas=>{
        const native=canvas.context.measureText.getMockImplementation()!;
        canvas.context.measureText.mockImplementation(text=>({...native(text),...change}));
    });
    const rendering=await import('@/src/features/image-translation/services/rendering');
    vi.spyOn(rendering,'layoutImageTranslationText').mockReturnValue({lines:['FIT'],fontSize:10,lineHeight:12});
    const result=await translateImageInOffscreen('alpha-ink-failed','en','Page');
    expect(result).toMatchObject({image:'',imageUnchanged:true,lines:[{sourceText:'ORIGINAL',text:'FIT',renderSkipped:true}]});
    expect(mocks.draw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();expect(canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
});
it.each([
    {name:'empty layout',layout:{lines:[],fontSize:10,lineHeight:12}},
    {name:'nonfinite font',layout:{lines:['FIT'],fontSize:NaN,lineHeight:12}},
    {name:'zero font',layout:{lines:['FIT'],fontSize:0,lineHeight:0}},
    {name:'nonfinite line height',layout:{lines:['FIT'],fontSize:10,lineHeight:NaN}},
    {name:'rows exceed height',layout:{lines:['FIT','FIT','FIT','FIT'],fontSize:10,lineHeight:12}},
])('alpha $name 不以layout best元数据当作fit证明',async({layout})=>{
    ordinaryFitFixture();const rendering=await import('@/src/features/image-translation/services/rendering');
    vi.spyOn(rendering,'layoutImageTranslationText').mockReturnValue(layout);
    await expect(translateImageInOffscreen('alpha-layout-failed','en','Page')).resolves.toMatchObject({image:'',imageUnchanged:true,lines:[{text:'FIT',renderSkipped:true}]});
    expect(mocks.encode).not.toHaveBeenCalled();
});
it.each([true,false])('alpha已知限额和未知异常均保持取消/传播优先，cancel=%s',async cancel=>{
    const controller=new AbortController();ordinaryFitFixture();
    const alpha=await import('@/src/features/image-translation/services/mangaAlphaProtection');
    const error=cancel?new alpha.MangaAlphaProtectionLimitError('limit'):new Error('unexpected alpha failure');
    vi.spyOn(alpha,'mangaAlphaClearRects').mockImplementation(()=>{if(cancel)queueMicrotask(()=>controller.abort());throw error;});
    const result=translateImageInOffscreen('alpha-failure-priority','en','Page',controller.signal);
    if(cancel)await expect(result).rejects.toThrow('已取消');else await expect(result).rejects.toBe(error);
    expect(mocks.encode).not.toHaveBeenCalled();expect(canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
});

describe('Offscreen 图片完整操作生命周期', () => {
    it('漫画绘制拒绝后不编码或返回部分图块，并释放原图与画布',async()=>{
        const error=new Error('漫画透明图案遮挡译文区域，已保留原图');
        mocks.mangaRecognize.mockResolvedValueOnce(lines);
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        mocks.mangaDraw.mockImplementationOnce(()=>{throw error;});
        await expect(translateImageInOffscreen('manga','en','Page',undefined,'manga-flow-failed',true)).rejects.toBe(error);
        expect(mocks.mangaDraw).toHaveBeenCalledOnce();expect(mocks.encode).not.toHaveBeenCalled();
        expect(canvases).toHaveLength(1);expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        expect(images).toHaveLength(1);expect(images[0].src).toBe('');
    });
    it.each(['ru-RU', 'ko', 'ar', 'he'])('漫画 %s 统一采用 PaddleOCR，清字、排版和局部结果使用漫画链路', async sourceLanguage => {
        if (sourceLanguage === 'ko') imageOptions.push({naturalWidth: 0, naturalHeight: 0});
        const controller = new AbortController();
        mocks.mangaRecognize.mockResolvedValueOnce([{...lines[0], fontSize: 10, sourceBoxes: [lines[0].bbox]}]);
        mocks.repair.mockImplementationOnce(async pixels => pixels);
        const result = await translateImageInOffscreen('manga', sourceLanguage, 'Page', controller.signal, 'language-manga', true, 'paddle');
        expect(mocks.mangaRecognize).toHaveBeenCalledWith('manga', sourceLanguage, 32, 16, controller.signal, expect.any(Function), images[0], 'manga');
        expect(mocks.recognize).not.toHaveBeenCalled();expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
        expect(mocks.repair).toHaveBeenCalledOnce();expect(mocks.mangaDraw).toHaveBeenCalledOnce();
        expect(mocks.repair.mock.calls[0][3][0]).toMatchObject({fontSize: 10, sourceBoxes: [lines[0].bbox]});
        expect(result.image).toBe('');expect(result.mangaPatches).toMatchObject({width: 32, height: 16});
        expect(result.lines[0]).toMatchObject({sourceText: 'Hello', text: '你好'});
        expect(images[0].src).toBe('');expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
    });
    it.each(['auto', 'cpu'] as const)('本地后端 %s 在任何图片识别前交给既有客户端', async backend => {
        mocks.mangaRecognize.mockImplementationOnce(async () => {
            expect(mocks.setBackend).toHaveBeenLastCalledWith(backend);
            return [];
        });
        await translateImageInOffscreen('image', 'en', 'Page', undefined, 'backend', false, 'paddle', undefined, backend);
        expect(mocks.setBackend).toHaveBeenCalledWith(backend);
    });
    it('单图选择 PaddleOCR 只替换识别引擎，仍返回完整译图与文本，不启动漫画修补', async () => {
        mocks.mangaRecognize.mockResolvedValue(lines);
        const result=await translateImageInOffscreen('image','en','Page',undefined,'single-paddle',false,'paddle');
        expect(mocks.recognize).not.toHaveBeenCalled();expect(mocks.mangaRecognize).toHaveBeenCalled();
        expect(result.image).toBe('data:image/png;base64,translated');expect(result.mangaPatches).toBeUndefined();
        expect(result.lines[0].sourceText).toBe('Hello');expect(mocks.repair).not.toHaveBeenCalled();
    });

    it.each(['ru-RU','ko-KR','ar','he'])('单图语言模型 %s 在实际识别入口统一使用 PaddleOCR',async sourceLanguage=>{
        mocks.mangaRecognize.mockResolvedValue(lines);
        const result=await translateImageInOffscreen('image',sourceLanguage,'Page',undefined,'single-localized',false,'paddle');
        expect(mocks.mangaRecognize).toHaveBeenCalledExactlyOnceWith('image',sourceLanguage,32,16,undefined,expect.any(Function),images[0],'image');
        expect(mocks.recognize).not.toHaveBeenCalled();
        expect(result.image).toBe('data:image/png;base64,translated');
    });

    it('漫画整段识别走专用模型与局部修补，保留对照并报告准备阶段',async()=>{
        const regions=[{...lines[0],fontSize:10,sourceBoxes:[lines[0].bbox]}];
        mocks.mangaRecognize.mockImplementationOnce(async(_image,_language,_w,_h,_signal,progress)=>{progress('preparing',23);progress('recognizing');return regions;});
        mocks.repair.mockImplementationOnce(async(pixels,_w,_h,_lines,_signal,onPreparing,onRepair)=>{onPreparing();onPreparing(undefined,true);onRepair(1,2);return pixels;});
        const result=await translateImageInOffscreen('manga','en','Page',undefined,'manga-page',true);
        expect(mocks.recognize).not.toHaveBeenCalled();expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
        expect(mocks.mangaDraw).toHaveBeenCalledWith(canvases[0].context,expect.any(Uint8ClampedArray),32,16,[expect.objectContaining({text:'你好',sourceBoxes:regions[0].sourceBoxes})],true,[{color:'rgb(255,255,255)',uniform:false}],undefined);
        expect(mocks.sampleManga.mock.invocationCallOrder[0]).toBeLessThan(mocks.repair.mock.invocationCallOrder[0]);
        expect(mocks.repair.mock.calls[0][7]).toBe(mocks.mangaDraw.mock.calls[0][6]);
        expect(result.lines[0]).toMatchObject({text:'你好',sourceText:'Hello'});
        expect(mocks.encode).toHaveBeenCalledWith(canvases[1],undefined);
        expect(result.image).toBe(''); expect(result.mangaPatches).toMatchObject({width:32,height:16,patches:[{x:1,y:1,width:30,height:14}]});
        expect(canvases[1].context.drawImage).toHaveBeenCalledWith(canvases[0],1,1,30,14,0,0,30,14);expect(canvases[0].toDataURL).not.toHaveBeenCalled();
        expect(sendMessage.mock.calls.filter(([m])=>m.type==='fluentReadImageProgress').map(([m])=>m.stage)).toEqual(['preparing','recognizing','translating','cleaning','preparing','initializing','cleaning','rendering']);
        expect(sendMessage).toHaveBeenCalledWith({type:'fluentReadImageProgress',requestId:'manga-page',stage:'cleaning',progress:50},expect.any(Function));
        expect(images[0].src).toBe('');expect(canvases[0].width).toBe(0);
    });
    it('漫画在原像素拷回前冻结同一保护计划，修补与所有绘字共用而不重新推断',async()=>{
        ordinaryAlphaCanvas(32,16,new Uint8ClampedArray(32*16*4));
        mocks.mangaRecognize.mockResolvedValue([{...lines[0],fontSize:10}]);
        const protection=Object.freeze({originalPixels:true});
        let source:Uint8ClampedArray|undefined;
        mocks.alphaProtection.mockImplementationOnce((pixels,width,height,regions)=>{
            expect([width,height]).toEqual([32,16]);expect(regions[0].text).toBe('你好');
            expect(pixels[0]).toBe(0);source=pixels;return protection;
        });
        mocks.repair.mockImplementationOnce(async(pixels,_w,_h,_regions,_signal,_preparing,_repair,_backgrounds,options)=>{
            expect(pixels).toBe(source);expect(options.protection).toBe(protection);
            return new Uint8ClampedArray(pixels.length).fill(31);
        });
        await translateImageInOffscreen('manga','en','Page',undefined,'shared-protection',true);
        expect(mocks.alphaProtection).toHaveBeenCalledOnce();
        expect(mocks.alphaProtection.mock.invocationCallOrder[0]).toBeLessThan(mocks.repair.mock.invocationCallOrder[0]);
        expect(mocks.mangaDraw.mock.calls[0][1]).toBe(source);expect(source![0]).toBe(31);
        expect(mocks.mangaDraw.mock.calls[0][7]).toBe(protection);
    });
    it('保护计划失败时不启动模型或发布部分译图，并清理原图和画布',async()=>{
        mocks.mangaRecognize.mockResolvedValue([{...lines[0],fontSize:10}]);
        mocks.alphaProtection.mockImplementationOnce(()=>{throw new Error('透明孔保护超出预算');});
        await expect(translateImageInOffscreen('manga','en','Page',undefined,'protection-failed',true)).rejects.toThrow('透明孔保护超出预算');
        expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
        expect(images[0].src).toBe('');expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
    });
    it('漫画修补完成后取消，不能编码或返回迟到译图',async()=>{
        const controller=new AbortController();mocks.mangaRecognize.mockResolvedValue([{...lines[0],fontSize:10}]);
        mocks.repair.mockImplementationOnce(async pixels=>{controller.abort();return pixels;});
        await expect(translateImageInOffscreen('manga','en','',controller.signal,'cancel-manga',true)).rejects.toThrow('已取消');
        expect(canvases[0].toDataURL).not.toHaveBeenCalled();expect(images[0].src).toBe('');
    });
    it.each([true,false])('漫画独占ImageData启用均匀与结果复用，仅独立修补结果在无ImageData构造器时拷回：%s',async reuse=>{
        mocks.mangaRecognize.mockResolvedValue([{...lines[0],fontSize:10}]);
        const input=new Uint8ClampedArray(32*16*4).fill(91),set=vi.spyOn(input,'set');
        vi.stubGlobal('ImageData',undefined);
        vi.stubGlobal('document',{createElement:vi.fn(()=>{
            const canvas=makeCanvas();if(canvases.length===1)canvas.context.getImageData.mockReturnValue({data:input});return canvas;
        })});
        mocks.sampleManga.mockReturnValue([{color:'rgb(255,255,255)',uniform:reuse}]);
        mocks.repair.mockImplementationOnce(async(pixels,_w,_h,_regions,_signal,_preparing,_repair,backgrounds,options)=>{
            expect(pixels).toBe(input);expect(backgrounds[0].uniform).toBe(reuse);expect(options).toEqual({reuseUniformPixels:true,reuseResultPixels:true,protection:undefined});
            if(reuse)return pixels;const result=new Uint8ClampedArray(pixels);result[0]=173;return result;
        });
        await translateImageInOffscreen('manga','en','',undefined,'owned-pixels',true);
        expect(canvases[0].getContext).toHaveBeenCalledWith('2d',{willReadFrequently:true});
        expect(set).toHaveBeenCalledTimes(reuse?0:1);expect(input[0]).toBe(reuse?91:173);
        expect(mocks.mangaDraw.mock.calls[0][1]).toBe(input);
        if(reuse) expect(canvases[0].context.putImageData).not.toHaveBeenCalled();
        else {
            expect(canvases[0].context.putImageData).toHaveBeenCalledOnce();
            expect(canvases[0].context.putImageData).toHaveBeenCalledWith({data:input},0,0,1,1,30,14);
        }
        expect(mocks.encode).toHaveBeenCalledOnce();expect(images[0].src).toBe('');expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
    });
    it('漫画独立修补结果在浏览器支持 ImageData 时零拷贝直传 putImageData 与绘字',async()=>{
        mocks.mangaRecognize.mockResolvedValue([{...lines[0],fontSize:10}]);
        const input=new Uint8ClampedArray(32*16*4).fill(91),set=vi.spyOn(input,'set');
        const createdImageData:Array<{data:Uint8ClampedArray;width:number;height:number}>=[];
        class FakeImageData {
            constructor(public data:Uint8ClampedArray,public width:number,public height:number){createdImageData.push(this);}
        }
        vi.stubGlobal('ImageData',FakeImageData);
        vi.stubGlobal('document',{createElement:vi.fn(()=>{
            const canvas=makeCanvas();if(canvases.length===1)canvas.context.getImageData.mockReturnValue({data:input});return canvas;
        })});
        mocks.sampleManga.mockReturnValue([{color:'rgb(255,255,255)',uniform:false}]);
        let repaired!:Uint8ClampedArray;
        mocks.repair.mockImplementationOnce(async pixels=>{repaired=new Uint8ClampedArray(pixels);repaired[0]=173;return repaired;});
        await translateImageInOffscreen('manga','en','',undefined,'zero-copy-upload',true);
        expect(set).not.toHaveBeenCalled();
        expect(createdImageData).toHaveLength(1);
        expect(createdImageData[0].data).toBe(repaired);
        expect(canvases[0].context.putImageData).toHaveBeenCalledWith(createdImageData[0],0,0,1,1,30,14);
        expect(mocks.mangaDraw.mock.calls[0][1]).toBe(repaired);
    });
    it('漫画模式在发起文本翻译时并行预热 LaMa，普通图片模式不触发预热',async()=>{
        const controller=new AbortController();
        const order:string[]=[];
        mocks.mangaRecognize.mockResolvedValue([{...lines[0],fontSize:10}]);
        mocks.prewarm.mockImplementationOnce(async signal=>{expect(signal).toBe(controller.signal);order.push('prewarm');});
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        sendMessage.mockImplementation((message,callback)=>{
            if(message.type==='fluentReadImageTranslateTexts'){
                order.push('translate');
                callback({success:true,translations:['你好']});
            }else callback(undefined);
        });
        await translateImageInOffscreen('manga','en','',controller.signal,'prewarm-manga',true);
        expect(order).toEqual(['prewarm','translate']);
        mocks.prewarm.mockClear();
        await translateImageInOffscreen('ordinary','en','',controller.signal,'no-prewarm-ordinary',false);
        expect(mocks.prewarm).not.toHaveBeenCalled();
    });
    it.each([false, true])('漫画进度按请求所有权投递，解码宽高可安全回退，带信号=%s', async withSignal => {
        imageOptions.push({naturalWidth: 0, naturalHeight: 0});
        const controller = new AbortController();let notify!: (stage: string, progress?: number) => void;
        mocks.mangaRecognize.mockImplementationOnce(async (_image, _language, width, height, _signal, progress) => {
            expect([width, height]).toEqual([32, 16]);notify = progress;notify('recognizing', 37);
            return [{...lines[0], fontSize: 10}];
        });
        mocks.repair.mockImplementationOnce(async pixels => pixels);
        await translateImageInOffscreen('manga', 'en', '', withSignal ? controller.signal : undefined, 'manga-progress', true);
        const calls = sendMessage.mock.calls.length;controller.abort();notify('recognizing', 98);
        expect(sendMessage).toHaveBeenCalledTimes(calls + (withSignal ? 0 : 1));
    });
    it.each([false, true])('OCR 百分比只在请求仍有效时发出，带取消信号=%s', async withSignal => {
        const controller = new AbortController(); let notify!: (stage: string, percent?: number) => void;
        mocks.mangaRecognize.mockImplementationOnce(async (_image, _source, _w, _h, _signal, progress) => {
            notify = progress; notify('recognizing', 37); return lines;
        });
        await translateImageInOffscreen('image','en','Page',withSignal ? controller.signal : undefined,'progress');
        expect(sendMessage).toHaveBeenCalledWith({type:'fluentReadImageProgress',requestId:'progress',stage:'recognizing',progress:37},expect.any(Function));
        if (withSignal) {
            const calls = sendMessage.mock.calls.length; controller.abort(); notify('recognizing', 98);
            expect(sendMessage).toHaveBeenCalledTimes(calls);
        }
    });

    it('预检和渲染复用同一次解码，阶段通知、完整译文与原尺寸一致并释放资源', async () => {
        const controller = new AbortController();
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        mocks.mangaRecognize.mockImplementationOnce(async (_image, _source, _w, _h, _signal, progress) => {
            progress('recognizing');
            return lines;
        });
        const result = await translateImageInOffscreen('original-image', 'en', 'Page', controller.signal, 'image-1');
        expect(result).toEqual({image: 'data:image/png;base64,translated', lines: [{...lines[0], text: '你好', sourceText: 'Hello', backgroundColor: 'transparent'}]});
        expect(images).toHaveLength(1);
        expect(mocks.mangaRecognize).toHaveBeenCalledWith('original-image', 'en', 32, 16, controller.signal, expect.any(Function), images[0], 'image');
        expect(canvases[0].context.drawImage).toHaveBeenCalledWith(images[0], 0, 0, 32, 16);
        expect(mocks.background).toHaveBeenCalledOnce();
        expect(sendMessage.mock.calls.filter(([message]) => message.type === 'fluentReadImageProgress').map(([message]) => message.stage))
            .toEqual(['recognizing', 'translating', 'rendering']);
        expect(images[0].src).toBe('');
        expect(images[0].onload).toBeNull();
        expect(images[0].onerror).toBeNull();
        expect(canvases[0].width).toBe(0);
        expect(canvases[0].height).toBe(0);
        expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    });

    it.each([[4097, 4096], [8193, 1]])('超预算 %i×%i 图片在 OCR 和翻译前失败', async (width, height) => {
        imageOptions.push({width, height});
        await expect(translateImageInOffscreen('oversized', 'en', 'Page', undefined, 'large')).rejects.toThrow('图片过大');
        expect(mocks.mangaRecognize).not.toHaveBeenCalled();
        expect(sendMessage).not.toHaveBeenCalled();
        expect(canvases).toHaveLength(0);
        expect(images[0].src).toBe('');
    });

    it('竖排区域只留最小边距，普通横排不按段落总高外扩 (#654)', async () => {
        imageOptions.push({width: 900, height: 700});
        mocks.mangaRecognize.mockResolvedValueOnce([
            {text: '第三話', bbox: {x0: 60, y0: 50, x1: 320, y1: 90}},
            {text: '今日は本当に楽しかったね。', bbox: {x0: 598, y0: 101, x1: 762, y1: 290}, vertical: true},
        ]);
        sendMessage.mockImplementation((message, callback) => {
            callback(message.type === 'fluentReadImageTranslateTexts' ? {success: true, translations: ['第三话', '今天真的很开心。']} : undefined);
        });
        const result = await translateImageInOffscreen('manga', 'ja', 'Page');
        expect(result.lines[1]).toMatchObject({text: '今天真的很开心。', vertical: true});
        expect(drawArguments()).toEqual(['第三话', 58, 43, 264, 54, 'rgb(240,240,240)', 48, 'left']);
        expect(drawArguments(1)).toEqual(['今天真的很开心。', 595, 99, 170, 193, 'rgb(240,240,240)', Infinity, 'center']);
        expect(mocks.draw.mock.calls[0][14]===mocks.draw.mock.calls[1][14]).toBe(true);
    });

    it.each(['tesseract', 'paddle'] as const)('%s 普通图片将跨行说明整段送翻译，擦除和字号保持源行粒度', async engine => {
        imageOptions.push({width: 390, height: 300});
        const source = [
            {text: 'Calculate the best filament grouping to minimize', bbox: {x0: 61, y0: 78, x1: 325, y1: 90}},
            {text: 'filament waste. Need to manually place filaments on the', bbox: {x0: 61, y0: 92, x1: 367, y1: 104}},
            {text: 'printer based on slicing results.', bbox: {x0: 62, y0: 106, x1: 227, y1: 118}},
        ];
        mocks.recognize.mockResolvedValue(source); mocks.mangaRecognize.mockResolvedValue(source);
        const result = await translateImageInOffscreen('bambu', 'en', 'Bambu', undefined, 'paragraph', false, engine);
        const request = sendMessage.mock.calls.find(([m]) => m.type === 'fluentReadImageTranslateTexts')![0];
        expect(request.texts).toEqual([source.map(line => line.text).join(' ')]);
        expect(result.lines).toHaveLength(1);
        expect(result.lines[0].sourceText).toBe(request.texts[0]);
        expect(mocks.inpaint.mock.calls[0][3][0].sourceBoxes).toEqual(source.map(line => line.bbox));
        expect(drawArguments()).toEqual(['你好', 59, 76, 310, 44, 'rgb(240,240,240)', 12 * 1.2, 'left']);
        if (engine === 'paddle') expect(mocks.mangaRecognize.mock.calls[0][7]).toBe('image');
    });

    it('Paddle 单图竖排列整段翻译一次，清字仍仅传入原始列框', async () => {
        imageOptions.push({width: 240, height: 200});
        const right = {text: '今日は', bbox: {x0: 90, y0: 20, x1: 102, y1: 120}, vertical: true as const};
        const left = {text: '楽しかった。', bbox: {x0: 76, y0: 21, x1: 88, y1: 120}, vertical: true as const};
        mocks.mangaRecognize.mockResolvedValue([left, right]);
        sendMessage.mockImplementation((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
            ? {success: true, translations: ['今天玩得很开心。']} : undefined));
        const result = await translateImageInOffscreen('vertical', 'ja', 'Page', undefined, 'vertical-image', false, 'paddle');
        expect(sendMessage.mock.calls.find(([message]) => message.type === 'fluentReadImageTranslateTexts')![0].texts)
            .toEqual(['今日は楽しかった。']);
        expect(mocks.inpaint.mock.calls[0][3][0]).toMatchObject({sourceBoxes: [right.bbox, left.bbox], fontSize: 12, vertical: true});
        expect(result.lines).toMatchObject([{text: '今天玩得很开心。', sourceText: '今日は楽しかった。'}]);
        expect(mocks.repair).not.toHaveBeenCalled();
    });

    it.each(['tesseract','paddle'] as const)('%s 日文附属注音保留记录但不独立送译，正文只绘制一次',async engine=>{
        imageOptions.push({width:300,height:300});
        const right={text:'風の音を聞いて',bbox:{x0:100,y0:20,x1:140,y1:240},vertical:true as const};
        const left={text:'小道で待っている',bbox:{x0:30,y0:20,x1:70,y1:240},vertical:true as const};
        const a={text:'かぜ',bbox:{x0:145,y0:22,x1:165,y1:62},vertical:true as const};
        const b={text:'こみち',bbox:{x0:75,y0:22,x1:95,y1:82},vertical:true as const};
        const source=[a,right,b,left],before=structuredClone(source);
        mocks.recognize.mockResolvedValue(source);mocks.mangaRecognize.mockResolvedValue(source);
        const result=await translateImageInOffscreen('ruby','ja','Page',undefined,'ruby-image',false,engine);
        const requests=sendMessage.mock.calls.filter(([message])=>message.type==='fluentReadImageTranslateTexts');
        expect(requests).toHaveLength(1);expect(requests[0][0].texts).toEqual([right.text+left.text]);
        expect(result.lines).toHaveLength(1);expect(result.lines[0].ruby).toEqual([{text:a.text,bbox:a.bbox,fontSize:20},{text:b.text,bbox:b.bbox,fontSize:20}]);
        expect(mocks.draw).toHaveBeenCalledOnce();expect(mocks.inpaint.mock.calls[0][3][0].sourceBoxes).toEqual([right.bbox,a.bbox,left.bbox,b.bbox]);
        expect(source).toEqual(before);expect(mocks.repair).not.toHaveBeenCalled();
    });

    it('允许预算边界图像继续 OCR，natural 尺寸不可用时使用已解码尺寸', async () => {
        imageOptions.push({width: 4096, height: 4096});
        mocks.mangaRecognize.mockRejectedValueOnce(new Error('OCR reached'));
        await expect(translateImageInOffscreen('boundary', 'en', '')).rejects.toThrow('OCR reached');
        expect(mocks.mangaRecognize).toHaveBeenCalledOnce();
        imageOptions.push({naturalWidth: 0, naturalHeight: 0});
        await expect(translateImageInOffscreen('fallback-size', 'en', '')).resolves.toHaveProperty('image');
    });

    it.each([[0, 16], [32, 0], [NaN, 16], [32, 1.5]])('拒绝无效尺寸 %s×%s 并释放图像', async (width, height) => {
        imageOptions.push({width, height});
        await expect(translateImageInOffscreen('invalid', 'en', '')).rejects.toThrow('图片尺寸无效');
        expect(images[0].src).toBe('');
        expect(mocks.mangaRecognize).not.toHaveBeenCalled();
    });

    it('已取消请求不开始解码，解码中取消会清理监听并忽略迟到事件', async () => {
        const preCancelled = new AbortController();
        preCancelled.abort();
        await expect(translateImageInOffscreen('unused', 'en', '', preCancelled.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(images).toHaveLength(0);

        imageOptions.push({mode: 'pending'});
        const controller = new AbortController();
        const operation = translateImageInOffscreen('pending', 'en', '', controller.signal);
        const rejection = expect(operation).rejects.toMatchObject({name: 'AbortError'});
        const lateLoad = images[0].onload!;
        const lateError = images[0].onerror!;
        controller.abort();
        lateLoad();
        lateError();
        await rejection;
        expect(images[0].src).toBe('');
        expect(images[0].onload).toBeNull();
        expect(images[0].onerror).toBeNull();
        expect(mocks.mangaRecognize).not.toHaveBeenCalled();
    });

    it('解码没有事件时按预算超时，清除计时器并终止图片加载', async () => {
        vi.useFakeTimers();
        imageOptions.push({mode: 'pending'});
        const operation = translateImageInOffscreen('pending', 'en', '');
        const rejection = expect(operation).rejects.toThrow('图片解码超时');
        await vi.advanceTimersByTimeAsync(30_000);
        await rejection;
        expect(vi.getTimerCount()).toBe(0);
        expect(images[0].src).toBe('');
        expect(images[0].onload).toBeNull();
    });

    it.each(['error', 'throw'] as const)('解码 %s 路径失败也会清理图像', async mode => {
        imageOptions.push({mode});
        await expect(translateImageInOffscreen('broken', 'en', '')).rejects.toThrow('图片数据无法解码');
        expect(images[0].src).toBe('');
        expect(images[0].onerror).toBeNull();
    });

    it.each([{translations: []}, {translations: ['   ']}])('空缺译文保留原文供核对，不擦除文字或绘制空白 %j', async ({translations}) => {
        sendMessage.mockImplementation((_, callback) => callback({success: true, translations}));
        const result = await translateImageInOffscreen('unchanged', 'en', '');
        expect(result.lines).toEqual([{...lines[0], sourceText: 'Hello', backgroundColor: 'transparent'}]);
        expect(canvases).toHaveLength(0);
    });

    it.each(['tesseract','paddle'] as const)('普通图片 %s 真正空识别时保留原图，不翻译、修补、绘制或分配 Canvas，且释放源图', async engine => {
        mocks.mangaRecognize.mockResolvedValueOnce([]);
        await expect(translateImageInOffscreen('empty', 'en', '',undefined,undefined,false,engine)).resolves.toEqual({image:'',imageUnchanged:true,lines:[]});
        expect(mocks.mangaRecognize).toHaveBeenCalledOnce();
        expect(mocks.mangaRecognize.mock.calls[0][7]).toBe('image');expect(mocks.recognize).not.toHaveBeenCalled();
        expect(sendMessage).not.toHaveBeenCalled();
        expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.repair).not.toHaveBeenCalled();
        expect(mocks.draw).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
        expect(canvases).toHaveLength(0);expect(images).toHaveLength(1);
        expect(images[0].src).toBe('');expect(images[0].onload).toBeNull();expect(images[0].onerror).toBeNull();
    });

    it('原样译文仍返回可复制原文且不分配 Canvas', async () => {
        sendMessage.mockImplementation((_, callback) => callback({success: true, translations: ['Hello']}));
        await expect(translateImageInOffscreen('unchanged', 'en', '')).resolves.toEqual({image: '', imageUnchanged: true, lines: [{...lines[0], sourceText: 'Hello', backgroundColor: 'transparent'}]});
        expect(canvases).toHaveLength(0);
        expect(images.every(image => image.src === '')).toBe(true);
    });

    it('漫画没有检测到文字时保留原图，不发送翻译请求，也不创建译图或修补', async () => {
        mocks.mangaRecognize.mockResolvedValueOnce([]);
        await expect(translateImageInOffscreen('no-text','ja','',undefined,undefined,true)).resolves.toEqual({image:'no-text',lines:[]});
        expect(sendMessage).not.toHaveBeenCalled();expect(canvases).toHaveLength(0);expect(mocks.repair).not.toHaveBeenCalled();
        expect(images[0].src).toBe('');
    });
    it.each([false, true])('漫画已识别但译文无需变化时只返回轻量结果，尺寸回退=%s', async fallback => {
        if (fallback) imageOptions.push({naturalWidth: 0, naturalHeight: 0});
        mocks.mangaRecognize.mockResolvedValueOnce(lines);
        sendMessage.mockImplementation((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts' ? {success: true, translations: ['Hello']} : undefined));
        const result = await translateImageInOffscreen('same-text', 'en', '', undefined, 'unchanged', true);
        expect(result).toMatchObject({image: '', mangaPatches: {width: 32, height: 16, patches: []}, lines: [{sourceText: 'Hello', text: 'Hello'}]});
        expect(canvases).toHaveLength(0);expect(mocks.repair).not.toHaveBeenCalled();expect(images[0].src).toBe('');
    });
    it('漫画局部画布无法创建上下文时不返回半成品并释放所有图像', async () => {
        mocks.mangaRecognize.mockResolvedValueOnce(lines);mocks.repair.mockImplementationOnce(async pixels => pixels);
        vi.stubGlobal('document', {createElement: () => {
            const canvas = makeCanvas();if (canvases.length === 2) canvas.getContext.mockReturnValue(null);return canvas;
        }});
        await expect(translateImageInOffscreen('patch-failed', 'en', '', undefined, 'patch-failed', true)).rejects.toThrow('浏览器不支持图片处理');
        expect(canvases).toHaveLength(2);expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
        expect(images[0].src).toBe('');expect(mocks.encode).not.toHaveBeenCalled();
    });
    it('注入的后台通道承载文字翻译、取消与进度，不再调用原生 runtime（Safari 子 iframe）', async () => {
        let lastError: {message: string} | undefined;
        const injected = {
            get lastError() { return lastError; },
            sendMessage: vi.fn((message: {type: string}, callback: (response: unknown) => void) => {
                if (message.type === 'fluentReadImageTranslateTexts') callback({success: true, translations: ['你好']});
                else callback(undefined);
            }),
        };
        configureImageOffscreenBackgroundRuntime(injected);
        try {
            await expect(translateImageTextsInExtension(['Hello'], 'Page', 'safari-text')).resolves.toEqual({translations: ['你好']});
            expect(injected.sendMessage).toHaveBeenCalledWith(expect.objectContaining({type: 'fluentReadImageTranslateTexts', requestId: 'safari-text'}), expect.any(Function));
            injected.sendMessage.mockImplementationOnce((_message, callback) => {
                lastError = {message: 'Could not establish connection. Receiving end does not exist.'};
                callback(undefined);
                lastError = undefined;
            });
            await expect(translateImageTextsInExtension(['Hello'], 'Page', 'safari-missing')).rejects.toThrow('Receiving end does not exist');
            const controller = new AbortController();
            injected.sendMessage.mockImplementationOnce(() => undefined);
            const pending = translateImageTextsInExtension(['Hello'], 'Page', 'safari-cancel', controller.signal);
            controller.abort();
            await expect(pending).rejects.toMatchObject({name: 'AbortError'});
            expect(injected.sendMessage).toHaveBeenCalledWith({type: 'fluentReadImageCancel', requestId: 'safari-cancel'}, expect.any(Function));
            mocks.recognize.mockResolvedValueOnce([]);
            await translateImageInOffscreen('image', 'en', '', undefined, 'safari-progress').catch(() => undefined);
            expect(injected.sendMessage).toHaveBeenCalledWith(expect.objectContaining({type: 'fluentReadImageProgress', requestId: 'safari-progress'}), expect.any(Function));
            expect(sendMessage).not.toHaveBeenCalled();
        } finally {
            configureImageOffscreenBackgroundRuntime(undefined);
        }
    });

    it('文字翻译失败原因穿过 Offscreen 文本客户端', async () => {
        sendMessage.mockImplementation((_message,callback)=>callback({success:false,error:'model not ready',errorCode:'notDownloaded'}));
        await expect(translateImageTextsInExtension(['Hello'],'Page','model-error')).rejects.toMatchObject({errorCode:'notDownloaded'});
    });

    it('OCR 返回时已取消，不再发送翻译请求', async () => {
        const controller = new AbortController();
        mocks.mangaRecognize.mockImplementation(async () => {controller.abort(); return lines;});
        await expect(translateImageInOffscreen('image', 'en', '', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(sendMessage).not.toHaveBeenCalled();
        expect(images[0].src).toBe('');
    });

    it('翻译等待中取消通知后台，迟到译文不会生成图片', async () => {
        const controller = new AbortController();
        let complete!: (result: unknown) => void;
        sendMessage.mockImplementation((message, callback) => {
            if (message.type === 'fluentReadImageTranslateTexts') complete = callback;
            else callback();
        });
        const operation = translateImageInOffscreen('image', 'en', '', controller.signal, 'cancel-text');
        const rejection = expect(operation).rejects.toMatchObject({name: 'AbortError'});
        await flushMicrotasks();
        controller.abort();
        complete({success: true, translations: ['迟到的译文']});
        await rejection;
        expect(sendMessage.mock.calls.filter(([message]) => message.type === 'fluentReadImageCancel')).toEqual([
            [{type: 'fluentReadImageCancel', requestId: 'cancel-text'}, expect.any(Function)],
        ]);
        expect(canvases).toHaveLength(0);
        expect(images[0].src).toBe('');
    });

    it.each(['render-stage', 'pixel-read', 'inpainting', 'draw-event', 'encoding'] as const)(
        '取消发生在 %s 时不返回生成结果并释放 Canvas', async stage => {
            const controller = new AbortController();
            if (stage === 'render-stage') sendMessage.mockImplementation((message, callback) => {
                if (message.stage === 'rendering') controller.abort();
                callback({success: true, translations: ['你好']});
            });
            if (stage === 'inpainting') mocks.inpaint.mockImplementation(pixels => {controller.abort(); return pixels;});
            if (stage === 'draw-event') mocks.draw.mockImplementation(() => {setTimeout(() => controller.abort(), 0);});
            if (stage === 'encoding') mocks.encode.mockImplementationOnce(async () => {controller.abort(); return 'cancelled-image';});
            if (stage === 'pixel-read') vi.stubGlobal('document', {createElement: () => {
                const canvas = makeCanvas();
                canvas.context.getImageData.mockImplementation(() => {
                    controller.abort(); return {data: new Uint8ClampedArray(32 * 16 * 4)};
                });
                return canvas;
            }});
            await expect(translateImageInOffscreen('image', 'en', '', controller.signal, 'cancel-render')).rejects.toMatchObject({name: 'AbortError'});
            expect(images[0].src).toBe('');
            expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
            if (stage !== 'encoding') expect(mocks.encode).not.toHaveBeenCalled();
            expect(canvases.every(canvas => canvas.toDataURL.mock.calls.length === 0)).toBe(true);
        },
    );

    it('Canvas 不可用时仍清理原图和分配的画布', async () => {
        nullContext = true;
        await expect(translateImageInOffscreen('image', 'en', '')).rejects.toThrow('浏览器不支持图片处理');
        expect(images[0].src).toBe('');
        expect(canvases[0].width).toBe(0);
    });

    it('进度消息发送失败不阻断主链，编码失败也会释放资源', async () => {
        sendMessage.mockImplementation((message, callback) => {
            if (message.type === 'fluentReadImageProgress') throw new Error('page closed');
            callback({success: true, translations: ['你好']});
        });
        mocks.encode.mockRejectedValueOnce(new Error('encode failed'));
        await expect(translateImageInOffscreen('image', 'en', '', undefined, 'progress')).rejects.toThrow('encode failed');
        expect(images[0].src).toBe('');
        expect(canvases[0].width).toBe(0);
    });

    it('普通图片复用独占像素，等待异步编码时保留画布，完成后释放', async () => {
        let finish!: (value: string) => void;
        let started!: () => void;
        const encoding = new Promise<void>(resolve => {started = resolve;});
        mocks.encode.mockImplementationOnce(() => new Promise<string>(resolve => {finish = resolve; started();}));
        const operation = translateImageInOffscreen('image', 'en', '');
        await encoding;
        const canvas = canvases[0];
        const source = canvas.context.getImageData.mock.results[0].value;
        expect(mocks.inpaint).toHaveBeenCalledWith(source.data, 32, 16, expect.any(Array), true);
        expect(canvas.context.putImageData).toHaveBeenCalledWith(source, 0, 0);
        expect(canvas.width).toBe(32);
        expect(mocks.encode).toHaveBeenCalledWith(canvas, undefined);
        expect(canvas.toDataURL).not.toHaveBeenCalled();
        finish('encoded-image');
        await expect(operation).resolves.toHaveProperty('image', 'encoded-image');
        expect([canvas.width, canvas.height]).toEqual([0, 0]);
    });
});

describe('Offscreen 圈选裁剪生命周期', () => {
    it.each([false, true])('圈选 OCR=%s 等待可取消的异步 PNG，不同步压缩或提前开始识别', async withOcr => {
        imageOptions.push({width: 40, height: 20});
        let complete!: (image: string) => void;
        mocks.encode.mockImplementationOnce(() => new Promise<string>(resolve => {complete = resolve;}));
        const controller = new AbortController();
        const operation = withOcr ? translateAreaInOffscreen('image', 'en', '', selection, controller.signal)
            : cropAreaInOffscreen('image', selection, controller.signal);
        const outcome = operation.then(result => ({result}), error => ({error}));
        await flushMicrotasks();
        expect(mocks.encode).toHaveBeenCalledWith(canvases[0], controller.signal);
        expect(canvases[0].toDataURL).not.toHaveBeenCalled();
        expect([canvases[0].width, canvases[0].height]).toEqual([20, 10]);
        expect(images[0].src).toBe('');
        expect(mocks.recognize).not.toHaveBeenCalled();
        controller.abort(); complete('late-encoded-crop');
        expect(await outcome).toMatchObject({error: {name: 'AbortError'}});
        expect(mocks.recognize).not.toHaveBeenCalled();
        expect([canvases[0].width, canvases[0].height]).toEqual([0, 0]);
    });
    it('crop-only 不调用 OCR，并在取消时释放图像与画布', async () => {
        imageOptions.push({width: 40, height: 20, naturalWidth: 40, naturalHeight: 20});
        const result = await cropAreaInOffscreen('image', selection);
        expect(result).toEqual({image: 'data:image/png;base64,translated', lines: []});
        expect(mocks.recognize).not.toHaveBeenCalled();
        const controller = new AbortController(); controller.abort();
        await expect(cropAreaInOffscreen('image', selection, controller.signal)).rejects.toMatchObject({name: 'AbortError'});
    });
    it('圈选只裁剪和本地OCR，保留原图原文且从不重绘或调用图片翻译RPC', async () => {
        imageOptions.push({width: 40, height: 20, naturalWidth: 0, naturalHeight: 0}, {width: 20, height: 10});
        await expect(translateAreaInOffscreen('screenshot', 'en', '', selection)).resolves.toHaveProperty('image');
        expect(images).toHaveLength(1);
        expect(mocks.recognize).toHaveBeenCalledWith('data:image/png;base64,translated', 'en', undefined, {
            profile: 'area',
            dimensions: {width: 20, height: 10},
        });
        expect(mocks.inpaint).not.toHaveBeenCalled();
        expect(mocks.draw).not.toHaveBeenCalled();
        expect(sendMessage).not.toHaveBeenCalled();
        expect(canvases[0].context.drawImage).toHaveBeenCalledWith(images[0], 0, 0, 20, 10, 0, 0, 20, 10);
        expect(images.every(image => image.src === '')).toBe(true);
        expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
    });

    it('圈选本地 OCR 经由 assembleAreaOcrLines 去重、同行拼接并重组连续段落', async () => {
        imageOptions.push({width: 800, height: 400});
        mocks.recognize.mockResolvedValueOnce([
            {text: 'First', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}},
            {text: 'line of text', bbox: {x0: 78, y0: 20, x1: 210, y1: 40}},
            {text: 'line', bbox: {x0: 78, y0: 20, x1: 120, y1: 40}},
            {text: 'continues here.', bbox: {x0: 20, y0: 46, x1: 180, y1: 66}},
            {text: 'Right column', bbox: {x0: 360, y0: 20, x1: 500, y1: 40}},
        ]);
        const result = await translateAreaInOffscreen('screenshot', 'en', '', {
            left: 0, top: 0, width: 600, height: 200, viewportWidth: 800, viewportHeight: 400,
        }, undefined, undefined, 'cpu');
        expect(mocks.setBackend).toHaveBeenCalledWith('cpu');
        expect(mocks.recognize).toHaveBeenCalledWith('data:image/png;base64,translated', 'en', undefined, {
            profile: 'area',
            dimensions: {width: 600, height: 200},
        });
        expect(result.lines.map(item => item.text)).toEqual([
            'First line of text continues here.',
            'Right column',
        ]);
    });

    it('无OCR结果与识别中取消均不返回迟到文本', async () => {
        mocks.recognize.mockResolvedValueOnce([]);
        await expect(translateAreaInOffscreen('image', 'en', '', selection)).rejects.toThrow('没有识别到圈选区域文字');
        const controller = new AbortController();
        mocks.recognize.mockImplementationOnce(async () => {controller.abort(); return lines;});
        await expect(translateAreaInOffscreen('image', 'en', '', selection, controller.signal)).rejects.toMatchObject({name: 'AbortError'});
    });

    it('裁剪 Canvas 不可用时释放截图且不开始 OCR', async () => {
        nullContext = true;
        await expect(translateAreaInOffscreen('image', 'en', '', selection)).rejects.toThrow('浏览器不支持区域截图处理');
        expect(images[0].src).toBe('');
        expect(canvases[0].width).toBe(0);
        expect(mocks.recognize).not.toHaveBeenCalled();
    });

    it('裁剪画布创建异常也会释放已解码截图', async () => {
        vi.stubGlobal('document', {createElement: () => {throw new Error('canvas allocation failed');}});
        await expect(translateAreaInOffscreen('image', 'en', '', selection)).rejects.toThrow('canvas allocation failed');
        expect(images[0].src).toBe('');
        expect(mocks.recognize).not.toHaveBeenCalled();
    });

    it.each(['draw', 'encode'] as const)('裁剪 %s 时取消不继续识别', async stage => {
        const controller = new AbortController();
        vi.stubGlobal('document', {createElement: () => {
            const canvas = makeCanvas();
            if (stage === 'draw') canvas.context.drawImage.mockImplementation(() => controller.abort());
            else mocks.encode.mockImplementationOnce(async () => {controller.abort(); return 'cancelled-crop';});
            return canvas;
        }});
        await expect(translateAreaInOffscreen('image', 'en', '', selection, controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.recognize).not.toHaveBeenCalled();
        expect(images[0].src).toBe('');
        expect(canvases[0].width).toBe(0);
    });
});

describe('Offscreen 图片文本 RPC 预算', () => {
    it.each([false, true])('普通图片只发送可信同栏标签位置，跨栏=%s', async crossColumn => {
        const texts = ['Look at the notary stamp.', 'CHECK THE SEAL', 'Compare the stamp.'];
        imageOptions.push({width: 640, height: 260});
        mocks.mangaRecognize.mockResolvedValueOnce(texts.map((text, index) => {
            const left = index === 1 && crossColumn ? 360 : 44;
            return {text, bbox: {x0: left, x1: left + 260, y0: 32 + 66 * index, y1: 62 + 66 * index}};
        }));
        sendMessage.mockImplementation((message, callback) => callback(
            message.type === 'fluentReadImageTranslateTexts' ? {success: true, translations: texts} : undefined,
        ));
        await translateImageInOffscreen('trusted-image-label', 'en', 'Page', undefined, 'label-test');
        const request = sendMessage.mock.calls.find(([message]) => message.type === 'fluentReadImageTranslateTexts')![0];
        expect(request).toMatchObject({texts, requestId: 'label-test'});
        if (crossColumn) expect(request).not.toHaveProperty('imageLabelSlots');
        else expect(request.imageLabelSlots).toEqual([1]);
    });

    it('没有请求 ID 时生成独立请求标识，已取消请求只通知取消', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(translateImageTextsInExtension(['text'], '', undefined, controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({type: 'fluentReadImageCancel', requestId: expect.stringContaining('legacy-image-text-')}), expect.any(Function));
    });

    it('后台没有回调时本地预算超时并通知取消，迟到回调不重复完成', async () => {
        vi.useFakeTimers();
        let complete!: (result: unknown) => void;
        sendMessage.mockImplementation((message, callback) => {
            if (message.type === 'fluentReadImageTranslateTexts') complete = callback;
            else callback();
        });
        const operation = translateImageTextsInExtension(['text'], '', 'timeout');
        const rejection = expect(operation).rejects.toThrow('图片文字翻译超时');
        await vi.advanceTimersByTimeAsync(120_000);
        complete({success: true, translations: ['迟到']});
        await rejection;
        expect(vi.getTimerCount()).toBe(0);
        expect(sendMessage.mock.calls.filter(([message]) => message.type === 'fluentReadImageCancel')).toHaveLength(1);
    });

    it('runtime 错误、同步发送异常和取消通知失败均不留下挂起请求', async () => {
        runtime.lastError = {message: 'runtime error'};
        await expect(translateImageTextsInExtension(['text'], '', 'runtime')).rejects.toThrow('runtime error');
        runtime.lastError = undefined;
        sendMessage.mockImplementation(() => {throw new Error('context destroyed');});
        await expect(translateImageTextsInExtension(['text'], '', 'throw')).rejects.toThrow('context destroyed');
        const controller = new AbortController();
        controller.abort();
        await expect(translateImageTextsInExtension(['text'], '', 'abort', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
    });

    it.each([undefined, {success: false, error: 'provider failed'}, {success: true, translations: null}])(
        '拒绝不完整响应 %j', async response => {
            sendMessage.mockImplementation((_, callback) => callback(response));
            await expect(translateImageTextsInExtension(['text'], '', 'response')).rejects.toThrow(response?.error || '图片文字翻译失败');
        },
    );
});

describe('漫画数字证据：保留源文且不发送或重绘独立数字',()=>{
    const numeric={text:'12:34',bbox:{x0:3,y0:7,x1:27,y1:13},fontSize:6,sourceBoxes:[{x0:3,y0:7,x1:27,y1:13}]};
    it.each(['ru','ko'])('纯数字 %s 返回阅读行和空 patches，不访问翻译服务或画布',async language=>{
        mocks.mangaRecognize.mockResolvedValueOnce([numeric]);
        const result=await translateImageInOffscreen('numbers',language,'Page',undefined,'numbers-only',true,'paddle');
        expect(mocks.mangaRecognize).toHaveBeenCalledWith('numbers',language,32,16,undefined,expect.any(Function),images[0],'manga');
        expect(result).toEqual({image:'',mangaPatches:{width:32,height:16,patches:[]},lines:[{text:'12:34',sourceText:'12:34',bbox:numeric.bbox,fontSize:6,sourceBoxes:[numeric.bbox],backgroundColor:'transparent'}]});
        expect(sendMessage.mock.calls.some(([m])=>m.type==='fluentReadImageTranslateTexts')).toBe(false);
        expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(canvases).toHaveLength(0);
    });
    it('数字与正文相邻时独立保留，provider 和清字只接收文字行，返回顺序对应原行',async()=>{
        const label={text:'안녕',bbox:{x0:3,y0:1,x1:24,y1:5},fontSize:4,sourceBoxes:[{x0:3,y0:1,x1:24,y1:5}]};
        mocks.mangaRecognize.mockResolvedValueOnce([label,numeric]);mocks.repair.mockImplementationOnce(async pixels=>pixels);
        const result=await translateImageInOffscreen('mixed','ko','Page',undefined,'numeric-mixed',true,'paddle');
        expect(sendMessage.mock.calls.filter(([m])=>m.type==='fluentReadImageTranslateTexts')[0][0].texts).toEqual(['안녕']);
        expect(result.lines.map(line=>[line.sourceText,line.text])).toEqual([['안녕','你好'],['12:34','12:34']]);
        expect(result.lines[0]).toMatchObject({renderSkipped:true});
        expect(result.mangaPatches?.patches).toEqual([]);
        expect(mocks.repair).not.toHaveBeenCalled();
        expect(mocks.mangaDraw).not.toHaveBeenCalled();
    });
    it('数字在文字之前仍按原顺序返回，多个数字均不送 provider',async()=>{
        const first={...numeric,text:'09:15',bbox:{x0:3,y0:0,x1:15,y1:3},fontSize:3,sourceBoxes:[{x0:3,y0:0,x1:15,y1:3}]};
        const label={text:'안녕',bbox:{x0:3,y0:5,x1:24,y1:8},fontSize:3,sourceBoxes:[{x0:3,y0:5,x1:24,y1:8}]};
        mocks.mangaRecognize.mockResolvedValueOnce([first,label,numeric]);mocks.repair.mockImplementationOnce(async pixels=>pixels);
        const result=await translateImageInOffscreen('ordered','ko','Page',undefined,'numeric-order',true,'paddle');
        expect(sendMessage.mock.calls.filter(([m])=>m.type==='fluentReadImageTranslateTexts')[0][0].texts).toEqual(['안녕']);
        expect(result.lines.map(line=>line.sourceText)).toEqual(['09:15','안녕','12:34']);
    });
    it('取消后不返回数字阅读结果，也不启动网络和修补',async()=>{
        const controller=new AbortController();mocks.mangaRecognize.mockImplementationOnce(async()=>{controller.abort();return [numeric];});
        await expect(translateImageInOffscreen('cancel-numbers','ko','Page',controller.signal,'cancel-numbers',true,'paddle')).rejects.toThrow('已取消');
        expect(sendMessage.mock.calls.some(([m])=>m.type==='fluentReadImageTranslateTexts')).toBe(false);expect(mocks.repair).not.toHaveBeenCalled();
    });
});


describe('漫画数字保护的绘制边界',()=>{
    it.each(['ru','ja'])('%s 的相邻修补框与数字相交时只返回可读译文',async language=>{
        const text={text:language==='ru'?'Привет':'こんにちは',bbox:{x0:2,y0:2,x1:11,y1:6},fontSize:4,sourceBoxes:[{x0:2,y0:2,x1:11,y1:6}]};
        const number={text:'12:34',bbox:{x0:12,y0:2,x1:27,y1:6},fontSize:4,sourceBoxes:[{x0:12,y0:2,x1:27,y1:6}]};
        mocks.mangaRecognize.mockResolvedValueOnce([text,number]);
        const result=await translateImageInOffscreen('collision',language,'Page',undefined,'collision',true);
        expect(result.lines.map(line=>line.sourceText)).toEqual(expect.arrayContaining([text.text,number.text]));
        expect(result.lines.find(line=>line.sourceText===text.text)).toMatchObject({text:'你好',renderSkipped:true});
        expect(result.mangaPatches?.patches).toEqual([]);
        expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
        expect(sendMessage.mock.calls.filter(([message])=>message.type==='fluentReadImageTranslateTexts')[0][0].texts).toEqual([text.text]);
    });
    it('间距足够时只绘制非数字区域',async()=>{
        imageOptions.push({width:100,height:80});
        const text={text:'안녕',bbox:{x0:2,y0:2,x1:25,y1:10},fontSize:8,sourceBoxes:[{x0:2,y0:2,x1:25,y1:10}]};
        const number={text:'12:34',bbox:{x0:50,y0:40,x1:80,y1:50},fontSize:10,sourceBoxes:[{x0:50,y0:40,x1:80,y1:50}]};
        mocks.mangaRecognize.mockResolvedValueOnce([text,number]);mocks.repair.mockImplementationOnce(async pixels=>pixels);
        const result=await translateImageInOffscreen('separate','ko','Page',undefined,'separate',true);
        expect(mocks.repair.mock.calls[0][3]).toHaveLength(1);
        expect(mocks.mangaDraw.mock.calls[0][4][0].text).toBe('你好');
        expect(result.lines.every(line=>!line.renderSkipped)).toBe(true);
    });
});


it('相邻数字与远处正文同时存在时，模拟修补像素只触及远处正文',async()=>{
    ordinaryAlphaCanvas(100,80,new Uint8ClampedArray(100*80*4));
    const close={text:'Привет',bbox:{x0:2,y0:2,x1:19,y1:10},fontSize:8,sourceBoxes:[{x0:2,y0:2,x1:19,y1:10}]};
    const numeric={text:'12:34',bbox:{x0:20,y0:2,x1:40,y1:10},fontSize:8,sourceBoxes:[{x0:20,y0:2,x1:40,y1:10}]};
    const distant={text:'Пока',bbox:{x0:4,y0:50,x1:35,y1:60},fontSize:10,sourceBoxes:[{x0:4,y0:50,x1:35,y1:60}]};
    mocks.mangaRecognize.mockResolvedValueOnce([close,numeric,distant]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','再见']}:undefined));
    let raster:Uint8ClampedArray|undefined;
    mocks.repair.mockImplementationOnce(async(pixels,width,height,regions)=>{
        raster=pixels;for(const region of regions)for(const b of mangaMaskBoxes(region,width,height))
            for(let y=b.y0;y<b.y1;y++)for(let x=b.x0;x<b.x1;x++)pixels[(y*width+x)*4]=255;
        return pixels;
    });
    const result=await translateImageInOffscreen('pixel-conflict','ru','Page',undefined,'pixels',true);
    expect(result.lines.find(line=>line.sourceText===close.text)).toMatchObject({renderSkipped:true});
    expect(result.lines.find(line=>line.sourceText===distant.text)).not.toHaveProperty('renderSkipped');
    expect(raster).toBeDefined();
    for(let y=numeric.bbox.y0;y<numeric.bbox.y1;y++)for(let x=numeric.bbox.x0;x<numeric.bbox.x1;x++)
        expect(raster![(y*100+x)*4]).toBe(0);
    expect(raster![(55*100+10)*4]).toBe(255);
});


describe('漫画与普通图片数值保护',()=>{
    it('密集数值重复框不提前耗尽预算，远处真实修补仍不触及数字像素',async()=>{
        const {collectMangaRegions}=await import('@/src/features/image-translation/services/mangaBubbles');
        const numbers=Array.from({length:600},(_,i)=>({text:'90%',confidence:.99,
            box:{x:100+(i%30)*20,y:100+Math.floor(i/30)*20,width:10,height:10}}));
        const regions=collectMangaRegions({results:numbers,numericEvidence:numbers},'en',1000,1000,'manga');
        expect(regions).toHaveLength(600);expect(regions.some(line=>line.guardOnly)).toBe(false);
        const bbox={x0:2,y0:2,x1:10,y1:10};
        const label={text:'Hello',bbox,fontSize:8,sourceBoxes:Array.from({length:900},()=>({...bbox}))};
        imageOptions.push({width:1000,height:1000});mocks.mangaRecognize.mockResolvedValueOnce([label,...regions]);
        let pixels:Uint8ClampedArray<ArrayBuffer>|undefined;
        vi.stubGlobal('document',{createElement:vi.fn(()=>{const canvas=makeCanvas();canvas.context.getImageData.mockImplementation(()=>{
            pixels=new Uint8ClampedArray(canvas.width*canvas.height*4).fill(255);pixels[(5*1000+5)*4]=0;pixels[(105*1000+105)*4]=0;return {data:pixels};
        });return canvas;})});
        const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/mangaInpainting')>('@/src/features/image-translation/services/mangaInpainting');
        mocks.repair.mockImplementationOnce(async(data,width,height,translated)=>{
            for(const region of translated){const patch=actual.createMangaPatch(data,width,height,region);
                actual.applyMangaPatch(data,width,region,patch,new Float32Array(patch.patch.width*patch.patch.height*3).fill(1));}
            return data;
        });
        const result=await translateImageInOffscreen('dense','en','Page',undefined,'dense-numbers',true,'paddle');
        expect(result.lines[0]).toMatchObject({sourceText:'Hello',text:'你好'});expect(result.lines[0]).not.toHaveProperty('renderSkipped');
        expect(mocks.repair).toHaveBeenCalledOnce();expect(pixels![(5*1000+5)*4]).toBe(255);
        expect(pixels![(105*1000+105)*4]).toBe(0);
    });
    it('保护比较预算耗尽时即使数字并不邻近也保守跳过绘制并返回阅读译文',async()=>{
        imageOptions.push({width:100,height:80});
        const bbox={x0:2,y0:2,x1:10,y1:10};
        const text={text:'Hello',bbox,fontSize:8,sourceBoxes:Array.from({length:1001},()=>({...bbox}))};
        const numbers=Array.from({length:1000},(_,index)=>{const x=40+index%50,y=20+Math.floor(index/50);return {text:'90%',bbox:{x0:x,y0:y,x1:x+1,y1:y+1},fontSize:1};});
        mocks.mangaRecognize.mockResolvedValueOnce([text,...numbers]);
        const result=await translateImageInOffscreen('budget','en','Page',undefined,'numeric-budget',true,'paddle');
        expect(result.lines[0]).toMatchObject({sourceText:'Hello',text:'你好',renderSkipped:true});
        expect(result.mangaPatches?.patches).toEqual([]);
        expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
    });
    it('超大候选框走空间网格溢出表仍准确避让保护区，且碰撞传播遇到非法原文框时保守中止',async()=>{
        imageOptions.push({width:1200,height:1200});
        const hugeCandidate={text:'Giant Title',bbox:{x0:0,y0:0,x1:1150,y1:1150},fontSize:20};
        const protectedNum={text:'90%',bbox:{x0:500,y0:500,x1:540,y1:520},fontSize:12};
        mocks.mangaRecognize.mockResolvedValueOnce([hugeCandidate,protectedNum]);
        const hugeResult=await translateImageInOffscreen('huge-overflow','en','Page',undefined,'huge-overflow',true,'paddle');
        expect(hugeResult.lines[0]).toMatchObject({sourceText:'Giant Title',text:'你好',renderSkipped:true});
        expect(mocks.repair).not.toHaveBeenCalled();

        imageOptions.push({width:200,height:200});
        const badOrigLine={text:'99%',bbox:{x0:10,y0:10,x1:40,y1:30},fontSize:12,sourceBoxes:[{x0:Number.NaN,y0:0,x1:10,y1:10}]};
        const okCandidate={text:'Safe',bbox:{x0:120,y0:120,x1:180,y1:150},fontSize:12};
        mocks.mangaRecognize.mockResolvedValueOnce([okCandidate,badOrigLine]);
        const badProtResult=await translateImageInOffscreen('bad-prot','en','Page',undefined,'bad-prot',true,'paddle');
        expect(badProtResult.lines[0]).toMatchObject({sourceText:'Safe',text:'你好',renderSkipped:true});

        // 碰撞传播时新增保护框触及 8192 上限，触发 protect() exhausted 并在内层循环立即中止
        imageOptions.push({width:400,height:400});
        const seedSourceBoxes=Array.from({length:8190},(_,i)=>({x0:i%200,y0:Math.floor(i/200)*2,x1:(i%200)+1,y1:Math.floor(i/200)*2+1}));
        const seedProtected={text:'90%',bbox:{x0:10,y0:10,x1:40,y1:30},fontSize:12,sourceBoxes:seedSourceBoxes};
        const collidingCand={text:'CollideCap',bbox:{x0:15,y0:15,x1:50,y1:35},fontSize:12,sourceBoxes:[{x0:15,y0:15,x1:50,y1:35},{x0:300,y0:300,x1:340,y1:320}]};
        mocks.mangaRecognize.mockResolvedValueOnce([collidingCand,seedProtected]);
        const capResult=await translateImageInOffscreen('protect-cap','en','Page',undefined,'protect-cap',true,'paddle');
        expect(capResult.lines[0]).toMatchObject({sourceText:'CollideCap',text:'你好',renderSkipped:true});
    });
    it.each(['12/31/2026','31/12/2026','2026年10月28日','10:30 AM','USD 10','+¥100','١٢','١٢:٣٠','۱۲','۱۲:۳۰','02/29/2024','29/02/2024','2024年2月29日','12:30 PM','EUR 1.234,56','−¥100','42','08:45','$19.99','90%','９０％','3.14','3,14','1,000','1,000,000','1 000','90 %','1,234.50','€1.234,56','1.234,50 €','3,14%','38,5°C','−20','1/2','38°C'])('单图 Paddle 数值 %s 只读原文，不发翻译和画布',async text=>{
        const {collectMangaRegions}=await import('@/src/features/image-translation/services/mangaBubbles');
        const recognized=collectMangaRegions({results:[{text,confidence:.99,box:{x:50,y:40,width:30,height:10}}]},'ja',100,80,'image');
        imageOptions.push({width:100,height:80});mocks.mangaRecognize.mockResolvedValueOnce(recognized);
        const result=await translateImageInOffscreen('numbers','ja','Page',undefined,'image-paddle',false,'paddle');
        expect(result.lines.map(line=>[line.sourceText,line.text])).toEqual([[text,text]]);
        expect(result).toMatchObject({image:'',imageUnchanged:true});
        expect(sendMessage.mock.calls.some(([m])=>m.type==='fluentReadImageTranslateTexts')).toBe(false);
        expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();expect(canvases).toHaveLength(0);
    });
    it.each(['90  %','90\t%','90　%','1  000','1\t000'])('Paddle 普通图片完整保留 %s，正文仍按原规则规范空白',async text=>{
        const {collectMangaRegions}=await import('@/src/features/image-translation/services/mangaBubbles');
        const items=[{text,confidence:.99,box:{x:20,y:2,width:18,height:10}},
            {text:'Hello  world',confidence:.99,box:{x:2,y:30,width:60,height:10}}];
        const recognized=collectMangaRegions({results:items},'en',100,80,'image');
        expect(recognized.map(line=>line.text)).toEqual([text,'Hello world']);
        imageOptions.push({width:100,height:80});mocks.mangaRecognize.mockResolvedValueOnce(recognized);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好']} :undefined));
        const result=await translateImageInOffscreen('paddle-spaces','en','Page',undefined,'paddle-spaces',false,'paddle');
        expect(result.lines.find(line=>line.sourceText===text)?.text).toBe(text);
        expect(sendMessage.mock.calls.filter(([message])=>message.type==='fluentReadImageTranslateTexts')[0][0].texts).toEqual(['Hello world']);
    });
    it.each(['paddle','tesseract'] as const)('漫画 %s 统一通过 PaddleOCR 保留数值内部空白且不把其送翻',async engine=>{
        const text='90\t%',bbox={x0:20,y0:2,x1:38,y1:12},close={text:'Hello',bbox:{x0:2,y0:2,x1:19,y1:12}},away={text:'Away',bbox:{x0:4,y0:50,x1:35,y1:60}};
        const rows=[{text,bbox},close,away];imageOptions.push({width:100,height:80});
        const {collectMangaRegions}=await import('@/src/features/image-translation/services/mangaBubbles');
        const items=rows.map(line=>({text:line.text,confidence:.99,box:{x:line.bbox.x0,y:line.bbox.y0,width:line.bbox.x1-line.bbox.x0,height:line.bbox.y1-line.bbox.y0}}));
        mocks.mangaRecognize.mockResolvedValueOnce(collectMangaRegions({results:items},'ja',100,80,'manga'));
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['近','远']}:undefined));
        const result=await translateImageInOffscreen('spaces',engine==='paddle'?'ja':'ko','Page',undefined,`spaces-manga-${engine}`,true,engine);
        expect(result.lines.find(line=>line.sourceText===text)?.text).toBe(text);
        expect(sendMessage.mock.calls.filter(([message])=>message.type==='fluentReadImageTranslateTexts')[0][0].texts).toEqual(['Hello','Away']);
    });
    it.each(['paddle','tesseract'] as const)('单图 %s 将邻近冲突对白保留为阅读译文，只对远处正文执行真实修补',async engine=>{
        const close={text:'Close',bbox:{x0:2,y0:2,x1:19,y1:10}};
        const numeric={text:'90%',bbox:{x0:20,y0:2,x1:40,y1:10}};
        const distant={text:'Away',bbox:{x0:4,y0:50,x1:35,y1:60}};
        imageOptions.push({width:100,height:80});
        const {collectMangaRegions}=await import('@/src/features/image-translation/services/mangaBubbles');
        const items=[close,numeric,distant].map(({text,bbox})=>({text,confidence:.99,box:{x:bbox.x0,y:bbox.y0,width:bbox.x1-bbox.x0,height:bbox.y1-bbox.y0}}));
        mocks.mangaRecognize.mockResolvedValueOnce(collectMangaRegions({results:items},'en',100,80,'image'));
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['近','远']}:undefined));
        const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/inpainting')>('@/src/features/image-translation/services/inpainting');
        let pixels:Uint8ClampedArray<ArrayBuffer>|undefined;let original:Uint8ClampedArray|undefined;
        vi.stubGlobal('document',{createElement:vi.fn(()=>{
            const canvas=makeCanvas();canvas.context.getImageData.mockImplementation(()=>{
                pixels=new Uint8ClampedArray(canvas.width*canvas.height*4).fill(255);
                for(let y=2;y<10;y++)for(let x=20;x<40;x++)pixels[(y*100+x)*4]=0;
                for(let y=50;y<60;y++)for(let x=4;x<35;x++)pixels[(y*100+x)*4]=0;
                original=pixels.slice();return {data:pixels};
            });return canvas;
        })});
        mocks.inpaint.mockImplementation(actual.inpaintTextRegions);
        const result=await translateImageInOffscreen('mixed','en','Page',undefined,'collision',false,engine);
        expect(sendMessage.mock.calls.filter(([m])=>m.type==='fluentReadImageTranslateTexts')[0][0].texts).toEqual(['Close','Away']);
        expect(result.lines.find(line=>line.sourceText==='90%')).toMatchObject({text:'90%'});
        expect(result.lines.find(line=>line.sourceText==='Close')).toMatchObject({text:'近',renderSkipped:true});
        expect(result.lines.find(line=>line.sourceText==='Away')).toMatchObject({text:'远'});
        expect(mocks.inpaint.mock.calls[0][3]).toHaveLength(1);expect(mocks.inpaint.mock.calls[0][3][0].text).toBe('远');
        expect(mocks.draw).toHaveBeenCalledOnce();expect(pixels).toBeDefined();
        for(let y=2;y<10;y++)for(let x=20;x<40;x++) {const i=(y*100+x)*4;expect(pixels!.slice(i,i+4)).toEqual(original!.slice(i,i+4));}
        expect(pixels![(55*100+10)*4]).not.toBe(original![(55*100+10)*4]);
    });
});


describe('低置信数值物理保护',()=>{
    it.each(['paddle-manga-low','paddle-manga-missing','paddle-image-low','paddle-image-missing','paddle-image-single'] as const)('%s 仅保护疑似数值，保留远处译文且不向服务发送数字',async scenario=>{
        const manga=scenario.includes('manga');
        const sourceLanguage='en';
        const close={text:'Close',bbox:{x0:2,y0:2,x1:19,y1:10}};
        const number={text:scenario.endsWith('single')?'1':'90%',bbox:{x0:20,y0:2,x1:40,y1:10}};
        const distant={text:'Away',bbox:{x0:4,y0:50,x1:35,y1:60}};
        imageOptions.push({width:100,height:80});
        const {collectMangaRegions}=await import('@/src/features/image-translation/services/mangaBubbles');
        const items=[close,number,distant].map(({text,bbox},i)=>({text,confidence:i===1?(scenario.endsWith('missing')?undefined!:scenario.endsWith('single')?.99:.89):.99,box:{x:bbox.x0,y:bbox.y0,width:bbox.x1-bbox.x0,height:bbox.y1-bbox.y0}}));
        const recognized=collectMangaRegions({results:items},sourceLanguage,100,80,manga?'manga':'image');
        expect(recognized.filter(line=>!line.guardOnly).map(line=>line.text)).toEqual([close.text,distant.text]);
        expect(recognized.some(line=>line.guardOnly)).toBe(true);mocks.mangaRecognize.mockResolvedValueOnce(recognized);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['近','远']}:undefined));
        let pixels:Uint8ClampedArray<ArrayBuffer>|undefined;let original:Uint8ClampedArray|undefined;
        vi.stubGlobal('document',{createElement:vi.fn(()=>{
            const canvas=makeCanvas();canvas.context.getImageData.mockImplementation(()=>{
                pixels=new Uint8ClampedArray(canvas.width*canvas.height*4).fill(255);
                pixels[(5*100+20)*4]=0;
                for(let y=50;y<60;y++)for(let x=4;x<35;x++)pixels[(y*100+x)*4]=0;
                original=pixels.slice();return {data:pixels};
            });return canvas;
        })});
        if(manga){
            const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/mangaInpainting')>('@/src/features/image-translation/services/mangaInpainting');
            mocks.repair.mockImplementationOnce(async(pixels,width,height,regions)=>{
                for(const region of regions){const patch=actual.createMangaPatch(pixels,width,height,region);const white=new Float32Array(patch.patch.width*patch.patch.height*3).fill(1);actual.applyMangaPatch(pixels,width,region,patch,white);}return pixels;
            });
        }else {
            const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/inpainting')>('@/src/features/image-translation/services/inpainting');
            mocks.inpaint.mockImplementation(actual.inpaintTextRegions);
        }
        const result=await translateImageInOffscreen('mixed',sourceLanguage,'Page',undefined,'numeric-negative',manga,'paddle');
        expect(result.lines.map(line=>line.sourceText)).toEqual([close.text,distant.text]);
        expect(result.lines[0]).toMatchObject({renderSkipped:true});
        expect(sendMessage.mock.calls.filter(([m])=>m.type==='fluentReadImageTranslateTexts')[0][0].texts).toEqual([close.text,distant.text]);
        expect(pixels).toBeDefined();
        expect(pixels![(5*100+20)*4]).toBe(original![(5*100+20)*4]);
        expect(pixels![(55*100+10)*4]).not.toBe(original![(55*100+10)*4]);
    });
    it('低分数字形态的绘画噪声只参与保护，但会保守跳过邻近译文',async()=>{
        const {collectMangaRegions}=await import('@/src/features/image-translation/services/mangaBubbles');
        const close={text:'Close',confidence:.99,box:{x:2,y:2,width:17,height:8}};
        const artifact={text:'90%',confidence:.2,box:{x:20,y:2,width:20,height:8}};
        const far={text:'Away',confidence:.99,box:{x:4,y:50,width:31,height:10}};
        const recognized=collectMangaRegions({results:[close,artifact,far]},'en',100,80,'image');
        imageOptions.push({width:100,height:80});mocks.mangaRecognize.mockResolvedValueOnce(recognized);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['近','远']}:undefined));
        const result=await translateImageInOffscreen('art-noise','en','Page',undefined,'art-noise',false,'paddle');
        expect(result.lines.map(line=>line.sourceText)).toEqual(['Close','Away']);
        expect(result.lines[0]).toMatchObject({text:'近',renderSkipped:true});
        expect(result.lines[1]).not.toHaveProperty('renderSkipped');
        expect(sendMessage.mock.calls.filter(([m])=>m.type==='fluentReadImageTranslateTexts')[0][0].texts).toEqual(['Close','Away']);
    });
    it.each(['invalid','too-many'] as const)('保护框 %s 时明确报错，不请求翻译或发布部分图片',async problem=>{
        imageOptions.push({width:100,height:80});
        const label={text:'Hello',bbox:{x0:1,y0:1,x1:10,y1:8},fontSize:7};
        const guards=problem==='invalid'?[{text:'',bbox:{x0:NaN,y0:1,x1:10,y1:8},guardOnly:true}]
            :Array.from({length:4097},(_,i)=>({text:'',bbox:{x0:i/100,y0:10,x1:i/100+.5,y1:11},guardOnly:true}));
        mocks.mangaRecognize.mockResolvedValueOnce([label,...guards]);
        await expect(translateImageInOffscreen('guard-error','en','Page',undefined,'guard-error',true,'paddle'))
            .rejects.toThrow(problem==='invalid'?'图片数字保护位置无效':'图片数字保护区域过于复杂');
        expect(sendMessage.mock.calls.some(([m])=>m.type==='fluentReadImageTranslateTexts')).toBe(false);
        expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
    });
    it('完全位于原图外的疑似框与重复保护框均正确去重，不阻止正文翻译',async()=>{
        const label={text:'Hello',bbox:{x0:2,y0:2,x1:10,y1:8},fontSize:6};
        const outside={text:'',bbox:{x0:200,y0:200,x1:210,y1:210},guardOnly:true};
        const dupGuard={text:'',bbox:{x0:60,y0:50,x1:70,y1:60},guardOnly:true};
        imageOptions.push({width:100,height:80});mocks.mangaRecognize.mockResolvedValueOnce([label,outside,dupGuard,{...dupGuard}]);
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        const result=await translateImageInOffscreen('outside-guard','en','Page',undefined,'outside-guard',true,'paddle');
        expect(result.lines).toHaveLength(1);expect(result.lines[0]).not.toHaveProperty('renderSkipped');
        expect(mocks.repair).toHaveBeenCalledOnce();
    });
    it('含疑似数值的识别结果在取消后不发翻译也不发布图像',async()=>{
        const controller=new AbortController();
        mocks.mangaRecognize.mockImplementationOnce(async()=>{controller.abort();return [{text:'',bbox:{x0:1,y0:1,x1:10,y1:8},guardOnly:true}];});
        await expect(translateImageInOffscreen('guard-cancel','en','Page',controller.signal,'guard-cancel',true,'paddle')).rejects.toMatchObject({name:'AbortError'});
        expect(sendMessage.mock.calls.some(([m])=>m.type==='fluentReadImageTranslateTexts')).toBe(false);expect(mocks.repair).not.toHaveBeenCalled();
    });
});

describe('重叠数字候选跨识别与阅读链路',()=>{
    it.each(['manga','image'] as const)('%s 保留冲突候选、标记核对且不翻译或绘制数字',async profile=>{
        const {collectMangaRegions}=await import('@/src/features/image-translation/services/mangaBubbles');
        const box={x:80,y:80,width:100,height:20};
        const recognized=collectMangaRegions({results:[{text:'08:45',confidence:.99,box}],bubbles:[{bbox:{x0:40,y0:40,x1:250,y1:180},results:[{text:'12:34',confidence:.99,box}]}]},'en',400,400,profile);
        imageOptions.push({width:400,height:400});mocks.mangaRecognize.mockResolvedValueOnce(recognized);
        const result=await translateImageInOffscreen('fixture','en','Page',undefined,'numeric-conflict',profile==='manga','paddle');
        expect(result.lines.map(line=>line.text).sort()).toEqual(['08:45','12:34']);
        expect(result.lines.every(line=>line.numericUncertain)).toBe(true);
        expect(sendMessage.mock.calls.some(([message])=>message.type==='fluentReadImageTranslateTexts')).toBe(false);
        expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
        if(profile==='manga')expect(result.mangaPatches?.patches).toEqual([]);else expect(result).toMatchObject({image:'',imageUnchanged:true});
    });
});

it('未变化的品牌原文与相邻译文冲突时保留品牌，远处对白仍可绘制',async()=>{
    ordinaryAlphaCanvas(100,80,new Uint8ClampedArray(100*80*4));
    const close={text:'Hello',bbox:{x0:2,y0:2,x1:19,y1:10},fontSize:8,sourceBoxes:[{x0:2,y0:2,x1:19,y1:10}]};
    const brand={text:'KEEP',bbox:{x0:20,y0:2,x1:40,y1:10},fontSize:8,sourceBoxes:[{x0:20,y0:2,x1:40,y1:10}]};
    const distant={text:'Goodbye',bbox:{x0:4,y0:50,x1:35,y1:60},fontSize:10,sourceBoxes:[{x0:4,y0:50,x1:35,y1:60}]};
    mocks.mangaRecognize.mockResolvedValueOnce([close,brand,distant]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','KEEP','再见']}:undefined));
    let raster:Uint8ClampedArray|undefined;
    mocks.repair.mockImplementationOnce(async(pixels,width,height,regions)=>{
        raster=pixels;for(const region of regions)for(const b of mangaMaskBoxes(region,width,height))
            for(let y=b.y0;y<b.y1;y++)for(let x=b.x0;x<b.x1;x++)pixels[(y*width+x)*4]=255;
        return pixels;
    });
    const result=await translateImageInOffscreen('brand-conflict','en','Page',undefined,'brand-conflict',true);
    expect(raster).toBeDefined();
    expect(raster![(5*100+20)*4]).toBe(0);
    expect(raster![(55*100+10)*4]).toBe(255);
    expect(result.lines.find(line=>line.sourceText==='Hello')).toMatchObject({text:'你好',renderSkipped:true});
    expect(result.lines.find(line=>line.sourceText==='KEEP')).toMatchObject({text:'KEEP'});
});

it.each(['forward','reverse'] as const)('一处需保留原文使相邻译文跳过后，继续保护该译文的原文直至稳定（%s）',async order=>{
    imageOptions.push({width:100,height:80});
    const box=(x0:number,x1:number,y0=2,y1=10)=>({x0,y0,x1,y1});
    const a={text:'FIRST',bbox:box(2,20),fontSize:8,sourceBoxes:[box(2,20)]};
    const b={text:'SECOND',bbox:box(22,40),fontSize:8,sourceBoxes:[box(22,40)]};
    const original={text:'BRAND',bbox:box(42,60),fontSize:8,sourceBoxes:[box(42,60)]};
    const far={text:'DISTANT',bbox:box(5,25,50,60),fontSize:10,sourceBoxes:[box(5,25,50,60)]};
    const rows=order==='forward'?[a,b,original,far]:[b,a,original,far];
    mocks.mangaRecognize.mockResolvedValueOnce(rows);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:order==='forward'?['一','二','BRAND','远']:['二','一','BRAND','远']}:undefined));
    mocks.repair.mockImplementationOnce(async pixels=>pixels);
    const result=await translateImageInOffscreen('chain','en','Page',undefined,'chain',true);
    expect(result.lines.map(line=>line.renderSkipped===true)).toEqual([true,true,false,false]);
    expect(mocks.repair.mock.calls[0][3].map((line:ImageTextRegion)=>line.text)).toEqual(['远']);
});

it.each([{x0:172,skipped:false},{x0:170,skipped:true}])('漫画原文保护沿用注音自己的清字余量：%j',async({x0,skipped})=>{
    imageOptions.push({width:300,height:400});
    const main={x0:100,y0:20,x1:140,y1:300},ruby={x0:145,y0:22,x1:165,y1:62};
    const joined={text:'風の音を聞いて',bbox:{x0:100,y0:20,x1:165,y1:300},fontSize:40,vertical:true as const,
        sourceBoxes:[main,ruby],ruby:[{text:'かぜ',bbox:{...ruby},fontSize:20}]};
    const original={text:'BRAND',bbox:{x0,y0:30,x1:190,y1:50},fontSize:20};
    mocks.mangaRecognize.mockResolvedValueOnce([joined,original]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['译文','BRAND']}:undefined));
    mocks.repair.mockImplementationOnce(async pixels=>pixels);
    const result=await translateImageInOffscreen('ruby-margin','ja','Page',undefined,'ruby-margin',true);
    expect(result.lines[0].renderSkipped===true).toBe(skipped);
    expect(result.lines[1]).toMatchObject({text:'BRAND',sourceText:'BRAND'});
    expect(mocks.repair).toHaveBeenCalledTimes(skipped?0:1);
});

it('保留原文同时检查合并框和全部源框，包括源框超出合并框的防御情形',async()=>{
    imageOptions.push({width:100,height:80});
    const close={text:'Hello',bbox:{x0:2,y0:2,x1:19,y1:10},fontSize:8,sourceBoxes:[{x0:2,y0:2,x1:19,y1:10}]};
    const original={text:'BRAND',bbox:{x0:60,y0:40,x1:80,y1:50},fontSize:10,sourceBoxes:[{x0:70,y0:40,x1:80,y1:50},{x0:20,y0:2,x1:30,y1:10}]};
    mocks.mangaRecognize.mockResolvedValueOnce([close,original]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','BRAND']}:undefined));
    const result=await translateImageInOffscreen('source-box','en','Page',undefined,'source-box',true);
    expect(result.lines[0]).toMatchObject({renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);
    expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
});

it('翻译服务缺少相邻行结果时保留回退原文',async()=>{
    imageOptions.push({width:100,height:80});
    const close={text:'Hello',bbox:{x0:2,y0:2,x1:19,y1:10},fontSize:8,sourceBoxes:[{x0:2,y0:2,x1:19,y1:10}]};
    const fallback={text:'BRAND',bbox:{x0:20,y0:2,x1:40,y1:10},fontSize:8,sourceBoxes:[{x0:20,y0:2,x1:40,y1:10}]};
    mocks.mangaRecognize.mockResolvedValueOnce([close,fallback]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好']}:undefined));
    const result=await translateImageInOffscreen('missing','en','Page',undefined,'missing',true);
    expect(result.lines[0]).toMatchObject({text:'你好',renderSkipped:true});expect(result.lines[1]).toMatchObject({text:'BRAND',sourceText:'BRAND'});
    expect(result.mangaPatches?.patches).toEqual([]);expect(mocks.repair).not.toHaveBeenCalled();
});

it('通用 OCR 在对角相邻时保留未变俄文及可读译文',async()=>{
    imageOptions.push({width:100,height:80});
    const close={text:'Привет',bbox:{x0:2,y0:2,x1:22,y1:22},fontSize:20,sourceBoxes:[{x0:2,y0:2,x1:22,y1:22}]};
    const original={text:'БРЕНД',bbox:{x0:25,y0:25,x1:45,y1:45},fontSize:20,sourceBoxes:[{x0:25,y0:25,x1:45,y1:45}]};
    mocks.mangaRecognize.mockResolvedValueOnce([close,original]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','БРЕНД']}:undefined));
    const result=await translateImageInOffscreen('tesseract-original','ru','Page',undefined,'tesseract-original',true);
    expect(result.lines.find(line=>line.sourceText==='Привет')).toMatchObject({text:'你好',renderSkipped:true});
    expect(result.lines.find(line=>line.sourceText==='БРЕНД')).toMatchObject({text:'БРЕНД'});
    expect(result.mangaPatches?.patches).toEqual([]);expect(mocks.repair).not.toHaveBeenCalled();
});

it('候选缺少源框时仍用原框余量检查，并保护未变化的相邻原文',async()=>{
    imageOptions.push({width:100,height:80});
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'Hello',bbox:{x0:2,y0:2,x1:19,y1:10},fontSize:8},
        {text:'BRAND',bbox:{x0:21,y0:2,x1:40,y1:10},fontSize:8}]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','BRAND']}:undefined));
    const result=await translateImageInOffscreen('default-source','en','Page',undefined,'default-source',true);
    expect(result.lines[0]).toMatchObject({renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);expect(mocks.repair).not.toHaveBeenCalled();
});

it('候选源框无效时不继续绘制，避免依据无效几何判断原文安全',async()=>{
    imageOptions.push({width:100,height:80});
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'Hello',bbox:{x0:2,y0:2,x1:19,y1:10},fontSize:8,sourceBoxes:[null]},
        {text:'12:34',bbox:{x0:60,y0:50,x1:80,y1:60},fontSize:10}]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好']}:undefined));
    const result=await translateImageInOffscreen('invalid-source','en','Page',undefined,'invalid-source',true);
    expect(result.lines[0]).toMatchObject({renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);expect(mocks.repair).not.toHaveBeenCalled();
});

it('完全位于图外的保留框不阻断其他可安全绘制区域',async()=>{
    imageOptions.push({width:100,height:80});
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'Hello',bbox:{x0:2,y0:2,x1:19,y1:10},fontSize:8},
        {text:'12:34',bbox:{x0:150,y0:10,x1:160,y1:20},fontSize:10,sourceBoxes:[]}]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好']}:undefined));
    mocks.repair.mockImplementationOnce(async pixels=>pixels);
    const result=await translateImageInOffscreen('outside-original','en','Page',undefined,'outside-original',true);
    expect(result.lines[0].renderSkipped).toBeUndefined();expect(mocks.repair).toHaveBeenCalledOnce();expect(mocks.mangaDraw).toHaveBeenCalledOnce();
});

it('比较预算耗尽时保留全部原图并标记所有未绘制译文',async()=>{
    imageOptions.push({width:100,height:80});
    const changed=Array.from({length:1000},(_,index)=>({text:`WORD${index}`,bbox:{x0:2,y0:2,x1:10,y1:10},fontSize:8,sourceBoxes:[{x0:2,y0:2,x1:10,y1:10}]}));
    const originals=Array.from({length:600},(_,index)=>{const x=40+index%50,y=20+Math.floor(index/50);return {text:'12:34',bbox:{x0:x,y0:y,x1:x+1,y1:y+1},fontSize:1};});
    mocks.mangaRecognize.mockResolvedValueOnce([...changed,...originals]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:Array.from({length:changed.length},()=> '译文')}:undefined));
    const result=await translateImageInOffscreen('budget','en','Page',undefined,'budget',true);
    expect(result.lines.slice(0,changed.length).every(line=>line.renderSkipped===true)).toBe(true);
    expect(result.mangaPatches?.patches).toEqual([]);expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
});

it('待保留框超出有界集合时保留原图而非漏掉后续原文',async()=>{
    imageOptions.push({width:200,height:200});
    const changed={text:'TEXT',bbox:{x0:2,y0:150,x1:20,y1:160},fontSize:10,sourceBoxes:[{x0:2,y0:150,x1:20,y1:160}]};
    const originals=Array.from({length:8193},(_,index)=>{const x=4+index%100,y=4+Math.floor(index/100);return {text:'12:34',bbox:{x0:x,y0:y,x1:x+1,y1:y+1},fontSize:1};});
    mocks.mangaRecognize.mockResolvedValueOnce([changed,...originals]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['译文']}:undefined));
    const result=await translateImageInOffscreen('many-boxes','en','Page',undefined,'many-boxes',true);
    expect(result.lines[0]).toMatchObject({renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);expect(mocks.repair).not.toHaveBeenCalled();
});

it('巨大源框列表逐项计入预算，传播耗尽时远处译文也保留原图',async()=>{
    imageOptions.push({width:100,height:80});
    const repeated={x0:2,y0:2,x1:19,y1:10},sources=Array.from({length:250_001},()=>repeated);
    const near=Array.from({length:4},(_,index)=>({text:`TEXT${index}`,bbox:repeated,fontSize:8,sourceBoxes:sources}));
    const original={text:'BRAND',bbox:{x0:20,y0:2,x1:40,y1:10},fontSize:8,sourceBoxes:[{x0:20,y0:2,x1:40,y1:10}]};
    const far={text:'DISTANT',bbox:{x0:5,y0:50,x1:25,y1:60},fontSize:10,sourceBoxes:[{x0:5,y0:50,x1:25,y1:60}]};
    mocks.mangaRecognize.mockResolvedValueOnce([...near,original,far]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['一','二','三','四','BRAND','远']}:undefined));
    const result=await translateImageInOffscreen('many-sources','en','Page',undefined,'many-sources',true);
    expect(result.lines.slice(0,4).every(line=>line.renderSkipped===true)).toBe(true);
    expect(result.lines[5]).toMatchObject({renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);expect(mocks.repair).not.toHaveBeenCalled();
});

it('大量已跳过候选的后续访问也计入预算，不能让队列空遍历失控',async()=>{
    imageOptions.push({width:100,height:80});
    const box={x0:2,y0:2,x1:19,y1:10};
    const near=Array.from({length:1000},(_,index)=>({text:`TEXT${index}`,bbox:box,fontSize:8,sourceBoxes:[box]}));
    const original={text:'BRAND',bbox:{x0:20,y0:2,x1:40,y1:10},fontSize:8,sourceBoxes:[{x0:20,y0:2,x1:40,y1:10}]};
    const far={text:'DISTANT',bbox:{x0:2,y0:60,x1:20,y1:70},fontSize:10,sourceBoxes:[{x0:2,y0:60,x1:20,y1:70}]};
    const others=Array.from({length:1100},(_,index)=>{const x=40+index%50,y=20+Math.floor(index/50);return {text:'12:34',bbox:{x0:x,y0:y,x1:x+1,y1:y+1},fontSize:1};});
    mocks.mangaRecognize.mockResolvedValueOnce([...near,original,far,...others]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:[...Array.from({length:near.length},()=> '译文'),'BRAND','远']}:undefined));
    const result=await translateImageInOffscreen('skipped-queue','en','Page',undefined,'skipped-queue',true);
    expect(result.lines[near.length+1]).toMatchObject({renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);expect(mocks.repair).not.toHaveBeenCalled();
});

it('翻译期间取消时保留全部原图且不执行碰撞后的修补',async()=>{
    const controller=new AbortController();
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'Hello',bbox:{x0:2,y0:2,x1:11,y1:6},fontSize:4},{text:'BRAND',bbox:{x0:12,y0:2,x1:27,y1:6},fontSize:4}]);
    sendMessage.mockImplementation((message,callback)=>{if(message.type==='fluentReadImageTranslateTexts'){controller.abort();callback({success:true,translations:['你好','BRAND']});}else callback(undefined);});
    await expect(translateImageInOffscreen('cancel-original','en','Page',controller.signal,'cancel-original',true)).rejects.toThrow('已取消');
    expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
});

it('碰撞扫描进行中收到取消时在有界检查点退出，不启动修补',async()=>{
    imageOptions.push({width:100,height:80});
    const controller=new AbortController(),box={x0:2,y0:2,x1:10,y1:10};let scanning=false;
    const sources=new Proxy(Array.from({length:40_000},()=>box),{get(target,key,receiver){
        if(key==='1000'&&!scanning){scanning=true;setTimeout(()=>controller.abort(),0);}
        return Reflect.get(target,key,receiver);
    }});
    const translated={text:'Hello',bbox:box,fontSize:8,sourceBoxes:sources};
    const original={text:'12:34',bbox:{x0:60,y0:50,x1:80,y1:60},fontSize:10};
    mocks.mangaRecognize.mockResolvedValueOnce([translated,original]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好']}:undefined));
    await expect(translateImageInOffscreen('scan-cancel','en','Page',controller.signal,'scan-cancel',true)).rejects.toThrow('已取消');
    expect(scanning).toBe(true);expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
});

it('碰撞传播完成前收到取消时，即使无译图也不能返回成功结果',async()=>{
    const controller=new AbortController(),box={x0:12,y0:2,x1:27,y1:6};let scheduled=false;
    const sources=new Proxy([box],{get(target,key,receiver){if(key==='0'&&!scheduled){scheduled=true;queueMicrotask(()=>controller.abort());}return Reflect.get(target,key,receiver);}});
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'Hello',bbox:{x0:2,y0:2,x1:11,y1:6},fontSize:4},
        {text:'BRAND',bbox:box,fontSize:4,sourceBoxes:sources}]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','BRAND']}:undefined));
    await expect(translateImageInOffscreen('last-cancel','en','Page',controller.signal,'last-cancel',true)).rejects.toThrow('已取消');
    expect(scheduled).toBe(true);expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
});

it('保护框预算耗尽时收到取消仍以取消结束，不把空译图当成功',async()=>{
    imageOptions.push({width:200,height:200});const controller=new AbortController();let scheduled=false;
    const changed={text:'TEXT',bbox:{x0:2,y0:150,x1:20,y1:160},fontSize:10};
    const originals=Array.from({length:8193},(_,index)=>{const x=4+index%100,y=4+Math.floor(index/100);return {text:'12:34',bbox:{x0:x,y0:y,x1:x+1,y1:y+1},fontSize:1};});
    const last=originals[8192],lastBox=last.bbox;Object.defineProperty(last,'bbox',{get(){if(!scheduled){scheduled=true;queueMicrotask(()=>controller.abort());}return lastBox;}});
    mocks.mangaRecognize.mockResolvedValueOnce([changed,...originals]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['译文']}:undefined));
    await expect(translateImageInOffscreen('budget-cancel','en','Page',controller.signal,'budget-cancel',true)).rejects.toThrow('已取消');
    expect(scheduled).toBe(true);expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
});

it.each(['tesseract','paddle'] as const)('普通图片 %s 修补与译文框不能覆盖保留的相邻品牌，远处仍绘制',async engine=>{
    imageOptions.push({width:100,height:80});
    const near={text:'Hello',bbox:{x0:4,y0:12,x1:19,y1:20}};
    const brand={text:'KEEP',bbox:{x0:20,y0:12,x1:40,y1:20}};
    const far={text:'Goodbye',bbox:{x0:4,y0:50,x1:35,y1:60}};
    mocks.mangaRecognize.mockResolvedValueOnce([near,brand,far]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','KEEP','再见']}:undefined));
    const actual=await vi.importActual<typeof import('@/src/features/image-translation/services/inpainting')>('@/src/features/image-translation/services/inpainting');
    let pixels:Uint8ClampedArray|undefined;
    mocks.inpaint.mockImplementationOnce((data,width,height,regions,inPlace)=>{pixels=data;return actual.inpaintTextRegions(data,width,height,regions,inPlace);});
    vi.stubGlobal('document',{createElement:vi.fn(()=>{const canvas=makeCanvas();canvas.context.getImageData.mockImplementation(()=>{
        const data=new Uint8ClampedArray(canvas.width*canvas.height*4).fill(255);
        for(let y=12;y<20;y++)for(let x=20;x<40;x++){const offset=(y*100+x)*4;data[offset]=data[offset+1]=data[offset+2]=0;}
        return {data};});return canvas;})});
    const result=await translateImageInOffscreen('single-original','en','Page',undefined,'single-original',false,engine);
    expect(result.lines.find(line=>line.sourceText==='Hello')).toMatchObject({text:'你好',renderSkipped:true});
    expect(result.lines.find(line=>line.sourceText==='Goodbye')).not.toHaveProperty('renderSkipped');
    expect(mocks.inpaint.mock.calls[0][3].map((line:ImageTextRegion)=>line.text)).toEqual(['再见']);
    expect(pixels![(12*100+20)*4]).toBe(0);expect(mocks.draw).toHaveBeenCalledOnce();
});

it('普通图片译文字形扩展框与保留原文相交时也保留原图',async()=>{
    imageOptions.push({width:100,height:80});
    const near={text:'Hello',bbox:{x0:4,y0:10,x1:25,y1:30}};
    const brand={text:'KEEP',bbox:{x0:4,y0:35,x1:25,y1:43}};
    mocks.mangaRecognize.mockResolvedValueOnce([near,brand]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','KEEP']}:undefined));
    const result=await translateImageInOffscreen('draw-conflict','en','Page');
    expect(result.lines.find(line=>line.sourceText==='Hello')).toMatchObject({text:'你好',renderSkipped:true});
    expect(result.image).toBe('');expect(result).toMatchObject({imageUnchanged:true});expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
});

it('普通图片按自身修补边距传播保护，缺译原文不受后续译文覆盖',async()=>{
    imageOptions.push({width:120,height:80});
    const box=(x0:number,x1:number)=>({x0,y0:12,x1,y1:20});
    const first={text:'FIRST',bbox:box(2,10)},second={text:'SECOND',bbox:box(13,24)};
    const kept={text:'KEEP',bbox:box(27,40)},far={text:'FAR',bbox:{x0:4,y0:50,x1:35,y1:60}};
    mocks.mangaRecognize.mockResolvedValueOnce([first,second,kept,far]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['一','二','','远']}:undefined));
    const result=await translateImageInOffscreen('single-chain','en','Page');
    expect(result.lines.map(line=>[line.sourceText,line.renderSkipped===true])).toEqual([['FIRST',true],['SECOND',true],['KEEP',false],['FAR',false]]);
    expect(mocks.inpaint.mock.calls[0][3].map((line:ImageTextRegion)=>line.text)).toEqual(['远']);expect(mocks.draw).toHaveBeenCalledOnce();
});

it('普通图片合段的后续物理源框与保留原文相邻时不清除该原文',async()=>{
    imageOptions.push({width:100,height:80});
    const first={text:'Hello',bbox:{x0:4,y0:10,x1:19,y1:18}},second={text:'world',bbox:{x0:4,y0:20,x1:19,y1:28}};
    const kept={text:'KEEP',bbox:{x0:20,y0:20,x1:40,y1:28}};
    mocks.mangaRecognize.mockResolvedValueOnce([first,second,kept]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好世界','KEEP']}:undefined));
    const result=await translateImageInOffscreen('paragraph-source','en','Page');
    const line=result.lines.find(item=>item.sourceText==='Hello world') as ImageTextRegion & {renderSkipped?:true};
    expect(line?.sourceBoxes).toEqual([first.bbox,second.bbox]);expect(line).toMatchObject({text:'你好世界',renderSkipped:true});
    expect(result).toMatchObject({image:'',imageUnchanged:true});expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
});

it('普通图片真实合段的物理源框清字边距大于绘制框时仍保护相邻原文',async()=>{
    imageOptions.push({width:120,height:130});
    const first={text:'Hello',bbox:{x0:4,y0:10,x1:19,y1:50}},second={text:'world',bbox:{x0:4,y0:52,x1:19,y1:92}};
    const kept={text:'KEEP',bbox:{x0:24,y0:52,x1:40,y1:92}};
    mocks.mangaRecognize.mockResolvedValueOnce([first,second,kept]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好世界','KEEP']}:undefined));
    const result=await translateImageInOffscreen('paragraph-mask-margin','en','Page');
    const line=result.lines.find(item=>item.sourceText==='Hello world') as ImageTextRegion & {renderSkipped?:true};
    expect(line?.sourceBoxes).toEqual([first.bbox,second.bbox]);
    expect(line.bbox.x1+2).toBeLessThan(kept.bbox.x0-2); // 保留框本身也外扩 2px。
    expect(second.bbox.x1+4).toBeGreaterThan(kept.bbox.x0-2); // 40px 字行的清字边距为 4px。
    expect(line).toMatchObject({renderSkipped:true});
    expect(result).toMatchObject({image:'',imageUnchanged:true});expect(mocks.inpaint).not.toHaveBeenCalled();
});

it('普通图片保护扫描中收到取消时不修补、不绘制或返回成功',async()=>{
    imageOptions.push({width:100,height:80});
    const controller=new AbortController(),box={x0:2,y0:2,x1:10,y1:10};let scanning=false;
    const sources=new Proxy(Array.from({length:40_000},()=>box),{get(target,key,receiver){
        if(key==='1000'&&!scanning){scanning=true;setTimeout(()=>controller.abort(),0);}
        return Reflect.get(target,key,receiver);
    }});
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'Hello',bbox:box,fontSize:8,sourceBoxes:sources},
        {text:'12:34',bbox:{x0:60,y0:50,x1:80,y1:60},fontSize:10}]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好']}:undefined));
    await expect(translateImageInOffscreen('single-scan-cancel','en','Page',controller.signal,'single-scan-cancel',false,'paddle')).rejects.toThrow('已取消');
    expect(scanning).toBe(true);expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
});

it.each([{vertical:false,bbox:{x0:0,y0:0,x1:12,y1:20},brand:{x0:15,y0:0,x1:22,y1:7}},
    {vertical:true,bbox:{x0:0,y0:0,x1:12,y1:20},brand:{x0:16,y0:0,x1:23,y1:7}}])('普通图片贴左上边缘的译文裁剪框也必须保护原文 %j',async ({vertical,bbox,brand})=>{
    imageOptions.push({width:100,height:80});
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'Hello',bbox,vertical},{text:'KEEP',bbox:brand}]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','KEEP']}:undefined));
    const result=await translateImageInOffscreen('edge-conflict','en','Page',undefined,'edge-conflict',false,'paddle');
    expect(result.lines.find(line=>line.sourceText==='Hello')).toMatchObject({text:'你好',renderSkipped:true});
    expect(result).toMatchObject({image:'',imageUnchanged:true});expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
});

it('普通图片包含越界段落源框时也保护整条保留原文',async()=>{
    imageOptions.push({width:100,height:80});
    const changed={text:'Hello',bbox:{x0:2,y0:2,x1:18,y1:10},sourceBoxes:[{x0:50,y0:2,x1:60,y1:10}]};
    const kept={text:'KEEP',bbox:{x0:61,y0:2,x1:75,y1:10}};
    mocks.mangaRecognize.mockResolvedValueOnce([changed,kept]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','KEEP']}:undefined));
    const result=await translateImageInOffscreen('source-box-conflict','en','Page',undefined,'source-box-conflict',false,'paddle');
    expect(result.lines.find(line=>line.sourceText==='Hello')).toMatchObject({renderSkipped:true});
    expect(result).toMatchObject({image:'',imageUnchanged:true});expect(mocks.inpaint).not.toHaveBeenCalled();
});

it('普通图片保留框超出预算时仍提供译文但不绘制任何区域',async()=>{
    imageOptions.push({width:200,height:200});
    const boxes=Array.from({length:8193},(_,index)=>{const x=index%100,y=Math.floor(index/100);return {x0:x,y0:y,x1:x+1,y1:y+1};});
    const kept={text:'KEEP',bbox:{x0:0,y0:0,x1:1,y1:1},sourceBoxes:boxes};
    const changed={text:'Hello',bbox:{x0:150,y0:150,x1:180,y1:170},sourceBoxes:[{x0:150,y0:150,x1:180,y1:170}]};
    mocks.mangaRecognize.mockResolvedValueOnce([kept,changed]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['KEEP','你好']}:undefined));
    const result=await translateImageInOffscreen('many-boxes','en','Page',undefined,'many-boxes',false,'paddle');
    expect(result.lines.find(line=>line.sourceText==='Hello')).toMatchObject({text:'你好',renderSkipped:true});
    expect(result).toMatchObject({image:'',imageUnchanged:true});expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
});

it.each(['tesseract','paddle'] as const)('普通图片 %s 只有隐藏数字证据时仍报无文字而不返回空的原图保留结果',async engine=>{
    imageOptions.push({width:100,height:80});
    const guard={text:'',guardOnly:true as const,numericGuardText:'90%',bbox:{x0:10,y0:10,x1:30,y1:20}};
    mocks.mangaRecognize.mockResolvedValueOnce([guard]);
    await expect(translateImageInOffscreen('guards-only','en','Page',undefined,'guards-only',false,engine)).rejects.toThrow('没有识别到图片文字');
    expect(sendMessage.mock.calls.some(([message])=>message.type==='fluentReadImageTranslateTexts')).toBe(false);
    expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();expect(canvases).toHaveLength(0);
});
it.each([false,true])('退化候选几何不能擦写保留原文，漫画=%s',async manga=>{
    imageOptions.push({width:100,height:80});
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'Hello',bbox:{x0:2,y0:2,x1:20,y1:10},fontSize:NaN},
        {text:'BRAND',bbox:{x0:50,y0:40,x1:70,y1:50},fontSize:10}]);
    sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['你好','BRAND']}:undefined));
    const result=await translateImageInOffscreen('invalid-font','en','Page',undefined,'invalid-font',manga,'paddle');
    expect(result.lines[0]).toMatchObject({text:'你好',renderSkipped:true});
    if(manga)expect(result.mangaPatches?.patches).toEqual([]);else expect(result).toMatchObject({image:'',imageUnchanged:true});
    expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
});
it('普通图片绘字边界读取时变为无效几何，保守保留原图而不绘制',async()=>{
    imageOptions.push({width:100,height:80});let armed=false,reads=0;
    const bbox={get x0(){return armed&&++reads>=3?NaN:4;},y0:12,x1:19,y1:20};
    mocks.mangaRecognize.mockResolvedValueOnce([{text:'Hello',bbox,fontSize:8},{text:'BRAND',bbox:{x0:60,y0:50,x1:80,y1:60},fontSize:10}]);
    sendMessage.mockImplementation((message,callback)=>{if(message.type==='fluentReadImageTranslateTexts'){armed=true;callback({success:true,translations:['你好','BRAND']});}else callback(undefined);});
    const result=await translateImageInOffscreen('unstable-bounds','en','Page',undefined,'unstable-bounds',false,'paddle');
    expect(result.lines[0]).toMatchObject({text:'你好',renderSkipped:true});expect(result).toMatchObject({image:'',imageUnchanged:true});
    expect(mocks.inpaint).not.toHaveBeenCalled();expect(mocks.draw).not.toHaveBeenCalled();
});


describe('漫画原文冲突后的纯白空处补绘',()=>{
    function fixture(key='blank-placement',targetOptions:Partial<MangaRegion>={}){
        const width=400,height=160,owner={x0:11,y0:11,x1:89,y1:129};
        const pixels=new Uint8ClampedArray(width*height*4).fill(255);
        const ink=(x0:number,y0:number,x1:number,y1:number)=>{for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)pixels.set([0,0,0,255],(y*width+x)*4);};
        ink(10,10,90,11);ink(10,129,90,130);ink(10,10,11,130);ink(89,10,90,130);ink(20,70,80,100);
        const target:MangaRegion={text:'SOURCE TARGET',bbox:{x0:20,y0:70,x1:80,y1:100},fontSize:10,sourceBoxes:[{x0:20,y0:70,x1:80,y1:100}],...targetOptions};
        const retained:MangaRegion={text:'KEEP',bbox:{x0:20,y0:90,x1:80,y1:110},fontSize:20};
        const rows=[target,retained];
        recordMangaBubblePlacement(target,owner,width,height);bindMangaBubblePlacements(rows,key,width,height);
        ordinaryAlphaCanvas(width,height,pixels,canvas=>canvas.context.measureText.mockImplementation((text:string)=>{
            const size=Number(/([\d.e+-]+)px/u.exec(canvas.context.font)?.[1]??10),advance=Array.from(text).length*size;
            return{width:advance,actualBoundingBoxLeft:0,actualBoundingBoxRight:advance,actualBoundingBoxAscent:size*.8,actualBoundingBoxDescent:size*.2};
        }));
        mocks.mangaRecognize.mockResolvedValueOnce(rows);mocks.repair.mockImplementation(async data=>data);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['译文完整','KEEP']}:undefined));
        return{width,height,pixels,owner,target,retained,rows,ink,run:(signal?:AbortSignal,mangaViewport?:ImageViewport)=>translateImageInOffscreen(key,'en','Page',signal,key,true,'paddle',mangaViewport)};
    }
    it('完整译文另画在源纯白空处，不清原文、不启修补且阅读坐标不移动',async()=>{
        const f=fixture(),before=f.pixels.slice(),result=await f.run();
        expect(result.lines[0]).toMatchObject({text:'译文完整',sourceText:'SOURCE TARGET',bbox:f.target.bbox,sourceBoxes:f.target.sourceBoxes});
        expect(result.lines[0].renderSkipped).toBeUndefined();expect(result.lines[1]).toMatchObject({text:'KEEP',sourceText:'KEEP'});
        expect(mocks.mangaDraw).toHaveBeenCalledOnce();const [context,pixels,width,height,regions,repaired,backgrounds]=mocks.mangaDraw.mock.calls[0];
        expect(context).toBe(canvases[0].context);expect(pixels).toBe(f.pixels);expect([width,height]).toEqual([f.width,f.height]);expect(repaired).toBe(true);
        expect(backgrounds).toEqual([{color:'rgb(255,255,255)',uniform:true}]);expect(regions).toHaveLength(1);
        const placed=regions[0] as MangaRegion;expect(placed).toMatchObject({text:'译文完整',fontSize:10,sourceBoxes:[]});
        expect(placed.bbox.y1).toBeLessThanOrEqual(67);expect(placed.bbox).not.toEqual(f.target.bbox);
        for(let y=placed.bbox.y0;y<placed.bbox.y1;y++)for(let x=placed.bbox.x0;x<placed.bbox.x1;x++)expect(Array.from(before.subarray((y*f.width+x)*4,(y*f.width+x)*4+4))).toEqual([255,255,255,255]);
        expect(f.pixels).toEqual(before);expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.sampleManga).not.toHaveBeenCalled();expect(mocks.alphaProtection).not.toHaveBeenCalled();
        expect(canvases[0].context.getImageData).toHaveBeenCalledOnce();expect(canvases[0].context.putImageData).not.toHaveBeenCalled();
        expect(mocks.encode).toHaveBeenCalledOnce();expect(result.mangaPatches?.patches).toHaveLength(1);expect(mocks.mangaRecognize).toHaveBeenCalledOnce();
        expect(sendMessage.mock.calls.filter(([message])=>message.type==='fluentReadImageTranslateTexts')).toHaveLength(1);
        expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);expect(images[0].src).toBe('');
    });
    it('需要在气泡空处补绘扩展汉字时也先准备同一个字体',async()=>{
        const f=fixture('blank-rare-han');
        sendMessage.mockImplementation((message, callback) => callback(message.type==='fluentReadImageTranslateTexts'
            ? {success:true,translations:['𠀀','KEEP']} : undefined));
        const result=await f.run();
        expect(prepareRareFont).toHaveBeenCalledOnce();
        expect(prepareRareFont.mock.invocationCallOrder[0]).toBeLessThan(canvases[0].context.measureText.mock.invocationCallOrder[0]);
        expect(mocks.mangaDraw.mock.calls[0][4][0].text).toBe('𠀀');
        expect(result.lines[0].text).toBe('𠀀');
        expect(mocks.repair).not.toHaveBeenCalled();
    });
    it('同值clone不能继承气泡提示，无提示的旧快路径仍不分配画布',async()=>{
        const f=fixture('blank-clone');f.rows[0]={...f.target,bbox:{...f.target.bbox},sourceBoxes:f.target.sourceBoxes?.map(box=>({...box}))};
        const result=await f.run();expect(result.lines[0]).toMatchObject({text:'译文完整',renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);
        expect(canvases).toHaveLength(0);expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaDraw).not.toHaveBeenCalled();
    });
    it('源框失效撤回提示，不借用旧气泡补绘',async()=>{
        const f=fixture('blank-stale');f.target.bbox={...f.target.bbox};
        const result=await f.run();expect(result.lines[0].renderSkipped).toBe(true);expect(canvases).toHaveLength(0);
    });
    it('浅灰245虽属亮组件也不是可写空白，完整译文继续保留在阅读结果',async()=>{
        const f=fixture('blank-gray');for(let p=0;p<f.pixels.length;p+=4)if(f.pixels[p]===255)f.pixels.set([245,245,245,255],p);
        const result=await f.run();expect(result.lines[0]).toMatchObject({text:'译文完整',renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);
        expect(canvases).toHaveLength(1);expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
    });
    it('全文无法以源字号放入时不缩成小字、不发布部分图块',async()=>{
        const f=fixture('blank-too-long');sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['译文'.repeat(256),'KEEP']}:undefined));
        const result=await f.run();expect(result.lines[0].text).toBe('译文'.repeat(256));expect(result.lines[0].renderSkipped).toBe(true);
        expect(result.mangaPatches?.patches).toEqual([]);expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
    });
    it('原文全部保留时绘字失败仍传播首因并释放自有画布',async()=>{
        const f=fixture('blank-draw-error'),error=new Error('native glyph draw failed');mocks.mangaDraw.mockImplementation(()=>{throw error;});
        await expect(f.run()).rejects.toBe(error);expect(mocks.encode).not.toHaveBeenCalled();expect(mocks.repair).not.toHaveBeenCalled();
        expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);expect(images[0].src).toBe('');
    });
    it('原像素读回后取消不绘字或发布补绘图块',async()=>{
        const f=fixture('blank-cancel'),controller=new AbortController(),make=document.createElement.bind(document);
        vi.stubGlobal('document',{createElement:vi.fn((...args:Parameters<typeof document.createElement>)=>{const canvas=make(...args) as unknown as ReturnType<typeof createCanvasStub>;canvas.context.getImageData.mockImplementation(()=>{controller.abort();return{data:f.pixels};});return canvas;})});
        await expect(f.run(controller.signal)).rejects.toMatchObject({name:'AbortError'});expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
        expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
    });
    it('正常清字译文与另放译文共存，各用自己的绘制范围且不把原文冲突交给修补',async()=>{
        const f=fixture('blank-with-normal'),far:MangaRegion={text:'DISTANT',bbox:{x0:220,y0:30,x1:270,y1:45},fontSize:10};
        f.rows.push(far);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['译文完整','KEEP','远处译文']}:undefined));
        const result=await f.run();
        expect(mocks.repair).toHaveBeenCalledOnce();expect(mocks.repair.mock.calls[0][3]).toEqual([expect.objectContaining({text:'远处译文',bbox:far.bbox})]);
        expect(mocks.mangaDraw).toHaveBeenCalledTimes(2);
        expect(mocks.mangaDraw.mock.calls[0][4]).toEqual([expect.objectContaining({text:'远处译文',bbox:far.bbox})]);
        expect(mocks.mangaDraw.mock.calls[1][4]).toEqual([expect.objectContaining({text:'译文完整',sourceBoxes:[]})]);
        expect(result.lines.map(line=>[line.sourceText,line.text,line.renderSkipped===true])).toEqual([['SOURCE TARGET','译文完整',false],['KEEP','KEEP',false],['DISTANT','远处译文',false]]);
        expect(canvases[0].context.putImageData).toHaveBeenCalledOnce();expect(result.mangaPatches?.patches).toHaveLength(2);
        expect(mocks.mangaRecognize).toHaveBeenCalledOnce();expect(sendMessage.mock.calls.filter(([message])=>message.type==='fluentReadImageTranslateTexts')).toHaveLength(1);
    });
    it('同一气泡连续补绘避开已选矩形及其余量，不重叠也不复用原文框',async()=>{
        const key='blank-two',f=fixture(key),second:MangaRegion={...f.target,text:'SECOND TARGET',bbox:{...f.target.bbox},sourceBoxes:f.target.sourceBoxes?.map(box=>({...box}))};
        f.ink(14,40,87,42);f.rows.splice(1,0,second);recordMangaBubblePlacement(second,f.owner,f.width,f.height);bindMangaBubblePlacements(f.rows,key,f.width,f.height);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['完整第一','完整第二','KEEP']}:undefined));
        const result=await f.run(),placed=mocks.mangaDraw.mock.calls[0][4] as MangaRegion[];
        expect(placed).toHaveLength(2);expect(placed.map(line=>line.text)).toEqual(['完整第一','完整第二']);
        const [a,b]=placed.map(line=>line.bbox);expect(a.x1+2<=b.x0||b.x1+2<=a.x0||a.y1+2<=b.y0||b.y1+2<=a.y0).toBe(true);
        expect(result.lines.map(line=>line.renderSkipped===true)).toEqual([false,false,false]);expect(result.lines[0].bbox).toEqual(f.target.bbox);expect(result.lines[1].bbox).toEqual(second.bbox);
        expect(mocks.repair).not.toHaveBeenCalled();expect(canvases[0].context.getImageData).toHaveBeenCalledOnce();expect(mocks.mangaRecognize).toHaveBeenCalledOnce();
    });
    it('数字保护即使框内看似纯白也完整避让，guard不占阅读索引或送翻译',async()=>{
        const f=fixture('blank-numeric'),guard={x0:12,y0:12,x1:88,y1:43};
        f.rows.unshift({text:'99',bbox:guard,fontSize:10,guardOnly:true});
        f.rows.push({text:'42',bbox:{x0:300,y0:30,x1:320,y1:40},fontSize:10});
        const result=await f.run(),placed=(mocks.mangaDraw.mock.calls[0][4] as MangaRegion[])[0];
        expect(placed.bbox.y0).toBeGreaterThanOrEqual(guard.y1+3);expect(result.lines.map(line=>line.sourceText)).toEqual(['SOURCE TARGET','KEEP','42']);
        expect(result.lines[0].renderSkipped).toBeUndefined();expect(result.lines[2]).toMatchObject({sourceText:'42',text:'42'});
        expect(sendMessage.mock.calls.find(([message])=>message.type==='fluentReadImageTranslateTexts')?.[0].texts).toEqual(['SOURCE TARGET','KEEP']);
        expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaRecognize).toHaveBeenCalledOnce();
    });
    it.each([NaN,0])('保留原文的无效字号 %s 撤回补绘，但完整阅读译文不丢失',async fontSize=>{
        const f=fixture(`blank-invalid-font-${fontSize}`);f.retained.fontSize=fontSize;
        const result=await f.run();expect(result.lines[0]).toMatchObject({text:'译文完整',renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);
        expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.encode).not.toHaveBeenCalled();
    });
    it('完全在图外的保留框裁空后不占原图空白，也不改变全文顺序',async()=>{
        const f=fixture('blank-clipped-original');f.rows.push({text:'OUTSIDE',bbox:{x0:450,y0:30,x1:470,y1:40},fontSize:10});
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['译文完整','KEEP','OUTSIDE']}:undefined));
        const result=await f.run();expect(result.lines.map(line=>line.sourceText)).toEqual(['SOURCE TARGET','KEEP','OUTSIDE']);expect(result.lines[0].renderSkipped).toBeUndefined();
        expect(mocks.mangaDraw).toHaveBeenCalledOnce();expect(mocks.repair).not.toHaveBeenCalled();
    });
    it('像素读回期间原对象变化后再次核对身份，撤回迟到的旧位置提示',async()=>{
        const f=fixture('blank-changed-during-read'),make=document.createElement.bind(document);
        vi.stubGlobal('document',{createElement:vi.fn((...args:Parameters<typeof document.createElement>)=>{const canvas=make(...args) as unknown as ReturnType<typeof createCanvasStub>;canvas.context.getImageData.mockImplementation(()=>{f.target.bbox={...f.target.bbox};return{data:f.pixels};});return canvas;})});
        const result=await f.run();expect(result.lines[0]).toMatchObject({text:'译文完整',renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);
        expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.repair).not.toHaveBeenCalled();expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
    });
    it.each([8188,8189])('原文障碍达上限附近（额外 %s 源框）时有界结束，不发布未准入的下一处补绘',async sourceCount=>{
        const key=`blank-obstacle-cap-${sourceCount}`,f=fixture(key),second:MangaRegion={...f.target,text:'SECOND TARGET',bbox:{...f.target.bbox},sourceBoxes:f.target.sourceBoxes?.map(box=>({...box}))};
        f.rows.splice(1,0,second);recordMangaBubblePlacement(second,f.owner,f.width,f.height);bindMangaBubblePlacements(f.rows,key,f.width,f.height);
        f.rows.push({text:'DISTANT',bbox:{x0:220,y0:140,x1:270,y1:150},fontSize:10,sourceBoxes:Array.from({length:sourceCount},(_,index)=>{
            const x=100+index%281,y=3+Math.floor(index/281);return{x0:x,y0:y,x1:x+1,y1:y+1};
        })});
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['完整第一','完整第二','KEEP','远处译文']}:undefined));
        const result=await f.run(),drawn=mocks.mangaDraw.mock.calls.flatMap(call=>(call[4] as MangaRegion[]).map(line=>line.text));
        expect(drawn).toContain('远处译文');expect(drawn).not.toContain('完整第二');
        expect(result.lines[0].renderSkipped===true).toBe(sourceCount===8189);expect(result.lines[1].renderSkipped).toBe(true);
        expect(drawn.includes('完整第一')).toBe(sourceCount===8188);expect(mocks.repair).toHaveBeenCalledOnce();expect(mocks.mangaRecognize).toHaveBeenCalledOnce();
    });
    it.each([{x:0,y:50,width:400,height:100},{x:15,y:50,width:100,height:80}])('分段核心 %j 不再裁断原本位于上方padding的补绘，改用完整可见空处',async viewport=>{
        const f=fixture(`blank-viewport-${viewport.x}`),result=await f.run(undefined,viewport);
        expect(result.lines[0].renderSkipped).toBeUndefined();expect(result.lines[0].bbox).toEqual(f.target.bbox);
        expect(mocks.mangaDraw).toHaveBeenCalledOnce();const placed=mocks.mangaDraw.mock.calls[0][4][0] as MangaRegion;
        expect(placed.bbox.x0).toBeGreaterThanOrEqual(viewport.x);expect(placed.bbox.y0).toBeGreaterThanOrEqual(viewport.y);
        expect(placed.bbox.x1).toBeLessThanOrEqual(viewport.x+viewport.width);expect(placed.bbox.y1).toBeLessThanOrEqual(viewport.y+viewport.height);
        expect(placed.bbox.y0).toBeGreaterThanOrEqual(51);expect(placed.text).toBe('译文完整');expect(placed.sourceBoxes).toEqual([]);
        expect(mocks.repair).not.toHaveBeenCalled();expect(mocks.mangaRecognize).toHaveBeenCalledOnce();
    });
    it('完整图像viewport与未分段路径同样保留原文并显示完整补绘',async()=>{
        const f=fixture('blank-full-viewport'),result=await f.run(undefined,{x:0,y:0,width:f.width,height:f.height});
        expect(result.lines[0].renderSkipped).toBeUndefined();expect(mocks.mangaDraw).toHaveBeenCalledOnce();expect(result.mangaPatches?.patches).toHaveLength(1);
    });
    it('没有独立sourceBoxes的有效源段也按整个bbox遵守可见核心',async()=>{
        const f=fixture('blank-viewport-no-source-boxes',{sourceBoxes:undefined}),result=await f.run(undefined,{x:0,y:50,width:400,height:100});
        expect(result.lines[0].renderSkipped).toBeUndefined();expect(mocks.mangaDraw).toHaveBeenCalledOnce();
        const placed=mocks.mangaDraw.mock.calls[0][4][0] as MangaRegion;expect(placed.bbox.y0).toBeGreaterThanOrEqual(50);expect(placed.bbox.y1).toBeLessThanOrEqual(150);
    });
    it.each([
        {x:21,y:0,width:100,height:160},{x:0,y:71,width:400,height:89},
        {x:0,y:0,width:79,height:160},{x:0,y:0,width:400,height:99},
    ])('源段跨边界时不能把全文搬进邻段核心 %j',async viewport=>{
        const f=fixture(`blank-outside-core-${viewport.x}-${viewport.y}-${viewport.width}-${viewport.height}`),result=await f.run(undefined,viewport);
        expect(result.lines[0]).toMatchObject({text:'译文完整',renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);
        expect(canvases).toHaveLength(0);expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.repair).not.toHaveBeenCalled();
    });
    it('源段完全位于padding外时跳过翻译、补绘、修补与图块编码',async()=>{
        const f=fixture('blank-strictly-outside-core'),result=await f.run(undefined,{x:0,y:110,width:400,height:50});
        expect(result.lines).toEqual([]);expect(result.mangaPatches?.patches).toEqual([]);
        expect(sendMessage.mock.calls.some(([message])=>message.type==='fluentReadImageTranslateTexts')).toBe(false);
        expect(canvases).toHaveLength(0);expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.repair).not.toHaveBeenCalled();
    });
    it('段落bbox在核心内但其中物理源框越界时仍保留完整阅读译文',async()=>{
        const f=fixture('blank-physical-outside-core',{sourceBoxes:[{x0:20,y0:40,x1:80,y1:60},{x0:20,y0:70,x1:80,y1:100}]}),result=await f.run(undefined,{x:0,y:50,width:400,height:100});
        expect(result.lines[0].renderSkipped).toBe(true);expect(result.mangaPatches?.patches).toEqual([]);expect(canvases).toHaveLength(0);
    });
    it.each([
        null,false,0,'', 'invalid',[],{},
        {x:.5,y:0,width:400,height:160},{x:-1,y:0,width:400,height:160},
        {x:0,y:-1,width:400,height:160},{x:0,y:0,width:0,height:160},
        {x:0,y:0,width:400,height:0},{x:0,y:0,width:401,height:160},
        {x:0,y:0,width:400,height:161},
    ])('明确提供的非法viewport %j 仅撤回补绘，不能退回全图权限',async viewport=>{
        const f=fixture(`blank-malformed-core-${JSON.stringify(viewport)}`),result=await f.run(undefined,viewport as ImageViewport);
        expect(result.lines[0]).toMatchObject({text:'译文完整',renderSkipped:true});expect(result.mangaPatches?.patches).toEqual([]);
        expect(canvases).toHaveLength(0);expect(mocks.mangaDraw).not.toHaveBeenCalled();expect(mocks.repair).not.toHaveBeenCalled();
    });
    it('非法补绘viewport不影响原本可绘制的正常漫画段落',async()=>{
        const f=fixture('blank-invalid-normal'),other:MangaRegion={text:'OTHER',bbox:{x0:120,y0:70,x1:170,y1:90},fontSize:10};f.rows.push(other);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['译文完整','KEEP','正常译文']}:undefined));
        const result=await f.run(undefined,null as unknown as ImageViewport);
        expect(result.lines[0].renderSkipped).toBe(true);expect(result.lines[2]).toMatchObject({text:'正常译文'});expect(result.lines[2].renderSkipped).toBeUndefined();
        expect(mocks.repair).toHaveBeenCalledOnce();expect(mocks.repair.mock.calls[0][3]).toMatchObject([{text:'正常译文',bbox:other.bbox}]);
        expect(mocks.mangaDraw).toHaveBeenCalledOnce();expect(mocks.mangaDraw.mock.calls[0][4]).toMatchObject([{text:'正常译文'}]);
    });
});

describe('普通图 guardOnly 非破坏性夹紧与多方向保护边界',()=>{
    it('原框不重叠时按左/右/上/下四个方向夹紧相邻 guardOnly 扩边，多源框与连续夹紧均生效',async()=>{
        imageOptions.push({width:200,height:160});
        // 中心标签 [50..90, 50..90)（高度 40 -> 掩码扩边 4px > 绘字横扩 2px），四面分离 guardOnly 触发全方向夹紧与已夹紧掩码复核
        const center={text:'Layer',bbox:{x0:50,y0:50,x1:90,y1:90},fontSize:40,sourceBoxes:[{x0:50,y0:50,x1:90,y1:90}]};
        const leftGuard={text:'',bbox:{x0:35,y0:50,x1:47,y1:90},guardOnly:true as const};
        const topGuard={text:'',bbox:{x0:50,y0:30,x1:90,y1:45},guardOnly:true as const};
        const bottomGuard={text:'',bbox:{x0:95,y0:95,x1:105,y1:105},guardOnly:true as const};
        // 右侧距原框 5px（drawBox x1=92 不碰 protectedBox x0=93，但 4px 掩码 x1=94 碰撞，触发 currentMaskClamp 分支）
        const rightMaskGuard={text:'',bbox:{x0:95,y0:50,x1:105,y1:90},guardOnly:true as const};
        const belowGuard={text:'',bbox:{x0:50,y0:94,x1:90,y1:106},guardOnly:true as const};
        const farGuard={text:'',bbox:{x0:160,y0:10,x1:175,y1:20},guardOnly:true as const};
        const far={text:'Done',bbox:{x0:140,y0:120,x1:175,y1:136},fontSize:16};
        mocks.mangaRecognize.mockResolvedValueOnce([center,leftGuard,topGuard,rightMaskGuard,belowGuard,bottomGuard,farGuard,far]);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['图层','完成']}:undefined));
        const result=await translateImageInOffscreen('guard-clamp-4sides','en','Page',undefined,'guard-clamp-4sides',false,'paddle');
        expect(result.lines.map(line=>[line.text,line.renderSkipped])).toEqual([['图层',undefined],['完成',undefined]]);
        const drawCall=mocks.draw.mock.calls.find(call=>call[1]==='图层')!;
        expect(drawCall[2]).toBeGreaterThanOrEqual(50);
        expect(drawCall[2]+drawCall[4]).toBeLessThanOrEqual(92);
        expect(drawCall[3]).toBeGreaterThanOrEqual(48);
        expect(drawCall[3]+drawCall[5]).toBeLessThanOrEqual(91);
    });

    it('同框既含 guardOnly 又含保留原文时按严格保护跳过，多源框含无效子框不夹紧放行',async()=>{
        imageOptions.push({width:200,height:120});
        // 1. 同一保护框同时出现 guardOnly 和保留品牌 KEEP -> 升级为非 guardOnly，触发跳过
        const target={text:'Layer',bbox:{x0:20,y0:40,x1:54,y1:56},fontSize:16};
        const sameBox={x0:57,y0:40,x1:75,y1:56};
        const guard={text:'',bbox:sameBox,guardOnly:true as const};
        const kept={text:'KEEP',bbox:sameBox,fontSize:16};
        mocks.mangaRecognize.mockResolvedValueOnce([target,guard,kept]);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['图层','KEEP']}:undefined));
        const strict=await translateImageInOffscreen('guard-upgrade-kept','en','Page',undefined,'guard-upgrade-kept',false,'paddle');
        expect(strict.lines.find(line=>line.sourceText==='Layer')).toMatchObject({renderSkipped:true});

        // 2. 候选含无效 sourceBox 且 drawBox 碰撞 guardOnly -> 拒绝夹紧并保守跳过
        imageOptions.push({width:200,height:120});
        const badSource={text:'Broken',bbox:{x0:20,y0:40,x1:54,y1:56},fontSize:16,sourceBoxes:[{x0:NaN,y0:40,x1:54,y1:56}]};
        mocks.mangaRecognize.mockResolvedValueOnce([badSource,guard]);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['损坏']}:undefined));
        const rejected=await translateImageInOffscreen('guard-invalid-source','en','Page',undefined,'guard-invalid-source',false,'paddle');
        expect(rejected.lines[0]).toMatchObject({renderSkipped:true});
    });
});

describe('Offscreen 性能与长图分段裁剪优化',()=>{
    it('普通图主画布启用 willReadFrequently，避免 GPU 读回退化',async()=>{
        await translateImageInOffscreen('read-frequent','en','Page');
        expect(canvases[0].getContext).toHaveBeenCalledWith('2d',{willReadFrequently:true});
    });

    it('漫画原位简单修补跳过整页拷回，并只上传非均匀修补区域的脏矩形',async()=>{
        imageOptions.push({width:400,height:240});
        const regions:MangaRegion[]=[
            {text:'UNIFORM',bbox:{x0:20,y0:20,x1:100,y1:40},fontSize:10,sourceBoxes:[{x0:20,y0:20,x1:100,y1:40}]},
            {text:'SIMPLE1',bbox:{x0:20,y0:100,x1:100,y1:120},fontSize:10,sourceBoxes:[{x0:20,y0:100,x1:100,y1:120}]},
            {text:'SIMPLE2',bbox:{x0:220,y0:160,x1:320,y1:180},fontSize:10,sourceBoxes:[{x0:220,y0:160,x1:320,y1:180}]},
        ];
        const input=new Uint8ClampedArray(400*240*4).fill(120),set=vi.spyOn(input,'set');
        vi.stubGlobal('document',{createElement:vi.fn(()=>{
            const canvas=makeCanvas();if(canvases.length===1)canvas.context.getImageData.mockReturnValue({data:input});return canvas;
        })});
        mocks.mangaRecognize.mockResolvedValueOnce(regions);
        mocks.sampleManga.mockReturnValueOnce([
            {color:'rgb(255,255,255)',uniform:true},
            {color:'rgb(200,200,200)',uniform:false},
            {color:'rgb(180,180,180)',uniform:false},
        ]);
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
            ?{success:true,translations:['均匀','修补一','修补二']}:undefined));
        const result=await translateImageInOffscreen('dirty-rects','en','Page',undefined,'dirty-rects',true);
        expect(set).not.toHaveBeenCalled();
        expect(canvases[0].context.putImageData).toHaveBeenCalledTimes(2);
        expect(canvases[0].context.putImageData).toHaveBeenNthCalledWith(1,{data:input},0,0,18,98,84,24);
        expect(canvases[0].context.putImageData).toHaveBeenNthCalledWith(2,{data:input},0,0,218,158,104,24);
        expect(result.mangaPatches?.patches).toHaveLength(3);
    });

    it('漫画多图块编码使用上限 4 的并发池复用临时画布并保持确定性顺序',async()=>{
        imageOptions.push({width:600,height:400});
        const regions:MangaRegion[]=Array.from({length:6},(_,index)=>{
            const x0=20+(index%3)*180,y0=20+Math.floor(index/3)*180;
            return {text:`LINE_${index}`,bbox:{x0,y0,x1:x0+80,y1:y0+20},fontSize:10,sourceBoxes:[{x0,y0,x1:x0+80,y1:y0+20}]};
        });
        mocks.mangaRecognize.mockResolvedValueOnce(regions);
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
            ?{success:true,translations:regions.map((_,index)=>`译文${index}`)}:undefined));
        let inFlight=0,peak=0,started=0;
        const pending:Array<{index:number;resolve:(value:string)=>void}>=[];
        mocks.encode.mockImplementation(()=>{
            const index=started++;
            inFlight++;peak=Math.max(peak,inFlight);
            return new Promise<string>(resolve=>{pending.push({index,resolve});});
        });
        const operation=translateImageInOffscreen('parallel-patches','en','Page',undefined,'parallel-patches',true);
        while(pending.length<4)await new Promise(resolve=>setTimeout(resolve,0));
        expect(peak).toBe(4);
        expect(canvases).toHaveLength(5);
        // 故意乱序完成首批 4 个图块，再完成剩余 2 个图块，验证输出顺序与画布复用。
        for(const order of [3,1,0,2]){
            const item=pending.find(entry=>entry.index===order)!;
            inFlight--;item.resolve(`data:image/png;base64,p${order}`);
        }
        while(pending.length<6)await new Promise(resolve=>setTimeout(resolve,0));
        expect(canvases).toHaveLength(5);
        for(const order of [5,4]){
            const item=pending.find(entry=>entry.index===order)!;
            inFlight--;item.resolve(`data:image/png;base64,p${order}`);
        }
        const result=await operation;
        expect(peak).toBe(4);
        expect(result.mangaPatches?.patches.map(patch=>patch.image)).toEqual([
            'data:image/png;base64,p0','data:image/png;base64,p1','data:image/png;base64,p2',
            'data:image/png;base64,p3','data:image/png;base64,p4','data:image/png;base64,p5',
        ]);
        expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
    });

    it.each(['error','abort'] as const)('并发编码中发生 %s 时停止后续图块并释放所有临时画布',async mode=>{
        imageOptions.push({width:600,height:400});
        const regions:MangaRegion[]=Array.from({length:6},(_,index)=>{
            const x0=20+(index%3)*180,y0=20+Math.floor(index/3)*180;
            return {text:`LINE_${index}`,bbox:{x0,y0,x1:x0+80,y1:y0+20},fontSize:10,sourceBoxes:[{x0,y0,x1:x0+80,y1:y0+20}]};
        });
        mocks.mangaRecognize.mockResolvedValueOnce(regions);
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
            ?{success:true,translations:regions.map((_,index)=>`译文${index}`)}:undefined));
        const controller=new AbortController();
        let calls=0;
        mocks.encode.mockImplementation(async()=>{
            const current=calls++;
            await new Promise(resolve=>setTimeout(resolve,0));
            if(current===0){
                if(mode==='abort'){controller.abort();return 'late';}
                throw new Error('patch encode failed');
            }
            return `data:image/png;base64,p${current}`;
        });
        const promise=translateImageInOffscreen('parallel-fail','en','Page',controller.signal,'parallel-fail',true);
        if(mode==='abort') await expect(promise).rejects.toMatchObject({name:'AbortError'});
        else await expect(promise).rejects.toThrow('patch encode failed');
        expect(calls).toBeLessThan(6);
        expect(canvases).toHaveLength(5);
        expect(canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
    });

    it('长图分段跳过严格落在上下左右 padding 区的文本，保留 1px 跨界与源框跨界文本，且不让段外可译行误伤段内接缝行',async()=>{
        imageOptions.push({width:400,height:600});
        const viewport:ImageViewport={x:50,y:150,width:300,height:300};
        const outTop:MangaRegion={text:'OUT_TOP',bbox:{x0:100,y0:130,x1:180,y1:150},fontSize:10,sourceBoxes:[{x0:100,y0:130,x1:180,y1:150}]};
        const outBottom:MangaRegion={text:'OUT_BOTTOM',bbox:{x0:100,y0:450,x1:180,y1:480},fontSize:10};
        const outLeft:MangaRegion={text:'OUT_LEFT',bbox:{x0:10,y0:200,x1:50,y1:220},fontSize:10};
        const outRight:MangaRegion={text:'OUT_RIGHT',bbox:{x0:350,y0:200,x1:390,y1:220},fontSize:10};
        const nearTop:MangaRegion={text:'NEAR_TOP',bbox:{x0:100,y0:151,x1:180,y1:170},fontSize:10,sourceBoxes:[{x0:100,y0:151,x1:180,y1:170}]};
        const straddle1px:MangaRegion={text:'STRADDLE',bbox:{x0:220,y0:130,x1:300,y1:151},fontSize:10,sourceBoxes:[{x0:220,y0:130,x1:300,y1:151}]};
        const sourceBoxStraddle:MangaRegion={text:'SOURCE_STRADDLE',bbox:{x0:60,y0:20,x1:120,y1:40},fontSize:10,sourceBoxes:[{x0:60,y0:20,x1:120,y1:40},{x0:220,y0:445,x1:300,y1:465}]};
        const inside:MangaRegion={text:'INSIDE',bbox:{x0:120,y0:260,x1:220,y1:280},fontSize:10,sourceBoxes:[{x0:120,y0:260,x1:220,y1:280}]};
        mocks.mangaRecognize.mockResolvedValueOnce([outTop,outBottom,outLeft,outRight,nearTop,straddle1px,sourceBoxStraddle,inside]);
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
            ?{success:true,translations:['边界邻近','跨界一像素','源框跨界','段内正文']}:undefined));
        const result=await translateImageInOffscreen('webtoon-strip','en','Page',undefined,'webtoon-strip',true,'paddle',viewport);
        const sentTexts=sendMessage.mock.calls.find(([m])=>m.type==='fluentReadImageTranslateTexts')![0].texts;
        expect(sentTexts).toEqual(['NEAR_TOP','STRADDLE','SOURCE_STRADDLE','INSIDE']);
        expect(result.lines.map(line=>[line.sourceText,line.text,line.renderSkipped===true])).toEqual([
            ['NEAR_TOP','边界邻近',false],
            ['STRADDLE','跨界一像素',false],
            ['SOURCE_STRADDLE','源框跨界',false],
            ['INSIDE','段内正文',false],
        ]);
        expect(mocks.repair.mock.calls[0][3].map((region:MangaRegion)=>region.text)).toEqual(['边界邻近','跨界一像素','源框跨界','段内正文']);
        expect(mocks.mangaDraw.mock.calls[0][4].map((region:MangaRegion)=>region.text)).toEqual(['边界邻近','跨界一像素','源框跨界','段内正文']);
    });

    it('长图分段 y=2048 接缝两侧 16px 内的两条正常可译行不会互相级联跳过，各自段内正常绘制',async()=>{
        // 段 0: contextTop=0, contextHeight=2304, viewport={x:0,y:0,width:800,height:2048}
        imageOptions.push({width:800,height:2304});
        const seg0LineAbove:MangaRegion={text:'ABOVE_SEAM',bbox:{x0:100,y0:2024,x1:260,y1:2044},fontSize:14,sourceBoxes:[{x0:100,y0:2024,x1:260,y1:2044}]};
        const seg0LineBelow:MangaRegion={text:'BELOW_SEAM',bbox:{x0:100,y0:2052,x1:260,y1:2072},fontSize:14,sourceBoxes:[{x0:100,y0:2052,x1:260,y1:2072}]};
        mocks.mangaRecognize.mockResolvedValueOnce([seg0LineAbove,seg0LineBelow]);
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
            ?{success:true,translations:['接缝上方译文']}:undefined));
        const res0=await translateImageInOffscreen('webtoon-seam-0','en','Page',undefined,'webtoon-seam-0',true,'paddle',{x:0,y:0,width:800,height:2048});
        expect(res0.lines).toHaveLength(1);
        expect(res0.lines[0]).toMatchObject({sourceText:'ABOVE_SEAM',text:'接缝上方译文'});
        expect(res0.lines[0].renderSkipped).toBeUndefined();
        expect(mocks.mangaDraw.mock.calls[0][4].map((r:MangaRegion)=>r.text)).toEqual(['接缝上方译文']);
        // 段 1: contextTop=1792, contextHeight=2560, viewport={x:0,y:256,width:800,height:2048}（y=2048 对应段内 y=256）
        imageOptions.push({width:800,height:2560});
        const seg1LineAbove:MangaRegion={text:'ABOVE_SEAM',bbox:{x0:100,y0:232,x1:260,y1:252},fontSize:14,sourceBoxes:[{x0:100,y0:232,x1:260,y1:252}]};
        const seg1LineBelow:MangaRegion={text:'BELOW_SEAM',bbox:{x0:100,y0:260,x1:260,y1:280},fontSize:14,sourceBoxes:[{x0:100,y0:260,x1:260,y1:280}]};
        mocks.mangaRecognize.mockResolvedValueOnce([seg1LineAbove,seg1LineBelow]);
        mocks.repair.mockImplementationOnce(async pixels=>pixels);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
            ?{success:true,translations:['接缝下方译文']}:undefined));
        const res1=await translateImageInOffscreen('webtoon-seam-1','en','Page',undefined,'webtoon-seam-1',true,'paddle',{x:0,y:256,width:800,height:2048});
        expect(res1.lines).toHaveLength(1);
        expect(res1.lines[0]).toMatchObject({sourceText:'BELOW_SEAM',text:'接缝下方译文'});
        expect(res1.lines[0].renderSkipped).toBeUndefined();
        expect(mocks.mangaDraw.mock.calls[1][4].map((r:MangaRegion)=>r.text)).toEqual(['接缝下方译文']);
    });

    it('带有效 viewport 时退化几何框不会静默跳过，仍交由保护逻辑保守跳过绘制',async()=>{
        imageOptions.push({width:400,height:400});
        const bad:MangaRegion={text:'BAD',bbox:{x0:NaN,y0:10,x1:50,y1:30},fontSize:10};
        const kept:MangaRegion={text:'KEEP',bbox:{x0:100,y0:200,x1:160,y1:220},fontSize:10};
        mocks.mangaRecognize.mockResolvedValueOnce([bad,kept]);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
            ?{success:true,translations:['译文','KEEP']}:undefined));
        const result=await translateImageInOffscreen('viewport-bad-box','en','Page',undefined,'viewport-bad-box',true,'paddle',{x:0,y:100,width:400,height:200});
        expect(result.lines[0]).toMatchObject({sourceText:'BAD',text:'译文',renderSkipped:true});
        expect(mocks.repair).not.toHaveBeenCalled();
    });

    it('漫画大字号气泡仅清字余量擦碰邻近数字保护框时安全夹紧蒙版并正常绘制，绝不触碰数字像素',async()=>{
        ordinaryAlphaCanvas(400,300,new Uint8ClampedArray(400*300*4));
        // fontSize=32 -> margin=7px -> 未夹紧蒙版 x1=167 擦碰 protectedBox.x0=164，但 rawUnion+2px(x1=162) 与保护框无交集
        const bubble={text:'待ってくれ！',bbox:{x0:100,y0:100,x1:160,y1:220},fontSize:32,sourceBoxes:[{x0:100,y0:100,x1:160,y1:220}],vertical:true as const};
        const numeric={text:'08:45',bbox:{x0:166,y0:120,x1:220,y1:144},fontSize:20,sourceBoxes:[{x0:166,y0:120,x1:220,y1:144}]};
        mocks.mangaRecognize.mockResolvedValueOnce([bubble,numeric]);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations:['等等我！']}:undefined));
        let raster:Uint8ClampedArray|undefined;
        mocks.repair.mockImplementationOnce(async(pixels,width,height,regions)=>{
            raster=pixels;
            for(const region of regions)for(const b of mangaMaskBoxes(region,width,height)){
                expect(b.x1).toBeLessThanOrEqual(164);
                for(let y=b.y0;y<b.y1;y++)for(let x=b.x0;x<b.x1;x++)pixels[(y*width+x)*4]=255;
            }
            return pixels;
        });
        const result=await translateImageInOffscreen('manga-mask-clamp','ja','Page',undefined,'manga-mask-clamp',true,'paddle');
        expect(result.lines[0]).toMatchObject({sourceText:'待ってくれ！',text:'等等我！'});
        expect(result.lines[0].renderSkipped).toBeUndefined();
        expect(mocks.mangaDraw).toHaveBeenCalledOnce();
        expect(raster).toBeDefined();
        for(let y=numeric.bbox.y0;y<numeric.bbox.y1;y++)for(let x=numeric.bbox.x0;x<numeric.bbox.x1;x++)
            expect(raster![(y*400+x)*4]).toBe(0);
    });
    it('多行自然段锚定中位源行高与源行距，并兼容零行距、退化源框高度及旋转框',async()=>{
        imageOptions.push({width:600,height:400});
        const fourLinePara:MangaRegion={
            text:'Line one line two line three line four',
            bbox:{x0:20,y0:20,x1:560,y1:160},
            fontSize:28,
            sourceBoxes:[
                {x0:20,y0:20,x1:560,y1:40},
                {x0:20,y0:54,x1:560,y1:74},
                {x0:20,y0:88,x1:560,y1:108},
                {x0:20,y0:122,x1:560,y1:142},
            ],
        };
        const zeroPitchDegenerate:MangaRegion={
            text:'Same row degenerate heights',
            bbox:{x0:20,y0:180,x1:560,y1:220},
            fontSize:18,
            sourceBoxes:[
                {x0:20,y0:180,x1:140,y1:180},
                {x0:150,y0:180,x1:260,y1:180},
                {x0:270,y0:180,x1:380,y1:180},
                {x0:390,y0:180,x1:500,y1:180},
            ],
        };
        const rotatedPara:MangaRegion={
            text:'Rotated four lines',
            bbox:{x0:20,y0:240,x1:120,y1:380},
            fontSize:20,
            quarterTurn:1,
            sourceBoxes:[
                {x0:20,y0:240,x1:40,y1:380},
                {x0:45,y0:240,x1:65,y1:380},
                {x0:70,y0:240,x1:90,y1:380},
                {x0:95,y0:240,x1:115,y1:380},
            ],
        };
        mocks.mangaRecognize.mockResolvedValueOnce([fourLinePara,zeroPitchDegenerate,rotatedPara]);
        sendMessage.mockImplementation((message,callback)=>callback(message.type==='fluentReadImageTranslateTexts'
            ?{success:true,translations:['第一行第二行第三行第四行','同行退化高度','旋转多行']}:undefined));
        const res=await translateImageInOffscreen('para-metrics','en','Page',undefined,'para-metrics',false,'paddle');
        expect(res.lines).toHaveLength(3);
        const firstDraw=mocks.draw.mock.calls.find(call=>call[1]==='第一行第二行第三行第四行')!;
        expect(firstDraw[7]).toBeCloseTo(20.4,4);
        expect(firstDraw[15]).toBe(34);
    });
    it.each([
        ['WebP 截图', 'data:image/webp;base64,UklGRh4='],
        ['JPEG 图片', 'data:image/jpeg;base64,/9j/4AAQ'],
    ])('%s 译图输出统一采用无损 PNG 编码，不二次有损压缩为 JPEG', async (_label, sourceDataUrl) => {
        imageOptions.push({width: 200, height: 120});
        mocks.mangaRecognize.mockResolvedValueOnce([{text: 'Hello UI', bbox: {x0: 20, y0: 20, x1: 140, y1: 44}}]);
        sendMessage.mockImplementation((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
            ? {success: true, translations: ['你好界面']} : undefined));
        const res = await translateImageInOffscreen(sourceDataUrl, 'en', 'Page', undefined, 'lossless-out', false, 'paddle');
        expect(res.image).toBeTruthy();
        expect(mocks.encode).toHaveBeenLastCalledWith(expect.anything(), undefined);
    });
    it('同语种原样跳过时透传 unchangedReason 且不擦除重绘原图（单图与漫画空图块）', async () => {
        sendMessage.mockImplementationOnce((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
            ? {success: true, translations: ['Modern Medical Report'], targetLanguage: 'en', unchangedReason: 'same-target-language'}
            : undefined));
        await expect(translateImageTextsInExtension(['Modern Medical Report'], 'Page', 'en')).resolves.toEqual({
            translations: ['Modern Medical Report'],
            targetLanguage: 'en',
            unchangedReason: 'same-target-language',
        });

        sendMessage.mockImplementationOnce((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
            ? {success: true, translations: ['Hello'], targetLanguage: 'en', unchangedReason: 'unknown-reason'}
            : undefined));
        await expect(translateImageTextsInExtension(['Hello'], 'Page', 'en')).resolves.toEqual({
            translations: ['Hello'],
            targetLanguage: 'en',
        });

        imageOptions.push({width: 240, height: 120});
        mocks.mangaRecognize.mockResolvedValueOnce([
            {text: 'Modern Medical Report', bbox: {x0: 10, y0: 10, x1: 220, y1: 36}},
            {text: 'Artificial intelligence helps doctors detect early symptoms accurately.', bbox: {x0: 10, y0: 44, x1: 230, y1: 90}},
        ]);
        sendMessage.mockImplementation((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
            ? {
                success: true,
                translations: [
                    'Modern Medical Report',
                    'Artificial intelligence helps doctors detect early symptoms accurately.',
                ],
                targetLanguage: 'en',
                unchangedReason: 'same-target-language',
            }
            : undefined));
        const singleRes = await translateImageInOffscreen('same-lang-single', 'en', 'Page', undefined, 'same-single', false, 'paddle');
        expect(singleRes).toMatchObject({
            image: '',
            imageUnchanged: true,
            unchangedReason: 'same-target-language',
        });
        expect(mocks.inpaint).not.toHaveBeenCalled();
        expect(mocks.draw).not.toHaveBeenCalled();
        expect(mocks.encode).not.toHaveBeenCalled();

        imageOptions.push({width: 240, height: 120});
        mocks.mangaRecognize.mockResolvedValueOnce([
            {text: 'Modern Medical Report', bbox: {x0: 10, y0: 10, x1: 220, y1: 36}, fontSize: 16},
        ]);
        const mangaRes = await translateImageInOffscreen('same-lang-manga', 'en', 'Page', undefined, 'same-manga', true, 'paddle');
        expect(mangaRes).toMatchObject({
            image: '',
            mangaPatches: {width: 240, height: 120, patches: []},
            unchangedReason: 'same-target-language',
        });
        expect(mocks.repair).not.toHaveBeenCalled();
        expect(mocks.mangaDraw).not.toHaveBeenCalled();
    });

    it('紧凑表行与受保护数值竖直 0-1px 相邻时按 rawBox 安全夹紧而不级联跳过，并合并重复保护框 rawBox', async () => {
        imageOptions.push({width: 300, height: 160});
        const above = {text: 'Model printing time', bbox: {x0: 20, y0: 20, x1: 180, y1: 38}, fontSize: 18};
        const numeric = {text: '12h50m', bbox: {x0: 120, y0: 38, x1: 185, y1: 56}, fontSize: 18};
        const dupGuard = {text: '', bbox: {x0: 120, y0: 38, x1: 185, y1: 56}, guardOnly: true as const};
        const below = {text: 'Total', bbox: {x0: 120, y0: 57, x1: 170, y1: 75}, fontSize: 18};
        mocks.mangaRecognize.mockResolvedValueOnce([above, numeric, dupGuard, below]);
        sendMessage.mockImplementation((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
            ? {success: true, translations: ['模型打印时间', '总计']} : undefined));
        const res = await translateImageInOffscreen('tight-vertical-table', 'en', 'Page', undefined, 'tight-table', false, 'paddle');
        expect(res.lines.find(l => l.sourceText === 'Model printing time')?.renderSkipped).toBeUndefined();
        expect(res.lines.find(l => l.sourceText === 'Total')?.renderSkipped).toBeUndefined();
        const drawAbove = mocks.draw.mock.calls.find(call => call[1] === '模型打印时间')!;
        const drawBelow = mocks.draw.mock.calls.find(call => call[1] === '总计')!;
        expect(drawAbove[3] + drawAbove[5]).toBeLessThanOrEqual(38);
        expect(drawBelow[3]).toBeGreaterThanOrEqual(57);
    });

    it('单行下拉框将上下 1px 边框处的竖直留白收紧至边框内，并把实测墨迹高度传入兄弟字号协调', async () => {
        const w = 320, h = 160;
        const pixels = opaqueAlphaPixels(w, h);
        for (let x = 20; x < 160; x++) {
            pixels.set([160, 160, 160, 255], (22 * w + x) * 4);
            pixels.set([160, 160, 160, 255], (47 * w + x) * 4);
        }
        for (let y = 28; y < 42; y++) for (let x = 35; x < 95; x += 2) pixels.set([20, 20, 20, 255], (y * w + x) * 4);
        for (let x = 20; x < 160; x++) {
            pixels.set([160, 160, 160, 255], (68 * w + x) * 4);
            pixels.set([160, 160, 160, 255], (98 * w + x) * 4);
        }
        for (let y = 76; y < 90; y++) for (let x = 35; x < 95; x += 2) pixels.set([20, 20, 20, 255], (y * w + x) * 4);
        ordinaryAlphaCanvas(w, h, pixels);
        mocks.mangaRecognize.mockResolvedValueOnce([
            {text: 'Auto', bbox: {x0: 30, y0: 24, x1: 110, y1: 46}, fontSize: 22},
            {text: 'Auto', bbox: {x0: 30, y0: 70, x1: 110, y1: 96}, fontSize: 26},
        ]);
        sendMessage.mockImplementation((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
            ? {success: true, translations: ['自动', '自动']} : undefined));
        const res = await translateImageInOffscreen('dropdown-border-clamp', 'en', 'Page', undefined, 'dropdown-clamp', false, 'paddle');
        expect(res.image).toBeTruthy();
        expect(mocks.draw).toHaveBeenCalledTimes(2);
        const [, , , y1, , h1] = mocks.draw.mock.calls[0];
        const [, , , y2, , h2] = mocks.draw.mock.calls[1];
        expect(y1).toBeGreaterThanOrEqual(23);
        expect(y1 + h1).toBeLessThanOrEqual(47);
        expect(y2).toBeGreaterThanOrEqual(69);
        expect(y2 + h2).toBeLessThanOrEqual(98);
    });

    it('clampDrawBoundsToHorizontalBorders 边界守护：透明底、短缓冲与窄框均原样返回', async () => {
        const {clampDrawBoundsToHorizontalBorders} = await import('@/src/features/image-translation/services/alphaMatteRenderer');
        const bounds = {x0: 10, y0: 16, x1: 60, y1: 44};
        const raw = {x0: 12, y0: 20, x1: 58, y1: 40};
        const pixels = opaqueAlphaPixels(80, 60);
        expect(clampDrawBoundsToHorizontalBorders(bounds, raw, pixels, 80, 60, [255, 250, 230, 128])).toBe(bounds);
        expect(clampDrawBoundsToHorizontalBorders(bounds, raw, new Uint8ClampedArray(4), 80, 60, [255, 250, 230, 255])).toBe(bounds);
        expect(clampDrawBoundsToHorizontalBorders(bounds, {x0: 12, y0: 20, x1: 15, y1: 40}, pixels, 80, 60, [255, 250, 230, 255])).toBe(bounds);
        expect(clampDrawBoundsToHorizontalBorders(bounds, raw, pixels, 80, 60, [255, 250, 230, 255])).toBe(bounds);
    });

    it('翻译等待期间重叠预加载像素外观，复用单一 Canvas 且不重复采样', async () => {
        const w = 120, h = 48;
        const pixels = opaqueAlphaPixels(w, h);
        for (let y = 14; y < 28; y++) for (let x = 14; x < 64; x += 2) pixels.set([20, 20, 20, 255], (y * w + x) * 4);
        ordinaryAlphaCanvas(w, h, pixels);
        mocks.mangaRecognize.mockResolvedValueOnce([{text: 'Hello', bbox: {x0: 12, y0: 12, x1: 68, y1: 30}, fontSize: 16}]);
        let complete: ((result: unknown) => void) | undefined;
        sendMessage.mockImplementation((message, callback) => {
            if (message.type === 'fluentReadImageTranslateTexts') complete = callback;
            else callback();
        });
        const operation = translateImageInOffscreen('overlap-preload', 'en', 'Page', undefined, 'overlap-preload');
        await vi.waitFor(() => {
            expect(complete).toBeTypeOf('function');
            expect(canvases).toHaveLength(1);
            expect(canvases[0].context.drawImage).toHaveBeenCalledTimes(1);
            expect(canvases[0].context.getImageData).toHaveBeenCalledTimes(1);
        });
        complete!({success: true, translations: ['你好'], targetLanguage: 'zh-Hans'});
        const result = await operation;
        expect(result.image).toBeTruthy();
        expect(canvases).toHaveLength(1);
        expect(canvases[0].context.drawImage).toHaveBeenCalledTimes(1);
        expect(canvases[0].context.getImageData).toHaveBeenCalledTimes(1);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect(mocks.draw).toHaveBeenCalledOnce();
    });

    it('翻译重叠预加载遇到受保护数字夹紧时，仅重采样被夹紧行且复用未夹紧行', async () => {
        const w = 220, h = 110;
        const pixels = opaqueAlphaPixels(w, h);
        for (let y = 14; y < 28; y++) for (let x = 14; x < 74; x += 2) pixels.set([20, 20, 20, 255], (y * w + x) * 4);
        for (let y = 72; y < 86; y++) for (let x = 14; x < 74; x += 2) pixels.set([20, 20, 20, 255], (y * w + x) * 4);
        ordinaryAlphaCanvas(w, h, pixels);
        mocks.mangaRecognize.mockResolvedValueOnce([
            {text: 'Alpha', bbox: {x0: 12, y0: 12, x1: 78, y1: 30}, fontSize: 18},
            {text: '12h50m', bbox: {x0: 12, y0: 30, x1: 78, y1: 48}, fontSize: 18},
            {text: 'Beta', bbox: {x0: 12, y0: 70, x1: 78, y1: 88}, fontSize: 18},
        ]);
        let complete: ((result: unknown) => void) | undefined;
        sendMessage.mockImplementation((message, callback) => {
            if (message.type === 'fluentReadImageTranslateTexts') complete = callback;
            else callback();
        });
        const operation = translateImageInOffscreen('overlap-clamp', 'en', 'Page', undefined, 'overlap-clamp');
        await vi.waitFor(() => {
            expect(complete).toBeTypeOf('function');
            expect(canvases).toHaveLength(1);
        });
        complete!({success: true, translations: ['阿尔法', '贝塔'], targetLanguage: 'zh-Hans'});
        const result = await operation;
        expect(result.image).toBeTruthy();
        expect(canvases).toHaveLength(1);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect(mocks.draw).toHaveBeenCalledTimes(2);
    });

    it('翻译重叠预加载在译文未变化、翻译失败或预加载取上下文失败时释放 Canvas 并传播错误', async () => {
        let complete: ((result: unknown) => void) | undefined;
        sendMessage.mockImplementation((message, callback) => {
            if (message.type === 'fluentReadImageTranslateTexts') complete = callback;
            else callback();
        });
        const unchangedOp = translateImageInOffscreen('overlap-unchanged', 'en', 'Page');
        await vi.waitFor(() => {
            expect(complete).toBeTypeOf('function');
            expect(canvases).toHaveLength(1);
        });
        complete!({success: true, translations: ['Hello']});
        await expect(unchangedOp).resolves.toMatchObject({imageUnchanged: true});
        expect(canvases[0]).toMatchObject({width: 0, height: 0});

        canvases.length = 0;
        complete = undefined;
        const failOp = translateImageInOffscreen('overlap-fail', 'en', 'Page');
        await vi.waitFor(() => {
            expect(complete).toBeTypeOf('function');
            expect(canvases).toHaveLength(1);
        });
        complete!({success: false, error: 'translate failed'});
        await expect(failOp).rejects.toThrow('translate failed');
        expect(canvases[0]).toMatchObject({width: 0, height: 0});

        canvases.length = 0;
        complete = undefined;
        nullContext = true;
        try {
            const ctxFailOp = translateImageInOffscreen('overlap-null-ctx', 'en', 'Page');
            await vi.waitFor(() => {
                expect(complete).toBeTypeOf('function');
                expect(canvases).toHaveLength(1);
                expect(canvases[0]).toMatchObject({width: 0, height: 0});
            });
            complete!({success: true, translations: ['你好']});
            await expect(ctxFailOp).rejects.toThrow('浏览器不支持图片处理');
        } finally {
            nullContext = false;
        }
    });

    it('部分段翻译失败时仅渲染成功段、保护失败段原图像素并在 readingLines 上保留 translationFailed（普通图与漫画）', async () => {
        imageOptions.push({width: 240, height: 160});
        mocks.mangaRecognize.mockResolvedValueOnce([
            {text: '100%', bbox: {x0: 10, y0: 10, x1: 60, y1: 30}},
            {text: 'First translated heading', bbox: {x0: 10, y0: 40, x1: 200, y1: 66}},
            {text: 'Second failed caption', bbox: {x0: 10, y0: 100, x1: 200, y1: 126}},
        ]);
        sendMessage.mockImplementation((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
            ? {
                success: true,
                translations: ['第一条成功译文', '意外被改写的失败段'],
                failedRegions: [{index: 1, error: 'rate limit'}],
            }
            : undefined));
        const normalRes = await translateImageInOffscreen('partial-normal', 'en', 'Page', undefined, 'partial-normal', false, 'paddle');
        expect(normalRes.image).toBeTruthy();
        expect(normalRes.imageUnchanged).toBeUndefined();
        expect(mocks.draw).toHaveBeenCalledTimes(1);
        expect(mocks.draw.mock.calls[0]?.[1]).toBe('第一条成功译文');
        expect(normalRes.lines).toHaveLength(3);
        expect(normalRes.lines[0]).toMatchObject({text: '100%', sourceText: '100%'});
        expect(normalRes.lines[0]?.translationFailed).toBeUndefined();
        expect(normalRes.lines[1]).toMatchObject({text: '第一条成功译文', sourceText: 'First translated heading'});
        expect(normalRes.lines[1]?.translationFailed).toBeUndefined();
        expect(normalRes.lines[2]).toMatchObject({
            text: 'Second failed caption',
            sourceText: 'Second failed caption',
            translationFailed: true,
        });

        mocks.draw.mockClear();
        mocks.repair.mockImplementationOnce(async (pixels: Uint8ClampedArray) => pixels);
        imageOptions.push({width: 240, height: 160});
        mocks.mangaRecognize.mockResolvedValueOnce([
            {text: 'Bubble one text', bbox: {x0: 10, y0: 10, x1: 100, y1: 40}, fontSize: 16},
            {text: 'Bubble two failed', bbox: {x0: 10, y0: 90, x1: 100, y1: 120}, fontSize: 16},
        ]);
        sendMessage.mockImplementation((message, callback) => callback(message.type === 'fluentReadImageTranslateTexts'
            ? {
                success: true,
                translations: ['气泡一译文', 'Bubble two failed'],
                failedRegions: [{index: 1, error: 'upstream 503'}],
            }
            : undefined));
        const mangaRes = await translateImageInOffscreen('partial-manga', 'ja', 'Page', undefined, 'partial-manga', true, 'paddle');
        expect(mangaRes.mangaPatches?.patches.length).toBeGreaterThan(0);
        expect(mangaRes.lines[0]?.translationFailed).toBeUndefined();
        expect(mangaRes.lines[1]).toMatchObject({
            text: 'Bubble two failed',
            sourceText: 'Bubble two failed',
            translationFailed: true,
        });
    });
});
