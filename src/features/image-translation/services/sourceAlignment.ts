/**
 * @file src/features/image-translation/services/sourceAlignment.ts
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
