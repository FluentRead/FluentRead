/**
 * @file src/features/image-translation/ocr/mangaRecognitionInkProjection.ts
 * 文件职责：为抗锯齿残色、灰度起伏或颜色对比造成紧裁的识别裁图提供相互核对的字形间隙。
 * 主要内容：恒色外周路径仅接收48像素高、完整不透明恒色外周的有界裁图；所有颜色必须能由同一实测墨色与底色混合得到。墨色差1/8和1/4两层须有相同的4–64个字形、逐项嵌套及同位置显著词隙；更弱1/16层只允许至多两个字形通过不超过两像素的词内抗锯齿连合，词隙仍须在该层为空。返回共同空列和前一字形序号；全部组件扫描预付共享余额。
 * 灰度裁图：完整不透明、逐像素色差不超过16且左右边缘亮度至少220时，借用既有80/120/160灰度阈值核对字形；上下边缘允许紧裁字形，不要求整个气泡恒色。三层沿用相同组件与词隙约束，由调用方使用独立的页级额度。
 * 浅色底裁图：左右完整边缘须为同一不透明浅色，内部仍须符合共同墨色混合；背景色差超过16时再使用同一80/120/160分层，避免弱抗锯齿把词内相邻字形连成一个。该路径不放宽原灰度或恒色外周的判断。
 * 深色底裁图：允许字形触及四边；最多4096种颜色中占比至少20%的唯一主导暗色（各通道不超过64）须与实测高对比墨色共同解释全部不透明像素。沿用三层字形后，每个词隙还须有至少三列完整同色背景，至多裁去两侧各两列弱抗锯齿，中间有杂色就撤回该间隙。此证明不推断字符框外的像素或文字。
 * 浅中性底彩字：复用允许触边的紧裁算法，底色各通道至少220且色差至多16，墨色通道差至少24。用实测颜色差分层，以覆盖品红等单通道接近白底的文字。
 * 彩底重叠字形：原投影失败后，仅在主导底色与墨色存在方向相反的强通道色差时尝试二维连通。三层字形的对应关系成立且同序时，才把相同序号的完整底色间隙交给模型核对。
 * 模块边界：只读既有RGBA，不运行模型、不创建Canvas、不猜词或改变字符；调用方仍须核对原SDK文本、CTC字符数量、唯一blank-run及空格峰。各路径的底色、墨色或字形对应不明时不提供旁证，不能用作清字蒙版。
 */
import {getImageRgbContrast, matchesImageInkScalar} from '../core/colorMath';
import {MAX_CONNECTED_RECOGNITION_PIXELS,observeMangaRecognitionConnectedBands} from './mangaRecognitionConnectedBands';

type Band={start:number;end:number};
export interface MangaRecognitionInkBudget {remaining:number}
export interface MangaRecognitionInkProjection {characters:number;gaps:Array<Band&{after:number}>}

function bands(columns:Uint8Array,budget:MangaRecognitionInkBudget):Band[]|undefined {
    const result:Band[]=[];
    for(let x=0;x<columns.length;){
        if(!columns[x]){x++;continue;}
        if(!budget.remaining)return;
        budget.remaining--;const start=x;while(x<columns.length&&columns[x])x++;
        result.push({start,end:x});
    }
    return result;
}
function significant(items:Band[]):Array<Band&{after:number}> {
    const gaps=items.slice(1).map((item,i)=>({start:items[i].end,end:item.start,after:i+1}));
    const sorted=[...gaps].sort((a,b)=>a.end-a.start-(b.end-b.start)||a.after-b.after),rank=new Map(sorted.map((gap,i)=>[gap,i]));
    const mid=Math.floor((gaps.length-1)/2);
    return gaps.filter(gap=>{const other=sorted[mid+(rank.get(gap)!<=mid?1:0)];return gap.end-gap.start>=2*(other.end-other.start)+1;});
}

function resolve(low:Uint8Array,middle:Uint8Array,high:Uint8Array,budget:MangaRecognitionInkBudget):MangaRecognitionInkProjection|undefined {
    const lower=bands(low,budget);if(!lower)return;
    const center=bands(middle,budget);if(!center||center.length<4||center.length>64)return;
    const upper=bands(high,budget);if(!upper||upper.length!==center.length||upper.some((b,i)=>b.start<center[i].start||b.end>center[i].end))return;
    const lowGaps=new Map<number,Band>();let cursor=0;
    for(let i=0;i<lower.length;i++){
        const first=cursor;while(cursor<center.length&&center[cursor].start<lower[i].end)cursor++;
        if(cursor===first||cursor-first>2||(cursor-first===2&&center[cursor-1].start-center[first].end>2))return;
        if(i+1<lower.length)lowGaps.set(cursor,{start:lower[i].end,end:lower[i+1].start});
    }
    // 强层字形包含于弱层；共同空列不能凭阈值切断真实连接。显著词隙至少三像素，不会被允许的两像素弱层连合吞掉。
    const highGaps=new Set(significant(upper).map(gap=>gap.after)),gaps=significant(center).filter(gap=>highGaps.has(gap.after))
        .map(gap=>({...lowGaps.get(gap.after)!,after:gap.after}));
    return gaps.length?{characters:center.length,gaps}:undefined;
}

/** 非恒色中性底只提供字形空列，不能改写字母；调用方预付像素观察并在失败后保留组件扣费。 */
export function observeMangaRecognitionNeutralProjection(data:Uint8ClampedArray,width:number,budget:MangaRecognitionInkBudget):MangaRecognitionInkProjection|undefined {
    if(!Number.isSafeInteger(width)||width<8||width*48>262_144||!(data instanceof Uint8ClampedArray)||data.length!==width*48*4
        ||!Number.isSafeInteger(budget.remaining)||budget.remaining<=0)return;
    const low=new Uint8Array(width),middle=new Uint8Array(width),high=new Uint8Array(width);
    for(let y=0;y<48;y++)for(let x=0;x<width;x++){
        const p=(y*width+x)*4,r=data[p],g=data[p+1],b=data[p+2],value=Math.max(r,g,b);
        if(data[p+3]!==255||value-Math.min(r,g,b)>16||((x===0||x===width-1)&&value<220))return;
        if(value<=160)low[x]=1;if(value<=120)middle[x]=1;if(value<=80)high[x]=1;
    }
    return resolve(low,middle,high,budget);
}

/** 调用方预付两遍完整像素扫描；失败也不返还组件预算。 */
export function observeMangaRecognitionInkProjection(data:Uint8ClampedArray,width:number,budget:MangaRecognitionInkBudget):MangaRecognitionInkProjection|undefined {
    return observePaletteProjection(data,width,budget,false);
}

/** 浅色有色底只放行上下紧裁；左右背景、内部单一墨色及三层字序须分别成立。 */
export function observeMangaRecognitionTintedProjection(data:Uint8ClampedArray,width:number,budget:MangaRecognitionInkBudget):MangaRecognitionInkProjection|undefined {
    return observePaletteProjection(data,width,budget,true);
}

export function isMangaRecognitionLightNeutral(maximum:number,minimum:number):boolean {
    return minimum>=220&&maximum-minimum<=16;
}

export function isMangaRecognitionLightTint(maximum:number,minimum:number):boolean {
    return minimum>=200&&maximum-minimum>16;
}

export function isMangaRecognitionMidColor(maximum:number,minimum:number):boolean {
    return maximum>64&&minimum<220&&maximum-minimum>=48;
}

/** 深色紧裁不借用角点猜底色；调用方预付两遍完整像素扫描，间隙必须另有完整源色空列。 */
export function observeMangaRecognitionDarkProjection(data:Uint8ClampedArray,width:number,budget:MangaRecognitionInkBudget,prebuiltColors?:ReadonlyMap<number,number>):MangaRecognitionInkProjection|undefined {
    return observeTightPaletteProjection(data,width,budget,'dark',prebuiltColors);
}

/** 浅中性底的饱和彩字也可能触及四边；沿同一实测墨色方向分层，不按单通道亮度筛墨迹。 */
export function observeMangaRecognitionLightColorProjection(data:Uint8ClampedArray,width:number,budget:MangaRecognitionInkBudget,prebuiltColors?:ReadonlyMap<number,number>):MangaRecognitionInkProjection|undefined {
    return observeTightPaletteProjection(data,width,budget,'light-color',prebuiltColors);
}

/** 中对比彩底以二维字形避免列投影合并相邻笔画。必须有严格的颜色与字序证据。 */
export function observeMangaRecognitionConnectedColorProjection(data:Uint8ClampedArray,width:number,
    budget:MangaRecognitionInkBudget,prebuiltColors?:ReadonlyMap<number,number>):MangaRecognitionInkProjection|undefined {
    if(width*48>MAX_CONNECTED_RECOGNITION_PIXELS)return;
    return observeTightPaletteProjection(data,width,budget,'connected-color',prebuiltColors);
}

function resolveConnectedColors(strength:Uint8Array,width:number,levels:readonly [number,number,number],
    budget:MangaRecognitionInkBudget):MangaRecognitionInkProjection|undefined {
    const glyphs=observeMangaRecognitionConnectedBands(strength,width,levels,budget);
    if(!glyphs)return;
    const confirmed=new Set(significant(glyphs.strong).map(gap=>gap.after));
    const gaps: Array<Band&{after:number}>=[];
    for(const gap of significant(glyphs.middle)){
        if(!confirmed.has(gap.after))continue;
        const start=glyphs.weak[gap.after-1].end,end=glyphs.weak[gap.after].start;
        if(end-start>=8)gaps.push({start,end,after:gap.after});
    }
    return gaps.length?{characters:glyphs.middle.length,gaps}:undefined;
}

type TightPaletteMode='dark'|'light-color'|'connected-color'|'tinted-gap';

function observeTightPalette(
    data:Uint8ClampedArray,
    width:number,
    budget:MangaRecognitionInkBudget,
    mode:TightPaletteMode,
    prebuiltColors?:ReadonlyMap<number,number>,
):{background:readonly [number,number,number];inkDistance:number}|undefined {
    if(!Number.isSafeInteger(width)||width<8||width*48>262_144||!(data instanceof Uint8ClampedArray)||data.length!==width*48*4
        ||!Number.isSafeInteger(budget.remaining)||budget.remaining<=0)return;
    let colors:ReadonlyMap<number,number>;
    if(prebuiltColors){
        colors=prebuiltColors;
    }else{
        const map=new Map<number,number>();
        for(let p=0;p<data.length;p+=4){
            if(data[p+3]!==255)return;
            const key=data[p]|data[p+1]<<8|data[p+2]<<16;map.set(key,(map.get(key)??0)+1);if(map.size>4096)return;
        }
        colors=map;
    }
    let backgroundKey=0,backgroundCount=0,ambiguous=false;
    const lightColor=mode==='light-color',connectedColor=mode==='connected-color';
    for(const [key,count]of colors){
        const red=key&255,green=(key>>>8)&255,blue=(key>>>16)&255,maximum=Math.max(red,green,blue);
        if(lightColor&&!isMangaRecognitionLightNeutral(maximum,Math.min(red,green,blue)))continue;
        if(mode==='dark'&&maximum>64)continue;
        if(count>backgroundCount){backgroundKey=key;backgroundCount=count;ambiguous=false;}
        else if(count===backgroundCount)ambiguous=true;
    }
    if(ambiguous||backgroundCount<width*48*.2)return;
    const bgR=backgroundKey&255,bgG=(backgroundKey>>>8)&255,bgB=(backgroundKey>>>16)&255;
    const bgMax=Math.max(bgR,bgG,bgB),bgMin=Math.min(bgR,bgG,bgB);
    if(connectedColor&&!isMangaRecognitionMidColor(bgMax,bgMin))return;
    if(mode==='tinted-gap'&&!isMangaRecognitionLightTint(bgMax,bgMin))return;
    let candidate=0,count=0,significantPixels=0;
    for(const [key,n]of colors){
        const d=Math.max(Math.abs((key&255)-bgR),Math.abs(((key>>>8)&255)-bgG),Math.abs(((key>>>16)&255)-bgB));
        if(d<24)continue;
        significantPixels+=n;
        if(n>count){candidate=key;count=n;}
    }
    if(count<8)return;
    const inkR=candidate&255,inkG=(candidate>>>8)&255,inkB=(candidate>>>16)&255;
    const inkChroma=Math.max(inkR,inkG,inkB)-Math.min(inkR,inkG,inkB);
    if(lightColor&&inkChroma<24)return;
    if(mode==='tinted-gap'&&inkChroma>=24)return;
    let support=0;
    for(const [key,n]of colors){
        if(Math.abs((key&255)-inkR)<=1&&Math.abs(((key>>>8)&255)-inkG)<=1&&Math.abs(((key>>>16)&255)-inkB)<=1)support+=n;
    }
    if(support<significantPixels*.1)return;
    const background:[number,number,number]=[bgR,bgG,bgB];
    const ink:[number,number,number]=[inkR,inkG,inkB];
    const inkDistance=Math.max(Math.abs(inkR-bgR),Math.abs(inkG-bgG),Math.abs(inkB-bgB));
    if(connectedColor){
        const dR=inkR-bgR,dG=inkG-bgG,dB=inkB-bgB;
        if(inkDistance<128||Math.max(dR,dG,dB)<64||Math.min(dR,dG,dB)>-64)return;
    }else if(getImageRgbContrast(ink,background)<3)return;
    for(const key of colors.keys()){
        if(!matchesImageInkScalar(key&255,(key>>>8)&255,(key>>>16)&255,bgR,bgG,bgB,inkR,inkG,inkB))return;
    }
    return {background,inkDistance};
}

function observeTightPaletteProjection(data:Uint8ClampedArray,width:number,budget:MangaRecognitionInkBudget,
    mode:Exclude<TightPaletteMode,'tinted-gap'>,prebuiltColors?:ReadonlyMap<number,number>):MangaRecognitionInkProjection|undefined {
    const palette=observeTightPalette(data,width,budget,mode,prebuiltColors);
    if(!palette)return;
    const {background,inkDistance}=palette;
    const low=new Uint8Array(width),middle=new Uint8Array(width),high=new Uint8Array(width),empty=new Uint8Array(width).fill(1);
    const strength=mode==='connected-color'?new Uint8Array(width*48):undefined;
    const lowLevel=Math.ceil(inkDistance/16),middleLevel=Math.ceil(inkDistance/8),highLevel=Math.ceil(inkDistance/4);
    for(let y=0;y<48;y++)for(let x=0;x<width;x++){
        const p=(y*width+x)*4,d=Math.max(Math.abs(data[p]-background[0]),Math.abs(data[p+1]-background[1]),Math.abs(data[p+2]-background[2]));
        if(d!==0)empty[x]=0;
        if(strength)strength[y*width+x]=d;
        else {
            if(d>=lowLevel)low[x]=1;
            if(d>=middleLevel)middle[x]=1;
            if(d>=highLevel)high[x]=1;
        }
    }
    const projection=strength?resolveConnectedColors(strength,width,[lowLevel,middleLevel,highLevel],budget):resolve(low,middle,high,budget);
    if(!projection)return;
    const gaps:Array<Band&{after:number}>=[];
    for(const gap of projection.gaps){
        let start=gap.start,end=gap.end;
        while(start<end&&!empty[start])start++;
        while(end>start&&!empty[end-1])end--;
        if(start-gap.start>2||gap.end-end>2||end-start<3)continue;
        let clear=true;for(let x=start;x<end;x++)if(!empty[x]){clear=false;break;}
        if(clear)gaps.push({start,end,after:gap.after});
    }
    return gaps.length?{characters:projection.characters,gaps}:undefined;
}

/** 裁框穿过较浅有色底上的灰暗衬线时，只提取明显最宽的完整底色间隙。 */
export function observeMangaRecognitionClippedTintedGap(data:Uint8ClampedArray,width:number,budget:MangaRecognitionInkBudget,prebuiltColors?:ReadonlyMap<number,number>):Band|undefined {
    const palette=observeTightPalette(data,width,budget,'tinted-gap',prebuiltColors);
    if(!palette)return;
    const [red,green,blue]=palette.background;
    const columns=new Uint8Array(width);
    for(let y=0;y<48;y++)for(let x=0;x<width;x++){
        const p=(y*width+x)*4;
        if(data[p]!==red||data[p+1]!==green||data[p+2]!==blue)columns[x]=1;
    }
    if(!columns[0]&&!columns[width-1])return;
    const items=bands(columns,budget);
    if(!items||items.length<3)return;
    let widest:Band|undefined,maximum=0,runnerUp=0;
    for(let i=1;i<items.length;i++){
        const start=items[i-1].end,end=items[i].start,length=end-start;
        if(length>maximum){
            runnerUp=maximum;maximum=length;
            widest={start,end};
        }else runnerUp=Math.max(runnerUp,length);
    }
    // 48px是本次识别裁图高度；一半字高以及与次宽间隙的比例共同排除普通字距。
    if(maximum>=24&&maximum*4>=runnerUp*7)return widest;
}

function observePaletteProjection(data:Uint8ClampedArray,width:number,budget:MangaRecognitionInkBudget,tinted:boolean):MangaRecognitionInkProjection|undefined {
    if(!Number.isSafeInteger(width)||width<8||width*48>262_144||!(data instanceof Uint8ClampedArray)||data.length!==width*48*4
        ||!Number.isSafeInteger(budget.remaining)||budget.remaining<=0)return;
    const bgR=data[0],bgG=data[1],bgB=data[2],background:[number,number,number]=[bgR,bgG,bgB],colors=new Map<number,number>();
    if(tinted&&(Math.max(bgR,bgG,bgB)<220||Math.max(bgR,bgG,bgB)-Math.min(bgR,bgG,bgB)<=16))return;
    for(let y=0;y<48;y++)for(let x=0;x<width;x++){
        const p=(y*width+x)*4,r=data[p],g=data[p+1],b=data[p+2];
        if(data[p+3]!==255||((!x||x===width-1||!tinted&&(!y||y===47))&&(r!==bgR||g!==bgG||b!==bgB)))return;
        const key=r|g<<8|b<<16;colors.set(key,(colors.get(key)??0)+1);if(colors.size>4096)return;
    }
    let count=0,candidate=0,significantPixels=0;
    for(const [key,n] of colors){
        const d=Math.max(Math.abs((key&255)-bgR),Math.abs(((key>>>8)&255)-bgG),Math.abs(((key>>>16)&255)-bgB));
        if(d<24)continue;
        significantPixels+=n;
        if(n>count){count=n;candidate=key;}
    }
    if(count<8)return;
    const inkR=candidate&255,inkG=(candidate>>>8)&255,inkB=(candidate>>>16)&255;
    const ink:[number,number,number]=[inkR,inkG,inkB];
    let support=0;
    // 原生缩放会把实心墨色分到相邻量化值；只合计一字节邻域，候选仍是实际最多的源色。
    for(const [key,n] of colors){
        if(Math.abs((key&255)-inkR)<=1&&Math.abs(((key>>>8)&255)-inkG)<=1&&Math.abs(((key>>>16)&255)-inkB)<=1)support+=n;
    }
    if(support<significantPixels*.1||getImageRgbContrast(ink,background)<3)return;
    for(const key of colors.keys()){
        if(!matchesImageInkScalar(key&255,(key>>>8)&255,(key>>>16)&255,bgR,bgG,bgB,inkR,inkG,inkB))return;
    }
    const inkDistance=Math.max(Math.abs(inkR-bgR),Math.abs(inkG-bgG),Math.abs(inkB-bgB));
    const low=new Uint8Array(width),middle=new Uint8Array(width),high=new Uint8Array(width),lowLevel=Math.ceil(inkDistance/16),middleLevel=Math.ceil(inkDistance/8),highLevel=Math.ceil(inkDistance/4);
    for(let y=0;y<48;y++)for(let x=0;x<width;x++){
        const p=(y*width+x)*4;
        if(tinted){
            const value=Math.max(data[p],data[p+1],data[p+2]);
            if(value<=160)low[x]=1;if(value<=120)middle[x]=1;if(value<=80)high[x]=1;
        }else{
            const d=Math.max(Math.abs(data[p]-bgR),Math.abs(data[p+1]-bgG),Math.abs(data[p+2]-bgB));
            if(d>=lowLevel)low[x]=1;if(d>=middleLevel)middle[x]=1;if(d>=highLevel)high[x]=1;
        }
    }
    return resolve(low,middle,high,budget);
}
