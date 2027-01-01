/**
 * @file src/features/image-translation/ocr/imageTextSegmentation.ts
 * 文件职责：为文字分割提供有界 RGBA 消息校验、Worker 内的输入构造，以及量化结果的局部支持投影。
 * 主要内容：消息只接受完整且非共享的有界 RGBA 视图，常数时间检查不扫描像素；在 Worker 内按固定白底 RGB、像素中心三角低通、右底黑色补齐构造 Float32 CHW，中间水平行按需缓存。输出先量化再逐轴重采样，只为 H8 观察区与两像素邻域预付面积和位图预算，不把分割支持本身当成擦除权限。
 * 模块边界：纯像素算法，不下载或运行模型，不读 Canvas，不改变原像素、OCR 框或文字；调用方负责同一请求、源像素所有权与取消，最终写入仍须经过整页 matte 授权。
 */
export interface ImageDetectionSourceBox {x0:number;y0:number;x1:number;y1:number}
export interface ImageDetectionObservation {left:number;top:number;width:number;height:number}
export interface ImageDetectionSupport {
    forBox(sourceBox:ImageDetectionSourceBox,observation:ImageDetectionObservation):((x:number,y:number)=>boolean)|undefined;
}

const SIDE=1024,PLANE=SIDE*SIDE,MAX_PIXELS=16_777_216,MAX_SIDE=8192;
const HORIZON=8,HALO=2,MAX_OBSERVATION=65_536,MAX_ATTEMPTS=128;
const MAX_PROJECTED_PIXELS=2_097_152,MAX_PROJECTED_BYTES=262_144;
const MAX_PROJECTION_SAMPLES=16_777_216;
const PRECISION=4_194_304;
const HALF_PRECISION=2_097_152;
const INV255_LUT=Float32Array.from({length:256},(_,i)=>i/255);
interface Weight {start:number;values:Int32Array}

function validDimensions(width:number,height:number):boolean {
    return Number.isSafeInteger(width)&&Number.isSafeInteger(height)&&width>0&&height>0
        &&width<=MAX_SIDE&&height<=MAX_SIDE&&width*height<=MAX_PIXELS;
}

export interface ImageTextSegmentationSource {pixels:Uint8ClampedArray;width:number;height:number}

/** 原像素仍归调用方；postMessage 只克隆一次，不能 transfer 后破坏后续绘字或 CPU 重试。 */
export function isImageTextSegmentationSource(source:unknown):source is ImageTextSegmentationSource {
    const value=source as Partial<ImageTextSegmentationSource>|null|undefined;
    return !!value&&validDimensions(value.width!,value.height!)&&value.pixels instanceof Uint8ClampedArray
        &&value.pixels.length===value.width!*value.height!*4&&value.pixels.byteOffset===0
        &&value.pixels.buffer instanceof ArrayBuffer&&value.pixels.byteLength===value.pixels.buffer.byteLength;
}

function geometry(width:number,height:number):{width:number;height:number} {
    if(!validDimensions(width,height))throw new Error('文字分割图片尺寸无效');
    const ratio=SIDE/Math.max(width,height);
    return {width:Math.max(1,Math.round(width*ratio)),height:Math.max(1,Math.round(height*ratio))};
}

/** 逐轴三角低通；缩小时扩大采样窗口，各轴输出按整数像素四舍五入。 */
function weights(input:number,output:number,index:number):Weight {
    const scale=input/output,span=Math.max(1,scale),center=(index+.5)*scale;
    const start=Math.max(0,Math.floor(center-span+.5)),end=Math.min(input,Math.floor(center+span+.5));
    const count=end-start,raw=new Float64Array(count),values=new Int32Array(count);
    let total=0;
    for(let i=0;i<count;i++){
        const weight=Math.max(0,1-Math.abs((start+i+.5-center)/span));
        raw[i]=weight;total+=weight;
    }
    for(let i=0;i<count;i++)values[i]=Math.round(raw[i]/total*PRECISION);
    return {start,values};
}

function rounded(sum:number):number {return Math.min(255,(sum+HALF_PRECISION)>>>22);}

/** 在推理 Worker 内构造 12MiB 自有输入；缓存窗口最多覆盖一次垂直低通所需的源行。 */
export function createImageTextSegmentationInput(pixels:Uint8ClampedArray,width:number,height:number):Float32Array {
    const size=geometry(width,height);
    if(!(pixels instanceof Uint8ClampedArray)||pixels.length!==width*height*4)throw new Error('文字分割原始像素无效');
    const outW=size.width,outH=size.height,plane2=PLANE*2;
    const input=new Float32Array(PLANE*3),horizontal=Array.from({length:outW},(_,x)=>weights(width,outW,x));
    const rows=new Map<number,Uint8Array>();
    const pool:Uint8Array[]=[];
    const row=(y:number):Uint8Array=>{
        const cached=rows.get(y);
        if(cached)return cached;
        const result=pool.pop()??new Uint8Array(outW*3);
        const rowBase=y*width;
        for(let x=0;x<outW;x++){
            const kernel=horizontal[x],kVals=kernel.values,kLen=kVals.length;
            let sumR=0,sumG=0,sumB=0,offset=(rowBase+kernel.start)*4;
            for(let k=0;k<kLen;k++){
                const w=kVals[k],alpha=pixels[offset+3];
                if(alpha===255){
                    sumR+=pixels[offset]*w;
                    sumG+=pixels[offset+1]*w;
                    sumB+=pixels[offset+2]*w;
                }else{
                    const white=255*(255-alpha);
                    sumR+=Math.round((pixels[offset]*alpha+white)/255)*w;
                    sumG+=Math.round((pixels[offset+1]*alpha+white)/255)*w;
                    sumB+=Math.round((pixels[offset+2]*alpha+white)/255)*w;
                }
                offset+=4;
            }
            const dst=x*3;
            result[dst]=rounded(sumR);
            result[dst+1]=rounded(sumG);
            result[dst+2]=rounded(sumB);
        }
        rows.set(y,result);return result;
    };
    for(let y=0;y<outH;y++){
        const vertical=weights(height,outH,y),vVals=vertical.values,vLen=vVals.length;
        for(const [key,buf] of rows){if(key<vertical.start){rows.delete(key);pool.push(buf);}}
        const active:Uint8Array[]=new Array(vLen);
        for(let k=0;k<vLen;k++)active[k]=row(vertical.start+k);
        const p0=y*SIDE,p1=PLANE+p0,p2=plane2+p0;
        for(let x=0;x<outW;x++){
            const srcX=x*3;
            let sumR=0,sumG=0,sumB=0;
            for(let k=0;k<vLen;k++){
                const w=vVals[k],r=active[k];
                sumR+=r[srcX]*w;
                sumG+=r[srcX+1]*w;
                sumB+=r[srcX+2]*w;
            }
            input[p0+x]=INV255_LUT[rounded(sumR)];
            input[p1+x]=INV255_LUT[rounded(sumG)];
            input[p2+x]=INV255_LUT[rounded(sumB)];
        }
    }
    return input;
}

/** 优先使用浏览器硬件 createImageBitmap + OffscreenCanvas 缩放到目标尺寸，不可用时无缝回退到纯 JS 三角低通路径。 */
export async function createImageTextSegmentationInputAsync(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
): Promise<Float32Array> {
    const size = geometry(width, height);
    if (!(pixels instanceof Uint8ClampedArray) || pixels.length !== width * height * 4) {
        throw new Error('文字分割原始像素无效');
    }
    if (
        typeof createImageBitmap === 'function'
        && typeof OffscreenCanvas !== 'undefined'
        && typeof ImageData !== 'undefined'
    ) {
        let bitmap: ImageBitmap | undefined;
        let canvas: OffscreenCanvas | undefined;
        try {
            const isFullBuffer = pixels.byteOffset === 0 && pixels.buffer instanceof ArrayBuffer && pixels.byteLength === pixels.buffer.byteLength;
            const imageData = new ImageData(isFullBuffer ? pixels as Uint8ClampedArray<ArrayBuffer> : new Uint8ClampedArray(pixels), width, height);
            bitmap = await createImageBitmap(imageData, {
                resizeWidth: size.width,
                resizeHeight: size.height,
                resizeQuality: 'high',
            });
            canvas = new OffscreenCanvas(size.width, size.height);
            const ctx = canvas.getContext('2d', {willReadFrequently: true});
            if (ctx) {
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, size.width, size.height);
                ctx.drawImage(bitmap, 0, 0, size.width, size.height);
                const resized = ctx.getImageData(0, 0, size.width, size.height).data;
                const input = new Float32Array(PLANE * 3);
                const plane2 = PLANE * 2;
                const outW = size.width;
                const outH = size.height;
                for (let y = 0; y < outH; y += 1) {
                    const dstRow = y * SIDE;
                    const srcRow = y * outW * 4;
                    for (let x = 0; x < outW; x += 1) {
                        const src = srcRow + x * 4;
                        const dst = dstRow + x;
                        input[dst] = INV255_LUT[resized[src]!]!;
                        input[PLANE + dst] = INV255_LUT[resized[src + 1]!]!;
                        input[plane2 + dst] = INV255_LUT[resized[src + 2]!]!;
                    }
                }
                return input;
            }
        } catch {
            // 浏览器环境不支持 resize 选项或离屏画布回读时，回退至确定性 JS 路径。
        } finally {
            if (canvas) { canvas.width = 0; canvas.height = 0; }
            bitmap?.close?.();
        }
    }
    return createImageTextSegmentationInput(pixels, width, height);
}

export interface ImageTextSegmentationSupport extends ImageDetectionSupport {dispose():void}

/** 接管同次 Worker 返回的自有量化输出；调用方不得再修改或转移它，释放后所有旧查询失效。 */
export function createImageTextSegmentationSupport(seg:Uint8Array,width:number,height:number):ImageTextSegmentationSupport {
    const size=geometry(width,height);
    if(!(seg instanceof Uint8Array)||seg.length!==PLANE)throw new Error('文字分割输出尺寸无效');
    let active=true,attempts=0,projected=0,allocated=0,samples=0;
    let owned:Uint8Array|undefined=seg;
    return Object.freeze({
        dispose():void {active=false;owned=undefined;},
        forBox(source:ImageDetectionSourceBox,observation:ImageDetectionObservation):((x:number,y:number)=>boolean)|undefined {
            if(!active||attempts>=MAX_ATTEMPTS)return;
            attempts++;
            if(!source||![source.x0,source.y0,source.x1,source.y1].every(Number.isFinite)
                ||source.x0<0||source.y0<0||source.x1>width||source.y1>height||source.x1<=source.x0||source.y1<=source.y0)return;
            const left=Math.max(0,Math.floor(source.x0)-HORIZON),top=Math.max(0,Math.floor(source.y0)-HORIZON);
            const right=Math.min(width,Math.ceil(source.x1)+HORIZON),bottom=Math.min(height,Math.ceil(source.y1)+HORIZON);
            const ow=right-left,oh=bottom-top;
            if(ow*oh>MAX_OBSERVATION||!observation||observation.left!==left||observation.top!==top||observation.width!==ow||observation.height!==oh)return;
            const x0=Math.max(0,left-HALO),y0=Math.max(0,top-HALO),x1=Math.min(width,right+HALO),y1=Math.min(height,bottom+HALO);
            const rw=x1-x0,rh=y1-y0,area=rw*rh,bytes=Math.ceil(area/8);
            if(area>MAX_PROJECTED_PIXELS-projected||bytes>MAX_PROJECTED_BYTES-allocated)return;
            projected+=area;allocated+=bytes;
            const horizontal=Array.from({length:rw},(_,x)=>weights(size.width,width,x0+x));
            const vertical=Array.from({length:rh},(_,y)=>weights(size.height,height,y0+y));
            const first=vertical[0].start,last=vertical[rh-1];
            const rowCount=last.start+last.values.length-first;
            const work=horizontal.reduce((sum,k)=>sum+k.values.length,0)*rowCount
                +vertical.reduce((sum,k)=>sum+k.values.length,0)*rw;
            if(work>MAX_PROJECTION_SAMPLES-samples)return;
            samples+=work;
            const bits=new Uint8Array(bytes);
            const hRow=new Uint8Array(rw);
            const rows=new Map<number,Uint8Array>();
            const pool:Uint8Array[]=[];
            // 先水平整数重采样、再垂直整数重采样；缩小时同样低通，不先二值化。
            // 同步按 HALO 半径可分离预膨胀写入 bits，使后续逐像素查询降为 O(1) 单次位测试。
            for(let y=0;y<rh;y++){
                const kernel=vertical[y],vVals=kernel.values,vLen=vVals.length;
                for(const [key,buf] of rows){if(key<kernel.start){rows.delete(key);pool.push(buf);}}
                const activeRows:Uint8Array[]=new Array(vLen);
                for(let k=0;k<vLen;k++){
                    const sourceY=kernel.start+k,cached=rows.get(sourceY);
                    if(cached){activeRows[k]=cached;continue;}
                    const row=pool.pop()??new Uint8Array(rw),srcRow=sourceY*SIDE;
                    for(let x=0;x<rw;x++){
                        const wx=horizontal[x],wxVals=wx.values,wxLen=wxVals.length,wxBase=srcRow+wx.start;
                        let sum=0;
                        for(let j=0;j<wxLen;j++)sum+=owned![wxBase+j]*wxVals[j];
                        row[x]=rounded(sum);
                    }
                    rows.set(sourceY,row);activeRows[k]=row;
                }
                let rowHasInk=false;
                for(let x=0;x<rw;x++){
                    let sum=0;
                    for(let k=0;k<vLen;k++)sum+=activeRows[k][x]*vVals[k];
                    if(rounded(sum)>=128){
                        rowHasInk=true;
                        const hx0=Math.max(0,x-HALO),hx1=Math.min(rw-1,x+HALO);
                        for(let hx=hx0;hx<=hx1;hx++)hRow[hx]=1;
                    }
                }
                if(rowHasInk){
                    const dy0=Math.max(0,y-HALO),dy1=Math.min(rh-1,y+HALO);
                    for(let dy=dy0;dy<=dy1;dy++){
                        const rowBase=dy*rw;
                        for(let x=0;x<rw;x++){
                            if(hRow[x]){const index=rowBase+x;bits[index>>>3]|=1<<(index&7);}
                        }
                    }
                    hRow.fill(0);
                }
            }
            return (x:number,y:number):boolean=>{
                if(!active||!Number.isSafeInteger(x)||!Number.isSafeInteger(y)||x<left||y<top||x>=right||y>=bottom)return false;
                const index=(y-y0)*rw+x-x0;
                return (bits[index>>>3]&(1<<(index&7)))!==0;
            };
        },
    });
}
