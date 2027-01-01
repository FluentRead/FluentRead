/**
 * @file src/features/image-translation/layout/sourceAlignment.ts
 * 文件职责：从相邻、独立物理行的共同边线以及单行有界控件的对称内边距推导有限的原图对齐提示。
 * 主要内容：多行对齐仅比较长横排单行，要求紧邻、强水平交叠、唯一明显的左或右边线，并排除夹在中间的其他识别区域，相同宽度、居中、竖排、注音和已重定位区域均不猜测；单行容器对齐只读原像素扫描文字框左右与上下边界，仅在闭合不透明容器/胶囊按钮内且左右边距均不少于四像素并对称时返回居中提示，避免对普通左对齐标签误判；整页多行比较最多四千余行、三万余次，耗尽后整体回退。
 * 模块边界：纯几何与只读像素样式提示，不证明同一气泡或语义段落，不修改像素、文字、源框、清字范围或字号，不授予新的写入空间；绘制方仍须核验实际字形完整位于原框内。
 */
import type {ImageTextRegion} from '../paragraphs';

type Box=ImageTextRegion['bbox'];
type Alignment='left'|'right';
const sameBox=(a:Box,b:Box)=>a.x0===b.x0&&a.y0===b.y0&&a.x1===b.x1&&a.y1===b.y1;
const intersects=(a:Box,b:Box)=>a.x0<b.x1&&a.x1>b.x0&&a.y0<b.y1&&a.y1>b.y0;
const valid=(b:Box,w:number,h:number)=>b&&[b.x0,b.y0,b.x1,b.y1].every(Number.isFinite)&&b.x0>=0&&b.y0>=0&&b.x1<=w&&b.y1<=h&&b.x1>b.x0&&b.y1>b.y0;

function pixelL1(pixels:Uint8ClampedArray,offset:number,r:number,g:number,b:number):number {
    return Math.abs(pixels[offset]-r)+Math.abs(pixels[offset+1]-g)+Math.abs(pixels[offset+2]-b);
}

/** 扫描单行文字框在均匀不透明容器/胶囊按钮中的左右与上下边界；对称居中时返回 center。 */
export function detectImageSingleLineAlignment(
    pixels:Uint8ClampedArray,
    width:number,
    height:number,
    bbox:Box,
):'center'|undefined {
    if(![width,height].every(n=>Number.isSafeInteger(n)&&n>0&&n<=8192)||width*height>16_777_216
        ||pixels.length<width*height*4||!valid(bbox,width,height))return;
    const boxW=bbox.x1-bbox.x0,boxH=bbox.y1-bbox.y0;
    if(boxW<4||boxH<6||boxH>80)return;
    const bx0=Math.floor(bbox.x0),by0=Math.floor(bbox.y0),bx1=Math.ceil(bbox.x1),by1=Math.ceil(bbox.y1);
    const xLeft=bx0-1,xRight=bx1;
    const yMid=Math.floor((bbox.y0+bbox.y1)/2);
    if(xLeft<2||xRight+2>=width)return;
    // 仅从水平中线左右侧翼采样按钮内底色，避免圆角胶囊上下弧边误杀底色种子。
    const leftSeed=(yMid*width+xLeft)*4,rightSeed=(yMid*width+xRight)*4;
    if(pixels[leftSeed+3]!==255||pixels[rightSeed+3]!==255)return;
    if(pixelL1(pixels,rightSeed,pixels[leftSeed],pixels[leftSeed+1],pixels[leftSeed+2])>12)return;
    const bgR=Math.round((pixels[leftSeed]+pixels[rightSeed])/2);
    const bgG=Math.round((pixels[leftSeed+1]+pixels[rightSeed+1])/2);
    const bgB=Math.round((pixels[leftSeed+2]+pixels[rightSeed+2])/2);
    // 由中线向外提取真实文字墨迹范围，遇干净空行后的整行边框即止，避免 DBNet 框外扩或压边偏移边距。
    const spanW=bx1-bx0,spanH=by1-by0;
    const rowDiff=new Uint16Array(spanH),rowX0=new Uint16Array(spanH),rowX1=new Uint16Array(spanH);
    for(let i=0;i<spanH;i++){
        const y=by0+i;
        let diff=0,rx0=bx1,rx1=bx0;
        for(let x=bx0;x<bx1;x++){
            const p=(y*width+x)*4;
            if(pixels[p+3]===255&&pixelL1(pixels,p,bgR,bgG,bgB)>=36){
                diff++;
                if(x<rx0)rx0=x;
                rx1=x+1;
            }
        }
        rowDiff[i]=diff;rowX0[i]=rx0;rowX1[i]=rx1;
    }
    let inkX0=bx1,inkY0=by1,inkX1=bx0,inkY1=by0;
    const midIdx=Math.min(spanH-1,Math.max(0,yMid-by0));
    const collect=(start:number,end:number,step:-1|1)=>{
        let emptyRun=0;
        for(let i=start;i!==end;i+=step){
            const d=rowDiff[i];
            if(d===0){if(inkY1>inkY0)emptyRun++;continue;}
            if(emptyRun>=2||(emptyRun>0&&d>=spanW*.6))break;
            emptyRun=0;
            if(rowX0[i]<inkX0)inkX0=rowX0[i];
            if(rowX1[i]>inkX1)inkX1=rowX1[i];
            const y=by0+i;
            if(y<inkY0)inkY0=y;
            if(y+1>inkY1)inkY1=y+1;
        }
    };
    collect(midIdx,-1,-1);
    collect(midIdx+1,spanH,1);
    const hasInk=inkX1>inkX0&&inkY1>inkY0;
    const scanLeft=hasInk?inkX0-1:xLeft,scanRight=hasInk?inkX1:xRight;
    const probeY0=hasInk?inkY0:by0,probeY1=hasInk?inkY1:by1,probeH=probeY1-probeY0;
    const probeRows=[Math.floor(probeY0+probeH*.25),Math.floor((probeY0+probeY1)/2),Math.floor(probeY0+probeH*.75)];
    const maxRadius=Math.min(Math.max(40,Math.ceil(boxW*2)),240);
    const scanHorizontal=(start:number,step:-1|1):number|undefined=>{
        for(let d=0;d<=maxRadius;d++){
            const x=start+d*step;
            if(x<0||x>=width)return;
            let hits=0,midHit=false;
            for(let idx=0;idx<3;idx++){
                const p=(probeRows[idx]*width+x)*4;
                if(pixels[p+3]!==255)return;
                if(pixelL1(pixels,p,bgR,bgG,bgB)>=40){hits++;if(idx===1)midHit=true;}
            }
            if(midHit||hits>=2)return d;
        }
    };
    const leftMargin=scanHorizontal(scanLeft,-1),rightMargin=scanHorizontal(scanRight,1);
    if(leftMargin===undefined||rightMargin===undefined||leftMargin<2||rightMargin<2)return;
    if(Math.abs(leftMargin-rightMargin)>Math.max(4,(leftMargin+rightMargin)*.22))return;
    const maxVRadius=Math.min(Math.max(20,Math.ceil(boxH)),64);
    const refX0=hasInk?inkX0:bx0,refW=hasInk?inkX1-inkX0:boxW;
    const probeCols=[Math.floor(refX0+refW*.25),Math.floor(refX0+refW*.5),Math.floor(refX0+refW*.75)];
    const scanVertical=(startY:number,step:-1|1):boolean=>{
        let minDist=Infinity,maxDist=-1;
        for(const x of probeCols){
            let found=-1;
            for(let d=0;d<=maxVRadius;d++){
                const y=startY+d*step;
                if(y<0||y>=height)return false;
                const p=(y*width+x)*4;
                if(pixels[p+3]!==255)return false;
                if(pixelL1(pixels,p,bgR,bgG,bgB)>=40){found=d;break;}
            }
            if(found<0)return false;
            minDist=Math.min(minDist,found);maxDist=Math.max(maxDist,found);
        }
        return maxDist-minDist<=1;
    };
    if(!scanVertical(probeY0-1,-1)||!scanVertical(probeY1,1))return;
    return 'center';
}

/** 已验证原图样式的长横排才提供提示，不能从清字后的平色或单一文字框猜对齐。 */
export function inferImageSourceAlignments(regions:readonly ImageTextRegion[],eligible:ReadonlySet<ImageTextRegion>,width:number,height:number):Map<ImageTextRegion,Alignment> {
    const result=new Map<ImageTextRegion,Alignment>();
    if(![width,height].every(n=>Number.isSafeInteger(n)&&n>0&&n<=8192)||width*height>16_777_216||regions.length>4096
        ||regions.some(r=>!r||!valid(r.bbox,width,height)))return result;
    const candidates=regions.filter(r=>eligible.has(r)&&!r.vertical&&!r.guardOnly&&!r.numericUncertain&&!r.ruby?.length
        &&(!r.sourceBoxes||Array.isArray(r.sourceBoxes)&&r.sourceBoxes.length===1&&r.sourceBoxes[0]&&sameBox(r.sourceBoxes[0],r.bbox))
        &&r.bbox.x1-r.bbox.x0>=(r.bbox.y1-r.bbox.y0)*4);
    const hints=new Map<ImageTextRegion,Alignment|undefined>();let comparisons=0;
    const add=(region:ImageTextRegion,alignment:Alignment)=>hints.set(region,hints.has(region)&&hints.get(region)!==alignment?undefined:alignment);
    for(let i=0;i<candidates.length;i++)for(let j=i+1;j<candidates.length;j++){
        if(++comparisons>32_768)return result;
        const first=candidates[i],second=candidates[j],a=first.bbox,b=second.bbox;
        const small=Math.min(a.y1-a.y0,b.y1-b.y0),gap=Math.max(a.y0,b.y0)-Math.min(a.y1,b.y1);
        if(gap<0||gap>small*2.5||Math.max(a.y1-a.y0,b.y1-b.y0)>small*2
            ||Math.min(a.x1,b.x1)-Math.max(a.x0,b.x0)<Math.min(a.x1-a.x0,b.x1-b.x0)*.75)continue;
        const left=Math.abs(a.x0-b.x0),right=Math.abs(a.x1-b.x1),center=Math.abs(a.x0+a.x1-b.x0-b.x1)/2;
        const alignment=left<=small*.15&&right>=small*1.5&&center>=small*.75?'left'
            :right<=small*.15&&left>=small*1.5&&center>=small*.75?'right':undefined;
        if(!alignment)continue;
        const envelope={x0:Math.min(a.x0,b.x0),y0:Math.min(a.y0,b.y0),x1:Math.max(a.x1,b.x1),y1:Math.max(a.y1,b.y1)};
        let blocked=false;
        for(const other of regions){
            if(++comparisons>32_768)return result;
            if(other!==first&&other!==second&&intersects(other.bbox,envelope)){blocked=true;break;}
        }
        if(!blocked){add(first,alignment);add(second,alignment);}
    }
    for(const [region,alignment] of hints)if(alignment)result.set(region,alignment);
    return result;
}

type NormalAlignment='left'|'center'|'right';
type Rgb=readonly [number,number,number];
const MAX_NORMAL_REGIONS=4096;
const MAX_NORMAL_COMPARISONS=32_768;
const MAX_NORMAL_PIXEL_SCANS=1_000_000;

const lineHeight=(region:ImageTextRegion)=>typeof region.fontSize==='number'&&Number.isFinite(region.fontSize)&&region.fontSize>0
    ?region.fontSize
    :region.bbox.y1-region.bbox.y0;
const isFiniteBox=(b:Box)=>Boolean(b)&&[b.x0,b.y0,b.x1,b.y1].every(Number.isFinite)&&b.x1>b.x0&&b.y1>b.y0;
const maxChannelDiff=(pixels:Uint8ClampedArray,offset:number,rgb:Rgb)=>Math.max(
    Math.abs(pixels[offset]-rgb[0]),
    Math.abs(pixels[offset+1]-rgb[1]),
    Math.abs(pixels[offset+2]-rgb[2]),
);

function groupBoxesIntoRows(boxes:readonly Box[]):Box[] {
    const sorted=boxes.map(b=>({x0:b.x0,y0:b.y0,x1:b.x1,y1:b.y1})).sort((a,b)=>a.y0-b.y0||a.x0-b.x0);
    const rows:Box[]=[];
    for(const box of sorted){
        const boxH=box.y1-box.y0;
        const target=rows.find(row=>Math.min(row.y1,box.y1)-Math.max(row.y0,box.y0)>=Math.min(row.y1-row.y0,boxH)*.5);
        if(target){
            target.x0=Math.min(target.x0,box.x0);
            target.y0=Math.min(target.y0,box.y0);
            target.x1=Math.max(target.x1,box.x1);
            target.y1=Math.max(target.y1,box.y1);
        }else{
            rows.push(box);
        }
    }
    return rows;
}

/** 仅当合并段落包含至少两个物理行且左/右/中心离散度近乎完全一致时返回 true，供普通图对齐提示复核。 */
export function isAmbiguousEqualWidthParagraph(region:ImageTextRegion):boolean {
    if(!region||!Array.isArray(region.sourceBoxes)||region.sourceBoxes.length<2||!region.sourceBoxes.every(isFiniteBox))return false;
    const rows=groupBoxesIntoRows(region.sourceBoxes);
    if(rows.length<2)return false;
    let minL=Infinity,maxL=-Infinity,minR=Infinity,maxR=-Infinity,minC=Infinity,maxC=-Infinity,minH=Infinity;
    for(const row of rows){
        const h=row.y1-row.y0,cx=(row.x0+row.x1)/2;
        if(row.x0<minL)minL=row.x0;
        if(row.x0>maxL)maxL=row.x0;
        if(row.x1<minR)minR=row.x1;
        if(row.x1>maxR)maxR=row.x1;
        if(cx<minC)minC=cx;
        if(cx>maxC)maxC=cx;
        if(h<minH)minH=h;
    }
    const dL=maxL-minL,dR=maxR-minR,dC=maxC-minC;
    const tol=minH*.8,margin=Math.max(2,minH*.15);
    return dL<=tol&&dR<=tol&&dC<=tol&&Math.abs(dL-dR)<margin&&dC<=margin;
}

function sampleLocalBg(pixels:Uint8ClampedArray,width:number,bbox:Box):Rgb|undefined {
    const bx0=Math.floor(bbox.x0),bx1=Math.ceil(bbox.x1);
    const yMid=Math.floor((bbox.y0+bbox.y1)/2);
    for(const dx of [2,1]){
        const lx=bx0-dx,rx=bx1+dx-1;
        if(lx<0||rx>=width)continue;
        const lOff=(yMid*width+lx)*4,rOff=(yMid*width+rx)*4;
        if(pixels[lOff+3]!==255||pixels[rOff+3]!==255)continue;
        if(pixelL1(pixels,rOff,pixels[lOff],pixels[lOff+1],pixels[lOff+2])>14)continue;
        return [
            Math.round((pixels[lOff]+pixels[rOff])/2),
            Math.round((pixels[lOff+1]+pixels[rOff+1])/2),
            Math.round((pixels[lOff+2]+pixels[rOff+2])/2),
        ];
    }
    return;
}

function hasCenteredIconAbove(
    region:ImageTextRegion,
    regions:readonly ImageTextRegion[],
    pixels:Uint8ClampedArray,
    width:number,
    consumePixels:(count:number)=>boolean,
):boolean {
    const {bbox}=region;
    const bg=sampleLocalBg(pixels,width,bbox);
    if(!bg)return false;
    const bx0=Math.floor(bbox.x0),bx1=Math.ceil(bbox.x1),by0=Math.floor(bbox.y0);
    const boxW=bbox.x1-bbox.x0,boxH=bbox.y1-bbox.y0;
    const scanX0=Math.max(0,bx0-20),scanX1=Math.min(width,bx1+20),scanW=scanX1-scanX0;
    const startY=by0-2,minSearchY=Math.max(0,startY-Math.max(40,Math.round(boxH*2.5))+1);
    const isGraphic=(y:number,x:number)=>{
        const p=(y*width+x)*4;
        return pixels[p+3]===255&&maxChannelDiff(pixels,p,bg)>=35;
    };
    const isClean=(y:number,x:number)=>{
        const p=(y*width+x)*4;
        return pixels[p+3]===255&&maxChannelDiff(pixels,p,bg)<=18;
    };
    const scanRow=(y:number):readonly [number,number]|undefined=>{
        let rowX0=scanX1,rowX1=scanX0;
        for(let x=scanX0;x<scanX1;x++){
            if(isGraphic(y,x)){
                if(x<rowX0)rowX0=x;
                rowX1=x+1;
            }
        }
        return rowX1>rowX0?[rowX0,rowX1]:undefined;
    };
    let iy1=-1,iy0=-1,ix0=scanX1,ix1=scanX0;
    for(let y=startY;y>=minSearchY;y--){
        if(!consumePixels(scanW))return false;
        const span=scanRow(y);
        if(span){
            iy1=y+1;iy0=y;[ix0,ix1]=span;
            break;
        }
    }
    if(iy1<0)return false;
    // 允许扫描到 iy1-121 以明确识别并拒绝超过 120px 的大图或色块。
    const minIconY=Math.max(0,iy1-121);
    let cleanRows=0;
    for(let y=iy0-1;y>=minIconY;y--){
        if(!consumePixels(scanW))return false;
        const span=scanRow(y);
        if(span){
            cleanRows=0;iy0=y;
            if(span[0]<ix0)ix0=span[0];
            if(span[1]>ix1)ix1=span[1];
        }else if(++cleanRows>=4){
            break;
        }
    }
    const iconW=ix1-ix0,iconH=iy1-iy0;
    if(iconW<16||iconW>Math.max(120,boxW*1.4)||iconH<16||iconH>120)return false;
    const vGap=bbox.y0-iy1;
    if(vGap<2||vGap>Math.max(36,boxH*2.2))return false;
    const iconBox:Box={x0:ix0,y0:iy0,x1:ix1,y1:iy1};
    if(regions.some(other=>other!==region&&intersects(other.bbox,iconBox)))return false;
    const leftX=Math.max(0,ix0-2),rightX=Math.min(width-1,ix1+1),topY=Math.max(0,iy0-2);
    const topSpan=rightX-leftX+1;
    if(!consumePixels(iconH*2+topSpan))return false;
    let leftClean=0,rightClean=0,topClean=0;
    for(let y=iy0;y<iy1;y++){
        if(isClean(y,leftX))leftClean++;
        if(isClean(y,rightX))rightClean++;
    }
    for(let x=leftX;x<=rightX;x++){
        if(isClean(topY,x))topClean++;
    }
    if(leftClean<iconH*.85||rightClean<iconH*.85||topClean<topSpan*.85)return false;
    return Math.abs((ix0+ix1)/2-(bbox.x0+bbox.x1)/2)<=Math.max(4,boxH*.25);
}

function hasPageCenteredBackdropAndInk(
    bbox:Box,
    pixels:Uint8ClampedArray,
    width:number,
    consumePixels:(count:number)=>boolean,
):boolean {
    const bg=sampleLocalBg(pixels,width,bbox);
    if(!bg)return false;
    const yMid=Math.floor((bbox.y0+bbox.y1)/2);
    const lEnd=Math.floor(bbox.x0)-4,rStart=Math.ceil(bbox.x1)+4,rEnd=width-12;
    const lLen=lEnd-12,rLen=rEnd-rStart;
    if(!consumePixels(lLen+rLen))return false;
    let lClean=0,rClean=0;
    for(let x=12;x<lEnd;x++){
        const p=(yMid*width+x)*4;
        if(pixels[p+3]===255&&maxChannelDiff(pixels,p,bg)<=18)lClean++;
    }
    for(let x=rStart;x<rEnd;x++){
        const p=(yMid*width+x)*4;
        if(pixels[p+3]===255&&maxChannelDiff(pixels,p,bg)<=18)rClean++;
    }
    if(lClean<lLen*.9||rClean<rLen*.9)return false;
    const bx0=Math.floor(bbox.x0),bx1=Math.ceil(bbox.x1),by0=Math.floor(bbox.y0),by1=Math.ceil(bbox.y1);
    const needed=Math.max(6,bbox.y1-bbox.y0);
    let ink=0;
    for(let y=by0;y<by1;y++){
        if(!consumePixels(bx1-bx0))return false;
        for(let x=bx0;x<bx1;x++){
            const p=(y*width+x)*4;
            if(pixels[p+3]===255&&maxChannelDiff(pixels,p,bg)>=36&&++ink>=needed)return true;
        }
    }
    return false;
}

/** 综合单行容器、堆叠列轴线、图标上方标题、页中独立标题与堆叠传播五类信号推导普通图片水平对齐。 */
export function inferNormalImageAlignments(
    regions:readonly ImageTextRegion[],
    width:number,
    height:number,
    pixels?:Uint8ClampedArray,
):Map<ImageTextRegion,NormalAlignment> {
    const result=new Map<ImageTextRegion,NormalAlignment>();
    if(![width,height].every(n=>Number.isSafeInteger(n)&&n>0&&n<=8192)||width*height>16_777_216
        ||regions.length>MAX_NORMAL_REGIONS||regions.some(r=>!r||!valid(r.bbox,width,height))
        ||(pixels!==undefined&&pixels.length<width*height*4))return result;
    const horizontal=regions.filter(r=>!r.guardOnly&&!r.vertical&&!r.quarterTurn);
    let comparisons=0,pixelOps=0;
    const consumePixels=(count:number)=>{
        if(pixelOps+count>MAX_NORMAL_PIXEL_SCANS)return false;
        pixelOps+=count;
        return true;
    };
    const isBlocked=(first:ImageTextRegion,second:ImageTextRegion,envelope:Box):boolean|'budget'=>{
        for(const other of regions){
            if(++comparisons>MAX_NORMAL_COMPARISONS)return 'budget';
            if(other!==first&&other!==second&&intersects(other.bbox,envelope))return true;
        }
        return false;
    };

    // Signal B：先计算堆叠列轴线投票（center / left / right），冲突票互相抵消。
    const signalBVotes=new Map<ImageTextRegion,NormalAlignment|undefined>();
    const addVote=(region:ImageTextRegion,alignment:NormalAlignment)=>{
        signalBVotes.set(region,signalBVotes.has(region)&&signalBVotes.get(region)!==alignment?undefined:alignment);
    };
    for(let i=0;i<horizontal.length;i++)for(let j=i+1;j<horizontal.length;j++){
        if(++comparisons>MAX_NORMAL_COMPARISONS)return new Map();
        const first=horizontal[i],second=horizontal[j],a=first.bbox,b=second.bbox;
        const hA=lineHeight(first),hB=lineHeight(second),small=Math.min(hA,hB),maxH=Math.max(hA,hB);
        if(maxH>small*3.2)continue;
        const gap=Math.max(a.y0,b.y0)-Math.min(a.y1,b.y1);
        if(gap<-small*.15||gap>Math.max(small*3.5,96))continue;
        const wA=a.x1-a.x0,wB=b.x1-b.x0;
        if(Math.min(a.x1,b.x1)-Math.max(a.x0,b.x0)<Math.min(wA,wB)*.5)continue;
        const widthDiff=Math.abs(wA-wB);
        if(widthDiff<Math.max(12,small*.75))continue;
        const dL=Math.abs(a.x0-b.x0),dR=Math.abs(a.x1-b.x1),dC=Math.abs(a.x0+a.x1-b.x0-b.x1)/2;
        const alignment:NormalAlignment|undefined=
            dC<=Math.max(4,small*.25)&&dL>=widthDiff*.35&&dR>=widthDiff*.35?'center'
            :dL<=Math.max(3,small*.2)&&dR>=widthDiff*.7?'left'
            :dR<=Math.max(3,small*.2)&&dL>=widthDiff*.7?'right':undefined;
        if(!alignment)continue;
        const envelope:Box={x0:Math.min(a.x0,b.x0),y0:Math.min(a.y0,b.y0),x1:Math.max(a.x1,b.x1),y1:Math.max(a.y1,b.y1)};
        const blocked=isBlocked(first,second,envelope);
        if(blocked==='budget')return new Map();
        if(!blocked){addVote(first,alignment);addVote(second,alignment);}
    }
    for(const [region,alignment] of signalBVotes)if(alignment)result.set(region,alignment);

    if(pixels){
        // Signal A：闭合对称胶囊/控件优先标为居中。
        for(const region of horizontal){
            const boxW=region.bbox.x1-region.bbox.x0,boxH=region.bbox.y1-region.bbox.y0;
            const isSingle=(!region.sourceBoxes||groupBoxesIntoRows(region.sourceBoxes).length<=1)&&boxW>=4&&boxH>=6&&boxH<=80;
            const est=Math.ceil(boxW*boxH)+1824;
            if(isSingle&&consumePixels(est)&&detectImageSingleLineAlignment(pixels,width,height,region.bbox)==='center'){
                result.set(region,'center');
            }
        }
        // Signal C：独立图标正下方的说明文字。
        for(const region of horizontal){
            if(result.get(region)==='center')continue;
            const vote=signalBVotes.get(region);
            if(vote==='left'||vote==='right')continue;
            if(hasCenteredIconAbove(region,regions,pixels,width,consumePixels)){
                result.set(region,'center');
            }
        }
        // Signal D：大图上左右留白对称且有真实墨迹的页中独立标题。
        if(width>=300&&height>=200){
            const minMargin=Math.max(40,width*.08),pageCenter=width/2,centerTol=Math.max(4,width*.015);
            for(const region of horizontal){
                if(result.get(region)==='center')continue;
                const vote=signalBVotes.get(region);
                if(vote==='left'||vote==='right')continue;
                const {bbox}=region;
                if(bbox.x0<minMargin||width-bbox.x1<minMargin||Math.abs((bbox.x0+bbox.x1)/2-pageCenter)>centerTol)continue;
                let hasPeer=false;
                for(const other of regions){
                    if(other===region)continue;
                    if(++comparisons>MAX_NORMAL_COMPARISONS)return new Map();
                    const minH=Math.min(bbox.y1-bbox.y0,other.bbox.y1-other.bbox.y0);
                    if(Math.min(bbox.y1,other.bbox.y1)-Math.max(bbox.y0,other.bbox.y0)>=minH*.35){
                        hasPeer=true;
                        break;
                    }
                }
                if(!hasPeer&&hasPageCenteredBackdropAndInk(bbox,pixels,width,consumePixels)){
                    result.set(region,'center');
                }
            }
        }
    }

    // Signal E：沿同中心轴上下堆叠的多行迭代传播居中提示。
    const queue:ImageTextRegion[]=[],queued=new Set<ImageTextRegion>();
    for(const region of horizontal){
        if(result.get(region)==='center'||region.textAlign==='center'){
            queue.push(region);
            queued.add(region);
        }
    }
    while(queue.length>0){
        const anchor=queue.shift()!,a=anchor.bbox;
        const hA=lineHeight(anchor),wA=a.x1-a.x0,cxA=(a.x0+a.x1)/2;
        for(const candidate of horizontal){
            if(candidate===anchor||result.get(candidate)==='center'||queued.has(candidate))continue;
            const vote=signalBVotes.get(candidate);
            if(vote==='left'||vote==='right')continue;
            if(++comparisons>MAX_NORMAL_COMPARISONS)return new Map();
            const b=candidate.bbox,hB=lineHeight(candidate),wB=b.x1-b.x0,cxB=(b.x0+b.x1)/2;
            const small=Math.min(hA,hB);
            const gap=Math.max(a.y0,b.y0)-Math.min(a.y1,b.y1);
            if(gap<-small*.15||gap>small*2.2)continue;
            if(Math.min(a.x1,b.x1)-Math.max(a.x0,b.x0)<Math.min(wA,wB)*.5)continue;
            if(Math.abs(cxA-cxB)>Math.max(4,small*.25))continue;
            const envelope:Box={x0:Math.min(a.x0,b.x0),y0:Math.min(a.y0,b.y0),x1:Math.max(a.x1,b.x1),y1:Math.max(a.y1,b.y1)};
            const blocked=isBlocked(anchor,candidate,envelope);
            if(blocked==='budget')return new Map();
            if(!blocked){
                result.set(candidate,'center');
                queue.push(candidate);
                queued.add(candidate);
            }
        }
    }
    return result;
}

