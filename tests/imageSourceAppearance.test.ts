import {describe,it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {observeImageSourceAppearances,expandImageTextBounds,expandImageTextBoundsRight} from '@/src/features/image-translation/rendering/sourceAppearance';
import {observeImageMattePalette,planImageMatteCandidate} from '@/src/features/image-translation/inpainting/imageMatteRepair';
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

    it('无损 PNG 开启 includeNearFlatMetrics 时提取真实墨迹框与彩色强调字色，并支持 4px 下拉边框搜索与透明拒绝',()=>{
        // 1. 无损 PNG 暗灰网格上的黄色标注（ringNoise === 0 且含 1px 浅灰网格线，8px 静区失效后走近纯色路径）
        const grid=rgba(180,100,[72,72,72,255]);
        for(let x=0;x<180;x+=24)paint(grid,180,box(x,0,x+1,100),[115,115,115,255]);
        paint(grid,180,box(34,36,120,48),[240,185,40,255]);
        const yellowRegion=line(box(30,32,126,52));
        const yellowApp=observeImageSourceAppearances(grid,180,100,[yellowRegion],r=>r.bbox,{includeNearFlatMetrics:true}).get(yellowRegion);
        expect(yellowApp?.foreground).toBe('rgb(240,185,40)');
        expect(yellowApp?.inkBoxes?.[0]).toEqual(box(34,36,120,48));

        // 2. 无损白底绿链 #00AE42 与橙色高亮标签保留原彩色前景
        const accent=rgba(180,100,[255,255,255,255]);
        paint(accent,180,box(34,36,120,46),[0,174,66,255]);
        const greenLink=line(box(30,32,126,50));
        expect(observeImageSourceAppearances(accent,180,100,[greenLink],r=>r.bbox,{includeNearFlatMetrics:true}).get(greenLink)?.foreground).toBe('rgb(0,174,66)');

        // 3. 带 4px 垂直留白的 1px 灰边框下拉框（sy0-4 处为边框）：compact 路径扩展 4px 边框搜索成功提取 inkBoxes
        const dropdown=rgba(180,100,[245,245,245,255]);
        paint(dropdown,180,box(20,26,160,64),[255,255,255,255]);
        paint(dropdown,180,box(20,26,160,27),[190,190,190,255]);
        paint(dropdown,180,box(20,63,160,64),[190,190,190,255]);
        // 在 2px 外环制造半段杂色迫使 ringOk=false 进入 observeCompactNearFlatBg，sy0=30 -> 顶部边框在 sy0-4=26
        paint(dropdown,180,box(28,28,88,29),[210,210,210,255]);
        paint(dropdown,180,box(28,53,88,54),[210,210,210,255]);
        paint(dropdown,180,box(36,36,76,48),[42,42,42,255]);
        const autoRegion=line(box(30,30,126,52));
        const autoApp=observeImageSourceAppearances(dropdown,180,100,[autoRegion],r=>r.bbox,{includeNearFlatMetrics:true}).get(autoRegion);
        expect(autoApp?.foreground).toBe('rgb(42,42,42)');
        expect(autoApp?.inkBoxes?.[0]).toEqual(box(36,36,76,48));

        // 4. observeCompactNearFlatBg 内部透明像素拒绝 + 靠近上下图边（sy0=2 / sy1=height-2）越界边框检查安全返回
        const innerAlpha=dropdown.slice();
        innerAlpha[(40*180+50)*4+3]=128;
        expect(observeImageSourceAppearances(innerAlpha,180,100,[autoRegion],r=>r.bbox,{includeNearFlatMetrics:true}).size).toBe(0);

        const edgeImg=rgba(160,20,[255,255,255,255]);
        // 在 1px 静区与 2px 环顶底写入色差 25（>14 触发 ringOk=false，L1=25 < 45 不构成边框，且同底环占比 < 40%）
        paint(edgeImg,160,box(28,0,108,2),[230,255,255,255]);
        paint(edgeImg,160,box(28,18,108,20),[230,255,255,255]);
        paint(edgeImg,160,box(40,6,80,14),[40,40,40,255]);
        const edgeRegion=line(box(30,2,126,18));
        expect(observeImageSourceAppearances(edgeImg,160,20,[edgeRegion],r=>r.bbox,{includeNearFlatMetrics:true}).size).toBe(0);

        // 5. 网格线恰好覆盖整条上外环与左侧翼（compact 侧翼失效、ringOk=false）时由框内低方差主底色 + >=40% 环支持恢复 05 黄色标注
        const gridLineHit=rgba(200,80,[66,69,69,255]);
        // 整条 y=28 与 x=29 恰为浅灰网格线，同时打穿 ringOk 与 compact 侧翼
        paint(gridLineHit,200,box(0,28,200,29),[135,139,136,255]);
        paint(gridLineHit,200,box(29,0,30,80),[135,139,136,255]);
        paint(gridLineHit,200,box(40,34,120,44),[242,196,70,255]);
        const gridYellow=line(box(30,30,150,48));
        expect(observeImageSourceAppearances(gridLineHit,200,80,[gridYellow],r=>r.bbox,{includeNearFlatMetrics:true}).get(gridYellow)).toMatchObject({
            foreground:'rgb(242,196,70)',
            background:[66,69,69,255],
        });
        // 低内点占比（<50%）、高方差内底（>25）与框内透明在网格内底回退中被安全拒绝
        const busyGrid=gridLineHit.slice();
        for(let y=30;y<48;y++)for(let x=30;x<150;x++)if((x+y)%2===0)busyGrid.set([(x*37)%255,(y*53)%255,10,255],(y*200+x)*4);
        expect(observeImageSourceAppearances(busyGrid,200,80,[gridYellow],r=>r.bbox,{includeNearFlatMetrics:true}).size).toBe(0);
        const noisyGrid=gridLineHit.slice();
        for(let y=30;y<48;y++)for(let x=30;x<150;x++){
            const v=(x+y)%2===0?60:72;
            noisyGrid.set([v,v+3,v+3,255],(y*200+x)*4);
        }
        paint(noisyGrid,200,box(40,34,60,44),[242,196,70,255]);
        expect(observeImageSourceAppearances(noisyGrid,200,80,[gridYellow],r=>r.bbox,{includeNearFlatMetrics:true}).size).toBe(0);
        const alphaGrid=gridLineHit.slice();
        alphaGrid[(36*200+50)*4+3]=128;
        expect(observeImageSourceAppearances(alphaGrid,200,80,[gridYellow],r=>r.bbox,{includeNearFlatMetrics:true}).size).toBe(0);

        // 6. Windows ClearType RGB 子像素彩边抗锯齿：亮绿 #30DD70 按钮白字与浅绿底激活 Custom 绿字均精确保色并提取墨迹框
        const ctSlice=rgba(180,80,[48,221,112,255]);
        // 模拟 ClearType 1px 竖画：左缘暖色子像素过渡、中心白核、右缘冷色子像素过渡
        for(let lx=40;lx<120;lx+=10){
            paint(ctSlice,180,box(lx-1,30,lx,42),[180,232,145,255]);
            paint(ctSlice,180,box(lx,30,lx+2,42),[248,254,244,255]);
            paint(ctSlice,180,box(lx+2,30,lx+3,42),[140,244,200,255]);
        }
        const sliceReg=line(box(32,26,130,46));
        const sliceApp=observeImageSourceAppearances(ctSlice,180,80,[sliceReg],r=>r.bbox,{includeNearFlatMetrics:true}).get(sliceReg);
        expect(sliceApp?.foreground).toMatch(/^rgb\(24\d,25\d,24\d\)$/);
        expect(sliceApp?.inkBoxes?.[0]).toBeDefined();

        const ctCustom=rgba(180,80,[235,249,240,255]);
        for(let lx=40;lx<120;lx+=10){
            paint(ctCustom,180,box(lx-1,30,lx,42),[120,210,160,255]);
            paint(ctCustom,180,box(lx,30,lx+2,42),[18,176,90,255]);
            paint(ctCustom,180,box(lx+2,30,lx+3,42),[120,210,160,255]);
        }
        const customReg=line(box(32,26,130,46));
        expect(observeImageSourceAppearances(ctCustom,180,80,[customReg],r=>r.bbox,{includeNearFlatMetrics:true}).get(customReg)?.foreground).toBe('rgb(18,176,90)');

        // 7. 带注音的区域在渐变底上不回退到 sourceInk/nearFlat；单框 drawBounds 越出紧凑按钮触发 flatBetweenSources=false 后由 sourceInk 成功接管
        const rubyGrad=rgba(160,120,[255,255,255,255]);
        for(let x=0;x<160;x++)paint(rubyGrad,160,box(x,0,x+1,120),[100+Math.floor(x/2),120,180,255]);
        paint(rubyGrad,160,box(40,36,70,46),[20,20,20,255]);
        const rubyRegion:ImageTextRegion={text:'汉字',bbox:box(30,30,100,52),sourceBoxes:[box(30,30,80,52),box(82,30,98,42)],ruby:[{text:'か',bbox:box(82,30,98,42)}]};
        expect(observeImageSourceAppearances(rubyGrad,160,120,[rubyRegion]).size).toBe(0);

        const compactBtn=rgba(200,100,[255,255,255,255]);
        paint(compactBtn,200,box(60,36,140,62),[0,174,66,255]);
        paint(compactBtn,200,box(88,43,112,55),[255,255,255,255]);
        const okReg=line(box(87,41,113,57));
        expect(observeImageSourceAppearances(compactBtn,200,100,[okReg],()=>box(85,34,115,64)).get(okReg)).toMatchObject({
            foreground:'rgb(255,255,255)',background:[0,174,66,255],
        });

        // 8. 横穿外环与字框内部的 1px 灰色参考网格线（ringAlt）不误杀金色标注；不足 4 像素或近墨色外环杂点不豁免，反向对比多色字正确拒收
        const crossGrid=rgba(240,80,[67,69,69,255]);
        // 轻微底色噪点使 observeImageMattePalette 回退到 nearFlat
        for(let y=0;y<80;y++)for(let x=0;x<240;x++)if((x+y)%5===0)crossGrid.set([68,70,70,255],(y*240+x)*4);
        // 1px 水平灰网格线横穿整个外环左右侧及字框内部（>=4 外环像素，且远离金色墨迹）
        paint(crossGrid,240,box(0,40,240,41),[135,139,136,255]);
        paint(crossGrid,240,box(0,41,240,42),[135,139,136,255]);
        // 金黄色标注笔画
        for(let lx=40;lx<180;lx+=12)paint(crossGrid,240,box(lx,34,lx+4,46),[241,196,71,255]);
        const bottomYellow=line(box(30,30,200,50));
        const bottomApp=observeImageSourceAppearances(crossGrid,240,80,[bottomYellow],r=>r.bbox,{includeNearFlatMetrics:true}).get(bottomYellow);
        expect(bottomApp?.foreground).toBe('rgb(241,196,71)');
        expect(bottomApp?.inkBoxes?.[0]).toBeDefined();

        // 外环仅有 2 个异常像素（ac < 4）且内部存在异色冲突笔画时，不豁免 ringAlt -> 安全拒收
        const tinyAlt=rgba(200,80,[67,69,69,255]);
        for(let y=0;y<80;y++)for(let x=0;x<200;x++)if((x+y)%5===0)tinyAlt.set([68,70,70,255],(y*200+x)*4);
        tinyAlt.set([135,139,136,255],(38*200+28)*4);
        tinyAlt.set([135,139,136,255],(39*200+28)*4);
        paint(tinyAlt,200,box(34,34,70,46),[241,196,71,255]);
        paint(tinyAlt,200,box(80,34,116,46),[135,139,136,255]);
        expect(observeImageSourceAppearances(tinyAlt,200,80,[line(box(30,30,130,50))],r=>r.bbox,{includeNearFlatMetrics:true}).size).toBe(0);

        // 外环异常色接近墨色（L∞ <= 36）时 ignoreAlt 为空，保留正常单色校验；反向亮度多色字（dot <= 0）被平方余弦分支安全拒收
        const nearInkRing=rgba(200,80,[67,69,69,255]);
        for(let y=0;y<80;y++)for(let x=0;x<200;x++)if((x+y)%5===0)nearInkRing.set([68,70,70,255],(y*200+x)*4);
        paint(nearInkRing,200,box(28,35,29,43),[235,190,75,255]); // 8 像素外环色接近金色墨色
        paint(nearInkRing,200,box(40,34,100,46),[241,196,71,255]);
        const nearInkReg=line(box(30,30,130,50));
        expect(observeImageSourceAppearances(nearInkRing,200,80,[nearInkReg],r=>r.bbox,{includeNearFlatMetrics:true}).get(nearInkReg)?.foreground).toBe('rgb(241,196,71)');

        const oppositeInk=rgba(200,80,[128,128,128,255]);
        for(let y=0;y<80;y++)for(let x=0;x<200;x++)if((x+y)%5===0)oppositeInk.set([129,129,129,255],(y*200+x)*4);
        paint(oppositeInk,200,box(40,34,72,46),[248,248,248,255]); // 亮字 (+120)
        paint(oppositeInk,200,box(82,34,114,46),[12,12,12,255]);   // 暗字 (-116, dot < 0)
        expect(observeImageSourceAppearances(oppositeInk,200,80,[line(box(30,30,130,50))],r=>r.bbox,{includeNearFlatMetrics:true}).size).toBe(0);

        // 紧贴画布左右边缘（x0=0, x1=width）的 nearFlat 框正确钳位三抽头水平邻像素
        const fullSpan=rgba(80,60,[240,240,240,255]);
        for(let y=0;y<60;y++)for(let x=0;x<80;x++)if((x+y)%5===0)fullSpan.set([239,239,239,255],(y*80+x)*4);
        paint(fullSpan,80,box(20,24,60,36),[25,50,120,255]);
        const spanReg=line(box(0,20,80,40));
        expect(observeImageSourceAppearances(fullSpan,80,60,[spanReg],r=>r.bbox,{includeNearFlatMetrics:true}).get(spanReg)?.foreground).toBe('rgb(25,50,120)');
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

describe('单行左对齐译文框向右留白扩展',()=>{
    const original=box(20,40,120,60),appearance={background:[255,255,255,255] as const};
    it('右侧为纯净同色空白且含 2px 安全缓冲时向右扩展，不修改原像素与原框',()=>{
        const pixels=rgba(400,100);paint(pixels,400,box(25,44,110,56),[20,40,60,255]);
        const before=pixels.slice(),budget={remaining:640}; // (152 - 120) * 20 = 640
        expect(expandImageTextBoundsRight(pixels,400,100,original,130,appearance,[],budget)).toEqual(box(20,40,150,60));
        expect(budget.remaining).toBe(0);expect(pixels).toEqual(before);expect(original).toEqual(box(20,40,120,60));
    });
    it.each([[120,40],[135,50],[150,45],[151,59]])('新增范围及右侧 2px 安全缓冲的任意非底色像素阻止扩展 %j',(x,y)=>{
        const pixels=rgba(400,100);pixels.set([255,254,255,255],(y*400+x)*4);
        expect(expandImageTextBoundsRight(pixels,400,100,original,130,appearance,[],{remaining:10000})).toBe(original);
    });
    it('透明像素与小数边界像素不可作为空白',()=>{
        const pixels=rgba(400,100);pixels[(45*400+130)*4+3]=254;
        expect(expandImageTextBoundsRight(pixels,400,100,original,130,appearance,[],{remaining:10000})).toBe(original);
        const fractional=box(20.5,40.25,119.5,59.75);pixels.fill(255);pixels[(45*400+119)*4]=254;
        expect(expandImageTextBoundsRight(pixels,400,100,fractional,130,appearance,[],{remaining:10000})).toBe(fractional);
    });
    it('相邻文字或无效障碍阻止扩展，恰好贴边仍允许，且迭代受共享预算约束',()=>{
        const pixels=rgba(400,100);
        for(const obstacle of [box(140,42,180,58),box(110,45,130,55),box(0,0,NaN,20)])
            expect(expandImageTextBoundsRight(pixels,400,100,original,130,appearance,[obstacle],{remaining:10000})).toBe(original);
        expect(expandImageTextBoundsRight(pixels,400,100,original,130,appearance,[box(150,40,220,60)],{remaining:10000})).toEqual(box(20,40,150,60));
        let observed=0;
        function* obstacles(){while(true){observed++;yield box(250,70,300,90);}}
        expect(expandImageTextBoundsRight(pixels,400,100,original,130,appearance,obstacles(),{remaining:642})).toBe(original);
        expect(observed).toBe(3);
    });
    it('无需扩展、超过 1.5x/240px 上限、触达右缘缓冲、预算不足或参数非法时保持原框',()=>{
        const pixels=rgba(400,100);
        for(const req of [100,80,251,NaN,Infinity])expect(expandImageTextBoundsRight(pixels,400,100,original,req,appearance,[],{remaining:10000})).toBe(original);
        // 宽框受 240px 硬上限约束
        const wide=box(10,40,210,60);
        expect(expandImageTextBoundsRight(pixels,600,100,wide,441,appearance,[],{remaining:100000})).toBe(wide);
        // 预算不足或非法
        for(const remaining of [639,-1,NaN])expect(expandImageTextBoundsRight(pixels,400,100,original,130,appearance,[],{remaining})).toBe(original);
        // 底色缺失或半透明
        for(const background of [undefined,[255,255,255],[255,255,255,128]])
            expect(expandImageTextBoundsRight(pixels,400,100,original,130,{background} as never,[],{remaining:10000})).toBe(original);
        // 右缘超界（proposed.x1 > width 与 checkRight > width）
        const nearEdge=box(290,40,390,60);
        expect(expandImageTextBoundsRight(pixels,400,100,nearEdge,109,appearance,[],{remaining:10000})).toBe(nearEdge); // x1=399, checkRight=401 > 400
        expect(expandImageTextBoundsRight(pixels,400,100,nearEdge,115,appearance,[],{remaining:10000})).toBe(nearEdge); // x1=405 > 400
        // 非法原框、非法宽高、过短缓冲区
        const invalid=box(-1,40,120,60);
        expect(expandImageTextBoundsRight(pixels,400,100,invalid,130,appearance,[],{remaining:10000})).toBe(invalid);
        expect(expandImageTextBoundsRight(pixels,400.5,100,original,130,appearance,[],{remaining:10000})).toBe(original);
        expect(expandImageTextBoundsRight(new Uint8ClampedArray(4),400,100,original,130,appearance,[],{remaining:10000})).toBe(original);
    });
});
