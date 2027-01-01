/**
 * @file src/features/image-translation/ocr/mangaRecognitionWhitespace.ts
 * 文件职责：用识别副本的真实空列与原模型 blank-run 共同补足缺失空格，保持原 SDK 的文字、框和置信语义。
 * 主要内容：借用既有四十八像素高的单次 RGBA 读回；恒色外周沿用原投影，边缘受抗锯齿字形影响时只在彩色边缘占比受限的中性底图上筛深色彩色字形空列；
 * 通过原读回索引、稳定宽度批次及 Tensor/Box 对象关联，只为有物理词间空隙的行额外扫描有界 CTC 输出；
 * 末端句点仅在同帧右下裁切像素出现小型基线点、且贴近原末字坐标时补回，无词间空隙时不扫描 CTC；
 * 原有空格逐字保留，缺少字典、形状或身份依据均返回原文；页内累计约束像素、crop、support run 和完整时间步，
 * argmax 仅观察原控制器与 SDK 有效前缀的并域，共同 padding 不再检查有限值；恢复域、数组长度、比例坐标及预算不变；
 * 推理前不保留 RGBA，收尾清除元数据，不接管 Tensor 或创建任何 Canvas/模型/重试。
 * 抗锯齿续证：恒色外周的原投影不足两处间隙时，另有262144像素观察面积、512组件与512时间步的页级余额，不占原路径额度；以同一实测墨色的双层字形和共同间隙复核。只有原SDK同字序、CTC数量及间隙字形序号均一致才补空格，不降低blank-run和空格峰门槛。
 * 灰度续证：非恒色外周且原彩色投影没有墨迹时，允许上下紧裁的中性字形使用同等独立页级余额；不消耗恒色续证额度，不增加模型或画布读回，仍只补原字符之间的空格。
 * 浅色有色底续证：原灰度旁证失败后，左右完整同色边缘与内部共同墨色可支持同样的三层字形核对；独立像素、组件和时间步余额不占原灰度路径额度，原SDK字序、唯一blank-run及空格峰门槛不变。
 * 深色底续证：非恒色外周且原路径没有旁证时，独立核对主导暗底、单一高对比墨色、三层同字形及完整背景空列；允许原字触边，不提高彩色边缘阈值。每页另限262144像素、512组件、512时间步，失败不退款；不占原有路径额度，不保留原裁图或改变字符与物理框。
 * 浅中性底彩字：在其他投影未发现词界且外周仍有底色候选时，复用紧裁三层投影。主导浅底与高对比彩墨须解释全裁图颜色，完整空列仍须和原 CTC 对齐。单独计费，保持其他底色的观察额度。
 * 彩底重叠字形：其他颜色投影没有词界时，最多在65536像素的单个裁图核对三层二维字形。强颜色变化、公共完整空列与更高的原模型空格分数同时通过才恢复词界，整页另计扫描、组件和模型时间步。
 * 紧裁彩字的单层投影：墨迹触及上下边缘时，断掉的横笔可能留下假的空列。已有空格与独立空列吻合时，借同一行的模型帧距离排除偏短的新增候选。
 * 浅有色底紧裁衬线：仅当最大的原底色间隙明显比其他空隙宽，并被同帧相邻字符和强空格峰共同确认时恢复单个词间空格；四种紧裁配色路径共享单次 4096 色直方图预筛，CTC 扫描避免每步临时数组分配。
 * 伪空格抑制：针对 `ppu-paddle-ocr` 宽字符（如 `m`/`w`）在比例字体中触发的 `injectGapSpaces` 词内误插空格（如 `Blum enthal`/`remem ber`/`com plex`），在不透明近纯色裁图上记录列墨空隙并结合同帧 CTC 空格概率；仅当模型未输出空格、空格概率极低（<=0.05）且物理像素空隙远小于同行真实词距中位数（<=42%）时才移除该词内伪空格，保留所有真实词界。
 * 模块边界：只给锁定的 per-box、原比例 SDK 路径提供可选文字后处理，不导入 SDK 私有解码器，不修改概率或原像素；
 * CTC 横坐标只是空间候选，不是字形或擦除边界，物理空隙仍不能证明作者的语义空格，真实异常由调用方保留首因。
 */
import {observeMangaRecognitionInkProjection,observeMangaRecognitionNeutralProjection,observeMangaRecognitionTintedProjection,
    observeMangaRecognitionDarkProjection,observeMangaRecognitionLightColorProjection,isMangaRecognitionLightNeutral,
    observeMangaRecognitionConnectedColorProjection,isMangaRecognitionMidColor,
    observeMangaRecognitionClippedTintedGap,isMangaRecognitionLightTint} from './mangaRecognitionInkProjection';
import {MAX_CONNECTED_RECOGNITION_PIXELS} from './mangaRecognitionConnectedBands';
import {V5_EN_INT8_REC_ASSET} from './modelRouter';
import {pruneEnhancedSpuriousSpaces} from './wideLineSplit';

export const MANGA_RECOGNITION_WHITESPACE_LIMITS=Object.freeze({
    pixels:2_000_000,cropPixels:262_144,height:48,crops:128,runs:4096,steps:2000,records:8192,classes:18710,
    inkPixels:262_144,inkRuns:512,inkSteps:512,
    neutralPixels:262_144,neutralRuns:512,neutralSteps:512,
    tintedPixels:262_144,tintedRuns:512,tintedSteps:512,
    darkPixels:262_144,darkRuns:512,darkSteps:512,
    lightColorPixels:262_144,lightColorRuns:512,lightColorSteps:512,
    connectedColorPixels:524_288,connectedColorRuns:512,connectedColorSteps:512,
    clippedTintedPixels:262_144,clippedTintedRuns:512,clippedTintedSteps:512,
    spuriousSpaceSteps:16_384,
});
export interface MangaWhitespaceRun {
    boxes:readonly {width:number;height:number}[];batchSize:number;dictionary:readonly string[];
    supportedPerBox:boolean;sourceRatioOne:boolean;
}
export interface MangaWhitespaceReceipt {
    readIndices:readonly number[];resizedWidths:readonly number[];paddedWidth:number;height:48;
}
interface Gap {start:number;end:number;after?:number}
export interface MangaTerminalPeriodEvidence {start:number;previousInkEnd:number}
interface Projection {width:number;gaps:Gap[];nearFlatGaps?:Gap[];characters?:number;neutral?:true;tinted?:true;dark?:true;lightColor?:true;connectedColor?:true;clippedTintedGap?:true;clippedInk?:true;terminalPeriod?:MangaTerminalPeriodEvidence}
interface Trace {indices:Uint32Array;spaces:Float32Array;valid:number;paddedWidth:number;seqLen?:number}

function gapAt(gaps:readonly Gap[],x:number):Gap|undefined {
    let low=0,high=gaps.length;
    while(low<high){
        const mid=(low+high)>>1;
        if(gaps[mid].start<x)low=mid+1;
        else high=mid;
    }
    const gap=gaps[low-1];
    return gap&&x<gap.end?gap:undefined;
}

/** @internal Pure, bounded edge-pixel classifier used by the OCR observer and its ambiguity regression. */
export function findClippedTerminalPeriodEvidence(edgeInk:Uint8Array,edgeWidth:number,width:number,counts:Uint8Array):MangaTerminalPeriodEvidence|undefined {
    if(edgeWidth<16||edgeInk.length!==edgeWidth*48||counts.length!==width)return;
    const seen=new Uint8Array(edgeInk.length),queue=new Uint16Array(edgeInk.length);let candidate:MangaTerminalPeriodEvidence|undefined;
    for(let start=0;start<edgeInk.length;start++){
        if(!edgeInk[start]||seen[start])continue;
        let head=0,tail=1,minX=edgeWidth,minY=48,maxX=-1,maxY=-1;queue[0]=start;seen[start]=1;
        while(head<tail){
            const index=queue[head++],x=index%edgeWidth,y=Math.floor(index/edgeWidth);
            minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y);
            for(let yy=Math.max(0,y-1);yy<=Math.min(47,y+1);yy++)for(let xx=Math.max(0,x-1);xx<=Math.min(edgeWidth-1,x+1);xx++){
                const next=yy*edgeWidth+xx;if(edgeInk[next]&&!seen[next]){seen[next]=1;queue[tail++]=next;}
            }
        }
        const boxWidth=maxX-minX+1,boxHeight=maxY-minY+1,area=tail;
        if(maxX!==edgeWidth-1||minX===0||minY<36||maxY!==47||boxWidth<4||boxWidth>16||boxHeight<4||boxHeight>12
            ||area<18||area>144||area/(boxWidth*boxHeight)<.55)continue;
        const x=width-edgeWidth+minX;let previousInkEnd=x-1;
        while(previousInkEnd>=0&&counts[previousInkEnd]===0)previousInkEnd--;
        const gap=x-previousInkEnd-1;
        if(previousInkEnd<0||gap<1||gap>16||candidate)return;
        candidate={start:x,previousInkEnd};
    }
    return candidate;
}
interface Scope {
    boxes:readonly object[];indices:Map<object,number>;dictionary:readonly string[];batchSize:number;
    lastRead:number;lastWidth:number;lastIndex:number;bound:number;seen:Uint8Array;
    projections:Map<number,Projection>;traces:Map<number,Trace>;
    pending?:{input:object;indices:number[];widths:number[];width:number};
}

function isSupportedWhitespaceClasses(count:number):boolean {
    return count===MANGA_RECOGNITION_WHITESPACE_LIMITS.classes||count===V5_EN_INT8_REC_ASSET.numClasses;
}

interface TightPaletteFlags {colors:Map<number,number>;dark:boolean;lightColor:boolean;connectedColor:boolean;tintedGap:boolean}

/** 单次构建最多 4096 色直方图，跨四种紧裁配色路径复用主导底色判断，避免重复扫图。 */
function inspectTightPaletteFlags(data:Uint8ClampedArray,width:number):TightPaletteFlags|undefined {
    const colors=new Map<number,number>();
    for(let p=0;p<data.length;p+=4){
        if(data[p+3]!==255)return;
        const key=data[p]|data[p+1]<<8|data[p+2]<<16;
        colors.set(key,(colors.get(key)??0)+1);
        if(colors.size>4096)return;
    }
    const minCount=width*48*.2;
    let darkCount=0,darkAmbiguous=false,lightCount=0,lightAmbiguous=false,overallKey=0,overallCount=0,overallAmbiguous=false;
    for(const [key,count]of colors){
        const r=key&255,g=key>>>8&255,b=key>>>16&255;
        const maximum=Math.max(r,g,b),minimum=Math.min(r,g,b);
        if(maximum<=64){
            if(count>darkCount){darkCount=count;darkAmbiguous=false;}
            else if(count===darkCount)darkAmbiguous=true;
        }
        if(isMangaRecognitionLightNeutral(maximum,minimum)){
            if(count>lightCount){lightCount=count;lightAmbiguous=false;}
            else if(count===lightCount)lightAmbiguous=true;
        }
        if(count>overallCount){overallKey=key;overallCount=count;overallAmbiguous=false;}
        else if(count===overallCount)overallAmbiguous=true;
    }
    const hasOverall=!overallAmbiguous&&overallCount>=minCount;
    const or=overallKey&255,og=overallKey>>>8&255,ob=overallKey>>>16&255;
    const oMax=Math.max(or,og,ob),oMin=Math.min(or,og,ob);
    return {
        colors,
        dark:!darkAmbiguous&&darkCount>=minCount,
        lightColor:!lightAmbiguous&&lightCount>=minCount,
        connectedColor:hasOverall&&isMangaRecognitionMidColor(oMax,oMin),
        tintedGap:hasOverall&&isMangaRecognitionLightTint(oMax,oMin),
    };
}

/** 在不透明近纯色（含 JPEG 压缩）多词 48px 裁图上提取全部零墨列空隙，供词内伪空格抑制核验真实像素字距。 */
function observeNearFlatColumnGaps(data:Uint8ClampedArray,width:number):Gap[]|undefined {
    if(width<120)return;
    const buckets=new Map<number,[number,number,number,number]>();
    let borderCount=0;
    const addBorder=(x:number,y:number)=>{
        const o=(y*width+x)*4;
        const r=data[o],g=data[o+1],b=data[o+2];
        const key=((r&0xf0)<<4)|(g&0xf0)|(b>>>4);
        let entry=buckets.get(key);
        if(!entry){entry=[0,0,0,0];buckets.set(key,entry);}
        entry[0]+=r;entry[1]+=g;entry[2]+=b;entry[3]+=1;
        borderCount++;
    };
    for(let x=0;x<width;x++){addBorder(x,0);addBorder(x,47);}
    let best!:[number,number,number,number];
    for(const entry of buckets.values())if(!best||entry[3]>best[3])best=entry;
    if(best[3]<borderCount*.75)return;
    const bgR=Math.round(best[0]/best[3]),bgG=Math.round(best[1]/best[3]),bgB=Math.round(best[2]/best[3]);
    const hasInk=new Uint8Array(width);
    for(let y=2;y<46;y++){
        for(let x=0;x<width;x++){
            const o=(y*width+x)*4;
            if(Math.max(Math.abs(data[o]-bgR),Math.abs(data[o+1]-bgG),Math.abs(data[o+2]-bgB))>=64)hasInk[x]=1;
        }
    }
    const gaps:Gap[]=[];
    let wideCount=0,narrowCount=0;
    let x=0;
    while(x<width&&!hasInk[x])x++;
    while(x<width){
        while(x<width&&hasInk[x])x++;
        const start=x;
        while(x<width&&!hasInk[x])x++;
        if(x<width&&x>start){
            const span=x-start;
            gaps.push({start,end:x});
            if(span>=6)wideCount++;
            else if(span<=3)narrowCount++;
        }
    }
    // 只有同时具备多处真实词距与词内字距的多词长行才读 CTC，避免短词与等距字跟踪触发额外扫描。
    return wideCount>=2&&narrowCount>=2?gaps:undefined;
}

/** 结合同帧 CTC 空格概率与 48px 裁图列墨空隙，移除 `injectGapSpaces` 在宽字母后误插的词内空格。 */
function pruneSpuriousInjectedSpaces(
    text:string,
    chars:readonly {character:string;t:number;index:number}[],
    trace:Trace,
    nearFlatGaps:readonly Gap[],
    addedUnits:ReadonlySet<number>,
    spaceClass:number,
):string {
    const frameWidth=trace.paddedWidth/(trace.seqLen??trace.indices.length);
    const widestGapBetween=(x0:number,x1:number):number=>{
        let best=0;
        for(let i=0;i<nearFlatGaps.length;i++){
            const g=nearFlatGaps[i];
            if(g.end<=x0)continue;
            if(g.start>=x1)break;
            const w=g.end-g.start;
            if(w>best)best=w;
        }
        return best;
    };
    const existingSpaces=new Set<number>();
    let units=0;
    for(const ch of text){
        if(ch===' ')existingSpaces.add(units);
        else units+=ch.length;
    }
    const realGaps:number[]=[];
    const suspects:Array<{units:number;gap:number}>=[];
    units=0;
    for(let i=0;i+1<chars.length;i++){
        const left=chars[i],right=chars[i+1];
        units+=left.character.length;
        if(!existingSpaces.has(units)||addedUnits.has(units))continue;
        const leftX=(left.t+.5)*frameWidth,rightX=(right.t+.5)*frameWidth;
        const physGap=widestGapBetween(leftX,rightX);
        let emittedSpace=false,maxSpaceProb=0;
        for(let t=left.t;t<=right.t;t++){
            if(trace.indices[t]===spaceClass)emittedSpace=true;
            if(trace.spaces[t]>maxSpaceProb)maxSpaceProb=trace.spaces[t];
        }
        if(emittedSpace||maxSpaceProb>.05){
            if(physGap>0)realGaps.push(physGap);
        }else if((/^[A-Za-z]$/u.test(left.character)&&/^[a-z]$/u.test(right.character))
            ||(/^[A-Z]$/u.test(left.character)&&/^[A-Z0-9]$/u.test(right.character))){
            suspects.push({units,gap:physGap});
        }else if(physGap>0){
            realGaps.push(physGap);
        }
    }
    if(!suspects.length||realGaps.length<2)return pruneEnhancedSpuriousSpaces(text);
    realGaps.sort((a,b)=>a-b);
    const medianWordGap=realGaps[realGaps.length>>1];
    if(medianWordGap<5)return pruneEnhancedSpuriousSpaces(text);
    const maxKerningGap=Math.max(2,Math.floor(medianWordGap*.42));
    const remove=new Set<number>();
    for(const s of suspects)if(s.gap<=maxKerningGap)remove.add(s.units);
    if(!remove.size)return pruneEnhancedSpuriousSpaces(text);
    let out='';units=0;
    for(const ch of text){
        if(ch===' '&&remove.has(units))continue;
        out+=ch;
        if(ch!==' ')units+=ch.length;
    }
    return pruneEnhancedSpuriousSpaces(out);
}

/** 同宽同内容也不能替代原索引；所有可选状态只属于当前串行 run。 */
export function createMangaRecognitionWhitespace(){
    const limits=MANGA_RECOGNITION_WHITESPACE_LIMITS;
    let active=false,signal:AbortSignal|undefined,scope:Scope|undefined;
    let crops=0,pixels=0,runs=0,steps=0;
    let inkPixels=0,inkRuns=0,inkSteps=0;
    let neutralPixels=0,neutralRuns=0,neutralSteps=0;
    let tintedPixels=0,tintedRuns=0,tintedSteps=0;
    let darkPixels=0,darkRuns=0,darkSteps=0;
    let lightColorPixels=0,lightColorRuns=0,lightColorSteps=0;
    let connectedColorPixels=0,connectedColorRuns=0,connectedColorSteps=0;
    let clippedTintedPixels=0,clippedTintedRuns=0,clippedTintedSteps=0;
    let spuriousSpaceSteps=0;
    const current=()=>{if(!active||signal?.aborted){scope=undefined;return;}return scope;};
    const disable=()=>{scope=undefined;};
    function withTerminalPeriod(text:string,position:number|undefined,projection:Projection):string {
        const terminal=projection.terminalPeriod;
        if(!terminal||position===undefined||!Number.isFinite(position)||position<0||position>1||!/[A-Za-z]$/u.test(text))return text;
        const lastCharacterX=position*projection.width;
        if(terminal.previousInkEnd>=lastCharacterX&&terminal.previousInkEnd-lastCharacterX<=48
            &&terminal.start-lastCharacterX<=56)return`${text}.`;
        return text;
    }
    function project(data:Uint8ClampedArray,width:number):Projection|undefined {
        if(crops>=limits.crops||pixels+width*48>limits.pixels||runs>=limits.runs)return;
        crops++;pixels+=width*48;
        const baseR=data[0],baseG=data[1],baseB=data[2];let flatBorder=true,invalidBorder=false,chromaticBorder=0,borderPixels=0,lightBorder=0,midColorBorder=0,tintedBorder=0;
        const inspectBorder=(x:number,y:number)=>{
            const offset=(y*width+x)*4,r=data[offset],g=data[offset+1],b=data[offset+2];
            if(data[offset+3]!==255){flatBorder=false;invalidBorder=true;return;}
            if(r!==baseR||g!==baseG||b!==baseB)flatBorder=false;
            const maximum=Math.max(r,g,b),minimum=Math.min(r,g,b);
            if(maximum-minimum>=24)chromaticBorder++;
            if(isMangaRecognitionLightNeutral(maximum,minimum))lightBorder++;
            if(isMangaRecognitionMidColor(maximum,minimum))midColorBorder++;
            if(isMangaRecognitionLightTint(maximum,minimum))tintedBorder++;
            borderPixels++;
        };
        for(let x=0;x<width;x++){inspectBorder(x,0);inspectBorder(x,47);}
        for(let y=1;y<47;y++){inspectBorder(0,y);inspectBorder(width-1,y);}
        if(invalidBorder)return;
        const tightProjection=():Projection|undefined=>{
            if(flatBorder)return;
            const cost=width*48*2,area=width*48,connectedCost=area*5;
            const canDark=darkPixels+cost<=limits.darkPixels;
            const canLight=lightBorder>=6&&lightColorPixels+cost<=limits.lightColorPixels;
            const canConnected=midColorBorder>=6&&area<=MAX_CONNECTED_RECOGNITION_PIXELS&&connectedColorPixels+connectedCost<=limits.connectedColorPixels;
            const canTinted=tintedBorder>=6&&clippedTintedPixels+cost<=limits.clippedTintedPixels;
            if(!canDark&&!canLight&&!canConnected&&!canTinted)return;
            const palette=inspectTightPaletteFlags(data,width);
            if(!palette)return;
            if(canDark&&palette.dark){
                darkPixels+=cost;
                const budget={remaining:limits.darkRuns-darkRuns};
                const projection=observeMangaRecognitionDarkProjection(data,width,budget,palette.colors);
                darkRuns=limits.darkRuns-budget.remaining;
                if(projection)return{width,...projection,dark:true};
            }
            // 三列完整浅底空隙至少需要在上下边缘各留下三点相同底色。
            if(canLight&&palette.lightColor){
                lightColorPixels+=cost;
                const budget={remaining:limits.lightColorRuns-lightColorRuns};
                const projection=observeMangaRecognitionLightColorProjection(data,width,budget,palette.colors);
                lightColorRuns=limits.lightColorRuns-budget.remaining;
                if(projection)return{width,...projection,lightColor:true};
            }
            // 两次颜色观察与三次连通遍历都预付，失败也不退回页预算。
            if(canConnected&&palette.connectedColor){
                connectedColorPixels+=connectedCost;
                const budget={remaining:limits.connectedColorRuns-connectedColorRuns};
                const projection=observeMangaRecognitionConnectedColorProjection(data,width,budget,palette.colors);
                connectedColorRuns=limits.connectedColorRuns-budget.remaining;
                if(projection)return{width,...projection,connectedColor:true};
            }
            if(!canTinted||!palette.tintedGap)return;
            clippedTintedPixels+=cost;
            const budget={remaining:limits.clippedTintedRuns-clippedTintedRuns};
            const gap=observeMangaRecognitionClippedTintedGap(data,width,budget,palette.colors);
            clippedTintedRuns=limits.clippedTintedRuns-budget.remaining;
            if(gap)return{width,gaps:[gap],clippedTintedGap:true};
        };

        const counts=new Uint8Array(width),edgeWidth=Math.min(24,width),edgeStart=width-edgeWidth,edgeInk=new Uint8Array(edgeWidth*48);
        let clippedInk=false;
        if(flatBorder){
            for(let y=0;y<48;y++)for(let x=0;x<width;x++){
                const offset=(y*width+x)*4;
                if(data[offset+3]!==255)return;
                if(data[offset]!==baseR||data[offset+1]!==baseG||data[offset+2]!==baseB){
                    counts[x]++;if(x>=edgeStart)edgeInk[y*edgeWidth+x-edgeStart]=1;
                }
            }
        }else{
            // BGR text on neutral/tinted balloons can have glyphs touching the crop edge. Keep this
            // fallback narrow: reject colorful borders and count only dark chromatic ink pixels.
            if(chromaticBorder>borderPixels*.6)return tightProjection();
            for(let y=0;y<48;y++)for(let x=0;x<width;x++){
                const offset=(y*width+x)*4,r=data[offset],g=data[offset+1],b=data[offset+2];
                if(data[offset+3]!==255)return;
                const high=Math.max(r,g,b),chroma=high-Math.min(r,g,b);
                if(chroma>=24&&high<=170){
                    counts[x]++;
                    clippedInk ||= y===0||y===47;
                    if(x>=edgeStart)edgeInk[y*edgeWidth+x-edgeStart]=1;
                }
            }
        }
        const terminalPeriod=findClippedTerminalPeriodEvidence(edgeInk,edgeWidth,width,counts);
        const edges:number[]=[];
        for(let x=0;x<width;){
            if(counts[x]===0){x++;continue;}
            if(runs>=limits.runs)return;
            runs++;edges.push(x);while(x<width&&counts[x]!==0)x++;edges.push(x);
        }
        const withNearFlat=(projection:Projection|undefined):Projection|undefined=>{
            const nearFlatGaps=observeNearFlatColumnGaps(data,width);
            if(!nearFlatGaps)return projection;
            return projection?{...projection,nearFlatGaps}:{width,gaps:[],nearFlatGaps};
        };
        const gaps=Array.from({length:Math.max(0,edges.length/2-1)},(_,i)=>({start:edges[i*2+1],end:edges[i*2+2],index:i}));
        if(gaps.length<2){
            if(flatBorder&&edges.length&&inkPixels+width*48*2<=limits.inkPixels){
                inkPixels+=width*48*2;const budget={remaining:limits.inkRuns-inkRuns};
                const supplemental=observeMangaRecognitionInkProjection(data,width,budget);inkRuns=limits.inkRuns-budget.remaining;
                // 恒色完整外周不含触碰右下边缘的裁切句点；保留非恒色分支原有句点处理。
                if(supplemental)return withNearFlat({width,...supplemental});
            }
            if(!flatBorder&&!edges.length&&Math.max(baseR,baseG,baseB)-Math.min(baseR,baseG,baseB)<=16
                &&neutralPixels+width*48*2<=limits.neutralPixels){
                neutralPixels+=width*48*2;const budget={remaining:limits.neutralRuns-neutralRuns};
                const supplemental=observeMangaRecognitionNeutralProjection(data,width,budget);neutralRuns=limits.neutralRuns-budget.remaining;
                if(supplemental)return withNearFlat({width,...supplemental,neutral:true});
            }
            // 先按已读首像素筛掉原灰度背景，不让灰度反例消耗浅色底的独立余额。
            if(!flatBorder&&!edges.length&&Math.max(baseR,baseG,baseB)>=220&&Math.max(baseR,baseG,baseB)-Math.min(baseR,baseG,baseB)>16
                &&tintedPixels+width*48*2<=limits.tintedPixels){
                tintedPixels+=width*48*2;const budget={remaining:limits.tintedRuns-tintedRuns};
                const supplemental=observeMangaRecognitionTintedProjection(data,width,budget);tintedRuns=limits.tintedRuns-budget.remaining;
                if(supplemental)return withNearFlat({width,...supplemental,tinted:true});
            }
            return withNearFlat(terminalPeriod?{width,gaps:[],terminalPeriod}:tightProjection());
        }
        const sorted=[...gaps].sort((a,b)=>(a.end-a.start)-(b.end-b.start)||a.index-b.index),rank=new Uint32Array(gaps.length);
        sorted.forEach((gap,index)=>{rank[gap.index]=index;});
        const mid=Math.floor((gaps.length-1)/2);
        const significant=gaps.filter(gap=>{const other=sorted[mid+(rank[gap.index]<=mid?1:0)];return gap.end-gap.start>=2*(other.end-other.start)+1;});
        if(significant.length||terminalPeriod)return withNearFlat({width,gaps:significant.map(({start,end})=>({start,end})),
            ...(clippedInk?{clippedInk:true}:{}),...(terminalPeriod?{terminalPeriod}:{})});
        return withNearFlat(tightProjection());
    }
    function capture(data:Float32Array,row:number,T:number,width:number,paddedWidth:number,classes:number):Trace|undefined {
        const indices=new Uint32Array(T),spaces=new Float32Array(T),C=classes;
        const valid=Math.max(1,Math.min(T,Math.ceil(T*width/paddedWidth)));
        // 两种合法浮点算序可能相差一帧；保留原恢复域，同时校验 SDK 仍有效的额外边界帧。
        const sdkValid=Math.max(1,Math.min(T,Math.ceil(T*(width/paddedWidth)))),scanLength=Math.max(valid,sdkValid);
        for(let t=0;t<scanLength;t++){
            const base=(row*T+t)*C,blank=data[base],space=data[base+C-1];let max=blank,index=0;
            for(let c=1;c<C;c++){const value=data[base+c];if(value>max){max=value;index=c;}}
            if(!Number.isFinite(blank)||!Number.isFinite(space)||!Number.isFinite(max))return;
            indices[t]=index;spaces[t]=space;
        }
        return{indices,spaces,paddedWidth,valid};
    }
    function recover(text:string,trace:Trace,projection:Projection,dictionary:readonly string[]):string {
        if(projection.clippedTintedGap&&!/^[A-Za-z0-9]{4,64}$/u.test(text))return text;
        const spaceClass=dictionary.length-1;
        const chars:Array<{character:string;t:number;index:number}>=[];let last=-1;
        for(let t=0;t<trace.valid;t++){
            const index=trace.indices[t];
            if(index!==0&&index!==last){
                const character=index===spaceClass?' ':dictionary[index];
                if(typeof character!=='string'||!character.length||character.length>2)return text;
                if(character!==' ')chars.push({character,t,index});
            }
            last=index;
        }
        if(chars.map(char=>char.character).join('')!==text.replaceAll(' ',''))return text;
        if(projection.characters!==undefined&&(chars.length!==projection.characters||chars.some(char=>!/^[A-Za-z0-9]$/u.test(char.character))))return text;
        const existing=new Set<number>();let units=0;
        for(const char of text){if(char===' ')existing.add(units);else units+=char.length;}
        const candidates:Array<{units:number;gap:Gap;frameSpan:number}>=[];units=0;
        const frameWidth=trace.paddedWidth/(trace.seqLen??trace.indices.length);
        let knownWordSpan=Infinity;
        const minimumSpaceScore=projection.connectedColor||projection.clippedTintedGap ? 0.1 : 0.001;
        for(let i=0;i+1<chars.length;i++){
            const left=chars[i],right=chars[i+1];units+=left.character.length;
            if(!/^[A-Za-z0-9]$/u.test(left.character)||!/^[A-Za-z0-9]$/u.test(right.character))continue;
            const frameSpan=right.t-left.t;
            if(existing.has(units)){
                if(projection.clippedInk){
                    const leftCenter=(left.t+.5)*frameWidth,rightCenter=(right.t+.5)*frameWidth;
                    const gap=gapAt(projection.gaps,(leftCenter+rightCenter)/2);
                    if(gap&&gap.start>leftCenter&&gap.end<rightCenter)knownWordSpan=Math.min(knownWordSpan,frameSpan);
                }
                continue;
            }
            let count=0,inside=false,foreign=false,peak=-1;
            for(let t=left.t+1;t<right.t;t++){
                if(trace.indices[t]===0){if(!inside)count++;inside=true;if(peak<0||trace.spaces[t]>trace.spaces[peak])peak=t;}
                else{inside=false;if(trace.indices[t]!==left.index)foreign=true;}
            }
            if(count!==1||foreign||peak<0||!(trace.spaces[peak]>minimumSpaceScore))continue;
            const gap=gapAt(projection.gaps,(peak+.5)*frameWidth);
            if(!gap||(projection.characters!==undefined&&gap.after!==i+1))continue;
            if(projection.clippedTintedGap&&((left.t+.5)*frameWidth>=gap.start||gap.end>=(right.t+.5)*frameWidth))continue;
            candidates.push({units,gap,frameSpan});
        }
        const uses=new Map<Gap,number>();for(const candidate of candidates)uses.set(candidate.gap,(uses.get(candidate.gap)??0)+1);
        // 允许一个离散模型帧的偏差，同一行内已有多处词界时采用最短的有效观测。
        const minimumWordSpan=Number.isFinite(knownWordSpan)?knownWordSpan-1:0;
        const at=new Set(candidates.filter(candidate=>uses.get(candidate.gap)===1&&candidate.frameSpan>=minimumWordSpan).map(candidate=>candidate.units));
        let output='';units=0;
        for(const char of text){output+=char;if(char!==' '){units+=char.length;if(at.has(units))output+=' ';}}
        if(projection.nearFlatGaps?.length){
            output=pruneSpuriousInjectedSpaces(output,chars,trace,projection.nearFlatGaps,at,spaceClass);
        }
        const lastCharacter=chars.at(-1),position=lastCharacter&&output===output.trimEnd()&&/[A-Za-z]$/u.test(output)
            ?(lastCharacter.t+.5)/trace.valid:undefined;
        return withTerminalPeriod(output,position,projection);
    }
    return{
        beginPage(pageSignal?:AbortSignal){
            scope=undefined;signal=pageSignal;active=true;
            crops=pixels=runs=steps=inkPixels=inkRuns=inkSteps=neutralPixels=neutralRuns=neutralSteps=tintedPixels=tintedRuns=tintedSteps=darkPixels=darkRuns=darkSteps=0;
            lightColorPixels=lightColorRuns=lightColorSteps=connectedColorPixels=connectedColorRuns=connectedColorSteps=0;
            clippedTintedPixels=clippedTintedRuns=clippedTintedSteps=0;
            spuriousSpaceSteps=0;
        },
        beginRun(options:MangaWhitespaceRun){
            scope=undefined;
            if(!active||signal?.aborted||!options.supportedPerBox||!options.sourceRatioOne||options.boxes.length>limits.records
                ||!Number.isSafeInteger(options.batchSize)||options.batchSize<1||options.batchSize>limits.records
                ||!isSupportedWhitespaceClasses(options.dictionary.length)||options.dictionary[0]!==''||options.dictionary[options.dictionary.length-1]!=='')return;
            const boxes:object[]=[],indices=new Map<object,number>();
            for(const box of options.boxes){
                if(!Number.isFinite(box.width)||!Number.isFinite(box.height))return;
                if(box.width<=0||box.height<=0)continue;
                if(indices.has(box))return;
                indices.set(box,boxes.length);boxes.push(box);
            }
            if(!boxes.length)return;
            scope={boxes,indices,dictionary:options.dictionary,batchSize:options.batchSize,lastRead:-1,lastWidth:0,lastIndex:-1,
                bound:0,seen:new Uint8Array(boxes.length),projections:new Map(),traces:new Map()};
        },
        observeBorrowedRead(readIndex:number,width:number,height:number,data:Uint8ClampedArray){
            const run=current();if(!run)return;
            if(!Number.isSafeInteger(readIndex)||readIndex<=run.lastRead||readIndex>=run.boxes.length||!Number.isSafeInteger(width)
                ||width<8||height!==48||width*height>limits.cropPixels||!(data instanceof Uint8ClampedArray)||data.length!==width*height*4){disable();return;}
            run.lastRead=readIndex;const projection=project(data,width);if(projection)run.projections.set(readIndex,projection);
        },
        bindInput(input:object,receipt:MangaWhitespaceReceipt){
            const run=current();if(!run)return;
            const {readIndices:indices,resizedWidths:widths,paddedWidth:width,height}=receipt;
            if(typeof input!=='object'||input===null||run.pending||height!==48||!Number.isSafeInteger(width)||width<8
                ||indices.length>Math.min(run.batchSize,run.boxes.length-run.bound)||!indices.length||widths.length!==indices.length){disable();return;}
            let previousWidth=run.lastWidth,previousIndex=run.lastIndex,max=0;const unique=new Set<number>();
            for(let row=0;row<indices.length;row++){
                const index=indices[row],w=widths[row],projection=run.projections.get(index);
                if(!Number.isSafeInteger(index)||index<0||index>=run.boxes.length||run.seen[index]||unique.has(index)
                    ||!Number.isSafeInteger(w)||w<8||w<previousWidth||(w===previousWidth&&index<=previousIndex)
                    ||(projection&&projection.width!==w)){disable();return;}
                unique.add(index);previousWidth=w;previousIndex=index;max=Math.max(max,w);
            }
            if(width!==max&&width!==Math.ceil(max/64)*64){disable();return;}
            for(const index of indices)run.seen[index]=1;
            run.bound+=indices.length;run.lastWidth=previousWidth;run.lastIndex=previousIndex;
            run.pending={input,indices:[...indices],widths:[...widths],width};
        },
        observeOutput(input:object,output:{dims:readonly number[];data:unknown}){
            const run=current();if(!run)return;
            const batch=run.pending;run.pending=undefined;
            if(!batch||input!==batch.input){disable();return;}
            const dims=output.dims,classes=run.dictionary.length;
            if(dims.length!==3||!dims.every(value=>Number.isSafeInteger(value)&&value>0)||dims[0]!==batch.indices.length
                ||dims[2]!==classes||!Number.isSafeInteger(dims[0]*dims[1]*dims[2])){disable();return;}
            const T=dims[1];
            const canCapture=(index:number)=>{
                const projection=run.projections.get(index);
                if(!projection?.gaps.length&&!projection?.nearFlatGaps?.length)return false;
                if(!projection.gaps.length)return spuriousSpaceSteps+T<=limits.spuriousSpaceSteps;
                if(projection.clippedTintedGap)return clippedTintedSteps+T<=limits.clippedTintedSteps;
                if(projection.characters===undefined)return steps+T<=limits.steps;
                if(projection.connectedColor)return connectedColorSteps+T<=limits.connectedColorSteps;
                if(projection.lightColor)return lightColorSteps+T<=limits.lightColorSteps;
                if(projection.dark)return darkSteps+T<=limits.darkSteps;
                if(projection.tinted)return tintedSteps+T<=limits.tintedSteps;
                if(projection.neutral)return neutralSteps+T<=limits.neutralSteps;
                return inkSteps+T<=limits.inkSteps;
            };
            if(!batch.indices.some(canCapture))return;
            const data=output.data;
            if(!(data instanceof Float32Array)||data.length!==dims[0]*T*classes){disable();return;}
            for(let row=0;row<batch.indices.length;row++){
                const index=batch.indices[row];if(!canCapture(index))continue;
                const projection=run.projections.get(index)!;
                if(!projection.gaps.length)spuriousSpaceSteps+=T;
                else if(projection.clippedTintedGap)clippedTintedSteps+=T;
                else if(projection.characters===undefined)steps+=T;
                else if(projection.connectedColor)connectedColorSteps+=T;
                else if(projection.lightColor)lightColorSteps+=T;
                else if(projection.dark)darkSteps+=T;
                else if(projection.tinted)tintedSteps+=T;
                else if(projection.neutral)neutralSteps+=T;
                else inkSteps+=T;
                const trace=capture(data,row,T,batch.widths[row],batch.width,classes);if(trace)run.traces.set(index,trace);
            }
        },
        applyToSdkResults<T extends {text:string;box:object;positions?:readonly number[]}>(results:T[]):T[]{
            const run=current();if(!run||run.pending||run.bound!==run.boxes.length)return results;
            // 先检查完整集合，不能先改一行再发现后续 Box 身份无从证明。
            const seen=new Set<object>();
            for(const result of results){if(!run.indices.has(result.box)||seen.has(result.box))return results;seen.add(result.box);}
            let changed=false;
            const texts=results.map(result=>{
                const index=run.indices.get(result.box)!,trace=run.traces.get(index),projection=run.projections.get(index);
                const text=projection?trace?recover(result.text,trace,projection,run.dictionary)
                    :withTerminalPeriod(result.text,result.positions?.at(-1),projection):result.text;
                if(text!==result.text)changed=true;return text;
            });
            return changed?results.map((result,index)=>texts[index]===result.text?result:{...result,text:texts[index]}):results;
        },
        refineDirectRow(
            data: Uint8ClampedArray,
            width: number,
            text: string,
            positions: readonly number[],
            trace: {indices: Uint32Array; spaces: Float32Array; valid: number; paddedWidth: number; seqLen?: number},
            dictionary: readonly string[],
        ): string {
            if (!active || signal?.aborted || !isSupportedWhitespaceClasses(dictionary.length) || dictionary[0] !== '' || dictionary[dictionary.length - 1] !== '') {
                return text;
            }
            if (!Number.isSafeInteger(width) || width < 8 || width * 48 > limits.cropPixels || data.length !== width * 48 * 4) {
                return text;
            }
            const projection = project(data, width);
            if (!projection) return text;
            if (trace.valid > 0 && trace.indices.length > 0 && (projection.gaps.length > 0 || projection.nearFlatGaps?.length)) {
                return recover(text, trace, projection, dictionary);
            }
            return withTerminalPeriod(text, positions.at(-1), projection);
        },
        endRun(){scope=undefined;},
        endPage(){scope=undefined;signal=undefined;active=false;},
    };
}
