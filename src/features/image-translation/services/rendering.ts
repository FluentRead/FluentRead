/**
 * @file src/features/image-translation/services/rendering.ts
 * 文件职责：采样 OCR 框周边背景并在有限图片区域中排版、绘制完整译文，避免混合语言空格损坏、强制横向压缩和行数截断。
 * 主要内容：按周长用 12 位量化整数色阶聚类主色，但返回桶内真实颜色均值，避免纯色修补的固定色差与字符串分配；使用 256 项 sRGB 线性查找表计算亮度并接受高饱和 UI 按钮上的合法白字，依据对比度选择文字颜色；按单词与真实字素边界换行，无字素分割器时仅在已知安全的空格边界分开复杂词组；每次排版有界复用同字号测宽和字素分割，单个源行按参考字体的宽度与墨迹高度一致性估计尺度，单行放宽非 Arial UI 字体宽比悬崖并按实测墨高估计，多行仍保持严格一致；提供普通图同栏/同行兄弟 UI 行的字号协调以抑制短词放大并保留标题层级；按实际回退字体的墨迹、描边和基线适配上下边界，单行不重复扣除完整行高，保留正文对齐及字号上限并隔离 Canvas 状态。
 * 模块边界：颜色和排版算法无浏览器副作用；绘制函数仅操作调用方传入的 Canvas context，不读取配置、不请求翻译、不修补背景或修改宿主图片元素。
 * 原色与余量：接收调用方已验证的前景色与可选细对比描边，并提供局部RGB对比度、合法源字色核验与单行实际高度度量；描边仍在原布局留量之内，这些度量本身不授予新增像素或清字权限。
 * 行缘标点：在既有词界及可证明的字素边界上绑定开闭标点与日文行首禁排字符；长词拆分后重新绑定，保留显式换行和完整正文，不以删字或越框解决孤立标点。
 * 短末行：仅对有界短段落进行五次以内的行宽平衡，使用浏览器词边界与原字素/标点边界的交集，保留字号、行数和完整词；候选须重新通过实际墨迹高度及宽度检查，不扩大清字或绘字范围。
 * 段落行距：合并横排多行段落提供 `preferredLineHeight` 时，在已适配字号与高度盈余范围内 O(1) 平滑舒展多行行距（上限 1.62 倍字号且不超过源行距），译文更长时自动回退至紧凑 1.18 倍而不压缩字号。
 * 原字尺度与位置：优先使用同帧观察到的逐行墨迹，独立核对原文字的参考宽度与字高；多行要求独立上下排列、相近字高及宽度区间同时吻合，未知断行空格不能人为提高字号。采用实测尺度时也保留墨迹位置，按源边线和垂直中心放置完整译文并夹紧到原绘字框；不改源框、字体族、字重、裁剪或修补范围。透视和混合字号无法一致解释时沿用原路径。
 * 倾斜译文：源方向须与原文字尺度分别核对；真实回退字形和描边旋转后仍须完整位于原框内，同行数参考源行距，只作最小整体平移。既有透明避让计划或缺失指标保持原布局，不新增清字权限。
 * 完整字形预检：复用绘字的实际字体、对齐、源墨迹锚点及倾角变换，在共享度量预算内检查描边与抗锯齿足迹，并可返回水平排版结果供紧邻的同步绘字直接复用；不绘字、不授权原图修补。
 * 照片选色：根据排版完成后的逐行字形落点采样已修补像素。样点透明、指标不可靠或预算用尽时采用既有字色和描边。
 */
import type {OcrLine} from '@/src/shared/image/types';
import type {ImageSourceTypographyGeometry} from './sourceTypographyGeometry';
import {createImageTypographyPlane} from './sourceTypographyPlane';
import type {ImageTranslationTextLayout,ImageTextLayoutConstraints} from './textLayoutTypes';
export type {ImageTranslationTextLayout,ImageTextLayoutConstraints} from './textLayoutTypes';
import type {ImageTextRegion} from '../paragraphs';
import {isSpaceGraphemeExtension, isSpaceGraphemePrepend} from '../graphemeSpaceData';
import {getImageTextDirection} from '../textBoundary';
import {bindImageTextPunctuation} from './imageTextPunctuation';
import {IMAGE_TEXT_FONT} from './imageTextFont';
import {drawVerticalCjkText, layoutVerticalCjkText, shouldRenderVerticalCjk} from './typographyCore';
export {getImageTextDirection} from '../textBoundary';

/** 从 OCR 框外围采样主色 RGB，忽略透明像素且合并相邻 16 级量化桶，消除 239/240 等色阶边界分裂。 */
export function getImageTextBackgroundRgb(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    imageHeight: number,
    bbox: OcrLine['bbox'],
): [number, number, number] {
    if (!Number.isSafeInteger(imageWidth) || !Number.isSafeInteger(imageHeight)
        || ![bbox.x0, bbox.y0, bbox.x1, bbox.y1].every(Number.isFinite)
        || imageWidth <= 0 || imageHeight <= 0 || pixels.length < imageWidth * imageHeight * 4) {
        return [255, 255, 255];
    }
    const x0 = Math.max(0, Math.min(imageWidth, Math.floor(bbox.x0)));
    const y0 = Math.max(0, Math.min(imageHeight, Math.floor(bbox.y0)));
    const x1 = Math.max(x0, Math.min(imageWidth, Math.ceil(bbox.x1)));
    const y1 = Math.max(y0, Math.min(imageHeight, Math.ceil(bbox.y1)));
    const binIndex = new Map<number, number>();
    const binKeys: number[] = [];
    const sumR: number[] = [];
    const sumG: number[] = [];
    const sumB: number[] = [];
    const counts: number[] = [];
    let lastKey = -1, lastIdx = -1;
    const sample = (x: number, y: number) => {
        const offset = (y * imageWidth + x) * 4;
        if (pixels[offset + 3] < 128) return;
        const r = pixels[offset], g = pixels[offset + 1], b = pixels[offset + 2];
        const key = ((r & 0xf0) << 4) | (g & 0xf0) | (b >>> 4);
        let idx = key === lastKey ? lastIdx : binIndex.get(key);
        if (idx === undefined) {
            idx = binKeys.length;
            binIndex.set(key, idx);
            binKeys.push(key);
            sumR.push(r);
            sumG.push(g);
            sumB.push(b);
            counts.push(1);
        } else {
            sumR[idx] += r;
            sumG[idx] += g;
            sumB[idx] += b;
            counts[idx]++;
        }
        lastKey = key;
        lastIdx = idx;
    };
    const left = Math.max(0, x0 - 4);
    const right = Math.min(imageWidth, x1 + 4);
    const top = Math.max(0, y0 - 4);
    const bottom = Math.min(imageHeight, y1 + 4);
    for (let y = top; y < bottom; y += 1) {
        if (y < y0 || y >= y1) {
            for (let x = left; x < right; x += 1) sample(x, y);
        } else {
            for (let x = left; x < x0; x += 1) sample(x, y);
            for (let x = x1; x < right; x += 1) sample(x, y);
        }
    }
    const totalBins = binKeys.length;
    if (totalBins === 0) return [255, 255, 255];
    if (totalBins === 1) {
        const c = counts[0];
        return [Math.round(sumR[0] / c), Math.round(sumG[0] / c), Math.round(sumB[0] / c)];
    }
    // 合并相邻 3×3×3 量化桶内色差温和的样本，避免如 #efefef±1 跨 239/240 边界分裂而输给小块深色边框。
    let bestCount = 0, bestR = 255, bestG = 255, bestB = 255;
    for (let i = 0; i < totalBins; i++) {
        const key = binKeys[i];
        const br = key >>> 8, bg = (key >>> 4) & 15, bb = key & 15;
        const meanR = sumR[i] / counts[i], meanG = sumG[i] / counts[i], meanB = sumB[i] / counts[i];
        let clusterCount = counts[i], clusterR = sumR[i], clusterG = sumG[i], clusterB = sumB[i];
        for (let dr = -1; dr <= 1; dr++) {
            const nr = br + dr;
            if (nr < 0 || nr > 15) continue;
            for (let dg = -1; dg <= 1; dg++) {
                const ng = bg + dg;
                if (ng < 0 || ng > 15) continue;
                for (let db = -1; db <= 1; db++) {
                    if (dr === 0 && dg === 0 && db === 0) continue;
                    const nb = bb + db;
                    if (nb < 0 || nb > 15) continue;
                    const neighbor = binIndex.get((nr << 8) | (ng << 4) | nb);
                    if (neighbor === undefined) continue;
                    const nc = counts[neighbor];
                    if (Math.abs(sumR[neighbor] / nc - meanR) <= 16
                        && Math.abs(sumG[neighbor] / nc - meanG) <= 16
                        && Math.abs(sumB[neighbor] / nc - meanB) <= 16) {
                        clusterCount += nc;
                        clusterR += sumR[neighbor];
                        clusterG += sumG[neighbor];
                        clusterB += sumB[neighbor];
                    }
                }
            }
        }
        if (clusterCount > bestCount) {
            bestCount = clusterCount;
            bestR = Math.round(clusterR / clusterCount);
            bestG = Math.round(clusterG / clusterCount);
            bestB = Math.round(clusterB / clusterCount);
        }
    }
    return [bestR, bestG, bestB];
}

/** 从 OCR 框外围采样主色，忽略透明像素且不遍历框内面积。 */
export function getImageTextBackgroundColor(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    imageHeight: number,
    bbox: OcrLine['bbox'],
): string {
    const [r, g, b] = getImageTextBackgroundRgb(pixels, imageWidth, imageHeight, bbox);
    return `rgb(${r},${g},${b})`;
}

const SRGB_LINEAR_LUT = new Float64Array(256);
for (let channel = 0; channel < 256; channel++) {
    const value = channel / 255;
    SRGB_LINEAR_LUT[channel] = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function srgbToLinear(channel: number): number {
    const clamped = Math.max(0, Math.min(255, channel));
    const rounded = Math.round(clamped);
    if (clamped === rounded) return SRGB_LINEAR_LUT[rounded];
    const value = clamped / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** 标量 RGB 相对亮度计算，整数通道零分配直查 256 项线性表。 */
export function getImageRgbLuminanceValues(red: number, green: number, blue: number): number {
    return srgbToLinear(red) * 0.2126 + srgbToLinear(green) * 0.7152 + srgbToLinear(blue) * 0.0722;
}

function relativeLuminance(channels: readonly number[]): number {
    return getImageRgbLuminanceValues(channels[0], channels[1], channels[2]);
}

/** 同一源色可预先计算亮度，避免渐变观察重复对前景执行幂运算。 */
export {relativeLuminance as getImageRgbLuminance};

/** 仅比较不透明 RGB 的相对亮度，不把这一个局部数值当作整页可访问性结论。 */
export function getImageRgbContrast(foreground:readonly number[],background:readonly number[]):number {
    const a=relativeLuminance(foreground),b=relativeLuminance(background);
    return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
}

/** 校验源字色与底色对比度；饱和彩色 UI 按钮白字与高饱和彩色强调文字（绿链/橙标等）按控件对比门槛保留原色。 */
export function isAcceptableImageSourceInk(ink: readonly number[], background: readonly number[]): boolean {
    const inkLuminance = relativeLuminance(ink), bgLuminance = relativeLuminance(background);
    const contrast = (Math.max(inkLuminance, bgLuminance) + 0.05) / (Math.min(inkLuminance, bgLuminance) + 0.05);
    if (contrast >= 4.5) return true;
    const bgChroma = Math.max(background[0], background[1], background[2])
        - Math.min(background[0], background[1], background[2]);
    if (inkLuminance >= 0.72 && bgChroma >= 45 && contrast >= (bgChroma >= 100 ? 1.55 : 2.6)) return true;
    const inkChroma = Math.max(ink[0], ink[1], ink[2]) - Math.min(ink[0], ink[1], ink[2]);
    return inkChroma >= 60 && contrast >= 2.5;
}

const DARK_TEXT = '#111827', LIGHT_TEXT = '#ffffff';
const DARK_TEXT_LUMINANCE = relativeLuminance([17, 24, 39]);

/** 选择与背景对比度较高的深色或白色；饱和彩色控件底色（含高亮绿按钮）满足门槛时保留浅色字。 */
export function getImageTextColor(backgroundColor: string): string {
    const channels = backgroundColor.match(/\d+(?:\.\d+)?/g)?.map(Number);
    const rgb = channels && channels.length >= 3 ? channels : [255, 255, 255];
    const luminance = getImageRgbLuminanceValues(rgb[0], rgb[1], rgb[2]);
    const darkContrast = (Math.max(luminance, DARK_TEXT_LUMINANCE) + 0.05) / (Math.min(luminance, DARK_TEXT_LUMINANCE) + 0.05);
    const lightContrast = 1.05 / (luminance + 0.05);
    const chroma = Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]);
    if (chroma >= 80 && lightContrast >= (chroma >= 120 ? 1.65 : 2.8)) return LIGHT_TEXT;
    return darkContrast >= lightContrast ? DARK_TEXT : LIGHT_TEXT;
}

export interface ImageTextBackground {
    pixels: Uint8ClampedArray;
    width: number;
    height: number;
    remaining: number;
}

const DARK_TEXT_LIMIT = (DARK_TEXT_LUMINANCE + .05) * 3 - .05;
const LIGHT_TEXT_LIMIT = 1.05 / 3 - .05;
const SATURATED_LIGHT_TEXT_LIMIT = 1.05 / 2.8 - .05;
const VIVID_LIGHT_TEXT_LIMIT = 1.05 / 1.65 - .05;
const TEXT_COLOR_COLUMNS = 8, TEXT_COLOR_ROWS = 4;
const TEXT_COLOR_SAMPLES = TEXT_COLOR_COLUMNS * TEXT_COLOR_ROWS;

function sampleImageTextStyle(image: ImageTextBackground, ink: OcrLine['bbox'], clip: OcrLine['bbox'],
    transform: readonly number[] | undefined, fallback: string): {fill: string; outline?: string} | undefined {
    const inkWidth = ink.x1 - ink.x0, inkHeight = ink.y1 - ink.y0;
    if (!(inkWidth > 0 && inkHeight > 0) || !Number.isFinite(inkWidth + inkHeight)) return;
    const left = Math.max(0, clip.x0), right = Math.min(image.width, clip.x1);
    const top = Math.max(0, clip.y0), bottom = Math.min(image.height, clip.y1);
    let darkFailures = 0, lightFailures = 0;
    for (let row = 0; row < TEXT_COLOR_ROWS; row++) {
        const y = ink.y0 + (row + .5) * inkHeight / TEXT_COLOR_ROWS;
        for (let column = 0; column < TEXT_COLOR_COLUMNS; column++) {
            const x = ink.x0 + (column + .5) * inkWidth / TEXT_COLOR_COLUMNS;
            const px = transform ? transform[0] * x + transform[2] * y + transform[4] : x;
            const py = transform ? transform[1] * x + transform[3] * y + transform[5] : y;
            if (px < left || px >= right || py < top || py >= bottom) return;
            const offset = (Math.floor(py) * image.width + Math.floor(px)) * 4;
            if (image.pixels[offset + 3] !== 255) return;
            const r = image.pixels[offset], g = image.pixels[offset + 1], b = image.pixels[offset + 2];
            const value = getImageRgbLuminanceValues(r, g, b);
            const chroma = Math.max(r, g, b) - Math.min(r, g, b);
            if (value < DARK_TEXT_LIMIT) darkFailures++;
            const lightLimit = chroma >= 120 ? VIVID_LIGHT_TEXT_LIMIT : chroma >= 80 ? SATURATED_LIGHT_TEXT_LIMIT : LIGHT_TEXT_LIMIT;
            if (value > lightLimit) lightFailures++;
        }
    }
    // 少量明暗像素不触发换色；横跨不同底色时整行仍使用统一字色。
    let fill = fallback;
    if (darkFailures + 4 <= lightFailures) fill = DARK_TEXT;
    else if (lightFailures + 4 <= darkFailures) fill = LIGHT_TEXT;
    const failures = fill === DARK_TEXT ? darkFailures : lightFailures;
    if (failures < 4) return {fill};
    return {fill, outline: fill === DARK_TEXT ? LIGHT_TEXT : DARK_TEXT};
}

interface ImageSourceInkGeometry {width:number;height:number;count:number;bounds:OcrLine['bbox']}
export interface ImageSourceTextStyle {fontSize:number;inkBounds?:OcrLine['bbox'];orientation?:ImageSourceTypographyGeometry}
function imageSourceInkGeometry(line:ImageTextRegion,inkBoxes:readonly OcrLine['bbox'][]|undefined):ImageSourceInkGeometry|undefined {
    if(!inkBoxes?.length||inkBoxes.length>128||line.vertical||line.ruby?.length||line.guardOnly||line.numericUncertain
        ||line.text.length<3||line.text.length>256||/[\r\n]/u.test(line.text))return;
    const sources=line.sourceBoxes??[line.bbox];if(sources.length!==inkBoxes.length)return;
    const valid=(b:OcrLine['bbox']|undefined)=>b&&[b.x0,b.y0,b.x1,b.y1].every(Number.isFinite)&&b.x0>=0&&b.y0>=0&&b.x1>b.x0&&b.y1>b.y0;
    if(!valid(line.bbox))return;
    for(let i=0;i<inkBoxes.length;i++){
        const b=inkBoxes[i],s=sources[i];
        if(!valid(b)||!valid(s)||s.x0<line.bbox.x0||s.y0<line.bbox.y0||s.x1>line.bbox.x1||s.y1>line.bbox.y1
            ||b.x0<Math.floor(s.x0)-4||b.y0<Math.floor(s.y0)-4||b.x1>Math.ceil(s.x1)+4||b.y1>Math.ceil(s.y1)+4)return;
    }
    const rows=[...inkBoxes].sort((a,b)=>a.y0-b.y0||a.x0-b.x0);let width=0,height=0,small=Infinity,left=Infinity,right=0;
    for(let i=0;i<rows.length;i++){
        const b=rows[i],h=b.y1-b.y0;width+=b.x1-b.x0;height=Math.max(height,h);small=Math.min(small,h);left=Math.min(left,b.x0);right=Math.max(right,b.x1);
        if(i){const a=rows[i-1];if(a.y1>b.y0||Math.min(a.x1,b.x1)-Math.max(a.x0,b.x0)<Math.min(a.x1-a.x0,b.x1-b.x0)*.5)return;}
    }
    if(height>small*1.35)return;
    return {width,height,count:rows.length,bounds:{x0:left,y0:rows[0].y0,x1:right,y1:rows[rows.length-1].y1}};
}
function withImageSourceFontMetrics(context:CanvasRenderingContext2D,text:string,select:(metrics:TextMetrics,space:()=>number)=>number|undefined):number|undefined {
    context.save();
    try{
        context.font='400 100px Arial, sans-serif';context.textAlign='left';context.textBaseline='alphabetic';context.direction=getImageTextDirection(text);
        return select(context.measureText(text),()=>context.measureText(' ').width);
    }finally{context.restore();}
}
function estimateImageInkFontSize({width,height,count}:ImageSourceInkGeometry,metric:TextMetrics,measureSpace:()=>number):number|undefined {
    const inkWidth=metric.actualBoundingBoxLeft+metric.actualBoundingBoxRight,inkHeight=metric.actualBoundingBoxAscent+metric.actualBoundingBoxDescent;
    if(![inkWidth,inkHeight].every(value=>Number.isFinite(value)&&value>0))return;
    const space=count>1?measureSpace():0;if(!Number.isFinite(space)||space<0)return;
    const minimumWidth=inkWidth-space*(count-1);if(minimumWidth<=0)return;
    // 原合段可能插入空格或直接连接CJK；两种宽度边界都须支持同一尺度，不猜断行位置。
    const low=width/inkWidth*100,high=width/minimumWidth*100,byHeight=height/inkHeight*100,estimate=(low+high+byHeight*2)/4;
    const ratio=Math.max(low,high,byHeight)/Math.min(low,high,byHeight);
    if(ratio<=1.12&&estimate>=height*.8&&estimate<=height*2.5)return estimate;
    // 单行非 Arial UI 字体宽比常与参考字体相差 12%~35%；此时采用实测墨高避免跳回 1.2x 膨胀上限。
    if(count===1&&ratio<=1.35&&byHeight>=height*.8&&byHeight<=height*2.5)return byHeight;
}
/** 已验证源像素的字形尺度；参考字体须同时解释完整原文字的宽度和字高，不能只按空框缩放。 */
export function getImageSourceInkFontSize(context:CanvasRenderingContext2D,line:ImageTextRegion,inkBoxes:readonly OcrLine['bbox'][]|undefined):number|undefined {
    const geometry=imageSourceInkGeometry(line,inkBoxes);
    return geometry?withImageSourceFontMetrics(context,line.text,(metric,space)=>estimateImageInkFontSize(geometry,metric,space)):undefined;
}

/** 方向旁证与原文字尺度分别核对；一个投影像素的量化区间只能补偿已解释框高膨胀的旋转，不能给直立字形阶梯授予角度。 */
export function getImageSourceTypographyStyle(context:CanvasRenderingContext2D,line:ImageTextRegion,geometry:ImageSourceTypographyGeometry|undefined):ImageSourceTextStyle|undefined {
    if(!geometry||geometry.owner!==line||geometry.sourceText!==line.text||line.vertical||line.ruby?.length||line.guardOnly||line.numericUncertain)return;
    const b=line.bbox,g=geometry.bounds;
    if(!b||!g||![b.x0,b.y0,b.x1,b.y1,g.x0,g.y0,g.x1,g.y1,geometry.radians,geometry.originX,geometry.originY,geometry.width,geometry.height,geometry.heightGain].every(Number.isFinite)
        ||b.x1<=b.x0||b.y1<=b.y0||g.x1<=g.x0||g.y1<=g.y0||!Number.isInteger(geometry.count)||geometry.count<1||geometry.count>128
        ||geometry.count!==(line.sourceBoxes?.length??1)||Math.abs(geometry.radians)<Math.PI/120||Math.abs(geometry.radians)>Math.PI*14.5/180
        ||geometry.originX<b.x0-4||geometry.originX>b.x1+4||geometry.originY<b.y0-4||geometry.originY>b.y1+4)return;
    const limit=Math.hypot(b.x1-b.x0,b.y1-b.y0)+12,extent=Math.abs(Math.cos(geometry.radians))+Math.abs(Math.sin(geometry.radians));
    if(geometry.height<=extent||geometry.width<=extent*geometry.count||geometry.height>limit||geometry.width>limit*geometry.count||g.x1-g.x0>limit||g.y1-g.y0>limit
        ||(geometry.linePitch!==undefined&&(!Number.isFinite(geometry.linePitch)||geometry.linePitch<=0||geometry.count===1||geometry.linePitch>g.y1-g.y0)))return;
    const fontSize=withImageSourceFontMetrics(context,line.text,(metric,measureSpace)=>{
        const refWidth=metric.actualBoundingBoxLeft+metric.actualBoundingBoxRight,refHeight=metric.actualBoundingBoxAscent+metric.actualBoundingBoxDescent;
        if(![refWidth,refHeight].every(value=>Number.isFinite(value)&&value>0))return;
        const space=geometry.count>1?measureSpace():0;if(!Number.isFinite(space)||space<0)return;
        const minWidth=refWidth-space*(geometry.count-1);if(minWidth<=0)return;
        const pointLow=geometry.width/refWidth*100,pointHigh=geometry.width/minWidth*100,pointHeight=geometry.height/refHeight*100;
        const pointFits=Math.max(pointLow,pointHigh,pointHeight)<=Math.min(pointLow,pointHigh,pointHeight)*1.12;
        const lowWidth=(geometry.width-extent*geometry.count)/refWidth*100,highWidth=(geometry.width-extent*geometry.count)/minWidth*100,
            lowHeight=(geometry.height-extent)/refHeight*100;
        if(!pointFits&&(geometry.heightGain<extent||Math.max(highWidth,lowHeight)>Math.min(pointLow,pointHeight)*1.12))return;
        const estimate=(lowWidth+pointHigh+lowHeight+pointHeight)/4;
        return estimate>=geometry.height*.8&&estimate<=geometry.height*2.5?estimate:undefined;
    });
    return fontSize===undefined?undefined:{fontSize,orientation:geometry};
}

/** 普通图优先用已观察的源字形；缺失时仍按原规则核对单个横排物理行的宽高。
 * OCR 框不是字体行框；含下伸笔画的行不能仅因框更高就变成大字。未知字体形状、多行证据不足和长文本保留旧上限。
 * 这里只估计尺度，不声称识别字体族；最终译文仍须用设备实际回退字体的完整墨迹适配。
 */
export function getImageSourceFontLimit(context:CanvasRenderingContext2D,line:ImageTextRegion,inkBoxes?:readonly OcrLine['bbox'][]):number {
    return getImageSourceTextStyle(context,line,inkBoxes).fontSize;
}
/** 只有同一次字宽/字高核对采用实测尺度时，才把实测位置传给绘字；清字与裁剪仍使用原范围。 */
export function getImageSourceTextStyle(context:CanvasRenderingContext2D,line:ImageTextRegion,inkBoxes?:readonly OcrLine['bbox'][]):ImageSourceTextStyle {
    if(line.vertical)return {fontSize:Infinity};
    const b=line.bbox,height=b.y1-b.y0,width=b.x1-b.x0;
    const singleSource=!line.sourceBoxes||line.sourceBoxes.length===1;
    const rawFallback=(line.fontSize??height)*1.2;
    const fallback=singleSource&&Number.isFinite(width)&&width>0&&height>=width*2.2
        ?Math.min(rawFallback,width*.85):rawFallback;
    if(line.quarterTurn)return {
        fontSize:width*1.05,
        orientation:{owner:line,sourceText:line.text,radians:-line.quarterTurn*Math.PI/2,
            originX:(b.x0+b.x1)/2,originY:(b.y0+b.y1)/2,
            bounds:{x0:-height/2,y0:-width/2,x1:height/2,y1:width/2},
            width:height,height:width,count:1,heightGain:0},
    };
    const geometry=imageSourceInkGeometry(line,inkBoxes);
    const legacyEligible=!(line.sourceBoxes&&line.sourceBoxes.length!==1||line.ruby?.length||line.text.length<3||line.text.length>256||/[\r\n]/u.test(line.text)
        ||![width,height].every(value=>Number.isFinite(value)&&value>0));
    if(!geometry&&!legacyEligible)return {fontSize:fallback};
    let inkBounds:OcrLine['bbox']|undefined;
    // 新旧估计共用同一次原生指标；新证据不足时不重复measureText或改变旧路径的工作量。
    const fontSize=withImageSourceFontMetrics(context,line.text,(metrics,space)=>{
        if(geometry){const observed=estimateImageInkFontSize(geometry,metrics,space);if(observed!==undefined){inkBounds=geometry.bounds;return observed;}}
        if(!legacyEligible)return;
        const inkWidth=metrics.actualBoundingBoxLeft+metrics.actualBoundingBoxRight,
            inkHeight=metrics.actualBoundingBoxAscent+metrics.actualBoundingBoxDescent;
        if(![inkWidth,inkHeight].every(value=>Number.isFinite(value)&&value>0))return;
        const byWidth=width/inkWidth*100,byHeight=height/inkHeight*100,estimate=(byWidth+byHeight)/2;
        return Math.max(byWidth,byHeight)<=Math.min(byWidth,byHeight)*1.12&&estimate>=height*.8&&estimate<=height*2.5?estimate:undefined;
    })??fallback;
    return {fontSize,...(inkBounds?{inkBounds}:{})};
}

export interface ImageSiblingFontCandidate {
    bbox: OcrLine['bbox'];
    fontSize: number;
    effectiveFontSize?: number;
    inkHeight?: number;
    eligible?: boolean;
}

/** 协调普通网页图中同栏/同行且高度跨度受控的兄弟行字号上限，支持可选实测墨高与宽双栏表单并保留标题层级。 */
export function harmonizeImageSiblingFontSizes(items: readonly ImageSiblingFontCandidate[]): number[] {
    const result = items.map(item => item.fontSize);
    const indices: number[] = [];
    for (let i = 0; i < items.length; i++) {
        const item = items[i], b = item.bbox;
        if (item.eligible === false || !Number.isFinite(item.fontSize) || item.fontSize <= 0
            || !b || ![b.x0, b.y0, b.x1, b.y1].every(Number.isFinite) || b.x1 <= b.x0 || b.y1 <= b.y0) continue;
        indices.push(i);
    }
    if (indices.length < 2 || indices.length > 512) return result;
    const parent = indices.map((_, idx) => idx);
    const boxHeights = indices.map(i => items[i].bbox.y1 - items[i].bbox.y0);
    const boxCentersX = indices.map(i => (items[i].bbox.x0 + items[i].bbox.x1) / 2);
    const compMinH = [...boxHeights];
    const compMaxH = [...boxHeights];
    const inkHeights = indices.map(i => {
        const h = items[i].inkHeight;
        return h !== undefined && Number.isFinite(h) && h > 0 ? h : undefined;
    });
    const compHasInk = inkHeights.map(h => h !== undefined);
    const compMinInk = inkHeights.map(h => h ?? Infinity);
    const compMaxInk = inkHeights.map(h => h ?? 0);
    const find = (x: number): number => {
        while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
        return x;
    };
    let comparisons = 0;
    for (let a = 0; a < indices.length; a++) {
        const ba = items[indices[a]].bbox, ha = boxHeights[a], cxa = boxCentersX[a], inkA = inkHeights[a];
        for (let b = a + 1; b < indices.length; b++) {
            if (++comparisons > 65_536) return result;
            const bb = items[indices[b]].bbox, hb = boxHeights[b], inkB = inkHeights[b];
            const minH = Math.min(ha, hb), maxH = Math.max(ha, hb);
            const inkMatch = inkA !== undefined && inkB !== undefined && Math.max(inkA, inkB) <= Math.min(inkA, inkB) * 1.25;
            if (maxH > minH * 1.35 && !inkMatch) continue;
            const vOverlap = Math.min(ba.y1, bb.y1) - Math.max(ba.y0, bb.y0);
            const vGap = Math.max(ba.y0, bb.y0) - Math.min(ba.y1, bb.y1);
            const hGap = Math.max(ba.x0, bb.x0) - Math.min(ba.x1, bb.x1);
            const alignTol = Math.max(16, minH * 1.5);
            const leftAligned = Math.abs(ba.x0 - bb.x0) <= alignTol;
            const alignedCol = leftAligned || Math.abs(ba.x1 - bb.x1) <= alignTol || Math.abs(cxa - boxCentersX[b]) <= alignTol;
            const colLimit = leftAligned ? 1.35 : 1.2;
            const sameColumn = vGap >= -minH * 0.25 && vGap <= Math.max(120, minH * 8) && alignedCol && (maxH <= minH * colLimit || inkMatch);
            const rowOverlap = hGap <= Math.max(160, minH * 10) ? minH * 0.5 : minH * 0.6;
            const sameRow = hGap >= -minH * 0.25 && hGap <= Math.max(480, minH * 28) && vOverlap >= rowOverlap && (maxH <= minH * 1.25 || inkMatch);
            if (sameColumn || sameRow) {
                const ra = find(a), rb = find(b);
                if (ra !== rb) {
                    const nextMin = Math.min(compMinH[ra], compMinH[rb]);
                    const nextMax = Math.max(compMaxH[ra], compMaxH[rb]);
                    const nextHasInk = compHasInk[ra] && compHasInk[rb];
                    const nextMinInk = Math.min(compMinInk[ra], compMinInk[rb]);
                    const nextMaxInk = Math.max(compMaxInk[ra], compMaxInk[rb]);
                    const spanOk = nextMax <= nextMin * 1.35 || (nextHasInk && nextMaxInk <= nextMinInk * 1.25);
                    if (spanOk) {
                        parent[rb] = ra;
                        compMinH[ra] = nextMin;
                        compMaxH[ra] = nextMax;
                        compHasInk[ra] = nextHasInk;
                        compMinInk[ra] = nextMinInk;
                        compMaxInk[ra] = nextMaxInk;
                    }
                }
            }
        }
    }
    const groups = new Map<number, number[]>();
    for (let idx = 0; idx < indices.length; idx++) {
        const root = find(idx);
        let members = groups.get(root);
        if (!members) { members = []; groups.set(root, members); }
        members.push(indices[idx]);
    }
    for (const members of groups.values()) {
        if (members.length < 2) continue;
        const healthy: number[] = [];
        for (const index of members) {
            const item = items[index];
            const ref = item.effectiveFontSize !== undefined && Number.isFinite(item.effectiveFontSize) && item.effectiveFontSize > 0
                ? item.effectiveFontSize : item.fontSize;
            const boxH = item.bbox.y1 - item.bbox.y0;
            if (ref >= Math.max(9, boxH * 0.55)) healthy.push(ref);
        }
        if (healthy.length < 2) continue;
        healthy.sort((x, y) => x - y);
        const cap = healthy[Math.floor((healthy.length - 1) * 0.25)] * 1.12;
        for (const index of members) {
            if (result[index] > cap) result[index] = cap;
        }
    }
    return result;
}

/** 返回单行译文在指定字号下含真实墨迹、描边和两侧留白所需的最小绘制宽度。 */
export function getImageSingleLineWidth(context:CanvasRenderingContext2D,text:string,fontSize:number):number|undefined {
    if(!text.trim()||text.length>256||/[\r\n]/u.test(text)||!Number.isFinite(fontSize)||fontSize<=0)return;
    context.save();
    try{
        context.font=`400 ${fontSize}px ${IMAGE_TEXT_FONT}`;context.textAlign='left';context.textBaseline='alphabetic';context.direction=getImageTextDirection(text);
        const m=context.measureText(text),inkWidth=m.actualBoundingBoxLeft+m.actualBoundingBoxRight;
        if(!Number.isFinite(m.width)||!Number.isFinite(inkWidth)||inkWidth<=0)return;
        const stroke=Math.max(.35,fontSize*.06);
        return Math.ceil(Math.max(m.width,inkWidth)+stroke+6);
    }finally{context.restore();}
}

/** 只有整段可在当前宽度以源字号保持一行时，返回实际墨迹与描边所需的高度。 */
export function getImageSingleLineHeight(context:CanvasRenderingContext2D,text:string,width:number,fontSize:number):number|undefined {
    if(!text.trim()||text.length>256||/[\r\n]/u.test(text)||![width,fontSize].every(n=>Number.isFinite(n)&&n>0))return;
    context.save();
    try{
        context.font=`400 ${fontSize}px ${IMAGE_TEXT_FONT}`;context.textAlign='left';context.textBaseline='alphabetic';context.direction=getImageTextDirection(text);
        const m=context.measureText(text),inkWidth=m.actualBoundingBoxLeft+m.actualBoundingBoxRight,inkHeight=m.actualBoundingBoxAscent+m.actualBoundingBoxDescent;
        if(![m.width,inkWidth,inkHeight].every(Number.isFinite)||inkWidth<=0||inkHeight<=0)return;
        const stroke=Math.max(.35,fontSize*.06);
        if(Math.max(m.width,inkWidth)+stroke>width-Math.min(2,width*.03)*2)return;
        return Math.ceil(inkHeight+stroke+2);
    }finally{context.restore();}
}
// 补充平面汉字、假名与韩文 Jamo 要与英文分词，附着的组合标记和连接符仍属于前一字素。
const CJK_TOKENS = /\s+|[\uFF66-\uFF9D][\uFF9E\uFF9F](?:\p{Mark}|[\u200c\u200d])*|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\uff66-\uff9d\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af](?:\p{Mark}|[\u200c\u200d])*|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\uff66-\uff9d\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af]+/gu;
// 这些字符各自是完整字素：不含组合标记、连接符、韩文 Jamo、表情修饰符或 Prepend。
const SIMPLE_IMAGE_TEXT = /^[\s\x20-\x7e\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u2e80-\u9fff\uac00-\ud7a3\uff01-\uff9d]*$/u;
const IMAGE_TEXT_EXTEND = /[\p{Mark}\p{Grapheme_Extend}]/u;
const ImageSegmenter = Intl.Segmenter;
const graphemeSegmenter = typeof ImageSegmenter === 'function'
    ? new ImageSegmenter(undefined, { granularity: 'grapheme' }) : undefined;
let wordSegmenter: Intl.Segmenter | undefined;

function isSimpleImageText(text: string): boolean {
    return SIMPLE_IMAGE_TEXT.test(text) && !IMAGE_TEXT_EXTEND.test(text);
}

/** 缺少 Segmenter 时按固定 Unicode 17 属性，只在 ASCII 空格的安全两侧分开词组。 */
function fallbackTokens(paragraph: string): Array<string | null> {
    const words = paragraph.replace(/\s+/gu, ' ').split(' ');
    const result: Array<string | null> = [];
    let pending = words[0];
    for (let index = 1; index < words.length; index += 1) {
        const next = words[index];
        if (!isSpaceGraphemeExtension(next.codePointAt(0)!)) {
            // 只读末尾两个 UTF-16 单元，避免为查询 Prepend 展开整个词组。
            const last = pending.charCodeAt(pending.length - 1), before = pending.charCodeAt(pending.length - 2);
            const paired = last >= 0xDC00 && last <= 0xDFFF && before >= 0xD800 && before <= 0xDBFF;
            const previous = pending.codePointAt(pending.length - (paired ? 2 : 1))!;
            if (!isSpaceGraphemePrepend(previous)) {
                if (isSimpleImageText(pending)) {
                    for (const token of pending.match(CJK_TOKENS)!) result.push(token);
                } else result.push(pending);
                result.push(null);
            } else {
                // Prepend 与空格同属字素，保留在左词组；空格之后的真实边界仍可换行。
                result.push(pending + ' ');
            }
            pending = next;
        } else {
            // 例如泰/老挝语 SpacingMark 不是 GC=Mark，不能用“非 Mark”推断空格后可断。
            pending += ' ' + next;
        }
    }
    if (isSimpleImageText(pending)) {
        for (const token of pending.match(CJK_TOKENS)!) result.push(token);
    } else {
        result.push(pending);
    }
    return result;
}

function tokenize(paragraph: string): Array<string | null> {
    if (!graphemeSegmenter && !isSimpleImageText(paragraph)) return fallbackTokens(paragraph);
    const tokens = paragraph.match(CJK_TOKENS) || [];
    // 正则词界（包括空白两侧）可能位于字素内，使用分割器的实际边界合并；空白仍按原规则归一化。
    const mayCrossBoundary = tokens.length > 1 && graphemeSegmenter
        && !isSimpleImageText(paragraph);
    if (mayCrossBoundary && graphemeSegmenter) {
        const iterator = graphemeSegmenter.segment(paragraph)[Symbol.iterator]();
        const merged: string[] = [];
        let offset = 0;
        let end = 0;
        let pending = '';
        for (const token of tokens) {
            offset += token.length;
            while (end < offset) end += iterator.next().value!.segment.length;
            pending += token;
            if (offset === end) {
                merged.push(pending);
                pending = '';
            }
        }
        return merged.map(token => /^\s+$/u.test(token) ? null : token);
    }
    return tokens.map(token => /^\s+$/u.test(token) ? null : token);
}

/** 保留单词、显式换行和混排空格；过长单词才按字素拆分，不截断译文。 */
export function layoutImageTranslationText(
    text: string,
    width: number,
    height: number,
    measure: (text: string, fontSize: number) => number,
    maxFontSize = Infinity,
    measureInk?: (text: string, fontSize: number) => {ascent: number; descent: number},
    constraints?:ImageTextLayoutConstraints,
): ImageTranslationTextLayout {
    const normalized = text.replace(/\r\n?/g, '\n').trim();
    if (!normalized || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return { lines: [], fontSize: 0, lineHeight: 0 };
    }
    const paragraphs = normalized.split('\n').map(paragraph => paragraph.trim());
    const rawSegments = new Map<string, string[]>();
    const split = (token:string):string[]|undefined => {
        // 不模拟不完整的UAX29；缺少分割器时只拆已证明安全的简单文本。
        if(!graphemeSegmenter&&!isSimpleImageText(token))return;
        let parts=rawSegments.get(token);
        if(!parts){
            parts=graphemeSegmenter?Array.from(graphemeSegmenter.segment(token),part=>part.segment):Array.from(token);
            rawSegments.set(token,parts);
        }
        return parts;
    };
    const tokens = paragraphs.map(paragraph=>bindImageTextPunctuation(tokenize(paragraph),split));
    const segments = new Map<string, string[]>();
    let measuredSize = 0;
    const widths = new Map<string, number>();
    const textWidth = (value: string, size: number) => {
        if (size !== measuredSize) {
            widths.clear();
            measuredSize = size;
        }
        const cached = widths.get(value);
        if (cached !== undefined) return cached;
        const result = measure(value, size);
        // 缓存只属于本段和当前字号，长段落也不累积无限多中间字符串。
        if (widths.size >= 512) widths.delete(widths.keys().next().value!);
        widths.set(value, result);
        return result;
    };
    const lineSpacing = 1.18;
    const wrap = (fontSize: number, limit = width, sourceTokens = tokens, lineBudget = Infinity): ImageTranslationTextLayout => {
        const lines: string[] = [];
        for (const paragraph of sourceTokens) {
            let current = '';
            let space = '';
            for (const token of paragraph) {
                if (token === ' ') {
                    space = ' ';
                    continue;
                }
                const candidate = current + space + token;
                space = '';
                if (textWidth(candidate, fontSize) <= limit) {
                    current = candidate;
                    continue;
                }
                if (current) {
                    lines.push(current);
                    if (lines.length > lineBudget) return { lines, fontSize, lineHeight: fontSize * lineSpacing };
                    current = '';
                }
                if (textWidth(token, fontSize) <= width) {
                    current = token;
                    continue;
                }
                let parts = segments.get(token);
                if (!parts) {
                    const raw=split(token);
                    parts = raw?bindImageTextPunctuation(raw.map(part=>/^\s+$/u.test(part)?null:part),()=>undefined):[token];
                    segments.set(token, parts);
                }
                for (const part of parts) {
                    if (current && textWidth(current + part, fontSize) > width) {
                        lines.push(current);
                        if (lines.length > lineBudget) return { lines, fontSize, lineHeight: fontSize * lineSpacing };
                        current = '';
                    }
                    current += part;
                }
            }
            lines.push(current);
            if (lines.length > lineBudget) return { lines, fontSize, lineHeight: fontSize * lineSpacing };
        }
        const layout: ImageTranslationTextLayout = { lines, fontSize, lineHeight: fontSize * lineSpacing };
        if (measureInk) {
            const metrics = lines.map(line => line ? measureInk(line, fontSize) : {ascent: fontSize / 2, descent: fontSize / 2});
            if (metrics.every(metric => Number.isFinite(metric.ascent) && Number.isFinite(metric.descent)
                && metric.ascent + metric.descent > 0 && Number.isFinite(metric.ascent + metric.descent))) {
                let top = Infinity, bottom = -Infinity;
                for (const metric of metrics) layout.lineHeight = Math.max(layout.lineHeight, metric.ascent + metric.descent);
                if(lines.length===constraints?.sourceLineCount&&Number.isFinite(constraints.sourceLinePitch))layout.lineHeight=Math.max(layout.lineHeight,constraints.sourceLinePitch!);
                const baselines = metrics.map((metric, index) => {
                    const baseline = index * layout.lineHeight;
                    top = Math.min(top, baseline - metric.ascent);
                    bottom = Math.max(bottom, baseline + metric.descent);
                    return baseline;
                });
                layout.ink = {height: bottom - top, baselines: baselines.map(baseline => baseline - top)};
            }
        }
        return layout;
    };
    const fits = (layout: ImageTranslationTextLayout) => (layout.ink?.height ?? layout.lines.length * layout.lineHeight) <= height
        && layout.lines.every(line => textWidth(line, layout.fontSize) <= width)&&(!constraints?.accept||constraints.accept(layout));

    // 短段落末行过短时只收拢可用行宽，字号、行数、词和标点绑定保持不变。
    // 不平衡作者换行、长正文或已经需要拆词的段落；最多五次候选，复用当前字号测宽缓存。
    const balance = (layout: ImageTranslationTextLayout): ImageTranslationTextLayout => {
        const count = layout.lines.length;
        if (paragraphs.length !== 1 || count < 2 || count > 4 || normalized.length > 1024 || tokens[0].length > 128 || !graphemeSegmenter) return layout;
        const lineWidths = layout.lines.map(line => textWidth(line, layout.fontSize));
        const maximum = Math.max(...lineWidths);
        if (lineWidths[count - 1] >= maximum * .55 || !lineWidths.every(value => Number.isFinite(value) && value > 0)
            || tokens[0].some(token => textWidth(token, layout.fontSize) > width)) return layout;
        // 只合并原安全token，不采用落在字素或已绑定标点内部的词界。
        const boundaries = new Set<number>();
        wordSegmenter ??= new ImageSegmenter(undefined, {granularity: 'word'});
        for (const part of wordSegmenter.segment(tokens[0].join(''))) boundaries.add(part.index + part.segment.length);
        const words: string[] = [];
        let pending = '', offset = 0;
        for (let index = 0; index < tokens[0].length; index++) {
            const token = tokens[0][index]; pending += token; offset += token.length;
            if (index === tokens[0].length - 1 || boundaries.has(offset)) {words.push(pending); pending = '';}
        }
        if (words.some(word => textWidth(word, layout.fontSize) > width)) return layout;
        let low = 0, high = width, best = layout, spread = maximum - Math.min(...lineWidths);
        for (let iteration = 0; iteration < 5; iteration++) {
            const limit = (low + high) / 2, candidate = wrap(layout.fontSize, limit, [words]);
            const lengths = candidate.lines.map(line => textWidth(line, layout.fontSize));
            if (candidate.lines.length !== count || !lengths.every(value => Number.isFinite(value) && value > 0 && value <= limit)
                || (layout.ink && !candidate.ink) || !fits(candidate)) { low = limit; continue; }
            high = limit;
            const difference = Math.max(...lengths) - Math.min(...lengths);
            if (difference < spread) { best = candidate; spread = difference; }
        }
        return best;
    };

    const expandLeading = (layout: ImageTranslationTextLayout): ImageTranslationTextLayout => {
        const preferred = constraints?.preferredLineHeight;
        if (preferred === undefined || !Number.isFinite(preferred) || preferred <= 0 || layout.lines.length < 2 || constraints?.accept) {
            return layout;
        }
        const target = Math.min(layout.fontSize * 1.62, preferred);
        if (target <= layout.lineHeight) return layout;
        const usedHeight = layout.ink?.height ?? layout.lines.length * layout.lineHeight;
        const slack = height - usedHeight;
        if (slack <= 0) return layout;
        const gaps = layout.lines.length - 1;
        const extra = Math.min(target - layout.lineHeight, slack / gaps);
        const nextLineHeight = layout.lineHeight + extra;
        return layout.ink
            ? {
                ...layout,
                lineHeight: nextLineHeight,
                ink: {
                    height: layout.ink.height + extra * gaps,
                    baselines: layout.ink.baselines.map((baseline, index) => baseline + index * extra),
                },
            }
            : {...layout, lineHeight: nextLineHeight};
    };

    // 2~4 字无空格短单位/标签（如“(毫米)”“毫米”）轻微缩字可保持单行时，避免难看的两行折断。
    const preferSingleLineShortToken = (layout: ImageTranslationTextLayout): ImageTranslationTextLayout => {
        if (paragraphs.length !== 1 || layout.lines.length < 2 || constraints?.accept || /\s/u.test(normalized)) return layout;
        const charCount = Array.from(normalized).length;
        if (charCount < 2 || charCount > 4) return layout;
        const targetSize = Math.min(layout.fontSize, layout.fontSize * (width / textWidth(normalized, layout.fontSize)) * 0.99);
        if (!(targetSize >= Math.max(7, layout.fontSize * 0.65))) return layout;
        const single = wrap(targetSize);
        return single.lines.length === 1 && fits(single) ? single : layout;
    };

    // 有真实墨迹时，外侧不需要额外占一个完整 CSS 行高；行距只用于多行之间。
    const probeLineBudget = (size: number) => (!measureInk && !constraints?.accept && size > 0
        ? Math.floor((height + 1e-6) / (size * lineSpacing))
        : Infinity);
    let high = Math.min(measureInk?Math.min(Number.MAX_VALUE,height*2):height/lineSpacing, maxFontSize);
    let largest = wrap(high, width, tokens, probeLineBudget(high));
    if(measureInk&&!largest.ink){high=Math.min(height/lineSpacing,maxFontSize);largest=wrap(high);}
    if (fits(largest)) return expandLeading(balance(preferSingleLineShortToken(largest)));
    // 根据完整段落在 1px 字号的宽度推导可容纳下限；极长译文可缩小但始终保留全部文字。
    // 行数来自完整译文，不展开成函数参数，也不为取最大值另建宽度数组。
    let paragraphWidth = 1;
    for (const paragraph of paragraphs) paragraphWidth = Math.max(paragraphWidth, textWidth(paragraph, 1));
    let low = Math.min(1, width / paragraphWidth, height / (paragraphs.length * lineSpacing)) * 0.99;
    let best: ImageTranslationTextLayout | undefined;
    for (let iteration = 0; iteration < 12; iteration += 1) {
        const mid = (low + high) / 2;
        const candidate = wrap(mid, width, tokens, probeLineBudget(mid));
        if (fits(candidate)) {
            best = candidate;
            low = candidate.fontSize;
        } else {
            high = candidate.fontSize;
        }
    }
    return expandLeading(balance(preferSingleLineShortToken(best ?? wrap(low))));
}

/** 在原区域内绘制完整译文；使用真实字号适配而非 Canvas maxWidth 横向压扁，东亚竖排框启用竖排两遍绘制。 */
export function drawTranslatedImageText(
    context: CanvasRenderingContext2D,
    text: string,
    left: number,
    top: number,
    width: number,
    height: number,
    backgroundColor: string,
    maxFontSize = Infinity,
    textAlign: 'left' | 'center' | 'right' = 'center',
    prepared?: ImageTranslationTextLayout,
    foregroundColor?: string,
    outlineColor?: string,
    sourceInkBounds?: OcrLine['bbox'],
    orientation?:ImageSourceTypographyGeometry,
    background?:ImageTextBackground,
    preferredLineHeight?:number,
    vertical?:boolean,
): void {
    renderTranslatedImageText([context,text,left,top,width,height,backgroundColor,maxFontSize,textAlign,
        prepared,foregroundColor,outlineColor,sourceInkBounds,orientation,background,preferredLineHeight,vertical]);
}

type ImageTextDrawing=Parameters<typeof drawTranslatedImageText>;
export interface ImageTextMeasureBudget {remaining:number;characters:number;layout?:ImageTranslationTextLayout}
const IMAGE_TEXT_PREFLIGHT_LIMIT=Symbol('image-text-preflight-limit');

/** 复用实际排版、描边和倾角坐标；只度量，不裁剪或绘字，并在共享预算上记录水平排版结果供后续同步绘字复用。 */
export function canDrawTranslatedImageText(budget:ImageTextMeasureBudget,...args:ImageTextDrawing):boolean {
    budget.layout=undefined;
    try {return renderTranslatedImageText(args,budget);}
    catch(error){if(error===IMAGE_TEXT_PREFLIGHT_LIMIT)return false;throw error;}
}

function renderTranslatedImageText(args:ImageTextDrawing,preflight?:ImageTextMeasureBudget):boolean {
    const [context,text,left,top,width,height,backgroundColor,maxFontSize=Infinity,textAlign='center',
        prepared,foregroundColor,outlineColor,sourceInkBounds,orientation,background,preferredLineHeight,vertical]=args;
    const autoVertical=!vertical&&width>0&&width<=64&&height>=width*2.2;
    if(!preflight&&!prepared&&!orientation&&maxFontSize>0&&shouldRenderVerticalCjk(text,width,height,vertical||autoVertical)){
        const padX=Math.min(2,width*0.04),padY=Math.min(2,height*0.03);
        const verticalLayout=layoutVerticalCjkText(text,width-padX*2,height-padY*2,maxFontSize);
        const fill=foregroundColor??getImageTextColor(backgroundColor),stroke=outlineColor??backgroundColor;
        drawVerticalCjkText(context,verticalLayout,{left:left+padX,top:top+padY,width:width-padX*2,height:height-padY*2},{
            fontFamily:IMAGE_TEXT_FONT,fontWeight:400,fill,stroke,
            lineWidth:Math.max(0.35,verticalLayout.fontSize*(outlineColor?0.025:0.06)),
        });
        return true;
    }
    const rotated=orientation?.owner.quarterTurn;
    if(rotated&&(text.length>256||/[\r\n]/u.test(text)))return false;
    const charge=(value:string)=>{
        if(preflight&&(--preflight.remaining<0||(preflight.characters-=value.length)<0))throw IMAGE_TEXT_PREFLIGHT_LIMIT;
    };
    charge(text);
    const paddingX = Math.min(2, width * 0.03);
    const paddingY = Math.min(1, height * 0.05);
    context.save();
    try {
        // 离屏文档通常是LTR，不能把这个默认方向施加到阿拉伯文、希伯来文及其数字/标点。
        context.direction = getImageTextDirection(text);
        let measuredFont = 0;
        // 有界跨字号测宽缓存，避免二分搜索、平衡、旋转平面与终绘回访同一字号时重复调用 measureText。
        const measureCache = new Map<string, TextMetrics>();
        context.textAlign = 'left';
        context.textBaseline = 'alphabetic';
        const measure = (line: string, fontSize: number) => {
            const key = `${fontSize}\0${line}`;
            let result = measureCache.get(key);
            if (result) return result;
            if (fontSize !== measuredFont) {
                context.font = `400 ${fontSize}px ${IMAGE_TEXT_FONT}`;
                measuredFont = fontSize;
            }
            charge(line);
            result = context.measureText(line);
            if (measureCache.size >= 512) measureCache.clear();
            measureCache.set(key, result);
            return result;
        };
        const bleed = (size: number) => Math.max(0.35, size * 0.06) / 2;
        const textWidth=(line:string,size:number)=>{
                const metric = measure(line, size);
                const inkWidth = metric.actualBoundingBoxLeft + metric.actualBoundingBoxRight;
                return Number.isFinite(inkWidth) ? Math.max(metric.width, inkWidth) + bleed(size) * 2 : metric.width;
            },textInk=(line:string,size:number)=>{
                const metric = measure(line, size);
                const valid = metric.actualBoundingBoxAscent + metric.actualBoundingBoxDescent > 0;
                return {ascent: valid ? metric.actualBoundingBoxAscent + bleed(size) : NaN,
                    descent: valid ? metric.actualBoundingBoxDescent + bleed(size) : NaN};
            };
        const plane=!prepared&&orientation&&text.length<=4096?createImageTypographyPlane({x0:left,y0:top,x1:left+width,y1:top+height},orientation,textAlign,(line,size)=>{
            const metric=measure(line,size);return {left:metric.actualBoundingBoxLeft,right:metric.actualBoundingBoxRight,ascent:metric.actualBoundingBoxAscent,descent:metric.actualBoundingBoxDescent};
        },bleed):undefined;
        const labelMinimum=rotated?Math.max(7,maxFontSize*.5):0;
        if(rotated&&plane){
            // 标签必须保留单行和最低字号，先按同一词界度量完整行，避免为必然超宽的译文尝试拆字与缩小。
            const fullLine=tokenize(text.trim()).map(token=>token??' ').join('');
            if(textWidth(fullLine,labelMinimum)>plane.width)return false;
        }
        const constraints=rotated&&plane?{...plane.constraints,accept:(layout:ImageTranslationTextLayout)=>layout.lines.length===1&&!!plane.plan(layout)}:plane?.constraints;
        const tilted=plane?layoutImageTranslationText(text,plane.width,plane.height,textWidth,maxFontSize,textInk,constraints):undefined;
        const placement=tilted&&plane!.plan(tilted);
        if(rotated&&(!placement||tilted!.lines.length!==1||tilted!.fontSize<labelMinimum))return false;
        const layout = placement?tilted!:prepared ?? layoutImageTranslationText(text,width-paddingX*2,height-paddingY*2,textWidth,maxFontSize,textInk,
            preferredLineHeight!==undefined?{preferredLineHeight}:undefined);
        if (layout.lines.length === 0) return false;
        if(!preflight){
            context.beginPath();
            context.rect(left, top, width, height);
            context.clip();
        }
        context.font = `400 ${layout.fontSize}px ${IMAGE_TEXT_FONT}`;
        context.textAlign = layout.ink ? 'left' : textAlign;
        context.textBaseline = layout.ink ? 'alphabetic' : 'middle';
        const fill = foregroundColor ?? getImageTextColor(backgroundColor), stroke = outlineColor ?? backgroundColor;
        const sample = background && !foregroundColor && !outlineColor;
        const clip = {x0:left,y0:top,x1:left+width,y1:top+height};
        context.fillStyle = fill;
        context.strokeStyle = stroke;
        context.lineWidth = Math.max(0.35, layout.fontSize * (outlineColor ? 0.025 : 0.06));
        context.lineJoin = 'round';
        const stagedDraws: Array<{line: string; x: number; y: number; fill: string; stroke: string}> = [];
        const paint=(line:string,x:number,y:number):boolean=>{
            if(!preflight){
                let lineFill = fill;
                let lineStroke = stroke;
                if (sample) {
                    let style: ReturnType<typeof sampleImageTextStyle>;
                    if (background.remaining >= TEXT_COLOR_SAMPLES && line.length <= 4096) {
                        background.remaining -= TEXT_COLOR_SAMPLES;
                        const m = layout.ink ? measure(line, layout.fontSize) : context.measureText(line);
                        style = sampleImageTextStyle(background,
                            {x0:x-m.actualBoundingBoxLeft,y0:y-m.actualBoundingBoxAscent,
                                x1:x+m.actualBoundingBoxRight,y1:y+m.actualBoundingBoxDescent},
                            clip, placement?.transform, fill);
                    }
                    lineFill = style?.fill ?? fill;
                    lineStroke = style?.outline ?? stroke;
                }
                stagedDraws.push({line, x, y, fill: lineFill, stroke: lineStroke});
                return true;
            }
            if(!line.trim())return true;
            charge(line);
            // measure 的缓存采用 alphabetic/left；预排版也可能使用 middle/right，必须读取当前真实基线与对齐。
            const m=context.measureText(line),radius=context.lineWidth/2+1;
            if(![m.width,m.actualBoundingBoxLeft,m.actualBoundingBoxRight,m.actualBoundingBoxAscent,m.actualBoundingBoxDescent].every(Number.isFinite)
                ||m.actualBoundingBoxLeft+m.actualBoundingBoxRight<=0||m.actualBoundingBoxAscent+m.actualBoundingBoxDescent<=0)return false;
            const xs=[x-m.actualBoundingBoxLeft-radius,x+m.actualBoundingBoxRight+radius];
            const ys=[y-m.actualBoundingBoxAscent-radius,y+m.actualBoundingBoxDescent+radius];
            // 原生描边宽度往返可能量化为float32；只容忍万分之一像素的数值误差。
            const epsilon=1e-4;
            for(const px of xs)for(const py of ys){
                const t=placement?.transform;
                const dx=t?t[0]*px+t[2]*py+t[4]:px,dy=t?t[1]*px+t[3]*py+t[5]:py;
                if(!Number.isFinite(dx)||!Number.isFinite(dy)||dx<left-epsilon||dy<top-epsilon||dx>left+width+epsilon||dy>top+height+epsilon)return false;
            }
            return true;
        };
        const flushStaged = () => {
            // 多行局部采样时若 >=75% 行一致，将贴近边框的少数异色行统一为主字色并加细对比描边，避免末字突兀翻黑。
            if (sample && stagedDraws.length >= 3) {
                let darkCount = 0;
                for (const item of stagedDraws) if (item.fill === DARK_TEXT) darkCount++;
                const lightCount = stagedDraws.length - darkCount;
                const majority = stagedDraws.length * 0.75;
                const consensus = darkCount >= majority && lightCount > 0 ? DARK_TEXT
                    : lightCount >= majority && darkCount > 0 ? LIGHT_TEXT : undefined;
                if (consensus) {
                    const contrastStroke = consensus === DARK_TEXT ? LIGHT_TEXT : DARK_TEXT;
                    for (const item of stagedDraws) {
                        if (item.fill !== consensus) {
                            item.fill = consensus;
                            item.stroke = contrastStroke;
                        }
                    }
                }
            }
            // 两遍绘制（先全描边、再全填充），避免多行译文后行描边裁切前行下伸笔画。
            for (const item of stagedDraws) {
                context.strokeStyle = item.stroke;
                context.strokeText(item.line, item.x, item.y);
            }
            for (const item of stagedDraws) {
                context.fillStyle = item.fill;
                context.strokeStyle = item.stroke;
                context.fillText(item.line, item.x, item.y);
            }
        };
        if(placement){
            if(!preflight)context.transform(...placement.transform);
            const ok = layout.lines.every((line,index)=>{const {x,y}=placement.points[index];return paint(line,x,y);});
            if (!preflight) flushStaged();
            return ok;
        }
        const firstLine = textAlign === 'center'
            ? top + (height - layout.lineHeight * layout.lines.length) / 2 + layout.lineHeight / 2
            : top + paddingY + layout.lineHeight / 2;
        const x = textAlign === 'left' ? left + paddingX : textAlign === 'right' ? left + width - paddingX : left + width / 2;
        const anchor=layout.ink&&sourceInkBounds&&[sourceInkBounds.x0,sourceInkBounds.y0,sourceInkBounds.x1,sourceInkBounds.y1].every(Number.isFinite)
            &&sourceInkBounds.x1>sourceInkBounds.x0&&sourceInkBounds.y1>sourceInkBounds.y0?sourceInkBounds:undefined;
        const inkTop=layout.ink?(anchor
            ?Math.max(top+paddingY,Math.min(top+height-paddingY-layout.ink.height,(anchor.y0+anchor.y1-layout.ink.height)/2))
            :top+(textAlign==='center'?(height-layout.ink.height)/2:paddingY)):0;
        const ok = layout.lines.every((line, index) => {
            const y = layout.ink
                ? inkTop + layout.ink.baselines[index]
                : firstLine + index * layout.lineHeight;
            const metric = layout.ink ? measure(line, layout.fontSize) : undefined;
            let inkX = metric && Number.isFinite(metric.actualBoundingBoxLeft + metric.actualBoundingBoxRight)
                ? textAlign === 'left' ? left + paddingX + metric.actualBoundingBoxLeft + bleed(layout.fontSize)
                    : textAlign === 'right' ? left + width - paddingX - metric.actualBoundingBoxRight - bleed(layout.fontSize)
                        : left + (width + metric.actualBoundingBoxLeft - metric.actualBoundingBoxRight) / 2
                : x;
            if(anchor){
                const span=metric!.actualBoundingBoxLeft+metric!.actualBoundingBoxRight+bleed(layout.fontSize)*2;
                if(Number.isFinite(span)&&span>0){
                    const start=textAlign==='left'?anchor.x0:textAlign==='right'?anchor.x1-span:(anchor.x0+anchor.x1-span)/2;
                    inkX=Math.max(left+paddingX,Math.min(left+width-paddingX-span,start))+metric!.actualBoundingBoxLeft+bleed(layout.fontSize);
                }
            }
            return paint(line,inkX,y);
        });
        if (!preflight) flushStaged();
        if (ok && preflight) preflight.layout = layout;
        return ok;
    } finally {
        context.restore();
    }
}
