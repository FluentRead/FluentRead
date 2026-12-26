import {afterEach,describe,expect,it,vi} from 'vitest';
import {createRequire} from 'node:module';
import {
    buildDirectRecognitionBatches,
    createMangaRecognitionInput,
    MANGA_RECOGNITION_INPUT_RECORDS,
    snapRecognitionBatchWidth,
    type MangaRecognitionInputObserver,
    type MangaRecognitionBatchReceipt,
} from '@/src/features/image-translation/ocr/mangaRecognitionInput';
import {planMangaOcrTiles, SINGLE_TILE_MAX_SIDE} from '@/src/features/image-translation/ocr/mangaOcrTiles';
import {createMangaOcrColorAdapter,withMangaOcrColorRead} from '@/src/features/image-translation/ocr/mangaOcrColor';

const image=(width=8,color=[255,0,255,255])=>{
    const data=new Uint8ClampedArray(width*48*4);
    for(let offset=0;offset<data.length;offset+=4)data.set([255,255,255,255],offset);
    data.set(color,(width+1)*4);
    return {data};
};
const normalized=(value:number)=>Math.fround(value*(1/127.5)-1);
function stacked(images:Array<{data:Uint8ClampedArray}>,widths:number[],order=[0,1,2],pad=Math.max(...widths)){
    const data=new Float32Array(images.length*3*48*pad);
    for(let row=0;row<images.length;row++)for(let channel=0;channel<3;channel++)for(let y=0;y<48;y++)for(let x=0;x<pad;x++){
        data[(row*3+channel)*48*pad+y*pad+x]=normalized(images[row].data[(y*widths[row]+Math.min(x,widths[row]-1))*4+order[channel]]);
    }
    return data;
}
const start=(count:number,batchSize=6,order:'bgr'|'rgb'='bgr',observer?:MangaRecognitionInputObserver)=>{
    const input=createMangaRecognitionInput(order,observer);input.adapter.beginPage();input.beginRun({cropCount:count,batchSize,enabled:true});return input;
};
const capture=(input:ReturnType<typeof start>,sample:ReturnType<typeof image>,width=8)=>input.adapter.transform(width,48,()=>sample,value=>value);
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});

describe('原批次三通道输入的完整性与资源合同',()=>{
    it.each(['bgr','rgb'] as const)('只在整批验证成功后改写既有数组为%s，分别复制每通道真实右边缘',order=>{
        const a=image(8,[255,13,50,255]),b=image(10,[12,220,74,255]),input=start(2,6,order),aBefore=a.data.slice(),bBefore=b.data.slice();
        expect(capture(input,b,10)).toBe(b);expect(capture(input,a)).toBe(a);
        expect(input.retainedPixels).toBe(18*48);expect(input.pendingReads).toBe(2);
        const data=stacked([a,b],[8,10],[0,0,0]);
        input.patchInput(['float32',data,[2,3,48,10]]);
        expect(data).toEqual(stacked([a,b],[8,10],order==='bgr'?[2,1,0]:[0,1,2]));
        expect(a.data).toEqual(aBefore);expect(b.data).toEqual(bBefore);expect(input.retainedPixels).toBe(0);expect(input.pendingReads).toBe(0);input.endRun();
    });
    it.each(['args','type','data','dims','count','channels','height','width','length','rrr','red','pad'])('晚期%s不匹配时整批逐byte不变、首因同对象重抛',kind=>{
        const a=image(8,[125,13,50,255]),b=image(10,[22,220,74,255]),input=start(2);capture(input,a);capture(input,b,10);
        let data=stacked([a,b],[8,10],[0,0,0]);const dimensions=[2,3,48,10],args:unknown[]=['float32',data,dimensions];
        if(kind==='args')args.push('unknown');if(kind==='type')args[0]='float64';if(kind==='data')args[1]=new Uint8Array(data.length);
        if(kind==='dims')args[2]=[2,3,48,NaN];if(kind==='count')dimensions[0]=1;if(kind==='channels')dimensions[1]=1;
        if(kind==='height')dimensions[2]=47;if(kind==='width'){dimensions[3]=11;args[1]=data=new Float32Array(2*3*48*11);}
        if(kind==='length')args[1]=data=data.slice(1);if(kind==='rrr')data[48*10]=.77;
        if(kind==='red')for(let c=0;c<3;c++)data[c*48*10]=.5;
        if(kind==='pad')for(let c=0;c<3;c++)data[c*48*10+9]=.5;
        const before=data.slice();let native:unknown;
        try{input.patchInput(args);}catch(error){native=error;}
        expect(native).toBeInstanceOf(Error);expect(data).toEqual(before);
        try{input.endRun();throw Error('missing first cause');}catch(error){expect(error).toBe(native);}
        expect(input.retainedPixels).toBe(0);expect(input.pendingReads).toBe(0);
    });
    it('缺读、额外读、Tensor之后的新读以及嵌套run均fail closed',()=>{
        const sample=image(),input=start(2);capture(input,sample);
        expect(()=>input.patchInput(['float32',stacked([sample],[8],[0,0,0]),[1,3,48,8]])).toThrow('不匹配');expect(()=>input.endRun()).toThrow('不匹配');
        const next=start(1);capture(next,sample);expect(()=>capture(next,sample)).toThrow('不匹配');expect(()=>next.endRun()).toThrow('不匹配');
        const after=start(1);capture(after,sample);after.patchInput(['float32',stacked([sample],[8],[0,0,0]),[1,3,48,8]]);expect(()=>capture(after,sample)).toThrow('不匹配');expect(()=>after.endRun()).toThrow('不匹配');
        const nested=start(1);expect(()=>nested.beginRun({cropCount:1,batchSize:1,enabled:true})).toThrow('不匹配');expect(()=>nested.endRun()).toThrow('不匹配');
    });
    it.each([{width:7,height:48},{width:8.5,height:48},{width:8,height:47}])('未知读回尺寸%j不进入关联',({width,height})=>{
        const input=start(1);expect(()=>input.adapter.transform(width,height,()=>image(),value=>value)).toThrow('不匹配');expect(()=>input.endRun()).toThrow('不匹配');
    });
    it('读回失败、无效RGBA与replace失败保存同一首因；page重置不继承错误',()=>{
        for(const stage of ['read','data','replace']){
            const input=start(1),native=new Error(stage);let actual:unknown;
            try{input.adapter.transform(8,48,()=>{if(stage==='read')throw native;return stage==='data'?{data:new Uint8ClampedArray(1)}:image();},()=>{throw native;});}catch(error){actual=error;}
            if(stage!=='data')expect(actual).toBe(native);expect(()=>input.patchInput(['float32',new Float32Array(3*48*8),[1,3,48,8]])).toThrow(actual as Error);
            try{input.endRun();}catch(error){expect(error).toBe(actual);}
            input.adapter.endPage();input.adapter.beginPage();input.beginRun({cropCount:0,batchSize:1,enabled:true});expect(()=>input.endRun()).not.toThrow();
        }
    });
    it.each(['abort','end','begin'])('读回期间%s后不保留过期像素，取消在构造前阻止推理',kind=>{
        const input=createMangaRecognitionInput(),abort=new AbortController();input.adapter.beginPage(abort.signal);input.beginRun({cropCount:1,batchSize:1,enabled:true});
        input.adapter.transform(8,48,()=>{if(kind==='abort')abort.abort();else if(kind==='end')input.adapter.endPage();else input.adapter.beginPage();return image();},value=>value);
        expect(input.retainedPixels).toBe(0);
        if(kind==='abort'){expect(()=>input.patchInput(['float32',new Float32Array(3*48*8),[1,3,48,8]])).toThrow('已取消');expect(()=>input.endRun()).toThrow('已取消');}
        else {expect(()=>input.patchInput([])).not.toThrow();input.endRun();}
    });
    it.each([{enabled:false,cropCount:1,batchSize:6},{enabled:true,cropCount:0,batchSize:6},{enabled:true,cropCount:MANGA_RECOGNITION_INPUT_RECORDS+1,batchSize:6},
        {enabled:true,cropCount:1.5,batchSize:6},{enabled:true,cropCount:1,batchSize:0},{enabled:true,cropCount:1,batchSize:Infinity}])('已知未准入%j精确走旧增强RRR，无RGB数据队列',options=>{
        const input=createMangaRecognitionInput(),legacy=createMangaOcrColorAdapter(),a=image(),b={data:a.data.slice()};input.adapter.beginPage();legacy.beginPage();input.beginRun(options);
        expect(input.adapter.transform(8,48,()=>a,value=>value)).toEqual(legacy.transform(8,48,()=>b,value=>value));expect(a.data).toEqual(b.data);
        expect(a.data[(8+1)*4]).toBeLessThan(255);expect(input.retainedPixels).toBe(0);input.patchInput([]);input.endRun();
    });
    it('同页RGB与旧增强共用2MP；超额/超单框预算原R保持，新的页重置',()=>{
        const input=createMangaRecognitionInput();input.adapter.beginPage();const sample=image(5000);
        for(let index=0;index<8;index++){input.beginRun({cropCount:1,batchSize:1,enabled:true});capture(input,sample,5000);input.patchInput(['float32',stacked([sample],[5000],[0,0,0]),[1,3,48,5000]]);input.endRun();}
        input.beginRun({cropCount:1,batchSize:1,enabled:false});const denied=image(5000);expect(capture(input,denied,5000)).toBeUndefined();expect(denied.data[(5000+1)*4]).toBe(255);input.endRun();
        input.beginRun({cropCount:2,batchSize:6,enabled:true});const huge=image(5462),last=image(5000);expect(capture(input,huge,5462)).toBeUndefined();expect(capture(input,last,5000)).toBeUndefined();
        const data=stacked([last,huge],[5000,5462],[0,0,0]),before=data.slice();input.patchInput(['float32',data,[2,3,48,5462]]);expect(data).toEqual(before);input.endRun();
        input.adapter.endPage();input.adapter.beginPage();input.beginRun({cropCount:1,batchSize:1,enabled:false});const fresh=image(5000);expect(capture(input,fresh,5000)).toBe(fresh);expect(fresh.data[(5000+1)*4]).toBeLessThan(255);input.endRun();
    });
    it('未beginPage时保持旧无效果，已入stack批次逐次释放且未读finally也能释放',()=>{
        const input=createMangaRecognitionInput();input.beginRun({cropCount:1,batchSize:1,enabled:true});expect(capture(input,image())).toBeUndefined();input.patchInput([]);input.endRun();
        input.adapter.beginPage();input.beginRun({cropCount:2,batchSize:1,enabled:true});const a=image(),b=image(9);capture(input,b,9);capture(input,a);
        input.patchInput(['float32',stacked([a],[8],[0,0,0]),[1,3,48,8]]);expect(input.retainedPixels).toBe(9*48);expect(input.pendingReads).toBe(1);
        expect(()=>input.endRun()).toThrow('不完整');expect(input.retainedPixels).toBe(0);expect(input.pendingReads).toBe(0);
    });
    it('同一批的已准入小裁图改BGR，超单框上限行仍逐值保持旧RRR',()=>{
        const input=start(2),a=image(),b=image(5462);capture(input,a);expect(capture(input,b,5462)).toBeUndefined();
        const data=stacked([a,b],[8,5462],[0,0,0]),expected=data.slice();expected.set(stacked([a],[8],[2,1,0],5462));
        input.patchInput(['float32',data,[2,3,48,5462]]);expect(data.every((value,index)=>value===expected[index])).toBe(true);
        expect(input.retainedPixels).toBe(0);input.endRun();
    });
    it('200个已消费裁图在最后native仍pending时不保留RGBA，失败finally清空尚未消费队列',async()=>{
        const input=start(200,1),samples=Array.from({length:200},()=>image());for(const sample of samples)capture(input,sample);
        expect(input.retainedPixels).toBe(200*8*48);let release!:()=>void,ready!:()=>void;
        const pending=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{ready=resolve;});
        const inference=(async()=>{for(let index=0;index<samples.length;index++){input.patchInput(['float32',stacked([samples[index]],[8],[0,0,0]),[1,3,48,8]]);if(index===199){ready();await pending;}}input.endRun();})();
        await started;expect(input.pendingReads).toBe(0);expect(input.retainedPixels).toBe(0);release();await inference;
        const failing=start(2,1),native=new Error('native first cause');capture(failing,image());capture(failing,image());failing.fail(native);failing.fail(new Error('later'));
        try{failing.endRun();throw Error('missing failure');}catch(error){expect(error).toBe(native);}
        expect(failing.retainedPixels).toBe(0);expect(failing.pendingReads).toBe(0);
    });
    it('未被SDK吞掉的外部异常收尾只释放数据，不用批次不完整覆盖其首因',()=>{
        const input=start(1),failure=new Error('external native rejection');capture(input,image());
        try{try{throw failure;}finally{input.endRun(false);}}catch(error){expect(error).toBe(failure);}
        expect(input.retainedPixels).toBe(0);expect(input.pendingReads).toBe(0);
    });
});

describe('已准入原始读回观察与稳定批次凭据',()=>{
    it('只借用一次原RGBA且不新增read/replace；同宽顺序及跨批凭据来自唯一原chunk',()=>{
        const widths=[10,8,10,9,8],samples=widths.map((width,index)=>image(width,[125,10+index*20,240-index*20,255]));
        const observed:Array<{index:number;width:number;height:number}>=[];
        const observer:MangaRecognitionInputObserver={observeBorrowedRead(index,width,height,pixels){
            expect(this).toBe(observer);expect(pixels).toBe(samples[index].data);expect(height).toBe(48);expect(width).toBe(widths[index]);
            observed.push({index,width,height});
        }};
        const input=start(5,2,'bgr',observer);let reads=0,replaces=0;
        samples.forEach((sample,index)=>{expect(input.adapter.transform(widths[index],48,()=>{reads++;return sample;},value=>{replaces++;return value;})).toBe(sample);});
        expect(reads).toBe(5);expect(replaces).toBe(5);expect(observed.map(item=>item.index)).toEqual([0,1,2,3,4]);
        const receipts:MangaRecognitionBatchReceipt[]=[];
        for(const indices of [[1,4],[3,0],[2]]){
            const images=indices.map(index=>samples[index]),sizes=indices.map(index=>widths[index]),padded=Math.max(...sizes),data=stacked(images,sizes,[0,0,0]);
            const receipt=input.patchInput(['float32',data,[indices.length,3,48,padded]])!;receipts.push(receipt);
            expect(receipt).toEqual({readIndices:indices,resizedWidths:sizes,paddedWidth:padded,height:48});
            expect(data).toEqual(stacked(images,sizes,[2,1,0]));expect(Object.keys(receipt).sort()).toEqual(['height','paddedWidth','readIndices','resizedWidths']);
        }
        expect(receipts[0].readIndices).not.toBe(receipts[1].readIndices);expect(receipts[0].readIndices).toEqual([1,4]);
        expect(reads).toBe(5);expect(replaces).toBe(5);expect(input.retainedPixels).toBe(0);expect(input.pendingReads).toBe(0);input.endRun();
        expect(input.patchInput([])).toBeUndefined();
    });
    it('无observer不创建receipt两个map数组，原有校验map与BGR结果不变',()=>{
        for(const enabled of [false,true]){
            const input=start(1,1,'bgr',enabled?{observeBorrowedRead(){}}:undefined),sample=image();capture(input,sample);
            const data=stacked([sample],[8],[0,0,0]),expected=stacked([sample],[8],[2,1,0]),map=vi.spyOn(Array.prototype,'map');let calls=0,receipt:MangaRecognitionBatchReceipt|undefined;
            try{receipt=input.patchInput(['float32',data,[1,3,48,8]]);calls=map.mock.calls.length;}finally{map.mockRestore();}
            expect(calls).toBe(enabled?3:1);expect(receipt===undefined).toBe(!enabled);expect(data).toEqual(expected);expect(input.retainedPixels).toBe(0);input.endRun();
        }
    });
    it('观察异常保存同一首因，禁止Tensor改写或replace，finally释放此前已借用RGBA',()=>{
        const failure={message:'observer projection failed'},sample=image(),replace=vi.fn(value=>value),observe=vi.fn((index:number)=>{if(index===1)throw failure;});
        const input=start(2,2,'bgr',{observeBorrowedRead:observe});capture(input,sample);
        try{input.adapter.transform(8,48,()=>sample,replace);throw Error('missing observer failure');}catch(error){expect(error).toBe(failure);}
        expect(observe).toHaveBeenCalledTimes(2);expect(replace).not.toHaveBeenCalled();expect(input.retainedPixels).toBe(8*48);
        const data=stacked([sample,sample],[8,8],[0,0,0]),before=data.slice();
        try{input.patchInput(['float32',data,[2,3,48,8]]);throw Error('missing retained failure');}catch(error){expect(error).toBe(failure);}
        expect(data).toEqual(before);input.fail(new Error('later failure'));
        try{input.endRun();throw Error('missing endRun failure');}catch(error){expect(error).toBe(failure);}
        expect(input.pendingReads).toBe(0);expect(input.retainedPixels).toBe(0);
    });
    it.each(['abort','end','begin'] as const)('observer同步%s后不回挂旧RGBA或调用replace',kind=>{
        const abort=new AbortController(),replace=vi.fn(value=>value);let calls=0;
        const input=createMangaRecognitionInput('bgr',{observeBorrowedRead(){calls++;if(kind==='abort')abort.abort();else if(kind==='end')input.adapter.endPage();else input.adapter.beginPage();}});
        input.adapter.beginPage(abort.signal);input.beginRun({cropCount:1,batchSize:1,enabled:true});
        expect(input.adapter.transform(8,48,()=>image(),replace)).toBeUndefined();expect(calls).toBe(1);expect(replace).not.toHaveBeenCalled();expect(input.retainedPixels).toBe(0);
        if(kind==='abort'){expect(()=>input.patchInput([])).toThrow('已取消');expect(()=>input.endRun()).toThrow('已取消');}
        else{expect(input.patchInput([])).toBeUndefined();input.endRun();}
    });
    it.each(['abort','end','begin','rgba'] as const)('read阶段%s在observer之前被现有校验拒绝',kind=>{
        const abort=new AbortController(),observe=vi.fn(),input=createMangaRecognitionInput('bgr',{observeBorrowedRead:observe});input.adapter.beginPage(abort.signal);input.beginRun({cropCount:1,batchSize:1,enabled:true});
        const read=()=>{if(kind==='abort')abort.abort();else if(kind==='end')input.adapter.endPage();else if(kind==='begin')input.adapter.beginPage();return kind==='rgba'?{data:new Uint8ClampedArray(1)}:image();};
        if(kind==='rgba')expect(()=>input.adapter.transform(8,48,read,value=>value)).toThrow('不匹配');else expect(input.adapter.transform(8,48,read,value=>value)).toBeUndefined();
        expect(observe).not.toHaveBeenCalled();expect(input.retainedPixels).toBe(0);
        if(kind==='rgba')expect(()=>input.endRun()).toThrow('不匹配');else input.endRun(false);
    });
    it('超预算行不触发observer/read，但receipt保留其整批原索引与尺寸',()=>{
        const observe=vi.fn(),input=start(2,6,'bgr',{observeBorrowedRead:observe}),small=image(),huge=image(5462),denied=vi.fn(()=>huge);
        expect(input.adapter.transform(5462,48,denied,value=>value)).toBeUndefined();capture(input,small);
        expect(denied).not.toHaveBeenCalled();expect(observe).toHaveBeenCalledOnce();expect(observe.mock.calls[0][0]).toBe(1);
        const data=stacked([small,huge],[8,5462],[0,0,0]),receipt=input.patchInput(['float32',data,[2,3,48,5462]]);
        expect(receipt).toEqual({readIndices:[1,0],resizedWidths:[8,5462],paddedWidth:5462,height:48});expect(input.retainedPixels).toBe(0);input.endRun();
    });
    it('观察不会重复扣共享页预算，多个run共享2MP且原页重置后恢复',()=>{
        const observe=vi.fn(),input=createMangaRecognitionInput('bgr',{observeBorrowedRead:observe}),sample=image(5000);input.adapter.beginPage();input.beginRun({cropCount:8,batchSize:1,enabled:true});
        for(let index=0;index<8;index++)expect(capture(input,sample,5000)).toBe(sample);
        expect(observe).toHaveBeenCalledTimes(8);input.endRun(false);expect(input.retainedPixels).toBe(0);
        input.beginRun({cropCount:1,batchSize:1,enabled:true});const read=vi.fn(()=>sample);expect(input.adapter.transform(5000,48,read,value=>value)).toBeUndefined();expect(read).not.toHaveBeenCalled();expect(observe).toHaveBeenCalledTimes(8);input.endRun();
        input.adapter.beginPage();input.beginRun({cropCount:1,batchSize:1,enabled:true});expect(capture(input,sample,5000)).toBe(sample);expect(observe).toHaveBeenCalledTimes(9);input.endRun(false);
    });
    it('禁用及无run不观察也不分配receipt，legacy原增强保持',()=>{
        const observe=vi.fn(),input=createMangaRecognitionInput('bgr',{observeBorrowedRead:observe});expect(input.patchInput([])).toBeUndefined();input.adapter.beginPage();
        input.beginRun({cropCount:1,batchSize:1,enabled:false});const sample=image();expect(capture(input,sample)).toBe(sample);expect(sample.data[(8+1)*4]).toBeLessThan(255);
        expect(input.patchInput([])).toBeUndefined();expect(observe).not.toHaveBeenCalled();input.endRun();
    });
});

// 测试通过依赖自己的 package exports 加载它已锁定的原生 Canvas；不引用用户路径或另一个仓库。
const localRequire=createRequire(import.meta.url),sdkRequire=createRequire(localRequire.resolve('ppu-paddle-ocr/web'));
const canvasRequire=createRequire(sdkRequire.resolve('ppu-ocv/canvas-web'));
const native=canvasRequire('@napi-rs/canvas');

async function publicSdkAdapter(input:ReturnType<typeof createMangaRecognitionInput>,session:unknown,
    options:Partial<import('ppu-paddle-ocr/web').RecognitionOptions>,batchSize:number,onTensor?:(tensor:object,receipt:MangaRecognitionBatchReceipt|undefined)=>void){
    const {RecognitionService}=await import('ppu-paddle-ocr/web');
    class Adapter extends RecognitionService{
        private restores=new Set<()=>void>();
        constructor(){
            super(session as ConstructorParameters<typeof RecognitionService>[0],options);
            const original=this.platform.ort;this.platform.ort={...original,Tensor:new Proxy(original.Tensor,{construct(target,args,newTarget){try{const receipt=input.patchInput(args),tensor=Reflect.construct(target,args,newTarget);onTensor?.(tensor,receipt);return tensor;}catch(error){input.fail(error);throw error;}}})};
            const create=this.platform.canvas.createProcessor.bind(this.platform.canvas);
            this.platform.canvas.createProcessor=canvas=>{const processor=create(canvas),resize=processor.resize.bind(processor);processor.resize=options=>{
                try{
                    const result=resize(options),output=result.toCanvas(),context=output.getContext('2d');
                    const restore=withMangaOcrColorRead(context,output.width,output.height,input.adapter,consumed=>this.restores.delete(consumed),input.fail);if(restore)this.restores.add(restore);return result;
                }catch(error){input.fail(error);throw error;}
            };return processor;};
        }
        async run(...args:Parameters<InstanceType<typeof RecognitionService>['run']>){
            input.beginRun({cropCount:args[1].length,batchSize,enabled:true});
            try{return await super.run(...args);}catch(error){input.fail(error);throw error;}
            finally{for(const restore of this.restores)restore();this.restores.clear();input.endRun();}
        }
    }
    return new Adapter();
}

describe('实际public SDK的裁图顺序及批处理合同（fake session，不运行模型）',()=>{
    it('默认竖裁图旋转和整数缩放后的宽度排序不改变BGR关联，空间恢复及validSeq仍由原decoder处理',async()=>{
        const ort=await import('onnxruntime-web');vi.stubGlobal('document',{createElement:()=>native.createCanvas(1,1)});vi.stubGlobal('OffscreenCanvas',undefined);
        const source=native.createCanvas(80,48),ctx=source.getContext('2d'),boxes=[{x:0,y:0,width:8,height:48},{x:30,y:0,width:10,height:48}];
        boxes.forEach((box,index)=>{ctx.fillStyle=`rgb(125,${20+index*60},${220-index*50})`;ctx.fillRect(box.x,0,box.width,48);});
        const references=boxes.map(box=>{
            const crop=native.createCanvas(box.width,box.height);crop.getContext('2d').drawImage(source,box.x,box.y,box.width,box.height,0,0,box.width,box.height);
            const rotated=native.createCanvas(box.height,box.width),rc=rotated.getContext('2d');rc.translate(0,box.width);rc.rotate(-Math.PI/2);rc.drawImage(crop,0,0);
            const width=Math.round(48*rotated.width/rotated.height),resized=native.createCanvas(width,48);resized.getContext('2d').drawImage(rotated,0,0,width,48);
            return {width,data:resized.getContext('2d').getImageData(0,0,width,48).data};
        }).sort((a,b)=>a.width-b.width);
        const input=createMangaRecognitionInput(),run=vi.fn(async(feeds:Record<string,{data:Float32Array;dims:readonly number[]}>)=>{
            expect(feeds.x.dims).toEqual([2,3,48,288]);expect(feeds.x.data).toEqual(stacked(references,references.map(item=>item.width),[2,1,0]));expect(input.retainedPixels).toBe(0);
            const data=new Float32Array(2*8*4);
            for(let row=0;row<2;row++)for(let time=0;time<8;time++){const offset=(row*8+time)*4;data[offset+(time%2===0?1:2)]=.99;data[offset+3]=.002;}
            return {out:new ort.Tensor('float32',data,[2,8,4])};
        });
        const recognizer=await publicSdkAdapter(input,{inputMetadata:[{shape:['N',3,48,'W']}],run},{charactersDictionary:['','A','B',' '],recBatchSize:6,mainThreadYieldMs:0,minimumConfidence:0,spaceRecovery:true},6);
        input.adapter.beginPage();const result=await recognizer.run(source,boxes,undefined,'per-box');
        expect(run).toHaveBeenCalledOnce();expect(result.map(item=>item.box)).toEqual(boxes);
        // W230只解码ceil(8*230/288)=7步，W288为8步；原spaceRecovery插入的空格保留。
        expect(result.map(item=>item.text)).toEqual([' A B A B A B A B',' A B A B A B A']);input.adapter.endPage();
    });
    it('实际public SDK在原Tensor构造后绑定receipt，关联原读序而非同R颜色或输出文字',async()=>{
        const ort=await import('onnxruntime-web');vi.stubGlobal('document',{createElement:()=>native.createCanvas(1,1)});vi.stubGlobal('OffscreenCanvas',undefined);
        const widths=[17,8,17,9,8,10],source=native.createCanvas(180,48),context=source.getContext('2d'),boxes=widths.map((width,index)=>({x:index*28,y:0,width,height:48})).reverse();
        boxes.forEach((box,index)=>{context.fillStyle=`rgb(125,${20+index*20},${220-index*20})`;context.fillRect(box.x,0,box.width,48);});
        const observed:Array<{index:number;width:number}>=[],input=createMangaRecognitionInput('bgr',{observeBorrowedRead(index,width,height,pixels){
            expect(height).toBe(48);expect(pixels.length).toBe(width*height*4);observed.push({index,width});
        }}),receipts=new WeakMap<object,MangaRecognitionBatchReceipt>(),seen:MangaRecognitionBatchReceipt[]=[],cohort=boxes.map((box,index)=>({box,index})).sort((a,b)=>a.box.width-b.box.width||a.index-b.index);let offset=0;
        const session={inputMetadata:[{shape:['N',3,48,'W']}],run:vi.fn(async(feeds:Record<string,{dims:readonly number[];data:Float32Array}>)=>{
            const tensor=feeds.x,receipt=receipts.get(tensor)!,chunk=cohort.slice(offset,offset+2);offset+=chunk.length;
            expect(receipt).toEqual({readIndices:chunk.map(item=>item.index),resizedWidths:chunk.map(item=>item.box.width),paddedWidth:Math.max(...chunk.map(item=>item.box.width)),height:48});seen.push(receipt);
            expect(input.pendingReads).toBe(boxes.length-offset);
            const output=new Float32Array(chunk.length*2*4);for(let row=0;row<chunk.length;row++){output[row*8+1]=.99;output[row*8+4]=.99;}
            return {out:new ort.Tensor('float32',output,[chunk.length,2,4])};
        })};
        const recognizer=await publicSdkAdapter(input,session,{charactersDictionary:['','A','B',' '],recBatchSize:2,mainThreadYieldMs:0,minimumConfidence:0,maxCropSourceSideLength:8192,rotateVerticalCrops:false},2,(tensor,receipt)=>{expect(receipt).toBeDefined();receipts.set(tensor,receipt!);});
        input.adapter.beginPage();const result=await recognizer.run(source,boxes,undefined,'per-box');
        expect(observed).toEqual(boxes.map((box,index)=>({index,width:box.width})));expect(seen).toHaveLength(3);expect(seen[0].readIndices).toEqual([1,4]);expect(result.every(item=>item.text==='A')).toBe(true);
        expect(input.pendingReads).toBe(0);expect(input.retainedPixels).toBe(0);input.adapter.endPage();
    });
    it.each([{requested:1,fixed:false},{requested:2,fixed:false},{requested:6,fixed:false},{requested:6,fixed:true}])('同宽同R异GB跨batch%j与两个原序均保持颜色身份、原批数及解码位置',async({requested,fixed})=>{
        const batchSize=fixed?1:requested;
        const ort=await import('onnxruntime-web'),originalTensor=ort.Tensor;
        vi.stubGlobal('document',{createElement:()=>native.createCanvas(1,1)});vi.stubGlobal('OffscreenCanvas',undefined);
        for(const reverse of [false,true]){
            const widths=[8,17,8,9,8,12,8,13,8,8,8,8],colors=widths.map((_,index)=>[125,20+index*20,220-index*20,255]);
            const source=native.createCanvas(widths.length*28,48),ctx=source.getContext('2d'),boxes=widths.map((width,index)=>({x:index*28,y:0,width,height:48}));
            boxes.forEach((box,index)=>{ctx.fillStyle=`rgb(${colors[index].slice(0,3).join(',')})`;ctx.fillRect(box.x,0,box.width,48);});
            const detections=reverse?[...boxes].reverse():boxes,cohort=detections.map((box,index)=>({box,index})).sort((a,b)=>a.box.width-b.box.width||a.index-b.index);
            const input=createMangaRecognitionInput(),inputs:Array<{dims:readonly number[];data:Float32Array}>=[];let offset=0;
            const session={inputMetadata:[{shape:[fixed?1:'N',3,48,'W']}],run:vi.fn(async(feeds:Record<string,{dims:readonly number[];data:Float32Array}>)=>{
                const tensor=feeds.x,chunk=cohort.slice(offset,offset+batchSize);offset+=chunk.length;
                const images=chunk.map(({box})=>({data:ctx.getImageData(box.x,0,box.width,48).data}));
                expect(tensor.data).toEqual(stacked(images,chunk.map(item=>item.box.width),[2,1,0]));
                inputs.push({dims:[...tensor.dims],data:tensor.data.slice()});
                expect(input.pendingReads).toBe(cohort.length-offset);
                const output=new Float32Array(chunk.length*2*4);for(let row=0;row<chunk.length;row++){output[row*8+1]=.99;output[row*8+4]=.99;}
                return {out:new ort.Tensor('float32',output,[chunk.length,2,4])};
            })};
            const recognizer=await publicSdkAdapter(input,session,{charactersDictionary:['','A','B',' '],recBatchSize:requested,mainThreadYieldMs:0,minimumConfidence:0,maxCropSourceSideLength:8192,rotateVerticalCrops:false},batchSize);input.adapter.beginPage();const result=await recognizer.run(source,detections,undefined,'per-box');
            expect(result.map(item=>item.box.x)).toEqual([...boxes].sort((a,b)=>a.x-b.x).map(box=>box.x));expect(result.every(item=>item.text==='A')).toBe(true);
            expect(session.run).toHaveBeenCalledTimes(Math.ceil(boxes.length/batchSize));expect(inputs.every(item=>item.dims[1]===3&&item.dims[2]===48)).toBe(true);
            expect(input.retainedPixels).toBe(0);expect(input.pendingReads).toBe(0);expect(ort.Tensor).toBe(originalTensor);input.adapter.endPage();
        }
    });
});

describe('Wave 2 单瓦片 1920 阈值与零画布直读批张量构造', () => {
    it('SINGLE_TILE_MAX_SIDE=1920 让 1080p 与 1916×926 保持单瓦片，超 1920 仍按 1536/1280 均匀切分', () => {
        expect(SINGLE_TILE_MAX_SIDE).toBe(1920);
        expect(planMangaOcrTiles(1916, 926)).toEqual([{x: 0, y: 0, width: 1916, height: 926}]);
        expect(planMangaOcrTiles(1920, 1080)).toEqual([{x: 0, y: 0, width: 1920, height: 1080}]);
        expect(planMangaOcrTiles(1921, 926)).toEqual([
            {x: 0, y: 0, width: 1536, height: 926},
            {x: 385, y: 0, width: 1536, height: 926},
        ]);
    });

    it('snapRecognitionBatchWidth 按 64px 桶向上对齐，并保护下限与超限宽行不截断', () => {
        expect(snapRecognitionBatchWidth(4)).toBe(64);
        expect(snapRecognitionBatchWidth(64)).toBe(64);
        expect(snapRecognitionBatchWidth(131)).toBe(192);
        expect(snapRecognitionBatchWidth(173)).toBe(192);
        expect(snapRecognitionBatchWidth(4090, 64, 4096)).toBe(4096);
        expect(snapRecognitionBatchWidth(4200, 64, 4096)).toBe(4200);
        expect(snapRecognitionBatchWidth(100, 0, 128)).toBe(100);
    });

    it('buildDirectRecognitionBatches 拒绝非法源像素，并跳过空/越界框', () => {
        expect(() => buildDirectRecognitionBatches(new Uint8ClampedArray(12), 2, 2, [])).toThrow('源像素无效');
        expect(() => buildDirectRecognitionBatches(new Uint8ClampedArray(0), 0, 2, [])).toThrow('源像素无效');
        expect(() => buildDirectRecognitionBatches(new Uint8ClampedArray(16), 2.5, 2, [])).toThrow('源像素无效');
        const pixels = new Uint8ClampedArray(10 * 10 * 4).fill(255);
        expect(buildDirectRecognitionBatches(pixels, 10, 10, [
            {x: 10, y: 0, width: 5, height: 5},
            {x: 0, y: 0, width: 0, height: 5},
        ])).toEqual([]);
        expect(buildDirectRecognitionBatches(pixels, 10, 10, [
            {x: 10, y: 0, width: 5, height: 5},
            {x: 0, y: 0, width: 0, height: 5},
        ], {splitWideLines: false})).toEqual([]);
    });

    it('buildDirectRecognitionBatches 零画布直读 BGR/RGB、64px 桶对齐、稳定排序、极性与观察者复用', () => {
        const w = 128, h = 96;
        const pixels = new Uint8ClampedArray(w * h * 4);
        // 上半区深色底 [20, 40, 200, 255]，下半区浅色底 [240, 210, 60, 255]
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const off = (y * w + x) * 4;
                if (y < 48) pixels.set([20, 40, 200, 255], off);
                else pixels.set([240, 210, 60, 255], off);
            }
        }
        const observed: Array<{index: number; width: number; height: number; r: number; g: number; b: number; a: number}> = [];
        const batches = buildDirectRecognitionBatches(pixels, w, h, [
            {x: 0, y: 48, width: 64, height: 48}, // resizedWidth = 64 (exact bucket), light bg
            {x: 0, y: 0, width: 24, height: 48},  // tall (48 >= 24*1.5) -> rotated CCW -> resizedWidth = 96, dark bg
            {x: 10, y: 0, width: 1, height: 1},   // 1x1 clamp edge -> resizedWidth = 48, dark bg
            {x: 20, y: 0, width: 1, height: 1},   // equal resizedWidth = 48 -> stable tie-break by readIndex
        ], {
            batchSize: 2,
            widthBucket: 64,
            order: 'bgr',
            observer: {
                observeBorrowedRead(readIndex, width, height, data) {
                    observed.push({index: readIndex, width, height, r: data[0], g: data[1], b: data[2], a: data[3]});
                },
            },
        });
        // Sorted by resizedWidth (tie-break by readIndex): [2, 3] (48, 48) -> batch 1 padded=64; [0, 1] (64, 96) -> batch 2 padded=128
        expect(batches).toHaveLength(2);
        expect(batches[0].dims).toEqual([2, 3, 48, 64]);
        expect(batches[0].receipt).toEqual({readIndices: [2, 3], resizedWidths: [48, 48], paddedWidth: 64, height: 48});
        expect(batches[0].darkBackgrounds).toEqual([true, true]);
        expect(batches[1].dims).toEqual([2, 3, 48, 128]);
        expect(batches[1].receipt).toEqual({readIndices: [0, 1], resizedWidths: [64, 96], paddedWidth: 128, height: 48});
        expect(batches[1].darkBackgrounds).toEqual([false, true]);

        // Verify BGR normalization and right-edge padding on row 0 (1x1 dark [20, 40, 200])
        const b0Plane = 48 * 64;
        expect(batches[0].data[0]).toBeCloseTo(200 / 127.5 - 1, 5);
        expect(batches[0].data[b0Plane]).toBeCloseTo(40 / 127.5 - 1, 5);
        expect(batches[0].data[2 * b0Plane]).toBeCloseTo(20 / 127.5 - 1, 5);
        expect(batches[0].data[63]).toBeCloseTo(200 / 127.5 - 1, 5); // edge-padded

        // Verify observer received resized RGBA in strictly ascending readIndex order (0, 1, 2, 3)
        expect(observed).toEqual([
            {index: 0, width: 64, height: 48, r: 240, g: 210, b: 60, a: 255},
            {index: 1, width: 96, height: 48, r: 20, g: 40, b: 200, a: 255},
            {index: 2, width: 48, height: 48, r: 20, g: 40, b: 200, a: 255},
            {index: 3, width: 48, height: 48, r: 20, g: 40, b: 200, a: 255},
        ]);

        // Verify RGB order & rotateVerticalCrops: false + 90° CCW orientation check on rotated tall crop
        const tall = new Uint8ClampedArray(2 * 6 * 4);
        // x=0 -> red [255,0,0], x=1 -> blue [0,0,255]; after 90° CCW rotation, top row (dy=0) comes from x=1 (blue)!
        for (let y = 0; y < 6; y++) {
            tall.set([255, 0, 0, 255], (y * 2 + 0) * 4);
            tall.set([0, 0, 255, 255], (y * 2 + 1) * 4);
        }
        const [rotBatch] = buildDirectRecognitionBatches(tall, 2, 6, [{x: 0, y: 0, width: 2, height: 6}], {order: 'rgb', widthBucket: 1});
        expect(rotBatch.dims).toEqual([1, 3, 48, 144]);
        const rotPlane = 48 * 144;
        // Top row (dy=0) is blue (r=0, g=0, b=255); bottom row (dy=47) is red (r=255, g=0, b=0)
        expect(rotBatch.data[0]).toBeCloseTo(-1, 4);
        expect(rotBatch.data[2 * rotPlane]).toBeCloseTo(1, 4);
        expect(rotBatch.data[47 * 144]).toBeCloseTo(1, 4);
        expect(rotBatch.data[2 * rotPlane + 47 * 144]).toBeCloseTo(-1, 4);

        const [noRotBatch] = buildDirectRecognitionBatches(tall, 2, 6, [{x: 0, y: 0, width: 2, height: 6}], {rotateVerticalCrops: false, order: 'rgb'});
        expect(noRotBatch.receipt.resizedWidths).toEqual([16]); // Math.round(48 * 2 / 6) = 16
        expect(noRotBatch.dims).toEqual([1, 3, 48, 64]);
    });

    it('buildDirectRecognitionBatches 按宽度比上限拆分短按钮与长说明行，避免短裁切被过度补齐', () => {
        const w = 1600, h = 48;
        const pixels = new Uint8ClampedArray(w * h * 4).fill(240);
        // 模拟 16_image-1.png 宽度分布：OK(85), Auto(112), Cancel(127), 中等项(168,240,253,300), 长说明(1002,1542)
        const boxes = [
            {x: 0, y: 0, width: 1542, height: 48},
            {x: 0, y: 0, width: 85, height: 48},
            {x: 0, y: 0, width: 253, height: 48},
            {x: 0, y: 0, width: 112, height: 48},
            {x: 0, y: 0, width: 1002, height: 48},
            {x: 0, y: 0, width: 127, height: 48},
            {x: 0, y: 0, width: 240, height: 48},
            {x: 0, y: 0, width: 300, height: 48},
            {x: 0, y: 0, width: 168, height: 48},
        ];
        const batches = buildDirectRecognitionBatches(pixels, w, h, boxes, {batchSize: 16, widthBucket: 64, splitWideLines: false});
        expect(batches.map(b => ({widths: b.receipt.resizedWidths, paddedWidth: b.receipt.paddedWidth}))).toEqual([
            {widths: [85, 112, 127], paddedWidth: 128},
            {widths: [168, 240], paddedWidth: 256},
            {widths: [253, 300], paddedWidth: 320},
            {widths: [1002], paddedWidth: 1024},
            {widths: [1542], paddedWidth: 1600},
        ]);

        // 显式 maxWidthRatio 覆盖可调整分组宽度比
        const wider = buildDirectRecognitionBatches(pixels, w, h, boxes, {batchSize: 16, widthBucket: 64, maxWidthRatio: 2, splitWideLines: false});
        expect(wider.map(b => ({widths: b.receipt.resizedWidths, paddedWidth: b.receipt.paddedWidth}))).toEqual([
            {widths: [85, 112, 127, 168], paddedWidth: 192},
            {widths: [240, 253, 300], paddedWidth: 320},
            {widths: [1002, 1542], paddedWidth: 1600},
        ]);
    });

    it('expandWideRecognitionBoxes / extractResizedDirectCropRgba / buildDirectDetectionTensor 与输出字节预算封顶', async () => {
        const {
            expandWideRecognitionBoxes,
            extractResizedDirectCropRgba,
            buildDirectDetectionTensor,
        } = await import('@/src/features/image-translation/ocr/mangaRecognitionInput');
        const w = 1500, h = 64;
        const pixels = new Uint8ClampedArray(w * h * 4).fill(255);
        for (let y = 16; y < 48; y++) {
            for (let x = 20; x < 1460; x++) {
                if ((x % 80) < 40) pixels.set([20, 20, 20, 255], (y * w + x) * 4);
            }
        }
        const expanded = expandWideRecognitionBoxes(pixels, w, h, [
            {x: 2000, y: 0, width: 20, height: 20}, // oob skipped
            {x: 10, y: 4, width: 12, height: 48},   // tall rotated kept as single box
            {x: 20, y: 16, width: 120, height: 32},  // normal kept as single box
            {x: 20, y: 16, width: 1440, height: 32}, // 45x ultra-wide split
        ]);
        expect(expanded.filter(e => e.parentIndex === 0)).toEqual([]);
        expect(expanded.filter(e => e.parentIndex === 1)).toHaveLength(1);
        expect(expanded.filter(e => e.parentIndex === 2)).toHaveLength(1);
        expect(expanded.filter(e => e.parentIndex === 3).length).toBeGreaterThanOrEqual(3);

        // extractResizedDirectCropRgba: empty/oob, horizontal, rotated vertical
        expect(extractResizedDirectCropRgba(pixels, w, h, {x: 2000, y: 0, width: 10, height: 10})).toBeUndefined();
        const horiz = extractResizedDirectCropRgba(pixels, w, h, {x: 20, y: 16, width: 64, height: 32})!;
        expect(horiz.width).toBe(96);
        expect(horiz.pixels.length).toBe(96 * 48 * 4);
        const vert = extractResizedDirectCropRgba(pixels, w, h, {x: 10, y: 4, width: 16, height: 48})!;
        expect(vert.width).toBe(144);
        const singlePx = extractResizedDirectCropRgba(pixels, w, h, {x: 0, y: 0, width: 1, height: 1})!;
        expect(singlePx.width).toBe(48);

        // buildDirectDetectionTensor: unscaled + downscaled + default mean/std
        const detUnscaled = buildDirectDetectionTensor(pixels, w, h, 0, 0, 100, 50, 1920);
        expect(detUnscaled.resizeRatio).toBe(1);
        expect(detUnscaled.width).toBe(128);
        expect(detUnscaled.height).toBe(64);
        const detScaled = buildDirectDetectionTensor(pixels, w, h, 0, 0, 100, 50, 64);
        expect(detScaled.resizeRatio).toBeCloseTo(0.64, 5);
        expect(detScaled.originalWidth).toBe(100);
        expect(detScaled.originalHeight).toBe(50);
        const tiny = buildDirectDetectionTensor(new Uint8ClampedArray([255, 0, 128, 255]), 1, 1, 0, 0, 1, 1, 32);
        expect(tiny.width).toBe(32);
        expect(tiny.height).toBe(32);

        // maxOutputBytes forcing safeCap batch break
        const capped = buildDirectRecognitionBatches(pixels, w, h, [
            {x: 0, y: 0, width: 64, height: 48},
            {x: 0, y: 0, width: 64, height: 48},
            {x: 0, y: 0, width: 64, height: 48},
        ], {batchSize: 16, widthBucket: 64, maxOutputBytes: 1024, vocabSize: 18_710});
        expect(capped).toHaveLength(3);
    });
});
