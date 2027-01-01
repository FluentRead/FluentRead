vi.mock('@/src/shared/onnx/resources', async original => ({...await original<any>(), paceLocalInference: mocks.pace}));
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
const mocks = vi.hoisted(() => ({assets:vi.fn(),assetsForLang:vi.fn(),optionalEn:vi.fn(),remove:vi.fn(),initialize:vi.fn(),recognize:vi.fn(),retryRecognition:vi.fn(),destroy:vi.fn(),options:vi.fn(),
    gpu:vi.fn(),cpuCreate:vi.fn(),sessions:[] as any[],detectors:[] as any[],recognitors:[] as any[],recognitionProcessor:vi.fn(),recognitionRun:vi.fn(),createProcessor:vi.fn(),inpaintDispose:vi.fn(),bitmapClose:vi.fn(),contexts:[] as any[],canvases:[] as any[],
    workerPrepare:vi.fn(),workerRequest:vi.fn(),workerRelease:vi.fn(),workerDispose:vi.fn(),encode:vi.fn(),planDeskew:vi.fn(),trimDeskew:vi.fn(),detectionRun:vi.fn(),pace:vi.fn((operation:()=>Promise<unknown>)=>operation()),
    tensorConstruct:vi.fn(),wasm:{numThreads:0,wasmPaths:undefined as unknown,proxy:true}}));
vi.mock('@/src/features/image-translation/runtime/offscreen/mangaOcrAssets', async importOriginal => ({...await importOriginal<any>(),loadMangaOcrAssets:mocks.assets,loadMangaOcrAssetsForLanguage:mocks.assetsForLang,loadOptionalEnInt8Assets:mocks.optionalEn,removeMangaOcrAssets:mocks.remove}));
vi.mock('onnxruntime-web/webgpu',()=>({env:{wasm:mocks.wasm},InferenceSession:{create:mocks.cpuCreate}}));
vi.mock('@/src/shared/onnx/webgpu',()=>({probeWebGpu:mocks.gpu,probeWebGpuAdapter:mocks.gpu}));
vi.mock('ppu-paddle-ocr/web',()=>({
    RecognitionService:class{platform={ort:{Tensor:class{constructor(public type:unknown,public data:unknown,public dims:unknown){mocks.tensorConstruct(this);}dispose=vi.fn();},InferenceSession:{}},canvas:{createProcessor:(canvas:unknown)=>mocks.recognitionProcessor(canvas)}};constructor(public session:unknown,public options:unknown,public debugging:unknown={}){mocks.recognitors.push(this);}async run(...args:unknown[]){return mocks.recognitionRun.apply(this,args);}},
    DetectionService:class{platform={canvas:{createProcessor:(canvas:unknown)=>mocks.createProcessor(canvas)}};constructor(public session:unknown,public options:unknown){mocks.detectors.push(this);}async run(...args:unknown[]){return mocks.detectionRun.apply(this,args);}},
    PaddleOcrService:class{constructor(public options:any){mocks.options(options)}recognitor={run:mocks.retryRecognition};detectionSession=mocks.sessions[0];recognitionSession=mocks.sessions[1];async initialize(){return mocks.initialize();}recognize=mocks.recognize;destroy=mocks.destroy;}
}));
vi.mock('@/src/features/image-translation/inpainting/mangaInpainting',()=>({mangaInpaintingRuntime:{dispose:mocks.inpaintDispose}}));
vi.mock('@/src/features/image-translation/runtime/offscreen/mangaInferenceClient',async original=>({...await original<any>(),mangaInferenceClient:{prepare:mocks.workerPrepare,request:mocks.workerRequest,release:mocks.workerRelease,dispose:mocks.workerDispose}}));
vi.mock('@/src/features/image-translation/core/imageEncoding',()=>({encodeImageCanvas:mocks.encode}));
vi.mock('@/src/features/image-translation/ocr/mangaOcrDeskew',async original=>({...await original<any>(),planMangaOcrDeskew:mocks.planDeskew,trimMangaOcrDeskew:mocks.trimDeskew}));
import {createBrowserMangaOcr, createMangaOcrRuntime, mangaOcrRuntime,padMangaOcrDetectionBox,shouldRotateMangaOcrRetry,shouldRescanTallMangaLatin,planMangaRubyRescueCrops,shouldSkipMangaBubbleReOcr,isLowContrastOcrWatermark,sanitizeImageOcrItem} from '@/src/features/image-translation/ocr/mangaOcr';
import {removeMangaModels, disposeMangaModels} from '@/src/features/image-translation/runtime/offscreen/mangaModelLifecycle';
import * as mangaOcrColor from '@/src/features/image-translation/ocr/mangaOcrColor';
import {planMangaOcrTiles, mergeMangaOcrTiles,collectMangaOcrTileNumericEvidence} from '@/src/features/image-translation/ocr/mangaOcrTiles';
import * as mangaWhitespace from '@/src/features/image-translation/ocr/mangaRecognitionWhitespace';
import {collectMangaRegions} from '@/src/features/image-translation/ocr/mangaBubbles';
import {getMangaViewWordBoundaryProvenance} from '@/src/features/image-translation/ocr/mangaViewWordBoundary';
import {getImageParagraphGapEvidence} from '@/src/features/image-translation/layout/imageParagraphGapEvidence';
// 原生会话端口仍用fake推理，feeds保持SDK真实固定输入域，不以空对象绕过门禁。
const recognitionFeeds=()=>({x:{type:'float32',dims:[1,3,48,8]}});
const opaquePixels=()=>{const pixels=new Uint8ClampedArray(200*200*4);for(let index=3;index<pixels.length;index+=4)pixels[index]=255;return pixels;};
const response = {results:[{text:'Hello world',confidence:0.99,box:{x:10,y:10,width:100,height:20}}]};
const deferred = <T,>() => {let resolve!:(v:T)=>void,reject!:(e:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}};
const tick = async () => {for(let i=0;i<6;i++)await Promise.resolve()};
beforeEach(()=>{vi.stubGlobal('WebAssembly',{...WebAssembly,Suspending:function(){},promising:function(){}});mocks.detectionRun.mockReset().mockResolvedValue([]);});
beforeEach(()=>{vi.useFakeTimers();vi.clearAllMocks();vi.stubGlobal('WebAssembly',{...WebAssembly,Suspending:function(){},promising:function(){}});mocks.contexts=[];mocks.canvases=[];mocks.sessions=[];mocks.detectors=[];mocks.recognitors=[];mocks.recognitionProcessor.mockReset();mocks.createProcessor.mockReset();mocks.gpu.mockResolvedValue({available:false,info:''});mocks.assets.mockResolvedValue({charactersDictionary:new ArrayBuffer(4)});mocks.assetsForLang.mockReset();mocks.optionalEn.mockReset().mockResolvedValue(undefined);mocks.initialize.mockResolvedValue(undefined);mocks.destroy.mockResolvedValue(undefined);mocks.remove.mockResolvedValue(undefined);mocks.inpaintDispose.mockResolvedValue(undefined);mocks.recognize.mockResolvedValue(response);vi.stubGlobal('GPUDevice',class{get adapterInfo(){return {};}});vi.stubGlobal('chrome',{runtime:{getURL:(p:string)=>'chrome-extension://test'+p}});vi.stubGlobal('fetch',vi.fn(async()=>new Response(new Uint8Array([1,2,3]))));
    mocks.recognitionRun.mockReset().mockImplementation((...args:unknown[])=>mocks.retryRecognition(...args));mocks.retryRecognition.mockReset().mockResolvedValue([]);mocks.planDeskew.mockReset().mockReturnValue(undefined);mocks.trimDeskew.mockReset().mockReturnValue(undefined);mocks.workerPrepare.mockReset().mockResolvedValue(undefined);mocks.workerRequest.mockReset().mockResolvedValue(response);mocks.workerRelease.mockReset().mockResolvedValue(undefined);mocks.encode.mockReset().mockResolvedValue('data:image/png;base64,rasterized');
    vi.stubGlobal('createImageBitmap',vi.fn(async()=>({width:200,height:200,close:mocks.bitmapClose})));
    vi.stubGlobal('document',{createElement:vi.fn(()=>{const ctx={drawImage:vi.fn(),fillRect:vi.fn(),putImageData:vi.fn(),translate:vi.fn(),rotate:vi.fn(),getImageData:vi.fn(()=>({data:opaquePixels()}))};const canvas={width:0,height:0,getContext:vi.fn(()=>ctx)};mocks.contexts.push(ctx);mocks.canvases.push(canvas);return canvas;})});
});
beforeEach(()=>{mocks.tensorConstruct.mockReset();});
afterEach(async()=>{await mangaOcrRuntime.dispose().catch(()=>undefined);vi.clearAllTimers();vi.useRealTimers();vi.unstubAllGlobals();vi.restoreAllMocks()});

describe('原批次结束后的检测核心接纳',()=>{
    function fixture(clone=false,transparent=false){
        const data=new Float32Array(224*224).fill(.1);data[15*224+35]=.9;
        const run=vi.fn(async()=>({probability:{dims:[1,1,224,224],data}})),session={run,outputNames:['probability']};mocks.sessions=[session];
        const regions=[10,30,50].map(x=>({bbox:{x0:x,y0:10,x1:x+10,y1:20},area:100}));
        mocks.createProcessor.mockImplementation(()=>({findRegions:vi.fn(()=>regions)}));
        let boxes:any[]=[],raw:any[]=[];
        mocks.detectionRun.mockImplementation(async function(this:any){
            await this.session.run({x:{type:'float32',dims:[1,3,224,224]}});
            const mapped=this.platform.canvas.createProcessor({width:224,height:224}).findRegions({padding:{vertical:.1,horizontal:.2},scale:1});
            boxes=mapped.map(({bbox:b}:any)=>({x:b.x0,y:b.y0,width:b.x1-b.x0,height:b.y1-b.y0}));return boxes;
        });
        mocks.recognize.mockImplementation(async function(this:any,canvas:unknown){
            const found=await this.detector.run(canvas);raw=found.map((box:any,index:number)=>({text:['SA','OK','17'][index],confidence:.99,box:clone?{...box}:box}));return {results:raw};
        });
        if(transparent){
            const original=vi.mocked(document.createElement).getMockImplementation()!;let first=true;
            vi.mocked(document.createElement).mockImplementation(()=>{const canvas=original('canvas');if(first){first=false;const pixels=opaquePixels();pixels[3]=0;mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});}return canvas;});
        }
        return{data,run,get boxes(){return boxes;},get raw(){return raw;}};
    }
    it('原检测框和识别批次全部保留，弱纹理不进入正文，原数字仍进入保护',async()=>{
        const f=fixture(),before=f.data.slice(),port=await createBrowserMangaOcr();const page=await port.recognize('core',{flatten:true,noCache:true,strategy:'per-box'});
        expect(f.boxes).toHaveLength(3);expect(f.raw.map(x=>x.text)).toEqual(['SA','OK','17']);expect(page.results.map(x=>x.text)).toEqual(['OK']);
        expect(page.results[0]).toBe(f.raw[1]);expect(page.numericEvidence).toEqual([f.raw[2]]);expect(f.run).toHaveBeenCalledOnce();expect(mocks.recognize).toHaveBeenCalledOnce();expect(f.data).toEqual(before);
        expect(mocks.detectors[0].detectionCore.rejects(f.boxes[0])).toBe(false);await port.destroy();
    });
    it('返回的Box克隆没有原身份时保持全部原结果',async()=>{
        const f=fixture(true),port=await createBrowserMangaOcr();const page=await port.recognize('cloned',{flatten:true,noCache:true,strategy:'per-box'});
        expect(page.results).toEqual(f.raw);expect(page.results[0].box).not.toBe(f.boxes[0]);await port.destroy();
    });
    it('含透明像素页面不缓存不透明 pagePixelsForDetection，仍保留原检测结果',async()=>{
        const f=fixture(false,true),port=await createBrowserMangaOcr();const page=await port.recognize('transparent',{flatten:true,noCache:true,strategy:'per-box'});
        expect(page.results.map(x=>x.text)).toEqual(['OK']);expect(f.run).toHaveBeenCalledOnce();await port.destroy();
    });
});

describe('原识别完成后的弱连接检测框补救',()=>{
    const options={flatten:true as const,noCache:true as const,strategy:'per-box' as const};
    function fixture(ink=true){
        const data=new Float32Array(224*224),pixels=new Uint8ClampedArray(200*200*4);
        for(let y=0;y<200;y++)for(let x=0;x<200;x++)pixels.set([245,240,221,255],(y*200+x)*4);
        for(let y=20;y<180;y++)for(let x=20;x<180;x++)data[y*224+x]=.1;
        for(let y=70;y<82;y++)for(let x=40;x<136;x++){
            data[y*224+x]=.9;
            if(ink&&(x-40)%8<4)pixels.set([30,30,30,255],(y*200+x)*4);
        }
        const run=vi.fn(async()=>({probability:{dims:[1,1,224,224],data}}));mocks.sessions=[{run,outputNames:['probability']}];
        mocks.createProcessor.mockImplementation(()=>({findRegions:vi.fn(()=>[{bbox:{x0:20,y0:20,x1:180,y1:180},area:25600}])}));
        mocks.detectionRun.mockImplementation(async function(this:any,canvas:any){
            await this.session.run({x:{type:'float32',dims:[1,3,224,224]}});
            return this.platform.canvas.createProcessor({width:224,height:224}).findRegions({padding:{vertical:.1,horizontal:.2},scale:1})
                .map(({bbox:b}:any)=>({x:b.x0,y:b.y0,width:Math.min(b.x1,canvas.width)-b.x0,height:Math.min(b.y1,canvas.height)-b.y0}));
        });
        let service:any,raw:any[]=[];
        mocks.recognize.mockImplementation(async function(this:any,canvas:any){
            service=this;raw=(await this.detector.run(canvas)).map((box:any)=>({text:'O HE C N T',confidence:.69,box}));return {results:raw};
        });
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{const canvas=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});return canvas;});
        mocks.retryRecognition.mockImplementation(async(_canvas,boxes)=>[{text:'CHECK THE SOUTH GATE',confidence:.997,box:boxes[0]}]);
        return{pixels,data,run,get raw(){return raw;},get service(){return service;}};
    }
    it('原检测与原批次不变，双裁图一致后才替换巨大错框，复用原像素且释放所有画布',async()=>{
        const f=fixture(),pixels=f.pixels.slice(),probabilities=f.data.slice(),port=await createBrowserMangaOcr();
        const page=await port.recognize('bridged title',options);
        expect(page.results).toEqual([{text:'CHECK THE SOUTH GATE',confidence:.997,box:{x:36,y:66,width:104,height:20}}]);
        expect(f.raw).toEqual([{text:'O HE C N T',confidence:.69,box:{x:0,y:4,width:200,height:192}}]);
        expect(f.run).toHaveBeenCalledOnce();expect(mocks.recognize).toHaveBeenCalledOnce();
        expect(mocks.retryRecognition.mock.calls.map(call=>[call[1],call[3],call[4]])).toEqual([
            [[{x:0,y:0,width:104,height:20}],'per-box',undefined],
            [[{x:0,y:0,width:108,height:24}],'per-box',undefined],
        ]);
        expect(mocks.contexts[0].getImageData.mock.calls).toEqual([[0,0,200,200]]);
        expect(mocks.contexts[1].drawImage).toHaveBeenCalledWith(mocks.canvases[0],36,66,104,20,0,0,104,20);
        expect(mocks.contexts[2].drawImage).toHaveBeenCalledWith(mocks.canvases[0],34,64,108,24,0,0,108,24);
        expect(f.pixels).toEqual(pixels);expect(f.data).toEqual(probabilities);expect(f.service.detector.detectionCore.takeRefinements()).toEqual([]);
        expect(mocks.canvases).toHaveLength(3);expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });
    it('没有完整源墨迹时不发起附加推理，保留原结果及其身份',async()=>{
        const f=fixture(false),port=await createBrowserMangaOcr(),page=await port.recognize('blank source',options);
        expect(page.results[0]).toBe(f.raw[0]);expect(mocks.retryRecognition).not.toHaveBeenCalled();expect(mocks.canvases).toHaveLength(1);await port.destroy();
    });
    it.each([false,true])('新增数值复核仍进入保护，不丢已有保护证据：existing=%s',async existing=>{
        const f=fixture(),number={text:'18',confidence:.99,box:{x:170,y:10,width:10,height:10}},original=mocks.recognize.getMockImplementation()!;
        mocks.recognize.mockImplementation(async function(this:any,...args:unknown[]){const page=await original.apply(this,args);return {...page,...(existing?{numericEvidence:[number]}:{})};});
        mocks.retryRecognition.mockImplementation(async(_canvas,boxes)=>[{text:'42',confidence:.998,box:boxes[0]}]);
        const port=await createBrowserMangaOcr(),page=await port.recognize('bridged number',options);
        expect(page.results[0]).toMatchObject({text:'42',box:{x:36,y:66,width:104,height:20}});
        expect(page.numericEvidence).toEqual([...(existing?[number]:[]),page.results[0]]);expect(f.run).toHaveBeenCalledOnce();await port.destroy();
    });
    it('局部气泡和局部数字均阻止补救盖过已有文字，数字保护超限前不修改页对象',async()=>{
        const f=fixture(),port=await createBrowserMangaOcr();await port.recognize('capture service',options);
        const core=f.service.detector.detectionCore,record={core:{x0:40,y0:70,x1:136,y1:82},crop:{x0:36,y0:66,x1:140,y1:86},parent:{x0:0,y0:4,x1:200,y1:196},area:1152,pageWidth:200,pageHeight:200};
        vi.spyOn(core,'takeRefinements').mockImplementation(()=>[record]);
        const candidate={text:'existing',confidence:.99,box:{x:40,y:70,width:96,height:12}},canvas={width:200,height:200};
        mocks.retryRecognition.mockClear();
        for(const bubble of [{results:[candidate]},{results:[],numericEvidence:[candidate]}]){
            const page={results:f.raw};await f.service.recoverDetectionFrames(canvas,f.pixels,page,[bubble]);expect(page.results).toBe(f.raw);
        }
        expect(mocks.retryRecognition).not.toHaveBeenCalled();
        mocks.retryRecognition.mockImplementation(async(_canvas,boxes)=>[{text:'42',confidence:.998,box:boxes[0]}]);
        const numericEvidence=Array(4096).fill({text:'18',confidence:.99,box:{x:170,y:10,width:10,height:10}}),page={results:f.raw,numericEvidence};
        await expect(f.service.recoverDetectionFrames(canvas,f.pixels,page,[])).rejects.toThrow('数字保护区域过于复杂');
        expect(page.results).toBe(f.raw);expect(page.numericEvidence).toBe(numericEvidence);expect(mocks.retryRecognition).toHaveBeenCalledTimes(2);await port.destroy();
    });
    it.each(['cancel','throw','sdk-swallowed','no-context'])('补救失败仍报告首因并释放资源，同一会话下一页可重试：%s',async stage=>{
        const f=fixture(),controller=new AbortController(),failure=new Error('refinement inference failed');
        const recognitionSession={run:vi.fn().mockRejectedValue(failure),release:vi.fn()};mocks.sessions.push(recognitionSession);
        if(stage==='no-context'){
            const factory=vi.mocked(document.createElement).getMockImplementation()!;
            vi.mocked(document.createElement).mockImplementation(()=>{const canvas=factory('canvas') as HTMLCanvasElement;if(mocks.canvases.length===2)vi.mocked(canvas.getContext).mockReturnValue(null);return canvas;});
        }
        mocks.retryRecognition.mockImplementationOnce(async()=>{
            if(stage==='cancel')controller.abort();
            if(stage==='throw')throw failure;
            if(stage==='sdk-swallowed')try{await recognitionSession.run(recognitionFeeds());}catch{}
            return [];
        });
        const port=await createBrowserMangaOcr(),pending=port.recognize('failed supplement',{...options,signal:controller.signal});
        if(stage==='cancel')await expect(pending).rejects.toMatchObject({name:'AbortError'});
        else if(stage==='no-context')await expect(pending).rejects.toThrow('浏览器不支持图片处理');
        else await expect(pending).rejects.toBe(failure);
        expect(f.service.detector.detectionCore.takeRefinements()).toEqual([]);expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);expect(mocks.bitmapClose).toHaveBeenCalledOnce();
        mocks.retryRecognition.mockReset().mockImplementation(async(_canvas,boxes)=>[{text:'CHECK THE SOUTH GATE',confidence:.997,box:boxes[0]}]);
        expect((await port.recognize('next page',options)).results[0].text).toBe('CHECK THE SOUTH GATE');await port.destroy();
    });
});

it('两个独立注音候选按实际墨迹量排序，不以正文左右顺序占用优先位置',()=>{
    const pixels=new Uint8ClampedArray(400*400*4).fill(255);
    for(const [x0,y0,x1,y1]of [[80,28,88,55],[280,108,284,122]])for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)pixels.set([0,0,0,255],(y*400+x)*4);
    const left={text:'天地玄黄',confidence:.99,box:{x:50,y:20,width:20,height:100}},right={text:'宇宙洪荒',confidence:.99,box:{x:250,y:100,width:20,height:100}};
    const plans=planMangaRubyRescueCrops({results:[left,right]},400,400,pixels);
    expect(plans.map(p=>p.inkPixels)).toEqual([216,56]);expect(plans.map(p=>p.side.x0)).toEqual([72,272]);
});

describe('普通图片的段落静区证明生产与实际结果绑定',()=>{
    function paragraphFixture(alpha=255){
        const pixels=new Uint8ClampedArray(200*200*4);
        for(let y=0;y<200;y++)for(let x=0;x<200;x++)pixels.set([24+(alpha===224?Math.floor(x/5):0),44,68,alpha],(y*200+x)*4);
        const results=[{text:'First complete line',confidence:.99,box:{x:40,y:40,width:90,height:14}},
            {text:'Second complete line',confidence:.99,box:{x:40,y:74,width:90,height:14}}];
        for(const item of results)for(let x=item.box.x+4;x<item.box.x+item.box.width-4;x+=8)
            for(let y=item.box.y+2;y<item.box.y+12;y++)for(let dx=0;dx<3;dx++)pixels.set([240,245,250,255],(y*200+x+dx)*4);
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{
            const canvas=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});return canvas;
        });
        mocks.recognize.mockResolvedValue({results});
        return{pixels,results,options:{flatten:true as const,noCache:true as const,strategy:'per-box' as const,mangaParagraphGapEvidence:true as const}};
    }
    it.each([255,224])('alpha=%s复用既有整图读取，证明随结果graph克隆后只绑定实际数组和原图',async alpha=>{
        const f=paragraphFixture(alpha),port=await createBrowserMangaOcr(),page=await port.recognize('source',f.options);
        expect(page.imageParagraphGapProofs).toHaveLength(1);
        expect(mocks.recognize).toHaveBeenCalledOnce();expect(mocks.canvases).toHaveLength(1);
        expect(mocks.contexts.flatMap(context=>context.getImageData.mock.calls)).toEqual([[0,0,200,200]]);
        expect(mocks.contexts[0].putImageData).not.toHaveBeenCalled();
        expect(mocks.contexts[0].fillRect).toHaveBeenCalledTimes(alpha===255?0:1);
        if(alpha!==255)expect(mocks.contexts[0].fillRect).toHaveBeenCalledWith(0,0,200,200);
        expect(f.pixels[3]).toBe(alpha);
        expect(page.results).toEqual(f.results);expect(page.results[0]).toBe(f.results[0]);
        const cloned=structuredClone(page);
        // structured clone必须保留同一消息graph内部的原端点引用；不接受按坐标重建的替代对象。
        expect(cloned.imageParagraphGapProofs![0].previous).toBe(cloned.results[0]);
        expect(cloned.imageParagraphGapProofs![0].next).toBe(cloned.results[1]);
        const runtime=createMangaOcrRuntime(async()=>({recognize:vi.fn(async()=>cloned),destroy:vi.fn()}));
        const regions=await runtime.recognize('original-uri','en',200,200,undefined,undefined,undefined,'image');
        const evidence=getImageParagraphGapEvidence(regions,'original-uri',200,200)!;
        expect(evidence).toBeDefined();expect(evidence.successor(regions[0])).toBe(regions[1]);
        expect(getImageParagraphGapEvidence([...regions],'original-uri',200,200)).toBeUndefined();
        expect(getImageParagraphGapEvidence(regions,'different-uri',200,200)).toBeUndefined();
        expect(getImageParagraphGapEvidence(regions,'original-uri',199,200)).toBeUndefined();
        expect(getImageParagraphGapEvidence(structuredClone(regions),'original-uri',200,200)).toBeUndefined();
        expect(JSON.stringify(regions)).not.toMatch(/imageParagraph|proof|pixels|Snapshot/iu);
        expect(regions).toHaveLength(2);expect(regions.every(region=>region.sourceBoxes===undefined)).toBe(true);
        await runtime.dispose();await port.destroy();
    });
    it('漫画段落侧车复用同次原图像素，不请求普通图片检测帧',async()=>{
        paragraphFixture();const port=await createBrowserMangaOcr();
        const page=await port.recognize('manga source',{flatten:true,noCache:true,strategy:'per-box',mangaParagraphGapEvidence:true});
        expect(page.imageParagraphGapProofs).toHaveLength(1);
        expect(mocks.recognize).toHaveBeenCalledOnce();expect(mocks.canvases).toHaveLength(1);
        expect(mocks.contexts.flatMap(context=>context.getImageData.mock.calls)).toEqual([[0,0,200,200]]);
        await port.destroy();
    });
    it('漫画请求不生产段落例外，不透明无候选图片也保持单次读取和原识别次数',async()=>{
        const f=paragraphFixture(),port=await createBrowserMangaOcr();
        const manga=await port.recognize('manga',{flatten:true,noCache:true,strategy:'per-box'});
        expect(manga.imageParagraphGapProofs).toBeUndefined();
        mocks.recognize.mockResolvedValue({results:[f.results[0]]});
        const image=await port.recognize('ordinary-no-pair',f.options);
        expect(image.imageParagraphGapProofs).toBeUndefined();expect(mocks.recognize).toHaveBeenCalledTimes(2);
        expect(mocks.contexts.flatMap(context=>context.getImageData.mock.calls)).toEqual([[0,0,200,200],[0,0,200,200]]);
        expect(mocks.canvases).toHaveLength(2);await port.destroy();
    });
});

it('方向复识别覆盖原数字时保留原始物理证据，避免重跑模型',async()=>{
    const source={text:'90%',confidence:.8,box:{x:30,y:20,width:20,height:100}};
    mocks.recognize.mockResolvedValueOnce({results:[source]});
    mocks.retryRecognition.mockResolvedValueOnce([{text:'SALE',confidence:.95,box:{...source.box}}]);
    const port=await createBrowserMangaOcr(),page=await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
    expect(page.results).toEqual([{text:'SALE',confidence:.95,box:source.box}]);expect(page.numericEvidence).toEqual([source]);
    const {collectMangaRegions}=await import('@/src/features/image-translation/ocr/mangaBubbles');
    expect(collectMangaRegions(page,'en',200,200,'image').filter(item=>item.guardOnly).map(item=>item.bbox))
        .toEqual([{x0:30,y0:20,x1:50,y1:120}]);
    expect(mocks.recognize).toHaveBeenCalledOnce();expect(mocks.retryRecognition).toHaveBeenCalledOnce();await port.destroy();
});

describe('原图长框中的旋转标签',()=>{
    const options={flatten:true as const,noCache:true as const,strategy:'per-box' as const};
    const width=200,height=400,parent={x:80,y:40,width:50,height:320};
    const coarse={text:'P A N EL',confidence:.931,box:parent};
    function prepare(mode:'normal'|'budget'|'context'|'cancel'|'local'='normal',abort?:AbortController){
        const pixels=new Uint8ClampedArray(width*height*4);
        for(let offset=0;offset<pixels.length;offset+=4)pixels.set([33,35,38,255],offset);
        for(let y=151;y<216;y++)for(let x=97;x<111;x++)if(x%4!==0&&(y-151)%6<4)pixels.set([240,242,245,255],(y*width+x)*4);
        if(mode==='local'){
            for(const top of [68,248]){
                for(let y=top;y<top+40;y++)for(let x=10;x<55;x++)pixels.set([255,255,255,255],(y*width+x)*4);
                for(let y=top+16;y<top+20;y++)for(let x=25;x<29;x++)pixels.set([0,0,0,255],(y*width+x)*4);
            }
        }
        mocks.sessions=[{run:vi.fn()}];
        vi.mocked(createImageBitmap).mockResolvedValue({width,height,close:mocks.bitmapClose} as never);
        mocks.detectionRun.mockResolvedValueOnce([{x:15,y:25,width:20,height:20},...Array(17).fill(parent)]);
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{
            const canvas=factory('canvas') as HTMLCanvasElement;
            if(mocks.canvases.length===1)mocks.contexts[0].getImageData.mockReturnValue({data:pixels});
            if(mode==='context'&&mocks.canvases.length===2)vi.mocked(canvas.getContext).mockReturnValue(null);
            return canvas;
        });
        mocks.recognize.mockImplementation(async function(this:any,canvas:HTMLCanvasElement){
            await this.detector.run(canvas);
            if(canvas.width===width){
                if(mode==='budget')this.remainingPreprocessingPixels=0;
                if(mode==='local')return {results:[coarse,{text:'27',confidence:.993,box:{x:157,y:220,width:14,height:10}}]};
                return {results:[coarse]};
            }
            if(mode==='local'&&canvas.width!==360)return {results:[{text:'42',confidence:.994,box:{x:15,y:21,width:36,height:18}},{text:'SIDE',confidence:.994,box:{x:135+8+15,y:21,width:36,height:18}}]};
            if(mocks.contexts.at(-1).rotate.mock.calls[0][0]>0){
                if(mode==='cancel')abort!.abort();
                return {results:[{text:'9 L',confidence:.79,box:{x:161,y:46,width:68,height:20}}]};
            }
            return {results:[{text:'PANEL 9',confidence:.995,box:{x:129,y:45,width:68,height:20}}]};
        });
    }

    it('复用会话和原图读回，两个方向映回紧凑物理框，两种收集策略均保留方向',async()=>{
        prepare();
        const port=await createBrowserMangaOcr();
        try {
            const page=await port.recognize('spine',options);
            expect(page.results).toEqual([{text:'PANEL 9',confidence:.995,quarterTurn:-1,box:{x:97,y:149,width:20,height:68}}]);
            expect(mocks.detectionRun).toHaveBeenCalledTimes(3);
            expect(mocks.contexts[0].getImageData.mock.calls).toEqual([[0,0,width,height]]);
            expect(mocks.contexts[1].translate).toHaveBeenCalledWith(340,32);
            expect(mocks.contexts[1].rotate).toHaveBeenCalledWith(Math.PI/2);
            expect(mocks.contexts[2].translate).toHaveBeenCalledWith(20,82);
            expect(mocks.contexts[2].rotate).toHaveBeenCalledWith(-Math.PI/2);
            for(const profile of ['image','manga'] as const){
                const [line]=collectMangaRegions(page,'en',width,height,profile);
                expect(line).toMatchObject({text:'PANEL 9',quarterTurn:-1,fontSize:20,textAlign:'center',sourceBoxes:[line.bbox]});
                expect(line.vertical).toBeUndefined();
            }
            const japanese=collectMangaRegions({...page,results:page.results.map(item=>({...item,text:'VOL 08'}))},'ja',width,height,'manga');
            expect(japanese[0]).toMatchObject({text:'VOL 08',quarterTurn:-1});
            const next=await port.recognize('next page',options);
            expect(next.results).toEqual([coarse]);
            expect(mocks.detectionRun).toHaveBeenCalledTimes(4);
            expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        } finally {await port.destroy();}
    });

    it('剩余像素不足时保护粗框，不新增推理',async()=>{
        prepare('budget');const port=await createBrowserMangaOcr();
        try {
            const page=await port.recognize('spine',options);
            expect(page.results).toEqual([{...coarse,preserveSource:true}]);
            expect(mocks.recognize).toHaveBeenCalledOnce();
            for(const profile of ['image','manga'] as const)expect(collectMangaRegions(page,'en',width,height,profile)[0]).toMatchObject({
                preserveSource:true,sourceBoxes:[{x0:80,y0:40,x1:130,y1:360}],
            });
        }finally{await port.destroy();}
    });

    it('局部正文及数字继续进入保护账本，局部裁图不充当原图父框',async()=>{
        prepare('local');const port=await createBrowserMangaOcr();
        try{
            const page=await port.recognize('spine and local notes',options);
            expect(page.results.map(item=>item.text)).toEqual(['27','PANEL 9']);
            expect(page.numericEvidence?.map(item=>item.text)).toEqual(['27']);
            expect(page.bubbles?.map(item=>item.results.map(line=>line.text))).toEqual([['42'],['SIDE']]);
            expect(page.bubbles?.[0].numericEvidence?.[0].text).toBe('42');
            expect(mocks.recognize).toHaveBeenCalledTimes(4);
        }finally{await port.destroy();}
    });

    it.each(['context','cancel'] as const)('复核中断 %s 后停止第二次推理并释放独占画布',async mode=>{
        const abort=new AbortController();prepare(mode,abort);
        const port=await createBrowserMangaOcr();
        try{
            await expect(port.recognize('spine',{...options,signal:abort.signal})).rejects.toThrow();
            expect(mocks.recognize).toHaveBeenCalledTimes(mode==='cancel'?2:1);
            expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        }finally{await port.destroy();}
    });
});
it('Worker 返回数值证据后，OCR 运行时将其保留为不可阅读的物理保护框',async()=>{
    const bbox={x:30,y:20,width:20,height:10},page={results:[{text:'SALE',confidence:.99,box:bbox}],
        numericEvidence:[{text:'90%',confidence:.8,box:bbox}]};
    const destroy=vi.fn(),port={recognize:vi.fn(async()=>page),destroy},runtime=createMangaOcrRuntime(async()=>port);
    const lines=await runtime.recognize('image','en',200,200,undefined,undefined,undefined,'image');
    expect(lines.filter(line=>!line.guardOnly).map(line=>line.text)).toEqual(['SALE']);
    expect(lines.filter(line=>line.guardOnly)).toMatchObject([{text:'',bbox:{x0:30,y0:20,x1:50,y1:30}}]);
    expect(port.recognize).toHaveBeenCalledOnce();await runtime.dispose();expect(destroy).toHaveBeenCalledOnce();
});
it('旋转复识别发现但不采用的数字，仍映回原始框作为防擦证据',async()=>{
    const source={text:'SALE',confidence:.8,box:{x:30,y:20,width:20,height:100}};
    mocks.recognize.mockResolvedValueOnce({results:[source]});
    mocks.retryRecognition.mockResolvedValueOnce([{text:'90%',confidence:.81,box:{x:0,y:0,width:20,height:100}}]);
    const port=await createBrowserMangaOcr(),page=await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
    expect(page.results).toEqual([source]);expect(page.numericEvidence).toEqual([{text:'90%',confidence:.81,box:source.box}]);
    expect(mocks.retryRecognition).toHaveBeenCalledOnce();await port.destroy();
});
it('直向复识别出现与原弱框不匹配的数字，不创建无关防擦框',async()=>{
    const source={text:'左の列',confidence:.8,box:{x:30,y:20,width:20,height:100}};
    mocks.recognize.mockResolvedValueOnce({results:[source]});
    mocks.retryRecognition.mockResolvedValueOnce([{text:'90%',confidence:.99,box:{x:70,y:20,width:20,height:100}}]);
    const port=await createBrowserMangaOcr(),page=await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
    expect(page.results).toEqual([source]);expect(page.numericEvidence).toBeUndefined();
    expect(mocks.retryRecognition).toHaveBeenCalledOnce();await port.destroy();
});
it('真实瓦片编排在全图去重前保留跨瓦片冲突数字，并映回全图坐标',async()=>{
    const first={text:'90%',confidence:.89,box:{x:900,y:20,width:40,height:10}};
    const second={text:'SALE',confidence:.99,box:{x:36,y:20,width:40,height:10}};
    mocks.recognize.mockResolvedValueOnce({results:[first]}).mockResolvedValueOnce({results:[second]});
    const source={naturalWidth:2400,naturalHeight:200} as HTMLImageElement,port=await createBrowserMangaOcr();
    const page=await port.recognize('tiles',{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});
    expect(page.results.map(item=>item.text)).toEqual(['SALE']);expect(page.numericEvidence).toEqual([first]);
    const {collectMangaRegions}=await import('@/src/features/image-translation/ocr/mangaBubbles');
    expect(collectMangaRegions(page,'en',2400,200,'image').filter(item=>item.guardOnly).map(item=>item.bbox))
        .toEqual([{x0:900,y0:20,x1:940,y1:30}]);
    expect(mocks.recognize).toHaveBeenCalledTimes(2);expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
});
it('放大气泡的数字证据按真实缩放还原为原图物理框',async()=>{
    const pixels=opaquePixels();for(let y=40;y<90;y++)for(let x=30;x<80;x++)pixels.fill(255,(y*200+x)*4,(y*200+x)*4+4);
    for(let y=60;y<64;y++)for(let x=50;x<54;x++)pixels.set([0,0,0,255],(y*200+x)*4);
    const original=vi.mocked(document.createElement).getMockImplementation()!;let main=true;
    vi.mocked(document.createElement).mockImplementation(()=>{const canvas=original('canvas');if(main){main=false;mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});}return canvas;});
    mocks.recognize.mockResolvedValueOnce(response).mockResolvedValueOnce({results:[{text:'90%',confidence:.8,box:{x:15,y:30,width:90,height:30}}]});
    const port=await createBrowserMangaOcr(),page=await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
    expect(page.bubbles?.[0].numericEvidence?.[0].box).toEqual({x:35,y:50,width:30,height:10});
    const {collectMangaRegions}=await import('@/src/features/image-translation/ocr/mangaBubbles');
    expect(collectMangaRegions(page,'en',200,200,'image').filter(item=>item.guardOnly).map(item=>item.bbox))
        .toEqual([{x0:35,y0:50,x1:65,y1:60}]);
    expect(mocks.recognize).toHaveBeenCalledTimes(2);expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
});
it.each([false,true])('瓦片去重前保留冲突数字的全图坐标且正常结果不变，数字先=%s',numberFirst=>{
    const tileA={x:0,y:0,width:100,height:100},tileB={x:50,y:0,width:100,height:100};
    const number={text:'90%',confidence:.89,box:{x:60,y:20,width:30,height:10}};
    const label={text:'SALE',confidence:.99,box:{x:10,y:20,width:30,height:10}};
    const pages=numberFirst?[{tile:tileA,results:[number]},{tile:tileB,results:[label]}]
        :[{tile:tileB,results:[label]},{tile:tileA,results:[number]}];
    expect(mergeMangaOcrTiles(pages,150,100).map(item=>item.text)).toEqual(['SALE']);
    const evidence=collectMangaOcrTileNumericEvidence(pages,150,100);expect(evidence).toEqual([number]);
    expect(collectMangaOcrTileNumericEvidence([{tile:tileB,results:[{...number,box:{x:-5,y:20,width:20,height:10}}]}],150,100)[0].box)
        .toEqual({x:50,y:20,width:15,height:10});
});
it('同文重复数值框去重，不同位置仍保留；非法坐标与超量数字明确报错',()=>{
    const tile={x:0,y:0,width:100,height:100};
    const item={text:'90%',confidence:.8,box:{x:10,y:10,width:20,height:10}};
    const other={...item,box:{...item.box,x:40}};
    expect(collectMangaOcrTileNumericEvidence([{tile,results:[item,{...item,confidence:.99},other,{...item,text:'SALE'}]}],100,100))
        .toEqual([item,other]);
    expect(()=>collectMangaOcrTileNumericEvidence([{tile,results:[{...item,box:{...item.box,x:NaN}}]}],100,100)).toThrow('保护位置无效');
    const many=Array.from({length:4097},(_,i)=>({...item,box:{x:i/100,y:10,width:.5,height:1}}));
    expect(()=>collectMangaOcrTileNumericEvidence([{tile,results:many}],100,100)).toThrow('保护区域过于复杂');
});
it.each(['conflict','weak','duplicate','both','invalid','outOfRange'] as const)('分块同框数值证据保留核对提示：%s',scenario=>{
    const tile={x:0,y:0,width:100,height:100};
    const readable={text:'90%',confidence:.99,box:{x:10,y:10,width:20,height:10}};
    const conflict={...readable,text:'80%'};
    const weak={...readable,confidence:.2};
    const rest=scenario==='conflict'?[conflict]:scenario==='weak'?[weak]:scenario==='both'?[conflict,weak]
        :scenario==='invalid'?[{...readable,confidence:NaN}]:scenario==='outOfRange'?[{...readable,confidence:1.1}]:[readable,readable];
    const all=[readable,...rest];
    const evidence=collectMangaOcrTileNumericEvidence([{tile,results:[readable],numericEvidence:all}],100,100);
    const lines=collectMangaRegions({results:[readable],numericEvidence:evidence},'en',100,100,'manga');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({text:'90%'});
    expect(lines[0].numericUncertain).toBe(scenario==='duplicate'?undefined:true);
    expect(evidence.length).toBeLessThanOrEqual(3);
    if(scenario==='duplicate')expect(evidence).toEqual([readable]);
});
it('重叠瓦片映回同一全图框后，不同顺序的三个数值和非法置信仍提示核对',()=>{
    const tiles=[{x:0,y:0,width:100,height:100},{x:50,y:0,width:100,height:100}];
    const box={x:60,y:20,width:30,height:10};
    const candidates=[{text:'90%',confidence:.99,box},{text:'80%',confidence:.98,box},{text:'70%',confidence:1.1,box}];
    const permutations=[[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]];
    const toPage=(index:number,position:number)=>{
        const tile=tiles[position%2],candidate=candidates[index];
        return {tile,results:[],numericEvidence:[{...candidate,box:{...candidate.box,x:candidate.box.x-tile.x}}]};
    };
    for(const order of permutations){
        const evidence=collectMangaOcrTileNumericEvidence(order.map(toPage),150,100);
        expect(evidence.every(item=>item.box.x===60&&item.box.y===20)).toBe(true);
        expect(evidence.length).toBeLessThanOrEqual(3);
        const lines=collectMangaRegions({results:[candidates[0]],numericEvidence:evidence},'en',150,100,'manga');
        expect(lines).toHaveLength(1);expect(lines[0]).toMatchObject({text:'90%',numericUncertain:true});
    }
    const duplicate=collectMangaOcrTileNumericEvidence([toPage(0,0),toPage(0,1)],150,100);
    expect(duplicate).toEqual([candidates[0]]);
    expect(collectMangaRegions({results:[candidates[0]],numericEvidence:duplicate},'en',150,100,'manga')[0].numericUncertain).toBeUndefined();
});
it('过多首次数值证据会报错，且取消后清理识别画布，不发起重识别',async()=>{
    const many=Array.from({length:4097},(_,i)=>({text:'90%',confidence:.99,box:{x:i%100,y:1,width:1,height:1}}));
    mocks.recognize.mockResolvedValueOnce({results:many});
    const port=await createBrowserMangaOcr();
    await expect(port.recognize('too-many',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toThrow('保护区域过于复杂');
    expect(mocks.retryRecognition).not.toHaveBeenCalled();expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
    await port.destroy();
});
it('SDK 返回无文本结果时不构造数字证据，原识别结果保持不变',async()=>{
    const item={text:undefined,confidence:.99,box:{x:10,y:10,width:20,height:10}};
    mocks.recognize.mockResolvedValueOnce({results:[item]});
    const port=await createBrowserMangaOcr(),page=await port.recognize('empty-text',{flatten:true,noCache:true,strategy:'per-box'});
    expect(page.results).toEqual([item]);expect(page.numericEvidence).toBeUndefined();await port.destroy();
});
it('瓦片图外数值不构造保护框，空文本和异常瓦片位置独立处理',()=>{
    const tile={x:10,y:10,width:40,height:40},item={text:'90%',confidence:.8,box:{x:50,y:1,width:10,height:10}};
    expect(collectMangaOcrTileNumericEvidence([{tile,results:[item,{...item,text:''},{...item,text:undefined!}]}],100,100)).toEqual([]);
    expect(()=>collectMangaOcrTileNumericEvidence([{tile:{...tile,width:0},results:[item]}],100,100)).toThrow('保护位置无效');
});

describe('竖排漫画小注音的像素门控复识别',()=>{
    const main={text:'風の音',confidence:.99,box:{x:80,y:40,width:20,height:100}};
    const inked=()=>{
        const pixels=new Uint8ClampedArray(200*200*4);
        for(let offset=0;offset<pixels.length;offset+=4)pixels.set([100,200,150,255],offset);
        for(let y=45;y<61;y++)for(let x=111;x<119;x++)if((x+y)%3!==0)pixels.set([40,50,60,255],(y*200+x)*4);
        return pixels;
    };
    async function runRuby(firstResults:any[],rescue?:{results:any[]}|Error,before?:(service:any)=>void,missingContext=false){
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{
            const canvas=factory('canvas') as HTMLCanvasElement;mocks.contexts.at(-1)!.getImageData.mockReturnValue({data:inked()});
            if(missingContext){const getContext=vi.mocked(canvas.getContext).getMockImplementation()!;vi.mocked(canvas.getContext).mockImplementation((...args:any[])=>
                canvas.width===108&&canvas.height===216?null:getContext(args[0] as any,args[1] as any));}
            return canvas;
        });
        mocks.recognize.mockReset().mockImplementationOnce(function(this:any){before?.(this);return Promise.resolve({results:firstResults});});
        if(rescue instanceof Error)mocks.recognize.mockRejectedValueOnce(rescue);
        else if(rescue)mocks.recognize.mockResolvedValueOnce(rescue);
        const port=await createBrowserMangaOcr(),decodedImage={width:200,height:200,close:mocks.bitmapClose};
        const page=await port.recognize('ruby-cases',{flatten:true,noCache:true,strategy:'per-box',decodedImage:decodedImage as any});
        await port.destroy();return{page,calls:mocks.recognize.mock.calls.length};
    }
    it('仅在紧邻竖列的窄侧栏存在有界高对比字迹时生成小裁框',()=>{
        const page={results:[main]},pixels=inked(),plans=planMangaRubyRescueCrops(page,200,200,pixels);
        expect(plans).toHaveLength(1);expect(plans[0]).toMatchObject({crop:{x0:102,y0:38,x1:138,y1:110},side:{x0:102,y0:38,x1:138,y1:110}});
        const partialAlpha=inked();for(const [x,y] of [[102,38],[119,38]])partialAlpha[(y*200+x)*4+3]=0;
        partialAlpha[(50*200+120)*4+3]=0;expect(planMangaRubyRescueCrops(page,200,200,partialAlpha)).toHaveLength(1);
        const insufficientAlpha=inked();for(const [x,y] of [[102,38],[119,38],[137,38],[102,73],[137,73]])insufficientAlpha[(y*200+x)*4+3]=0;
        expect(planMangaRubyRescueCrops(page,200,200,insufficientAlpha)).toEqual([]);
        expect(planMangaRubyRescueCrops(page,200,200,new Uint8ClampedArray(200*200*4).map((_,index)=>index%4===0?100:index%4===1?200:index%4===2?150:255))).toEqual([]);
        expect(planMangaRubyRescueCrops({results:[main,{text:'こみち',confidence:.99,box:{x:111,y:45,width:6,height:15}}]},200,200,pixels)).toEqual([]);
        expect(planMangaRubyRescueCrops({results:[main,{text:'こみち',confidence:.99,box:{x:111,y:150,width:6,height:15}}]},200,200,pixels)).toHaveLength(1);
        const coveredRuby={text:'こみち',confidence:.99,box:{x:100,y:45,width:20,height:15}};
        expect(planMangaRubyRescueCrops({results:[main,coveredRuby]},200,200,pixels,[main,coveredRuby],1,[main])).toEqual([]);
        const existingRuby={text:'こみち',confidence:.99,box:{x:111,y:150,width:6,height:15}};
        expect(planMangaRubyRescueCrops({results:[main,existingRuby]},200,200,pixels,[main,existingRuby],1,[main])).toHaveLength(1);
        const other={text:'風の音を',confidence:.99,box:{x:20,y:40,width:20,height:100}};
        expect(planMangaRubyRescueCrops({results:[main,other]},200,200,pixels,[main,other],1,[main,other])).toHaveLength(1);
        const combinedPixels=new Uint8ClampedArray(600*600*4);for(let offset=0;offset<combinedPixels.length;offset+=4)combinedPixels.set([100,200,150,255],offset);
        for(let y=45;y<66;y++)for(let x=250;x<265;x++)combinedPixels.set([40,50,60,255],(y*600+x)*4);
        const combined={text:'風の音を聞いて小道で待っている',confidence:.99,box:{x:80,y:40,width:160,height:350}};
        expect(planMangaRubyRescueCrops({results:[combined]},600,600,combinedPixels,[combined])).toHaveLength(1);
    });
    it('同一侧注的重复整列候选不会重复扫描，重叠侧栏保留墨迹更多的单个裁框',()=>{
        const pixels=inked(),sameGeometry=[
            {text:'風の音',confidence:.99,box:{x:80,y:40,width:20,height:100}},
            {text:'風の音を',confidence:.99,box:{x:80,y:40,width:20,height:100}},
        ];
        expect(planMangaRubyRescueCrops({results:sameGeometry},200,200,pixels)).toHaveLength(1);
        expect(planMangaRubyRescueCrops({results:[main,{...main}]},200,200,pixels)).toHaveLength(1);
        const overlapping=[
            {text:'風の音',confidence:.99,box:{x:80,y:40,width:20,height:100}},
            {text:'風の音を',confidence:.99,box:{x:75,y:40,width:30,height:100}},
        ];
        expect(planMangaRubyRescueCrops({results:overlapping},200,200,pixels)).toHaveLength(1);
    });
    it('高密度竖排页限制候选扫描量，不为第129条之后的侧注逐像素扫描',()=>{
        const width=8192,height=100,pixels=new Uint8ClampedArray(width*height*4);
        for(let offset=0;offset<pixels.length;offset+=4)pixels.set([100,200,150,255],offset);
        for(let y=20;y<36;y++)for(let x=40;x<50;x++)pixels.set([40,50,60,255],(y*width+x)*4);
        const items=Array.from({length:129},(_,index)=>({text:`風${index}音`,confidence:.99,box:{x:20+index*60,y:10,width:15,height:60}}));
        expect(planMangaRubyRescueCrops({results:items},width,height,pixels)).toEqual([]);
    });
    it('原彩色漫画的逐列与合并检测框都能定位右侧小假名，而已识别左注音不重跑',()=>{
        const pixels=new Uint8ClampedArray(gunzipSync(readFileSync(new URL('./fixtures/manga-color-quality/truth/rain-garden-vertical-ruby-sidebar.source-rgba.bin.gz',import.meta.url))));
        const right={text:'風の音を聞いて',confidence:.99,box:{x:832,y:150,width:44,height:300}},
            left={text:'小道で待っている',confidence:.99,box:{x:720,y:150,width:44,height:347}},rubyLeft={text:'こみち',confidence:.99,box:{x:778,y:154,width:18,height:52}};
        expect(planMangaRubyRescueCrops({results:[right,left]},1100,1500,pixels,[right,left,rubyLeft])).toHaveLength(1);
        const combined={text:right.text+left.text,confidence:.99,box:{x:717,y:149,width:159,height:351}};
        expect(planMangaRubyRescueCrops({results:[combined]},1100,1500,pixels,[combined,rubyLeft])).toHaveLength(1);
    });
    it('把局部放大OCR恢复的假名映回原图坐标；空白侧栏不额外推理',async()=>{
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        const unrelated={text:'caption',confidence:.99,box:{x:95,y:45,width:35,height:12}},farRuby={text:'かぜ',confidence:.99,box:{x:160,y:150,width:6,height:15}};
        vi.mocked(document.createElement).mockImplementationOnce(()=>{const canvas=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:inked()});return canvas;});
        mocks.recognize.mockResolvedValueOnce({results:[main,unrelated,farRuby]}).mockResolvedValueOnce({results:[{text:'かぜ',confidence:.96,box:{x:27,y:21,width:18,height:45}}]});
        const port=await createBrowserMangaOcr(),page=await port.recognize('ruby',{flatten:true,noCache:true,strategy:'per-box'});
        expect(planMangaRubyRescueCrops({results:[main,unrelated,farRuby]},200,200,mocks.contexts[0].getImageData.mock.results[0].value.data,[main,unrelated,farRuby])).toHaveLength(1);
        expect(mocks.recognize).toHaveBeenCalledTimes(2);expect(page.results.map(item=>item.text)).toEqual(['風の音','caption','かぜ','かぜ']);
        expect(page.results[3].box).toEqual({x:111,y:45,width:6,height:15});expect(mocks.recognize).toHaveBeenCalledTimes(2);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);await port.destroy();
    });
    it('同位置已被包含该假名的完整OCR覆盖时才抑制救援结果',async()=>{
        const factory=vi.mocked(document.createElement).getMockImplementation()!,covered={text:'かぜ風',confidence:.99,box:{x:95,y:45,width:35,height:30}};
        vi.mocked(document.createElement).mockImplementationOnce(()=>{const canvas=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:inked()});return canvas;});
        mocks.recognize.mockResolvedValueOnce({results:[main,covered]}).mockResolvedValueOnce({results:[{text:'かぜ',confidence:.96,box:{x:27,y:21,width:18,height:45}}]});
        const port=await createBrowserMangaOcr(),page=await port.recognize('ruby-overlap',{flatten:true,noCache:true,strategy:'per-box'});
        expect(mocks.recognize).toHaveBeenCalledTimes(2);expect(page.results.map(item=>item.text)).toEqual(['風の音','かぜ風']);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);await port.destroy();
    });
    it('救援失败、坏框和区域外候选均保留原页，服务预算不足时不再开新裁框',async()=>{
        const covered={text:'かぜ風',confidence:.99,box:{x:95,y:45,width:35,height:30}};
        const rejected=await runRuby([main,covered],new Error('ruby rescue failed'));
        expect(rejected.calls).toBe(2);expect(rejected.page.results.map(item=>item.text)).toEqual(['風の音','かぜ風']);

        const narrow=await runRuby([main],{results:[{text:'かぜ',confidence:.96,box:{x:27,y:21,width:18,height:15}}]});
        expect(narrow.page.results.map(item=>item.text)).toEqual(['風の音']);
        const outside=await runRuby([main],{results:[{text:'かぜ',confidence:.96,box:{x:100,y:21,width:18,height:45}}]});
        expect(outside.page.results.map(item=>item.text)).toEqual(['風の音']);

        const malformed={text:'かぜ',confidence:.99,box:{x:111,y:45,width:0,height:15}};
        const kept=await runRuby([main,malformed],{results:[{text:'かぜ',confidence:.96,box:{x:27,y:21,width:18,height:45}}]});
        expect(kept.page.results.map(item=>item.text)).toEqual(['風の音','かぜ','かぜ']);

        const noContext=await runRuby([main],undefined,undefined,true);
        expect(noContext.page.results.map(item=>item.text)).toEqual(['風の音']);
        const spent=await runRuby([main],undefined,service=>{
            expect(service.remainingRetries).toBe(4);
            service.remainingRubyRescues=0;
            expect(service.remainingRubyRescues).toBe(0);
            expect(service.tryReserveMangaRubyRescue(0)).toBe(false);
        });
        expect(spent.calls).toBe(1);expect(spent.page.results.map(item=>item.text)).toEqual(['風の音']);
        const outOfPixels=await runRuby([main],undefined,service=>{
            service.remainingPreprocessingPixels=1;
            expect(service.remainingPreprocessingPixels).toBe(1);
        });
        expect(outOfPixels.calls).toBe(1);expect(outOfPixels.page.results.map(item=>item.text)).toEqual(['風の音']);
    });
});

describe('漫画检测平面的字行厚度 padding',()=>{
    it('长竖列按短边留白，不吞入邻列；裁边后再沿用检测平面坐标舍入',()=>{
        const box={x0:100,y0:200,x1:138,y1:578},snapshot={...box};
        expect(padMangaOcrDetectionBox(box,1280,1536,{vertical:.1,horizontal:.2})).toEqual({x0:92,y0:196,x1:146,y1:582});
        expect(box).toEqual(snapshot);
        expect(padMangaOcrDetectionBox({x0:1,y0:2,x1:10,y1:99},11,100,{vertical:.1,horizontal:.2},1.5)).toEqual({x0:0,y0:0,x1:17,y1:150});
        expect(padMangaOcrDetectionBox(box,1280,1536)).toEqual(box);
        expect(padMangaOcrDetectionBox(box,1280,1536,{})).toEqual(box);
    });
    it.each([
        {thickness:11,expected:{x0:80,y0:190,x1:131,y1:310}},
        {thickness:12,expected:{x0:98,y0:199,x1:114,y1:301}},
        {thickness:13,expected:{x0:97,y0:199,x1:116,y1:301}},
    ])('检测平面短边 $thickness px 的留白边界不删除细小框，也不按缩放后的厚度选策略',({thickness,expected})=>{
        const box=Object.freeze({x0:100,y0:200,x1:100+thickness,y1:300});
        expect(padMangaOcrDetectionBox(box,400,400,{vertical:.1,horizontal:.2})).toEqual(expected);
        expect(padMangaOcrDetectionBox(box,400,400,{vertical:.1,horizontal:.2},.5)).toEqual({x0:Math.round(expected.x0*.5),y0:Math.round(expected.y0*.5),x1:Math.round(expected.x1*.5),y1:Math.round(expected.y1*.5)});
        expect(box).toEqual({x0:100,y0:200,x1:100+thickness,y1:300});
    });
    it('水平原始框逐框保留原 SDK 的 padding、clip、round、scale 顺序，小字号(<16px)启用保底垂直留白',()=>{
        const expected=(box:{x0:number;y0:number;x1:number;y1:number},width:number,height:number,scale:number)=>{
            const h0=box.y1-box.y0;
            const v=h0<16?Math.max(2,Math.round(h0*.15)):Math.round(h0*.1),h=Math.round(h0*.2);
            const x0=Math.max(0,box.x0-h),y0=Math.max(0,box.y0-v),x1=Math.min(width,box.x1+h),y1=Math.min(height,box.y1+v);
            return scale===1?{x0,y0,x1,y1}:{x0:Math.max(0,Math.round(x0*scale)),y0:Math.max(0,Math.round(y0*scale)),x1:Math.round(x1*scale),y1:Math.round(y1*scale)};
        };
        for(const scale of [1,.5,1.25,1.5,2.7])for(let index=0;index<40;index++){
            const width=9+index*3,height=5+index,x0=index%2?0:100,y0=index%3?0:60,box={x0,y0,x1:x0+width,y1:y0+height};
            expect(padMangaOcrDetectionBox(box,box.x1+index%4,box.y1+index%5,{vertical:.1,horizontal:.2},scale)).toEqual(expected(box,box.x1+index%4,box.y1+index%5,scale));
        }
    });
    it('只包装独立 SDK 实例的公开处理器，原 findRegions 只调用一次并保留 area、检测过滤和无参数行为',async()=>{
        const nativeRun=vi.fn(),session={run:nativeRun,release:vi.fn()};mocks.sessions=[session];
        const regions=[{bbox:{x0:10,y0:20,x1:18,y1:120},area:301,tag:'untouched'},{bbox:{x0:100,y0:20,x1:180,y1:40},area:99}],snapshot=JSON.stringify(regions);
        const processors:any[]=[],rawFinds:ReturnType<typeof vi.fn>[]=[];
        mocks.createProcessor.mockImplementation(()=>{
            const processor={grayscale(){return this;},threshold(){return this;},findRegions:vi.fn(function(this:unknown){expect(this).toBe(processor);return regions;})};
            processors.push(processor);rawFinds.push(processor.findRegions);return processor;
        });
        const first=await createBrowserMangaOcr(),second=await createBrowserMangaOcr();
        const [a,b]=mocks.detectors;expect(a.session).toBe(session);expect(a.options).toBe(mocks.options.mock.calls[0][0].detection);
        expect(a.platform.canvas).not.toBe(b.platform.canvas);
        expect(a.platform.canvas.createProcessor).not.toBe(b.platform.canvas.createProcessor);
        const canvas={width:200,height:150},processor=a.platform.canvas.createProcessor(canvas),options=Object.freeze({foreground:'light',minArea:20,thresh:0,padding:{vertical:.1,horizontal:.2},scale:1.5});
        expect(processor.grayscale().threshold({thresh:0})).toBe(processor);
        // 记录原函数后装饰函数仍将它绑定到同一处理器；SDK 的 area 筛选只运行一次。
        expect(processor.findRegions(options)).toEqual(regions.map(region=>({...region,bbox:padMangaOcrDetectionBox(region.bbox,200,150,options.padding,1.5)})));
        expect(rawFinds[0]).toHaveBeenCalledOnce();expect(rawFinds[0]).toHaveBeenCalledWith({...options,padding:undefined,scale:1});
        expect(JSON.stringify(regions)).toBe(snapshot);expect(options.scale).toBe(1.5);
        expect(mocks.createProcessor).toHaveBeenCalledOnce();expect(nativeRun).not.toHaveBeenCalled();
        const next=b.platform.canvas.createProcessor(canvas);expect(next.findRegions()).toEqual(regions);
        expect(processors).toHaveLength(2);expect(rawFinds[1]).toHaveBeenCalledOnce();expect(rawFinds[1]).toHaveBeenCalledWith({padding:undefined,scale:1});
        await first.destroy();await second.destroy();
    });
});

describe('漫画竖框的受限反向重试',()=>{
    const column=(text='M a p',confidence=.75)=>({text,confidence,box:{x:20,y:20,width:20,height:100}});
    it.each(['Map','mAP','Carte été','e\u0301cole','ＭＡＰ'])('仅当前模型拉丁输出可以改一次重试方向：%s',text=>{
        expect(shouldRotateMangaOcrRetry(column(text),200,200)).toBe(true);
    });
    it.each(['未来の駅','MAP未来','Mapあ','Mapカ','Map한','12345','!?','Журнал','العربية'])('CJK/混排/数字/非拉丁不猜方向：%s',text=>{
        expect(shouldRotateMangaOcrRetry(column(text),200,200)).toBe(false);
    });
    it('高置信、非竖框及无效或图外框保留原路径，不分配旋转像素',()=>{
        expect(shouldRotateMangaOcrRetry(column('Map',.9),200,200)).toBe(false);
        for(const change of [{height:36},{x:NaN},{x:-1},{y:-1},{width:.5},{x:190},{y:150}]){
            expect(shouldRotateMangaOcrRetry({...column(),box:{...column().box,...change}},200,200)).toBe(false);
        }
    });
    it('JA仍整组batch1原框识别，Latin只旋转同框，强置信和横框不改；结果顺序与物理坐标不变',async()=>{
        const latin=column(),ja={...column('未来の职',.7),box:{x:60,y:20,width:20,height:100}},strong=column('Good',.95);
        const horizontal={text:'wide',confidence:.7,box:{x:10,y:150,width:100,height:20}},page={results:[latin,ja,strong,horizontal]},snapshot=JSON.stringify(page);
        mocks.recognize.mockResolvedValueOnce(page);
        mocks.retryRecognition.mockResolvedValueOnce([{...ja,text:'未来の駅',confidence:.98}]).mockResolvedValueOnce([{text:'Map',confidence:.99,box:{x:0,y:0,width:20,height:100}}]);
        const port=await createBrowserMangaOcr(),result=await port.recognize('mixed',{flatten:true,noCache:true,strategy:'per-box'});
        expect(mocks.retryRecognition.mock.calls.map(call=>call[1])).toEqual([[ja.box],[{x:0,y:0,width:20,height:100}]]);
        expect(mocks.retryRecognition.mock.calls[0][0]).toBe(mocks.canvases[0]);expect(mocks.retryRecognition.mock.calls[1][0]).toBe(mocks.canvases[1]);
        expect(mocks.contexts[1].translate).toHaveBeenCalledWith(20,100);expect(mocks.contexts[1].rotate).toHaveBeenCalledWith(Math.PI);
        expect(mocks.contexts[1].drawImage).toHaveBeenCalledWith(mocks.canvases[0],20,20,20,100,0,0,20,100);
        expect(result.results.map(item=>item.text)).toEqual(['Map','未来の駅','Good','wide']);expect(result.results.map(item=>item.box)).toEqual(page.results.map(item=>item.box));
        expect(JSON.stringify(page)).toBe(snapshot);expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it.each([{}, {x:1},{y:1},{width:21},{height:101},{confidence:.79},{confidence:.8}])('原框映回需完整匹配旋转crop，且仍需至少.05置信增益：%j',async change=>{
        const source=column();mocks.recognize.mockResolvedValueOnce({results:[source]});
        const {confidence=.99,...geometry}=change as {confidence?:number;x?:number;y?:number;width?:number;height?:number};
        mocks.retryRecognition.mockResolvedValueOnce([{text:'Map',confidence,box:{x:0,y:0,width:20,height:100,...geometry}}]);
        const port=await createBrowserMangaOcr(),result=await port.recognize('one',{flatten:true,noCache:true,strategy:'per-box'});
        expect(result.results).toEqual(Object.keys(geometry).length||confidence<.8?[source]:[{text:'Map',confidence,box:source.box}]);
        expect(mocks.retryRecognition).toHaveBeenCalledOnce();expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it('空方向结果保留原文，四框total预算在瓦片之间共享且新页重置',async()=>{
        const columns=Array.from({length:6},(_,index)=>({...column('Map '+index,.7+index/100),box:{x:10+index*30,y:20,width:20,height:100}}));
        mocks.recognize.mockResolvedValue({results:columns});const source={naturalWidth:2400,naturalHeight:200} as HTMLImageElement,port=await createBrowserMangaOcr();
        for(let index=0;index<2;index++){
            const result=await port.recognize('tiles',{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});expect(result.results[0].text).toBe('Map 0');
        }
        expect(mocks.recognize).toHaveBeenCalledTimes(4);expect(mocks.retryRecognition).toHaveBeenCalledTimes(8);
        expect(mocks.retryRecognition.mock.calls.every(call=>call[1].length===1)).toBe(true);
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it('方向预处理的两百万像素在瓦片之间共享，超限框回原batch1且新页重置，不新增fallback画布',async()=>{
        const large=(index:number)=>({text:'Map '+index,confidence:.7+index/100,box:{x:20+index%2*710,y:20,width:700.4,height:1300.4}});
        const first={results:[large(0)]},second={results:[large(1),large(2)]};
        mocks.recognize.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
        const source={naturalWidth:1536,naturalHeight:2400} as HTMLImageElement,port=await createBrowserMangaOcr();
        for(let index=0;index<2;index++)await port.recognize('large columns',{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});
        const cropBox={x:0,y:0,width:700,height:1300};
        expect(mocks.retryRecognition.mock.calls.map(call=>call[1])).toEqual([[cropBox],[second.results[1].box],[cropBox],[cropBox],[second.results[1].box],[cropBox]]);
        // 每页仅 source + tile + 两个 rotation；第三个超限框借用原 tile。
        expect(mocks.canvases).toHaveLength(8);
        expect(mocks.contexts.filter(ctx=>ctx.rotate.mock.calls.some((call:number[])=>call[0]===Math.PI))).toHaveLength(4);
        expect(mocks.retryRecognition.mock.calls[1][0]).toBe(mocks.canvases[1]);expect(mocks.retryRecognition.mock.calls[4][0]).toBe(mocks.canvases[5]);
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it('斜行与反向竖框共用同一预处理像素余额，旋转超额框仍参与原框重试',async()=>{
        const horizontal={text:'slanted',confidence:.97,box:{x:10,y:10,width:500,height:200}};
        const columns=[0,1].map(index=>({text:'Map '+index,confidence:.7+index/100,box:{x:20+index*710,y:20,width:700,height:1300}}));
        mocks.recognize.mockResolvedValueOnce({results:[horizontal]}).mockResolvedValueOnce({results:columns});
        mocks.planDeskew.mockReturnValueOnce({radians:.1,width:500,height:200});mocks.trimDeskew.mockReturnValueOnce({x:0,y:0,width:500,height:200});
        const source={naturalWidth:1536,naturalHeight:2400} as HTMLImageElement,port=await createBrowserMangaOcr();
        await port.recognize('shared preprocessing',{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});
        expect(mocks.retryRecognition.mock.calls.map(call=>call[1])).toEqual([[{x:0,y:0,width:500,height:200}],[columns[1].box],[{x:0,y:0,width:700,height:1300}]]);
        expect(mocks.contexts.filter(ctx=>ctx.rotate.mock.calls.some((call:number[])=>call[0]===Math.PI))).toHaveLength(1);
        expect(mocks.canvases).toHaveLength(6);expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it.each(['cancel','throw','sdk-swallowed','no-context'])('反向重试取消或失败仍保留首因并释放自身画布：%s',async stage=>{
        const controller=new AbortController(),failure=new Error('direction inference failed'),session={run:vi.fn().mockRejectedValue(failure),release:vi.fn()};
        mocks.sessions=[undefined,session];mocks.recognize.mockResolvedValueOnce({results:[column()]});
        if(stage==='no-context'){
            const factory=vi.mocked(document.createElement).getMockImplementation()!;
            vi.mocked(document.createElement).mockImplementation(()=>{const c=factory('canvas') as HTMLCanvasElement;if(mocks.canvases.length===2)vi.mocked(c.getContext).mockReturnValue(null);return c;});
        }
        mocks.retryRecognition.mockImplementationOnce(async()=>{
            if(stage==='cancel')controller.abort();
            if(stage==='throw')throw failure;
            if(stage==='sdk-swallowed')try{await session.run(recognitionFeeds());}catch{}
            return [];
        });
        const port=await createBrowserMangaOcr(),result=port.recognize('one',{flatten:true,noCache:true,strategy:'per-box',signal:controller.signal});
        if(stage==='cancel')await expect(result).rejects.toMatchObject({name:'AbortError'});
        else if(stage==='no-context')await expect(result).rejects.toThrow('浏览器不支持');
        else await expect(result).rejects.toBe(failure);
        expect(mocks.retryRecognition).toHaveBeenCalledTimes(stage==='no-context'?0:1);
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });
});

describe('跨页竖向拉丁OCR框的窄区复核',()=>{
    const source={text:' O X I N',confidence:.654,box:{x:746,y:148,width:98,height:876}};
    async function runTall(before?:(service:any)=>void,initial=[source]){
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{
            const canvas=factory('canvas') as HTMLCanvasElement,context=mocks.contexts.at(-1)!;
            context.getImageData.mockImplementation((_x:number,_y:number,width:number,height:number)=>{
                const data=new Uint8ClampedArray(width*height*4);for(let offset=3;offset<data.length;offset+=4)data[offset]=255;return{data};
            });
            return canvas;
        });
        mocks.recognize.mockReset().mockImplementationOnce(function(this:any){before?.(this);return Promise.resolve({results:initial});});
        mocks.retryRecognition.mockReset().mockResolvedValue([]);
        const bitmap={width:1100,height:1500,close:mocks.bitmapClose},port=await createBrowserMangaOcr();
        const page=await port.recognize('tall-latin',{flatten:true,noCache:true,strategy:'per-box',decodedImage:bitmap as any});
        const calls=mocks.recognize.mock.calls.length;await port.destroy();return{page,calls};
    }
    it('只复核极高且覆盖大部分页面的拉丁框，不把正常竖排或混排文字重跑',()=>{
        const item={text:'IN D EX 0 0',confidence:.65,box:{x:746,y:148,width:98,height:876}};
        expect(shouldRescanTallMangaLatin(item,1100,1500)).toBe(true);
        expect(shouldRescanTallMangaLatin({...item,text:'INDEX未来'},1100,1500)).toBe(false);
        expect(shouldRescanTallMangaLatin({...item,confidence:.4},1100,1500)).toBe(false);
        expect(shouldRescanTallMangaLatin({...item,confidence:.95},1100,1500)).toBe(false);
        expect(shouldRescanTallMangaLatin({...item,box:{...item.box,height:500}},1100,1500)).toBe(false);
        expect(shouldRescanTallMangaLatin({...item,text:'1234'},1100,1500)).toBe(false);
    });
    it('旋转后重新检测并映回狭窄源框，避免清理整片插画',async()=>{
        vi.stubGlobal('createImageBitmap',vi.fn(async()=>({width:1100,height:1500,close:mocks.bitmapClose})));
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{
            const canvas=factory('canvas'),context=mocks.contexts.at(-1)!;
            context.getImageData.mockImplementation((_x:number,_y:number,width:number,height:number)=>{
                const data=new Uint8ClampedArray(width*height*4);for(let offset=3;offset<data.length;offset+=4)data[offset]=255;return {data};
            });
            return canvas;
        });
        const source={text:' O X I N',confidence:.654,box:{x:746,y:148,width:98,height:876}},
            corrected={text:'INDEX 09',confidence:.98,box:{x:259,y:35,width:100,height:17}};
        mocks.recognize.mockReset().mockResolvedValueOnce({results:[source]}).mockResolvedValueOnce({results:[corrected]});
        const port=await createBrowserMangaOcr(),page=await port.recognize('rotated-latin',{flatten:true,noCache:true,strategy:'per-box'});
        expect(mocks.recognize).toHaveBeenCalledTimes(2);
        expect(mocks.contexts[1].translate).toHaveBeenCalledWith(876,0);expect(mocks.contexts[1].rotate).toHaveBeenCalledWith(Math.PI/2);
        expect(page.results).toMatchObject([{text:'INDEX 09',box:{x:781,y:665,width:17,height:100}}]);
        mocks.recognize.mockReset().mockResolvedValueOnce({results:[source]}).mockResolvedValueOnce({results:[
            {text:undefined,confidence:.99,box:{x:0,y:0,width:80,height:10}},
            {text:'1234',confidence:.99,box:{x:10,y:20,width:60,height:10}},
            {text:'INDEX',confidence:.99,box:{x:870,y:10,width:20,height:10}},
        ]});
        const rejected=await port.recognize('rotated-invalid',{flatten:true,noCache:true,strategy:'per-box'});
        expect(mocks.recognize).toHaveBeenCalledTimes(2);expect(rejected.results).toEqual([source]);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        expect(mocks.bitmapClose).toHaveBeenCalledTimes(2);await port.destroy();
    });
    it('窄区复核尊重重试和像素预算，并拒绝空、数字和图外识别框',async()=>{
        const noRetries=await runTall(service=>{service.remainingRetries=0;});
        expect(noRetries.calls).toBe(1);expect(noRetries.page.results).toEqual([source]);
        const noPixels=await runTall(service=>{service.remainingPreprocessingPixels=0;});
        expect(noPixels.calls).toBe(1);expect(noPixels.page.results).toEqual([source]);
    });
    it('优先复核更细长的框，再按置信选择有检测核心的窄框',async()=>{
        const weak={text:'INDEX 00',confidence:.999,box:{x:259,y:35,width:100,height:17}},good={text:'INDEX 09',confidence:.98,box:{x:259,y:35,width:100,height:17}},other={text:'INDEX 08',confidence:.95,box:{x:260,y:36,width:100,height:17}};
        mocks.sessions=[{run:vi.fn(),outputNames:[]}];
        const first={...source,box:{...source.box,width:110}},second={...source,box:{...source.box,x:500}},initial=[first,second];
        const result=await runTall(service=>{
            // 当前原数组在await期间可能被外部SDK复用；不得把迟到候选写进另一个对象。
            mocks.recognize.mockReset().mockImplementationOnce(()=>{initial.splice(initial.indexOf(second),1);return Promise.resolve({results:[weak,other,good]});});
            vi.spyOn(service.detector.detectionCore,'rejects').mockImplementation(box=>box===weak.box);
            mocks.recognize.mockResolvedValueOnce({results:[other,good]});
        },initial);
        expect(result.page.results).toMatchObject([{text:'INDEX 09',box:{x:781,y:665,width:17,height:100}}]);
        expect(mocks.recognize).toHaveBeenCalledTimes(2);
    });
    it('旋转裁框没有2D上下文时跳过复核并保留原OCR行',async()=>{
        vi.stubGlobal('createImageBitmap',vi.fn(async()=>({width:1100,height:1500,close:mocks.bitmapClose})));
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{
            const canvas=factory('canvas') as HTMLCanvasElement,getContext=vi.mocked(canvas.getContext).getMockImplementation()!;
            vi.mocked(canvas.getContext).mockImplementation((...args:any[])=>
                canvas.width===876&&canvas.height===98?null:getContext(args[0] as any,args[1] as any));
            const context=mocks.contexts.at(-1)!;
            context.getImageData.mockImplementation((_x:number,_y:number,width:number,height:number)=>{
                const data=new Uint8ClampedArray(width*height*4);for(let offset=3;offset<data.length;offset+=4)data[offset]=255;return{data};
            });
            return canvas;
        });
        mocks.recognize.mockResolvedValueOnce({results:[source]});mocks.retryRecognition.mockReset().mockResolvedValue([]);
        const port=await createBrowserMangaOcr(),page=await port.recognize('tall-no-context',{flatten:true,noCache:true,strategy:'per-box'});
        expect(mocks.recognize).toHaveBeenCalledOnce();expect(page.results).toEqual([source]);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);await port.destroy();
    });
});

describe('owner在全部局部映回后生成既有视图词界proof',()=>{
    function install(wholeText='AB CD',localText='ABCD',onWhole?:(owner:any)=>void){
        const pixels=new Uint8ClampedArray(200*200*4);for(let i=0;i<200*200;i++)pixels[i*4+3]=255;
        for(let y=40;y<90;y++)for(let x=30;x<80;x++)pixels.set([255,255,255,255],(y*200+x)*4);
        let x=42;for(const gap of [2,9,2,0]){for(let y=58;y<70;y++)for(let dx=0;dx<4;dx++)pixels.set([20,20,20,255],(y*200+x+dx)*4);x+=4+gap;}
        const box={x:40,y:55,width:33,height:18},whole={text:wholeText,confidence:.98,box:{...box}},number={text:'08:45',confidence:.99,box:{x:130,y:20,width:40,height:14}},localGeometry={...box};
        let localRaw:any,localSnapshot='',owner:any;
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{
            const canvas=factory('canvas'),context=mocks.contexts.at(-1);
            context.getImageData.mockImplementation((_x:number,_y:number,width:number,height:number)=>{
                const draw=context.drawImage.mock.lastCall;if(draw?.length===3)return {data:pixels.slice()};
                const data=new Uint8ClampedArray(width*height*4),left=draw?.[1]??0,top=draw?.[2]??0;
                for(let y=0;y<height;y++)data.set(pixels.subarray(((top+y)*200+left)*4,((top+y)*200+left+width)*4),y*width*4);
                expect(mocks.bitmapClose).not.toHaveBeenCalled();return {data};
            });return canvas;
        });
        mocks.recognize.mockReset().mockImplementationOnce(function(this:any){owner=this;onWhole?.(this);return Promise.resolve({results:[whole,number]});})
            .mockImplementationOnce(async (canvas:any)=>{
                const context=mocks.contexts[mocks.canvases.indexOf(canvas)],draw=context.drawImage.mock.calls[0],sx=canvas.width/draw[3],sy=canvas.height/draw[4];
                localRaw={text:localText,confidence:.99,box:{x:(localGeometry.x-draw[1])*sx,y:(localGeometry.y-draw[2])*sy,width:localGeometry.width*sx,height:localGeometry.height*sy}};
                localSnapshot=JSON.stringify(localRaw);return {results:[localRaw]};
            });
        const options={flatten:true as const,noCache:true as const,strategy:'per-box' as const};
        const reads=()=>mocks.contexts.flatMap(c=>c.getImageData.mock.calls).filter((args:number[])=>args[2]===37&&args[3]===22);
        return {pixels,box,whole,number,localGeometry,options,reads,localRaw:()=>localRaw,localSnapshot:()=>localSnapshot,owner:()=>owner};
    }
    it.each(['naturalWidth','naturalHeight','src','currentSrc'] as const)('借用原图%s漂移时不读错图且不关闭借用对象',async field=>{
        const source={naturalWidth:200,naturalHeight:200,src:'original.png',currentSrc:'original.png'};
        const f=install('AB CD','ABCD',()=>{if(field==='naturalWidth'||field==='naturalHeight')source[field]++;else source[field]='different.png';});
        const port=await createBrowserMangaOcr(),page=await port.recognize('borrowed',{...f.options,decodedImage:source as HTMLImageElement});
        expect(page.wordBoundaryProofs).toBeUndefined();expect(f.reads()).toHaveLength(0);expect(mocks.bitmapClose).not.toHaveBeenCalled();
        expect(f.owner().readMangaSourceRegion({left:0,top:0,width:1,height:1})).toBeUndefined();await port.destroy();
    });
    it('稳定借用原图保持原始alpha、整数ROI边界和身份，页结束即释放reader',async()=>{
        let owner:any;
        const f=install('AB CD','ABCD',value=>{owner=value;const before=mocks.canvases.length,rect={left:0,top:0,width:1,height:1};
            for(const delta of [{left:.5},{left:-1},{top:-1},{width:0},{height:0},{width:201},{height:201}])expect(owner.readMangaSourceRegion({...rect,...delta})).toBeUndefined();
            for(const max of [0,-1,.5,131073])expect(owner.readMangaSourceRegion(rect,max)).toBeUndefined();
            expect(owner.readMangaSourceRegion({...rect,width:2,height:2},3)).toBeUndefined();expect(mocks.canvases).toHaveLength(before);
            expect(Array.from(owner.readMangaSourceRegion(rect,65536))).toEqual([64,96,144,235]);
        });
        f.pixels.set([64,96,144,235]);
        const source={naturalWidth:200,naturalHeight:200,src:'original.png',currentSrc:'original.png'} as HTMLImageElement;
        const port=await createBrowserMangaOcr(),page=await port.recognize('borrowed stable',{...f.options,decodedImage:source});
        expect(page.wordBoundaryProofs).toHaveLength(1);expect(mocks.bitmapClose).not.toHaveBeenCalled();
        expect(owner.readMangaSourceRegion({left:0,top:0,width:1,height:1})).toBeUndefined();expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it.each(['read','draw','context','canvas'] as const)('原图%s失败按实际请求像素收费，不能重获2MP额度，新页才重置',async stage=>{
        let owner:any,first=true;
        const failure=new Error('exact source '+stage),f=install('AB CD','ABCD',value=>{owner=value;});
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{
            if(mocks.canvases.length===1&&first&&stage==='canvas'){first=false;throw failure;}
            const canvas=factory('canvas'),context=mocks.contexts.at(-1);
            if(mocks.canvases.length===2&&first){first=false;if(stage==='context')vi.mocked((canvas as HTMLCanvasElement).getContext).mockReturnValue(null);else context[stage==='draw'?'drawImage':'getImageData'].mockImplementation(()=>{throw failure;});}
            return canvas;
        });
        mocks.recognize.mockReset().mockImplementation(function(this:any){owner=this;const rect={left:0,top:0,width:200,height:200};
            if(first){let caught:unknown;try{this.readMangaSourceRegion(rect);}catch(error){caught=error;}
                if(stage==='context')expect(caught).toMatchObject({message:'浏览器不支持图片处理'});else expect(caught).toBe(failure);
                for(let i=0;i<49;i++)expect(this.readMangaSourceRegion(rect)).toHaveLength(160000);
                expect(this.readMangaSourceRegion({left:0,top:0,width:1,height:1})).toBeUndefined();
            }return Promise.resolve({results:[]});
        });
        const port=await createBrowserMangaOcr();await port.recognize('spent failed read',f.options);
        expect(owner.readMangaSourceRegion({left:0,top:0,width:1,height:1})).toBeUndefined();
        expect(mocks.bitmapClose).toHaveBeenCalledOnce();mocks.bitmapClose.mockClear();
        mocks.recognize.mockImplementationOnce(function(this:any){expect(this.readMangaSourceRegion({left:0,top:0,width:200,height:200})).toHaveLength(160000);return Promise.resolve({results:[]});});
        await port.recognize('new page budget',f.options);expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it('只读一次原ROI，proof绑定final whole/local/bubble refs，worker clone仍可消费且raw/numeric不改',async()=>{
        const f=install(),before=JSON.stringify([f.whole,f.number]),pixels=f.pixels.slice(),port=await createBrowserMangaOcr(),page=await port.recognize('word views',f.options);
        expect(mocks.recognize).toHaveBeenCalledTimes(2);expect(mocks.retryRecognition).not.toHaveBeenCalled();expect(f.reads()).toHaveLength(1);
        expect(page.wordBoundaryProofs).toHaveLength(1);const proof=page.wordBoundaryProofs![0];
        expect(proof.whole).toBe(page.results[0]);expect(proof.local).toBe(page.bubbles![0].results[0]);expect(proof.bubble).toBe(page.bubbles![0]);expect(proof.local).not.toBe(f.localRaw());expect(proof.preferred).toBe('whole');
        expect(page.numericEvidence).toEqual([f.number]);expect(JSON.stringify([f.whole,f.number])).toBe(before);expect(JSON.stringify(f.localRaw())).toBe(f.localSnapshot());expect(f.pixels).toEqual(pixels);
        const cloned=structuredClone(page);expect(cloned.wordBoundaryProofs![0].whole).toBe(cloned.results[0]);expect(cloned.wordBoundaryProofs![0].local).toBe(cloned.bubbles![0].results[0]);
        const regions=collectMangaRegions(cloned,'en',200,200,'image'),word=regions.find(r=>r.text==='AB CD')!;
        expect(word).toMatchObject({bbox:{x0:40,y0:55,x1:73,y1:73},fontSize:18});expect(getMangaViewWordBoundaryProvenance(word)?.[0].textView).toBe('whole');expect(JSON.stringify(regions)).not.toContain('word-boundary');
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });
    it.each([['AB CD','AB CD'],[' AB CD ','AB CD'],['AB CD','ABCE']])('一致或不同字符%s/%s不读原ROI、不创建proof',async (whole,local)=>{
        const f=install(whole,local),port=await createBrowserMangaOcr(),page=await port.recognize('same',f.options);
        expect(page.wordBoundaryProofs).toBeUndefined();expect(f.reads()).toHaveLength(0);expect(mocks.canvases).toHaveLength(2);expect(mocks.recognize).toHaveBeenCalledTimes(2);await port.destroy();
    });
    it.each(['alpha','color'] as const)('原%s不确定仍保持local候选，不借已flatten的OCR像素冒认proof',async kind=>{
        const f=install();f.pixels.set(kind==='alpha'?[20,20,20,128]:[230,20,20,255],(60*200+43)*4);
        const port=await createBrowserMangaOcr(),page=await port.recognize('unknown',f.options);expect(f.reads()).toHaveLength(1);expect(page.wordBoundaryProofs).toBeUndefined();
        expect(collectMangaRegions(page,'en',200,200,'image').some(r=>r.text==='ABCD')).toBe(true);expect(mocks.retryRecognition).not.toHaveBeenCalled();await port.destroy();
    });
    it.each(['cancel','throw'] as const)('proof source read%s保留首因并释放原图/全部canvas，不返回半份page',async stage=>{
        const f=install(),controller=new AbortController(),failure=new Error('proof read failed'),factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{const c=factory('canvas'),context=mocks.contexts.at(-1);if(mocks.canvases.length===3){if(stage==='throw')context.getImageData.mockImplementation(()=>{throw failure;});else context.drawImage.mockImplementation(()=>controller.abort());}return c;});
        const port=await createBrowserMangaOcr(),operation=port.recognize('proof cancellation',{...f.options,signal:controller.signal});
        if(stage==='cancel')await expect(operation).rejects.toMatchObject({name:'AbortError'});else await expect(operation).rejects.toBe(failure);
        expect(mocks.recognize).toHaveBeenCalledTimes(2);expect(mocks.retryRecognition).not.toHaveBeenCalled();expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });
    it('source reader已用完2MP后proof不能另开预算读图，仍返回两个已有raw视图',async()=>{
        const f=install();let proofs:any;
        mocks.recognize.mockReset().mockImplementationOnce(function(this:any){
            for(let i=0;i<50;i++)expect(this.readMangaSourceRegion({left:0,top:0,width:200,height:200})).toHaveLength(160000);
            const before=mocks.canvases.length,local={text:'ABCD',confidence:.99,box:{...f.box}};
            proofs=this.proveMangaWordBoundaries({results:[f.whole]},[{bbox:{x0:30,y0:40,x1:80,y1:90},results:[local]}],200,200);
            expect(mocks.canvases).toHaveLength(before);return Promise.resolve(response);
        }).mockResolvedValue({results:[]});
        const port=await createBrowserMangaOcr();await port.recognize('spent budget',f.options);
        expect(proofs).toEqual([]);expect(f.reads()).toHaveLength(0);expect(mocks.recognize).toHaveBeenCalledTimes(2);expect(mocks.retryRecognition).not.toHaveBeenCalled();await port.destroy();
    });
    it.each(['attempts','whole','locals','bubbles','comparisons'] as const)('owner枚举%s上限失败关闭，普通一致行不消耗source read',async mode=>{
        const f=install(),local={text:'ABCD',confidence:.99,box:{...f.box}},same={...local},different={...local,text:'ABCE'},bubble={bbox:{x0:30,y0:40,x1:80,y1:90},results:[local]};let proofs:any;
        mocks.recognize.mockReset().mockImplementationOnce(function(this:any){
            const whole=mode==='whole'?[...Array(4096).fill(different),f.whole]:mode==='comparisons'?Array(4096).fill(same):mode==='attempts'?Array(4096).fill(f.whole):[f.whole];
            const bubbles=mode==='bubbles'?[...Array.from({length:256},()=>({...bubble,results:[]})),bubble]:[{...bubble,results:mode==='locals'?[...Array(4096).fill(different),local]:mode==='comparisons'?Array(5).fill(same):[local]}];
            proofs=this.proveMangaWordBoundaries({results:whole},bubbles,200,200);return Promise.resolve(response);
        }).mockResolvedValue({results:[]});
        const port=await createBrowserMangaOcr();await port.recognize('bounded',f.options);
        expect(proofs).toHaveLength(mode==='attempts'?64:0);expect(f.reads()).toHaveLength(mode==='attempts'?64:0);expect(mocks.recognize).toHaveBeenCalledTimes(2);expect(mocks.retryRecognition).not.toHaveBeenCalled();await port.destroy();
    });
    it('有限枚举先跳过65个一致pair，随后真实差异仍只读一次',async()=>{
        const f=install();let proofs:any;
        const equal=Array.from({length:65},(_,i)=>({text:'AA'+String.fromCharCode(65+Math.floor(i/26))+String.fromCharCode(65+i%26),confidence:.99,box:{...f.box}})),local={text:'ABCD',confidence:.99,box:{...f.box}};
        mocks.recognize.mockReset().mockImplementationOnce(function(this:any){proofs=this.proveMangaWordBoundaries({results:[...equal,f.whole]},[{bbox:{x0:30,y0:40,x1:80,y1:90},results:[...equal,local]}],200,200);return Promise.resolve(response);}).mockResolvedValue({results:[]});
        const port=await createBrowserMangaOcr();await port.recognize('prefilter',f.options);expect(proofs).toHaveLength(1);expect(f.reads()).toHaveLength(1);expect(mocks.retryRecognition).not.toHaveBeenCalled();await port.destroy();
    });
    it('过短或过长nonspace key在建index时拒绝，不消耗producer/read预算',async()=>{
        const f=install();let read:any;
        mocks.recognize.mockReset().mockImplementationOnce(function(this:any){read=vi.spyOn(this,'readMangaSourceRegion');const local={text:'ABCD',confidence:.99,box:{...f.box}},whole=[' A B ','X'.repeat(65)].map(text=>({...f.whole,text}));
            expect(this.proveMangaWordBoundaries({results:whole},[{bbox:{x0:30,y0:40,x1:80,y1:90},results:[local]}],200,200)).toEqual([]);return Promise.resolve(response);
        }).mockResolvedValue({results:[]});
        const port=await createBrowserMangaOcr();await port.recognize('index guards',f.options);expect(read).not.toHaveBeenCalled();await port.destroy();
    });
    it.each(['overlap','scale','wide-roi','tall-roi'] as const)('真实差异但%s几何不匹配时不先消耗64个proof/read名额',async mode=>{
        const f=install();let read:any;
        mocks.recognize.mockReset().mockImplementationOnce(function(this:any){read=vi.spyOn(this,'readMangaSourceRegion');const whole={...f.whole,box:{...f.box}},local={text:'ABCD',confidence:.99,box:{...f.box}};
            if(mode==='overlap')local.box.x=120;if(mode==='scale')local.box.height=9;
            if(mode==='wide-roi'){whole.box={x:20,y:20,width:508,height:20};local.box={x:23,y:20,width:508,height:20};}
            if(mode==='tall-roi'){whole.box={x:20,y:20,width:200,height:125};local.box={x:20,y:21,width:200,height:125};}
            expect(this.proveMangaWordBoundaries({results:[whole]},[{bbox:{x0:0,y0:0,x1:700,y1:220},results:[local]}],700,220)).toEqual([]);return Promise.resolve(response);
        }).mockResolvedValue({results:[]});
        const port=await createBrowserMangaOcr();await port.recognize('geometry guards',f.options);expect(read).not.toHaveBeenCalled();await port.destroy();
    });
});

describe('大气泡只输出布局归属',()=>{
    it.each([false,true])('单次像素扫描和page OCR，不创建大裁图；取消=%s时释放原有资源',async cancelled=>{
        const pixels=opaquePixels();for(let y=0;y<200;y++)for(let x=0;x<200;x++)if(((x-100)/70)**2+((y-100)/70)**2<=1)pixels.fill(255,(y*200+x)*4,(y*200+x)*4+4);
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{const c=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});return c;});
        const ownerPage={results:[response.results[0],
            {text:'右列',confidence:.99,box:{x:110,y:70,width:12,height:60}},
            {text:'左列',confidence:.99,box:{x:70,y:70,width:12,height:60}}]};
        const controller=new AbortController();mocks.recognize.mockImplementationOnce(async()=>{if(cancelled)controller.abort();return ownerPage;});
        const port=await createBrowserMangaOcr(),result=port.recognize('large ellipse',{flatten:true,noCache:true,strategy:'per-box',signal:controller.signal});
        if(cancelled)await expect(result).rejects.toMatchObject({name:'AbortError'});
        else {
            const page=await result;
            expect(page).toEqual({...ownerPage,bubbles:[],isOpaque:true,layoutBubbles:[{bbox:{x0:39,y0:66,x1:162,y1:135},members:[1,2]}]});
            expect(page.results[0]).toBe(ownerPage.results[0]);
            expect(page.layoutBubbles?.[0].members.map(index=>page.results[index])).toEqual([ownerPage.results[1],ownerPage.results[2]]);
        }
        expect(mocks.recognize).toHaveBeenCalledOnce();expect(mocks.retryRecognition).not.toHaveBeenCalled();expect(mocks.canvases).toHaveLength(1);
        expect(mocks.contexts[0].getImageData).toHaveBeenCalledOnce();expect(mocks.canvases[0]).toMatchObject({width:0,height:0});expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });
});

describe('漫画原像素瓦片几何',()=>{
    it.each([[0,20],[-1,20],[NaN,20],[1.5,20],[8193,20],[4096,4097]])('拒绝无效或超像素预算的尺寸 %s × %s', (width,height)=>{
        expect(()=>planMangaOcrTiles(width,height)).toThrow('尺寸超出');
    });

    it('小图及1728px内复用整图，双轴大图均匀覆盖原图且保持至少256像素重叠',()=>{
        expect(planMangaOcrTiles(1200,900)).toEqual([{x:0,y:0,width:1200,height:900}]);
        expect(planMangaOcrTiles(1728,1600)).toEqual([{x:0,y:0,width:1728,height:1600}]);
        expect(planMangaOcrTiles(2560,1600)).toEqual([{x:0,y:0,width:1536,height:1600},{x:1024,y:0,width:1536,height:1600}]);
        const tiles=planMangaOcrTiles(4096,4096);
        expect(tiles).toHaveLength(9);expect(tiles.at(-1)).toEqual({x:2560,y:2560,width:1536,height:1536});
        for(const axis of ['x','y'] as const){
            const starts=[...new Set(tiles.map(tile=>tile[axis]))];
            expect(starts[0]).toBe(0);
            for(let index=1;index<starts.length;index++)expect(starts[index]-starts[index-1]).toBeLessThanOrEqual(1280);
        }
        expect(planMangaOcrTiles(8192,2048)).toHaveLength(14);
        expect(planMangaOcrTiles(6000,2700)).toHaveLength(10);
        expect(planMangaOcrTiles(3585,4679)).toHaveLength(12);
    });

    it('只去重不同瓦片中的同一物理行，保留相邻行与同一瓦片的检测结果',()=>{
        const tile={x:0,y:0,width:100,height:100};
        const item=(text:string,x:number,y:number,confidence=.9)=>({text,confidence,box:{x,y,width:30,height:10}});
        expect(mergeMangaOcrTiles([
            {tile,results:[item('original',10,20),item('same tile',10,20),item('lower line',10,35)]},
            {tile:{...tile,x:5},results:[item('duplicate',5,20,.8),item('side line',55,20,.8)]},
        ],100,100).map(line=>line.text)).toEqual(['original','same tile','side line','lower line']);
        expect(mergeMangaOcrTiles([
            {tile,results:[item('small line',10,20)]},
            {tile,results:[{text:'large detector region',confidence:.99,box:{x:5,y:5,width:80,height:80}}]},
        ],100,100).map(line=>line.text)).toEqual(['large detector region','small line']);
    });

    it('边界完整行优先于高置信裁切片段，重复完整行按置信度及面积选择且不改变输入',()=>{
        const whole={text:'whole',confidence:.8,box:{x:10,y:10,width:80,height:15}};
        const source=[
            {tile:{x:0,y:0,width:60,height:100},results:[{text:'cut',confidence:.99,box:{x:10,y:10,width:50,height:15}}]},
            {tile:{x:0,y:0,width:100,height:100},results:[whole]},
            {tile:{x:0,y:0,width:100,height:100},results:[{...whole,text:'narrow',box:{...whole.box,width:70}}]},
        ];
        const snapshot=JSON.stringify(source);
        expect(mergeMangaOcrTiles(source,100,100)).toEqual([whole]);expect(JSON.stringify(source)).toBe(snapshot);
    });

    it('完整长框不能吞掉另一瓦片中的独立短标签，双边裁切也不以单向覆盖推断同一行',()=>{
        const title={text:'LEFT TITLE',confidence:.99,box:{x:100,y:100,width:500,height:20}};
        const label={text:'RIGHT',confidence:.98,box:{x:270,y:100,width:60,height:20}};
        expect(mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:800,height:400},results:[title]},
            {tile:{x:80,y:0,width:800,height:400},results:[label]},
        ],1000,400)).toEqual([title,{...label,box:{...label.box,x:350}}]);
        expect(mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:600,height:400},results:[{text:'left fragment',confidence:.9,box:{x:200,y:100,width:400,height:20}}]},
            {tile:{x:500,y:0,width:500,height:400},results:[{text:'right fragment',confidence:.8,box:{x:0,y:100,width:100,height:20}}]},
        ],1000,400).map(item=>item.text)).toEqual(['left fragment','right fragment']);
    });

    it('真实3600px长图检测框退边3px，仍以完整框投影的可见切片识别裁切行并只保留一份',()=>{
        const tiles=planMangaOcrTiles(960,3600);
        expect(tiles.map(tile=>tile.y)).toEqual([0,1032,2064]);
        // browser-long-raw/tile-raw-evidence.json：验证任意跨瓦片底边截断行被完整切片替代。
        const legacyTiles=[0,688,1376,2064].map(y=>({x:0,y,width:960,height:1536}));
        const complete={text:'Read beyond the next panel.',confidence:0.9920982276951825,box:{x:130,y:138,width:517,height:34}};
        const result=mergeMangaOcrTiles([
            {tile:legacyTiles[1],results:[{text:'Read bevond the next panel',confidence:0.9901552888063284,box:{x:130,y:1512,width:518,height:21}}]},
            {tile:legacyTiles[2],results:[{text:'Read beyond the next panel.',confidence:0.991522541752568,box:{x:130,y:826,width:516,height:34}}]},
            {tile:legacyTiles[3],results:[complete]},
        ],960,3600);
        expect(result).toEqual([{...complete,box:{...complete.box,y:2202}}]);
    });

    it('完整行投影只能消除吻合的裁边切片，不能吞同窗口旁边的独立短标签或厚框',()=>{
        const full={text:'whole horizontal row',confidence:.9,box:{x:100,y:90,width:500,height:40}};
        const tile={x:0,y:0,width:800,height:115};
        const fragment={text:'partial row',confidence:.99,box:{x:100,y:90,width:500,height:20}};
        const label={text:'RIGHT',confidence:.99,box:{x:350,y:90,width:60,height:20}};
        const unrelated={text:'separate',confidence:.99,box:{x:650,y:90,width:60,height:20}};
        expect(mergeMangaOcrTiles([
            {tile,results:[fragment,label,unrelated]},
            {tile:{x:0,y:0,width:800,height:200},results:[full]},
        ],800,200).map(item=>item.text)).toEqual(['whole horizontal row','RIGHT','separate']);
    });

    it('另一候选完全不在本瓦片的水平或垂直可见范围时，保留各自独立文字',()=>{
        const item={text:'independent',confidence:.9,box:{x:10,y:10,width:30,height:10}};
        expect(mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:100,height:100},results:[item]},
            {tile:{x:200,y:0,width:100,height:100},results:[item]},
            {tile:{x:0,y:200,width:100,height:100},results:[item]},
        ],300,300).map(line=>line.box)).toEqual([
            {x:10,y:10,width:30,height:10},{x:210,y:10,width:30,height:10},{x:10,y:210,width:30,height:10},
        ]);
    });

    it('上下左右内部裁边均可被完整结果替代，原图边缘不被误判为裁切',()=>{
        const item={text:'full',confidence:.8,box:{x:45,y:45,width:10,height:10}};
        expect(mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:100,height:100},results:[item]},
            {tile:{x:45,y:0,width:55,height:100},results:[{text:'left',confidence:.99,box:{x:0,y:45,width:10,height:10}}]},
            {tile:{x:0,y:45,width:100,height:55},results:[{text:'top',confidence:.99,box:{x:45,y:0,width:10,height:10}}]},
            {tile:{x:0,y:0,width:55,height:100},results:[{text:'right',confidence:.99,box:{x:45,y:45,width:10,height:10}}]},
            {tile:{x:0,y:0,width:100,height:55},results:[{text:'bottom',confidence:.99,box:{x:45,y:45,width:10,height:10}}]},
        ],100,100)).toEqual([item]);
        const edge={text:'edge',confidence:.99,box:{x:0,y:0,width:100,height:100}};
        expect(mergeMangaOcrTiles([{tile:{x:0,y:0,width:100,height:100},results:[edge]}],100,100)).toEqual([edge]);
    });

    it('忽略非法或图外结果，夹紧映回坐标并按 y/x 排序',()=>{
        const item=(x:number,y:number,width=10,height=10,confidence=.9)=>({text:'ok',confidence,box:{x,y,width,height}});
        const lines=mergeMangaOcrTiles([{tile:{x:0,y:0,width:100,height:100},results:[
            item(NaN,0),item(0,0,0),item(0,0,10,-1),item(0,0,10,10,NaN),item(101,20),item(20,101),
            item(50,50),item(-2,-3),item(90,90,15,15),item(20,50),
        ]}],100,100);
        expect(lines.map(line=>line.box)).toEqual([
            {x:0,y:0,width:8,height:7},{x:20,y:50,width:10,height:10},{x:50,y:50,width:10,height:10},{x:90,y:90,width:10,height:10},
        ]);
        expect(mergeMangaOcrTiles([],100,100)).toEqual([]);
    });

    it('非裁切完整框覆盖另一瓦片跨界退边碎片或同文本子片段 >= 75% 时去重，独立标签仍保留',()=>{
        // 1. 完整框跨越 tile1 左边界，tile1 中退边小碎片未命中 matchesVisibleSlice（<65% 可见切片），仍按 >=75% 包含去重
        const fullCross={text:'Full sentence across the seam',confidence:.95,box:{x:800,y:100,width:650,height:24}};
        const retreatedFragment={text:'across the',confidence:.99,box:{x:40,y:100,width:180,height:24}};
        expect(mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:1536,height:400},results:[fullCross]},
            {tile:{x:1024,y:0,width:1536,height:400},results:[retreatedFragment]},
        ],2560,400)).toEqual([fullCross]);

        // 2. 完整框完全落在两瓦片重叠区内时，仅去掉另一瓦片拆分出的同文本子片段
        const whole={text:'Hello world today',confidence:.92,box:{x:1100,y:100,width:400,height:24}};
        const subA={text:'Hello',confidence:.99,box:{x:76,y:100,width:120,height:24}};
        const subB={text:'world today',confidence:.98,box:{x:210,y:100,width:260,height:24}};
        expect(mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:1536,height:400},results:[whole]},
            {tile:{x:1024,y:0,width:1536,height:400},results:[subA,subB]},
        ],2560,400)).toEqual([whole]);
    });

    it('同排双边裁切接缝按左右互补延伸拼接边界框并去重重叠接缝文字，支持三瓦片、反向置信度与中英文间隔',()=>{
        // 1. 英文重叠接缝，右侧置信度更高先入列，仍按左右顺序正确拼接
        const stitchedEn=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:1536,height:400},results:[{text:'The quick brown fox',confidence:.88,box:{x:700,y:100,width:836,height:24}}]},
            {tile:{x:1024,y:0,width:1536,height:400},results:[{text:'brown fox jumps over',confidence:.96,box:{x:0,y:100,width:976,height:24}}]},
        ],2560,400);
        expect(stitchedEn).toEqual([{
            text:'The quick brown fox jumps over',
            confidence:.96,
            box:{x:700,y:100,width:1300,height:24},
        }]);

        // 2. 中文单字重叠接缝 + 中文无重叠接缝（不插多余空格）
        const stitchedCjkOverlap=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:600,height:200},results:[{text:'今天天气',confidence:.9,box:{x:200,y:50,width:400,height:24}}]},
            {tile:{x:500,y:0,width:500,height:200},results:[{text:'气真不错',confidence:.85,box:{x:0,y:50,width:300,height:24}}]},
        ],1000,200);
        expect(stitchedCjkOverlap.map(item=>item.text)).toEqual(['今天天气真不错']);

        const stitchedCjkNoOverlap=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:600,height:200},results:[{text:'今天天气',confidence:.9,box:{x:200,y:50,width:400,height:24}}]},
            {tile:{x:500,y:0,width:500,height:200},results:[{text:'真不错',confidence:.85,box:{x:0,y:50,width:300,height:24}}]},
        ],1000,200);
        expect(stitchedCjkNoOverlap.map(item=>item.text)).toEqual(['今天天气真不错']);

        // 3. 英文单字母巧合不误合并，直接以单空格衔接；单侧空白也能安全回退
        const stitchedLatinNoOverlap=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:600,height:200},results:[{text:'hello',confidence:.9,box:{x:200,y:50,width:400,height:24}}]},
            {tile:{x:500,y:0,width:500,height:200},results:[{text:'open',confidence:.85,box:{x:0,y:50,width:300,height:24}}]},
        ],1000,200);
        expect(stitchedLatinNoOverlap.map(item=>item.text)).toEqual(['hello open']);

        const stitchedBlankSide=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:600,height:200},results:[{text:'   ',confidence:.9,box:{x:200,y:50,width:400,height:24}}]},
            {tile:{x:500,y:0,width:500,height:200},results:[{text:'only right',confidence:.85,box:{x:0,y:50,width:300,height:24}}]},
        ],1000,200);
        expect(stitchedBlankSide.map(item=>item.text)).toEqual(['only right']);

        // 4. 三瓦片跨接缝连续拼接（顺序置信度与中间片段低置信度 [C, A] + B 链式拼接）
        const stitchedThreeTiles=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:600,height:200},results:[{text:'Alpha beta',confidence:.95,box:{x:200,y:50,width:400,height:24}}]},
            {tile:{x:500,y:0,width:600,height:200},results:[{text:'beta gamma',confidence:.9,box:{x:0,y:50,width:600,height:24}}]},
            {tile:{x:1000,y:0,width:600,height:200},results:[{text:'gamma delta',confidence:.85,box:{x:0,y:50,width:300,height:24}}]},
        ],1600,200);
        expect(stitchedThreeTiles).toEqual([{
            text:'Alpha beta gamma delta',
            confidence:.95,
            box:{x:200,y:50,width:1100,height:24},
        }]);

        // 中间瓦片置信度最低时：[C, A] 先入列，随后中间 B 先与 C 拼接为 B+C，再回扫链式拼接 A 形成 A+B+C，同时保留同瓦片与异厚度/异行独立片段
        const stitchedLowMiddleThreeTiles=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:600,height:240},results:[
                {text:'Alpha beta',confidence:.9,box:{x:200,y:50,width:400,height:24}},
                {text:'Thick heading',confidence:.98,box:{x:100,y:120,width:500,height:60}},
            ]},
            {tile:{x:500,y:0,width:600,height:240},results:[
                {text:'beta gamma',confidence:.75,box:{x:0,y:50,width:600,height:24}},
            ]},
            {tile:{x:1000,y:0,width:600,height:240},results:[
                {text:'gamma delta',confidence:.96,box:{x:0,y:50,width:300,height:24}},
                {text:'Right footer',confidence:.94,box:{x:0,y:190,width:220,height:24}},
            ]},
        ],1600,240);
        expect(stitchedLowMiddleThreeTiles).toEqual([
            {text:'Alpha beta gamma delta',confidence:.96,box:{x:200,y:50,width:1100,height:24}},
            {text:'Thick heading',confidence:.98,box:{x:100,y:120,width:500,height:60}},
            {text:'Right footer',confidence:.94,box:{x:1000,y:190,width:220,height:24}},
        ]);

        // 5. 长条竖排漫画跨上下瓦片接缝拼接（含高置信下段先入列、CJK 重叠字符去重及三瓦片链式拼接）
        const stitchedVerticalTwo=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:900,height:1536},results:[{text:'絶対に負けら',confidence:.95,box:{x:400,y:1200,width:32,height:336}}]},
            {tile:{x:0,y:1264,width:900,height:1536},results:[{text:'負けられないんだ！',confidence:.98,box:{x:400,y:0,width:32,height:356}}]},
        ],900,2800);
        expect(stitchedVerticalTwo).toEqual([{
            text:'絶対に負けられないんだ！',
            confidence:.98,
            box:{x:400,y:1200,width:32,height:420},
        }]);

        const stitchedVerticalThree=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:400,height:600},results:[{text:'第一段文',confidence:.94,box:{x:100,y:200,width:28,height:400}}]},
            {tile:{x:0,y:500,width:400,height:600},results:[{text:'文第二段',confidence:.82,box:{x:100,y:0,width:28,height:600}}]},
            {tile:{x:0,y:1000,width:400,height:600},results:[{text:'段第三段',confidence:.97,box:{x:100,y:0,width:28,height:300}}]},
        ],400,1600);
        expect(stitchedVerticalThree).toEqual([{
            text:'第一段文第二段第三段',
            confidence:.97,
            box:{x:100,y:200,width:28,height:1100},
        }]);

        // 不相交或不互补的上下裁切片段保持独立，不误拼
        const nonComplementaryVertical=mergeMangaOcrTiles([
            {tile:{x:0,y:0,width:400,height:600},results:[{text:'上段',confidence:.9,box:{x:100,y:200,width:28,height:400}}]},
            {tile:{x:0,y:500,width:400,height:600},results:[{text:'旁列',confidence:.9,box:{x:200,y:0,width:28,height:300}}]},
        ],400,1100);
        expect(nonComplementaryVertical.map(item=>item.text)).toEqual(['上段','旁列']);
    });
});

describe('漫画本地神经 OCR 会话',()=>{
    const slanted=(confidence=.971)=>({text:'original line',confidence,box:{x:10,y:10,width:160,height:60}});
    const prepareDeskew=()=>{
        mocks.planDeskew.mockReturnValue({radians:Math.PI/18,width:170,height:90});
        mocks.trimDeskew.mockReturnValue({x:5,y:20,width:150,height:20});
    };
    it('按像素旋转并裁白边，单框高置信复识别仅替换原框文字，释放全部自有画布',async()=>{
        prepareDeskew();const original=slanted(),strong={...slanted(.995),text:'already confident'},page={results:[original,strong]},snapshot=JSON.stringify(page);
        mocks.recognize.mockResolvedValueOnce(page);
        mocks.retryRecognition.mockImplementationOnce(async(canvas,boxes,_dict,strategy,options)=>{
            expect(canvas).toBe(mocks.canvases[3]);expect(canvas).toMatchObject({width:150,height:20});
            expect(boxes).toEqual([{x:0,y:0,width:150,height:20}]);expect(strategy).toBe('per-box');expect(options.recBatchSize).toBeUndefined();
            return [{text:'actual improved model output',confidence:.995,box:boxes[0]}];
        });
        const port=await createBrowserMangaOcr(),result=await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
        expect(result.results).toEqual([{...original,text:'actual improved model output',confidence:.995},strong]);
        expect(result.results[0].box).toBe(original.box);expect(JSON.stringify(page)).toBe(snapshot);
        expect(mocks.recognize).toHaveBeenCalledOnce();expect(mocks.planDeskew).toHaveBeenCalledOnce();
        expect(mocks.contexts[2].rotate).toHaveBeenCalledWith(-Math.PI/18);
        expect(mocks.contexts[3].drawImage).toHaveBeenCalledWith(mocks.canvases[2],5,20,150,20,0,0,150,20);
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it.each([{x:1},{y:1},{width:151},{height:21},{confidence:.989},{confidence:.994},{}])('错误坐标、低置信、增益不足或空输出均保留原文：%j',async change=>{
        prepareDeskew();const source=slanted(.985);mocks.recognize.mockResolvedValueOnce({results:[source]});
        const {confidence=.999,...geometry}=change as Partial<{x:number;y:number;width:number;height:number;confidence:number}>;
        mocks.retryRecognition.mockResolvedValueOnce(Object.keys(change).length?[{text:'candidate',confidence,box:{x:0,y:0,width:150,height:20,...geometry}}]:[]);
        const port=await createBrowserMangaOcr();
        expect((await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'})).results).toEqual([source]);await port.destroy();
    });
    it('等于.99且增益.01可替换，几何或裁白边不可靠时没有额外原生调用',async()=>{
        prepareDeskew();const source=slanted(.98);mocks.recognize.mockResolvedValue({results:[source]});
        mocks.planDeskew.mockReturnValueOnce(undefined);mocks.trimDeskew.mockReturnValueOnce(undefined);
        const port=await createBrowserMangaOcr();
        expect((await port.recognize('no angle',{flatten:true,noCache:true,strategy:'per-box'})).results).toEqual([source]);
        expect((await port.recognize('no useful trim',{flatten:true,noCache:true,strategy:'per-box'})).results).toEqual([source]);
        expect(mocks.retryRecognition).not.toHaveBeenCalled();
        mocks.retryRecognition.mockResolvedValueOnce([{text:'confident',confidence:.99,box:{x:0,y:0,width:150,height:20}}]);
        expect((await port.recognize('accepted boundary',{flatten:true,noCache:true,strategy:'per-box'})).results[0].text).toBe('confident');
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it('斜行复识别接受高增益恢复（>=0.94 且 +0.05），拒绝低置信或增益不足',async()=>{
        prepareDeskew();const port=await createBrowserMangaOcr();
        const cases=[
            {source:.72,candidate:.96,accepted:true},
            {source:.88,candidate:.94,accepted:true},
            {source:.85,candidate:.939,accepted:false},
            {source:.91,candidate:.95,accepted:false},
        ];
        for(const item of cases){
            const original=slanted(item.source);
            mocks.recognize.mockResolvedValueOnce({results:[original]});
            mocks.retryRecognition.mockResolvedValueOnce([{text:'recovered line',confidence:item.candidate,box:{x:0,y:0,width:150,height:20}}]);
            const result=(await port.recognize('deskew-gain',{flatten:true,noCache:true,strategy:'per-box'})).results[0];
            expect(result.text).toBe(item.accepted?'recovered line':'original line');
        }
        await port.destroy();
    });
    it('非法、图外、短小和竖排框不分配deskew画布',async()=>{
        const changes=[{x:NaN},{x:-1},{y:-1},{x:100},{y:180},{width:119},{height:19},{width:120,height:60}];
        mocks.recognize.mockResolvedValueOnce({results:changes.map((change,i)=>({...slanted(.91+i/1000),box:{...slanted().box,...change}}))});
        const port=await createBrowserMangaOcr();await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
        expect(mocks.canvases).toHaveLength(1);expect(mocks.planDeskew).not.toHaveBeenCalled();expect(mocks.retryRecognition).not.toHaveBeenCalled();await port.destroy();
    });
    it('竖列与斜行共享整页四框预算，瓦片之间不重置；新页重新获得预算',async()=>{
        prepareDeskew();const columns=Array.from({length:3},(_,i)=>({text:'列 '+i,confidence:.7,box:{x:20+i*30,y:10,width:15,height:80}}));
        const first={results:[...columns,slanted()]},second={results:[slanted()]};
        mocks.recognize.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
        const source={naturalWidth:2400,naturalHeight:200} as HTMLImageElement,port=await createBrowserMangaOcr();
        for(let i=0;i<2;i++)await port.recognize('wide page',{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});
        expect(mocks.retryRecognition.mock.calls.map(c=>c[1].length)).toEqual([3,1,3,1]);
        expect(mocks.planDeskew).toHaveBeenCalledTimes(2);expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it.each(['no-angle','rotation-budget'])('候选源框及旋转结果读取共受两百万像素约束：%s',async stage=>{
        if(stage==='rotation-budget')mocks.planDeskew.mockReturnValue({radians:.1,width:1536,height:1000});
        mocks.recognize.mockResolvedValue({results:[{...slanted(),box:{x:0,y:0,width:1400,height:500}}]});
        const source={naturalWidth:2400,naturalHeight:2000} as HTMLImageElement,port=await createBrowserMangaOcr();
        await port.recognize('large page',{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});
        expect(mocks.recognize).toHaveBeenCalledTimes(4);expect(mocks.planDeskew).toHaveBeenCalledTimes(2);
        expect(mocks.trimDeskew).not.toHaveBeenCalled();
        expect(mocks.retryRecognition).not.toHaveBeenCalled();expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it.each(['before-pixels','before-native','during-native'])('斜行取消不提交迟到改字，原生调用有界且画布清空：%s',async stage=>{
        prepareDeskew();const controller=new AbortController(),source=slanted();
        mocks.recognize.mockImplementationOnce(async()=>{if(stage==='before-pixels')controller.abort();return {results:[source]};});
        if(stage==='before-native')mocks.trimDeskew.mockImplementationOnce(()=>{controller.abort();return {x:5,y:20,width:150,height:20};});
        mocks.retryRecognition.mockImplementationOnce(async()=>{controller.abort();return [{text:'late',confidence:.999,box:{x:0,y:0,width:150,height:20}}];});
        const port=await createBrowserMangaOcr();
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box',signal:controller.signal})).rejects.toMatchObject({name:'AbortError'});
        expect(mocks.retryRecognition).toHaveBeenCalledTimes(stage==='during-native'?1:0);
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });
    it.each([1,2,3])('斜行第%s块画布不可用时报告错误并清理全部临时像素',async missing=>{
        prepareDeskew();mocks.recognize.mockResolvedValueOnce({results:[slanted()]});
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{const canvas=factory('canvas') as HTMLCanvasElement;if(mocks.canvases.length===missing+1)vi.mocked(canvas.getContext).mockReturnValue(null);return canvas;});
        const port=await createBrowserMangaOcr();
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toThrow('浏览器不支持');
        expect(mocks.retryRecognition).not.toHaveBeenCalled();expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    it.each(['throw','sdk-swallowed'])('斜行原生失败保持首因，不能伪装为没有改进：%s',async stage=>{
        prepareDeskew();const failure=new Error('deskew inference failed'),session={run:vi.fn().mockRejectedValue(failure),release:vi.fn()};
        mocks.sessions=[undefined,session];mocks.recognize.mockResolvedValueOnce({results:[slanted(),{...slanted(),text:'another row'}]});
        mocks.retryRecognition.mockImplementationOnce(async()=>{if(stage==='throw')throw failure;try{await session.run(recognitionFeeds());}catch{}return [];});
        const port=await createBrowserMangaOcr();
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toBe(failure);
        expect(mocks.retryRecognition).toHaveBeenCalledOnce();
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });
    it('只复识别低置信竖列的已有框，优先最弱四列，保持原顺序与坐标且不增加框',async()=>{
        const vertical=(text:string,confidence:number,x:number)=>({text:'列'+text,confidence,box:{x,y:20,width:12,height:60}});
        const source=[vertical('strong column',.92,10),
            {text:'horizontal',confidence:.7,box:{x:20,y:100,width:100,height:20}},
            {text:'aspect boundary',confidence:.7,box:{x:150,y:100,width:20,height:36}},
            vertical('fourth priority',.82,40),vertical('first priority',.65,65),
            vertical('fifth priority',.88,90),vertical('second priority',.7,115),vertical('third priority',.8,140)];
        const page={results:source},snapshot=JSON.stringify(page),dictionary=['未','来','の','駅'];
        mocks.recognize.mockResolvedValueOnce(page);
        mocks.initialize.mockImplementationOnce(async()=>{mocks.options.mock.calls[0][0].recognition.charactersDictionary=dictionary;});
        mocks.retryRecognition.mockImplementationOnce(async(canvas,boxes,dict,strategy,options)=>{
            expect(canvas).toBe(mocks.canvases[0]);expect(canvas).toMatchObject({width:200,height:200});
            expect(boxes).toEqual([source[4].box,source[6].box,source[7].box,source[3].box]);
            expect(dict).toBe(dictionary);expect(strategy).toBe('per-box');
            expect(options).toEqual({flatten:true,noCache:true,strategy:'per-box'});
            return [...boxes.map((box:typeof source[0]['box'])=>({text:'improved '+box.x,confidence:.98,box:{...box}})),
                {text:'new artwork false positive',confidence:1,box:{x:3,y:3,width:20,height:60}}];
        });
        const port=await createBrowserMangaOcr(),result=await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
        expect(result.results.map(item=>item.text)).toEqual(['列strong column','horizontal','aspect boundary',
            'improved 40','improved 65','列fifth priority','improved 115','improved 140']);
        expect(result.results.map(item=>item.box)).toEqual(source.map(item=>item.box));
        expect(JSON.stringify(page)).toBe(snapshot);expect(mocks.retryRecognition).toHaveBeenCalledOnce();
        expect(mocks.recognize).toHaveBeenCalledOnce();await port.destroy();
    });

    it('复识别必须四个坐标完全相等且置信度至少提升0.05，空结果和不足增益保留原文',async()=>{
        const source={text:'未来の职',confidence:.75,box:{x:30,y:20,width:20,height:100}},snapshot=JSON.stringify(source);
        const port=await createBrowserMangaOcr();
        for(const change of [{x:31},{y:21},{width:21},{height:101}]){
            mocks.recognize.mockResolvedValueOnce({results:[source]});
            mocks.retryRecognition.mockResolvedValueOnce([{text:'wrong geometry',confidence:.99,box:{...source.box,...change}}]);
            expect((await port.recognize('geometry',{flatten:true,noCache:true,strategy:'per-box'})).results).toEqual([source]);
        }
        for(const confidence of [.74,.75,.799]){
            mocks.recognize.mockResolvedValueOnce({results:[source]});
            mocks.retryRecognition.mockResolvedValueOnce([{text:'insufficient improvement',confidence,box:{...source.box}}]);
            expect((await port.recognize('confidence',{flatten:true,noCache:true,strategy:'per-box'})).results).toEqual([source]);
        }
        mocks.recognize.mockResolvedValueOnce({results:[source]});mocks.retryRecognition.mockResolvedValueOnce([]);
        expect((await port.recognize('empty retry',{flatten:true,noCache:true,strategy:'per-box'})).results).toEqual([source]);
        mocks.recognize.mockResolvedValueOnce({results:[source]});
        mocks.retryRecognition.mockResolvedValueOnce([{text:'未来の駅',confidence:.8,box:{...source.box}}]);
        expect((await port.recognize('accepted boundary',{flatten:true,noCache:true,strategy:'per-box'})).results)
            .toEqual([{text:'未来の駅',confidence:.8,box:source.box}]);
        expect(JSON.stringify(source)).toBe(snapshot);await port.destroy();
    });

    it('瓦片和局部气泡共用每页四框复识别预算，新的一页重新获得预算',async()=>{
        const pagePixels=new Uint8ClampedArray(2400*200*4);for(let index=3;index<pagePixels.length;index+=4)pagePixels[index]=255;
        for(let y=40;y<90;y++)for(let x=30;x<80;x++)pagePixels.fill(255,(y*2400+x)*4,(y*2400+x)*4+4);
        for(let y=60;y<64;y++)for(let x=50;x<54;x++)pagePixels.set([0,0,0,255],(y*2400+x)*4);
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{
            const canvas=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:pagePixels});return canvas;
        });
        const columns=(count:number,prefix:string)=>Array.from({length:count},(_,index)=>({text:'列'+prefix+index,confidence:.7+index/100,
            box:{x:100+index*30,y:20,width:15,height:100}}));
        const first=columns(3,'tile one '),second=columns(3,'tile two '),bubble=columns(2,'bubble ');
        mocks.recognize.mockResolvedValueOnce({results:first}).mockResolvedValueOnce({results:second}).mockResolvedValueOnce({results:bubble});
        const source={naturalWidth:2400,naturalHeight:200,src:'long source'} as HTMLImageElement,port=await createBrowserMangaOcr();
        await port.recognize(source.src,{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});
        expect(mocks.recognize).toHaveBeenCalledTimes(3);
        expect(mocks.retryRecognition.mock.calls.map(call=>call[1])).toEqual([first.map(item=>item.box),[second[0].box]]);
        expect(mocks.retryRecognition.mock.calls.flatMap(call=>call[1])).toHaveLength(4);
        mocks.recognize.mockResolvedValueOnce({results:first}).mockResolvedValueOnce({results:second}).mockResolvedValueOnce({results:bubble});
        await port.recognize(source.src,{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});
        expect(mocks.retryRecognition.mock.calls.map(call=>call[1].length)).toEqual([3,1,3,1]);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);await port.destroy();
    });

    it.each(['before-retry','during-retry'])('竖列复识别取消不提交迟到改字且释放画布与位图：%s',async stage=>{
        const controller=new AbortController(),source={text:'元の列',confidence:.75,box:{x:20,y:20,width:20,height:100}};
        mocks.recognize.mockImplementationOnce(async()=>{if(stage==='before-retry')controller.abort();return {results:[source]};});
        mocks.retryRecognition.mockImplementationOnce(async()=>{controller.abort();return [{...source,text:'late correction',confidence:.99}];});
        const port=await createBrowserMangaOcr();
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box',signal:controller.signal})).rejects.toMatchObject({name:'AbortError'});
        expect(mocks.retryRecognition).toHaveBeenCalledTimes(stage==='before-retry'?0:1);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });

    it.each(['thrown','sdk-swallowed'])('竖列复识别错误保留首因，不能把推理失败当作没有修正：%s',async stage=>{
        const original={text:'元の列',confidence:.75,box:{x:20,y:20,width:20,height:100}},failure=new Error('column retry inference failed');
        const session={run:vi.fn().mockRejectedValue(failure),release:vi.fn()};
        mocks.sessions=[undefined,session];mocks.recognize.mockResolvedValueOnce({results:[original]});
        mocks.retryRecognition.mockImplementationOnce(async()=>{
            if(stage==='thrown')throw failure;
            try{await session.run(recognitionFeeds());}catch{}return [];
        });
        const port=await createBrowserMangaOcr();
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toBe(failure);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);expect(mocks.bitmapClose).toHaveBeenCalledOnce();
        mocks.recognize.mockResolvedValueOnce({results:[original]});mocks.retryRecognition.mockResolvedValueOnce([]);
        expect((await port.recognize('next page',{flatten:true,noCache:true,strategy:'per-box'})).results).toEqual([original]);
        await port.destroy();
    });

    it.each(['between-runs','pacer-wait'])('CPU 四个弱框在首个复识别完成后取消，后续框不进入底层推理：%s',async stage=>{
        const controller=new AbortController(),nativeRun=vi.fn().mockResolvedValue({output:'first column'});
        const session={run:nativeRun,release:vi.fn()},columns=Array.from({length:4},(_,index)=>({
            text:'元の列 '+index,confidence:.7+index/100,box:{x:20+index*35,y:20,width:20,height:100}}));
        mocks.sessions=[undefined,session];mocks.recognize.mockResolvedValueOnce({results:columns});
        if(stage==='pacer-wait')mocks.pace.mockImplementationOnce(operation=>operation())
            .mockImplementationOnce(operation=>{controller.abort();return operation();});
        mocks.retryRecognition.mockImplementationOnce(async(_canvas,boxes)=>{
            // 复现 SDK 的单项批次与吞错行为；每个弱框都必须经过真实会话包装。
            try {
                for(let index=0;index<boxes.length;index++){
                    await session.run(recognitionFeeds());
                    if(stage==='between-runs'&&nativeRun.mock.calls.length===1)controller.abort();
                }
            }catch{}return [];
        });
        const port=await createBrowserMangaOcr();
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box',signal:controller.signal}))
            .rejects.toMatchObject({name:'AbortError'});
        expect(mocks.retryRecognition.mock.calls[0][1]).toEqual(columns.map(item=>item.box));
        expect(nativeRun).toHaveBeenCalledOnce();expect(nativeRun).toHaveBeenCalledWith(recognitionFeeds());
        expect(mocks.pace).toHaveBeenCalledTimes(2);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });

    it('长图使用原像素瓦片识别，跨边界完整行取代裁切片段并保留整图坐标',async()=>{
        const source={naturalWidth:2400,naturalHeight:200,src:'long-image'} as HTMLImageElement;
        mocks.recognize.mockResolvedValueOnce({results:[{text:'truncated',confidence:.99,box:{x:1450,y:40,width:86,height:24}}]})
            .mockResolvedValueOnce({results:[{text:'The complete sentence',confidence:.9,box:{x:576,y:40,width:200,height:24}},
                {text:'Separate line',confidence:.95,box:{x:100,y:90,width:150,height:24}}]});
        const port=await createBrowserMangaOcr();
        const result=await port.recognize('long-image',{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});
        expect(result.results).toEqual([
            {text:'The complete sentence',confidence:.9,box:{x:1440,y:40,width:200,height:24}},
            {text:'Separate line',confidence:.95,box:{x:964,y:90,width:150,height:24}},
        ]);
        expect(mocks.options.mock.calls[0][0].recognition.maxCropSourceSideLength).toBe(8192);
        expect(mocks.contexts[1].drawImage.mock.calls).toEqual([
            [mocks.canvases[0],0,0,1536,200,0,0,1536,200],
            [mocks.canvases[0],864,0,1536,200,0,0,1536,200],
        ]);
        expect(mocks.recognize).toHaveBeenCalledTimes(2);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        expect(source.src).toBe('long-image');expect(mocks.bitmapClose).not.toHaveBeenCalled();await port.destroy();
    });

    it.each(['abort','inference','canvas'])('瓦片识别中断后不继续处理并释放全部自有画布与位图：%s',async failureStage=>{
        vi.mocked(createImageBitmap).mockResolvedValueOnce({width:200,height:3000,close:mocks.bitmapClose} as any);
        const controller=new AbortController(),failure=new Error('tile failed');
        if(failureStage==='abort')mocks.recognize.mockImplementationOnce(async()=>{controller.abort();return response;});
        if(failureStage==='inference')mocks.recognize.mockRejectedValueOnce(failure);
        if(failureStage==='canvas'){
            const original=vi.mocked(document.createElement).getMockImplementation()!;
            vi.mocked(document.createElement).mockImplementationOnce(()=>original('canvas'))
                .mockReturnValueOnce({width:0,height:0,getContext:()=>null} as any);
        }
        const port=await createBrowserMangaOcr();
        const pending=port.recognize('long-image',{flatten:true,noCache:true,strategy:'per-box',signal:controller.signal});
        if(failureStage==='abort')await expect(pending).rejects.toMatchObject({name:'AbortError'});
        else if(failureStage==='inference')await expect(pending).rejects.toBe(failure);
        else await expect(pending).rejects.toThrow('浏览器不支持');
        expect(mocks.recognize).toHaveBeenCalledTimes(failureStage==='canvas'?0:1);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });

    it('Worker 在像素分配前拒绝超预算图并释放解码位图',async()=>{
        vi.mocked(createImageBitmap).mockResolvedValueOnce({width:8193,height:200,close:mocks.bitmapClose} as any);
        const port=await createBrowserMangaOcr();
        await expect(port.recognize('oversized',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toThrow('尺寸超出');
        expect(mocks.contexts[0].drawImage).not.toHaveBeenCalled();expect(mocks.recognize).not.toHaveBeenCalled();
        expect(mocks.canvases[0]).toMatchObject({width:0,height:0});expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });

    it.each([
        'data:image/svg+xml;base64,PHN2Zy8+',
        'data:IMAGE/SVG+XML;base64,PHN2Zy8+',
        'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E',
    ])('默认 Worker 将已解码 SVG 栅格化到画布并构造 ImageBitmap 转移给 Worker，无需 PNG 编码：%s',async image=>{
        const controller=new AbortController(),progress=vi.fn(),close=vi.fn();
        const source={naturalWidth:460,naturalHeight:250,width:230,height:125,src:image,close} as unknown as HTMLImageElement;
        const svgBitmap={width:460,height:250,close:vi.fn()} as unknown as ImageBitmap;
        vi.mocked(createImageBitmap).mockResolvedValueOnce(svgBitmap);
        mocks.workerRequest.mockImplementationOnce(async(_msg,_sig,_prog,_inFactory,materialize)=>{
            const materialized=await materialize();
            expect(materialized).toEqual({type:'recognize',bitmap:svgBitmap,profile:'manga',sourceLanguage:'en',mangaParagraphGapEvidence:true});
            return response;
        });
        expect(await mangaOcrRuntime.recognize(image,'en',460,250,controller.signal,progress,source)).toHaveLength(1);
        expect(mocks.encode).not.toHaveBeenCalled();
        expect(mocks.contexts[0].drawImage).toHaveBeenCalledWith(source,0,0);
        expect(createImageBitmap).toHaveBeenCalledWith(mocks.canvases[0]);
        expect(mocks.workerRequest).toHaveBeenCalledWith({type:'recognize',profile:'manga',sourceLanguage:'en',mangaParagraphGapEvidence:true},controller.signal,progress,undefined,expect.any(Function));
        expect(mocks.canvases[0]).toMatchObject({width:0,height:0});
        expect(source).toMatchObject({naturalWidth:460,naturalHeight:250,width:230,height:125,src:image});expect(close).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each(['data:image/png;base64,png','data:image/jpeg;base64,jpeg','data:image/webp;base64,webp'])('默认 Worker 直接从已解码位图构造 ImageBitmap 转移，免克隆与重复解码：%s',async image=>{
        const controller=new AbortController(),progress=vi.fn();
        const source={naturalWidth:200,naturalHeight:200,src:image} as HTMLImageElement;
        const rasterBitmap={width:200,height:200,close:vi.fn()} as unknown as ImageBitmap;
        vi.mocked(createImageBitmap).mockResolvedValueOnce(rasterBitmap);
        mocks.workerRequest.mockImplementationOnce(async(_msg,_sig,_prog,_inFactory,materialize)=>{
            const materialized=await materialize();
            expect(materialized).toEqual({type:'recognize',bitmap:rasterBitmap,profile:'manga',sourceLanguage:'en',mangaParagraphGapEvidence:true});
            return response;
        });
        expect(await mangaOcrRuntime.recognize(image,'en',200,200,controller.signal,progress,source)).toHaveLength(1);
        expect(createImageBitmap).toHaveBeenCalledWith(source);
        expect(mocks.encode).not.toHaveBeenCalled();expect(document.createElement).not.toHaveBeenCalled();
        expect(source.src).toBe(image);
    });

    it('浏览器 OCR 收到已转移 ImageBitmap 时直接使用且跳过 fetch 与二次解码，结束后关闭位图',async()=>{
        const transferred={width:200,height:200,close:vi.fn()} as unknown as ImageBitmap;
        const port=await createBrowserMangaOcr();
        await port.recognize('',{flatten:true,noCache:true,strategy:'per-box',bitmap:transferred});
        expect(fetch).not.toHaveBeenCalled();
        expect(createImageBitmap).not.toHaveBeenCalled();
        expect(transferred.close).toHaveBeenCalledOnce();
        await port.destroy();
    });

    it('无 createImageBitmap 时安全回退为图片字符串转发',async()=>{
        const orig=globalThis.createImageBitmap;
        vi.stubGlobal('createImageBitmap',undefined);
        try {
            const source={naturalWidth:200,naturalHeight:200,src:'data:image/png;base64,fallback'} as HTMLImageElement;
            expect(await mangaOcrRuntime.recognize('data:image/png;base64,fallback','en',200,200,undefined,undefined,source)).toHaveLength(1);
            expect(mocks.workerRequest).toHaveBeenLastCalledWith({type:'recognize',image:'data:image/png;base64,fallback',profile:'manga',sourceLanguage:'en',mangaParagraphGapEvidence:true},undefined,undefined);
        } finally {
            vi.stubGlobal('createImageBitmap',orig);
        }
    });

    it('普通图片与漫画分别请求布局侧车，不把图片检测帧混进漫画OCR',async()=>{
        const image='data:image/png;base64,image-profile',controller=new AbortController(),progress=vi.fn();
        expect(await mangaOcrRuntime.recognize(image,'en',200,200,controller.signal,progress,undefined,'image')).toHaveLength(1);
        expect(mocks.workerRequest).toHaveBeenLastCalledWith({type:'recognize',image,profile:'image',sourceLanguage:'en'},controller.signal,progress);
        expect(mocks.encode).not.toHaveBeenCalled();expect(document.createElement).not.toHaveBeenCalled();
        // 圈选与扫描文档显式跳过单图检测与段落间距侧车，减少传输与像素扫描开销。
        expect(await mangaOcrRuntime.recognize(image,'en',200,200,controller.signal,progress,undefined,'image',{skipImageEvidence:true})).toHaveLength(1);
        expect(mocks.workerRequest).toHaveBeenLastCalledWith({type:'recognize',image,profile:'image',sourceLanguage:'en'},controller.signal,progress);
        expect(await mangaOcrRuntime.recognize('default manga','en',200,200)).toHaveLength(1);
        expect(mocks.workerRequest).toHaveBeenLastCalledWith({type:'recognize',image:'default manga',profile:'manga',sourceLanguage:'en',mangaParagraphGapEvidence:true},undefined,undefined);
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();
        // 显式指定内置 PaddleOCR 不支持的语系时立即拒绝，不触发推理请求。
        await expect(mangaOcrRuntime.recognize('unsupported','ko',200,200))
            .rejects.toThrow('当前本地 PaddleOCR 暂不支持韩语文字识别，请切换为 AI 视觉识图翻译');
    });

    it.each(['context','drawing','bitmap'])('默认 Worker 的 SVG 栅格化失败释放画布并保留原错误和图片：%s',async failureStage=>{
        const image='data:image/svg+xml;base64,PHN2Zy8+';
        const source={naturalWidth:460,naturalHeight:250,src:image} as HTMLImageElement;
        const failure=new Error('SVG '+failureStage+' failed');
        const canvasFactory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementationOnce(()=>{
            const canvas=canvasFactory('canvas');
            if(failureStage==='context') vi.mocked((canvas as HTMLCanvasElement).getContext).mockReturnValue(null);
            if(failureStage==='drawing') mocks.contexts.at(-1).drawImage.mockImplementationOnce(()=>{throw failure;});
            return canvas;
        });
        if(failureStage==='bitmap') vi.mocked(createImageBitmap).mockRejectedValueOnce(failure);
        mocks.workerRequest.mockImplementationOnce(async(_msg,_sig,_prog,_inFactory,materialize)=>{
            await materialize();
            return response;
        });
        const pending=mangaOcrRuntime.recognize(image,'en',460,250,undefined,undefined,source);
        if(failureStage==='context') await expect(pending).rejects.toThrow('浏览器不支持');
        else await expect(pending).rejects.toBe(failure);
        expect(mocks.canvases[0]).toMatchObject({width:0,height:0});
        expect(source.src).toBe(image);expect(mocks.bitmapClose).not.toHaveBeenCalled();
    });

    it('默认 Worker 在 SVG 物化期间取消，释放画布，暖端口仍可复用',async()=>{
        const image='data:image/svg+xml;base64,PHN2Zy8+',controller=new AbortController(),pending=deferred<ImageBitmap>();
        const source={naturalWidth:460,naturalHeight:250,src:image} as HTMLImageElement;
        vi.mocked(createImageBitmap).mockReturnValueOnce(pending.promise);
        mocks.workerRequest.mockImplementationOnce(async(_msg,_sig,_prog,_inFactory,materialize)=>{
            await materialize();
            return response;
        });
        const recognition=mangaOcrRuntime.recognize(image,'en',460,250,controller.signal,undefined,source);
        await tick();expect(createImageBitmap).toHaveBeenCalledWith(mocks.canvases[0]);
        const cancelled=expect(recognition).rejects.toMatchObject({name:'AbortError'});
        controller.abort();await cancelled;
        pending.resolve({width:460,height:250,close:vi.fn()} as unknown as ImageBitmap);await tick();
        expect(mocks.canvases[0]).toMatchObject({width:0,height:0});
        expect(mocks.workerRelease).not.toHaveBeenCalled();expect(source.src).toBe(image);
        expect(await mangaOcrRuntime.recognize('data:image/png;base64,next','en',200,200)).toHaveLength(1);
        expect(mocks.workerRequest).toHaveBeenLastCalledWith({type:'recognize',image:'data:image/png;base64,next',profile:'manga',sourceLanguage:'en',mangaParagraphGapEvidence:true},undefined,undefined);
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();
    });

    it('默认 Worker 在 SVG 物化前已取消时立即拒绝，不创建画布也不保留残留资源',async()=>{
        const image='data:image/svg+xml;base64,PHN2Zy8+',controller=new AbortController();
        const source={naturalWidth:460,naturalHeight:250,src:image} as HTMLImageElement;
        mocks.workerRequest.mockImplementationOnce(async(_msg,_sig,_prog,_inFactory,materialize)=>{
            controller.abort();
            await materialize();
            return response;
        });
        await expect(mangaOcrRuntime.recognize(image,'en',460,250,controller.signal,undefined,source)).rejects.toMatchObject({name:'AbortError'});
        await tick();expect(mocks.workerRelease).not.toHaveBeenCalled();
        expect(mocks.canvases).toHaveLength(0);expect(source.src).toBe(image);
    });

    it('默认 Worker 代理转发图片、取消信号与阶段，复用端口并在空闲后释放',async()=>{
        const controller=new AbortController(),progress=vi.fn();
        mocks.workerPrepare.mockImplementationOnce(async(kind,signal,notify,sourceLanguage)=>{
            expect(kind).toBe('ocr');expect(signal).toBe(controller.signal);expect(sourceLanguage).toBe('en');
            notify('preparing',35);notify('initializing');
        });
        mocks.workerRequest.mockImplementationOnce(async(_message,_signal,notify)=>{notify('recognizing',72);return response;});
        expect(await mangaOcrRuntime.recognize('first','en',200,200,controller.signal,progress)).toHaveLength(1);
        expect(mocks.workerRequest).toHaveBeenCalledWith({type:'recognize',image:'first',profile:'manga',sourceLanguage:'en',mangaParagraphGapEvidence:true},controller.signal,progress);
        expect(progress.mock.calls).toEqual([['preparing',0],['preparing',35],['initializing'],['recognizing'],['recognizing',72]]);
        await mangaOcrRuntime.recognize('second','en',200,200);
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();
        expect(mocks.workerRequest).toHaveBeenLastCalledWith({type:'recognize',image:'second',profile:'manga',sourceLanguage:'en',mangaParagraphGapEvidence:true},undefined,undefined);
        expect(mocks.assets).not.toHaveBeenCalled();expect(mocks.initialize).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();expect(createImageBitmap).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(179999);expect(mocks.workerRelease).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);expect(mocks.workerRelease).toHaveBeenCalledWith('ocr');
        await mangaOcrRuntime.recognize('third','en',200,200);expect(mocks.workerPrepare).toHaveBeenCalledTimes(2);
        await mangaOcrRuntime.dispose();expect(mocks.workerRelease.mock.calls).toEqual([['ocr'],['ocr']]);
    });

    it('默认 Worker 准备或识别失败后可重新创建，释放失败保留原推理错误',async()=>{
        mocks.workerPrepare.mockRejectedValueOnce(new Error('worker prepare failed'));
        await expect(mangaOcrRuntime.recognize('download','en',200,200)).rejects.toThrow('worker prepare failed');
        expect(mocks.workerRequest).not.toHaveBeenCalled();expect(mocks.workerRelease).not.toHaveBeenCalled();
        mocks.workerRequest.mockRejectedValueOnce(new Error('worker inference failed'));
        mocks.workerRelease.mockRejectedValueOnce(new Error('worker release failed'));
        await expect(mangaOcrRuntime.recognize('failed','en',200,200)).rejects.toThrow('worker inference failed');
        expect(mocks.workerRelease).toHaveBeenCalledWith('ocr');
        expect(await mangaOcrRuntime.recognize('retry','en',200,200)).toHaveLength(1);
        expect(mocks.workerPrepare).toHaveBeenCalledTimes(3);
        await removeMangaModels();
        expect(mocks.workerRelease).toHaveBeenCalledTimes(2);expect(mocks.remove).toHaveBeenCalledOnce();
    });

    it('默认 Worker 排队取消不转发新请求，运行中取消丢弃迟到结果并保留暖模型端口',async()=>{
        const pending=deferred<typeof response>(),controller=new AbortController(),queuedController=new AbortController();
        mocks.workerRequest.mockReturnValueOnce(pending.promise);
        const first=mangaOcrRuntime.recognize('active','en',200,200,controller.signal);
        await tick();expect(mocks.workerRequest).toHaveBeenCalledWith({type:'recognize',image:'active',profile:'manga',sourceLanguage:'en',mangaParagraphGapEvidence:true},controller.signal,undefined);
        const queued=mangaOcrRuntime.recognize('queued','en',200,200,queuedController.signal);
        const queuedCancelled=expect(queued).rejects.toMatchObject({name:'AbortError'});
        queuedController.abort();await queuedCancelled;expect(mocks.workerRequest).toHaveBeenCalledOnce();
        const cancelled=expect(first).rejects.toMatchObject({name:'AbortError'});
        controller.abort();await cancelled;expect(mocks.workerRelease).not.toHaveBeenCalled();
        pending.resolve(response);await tick();
        expect(mocks.workerRelease).not.toHaveBeenCalled();expect(mocks.workerRequest).toHaveBeenCalledOnce();
        expect(await mangaOcrRuntime.recognize('retry','en',200,200)).toHaveLength(1);
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();
        await mangaOcrRuntime.dispose();expect(mocks.workerRelease).toHaveBeenCalledWith('ocr');
    });

    it('Worker 正常取消错误不释放暖端口，页面销毁与模型删除硬清理共享 Worker',async()=>{
        const controller=new AbortController();
        mocks.workerRequest.mockImplementationOnce(async()=>{controller.abort();throw new DOMException('cancelled','AbortError');});
        await expect(mangaOcrRuntime.recognize('old','en',200,200,controller.signal)).rejects.toMatchObject({name:'AbortError'});
        expect(mocks.workerRelease).not.toHaveBeenCalled();
        expect(await mangaOcrRuntime.recognize('next','en',200,200)).toHaveLength(1);
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();
        disposeMangaModels();expect(mocks.workerDispose).toHaveBeenCalledOnce();
        await tick();await removeMangaModels();
        expect(mocks.workerDispose).toHaveBeenCalledTimes(2);
        expect(mocks.remove).toHaveBeenCalledOnce();
    });

    it('Worker 上下文使用 OffscreenCanvas 识别整页和气泡，映射坐标并清空所有画布',async()=>{
        const pixels=opaquePixels();
        for(let y=40;y<90;y++)for(let x=30;x<80;x++)pixels.fill(255,(y*200+x)*4,(y*200+x)*4+4);
        for(let y=60;y<64;y++)for(let x=50;x<54;x++)pixels.set([0,0,0,255],(y*200+x)*4);
        const offscreen=vi.fn(function(width:number,height:number){
            const ctx={drawImage:vi.fn(),fillRect:vi.fn(),putImageData:vi.fn(),getImageData:vi.fn(()=>({data:mocks.canvases.length===1?pixels:opaquePixels()}))};
            const canvas={width,height,getContext:vi.fn(()=>ctx)};
            mocks.contexts.push(ctx);mocks.canvases.push(canvas);return canvas;
        });
        vi.stubGlobal('OffscreenCanvas',offscreen);vi.stubGlobal('document',undefined);
        mocks.recognize.mockResolvedValueOnce(response).mockResolvedValueOnce({results:[{text:'Dialogue',confidence:.99,box:{x:15,y:30,width:90,height:30}}]});
        const port=await createBrowserMangaOcr();
        const result=await port.recognize('worker-image',{flatten:true,noCache:true,strategy:'per-box'});
        expect(result.results).toEqual(response.results);
        expect(result.bubbles?.[0].results[0].box).toEqual({x:35,y:50,width:30,height:10});
        expect(offscreen.mock.calls).toEqual([[0,0],[0,0]]);
        for(const canvas of mocks.canvases) expect(canvas.getContext).toHaveBeenCalledWith('2d',{willReadFrequently:true});
        expect(mocks.contexts.every(context=>context.fillRect.mock.calls.length===0)).toBe(true);
        expect(mocks.contexts[1].drawImage).toHaveBeenCalledWith(mocks.canvases[0],30,40,50,50,0,0,150,150);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });

    it('Worker OffscreenCanvas 推理失败也清空画布并关闭自有位图',async()=>{
        vi.stubGlobal('document',undefined);
        vi.stubGlobal('OffscreenCanvas',class {
            width:number;height:number;
            constructor(width:number,height:number){this.width=width;this.height=height;mocks.canvases.push(this);}
            getContext(){return {fillRect:vi.fn(),drawImage:vi.fn(),putImageData:vi.fn(),getImageData:()=>({data:opaquePixels()})};}
        });
        const failure=new Error('worker OCR failed');mocks.recognize.mockRejectedValueOnce(failure);
        const port=await createBrowserMangaOcr();
        await expect(port.recognize('worker-image',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toBe(failure);
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);
        expect(mocks.bitmapClose).toHaveBeenCalledOnce();await port.destroy();
    });

    it('CPU detection 与 recognition 会话也经过推理间歇，保持 this、参数与返回值',async()=>{
        const feeds=recognitionFeeds(),options={fetches:['output']};
        const detectionRun=vi.fn(async function(this:unknown,...args:unknown[]){expect(this).toBe(detection);expect(args).toEqual([feeds,options]);return response;});
        const recognitionRun=vi.fn(async function(this:unknown,...args:unknown[]){expect(this).toBe(recognition);expect(args).toEqual([feeds]);return response;});
        const detection={run:detectionRun,release:vi.fn()},recognition={run:recognitionRun,release:vi.fn()};
        vi.stubGlobal('navigator',{hardwareConcurrency:8,deviceMemory:8});
        vi.stubGlobal('crossOriginIsolated',true);vi.stubGlobal('SharedArrayBuffer',class {});
        mocks.sessions=[detection,recognition];
        mocks.recognize.mockImplementationOnce(async()=>{await detection.run(feeds,options);return recognition.run(feeds);});
        const port=await createBrowserMangaOcr();
        expect((await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'})).results).toEqual(response.results);
        expect(mocks.wasm.numThreads).toBe(4);
        expect(mocks.pace).toHaveBeenCalledTimes(2);expect(detectionRun).toHaveBeenCalledOnce();expect(recognitionRun).toHaveBeenCalledOnce();
        await port.destroy();
    });

    it('识别入口固定48高度，超域feeds在GPU/CPU原调用前失败，SDK吞错也保留门禁首因',async()=>{
        const native=vi.fn().mockResolvedValue(response),recognition={run:native,release:vi.fn()};
        mocks.sessions=[undefined,recognition];mocks.gpu.mockResolvedValue({available:true,info:'hardware'});
        const port=await createBrowserMangaOcr();
        expect(mocks.options.mock.calls[0][0].recognition.imageHeight).toBe(48);
        mocks.recognize.mockImplementationOnce(async()=>{try{await recognition.run({x:{type:'float32',dims:[1,3,32,8]}});}catch{}return {results:[]};});
        await expect(port.recognize('unsupported',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toThrow('支持范围');
        expect(native).not.toHaveBeenCalled();expect(mocks.cpuCreate).not.toHaveBeenCalled();await port.destroy();
    });
    it('识别GPU失败时CPU重载沿用资源层返回的会话模型，不另取来源/改feeds或多forward',async()=>{
        const feeds=recognitionFeeds(),recognition={run:vi.fn().mockRejectedValue(new Error('GPU')),release:vi.fn(async()=>{})};
        const cpu={run:vi.fn(async()=>response),release:vi.fn(async()=>{})},sessionModel=new ArrayBuffer(3);
        const assets={detection:new ArrayBuffer(2),recognition:sessionModel,charactersDictionary:new ArrayBuffer(4)};
        mocks.sessions=[undefined,recognition];mocks.gpu.mockResolvedValue({available:true,info:'hardware'});mocks.assets.mockResolvedValue(assets);mocks.cpuCreate.mockResolvedValue(cpu);
        const port=await createBrowserMangaOcr();mocks.recognize.mockImplementationOnce(async()=>recognition.run(feeds));
        await expect(port.recognize('retry',{flatten:true,noCache:true,strategy:'per-box'})).resolves.toMatchObject(response);
        expect(mocks.assets).toHaveBeenCalledTimes(2);expect(mocks.options.mock.calls[0][0].model.recognition).toBe(sessionModel);
        expect(mocks.cpuCreate).toHaveBeenCalledOnce();expect(mocks.cpuCreate).toHaveBeenCalledWith(sessionModel,{executionProviders:['wasm'],graphOptimizationLevel:'all',extra:{session:{set_denormal_as_zero:'1',flush_to_zero:'1'}}});
        expect(cpu.run).toHaveBeenCalledOnce();expect(cpu.run).toHaveBeenCalledWith(feeds);await port.destroy();
    });

    it.each([false,true])('硬件 GPU 执行失败时沿用当前请求切换 CPU，取消期间不留下新会话；释放失败=%s',async releaseFails=>{
        mocks.gpu.mockResolvedValue({available:true,info:'hardware'});
        const detection={run:vi.fn().mockRejectedValue(new Error('GPU')),release:vi.fn(async()=>{})};
        mocks.sessions=[detection,undefined];
        const cpu={run:vi.fn(async()=>response),release:vi.fn(async()=>{})};mocks.cpuCreate.mockResolvedValue(cpu);
        const assets={detection:new ArrayBuffer(2),recognition:new ArrayBuffer(3),charactersDictionary:new ArrayBuffer(4)};mocks.assets.mockResolvedValue(assets);
        const port=await createBrowserMangaOcr();mocks.recognize.mockImplementationOnce(async()=>detection.run());
        await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
        expect(mocks.options.mock.calls[0][0].session.executionProviders).toEqual([{name:'webgpu',preferredLayout:'NCHW',validationMode:'wgpuOnly'},'wasm']);
        expect(mocks.cpuCreate).toHaveBeenCalledWith(assets.detection,{executionProviders:['wasm'],graphOptimizationLevel:'all',extra:{session:{set_denormal_as_zero:'1',flush_to_zero:'1'}}});await port.destroy();
        const controller=new AbortController(),second={run:vi.fn().mockRejectedValue(new Error('GPU')),release:vi.fn(async()=>{})};mocks.sessions=[undefined,second];
        const next=await createBrowserMangaOcr();mocks.cpuCreate.mockImplementationOnce(async()=>{controller.abort();return cpu;});
        if(releaseFails)cpu.release.mockRejectedValueOnce(new Error('late session cleanup failed'));
        mocks.recognize.mockImplementationOnce(async()=>second.run(recognitionFeeds()));
        await expect(next.recognize('image',{flatten:true,noCache:true,strategy:'per-box',signal:controller.signal})).rejects.toMatchObject({name:'AbortError'});expect(cpu.release).toHaveBeenCalledOnce();
        const pending=new AbortController(),third={run:vi.fn().mockRejectedValue(new Error('GPU')),release:vi.fn(async()=>{})};mocks.sessions=[third,third];
        const last=await createBrowserMangaOcr();mocks.recognize.mockImplementationOnce(async()=>{mocks.assets.mockImplementationOnce(async()=>{pending.abort();return assets;});return third.run(recognitionFeeds());});
        await expect(last.recognize('image',{flatten:true,noCache:true,strategy:'per-box',signal:pending.signal})).rejects.toMatchObject({name:'AbortError'});
    });
    it('SDK 吞掉 CPU 回退失败时仍报告真实错误，不能把失败当成没有文字',async()=>{
        mocks.gpu.mockResolvedValue({available:true,info:'hardware'});
        const session={run:vi.fn().mockRejectedValue(new Error('GPU')),release:vi.fn(async()=>{})};mocks.sessions=[session,undefined];mocks.cpuCreate.mockRejectedValueOnce(new Error('CPU failed'));
        const port=await createBrowserMangaOcr();mocks.recognize.mockImplementationOnce(async()=>{try{await session.run(recognitionFeeds());}catch{}return {results:[]};});
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toThrow('CPU failed');
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
    });
    it('SDK 吞掉纯 CPU 推理失败时重抛首因，下一次识别不携带旧错误',async()=>{
        const first=new Error('CPU recognition failed'),second=new Error('subsequent CPU error');
        const session={run:vi.fn().mockRejectedValueOnce(first).mockRejectedValueOnce(second).mockResolvedValue(response),release:vi.fn()};
        mocks.sessions=[session,undefined];
        const port=await createBrowserMangaOcr();
        mocks.recognize.mockImplementationOnce(async()=>{
            try{await session.run(recognitionFeeds());}catch{}
            try{await session.run(recognitionFeeds());}catch{}
            return {results:[]};
        });
        await expect(port.recognize('first',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toBe(first);
        mocks.recognize.mockImplementationOnce(async()=>session.run(recognitionFeeds()));
        expect((await port.recognize('retry',{flatten:true,noCache:true,strategy:'per-box'})).results).toEqual(response.results);
        await port.destroy();
    });
    it('不可用会话在失败后释放，立即重试创建新会话，清理失败不覆盖原错误',async()=>{
        const port={recognize:vi.fn().mockRejectedValueOnce(new Error('CPU inference')).mockResolvedValue(response),destroy:vi.fn().mockRejectedValueOnce(new Error('cleanup')).mockResolvedValue(undefined)};
        const create=vi.fn(async()=>port),runtime=createMangaOcrRuntime(create);
        await expect(runtime.recognize('first','en',200,200)).rejects.toThrow('CPU inference');
        expect(await runtime.recognize('retry','en',200,200)).toHaveLength(1);expect(create).toHaveBeenCalledTimes(2);await runtime.dispose();
    });
    it('借用已解码图片避免重复获取与解码，推理后只释放自有 Canvas，保留调用方图片',async()=>{
        const source={naturalWidth:200,naturalHeight:200,src:'data:image/png;base64,source'} as HTMLImageElement;
        const port=await createBrowserMangaOcr();await port.recognize(source.src,{flatten:true,noCache:true,strategy:'per-box',decodedImage:source});
        expect(fetch).not.toHaveBeenCalled();expect(createImageBitmap).not.toHaveBeenCalled();expect(mocks.bitmapClose).not.toHaveBeenCalled();
        expect(mocks.contexts[0].drawImage).toHaveBeenCalledWith(source,0,0);expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
        expect(source.src).toBe('data:image/png;base64,source');
        const runtime=createMangaOcrRuntime(async()=>port);await runtime.recognize(source.src,'en',200,200,undefined,undefined,source);
        expect(fetch).not.toHaveBeenCalled();await runtime.dispose();
    });
    it.each(['png','svg+xml'].flatMap(format=>[0,255].map(shade=>({format,shade}))))('透明 $format 前景 $shade 只在识别像素合成对比底色，原图仍可透明重绘',async({format,shade})=>{
        const image=`data:image/${format};base64,transparent`,source={naturalWidth:200,naturalHeight:200,src:image} as HTMLImageElement;
        const pixels=new Uint8ClampedArray(200*200*4);pixels.set([shade,shade,shade,255],0);
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementationOnce(()=>{const canvas=factory('canvas');mocks.contexts[0].getImageData.mockReturnValue({data:pixels});return canvas;});
        mocks.recognize.mockImplementationOnce(async canvas=>{
            expect(canvas).toBe(mocks.canvases[0]);const context=mocks.contexts[0];
            expect(context.drawImage).toHaveBeenCalledWith(source,0,0);expect(context.putImageData).not.toHaveBeenCalled();
            expect(context.fillRect).toHaveBeenCalledWith(0,0,200,200);
            expect(context.drawImage.mock.invocationCallOrder[0]).toBeLessThan(context.fillRect.mock.invocationCallOrder[0]);
            expect([...pixels.slice(0,8)]).toEqual([shade,shade,shade,255,0,0,0,0]);
            expect(context.fillStyle).toBe(shade===0?'#fff':'#000');expect(context.globalCompositeOperation).toBeUndefined();
            expect(source.src).toBe(image);return response;
        });
        const port=await createBrowserMangaOcr();expect((await port.recognize(image,{flatten:true,noCache:true,strategy:'per-box',decodedImage:source})).results).toEqual(response.results);
        expect(source.src).toBe(image);expect(mocks.canvases[0]).toMatchObject({width:0,height:0});
        expect(mocks.encode).not.toHaveBeenCalled();expect(mocks.bitmapClose).not.toHaveBeenCalled();await port.destroy();
    });
    it('复用会话串行识别，阅读期间保留会话，空闲三分钟释放，随后重新创建',async()=>{
        const port={recognize:vi.fn(async()=>response),destroy:vi.fn(async()=>{})},create=vi.fn(async()=>port),runtime=createMangaOcrRuntime(create),progress=vi.fn();
        expect(await runtime.recognize('image','en',200,200,undefined,progress)).toHaveLength(1);
        await runtime.recognize('second','en',200,200);expect(create).toHaveBeenCalledOnce();expect(progress.mock.calls).toEqual([['preparing',0],['recognizing']]);
        await vi.advanceTimersByTimeAsync(60000);expect(port.destroy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(120000);expect(port.destroy).toHaveBeenCalledOnce();
        await runtime.recognize('third','en',200,200);expect(create).toHaveBeenCalledTimes(2);await runtime.dispose();expect(port.destroy).toHaveBeenCalledTimes(2);
        await runtime.dispose();
    });
    it('取消排队请求立即返回且不干扰正在识别的页，迟到结果丢弃',async()=>{
        const pending=deferred<typeof response>(),port={recognize:vi.fn(()=>pending.promise),destroy:vi.fn()},create=vi.fn(async()=>port),runtime=createMangaOcrRuntime(create);
        const firstAbort=new AbortController(),queuedAbort=new AbortController();
        const first=runtime.recognize('first','en',200,200,firstAbort.signal);await tick();
        const queued=runtime.recognize('queued','en',200,200,queuedAbort.signal);const stopped=expect(queued).rejects.toMatchObject({name:'AbortError'});queuedAbort.abort();await stopped;
        const firstStopped=expect(first).rejects.toMatchObject({name:'AbortError'});firstAbort.abort();await firstStopped;
        pending.resolve(response);await tick();await runtime.dispose();expect(port.recognize).toHaveBeenCalledOnce();
    });
    it('预取消、创建失败和识别失败后队列均可继续，移除模型先释放会话',async()=>{
        const create=vi.fn(),runtime=createMangaOcrRuntime(create),aborted=new AbortController();aborted.abort();
        await expect(runtime.recognize('cancel','en',200,200,aborted.signal)).rejects.toMatchObject({name:'AbortError'});expect(create).not.toHaveBeenCalled();
        create.mockRejectedValueOnce(new Error('download failed'));await expect(runtime.recognize('fail','en',200,200)).rejects.toThrow('download failed');
        await runtime.dispose();const port={recognize:vi.fn().mockRejectedValueOnce(new Error('ocr failed')).mockResolvedValue(response),destroy:vi.fn()};create.mockResolvedValue(port);
        await expect(runtime.recognize('bad','en',200,200)).rejects.toThrow('ocr failed');expect(await runtime.recognize('good','en',200,200)).toHaveLength(1);
        await runtime.removeModels();expect(port.destroy).toHaveBeenCalledTimes(2);expect(mocks.remove).toHaveBeenCalledOnce();
    });
    it('空闲销毁失败不会成为未处理异常，也不会阻止新任务',async()=>{
        const port={recognize:vi.fn(async()=>response),destroy:vi.fn().mockRejectedValue(new Error('closed'))},runtime=createMangaOcrRuntime(async()=>port);
        await runtime.recognize('image','en',200,200);await vi.advanceTimersByTimeAsync(180000);
        expect(await runtime.recognize('next','en',200,200)).toHaveLength(1);
    });
    it('浏览器适配只加载本地 WASM 和已校验模型，图片在本地解码',async()=>{
        const progress=vi.fn();mocks.assets.mockImplementationOnce(async(_signal,notify)=>{notify(32);return {charactersDictionary:new ArrayBuffer(4)}});
        const port=await createBrowserMangaOcr(undefined,progress);await port.recognize('data:image/png;base64,aQ==',{flatten:true,noCache:true,strategy:'per-box'});await port.destroy();
        expect(progress).toHaveBeenCalledWith('preparing',32);expect(mocks.wasm).toMatchObject({numThreads:1,proxy:false,wasmPaths:{mjs:'chrome-extension://test/fluent-read-ai/ort-wasm-simd-threaded.jspi.mjs',wasm:'chrome-extension://test/fluent-read-ai/ort-wasm-simd-threaded.jspi.wasm'}});
        expect(fetch).toHaveBeenCalledWith('data:image/png;base64,aQ==');expect(mocks.recognize.mock.calls[0][0]).toBe(mocks.canvases[0]);
        expect(mocks.canvases[0].width).toBe(0);expect(mocks.bitmapClose).toHaveBeenCalledOnce();
        expect(mocks.options.mock.calls[0][0]).toMatchObject({session:{executionProviders:['wasm'],graphOptimizationLevel:'all'},recognition:{minimumConfidence:0.65}});
        await createBrowserMangaOcr();
    });
    it('放大气泡分别识别并映射回原图坐标，失败和取消时释放所有画布',async()=>{
        const pixels=opaquePixels();for(let y=40;y<90;y++)for(let x=30;x<80;x++)pixels.fill(255,(y*200+x)*4,(y*200+x)*4+4);
        for(let y=60;y<64;y++)for(let x=50;x<54;x++)pixels.set([0,0,0,255],(y*200+x)*4);
        const original=vi.mocked(document.createElement).getMockImplementation()!;let main=true;
        vi.mocked(document.createElement).mockImplementation(()=>{const canvas=original('canvas');if(main){main=false;mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});}return canvas;});
        mocks.recognize.mockResolvedValueOnce(response).mockResolvedValueOnce({results:[{text:'Clear dialogue',confidence:.99,box:{x:15,y:30,width:90,height:30}}]});
        const port=await createBrowserMangaOcr();const result=await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
        expect(result.results).toEqual(response.results);expect(mocks.contexts[0].fillRect).not.toHaveBeenCalled();expect(mocks.contexts[0].putImageData).not.toHaveBeenCalled();
        expect(result.bubbles?.[0].results[0].box).toEqual({x:35,y:50,width:30,height:10});expect(mocks.contexts.every(context=>context.fillRect.mock.calls.length===0)).toBe(true);expect(mocks.contexts[1].drawImage).toHaveBeenCalledWith(mocks.canvases[0],30,40,50,50,0,0,150,150);
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
        // 相同输入在推理之后取消，不能返回迟到的气泡结果。
        main=true;const abort=new AbortController();mocks.recognize.mockImplementationOnce(async()=>{abort.abort();return response;});
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box',signal:abort.signal})).rejects.toMatchObject({name:'AbortError'});
        expect(mocks.bitmapClose).toHaveBeenCalledTimes(2);
        main=true;mocks.recognize.mockResolvedValueOnce(response).mockRejectedValueOnce(new Error('crop inference failed'));
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toThrow('crop inference failed');
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
    });
    it('不支持 Canvas 和解码期间取消时释放位图，裁剪 Canvas 缺失也释放资源',async()=>{
        const port=await createBrowserMangaOcr();
        vi.mocked(document.createElement).mockReturnValueOnce({width:200,height:200,getContext:()=>null} as any);
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toThrow('浏览器不支持');
        const abort=new AbortController();vi.mocked(createImageBitmap).mockImplementationOnce(async()=>{abort.abort();return {width:200,height:200,close:mocks.bitmapClose} as any;});
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box',signal:abort.signal})).rejects.toMatchObject({name:'AbortError'});
        const pixels=opaquePixels();for(let y=40;y<90;y++)for(let x=30;x<80;x++)pixels.fill(255,(y*200+x)*4,(y*200+x)*4+4);
        for(let y=60;y<64;y++)for(let x=50;x<54;x++)pixels.set([0,0,0,255],(y*200+x)*4);
        vi.mocked(document.createElement).mockReturnValueOnce({width:200,height:200,getContext:()=>({fillRect:vi.fn(),drawImage:vi.fn(),putImageData:vi.fn(),getImageData:()=>({data:pixels})})} as any).mockReturnValueOnce({width:0,height:0,getContext:()=>null} as any);
        await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toThrow('浏览器不支持');expect(mocks.bitmapClose).toHaveBeenCalledTimes(3);
        const stopped=new AbortController();stopped.abort();await expect(port.recognize('image',{flatten:true,noCache:true,strategy:'per-box',signal:stopped.signal})).rejects.toMatchObject({name:'AbortError'});
    });
    it('设置清理先释放背景修补和 OCR 会话，卸载期间销毁失败不会变成未处理异常',async()=>{
        await removeMangaModels();expect(mocks.inpaintDispose).toHaveBeenCalledOnce();expect(mocks.remove).toHaveBeenCalledOnce();
        const dispose=vi.spyOn(mangaOcrRuntime,'dispose').mockRejectedValue(new Error('already closed'));mocks.inpaintDispose.mockRejectedValueOnce(new Error('already closed'));
        disposeMangaModels();await tick();expect(dispose).toHaveBeenCalledOnce();expect(mocks.inpaintDispose).toHaveBeenCalledTimes(2);
    });
    it('初始化异常或初始化期间取消均销毁模型，不返回半初始化会话',async()=>{
        mocks.initialize.mockRejectedValueOnce(new Error('init failed'));await expect(createBrowserMangaOcr()).rejects.toThrow('init failed');expect(mocks.destroy).toHaveBeenCalledOnce();
        const abort=new AbortController();mocks.initialize.mockImplementationOnce(async()=>abort.abort());await expect(createBrowserMangaOcr(abort.signal)).rejects.toMatchObject({name:'AbortError'});expect(mocks.destroy).toHaveBeenCalledTimes(2);
        const cancelled=new AbortController();cancelled.abort();await expect(createBrowserMangaOcr(cancelled.signal)).rejects.toMatchObject({name:'AbortError'});
    });
});

// 公有 SDK 端口执行原 resize→toCanvas→一次 read，不把简单 recognize stub 当作真实预处理证明。
describe('识别颜色适配器的公有 SDK 接入与页生命周期',()=>{
    const recognitionOptions={flatten:true as const,noCache:true as const,strategy:'per-box' as const};
    function colorPort(width=8){
        const pixels=new Uint8ClampedArray(width*48*4).fill(255);pixels[(width+2)*4+1]=0;pixels[(width+2)*4+2]=0;
        const native=vi.fn((..._args:unknown[])=>({data:new Uint8ClampedArray(pixels)})),context={getImageData:native};
        const canvas={width,height:48,getContext:vi.fn((_type:string)=>context)},returned={toCanvas:()=>canvas};
        const resize=vi.fn(()=>returned),processor={resize};mocks.recognitionProcessor.mockImplementation(()=>({resize}));
        return {pixels,native,context,canvas,returned,resize,processor};
    }
    function watchPages(){
        const original=mangaOcrColor.createMangaOcrColorAdapter,adapters:Array<ReturnType<typeof original>>=[];
        vi.spyOn(mangaOcrColor,'createMangaOcrColorAdapter').mockImplementation(()=>{const adapter=original();vi.spyOn(adapter,'beginPage');vi.spyOn(adapter,'endPage');adapters.push(adapter);return adapter;});
        return adapters;
    }
    it('原图ROI读回保持原RGBA且不消费或覆盖仍pending的旧颜色hook',async()=>{
        mocks.sessions=[undefined,{run:vi.fn()}];const sample=colorPort(),adapters=watchPages();let owner:any;
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(()=>{const c=factory('canvas');if(mocks.canvases.length>1)mocks.contexts.at(-1).getImageData.mockReturnValue({data:new Uint8ClampedArray([230,20,20,128])});return c;});
        mocks.recognitionRun.mockImplementation(async function(this:any){
            const output=this.platform.canvas.createProcessor({}).resize({width:8,height:48}).toCanvas(),hook=sample.context.getImageData;
            expect(this.pendingColorReads.size).toBe(1);expect(hook).not.toBe(sample.native);
            expect(Array.from(owner.readMangaSourceRegion({left:0,top:0,width:1,height:1}))).toEqual([230,20,20,128]);
            expect(this.pendingColorReads.size).toBe(1);expect(sample.context.getImageData).toBe(hook);expect(sample.native).not.toHaveBeenCalled();
            expect(output.getContext('2d').getImageData(0,0,8,48).data[(8+2)*4]).toBe(76);
            expect(this.pendingColorReads.size).toBe(0);return [];
        });
        const port=await createBrowserMangaOcr(),recognitor=mocks.recognitors[0];
        mocks.recognize.mockImplementationOnce(async function(this:any){owner=this;return {results:await recognitor.run({},[])};});
        await port.recognize('separate source and color contexts',recognitionOptions);
        expect(sample.native).toHaveBeenCalledOnce();expect(sample.context.getImageData).toBe(sample.native);expect(adapters[0].endPage).toHaveBeenCalledOnce();
        expect(owner.readMangaSourceRegion({left:0,top:0,width:1,height:1})).toBeUndefined();expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);await port.destroy();
    });
    function watchWhitespace(onObserve?:()=>void){
        const original=mangaWhitespace.createMangaRecognitionWhitespace;
        let controller!:ReturnType<typeof original>;
        vi.spyOn(mangaWhitespace,'createMangaRecognitionWhitespace').mockImplementation(()=>{
            controller=original();
            if(onObserve){const observe=controller.observeOutput;controller.observeOutput=(...args)=>{onObserve();return observe(...args);};}
            for(const key of ['beginPage','endPage','beginRun','endRun','observeBorrowedRead','bindInput','observeOutput','applyToSdkResults'] as const)vi.spyOn(controller,key);
            return controller;
        });
        return ()=>controller;
    }
    it.each([false,true,'non-tensor','height-unset'] as const)('整页接入原session且在其原tensor前写BGR，不先增强R；fixedBatch=%s',async fixed=>{
        const native=vi.fn().mockResolvedValue({}),session={run:native,inputMetadata:[fixed==='non-tensor'?{}:{shape:[fixed?1:'N',3,48,'W']}]};mocks.sessions=[undefined,session];
        mocks.initialize.mockImplementationOnce(async()=>{const options=mocks.options.mock.calls[0][0];if(fixed==='height-unset')options.recognition.imageHeight=undefined;else options.recognition.imageHeight=48;});
        const sample=colorPort(),port=await createBrowserMangaOcr(),recognitor=mocks.recognitors[0],crop={x:0,y:0,width:8,height:48};
        let tensor:any;
        mocks.recognitionRun.mockImplementation(async function(this:any){
            const output=this.platform.canvas.createProcessor({}).resize({width:8,height:48}).toCanvas(),image=output.getContext('2d').getImageData(0,0,8,48);
            expect(image.data[(8+2)*4]).toBe(255);
            const data=new Float32Array(3*8*48);for(let c=0;c<3;c++)for(let i=0;i<8*48;i++)data[c*8*48+i]=image.data[i*4]*(1/127.5)-1;
            tensor=new this.platform.ort.Tensor('float32',data,[1,3,48,8]);
            expect(data[8+2]).toBe(-1);expect(data[8*48+8+2]).toBe(-1);expect(data[2*8*48+8+2]).toBe(1);
            await this.session.run({x:tensor});return [];
        });
        mocks.recognize.mockImplementationOnce(async canvas=>({results:await recognitor.run(canvas,[crop],[], 'per-box',fixed===true?{...recognitionOptions,recBatchSize:1}:recognitionOptions)}));
        await port.recognize('RGB',recognitionOptions);expect(native).toHaveBeenCalledOnce();expect(native).toHaveBeenCalledWith({x:tensor});expect(sample.native).toHaveBeenCalledOnce();expect(sample.context.getImageData).toBe(sample.native);await port.destroy();
    });
    it.each(['debug','height','width-nan','height-nan','nonpositive'])('候选识别的%s配置不改旧增强输入或原run参数',async stage=>{
        mocks.sessions=[undefined,{run:vi.fn()}];
        mocks.initialize.mockImplementationOnce(async()=>{const options=mocks.options.mock.calls[0][0];options.recognition.recBatchSize=3;if(stage==='height')options.recognition.imageHeight=32;if(stage==='debug')options.debugging={debug:true};});
        const sample=colorPort(),box={x:0,y:0,width:stage==='width-nan'?NaN:stage==='nonpositive'?0:8,height:stage==='height-nan'?NaN:48};
        mocks.recognitionRun.mockImplementation(async function(this:any){const output=this.platform.canvas.createProcessor({}).resize({width:8,height:48}).toCanvas();expect(output.getContext('2d').getImageData(0,0,8,48).data[(8+2)*4]).toBe(76);return [];});
        const port=await createBrowserMangaOcr(),recognitor=mocks.recognitors[0];mocks.recognize.mockImplementationOnce(async()=>({results:await recognitor.run({},[box],[],'per-box')}));
        await port.recognize('known legacy',recognitionOptions);expect(sample.native).toHaveBeenCalledOnce();expect(mocks.recognitionRun.mock.calls[0][1]).toEqual([box]);await port.destroy();
    });
    it.each(['resize','toCanvas','context','read','mismatch'])('SDK吞%s异常后仍以同一首因拒绝整页，批次未进入native',async stage=>{
        const native=vi.fn(),session={run:native},failure=new Error('first '+stage);mocks.sessions=[undefined,session];const sample=colorPort();let caught:unknown;
        if(stage==='resize')sample.resize.mockImplementation(()=>{throw failure;});
        if(stage==='toCanvas')sample.returned.toCanvas=()=>{throw failure;};
        if(stage==='context')sample.canvas.getContext.mockImplementation(()=>{throw failure;});
        if(stage==='read')sample.native.mockImplementation(()=>{throw failure;});
        mocks.recognitionRun.mockImplementation(async function(this:any){
            try{
                const output=this.platform.canvas.createProcessor({}).resize({width:8,height:48}).toCanvas();output.getContext('2d').getImageData(0,0,8,48);
                const data=new Float32Array(3*8*48).fill(1);data[8*48]=0;
                new this.platform.ort.Tensor('float32',data,[1,3,48,8]);
            }catch(error){caught=error;}
            return [];
        });
        const port=await createBrowserMangaOcr(),recognitor=mocks.recognitors[0];
        mocks.recognize.mockImplementationOnce(async()=>({results:await recognitor.run({},[{x:0,y:0,width:8,height:48}],[],'per-box')}));
        let observed:unknown;try{await port.recognize('failure',recognitionOptions);}catch(error){observed=error;}
        expect(observed).toBe(caught);expect(observed).toBeInstanceOf(Error);if(stage!=='mismatch')expect(observed).toBe(failure);
        expect(native).not.toHaveBeenCalled();expect(recognitor.pendingColorReads.size).toBe(0);expect(sample.context.getImageData).toBe(sample.native);expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);await port.destroy();
    });
    it('复用原 recognition session/字典/调试配置，只读取原 resize 返回的新处理器一次且不写画布或重建模型',async()=>{
        const nativeSessionRun=vi.fn(),session={run:nativeSessionRun,release:vi.fn()},dictionary=['字'],debugging={debug:false};mocks.sessions=[undefined,session];
        mocks.initialize.mockImplementationOnce(async()=>{const options=mocks.options.mock.calls[0][0];options.recognition.charactersDictionary=dictionary;options.debugging=debugging;});
        const sample=colorPort(),before=new Uint8ClampedArray(sample.pixels),seen:number[]=[];
        mocks.recognitionRun.mockImplementation(async function(this:any,...args:unknown[]){
            expect(this).toBe(mocks.recognitors[0]);const processor=this.platform.canvas.createProcessor(args[0]);
            const returned=processor.resize({width:8,height:48});expect(returned).toBe(sample.returned);
            const out=returned.toCanvas().getContext('2d').getImageData(0,0,8,48);seen.push(out.data[(8+2)*4]);return [];
        });
        const port=await createBrowserMangaOcr(),recognitor=mocks.recognitors[0];
        expect(recognitor.session).toBe(session);expect(recognitor.options).toBe(mocks.options.mock.calls[0][0].recognition);expect(recognitor.options.charactersDictionary).toBe(dictionary);expect(recognitor.debugging).toBe(debugging);
        mocks.recognize.mockImplementationOnce(async canvas=>({results:await recognitor.run(canvas,[],dictionary,'per-box',recognitionOptions)}));
        await port.recognize('color',recognitionOptions);
        expect(seen).toEqual([76]);expect(sample.native).toHaveBeenCalledOnce();expect(sample.native).toHaveBeenCalledWith(0,0,8,48);expect(sample.context.getImageData).toBe(sample.native);
        expect(sample.resize).toHaveBeenCalledOnce();expect(sample.resize).toHaveBeenCalledWith({width:8,height:48});expect(sample.pixels).toEqual(before);
        expect(mocks.canvases).toHaveLength(1);expect(mocks.contexts[0].putImageData).not.toHaveBeenCalled();expect(mocks.cpuCreate).not.toHaveBeenCalled();expect(nativeSessionRun).not.toHaveBeenCalled();expect(session.release).not.toHaveBeenCalled();
        // 外层页 finally 已结束预算，直接借用同一端口不能归一旧页面或持有旧取消信号。
        await recognitor.run({},[],dictionary);expect(seen).toEqual([76,255]);await port.destroy();expect(mocks.destroy).toHaveBeenCalledOnce();
    });
    it.each(['unused','throw','native-read'])('无读取/SDK失败/原生read失败均在run收尾恢复原描述符并保留首因：%s',async stage=>{
        mocks.sessions=[undefined,{run:vi.fn()}];const sample=colorPort(),failure=new Error('exact '+stage),descriptor=Object.getOwnPropertyDescriptor(sample.context,'getImageData');
        if(stage==='native-read')sample.native.mockImplementation(()=>{throw failure;});
        mocks.recognitionRun.mockImplementation(async function(this:any){this.platform.canvas.createProcessor({}).resize({width:8,height:48});expect(sample.context.getImageData).not.toBe(sample.native);if(stage==='throw')throw failure;if(stage==='native-read')sample.context.getImageData();return [];});
        const port=await createBrowserMangaOcr(),recognitor=mocks.recognitors[0];mocks.recognize.mockImplementationOnce(async()=>({results:await recognitor.run({},[])}));
        if(stage==='unused')await port.recognize('unused',recognitionOptions);else await expect(port.recognize('failure',recognitionOptions)).rejects.toBe(failure);
        expect(Object.getOwnPropertyDescriptor(sample.context,'getImageData')).toEqual(descriptor);await port.destroy();
    });
    it('原run仍pending时不提前还原；调用方abort先拒绝但等原生操作settle后才结束页面并移除hook',async()=>{
        mocks.sessions=[undefined,{run:vi.fn()}];const sample=colorPort(),started=deferred<void>(),pending=deferred<void>(),controller=new AbortController(),adapters=watchPages();
        mocks.recognitionRun.mockImplementation(async function(this:any){this.platform.canvas.createProcessor({}).resize({width:8,height:48});started.resolve();await pending.promise;return [];});
        const port=await createBrowserMangaOcr(),recognitor=mocks.recognitors[0];mocks.recognize.mockImplementationOnce(async()=>({results:await recognitor.run({},[])}));
        const runtime=createMangaOcrRuntime(async()=>port),result=runtime.recognize('pending','en',200,200,controller.signal);await started.promise;controller.abort();await expect(result).rejects.toMatchObject({name:'AbortError'});
        expect(sample.context.getImageData).not.toBe(sample.native);expect(recognitor.pendingColorReads.size).toBe(1);expect(adapters[0].endPage).not.toHaveBeenCalled();pending.resolve();await runtime.dispose();
        expect(sample.context.getImageData).toBe(sample.native);expect(recognitor.pendingColorReads.size).toBe(0);expect(adapters[0].endPage).toHaveBeenCalledOnce();expect(adapters[0].beginPage).toHaveBeenCalledOnce();expect(adapters[0].beginPage).toHaveBeenCalledWith(controller.signal);
    });
    it('200个独立裁图在首次read前立即退出持有集合，原生推理尚pending时集合已空',async()=>{
        const started=deferred<void>(),pending=deferred<void>(),nativeInference=vi.fn(()=>pending.promise),session={run:nativeInference};mocks.sessions=[undefined,session];
        let recognitor:any,reads=0,resizes=0;
        mocks.recognitionProcessor.mockImplementation(()=>({resize:()=>{
            resizes++;const native=()=>{expect(recognitor.pendingColorReads.size).toBe(0);reads++;return {data:new Uint8ClampedArray(8*48*4).fill(255)};};
            const context={getImageData:native},canvas={width:8,height:48,getContext:()=>context};return {toCanvas:()=>canvas};
        }}));
        mocks.recognitionRun.mockImplementation(async function(this:any){
            for(let index=0;index<200;index++){
                const output=this.platform.canvas.createProcessor({}).resize({width:8,height:48}).toCanvas();
                expect(this.pendingColorReads.size).toBe(1);output.getContext('2d').getImageData(0,0,8,48);expect(this.pendingColorReads.size).toBe(0);
            }
            started.resolve();await this.session.run(recognitionFeeds());return [];
        });
        const port=await createBrowserMangaOcr();recognitor=mocks.recognitors[0];mocks.recognize.mockImplementationOnce(async()=>({results:await recognitor.run({},[])}));
        const result=port.recognize('200 crops',recognitionOptions);await started.promise;
        expect(reads).toBe(200);expect(resizes).toBe(200);expect(nativeInference).toHaveBeenCalledOnce();expect(recognitor.pendingColorReads.size).toBe(0);
        pending.resolve();await result;expect(recognitor.pendingColorReads.size).toBe(0);await port.destroy();
    });
    it('不可装饰上下文不登记空清理函数，原生读回仍只运行一次',async()=>{
        mocks.sessions=[undefined,{run:vi.fn()}];const sample=colorPort();Object.freeze(sample.context);
        mocks.recognitionRun.mockImplementation(async function(this:any){const output=this.platform.canvas.createProcessor({}).resize({width:8,height:48}).toCanvas();expect(this.pendingColorReads.size).toBe(0);output.getContext('2d').getImageData(0,0,8,48);return [];});
        const port=await createBrowserMangaOcr();mocks.recognize.mockImplementationOnce(async()=>({results:await mocks.recognitors[0].run({},[])}));
        await port.recognize('frozen',recognitionOptions);expect(sample.native).toHaveBeenCalledOnce();expect(sample.context.getImageData).toBe(sample.native);await port.destroy();
    });
    it('原处理器无2d上下文时保持原返回对象，不新增回读或吞掉原后续错误',async()=>{
        mocks.sessions=[undefined,{run:vi.fn()}];const sample=colorPort();sample.canvas.getContext.mockReturnValue(null as any);
        mocks.recognitionRun.mockImplementation(async function(this:any){expect(this.platform.canvas.createProcessor({}).resize({width:8,height:48})).toBe(sample.returned);return [];});
        const port=await createBrowserMangaOcr();mocks.recognize.mockImplementationOnce(async()=>({results:await mocks.recognitors[0].run({},[])}));await port.recognize('null',recognitionOptions);expect(sample.native).not.toHaveBeenCalled();await port.destroy();
    });
    it('同一原页的两个瓦片与气泡共享2M颜色预算，超预算仍做原单读且新页重置',async()=>{
        mocks.sessions=[undefined,{run:vi.fn()}];const sample=colorPort(256),seen:number[]=[];
        const pagePixels=new Uint8ClampedArray(2400*200*4);for(let i=3;i<pagePixels.length;i+=4)pagePixels[i]=255;
        for(let y=40;y<90;y++)for(let x=30;x<80;x++)pagePixels.fill(255,(y*2400+x)*4,(y*2400+x)*4+4);
        for(let y=60;y<64;y++)for(let x=50;x<54;x++)pagePixels.set([0,0,0,255],(y*2400+x)*4);
        const factory=vi.mocked(document.createElement).getMockImplementation()!;vi.mocked(document.createElement).mockImplementation(()=>{const c=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:pagePixels});return c;});
        mocks.recognitionRun.mockImplementation(async function(this:any){const output=this.platform.canvas.createProcessor({}).resize({width:256,height:48}).toCanvas();seen.push(output.getContext('2d').getImageData(0,0,256,48).data[(256+2)*4]);return [];});
        let call=0;const adapters=watchPages(),port=await createBrowserMangaOcr(),recognitor=mocks.recognitors[0];mocks.recognize.mockImplementation(async()=>{const count=[81,81,2][call++%3];for(let i=0;i<count;i++)await recognitor.run({},[]);return {results:[]};});
        const source={naturalWidth:2400,naturalHeight:200} as HTMLImageElement;
        for(let i=0;i<2;i++)await port.recognize('tiles+bubble',{...recognitionOptions,decodedImage:source});
        expect(call).toBe(6);expect(seen).toEqual([...Array(162).fill(76),255,255,...Array(162).fill(76),255,255]);
        expect(adapters[0].beginPage).toHaveBeenCalledTimes(2);expect(adapters[0].endPage).toHaveBeenCalledTimes(2);expect(sample.native).toHaveBeenCalledTimes(328);expect(sample.context.getImageData).toBe(sample.native);await port.destroy();
    });
    it.each(['pre-aborted','fetch','bitmap','canvas'])('原页进入前/获取或解码失败也结束颜色页、清除取消信号且不遗留资源：%s',async stage=>{
        const native=vi.fn().mockResolvedValue({}),session={run:native},adapters=watchPages();mocks.sessions=[undefined,session];
        const controller=new AbortController(),failure=new Error('setup '+stage),port=await createBrowserMangaOcr();
        if(stage==='pre-aborted')controller.abort();
        if(stage==='fetch')vi.mocked(fetch).mockRejectedValueOnce(failure);
        if(stage==='bitmap')vi.mocked(createImageBitmap).mockRejectedValueOnce(failure);
        if(stage==='canvas')vi.mocked(document.createElement).mockImplementationOnce(()=>{throw failure;});
        if(stage==='pre-aborted')await expect(port.recognize('setup',{...recognitionOptions,signal:controller.signal})).rejects.toMatchObject({name:'AbortError'});
        else await expect(port.recognize('setup',{...recognitionOptions,signal:controller.signal})).rejects.toBe(failure);
        expect(adapters[0].endPage).toHaveBeenCalledOnce();expect(adapters[0].beginPage).toHaveBeenCalledTimes(stage==='pre-aborted'?0:1);expect(mocks.bitmapClose).toHaveBeenCalledTimes(stage==='canvas'?1:0);
        // 页取消信号不得污染原会话下一次调用；不创建第二个模型或释放共享session。
        controller.abort();await expect(session.run(recognitionFeeds())).resolves.toEqual({});expect(native).toHaveBeenCalledOnce();await port.destroy();
    });
    it('初始化中止也结束颜色控制器，初始化首因不被destroy失败覆盖',async()=>{
        const adapters=watchPages(),failure=new Error('initialize exact');mocks.initialize.mockRejectedValueOnce(failure);mocks.destroy.mockRejectedValueOnce(new Error('cleanup failed'));
        await expect(createBrowserMangaOcr()).rejects.toBe(failure);expect(adapters[0].beginPage).not.toHaveBeenCalled();expect(adapters[0].endPage).toHaveBeenCalledOnce();
    });
    it.each(['override','default','no-cap','array-buffer','too-large','zero','no-height','nonfinite','nonfinite-width','no-dictionary','recovery-off-call','recovery-off-service','recovery-default-unknown'] as const)('空格恢复只观察可证明ratio=1的原Canvas，字典及恢复选项沿用SDK实参：%s',async stage=>{
        const get=watchWhitespace(),session={run:vi.fn()},dictionary=['','model'],override=['','override'];mocks.sessions=[undefined,session];
        mocks.initialize.mockImplementationOnce(async()=>{const options=mocks.options.mock.calls[0][0].recognition;options.charactersDictionary=dictionary;if(stage==='no-cap')delete options.maxCropSourceSideLength;if(stage==='no-dictionary')delete options.charactersDictionary;if(stage==='recovery-off-service')options.spaceRecovery=false;if(stage==='recovery-default-unknown')delete options.spaceRecovery;});
        const port=await createBrowserMangaOcr(),controller=get(),recognitor=mocks.recognitors[0],boxes=[{x:0,y:0,width:8,height:48}];
        const input=stage==='array-buffer'?new ArrayBuffer(1):stage==='too-large'?{width:8193,height:10}:stage==='zero'?{width:0,height:10}:stage==='no-height'?{width:100}:stage==='nonfinite'?{width:100,height:Infinity}:stage==='nonfinite-width'?{width:NaN,height:48}:{width:100,height:48};
        const raw=[{text:'AB',confidence:.99,box:boxes[0]}],corrected=[{...raw[0],text:'A B'}];mocks.recognitionRun.mockResolvedValue(raw);
        vi.mocked(controller.applyToSdkResults).mockReturnValueOnce(corrected);
        mocks.recognize.mockImplementationOnce(async()=>({results:await recognitor.run(input,boxes,stage==='override'?override:undefined,'per-box',stage==='recovery-off-call'?{spaceRecovery:false}:undefined)}));
        const result=await port.recognize('scope',recognitionOptions);
        expect(result.results).toEqual(corrected);expect(raw[0].text).toBe('AB');
        expect(controller.beginRun).toHaveBeenCalledWith({boxes,batchSize:16,dictionary:stage==='override'?override:stage==='no-dictionary'?[]:dictionary,
            supportedPerBox:!['recovery-off-call','recovery-off-service','recovery-default-unknown'].includes(stage),
            sourceRatioOne:!['array-buffer','too-large','zero','no-height','nonfinite','nonfinite-width'].includes(stage)});
        expect(controller.beginPage).toHaveBeenCalledOnce();expect(controller.endRun).toHaveBeenCalledOnce();expect(controller.endPage).toHaveBeenCalledOnce();await port.destroy();
    });
    it.each(['first-output','no-output','undefined-output'] as const)('Tensor只在成功构造后绑定，原推理输出%s原样交回SDK且不夺取dispose所有权',async stage=>{
        let pacing=false;
        const get=watchWhitespace(()=>expect(pacing).toBe(true)),first={dims:[1,3,2],data:new Float32Array(6)},second={dims:[1,3,2],data:new Float32Array(6)},output=stage==='first-output'?{first,second}:stage==='undefined-output'?undefined:{},native=vi.fn().mockResolvedValue(output),session={run:native};mocks.sessions=[undefined,session];
        const sample=colorPort(),port=await createBrowserMangaOcr(),controller=get(),recognitor=mocks.recognitors[0],box={x:0,y:0,width:8,height:48};let tensor:any;
        mocks.pace.mockImplementationOnce(async operation=>{pacing=true;try{return await operation();}finally{pacing=false;}});
        mocks.recognitionRun.mockImplementation(async function(this:any){
            const resized=this.platform.canvas.createProcessor({}).resize({width:8,height:48}).toCanvas(),image=resized.getContext('2d').getImageData(0,0,8,48);
            const data=new Float32Array(3*8*48);for(let c=0;c<3;c++)for(let i=0;i<8*48;i++)data[c*8*48+i]=image.data[i*4]*(1/127.5)-1;
            tensor=new this.platform.ort.Tensor('float32',data,[1,3,48,8]);expect(controller.bindInput).toHaveBeenCalledWith(tensor,{readIndices:[0],resizedWidths:[8],paddedWidth:8,height:48});
            expect(await this.session.run({x:tensor})).toBe(output);return [];
        });
        mocks.recognize.mockImplementationOnce(async canvas=>({results:await recognitor.run(canvas,[box],[],'per-box')}));
        await port.recognize('observe',recognitionOptions);expect(sample.native).toHaveBeenCalledOnce();expect(native).toHaveBeenCalledOnce();expect(tensor.dispose).not.toHaveBeenCalled();
        if(stage==='first-output'){expect(controller.observeOutput).toHaveBeenCalledOnce();expect(controller.observeOutput).toHaveBeenCalledWith(tensor,first);}else expect(controller.observeOutput).not.toHaveBeenCalled();
        expect(controller.endRun).toHaveBeenCalledOnce();expect(controller.endPage).toHaveBeenCalledOnce();await port.destroy();
    });
    it.each(['borrowed-read','tensor-constructor','bind-input','output','sdk-run'] as const)('新增观察点%s真正失败时保留同一首因，SDK吞错仍拒绝整页并释放自己持有的引用',async stage=>{
        const get=watchWhitespace(),failure=new Error('primary '+stage),native=vi.fn().mockResolvedValue({out:{dims:[1,3,2],data:new Float32Array(6)}}),session={run:native};mocks.sessions=[undefined,session];
        const sample=colorPort(),port=await createBrowserMangaOcr(),controller=get(),recognitor=mocks.recognitors[0],box={x:0,y:0,width:8,height:48};let tensor:any,caught:unknown;
        if(stage==='borrowed-read')vi.mocked(controller.observeBorrowedRead).mockImplementationOnce(()=>{throw failure;});
        if(stage==='bind-input')vi.mocked(controller.bindInput).mockImplementationOnce(()=>{throw failure;});
        if(stage==='output')vi.mocked(controller.observeOutput).mockImplementationOnce(()=>{throw failure;});
        mocks.tensorConstruct.mockImplementation(value=>{tensor=value;if(stage==='tensor-constructor')throw failure;if(stage==='bind-input')value.dispose.mockImplementation(()=>{throw new Error('cleanup secondary');});});
        mocks.recognitionRun.mockImplementation(async function(this:any){
            if(stage==='sdk-run')throw failure;
            try{
                const resized=this.platform.canvas.createProcessor({}).resize({width:8,height:48}).toCanvas(),image=resized.getContext('2d').getImageData(0,0,8,48);
                const data=new Float32Array(3*8*48);for(let c=0;c<3;c++)for(let i=0;i<8*48;i++)data[c*8*48+i]=image.data[i*4]*(1/127.5)-1;
                const created=new this.platform.ort.Tensor('float32',data,[1,3,48,8]);await this.session.run({x:created});
            }catch(error){caught=error;}
            return [];
        });
        mocks.recognize.mockImplementationOnce(async canvas=>({results:await recognitor.run(canvas,[box],[],'per-box')}));
        await expect(port.recognize('failed observer',recognitionOptions)).rejects.toBe(failure);
        if(stage!=='sdk-run')expect(caught).toBe(failure);
        if(stage==='bind-input')expect(tensor.dispose).toHaveBeenCalledOnce();else if(tensor)expect(tensor.dispose).not.toHaveBeenCalled();
        expect(sample.context.getImageData).toBe(sample.native);expect(controller.endRun).toHaveBeenCalledOnce();expect(controller.endPage).toHaveBeenCalledOnce();
        expect(mocks.canvases.every(canvas=>canvas.width===0&&canvas.height===0)).toBe(true);await port.destroy();
    });
});

it.each(['manga','image'] as const)('原始高置信数字证据在 %s 不被误标为不确定',async profile=>{
    const number={text:'08:45',confidence:.99,box:{x:30,y:20,width:80,height:20}};
    mocks.recognize.mockResolvedValueOnce({results:[number]});
    const port=await createBrowserMangaOcr();
    const page=await port.recognize('image',{flatten:true,noCache:true,strategy:'per-box'});
    expect(page.results).toEqual([number]);expect(page.numericEvidence).toEqual([number]);
    const {collectMangaRegions}=await import('@/src/features/image-translation/ocr/mangaBubbles');
    const lines=collectMangaRegions(page,'en',200,200,profile);
    expect(lines).toHaveLength(1);expect(lines[0]).toMatchObject({text:'08:45'});expect(lines[0].numericUncertain).toBeUndefined();
    await port.destroy();
});

describe('普通图片跳过气泡复识、水平拆分与 Worker 性能优化',()=>{
    it('profile=image 跳过气泡检测、放大复识、大曲边归属与日文注音救援，单次识别完成',async()=>{
        const pixels=opaquePixels();
        // 含白底卡片（模拟 UI 输入框）及深色笔画，以及可触发注音救援的竖排日文旁墨迹
        for(let y=40;y<90;y++)for(let x=30;x<80;x++)pixels.fill(255,(y*200+x)*4,(y*200+x)*4+4);
        for(let y=55;y<65;y++)for(let x=45;x<55;x++)pixels.set([0,0,0,255],(y*200+x)*4);
        for(let y=45;y<61;y++)for(let x=135;x<143;x++)pixels.set([20,20,20,255],(y*200+x)*4);
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementationOnce(()=>{
            const canvas=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});return canvas;
        });
        const verticalJa={text:'風の音',confidence:.99,box:{x:110,y:40,width:20,height:100}};
        mocks.recognize.mockResolvedValueOnce({results:[verticalJa]});
        const port=await createBrowserMangaOcr();
        const page=await port.recognize('ui-screenshot',{flatten:true,noCache:true,strategy:'per-box',profile:'image'});
        expect(mocks.recognize).toHaveBeenCalledOnce();
        expect(page.bubbles).toEqual([]);
        expect(page.layoutBubbles).toBeUndefined();
        expect(page.results).toEqual([verticalJa]);
        await port.destroy();
    });

    it('manga 气泡跳过空白白框与高置信大字框，保留低置信或小字及含墨迹气泡',()=>{
        const pixels=opaquePixels();
        const bbox={x0:30,y0:40,x1:80,y1:90};
        for(let y=40;y<90;y++)for(let x=30;x<80;x++)pixels.fill(255,(y*200+x)*4,(y*200+x)*4+4);
        // 空白白框（无行且内部无深色墨迹，含透明像素也不计墨迹）-> 跳过
        pixels[(50*200+50)*4+3]=0;
        expect(shouldSkipMangaBubbleReOcr(bbox,[],pixels,200,200)).toBe(true);
        // 无效/零尺寸框忽略
        expect(shouldSkipMangaBubbleReOcr(bbox,[{text:'x',confidence:.5,box:{x:40,y:50,width:0,height:10}}],pixels,200,200)).toBe(true);
        // 内部存在 >= 6 深色笔画像素 -> 不跳过
        for(let y=55;y<58;y++)for(let x=45;x<48;x++)pixels.set([0,0,0,255],(y*200+x)*4);
        expect(shouldSkipMangaBubbleReOcr(bbox,[],pixels,200,200)).toBe(false);
        // 全部框内行已满足 confidence >= 0.95 && minSide >= 24 且无遗留未覆盖深色墨迹 -> 跳过
        expect(shouldSkipMangaBubbleReOcr(bbox,[{text:'BIG',confidence:.96,box:{x:35,y:50,width:40,height:24}}],pixels,200,200)).toBe(true);
        // 气泡内存在高置信大字行，但在其下方仍残留未识别的第二行深色墨迹 (>=12px) -> 不跳过，触发 3× 局部复识找回漏行
        const missedSecondLine=pixels.slice();
        for(let y=79;y<83;y++)for(let x=40;x<45;x++)missedSecondLine.set([0,0,0,255],(y*200+x)*4);
        expect(shouldSkipMangaBubbleReOcr(bbox,[{text:'BIG',confidence:.96,box:{x:35,y:50,width:40,height:24}}],missedSecondLine,200,200)).toBe(false);
        // 存在小字 (<24) 或低置信 (<0.95) -> 不跳过
        expect(shouldSkipMangaBubbleReOcr(bbox,[{text:'small',confidence:.99,box:{x:35,y:50,width:40,height:18}}],pixels,200,200)).toBe(false);
        expect(shouldSkipMangaBubbleReOcr(bbox,[{text:'weak',confidence:.94,box:{x:35,y:50,width:40,height:28}}],pixels,200,200)).toBe(false);
    });

    it('padMangaOcrDetectionBox 为小字号 UI 标签提供保底垂直留白，并将同行邻框水平留白夹紧在中点内',()=>{
        // 10-14px 标签：vertical >= max(2, round(thickness * 0.15)) = 2
        expect(padMangaOcrDetectionBox({x0:20,y0:20,x1:60,y1:32},200,200,{vertical:.1,horizontal:.2})).toEqual({x0:18,y0:18,x1:62,y1:34});
        // 同行左右邻框分别夹紧至中点，不同行框不互相影响
        const left={x0:10,y0:20,x1:40,y1:36};
        const mid={x0:42,y0:20,x1:80,y1:36};
        const right={x0:82,y0:20,x1:120,y1:36};
        const otherRow={x0:41,y0:60,x1:81,y1:76};
        const paddedMid=padMangaOcrDetectionBox(mid,200,200,{vertical:.1,horizontal:.5},1,[left,mid,right,otherRow,{x0:50,y0:20,x1:70,y1:36}]);
        expect(paddedMid).toEqual({x0:41,y0:18,x1:81,y1:38});
        const paddedLeft=padMangaOcrDetectionBox(left,200,200,{vertical:.1,horizontal:.5},1,[left,mid,right,otherRow]);
        expect(paddedLeft.x1).toBe(41);
        const paddedRight=padMangaOcrDetectionBox(right,200,200,{vertical:.1,horizontal:.5},1,[left,mid,right,otherRow]);
        expect(paddedRight.x0).toBe(81);
        // 仅垂直留白 (horizontal=0) 时不触发邻框水平夹紧
        expect(padMangaOcrDetectionBox(mid,200,200,{vertical:.1},1,[left,mid,right])).toEqual({x0:42,y0:18,x1:80,y1:38});
        // 拆分硬边界阻止水平留白越过 UI 边框或回扩吞回已裁前导箭头
        expect(padMangaOcrDetectionBox({x0:10,y0:20,x1:38,y1:36},200,200,{vertical:.1,horizontal:.4},1,undefined,{right:40})).toEqual({x0:4,y0:18,x1:40,y1:38});
        expect(padMangaOcrDetectionBox({x0:56,y0:20,x1:100,y1:36},200,200,{vertical:.1,horizontal:.4},1,undefined,{left:52})).toEqual({x0:52,y0:18,x1:106,y1:38});
    });

    it('to | v End 拆分后留白严格受硬边界约束：to 不跨过竖向边框且 End 不回吞下拉箭头',async()=>{
        const pixels=opaquePixels().fill(230);
        for(let i=3;i<pixels.length;i+=4)pixels[i]=255;
        for(let y=12;y<44;y++)for(let x=41;x<150;x++)pixels.set([255,255,255,255],(y*200+x)*4);
        for(let y=12;y<44;y++)pixels.set([120,120,120,255],(y*200+40)*4);
        for(let y=24;y<34;y++)for(let x=14;x<38;x++)pixels.set([20,20,20,255],(y*200+x)*4);
        // 居中下拉箭头 v 位于 x=45..51，高 6px；正文 End 位于 x=56..95，高 12px
        for(let y=25;y<31;y++)for(let x=45;x<51;x++)pixels.set([90,90,90,255],(y*200+x)*4);
        for(let y=22;y<34;y++)for(let x=56;x<66;x++)pixels.set([20,20,20,255],(y*200+x)*4);
        for(let y=22;y<34;y++)for(let x=68;x<78;x++)pixels.set([20,20,20,255],(y*200+x)*4);
        const probabilities=new Float32Array(224*224);
        for(let y=20;y<36;y++){
            for(let x=10;x<38;x++)probabilities[y*224+x]=.9;
            for(let x=38;x<45;x++)probabilities[y*224+x]=.25;
            for(let x=45;x<51;x++)probabilities[y*224+x]=.55;
            for(let x=51;x<56;x++)probabilities[y*224+x]=.2;
            for(let x=56;x<100;x++)probabilities[y*224+x]=.9;
        }
        mocks.sessions=[{run:vi.fn(async()=>({probability:{dims:[1,1,224,224],data:probabilities}})),outputNames:['probability']}];
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementationOnce(()=>{
            const canvas=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});return canvas;
        });
        mocks.createProcessor.mockImplementation(()=>({findRegions:vi.fn(()=>[{bbox:{x0:10,y0:20,x1:100,y1:36},area:1440}])}));
        let detected:any[]=[];
        mocks.detectionRun.mockImplementation(async function(this:any){
            await this.session.run({x:{type:'float32',dims:[1,3,224,224]}});
            // 大水平留白 (0.5 -> 8px) 仍必须被边框 40 与箭头右缘 52 夹紧
            detected=this.platform.canvas.createProcessor({width:224,height:224}).findRegions({padding:{vertical:.1,horizontal:.5},scale:1});
            return detected.map(({bbox:b}:any)=>({x:b.x0,y:b.y0,width:b.x1-b.x0,height:b.y1-b.y0}));
        });
        mocks.recognize.mockImplementationOnce(async function(this:any,canvas:unknown){
            const boxes=await this.detector.run(canvas);
            return {results:boxes.map((box:any,i:number)=>({text:i===0?'to':'End',confidence:.99,box}))};
        });
        const port=await createBrowserMangaOcr();
        const page=await port.recognize('ui-chevron-seam',{flatten:true,noCache:true,strategy:'per-box',profile:'image'});
        expect(page.results.map(r=>r.text)).toEqual(['to','End']);
        expect(page.results[0].box.x+page.results[0].box.width).toBe(40);
        expect(page.results[1].box.x).toBe(52);
        await port.destroy();
    });

    it('1600×900 截屏单瓦片保持 maxSideLength=1920 与 resizeRatio=1，完整保留检测核心补救与不透明证据',async()=>{
        const w=1600,h=900,mw=1600,mh=928;
        const pixels=new Uint8ClampedArray(w*h*4).fill(255);
        for(let y=70;y<82;y++)for(let x=40;x<136;x++)if((x-40)%8<4)pixels.set([30,30,30,255],(y*w+x)*4);
        const probabilities=new Float32Array(mw*mh);
        for(let y=20;y<180;y++)for(let x=20;x<180;x++)probabilities[y*mw+x]=.1;
        for(let y=70;y<82;y++)for(let x=40;x<136;x++)probabilities[y*mw+x]=.9;
        mocks.sessions=[{run:vi.fn(async()=>({probability:{dims:[1,1,mh,mw],data:probabilities}})),outputNames:['probability']}];
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementationOnce(()=>{
            const c=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});return c;
        });
        mocks.createProcessor.mockImplementation(()=>({findRegions:vi.fn(()=>[{bbox:{x0:20,y0:20,x1:180,y1:180},area:25600}])}));
        mocks.detectionRun.mockImplementation(async function(this:any,canvas:any){
            await this.session.run({x:{type:'float32',dims:[1,3,mh,mw]}});
            return this.platform.canvas.createProcessor({width:mw,height:mh}).findRegions({padding:{vertical:.1,horizontal:.2},scale:1})
                .map(({bbox:b}:any)=>({x:b.x0,y:b.y0,width:Math.min(b.x1,canvas.width)-b.x0,height:Math.min(b.y1,canvas.height)-b.y0}));
        });
        mocks.recognize.mockImplementationOnce(async function(this:any,canvas:any){
            const boxes=await this.detector.run(canvas);
            return {results:boxes.map((box:any)=>({text:'O HE C N T',confidence:.69,box}))};
        });
        mocks.retryRecognition.mockImplementation(async(_canvas,boxes)=>[{text:'CHECK THE SOUTH GATE',confidence:.997,box:boxes[0]}]);
        const source={naturalWidth:w,naturalHeight:h} as HTMLImageElement;
        const port=await createBrowserMangaOcr();
        expect(mocks.options.mock.calls.at(-1)![0].detection.maxSideLength).toBe(1920);
        const page=await port.recognize('1600p',{flatten:true,noCache:true,strategy:'per-box',profile:'image',decodedImage:source});
        expect(mocks.recognize).toHaveBeenCalledOnce();
        expect(page.results).toEqual([{text:'CHECK THE SOUTH GATE',confidence:.997,box:{x:36,y:66,width:104,height:20}}]);
        await port.destroy();
    });

    it('manga 模式端到端跳过空白白框气泡，透明多瓦片回退非直读 deskew 路径，检测平面尺寸不符时不拆分',async()=>{
        // 空白白框（无深色墨迹）在 manga 模式下被跳过
        const blankBubble=opaquePixels();
        for(let y=40;y<90;y++)for(let x=30;x<80;x++)blankBubble.fill(255,(y*200+x)*4,(y*200+x)*4+4);
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementationOnce(()=>{
            const c=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:blankBubble});return c;
        });
        mocks.recognize.mockResolvedValueOnce(response);
        const port=await createBrowserMangaOcr();
        const blankPage=await port.recognize('blank-bubble',{flatten:true,noCache:true,strategy:'per-box',profile:'manga'});
        expect(mocks.recognize).toHaveBeenCalledOnce();
        expect(blankPage.bubbles).toEqual([]);

        // 整页已高置信完整覆盖的大字气泡跳过 3× 复识但仍保留气泡边界，以维持气泡语境与合段
        vi.mocked(document.createElement).mockImplementationOnce(()=>{
            const c=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:blankBubble});return c;
        });
        mocks.recognize.mockResolvedValueOnce({results:[{text:'NO!',confidence:.97,box:{x:35,y:50,width:40,height:24}}]});
        const coveredPage=await port.recognize('covered-bubble',{flatten:true,noCache:true,strategy:'per-box',profile:'manga'});
        expect(mocks.recognize).toHaveBeenCalledTimes(2);
        expect(coveredPage.bubbles).toEqual([{bbox:{x0:30,y0:40,x1:80,y1:90},results:[]}]);

        // 透明多瓦片路径 (tiles.length > 1 && alphaBackground !== undefined)
        const transparentTile=opaquePixels();transparentTile[3]=0;
        vi.mocked(document.createElement).mockImplementationOnce(()=>{
            const c=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:transparentTile});return c;
        });
        mocks.recognize.mockResolvedValueOnce(response).mockResolvedValueOnce(response);
        const wideSource={naturalWidth:2400,naturalHeight:200} as HTMLImageElement;
        await port.recognize('transparent-tiles',{flatten:true,noCache:true,strategy:'per-box',profile:'image',decodedImage:wideSource});
        expect(mocks.recognize).toHaveBeenCalledTimes(4);

        // 不透明整图直读估角但旋转预算超限时，不分配任何临时画布直接跳过
        const slanted={text:'straight',confidence:.95,box:{x:10,y:10,width:160,height:40}};
        const beforeCanvases=mocks.canvases.length;
        mocks.recognize.mockResolvedValueOnce({results:[slanted]});
        mocks.planDeskew.mockReturnValueOnce({radians:.1,width:2000,height:2000});
        await port.recognize('opaque-over-budget',{flatten:true,noCache:true,strategy:'per-box',profile:'image'});
        expect(mocks.canvases.length-beforeCanvases).toBe(1);
        await port.destroy();

        // 检测输出平面尺寸与 processor 画布不一致时不进入水平拆分
        const probs=new Float32Array(224*224);
        mocks.sessions=[{run:vi.fn(async()=>({probability:{dims:[1,1,224,224],data:probs}})),outputNames:['probability']}];
        mocks.createProcessor.mockImplementation(()=>({findRegions:vi.fn(()=>[{bbox:{x0:10,y0:20,x1:110,y1:36},area:1600}])}));
        let mismatchBoxes:any[]=[];
        mocks.detectionRun.mockImplementation(async function(this:any){
            await this.session.run({x:{type:'float32',dims:[1,3,224,224]}});
            mismatchBoxes=this.platform.canvas.createProcessor({width:192,height:224}).findRegions({padding:{vertical:.1,horizontal:.2},scale:1});
            return mismatchBoxes.map(({bbox:b}:any)=>({x:b.x0,y:b.y0,width:b.x1-b.x0,height:b.y1-b.y0}));
        });
        mocks.recognize.mockImplementationOnce(async function(this:any,canvas:unknown){await this.detector.run(canvas);return response;});
        const port2=await createBrowserMangaOcr();
        await port2.recognize('mismatch-plane',{flatten:true,noCache:true,strategy:'per-box',profile:'image'});
        expect(mismatchBoxes).toHaveLength(1);
        await port2.destroy();
    });

    it('MangaDetection 后处理对跨 UI 边框合并的水平框执行拆分并按邻框中点夹紧留白',async()=>{
        const pixels=opaquePixels().fill(230);
        for(let i=3;i<pixels.length;i+=4)pixels[i]=255;
        for(let y=12;y<44;y++)for(let x=51;x<150;x++)pixels.set([255,255,255,255],(y*200+x)*4);
        for(let y=12;y<44;y++)pixels.set([120,120,120,255],(y*200+50)*4);
        const probabilities=new Float32Array(224*224);
        for(let y=20;y<36;y++){
            for(let x=10;x<42;x++)probabilities[y*224+x]=.9;
            for(let x=42;x<56;x++)probabilities[y*224+x]=.25;
            for(let x=56;x<110;x++)probabilities[y*224+x]=.9;
        }
        const run=vi.fn(async()=>({probability:{dims:[1,1,224,224],data:probabilities}}));
        mocks.sessions=[{run,outputNames:['probability']}];
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementationOnce(()=>{
            const canvas=factory('canvas');mocks.contexts.at(-1).getImageData.mockReturnValue({data:pixels});return canvas;
        });
        mocks.createProcessor.mockImplementation(()=>({findRegions:vi.fn(()=>[{bbox:{x0:10,y0:20,x1:110,y1:36},area:1600}])}));
        let detected:any[]=[];
        mocks.detectionRun.mockImplementation(async function(this:any){
            await this.session.run({x:{type:'float32',dims:[1,3,224,224]}});
            detected=this.platform.canvas.createProcessor({width:224,height:224}).findRegions({padding:{vertical:.1,horizontal:.2},scale:1});
            return detected.map(({bbox:b}:any)=>({x:b.x0,y:b.y0,width:b.x1-b.x0,height:b.y1-b.y0}));
        });
        mocks.recognize.mockImplementation(async function(this:any,canvas:unknown){
            const boxes=await this.detector.run(canvas);
            return {results:boxes.map((box:any,i:number)=>({text:i===0?'to':'End',confidence:.99,box}))};
        });
        const port=await createBrowserMangaOcr();
        const page=await port.recognize('ui-border',{flatten:true,noCache:true,strategy:'per-box',profile:'image'});
        expect(detected).toHaveLength(2);
        expect(page.results.map(r=>r.text)).toEqual(['to','End']);
        expect(page.results[0].box.x+page.results[0].box.width).toBeLessThanOrEqual(page.results[1].box.x);
        await port.destroy();
    });

    it('Worker 中禁用 mainThreadYieldMs，普通图片与 WebGPU 跳过人工 pacer 休眠且 CPU 回退后恢复节流',async()=>{
        vi.stubGlobal('document',undefined);
        vi.stubGlobal('OffscreenCanvas',class {
            width=0;height=0;
            getContext(){return {fillRect:vi.fn(),drawImage:vi.fn(),putImageData:vi.fn(),getImageData:()=>({data:opaquePixels()})};}
        });
        const detection={run:vi.fn(async()=>response),release:vi.fn(async()=>{})};
        mocks.sessions=[detection,undefined];
        mocks.recognize.mockImplementation(async()=>detection.run());
        const cpuPort=await createBrowserMangaOcr();
        expect(mocks.options.mock.calls.at(-1)![0].recognition.mainThreadYieldMs).toBe(0);
        // profile=image 跳过 paceLocalInference
        await cpuPort.recognize('fast-ui',{flatten:true,noCache:true,strategy:'per-box',profile:'image'});
        expect(mocks.pace).not.toHaveBeenCalled();
        // profile=manga 在 CPU 上保留 paceLocalInference
        await cpuPort.recognize('bg-manga',{flatten:true,noCache:true,strategy:'per-box',profile:'manga'});
        expect(mocks.pace).toHaveBeenCalledOnce();
        await cpuPort.destroy();

        // WebGPU 跳过 paceLocalInference；触发 CPU 回退后后续漫画推理重新启用 paceLocalInference
        mocks.pace.mockClear();
        mocks.gpu.mockResolvedValue({available:true,info:'hardware'});
        const gpuSession={run:vi.fn().mockResolvedValueOnce(response).mockRejectedValueOnce(new Error('GPU lost')),release:vi.fn(async()=>{})};
        const cpuSession={run:vi.fn(async()=>response),release:vi.fn(async()=>{})};
        mocks.sessions=[gpuSession,undefined];
        mocks.cpuCreate.mockResolvedValue(cpuSession);
        mocks.recognize.mockImplementation(async()=>gpuSession.run());
        const gpuPort=await createBrowserMangaOcr();
        await gpuPort.recognize('gpu-manga',{flatten:true,noCache:true,strategy:'per-box',profile:'manga'});
        expect(mocks.pace).not.toHaveBeenCalled();
        // 这次触发 GPU 失败并切回 CPU
        await gpuPort.recognize('fallback-manga',{flatten:true,noCache:true,strategy:'per-box',profile:'manga'});
        // 后续在已回退 CPU 上执行 manga 推理启用 paceLocalInference
        await gpuPort.recognize('post-fallback-manga',{flatten:true,noCache:true,strategy:'per-box',profile:'manga'});
        expect(mocks.pace).toHaveBeenCalledOnce();
        await gpuPort.destroy();
    });

    it('斜行估角在不透明整图上直读 RGBA 零画布预检，透明图回退到裁切画布路径并清理资源',async()=>{
        const slanted={text:'straight line',confidence:.95,box:{x:10,y:10,width:160,height:40}};
        mocks.recognize.mockResolvedValueOnce({results:[slanted]});
        mocks.planDeskew.mockReturnValueOnce(undefined);
        const port=await createBrowserMangaOcr();
        await port.recognize('opaque-straight',{flatten:true,noCache:true,strategy:'per-box'});
        // 直读整图 RGBA 估角，无倾斜时不创建任何临时画布
        expect(mocks.canvases).toHaveLength(1);
        expect(mocks.planDeskew).toHaveBeenCalledWith(expect.any(Uint8ClampedArray),200,10,10,160,40);

        // 透明图走画布回退路径（含无倾斜、超旋转预算、成功旋转和缺 2D 上下文）
        const makeTransparent=()=>{const d=opaquePixels();d[3]=0;return d;};
        const factory=vi.mocked(document.createElement).getMockImplementation()!;
        const setupTransparent=(nullCropCtx=false)=>{
            let first=true;
            vi.mocked(document.createElement).mockImplementation(()=>{
                const c=factory('canvas') as HTMLCanvasElement;
                if(first){first=false;mocks.contexts.at(-1).getImageData.mockReturnValue({data:makeTransparent()});}
                else if(nullCropCtx)vi.mocked(c.getContext).mockReturnValue(null);
                return c;
            });
        };
        setupTransparent();
        mocks.recognize.mockResolvedValueOnce({results:[slanted]});
        mocks.planDeskew.mockReturnValueOnce(undefined);
        await port.recognize('transparent-no-angle',{flatten:true,noCache:true,strategy:'per-box'});
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);

        setupTransparent();
        mocks.recognize.mockResolvedValueOnce({results:[slanted]});
        mocks.planDeskew.mockReturnValueOnce({radians:.1,width:2000,height:2000});
        await port.recognize('transparent-over-budget',{flatten:true,noCache:true,strategy:'per-box'});
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);

        setupTransparent();
        mocks.recognize.mockResolvedValueOnce({results:[slanted]});
        mocks.planDeskew.mockReturnValueOnce({radians:.1,width:170,height:70});
        mocks.trimDeskew.mockReturnValueOnce({x:5,y:10,width:150,height:20});
        mocks.retryRecognition.mockResolvedValueOnce([{text:'fixed',confidence:.995,box:{x:0,y:0,width:150,height:20}}]);
        const fixed=await port.recognize('transparent-deskew',{flatten:true,noCache:true,strategy:'per-box'});
        expect(fixed.results[0].text).toBe('fixed');

        setupTransparent(true);
        mocks.recognize.mockResolvedValueOnce({results:[slanted]});
        await expect(port.recognize('transparent-no-ctx',{flatten:true,noCache:true,strategy:'per-box'})).rejects.toThrow('浏览器不支持');
        expect(mocks.canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
        await port.destroy();
    });
});

it('beginMangaPage 清除上页残留的会话失败锁存，且 GPU 回退创建 CPU 中止时透传 onBroken', async () => {
    mocks.gpu.mockResolvedValue({available: true});
    const gpuRun = vi.fn().mockRejectedValueOnce(new Error('GPU lost')).mockResolvedValue({out: {dims: [1, 1, 2], data: new Float32Array(2)}});
    const gpuSession = {run: gpuRun, release: vi.fn(async () => undefined), outputNames: ['out']};
    mocks.sessions = [gpuSession, undefined];
    const onBroken = vi.fn();
    const controller = new AbortController();
    mocks.cpuCreate.mockImplementationOnce(async () => {
        controller.abort();
        throw new DOMException('已取消', 'AbortError');
    });
    const port = await createBrowserMangaOcr(undefined, undefined, onBroken);
    // 第 1 页在 GPU 回退创建 CPU 时被取消，触发 onBroken 并在 protectMangaSession 锁存失败。
    mocks.recognize.mockImplementationOnce(async function (this: any) {
        await expect(this.detectionSession.run({x: {dims: [1, 3, 224, 224]}})).rejects.toMatchObject({name: 'AbortError'});
        return {results: []};
    });
    await expect(port.recognize('page-1', {flatten: true, noCache: true, strategy: 'per-box', signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
    expect(onBroken).toHaveBeenCalledOnce();
    // 若直接向同一底层保护会话手动制造一次被吞的残留锁存，下一页 beginMangaPage 必须将其清除而不污染新页。
    mocks.gpu.mockResolvedValue({available: true});
    const session2 = {run: vi.fn().mockRejectedValueOnce(new Error('transient')), release: vi.fn(async () => undefined), outputNames: ['out']};
    const cpuSession2 = {run: vi.fn().mockRejectedValueOnce(new Error('stale latch')).mockResolvedValue({out: {dims: [1, 1, 2], data: new Float32Array(2)}}), release: vi.fn(async () => undefined)};
    mocks.cpuCreate.mockResolvedValueOnce(cpuSession2);
    mocks.sessions = [session2, undefined];
    const port2 = await createBrowserMangaOcr();
    // 触发一次失败但不经过 recognizeManga finally（直接在 session2.run 上产生锁存）。
    await expect(session2.run({x: {dims: [1, 3, 224, 224]}})).rejects.toThrow('stale latch');
    mocks.recognize.mockResolvedValueOnce({results: []});
    await expect(port2.recognize('page-2', {flatten: true, noCache: true, strategy: 'per-box'})).resolves.toMatchObject({results: []});
    await port.destroy();
    await port2.destroy();
});

describe('普通图片低对比水印过滤、图标误识清理与 90°-CCW 竖向标注恢复', () => {
    function fillImage(width: number, height: number, bg: [number, number, number, number]) {
        const pixels = new Uint8ClampedArray(width * height * 4);
        for (let i = 0; i < pixels.length; i += 4) pixels.set(bg, i);
        return pixels;
    }

    function paintBox(pixels: Uint8ClampedArray, width: number, x0: number, y0: number, x1: number, y1: number, color: [number, number, number, number]) {
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) pixels.set(color, (y * width + x) * 4);
        }
    }

    it('isLowContrastOcrWatermark 过滤半透明深底水印与低置信暗淡 3D 表面噪点，保留合法浅灰 UI 文本与纯色合成图', () => {
        const w = 120, h = 80;
        const box = {x: 20, y: 20, width: 60, height: 24};
        // 1. 半透明深底水印（Daily Tips / Slice ok.：#383838 背景上的 #242424 暗字，Δ=20 -> dSq=1200 < 1764）
        const darkWatermark = fillImage(w, h, [56, 56, 56, 255]);
        paintBox(darkWatermark, w, 24, 24, 76, 40, [36, 36, 36, 255]);
        expect(isLowContrastOcrWatermark({text: 'Duily Cips', confidence: 0.92, box}, darkWatermark, w, h)).toBe(true);
        // 受保护数字永不过滤
        expect(isLowContrastOcrWatermark({text: '4.87 m', confidence: 0.92, box}, darkWatermark, w, h)).toBe(false);

        // 2. 低置信暗淡 3D 表面字（Δ=32 -> dSq=3072，介于 48^2..72^2 之间，conf < 0.88 过滤，conf >= 0.88 保留）
        const faintBed = fillImage(w, h, [72, 72, 72, 255]);
        paintBox(faintBed, w, 24, 24, 76, 40, [104, 104, 104, 255]);
        expect(isLowContrastOcrWatermark({text: 'Bambu Textured PE', confidence: 0.8, box}, faintBed, w, h)).toBe(true);
        expect(isLowContrastOcrWatermark({text: 'Slice plate', confidence: 0.92, box}, faintBed, w, h)).toBe(false);

        // 2b. 深底更暗的半透明覆层水印（04 Duily / 01 Slice ok：#4e4e4e 暗底上 #232323 更暗字，dSq=5547 > 48^2 仍被暗上暗规则拒绝）
        const darkOnDark = fillImage(w, h, [78, 78, 78, 255]);
        paintBox(darkOnDark, w, 24, 24, 76, 40, [35, 35, 35, 255]);
        expect(isLowContrastOcrWatermark({text: 'Duily', confidence: 0.96, box}, darkOnDark, w, h)).toBe(true);
        expect(isLowContrastOcrWatermark({text: 'Slice ok.', confidence: 0.96, box}, darkOnDark, w, h)).toBe(true);
        // 01/04 Slice ok. 底部被 1px 浅灰水平分隔线贯穿时，忽略均匀分隔线行后仍准确拦截半透明暗字
        const sliceOkWithDivider = fillImage(w, h, [72, 72, 72, 255]);
        paintBox(sliceOkWithDivider, w, 24, 24, 76, 36, [36, 36, 36, 255]);
        paintBox(sliceOkWithDivider, w, 0, 38, w, 39, [148, 148, 148, 255]);
        expect(isLowContrastOcrWatermark({text: 'Slice ok.', confidence: 0.96, box}, sliceOkWithDivider, w, h)).toBe(true);
        // 窄框（宽 5px，rowR.length < 6）正常高对比暗字不误杀
        const narrowText = fillImage(w, h, [255, 255, 255, 255]);
        paintBox(narrowText, w, 21, 22, 24, 34, [20, 20, 20, 255]);
        expect(isLowContrastOcrWatermark({text: 'I', confidence: 0.96, box: {x: 20, y: 20, width: 5, height: 16}}, narrowText, w, h)).toBe(false);

        // 2c. 亮灰底上的极淡雕刻字（05 HOT SURFACE -> SOTEACE：#cbcbcb 亮底上 #a5a5a5 淡灰，dSq=4332 < 78^2 拒绝；正常深字保留）
        const lightEngrave = fillImage(w, h, [203, 203, 203, 255]);
        paintBox(lightEngrave, w, 24, 24, 76, 40, [165, 165, 165, 255]);
        expect(isLowContrastOcrWatermark({text: 'SOTEACE', confidence: 0.93, box}, lightEngrave, w, h)).toBe(true);
        const lightRealText = fillImage(w, h, [203, 203, 203, 255]);
        paintBox(lightRealText, w, 24, 24, 76, 40, [100, 100, 100, 255]);
        expect(isLowContrastOcrWatermark({text: 'HOT SURFACE', confidence: 0.93, box}, lightRealText, w, h)).toBe(false);

        // 2d. 3D 模型遮挡膨胀大框（10 Bambu Textured PE 348x62：贴边双峰外环直接拦截；非贴边底缘/顶缘大面积高亮模型穿出且未遮挡列同侧 38% 缺字 -> 过滤；真大标题保留）
        const bw3 = 380, bh3 = 100;
        const edgeBimodal = fillImage(bw3, bh3, [76, 76, 76, 255]);
        paintBox(edgeBimodal, bw3, 0, 0, 140, 20, [235, 235, 235, 255]); // 顶缘亮墙
        paintBox(edgeBimodal, bw3, 120, 20, 260, 90, [180, 180, 180, 255]); // 3D 模型穿底
        paintBox(edgeBimodal, bw3, 290, 0, 360, 90, [175, 175, 175, 255]); // 右缘擦料塔
        expect(isLowContrastOcrWatermark({text: 'Bambu Textured PE', confidence: 0.94, box: {x: 0, y: 20, width: 348, height: 62}}, edgeBimodal, bw3, bh3)).toBe(true);
        const occludedBox = {x: 10, y: 20, width: 320, height: 60};
        const occludedBottom = fillImage(bw3, bh3, [76, 76, 76, 255]);
        // 顶部 16px 雕刻文字
        paintBox(occludedBottom, bw3, 14, 22, 326, 38, [160, 160, 160, 255]);
        // 3D 模型实体贯穿底缘（占底宽 > 35%，x=120..240）
        paintBox(occludedBottom, bw3, 120, 38, 240, 90, [185, 185, 185, 255]);
        expect(isLowContrastOcrWatermark({text: 'Bambu Textured PE', confidence: 0.94, box: occludedBox}, occludedBottom, bw3, bh3)).toBe(true);
        // 顶缘穿出同样拦截
        const occludedTop = fillImage(bw3, bh3, [76, 76, 76, 255]);
        paintBox(occludedTop, bw3, 14, 62, 326, 78, [160, 160, 160, 255]);
        paintBox(occludedTop, bw3, 120, 10, 240, 62, [185, 185, 185, 255]);
        expect(isLowContrastOcrWatermark({text: 'Bambu Textured PE', confidence: 0.94, box: occludedBox}, occludedTop, bw3, bh3)).toBe(true);
        // 真实 60px 大标题：未遮挡列底带也有饱满笔画，不误杀
        const realHeadline = fillImage(bw3, bh3, [76, 76, 76, 255]);
        paintBox(realHeadline, bw3, 14, 22, 326, 76, [220, 220, 220, 255]);
        paintBox(realHeadline, bw3, 120, 60, 240, 90, [185, 185, 185, 255]);
        expect(isLowContrastOcrWatermark({text: 'Big Banner Title', confidence: 0.96, box: occludedBox}, realHeadline, bw3, bh3)).toBe(false);
        // 干净无穿出的大框不误杀（仅少量边缘噪点 <20%）
        const cleanLarge = fillImage(bw3, bh3, [76, 76, 76, 255]);
        paintBox(cleanLarge, bw3, 14, 22, 326, 38, [165, 165, 165, 255]);
        paintBox(cleanLarge, bw3, 120, 75, 130, 85, [105, 105, 105, 255]); // 介于 24..48 的微灰边缘不计穿出也不计干净列
        expect(isLowContrastOcrWatermark({text: 'Clean Large Text', confidence: 0.96, box: occludedBox}, cleanLarge, bw3, bh3)).toBe(false);

        // 3. 合法浅灰 UI 文字（06 禁用 Slice plate：#989898 on #6c6c6c，Δ=44 -> dSq=5808，亮于暗灰底）安全保留
        const lightUi = fillImage(w, h, [108, 108, 108, 255]);
        paintBox(lightUi, w, 24, 24, 76, 40, [152, 152, 152, 255]);
        expect(isLowContrastOcrWatermark({text: 'Slice plate', confidence: 0.8, box}, lightUi, w, h)).toBe(false);

        // 4. 纯色测试画布（p90 === 0）、非法/越界框、透明区域均不误杀
        const blank = fillImage(w, h, [0, 0, 0, 255]);
        expect(isLowContrastOcrWatermark({text: 'Hello', confidence: 0.95, box}, blank, w, h)).toBe(false);
        expect(isLowContrastOcrWatermark({text: 'Hello', confidence: 0.95, box: {x: 0, y: 0, width: 2, height: 10}}, blank, w, h)).toBe(false);
        expect(isLowContrastOcrWatermark({text: 'Hello', confidence: 0.95, box: {x: 118, y: 20, width: 10, height: 10}}, blank, w, h)).toBe(false);
        expect(isLowContrastOcrWatermark({text: 'Hello', confidence: 0.95, box}, new Uint8ClampedArray(4), w, h)).toBe(false);

        const transparentRing = fillImage(w, h, [56, 56, 56, 0]);
        expect(isLowContrastOcrWatermark({text: 'Ghost', confidence: 0.8, box}, transparentRing, w, h)).toBe(false);

        const transparentInside = fillImage(w, h, [56, 56, 56, 255]);
        paintBox(transparentInside, w, 20, 20, 80, 44, [56, 56, 56, 0]);
        expect(isLowContrastOcrWatermark({text: 'Ghost', confidence: 0.8, box}, transparentInside, w, h)).toBe(false);
    });

    it('sanitizeImageOcrItem 剥离图标误识前缀并剔除低置信碎片，保留常规文本与数值', () => {
        expect(sanitizeImageOcrItem({text: '(l(l ) Filament for Supports', confidence: 0.91})).toEqual({text: 'Filament for Supports', confidence: 0.91});
        expect(sanitizeImageOcrItem({text: '(l(l )Filament for Supports', confidence: 0.91})).toEqual({text: 'Filament for Supports', confidence: 0.91});
        expect(sanitizeImageOcrItem({text: 'O Custom Mode', confidence: 0.95})).toEqual({text: 'Custom Mode', confidence: 0.95});
        expect(sanitizeImageOcrItem({text: '(l(l )', confidence: 0.82})).toBeUndefined();
        expect(sanitizeImageOcrItem({text: 'o n', confidence: 0.78})).toBeUndefined();
        expect(sanitizeImageOcrItem({text: '   ', confidence: 0.9})).toEqual({text: '   ', confidence: 0.9});
        expect(sanitizeImageOcrItem({text: '4.87 m', confidence: 0.99})).toEqual({text: '4.87 m', confidence: 0.99});
        expect(sanitizeImageOcrItem({text: 'Custom Mode', confidence: 0.98})).toEqual({text: 'Custom Mode', confidence: 0.98});
        expect(sanitizeImageOcrItem({text: '||| ', confidence: 0.8})).toBeUndefined();
    });

    it('profile=image 自动恢复被 SDK 丢弃的 90°-CCW 竖向拉丁标注并标记双向 quarterTurn，同时过滤低对比水印与图标噪点', async () => {
        const w = 200, h = 200;
        const pixels = fillImage(w, h, [56, 56, 56, 255]);
        // 水印区（低对比）
        paintBox(pixels, w, 102, 12, 178, 38, [36, 36, 36, 255]);
        // 正常高亮白字区
        paintBox(pixels, w, 102, 62, 178, 82, [240, 240, 240, 255]);
        // 在 leftTall 竖向标注框内绘制高对比字符笔画跃变，使预筛放行真实竖排文字并过滤纯色空白滚动条
        for (let y = 14; y < 126; y += 6) {
            paintBox(pixels, w, 12, y, 30, y + 3, [235, 235, 235, 255]);
        }
        const originalCreate = vi.mocked(document.createElement).getMockImplementation()!;
        let firstCanvas = true;
        vi.mocked(document.createElement).mockImplementation((() => {
            const canvas = originalCreate('canvas');
            if (firstCanvas) {
                firstCanvas = false;
                mocks.contexts.at(-1).getImageData.mockReturnValue({data: pixels});
            }
            return canvas;
        }) as typeof document.createElement);

        const leftTall = {x: 10, y: 10, width: 22, height: 120}; // 被 SDK 丢弃的 90° CCW 竖条
        const blankScrollbar = {x: 184, y: 10, width: 12, height: 100}; // 纯色空白滚动条应被预筛跳过
        const rightTall = {x: 50, y: 10, width: 22, height: 120}; // SDK 直接识别的 90° CW 竖条
        const weakTall = {x: 76, y: 10, width: 20, height: 110}; // 低置信 90° CCW，经旋转重试替换
        const hugeMissed = {x: 180, y: 10, width: 15, height: 150}; // 超出预处理像素余额的检测框
        const run = vi.fn(async () => ({probability: {dims: [1, 1, 224, 224], data: new Float32Array(224 * 224).fill(0.9)}}));
        mocks.sessions = [{run, outputNames: ['probability']}, undefined];
        mocks.detectionRun.mockResolvedValueOnce([blankScrollbar, leftTall, rightTall, weakTall]);
        mocks.recognize.mockImplementationOnce(async function (this: any, canvas: unknown) {
            await this.detector.run(canvas);
            return {
                results: [
                    {text: 'Right nozzle only area', confidence: 0.98, box: rightTall},
                    {text: 'Left nzz', confidence: 0.72, box: weakTall},
                    {text: 'Duily Cips', confidence: 0.9, box: {x: 100, y: 10, width: 80, height: 30}},
                    {text: 'O Custom Mode', confidence: 0.95, box: {x: 100, y: 60, width: 80, height: 24}},
                    {text: 'o n', confidence: 0.7, box: {x: 100, y: 100, width: 30, height: 20}},
                ],
            };
        });
        mocks.retryRecognition
            .mockResolvedValueOnce([{text: 'Weak left area', confidence: 0.96, box: {x: 0, y: 0, width: 20, height: 110}}])
            .mockResolvedValueOnce([{text: 'Left nozzle only area', confidence: 0.97, box: {x: 0, y: 0, width: 22, height: 120}}]);

        const port = await createBrowserMangaOcr();
        const page = await port.recognize('dual-nozzle', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image'});
        expect(page.results).toEqual([
            {text: 'Right nozzle only area', confidence: 0.98, box: rightTall, quarterTurn: -1},
            {text: 'Weak left area', confidence: 0.96, box: weakTall, quarterTurn: 1},
            {text: 'Custom Mode', confidence: 0.95, box: {x: 100, y: 60, width: 80, height: 24}},
            {text: 'Left nozzle only area', confidence: 0.97, box: leftTall, quarterTurn: 1},
        ]);

        // manga 模式恢复被丢弃竖条时不附带 quarterTurn，且尊重重试上限与像素预算
        const mangaPixels = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < w * h; i++) mangaPixels.set([40, 40, 40, 255], i * 4);
        for (let idx = 0; idx < 6; idx++) {
            for (let y = 14; y < 106; y += 6) paintBox(mangaPixels, w, 12 + idx * 25, y, 28 + idx * 25, y + 3, [235, 235, 235, 255]);
        }
        let nextMangaCanvas = true;
        vi.mocked(document.createElement).mockImplementation((() => {
            const canvas = originalCreate('canvas');
            if (nextMangaCanvas) {
                nextMangaCanvas = false;
                mocks.contexts.at(-1).getImageData.mockReturnValue({data: mangaPixels});
            }
            return canvas;
        }) as typeof document.createElement);
        const manyTall = Array.from({length: 6}, (_, idx) => ({x: 10 + idx * 25, y: 10, width: 20, height: 100}));
        mocks.detectionRun.mockResolvedValueOnce([hugeMissed, ...manyTall]);
        mocks.recognize.mockImplementationOnce(async function (this: any, canvas: unknown) {
            await this.detector.run(canvas);
            return {results: []};
        });
        mocks.retryRecognition.mockResolvedValue([{text: 'Spine Text', confidence: 0.95, box: {x: 0, y: 0, width: 20, height: 100}}]);
        const mangaPage = await port.recognize('manga-missed', {flatten: true, noCache: true, strategy: 'per-box', profile: 'manga'});
        expect(mangaPage.results.length).toBeGreaterThan(0);
        expect(mangaPage.results.every(item => item.quarterTurn === undefined)).toBe(true);

        // 预算不足跳过超像素的漏检竖框（单瓦片 1600x1600 内两个 700x1500 竖框，第一个耗尽 1.05M，第二个超剩余 2M 预算跳过）
        const tallA = {x: 10, y: 10, width: 700, height: 1500};
        const tallB = {x: 750, y: 10, width: 700, height: 1500};
        const hugeSource = {naturalWidth: 1600, naturalHeight: 1600} as HTMLImageElement;
        mocks.detectionRun.mockResolvedValueOnce([tallA, tallB]);
        mocks.recognize.mockImplementationOnce(async function (this: any, canvas: unknown) {
            await this.detector.run(canvas);
            return {results: []};
        });
        mocks.retryRecognition.mockReset().mockResolvedValueOnce([]);
        const budgetPage = await port.recognize('over-budget-tall', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: hugeSource});
        expect(budgetPage.results).toEqual([]);
        expect(mocks.retryRecognition).toHaveBeenCalledOnce();

        await port.destroy();
    });

    it('直连 DBNet Float32 八邻域连通域与调试回退覆盖全部边界', async () => {
        const mw = 64, mh = 32;
        const probs = new Float32Array(mw * mh);
        // 合法文字连通块（从右上向左下延伸触发 x < minX，且贴边 (0,0) 触发 nx0/ny0=0）
        for (let y = 0; y < 8; y++) for (let x = 8 - y; x < 24 - y; x++) probs[y * mw + x] = 0.8;
        probs[0] = 0.8; // (0,0) 贴顶左角小点触发 nx0=0 & ny0=0
        probs[25 * mw + 25] = Number.NaN; // NaN 概率必须被跳过，不得当作前景
        probs[1 * mw + 25] = Number.NaN; // 邻接前景的 NaN 也不得入栈
        // 过小噪点（area < 50）应过滤
        for (let y = 20; y < 22; y++) for (let x = 2; x < 4; x++) probs[y * mw + x] = 0.9;
        // 窄边界贴边块（area = 64 >= 50 但 width = 4 <= 5）在输出阶段被过滤
        for (let y = 16; y < 32; y++) for (let x = 60; x < 64; x++) probs[y * mw + x] = 0.9;

        const baseFallback = vi.fn(() => [{x: 1, y: 1, width: 10, height: 10}]);
        const detSession = {run: vi.fn(async () => ({probability: {dims: [1, 1, mh, mw], data: probs}})), outputNames: ['probability']};
        mocks.sessions = [detSession, undefined];
        const ort = await import('onnxruntime-web/webgpu');
        (ort.env as {webgpu?: {powerPreference?: string}}).webgpu = {};
        const port = await createBrowserMangaOcr();
        expect((ort.env as {webgpu?: {powerPreference?: string}}).webgpu?.powerPreference).toBe('high-performance');
        delete (ort.env as {webgpu?: {powerPreference?: string}}).webgpu;

        const detector = mocks.detectors.at(-1);
        detector.options = {minimumAreaThreshold: undefined, paddingVertical: 0.001, paddingHorizontal: 0.001};
        const directBoxes = detector.postprocessDetection(probs, {width: mw, height: mh, resizeRatio: 1, originalWidth: mw, originalHeight: mh});
        expect(directBoxes).toHaveLength(1);
        expect(directBoxes[0].width).toBeGreaterThan(10);
        // 校验默认 paddingVertical/paddingHorizontal 缺省分支 (|| 0.4 / || 0.6)
        detector.options = {minimumAreaThreshold: undefined, paddingVertical: 0, paddingHorizontal: 0};
        expect(detector.postprocessDetection(probs, {width: mw, height: mh, resizeRatio: 1, originalWidth: mw, originalHeight: mh})).toHaveLength(2);

        const baseProto = Object.getPrototypeOf(Object.getPrototypeOf(detector));
        Object.defineProperty(baseProto, 'postprocessDetection', {value: baseFallback, configurable: true, writable: true});
        const port2 = await createBrowserMangaOcr();
        const det2 = mocks.detectors.at(-1);
        det2.debugging = {debug: true};
        expect(det2.postprocessDetection(probs, {width: mw, height: mh, resizeRatio: 1, originalWidth: mw, originalHeight: mh}, 20, 0.1, 0.2))
            .toEqual([{x: 1, y: 1, width: 10, height: 10}]);
        det2.debugging = {debug: false};
        expect(det2.postprocessDetection(new Uint8Array(mw * mh) as unknown as Float32Array, {width: mw, height: mh, resizeRatio: 1, originalWidth: mw, originalHeight: mh}))
            .toEqual([{x: 1, y: 1, width: 10, height: 10}]);
        expect(baseFallback).toHaveBeenCalledTimes(2);
        delete (baseProto as {postprocessDetection?: unknown}).postprocessDetection;
        await port.destroy();
        await port2.destroy();
    });

    it('零画布直读识别批处理覆盖 64px 桶对齐、CTC 字典对齐、gap 注入、全角/CJK 规范化与置信度过滤', async () => {
        const w = 160, h = 120;
        const pixels = fillImage(w, h, [250, 250, 250, 255]);
        const origCreate = vi.mocked(document.createElement).getMockImplementation()!;
        let first = true;
        vi.mocked(document.createElement).mockImplementation((() => {
            const c = origCreate('canvas');
            if (first) { first = false; mocks.contexts.at(-1).getImageData.mockReturnValue({data: pixels}); }
            return c;
        }) as typeof document.createElement);

        mocks.gpu.mockResolvedValue({available: true, info: 'hardware'});
        const recSession = {run: vi.fn(), release: vi.fn(), inputMetadata: [{shape: [-1, 3, 48, -1]}]};
        mocks.sessions = [undefined, recSession];

        const makeLogits = (rows: Array<Array<{t: number; c: number; p: number; spaceP?: number}>>, T: number, C: number) => {
            const data = new Float32Array(rows.length * T * C);
            for (let r = 0; r < rows.length; r++) {
                for (let t = 0; t < T; t++) data[(r * T + t) * C] = 0.99;
                for (const ev of rows[r]) {
                    const base = (r * T + ev.t) * C;
                    data[base] = 0;
                    data[base + ev.c] = ev.p;
                    if (ev.spaceP !== undefined) data[base + C - 1] = ev.spaceP;
                }
            }
            return {dims: [rows.length, T, C] as const, data};
        };

        const port = await createBrowserMangaOcr();
        const recognitor = mocks.recognitors.at(-1);

        // 1. WebGPU + spaceRecovery=false 走 64px 桶对齐与宽度比拆分（128/80=1.6 > 1.5 拆成两批），覆盖排序、字母/数字/符号/空白/全角/空行与符号置信阈值过滤
        const dict1 = ['A', '1', '!', 'Ａ', ' ', ' ', ''];
        const C1 = 8, T1 = 16;
        const boxes1 = [
            {x: 60, y: 10, width: 64, height: 24},
            {x: 10, y: 10, width: 40, height: 24},
            {x: 10, y: 60, width: 40, height: 24},
        ];
        const tensorDims: Array<readonly number[]> = [];
        recognitor.runInference = vi.fn(async (tensor: {dims: number[]}) => {
            tensorDims.push([...tensor.dims]);
            if (tensor.dims[0] === 2) {
                return makeLogits([
                    [],
                    [{t: 1, c: 3, p: 0.8}],
                ], T1, C1);
            }
            return makeLogits([
                [{t: 0, c: 1, p: 0.98}, {t: 1, c: 1, p: 0.98}, {t: 2, c: 2, p: 0.98}, {t: 3, c: 3, p: 0.98},
                    {t: 10, c: 4, p: 0.98}, {t: 11, c: 5, p: 0.98}, {t: 12, c: 6, p: 0.98}, {t: 13, c: 7, p: 0.98}],
            ], T1, C1);
        });
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, boxes1, dict1, 'per-box', {spaceRecovery: false, minimumConfidence: 0.65}),
        }));
        const srcImg = {naturalWidth: w, naturalHeight: h} as HTMLImageElement;
        const res1 = await port.recognize('direct-rec-1', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: srcImg});
        expect(tensorDims).toEqual([[2, 3, 48, 128], [1, 3, 48, 128]]);
        expect(res1.results.map(r => r.text)).toEqual(['A1! A']);

        // 2. CJK 保留全角 + spaceRecovery 触发 + <unk> 末项跳过 + trailing-blank dict 精确匹配 + minimumConfidence=0
        first = true;
        const dict2 = ['', '中', '文', '<unk>', ''];
        const C2 = 4, T2 = 10;
        const boxes2 = [{x: 10, y: 10, width: 48, height: 24}];
        recognitor.runInference = vi.fn(async () => makeLogits([
            [{t: 1, c: 1, p: 0.95}, {t: 3, c: 2, p: 0.95, spaceP: 0.05}, {t: 5, c: 3, p: 0.95}],
        ], T2, C2));
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, boxes2, dict2, 'per-box', {spaceRecovery: true, minimumConfidence: 0}),
        }));
        const res2 = await port.recognize('direct-rec-2', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: srcImg});
        expect(res2.results.map(r => r.text)).toEqual(['中 文']);

        // 3. dict 开头已有 '' 且缺末尾空项时补齐 + 纯字母同类别 gap 注入 + 越界字典索引忽略 + 默认 batchSize/minConf 回退 + median===0
        first = true;
        const dict3 = ['', 'a', 'b', 'c'];
        const C3 = 5, T3 = 16;
        delete recognitor.options.recBatchSize;
        delete recognitor.options.minimumConfidence;
        recognitor.runInference = vi.fn(async () => makeLogits([
            [{t: 0, c: 1, p: 0.96}, {t: 1, c: 2, p: 0.96}, {t: 2, c: 3, p: 0.96}, {t: 10, c: 1, p: 0.96}],
        ], T3, C3));
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, boxes2, dict3, 'per-box', {spaceRecovery: false}),
        }));
        const res3 = await port.recognize('direct-rec-3', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: srcImg});
        expect(res3.results.map(r => r.text)).toEqual(['abc a']);

        // 4. 短字典越界 maxIndex >= dictLen 跳过 + spaceRecovery 同帧注入致 median===0 分支
        first = true;
        const dict4 = ['', 'x', 'y', ' '];
        const C4 = 6, T4 = 8;
        recognitor.runInference = vi.fn(async () => {
            const out = makeLogits([
                [{t: 0, c: 1, p: 0.96}, {t: 1, c: 2, p: 0.96}, {t: 2, c: 5, p: 0.96}],
            ], T4, C4);
            out.data[0 * C4 + 3] = 0.05;
            out.data[1 * C4 + 3] = 0.05;
            return out;
        });
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, boxes2, dict4, 'per-box', {spaceRecovery: true}),
        }));
        const res4 = await port.recognize('direct-rec-4', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: srcImg});
        expect(res4.results.map(r => r.text)).toEqual(['x y']);

        // 5. 越界正尺寸框回退到 super.run，避免直读批张量跳过越界框引起 decoded 索引漂移
        first = true;
        mocks.recognitionRun.mockResolvedValueOnce([]);
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, [{x: 500, y: 10, width: 40, height: 24}], dict4, 'per-box', {spaceRecovery: false}),
        }));
        const res5 = await port.recognize('direct-rec-oob', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: srcImg});
        expect(res5.results).toEqual([]);
        await port.destroy();
    });

    it('覆盖 direct preprocessDetection、noCache recognize 绕过、透明 directRgba 合成与超宽行切分拼接', async () => {
        const w = 1500, h = 80;
        const pixels = fillImage(w, h, [255, 255, 255, 255]);
        for (let y = 16; y < 48; y++) for (let x = 20; x < 1460; x++) if ((x % 80) < 40) pixels.set([20, 20, 20, 255], (y * w + x) * 4);
        // Set transparent and translucent pixels to cover directRgba matte loop + isOpaque: false
        pixels[3] = 0;
        pixels[7] = 128;

        const origCreate = vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation((() => {
            const c = origCreate('canvas');
            mocks.contexts.at(-1).getImageData.mockReturnValue({data: pixels});
            return c;
        }) as typeof document.createElement);

        const recSession = {run: vi.fn(), release: vi.fn(), inputMetadata: [{shape: [-1, 3, 48, -1]}]};
        mocks.sessions = [{run: vi.fn(), release: vi.fn(), outputNames: ['prob']}, recSession];
        const port = await createBrowserMangaOcr();
        const detector = mocks.detectors.at(-1);
        const recognitor = mocks.recognitors.at(-1);

        // preprocessDetection fallback when debug=true or activeDetectionPixels undefined
        const detBase = Object.getPrototypeOf(Object.getPrototypeOf(detector));
        const preFallback = vi.fn(async () => ({tensor: new Float32Array(0), width: 32, height: 32, resizeRatio: 1, originalWidth: 32, originalHeight: 32}));
        Object.defineProperty(detBase, 'preprocessDetection', {value: preFallback, configurable: true, writable: true});
        const portPre = await createBrowserMangaOcr();
        const recPre = mocks.recognitors.at(-1);
        const detPixels = fillImage(128, 64, [240, 240, 240, 255]);
        vi.mocked(document.createElement).mockImplementation((() => {
            const c = origCreate('canvas');
            mocks.contexts.at(-1).getImageData.mockReturnValue({data: detPixels});
            return c;
        }) as typeof document.createElement);
        mocks.detectionRun.mockImplementationOnce(async function (this: any, canvas: {width: number; height: number}) {
            const direct = await this.preprocessDetection(canvas);
            expect(direct.resizeRatio).toBe(1);
            expect(direct.tensor.length).toBeGreaterThan(0);
            this.debugging = {debug: true};
            await this.preprocessDetection(canvas);
            this.debugging = {debug: false};
            return [];
        });
        mocks.recognize.mockImplementationOnce(async function (this: any, canvas: {width: number; height: number}) {
            await this.detector.run(canvas);
            return {results: []};
        });
        const detPage = await portPre.recognize('det-pre', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: {naturalWidth: 128, naturalHeight: 64} as HTMLImageElement});
        expect(detPage.isOpaque).toBe(true);
        expect(preFallback).toHaveBeenCalledOnce();
        delete (detBase as {preprocessDetection?: unknown}).preprocessDetection;

        // noCache recognize bypass when recognize is NOT an own property (empty boxes and non-empty boxes)
        let capturedService: any;
        const portBypass = await createBrowserMangaOcr();
        mocks.recognize.mockImplementationOnce(function (this: any) { capturedService = this; return {results: []}; });
        await portBypass.recognize('capture-svc', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: {naturalWidth: 128, naturalHeight: 64} as HTMLImageElement});
        delete capturedService.recognize;
        mocks.detectionRun.mockResolvedValueOnce([]);
        const emptyBypass = await portBypass.recognize('bypass-empty', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: {naturalWidth: 128, naturalHeight: 64} as HTMLImageElement});
        expect(emptyBypass.results).toEqual([]);
        mocks.detectionRun.mockResolvedValueOnce([{x: 10, y: 10, width: 64, height: 32}]);
        mocks.recognitionRun.mockResolvedValueOnce([{text: 'OK', confidence: 0.9, box: {x: 10, y: 10, width: 64, height: 32}}]);
        const nonEmptyBypass = await portBypass.recognize('bypass-hit', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: {naturalWidth: 128, naturalHeight: 64} as HTMLImageElement});
        expect(nonEmptyBypass.results.map(r => r.text)).toEqual(['OK']);
        mocks.detectionRun.mockResolvedValueOnce([{x: 10, y: 10, width: 64, height: 32}]);
        mocks.recognitionRun.mockResolvedValueOnce([]);
        const zeroResBypass = await portBypass.recognize('bypass-zero-rec', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: {naturalWidth: 128, naturalHeight: 64} as HTMLImageElement});
        expect(zeroResBypass.results).toEqual([]);
        await portBypass.destroy();

        // transparent image directRgba + ultra-wide split + stitchSplitLineTexts + empty confs
        vi.mocked(document.createElement).mockImplementation((() => {
            const c = origCreate('canvas');
            mocks.contexts.at(-1).getImageData.mockReturnValue({data: pixels});
            return c;
        }) as typeof document.createElement);
        const dict = ['', 'N', 'e', 's', 't', ' '];
        const C = 6, T = 8;
        recognitor.runInference = vi.fn(async (tensor: {dims: number[]}) => {
            const batch = tensor.dims[0];
            const data = new Float32Array(batch * T * C);
            for (let r = 0; r < batch; r++) {
                for (let t = 0; t < T; t++) data[(r * T + t) * C] = 0.95;
                data[(r * T + 1) * C] = 0; data[(r * T + 1) * C + 1] = 0.9;
                data[(r * T + 2) * C] = 0; data[(r * T + 2) * C + 2] = 0.9;
                data[(r * T + 3) * C] = 0; data[(r * T + 3) * C + 3] = 0.9;
                data[(r * T + 4) * C] = 0; data[(r * T + 4) * C + 4] = 0.9;
            }
            return {dims: [batch, T, C] as const, data};
        });
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, [{x: 20, y: 16, width: 1440, height: 32}], dict, 'per-box', {spaceRecovery: true, minimumConfidence: 0.5}),
        }));
        const widePage = await port.recognize('transparent-wide', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: {naturalWidth: w, naturalHeight: h} as HTMLImageElement});
        expect((widePage as {isOpaque?: boolean}).isOpaque).toBe(false);
        expect(widePage.results).toHaveLength(1);
        expect(widePage.results[0].text).toContain('Nest');

        // empty dictionary fallback branch
        recognitor.options.charactersDictionary = [];
        recognitor.runInference = vi.fn(async () => ({dims: [1, 2, 2] as const, data: new Float32Array(4)}));
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, [{x: 20, y: 16, width: 64, height: 32}], [], 'per-box', {spaceRecovery: false, minimumConfidence: 0}),
        }));
        await port.recognize('empty-dict', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: {naturalWidth: w, naturalHeight: h} as HTMLImageElement});
        expect(detector).toBeDefined();
        await portPre.destroy();
        await port.destroy();
        void recPre;
    });
});

describe('438 类英文 INT8 懒加载二级会话与按页路由', () => {
    it('英文冷启动仅加载 EN 包，检测 CPU 回退保持英文路径，跨语言懒创建 CJK 二级会话并在销毁时释放', async () => {
        mocks.gpu.mockResolvedValue({available: true, f16: false});
        const detSession = {run: vi.fn().mockRejectedValueOnce(new Error('det GPU lost')).mockResolvedValue({out: {dims: [1, 1, 2], data: new Float32Array(2)}}), release: vi.fn(async () => undefined), outputNames: ['out']};
        const enPrimarySession = {run: vi.fn().mockRejectedValueOnce(new Error('en GPU lost')).mockResolvedValue({out: {dims: [1, 1, 2], data: new Float32Array(2)}}), release: vi.fn(async () => undefined), outputNames: ['out']};
        const detCpu = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined)};
        const enCpu = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined)};
        const cjkRelease = vi.fn(async () => undefined);
        const cjkSecondary = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: cjkRelease, outputNames: ['out']};
        mocks.sessions = [detSession, enPrimarySession];
        const dictBytes = new TextEncoder().encode('\nA\nB\n').buffer;
        const cjkDictBytes = new TextEncoder().encode('\n中\n文\n').buffer;
        mocks.assetsForLang.mockImplementation(async (_lang, opts) => {
            opts?.onProgress?.(42);
            return {detection: new ArrayBuffer(2), recognition: new ArrayBuffer(3), charactersDictionary: dictBytes, selectedModel: {id: 'en-v5-int8'}};
        });
        mocks.assets.mockResolvedValue({detection: new ArrayBuffer(2), recognition: new ArrayBuffer(4), charactersDictionary: cjkDictBytes});
        mocks.optionalEn.mockResolvedValueOnce(undefined);
        mocks.cpuCreate.mockReset().mockResolvedValueOnce(detCpu).mockResolvedValueOnce(cjkSecondary);
        const progress = vi.fn();
        const port = await createBrowserMangaOcr(undefined, progress, undefined, 'en');
        expect(progress).toHaveBeenCalledWith('preparing', 42);
        // Same EN page stays on primary EN slot without creating secondary session.
        mocks.recognize.mockImplementationOnce(async function (this: any) {
            await this.detectionSession.run({x: {type: 'float32', dims: [1, 3, 224, 224]}});
            return {results: []};
        });
        await port.recognize('en-1', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en'});
        expect(mocks.assetsForLang).toHaveBeenCalledTimes(2);
        // Switch to zh-CN -> creates secondary CJK session using wasm (cpuFallbackActive=true after det fallback).
        mocks.recognize.mockImplementationOnce(async function (this: any) {
            expect(this.options.recognition.charactersDictionary).toEqual(['', '中', '文', '']);
            return {results: []};
        });
        await port.recognize('zh-1', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'zh-CN'});
        expect(mocks.cpuCreate).toHaveBeenNthCalledWith(2, expect.any(ArrayBuffer), expect.objectContaining({executionProviders: ['wasm'], graphOptimizationLevel: 'all'}));
        // Switch back to EN -> reuses primary slot and triggers enRecognition CPU fallback error when EN pack vanishes.
        mocks.recognize.mockImplementationOnce(async function (this: any) {
            await expect(this.recognitionSession.run({x: {type: 'float32', dims: [1, 3, 48, 8]}})).rejects.toThrow('英文识别模型不可用');
            return {results: []};
        });
        await expect(port.recognize('en-2', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en'})).rejects.toThrow('英文识别模型不可用');
        // Destroy releases secondary CJK session before primary service.destroy().
        await port.destroy();
        expect(cjkRelease).toHaveBeenCalledOnce();
        expect(mocks.destroy).toHaveBeenCalledOnce();
        expect(enCpu.run).not.toHaveBeenCalled();
    });

    it('CJK 冷启动在 EN 未缓存时无缝回退，已缓存时懒创建 EN 二级会话并处理创建后取消与销毁', async () => {
        mocks.gpu.mockResolvedValue({available: true, f16: false});
        mocks.cpuCreate.mockReset();
        const cjkPrimary = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined), outputNames: ['out']};
        const abortedRelease = vi.fn(async () => undefined);
        const enSecondaryAborted = {run: vi.fn(), release: abortedRelease, outputNames: ['out']};
        const enRelease = vi.fn(async () => undefined);
        const enSecondary = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: enRelease, outputNames: ['out']};
        const enDict = new TextEncoder().encode('\nH\ni\n').buffer;
        mocks.sessions = [undefined, cjkPrimary];
        const port = await createBrowserMangaOcr();
        // EN cache missing -> stays on CJK with zero secondary session creation.
        mocks.optionalEn.mockResolvedValueOnce(undefined);
        await port.recognize('en-fallback', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en'});
        expect(mocks.cpuCreate).not.toHaveBeenCalled();
        // Abort immediately after secondary session creation -> releases session and throws AbortError.
        const controller = new AbortController();
        mocks.optionalEn.mockResolvedValueOnce({recognition: new ArrayBuffer(3), charactersDictionary: enDict});
        mocks.cpuCreate.mockImplementationOnce(async () => { controller.abort(); return enSecondaryAborted; });
        await expect(port.recognize('en-abort', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en', signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
        expect(abortedRelease).toHaveBeenCalledOnce();
        // Valid cached EN -> lazily creates secondary EN session (with resolvedSession GPU options) and reuses it.
        mocks.optionalEn.mockResolvedValueOnce({recognition: new ArrayBuffer(3), charactersDictionary: enDict});
        mocks.cpuCreate.mockResolvedValueOnce(enSecondary);
        mocks.recognize.mockImplementationOnce(async function (this: any) {
            expect(this.options.recognition.charactersDictionary).toEqual(['', 'H', 'i', '']);
            return {results: []};
        });
        await port.recognize('en-live', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en'});
        expect(mocks.cpuCreate).toHaveBeenLastCalledWith(expect.any(ArrayBuffer), expect.objectContaining({executionProviders: [{name: 'webgpu', preferredLayout: 'NCHW', validationMode: 'wgpuOnly'}, 'wasm']}));
        await port.recognize('en-reuse', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en'});
        expect(mocks.cpuCreate).toHaveBeenCalledTimes(2);
        await port.destroy();
        expect(enRelease).toHaveBeenCalledOnce();
    });

    it('二级 EN 会话的 GPU 回退闭包成功读取英文权重并切换到 CPU 会话', async () => {
        mocks.gpu.mockResolvedValue({available: true, f16: false});
        mocks.cpuCreate.mockReset();
        const cjkPrimary = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined), outputNames: ['out']};
        const enRelease = vi.fn(async () => undefined);
        const enSecondary = {run: vi.fn().mockRejectedValueOnce(new Error('secondary gpu lost')).mockResolvedValue({out: {dims: [1, 1, 2], data: new Float32Array(2)}}), release: enRelease, outputNames: ['out']};
        const enCpu = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined)};
        const enDict = new TextEncoder().encode('\nH\ni\n').buffer;
        mocks.sessions = [undefined, cjkPrimary];
        const port = await createBrowserMangaOcr();
        mocks.optionalEn.mockResolvedValue({recognition: new ArrayBuffer(3), charactersDictionary: enDict});
        mocks.cpuCreate.mockResolvedValueOnce(enSecondary).mockResolvedValueOnce(enCpu);
        await port.recognize('en-init', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en'});
        await expect(enSecondary.run({x: {type: 'float32', dims: [1, 3, 48, 8]}})).resolves.toEqual({out: {dims: [1, 1, 2], data: new Float32Array(2)}});
        expect(enCpu.run).toHaveBeenCalledOnce();
        await port.destroy();
        expect(enRelease).toHaveBeenCalledOnce();
    });

    it('取消期间释放二级 EN 会话抛错时不掩盖原始 AbortError', async () => {
        mocks.gpu.mockResolvedValue({available: true, f16: false});
        mocks.cpuCreate.mockReset();
        const cjkPrimary = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined), outputNames: ['out']};
        const abortedRelease = vi.fn(async () => { throw new Error('release boom'); });
        const enSecondaryAborted = {run: vi.fn(), release: abortedRelease, outputNames: ['out']};
        const enDict = new TextEncoder().encode('\nH\ni\n').buffer;
        mocks.sessions = [undefined, cjkPrimary];
        const port = await createBrowserMangaOcr();
        const controller = new AbortController();
        mocks.optionalEn.mockResolvedValueOnce({recognition: new ArrayBuffer(3), charactersDictionary: enDict});
        mocks.cpuCreate.mockImplementationOnce(async () => { controller.abort(); return enSecondaryAborted; });
        await expect(port.recognize('en-abort-release-fail', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en', signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
        expect(abortedRelease).toHaveBeenCalledOnce();
        await port.destroy();
    });

    it('检测到 ORTM FlatBuffer 模型时在冷启动与懒加载二级 EN 模型均强制使用 WASM EP 避免 WebGPU 崩溃', async () => {
        mocks.gpu.mockResolvedValue({available: true, f16: true});
        mocks.cpuCreate.mockReset();
        const makeOrtBuf = () => {
            const buf = new ArrayBuffer(16);
            new Uint8Array(buf).set([0x14, 0x00, 0x00, 0x00, 0x4f, 0x52, 0x54, 0x4d]);
            return buf;
        };
        const detOrt = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined), outputNames: ['out']};
        const recOrt = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined), outputNames: ['out']};
        mocks.sessions = [detOrt, recOrt];
        mocks.assets.mockResolvedValueOnce({detection: makeOrtBuf(), recognition: new ArrayBuffer(4), charactersDictionary: new TextEncoder().encode('\n中\n').buffer});
        const coldOrtPort = await createBrowserMangaOcr();
        expect(mocks.options.mock.calls.at(-1)?.[0]?.session).toEqual(expect.objectContaining({
            executionProviders: ['wasm'],
            enableMemPattern: true,
            preferredPrecision: 'fp32',
        }));
        await coldOrtPort.recognize('ort-cold', {flatten: true, noCache: true, strategy: 'per-box'});
        await coldOrtPort.destroy();

        const cjkPrimary = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined), outputNames: ['out']};
        const enOrtSecondary = {run: vi.fn(async () => ({out: {dims: [1, 1, 2], data: new Float32Array(2)}})), release: vi.fn(async () => undefined), outputNames: ['out']};
        mocks.sessions = [undefined, cjkPrimary];
        mocks.assets.mockResolvedValueOnce({detection: new ArrayBuffer(2), recognition: new ArrayBuffer(4), charactersDictionary: new TextEncoder().encode('\n中\n').buffer});
        const port = await createBrowserMangaOcr();
        expect(mocks.options.mock.calls.at(-1)?.[0]?.session?.executionProviders).toEqual([
            {name: 'webgpu', preferredLayout: 'NCHW', validationMode: 'wgpuOnly'},
            'wasm',
        ]);
        mocks.optionalEn.mockResolvedValueOnce({recognition: makeOrtBuf(), charactersDictionary: new TextEncoder().encode('\nA\n').buffer});
        mocks.cpuCreate.mockResolvedValueOnce(enOrtSecondary);
        await port.recognize('en-ort', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en'});
        expect(mocks.cpuCreate).toHaveBeenCalledWith(expect.any(ArrayBuffer), expect.objectContaining({executionProviders: ['wasm'], graphOptimizationLevel: 'all'}));
        await port.destroy();
    });
});

it('runBubbleReOcrPass wraps rows and splits atlases exceeding 2048px', async () => {
    const {runBubbleReOcrPass} = await import('@/src/features/image-translation/ocr/mangaOcrDetection');
    const drawImage = vi.fn(), fillRect = vi.fn();
    const mockCanvas = {width: 1000, height: 1000, getContext: () => ({drawImage, fillRect, fillStyle: '', imageSmoothingEnabled: false, imageSmoothingQuality: 'low'})} as unknown as OffscreenCanvas;
    const pixels = new Uint8ClampedArray(1000 * 1000 * 4).fill(0);
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
    const boxes = [{x0: 0, y0: 0, x1: 400, y1: 400}, {x0: 410, y0: 0, x1: 810, y1: 400}];
    const recognize = vi.fn(async () => ({results: [
        {text: 'B', confidence: 0.9, box: {x: 10, y: 10, width: 20, height: 20}},
        {text: 'OUT', confidence: 0.9, box: {x: 1990, y: 1990, width: 10, height: 10}},
    ]}));
    const result = await runBubbleReOcrPass(mockCanvas, pixels, boxes, {results: []}, recognize, undefined);
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(2);
    // Cover row wrap where second row is narrower than first row (curX - ATLAS_GAP <= maxX)
    const wideThenNarrow = [{x0: 0, y0: 0, x1: 600, y1: 120}, {x0: 0, y0: 130, x1: 600, y1: 250}, {x0: 0, y0: 260, x1: 200, y1: 380}];
    const wrapRes = await runBubbleReOcrPass(mockCanvas, pixels, wideThenNarrow, {results: []}, recognize, undefined);
    expect(wrapRes).toHaveLength(3);
    // Cover empty pending list (atlasCanvas never created)
    const emptyRes = await runBubbleReOcrPass(mockCanvas, pixels, [], {results: []}, recognize, undefined);
    expect(emptyRes).toEqual([]);
    // Cover pre-aborted signal inside try before atlasCanvas creation (finally atlasCanvas falsy branch)
    let abortReads = 0;
    const lateAbort = {get aborted() { return ++abortReads > boxes.length; }} as AbortSignal;
    await expect(runBubbleReOcrPass(mockCanvas, pixels, boxes, {results: []}, recognize, lateAbort)).rejects.toMatchObject({name: 'AbortError'});
});

it('directSource 走 compact CTC 三输出解码并触发空格歧义复核', async () => {
    const {MANGA_REC_ARGMAX_OUTPUT, MANGA_REC_MAXPROB_OUTPUT, MANGA_REC_SPACEPROB_OUTPUT} = await import('@/src/features/image-translation/ocr/mangaRecognitionShapes');
    const w = 160, h = 64;
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([245, 245, 245, 255], i);
    for (let y = 16; y < 48; y++) for (let x = 20; x < 140; x++) if (x % 10 < 4) pixels.set([20, 20, 20, 255], (y * w + x) * 4);
    const origCreate = vi.mocked(document.createElement).getMockImplementation()!;
    vi.mocked(document.createElement).mockImplementation((() => {
        const c = origCreate('canvas');
        mocks.contexts.at(-1).getImageData.mockReturnValue({data: pixels});
        return c;
    }) as typeof document.createElement);
    const seqLen = 6;
    const dispose = vi.fn();
    const recRun = vi.fn(async () => ({
        [MANGA_REC_ARGMAX_OUTPUT]: {dims: [1, seqLen], data: BigInt64Array.from([1n, 0n, 2n, 0n, 0n, 1n]), dispose},
        [MANGA_REC_MAXPROB_OUTPUT]: {dims: [1, seqLen], data: new Float32Array(seqLen).fill(0.95), dispose},
        [MANGA_REC_SPACEPROB_OUTPUT]: {dims: [1, seqLen], data: Float32Array.from([0.01, 0.35, 0.01, 0.01, 0.01, 0.01]), dispose},
    }));
    const recSession = {
        run: recRun,
        release: vi.fn(),
        inputNames: ['x'],
        outputNames: [MANGA_REC_ARGMAX_OUTPUT, MANGA_REC_MAXPROB_OUTPUT, MANGA_REC_SPACEPROB_OUTPUT],
        inputMetadata: [{shape: [-1, 3, 48, -1]}],
    };
    mocks.sessions = [{run: vi.fn(), release: vi.fn(), outputNames: ['probability']}, recSession];
    const port = await createBrowserMangaOcr();
    const recognitor = mocks.recognitors.at(-1);
    const dict = ['', 'A', 'B', ' '];
    recognitor.dictionary = dict;
    recognitor.options.charactersDictionary = dict;
    recognitor.session = recSession;
    recognitor.runInference = vi.fn();
    mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
        results: await recognitor.run(canvas, [{x: 16, y: 12, width: 128, height: 40}], dict, 'per-box', {spaceRecovery: true}),
    }));
    const page = await port.recognize('compact-ctc', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', sourceLanguage: 'en', decodedImage: {naturalWidth: w, naturalHeight: h} as HTMLImageElement});
    expect(recRun).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledTimes(3);
    expect(page.results.length).toBeGreaterThanOrEqual(1);
    // Cover 1D argmax dims + ambiguity spaceRecovery refineDirectRow + outputNames missing
    const recRun1d = vi.fn(async () => ({
        [MANGA_REC_ARGMAX_OUTPUT]: {dims: [seqLen], data: BigInt64Array.from([1n, 0n, 2n, 0n, 0n, 1n]), dispose},
        [MANGA_REC_MAXPROB_OUTPUT]: {dims: [seqLen], data: new Float32Array(seqLen).fill(0.95), dispose},
        [MANGA_REC_SPACEPROB_OUTPUT]: {dims: [seqLen], data: Float32Array.from([0.0, 0.35, 0.0, 0.0, 0.0, 0.0]), dispose},
    }));
    const recSession1d = {
        run: recRun1d,
        release: vi.fn(),
        inputNames: ['x'],
        outputNames: [MANGA_REC_ARGMAX_OUTPUT, MANGA_REC_MAXPROB_OUTPUT, MANGA_REC_SPACEPROB_OUTPUT],
        inputMetadata: [{shape: [1, 3, 48, -1]}],
    };
    recognitor.session = recSession1d;
    mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
        results: await recognitor.run(canvas, [{x: 16, y: 12, width: 128, height: 40}], dict, 'per-box', {spaceRecovery: true}),
    }));
    await port.recognize('compact-ctc-1d', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', sourceLanguage: 'en', decodedImage: {naturalWidth: w, naturalHeight: h} as HTMLImageElement});
    expect(recRun1d).toHaveBeenCalledOnce();
    // Cover withDirectCropSource false branch (0x0 crop)
    let svc: any;
    mocks.recognize.mockImplementationOnce(function (this: any) { svc = this; return {results: []}; });
    await port.recognize('capture-crop-svc', {flatten: true, noCache: true, strategy: 'per-box', profile: 'image', decodedImage: {naturalWidth: w, naturalHeight: h} as HTMLImageElement});
    mocks.recognize.mockImplementationOnce(async () => ({results: []}));
    await svc.recognizeCropManga({width: 0, height: 0, getContext: () => null}, {flatten: true, noCache: true, strategy: 'per-box'});
    // Cover MangaDetection.run when pagePixelsForDetection is unset
    await svc.detector.run({width: 0, height: 0});
    await port.destroy();
});

describe('OCR 审计修复与附加契约（isOpaque / ocrConfidence / Tensor 释放 / ORT 独立会话 / 直读复用）', () => {
    it('createMangaOcrRuntime.recognize 附加不可枚举的 isOpaque 与 ocrConfidence 且不破坏 toEqual', async () => {
        const runtime = createMangaOcrRuntime(async () => ({
            recognize: vi.fn()
                .mockResolvedValueOnce({
                    isOpaque: true,
                    results: [
                        {text: 'Hello', confidence: 0.9, box: {x: 10, y: 10, width: 80, height: 20}},
                        {text: 'Bad', confidence: Number.NaN, box: {x: 10, y: 40, width: 80, height: 20}},
                        {text: 'Out', confidence: 1.5, box: {x: 10, y: 70, width: 80, height: 20}},
                    ],
                    bubbles: [
                        {
                            bbox: {x0: 100, y0: 10, x1: 220, y1: 60},
                            results: [
                                {text: 'World', confidence: 0.7, box: {x: 110, y: 20, width: 80, height: 20}},
                                {text: 'Neg', confidence: -0.2, box: {x: 110, y: 42, width: 40, height: 12}},
                            ],
                        },
                    ],
                })
                .mockResolvedValueOnce({
                    results: [{text: 'Only invalid', confidence: Number.POSITIVE_INFINITY, box: {x: 10, y: 10, width: 80, height: 20}}],
                }),
            destroy: vi.fn(async () => undefined),
        }));

        const regions = await runtime.recognize('img-1', 'en', 300, 200, undefined, undefined, undefined, 'image');
        expect(Object.keys(regions)).not.toContain('isOpaque');
        expect(Object.keys(regions)).not.toContain('ocrConfidence');
        expect((regions as {isOpaque?: boolean}).isOpaque).toBe(true);
        expect((regions as {ocrConfidence?: number}).ocrConfidence).toBeCloseTo(0.8, 6);
        expect(Object.getOwnPropertyDescriptor(regions, 'isOpaque')?.enumerable).toBe(false);
        expect(Object.getOwnPropertyDescriptor(regions, 'ocrConfidence')?.enumerable).toBe(false);

        const noMeta = await runtime.recognize('img-2', 'en', 300, 200, undefined, undefined, undefined, 'image');
        expect('isOpaque' in noMeta).toBe(false);
        expect('ocrConfidence' in noMeta).toBe(false);
        await runtime.dispose();
    });

    it('非紧凑直读输出 Tensor 与检测输出 Tensor 在 finally 释放，seqLen=0 不越界，末句点与 crop 消失分支安全处理', async () => {
        const {MANGA_REC_ARGMAX_OUTPUT, MANGA_REC_MAXPROB_OUTPUT, MANGA_REC_SPACEPROB_OUTPUT} = await import('@/src/features/image-translation/ocr/mangaRecognitionShapes');
        const w = 160, h = 64;
        const pixels = new Uint8ClampedArray(w * h * 4);
        // 恒色浅底 + 彩色深墨 + 右下角贴边小句点（触发非恒色中性边 + findClippedTerminalPeriodEvidence）
        for (let i = 0; i < pixels.length; i += 4) pixels.set([250, 250, 250, 255], i);
        // 文本框 [16..112, 8..56] -> 96x48 (1:1)，文字墨迹在 [24..94]（x_rel 8..78），右端 [105..111, 48..55] 放 7x8 句点贴右底边
        for (let y = 16; y < 44; y++) for (let x = 24; x < 95; x++) if ((x - 24) % 10 < 5) pixels.set([10, 20, 120, 255], (y * w + x) * 4);
        for (let y = 48; y < 56; y++) for (let x = 105; x < 112; x++) pixels.set([10, 20, 120, 255], (y * w + x) * 4);

        const origCreate = vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation((() => {
            const c = origCreate('canvas');
            mocks.contexts.at(-1).getImageData.mockReturnValue({data: pixels});
            return c;
        }) as typeof document.createElement);

        const detDispose = vi.fn();
        const detData = new Float32Array(224 * 224).fill(0);
        const detSession = {
            run: vi.fn(async () => ({probability: {dims: [1, 1, 224, 224], data: detData, dispose: detDispose}})),
            release: vi.fn(async () => undefined),
            outputNames: ['probability'],
        };
        const recSession = {
            run: vi.fn(),
            release: vi.fn(async () => undefined),
            inputNames: ['x'],
            outputNames: ['out'],
            inputMetadata: [{shape: [-1, 3, 48, -1]}],
        };
        mocks.sessions = [detSession, recSession];
        mocks.detectionRun.mockImplementationOnce(async function (this: any) {
            await this.session.run({x: {type: 'float32', dims: [1, 3, 224, 224]}});
            return [];
        });

        const port = await createBrowserMangaOcr();
        const recognitor = mocks.recognitors.at(-1);
        const dict = Array.from({length: 438}, (_, idx) => idx === 0 || idx === 437 ? '' : `c${idx}`);
        dict[1] = 'H';
        dict[2] = 'i';
        recognitor.options.charactersDictionary = dict;

        // 1. 非紧凑直读：末字母贴近右缘无内部空格歧义时触发 refineDirectRow 补回句点，并释放 output Tensor
        const recDispose = vi.fn();
        const T = 12, C = 438;
        const logits = new Float32Array(T * C);
        for (let t = 0; t < T; t++) logits[t * C] = 0.99;
        logits[6 * C] = 0; logits[6 * C + 1] = 0.99; // H
        logits[8 * C] = 0; logits[8 * C + 2] = 0.99; // i（lastCharacterX = 68 <= previousInkEnd = 78 且距右缘 28 <= 56）
        recognitor.runInference = vi.fn(async () => ({dims: [1, T, C] as const, data: logits, dispose: recDispose}));
        mocks.recognize.mockImplementationOnce(async function (this: any, canvas: unknown) {
            await this.detector.run(canvas);
            return {results: await recognitor.run(canvas, [{x: 16, y: 8, width: 96, height: 48}], dict, 'per-box', {spaceRecovery: true})};
        });
        const periodPage = await port.recognize('terminal-period', {
            flatten: true, noCache: true, strategy: 'per-box', profile: 'image',
            decodedImage: {naturalWidth: w, naturalHeight: h} as HTMLImageElement,
        });
        expect(detDispose).toHaveBeenCalledOnce();
        expect(recDispose).toHaveBeenCalledOnce();
        expect(periodPage.results[0]?.text).toBe('Hi.');

        // 2. 非紧凑直读 seqLen === 0 与推理期间 box 退化导致 extractResizedDirectCropRgba 返回 undefined
        const zeroDispose = vi.fn();
        recognitor.runInference = vi.fn(async () => ({dims: [1, 0, C] as const, data: new Float32Array(0), dispose: zeroDispose}));
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, [{x: 16, y: 8, width: 96, height: 48}], dict, 'per-box', {spaceRecovery: true, minimumConfidence: 0}),
        }));
        const zeroPage = await port.recognize('seq-zero-dense', {
            flatten: true, noCache: true, strategy: 'per-box', profile: 'image',
            decodedImage: {naturalWidth: w, naturalHeight: h} as HTMLImageElement,
        });
        expect(zeroDispose).toHaveBeenCalledOnce();
        expect(zeroPage.results[0]?.text).toBe('');

        const mutableBox = {x: 16, y: 8, width: 96, height: 48};
        const mutateDispose = vi.fn();
        recognitor.runInference = vi.fn(async () => {
            mutableBox.width = 0;
            return {dims: [1, T, C] as const, data: logits, dispose: mutateDispose};
        });
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, [mutableBox], dict, 'per-box', {spaceRecovery: true}),
        }));
        const missingCropPage = await port.recognize('crop-vanished', {
            flatten: true, noCache: true, strategy: 'per-box', profile: 'image',
            decodedImage: {naturalWidth: w, naturalHeight: h} as HTMLImageElement,
        });
        expect(mutateDispose).toHaveBeenCalledOnce();
        expect(missingCropPage.results[0]?.text).toBe('Hi');

        // 3. 紧凑输出 seqLen === 0
        const compactDispose = vi.fn();
        recognitor.session = {
            run: vi.fn(async () => ({
                [MANGA_REC_ARGMAX_OUTPUT]: {dims: [1, 0], data: new BigInt64Array(0), dispose: compactDispose},
                [MANGA_REC_MAXPROB_OUTPUT]: {dims: [1, 0], data: new Float32Array(0), dispose: compactDispose},
                [MANGA_REC_SPACEPROB_OUTPUT]: {dims: [1, 0], data: new Float32Array(0), dispose: compactDispose},
            })),
            release: vi.fn(),
            inputNames: ['x'],
            outputNames: [MANGA_REC_ARGMAX_OUTPUT, MANGA_REC_MAXPROB_OUTPUT, MANGA_REC_SPACEPROB_OUTPUT],
            inputMetadata: [{shape: [-1, 3, 48, -1]}],
        };
        mocks.recognize.mockImplementationOnce(async (canvas: unknown) => ({
            results: await recognitor.run(canvas, [{x: 16, y: 8, width: 96, height: 48}], dict, 'per-box', {spaceRecovery: true, minimumConfidence: 0}),
        }));
        const compactZeroPage = await port.recognize('seq-zero-compact', {
            flatten: true, noCache: true, strategy: 'per-box', profile: 'image',
            decodedImage: {naturalWidth: w, naturalHeight: h} as HTMLImageElement,
        });
        expect(compactDispose).toHaveBeenCalledTimes(3);
        expect(compactZeroPage.results[0]?.text).toBe('');
        await port.destroy();
    });

    it('冷启动缓存 en-v5-int8 .ort 时不降级 .onnx 检测会话，且 _createSession 按模型缓冲独立路由 WASM/WebGPU', async () => {
        const sdk = await import('ppu-paddle-ocr/web');
        const proto = sdk.PaddleOcrService.prototype as unknown as {_createSession?: (data: Uint8Array) => Promise<unknown>};
        const baseCreate = vi.fn(async () => ({run: vi.fn(), release: vi.fn(), outputNames: ['out']}));
        proto._createSession = baseCreate;
        try {
            mocks.gpu.mockResolvedValue({available: true, f16: true});
            mocks.cpuCreate.mockReset();
            const makeOrtBuf = () => {
                const buf = new ArrayBuffer(16);
                new Uint8Array(buf).set([0x14, 0x00, 0x00, 0x00, 0x4f, 0x52, 0x54, 0x4d]);
                return buf;
            };
            const detOnnxBuf = new ArrayBuffer(16);
            const recOrtBuf = makeOrtBuf();
            const detSession = {run: vi.fn(), release: vi.fn(async () => undefined), outputNames: ['out']};
            const recSession = {run: vi.fn(), release: vi.fn(async () => undefined), outputNames: ['out']};
            mocks.sessions = [detSession, recSession];
            mocks.assetsForLang.mockResolvedValueOnce({
                detection: detOnnxBuf,
                recognition: recOrtBuf,
                charactersDictionary: new TextEncoder().encode('\nA\n').buffer,
                selectedModel: {id: 'en-v5-int8'},
            });
            const wasmCreated = {run: vi.fn(), release: vi.fn(), outputNames: ['out']};
            mocks.cpuCreate.mockResolvedValueOnce(wasmCreated);
            const port = await createBrowserMangaOcr(undefined, undefined, undefined, 'en');
            let createdService: any;
            mocks.recognize.mockImplementationOnce(function (this: any) { createdService = this; return {results: []}; });
            await port.recognize('capture-ort-svc', {flatten: true, noCache: true, strategy: 'per-box', sourceLanguage: 'en'});
            const detS = await createdService._createSession(new Uint8Array(detOnnxBuf));
            const recS = await createdService._createSession(new Uint8Array(recOrtBuf));
            expect(detS).toBeDefined();
            expect(recS).toBe(wasmCreated);
            // 传入的 initialSession 保持 WebGPU（仅 detIsOrt 才降级 initialSession）
            expect(mocks.options.mock.calls.at(-1)?.[0]?.session?.executionProviders).toEqual([
                {name: 'webgpu', preferredLayout: 'NCHW', validationMode: 'wgpuOnly'},
                'wasm',
            ]);
            expect(baseCreate).toHaveBeenCalledOnce();
            expect(mocks.cpuCreate).toHaveBeenCalledWith(expect.any(Uint8Array), expect.objectContaining({executionProviders: ['wasm'], graphOptimizationLevel: 'all'}));
            await port.destroy();
        } finally {
            delete proto._createSession;
        }
    });

    it('MangaDetection.preprocessDetection 在局部裁图路径复用 activeRecognitionPixels，并覆盖 naturalWidth=0 回退与同尺寸瓦片跳过重分配', async () => {
        const sdk = await import('ppu-paddle-ocr/web');
        const detBase = sdk.DetectionService.prototype as unknown as {preprocessDetection?: (canvas: {width: number; height: number}) => Promise<unknown>};
        const preFallback = vi.fn(async (canvas: {width: number; height: number}) => ({
            tensor: new Float32Array(3 * 32 * 32), width: 32, height: 32, resizeRatio: 1, originalWidth: canvas.width, originalHeight: canvas.height,
        }));
        detBase.preprocessDetection = preFallback;
        try {
            const w = 64, h = 32;
            const cropPixels = new Uint8ClampedArray(w * h * 4).fill(200);
            for (let i = 3; i < cropPixels.length; i += 4) cropPixels[i] = 255;
            const origCreate = vi.mocked(document.createElement).getMockImplementation()!;
            vi.mocked(document.createElement).mockImplementation((() => {
                const c = origCreate('canvas');
                mocks.contexts.at(-1).getImageData.mockReturnValue({data: cropPixels});
                return c;
            }) as typeof document.createElement);
            mocks.sessions = [{run: vi.fn(), release: vi.fn(), outputNames: ['probability']}, {run: vi.fn(), release: vi.fn(), outputNames: ['out']}];
            const port = await createBrowserMangaOcr();
            let svc: any;
            mocks.recognize.mockImplementationOnce(function (this: any) { svc = this; return {results: []}; });
            // naturalWidth/naturalHeight 为 0 时回退 width/height
            await port.recognize('zero-natural', {
                flatten: true, noCache: true, strategy: 'per-box', profile: 'image',
                decodedImage: {naturalWidth: 0, naturalHeight: 0, width: w, height: h} as HTMLImageElement,
            });
            expect(mocks.canvases[0].width).toBe(0); // disposed in finally

            // recognizeCropManga 下 activeDetectionPixels 未设，preprocessDetection 复用 activeRecognitionPixels（且非匹配画布回退 basePreprocess）
            const cropCanvas = {width: w, height: h, getContext: () => ({getImageData: () => ({data: cropPixels})})} as unknown as OffscreenCanvas;
            const otherCanvas = {width: w, height: h} as unknown as OffscreenCanvas;
            mocks.recognize.mockImplementationOnce(async function (this: any, target: any) {
                const reused = await this.detector.preprocessDetection(target);
                expect(reused.resizeRatio).toBe(1);
                expect(reused.originalWidth).toBe(w);
                await this.detector.preprocessDetection(otherCanvas);
                return {results: []};
            });
            await svc.recognizeCropManga(cropCanvas, {flatten: true, noCache: true, strategy: 'per-box'});
            expect(preFallback).toHaveBeenCalledOnce();

            // 多瓦片同尺寸跳过 tileCanvas.width/height 重复赋值
            const tileW = 2400, tileH = 200;
            const tilePixels = new Uint8ClampedArray(tileW * tileH * 4).fill(255);
            let widthSets = 0;
            vi.mocked(document.createElement).mockImplementation((() => {
                const c = origCreate('canvas');
                mocks.contexts.at(-1).getImageData.mockReturnValue({data: tilePixels});
                let curW = 0;
                Object.defineProperty(c, 'width', {
                    get() { return curW; },
                    set(v: number) { if (v > 0) widthSets++; curW = v; },
                    configurable: true,
                });
                return c;
            }) as typeof document.createElement);
            mocks.recognize.mockResolvedValue({results: []});
            await port.recognize('same-dim-tiles', {
                flatten: true, noCache: true, strategy: 'per-box', profile: 'image',
                decodedImage: {naturalWidth: tileW, naturalHeight: tileH} as HTMLImageElement,
            });
            // 主画布 1 次 + 瓦片画布首次 1 次（第二块同为 1536x200 跳过重分配）
            expect(widthSets).toBe(2);
            await port.destroy();
        } finally {
            delete detBase.preprocessDetection;
        }
    });

    it('createWorkerMangaOcr SVG 栅格化在 naturalWidth/naturalHeight 为 0 时回退 width/height', async () => {
        mocks.workerPrepare.mockResolvedValue(undefined);
        mocks.workerRequest.mockImplementationOnce(async (_msg: unknown, _sig: unknown, _prog: unknown, _t: unknown, materialize: () => Promise<unknown>) => {
            await materialize();
            return {results: []};
        });
        const svgImg = {naturalWidth: 0, naturalHeight: 0, width: 180, height: 90} as unknown as HTMLImageElement;
        await mangaOcrRuntime.recognize('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'en', 180, 90, undefined, undefined, svgImg, 'image');
        expect(mocks.contexts.at(-1)?.drawImage).toHaveBeenCalledWith(svgImg, 0, 0);
        await mangaOcrRuntime.dispose();
    });
});


