vi.mock('@/src/shared/onnx/resources', async original => ({...await original<any>(), paceLocalInference: mocks.pace}));
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
const mocks=vi.hoisted(()=>({gpu:vi.fn(),load:vi.fn(),inpaintCached:vi.fn(),background:vi.fn(),create:vi.fn(),run:vi.fn(),release:vi.fn(),tensor:vi.fn(),tensorDispose:vi.fn(),outputDispose:vi.fn(),workerPrepare:vi.fn(),workerRequest:vi.fn(),workerRelease:vi.fn(),pace:vi.fn((operation:()=>Promise<unknown>)=>operation()),wasm:{numThreads:0,wasmPaths:undefined as unknown,proxy:true}}));
vi.mock('@/src/features/image-translation/runtime/offscreen/mangaOcrAssets',async original=>({...await original<any>(),loadMangaInpaintAsset:mocks.load,isMangaInpaintAssetCached:mocks.inpaintCached}));
vi.mock('@/src/shared/onnx/webgpu',()=>({probeWebGpu:mocks.gpu}));
vi.mock('@/src/features/image-translation/rendering/mangaRendering',()=>({mangaRegionBackground:mocks.background}));
vi.mock('onnxruntime-web/webgpu',()=>({env:{wasm:mocks.wasm},InferenceSession:{create:mocks.create},Tensor:class{constructor(...args:unknown[]){mocks.tensor(...args)}dispose=mocks.tensorDispose;}}));
vi.mock('@/src/features/image-translation/runtime/offscreen/mangaInferenceClient',async original=>({...await original<any>(),mangaInferenceClient:{prepare:mocks.workerPrepare,request:mocks.workerRequest,release:mocks.workerRelease}}));
import {applyMangaPatch,createBrowserMangaInpainter,createMangaInpaintingRuntime,createMangaPatch,mangaInpaintingRuntime} from '@/src/features/image-translation/inpainting/mangaInpainting';
import {mangaMaskBoxes} from '@/src/features/image-translation/mangaPatchResult';
import {planMangaAlphaProtection} from '@/src/features/image-translation/inpainting/mangaAlphaProtection';
import {createOffscreenMessageListener} from '@/src/app/offscreen/messageRouter';
import {withMangaModelRemoval} from '@/src/features/image-translation/runtime/offscreen/mangaOcrAssets';
import {rotatedSpineFixture} from './helpers/rotatedSpineFixture';
const region={text:'Hello world',fontSize:20,bbox:{x0:30,y0:30,x1:90,y1:70}};
const pixels=()=>new Uint8ClampedArray(128*128*4).fill(255);
const zero=(patch:{width:number;height:number})=>new Float32Array(patch.width*patch.height*3);
const deferred=<T,>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};};
const tick=async()=>{for(let i=0;i<6;i++)await Promise.resolve();};
const gradientPixels=()=>{const result=pixels();for(let y=0;y<128;y++)for(let x=0;x<128;x++)result.set([40+x,50+y,80+Math.round((x+y)/2),255],(y*128+x)*4);return result;};

function flatTitleFixture(){
    const fixture=JSON.parse(readFileSync(new URL('./fixtures/image-translation/flat-title-source.json',import.meta.url),'utf8'));
    const source=new Uint8ClampedArray(gunzipSync(readFileSync(new URL('./fixtures/image-translation/flat-title-source.rgba.gz',import.meta.url))));
    const digest=(value:Uint8Array|Uint8ClampedArray)=>createHash('sha256').update(value).digest('hex');
    expect(digest(readFileSync(new URL('./fixtures/manga-structures/multisize-margin-callouts.png',import.meta.url)))).toBe(fixture.sourcePngSha256);
    expect(digest(source)).toBe(fixture.rgbaSha256);
    return {fixture,source};
}
it('双页右段的完整贴边字形不应因合段而把已知底色重新交给模型',async()=>{
    const base=new URL('./fixtures/image-translation/paragraph-boundary/',import.meta.url),manifest=JSON.parse(readFileSync(new URL('manifest.json',base),'utf8'));
    const source=new Uint8ClampedArray(gunzipSync(readFileSync(new URL(manifest.file,base)))),digest=(data:Uint8Array|Uint8ClampedArray)=>createHash('sha256').update(new Uint8Array(data.buffer,data.byteOffset,data.byteLength)).digest('hex');
    expect(digest(source)).toBe(manifest.rgbaSha256);
    const items=manifest.page.results.filter((item:{text:string})=>['THE STORY CONTINUES','ON THE OTHER SIDE'].includes(item.text));
    expect(items).toHaveLength(2);
    const sourceBoxes=items.map((item:{box:{x:number;y:number;width:number;height:number}})=>({x0:item.box.x,y0:item.box.y,x1:item.box.x+item.box.width,y1:item.box.y+item.box.height}));
    const joined={text:'THE STORY CONTINUES ON THE OTHER SIDE',fontSize:25,sourceBoxes,bbox:{x0:903,y0:351,x1:1347,y1:440}};
    const port={run:vi.fn(async(patch:{width:number;height:number})=>zero(patch)),release:vi.fn()},create=vi.fn(async()=>port),runtime=createMangaInpaintingRuntime(create);
    try{
        const output=await runtime.repair(source,manifest.width,manifest.height,[joined],undefined,undefined,undefined,[{uniform:false,color:'rgb(243,237,217)'}]);
        expect(create).not.toHaveBeenCalled();expect(digest(source)).toBe(manifest.rgbaSha256);
        const expected=source.slice();
        for(const box of mangaMaskBoxes(joined,manifest.width,manifest.height))for(let y=box.y0;y<box.y1;y++)for(let x=box.x0;x<box.x1;x++)expected.set([243,237,217,255],(y*manifest.width+x)*4);
        expect(digest(output)).toBe(digest(expected));
    }finally{await runtime.dispose();}
});
it('紧贴原字的背景采样不能让已完整证明的纯色标题进入模型并产生色带',async()=>{
    const {fixture,source}=flatTitleFixture();
    const snapshot=source.slice(),port={run:vi.fn(async(patch:{width:number;height:number})=>zero(patch)),release:vi.fn()},create=vi.fn(async()=>port),runtime=createMangaInpaintingRuntime(create);
    try{
        const result=await runtime.repair(source,fixture.width,fixture.height,[fixture.region],undefined,undefined,undefined,[{uniform:false,color:'rgb(238,234,213)'}]);
        expect(create).not.toHaveBeenCalled();expect(source).toEqual(snapshot);
        const [mask]=mangaMaskBoxes(fixture.region,fixture.width,fixture.height);
        for(let y=0;y<fixture.height;y++)for(let x=0;x<fixture.width;x++){
            const at=(y*fixture.width+x)*4;
            expect(Array.from(result.slice(at,at+4))).toEqual(x>=mask.x0&&x<mask.x1&&y>=mask.y0&&y<mask.y1?fixture.background:Array.from(snapshot.slice(at,at+4)));
        }
    }finally{await runtime.dispose();}
});

it('纯色字形页不等待其他页面的模型队列，取消仍撤回结果',async()=>{
    const {fixture,source}=flatTitleFixture(),pending=deferred<Float32Array>(),port={run:vi.fn((_patch:{width:number;height:number})=>pending.promise),release:vi.fn()},runtime=createMangaInpaintingRuntime(async()=>port);
    const first=runtime.repair(pixels(),128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'#fff'}]);
    await tick();expect(port.run).toHaveBeenCalledOnce();
    const result=await runtime.repair(source,fixture.width,fixture.height,[fixture.region],undefined,undefined,undefined,[{uniform:false,color:'#fff'}]);
    expect(Array.from(result.slice((10*fixture.width+10)*4,(10*fixture.width+10)*4+4))).toEqual(fixture.background);
    const controller=new AbortController();controller.abort();
    await expect(runtime.repair(source,fixture.width,fixture.height,[fixture.region],controller.signal,undefined,undefined,[{uniform:false,color:'#fff'}])).rejects.toMatchObject({name:'AbortError'});
    expect(port.run).toHaveBeenCalledOnce();pending.resolve(zero(port.run.mock.calls[0][0]));await first;await runtime.dispose();
});

it('一个区域的物理行须全部证明，单行混色时整组保留原始模型输入',async()=>{
    const {fixture,source}=flatTitleFixture(),width=fixture.width*2,height=fixture.height,input=new Uint8ClampedArray(source.length*2);
    for(let y=0;y<height;y++)for(let copy=0;copy<2;copy++)input.set(source.slice(y*fixture.width*4,(y+1)*fixture.width*4),(y*width+copy*fixture.width)*4);
    input.set([255,0,0,255],(20*width+fixture.width+200)*4);
    const a=fixture.region.bbox,b={...a,x0:a.x0+fixture.width,x1:a.x1+fixture.width};
    const combined={...fixture.region,bbox:{...a,x1:b.x1},sourceBoxes:[a,b]},original=input.slice();
    const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},runtime=createMangaInpaintingRuntime(async()=>port);
    try{
        await runtime.repair(input,width,height,[combined],undefined,undefined,undefined,[{uniform:false,color:'#fff'}]);
        expect(port.run).toHaveBeenCalledOnce();expect(port.run.mock.calls[0][0]).toEqual(createMangaPatch(original,width,height,combined).patch);expect(input).toEqual(original);
    }finally{await runtime.dispose();}
});

/** 与按矩形投影的实现独立：逐个输出格检查源面积相交，并核对色彩积分和补齐边界。 */
function assertPatchFootprints(input:Uint8ClampedArray,width:number,height:number,candidate:Parameters<typeof createMangaPatch>[3],mapping:ReturnType<typeof createMangaPatch>) {
    const {patch,left,top,sourceWidth,sourceHeight,contentWidth,contentHeight}=mapping,count=patch.width*patch.height;
    expect(contentWidth).toBeLessThanOrEqual(sourceWidth);expect(contentHeight).toBeLessThanOrEqual(sourceHeight);
    expect(Math.max(patch.width,patch.height)).toBeLessThanOrEqual(512);
    expect(patch.width%64).toBe(0);expect(patch.height%64).toBe(0);
    const boxes=mangaMaskBoxes(candidate,width,height),sum=[0,0,0],original=[0,0,0];
    let maskErrors=0,paddingErrors=0,identityErrors=0,invalidColors=0;
    const reflect=(index:number,length:number)=>{while(index<0||index>=length)index=index<0?-index-1:2*length-index-1;return index;};
    for(let y=0;y<patch.height;y++)for(let x=0;x<patch.width;x++){
        const cx=reflect(x,contentWidth),cy=reflect(y,contentHeight),index=y*patch.width+x;
        const x0=left+cx*sourceWidth/contentWidth,x1=left+(cx+1)*sourceWidth/contentWidth;
        const y0=top+cy*sourceHeight/contentHeight,y1=top+(cy+1)*sourceHeight/contentHeight;
        const expectedMask=x<contentWidth&&y<contentHeight?Number(boxes.some(box=>x0<box.x1&&box.x0<x1&&y0<box.y1&&box.y0<y1)):0;
        if(patch.mask[index]!==expectedMask)maskErrors++;
        for(let channel=0;channel<3;channel++){
            const value=patch.image[channel*count+index];if(!Number.isFinite(value)||value<0||value>1)invalidColors++;
            if(x<contentWidth&&y<contentHeight)sum[channel]+=value;
            if(x>=contentWidth||y>=contentHeight){if(value!==patch.image[channel*count+cy*patch.width+cx])paddingErrors++;}
            else if(contentWidth===sourceWidth&&contentHeight===sourceHeight)
                if(Math.round(value*255)!==input[((top+y)*width+left+x)*4+channel])identityErrors++;
        }
    }
    expect({maskErrors,paddingErrors,identityErrors,invalidColors}).toEqual({maskErrors:0,paddingErrors:0,identityErrors:0,invalidColors:0});
    for(let y=top;y<top+sourceHeight;y++)for(let x=left;x<left+sourceWidth;x++)for(let channel=0;channel<3;channel++)
        original[channel]+=input[(y*width+x)*4+channel]/255;
    for(let channel=0;channel<3;channel++)expect(sum[channel]/(contentWidth*contentHeight)).toBeCloseTo(original[channel]/(sourceWidth*sourceHeight),7);
}
beforeEach(()=>{vi.useFakeTimers();vi.clearAllMocks();vi.stubGlobal('WebAssembly',{...WebAssembly,Suspending:function(){},promising:function(){}});mocks.gpu.mockResolvedValue({available:false,info:''});mocks.load.mockResolvedValue(new ArrayBuffer(1));mocks.inpaintCached.mockResolvedValue(false);mocks.background.mockReturnValue({uniform:false,color:'rgb(255,255,255)'});mocks.release.mockResolvedValue(undefined);mocks.create.mockResolvedValue({run:mocks.run,release:mocks.release});mocks.run.mockResolvedValue({inpainted:{data:new Float32Array([0.25]),dispose:mocks.outputDispose}});vi.stubGlobal('chrome',{runtime:{getURL:(p:string)=>'chrome-extension://test'+p}});
    mocks.workerPrepare.mockReset().mockResolvedValue(undefined);mocks.workerRequest.mockReset().mockImplementation(async(message,_signal,_notify,_inputFactory,materialize)=>{const actual=materialize?await materialize():message;return zero(actual.patch);});mocks.workerRelease.mockReset().mockResolvedValue(undefined);
});
afterEach(async()=>{await mangaInpaintingRuntime.dispose().catch(()=>undefined);vi.clearAllTimers();vi.useRealTimers();vi.unstubAllGlobals();vi.restoreAllMocks();});
describe('漫画局部神经修补',()=>{
    it('旋转标签恢复精确逐列底色，默认保留源缓冲，显式独占时就地写入并通知绘制方',async()=>{
        const f=rotatedSpineFixture(),before=f.pixels.slice(),create=vi.fn(),signal=vi.fn();
        const runtime=createMangaInpaintingRuntime(create);
        const backgrounds=[{uniform:true,color:'rgb(32,34,49)'}];
        const copied=await runtime.repair(f.pixels,f.width,f.height,[f.region],undefined,undefined,undefined,backgrounds,{onRotatedLabelRestored:signal});
        expect(copied).toEqual(f.background);expect(copied).not.toBe(f.pixels);expect(f.pixels).toEqual(before);expect(create).not.toHaveBeenCalled();
        expect(signal).toHaveBeenCalledExactlyOnceWith(0);expect(backgrounds[0].uniform).toBe(true);
        signal.mockClear();
        const owned=f.pixels.slice();
        const inPlace=await runtime.repair(owned,f.width,f.height,[f.region],undefined,undefined,undefined,backgrounds,{reuseUniformPixels:true,onRotatedLabelRestored:signal});
        expect(inPlace).toBe(owned);expect(inPlace).toEqual(f.background);expect(signal).toHaveBeenCalledExactlyOnceWith(0);
        // 增加一个无法核对的静区像素，原近似均匀快路径仍完整可用。
        f.pixels[f.offset(40,12)]++;
        signal.mockClear();
        expect(await runtime.repair(f.pixels,f.width,f.height,[f.region],undefined,undefined,undefined,backgrounds,{reuseUniformPixels:true,onRotatedLabelRestored:signal})).toBe(f.pixels);
        expect(signal).not.toHaveBeenCalled();expect(create).not.toHaveBeenCalled();
        await runtime.dispose();
    });
    it('混排时只让复杂区域进入模型，旋转标签仍按原像素恢复',async()=>{
        const f=rotatedSpineFixture(),other={text:'OTHER',fontSize:12,bbox:{x0:68,y0:56,x1:84,y1:68}};
        for(let y=50;y<76;y++)for(let x=63;x<90;x++)f.pixels.set([(x+y)%2*255,10,40,255],f.offset(x,y));
        const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},restored=vi.fn();
        const runtime=createMangaInpaintingRuntime(async()=>port);
        const result=await runtime.repair(f.pixels,f.width,f.height,[f.region,other],undefined,undefined,undefined,
            [{uniform:true,color:'#1e222f'},{uniform:false,color:'#ffffff'}],{onRotatedLabelRestored:restored});
        expect(port.run).toHaveBeenCalledOnce();expect(restored).toHaveBeenCalledExactlyOnceWith(0);
        for(let y=14;y<69;y++){
            expect(result.subarray(f.offset(29,y),f.offset(56,y))).toEqual(f.background.subarray(f.offset(29,y),f.offset(56,y)));
        }
        await runtime.dispose();
    });
    it('完整验证的渐变直接恢复原背景，默认不改源缓冲、独占选项就地复用且不初始化模型',async()=>{
        const clean=gradientPixels(),input=clean.slice();
        for(let y=35;y<65;y++)for(let x=35;x<85;x++)input.set([0,0,0,255],(y*128+x)*4);
        const original=input.slice(),create=vi.fn(),preparing=vi.fn(),runtime=createMangaInpaintingRuntime(create);
        const result=await runtime.repair(input,128,128,[region],undefined,preparing,undefined,[{uniform:false,color:'rgb(128,128,128)'}]);
        expect(result).not.toBe(input);expect(input).toEqual(original);expect(create).not.toHaveBeenCalled();expect(preparing).not.toHaveBeenCalled();
        const owned=original.slice();
        const reused=await runtime.repair(owned,128,128,[region],undefined,preparing,undefined,[{uniform:false,color:'rgb(128,128,128)'}],{reuseUniformPixels:true});
        expect(reused).toBe(owned);expect(reused).toEqual(result);
        const boxes=mangaMaskBoxes(region,128,128);let maxError=0,outsideChanges=0;
        for(let y=0;y<128;y++)for(let x=0;x<128;x++)for(let channel=0;channel<4;channel++){
            const at=(y*128+x)*4+channel;
            if(boxes.some(b=>x>=b.x0&&x<b.x1&&y>=b.y0&&y<b.y1))maxError=Math.max(maxError,Math.abs(result[at]-clean[at]));
            else if(result[at]!==original[at])outsideChanges++;
        }
        expect(maxError).toBeLessThanOrEqual(1);expect(outsideChanges).toBe(0);expect(vi.getTimerCount()).toBe(0);await runtime.dispose();
    });
    it('另一页模型仍在运行时，渐变页无需排队；与均匀区域混排不新增模型工作',async()=>{
        const native=deferred<Float32Array>(),port={run:vi.fn((_patch:{width:number;height:number})=>native.promise),release:vi.fn()},create=vi.fn(async()=>port),runtime=createMangaInpaintingRuntime(create);
        const first=runtime.repair(pixels(),128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'#fff'}]);
        await tick();expect(port.run).toHaveBeenCalledOnce();
        const empty={...region,sourceBoxes:[]},input=gradientPixels();
        const fast=await runtime.repair(input,128,128,[region,empty],undefined,undefined,undefined,[{uniform:false,color:'#fff'},{uniform:true,color:'#fff'}]);
        expect(fast).not.toBe(input);expect(port.run).toHaveBeenCalledOnce();
        native.resolve(zero(port.run.mock.calls[0][0]));await first;await runtime.dispose();
    });
    it('同页渐变与真实纹理分开处理，只有纹理进入模型并保持其原始输入',async()=>{
        const input=gradientPixels(),first={...region,fontSize:10,bbox:{x0:10,y0:10,x1:40,y1:30}},second={...region,fontSize:10,bbox:{x0:90,y0:80,x1:110,y1:110}};
        for(let y=76;y<115;y++)for(let x=86;x<115;x++){const value=(x+y)%2*255;input.set([value,value,value,255],(y*128+x)*4);}
        const original=input.slice(),port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},runtime=createMangaInpaintingRuntime(async()=>port);
        const result=await runtime.repair(input,128,128,[first,second],undefined,undefined,undefined,[{uniform:false,color:'#fff'},{uniform:false,color:'#fff'}]);
        expect(port.run).toHaveBeenCalledOnce();expect(input).toEqual(original);
        expect(result[(95*128+100)*4]).toBe(0);expect(result[(20*128+20)*4]).toBe(60);
        await runtime.dispose();
    });
    it('未修改的同色区域和没有清字蒙版的补绘不需要模型，已取消的渐变页不发布结果',async()=>{
        const create=vi.fn(),runtime=createMangaInpaintingRuntime(create),input=gradientPixels();
        expect(await runtime.repair(input,128,128,[{...region,sourceBoxes:[]}],undefined,undefined,undefined,[{uniform:false,color:'#fff'}])).toEqual(input);
        const controller=new AbortController();controller.abort();
        await expect(runtime.repair(input,128,128,[region],controller.signal,undefined,undefined,[{uniform:false,color:'#fff'}])).rejects.toMatchObject({name:'AbortError'});
        expect(create).not.toHaveBeenCalled();await runtime.dispose();
    });
    it.each([false,true])('共享全局保护在重叠的未知外周区域仍跳过全部RGBA，写入反序=%s',async reverse=>{
        const input=pixels(),other={...region,bbox:{x0:40,y0:40,x1:100,y1:80}};
        input.set([211,31,171,96],(50*128+50)*4);input.set([0,0,0,0],(50*128+51)*4);
        const [b]=mangaMaskBoxes(other,128,128);input[(50*128+b.x1)*4+3]=120;
        const original=input.slice(),regions=reverse?[other,region]:[region,other];
        const protection=planMangaAlphaProtection(input,128,128,regions)!;
        expect(protection).toBeDefined();expect(createMangaPatch(input,128,128,other).alpha).toBeUndefined();
        const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},runtime=createMangaInpaintingRuntime(async()=>port);
        const result=await runtime.repair(input,128,128,regions,undefined,undefined,undefined,undefined,{protection});
        // 两个邻近区域合并为单次 <=512×512 多掩码 LaMa 推理，同时严格跳过透明保护区 RGBA。
        expect(port.run).toHaveBeenCalledOnce();expect(input).toEqual(original);
        expect(result.slice((50*128+50)*4,(50*128+52)*4)).toEqual(original.slice((50*128+50)*4,(50*128+52)*4));
        expect(result[(50*128+54)*4]).toBe(0);await runtime.dispose();
    });
    it('默认 Worker 只修补复杂背景，转发补丁和进度，复用端口并空闲释放',async()=>{
        const input=pixels(),controller=new AbortController(),progress=vi.fn(),repairing=vi.fn();
        mocks.workerPrepare.mockImplementation(async(kind,_signal,notify)=>{
            expect(kind).toBe('inpaint');notify('preparing',25);notify('initializing');
        });
        mocks.workerRequest.mockImplementation(async(message,_signal,notify,_inputFactory,materialize)=>{
            const first=materialize?await materialize():message;
            notify('recognizing',75);notify('initializing');return zero(first.patch);
        });
        expect(await mangaInpaintingRuntime.repair(input,128,128,[region],controller.signal,progress,repairing,[{uniform:true,color:'#fff'}])).toEqual(input);
        expect(mocks.workerPrepare).not.toHaveBeenCalled();expect(mocks.workerRequest).not.toHaveBeenCalled();
        const result=await mangaInpaintingRuntime.repair(input,128,128,[region],controller.signal,progress,repairing,[{uniform:false,color:'#fff'}]);
        const patch=createMangaPatch(input,128,128,region).patch;
        expect(mocks.workerPrepare).toHaveBeenCalledWith('inpaint',controller.signal,expect.any(Function));
        expect(mocks.workerRequest).toHaveBeenCalledWith({type:'inpaint'},controller.signal,expect.any(Function),undefined,expect.any(Function));
        // 验证物化回调支持 CPU 重试重建独立补丁
        const materialize=mocks.workerRequest.mock.calls[0][4] as ()=>Promise<{type:'inpaint';patch:typeof patch}>;
        const rebuilt=await materialize();
        expect(rebuilt).toEqual({type:'inpaint',patch});
        expect(progress.mock.calls).toEqual([[],[25,false],[undefined,true],[75,false],[undefined,true]]);
        expect(repairing.mock.calls).toEqual([[0,1],[1,1]]);
        expect(Array.from(result.slice((35*128+35)*4,(35*128+35)*4+4))).toEqual([0,0,0,255]);
        expect(result.slice(0,128*4)).toEqual(input.slice(0,128*4));expect(input.every(value=>value===255)).toBe(true);
        await mangaInpaintingRuntime.repair(input,128,128,[region]);
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();expect(mocks.workerRequest).toHaveBeenLastCalledWith({type:'inpaint'},undefined,expect.any(Function),undefined,expect.any(Function));
        expect(mocks.load).not.toHaveBeenCalled();expect(mocks.create).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(179999);expect(mocks.workerRelease).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);expect(mocks.workerRelease).toHaveBeenCalledWith('inpaint');
        // 没有用户进度回调时，prepare / request 的阶段通知也应安全吸收。
        await mangaInpaintingRuntime.repair(input,128,128,[region]);expect(mocks.workerPrepare).toHaveBeenCalledTimes(2);
        await mangaInpaintingRuntime.dispose();expect(mocks.workerRelease.mock.calls).toEqual([['inpaint'],['inpaint']]);
    });

    it('默认 Worker 准备与推理失败后重新创建，释放错误不覆盖原错误',async()=>{
        mocks.workerPrepare.mockRejectedValueOnce(new Error('worker prepare failed'));
        await expect(mangaInpaintingRuntime.repair(pixels(),128,128,[region])).rejects.toThrow('worker prepare failed');
        expect(mocks.workerRequest).not.toHaveBeenCalled();expect(mocks.workerRelease).not.toHaveBeenCalled();
        mocks.workerRequest.mockRejectedValueOnce(new Error('worker inference failed'));
        mocks.workerRelease.mockRejectedValueOnce(new Error('worker release failed'));
        await expect(mangaInpaintingRuntime.repair(pixels(),128,128,[region])).rejects.toThrow('worker inference failed');
        expect(mocks.workerRelease).toHaveBeenCalledWith('inpaint');
        expect(await mangaInpaintingRuntime.repair(pixels(),128,128,[region])).toBeInstanceOf(Uint8ClampedArray);
        expect(mocks.workerPrepare).toHaveBeenCalledTimes(3);
        mocks.workerRelease.mockRejectedValueOnce(new Error('idle release failed'));
        await vi.advanceTimersByTimeAsync(180000);
        expect(await mangaInpaintingRuntime.repair(pixels(),128,128,[region])).toBeInstanceOf(Uint8ClampedArray);
        expect(mocks.workerPrepare).toHaveBeenCalledTimes(4);
    });

    it('默认 Worker 保留运行请求的 signal，取消后丢弃迟到补丁，排队取消不发送新请求',async()=>{
        const input=pixels(),controller=new AbortController(),queuedController=new AbortController();
        const patch=createMangaPatch(input,128,128,region).patch,pending=deferred<Float32Array>();
        mocks.workerRequest.mockReturnValueOnce(pending.promise);
        const first=mangaInpaintingRuntime.repair(input,128,128,[region],controller.signal);
        const cancelled=expect(first).rejects.toMatchObject({name:'AbortError'});
        await tick();expect(mocks.workerRequest).toHaveBeenCalledWith({type:'inpaint'},controller.signal,expect.any(Function),undefined,expect.any(Function));
        const queued=mangaInpaintingRuntime.repair(input,128,128,[region],queuedController.signal);
        const queuedCancelled=expect(queued).rejects.toMatchObject({name:'AbortError'});
        controller.abort();queuedController.abort();
        expect(mocks.workerRelease).not.toHaveBeenCalled();expect(mocks.workerRequest).toHaveBeenCalledOnce();
        pending.resolve(zero(patch));await cancelled;await queuedCancelled;
        expect(mocks.workerRelease).not.toHaveBeenCalled();expect(mocks.workerRequest).toHaveBeenCalledOnce();
        expect(input.every(value=>value===255)).toBe(true);
        expect(await mangaInpaintingRuntime.repair(input,128,128,[region])).toBeInstanceOf(Uint8ClampedArray);
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();
        await mangaInpaintingRuntime.dispose();expect(mocks.workerRelease).toHaveBeenCalledWith('inpaint');
    });

    it('当前区域取消立即丢弃补丁，不执行剩余区域，下一页复用暖模型',async()=>{
        const controller=new AbortController(),input=pixels(),progress=vi.fn();
        mocks.workerRequest.mockImplementationOnce(async()=>{controller.abort();throw new DOMException('cancelled','AbortError');});
        await expect(mangaInpaintingRuntime.repair(input,128,128,[region,region],controller.signal,undefined,progress)).rejects.toMatchObject({name:'AbortError'});
        expect(mocks.workerRequest).toHaveBeenCalledOnce();expect(mocks.workerRelease).not.toHaveBeenCalled();
        expect(progress.mock.calls).toEqual([[0,1]]);expect(input.every(value=>value===255)).toBe(true);
        await mangaInpaintingRuntime.repair(input,128,128,[region]);
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();expect(mocks.workerRequest).toHaveBeenCalledTimes(2);
    });

    it('浏览器修补按 COI 与共享内存选择高吞吐 WASM 线程，每次 run 都经过 pacer',async()=>{
        vi.stubGlobal('navigator',{hardwareConcurrency:8,deviceMemory:8});
        vi.stubGlobal('crossOriginIsolated',true);vi.stubGlobal('SharedArrayBuffer',class {});
        const port=await createBrowserMangaInpainter(),patch={image:new Float32Array(3),mask:new Float32Array(1),width:1,height:1};
        expect(mocks.wasm.numThreads).toBe(4);
        expect(mocks.wasm.wasmPaths).toEqual({mjs:'chrome-extension://test/fluent-read-ai/ort-wasm-simd-threaded.jspi.mjs',wasm:'chrome-extension://test/fluent-read-ai/ort-wasm-simd-threaded.jspi.wasm'});
        expect(await port.run(patch)).toEqual(new Float32Array([.25]));
        const failure=new Error('paced inference failed');mocks.run.mockRejectedValueOnce(failure);
        await expect(port.run(patch)).rejects.toBe(failure);
        expect(mocks.pace).toHaveBeenCalledTimes(2);expect(mocks.tensorDispose).toHaveBeenCalledTimes(4);
        await port.release();expect(mocks.release).toHaveBeenCalledOnce();
    });

    it('GPU 初始化失败改用 CPU，CPU 初始化失败和取消不继续重试',async()=>{
        mocks.gpu.mockResolvedValue({available:true,info:'hardware'});
        mocks.create.mockRejectedValueOnce(new Error('GPU init'));
        const port=await createBrowserMangaInpainter();
        expect(mocks.create.mock.calls.map(call=>call[1].executionProviders)).toEqual([
            [{name:'webgpu',preferredLayout:'NCHW',validationMode:'wgpuOnly'},'wasm'],
            ['wasm'],
        ]);
        await port.release();
        mocks.gpu.mockResolvedValue({available:false,info:''});mocks.create.mockRejectedValueOnce(new Error('CPU init'));
        await expect(createBrowserMangaInpainter()).rejects.toThrow('CPU init');expect(mocks.create).toHaveBeenCalledTimes(3);
        mocks.gpu.mockResolvedValue({available:true,info:'hardware'});const abort=new AbortController();
        mocks.create.mockImplementationOnce(async()=>{abort.abort();throw new Error('GPU init');});
        await expect(createBrowserMangaInpainter(abort.signal)).rejects.toMatchObject({name:'AbortError'});expect(mocks.create).toHaveBeenCalledTimes(4);
    });
    it('GPU 故障时沿用当前补丁及信号回退 CPU，初始化期间取消释放替代会话',async()=>{
        mocks.gpu.mockResolvedValue({available:true,info:'hardware'});
        const gpu={run:vi.fn().mockRejectedValue(new Error('GPU')),release:vi.fn(async()=>{})};
        const cpu={run:mocks.run,release:vi.fn(async()=>{})};mocks.create.mockResolvedValueOnce(gpu).mockResolvedValueOnce(cpu);
        const port=await createBrowserMangaInpainter(),patch={image:new Float32Array(3),mask:new Float32Array(1),width:1,height:1};
        expect(await port.run(patch)).toEqual(new Float32Array([.25]));expect(mocks.create.mock.calls[0][1].executionProviders).toEqual([{name:'webgpu',preferredLayout:'NCHW',validationMode:'wgpuOnly'},'wasm']);await port.release();expect(cpu.release).toHaveBeenCalledOnce();
        const aborted=new AbortController(),second={run:vi.fn().mockRejectedValue(new Error('GPU')),release:vi.fn(async()=>{})};
        mocks.create.mockResolvedValueOnce(second).mockImplementationOnce(async()=>{aborted.abort();return cpu;});
        const retry=await createBrowserMangaInpainter();await expect(retry.run(patch,aborted.signal)).rejects.toMatchObject({name:'AbortError'});expect(cpu.release).toHaveBeenCalledTimes(2);
        const third={run:vi.fn().mockRejectedValue(new Error('GPU')),release:vi.fn(async()=>{})},pending=new AbortController();mocks.create.mockResolvedValueOnce(third);
        const last=await createBrowserMangaInpainter();mocks.load.mockImplementationOnce(async()=>{pending.abort();return new ArrayBuffer(1);});await expect(last.run(patch,pending.signal)).rejects.toMatchObject({name:'AbortError'});
    });
    it('有界补丁归一化像素和逐行蒙版，长页不将整张图送入模型',()=>{
        const mapping=createMangaPatch(pixels(),128,128,{...region,sourceBoxes:[{x0:30,y0:30,x1:60,y1:50},{x0:30,y0:60,x1:90,y1:70}]});
        expect(mapping.patch.width%64).toBe(0);expect(mapping.patch.image[0]).toBe(1);expect(mapping.patch.mask).toContain(1);expect(mapping.patch.mask).toContain(0);
        const giant=createMangaPatch(new Uint8ClampedArray(1000*1000*4),1000,1000,{...region,bbox:{x0:0,y0:0,x1:1000,y1:1000}});
        expect(giant.patch.width).toBe(512);expect(giant.patch.height).toBe(512);
        expect(createMangaPatch(pixels(),128,128,{...region,bbox:{x0:0,y0:0,x1:4,y1:4}}).patch.width).toBe(128);
        const edge={...region,fontSize:1,bbox:{x0:0,y0:0,x1:4,y1:4}},edgeMapping=createMangaPatch(pixels(),128,128,edge);
        applyMangaPatch(pixels(),128,edge,edgeMapping,zero(edgeMapping.patch));
    });
    it('面积蒙版覆盖分数框、重叠框和边界框，补齐前后保持色彩积分与原始网格',()=>{
        for (const [width,height] of [[19,31],[127,139],[613,977],[1200,200]]) {
            const input = new Uint8ClampedArray(width*height*4);
            for (let index=0;index<input.length;index++) input[index]=(index*37+11)%256;
            for (const sourceBoxes of [undefined, [],
                [{x0:3.2,y0:5.8,x1:width-4.1,y1:height-3.6}],
                Array.from({length:40},(_,index)=>({x0:index%3*width/4,y0:index*height/40,
                    x1:width*(.65+(index%3)/10),y1:Math.min(height,(index+2)*height/40)})),
                [{x0:-20,y0:-20,x1:2,y1:2},{x0:width+10,y0:0,x1:width+30,y1:height},
                    {x0:0,y0:height+10,x1:width,y1:height+30}, {x0:width/3,y0:height/3,x1:width/2,y1:height/2}]]) {
                const candidate={...region,fontSize:13.5,bbox:{x0:width/5+.3,y0:height/6+.7,x1:width*.8-.2,y1:height*.9-.4},sourceBoxes};
                const mapping=createMangaPatch(input,width,height,candidate);
                assertPatchFootprints(input,width,height,candidate,mapping);
            }
        }
    });
    it.each([
        {width:33,height:37,bbox:{x0:-6,y0:-4,x1:20,y1:31},sourceBox:{x0:-3,y0:0,x1:6,y1:12},alpha:123,expectedAlpha:undefined},
        {width:541,height:131,bbox:{x0:-8,y0:-9,x1:520,y1:115},sourceBox:{x0:10,y0:8,x1:27,y1:22},alpha:123,expectedAlpha:123},
        {width:96,height:128,bbox:{x0:60,y0:70,x1:103,y1:133},sourceBox:{x0:82,y0:112,x1:99,y1:130},alpha:255,expectedAlpha:undefined},
    ])('负坐标和边界补丁按逐像素参考保留 RGB、蒙版与 alpha：$width×$height',({width,height,bbox,sourceBox,alpha,expectedAlpha})=>{
        const input=new Uint8ClampedArray(width*height*4);
        for(let y=0;y<height;y++)for(let x=0;x<width;x++) input.set([(x*11+y*3)%256,(x*7+y*13)%256,(x+y*17)%256,alpha],(y*width+x)*4);
        const original=input.slice(),candidate={...region,fontSize:13.5,bbox,sourceBoxes:[sourceBox]};
        const mapping=createMangaPatch(input,width,height,candidate);
        assertPatchFootprints(input,width,height,candidate,mapping);
        expect(mapping.alpha).toBe(expectedAlpha);
        expect(input).toEqual(original);
    });
    it.each([[137,91],[512,509],[1,7]])('小补丁 %s×%s 使用恒等模型时逐字节还原，补齐不能拉伸或平移纹理', (width,height)=>{
        const input=new Uint8ClampedArray(width*height*4);
        for(let y=0;y<height;y++)for(let x=0;x<width;x++)input.set([(x*17+y*31)%256,(x*11+y*3)%256,(x+y*7)%256,255],(y*width+x)*4);
        const candidate={...region,fontSize:12,bbox:{x0:0,y0:0,x1:width,y1:height}},mapping=createMangaPatch(input,width,height,candidate);
        expect([mapping.contentWidth,mapping.contentHeight]).toEqual([width,height]);
        const result=input.slice();applyMangaPatch(result,width,candidate,mapping,mapping.patch.image);
        expect(result).toEqual(input);
    });
    it('二倍缩小一像素棋盘时保持平均颜色，不把交替纹理采成纯黑或纯白',()=>{
        const width=1024,height=1024,input=new Uint8ClampedArray(width*height*4);
        for(let y=0;y<height;y++)for(let x=0;x<width;x++){const value=(x+y)%2*255;input.set([value,value,value,255],(y*width+x)*4);}
        const mapping=createMangaPatch(input,width,height,{...region,bbox:{x0:0,y0:0,x1:width,y1:height}});
        expect([mapping.contentWidth,mapping.contentHeight]).toEqual([512,512]);
        expect(mapping.patch.image.every(value=>value===.5)).toBe(true);
    });
    it('扩大模型渐变按像素中心连续回填，忽略补齐区错误颜色且不写蒙版以外',()=>{
        const width=1000,height=160,input=new Uint8ClampedArray(width*height*4).fill(255);
        const candidate={...region,fontSize:10,bbox:{x0:20,y0:20,x1:980,y1:140}},mapping=createMangaPatch(input,width,height,candidate);
        const {patch,contentWidth,contentHeight,left,top,sourceWidth,sourceHeight}=mapping,count=patch.width*patch.height;
        const output=new Float32Array(count*3).fill(1);
        for(let y=0;y<contentHeight;y++)for(let x=0;x<contentWidth;x++){
            const index=y*patch.width+x;output[index]=.1+.6*(x+.5)/contentWidth;output[count+index]=.1+.5*(y+.5)/contentHeight;output[count*2+index]=.4;
        }
        const result=input.slice();applyMangaPatch(result,width,candidate,mapping,output);
        const boxes=mangaMaskBoxes(candidate,width,height);
        let maxError=0,outsideChanges=0,alphaChanges=0;
        for(let y=0;y<height;y++)for(let x=0;x<width;x++){
            const at=(y*width+x)*4;
            if(!boxes.some(b=>x>=b.x0&&x<b.x1&&y>=b.y0&&y<b.y1)){for(let channel=0;channel<4;channel++)if(result[at+channel]!==input[at+channel])outsideChanges++;}
            else{
                const expected=[(.1+.6*(x-left+.5)/sourceWidth)*255,(.1+.5*(y-top+.5)/sourceHeight)*255,.4*255];
                for(let channel=0;channel<3;channel++)maxError=Math.max(maxError,Math.abs(result[at+channel]-expected[channel]));
                if(result[at+3]!==255)alphaChanges++;
            }
        }
        expect(maxError).toBeLessThanOrEqual(.51);
        expect({outsideChanges,alphaChanges}).toEqual({outsideChanges:0,alphaChanges:0});
    });
    it('不透明补丁沿用原始行的 RGB，图外和行间画面与 alpha 完全不变',()=>{
        const input=pixels(),result=new Uint8ClampedArray(input),r={...region,sourceBoxes:[{x0:30,y0:30,x1:60,y1:50}]},mapping=createMangaPatch(input,128,128,r);
        const output=zero(mapping.patch);output.fill(2,0,mapping.patch.width*mapping.patch.height);applyMangaPatch(result,128,r,mapping,output);
        expect(Array.from(result.slice((35*128+35)*4,(35*128+35)*4+4))).toEqual([255,0,0,255]);
        expect(result.slice(0,128*4)).toEqual(input.slice(0,128*4));expect(result[(55*128+35)*4+1]).toBe(255);expect(input.every(v=>v===255)).toBe(true);
        applyMangaPatch(result,128,region,mapping,zero(mapping.patch));
        expect(()=>applyMangaPatch(result,128,region,mapping,new Float32Array(1))).toThrow('无效');
        const bad=zero(mapping.patch);bad[0]=NaN;expect(()=>applyMangaPatch(result,128,region,mapping,bad)).toThrow('无效');
    });
    it.each([0,1,24,30,128,254])('完整外周 alpha=%i 恢复蒙版内透明度，框外逐字节保留且 RGB 仍使用模型',alpha=>{
        const width=80,height=64,input=new Uint8ClampedArray(width*height*4),candidate={...region,fontSize:10,bbox:{x0:20,y0:20,x1:60,y1:40}};
        for(let y=0;y<height;y++)for(let x=0;x<width;x++)input.set([x*3%256,y*5%256,(x+y)%256,alpha],(y*width+x)*4);
        for(let y=23;y<37;y++)for(let x=24;x<55;x++)input[(y*width+x)*4+3]=255;
        const before=input.slice(),mapping=createMangaPatch(input,width,height,candidate),result=input.slice(),count=mapping.patch.width*mapping.patch.height;
        const output=new Float32Array(count*3);output.fill(.25,0,count);output.fill(.5,count,count*2);output.fill(.75,count*2);
        expect(mapping.alpha).toBe(alpha);applyMangaPatch(result,width,candidate,mapping,output);
        const boxes=mangaMaskBoxes(candidate,width,height);
        for(let y=0;y<height;y++)for(let x=0;x<width;x++){
            const offset=(y*width+x)*4,inside=boxes.some(box=>x>=box.x0&&x<box.x1&&y>=box.y0&&y<box.y1);
            expect(Array.from(result.slice(offset,offset+4))).toEqual(inside?[64,128,191,alpha]:Array.from(before.slice(offset,offset+4)));
        }
        expect(input).toEqual(before);
    });
    it.each(['top','bottom','left','right'] as const)('完整外周任一 %s 像素 alpha 不同便保留原透明度',side=>{
        const input=pixels(),candidate={...region,fontSize:10,bbox:{x0:30,y0:30,x1:90,y1:70}},[box]=mangaMaskBoxes(candidate,128,128);
        for(let i=3;i<input.length;i+=4)input[i]=24;
        input[(40*128+40)*4+3]=190;
        const x=side==='right'?box.x1:box.x0-1,y=side==='top'?box.y0-1:side==='bottom'?box.y1:box.y0;
        input[(y*128+x)*4+3]=25;
        const mapping=createMangaPatch(input,128,128,candidate),result=input.slice();expect(mapping.alpha).toBeUndefined();
        applyMangaPatch(result,128,candidate,mapping,zero(mapping.patch));
        for(let i=3;i<input.length;i+=4)expect(result[i]).toBe(input[i]);
    });
    it('仅清除 source-over 增加的 alpha，蒙版内更透明的孔洞与减 alpha 刻字不被填平',()=>{
        const input=pixels();for(let i=3;i<input.length;i+=4)input[i]=128;
        const candidate={...region,fontSize:10,bbox:{x0:30,y0:30,x1:90,y1:70}};
        for(const [x,a] of [[40,0],[50,96],[60,128],[70,210],[80,255]])input[(40*128+x)*4+3]=a;
        input.set([211,31,171,0],(40*128+40)*4);
        const mapping=createMangaPatch(input,128,128,candidate),result=input.slice();expect(mapping.alpha).toBe(128);
        applyMangaPatch(result,128,candidate,mapping,zero(mapping.patch));
        for(const [x,a] of [[40,0],[50,96],[60,128],[70,128],[80,128]])expect(result[(40*128+x)*4+3]).toBe(a);
        for(let i=3;i<input.length;i+=4)expect(result[i]).toBeLessThanOrEqual(input[i]);
        expect(input.slice((40*128+40)*4,(40*128+40)*4+4)).toEqual(new Uint8ClampedArray([211,31,171,0]));
    });
    it.each([
        {x0:0,y0:20,x1:40,y1:40},{x0:20,y0:0,x1:40,y1:40},
        {x0:80,y0:20,x1:128,y1:40},{x0:20,y0:80,x1:40,y1:128},
        {x0:160,y0:20,x1:180,y1:40},{x0:20,y0:160,x1:40,y1:180},
        {x0:60,y0:20,x1:20,y1:40},{x0:20,y0:60,x1:40,y1:20},
    ])('触边或图外蒙版不补造完整 alpha 外周：%j',bbox=>{
        const input=pixels();for(let i=3;i<input.length;i+=4)input[i]=24;
        const candidate={...region,sourceBoxes:[bbox]},mapping=createMangaPatch(input,128,128,candidate);
        expect(mapping.alpha).toBeUndefined();
    });
    it('分离行和行间孔洞仍逐字节保留，原透明度在模型等待前冻结且不分配额外像素数组',()=>{
        const input=pixels();for(let i=3;i<input.length;i+=4)input[i]=24;
        const candidate={...region,sourceBoxes:[{x0:30,y0:30,x1:60,y1:40},{x0:30,y0:60,x1:80,y1:70}]};
        input.set([211,31,171,0],(50*128+50)*4);
        const Float=Float32Array,Byte=Uint8Array,Clamped=Uint8ClampedArray,allocations:number[]=[];
        vi.stubGlobal('Float32Array',class extends Float {constructor(n:number){super(n);allocations.push(this.byteLength);}});
        vi.stubGlobal('Uint8Array',class extends Byte {constructor(n:number){super(n);throw new Error('extra mask');}});
        vi.stubGlobal('Uint8ClampedArray',class extends Clamped {constructor(n:number){super(n);throw new Error('extra pixels');}});
        const mapping=createMangaPatch(input,128,128,candidate);
        expect(allocations).toEqual([mapping.patch.width*mapping.patch.height*12,mapping.patch.width*mapping.patch.height*4]);
        vi.stubGlobal('Float32Array',Float);vi.stubGlobal('Uint8Array',Byte);vi.stubGlobal('Uint8ClampedArray',Clamped);
        const result=input.slice(),before=result.slice();result[(26*128+26)*4+3]=99;
        expect(mapping.alpha).toBe(24);applyMangaPatch(result,128,candidate,mapping,zero(mapping.patch));
        expect(result[(26*128+26)*4+3]).toBe(24);
        expect(result.slice((50*128+50)*4,(50*128+50)*4+4)).toEqual(before.slice((50*128+50)*4,(50*128+50)*4+4));
        expect(createMangaPatch(input,128,128,{...region,sourceBoxes:[]}).alpha).toBeUndefined();
    });
    it('重叠内周不一致只会保守拒绝，全部一致的重叠行仍不擦除并集以外画面',()=>{
        const input=pixels();for(let i=3;i<input.length;i+=4)input[i]=24;
        const candidate={...region,sourceBoxes:[{x0:30,y0:30,x1:65,y1:50},{x0:60,y0:40,x1:90,y1:70}]};
        const accepted=createMangaPatch(input,128,128,candidate);expect(accepted.alpha).toBe(24);
        const result=input.slice();applyMangaPatch(result,128,candidate,accepted,zero(accepted.patch));
        expect(result[(27*128+87)*4]).toBe(255);expect(result[(27*128+87)*4+3]).toBe(24);
        input[(40*128+69)*4+3]=190;
        expect(createMangaPatch(input,128,128,candidate).alpha).toBeUndefined();
    });
    it('均匀气泡不下载模型，复杂区域才按需初始化并复用会话',async()=>{
        const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},create=vi.fn(async()=>port),runtime=createMangaInpaintingRuntime(create),progress=vi.fn();
        mocks.background.mockReturnValueOnce({uniform:true});expect(await runtime.repair(pixels(),128,128,[region])).toEqual(pixels());expect(create).not.toHaveBeenCalled();
        const repairing=vi.fn();const result=await runtime.repair(pixels(),128,128,[region],undefined,progress,repairing);expect(repairing.mock.calls).toEqual([[0,1],[1,1]]);expect(result[(35*128+35)*4]).toBe(0);expect(progress).toHaveBeenCalledOnce();
        await runtime.repair(pixels(),128,128,[region]);expect(create).toHaveBeenCalledOnce();await vi.advanceTimersByTimeAsync(60000);expect(port.release).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(120000);expect(port.release).toHaveBeenCalledOnce();
        await runtime.repair(pixels(),128,128,[region]);expect(create).toHaveBeenCalledTimes(2);await runtime.dispose();await runtime.dispose();
    });
    it('原图背景分类与绘字共享，不重复采样修补后的背景',async()=>{
        const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},create=vi.fn(async()=>port),runtime=createMangaInpaintingRuntime(create);
        await runtime.repair(pixels(),128,128,[region],undefined,undefined,undefined,[{color:'rgb(255,255,255)',uniform:true}]);
        expect(mocks.background).not.toHaveBeenCalled();expect(create).not.toHaveBeenCalled();await runtime.dispose();
    });
    it('仅显式独占均匀页复用输入视图，默认和关闭选项继续返回独立副本',async()=>{
        const create=vi.fn(),runtime=createMangaInpaintingRuntime(create),storage=new Uint8ClampedArray(128*128*4+32).fill(37);
        const input=storage.subarray(16,storage.length-16),before=input.slice(),uniform=[{color:'#fff',uniform:true}];
        for(const options of [undefined,{}, {reuseUniformPixels:false}]){
            const result=await runtime.repair(input,128,128,[region],undefined,undefined,undefined,uniform,options);
            expect(result).toEqual(before);expect(result).not.toBe(input);expect(result.buffer).not.toBe(input.buffer);
            result[0]=99;expect(input).toEqual(before);
        }
        const result=await runtime.repair(input,128,128,[region],undefined,undefined,undefined,uniform,{reuseUniformPixels:true});
        expect(result).toBe(input);expect(result.byteOffset).toBe(16);expect(result).toEqual(before);
        expect(storage.subarray(0,16).every(value=>value===37)).toBe(true);expect(storage.subarray(storage.length-16).every(value=>value===37)).toBe(true);
        expect(create).not.toHaveBeenCalled();expect(mocks.background).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);await runtime.dispose();
    });
    it('独占选项不改变复杂或分类不完整页面的原生输入、输出及副本契约',async()=>{
        const inputs:Float32Array[]=[],port={run:vi.fn(async patch=>{inputs.push(patch.image.slice());return zero(patch);}),release:vi.fn()};
        const runtime=createMangaInpaintingRuntime(async()=>port),input=pixels(),original=input.slice();
        const uniform={color:'#fff',uniform:true},sparse=Array<{color:string;uniform:boolean}>(2);sparse[0]=uniform;
        for(const backgrounds of [[uniform,{color:'#fff',uniform:false}],sparse,undefined]){
            const before=await runtime.repair(input,128,128,[region,region],undefined,undefined,undefined,backgrounds);
            const split=inputs.length,after=await runtime.repair(input,128,128,[region,region],undefined,undefined,undefined,backgrounds,{reuseUniformPixels:true});
            expect(after).not.toBe(input);expect(after.buffer).not.toBe(input.buffer);expect(after).toEqual(before);expect(input).toEqual(original);
            const count=inputs.length-split;expect(inputs.slice(split)).toEqual(inputs.slice(split-count,split));
        }
        await runtime.dispose();
    });
    it('借用均匀像素仍在异步返回前核对取消，等待模型删除期间不能提前返回引用',async()=>{
        const create=vi.fn(),runtime=createMangaInpaintingRuntime(create),input=pixels(),uniform=[{color:'#fff',uniform:true}],controller=new AbortController();
        const canceled=runtime.repair(input,128,128,[region],controller.signal,undefined,undefined,uniform,{reuseUniformPixels:true});controller.abort();
        await expect(canceled).rejects.toMatchObject({name:'AbortError'});
        const gate=deferred<void>(),removing=withMangaModelRemoval(()=>gate.promise);let completed=false;
        const pending=runtime.repair(input,128,128,[region],undefined,undefined,undefined,uniform,{reuseUniformPixels:true}).then(result=>{completed=true;return result;});
        try{await tick();expect(completed).toBe(false);}finally{gate.resolve();await removing;}
        expect(await pending).toBe(input);expect(create).not.toHaveBeenCalled();await runtime.dispose();
    });
    it('两个真实 Offscreen 漫画请求重叠时，确认均匀页不等待另一页的模型，复杂页仍串行',async()=>{
        const gate=deferred<void>(),entered:string[]=[],completed:string[]=[];
        const port={run:vi.fn(async patch=>{await gate.promise;return zero(patch);}),release:vi.fn()};
        const runtime=createMangaInpaintingRuntime(async()=>port);
        const listener=createOffscreenMessageListener({
            translate:async()=>'',ttsPlayer:{play:async()=>undefined,stop:()=>true,seek:()=>true},
            fetchImage:async()=>'',translateArea:async()=>({image:'',lines:[]}),cropArea:async()=>({image:'',lines:[]}),downloadOcrLanguages:async()=>undefined,
            translateImage:async(_image,_language,title,signal)=>{
                entered.push(title);
                const input=pixels(),result=await runtime.repair(input,128,128,[region],signal,undefined,undefined,[{color:'#fff',uniform:title==='uniform'}]);
                if(title==='uniform'){expect(result).toEqual(input);expect(result).not.toBe(input);}
                completed.push(title);return {image:'translated',lines:[]};
            },
        });
        const dispatch=(title:string)=>new Promise<unknown>(resolve=>{
            expect(listener({type:'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',target:'offscreen',requestId:title,
                image:'data:image/png;base64,AA==',sourceLanguage:'en',title,manga:true},{},resolve)).toBe(true);
        });
        const first=dispatch('complex-first');await tick();expect(port.run).toHaveBeenCalledOnce();
        const uniform=dispatch('uniform'),last=dispatch('complex-last');
        try {
            await tick();await expect(uniform).resolves.toEqual({success:true,image:'translated',lines:[]});
            expect(entered).toEqual(['complex-first','uniform','complex-last']);
            expect(completed).toEqual(['uniform']);expect(port.run).toHaveBeenCalledOnce();
        } finally {gate.resolve();await Promise.all([first,last]);await runtime.dispose();}
        expect(completed).toEqual(['uniform','complex-first','complex-last']);expect(port.run).toHaveBeenCalledTimes(2);
    });
    it('完整均匀分类的异步返回检查取消，不碰模型或改变空闲释放时间',async()=>{
        const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},create=vi.fn(async()=>port),runtime=createMangaInpaintingRuntime(create);
        await runtime.repair(pixels(),128,128,[region]);await vi.advanceTimersByTimeAsync(120000);
        const uniform=[{color:'#fff',uniform:true}],controller=new AbortController();
        const canceled=runtime.repair(pixels(),128,128,[region],controller.signal,undefined,undefined,uniform);controller.abort();
        await expect(canceled).rejects.toMatchObject({name:'AbortError'});
        const input=pixels();expect(await runtime.repair(input,128,128,[region],undefined,undefined,undefined,uniform)).toEqual(input);
        expect(await runtime.repair(input,128,128,[])).toEqual(input);expect(port.run).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(60000);expect(port.release).toHaveBeenCalledOnce();await runtime.dispose();
    });
    it('均匀分类缺失、数组空洞或任一复杂区域都不能绕过模型队列',async()=>{
        const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},runtime=createMangaInpaintingRuntime(async()=>port);
        const uniform={color:'#fff',uniform:true},sparse=Array<{color:string;uniform:boolean}>(2);sparse[0]=uniform;
        for(const backgrounds of [[uniform],sparse,[uniform,{color:'#fff',uniform:false}]]) {
            await runtime.repair(pixels(),128,128,[region,region],undefined,undefined,undefined,backgrounds);
        }
        expect(port.run).toHaveBeenCalledTimes(3);expect(mocks.background).toHaveBeenCalledTimes(2);await runtime.dispose();
    });
    it('均匀页仍尊重现有模型删除 admission，不越过共享删除边界',async()=>{
        const gate=deferred<void>(),removing=withMangaModelRemoval(()=>gate.promise),create=vi.fn(),runtime=createMangaInpaintingRuntime(create);
        let completed=false;const input=pixels();
        const repair=runtime.repair(input,128,128,[region],undefined,undefined,undefined,[{color:'#fff',uniform:true}]).then(result=>{completed=true;return result;});
        try {await tick();expect(completed).toBe(false);expect(create).not.toHaveBeenCalled();}
        finally {gate.resolve();await removing;}
        expect(await repair).toEqual(input);expect(create).not.toHaveBeenCalled();await runtime.dispose();
    });
    it('预取消、初始化取消和推理取消均不回写迟到结果',async()=>{
        const abort=new AbortController();abort.abort();const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},create=vi.fn(async()=>port),runtime=createMangaInpaintingRuntime(create);
        await expect(runtime.repair(pixels(),128,128,[region],abort.signal)).rejects.toMatchObject({name:'AbortError'});expect(create).not.toHaveBeenCalled();
        const initAbort=new AbortController();create.mockImplementationOnce(async()=>{initAbort.abort();return port});await expect(runtime.repair(pixels(),128,128,[region],initAbort.signal)).rejects.toMatchObject({name:'AbortError'});
        const inferenceAbort=new AbortController();port.run.mockImplementationOnce(async patch=>{inferenceAbort.abort();return zero(patch)});
        await expect(runtime.repair(pixels(),128,128,[region],inferenceAbort.signal)).rejects.toMatchObject({name:'AbortError'});await runtime.dispose();
    });
    it('创建和推理失败后队列仍可用，空闲释放异常被吸收',async()=>{
        const port={run:vi.fn().mockRejectedValueOnce(new Error('inference')).mockImplementation(async patch=>zero(patch)),release:vi.fn().mockRejectedValue(new Error('released'))},create=vi.fn().mockRejectedValueOnce(new Error('download')).mockResolvedValue(port),runtime=createMangaInpaintingRuntime(create);
        await expect(runtime.repair(pixels(),128,128,[region])).rejects.toThrow('download');await vi.advanceTimersByTimeAsync(180000);
        await expect(runtime.repair(pixels(),128,128,[region])).rejects.toThrow('inference');expect(await runtime.repair(pixels(),128,128,[region])).toBeInstanceOf(Uint8ClampedArray);
        await vi.advanceTimersByTimeAsync(180000);expect(await runtime.repair(pixels(),128,128,[region])).toBeInstanceOf(Uint8ClampedArray);
    });
    it('浏览器模型使用本地 WASM，推理完成或失败都释放所有张量',async()=>{
        const progress=vi.fn();mocks.load.mockImplementationOnce(async(_signal,notify)=>{notify(1);notify(1);notify(100000000);return new ArrayBuffer(1);});
        await createBrowserMangaInpainter(undefined,progress);expect(progress.mock.calls).toEqual([[0],[48],[undefined,true]]);
        const port=await createBrowserMangaInpainter(),patch={image:new Float32Array(3),mask:new Float32Array(1),width:1,height:1};
        expect(await port.run(patch)).toEqual(new Float32Array([0.25]));expect(mocks.tensor.mock.calls.map(c=>c[2])).toEqual([[1,3,1,1],[1,1,1,1]]);
        expect(mocks.outputDispose).toHaveBeenCalledOnce();expect(mocks.tensorDispose).toHaveBeenCalledTimes(2);
        mocks.run.mockRejectedValueOnce(new Error('run'));await expect(port.run(patch)).rejects.toThrow('run');expect(mocks.tensorDispose).toHaveBeenCalledTimes(4);
        await port.release();expect(mocks.release).toHaveBeenCalledOnce();expect(mocks.wasm.numThreads).toBe(1);expect(mocks.create).toHaveBeenCalledWith(expect.any(ArrayBuffer),{executionProviders:['wasm'],graphOptimizationLevel:'all',enableMemPattern:true,preferredPrecision:'fp32',extra:{session:{set_denormal_as_zero:'1',flush_to_zero:'1'}}});
    });
    it('创建模型后取消会释放会话，下载后预取消不创建 ONNX 会话',async()=>{
        const abort=new AbortController();mocks.create.mockImplementationOnce(async()=>{abort.abort();return {release:mocks.release}});
        await expect(createBrowserMangaInpainter(abort.signal)).rejects.toMatchObject({name:'AbortError'});expect(mocks.release).toHaveBeenCalledOnce();
        const cancelled=new AbortController();cancelled.abort();await expect(createBrowserMangaInpainter(cancelled.signal)).rejects.toMatchObject({name:'AbortError'});expect(mocks.create).toHaveBeenCalledOnce();
    });
    it('补丁内侧 2 像素边界按色差门禁保边羽化，跳过透明与保护外周且恒等往返零误差',()=>{
        const width=80,height=64,input=new Uint8ClampedArray(width*height*4);
        for(let i=0;i<input.length;i+=4)input.set([200,200,200,255],i);
        const candidate={text:'seam',fontSize:10,bbox:{x0:20,y0:20,x1:50,y1:40}};
        const [box]=mangaMaskBoxes(candidate,width,height);
        const mapping=createMangaPatch(input,width,height,candidate),count=mapping.patch.width*mapping.patch.height;
        // 恒等往返在非满幅内框上同样保持 0 误差。
        const identity=input.slice();
        applyMangaPatch(identity,width,candidate,mapping,mapping.patch.image);
        expect(identity).toEqual(input);
        // 温和色差接缝（200 vs 180，差值 20 <= 48）按 dist=1 (0.65/0.35)、dist=2 (0.85/0.15)、dist>=3 (1.0) 平滑羽化。
        const output=new Float32Array(count*3).fill(180/255);
        const feathered=input.slice();
        applyMangaPatch(feathered,width,candidate,mapping,output);
        expect(feathered[(box.y0*width+box.x0+5)*4]).toBe(Math.round(180*.65+200*.35));
        expect(feathered[((box.y0+1)*width+box.x0+5)*4]).toBe(Math.round(180*.85+200*.15));
        expect(feathered[((box.y0+2)*width+box.x0+5)*4]).toBe(180);
        // 保护外周像素与全透明外周像素不会被羽化采样。
        const protectedInput=input.slice();
        protectedInput.set([170,170,170,255],((box.y0-1)*width+box.x0+5)*4);
        protectedInput.set([170,170,170,0],((box.y0-1)*width+box.x0+6)*4);
        const hole={x0:box.x0+5,y0:box.y0-1,x1:box.x0+6,y1:box.y0};
        const rowStarts=new Uint32Array(height+1);
        for(let y=0;y<=height;y++)rowStarts[y]=y>box.y0-1?1:0;
        const prot={rectangles:[hole],runs:new Uint16Array([box.y0-1,box.x0+5,box.x0+6]),rowStarts};
        const protMap=createMangaPatch(protectedInput,width,height,candidate,prot);
        const protOut=protectedInput.slice();
        applyMangaPatch(protOut,width,candidate,protMap,output);
        expect(protOut[(box.y0*width+box.x0+5)*4]).toBe(180);
        expect(protOut[(box.y0*width+box.x0+6)*4]).toBe(180);
        // 锐利硬边（200 vs 20，差值 180 > 48）不发生渗色。
        const sharp=input.slice();
        applyMangaPatch(sharp,width,candidate,mapping,new Float32Array(count*3).fill(20/255));
        expect(sharp[(box.y0*width+box.x0+5)*4]).toBe(20);
    });
    it('同页透明保护按区域生效：含孔区域走模型，不透明渐变与旋转标签仍走快路径',async()=>{
        const input=gradientPixels();
        const alphaRegion={text:'hole',fontSize:10,bbox:{x0:12,y0:12,x1:36,y1:32}};
        const opaqueRegion={text:'grad',fontSize:10,bbox:{x0:76,y0:76,x1:108,y1:104}};
        input[(20*128+20)*4+3]=0;
        const protection=planMangaAlphaProtection(input,128,128,[alphaRegion,opaqueRegion])!;
        const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},runtime=createMangaInpaintingRuntime(async()=>port);
        try{
            const result=await runtime.repair(input,128,128,[alphaRegion,opaqueRegion],undefined,undefined,undefined,
                [{uniform:false,color:'#888'},{uniform:false,color:'#888'}],{protection});
            expect(port.run).toHaveBeenCalledOnce();
            expect(result[(20*128+20)*4+3]).toBe(0);
            expect(result[(90*128+90)*4]).toBe(input[(90*128+90)*4]);
            // 旋转标签外周碰到透明保护时自动跳过快路径，不覆盖保护孔。
            const spine=rotatedSpineFixture();
            spine.pixels[spine.offset(40,30)+3]=0;
            const spineProt=planMangaAlphaProtection(spine.pixels,spine.width,spine.height,[spine.region])!;
            const signal=vi.fn();
            await runtime.repair(spine.pixels,spine.width,spine.height,[spine.region],undefined,undefined,undefined,
                [{uniform:false,color:'#222'}],{protection:spineProt,onRotatedLabelRestored:signal});
            expect(signal).not.toHaveBeenCalled();
            expect(port.run).toHaveBeenCalledTimes(2);
        }finally{await runtime.dispose();}
    });
    it('容忍轻微 JPEG 压缩噪声的近纯色气泡走快速纯色羽化修补，纹理/渐变/透明与无墨迹继续交模型',async()=>{
        const makeJpegBubble=(width=128,height=128)=>{
            const buf=new Uint8ClampedArray(width*height*4);
            for(let y=0;y<height;y++)for(let x=0;x<width;x++){
                const noise=((x*3+y*5)%7)-3;
                buf.set([246+noise,244+noise,236+noise,255],(y*width+x)*4);
            }
            for(let y=36;y<64;y++)for(let x=38;x<82;x++)if((x+y)%3===0)buf.set([20,20,20,255],(y*width+x)*4);
            return buf;
        };
        const create=vi.fn(async()=>({run:vi.fn(async patch=>zero(patch)),release:vi.fn()}));
        const runtime=createMangaInpaintingRuntime(create);
        try{
            const input=makeJpegBubble(),before=input.slice();
            const result=await runtime.repair(input,128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'rgb(246,244,236)'}]);
            expect(create).not.toHaveBeenCalled();expect(result).not.toBe(input);expect(input).toEqual(before);
            const [box]=mangaMaskBoxes(region,128,128);
            // 框外像素零改动，框内文字已被平滑均值清除。
            for(let y=0;y<128;y++)for(let x=0;x<128;x++){
                const o=(y*128+x)*4;
                if(x<box.x0||x>=box.x1||y<box.y0||y>=box.y1)expect(result.subarray(o,o+4)).toEqual(before.subarray(o,o+4));
                else {expect(result[o]).toBeGreaterThan(235);expect(result[o+3]).toBe(255);}
            }
            // 显式独占时就地复用缓冲。
            const owned=before.slice();
            expect(await runtime.repair(owned,128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'rgb(246,244,236)'}],{reuseUniformPixels:true})).toBe(owned);
            // 各类拒绝条件均交回 LaMa：触边、外周透明（边与角）、高方差条纹、对边梯度、内部透明、内部无墨迹。
            const port={run:vi.fn(async patch=>zero(patch)),release:vi.fn()},modelRuntime=createMangaInpaintingRuntime(async()=>port);
            try{
                const edgeCase={...region,bbox:{x0:0,y0:0,x1:40,y1:40}};
                await modelRuntime.repair(makeJpegBubble(),128,128,[edgeCase],undefined,undefined,undefined,[{uniform:false,color:'#eee'}]);
                const transTop=makeJpegBubble();transTop[((box.y0-1)*128+box.x0+2)*4+3]=128;
                await modelRuntime.repair(transTop,128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'#eee'}]);
                const transLeft=makeJpegBubble();transLeft[(box.y0*128+box.x0-1)*4+3]=128;
                await modelRuntime.repair(transLeft,128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'#eee'}]);
                const transCorner=makeJpegBubble();transCorner[((box.y0-1)*128+box.x0-1)*4+3]=128;
                await modelRuntime.repair(transCorner,128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'#eee'}]);
                const highVar=makeJpegBubble();
                for(let x=box.x0-1;x<=box.x1;x++){const v=x%2?252:240;highVar.set([v,v,v,255],((box.y0-1)*128+x)*4);highVar.set([v,v,v,255],(box.y1*128+x)*4);}
                for(let y=box.y0;y<box.y1;y++){const v=y%2?252:240;highVar.set([v,v,v,255],(y*128+box.x0-1)*4);highVar.set([v,v,v,255],(y*128+box.x1)*4);}
                await modelRuntime.repair(highVar,128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'#eee'}]);
                const tiltedGrad=makeJpegBubble();
                for(let x=box.x0-1;x<=box.x1;x++){tiltedGrad.set([240,240,240,255],((box.y0-1)*128+x)*4);tiltedGrad.set([250,250,250,255],(box.y1*128+x)*4);}
                for(let y=box.y0;y<box.y1;y++){tiltedGrad.set([245,245,245,255],(y*128+box.x0-1)*4);tiltedGrad.set([245,245,245,255],(y*128+box.x1)*4);}
                await modelRuntime.repair(tiltedGrad,128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'#eee'}]);
                const transInside=makeJpegBubble();transInside[(45*128+50)*4+3]=128;
                await modelRuntime.repair(transInside,128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'#eee'}]);
                const noInk=new Uint8ClampedArray(128*128*4);
                for(let y=0;y<128;y++)for(let x=0;x<128;x++){const n=((x+y)%3)-1;noInk.set([246+n,246+n,246+n,255],(y*128+x)*4);}
                await modelRuntime.repair(noInk,128,128,[region],undefined,undefined,undefined,[{uniform:false,color:'#eee'}]);
                expect(port.run).toHaveBeenCalledTimes(8);
            }finally{await modelRuntime.dispose();}
        }finally{await runtime.dispose();}
    });
    it('painter.run 在 paceLocalInference 内先校验取消再调用 session.run，且 GPU 回退失败透传 onBroken',async()=>{
        const controller=new AbortController(),gate=deferred<void>();
        mocks.pace.mockImplementationOnce(async operation=>{await gate.promise;return operation();});
        const port=await createBrowserMangaInpainter(),patch={image:new Float32Array(3),mask:new Float32Array(1),width:1,height:1};
        const pending=port.run(patch,controller.signal);
        controller.abort();gate.resolve();
        await expect(pending).rejects.toMatchObject({name:'AbortError'});
        expect(mocks.run).not.toHaveBeenCalled();
        expect(mocks.tensorDispose).toHaveBeenCalledTimes(2);
        await port.release();
        // GPU 回退期间 createCpu 失败/中止透传 onBroken，且释放异常不覆盖 AbortError。
        mocks.gpu.mockResolvedValueOnce({available:true});
        const gpuSession={run:vi.fn().mockRejectedValueOnce(new Error('GPU lost')),release:vi.fn(async()=>undefined)};
        const cpuAbort=new AbortController();
        const cpuSession={run:vi.fn(),release:vi.fn().mockRejectedValueOnce(new Error('cpu release fail'))};
        mocks.create.mockResolvedValueOnce(gpuSession).mockImplementationOnce(async()=>{cpuAbort.abort();return cpuSession;});
        const onBroken=vi.fn();
        const gpuPort=await createBrowserMangaInpainter(undefined,undefined,onBroken);
        await expect(gpuPort.run(patch,cpuAbort.signal)).rejects.toMatchObject({name:'AbortError'});
        expect(onBroken).toHaveBeenCalledOnce();
        expect(cpuSession.release).toHaveBeenCalledOnce();
        await gpuPort.release();
        // 初始化创建后中止且 release 拒绝时仍保留 AbortError。
        const initAbort=new AbortController();
        const releaseFail=vi.fn().mockRejectedValueOnce(new Error('init release fail'));
        mocks.create.mockImplementationOnce(async()=>{initAbort.abort();return {release:releaseFail};});
        await expect(createBrowserMangaInpainter(initAbort.signal)).rejects.toMatchObject({name:'AbortError'});
        expect(releaseFail).toHaveBeenCalledOnce();
    });
    it('并发等待修补模型准备的页面共享实时进度，排队取消立即停止接收进度',async()=>{
        let progressCallback:((percent?:number,initializing?:boolean)=>void)|undefined;
        const ready=deferred<{run:(patch:{image:Float32Array;mask:Float32Array;width:number;height:number})=>Promise<Float32Array>;release:()=>Promise<void>}>();
        const runtime=createMangaInpaintingRuntime((_signal,progress)=>{progressCallback=progress;return ready.promise;});
        try{
            const firstProgress=vi.fn(),secondProgress=vi.fn(),abortedProgress=vi.fn();
            const abort=new AbortController();
            const first=runtime.repair(pixels(),128,128,[region],undefined,firstProgress,undefined,[{uniform:false,color:'#eee'}]);
            await tick();
            progressCallback?.(35,false);
            const second=runtime.repair(pixels(),128,128,[region],undefined,secondProgress,undefined,[{uniform:false,color:'#eee'}]);
            const third=runtime.repair(pixels(),128,128,[region],abort.signal,abortedProgress,undefined,[{uniform:false,color:'#eee'}]);
            expect(secondProgress).toHaveBeenCalledWith(35,false);
            expect(abortedProgress).toHaveBeenCalledWith(35,false);
            abort.abort();
            progressCallback?.(80,false);
            expect(firstProgress).toHaveBeenCalledWith(80,false);
            expect(secondProgress).toHaveBeenCalledWith(80,false);
            expect(abortedProgress).toHaveBeenCalledTimes(1);
            const run=vi.fn(async(patch:{width:number;height:number})=>zero(patch));
            ready.resolve({run,release:vi.fn(async()=>{})});
            await expect(third).rejects.toMatchObject({name:'AbortError'});
            await Promise.all([first,second]);
            expect(run).toHaveBeenCalledTimes(2);
        }finally{await runtime.dispose();}
    });
    it('applyMangaPatch 在单色语境消除 LaMa 低饱和色噪与补丁空间脉冲噪点，且保留高饱和彩色与原输出不可变', () => {
        const w = 128, h = 128;
        const makeMono = () => {
            const px = new Uint8ClampedArray(w * h * 4);
            for (let i = 0; i < px.length; i += 4) px.set([240, 240, 240, 255], i);
            return px;
        };
        // 1. scale === 1：单色边界 + LaMa 绿色/品红微色噪 + 孤立脉冲黑点 + 合法边界保护
        const px = makeMono();
        const mapping = createMangaPatch(px, w, h, region);
        const count = mapping.patch.width * mapping.patch.height;
        const lamaOut = new Float32Array(count * 3);
        for (let i = 0; i < count; i++) {
            const chroma = (i % 2 === 0 ? 10 : -10) / 255;
            lamaOut[i] = 240 / 255 + chroma;
            lamaOut[count + i] = 240 / 255 - chroma * 0.5;
            lamaOut[count * 2 + i] = 240 / 255 + chroma * 0.25;
        }
        // 在蒙版内放一个孤立黑脉冲（红/绿/蓝均跳出四邻域包络）和一个通道超界值
        const spikeX = 48 - mapping.left, spikeY = 44 - mapping.top;
        const spikeIdx = spikeY * mapping.patch.width + spikeX;
        lamaOut[spikeIdx] = 0.1; lamaOut[count + spikeIdx] = 0.1; lamaOut[count * 2 + spikeIdx] = 0.1;
        // 放一处高梯度纹理邻居（r/g/b 邻域 spread > 28/255，不应被脉冲滤波误杀）
        const texIdx = (46 - mapping.top) * mapping.patch.width + (54 - mapping.left);
        lamaOut[texIdx - 1] = 0.95; lamaOut[texIdx + 1] = 0.7;
        lamaOut[count + texIdx - 1] = 0.95; lamaOut[count + texIdx + 1] = 0.7;
        lamaOut[count * 2 + texIdx - 1] = 0.95; lamaOut[count * 2 + texIdx + 1] = 0.7;
        const beforeOut = lamaOut.slice();

        applyMangaPatch(px, w, region, mapping, lamaOut);
        expect(lamaOut).toEqual(beforeOut); // 懒拷贝不得修改调用方输入数组
        const spikeOff = (44 * w + 48) * 4;
        // 脉冲噪点被平滑回 ~240，且单色投影将 RGB 色差清零
        expect(px[spikeOff]).toBeGreaterThanOrEqual(232);
        expect(Math.max(px[spikeOff], px[spikeOff + 1], px[spikeOff + 2]) - Math.min(px[spikeOff], px[spikeOff + 1], px[spikeOff + 2])).toBeLessThanOrEqual(1);

        // 2. 高饱和彩色输出（maxOutChroma > 64）不得被去色
        const pxColor = makeMono();
        const colorOut = new Float32Array(count * 3);
        for (let i = 0; i < count; i++) { colorOut[i] = 1; colorOut[count + i] = 0.2; colorOut[count * 2 + i] = 0.2; }
        applyMangaPatch(pxColor, w, region, mapping, colorOut);
        const midOff = (44 * w + 48) * 4;
        expect(pxColor[midOff] - pxColor[midOff + 1]).toBeGreaterThan(150);

        // 3. 含单通道邻域梯度（仅 G/仅 B spread > 28/255）及贴边多框/透明边界跳过
        const edgeRegion = {
            ...region,
            bbox: {x0: 0, y0: 0, x1: 60, y1: 40},
            lines: [
                {text: 'a', bbox: {x0: 0, y0: 0, x1: 28, y1: 18}},
                {text: 'b', bbox: {x0: 20, y0: 12, x1: 56, y1: 36}},
            ],
        };
        const edgePx = makeMono();
        edgePx[(18 * w + 10) * 4 + 3] = 0; // 外沿透明像素
        const edgeMap = createMangaPatch(edgePx, w, h, edgeRegion);
        const eCount = edgeMap.patch.width * edgeMap.patch.height;
        const edgeOut = new Float32Array(eCount * 3).fill(0.94);
        // 仅 G 通道四邻域 spread > 28/255
        const gIdx = 6 * edgeMap.patch.width + 6;
        edgeOut[eCount + gIdx - 1] = 0.5; edgeOut[eCount + gIdx + 1] = 0.9;
        // 仅 B 通道四邻域 spread > 28/255
        const bIdx = 8 * edgeMap.patch.width + 10;
        edgeOut[eCount * 2 + bIdx - 1] = 0.5; edgeOut[eCount * 2 + bIdx + 1] = 0.9;
        // 多框内真实透明保护（rowStarts/runs），同时覆盖 inspectBorder 与内侧保护跳过
        const rowStarts = new Uint32Array(h + 1);
        for (let y = 6; y <= h; y++) rowStarts[y] = 2;
        const protection = {width: w, height: h, rowStarts, runs: new Int32Array([5, 6, 28, 30])};
        edgePx[(5 * w + 5) * 4] = 240;
        applyMangaPatch(edgePx, w, edgeRegion, {...edgeMap, protection: protection as never}, edgeOut);
        expect(edgePx[(5 * w + 5) * 4]).toBe(240);

        // 4. 2px 水平暗脉冲对 + 2px 垂直亮脉冲对（无 1px 脉冲前提下由 pair 路径触发懒拷贝）
        const pairPx = makeMono();
        const pairOut = new Float32Array(count * 3).fill(0.5);
        const hPairIdx = (44 - mapping.top) * mapping.patch.width + (44 - mapping.left);
        pairOut[hPairIdx] = pairOut[hPairIdx + 1] = 0.1;
        pairOut[count + hPairIdx] = pairOut[count + hPairIdx + 1] = 0.1;
        pairOut[count * 2 + hPairIdx] = pairOut[count * 2 + hPairIdx + 1] = 0.1;
        const vPairIdx = (48 - mapping.top) * mapping.patch.width + (52 - mapping.left);
        const vPairNext = vPairIdx + mapping.patch.width;
        pairOut[vPairIdx] = pairOut[vPairNext] = 0.95;
        pairOut[count + vPairIdx] = pairOut[count + vPairNext] = 0.95;
        pairOut[count * 2 + vPairIdx] = pairOut[count * 2 + vPairNext] = 0.95;
        const pairBefore = pairOut.slice();
        applyMangaPatch(pairPx, w, region, mapping, pairOut);
        expect(pairOut).toEqual(pairBefore);
        expect(Math.abs(pairPx[(44 * w + 44) * 4] - 128)).toBeLessThanOrEqual(2);
        expect(Math.abs(pairPx[(48 * w + 52) * 4] - 128)).toBeLessThanOrEqual(2);
    });
    it('含少量孤立 JPEG 振铃噪点的近纯色气泡与压缩平滑渐变面板跳过 LaMa 模型，且 WebGPU 推理跳过节拍休眠、回退 CPU 后恢复休眠', async () => {
        // 1. 近纯色 JPEG 气泡外周带 2 个孤立残墨点 + 压缩平滑渐变面板，均应跳过 LaMa 模型
        const createSpy = vi.fn();
        const runtime = createMangaInpaintingRuntime(createSpy);
        try {
            const px = new Uint8ClampedArray(128 * 128 * 4);
            for (let y = 0; y < 128; y++) {
                for (let x = 0; x < 128; x++) {
                    const n = ((x * 5 + y * 3) % 5) - 2;
                    px.set([246 + n, 246 + n, 246 + n, 255], (y * 128 + x) * 4);
                }
            }
            for (let y = 36; y < 52; y++) {
                for (let x = 36; x < 60; x += 2) px.set([20, 20, 20, 255], (y * 128 + x) * 4);
            }
            const [box] = mangaMaskBoxes(region, 128, 128);
            px.set([20, 20, 20, 255], ((box.y0 - 1) * 128 + box.x0 + 5) * 4);
            px.set([20, 20, 20, 255], (box.y1 * 128 + box.x0 + 10) * 4);
            const repaired = await runtime.repair(px, 128, 128, [region], undefined, undefined, undefined, [{uniform: false, color: '#eee'}]);
            expect(repaired[(44 * 128 + 48) * 4]).toBeGreaterThanOrEqual(242);

            // JPEG 压缩二维平滑渐变面板（含墨迹）直接走 planNoisyGradientRepair 跳过 LaMa
            const gradPx = new Uint8ClampedArray(128 * 128 * 4);
            for (let y = 0; y < 128; y++) {
                for (let x = 0; x < 128; x++) {
                    const n = ((x * 7 + y * 5) % 5) - 2;
                    gradPx.set([
                        Math.round(40 + (x / 127) * 140 + n),
                        Math.round(80 + (y / 127) * 90 - n),
                        Math.round(200 - (x / 127) * 80 + n),
                        255,
                    ], (y * 128 + x) * 4);
                }
            }
            for (let y = 38; y < 54; y++) {
                for (let x = 38; x < 70; x += 2) gradPx.set([255, 255, 255, 255], (y * 128 + x) * 4);
            }
            const gradOut = await runtime.repair(gradPx, 128, 128, [region], undefined, undefined, undefined, [{uniform: false, color: '#888'}]);
            expect(Math.abs(gradOut[(45 * 128 + 50) * 4] - (40 + (50 / 127) * 140))).toBeLessThanOrEqual(4);
            expect(createSpy).not.toHaveBeenCalled();
        } finally {
            await runtime.dispose();
        }

        // 2. WebGPU 推理传 {skipRest: true}，GPU 运行失败回退 CPU 后再次推理传 undefined
        mocks.gpu.mockResolvedValueOnce({available: true});
        const gpuSession = {
            run: vi.fn()
                .mockResolvedValueOnce({inpainted: {data: new Float32Array(3), dispose: mocks.tensorDispose}})
                .mockRejectedValueOnce(new Error('GPU runtime lost')),
            release: vi.fn(async () => undefined),
        };
        const cpuSession = {
            run: vi.fn().mockResolvedValue({inpainted: {data: new Float32Array(3), dispose: mocks.tensorDispose}}),
            release: vi.fn(async () => undefined),
        };
        mocks.create.mockResolvedValueOnce(gpuSession).mockResolvedValueOnce(cpuSession);
        const port = await createBrowserMangaInpainter();
        const patch = {image: new Float32Array(3), mask: new Float32Array(1), width: 1, height: 1};
        mocks.pace.mockClear();
        await port.run(patch);
        expect(mocks.pace).toHaveBeenLastCalledWith(expect.any(Function), {skipRest: true});
        // 第二次触发 GPU 失败 -> CPU 回退
        await port.run(patch);
        // 第三次已处于 CPU 状态，不再跳过休眠，使用有界协作让出选项
        await port.run(patch);
        expect(mocks.pace).toHaveBeenLastCalledWith(expect.any(Function), expect.objectContaining({maxRestMs: expect.any(Number)}));
        await port.release();
    });
    it('弯曲黑边气泡在确定性快路径与 LaMa 路径（含原尺寸与缩小补丁）均不打穿气泡墙，多行无损 PNG 气泡跳过 LaMa', async () => {
        const w = 128, h = 96, cx = 64, cy = 48, rx = 44, ry = 24;
        const makeCurvedBubble = (jpegNoise = false) => {
            const buf = new Uint8ClampedArray(w * h * 4);
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                const n = jpegNoise ? ((x * 3 + y * 5) % 5) - 2 : 0;
                const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
                if (d >= 0.94 && d <= 1.04) buf.set([12, 12, 12, 255], (y * w + x) * 4);
                else buf.set([250 + n, 250 + n, 250 + n, 255], (y * w + x) * 4);
            }
            for (let y = 40; y < 56; y++) for (let x = 42; x < 86; x += 3) buf.set([18, 18, 18, 255], (y * w + x) * 4);
            return buf;
        };

        // 1) 确定性近纯色快路径：气泡边线在 mangaMaskBoxes 内侧，夹紧后直接无损清字且不调用 LaMa
        const createSpy = vi.fn();
        const runtime = createMangaInpaintingRuntime(createSpy);
        try {
            const curvedPx = makeCurvedBubble(true);
            const curvedBefore = curvedPx.slice();
            const curvedRegion = {
                text: 'Bubble', fontSize: 22,
                bbox: {x0: 36, y0: 36, x1: 92, y1: 60},
                sourceBoxes: [{x0: 36, y0: 36, x1: 92, y1: 60}],
            };
            const repaired = await runtime.repair(curvedPx, w, h, [curvedRegion], undefined, undefined, undefined, [{uniform: false, color: '#fafafa'}]);
            expect(createSpy).not.toHaveBeenCalled();
            expect(repaired[(48 * w + 60) * 4]).toBeGreaterThanOrEqual(244);
            // 气泡黑边线逐像素完好保留
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
                if (d >= 0.94 && d <= 1.04) {
                    const o = (y * w + x) * 4;
                    expect(repaired.subarray(o, o + 4)).toEqual(curvedBefore.subarray(o, o + 4));
                }
            }

            // 2) 无损 PNG 多行相邻对白气泡（spread === 0 + 相邻行互相接触外周 + 1px 残墨点）跳过 LaMa
            const pngBubble = new Uint8ClampedArray(128 * 128 * 4);
            for (let i = 0; i < pngBubble.length; i += 4) pngBubble.set([252, 252, 252, 255], i);
            const lineA = {x0: 28, y0: 32, x1: 96, y1: 48};
            const lineB = {x0: 28, y0: 50, x1: 96, y1: 66};
            for (let x = 34; x < 90; x += 2) {
                pngBubble.set([15, 15, 15, 255], (40 * 128 + x) * 4);
                pngBubble.set([15, 15, 15, 255], (58 * 128 + x) * 4);
            }
            const multiRegion = {
                text: 'Line 1 Line 2', fontSize: 16,
                bbox: {x0: 28, y0: 32, x1: 96, y1: 66},
                sourceBoxes: [lineA, lineB],
            };
            const [maskA] = mangaMaskBoxes(multiRegion, 128, 128);
            // 在第 1 行外周放 1 个 1px 孤立残墨点，应被 cleanClippedHalo 清理
            pngBubble.set([20, 20, 20, 255], ((maskA.y0 - 1) * 128 + 50) * 4);
            const multiOut = await runtime.repair(pngBubble, 128, 128, [multiRegion], undefined, undefined, undefined, [{uniform: false, color: '#fcfcfc'}]);
            expect(createSpy).not.toHaveBeenCalled();
            expect(multiOut[(40 * 128 + 50) * 4]).toBe(252);
            expect(multiOut[(58 * 128 + 50) * 4]).toBe(252);
            expect(multiOut[((maskA.y0 - 1) * 128 + 50) * 4]).toBe(252);
        } finally {
            await runtime.dispose();
        }

        // 3) LaMa 路径（createMangaPatch + applyMangaPatch）：弯曲黑边侵入源框四角时，蒙版与回写均严格停在黑边内侧
        const lamaPx = makeCurvedBubble(false);
        const lamaBefore = lamaPx.slice();
        const tightRegion = {
            text: 'Tight', fontSize: 22,
            bbox: {x0: 28, y0: 30, x1: 100, y1: 66},
            sourceBoxes: [{x0: 28, y0: 30, x1: 100, y1: 66}],
        };
        const mapping = createMangaPatch(lamaPx, w, h, tightRegion);
        const count = mapping.patch.width * mapping.patch.height;
        const whiteOut = new Float32Array(count * 3).fill(1);
        applyMangaPatch(lamaPx, w, tightRegion, mapping, whiteOut);
        // 内部文字区域被修补为亮色，黑色椭圆气泡墙逐像素未被打穿
        expect(lamaPx[(48 * w + 60) * 4]).toBeGreaterThanOrEqual(250);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
            if (d >= 0.94 && d <= 1.04) {
                const o = (y * w + x) * 4;
                expect(lamaPx.subarray(o, o + 4)).toEqual(lamaBefore.subarray(o, o + 4));
            }
        }
        // 多框带弯角跨度与空行（rx0 >= rx1）在 createMangaPatch / applyMangaPatch 中均被安全跳过
        const walled = new Uint8ClampedArray(128 * 96 * 4);
        for (let i = 0; i < walled.length; i += 4) walled.set([252, 252, 252, 255], i);
        for (let x = 0; x < 128; x++) walled.set([10, 10, 10, 255], (30 * 128 + x) * 4);
        for (let y = 34; y < 50; y++) walled.set([10, 10, 10, 255], (y * 128 + 28) * 4);
        // 第 2 框顶部 y=45 画一条向右延伸出源框的斜/横暗线覆盖整行，使 collectMangaInteriorSpans 产生空行 rx0 >= rx1
        for (let x = 28; x < 120; x++) walled.set([10, 10, 10, 255], (46 * 128 + x) * 4);
        const walledMulti = {
            text: 'Walled', fontSize: 10,
            bbox: {x0: 28, y0: 30, x1: 96, y1: 60},
            sourceBoxes: [{x0: 28, y0: 30, x1: 96, y1: 42}, {x0: 28, y0: 30, x1: 96, y1: 42}, {x0: 28, y0: 44, x1: 96, y1: 60}],
        };
        const walledMap = createMangaPatch(walled, 128, 96, walledMulti);
        const walledOut = walled.slice();
        applyMangaPatch(walledOut, 128, walledMulti, walledMap, new Float32Array(walledMap.patch.width * walledMap.patch.height * 3).fill(1));
        expect(walledOut[(30 * 128 + 50) * 4]).toBe(10);
        expect(walledOut[(46 * 128 + 50) * 4]).toBe(10);
    });
    it('applyMangaPatch 支持偏暖泛黄黑白扫描纸单色投影（95 分位消除局部高饱和色斑）与切向中位值羽化防暗晕内渗', () => {
        const w = 128, h = 128;
        // 1) 偏暖泛黄纸底 [246, 238, 222]（chroma = 24），LaMa 输出带绿/品红低色噪及 1.5% 高饱和品红色斑（chroma = 150 > 64）
        const warmPx = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < warmPx.length; i += 4) warmPx.set([246, 238, 222, 255], i);
        const mapping = createMangaPatch(warmPx, w, h, region);
        const count = mapping.patch.width * mapping.patch.height;
        const out = new Float32Array(count * 3);
        let masked = 0;
        for (let i = 0; i < count; i++) {
            if (mapping.patch.mask[i] !== 0 && masked++ < 15) {
                // 局部高饱和品红色斑（占比 < 1%），旧逻辑单点 maxOutChroma > 64 会放弃整块单色投影
                out[i] = 0.95; out[count + i] = 0.35; out[count * 2 + i] = 0.92;
            } else {
                out[i] = 230 / 255; out[count + i] = 248 / 255; out[count * 2 + i] = 232 / 255;
            }
        }
        applyMangaPatch(warmPx, w, region, mapping, out);
        // 整个蒙版被投影回偏暖纸色（R > G > B，消除绿/品红色斑）
        const mid = (45 * w + 50) * 4;
        expect(warmPx[mid]).toBeGreaterThan(warmPx[mid + 1]);
        expect(warmPx[mid + 1]).toBeGreaterThan(warmPx[mid + 2]);
        // 高饱和品红色斑所在像素也已被投影去除品红偏色
        const [box] = mangaMaskBoxes(region, w, h);
        const blotch = (box.y0 * w + box.x0) * 4;
        expect(warmPx[blotch]).toBeGreaterThanOrEqual(warmPx[blotch + 2]);

        // 2) 外周为低色度但混合双色相（浅粉+浅蓝，varTint > 36）时不得误判为单色
        const mixedPastel = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            mixedPastel.set(x < 60 ? [250, 224, 224, 255] : [224, 224, 250, 255], (y * w + x) * 4);
        }
        const pastelMap = createMangaPatch(mixedPastel, w, h, region);
        const pastelCount = pastelMap.patch.width * pastelMap.patch.height;
        const tintedOut = new Float32Array(pastelCount * 3);
        for (let i = 0; i < pastelCount; i++) { tintedOut[i] = 0.7; tintedOut[pastelCount + i] = 0.9; tintedOut[pastelCount * 2 + i] = 0.7; }
        applyMangaPatch(mixedPastel, w, region, pastelMap, tintedOut);
        expect(mixedPastel[(45 * w + 50) * 4 + 1] - mixedPastel[(45 * w + 50) * 4]).toBeGreaterThan(35);

        // 3) 全纯红饱和输出（chroma = 255，覆盖 p95Chroma 到达 255 退出分支）不得被去色
        const monoPx = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < monoPx.length; i += 4) monoPx.set([240, 240, 240, 255], i);
        const pureRed = new Float32Array(count * 3);
        for (let i = 0; i < count; i++) { pureRed[i] = 1; pureRed[count + i] = 0; pureRed[count * 2 + i] = 0; }
        applyMangaPatch(monoPx, w, region, mapping, pureRed);
        expect(monoPx[(45 * w + 50) * 4]).toBe(255);
        expect(monoPx[(45 * w + 50) * 4 + 1]).toBe(0);

        // 4) 外沿离群暗光晕（205 落在 240 气泡外周，差值 35 <= 48）被切向局部中位值过滤，不向内拉暗 2px
        const haloPx = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < haloPx.length; i += 4) haloPx.set([240, 240, 240, 255], i);
        // 顶边放 2px 连续残墨暗晕 [205, 205, 205]（diff = 35 <= 48，旧羽化会拉暗内侧 2px）
        haloPx.set([205, 205, 205, 255], ((box.y0 - 1) * w + box.x0 + 10) * 4);
        haloPx.set([205, 205, 205, 255], ((box.y0 - 1) * w + box.x0 + 11) * 4);
        // 在最靠近图像左缘处（仅有 2 个切向邻域）也放 1px 合法底色，覆盖 n === 2 分支
        const cornerRegion = {...region, fontSize: 10, bbox: {x0: 2, y0: 20, x1: 24, y1: 40}};
        const cornerMap = createMangaPatch(haloPx, w, h, cornerRegion);
        const flatOut = new Float32Array(count * 3).fill(240 / 255);
        applyMangaPatch(haloPx, w, region, mapping, flatOut);
        expect(haloPx[(box.y0 * w + box.x0 + 10) * 4]).toBe(240);
        expect(haloPx[((box.y0 + 1) * w + box.x0 + 10) * 4]).toBe(240);
        expect(haloPx[(box.y0 * w + box.x0 + 11) * 4]).toBe(240);
        const cornerPx = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < cornerPx.length; i += 4) cornerPx.set([240, 240, 240, 255], i);
        const cornerOut = new Float32Array(cornerMap.patch.width * cornerMap.patch.height * 3).fill(220 / 255);
        applyMangaPatch(cornerPx, w, cornerRegion, cornerMap, cornerOut);
        expect(cornerPx[(18 * w + 0) * 4]).toBeGreaterThan(220);
        // 切向邻域不足 2 个有效像素（两侧全透明）时安全放行羽化（覆盖 n < 2 分支）
        const isolatedBorderPx = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < isolatedBorderPx.length; i += 4) isolatedBorderPx.set([240, 240, 240, 255], i);
        for (const dx of [-2, -1, 1, 2]) isolatedBorderPx[((box.y0 - 1) * w + box.x0 + 15 + dx) * 4 + 3] = 0;
        const isoMap = createMangaPatch(isolatedBorderPx, w, h, region);
        applyMangaPatch(isolatedBorderPx, w, region, isoMap, new Float32Array(isoMap.patch.width * isoMap.patch.height * 3).fill(220 / 255));
        expect(isolatedBorderPx[(box.y0 * w + box.x0 + 15) * 4]).toBe(Math.round(220 * 0.65 + 240 * 0.35));
    });

    it('P1 prewarm 仅在 jobs>=2 且模型已缓存时预热，吞掉预热错误且不阻断正式修补，空闲自动释放',async()=>{
        // 1. 默认门控：低核 (jobs=1) 或未缓存时跳过预热
        vi.stubGlobal('navigator',{hardwareConcurrency:4,deviceMemory:8});
        mocks.inpaintCached.mockResolvedValue(true);
        await mangaInpaintingRuntime.prewarm();
        expect(mocks.workerPrepare).not.toHaveBeenCalled();

        vi.stubGlobal('navigator',{hardwareConcurrency:8,deviceMemory:8});
        mocks.inpaintCached.mockResolvedValueOnce(false);
        await mangaInpaintingRuntime.prewarm();
        expect(mocks.workerPrepare).not.toHaveBeenCalled();

        // 2. 高核 + 已缓存：预热一次；再次 prewarm 因已暖而跳过；空闲后自动释放
        mocks.inpaintCached.mockResolvedValue(true);
        await mangaInpaintingRuntime.prewarm();
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();
        await mangaInpaintingRuntime.prewarm();
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(180000);
        expect(mocks.workerRelease).toHaveBeenCalledWith('inpaint');

        // 3. 预热前已中止或 canPrewarm 抛错：均直接跳过
        const aborted=new AbortController();aborted.abort();
        await mangaInpaintingRuntime.prewarm(aborted.signal);
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();
        mocks.inpaintCached.mockRejectedValueOnce(new Error('cache unavailable'));
        await mangaInpaintingRuntime.prewarm();
        expect(mocks.workerPrepare).toHaveBeenCalledOnce();

        // 4. 预热失败仅在预热路径吞掉，不挂空闲定时器；后续正式 repair 仍正常创建并抛出真实错误
        const failingPort={run:vi.fn(async patch=>zero(patch)),release:vi.fn()};
        const create=vi.fn().mockRejectedValueOnce(new Error('prewarm boom')).mockResolvedValueOnce(failingPort);
        const runtime=createMangaInpaintingRuntime(create,async()=>true);
        await runtime.prewarm();
        expect(create).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
        await runtime.repair(pixels(),128,128,[region]);
        expect(create).toHaveBeenCalledTimes(2);
        await runtime.dispose();

        // 5. 等待 canPrewarm 期间被中止或排队中已暖：进入队列后直接跳过 create
        const gate=deferred<boolean>();
        const raceCreate=vi.fn(async()=>failingPort);
        const raceRuntime=createMangaInpaintingRuntime(raceCreate,()=>gate.promise);
        const raceAbort=new AbortController();
        const pendingPrewarm=raceRuntime.prewarm(raceAbort.signal);
        raceAbort.abort();
        gate.resolve(true);
        await pendingPrewarm;
        expect(raceCreate).not.toHaveBeenCalled();

        // 6. 并发预热与正式修补共享单次 create，进度透传给等待中的 repair
        const initGate=deferred<typeof failingPort>();
        let emitFromCreate!:((percent?:number,initializing?:boolean)=>void);
        const sharedCreate=vi.fn((_sig?:AbortSignal,progress?:(percent?:number,initializing?:boolean)=>void)=>{
            emitFromCreate=progress!;
            return initGate.promise;
        });
        const sharedRuntime=createMangaInpaintingRuntime(sharedCreate,async()=>true);
        const warming=sharedRuntime.prewarm();
        await tick();
        const progressCalls:Array<[number|undefined,boolean|undefined]>=[];
        const repairing=sharedRuntime.repair(pixels(),128,128,[region],undefined,(p,i)=>progressCalls.push([p,i]));
        emitFromCreate(50,false);
        initGate.resolve(failingPort);
        await Promise.all([warming,repairing]);
        expect(sharedCreate).toHaveBeenCalledOnce();
        expect(progressCalls).toContainEqual([50,false]);
        await sharedRuntime.dispose();
    });

    it('P3+P6 1-ahead 补丁流水线与非重叠复杂页就地复用：结果逐字节一致，重叠页保留独立副本',async()=>{
        const w=256,h=256;
        const makeTex=()=>{
            const buf=new Uint8ClampedArray(w*h*4).fill(255);
            for(let y=0;y<h;y++)for(let x=0;x<w;x++){
                const v=(x*7+y*13)%251;
                buf.set([v,(v+40)%255,(v+90)%255,255],(y*w+x)*4);
            }
            return buf;
        };
        const farA={text:'A',fontSize:16,bbox:{x0:20,y0:20,x1:60,y1:50}};
        const farB={text:'B',fontSize:16,bbox:{x0:180,y0:180,x1:220,y1:210}};
        const nearB={text:'NEAR',fontSize:16,bbox:{x0:55,y0:30,x1:95,y1:60}};

        // 非重叠两区域 + reuseResultPixels:true -> 原位写入且与非复用输出逐字节一致
        const refInput=makeTex();
        const port={run:vi.fn(async patch=>new Float32Array(patch.width*patch.height*3).fill(0.5)),release:vi.fn()};
        const runtime=createMangaInpaintingRuntime(async()=>port);
        const refOut=await runtime.repair(refInput,w,h,[farA,farB]);
        expect(refOut).not.toBe(refInput);
        const ownedInput=makeTex();
        const inPlaceOut=await runtime.repair(ownedInput,w,h,[farA,farB],undefined,undefined,undefined,undefined,{reuseResultPixels:true});
        expect(inPlaceOut).toBe(ownedInput);
        expect(inPlaceOut).toEqual(refOut);

        // 重叠两区域 + reuseResultPixels:true -> 自动回退独立副本，保护邻区上下文读取，结果逐字节一致
        const overlapRef=await runtime.repair(makeTex(),w,h,[farA,nearB]);
        const overlapOwned=makeTex(),overlapOrig=overlapOwned.slice();
        const overlapOut=await runtime.repair(overlapOwned,w,h,[farA,nearB],undefined,undefined,undefined,undefined,{reuseResultPixels:true});
        expect(overlapOut).not.toBe(overlapOwned);
        expect(overlapOwned).toEqual(overlapOrig);
        expect(overlapOut).toEqual(overlapRef);

        // 单区域复杂页 + reuseResultPixels:true -> 直接就地复用
        const singleOwned=makeTex();
        const singleOut=await runtime.repair(singleOwned,w,h,[farA],undefined,undefined,undefined,undefined,{reuseResultPixels:true});
        expect(singleOut).toBe(singleOwned);

        // 混合页（均匀 + 渐变简单修补 + 远处复杂区）+ reuseResultPixels:true -> 就地复用且跳过均匀区、保留简单修补
        const mixedInput=new Uint8ClampedArray(w*h*4).fill(255);
        for(let y=0;y<h;y++)for(let x=0;x<w;x++)mixedInput.set([40+(x>>1),50+(y>>1),80,255],(y*w+x)*4);
        for(let y=170;y<225;y++)for(let x=170;x<230;x++){const v=(x+y)%2*255;mixedInput.set([v,v,v,255],(y*w+x)*4);}
        const uniformRegion={text:'U',fontSize:12,bbox:{x0:10,y0:180,x1:40,y1:200}};
        const mixedRef=await runtime.repair(mixedInput.slice(),w,h,[uniformRegion,farA,farB],undefined,undefined,undefined,[{uniform:true,color:'#fff'},{uniform:false,color:'#fff'},{uniform:false,color:'#fff'}]);
        const mixedOwned=mixedInput.slice();
        const mixedInPlace=await runtime.repair(mixedOwned,w,h,[uniformRegion,farA,farB],undefined,undefined,undefined,[{uniform:true,color:'#fff'},{uniform:false,color:'#fff'},{uniform:false,color:'#fff'}],{reuseResultPixels:true});
        expect(mixedInPlace).toBe(mixedOwned);
        expect(mixedInPlace).toEqual(mixedRef);

        // 1-ahead 流水线：首块推理未完成时中止，不进入第二块
        const gate=deferred<Float32Array<ArrayBuffer>>();
        port.run.mockReturnValueOnce(gate.promise);
        const abort=new AbortController();
        const pending=runtime.repair(makeTex(),w,h,[farA,farB],abort.signal);
        await tick();
        abort.abort();
        gate.resolve(new Float32Array(128*128*3));
        await expect(pending).rejects.toMatchObject({name:'AbortError'});
        await runtime.dispose();
    });

    it('渐变气泡底边与右边蓝通道偏差超过 1 时拒绝纯渐变快路径并交回模型', async () => {
        const w = 64, h = 64;
        const makeGrad = () => {
            const px = new Uint8ClampedArray(w * h * 4);
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    px.set([20 + x, 40 + y, 80 + x, 255], (y * w + x) * 4);
                }
            }
            return px;
        };
        const r = {text: 'Hi', fontSize: 10, bbox: {x0: 20, y0: 20, x1: 40, y1: 30}};
        const [box] = mangaMaskBoxes(r, w, h);
        const port = {run: vi.fn(async (patch: {width: number; height: number}) => new Float32Array(patch.width * patch.height * 3)), release: vi.fn(async () => undefined)};
        const runtime = createMangaInpaintingRuntime(async () => port);
        try {
            const bottomBad = makeGrad();
            for (let x = box.x0 + 2; x < box.x1 - 2; x++) bottomBad[(box.y1 * w + x) * 4 + 2] = 0;
            await runtime.repair(bottomBad, w, h, [r], undefined, undefined, undefined, [{uniform: false, color: '#fff'}]);
            expect(port.run).toHaveBeenCalledTimes(1);

            const rightBad = makeGrad();
            for (let y = box.y0 + 2; y < box.y1 - 2; y++) rightBad[(y * w + box.x1) * 4 + 2] = 0;
            await runtime.repair(rightBad, w, h, [r], undefined, undefined, undefined, [{uniform: false, color: '#fff'}]);
            expect(port.run).toHaveBeenCalledTimes(2);

            const innerAlpha = makeGrad();
            innerAlpha[((box.y0 + 2) * w + box.x0 + 2) * 4 + 3] = 128;
            await runtime.repair(innerAlpha, w, h, [r], undefined, undefined, undefined, [{uniform: false, color: '#fff'}]);
            expect(port.run).toHaveBeenCalledTimes(3);
        } finally {
            await runtime.dispose();
        }
    });

    it('inpaintPatch 复用准入、串行队列、错误释放与空闲释放生命周期', async () => {
        vi.useFakeTimers();
        const patch = {image: new Float32Array(12), mask: new Float32Array(4), width: 2, height: 2};
        const out = new Float32Array(12).fill(0.5);
        const port = {
            run: vi.fn()
                .mockResolvedValueOnce(out)
                .mockRejectedValueOnce(new Error('patch fail')),
            release: vi.fn().mockRejectedValueOnce(new Error('release fail')),
        };
        const create = vi.fn(async () => port);
        const runtime = createMangaInpaintingRuntime(create);
        try {
            expect(await runtime.inpaintPatch(patch)).toBe(out);
            expect(create).toHaveBeenCalledTimes(1);
            await expect(runtime.inpaintPatch(patch)).rejects.toThrow('patch fail');
            expect(port.release).toHaveBeenCalledTimes(1);

            const ac = new AbortController();
            const abortedPort = {run: vi.fn(async () => {ac.abort(); throw Object.assign(new Error('aborted'), {name: 'AbortError'});}), release: vi.fn(async () => undefined)};
            const abortedRuntime = createMangaInpaintingRuntime(async () => abortedPort);
            await expect(abortedRuntime.inpaintPatch(patch, ac.signal)).rejects.toMatchObject({name: 'AbortError'});
            expect(abortedPort.release).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(180_000);
            await Promise.resolve();
            expect(abortedPort.release).toHaveBeenCalledTimes(1);
        } finally {
            await runtime.dispose();
            vi.useRealTimers();
        }
    });

    it('远距纹理区域不合并并预构建下一块，邻近区域合并时回退 bbox 作为 sourceBoxes', async () => {
        const w = 800, h = 800;
        const pixels = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const p = (y * w + x) * 4;
            pixels[p] = (x * 37 + y * 13) & 255;
            pixels[p + 1] = (x * 19 + y * 43) & 255;
            pixels[p + 2] = (x * 53 + y * 7) & 255;
            pixels[p + 3] = 255;
        }
        const run = vi.fn(async (patch: {width: number; height: number}) => new Float32Array(patch.width * patch.height * 3).fill(0.5));
        const port = {run, release: vi.fn(async () => undefined)};
        const runtime = createMangaInpaintingRuntime(async () => port);
        try {
            // 3 regions: first two nearby (coalesced without sourceBoxes), third >512px away (stays separate -> triggers prefetch)
            const out = await runtime.repair(pixels, w, h, [
                {text: 'A', bbox: {x0: 10, y0: 10, x1: 60, y1: 40}, fontSize: 16},
                {text: 'B', bbox: {x0: 70, y0: 10, x1: 120, y1: 40}, fontSize: 20},
                {text: 'C', bbox: {x0: 660, y0: 660, x1: 720, y1: 700}, fontSize: 16},
            ]);
            expect(out.byteLength).toBe(pixels.byteLength);
            expect(run).toHaveBeenCalledTimes(2);
        } finally {
            await runtime.dispose();
        }
    });

    it('Bug #1: mangaInpaintingRuntime.inpaintPatch 不传 materialize，支持 GPU->CPU 回退重试而不抛出 TypeError', async () => {
        const patch = {image: new Float32Array(12).fill(0.5), mask: new Float32Array(4).fill(1), width: 2, height: 2};
        const expected = new Float32Array(12).fill(0.75);
        mocks.workerRequest.mockImplementationOnce(async (message, _signal, _notify, _inputFactory, materialize) => {
            expect(materialize).toBeUndefined();
            expect(message).toEqual({type: 'inpaint', patch});
            expect(message.patch.image.byteLength).toBe(48);
            expect(message.patch.mask.byteLength).toBe(16);
            return expected;
        });
        const out = await mangaInpaintingRuntime.inpaintPatch(patch);
        expect(out).toBe(expected);
        expect(mocks.workerPrepare).toHaveBeenCalledWith('inpaint', undefined, expect.any(Function));
    });

    it('Bug #9: probeWebGpu 后取消跳过编译、mask 构造抛错释放 image、单张量 dispose 抛错不泄漏其余张量', async () => {
        // 1) probeWebGpu 期间取消：不得调用 InferenceSession.create
        const gpuGate = deferred<{available: boolean; info: string}>();
        mocks.gpu.mockReturnValueOnce(gpuGate.promise);
        const abortCtrl = new AbortController();
        const creating = createBrowserMangaInpainter(abortCtrl.signal);
        await tick();
        abortCtrl.abort();
        gpuGate.resolve({available: true, info: 'gpu'});
        await expect(creating).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.create).not.toHaveBeenCalled();

        // 2) mask 构造抛错：已创建的 image 仍被释放，未创建的 mask 安全跳过
        const painter = await createBrowserMangaInpainter();
        const patch = {image: new Float32Array(12), mask: new Float32Array(4), width: 2, height: 2};
        mocks.tensor.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
            throw new Error('mask OOM');
        });
        await expect(painter.run(patch)).rejects.toThrow('mask OOM');
        expect(mocks.tensorDispose).toHaveBeenCalledTimes(1);

        // 3) image.dispose() 抛错时，mask.dispose() 和 output.inpainted.dispose() 仍正常执行且不吞主结果
        mocks.tensorDispose.mockReset()
            .mockImplementationOnce(() => { throw new Error('webgpu lost'); })
            .mockImplementationOnce(() => undefined);
        mocks.outputDispose.mockReset();
        const result = await painter.run(patch);
        expect(result).toEqual(new Float32Array([0.25]));
        expect(mocks.tensorDispose).toHaveBeenCalledTimes(2);
        expect(mocks.outputDispose).toHaveBeenCalledTimes(1);
        await painter.release();
    });

    it('Bug #9: 预取消 repair 不泄漏 preparing 监听器，失败时 service 为空不挂空闲定时器', async () => {
        const preAborted = new AbortController();
        preAborted.abort();
        const leakedListener = vi.fn();
        const port = {run: vi.fn(async (patch: {width: number; height: number}) => zero(patch)), release: vi.fn(async () => undefined)};
        const create = vi.fn(async (_sig?: AbortSignal, progress?: (percent?: number, initializing?: boolean) => void) => {
            progress?.(42, false);
            return port;
        });
        const runtime = createMangaInpaintingRuntime(create);
        try {
            await expect(runtime.repair(pixels(), 128, 128, [region], preAborted.signal, leakedListener))
                .rejects.toMatchObject({name: 'AbortError'});
            expect(vi.getTimerCount()).toBe(0);

            const activeListener = vi.fn();
            await runtime.repair(pixels(), 128, 128, [region], undefined, activeListener);
            expect(leakedListener).not.toHaveBeenCalled();
            expect(activeListener).toHaveBeenCalledWith(42, false);
            expect(vi.getTimerCount()).toBe(1);
        } finally {
            await runtime.dispose();
        }

        const failRuntime = createMangaInpaintingRuntime(async () => { throw new Error('create failed'); });
        const patch = {image: new Float32Array(12), mask: new Float32Array(4), width: 2, height: 2};
        await expect(failRuntime.inpaintPatch(patch)).rejects.toThrow('create failed');
        expect(vi.getTimerCount()).toBe(0);
    });
});
