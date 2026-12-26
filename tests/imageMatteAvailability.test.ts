/**
 * @file tests/imageMatteAvailability.test.ts
 * 严格alpha保护、预算上限、旋转标签、数字guard屏障与独立 matte repair 负控回归。
 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {ImageTextRegion} from '@/src/features/image-translation/paragraphs';

const mocks=vi.hoisted(()=>({recognize:vi.fn(),encode:vi.fn(),mangaRecognize:vi.fn(),repair:vi.fn()}));
vi.mock('@/src/features/image-translation/ocr/ocrRuntime', async importOriginal => ({
    ...await importOriginal<typeof import('@/src/features/image-translation/ocr/ocrRuntime')>(),
    recognizeImage: mocks.recognize,
}));
import {clearImageRecognitionCache} from '@/src/features/image-translation/ocr/ocrRuntime';
vi.mock('@/src/features/image-translation/ocr/mangaOcr',()=>({mangaOcrRuntime:{recognize:mocks.mangaRecognize}}));
vi.mock('@/src/features/image-translation/inpainting/mangaInpainting',()=>({mangaInpaintingRuntime:{repair:mocks.repair,prewarm:vi.fn(async()=>undefined)}}));
vi.mock('@/src/features/image-translation/core/imageEncoding',()=>({encodeImageCanvas:mocks.encode}));
import {translateImageInOffscreen} from '@/src/features/image-translation/runtime/offscreen/offscreenRuntime';
import {produceImageParagraphGapProofs,createImageParagraphGapConsumer,bindImageParagraphGapEvidence} from '@/src/features/image-translation/layout/imageParagraphGapEvidence';
import {collectMangaRegions,type MangaOcrPage} from '@/src/features/image-translation/ocr/mangaBubbles';
import {flattenOcrAlpha} from '@/src/features/image-translation/ocr/ocrPixels';

const Pixels=Uint8ClampedArray;
const STATIC_PNG='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAABQCAYAAADRAH3kAAAAPklEQVR4nO3BMQEAAADCoPVP7W8GoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIA3oFAAAZvnUfcAAAAASUVORK5CYII=';
let inputImage=STATIC_PNG;
type Rgba=readonly [number,number,number,number];
type Rect={x0:number;y0:number;x1:number;y1:number};
type Surface={width:number;height:number;pixels:Uint8ClampedArray};
const box={x0:28,y0:24,x1:100,y1:52};
const originalLine:ImageTextRegion={text:'SOURCE',bbox:box,fontSize:16,sourceBoxes:[box]};
const inside=(r:Rect,x:number,y:number)=>x>=r.x0&&x<r.x1&&y>=r.y0&&y<r.y1;
function fill(p:Uint8ClampedArray,width:number,r:Rect,rgba:Rgba){for(let y=r.y0;y<r.y1;y++)for(let x=r.x0;x<r.x1;x++)p.set(rgba,(y*width+x)*4);}
const mattes:Record<number,Rgba>={224:[48,104,124,224],208:[48,104,124,208],0:[0,0,0,0],255:[10,19,29,255]};
const aa:Record<number,readonly Rgba[]>={
 224:[[49,105,125,224],[77,125,142,228],[131,165,177,236],[158,184,193,239],[254,254,255,255],[255,255,255,255]],
 208:[[49,105,125,208],[79,127,144,214],[135,168,179,226],[162,187,196,231],[254,255,255,255],[255,255,255,255]],
 0:[[255,255,255,1],[255,255,255,32],[255,255,255,95],[255,255,255,127],[255,255,255,254],[255,255,255,255]],
 255:[[11,20,30,255],[41,49,57,255],[101,107,113,255],[132,137,142,255],[254,254,254,255],[255,255,255,255]],
};
interface Fixture extends Surface {matte:Rgba;line:ImageTextRegion;art:Array<Rect&{rgba:Rgba}>;ink:Set<number>}
function fixture(alpha=224):Fixture {
 const width=128,height=80,matte=mattes[alpha],pixels=new Pixels(width*height*4),ink=new Set<number>();
 fill(pixels,width,{x0:0,y0:0,x1:width,y1:height},matte);
 for(const r of [{x0:40,y0:40,x1:44,y1:48},{x0:54,y0:40,x1:58,y1:48}]){
  fill(pixels,width,r,[255,255,255,255]);for(let y=r.y0;y<r.y1;y++)for(let x=r.x0;x<r.x1;x++)ink.add(y*width+x);
 }
 for(let i=0;i<6;i++){pixels.set(aa[alpha][i],((40+i)*width+39)*4);ink.add((40+i)*width+39);}
 const lowAlpha=alpha===255?224:alpha===224?96:alpha===208?128:32;
 const art:Array<Rect&{rgba:Rgba}>=[{x0:24,y0:16,x1:26,y1:22,rgba:[48,104,124,lowAlpha]},{x0:26,y0:16,x1:27,y1:22,rgba:[130,220,224,255]}];
 for(const r of art)fill(pixels,width,r,r.rgba);
 return{width,height,pixels,matte,line:{...originalLine,bbox:{...box},sourceBoxes:[{...box}]},art,ink};
}
let source:Surface=fixture();
let translations=['FULL TEXT'];
let targetLanguage:string|undefined;
let canvases:PixelCanvas[]=[];
let images:PixelImage[]=[];
let encoded:Uint8ClampedArray[]=[];
let fills:Array<{text:string;attempted:number;painted:number}>=[];
let action:((stage:string,canvas:PixelCanvas)=>void)|undefined;
let metrics:'complete'|'missing'|'zero'='complete';
let glyphSupport=new Set<number>();
let measureWidth:((text:string,size:number)=>number)|undefined;

class PixelImage implements Surface {
    width=source.width;height=source.height;naturalWidth=source.width;naturalHeight=source.height;
    readonly pixels=new Pixels(source.pixels);
    onload:(()=>void)|null=null;onerror:(()=>void)|null=null;
    private value='';
    constructor(){images.push(this);}
    get src(){return this.value;}
    set src(value:string){this.value=value;if(value)queueMicrotask(()=>this.onload?.());}
}
function color(value:string):Rgba {
    if(/^#[\da-f]{6}$/iu.test(value))return [parseInt(value.slice(1,3),16),parseInt(value.slice(3,5),16),parseInt(value.slice(5,7),16),255];
    const values=value.match(/[\d.]+/gu)?.map(Number);
    if(value.startsWith('rgb')&&values&&values.length>=3)return [values[0],values[1],values[2],values.length===4?Math.round(values[3]*255):255];
    throw new Error('Unsupported fixture color: '+value);
}

class PixelCanvas implements Surface {
    private w=0;private h=0;
    lang='';
    pixels=new Pixels();
    private path:Rect[]=[];
    private allowed=(_x:number,_y:number)=>true;
    private stack:Array<{values:Record<string,unknown>;allowed:(x:number,y:number)=>boolean}>=[];
    reads:Array<[number,number,number,number]>=[];
    writes=0;
    uploads:Array<Rect&{args:3|7}>=[];
    readonly context={
        font:'10px sans-serif',fillStyle:'#000000',strokeStyle:'#000000',lineWidth:1,
        textAlign:'left',textBaseline:'alphabetic',lineJoin:'round',
        save:()=>{
            const values:Record<string,unknown>={};
            for(const key of ['font','fillStyle','strokeStyle','lineWidth','textAlign','textBaseline','lineJoin'] as const)values[key]=this.context[key];
            this.stack.push({values,allowed:this.allowed});
        },
        restore:()=>{const state=this.stack.pop();if(!state)throw new Error('Unbalanced fixture restore');Object.assign(this.context,state.values);this.allowed=state.allowed;},
        beginPath:()=>{this.path=[];},
        rect:(x:number,y:number,w:number,h:number)=>{this.path.push({x0:x,y0:y,x1:x+w,y1:y+h});},
        clip:(rule?:CanvasFillRule)=>{
            const rectangles=this.path.slice(),previous=this.allowed;
            this.allowed=(x,y)=>previous(x,y)&&(rule==='evenodd'?rectangles.filter(r=>inside(r,x,y)).length%2===1:rectangles.some(r=>inside(r,x,y)));
        },
        measureText:vi.fn((text:string)=>{
            action?.('measure',this);const size=this.fontSize(),width=measureWidth?.(text,size)??text.length*size*.45;
            const left=this.context.textAlign==='center'?width/2:this.context.textAlign==='right'?width:0;
            if(metrics==='missing')return {width};
            if(metrics==='zero')return {width,actualBoundingBoxLeft:0,actualBoundingBoxRight:0,actualBoundingBoxAscent:0,actualBoundingBoxDescent:0};
            return {width,actualBoundingBoxLeft:left,actualBoundingBoxRight:width-left,actualBoundingBoxAscent:size*.45,actualBoundingBoxDescent:size*.15};
        }),
        getImageData:(x:number,y:number,width:number,height:number)=>{
            action?.('read',this);this.reads.push([x,y,width,height]);
            const data=new Pixels(width*height*4);
            for(let row=0;row<height;row++)for(let col=0;col<width;col++)data.set(this.pixels.subarray(((y+row)*this.w+x+col)*4,((y+row)*this.w+x+col+1)*4),(row*width+col)*4);
            return {data,width,height};
        },
        putImageData:(image:{data:Uint8ClampedArray;width:number;height:number},x:number,y:number,dirtyX?:number,dirtyY?:number,dirtyWidth?:number,dirtyHeight?:number)=>{
            action?.('write',this);this.writes++;
            const left=Math.max(0,dirtyX??0),top=Math.max(0,dirtyY??0);
            const right=Math.min(image.width,left+(dirtyWidth??image.width)),bottom=Math.min(image.height,top+(dirtyHeight??image.height));
            this.uploads.push({x0:x+left,y0:y+top,x1:x+right,y1:y+bottom,args:dirtyWidth===undefined?3:7});
            for(let row=top;row<bottom;row++)for(let col=left;col<right;col++)this.pixels.set(image.data.subarray((row*image.width+col)*4,(row*image.width+col+1)*4),((y+row)*this.w+x+col)*4);
        },
        fillRect:(x:number,y:number,width:number,height:number)=>{this.rectangle(x,y,width,height,color(this.context.fillStyle));},
        clearRect:(x:number,y:number,width:number,height:number)=>{
            for(let row=Math.ceil(y);row<y+height;row++)for(let col=Math.ceil(x);col<x+width;col++)if(this.allowed(col,row))this.pixels.fill(0,(row*this.w+col)*4,(row*this.w+col+1)*4);
        },
        strokeText:(text:string,x:number,y:number)=>{this.glyphs(text,x,y,color(this.context.strokeStyle),false);},
        fillText:(text:string,x:number,y:number)=>{action?.('glyph',this);this.glyphs(text,x,y,color(this.context.fillStyle),true);},
        drawImage:(image:Surface,...args:number[])=>{
            action?.('draw',this);
            const [sx,sy,sw,sh,dx,dy,dw,dh]=args.length===8?args:[0,0,image.width,image.height,args[0],args[1],args[2]??image.width,args[3]??image.height];
            for(let row=0;row<dh;row++)for(let col=0;col<dw;col++){
                const from=((sy+Math.floor(row*sh/dh))*image.width+sx+Math.floor(col*sw/dw))*4;
                this.blend(dx+col,dy+row,image.pixels.subarray(from,from+4));
            }
        },
    };
    constructor(){canvases.push(this);}
    get width(){return this.w;}set width(value:number){this.w=value;this.pixels=new Pixels(this.w*this.h*4);}
    get height(){return this.h;}set height(value:number){this.h=value;this.pixels=new Pixels(this.w*this.h*4);}
    getContext(){return this.context;}
    private fontSize(){return Number(/([\d.e+-]+)px/u.exec(this.context.font)?.[1]??10);}
    private blend(x:number,y:number,rgba:ArrayLike<number>){
        if(x<0||y<0||x>=this.w||y>=this.h||!this.allowed(x,y))return false;
        const offset=(y*this.w+x)*4,a=rgba[3]/255,b=this.pixels[offset+3]/255,out=a+b*(1-a);
        for(let c=0;c<3;c++)this.pixels[offset+c]=out?Math.round((rgba[c]*a+this.pixels[offset+c]*b*(1-a))/out):0;
        this.pixels[offset+3]=Math.round(out*255);return true;
    }
    private rectangle(x:number,y:number,width:number,height:number,rgba:Rgba){
        for(let row=Math.max(0,Math.ceil(y));row<Math.min(this.h,y+height);row++)for(let col=Math.max(0,Math.ceil(x));col<Math.min(this.w,x+width);col++)this.blend(col,row,rgba);
    }
    private glyphs(text:string,x:number,y:number,rgba:Rgba,record:boolean){
        const size=this.fontSize(),advance=size*.45,width=text.length*advance;
        const left=this.context.textAlign==='center'?x-width/2:this.context.textAlign==='right'?x-width:x;
        const top=this.context.textBaseline==='middle'?y-size*.3:y-size*.45;
        let attempted=0,painted=0;
        for(let i=0;i<text.length;i++)if(!/\s/u.test(text[i])){
            for(let row=Math.ceil(top);row<top+size*.6;row++)for(let col=Math.ceil(left+i*advance);col<left+i*advance+size*.3;col++){
                glyphSupport.add(row*this.width+col);attempted++;if(this.blend(col,row,rgba))painted++;
            }
        }
        if(record)fills.push({text,attempted,painted});
    }
}

const translate=(signal?:AbortSignal)=>translateImageInOffscreen(inputImage,'en','Matte fixture',signal,undefined,false,'paddle');
function released(){
    expect(canvases.every(c=>c.width===0&&c.height===0)).toBe(true);
    expect(images.every(i=>i.src===''&&i.onload===null&&i.onerror===null)).toBe(true);
}
function install(f:Fixture){source=f;setRegions([f.line]);return f;}
function preserved(){expect(encoded).toHaveLength(0);expect(fills).toHaveLength(0);expect(canvases.every(c=>c.writes===0)).toBe(true);released();}
function at(p:Uint8ClampedArray,width:number,x:number,y:number){return Array.from(p.subarray((y*width+x)*4,(y*width+x)*4+4));}
let recognized:ImageTextRegion[]=[];
function setRegions(regions:ImageTextRegion[]){recognized=regions;}
function radiusSupport(marks:ReadonlyArray<readonly[number,number]>){
    return (x:number,y:number)=>marks.some(([mx,my])=>Math.abs(x-mx)<=2&&Math.abs(y-my)<=2);
}

beforeEach(()=>{
    vi.clearAllMocks();clearImageRecognitionCache();source=fixture();translations=['FULL TEXT'];canvases=[];images=[];encoded=[];fills=[];action=undefined;metrics='complete';glyphSupport=new Set<number>();inputImage=STATIC_PNG;measureWidth=undefined;
    targetLanguage=undefined;
    setRegions([{...originalLine}]);mocks.recognize.mockResolvedValue([]);mocks.mangaRecognize.mockImplementation(async()=>recognized.map(r=>({...r,bbox:{...r.bbox},...(r.sourceBoxes?{sourceBoxes:r.sourceBoxes.map(b=>({...b}))}:{})})) );
    mocks.encode.mockImplementation(async(canvas:PixelCanvas,signal?:AbortSignal)=>{
        action?.('encode',canvas);if(signal?.aborted)throw new DOMException('cancelled','AbortError');
        encoded.push(new Pixels(canvas.pixels));return 'data:image/png;base64,matte-final';
    });
    vi.stubGlobal('Image',PixelImage);vi.stubGlobal('document',{createElement:()=>new PixelCanvas()});
    vi.stubGlobal('chrome',{runtime:{sendMessage:(message:{type:string},callback:(value?:unknown)=>void)=>callback(message.type==='fluentReadImageTranslateTexts'?{success:true,translations,targetLanguage}:undefined)}});
});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});

describe('严格alpha保护、预算和数字guard屏障',()=>{
    it('普通透明修补降级时仍保护旋转标签的方向，整图保持原像素',async()=>{
        const f=install(fixture(224)),bbox={x0:106,y0:16,x1:124,y1:65};
        fill(f.pixels,f.width,{x0:104,y0:14,x1:126,y1:67},mattes[255]);
        setRegions([f.line,{text:'READ EDGE',bbox,sourceBoxes:[bbox],fontSize:18,textAlign:'center',quarterTurn:1}]);
        translations=['FULL TEXT','EDGE'];
        const result=await translate();
        expect(result).toMatchObject({image:'',imageUnchanged:true});
        expect(result.lines.map(line=>[line.text,line.renderSkipped])).toEqual([['FULL TEXT',true],['EDGE',true]]);
        preserved();
    });
    it.each([false,true])('真实像素续行证据在翻译前合段，已过滤的数字guard仍可阻断%s',async guarded=>{
        const f=fixture(224),width=f.width,height=160,pixels=new Pixels(width*height*4);
        fill(pixels,width,{x0:0,y0:0,x1:width,y1:height},f.matte);
        for(const r of f.art)fill(f.pixels,width,r,f.matte);
        for(const x0 of [40,54])fill(f.pixels,width,{x0,y0:28,x1:x0+4,y1:40},[255,255,255,255]);
        for(const dy of [0,60])for(let y=0;y<f.height;y++)for(let x=0;x<width;x++)pixels.set(f.pixels.subarray((y*width+x)*4,(y*width+x+1)*4),((y+dy)*width+x)*4);
        source={width,height,pixels};
        mocks.mangaRecognize.mockImplementation(async()=>{
            const page:MangaOcrPage={results:[
                {text:'FIRST',confidence:.9,box:{x:28,y:24,width:72,height:28}},
                {text:'SECOND',confidence:.9,box:{x:28,y:84,width:72,height:28}},
            ]};
            const ocrPixels=pixels.slice();flattenOcrAlpha(ocrPixels);page.imageParagraphGapProofs=produceImageParagraphGapProofs(page,width,height,ocrPixels);
            expect(page.imageParagraphGapProofs).toHaveLength(1);
            const clone=structuredClone(page),regions=collectMangaRegions(clone,'en',width,height,'image');
            if(guarded){
                regions.push({text:'',bbox:{x0:62,y0:64,x1:70,y1:70},fontSize:6,guardOnly:true,numericUncertain:true});
                const consumer=createImageParagraphGapConsumer(clone,width,height);
                for(let i=0;i<2;i++)consumer.record(clone.results[i],regions[i]);consumer.seal(regions);
            }
            bindImageParagraphGapEvidence(regions,inputImage,width,height);return regions;
        });
        const sent:string[][]=[];
        vi.stubGlobal('chrome',{runtime:{sendMessage:(message:{type:string;texts?:string[]},callback:(value?:unknown)=>void)=>{
            if(message.type==='fluentReadImageTranslateTexts'){sent.push(message.texts!);callback({success:true,translations:message.texts!.map(()=> 'FULL TEXT')});}
            else callback(undefined);
        }}});
        const result=await translate();
        expect(sent).toEqual(guarded?[['FIRST','SECOND']]:[['FIRST SECOND']]);
        expect(result.lines.map(line=>line.sourceText)).toEqual(guarded?['FIRST','SECOND']:['FIRST SECOND']);
        if(!guarded)expect(result.lines[0].sourceBoxes).toHaveLength(2);
        released();
    });
    it.each(['pre-layout','first-width','call-count']as const)('完整译文的%s预算不足时无像素发布，阅读文本不截断',async mode=>{
        install(fixture(224));
        const text=mode==='pre-layout'?'X'.repeat(4_194_305):mode==='first-width'?'X'.repeat(2_097_153):Array.from({length:12_000},(_,index)=>'W'+index.toString(36).padStart(4,'0')).join(' ');
        translations=[text];
        const result=await translate();
        expect(result.imageUnchanged).toBe(true);expect(result.lines).toHaveLength(1);
        expect(result.lines[0].text.length).toBe(text.length);expect(result.lines[0].text===text).toBe(true);expect(result.lines[0].renderSkipped).toBe(true);
        expect(canvases[0].context.measureText).toHaveBeenCalledTimes(0);preserved();
        expect(result).not.toHaveProperty('retryWhenSegmentationReady');
        if(mode==='call-count'){
            const {prepareImageAlphaTextLayout}=await import('@/src/features/image-translation/runtime/offscreen/alphaMatteRenderer');
            const {MangaAlphaProtectionLimitError}=await import('@/src/features/image-translation/inpainting/mangaAlphaProtection');
            const budgetCanvas=new PixelCanvas();
            expect(()=>prepareImageAlphaTextLayout(budgetCanvas.context as unknown as CanvasRenderingContext2D,text,box,16,'left',{remaining:8192,characters:4_194_304})).toThrow(MangaAlphaProtectionLimitError);
            expect(budgetCanvas.context.measureText).toHaveBeenCalledTimes(8191);
            expect(()=>prepareImageAlphaTextLayout(budgetCanvas.context as unknown as CanvasRenderingContext2D,'abc',box,16,'left',{remaining:0,characters:10})).toThrow(MangaAlphaProtectionLimitError);
            expect(()=>prepareImageAlphaTextLayout(budgetCanvas.context as unknown as CanvasRenderingContext2D,'abc',box,16,'left',{remaining:10,characters:2})).toThrow(MangaAlphaProtectionLimitError);
        }
    });
    it('重复长组合字素的全文指标也预付字符工作，度量中途耗尽时整页保留完整阅读结果',async()=>{
        const f=install(fixture(224));f.line.fontSize=100;f.line.textAlign='center';setRegions([f.line]);
        const paragraph='A'+'\u0301'.repeat(4095),text=Array.from({length:700},()=>paragraph).join('\n');translations=[text];
        measureWidth=(value,size)=>Array.from(value).filter(character=>!/\p{Mark}/u.test(character)).length*size*.45;
        const result=await translate();
        expect(result.imageUnchanged).toBe(true);expect(result.lines[0].text===text).toBe(true);expect(result.lines[0].renderSkipped).toBe(true);
        preserved();
        const {prepareImageAlphaTextLayout}=await import('@/src/features/image-translation/runtime/offscreen/alphaMatteRenderer');
        const {MangaAlphaProtectionLimitError}=await import('@/src/features/image-translation/inpainting/mangaAlphaProtection');
        const budgetCanvas=new PixelCanvas(),measuredFonts:string[]=[];
        action=(stage,canvas)=>{if(stage==='measure')measuredFonts.push(canvas.context.font);};
        expect(()=>prepareImageAlphaTextLayout(budgetCanvas.context as unknown as CanvasRenderingContext2D,text,{x0:0,y0:0,x1:128,y1:80},100,'center',{remaining:8192,characters:4_194_304})).toThrow(MangaAlphaProtectionLimitError);
        expect(new Set(measuredFonts).size).toBeGreaterThan(1);expect(new Set(measuredFonts).size).toBeLessThan(20);
        expect(measuredFonts.filter(font=>font===measuredFonts.at(-1)).length).toBeGreaterThan(100);expect(measuredFonts.length).toBeLessThan(8192);
    });
});

describe('独立matte负控与透明拒绝门禁',()=>{
    it('独立pure负控：白moat不能授权吞掉灰牌并遗漏灰牌上的完整白字',async()=>{
        const width=64,height=48,pixels=new Pixels(width*height*4).fill(255);
        fill(pixels,width,{x0:20,y0:16,x1:44,y1:32},[128,128,128,255]);
        fill(pixels,width,{x0:26,y0:20,x1:29,y1:28},[0,0,0,255]);
        fill(pixels,width,{x0:35,y0:20,x1:38,y1:28},[255,255,255,255]);
        fill(pixels,width,{x0:10,y0:10,x1:18,y1:11},[130,220,224,96]);
        const {planImageMatteRepair}=await import('@/src/features/image-translation/inpainting/imageMatteRepair');
        const bbox={x0:18,y0:14,x1:46,y1:34};
        const support=radiusSupport([[27,21],[27,25],[36,21],[36,25]]);
        expect(support(27,21)).toBe(true);expect(support(36,25)).toBe(true);expect(support(20,16)).toBe(false);
        expect(planImageMatteRepair(pixels,width,height,bbox,support,{remaining:4_194_304})).toBeUndefined();
    });
    it('独立pure负控：透明底alpha1的白红绿三点不能用宽量化区间伪称同一前景',async()=>{
        const width=32,height=32,pixels=new Pixels(width*height*4);
        pixels.set([255,255,255,1],(14*width+14)*4);pixels.set([255,0,0,1],(14*width+15)*4);pixels.set([0,255,0,1],(14*width+16)*4);
        const {planImageMatteRepair}=await import('@/src/features/image-translation/inpainting/imageMatteRepair');
        const bbox={x0:12,y0:12,x1:20,y1:20};
        const support=radiusSupport([[14,14],[15,14],[16,14]]);
        for(const x of [14,15,16])expect(support(x,14)).toBe(true);
        expect(planImageMatteRepair(pixels,width,height,bbox,support,{remaining:4_194_304})).toBeUndefined();
    });
    it.each(['svg','unknown-uri']as const)('非单帧%s来源遇透明保护孔时保留原图和完整译文',async kind=>{
        install(fixture(224));
        inputImage=kind==='svg'?'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=':'https://example.test/mutable.png';
        const result=await translate();expect(result.imageUnchanged).toBe(true);expect(result.lines[0]).toMatchObject({text:'FULL TEXT',renderSkipped:true});preserved();
        expect(mocks.mangaRecognize).toHaveBeenCalledOnce();
    });
    it.each(['cross-roi','disconnected-aa','multiple-ink','lower-alpha','gradient-outside','page-edge','missing-metrics','sealed-island','no-glyph-space']as const)('无完整证据%s时原子保留原图和全文，不擦坏图案或残留旧字后叠绘',async mode=>{
        const f=install(fixture(224));
        if(mode==='cross-roi')fill(f.pixels,f.width,{x0:40,y0:16,x1:42,y1:43},[255,255,255,255]);
        if(mode==='disconnected-aa')f.pixels.set([49,105,125,224],(30*f.width+24)*4);
        if(mode==='multiple-ink')fill(f.pixels,f.width,{x0:54,y0:40,x1:58,y1:48},[255,40,80,255]);
        if(mode==='lower-alpha')f.pixels.set([17,53,191,96],(43*f.width+41)*4);
        if(mode==='gradient-outside')for(let y=16;y<60;y++)for(let x=20;x<108;x++)if(!inside(box,x,y)&&!f.art.some(r=>inside(r,x,y)))f.pixels.set([48+(x+y)%5,104,124,224],(y*f.width+x)*4);
        if(mode==='page-edge'){f.line.bbox={...box,x0:0};f.line.sourceBoxes=[f.line.bbox];}
        if(mode==='missing-metrics')metrics='missing';
        if(mode==='sealed-island')for(const r of [{x0:50,y0:37,x1:62,y1:38},{x0:50,y0:50,x1:62,y1:51},{x0:50,y0:38,x1:51,y1:50},{x0:61,y0:38,x1:62,y1:50}])fill(f.pixels,f.width,r,[17,53,191,0]);
        if(mode==='no-glyph-space'){
            fill(f.pixels,f.width,{x0:20,y0:16,x1:108,y1:60},[130,220,224,255]);
            fill(f.pixels,f.width,{x0:27,y0:29,x1:101,y1:35},f.matte);
            fill(f.pixels,f.width,{x0:40,y0:31,x1:44,y1:33},[255,255,255,255]);
            f.pixels.set([49,105,125,224],(31*f.width+39)*4);
            f.pixels.set([48,104,124,96],(16*f.width+24)*4);
            f.line={text:'SOURCE',fontSize:80,bbox:{x0:28,y0:30,x1:100,y1:34},sourceBoxes:[{x0:28,y0:30,x1:100,y1:34}]};
        }
        setRegions([f.line]);const before=new Pixels(f.pixels),result=await translate();
        expect(result).toMatchObject({image:'',imageUnchanged:true,lines:[{sourceText:'SOURCE',text:'FULL TEXT',renderSkipped:true}]});
        expect(f.pixels).toEqual(before);preserved();
    });
    it('后一行颜色证明失败时前行即使可修也不上传或发布半页，全部译文仍可读',async()=>{
        const first=fixture(224),second=fixture(208),width=240,height=160,pixels=new Pixels(width*height*4);
        fill(pixels,width,{x0:0,y0:0,x1:width,y1:height},first.matte);
        for(const[f,dx,dy]of [[first,0,0],[second,110,60]]as const)for(let y=0;y<f.height;y++)for(let x=0;x<f.width;x++)pixels.set(f.pixels.subarray((y*f.width+x)*4,(y*f.width+x+1)*4),((y+dy)*width+x+dx)*4);
        const move=(b:Rect)=>({x0:b.x0+110,y0:b.y0+60,x1:b.x1+110,y1:b.y1+60});
        pixels.set([17,53,191,96],(103*width+151)*4);
        source={width,height,pixels};
        setRegions([first.line,{...second.line,text:'SECOND',bbox:move(second.line.bbox),sourceBoxes:second.line.sourceBoxes!.map(move)}]);
        translations=['FULL TEXT','FULL TEXT'];
        const result=await translate();expect(result.imageUnchanged).toBe(true);expect(result.lines).toHaveLength(2);expect(result.lines.every(l=>l.text==='FULL TEXT'&&l.renderSkipped)).toBe(true);preserved();
    });
    it('两个非重叠draw计划冲突时拒绝整页并保留原像素',async()=>{
        const a=fixture(224),b=fixture(224),width=192,height=80,pixels=new Pixels(width*height*4);fill(pixels,width,{x0:0,y0:0,x1:width,y1:height},a.matte);
        for(const[f,dx]of [[a,0],[b,62]]as const)for(let y=0;y<f.height;y++)for(let x=0;x<f.width;x++){
            const value=at(f.pixels,f.width,x,y);if(value.some((v,i)=>v!==f.matte[i]))pixels.set(value,(y*width+x+dx)*4);
        }
        fill(pixels,width,{x0:78,y0:40,x1:87,y1:44},[255,255,255,255]);
        const first={...a.line,bbox:{x0:28,y0:24,x1:80,y1:52},sourceBoxes:[{x0:28,y0:24,x1:80,y1:52}]};
        const second={...b.line,text:'SECOND',bbox:{x0:90,y0:24,x1:142,y1:52},sourceBoxes:[{x0:90,y0:24,x1:142,y1:52}]};
        source={width,height,pixels};setRegions([first,second]);translations=['FULL TEXT','FULL TEXT'];
        const result=await translate();expect(result.imageUnchanged).toBe(true);expect(result.lines).toHaveLength(2);preserved();
    });
    it('邻近保留原文与透明保护孔共存时保留整图和全部译文阅读结果',async()=>{
        const f=install(fixture(224));setRegions([f.line,{text:'KEEP',bbox:{x0:80,y0:30,x1:108,y1:48},sourceBoxes:[{x0:80,y0:30,x1:108,y1:48}],fontSize:16}]);translations=['FULL TEXT','KEEP'];
        const result=await translate();expect(result.imageUnchanged).toBe(true);expect(result.lines.map(l=>l.text)).toEqual(['FULL TEXT','KEEP']);preserved();
    });
});
