import {describe,it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {observeImageSourceAppearances,expandImageTextBounds} from '@/src/features/image-translation/services/sourceAppearance';
import {observeImageMattePalette,planImageMatteCandidate} from '@/src/features/image-translation/services/imageMatteRepair';
import type {ImageTextRegion} from '@/src/features/image-translation/paragraphs';

type Box=ImageTextRegion['bbox'];
const box=(x0:number,y0:number,x1:number,y1:number):Box=>({x0,y0,x1,y1});
const rgba=(w=160,h=120,color=[255,255,255,255])=>{const pixels=new Uint8ClampedArray(w*h*4);for(let i=0;i<pixels.length;i+=4)pixels.set(color,i);return pixels;};
const paint=(pixels:Uint8ClampedArray,width:number,b:Box,color:number[])=>{for(let y=Math.floor(b.y0);y<Math.ceil(b.y1);y++)for(let x=Math.floor(b.x0);x<Math.ceil(b.x1);x++)pixels.set(color,(y*width+x)*4);};
const line=(b=box(30,30,130,50)):ImageTextRegion=>({text:'SOURCE TEXT',bbox:b,fontSize:b.y1-b.y0});
function fixture(color=[25,48,75,255]){const pixels=rgba(),region=line();paint(pixels,160,box(38,34,47,46),color);paint(pixels,160,box(64,34,74,46),color);return {pixels,region};}

describe('只读取原图的文字色与背景证据',()=>{
    it('保留源深蓝，返回独立颜色记录且不改源像素或框',()=>{
        const {pixels,region}=fixture(),before=pixels.slice();Object.freeze(region.bbox);Object.freeze(region);
        const appearance=observeImageSourceAppearances(pixels,160,120,[region]).get(region);
        expect(appearance).toEqual({foreground:'rgb(25,48,75)',background:[255,255,255,255],inkBoxes:[box(38,34,74,46)]});expect(pixels).toEqual(before);
    });
    it('低对比源色只提供背景，绘字沿用高对比选择',()=>{
        const {pixels,region}=fixture([190,190,190,255]);
        expect(observeImageSourceAppearances(pixels,160,120,[region]).get(region)).toEqual({background:[255,255,255,255],inkBoxes:[box(38,34,74,46)]});
    });
    it('同段多行颜色一致才采用，行间图案不能被当成同色背景',()=>{
        const a=box(30,30,130,50),b=box(30,75,130,95),region={...line(box(30,30,130,95)),sourceBoxes:[a,b]},pixels=rgba();
        paint(pixels,160,box(40,35,70,45),[25,48,75,255]);paint(pixels,160,box(40,80,70,90),[25,48,75,255]);
        expect(observeImageSourceAppearances(pixels,160,120,[region]).get(region)?.foreground).toBe('rgb(25,48,75)');
        expect(observeImageSourceAppearances(pixels,160,120,[region]).get(region)?.inkBoxes).toEqual([box(40,35,70,45),box(40,80,70,90)]);
        paint(pixels,160,box(50,60,90,65),[220,80,20,255]);
        expect(observeImageSourceAppearances(pixels,160,120,[region]).size).toBe(0);
    });
    it.each(['ink','background'])('同段不同%s不强行重绘成一种源样式',kind=>{
        const a=box(30,30,130,50),b=box(30,75,130,95),region={...line(box(30,30,130,95)),sourceBoxes:[a,b]},pixels=rgba();
        if(kind==='background')paint(pixels,160,box(0,62,160,120),[240,240,240,255]);
        paint(pixels,160,box(40,35,70,45),[25,48,75,255]);paint(pixels,160,box(40,80,70,90),kind==='ink'?[90,25,70,255]:[25,48,75,255]);
        expect(observeImageSourceAppearances(pixels,160,120,[region]).size).toBe(0);
    });
    it('画布预留区域也要验证，不能只验证源框内部',()=>{
        const {pixels,region}=fixture();paint(pixels,160,box(24,0,26,120),[220,80,20,255]);
        expect(observeImageSourceAppearances(pixels,160,120,[region]).size).toBe(1);
        expect(observeImageSourceAppearances(pixels,160,120,[region],()=>box(22,25,134,55)).size).toBe(0);
        expect(observeImageSourceAppearances(pixels,160,120,[region],()=>box(-1,25,134,55)).size).toBe(0);
    });
    it('合并和嵌套的物理源框仍覆盖正确行区间，不漏检尾部留白',()=>{
        const pixels=rgba(),region={...line(box(20,20,120,80)),sourceBoxes:[box(30,30,80,60),box(40,35,65,55)]};
        paint(pixels,160,box(45,40,55,48),[25,48,75,255]);
        expect(observeImageSourceAppearances(pixels,160,120,[region]).size).toBe(1);
        paint(pixels,160,box(111,20,113,80),[250,250,250,255]);
        expect(observeImageSourceAppearances(pixels,160,120,[region]).size).toBe(0);
    });
    it('真实日文竖排源像素沿用梅红正文，蓝灰注音不决定字色',()=>{
        const raw=gunzipSync(readFileSync(new URL('./fixtures/manga-color-quality/truth/rain-garden-vertical-ruby-sidebar.source-rgba.bin.gz',import.meta.url)));
        const pixels=new Uint8ClampedArray(raw.buffer,raw.byteOffset,raw.byteLength);
        const main=[box(830,149,880,452),box(717,150,768,500)],annotations=[box(886,147,912,211+1/3),box(775,150,802,217)];
        const region:ImageTextRegion={text:'風の音を聞いて小道で待っている',vertical:true,fontSize:51,bbox:box(717,147,912,500),sourceBoxes:[main[0],annotations[0],main[1],annotations[1]],ruby:annotations.map((bbox,i)=>({text:i?'こみち':'かぜ',bbox}))};
        expect(observeImageSourceAppearances(pixels,1100,1500,[region]).get(region)).toEqual({foreground:'rgb(137,40,90)',background:[137,224,196,255],inkBoxes:[box(832,150,876,450),box(720,150,764,497)]});
    });
    it('调色板观察不会授予清字权限，宽灰色组件仍不能通过原修补准入',()=>{
        const pixels=rgba(),region=line(box(30,25,130,95));
        paint(pixels,160,box(40,35,50,45),[20,20,20,255]);paint(pixels,160,box(60,35,110,85),[128,128,128,255]);
        const palette=observeImageMattePalette(pixels,160,120,region.bbox,{remaining:100000});
        expect(palette?.ink).toEqual([20,20,20,255]);expect(palette).not.toHaveProperty('mask');expect(palette).not.toHaveProperty('artMask');
        expect(planImageMatteCandidate(pixels,160,120,region.bbox,{remaining:100000})).toBeUndefined();
    });
    it('透明、渐变、多色笔画、空白及不完整静区仍不猜字色',()=>{
        const source=fixture();
        for(const p of [rgba(),rgba(160,120,[255,255,255,100]),new Uint8ClampedArray(160*120*4)])expect(observeImageSourceAppearances(p,160,120,[source.region]).size).toBe(0);
        paint(source.pixels,160,box(90,34,100,46),[220,50,100,255]);expect(observeImageSourceAppearances(source.pixels,160,120,[source.region]).size).toBe(0);
        const gradient=rgba();for(let x=0;x<160;x++)paint(gradient,160,box(x,0,x+1,120),[100+x/2,120,180,255]);
        expect(observeImageSourceAppearances(gradient,160,120,[source.region]).size).toBe(0);
        expect(observeImageSourceAppearances(source.pixels,160,120,[line(box(0,0,130,50))]).size).toBe(0);
    });
    it('全透明底的隐藏RGB不参与颜色合成，原修补仍保留这些源字节而样式保持未知',()=>{
        const pixels=rgba(160,120,[77,33,99,0]),region=line();paint(pixels,160,box(40,35,50,45),[25,48,75,255]);const before=pixels.slice();
        expect(planImageMatteCandidate(pixels,160,120,region.bbox,{remaining:100000})?.background).toEqual([77,33,99,0]);
        expect(observeImageMattePalette(pixels,160,120,region.bbox,{remaining:100000})).toBeUndefined();expect(pixels).toEqual(before);
    });
    it('调色板共享预算不足、非法预算和尺寸不产生样式',()=>{
        const {pixels,region}=fixture();
        for(const budget of [undefined,{remaining:NaN},{remaining:-1},{remaining:0}])expect(observeImageMattePalette(pixels,160,120,region.bbox,budget as never)).toBeUndefined();
        expect(observeImageSourceAppearances(pixels,160,120,Array(1500).fill(region)).size).toBe(0);
        for(const [w,h,p] of [[0,120,pixels],[NaN,120,pixels],[160.5,120,pixels],[8193,1,pixels],[8192,8192,pixels],[160,120,new Uint8ClampedArray(3)]] as const)
            expect(observeImageSourceAppearances(p,w,h,[region]).size).toBe(0);
        expect(observeImageSourceAppearances(pixels,160,120,Array(4097).fill(region)).size).toBe(0);
    });
    it('全页行框比较预算在分析前拒绝，不让前半页先换颜色',()=>{
        const pixels=rgba(100,4100),region={...line(box(20,20,70,4020)),sourceBoxes:Array(128).fill(box(30,40,40,50))};
        expect(observeImageSourceAppearances(pixels,100,4100,[region,region]).size).toBe(0);
    });
    it('越界或过大的观察区、整段范围以及空/损坏源框保持原路径',()=>{
        const {pixels,region}=fixture();
        const bad=[null,{...region,guardOnly:true},{...region,sourceBoxes:[]},{...region,sourceBoxes:{}},{...region,sourceBoxes:Array(129).fill(region.bbox)},
            {...region,sourceBoxes:new Array(2)},{...region,sourceBoxes:[box(0,0,NaN,50)]},{...region,ruby:{}},{...region,ruby:Array(129).fill({text:'か',bbox:region.bbox})},
            {...region,ruby:[null]},{...region,ruby:[{text:'か',bbox:box(-1,10,20,30)}]},
            {...region,ruby:[{text:'か',bbox:region.bbox}]}];
        for(const input of bad)expect(observeImageSourceAppearances(pixels,160,120,[input as never]).size).toBe(0);
        expect(observeImageSourceAppearances(rgba(1000,400),1000,400,[line(box(20,20,950,390))]).size).toBe(0);
        const large={...line(box(10,10,990,390)),sourceBoxes:[box(30,30,80,50)]};
        expect(observeImageSourceAppearances(rgba(1000,400),1000,400,[large]).size).toBe(0);
    });
    it('JPEG 近纯色底色提取合法源字色并拒绝超限、透明、低对比、过少墨迹与多色混杂文字',()=>{
        const jpegCanvas=()=>{
            const pixels=rgba(160,120,[253,253,253,255]);
            for(let y=0;y<120;y++)for(let x=0;x<160;x++){
                const d=(x+y)%3-1;
                pixels.set([253+d,253,253-d,255],(y*160+x)*4);
            }
            return pixels;
        };
        const region=line(box(30,30,130,50));
        // 1. 合法深灰字色返回仅含 foreground 的结果
        const valid=jpegCanvas();
        paint(valid,160,box(38,34,74,46),[32,36,42,255]);
        expect(observeImageSourceAppearances(valid,160,120,[region]).get(region)).toEqual({foreground:'rgb(32,36,42)'});
        // 2. sources.length > 64 拒绝
        const manySources={...line(box(10,10,150,110)),sourceBoxes:Array.from({length:65},(_,i)=>box(15+(i%8)*14,15+Math.floor(i/8)*10,25+(i%8)*14,22+Math.floor(i/8)*10))};
        expect(observeImageSourceAppearances(valid,160,120,[manySources]).size).toBe(0);
        // 3. 极小图 ringTotal < 8 拒绝
        expect(observeImageSourceAppearances(rgba(2,2,[252,252,252,255]),2,2,[line(box(0,0,2,2))]).size).toBe(0);
        // 4. 外周左右/上下透明像素与框内透明像素均拒绝
        const sideAlpha=valid.slice();sideAlpha[(40*160+28)*4+3]=200;
        expect(observeImageSourceAppearances(sideAlpha,160,120,[region]).size).toBe(0);
        const insideAlpha=valid.slice();insideAlpha[(40*160+50)*4+3]=200;
        expect(observeImageSourceAppearances(insideAlpha,160,120,[region]).size).toBe(0);
        // 5. 外周同桶占比 >= 80% 但超过 ±14 容差导致 ringInliers < 0.8 拒绝（79% 为 255、2% 为 240、19% 为 100）
        const noisyRing=rgba(160,120,[255,255,255,255]);paint(noisyRing,160,box(38,34,74,46),[32,36,42,255]);
        // region ring: x0=28..131 (104px*2=208), y0=29..50 (22px*2=44) -> total=252, 80%=201.6
        for(let x=28;x<76;x++)noisyRing.set([100,100,100,255],(28*160+x)*4); // 48px (19%) in 0x60 bucket
        for(let x=76;x<82;x++)noisyRing.set([240,240,240,255],(28*160+x)*4); // 6px (2.4%) in 0xF0 bucket, diff from mean(255)=15 > 14
        expect(observeImageSourceAppearances(noisyRing,160,120,[region]).size).toBe(0);
        // 6. 墨迹像素不足 (<8) 或多色混杂 (consistent < 0.85) 或低对比度均拒绝
        const tinyInk=jpegCanvas();paint(tinyInk,160,box(40,40,42,42),[20,20,20,255]);
        expect(observeImageSourceAppearances(tinyInk,160,120,[region]).size).toBe(0);
        const multiColor=valid.slice();paint(multiColor,160,box(80,34,116,46),[220,40,80,255]);
        expect(observeImageSourceAppearances(multiColor,160,120,[region]).size).toBe(0);
        const lowContrast=jpegCanvas();paint(lowContrast,160,box(38,34,74,46),[210,210,210,255]);
        expect(observeImageSourceAppearances(lowContrast,160,120,[region]).size).toBe(0);

        // 7. 紧凑圆角绿色胶囊（含 JPEG 噪点与 1px 上下越界框）：外环命中白底时回退至内底+中段侧翼并保留白色前景与裁切后墨迹框
        const pillImg=rgba(160,100,[255,255,255,255]);
        for(let y=30;y<56;y++)for(let x=40;x<120;x++){
            const d=(x+y)%3-1;
            pillImg.set([Math.max(0,d),174+d,66-d,255],(y*160+x)*4);
        }
        // 圆角四角留白
        for(const [cx,cy] of [[40,30],[119,30],[40,55],[119,55]] as const)pillImg.set([255,255,255,255],(cy*160+cx)*4);
        paint(pillImg,160,box(68,37,92,49),[253,254,255,255]);
        const overhangPill=line(box(64,29,96,57));
        const pillApp=observeImageSourceAppearances(pillImg,160,100,[overhangPill],r=>r.bbox,{includeNearFlatMetrics:true}).get(overhangPill);
        expect(pillApp?.foreground).toMatch(/^rgb\(25[0-5],25[0-5],25[0-5]\)$/);
        expect(pillApp?.inkBoxes?.[0].y0).toBeGreaterThanOrEqual(37);
        expect(pillApp?.inkBoxes?.[0].y1).toBeLessThanOrEqual(49);
        // 紧凑胶囊拒绝边界：内底方差过高、侧翼不匹配、缺少上下跳变
        const highVarPill=pillImg.slice();
        for(let y=30;y<56;y++)for(let x=40;x<120;x++){
            const v=(x+y)%2===0?166:182;
            highVarPill.set([0,v,66,255],(y*160+x)*4);
        }
        expect(observeImageSourceAppearances(highVarPill,160,100,[overhangPill]).size).toBe(0);
        const badFlankPill=pillImg.slice();
        paint(badFlankPill,160,box(63,30,64,56),[200,40,40,255]);
        paint(badFlankPill,160,box(96,30,97,56),[200,40,40,255]);
        expect(observeImageSourceAppearances(badFlankPill,160,100,[overhangPill]).size).toBe(0);
        // 侧翼透明、内底内点不足、部分越界行混合绿点以及多框未命中近纯色环均安全回退
        const flankAlphaPill=pillImg.slice();
        flankAlphaPill[(43*160+63)*4+3]=200;
        expect(observeImageSourceAppearances(flankAlphaPill,160,100,[overhangPill]).size).toBe(0);
        const denseInkPill=pillImg.slice();
        paint(denseInkPill,160,box(64,31,96,55),[255,255,255,255]);
        for(let y=34;y<52;y++)for(let x=66;x<94;x++)denseInkPill.set([(x*17)%255,(y*29)%255,100,255],(y*160+x)*4);
        expect(observeImageSourceAppearances(denseInkPill,160,100,[overhangPill]).size).toBe(0);
        const partialExtPill=pillImg.slice();
        for(let y=30;y<56;y++)for(let x=40;x<120;x++){
            const d=((x+y)%9)-4;
            if(partialExtPill[(y*160+x)*4]!==255)partialExtPill.set([Math.max(0,d+4),174+d,66-d,255],(y*160+x)*4);
        }
        paint(partialExtPill,160,box(68,37,92,49),[253,254,255,255]);
        partialExtPill.set([4,174,66,255],(29*160+65)*4);
        expect(observeImageSourceAppearances(partialExtPill,160,100,[overhangPill]).get(overhangPill)?.foreground).toMatch(/^rgb\(25[0-5],25[0-5],25[0-5]\)$/);
        const multiNoisy={...line(box(20,20,140,80)),sourceBoxes:[box(24,24,70,40),box(24,54,70,70)]};
        expect(observeImageSourceAppearances(pillImg,160,100,[multiNoisy]).size).toBe(0);
    });
});

describe('新增绘字像素的空白与邻文验证',()=>{
    const original=box(20,40,120,70),appearance={background:[255,255,255,255] as const};
    it('只在足够空间中对称补充行高，已有内容和源对象不变',()=>{
        const pixels=rgba();paint(pixels,160,box(30,45,80,65),[20,40,60,255]);const before=pixels.slice(),budget={remaining:600};
        expect(expandImageTextBounds(pixels,160,120,original,36,appearance,[],budget)).toEqual(box(20,37,120,73));
        expect(budget.remaining).toBe(0);expect(pixels).toEqual(before);expect(original).toEqual(box(20,40,120,70));
    });
    it.each([[20,37],[119,72],[70,38],[65,71]])('新增范围的任意图案像素阻止扩展 %j',(x,y)=>{
        const pixels=rgba();pixels.set([255,254,255,255],(y*160+x)*4);
        expect(expandImageTextBounds(pixels,160,120,original,36,appearance,[],{remaining:10000})).toBe(original);
    });
    it('透明孔及部分覆盖的边界像素也不能作为空白',()=>{
        const pixels=rgba();pixels[(38*160+50)*4+3]=254;
        expect(expandImageTextBounds(pixels,160,120,original,36,appearance,[],{remaining:10000})).toBe(original);
        const fractional=box(20.5,40.25,120.5,69.75);pixels.fill(255);pixels[(40*160+20)*4]=254;
        expect(expandImageTextBounds(pixels,160,120,fractional,36,appearance,[],{remaining:10000})).toBe(fractional);
    });
    it('相邻文字或既有扩展框阻止覆盖，恰好接边仍可使用',()=>{
        const pixels=rgba();
        for(const obstacle of [box(40,35,60,38),box(50,72,80,74),box(50,50,80,55),box(0,0,NaN,20)])
            expect(expandImageTextBounds(pixels,160,120,original,36,appearance,[obstacle],{remaining:10000})).toBe(original);
        expect(expandImageTextBounds(pixels,160,120,original,36,appearance,[box(20,20,120,37)],{remaining:10000})).toEqual(box(20,37,120,73));
    });
    it('邻文也消耗共享工作预算，按需迭代避免展开巨大物理框列表',()=>{
        const pixels=rgba();let observed=0;
        function* obstacles(){while(true){observed++;yield box(130,90,150,100);}}
        expect(expandImageTextBounds(pixels,160,120,original,36,appearance,obstacles(),{remaining:602})).toBe(original);
        expect(observed).toBe(3);observed=0;
        expect(expandImageTextBounds(pixels,160,120,original,30,appearance,obstacles(),{remaining:10000})).toBe(original);
        expect(observed).toBe(0);
    });
    it('无需扩展、预算不足、未知底色或超过边界时保持同一原框',()=>{
        const pixels=rgba();
        for(const height of [30,20,55,NaN,Infinity])expect(expandImageTextBounds(pixels,160,120,original,height,appearance,[],{remaining:10000})).toBe(original);
        for(const remaining of [599,-1,NaN])expect(expandImageTextBounds(pixels,160,120,original,36,appearance,[],{remaining})).toBe(original);
        for(const background of [[255,255,255],[255,255,255,128]])expect(expandImageTextBounds(pixels,160,120,original,36,{background} as never,[],{remaining:10000})).toBe(original);
        const edge=box(20,1,120,31);expect(expandImageTextBounds(pixels,160,120,edge,36,appearance,[],{remaining:10000})).toBe(edge);
        const invalid=box(-1,40,120,70);expect(expandImageTextBounds(pixels,160,120,invalid,36,appearance,[],{remaining:10000})).toBe(invalid);
        expect(expandImageTextBounds(pixels,160.5,120,original,36,appearance,[],{remaining:10000})).toBe(original);
        expect(expandImageTextBounds(new Uint8ClampedArray(4),160,120,original,36,appearance,[],{remaining:10000})).toBe(original);
    });
});
