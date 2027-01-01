/**
 * @file src/features/image-translation/inpainting/imageMatteRepair.ts
 * 文件职责：在原文字框的八像素观察域内证明一致RGBA静区、完整墨迹与外部图案的几何分离。
 * 主要内容：最多八个实际像素色仅提出背景候选，完整静区闭环及整项共享的背景与墨色端点生成无写入权限的候选；旧准入API额外要求逐像素真实检测支持。同alpha但RGB不同的AA仍属墨迹；作者混合保持下闭上开的前向域，Canvas读回逆域仅在精确半值处兼容相邻舍入结果，不使用通用色差容忍，共享预算限定最多64组端点；选定首个canonical共同端点后，全部墨迹还须位于可达九成coverage近端核心的两像素裙边，每次薄边复核用最终mask作截断距离场并线性扫描两趟；不能排除同形实色图案，端点不确定时也不穷举其他薄边解释；穿出观察域、孤立未归属或多个背景均可解释时整项撤回。
 * 模块边界：纯同步只读像素，不创建DOM或模型、不生成概率或作者背景；真实同帧模型支持由调用方验证并提供查询，不能从本mask反造支持。候选不含应用权限，也不证明语义分割；页规划必须在首次原图上预付共享预算，完成全页冲突、完整译字预检和真实支持授权后才应用，不能覆盖OCR框或扩大原文保护权限。
 * 样式观察：不透明调色板只返回同一静区与共同墨色端点，不要求用于擦除的薄AA形状；它没有mask，不能替代修补准入。
 * 字形复核：无检测写入权限的双侧裁切或行末图案提案可保留已验证的近端核心，供逐个复核抗锯齿相接的独立字形。
 * 细衬线：仅普通图片的轻微偏侧裁切可在九成墨色薄边不足时，按同一精确混色域复核五成覆盖核心。所得提案需要独立的原文字形与同帧检测授权。
 */
import type {OcrLine} from '@/src/shared/image/types';

type Box=OcrLine['bbox'];
type Rgba=readonly [number,number,number,number];
export interface ImageMatteObservationBox {left:number;top:number;width:number;height:number}
export interface ImageMatteFitBudget {remaining:number}
type ImageMatteCorePurpose='decoration'|'recognition';
export interface ImageMatteRepair extends ImageMatteObservationBox {
    /** ROI内明确墨迹为1，不能据supportBox擦除包络内的其他像素。 */
    mask:Uint8Array;
    background:Rgba;
    /** 与原框及墨迹隔离、连接观察域外缘的完整非背景组件。 */
    artMask:Uint8Array;
    /** 需要复核字形的无写入权限提案中，至少九成覆盖的墨迹。 */
    inkCore?:Uint8Array;
    /** 细笔画复核用的同帧墨迹，1为至少五成覆盖，2为至少九成覆盖。 */
    fringeCore?:Uint8Array;
    /** 边饰已独立确认后的框外墨迹候选，按离原擦除框从近到远排布。 */
    decorationFringe?:{firstRow:number;step:-1|1;mask:Uint8Array};
    sourceBox:Box;
    supportBox:Box;
}
/** 仅为布局观察提供静区与完整墨迹范围；没有修补mask或擦除权限。 */
export interface ImageMatteGeometry extends ImageMatteObservationBox {background:Rgba;supportBox:Box}
/** 仅观察同色背景与共同墨色端点；不要求墨迹薄边形状，也不提供任何修补 mask 或写入权限。 */
export interface ImageMattePalette extends ImageMatteGeometry {ink:Rgba}
const HORIZON=8,MAX_PIXELS=65_536,MAX_ENDPOINTS=64;
const rayCandidates=new Uint32Array(HORIZON);
let scratchBfsQueue=new Uint32Array(0);

function getBfsQueue(area:number):Uint32Array {
    if(scratchBfsQueue.length<area)scratchBfsQueue=new Uint32Array(area);
    return scratchBfsQueue;
}

function intersectRayCandidates(pixels:Uint8ClampedArray,candCount:number,rayLen:number,startOff:number,stepOff:number):number {
    let seen=0;
    for(let i=0;i<rayLen;i++){
        const c=packed(pixels,startOff+i*stepOff);
        for(let j=0;j<candCount;j++)if(rayCandidates[j]===c)seen|=1<<j;
    }
    let write=0;
    for(let j=0;j<candCount;j++)if(seen&(1<<j))rayCandidates[write++]=rayCandidates[j];
    return write;
}

/** 与实际读取完全相同的零扫描几何；调用方在尝试规划前按width*height收费。 */
export function imageMatteObservationBox(width:number,height:number,sourceBox:Box):ImageMatteObservationBox|undefined {
    if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<=0||height<=0
        ||width>8192||height>8192||width*height>16_777_216)return;
    const {x0,y0,x1,y1}=sourceBox;
    if(![x0,y0,x1,y1].every(Number.isFinite)||x0<0||y0<0||x1>width||y1>height||x1<=x0||y1<=y0)return;
    const left=Math.max(0,Math.floor(x0)-HORIZON),top=Math.max(0,Math.floor(y0)-HORIZON);
    const right=Math.min(width,Math.ceil(x1)+HORIZON),bottom=Math.min(height,Math.ceil(y1)+HORIZON);
    const localWidth=right-left,localHeight=bottom-top;
    if(localWidth*localHeight>MAX_PIXELS)return;
    return {left,top,width:localWidth,height:localHeight};
}

function packed(pixels:Uint8ClampedArray,offset:number):number {
    return (pixels[offset]|pixels[offset+1]<<8|pixels[offset+2]<<16|pixels[offset+3]<<24)>>>0;
}

/** Canvas量化的整数逆像；半值读回可落在相邻字节，原作者字节也在候选域内。 */
function sourceChannelRange(color:number,alpha:number):number {
    if(alpha===255)return color|(color<<8);
    const first=Math.max(0,Math.ceil((color-.5)*alpha/255));
    // 仅数学上恰为半整数的读回边界新增一个可能值，不能扩成逐通道±1容差。
    const last=Math.min(alpha,Math.floor((color+.5)*alpha/255));
    if(first>last)return color|(color<<8);
    const low=Math.max(0,Math.min(color,Math.ceil((first-.5)*255/alpha)));
    const high=Math.min(255,Math.max(color,Math.ceil((last+.5)*255/alpha)-1));
    return low|(high<<8);
}

interface Interval {lowN:number;lowD:number;lowClosed:boolean;highN:number;highD:number;highClosed:boolean}
/** offset+slope*t >=0或>0；整数有理数比较，避免epsilon把不允许的half-tie拼成witness。 */
function constrain(interval:Interval,offset:number,slope:number,strict:boolean):boolean {
    if(slope===0)return strict?offset>0:offset>=0;
    const denominator=Math.abs(slope),numerator=slope>0?-offset:offset;
    if(slope>0){
        const compare=numerator*interval.lowD-interval.lowN*denominator;
        if(compare>0){interval.lowN=numerator;interval.lowD=denominator;interval.lowClosed=!strict;}
        else if(compare===0)interval.lowClosed&&=!strict;
    }else{
        const compare=numerator*interval.highD-interval.highN*denominator;
        if(compare<0){interval.highN=numerator;interval.highD=denominator;interval.highClosed=!strict;}
        else if(compare===0)interval.highClosed&&=!strict;
    }
    const compare=interval.lowN*interval.highD-interval.highN*interval.lowD;
    return compare<0||(compare===0&&interval.lowClosed&&interval.highClosed);
}

/** 固定整项共同BG/F之后，单pixel四通道只能共享一个coverage；interval对象跨比较复用。 */
function forwardFits(alpha:number,ranges:Uint16Array,rangeOffset:number,endpoints:Uint8Array,bgAlpha:number,inkAlpha:number,interval:Interval):boolean {
    interval.lowN=0;interval.lowD=1;interval.lowClosed=true;interval.highN=1;interval.highD=1;interval.highClosed=true;
    const deltaAlpha=inkAlpha-bgAlpha;
    if(!constrain(interval,2*bgAlpha-2*alpha+1,2*deltaAlpha,false)
        ||!constrain(interval,2*alpha+1-2*bgAlpha,-2*deltaAlpha,true))return false;
    for(let channel=0;channel<3;channel++){
        const range=ranges[rangeOffset+channel],lower=2*(range&255)-1,upper=2*(range>>>8)+1;
        const base=endpoints[channel]*bgAlpha,delta=endpoints[channel+3]*inkAlpha-base;
        if(!constrain(interval,2*base-lower*bgAlpha,2*delta-lower*deltaAlpha,false)
            ||!constrain(interval,upper*bgAlpha-2*base,upper*deltaAlpha-2*delta,true))return false;
    }
    return true;
}

function channelCandidates(range:number,observed:number):number[] {
    const low=range&255,high=range>>>8,values:number[]=[];
    // 优先试实际观测字节这个canonical witness，其他整数仍需整项共同成立。
    if(observed>=low&&observed<=high)values.push(observed);
    for(let value=low;value<=high;value++)if(value!==observed)values.push(value);
    return values;
}

interface ObservedMoat {labels:Uint8Array;background:number;supportBox:Box;inkCount:number}
/** 先独立证明几何静区；多种闭环背景即歧义，不能借墨色拟合来吞掉真实内层背景。 */
function observeMoat(colors:Uint32Array,roi:ImageMatteObservationBox,sourceBox:Box,background:number,
    labels:Uint8Array):ObservedMoat|undefined {
    const {left,top,width,height}=roi,area=colors.length;
    const x0=Math.floor(sourceBox.x0)-left,y0=Math.floor(sourceBox.y0)-top;
    const x1=Math.ceil(sourceBox.x1)-left,y1=Math.ceil(sourceBox.y1)-top;
    // 0静区、1未访问差异、2确认墨、3外部art、4当前组件。
    let observedInside=false;
    for(let y=0;y<height;y++){
        const row=y*width,inY=y>=y0&&y<y1;
        for(let x=0;x<width;x++){
            const index=row+x;
            if(colors[index]!==background)labels[index]=1;
            else if(inY&&x>=x0&&x<x1)observedInside=true;
        }
    }
    if(!observedInside)return;
    const queue=getBfsQueue(area);
    let inkCount=0,supportLeft=width,supportTop=height,supportRight=0,supportBottom=0;
    for(let start=0;start<area;start++){
        if(labels[start]!==1)continue;
        let head=0,tail=1,core=false,edge=false;queue[0]=start;labels[start]=4;
        while(head<tail){
            const index=queue[head++],x=index%width,y=(index/width)|0;
            core ||= x>=x0&&x<x1&&y>=y0&&y<y1;
            edge ||= x===0||y===0||x===width-1||y===height-1;
            const ny0=y>0?y-1:0,ny1=y+1<height?y+1:height-1;
            const nx0=x>0?x-1:0,nx1=x+1<width?x+1:width-1;
            for(let ny=ny0;ny<=ny1;ny++){
                const nrow=ny*width;
                for(let nx=nx0;nx<=nx1;nx++){
                    const next=nrow+nx;if(labels[next]!==1)continue;labels[next]=4;queue[tail++]=next;
                }
            }
        }
        // 交框且穿ROI、或既不交框也不连外界，都没有完整几何归属。
        if(core===edge)return;
        for(let i=0;i<tail;i++){
            const index=queue[i];labels[index]=core?2:3;
            if(core){const x=index%width,y=(index/width)|0;inkCount++;
                if(x<supportLeft)supportLeft=x;if(y<supportTop)supportTop=y;
                if(x+1>supportRight)supportRight=x+1;if(y+1>supportBottom)supportBottom=y+1;}
        }
    }
    if(inkCount===0)return;
    // K包含完整原框及附着墨。K的完整一像素八邻域必须全是同一RGBA，不能只凭多数环。
    const checkX0=x0<supportLeft?x0:supportLeft,checkY0=y0<supportTop?y0:supportTop;
    const checkX1=x1>supportRight?x1:supportRight,checkY1=y1>supportBottom?y1:supportBottom;
    for(let y=checkY0;y<checkY1;y++){
        const row=y*width,inY=y>=y0&&y<y1;
        for(let x=checkX0;x<checkX1;x++){
            const core=inY&&x>=x0&&x<x1;
            if(!core&&labels[row+x]!==2)continue;
            // 四条非空外射线保证core不触ROI边；组件检查已排除触边墨，故八邻域都可观察。
            for(let ny=y-1;ny<=y+1;ny++){
                const nrow=ny*width,nInY=ny>=y0&&ny<y1;
                for(let nx=x-1;nx<=x+1;nx++){
                    const neighbour=nrow+nx;
                    if((nInY&&nx>=x0&&nx<x1)||labels[neighbour]===2)continue;
                    if(labels[neighbour]!==0)return;
                }
            }
        }
    }
    return {labels,background,inkCount,supportBox:{x0:left+supportLeft,y0:top+supportTop,x1:left+supportRight,y1:top+supportBottom}};
}

/** 两趟截断距离变换，判定所有已归属墨迹是否处于核心的两像素邻域。 */
function hasThinFringe(mask:Uint8Array,labels:Uint8Array,{width,height}:ImageMatteObservationBox):boolean {
    for(let y=0;y<height;y++){
        const row=y*width,hasUp=y>0;
        for(let x=0;x<width;x++){
            const index=row+x;
            let v=mask[index];
            if(v===0)continue;
            if(x>0&&mask[index-1]+1<v)v=mask[index-1]+1;
            if(hasUp){
                const up=index-width;
                if(mask[up]+1<v)v=mask[up]+1;
                if(x>0&&mask[up-1]+1<v)v=mask[up-1]+1;
                if(x+1<width&&mask[up+1]+1<v)v=mask[up+1]+1;
            }
            mask[index]=v;
        }
    }
    for(let y=height-1;y>=0;y--){
        const row=y*width,hasDown=y+1<height;
        for(let x=width-1;x>=0;x--){
            const index=row+x;
            let v=mask[index];
            if(v===0)continue;
            if(x+1<width&&mask[index+1]+1<v)v=mask[index+1]+1;
            if(hasDown){
                const down=index+width;
                if(mask[down]+1<v)v=mask[down]+1;
                if(x+1<width&&mask[down+1]+1<v)v=mask[down+1]+1;
                if(x>0&&mask[down-1]+1<v)v=mask[down-1]+1;
            }
            mask[index]=v;
        }
    }
    for(let index=0;index<labels.length;index++)if(labels[index]===2&&mask[index]>2)return false;
    return true;
}

function finish(colors:Uint32Array,roi:ImageMatteObservationBox,sourceBox:Box,observed:ObservedMoat,
    supportAt:((x:number,y:number)=>boolean)|undefined,fitBudget:ImageMatteFitBudget,paletteOnly:true):ImageMattePalette|undefined;
function finish(colors:Uint32Array,roi:ImageMatteObservationBox,sourceBox:Box,observed:ObservedMoat,
    supportAt:((x:number,y:number)=>boolean)|undefined,fitBudget:ImageMatteFitBudget,paletteOnly?:false,corePurpose?:ImageMatteCorePurpose):ImageMatteRepair|undefined;
function finish(colors:Uint32Array,roi:ImageMatteObservationBox,sourceBox:Box,observed:ObservedMoat,
    supportAt:((x:number,y:number)=>boolean)|undefined,fitBudget:ImageMatteFitBudget,paletteOnly=false,corePurpose?:ImageMatteCorePurpose):ImageMatteRepair|ImageMattePalette|undefined {
    const {labels,background,supportBox,inkCount}=observed,area=colors.length,bgAlpha=background>>>24;
    const inkIndices=new Uint32Array(inkCount);
    let peak=0,largest=0,inkPos=0;
    for(let index=0;index<area;index++)if(labels[index]===2){
        const value=colors[index],alpha=value>>>24;
        if(alpha<bgAlpha||alpha===0)return;
        if(supportAt&&supportAt(roi.left+index%roi.width,roi.top+((index/roi.width)|0))!==true)return;
        inkIndices[inkPos++]=index;
        let distance=0;
        for(let channel=0;channel<4;channel++){
            const delta=channel===3?(alpha-bgAlpha)*255:((value>>>(channel*8))&255)*alpha-((background>>>(channel*8))&255)*bgAlpha;
            distance+=delta*delta;
        }
        if(distance>largest){largest=distance;peak=value;}
    }
    const inkAlpha=peak>>>24,endpointRanges:number[]=[];
    let combinations=1;
    for(let endpoint=0;endpoint<2;endpoint++)for(let channel=0;channel<3;channel++){
        const value=endpoint===0?background:peak,alpha=value>>>24;
        const range=alpha===0?0:sourceChannelRange((value>>>(channel*8))&255,alpha);
        endpointRanges.push(range);combinations*=(range>>>8)-(range&255)+1;
        if(combinations>MAX_ENDPOINTS)return;
    }
    const choices=endpointRanges.map((range,index)=>channelCandidates(range,((index<3?background:peak)>>>((index%3)*8))&255));
    const ranges=new Uint16Array(inkIndices.length*3);
    for(let i=0;i<inkIndices.length;i++){
        const value=colors[inkIndices[i]],alpha=value>>>24;
        for(let channel=0;channel<3;channel++)ranges[i*3+channel]=sourceChannelRange((value>>>(channel*8))&255,alpha);
    }
    const interval:Interval={lowN:0,lowD:1,lowClosed:true,highN:1,highD:1,highClosed:true},endpoints=new Uint8Array(6);
    // 暂借最终mask存0..3截断Chebyshev距离；不新增ROI数组或整页像素读取。
    const mask=new Uint8Array(area);mask.fill(3);
    let fits=false;
    for(let candidate=0;candidate<combinations;candidate++){
        let remainder=candidate;
        for(let channel=0;channel<6;channel++){endpoints[channel]=choices[channel][remainder%choices[channel].length];remainder=Math.floor(remainder/choices[channel].length);}
        let valid=true;
        for(let i=0;i<inkIndices.length;i++){
            if(--fitBudget.remaining<0)return;
            if(!forwardFits(colors[inkIndices[i]]>>>24,ranges,i*3,endpoints,bgAlpha,inkAlpha,interval)){valid=false;break;}
            // 同一量化witness中可达t>=.9，才属近端核心；high=.9且开区间仍拒绝。
            // constrain复用本pixel已验证的interval，下个forwardFits会完整重置。
            mask[inkIndices[i]]=constrain(interval,-9,10,false)?0:3;
        }
        if(valid){fits=true;break;}
    }
    if(!fits)return;
    if(paletteOnly)return {...roi,background:[background&255,(background>>>8)&255,(background>>>16)&255,bgAlpha],
        ink:[peak&255,(peak>>>8)&255,(peak>>>16)&255,inkAlpha],supportBox:{...supportBox}};
    // 首个合法共同端点仍是唯一依据。只在疑似单侧裁切时，借同一端点再复核一次细笔画。
    const above=Math.floor(sourceBox.y0)-supportBox.y0,below=supportBox.y1-Math.ceil(sourceBox.y1);
    let fringeCore:Uint8Array|undefined;
    if(!hasThinFringe(mask,labels,roi)){
        if(corePurpose!=='recognition'||bgAlpha!==255||Math.min(above,below)>1)return;
        const cut=Math.max(above,below);
        if(cut<2||cut>Math.min(6,(supportBox.y1-supportBox.y0)/4))return;
        fringeCore=new Uint8Array(area);
        mask.fill(3);
        for(let i=0;i<inkIndices.length;i++){
            const index=inkIndices[i];
            if(--fitBudget.remaining<0)return;
            // 同一原像素和端点已验证相容，这里只恢复该像素的量化区间。
            forwardFits(colors[index]>>>24,ranges,i*3,endpoints,bgAlpha,inkAlpha,interval);
            if(!constrain(interval,-1,2,false))continue;
            mask[index]=0;
            fringeCore[index]=constrain(interval,-9,10,false)?2:1;
        }
        if(!hasThinFringe(mask,labels,roi))return;
    }
    const artMask=new Uint8Array(area);
    const keepCore=!fringeCore&&!supportAt&&bgAlpha===255&&(corePurpose==='decoration'||above>0&&below>0);
    for(let index=0;index<area;index++){
        const ink=labels[index]===2;
        artMask[index]=+(labels[index]===3);
        if(keepCore)labels[index]=+(ink&&mask[index]===0);
        mask[index]=+ink;
    }
    return {...roi,mask,artMask,background:[background&255,(background>>>8)&255,(background>>>16)&255,bgAlpha],sourceBox:{...sourceBox},
        supportBox,...(fringeCore?{fringeCore}:keepCore?{inkCore:labels}:{})};
}

function observeCandidate(pixels:Uint8ClampedArray,width:number,height:number,sourceBox:Box) {
    const box={x0:sourceBox.x0,y0:sourceBox.y0,x1:sourceBox.x1,y1:sourceBox.y1};
    const roi=imageMatteObservationBox(width,height,box);
    if(!roi||pixels.length<width*height*4)return;
    // 先直接在原像素上求四条中心外射线的交集；JPEG/渐变等无共同静区背景无需分配整块 ROI 副本。
    const x0=Math.floor(box.x0)-roi.left,y0=Math.floor(box.y0)-roi.top,x1=Math.ceil(box.x1)-roi.left,y1=Math.ceil(box.y1)-roi.top;
    const middleX=roi.left+Math.floor((x0+x1-1)/2),middleY=roi.top+Math.floor((y0+y1-1)/2);
    let candCount=0;
    for(let i=0;i<x0;i++){
        const c=packed(pixels,(middleY*width+roi.left+x0-1-i)*4);
        let dup=false;
        for(let j=0;j<candCount;j++)if(rayCandidates[j]===c){dup=true;break;}
        if(!dup)rayCandidates[candCount++]=c;
    }
    if(candCount===0)return;
    candCount=intersectRayCandidates(pixels,candCount,roi.width-x1,(middleY*width+roi.left+x1)*4,4);
    if(candCount===0)return;
    candCount=intersectRayCandidates(pixels,candCount,y0,((roi.top+y0-1)*width+middleX)*4,-width*4);
    if(candCount===0)return;
    candCount=intersectRayCandidates(pixels,candCount,roi.height-y1,((roi.top+y1)*width+middleX)*4,width*4);
    if(candCount===0)return;
    const area=roi.width*roi.height,colors=new Uint32Array(area);
    for(let y=0;y<roi.height;y++){
        const dstRow=y*roi.width,srcRow=((roi.top+y)*width+roi.left)*4;
        for(let x=0;x<roi.width;x++)colors[dstRow+x]=packed(pixels,srcRow+x*4);
    }
    let scratchLabels:Uint8Array|undefined,result:ObservedMoat|undefined;
    for(let i=0;i<candCount;i++){
        const labels=scratchLabels?(scratchLabels.fill(0),scratchLabels):new Uint8Array(area);
        const candidate=observeMoat(colors,roi,box,rayCandidates[i],labels);
        if(candidate){
            if(result)return;
            result=candidate;
            scratchLabels=undefined;
        } else {
            scratchLabels=labels;
        }
    }
    return result?{colors,roi,box,result}:undefined;
}

/** H8原像素的唯一静区几何；不要求共同墨色端点，不授权修补或绘字。 */
export function observeImageMatteGeometry(pixels:Uint8ClampedArray,width:number,height:number,sourceBox:Box):ImageMatteGeometry|undefined {
    const observation=observeCandidate(pixels,width,height,sourceBox);
    if(!observation)return;
    const {roi,result}=observation,background=result.background;
    return {...roi,background:[background&255,(background>>>8)&255,(background>>>16)&255,background>>>24],supportBox:{...result.supportBox}};
}

/** 只读不透明源图的颜色关系；与可擦除薄边证明分开，不能凭调色板授权清字。 */
export function observeImageMattePalette(pixels:Uint8ClampedArray,width:number,height:number,sourceBox:Box,
    fitBudget:ImageMatteFitBudget):ImageMattePalette|undefined {
    if(!fitBudget||!Number.isSafeInteger(fitBudget.remaining)||fitBudget.remaining<0)return;
    const observation=observeCandidate(pixels,width,height,sourceBox);
    if(!observation||observation.result.background>>>24!==255)return;
    return finish(observation.colors,observation.roi,observation.box,observation.result,undefined,fitBudget,true);
}

function planCandidate(pixels:Uint8ClampedArray,width:number,height:number,sourceBox:Box,
    fitBudget:ImageMatteFitBudget,supportAt?:((x:number,y:number)=>boolean),corePurpose?:ImageMatteCorePurpose):ImageMatteRepair|undefined {
    if(!fitBudget||!Number.isSafeInteger(fitBudget.remaining)||fitBudget.remaining<0)return;
    const observation=observeCandidate(pixels,width,height,sourceBox);
    return observation?finish(observation.colors,observation.roi,observation.box,observation.result,supportAt,fitBudget,false,corePurpose):undefined;
}

/** 固定H8/64Ki ROI的只读候选，不查询模型且没有应用权限；页级调用方必须累计ROI及共同端点预算。 */
export function planImageMatteCandidate(pixels:Uint8ClampedArray,width:number,height:number,sourceBox:Box,
    fitBudget:ImageMatteFitBudget,corePurpose?:ImageMatteCorePurpose):ImageMatteRepair|undefined {
    return planCandidate(pixels,width,height,sourceBox,fitBudget,undefined,corePurpose);
}

/** 保留旧的真实支持准入；无支持不会降级为候选，也不能用候选反造模型支持。 */
export function planImageMatteRepair(pixels:Uint8ClampedArray,width:number,height:number,sourceBox:Box,
    supportAt:(x:number,y:number)=>boolean,fitBudget:ImageMatteFitBudget):ImageMatteRepair|undefined {
    if(typeof supportAt!=='function')return;
    return planCandidate(pixels,width,height,sourceBox,fitBudget,supportAt);
}
