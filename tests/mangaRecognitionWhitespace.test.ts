import {describe,it,expect} from 'vitest';
import {createMangaRecognitionWhitespace as create,findClippedTerminalPeriodEvidence,MANGA_RECOGNITION_WHITESPACE_LIMITS as LIMIT,type MangaWhitespaceReceipt,type MangaWhitespaceRun} from '@/src/features/image-translation/ocr/mangaRecognitionWhitespace';

const C=LIMIT.classes;
const dictionary=Array<string>(C).fill('日');dictionary[0]=dictionary[C-1]='';
for(let index=33;index<127;index++)dictionary[index]=String.fromCharCode(index);
const box=()=>({width:120,height:48});
function image(width=120){
    const data=new Uint8ClampedArray(width*48*4);for(let i=0;i<data.length;i+=4)data.set([24,44,68,255],i);
    for(const [left,right]of[[10,17],[22,29],[34,41],[46,53],[74,81],[86,93]])for(let x=left;x<Math.min(right,width-1);x++)for(let y=12;y<36;y++)data.set([230,190,80,255],(y*width+x)*4);
    return data;
}
function chromaticImage(width=120,mode:'supported'|'busy-border'|'bright-ink'|'interior-alpha'='supported'){
    const data=new Uint8ClampedArray(width*48*4),ink=mode==='bright-ink'?[230,160,220,255]:[87,67,128,255];
    for(let i=0;i<data.length;i+=4)data.set([167,168,177,255],i);
    for(const [left,right]of[[10,17],[22,29],[34,41],[46,53],[74,81],[86,93]])for(let x=left;x<Math.min(right,width-1);x++)for(let y=12;y<36;y++)data.set(ink,(y*width+x)*4);
    // A few glyph pixels touch the crop edge: the flat-border path must decline and the guarded fallback can inspect ink.
    for(let x=10;x<18;x++)data.set(ink,x*4);
    if(mode==='interior-alpha')data[(20*width+30)*4+3]=96;
    if(mode==='busy-border'){
        for(let x=0;x<width;x++){data.set([90,30,170,255],x*4);data.set([90,30,170,255],((47*width)+x)*4);}
        for(let y=1;y<47;y++){data.set([90,30,170,255],(y*width)*4);data.set([90,30,170,255],(y*width+width-1)*4);}
    }
    return data;
}
function clippedTerminalDotImage(dotStart=85){
    const width=100,data=new Uint8ClampedArray(width*48*4),background=[167,168,177,255],ink=[84,62,122,255];
    for(let i=0;i<data.length;i+=4)data.set(background,i);
    for(let y=12;y<31;y++)for(let x=10;x<=77;x++)data.set(ink,(y*width+x)*4);
    for(let y=42;y<48;y++)for(let x=dotStart;x<100;x++)data.set(ink,(y*width+x)*4);
    return data;
}
function output(T=40,rows=1,edit?:(data:Float32Array,T:number,row:number)=>void){
    const data=new Float32Array(T*C*rows),scale=(t:number)=>Math.floor(t*T/40);
    for(let row=0;row<rows;row++){
        for(let t=0;t<T;t++)data[(row*T+t)*C]=.9;
        for(const [i,char]of Array.from('AB12CD').entries()){
            const t=scale([3,8,13,18,31,36][i]),base=(row*T+t)*C;data[base]=.01;data[base+char.charCodeAt(0)]=.99;
        }
        data[(row*T+scale(21))*C+C-1]=.4;
        edit?.(data,T,row);
    }
    return{dims:[rows,T,C],data};
}
function start(options:Partial<MangaWhitespaceRun>={},signal?:AbortSignal){
    const controller=create(),boxes=options.boxes??[box()];controller.beginPage(signal);
    controller.beginRun({boxes,batchSize:boxes.length,dictionary,supportedPerBox:true,sourceRatioOne:true,...options});return{controller,boxes};
}
function finish(controller:ReturnType<typeof create>,boxes:readonly object[],value:{dims:readonly number[];data:unknown}=output(),texts=boxes.map(()=>'AB12CD')){
    const input={},widths=boxes.map(()=>120);
    controller.bindInput(input,{readIndices:boxes.map((_,i)=>i),resizedWidths:widths,paddedWidth:120,height:48});controller.observeOutput(input,value);
    const original=boxes.map((box,index)=>({text:texts[index],box,confidence:.8,extra:{index}}));
    return{original,result:controller.applyToSdkResults(original)};
}
function borrowed(controller:ReturnType<typeof create>,index=0,data:Uint8ClampedArray<ArrayBufferLike>=image(),width=120){controller.observeBorrowedRead(index,width,48,data);}
const noRead=()=>({dims:[1,40,C],get data():unknown{throw new Error('must not read logits');}});
function assertNoRecovery(options:Partial<MangaWhitespaceRun>={}){const {controller,boxes}=start(options);borrowed(controller);const r=finish(controller,boxes);expect(r.result).toBe(r.original);}

describe('物理空隙与原模型blank-run共同恢复空格',()=>{
    it('只clone改变行，保留框/置信/其他属性和原输入，借用像素不写回',()=>{
        const {controller,boxes}=start(),pixels=image(),copy=pixels.slice();borrowed(controller,0,pixels);
        const {original,result}=finish(controller,boxes);expect(result[0].text).toBe('AB12 CD');expect(result[0]).not.toBe(original[0]);
        expect(result[0].box).toBe(boxes[0]);expect(result[0].confidence).toBe(.8);expect(result[0].extra).toBe(original[0].extra);expect(original[0].text).toBe('AB12CD');expect(pixels).toEqual(copy);
    });
    it('读回后不再借用原RGBA，后续修改借用数组不改变已经冻结的空间依据',()=>{
        const {controller,boxes}=start(),pixels=image();borrowed(controller,0,pixels);pixels.fill(0);
        expect(finish(controller,boxes).result[0].text).toBe('AB12 CD');
    });
    it.each(['AB12 CD',' AB12  CD ','AB12\tCD','AB12XD'])('保持原空格、空白及非空字符不一致原文：%s',text=>{
        const {controller,boxes}=start();borrowed(controller);const r=finish(controller,boxes,output(),[text]);expect(r.result).toBe(r.original);
    });
    it('纯CJK/标点邻接不按拉丁字距补空格，未知字典项不猜字符',()=>{
        for(const char of ['日','!',undefined,'','LONG']){
            const dict=[...dictionary];dict[50]=char as string;const {controller,boxes}=start({dictionary:dict});borrowed(controller);
            const text=char==='日'?'AB1日CD':char==='!'?'AB1!CD':'AB12CD';const r=finish(controller,boxes,output(),[text]);expect(r.result).toBe(r.original);
        }
    });
    it('输出row映回原Box身份，置信过滤/reading-order重排不串行，同坐标不同对象仍区分',()=>{
        const boxes=[box(),box()],{controller}=start({boxes});borrowed(controller,0);borrowed(controller,1);
        const input={};controller.bindInput(input,{readIndices:[0,1],resizedWidths:[120,120],paddedWidth:120,height:48});
        controller.observeOutput(input,output(40,2,(data,T,row)=>{if(row===1)for(let t=0;t<T;t++)data[(row*T+t)*C+C-1]=0;}));
        const a={text:'AB12CD',box:boxes[1]},b={text:'AB12CD',box:boxes[0]},result=controller.applyToSdkResults([a,b]);
        expect(result[0]).toBe(a);expect(result[1].text).toBe('AB12 CD');expect(result[1].box).toBe(boxes[0]);
        expect(controller.applyToSdkResults([b])[0].text).toBe('AB12 CD');
    });
    it('完整结果Box集合先验，后续未知或重复身份不能泄漏前行的更改',()=>{
        const {controller,boxes}=start();borrowed(controller);finish(controller,boxes);
        for(const tail of [{text:'A',box:{}},{text:'A',box:boxes[0]}]){
            const original=[{text:'AB12CD',box:boxes[0]},tail];expect(controller.applyToSdkResults(original)).toBe(original);
        }
    });
    it('validSeq之外的字符不参与候选，空间坐标保留原paddedWidth/fullT',()=>{
        const boxes=[box(),{width:240,height:48}],{controller}=start({boxes});borrowed(controller);
        const input={};controller.bindInput(input,{readIndices:[0,1],resizedWidths:[120,240],paddedWidth:240,height:48});
        const out=output(80,2);controller.observeOutput(input,out);const original=[{text:'AB12',box:boxes[0]}];
        expect(controller.applyToSdkResults(original)).toBe(original);
    });
});

describe('彩色文字与抗锯齿边缘的受限空格投影',()=>{
    it('无词间空隙时仅凭裁切边缘的末字句点像素恢复，不读取CTC；擦除点墨后不猜句点',()=>{
        const boxes=[{width:100,height:48}],pixels=clippedTerminalDotImage(),apply=(image:Uint8ClampedArray,position=.6)=>{
            const {controller}=start({boxes});borrowed(controller,0,image,100);const input={};
            controller.bindInput(input,{readIndices:[0],resizedWidths:[100],paddedWidth:100,height:48});
            controller.observeOutput(input,noRead());
            const original=[{text:'HELLO',positions:[position],box:boxes[0]}];
            return{original,result:controller.applyToSdkResults(original)};
        };
        const positive=apply(pixels);expect(positive.result[0].text).toBe('HELLO.');expect(positive.result[0].positions).toBe(positive.original[0].positions);
        const negativePixels=pixels.slice(),background=pixels.slice((20*100+80)*4,(20*100+80)*4+4);
        for(let y=42;y<48;y++)for(let x=85;x<100;x++)negativePixels.set(background,(y*100+x)*4);
        const negative=apply(negativePixels);expect(negative.result).toBe(negative.original);expect(negative.result[0].text).toBe('HELLO');
        expect(apply(pixels,.9).result[0].text).toBe('HELLO');
        expect(apply(clippedTerminalDotImage(93),.29).result[0].text).toBe('HELLO');
    });
    it('冲突的右下点候选保守撤回，不选取任一标点',()=>{
        const edgeWidth=24,width=100,edgeInk=new Uint8Array(edgeWidth*48),counts=new Uint8Array(width);counts[73]=1;
        for(let y=36;y<42;y++)for(let x=8;x<24;x++)edgeInk[y*edgeWidth+x]=1;
        for(let y=42;y<48;y++)for(let x=8;x<11;x++)edgeInk[y*edgeWidth+x]=1;
        for(let y=43;y<48;y++)for(let x=13;x<24;x++)edgeInk[y*edgeWidth+x]=1;
        // The independent column profile deliberately disagrees with these duplicated components.
        // The production observer builds both from the same pixels, but inconsistent evidence still fails closed.
        expect(findClippedTerminalPeriodEvidence(edgeInk,edgeWidth,width,counts)).toBeUndefined();
    });
    it('非恒色边缘上的深色彩色字形仍需显著物理空列和对应CTC blank证据',()=>{
        const {controller,boxes}=start(),pixels=chromaticImage(),copy=pixels.slice();borrowed(controller,0,pixels);
        const {original,result}=finish(controller,boxes);
        expect(result[0].text).toBe('AB12 CD');expect(result[0].box).toBe(boxes[0]);expect(original[0].text).toBe('AB12CD');expect(pixels).toEqual(copy);
    });
    it.each([
        {source:'OUTDOOR ACCESS',thirdFrame:15,expected:'OUTDOOR ACCESS'},
        {source:'INFIELD ACCESS',thirdFrame:16,expected:'IN FIELD ACCESS'},
    ])('紧裁彩字用已确认词界校验额外空格，允许一个离散帧的偏差：$expected',({source,thirdFrame,expected})=>{
        const width=640,time=80,physical={width:320,height:24};
        const {controller}=start({boxes:[physical]});
        const pixels=new Uint8ClampedArray(width*48*4),background=[248,244,235,255],ink=[82,40,21,255];
        for(let offset=0;offset<pixels.length;offset+=4)pixels.set(background,offset);
        const strokes=[[5,42],[49,90],[112,122],[143,178],[185,220],[227,278],
            [286,340],[360,411],[418,456],[463,504],[511,549],[556,594],[601,636]];
        for(const [index,[left,right]] of strokes.entries()){
            for(let y=index===2?0:12;y<36;y++)for(let x=left;x<right;x++)pixels.set(ink,(y*width+x)*4);
        }
        borrowed(controller,0,pixels,width);
        const data=new Float32Array(time*C);
        for(let t=0;t<time;t++)data[t*C]=.9;
        for(const [index,letter] of Array.from(source.replace(' ','')).entries()){
            const frame=[2,8,thirdFrame,20,26,33,39,48,54,60,66,72,77][index];
            data[frame*C+letter.charCodeAt(0)]=.99;
        }
        data[12*C+C-1]=.04;
        data[16*C+C-1]=.06;
        const input={};
        controller.bindInput(input,{readIndices:[0],resizedWidths:[width],paddedWidth:width,height:48});
        controller.observeOutput(input,{dims:[1,time,C],data});
        const original=[{text:source,box:physical,confidence:.99}];
        const result=controller.applyToSdkResults(original);
        expect(result[0].text).toBe(expected);
        expect(result[0].box).toBe(physical);
        expect(original[0].text).toBe(source);
    });
    it.each(['busy-border','bright-ink','interior-alpha'] as const)('彩色边缘占比过高、文字过亮或内部透明像素时不读CTC：%s',mode=>{
        const {controller,boxes}=start();borrowed(controller,0,chromaticImage(120,mode));
        expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');
    });
    it('仅借用rgba的低色度边缘背景在CTC空格峰处形成显著空列',()=>{
        const {controller,boxes}=start(),pixels=chromaticImage(),before=pixels.slice();borrowed(controller,0,pixels);
        expect(finish(controller,boxes).result[0].text).toBe('AB12 CD');expect(pixels).toEqual(before);
    });
    it('高色度边框负控不把彩色漫画纹理当作背景空隙',()=>{
        const {controller,boxes}=start();borrowed(controller,0,chromaticImage(120,'busy-border'));
        expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');
    });
});

describe('物理提前准入和CTC反例',()=>{
    it.each(['alpha','edge','uniform','tracking','few-runs'] as const)('无物理显著空隙时零logits访问：%s',mode=>{
        const {controller,boxes}=start(),pixels=image();
        if(mode==='alpha')pixels[(20*120+30)*4+3]=254;
        if(mode==='edge')pixels[120*4+2]=99;
        if(mode==='uniform')for(let i=0;i<pixels.length;i+=4)pixels.set([24,44,68,255],i);
        if(mode==='tracking'||mode==='few-runs'){
            for(let i=0;i<pixels.length;i+=4)pixels.set([24,44,68,255],i);
            for(const x of mode==='tracking'?[10,20,30,40,50]:[10,30])pixels[(20*120+x)*4]=255;
        }
        borrowed(controller,0,pixels);const r=finish(controller,boxes,noRead());expect(r.result).toBe(r.original);
    });
    it('alpha0与96内部孔都拒绝物理恢复，不能把透明RGB当字间空白',()=>{
        for(const alpha of [0,96]){const {controller,boxes}=start(),pixels=image();pixels[(20*120+30)*4+3]=alpha;borrowed(controller,0,pixels);const r=finish(controller,boxes,noRead());expect(r.result).toBe(r.original);}
    });
    it.each(['below-threshold','gap-start','gap-end','outside-gap','no-blank','space-frame','multiple-runs'] as const)('相位/阈值/不明确CTC保守原路：%s',mode=>{
        const {controller,boxes}=start();borrowed(controller);
        const out=output(120,1,(data,T)=>{
            for(let t=0;t<T;t++)data[t*C+C-1]=0;
            let peak=mode==='gap-start'?52:mode==='gap-end'?74:mode==='outside-gap'?55:63;
            if(mode==='outside-gap')peak=80;
            data[peak*C+C-1]=mode==='below-threshold'?.0009:.4;
            if(mode==='no-blank')for(let t=55;t<93;t++){data[t*C]=.01;data[t*C+50]=.99;}
            if(mode==='space-frame'||mode==='multiple-runs'){const base=(mode==='space-frame'?55:62)*C;data[base]=.01;data[base+C-1]=.99;}
        });
        const r=finish(controller,boxes,out);expect(r.result).toBe(r.original);
    });
    it('稳定取第一个最大space峰，重复字帧可位于blank前；同一空隙多关联不插',()=>{
        const {controller,boxes}=start();borrowed(controller);
        const out=output(120,1,data=>{for(let t=0;t<120;t++)data[t*C+C-1]=0;data[54*C+50]=0;data[54*C]=.9;data[45*C]=.01;data[45*C+50]=.99;data[52*C+C-1]=.4;data[63*C+C-1]=.4;});
        const r=finish(controller,boxes,out);expect(r.result).toBe(r.original);
        // 两个不同ASCII边界都指向同一宽gap，拒绝全部而非任挑其一。
        const other=start();borrowed(other.controller);const duplicate=output(120,1,data=>{
            for(let t=0;t<120;t++){data[t*C]=.9;data[t*C+C-1]=0;for(const char of 'AB12CD')data[t*C+char.charCodeAt(0)]=0;}
            for(const [t,char]of[[10,'A'],[20,'B'],[30,'1'],[50,'2'],[60,'C'],[90,'D']] as const){data[t*C]=.01;data[t*C+char.charCodeAt(0)]=.99;}
            data[55*C+C-1]=.4;data[65*C+C-1]=.4;
        });expect(finish(other.controller,other.boxes,duplicate).result[0].text).toBe('AB12CD');
    });
    it('原模型重复类帧与直接space类不会被当新字符或抹掉已有空格',()=>{
        const {controller,boxes}=start();borrowed(controller);
        const out=output(40,1,data=>{data[19*C]=.01;data[19*C+50]=.99;data[25*C]=.01;data[25*C+C-1]=.99;});
        const r=finish(controller,boxes,out,['AB12 CD']);expect(r.result).toBe(r.original);
    });
    it.each([NaN,Infinity])('非有限blank/space/max回退且不修改Tensor：%s',invalid=>{
        for(const offset of [0,C-1,3*C+65]){const {controller,boxes}=start();borrowed(controller);const out=output();out.data[offset]=invalid;const copy=out.data.slice();const r=finish(controller,boxes,out);expect(r.result).toBe(r.original);expect(Buffer.from(out.data.buffer).equals(Buffer.from(copy.buffer))).toBe(true);}
    });
});

describe('控制器和SDK有效前缀并域，原恢复域/完整T坐标与累计预算保持',()=>{
    const paddedBoxes=()=>[box(),{width:240,height:48}];
    function paddedOutput(){
        const data=new Float32Array(2*80*C);data.set(output().data);
        return{dims:[2,80,C],data};
    }
    function runPadded(controller:ReturnType<typeof create>,boxes:readonly object[],out:{dims:readonly number[];data:unknown}){
        borrowed(controller);const input={};
        controller.bindInput(input,{readIndices:[0,1],resizedWidths:[120,240],paddedWidth:240,height:48});
        controller.observeOutput(input,out);const original=[{text:'AB12CD',box:boxes[0]}];
        return{original,result:controller.applyToSdkResults(original)};
    }
    it.each([
        {label:'blank NaN',channel:0,invalid:NaN},{label:'blank Infinity',channel:0,invalid:Infinity},
        {label:'space NaN',channel:C-1,invalid:NaN},{label:'space Infinity',channel:C-1,invalid:Infinity},
        {label:'max Infinity',channel:65,invalid:Infinity},
    ])('padding $label 不回退，相同坏值进入有效prefix仍保持原文且Tensor不变',({channel,invalid})=>{
        for(const t of [60,21]){
            const boxes=paddedBoxes(),{controller}=start({boxes}),out=paddedOutput();out.data[t*C+channel]=invalid;
            const before=Buffer.from(new Uint8Array(out.data.buffer)),r=runPadded(controller,boxes,out);
            if(t===60)expect(r.result[0].text).toBe('AB12 CD');else expect(r.result).toBe(r.original);
            expect(Buffer.from(out.data.buffer).equals(before)).toBe(true);
        }
    });
    it('任意finite padding尾部不影响结果，比例坐标仍为fullT而非validSeq',()=>{
        const boxes=paddedBoxes(),a=start({boxes}),b=start({boxes}),base=paddedOutput(),tail=paddedOutput();
        for(let t=40;t<80;t++){tail.data[t*C]=.1;tail.data[t*C+C-1]=.5;tail.data[t*C+90]=.9;}
        const clean=runPadded(a.controller,boxes,base),changed=runPadded(b.controller,boxes,tail);
        // t21 的点为(21.5)*240/80=64.5，在原gap内；若误用valid40分母会落到129而拒绝。
        expect(clean.result[0].text).toBe('AB12 CD');expect(changed.result[0].text).toBe(clean.result[0].text);
    });
    it('padding不发生任何数值读取；prefix真实读取异常仍原对象上抛',()=>{
        const boxes=paddedBoxes(),native=new Error('prefix read first');
        for(const throwPrefix of [false,true]){
            const {controller}=start({boxes}),out=paddedOutput();let largest=-1;
            const data=new Proxy(out.data,{get(target,key){
                if(typeof key==='string'&&/^\d+$/.test(key)){const index=Number(key);largest=Math.max(largest,index);if(index>=40*C||throwPrefix)throw native;}
                return Reflect.get(target,key,target);
            }});
            if(throwPrefix){try{runPadded(controller,boxes,{dims:out.dims,data});throw Error('must throw');}catch(actual){expect(actual).toBe(native);}}
            else{expect(runPadded(controller,boxes,{dims:out.dims,data}).result[0].text).toBe('AB12 CD');expect(largest).toBe(40*C-1);}
        }
    });
    it('25*56/200与25*(56/200)边界不同：SDK额外t7仍校验，但不进入原恢复域',()=>{
        const T=25,width=56,paddedWidth=200;
        expect(Math.ceil(T*width/paddedWidth)).toBe(7);expect(Math.ceil(T*(width/paddedWidth))).toBe(8);
        for(const [at,invalid]of [[7,false],[7,true],[8,true]] as const){
            const boxes=[{width,height:48},{width:paddedWidth,height:48}],{controller}=start({boxes}),pixels=new Uint8ClampedArray(width*48*4);
            for(let p=0;p<pixels.length;p+=4)pixels.set([24,44,68,255],p);
            for(const [left,right]of [[3,5],[8,10],[13,15],[18,20],[34,36],[39,41]])for(let x=left;x<right;x++)for(let y=12;y<36;y++)pixels[(y*width+x)*4]=230;
            controller.observeBorrowedRead(0,width,48,pixels);
            const input={};controller.bindInput(input,{readIndices:[0,1],resizedWidths:[width,paddedWidth],paddedWidth,height:48});
            const data=new Float32Array(2*T*C);for(let t=0;t<T;t++)data[t*C]=.9;
            for(const [t,char]of [[0,'A'],[2,'B'],[4,'C'],[6,'D']] as const){data[t*C]=.01;data[t*C+char.charCodeAt(0)]=.99;}
            data[3*C+C-1]=.4;data[at*C]=invalid?Infinity:.01;data[at*C+90]=.99;
            controller.observeOutput(input,{dims:[2,T,C],data});const original=[{text:'ABCD',box:boxes[0]}],result=controller.applyToSdkResults(original);
            if(at===7&&invalid)expect(result).toBe(original);else expect(result[0].text).toBe('AB CD');
        }
    });
    it('短prefix仍按fullT80跨run扣账，2000后第26行完全不读取output',()=>{
        const controller=create(),out=paddedOutput();controller.beginPage();
        for(let n=0;n<26;n++){
            const boxes=paddedBoxes();controller.beginRun({boxes,batchSize:2,dictionary,supportedPerBox:true,sourceRatioOne:true});
            const value=n<25?out:{dims:[2,80,C],get data():unknown{throw new Error('fullT budget must prevent read');}};
            expect(runPadded(controller,boxes,value).result[0].text).toBe(n<25?'AB12 CD':'AB12CD');controller.endRun();
        }
    });
});

describe('字典/身份/形状与生命周期的完整回退',()=>{
    it.each([
        {supportedPerBox:false},{sourceRatioOne:false},{batchSize:0},{batchSize:1.5},{batchSize:8193},
        {boxes:[]},{boxes:[{width:NaN,height:48}]},{boxes:[{width:120,height:Infinity}]},{boxes:[{width:0,height:48}]},
        {boxes:Array(8193).fill(box())},{dictionary:[]},{dictionary:Array(C).fill('')},
    ])('不支持的run不读取logits或更改原文 %#',options=>assertNoRecovery(options));
    it('空白首末标记错误及重复同一Box对象禁用；无效尺寸框按SDK原序排除',()=>{
        for(const where of [0,C-1]){const dict=[...dictionary];dict[where]='X';assertNoRecovery({dictionary:dict});}
        const b=box();assertNoRecovery({boxes:[b,b]});
        const valid=box(),{controller}=start({boxes:[{width:0,height:48},valid,{width:1,height:-1}]});borrowed(controller);
        expect(finish(controller,[valid]).result[0].text).toBe('AB12 CD');
    });
    it.each([
        {index:-1},{index:1},{index:.5},{width:7},{width:NaN},{height:47},{width:5462},
        {data:new Uint8Array(120*48*4)},{data:new Uint8ClampedArray(3)},
    ])('未知read形状/原索引不关联 %#',patch=>{
        const {controller,boxes}=start();controller.observeBorrowedRead(patch.index??0,patch.width??120,patch.height??48,(patch.data??image()) as Uint8ClampedArray);
        const r=finish(controller,boxes);expect(r.result).toBe(r.original);
    });
    it('重复/逆序read禁用整个可选run，不留此前候选',()=>{
        const {controller,boxes}=start();borrowed(controller);borrowed(controller);expect(finish(controller,boxes).result[0].text).toBe('AB12CD');
    });
    it.each([
        {readIndices:[]},{readIndices:[0,1]},{readIndices:[1]},{readIndices:[.5]},{resizedWidths:[]},{resizedWidths:[7]},
        {resizedWidths:[121]},{paddedWidth:121},{paddedWidth:NaN},{height:47},
    ])('不完整receipt整run原文 %#',patch=>{
        const {controller,boxes}=start();borrowed(controller);const input={};controller.bindInput(input,{readIndices:[0],resizedWidths:[120],paddedWidth:120,height:48,...patch} as MangaWhitespaceReceipt);controller.observeOutput(input,output());
        const original=[{text:'AB12CD',box:boxes[0]}];expect(controller.applyToSdkResults(original)).toBe(original);
    });
    it('宽度比拆分产生的可变小批次（小于batchSize）仍完整绑定并恢复空格',()=>{
        const boxes=[box(),box()];
        const {controller}=start({boxes,batchSize:16});
        borrowed(controller,0,image(120),120);
        borrowed(controller,1,image(120),120);
        const input0={},input1={};
        controller.bindInput(input0,{readIndices:[0],resizedWidths:[120],paddedWidth:128,height:48});
        controller.observeOutput(input0,output());
        controller.bindInput(input1,{readIndices:[1],resizedWidths:[120],paddedWidth:128,height:48});
        controller.observeOutput(input1,output());
        const results=controller.applyToSdkResults([{text:'AB12CD',box:boxes[0]},{text:'AB12CD',box:boxes[1]}]);
        expect(results.map(item=>item.text)).toEqual(['AB12 CD','AB12 CD']);
    });
    it('原stable排序/重复receipt/重叠native和未知input均不猜关联',()=>{
        for(const mode of ['order','repeat','pending','input','null'] as const){
            const {controller,boxes}=start({boxes:[box(),box()],batchSize:1});borrowed(controller,0);borrowed(controller,1);const input={};
            controller.bindInput((mode==='null'?null:input) as object,{readIndices:[mode==='order'?1:0],resizedWidths:[120],paddedWidth:120,height:48});
            if(mode==='pending')controller.bindInput({}, {readIndices:[1],resizedWidths:[120],paddedWidth:120,height:48});
            controller.observeOutput(mode==='input'?{}:input,output());
            controller.bindInput(input,{readIndices:[mode==='repeat'?0:mode==='order'?0:1],resizedWidths:[120],paddedWidth:120,height:48});controller.observeOutput(input,output());
            const original=boxes.map(box=>({text:'AB12CD',box}));expect(controller.applyToSdkResults(original)).toBe(original);
        }
    });
    it.each([[1,40],[1,40,C+1],[2,40,C],[1,0,C],[1,NaN,C],[1,Number.MAX_SAFE_INTEGER,C]])('未知output shape完整原文：%j',(...dims)=>{
        const {controller,boxes}=start();borrowed(controller);const input={};controller.bindInput(input,{readIndices:[0],resizedWidths:[120],paddedWidth:120,height:48});controller.observeOutput(input,{dims,data:new Float32Array()});const original=[{text:'AB12CD',box:boxes[0]}];expect(controller.applyToSdkResults(original)).toBe(original);
    });
    it.each([null,new Float64Array(),new Float32Array(3)])('未知output dtype/length不尝试修复：%s',data=>{
        const {controller,boxes}=start();borrowed(controller);const input={};controller.bindInput(input,{readIndices:[0],resizedWidths:[120],paddedWidth:120,height:48});controller.observeOutput(input,{dims:[1,40,C],data});const original=[{text:'AB12CD',box:boxes[0]}];expect(controller.applyToSdkResults(original)).toBe(original);
    });
    it('无beginPage、endRun/endPage、pending或漏batch均回原数组',()=>{
        const controller=create(),b=box(),original=[{text:'AB12CD',box:b}];controller.beginRun({boxes:[b],batchSize:1,dictionary,supportedPerBox:true,sourceRatioOne:true});borrowed(controller);controller.bindInput({}, {readIndices:[0],resizedWidths:[120],paddedWidth:120,height:48});controller.observeOutput({},output());expect(controller.applyToSdkResults(original)).toBe(original);
        controller.beginPage();controller.beginRun({boxes:[b],batchSize:1,dictionary,supportedPerBox:true,sourceRatioOne:true});borrowed(controller);expect(controller.applyToSdkResults(original)).toBe(original);
        controller.bindInput({}, {readIndices:[0],resizedWidths:[120],paddedWidth:120,height:48});expect(controller.applyToSdkResults(original)).toBe(original);controller.endRun();expect(controller.applyToSdkResults(original)).toBe(original);controller.endPage();borrowed(controller);expect(controller.applyToSdkResults(original)).toBe(original);
    });
    it('取消/换页清原metadata，不创建竞争AbortError；真实getter异常同对象上抛',()=>{
        const abort=new AbortController(),{controller,boxes}=start({},abort.signal);borrowed(controller);abort.abort(new Error('original abort'));const r=finish(controller,boxes,noRead());expect(r.result).toBe(r.original);
        controller.beginPage();controller.beginRun({boxes,batchSize:1,dictionary,supportedPerBox:true,sourceRatioOne:true});borrowed(controller);const input={};controller.bindInput(input,{readIndices:[0],resizedWidths:[120],paddedWidth:120,height:48});
        const native=new Error('output native first');try{controller.observeOutput(input,{dims:[1,40,C],get data(){throw native;}});throw Error('must throw');}catch(actual){expect(actual).toBe(native);}controller.endRun();controller.endPage();
        const fresh=start();const bad={get width():number{throw native;},height:48};expect(()=>fresh.controller.beginRun({boxes:[bad],batchSize:1,dictionary,supportedPerBox:true,sourceRatioOne:true})).toThrow(native);
    });
});

describe('共享页累计工作量不因run结束退款',()=>{
    function next(controller:ReturnType<typeof create>,width=120){const boxes=[{width,height:48}];controller.beginRun({boxes,batchSize:1,dictionary,supportedPerBox:true,sourceRatioOne:true});return boxes;}
    it('128个project尝试封顶，失败外周也计数；下一页才重新准入',()=>{
        const controller=create();controller.beginPage();const bad=image(8);
        for(let i=0;i<128;i++){next(controller,8);borrowed(controller,0,bad,8);controller.endRun();}
        const boxes=next(controller);borrowed(controller);expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');controller.endPage();controller.beginPage();const fresh=next(controller);borrowed(controller);expect(finish(controller,fresh).result[0].text).toBe('AB12 CD');
    });
    it('同源2MP防御计数不提供第二额度，不保存RGBA引用',()=>{
        const controller=create();controller.beginPage();
        for(const width of [...Array(8).fill(5000),1600]){next(controller,width);borrowed(controller,0,new Uint8ClampedArray(width*48*4),width);controller.endRun();}
        const boxes=next(controller);borrowed(controller);expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');
    });
    it('4096support run封顶，后续行不再扫描logits',()=>{
        const controller=create();controller.beginPage();const width=5000,data=new Uint8ClampedArray(width*48*4);for(let i=3;i<data.length;i+=4)data[i]=255;for(let x=1;x<width-1;x+=2)data[(20*width+x)*4]=255;
        for(let i=0;i<2;i++){next(controller,width);borrowed(controller,0,data,width);controller.endRun();}
        const boxes=next(controller);borrowed(controller);expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');
    });
    it('4096的最后一个support run允许准入，仅后续新run回原路',()=>{
        const controller=create();controller.beginPage();const width=4092,data=new Uint8ClampedArray(width*48*4);for(let i=3;i<data.length;i+=4)data[i]=255;for(let x=1;x<width-1;x+=2)data[(20*width+x)*4]=255;
        // 每张2045个独立support runs；4090之后正常6-run行正好达到4096。
        for(let i=0;i<2;i++){next(controller,width);borrowed(controller,0,data,width);controller.endRun();}
        const exact=next(controller);borrowed(controller);expect(finish(controller,exact).result[0].text).toBe('AB12 CD');controller.endRun();
        const later=next(controller);borrowed(controller);expect(finish(controller,later,noRead()).result[0].text).toBe('AB12CD');
    });
    it('完整Tsteps上限跨run共享，2000以内可用、随后整行不读output',()=>{
        const controller=create();controller.beginPage();const out=output(1000);
        for(let i=0;i<2;i++){const boxes=next(controller);borrowed(controller);expect(finish(controller,boxes,out).result[0].text).toBe('AB12 CD');controller.endRun();}
        const boxes=next(controller);borrowed(controller);expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');
    });
    it('同批后续候选也不得越过共享T上限，未获准行不扫描',()=>{
        const boxes=[box(),box(),box()],{controller}=start({boxes});borrowed(controller,0);borrowed(controller,1);borrowed(controller,2);const r=finish(controller,boxes,output(800,3));expect(r.result.map(x=>x.text)).toEqual(['AB12 CD','AB12 CD','AB12CD']);
    });
    it('constants冻结且完全无Canvas、模型或会话端口',()=>{expect(Object.isFrozen(LIMIT)).toBe(true);expect(Object.keys(create()).sort()).toEqual(['applyToSdkResults','beginPage','beginRun','bindInput','endPage','endRun','observeBorrowedRead','observeOutput','refineDirectRow']);});
    it('非恒色裁图的共享直方图按一次扫描筛除超4096色、半透明、并列主色与零预算状态',()=>{
        // 超过 4096 色直接一次扫描早退，不读 logits
        const busy=chromaticImage(120,'busy-border');
        busy.set([200,20,40,255],0);
        for(let i=1;i<4101;i++)busy.set([i&255,(i>>8)&255,30,255],i*4);
        {const {controller,boxes}=start();borrowed(controller,0,busy);expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');}
        // 半透明像素在紧裁路径早退
        const translucent=chromaticImage(120,'busy-border');
        translucent.set([200,20,40,255],0);
        translucent[(20*120+40)*4+3]=128;
        {const {controller,boxes}=start();borrowed(controller,0,translucent);expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');}
        // 精确并列暗色与精确并列浅中性主色均保守跳过
        const tiedDark=new Uint8ClampedArray(120*48*4);
        for(let i=0;i<120*48;i++)tiedDark.set(i<2800?[10,10,10,255]:i<5600?[20,20,20,255]:[200,20,40,255],i*4);
        {const {controller,boxes}=start();borrowed(controller,0,tiedDark);expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');}
        const tiedLight=new Uint8ClampedArray(120*48*4);
        for(let i=0;i<120*48;i++)tiedLight.set(i<2800?[240,240,240,255]:i<5600?[245,245,245,255]:[90,30,170,255],i*4);
        {const {controller,boxes}=start();borrowed(controller,0,tiedLight);expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');}
        // 浅有色底但无显著宽隙时 clippedTintedGap 返回 undefined
        const tintedNoGap=new Uint8ClampedArray(120*48*4);
        for(let i=0;i<120*48;i++)tintedNoGap.set([250,240,200,255],i*4);
        for(let y=0;y<48;y++)for(let x=0;x<12;x++)tintedNoGap.set([30,30,30,255],(y*120+x)*4);
        {const {controller,boxes}=start();borrowed(controller,0,tintedNoGap);expect(finish(controller,boxes,noRead()).result[0].text).toBe('AB12CD');}
        // 暗色预算耗尽且边界无浅色/中色/浅彩资格时，不扫描直方图直接返回
        const controller=create();controller.beginPage();
        const darkFail=new Uint8ClampedArray(160*48*4);
        for(let i=0;i<160*48;i++)darkFail.set([10,10,10,255],i*4);
        for(let x=0;x<160;x++){darkFail.set([90,30,170,255],x*4);darkFail.set([90,30,170,255],(47*160+x)*4);}
        darkFail.set([200,20,40,255],0);
        for(let i=0;i<20;i++){next(controller,160);borrowed(controller,0,darkFail,160);controller.endRun();}
        const last=next(controller,160);borrowed(controller,0,darkFail,160);
        expect(finish(controller,last,noRead()).result[0].text).toBe('AB12CD');
    });
    it('近纯色长行结合 CTC 空格概率与像素字距移除词内伪空格，并受独立步骤预算与透明守卫保护',()=>{
        // 构造 200x48 JPEG 轻噪微暖底裁图（±4 噪声且色度 18 避开精确色桶与中性投影，精确进入 nearFlatGaps + spuriousSpaceSteps）
        const makeNearFlatCrop=(width:number,blocks:Array<[number,number]>,opts?:{borderAlpha?:boolean;innerAlpha?:boolean})=>{
            const data=new Uint8ClampedArray(width*48*4);
            for(let y=0;y<48;y++)for(let x=0;x<width;x++){
                const d=((x*5+y*7)%9)-4;
                data.set([250+d,244,232-d,255],(y*width+x)*4);
            }
            for(const [x0,x1] of blocks){
                for(let y=10;y<38;y++)for(let x=x0;x<x1;x++)data.set([20,20,20,255],(y*width+x)*4);
            }
            if(opts?.borderAlpha)data[4*4+3]=128;
            if(opts?.innerAlpha)data[(20*width+20)*4+3]=128;
            return data;
        };
        const width=200;
        // T=50, frameWidth=200/50=4px, dictionary 使用文件顶部完整 18385 词表 (C-1 为空格类)
        const blocks:Array<[number,number]>=[[8,14],[16,22],[32,38],[40,46],[56,62],[64,70],[80,86],[88,94],[104,110],[112,118]];
        const crop=makeNearFlatCrop(width,blocks);
        const buildOut=(opts:{spaceProbAtBC?:number;emitSpaceAtBC?:boolean;spaceProbAt2E?:number;T?:number}={})=>{
            const T=opts.T??50,data=new Float32Array(T*C);
            for(let t=0;t<T;t++)data[t*C]=0.9;
            const emit=(t:number,ch:string)=>{data[t*C]=0.01;data[t*C+ch.charCodeAt(0)]=0.99;};
            emit(2,'a');emit(4,'b');
            if(opts.emitSpaceAtBC){data[6*C]=0.01;data[6*C+C-1]=0.99;}
            else if(opts.spaceProbAtBC)data[6*C+C-1]=opts.spaceProbAtBC;
            emit(8,'c');emit(10,'d');
            emit(14,'1');emit(16,'2');
            if(opts.spaceProbAt2E)data[18*C+C-1]=opts.spaceProbAt2E;
            emit(20,'e');emit(22,'f');
            emit(26,'a');emit(28,'b');
            return {dims:[1,T,C] as const,data};
        };
        const runCase=(text:string,cropData:Uint8ClampedArray,out:{dims:readonly number[];data:Float32Array}|ReturnType<typeof noRead>)=>{
            const controller=create();controller.beginPage();
            const boxes=[{width,height:48}];
            controller.beginRun({boxes,batchSize:1,dictionary,supportedPerBox:true,sourceRatioOne:true});
            controller.observeBorrowedRead(0,width,48,cropData);
            const input={};controller.bindInput(input,{readIndices:[0],resizedWidths:[width],paddedWidth:width,height:48});
            controller.observeOutput(input,out);
            const res=controller.applyToSdkResults([{text,box:boxes[0]}]);
            controller.endRun();controller.endPage();
            return res[0].text;
        };

        // 1. 伪空格 "a b"（CTC 未发空格且概率=0，物理空隙=2px <= 0.42*10=4px）被移除；真实空格 "b c"(emittedSpace)、"d 1"(非小写字母右邻)、"2 e"(maxSpaceProb>0.05) 均保留
        expect(runCase('a b cd 12 ef ab',crop,buildOut({emitSpaceAtBC:true,spaceProbAt2E:0.2}))).toBe('ab cd 12 ef ab');

        // 2. suspect 物理空隙大于阈值时不移除 (!remove.size)（'f a' 间隙 10px，CTC 未发空格且概率=0，作为 suspect 但 gap=10 > 4 不移除）
        expect(runCase('ab cd 12 ef ab',crop,buildOut({emitSpaceAtBC:true,spaceProbAt2E:0.2}))).toBe('ab cd 12 ef ab');

        // 3. 混合保留与移除：'a b' 被删，'e f'（窄隙 2px）被删，'b c'/'d 1'/'2 e'/'f a'（宽隙 10px）保留
        expect(runCase('a b cd 12 e f ab',crop,buildOut({emitSpaceAtBC:true,spaceProbAt2E:0.2}))).toBe('ab cd 12 ef ab');

        // 4. realGaps < 2 时直接返回原文（仅 1 个真实词隙 + 1 个 suspect）
        expect(runCase('a b cd12efab',crop,buildOut({emitSpaceAtBC:true}))).toBe('a b cd12efab');

        // 5. 透明边框/内部透明像素直接拒绝 nearFlatGaps，不读 logits
        expect(runCase('a b cd 12 ef ab',makeNearFlatCrop(width,blocks,{borderAlpha:true}),noRead())).toBe('a b cd 12 ef ab');
        expect(runCase('a b cd 12 ef ab',makeNearFlatCrop(width,blocks,{innerAlpha:true}),noRead())).toBe('a b cd 12 ef ab');

        // 6. 词距全部过窄（medianWordGap < 5）时不删任何空格，覆盖 physGap === 0 与多空隙比较 w <= best
        const smallRealGapOut=buildOut({emitSpaceAtBC:false});
        const sData=smallRealGapOut.data;
        sData[3*C]=0.01;sData[3*C+C-1]=0.99;
        sData[15*C]=0.01;sData[15*C+C-1]=0.99;
        sData[21*C]=0.01;sData[21*C+C-1]=0.99;
        // 'a'与'b'合并触发 emittedSpace 的 physGap===0；'1 2'(2px)与'e f'(2px)使 realGaps=[2,2], medianWordGap=2<5，'c d' 为 suspect 不被删
        const zeroGapCrop=makeNearFlatCrop(width,[[8,22],[32,38],[40,46],[56,62],[64,70],[80,86],[88,94],[104,110],[112,118]]);
        expect(runCase('a b c d1 2e f ab',zeroGapCrop,smallRealGapOut)).toBe('a b c d1 2e f ab');
        // 非小写字母对 'd 1' 落入无空隙块触发 else if (physGap > 0) 假分支；b..c 间放 [22,28](6px) + [28,29] + [29,32](3px) 覆盖 widestGapBetween w<=best
        const mergedD1Crop=makeNearFlatCrop(width,[[8,14],[16,22],[28,29],[32,38],[40,62],[64,70],[80,86],[88,94],[104,110],[112,118]]);
        expect(runCase('a b cd 12 ef ab',mergedD1Crop,buildOut({emitSpaceAtBC:true,spaceProbAt2E:0.2}))).toBe('ab cd 12 ef ab');

        // 7. spuriousSpaceSteps 超出上限时不再读取 logits
        const controller=create();controller.beginPage();
        const boxes=[{width,height:48}];
        controller.beginRun({boxes,batchSize:1,dictionary,supportedPerBox:true,sourceRatioOne:true});
        controller.observeBorrowedRead(0,width,48,crop);
        const input={};controller.bindInput(input,{readIndices:[0],resizedWidths:[width],paddedWidth:width,height:48});
        controller.observeOutput(input,{dims:[1,17_000,C],get data(){throw new Error('must not read over budget');}});
        expect(controller.applyToSdkResults([{text:'a b cd 12 ef ab',box:boxes[0]}])[0].text).toBe('a b cd 12 ef ab');
        controller.endRun();controller.endPage();
    });

    it('支持 64px 桶对齐 paddedWidth 并按真实裁图宽精确映射空列，同时仍拒绝非桶宽错配',()=>{
        // 裁图真实宽 120px，WebGPU 批张量向上对齐到 128px（T=32 => 每帧 4px）；间隙位于 [53, 74]，对应 t=15 (x=62px)
        const {controller,boxes}=start({boxes:[{width:120,height:48}]});
        borrowed(controller,0);
        const T=32,data=new Float32Array(T*C);
        for(let t=0;t<T;t++)data[t*C]=.9;
        for(const [i,char]of Array.from('AB12CD').entries()){
            const t=[3,6,9,12,19,22][i],base=t*C;data[base]=.01;data[base+char.charCodeAt(0)]=.99;
        }
        data[15*C+C-1]=.4;
        const input={};
        controller.bindInput(input,{readIndices:[0],resizedWidths:[120],paddedWidth:128,height:48});
        controller.observeOutput(input,{dims:[1,T,C],data});
        expect(controller.applyToSdkResults([{text:'AB12CD',box:boxes[0]}])[0].text).toBe('AB12 CD');
        controller.endRun();controller.endPage();
    });

    it('refineDirectRow 覆盖守卫、无效裁图、padded seqLen 恢复与无空隙回退',()=>{
        const controller=create();
        const emptyTrace={indices:new Uint32Array(0),spaces:new Float32Array(0),valid:0,paddedWidth:128};
        const validCrop=image(120);
        // inactive
        expect(controller.refineDirectRow(validCrop,120,'AB12CD',[],emptyTrace,dictionary)).toBe('AB12CD');
        controller.beginPage();
        // bad dict & bad width/length
        expect(controller.refineDirectRow(validCrop,120,'AB12CD',[],emptyTrace,[])).toBe('AB12CD');
        expect(controller.refineDirectRow(validCrop,4,'AB12CD',[],emptyTrace,dictionary)).toBe('AB12CD');
        // invalid alpha -> project() returns undefined
        const transparent=image(120);transparent[3]=0;
        expect(controller.refineDirectRow(transparent,120,'AB12CD',[],emptyTrace,dictionary)).toBe('AB12CD');
        // gaps === 0 and valid === 0 -> withTerminalPeriod fallback
        expect(controller.refineDirectRow(validCrop,120,'ABC',[],emptyTrace,dictionary)).toBe('ABC');
        // valid trace with padded seqLen recovers missing space
        const T=32,valid=30,indices=new Uint32Array(valid),spaces=new Float32Array(valid);
        for(const [t,code] of [[2,65],[4,66],[6,49],[8,50],[22,67],[24,68]] as const)indices[t]=code;
        spaces[15]=0.4;
        expect(controller.refineDirectRow(validCrop,120,'AB12CD',[],{indices,spaces,valid,paddedWidth:128,seqLen:T},dictionary)).toBe('AB12 CD');
        // nearFlatGaps path when projection.gaps is empty and trace.valid > 0
        const nearFlat=new Uint8ClampedArray(200*48*4);
        for(let y=0;y<48;y++)for(let x=0;x<200;x++){const d=((x*5+y*7)%9)-4;nearFlat.set([250+d,244,232-d,255],(y*200+x)*4);}
        for(const [x0,x1] of [[8,14],[16,22],[32,38],[40,46],[56,62],[64,70],[80,86],[88,94],[104,110],[112,118]])
            for(let y=10;y<38;y++)for(let x=x0;x<x1;x++)nearFlat.set([20,20,20,255],(y*200+x)*4);
        const nfIndices=new Uint32Array(50),nfSpaces=new Float32Array(50);
        for(const [t,ch] of [[2,'a'],[4,'b'],[8,'c'],[10,'d'],[14,'1'],[16,'2'],[20,'e'],[22,'f'],[26,'a'],[28,'b']] as const)nfIndices[t]=ch.charCodeAt(0);
        nfIndices[6]=C-1;nfSpaces[6]=0.99;nfSpaces[18]=0.2;
        expect(controller.refineDirectRow(nearFlat,200,'a b cd 12 ef ab',[],{indices:nfIndices,spaces:nfSpaces,valid:50,paddedWidth:200},dictionary)).toBe('ab cd 12 ef ab');
        controller.endPage();
    });
});
