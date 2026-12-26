/**
 * @file src/features/image-translation/rendering/sourceAppearance.ts
 * 文件职责：从尚未修补的同帧原像素确认可复用的文字颜色，并验证普通译文字框的少量垂直扩展。
 * 主要内容：复用闭环静区和共同墨色端点观察，只接受不透明、整段背景一致的源区域；注音不决定正文字色，混色正文不猜测。源色对背景满足 4.5:1 或饱和彩色 UI 控件上高亮浅字满足 2.6:1 时提供字色，其余保留高对比默认；绘字外扩触及紧凑按钮边沿时回退至同源紧凑控件观察；全部像素比较使用标量读取并预付有界预算，避免顺序决定大页只有前半部换色。扩展仅扫描新增像素、保持原横向边界、避开所有其他文字，并要求完整新增范围仍是同一不透明底色。
 * 模块边界：只读像素和几何，不授权清字、不扩大擦除mask、不改变OCR或翻译，也不读取DOM；调色板不替代原透明保护和原文保护。对比度是局部采用门槛，不代表整页符合可访问性规范。
 * 渐变观察：原静区观察不足时，可在整段完整边界及物理字框内验证共同墨色；渐变只提供字色与细对比描边，不提供纯色背景或扩框权限，注音和已确认的混色/行间图案不进入此后备路径。
 * 字号旁证：保留每个已验证物理行的独立墨迹边界，复用本次调色板观察，不追加Canvas读回；它与颜色一起仅描述原图，不修改原OCR行高、清字掩码或绘字边界。
 * JPEG 近纯色保色：当精确静区与双线性渐变观察均因 JPEG 压缩抖动未命中时，对不透明单段外周核验近纯色内点占比并采样核心墨迹色，保留合法深浅/彩色前景字色（如深色模式白字、浅灰账号句柄与蓝色链接），不授予背景或扩框权限。
 */
import type {ImageTextRegion} from '../paragraphs';
import {imageMatteObservationBox,observeImageMattePalette} from '../inpainting/imageMatteRepair';
import {isAcceptableImageSourceInk} from './rendering';
import {mergeColorBuckets,observeImageSourceInk,type ImageSourceInk} from './sourceInk';

type Box=ImageTextRegion['bbox'];
export type ImageSourceAppearance=ImageSourceInk;
const sameBox=(a:Box,b:Box)=>a.x0===b.x0&&a.y0===b.y0&&a.x1===b.x1&&a.y1===b.y1;
const intersects=(a:Box,b:Box)=>a.x0<b.x1&&a.x1>b.x0&&a.y0<b.y1&&a.y1>b.y0;
const valid=(b:Box|undefined|null,w:number,h:number):b is Box=>!!b&&[b.x0,b.y0,b.x1,b.y1].every(Number.isFinite)&&b.x0>=0&&b.y0>=0&&b.x1<=w&&b.y1<=h&&b.x1>b.x0&&b.y1>b.y0;
const equalColor=(a:readonly number[],b:readonly number[])=>a[0]===b[0]&&a[1]===b[1]&&a[2]===b[2]&&a[3]===b[3];

/** 整段的非文字间隙也必须是已观测底色，不能跨图案把原色应用到另一种背景。 */
function flatBetweenSources(pixels:Uint8ClampedArray,width:number,box:Box,sources:Box[],background:readonly number[]):boolean {
    const left=Math.floor(box.x0),right=Math.ceil(box.x1);
    const b0=background[0],b1=background[1],b2=background[2],b3=background[3];
    const sorted=sources.map(b=>({x0:Math.floor(b.x0),y0:Math.floor(b.y0),x1:Math.ceil(b.x1),y1:Math.ceil(b.y1)})).sort((a,b)=>a.x0-b.x0);
    for(let y=Math.floor(box.y0);y<Math.ceil(box.y1);y++){
        const rowOffset=y*width*4;
        let x=left,index=0;
        while(x<right){
            while(index<sorted.length&&(y<sorted[index].y0||y>=sorted[index].y1||sorted[index].x1<=x))index++;
            if(index<sorted.length&&sorted[index].x0<=x){x=Math.min(right,sorted[index].x1);continue;}
            const offset=rowOffset+x*4;
            if(pixels[offset]!==b0||pixels[offset+1]!==b1||pixels[offset+2]!==b2||pixels[offset+3]!==b3)return false;
            x++;
        }
    }
    return true;
}

/** 紧凑圆角胶囊/按钮外环触及控件边框时，改从框内像素与中段侧翼确认低方差底色并裁去越界外底行。 */
function observeCompactNearFlatBg(pixels:Uint8ClampedArray,width:number,height:number,b:Box):{bg:[number,number,number];y0:number;y1:number}|undefined {
    const sx0=Math.floor(b.x0),sy0=Math.floor(b.y0),sx1=Math.ceil(b.x1),sy1=Math.ceil(b.y1);
    const spanW=sx1-sx0,spanH=sy1-sy0;
    if(sx0<1||sy0<2||sx1>=width||sy1>height-2||spanW<6||spanH<6)return;
    const buckets=new Map<number,[number,number,number,number]>();
    let total=0,lastKey=-1,lastEntry:[number,number,number,number]|undefined;
    const vote=(x:number,y:number,w:number):boolean=>{
        const o=(y*width+x)*4;
        if(pixels[o+3]!==255)return false;
        const r=pixels[o],g=pixels[o+1],b2=pixels[o+2];
        const key=((r&0xf0)<<4)|(g&0xf0)|(b2>>>4);
        let entry=key===lastKey?lastEntry:buckets.get(key);
        if(!entry){entry=[0,0,0,0];buckets.set(key,entry);}
        lastKey=key;lastEntry=entry;
        entry[0]+=r*w;entry[1]+=g*w;entry[2]+=b2*w;entry[3]+=w;total+=w;
        return true;
    };
    const padY=spanH>>2;
    for(let y=sy0;y<sy1;y++){
        const fw=y>=sy0+padY&&y<sy1-padY?2:0;
        if(fw&&(!vote(sx0-1,y,fw)||!vote(sx1,y,fw)))return;
        for(let x=sx0;x<sx1;x++)if(!vote(x,y,1))return;
    }
    const [cR,cG,cB]=mergeColorBuckets(buckets);
    let inliers=0,sR=0,sG=0,sB=0,qR=0,qG=0,qB=0;
    for(let y=sy0;y<sy1;y++)for(let x=sx0;x<sx1;x++){
        const o=(y*width+x)*4;
        if(Math.max(Math.abs(pixels[o]-cR),Math.abs(pixels[o+1]-cG),Math.abs(pixels[o+2]-cB))<=14){
            const r=pixels[o],g=pixels[o+1],b2=pixels[o+2];
            sR+=r;sG+=g;sB+=b2;qR+=r*r;qG+=g*g;qB+=b2*b2;inliers++;
        }
    }
    if(inliers<spanW*spanH*.4)return;
    const mR=sR/inliers,mG=sG/inliers,mB=sB/inliers;
    if(Math.max(qR/inliers-mR*mR,qG/inliers-mG*mG,qB/inliers-mB*mB)>25)return;
    const bg:[number,number,number]=[Math.round(mR),Math.round(mG),Math.round(mB)];
    let flankHits=0,flankTotal=0;
    for(let y=sy0+padY;y<sy1-padY;y++){
        for(const x of [sx0-1,sx1]){
            const o=(y*width+x)*4;flankTotal++;
            if(Math.max(Math.abs(pixels[o]-bg[0]),Math.abs(pixels[o+1]-bg[1]),Math.abs(pixels[o+2]-bg[2]))<=14)flankHits++;
        }
    }
    if(flankHits<flankTotal*.7)return;
    const hasBorderRow=(y:number):boolean=>{
        if(y<0||y>=height)return false;
        let jumps=0;
        for(let x=sx0;x<sx1;x++){
            const o=(y*width+x)*4;
            if(Math.abs(pixels[o]-bg[0])+Math.abs(pixels[o+1]-bg[1])+Math.abs(pixels[o+2]-bg[2])>=45)jumps++;
        }
        return jumps>=spanW*.6;
    };
    let hasBorder=false;
    for(let dy=1;dy<=4;dy++){
        if(hasBorderRow(sy0-dy)||hasBorderRow(sy1-1+dy)){hasBorder=true;break;}
    }
    if(!hasBorder)return;
    const isExtRow=(y:number)=>{
        const lo=(y*width+sx0-1)*4,ro=(y*width+sx1)*4;
        if(Math.abs(pixels[lo]-bg[0])+Math.abs(pixels[lo+1]-bg[1])+Math.abs(pixels[lo+2]-bg[2])<24
            &&Math.abs(pixels[ro]-bg[0])+Math.abs(pixels[ro+1]-bg[1])+Math.abs(pixels[ro+2]-bg[2])<24)return false;
        let diff=0;
        for(let x=sx0;x<sx1;x++){
            const o=(y*width+x)*4;
            if(Math.abs(pixels[o]-bg[0])+Math.abs(pixels[o+1]-bg[1])+Math.abs(pixels[o+2]-bg[2])>=24)diff++;
        }
        return diff>=spanW*.8;
    };
    let y0=sy0,y1=sy1;
    while(y0-sy0<3&&y1-y0>4&&isExtRow(y0))y0++;
    while(sy1-y1<3&&y1-y0>4&&isExtRow(y1-1))y1--;
    return {bg,y0,y1};
}

/** 网格线/局部装饰穿过外环导致 ringOk 失效时，核验框内低方差主底色并在外环获得至少 40% 同底支持后确认背景。 */
function observeGridInteriorNearFlatBg(
    pixels:Uint8ClampedArray,
    width:number,
    height:number,
    sources:readonly Box[],
    ringTotal:number,
):[number,number,number]|undefined {
    const buckets=new Map<number,[number,number,number,number]>();
    let area=0,lastKey=-1,lastEntry:[number,number,number,number]|undefined;
    for(const b of sources){
        const x0=Math.floor(b.x0),y0=Math.floor(b.y0),x1=Math.ceil(b.x1),y1=Math.ceil(b.y1);
        for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
            const o=(y*width+x)*4;
            if(pixels[o+3]!==255)return;
            const r=pixels[o],g=pixels[o+1],b2=pixels[o+2];
            const key=((r&0xf0)<<4)|(g&0xf0)|(b2>>>4);
            let entry=key===lastKey?lastEntry:buckets.get(key);
            if(!entry){entry=[0,0,0,0];buckets.set(key,entry);}
            lastKey=key;lastEntry=entry;
            entry[0]+=r;entry[1]+=g;entry[2]+=b2;entry[3]+=1;area++;
        }
    }
    const [cR,cG,cB]=mergeColorBuckets(buckets);
    let inliers=0,sR=0,sG=0,sB=0,qR=0,qG=0,qB=0;
    for(const b of sources){
        const x0=Math.floor(b.x0),y0=Math.floor(b.y0),x1=Math.ceil(b.x1),y1=Math.ceil(b.y1);
        for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
            const o=(y*width+x)*4;
            if(Math.max(Math.abs(pixels[o]-cR),Math.abs(pixels[o+1]-cG),Math.abs(pixels[o+2]-cB))<=14){
                const r=pixels[o],g=pixels[o+1],b2=pixels[o+2];
                sR+=r;sG+=g;sB+=b2;qR+=r*r;qG+=g*g;qB+=b2*b2;inliers++;
            }
        }
    }
    if(inliers<area*.5)return;
    const mR=sR/inliers,mG=sG/inliers,mB=sB/inliers;
    if(Math.max(qR/inliers-mR*mR,qG/inliers-mG*mG,qB/inliers-mB*mB)>25)return;
    const bg:[number,number,number]=[Math.round(mR),Math.round(mG),Math.round(mB)];
    let ringSupport=0;
    const check=(x:number,y:number)=>{
        const o=(y*width+x)*4;
        if(Math.max(Math.abs(pixels[o]-bg[0]),Math.abs(pixels[o+1]-bg[1]),Math.abs(pixels[o+2]-bg[2]))<=14)ringSupport++;
    };
    for(const b of sources){
        const x0=Math.max(0,Math.floor(b.x0)-2),y0=Math.max(0,Math.floor(b.y0)-2);
        const x1=Math.min(width-1,Math.ceil(b.x1)+1),y1=Math.min(height-1,Math.ceil(b.y1)+1);
        for(let x=x0;x<=x1;x++){check(x,y0);check(x,y1);}
        for(let y=y0+1;y<y1;y++){check(x0,y);check(x1,y);}
    }
    return ringSupport>=ringTotal*.4?bg:undefined;
}

/** 为存在轻微 JPEG 压缩噪点的不透明平色背景（含紧凑圆角胶囊回退）采样合法源字色；可选同时输出近似背景色与逐行墨迹框。 */
function observeNearFlatSourceForeground(
    pixels:Uint8ClampedArray,
    width:number,
    height:number,
    sources:readonly Box[],
    includeMetrics = false,
):ImageSourceAppearance|undefined {
    if(sources.length>64)return;
    const buckets=new Map<number,[number,number,number,number]>();
    let ringTotal=0,lastKey=-1,lastEntry:[number,number,number,number]|undefined;
    const sampleRing=(x:number,y:number):boolean=>{
        const o=(y*width+x)*4;
        if(pixels[o+3]!==255)return false;
        const r=pixels[o],g=pixels[o+1],b=pixels[o+2];
        const key=((r&0xf0)<<4)|(g&0xf0)|(b>>>4);
        let entry=key===lastKey?lastEntry:buckets.get(key);
        if(!entry){entry=[0,0,0,0];buckets.set(key,entry);}
        lastKey=key;lastEntry=entry;
        entry[0]+=r;entry[1]+=g;entry[2]+=b;entry[3]+=1;ringTotal++;
        return true;
    };
    for(const b of sources){
        const x0=Math.max(0,Math.floor(b.x0)-2),y0=Math.max(0,Math.floor(b.y0)-2);
        const x1=Math.min(width-1,Math.ceil(b.x1)+1),y1=Math.min(height-1,Math.ceil(b.y1)+1);
        for(let x=x0;x<=x1;x++)if(!sampleRing(x,y0)||!sampleRing(x,y1))return;
        for(let y=y0+1;y<y1;y++)if(!sampleRing(x0,y)||!sampleRing(x1,y))return;
    }
    if(ringTotal<8)return;
    const [mR,mG,mB,bestCount]=mergeColorBuckets(buckets);
    let bg:[number,number,number]=[mR,mG,mB];
    let scanBoxes:readonly Box[]=sources;
    let ringOk=bestCount>=ringTotal*.8;
    let ringAlt:[number,number,number]|undefined;
    if(ringOk){
        let ringNoise=0,ringInliers=0;
        const altBuckets=new Map<number,[number,number,number,number]>();
        for(const b of sources){
            const x0=Math.max(0,Math.floor(b.x0)-2),y0=Math.max(0,Math.floor(b.y0)-2);
            const x1=Math.min(width-1,Math.ceil(b.x1)+1),y1=Math.min(height-1,Math.ceil(b.y1)+1);
            const checkRing=(x:number,y:number)=>{
                const o=(y*width+x)*4;
                const r=pixels[o],g=pixels[o+1],b2=pixels[o+2];
                const d=Math.max(Math.abs(r-bg[0]),Math.abs(g-bg[1]),Math.abs(b2-bg[2]));
                if(d<=14){ringInliers++;if(d>0)ringNoise++;}
                else{
                    const key=((r&0xf0)<<4)|(g&0xf0)|(b2>>>4);
                    let entry=altBuckets.get(key);
                    if(!entry){entry=[0,0,0,0];altBuckets.set(key,entry);}
                    entry[0]+=r;entry[1]+=g;entry[2]+=b2;entry[3]+=1;
                }
            };
            for(let x=x0;x<=x1;x++){checkRing(x,y0);checkRing(x,y1);}
            for(let y=y0+1;y<y1;y++){checkRing(x0,y);checkRing(x1,y);}
        }
        if((!includeMetrics&&ringNoise===0)||ringInliers<ringTotal*.8)ringOk=false;
        else if(altBuckets.size){
            const [ar,ag,ab,ac]=mergeColorBuckets(altBuckets);
            if(ac>=4)ringAlt=[ar,ag,ab];
        }
    }
    if(!ringOk){
        const compact=sources.length===1?observeCompactNearFlatBg(pixels,width,height,sources[0]):undefined;
        if(compact){
            bg=compact.bg;
            scanBoxes=[{x0:sources[0].x0,y0:compact.y0,x1:sources[0].x1,y1:compact.y1}];
        }else{
            const gridBg=includeMetrics?observeGridInteriorNearFlatBg(pixels,width,height,sources,ringTotal):undefined;
            if(!gridBg)return;
            bg=gridBg;
        }
    }
    let maxL1=0,maxDemodL1=0,inkCount=0;
    for(const b of scanBoxes){
        const x0=Math.floor(b.x0),y0=Math.floor(b.y0),x1=Math.ceil(b.x1),y1=Math.ceil(b.y1);
        for(let y=y0;y<y1;y++){
            const rowOffset=y*width;
            for(let x=x0;x<x1;x++){
                const o=(rowOffset+x)*4;
                if(pixels[o+3]!==255)return;
                const r=pixels[o],g=pixels[o+1],b2=pixels[o+2];
                const dr=Math.abs(r-bg[0]),dg=Math.abs(g-bg[1]),db=Math.abs(b2-bg[2]);
                if(Math.max(dr,dg,db)>=36){inkCount++;const l1=dr+dg+db;if(l1>maxL1)maxL1=l1;}
                const ol=(rowOffset+(x>0?x-1:0))*4,or=(rowOffset+(x+1<width?x+1:width-1))*4;
                const dl1=Math.abs(((pixels[ol]+r*2+pixels[or])>>2)-bg[0])
                    +Math.abs(((pixels[ol+1]+g*2+pixels[or+1])>>2)-bg[1])
                    +Math.abs(((pixels[ol+2]+b2*2+pixels[or+2])>>2)-bg[2]);
                if(dl1>maxDemodL1)maxDemodL1=dl1;
            }
        }
    }
    if(inkCount<8||maxL1<72)return;
    // 用 L1 距离提取真实笔画核心（抑制 ClearType 单子像素彩边污染），再用三抽头水平解调 [1,2,1]/4 核验单色方向一致性。
    const coreThreshold=Math.max(72,Math.round(maxL1*.78));
    let sr=0,sg=0,sb=0,coreCount=0;
    for(const b of scanBoxes){
        const x0=Math.floor(b.x0),y0=Math.floor(b.y0),x1=Math.ceil(b.x1),y1=Math.ceil(b.y1);
        for(let y=y0;y<y1;y++){
            const rowOffset=y*width;
            for(let x=x0;x<x1;x++){
                const o=(rowOffset+x)*4;
                const l1=Math.abs(pixels[o]-bg[0])+Math.abs(pixels[o+1]-bg[1])+Math.abs(pixels[o+2]-bg[2]);
                if(l1>=coreThreshold){sr+=pixels[o];sg+=pixels[o+1];sb+=pixels[o+2];coreCount++;}
            }
        }
    }
    const ink:[number,number,number]=[Math.round(sr/coreCount),Math.round(sg/coreCount),Math.round(sb/coreCount)];
    // 外环已出现的背景纹理/网格线色（且远离核心墨色）不计为多色文字冲突，避免横穿字框的 1px 灰网格线误杀彩色标注。
    const ignoreAlt=ringAlt&&Math.max(Math.abs(ringAlt[0]-ink[0]),Math.abs(ringAlt[1]-ink[1]),Math.abs(ringAlt[2]-ink[2]))>36?ringAlt:undefined;
    const vr=ink[0]-bg[0],vg=ink[1]-bg[1],vb=ink[2]-bg[2];
    const vLenSq=vr*vr+vg*vg+vb*vb;
    const checkThreshold=Math.max(72,Math.round(maxDemodL1*.55));
    let checked=0,aligned=0;
    const inkBoxes:Box[]=[];
    for(const b of scanBoxes){
        const x0=Math.floor(b.x0),y0=Math.floor(b.y0),x1=Math.ceil(b.x1),y1=Math.ceil(b.y1);
        let ix0=x1,iy0=y1,ix1=x0,iy1=y0;
        for(let y=y0;y<y1;y++){
            const rowOffset=y*width;
            for(let x=x0;x<x1;x++){
                const o=(rowOffset+x)*4;
                const ol=(rowOffset+(x>0?x-1:0))*4,or=(rowOffset+(x+1<width?x+1:width-1))*4;
                const mr=(pixels[ol]+pixels[o]*2+pixels[or])>>2;
                const mg=(pixels[ol+1]+pixels[o+1]*2+pixels[or+1])>>2;
                const mb=(pixels[ol+2]+pixels[o+2]*2+pixels[or+2])>>2;
                if(ignoreAlt&&Math.max(Math.abs(mr-ignoreAlt[0]),Math.abs(mg-ignoreAlt[1]),Math.abs(mb-ignoreAlt[2]))<=24)continue;
                const dr=mr-bg[0],dg=mg-bg[1],db=mb-bg[2];
                const dl1=Math.abs(dr)+Math.abs(dg)+Math.abs(db);
                if(dl1>=checkThreshold){
                    checked++;
                    const dot=dr*vr+dg*vg+db*vb;
                    if(dot>0&&dot*dot>=(dr*dr+dg*dg+db*db)*vLenSq*.8836){
                        aligned++;
                        if(includeMetrics){if(x<ix0)ix0=x;if(y<iy0)iy0=y;if(x+1>ix1)ix1=x+1;if(y+1>iy1)iy1=y+1;}
                    }
                }
            }
        }
        if(includeMetrics&&ix1>ix0&&iy1>iy0)inkBoxes.push({x0:ix0,y0:iy0,x1:ix1,y1:iy1});
    }
    if(checked<8||aligned<checked*.88||!isAcceptableImageSourceInk(ink,bg))return;
    return includeMetrics&&inkBoxes.length===scanBoxes.length
        ? {foreground:`rgb(${ink[0]},${ink[1]},${ink[2]})`,background:[bg[0],bg[1],bg[2],255] as const,inkBoxes}
        : {foreground:`rgb(${ink[0]},${ink[1]},${ink[2]})`};
}

/** 同页预算先整体检查；分析失败仅撤回样式，不删除识别文本或中断原翻译流程。 */
export function observeImageSourceAppearances(
    pixels:Uint8ClampedArray,
    width:number,
    height:number,
    regions:readonly ImageTextRegion[],
    drawBounds:(region:ImageTextRegion)=>Box=region=>region.bbox,
    options?:{readonly includeNearFlatMetrics?:boolean},
):Map<ImageTextRegion,ImageSourceAppearance> {
    const result=new Map<ImageTextRegion,ImageSourceAppearance>();
    if(![width,height].every(n=>Number.isSafeInteger(n)&&n>0&&n<=8192)||width*height>16_777_216||pixels.length<width*height*4||regions.length>4096)return result;
    const jobs:Array<{region:ImageTextRegion;bounds:Box;sources:Box[];main:Box[]}> = [];let cost=0,checks=0;
    for(const region of regions){
        if(!region)continue;
        const sources=region.sourceBoxes??[region.bbox],ruby=region.ruby??[];
        if(region.guardOnly||!Array.isArray(sources)||!sources.length||sources.length>128||!Array.isArray(ruby)||ruby.length>128||!valid(region.bbox,width,height)
            ||!Array.from(sources).every(b=>valid(b,width,height))||!Array.from(ruby).every(r=>r&&valid(r.bbox,width,height)))continue;
        const bounds=drawBounds(region);if(!valid(bounds,width,height))continue;
        const main=sources.filter(b=>!ruby.some(annotation=>sameBox(b,annotation.bbox)));
        if(!main.length)continue;
        const rois=main.map(b=>imageMatteObservationBox(width,height,b));if(rois.some(r=>!r))continue;
        const area=(Math.ceil(bounds.x1)-Math.floor(bounds.x0))*(Math.ceil(bounds.y1)-Math.floor(bounds.y0));
        if(area>262_144)continue;
        cost+=area+rois.reduce((sum,r)=>sum+r!.width*r!.height,0);
        checks+=(Math.ceil(bounds.y1)-Math.floor(bounds.y0))*(sources.length+main.length)+sources.length*ruby.length;
        const fallback=ruby.length?undefined:imageMatteObservationBox(width,height,bounds);
        if(fallback){cost+=fallback.width*fallback.height*2;checks+=fallback.height*sources.length;}
        if(cost>2_097_152||checks>1_048_576)return result;
        jobs.push({region,bounds,sources,main});
    }
    const budget={remaining:2_097_152};
    for(const {region,bounds,sources,main} of jobs){
        const palettes=main.map(b=>observeImageMattePalette(pixels,width,height,b,budget));
        if(palettes.some(p=>!p)){
            if(!region.ruby?.length){
                const appearance=observeImageSourceInk(pixels,width,height,bounds,sources,region.quarterTurn!==undefined)
                    ??observeNearFlatSourceForeground(pixels,width,height,sources,options?.includeNearFlatMetrics===true);
                if(appearance)result.set(region,appearance);
            }
            continue;
        }
        const first=palettes[0]!;
        if(!palettes.every(p=>equalColor(p!.background,first.background)&&equalColor(p!.ink,first.ink)))continue;
        if(!flatBetweenSources(pixels,width,bounds,[...sources,...palettes.map(p=>p!.supportBox)],first.background)){
            if(!region.ruby?.length&&sources.length===1){
                const appearance=observeImageSourceInk(pixels,width,height,bounds,sources,region.quarterTurn!==undefined);
                if(appearance)result.set(region,appearance);
            }
            continue;
        }
        const foreground=isAcceptableImageSourceInk(first.ink,first.background)?`rgb(${first.ink[0]},${first.ink[1]},${first.ink[2]})`:undefined;
        result.set(region,{background:first.background,...(foreground?{foreground}:{}),inkBoxes:palettes.map(p=>({...p!.supportBox}))});
    }
    return result;
}

/** 新增行高至多向两侧各十二像素；所有新增像素与其他文字范围均先验证，不修改原框。 */
export function expandImageTextBounds(pixels:Uint8ClampedArray,width:number,height:number,original:Box,requiredHeight:number,
    appearance:ImageSourceAppearance,obstacles:Iterable<Box>,budget:{remaining:number}):Box {
    if(![width,height].every(n=>Number.isSafeInteger(n)&&n>0&&n<=8192)||pixels.length<width*height*4||!valid(original,width,height)||!Number.isFinite(requiredHeight)||!Number.isSafeInteger(budget.remaining)||budget.remaining<0)return original;
    const extra=Math.ceil((requiredHeight-(original.y1-original.y0))/2);
    if(extra<=0||extra>12||!appearance.background||appearance.background.length!==4||appearance.background[3]!==255)return original;
    const proposed={...original,y0:original.y0-extra,y1:original.y1+extra};
    if(!valid(proposed,width,height))return original;
    const left=Math.floor(proposed.x0),right=Math.ceil(proposed.x1),top=Math.floor(proposed.y0),bottom=Math.ceil(proposed.y1);
    const cost=(right-left)*(bottom-top-(Math.floor(original.y1)-Math.ceil(original.y0)));
    if(cost>budget.remaining)return original;
    for(const obstacle of obstacles){
        if(--budget.remaining<cost||!valid(obstacle,width,height)||intersects(obstacle,proposed))return original;
    }
    budget.remaining-=cost;
    const b0=appearance.background[0],b1=appearance.background[1],b2=appearance.background[2],b3=appearance.background[3];
    for(let y=top;y<bottom;y++){
        if(y>=Math.ceil(original.y0)&&y<Math.floor(original.y1))continue;
        for(let x=left;x<right;x++){
            const offset=(y*width+x)*4;
            if(pixels[offset]!==b0||pixels[offset+1]!==b1||pixels[offset+2]!==b2||pixels[offset+3]!==b3)return original;
        }
    }
    return proposed;
}

/** 向右扩展单行左对齐译文框至多 240px（且不超过原宽 1.5 倍）；新增范围及右侧 2px 缓冲须与原底色逐字节一致且避开所有邻文。 */
export function expandImageTextBoundsRight(
    pixels:Uint8ClampedArray,
    width:number,
    height:number,
    original:Box,
    requiredWidth:number,
    appearance:ImageSourceAppearance,
    obstacles:Iterable<Box>,
    budget:{remaining:number},
):Box {
    if(![width,height].every(n=>Number.isSafeInteger(n)&&n>0&&n<=8192)||pixels.length<width*height*4
        ||!valid(original,width,height)||!Number.isFinite(requiredWidth)||!Number.isSafeInteger(budget.remaining)||budget.remaining<0)return original;
    const origW=original.x1-original.x0;
    const extra=Math.ceil(requiredWidth-origW);
    if(extra<=0||extra>Math.min(240,Math.ceil(origW*1.5))||!appearance.background||appearance.background.length!==4||appearance.background[3]!==255)return original;
    const proposed={...original,x1:original.x1+extra};
    const checkRight=Math.ceil(proposed.x1)+2;
    if(!valid(proposed,width,height)||checkRight>width)return original;
    const scanLeft=Math.floor(original.x1),top=Math.floor(original.y0),bottom=Math.ceil(original.y1);
    const cost=(checkRight-scanLeft)*(bottom-top);
    if(cost>budget.remaining)return original;
    for(const obstacle of obstacles){
        if(--budget.remaining<cost||!valid(obstacle,width,height)||intersects(obstacle,proposed))return original;
    }
    budget.remaining-=cost;
    const b0=appearance.background[0],b1=appearance.background[1],b2=appearance.background[2],b3=appearance.background[3];
    for(let y=top;y<bottom;y++){
        const rowOffset=y*width*4;
        for(let x=scanLeft;x<checkRight;x++){
            const offset=rowOffset+x*4;
            if(pixels[offset]!==b0||pixels[offset+1]!==b1||pixels[offset+2]!==b2||pixels[offset+3]!==b3)return original;
        }
    }
    return proposed;
}
