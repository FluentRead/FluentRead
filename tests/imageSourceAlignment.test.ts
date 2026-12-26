/** @file tests/imageSourceAlignment.test.ts 原图共同边线的独立几何回归；不把几何关系当作语义合段、擦除或额外绘字权限。 */
import {describe,it,expect} from 'vitest';
import {
    detectImageSingleLineAlignment,
    inferImageSourceAlignments,
    inferNormalImageAlignments,
    isAmbiguousEqualWidthParagraph,
} from '@/src/features/image-translation/layout/sourceAlignment';
import type {ImageTextRegion} from '@/src/features/image-translation/paragraphs';
const row=(x0=100,y0=40,x1=500,y1=60):ImageTextRegion=>({text:'SOURCE',bbox:{x0,y0,x1,y1}});
const pair=()=>[row(),row(100,95,400,115)];
const infer=(regions:ImageTextRegion[],eligible=new Set(regions),width=1200,height=1600)=>inferImageSourceAlignments(regions,eligible,width,height);
describe('相邻原图长横排的明确共同边线',()=>{
    it('保留左右共同边线，输入顺序不决定结果且不修改源框',()=>{
        const left=pair(),before=structuredClone(left);left[0].sourceBoxes=[{...left[0].bbox}];before[0].sourceBoxes=[{...before[0].bbox}];
        expect([...infer(left).values()]).toEqual(['left','left']);expect([...infer([...left].reverse()).values()]).toEqual(['left','left']);expect(left).toEqual(before);
        const right=[row(),row(200,95,500,115)];expect([...infer(right).values()]).toEqual(['right','right']);
        expect(infer(left,new Set([left[0]]))).toEqual(new Map());expect(infer([left[0]])).toEqual(new Map());
    });
    it('相近宽度、居中、轻微偏差及不足以区分左右的边线不猜测',()=>{
        for(const b of [row(100,95,500,115),row(150,95,450,115),row(104,95,400,115),row(200,95,496,115),
            row(100,95,480,115),row(120,95,500,115),row(102,95,470,115),row(130,95,498,115)])expect(infer([row(),b]).size).toBe(0);
        expect([...infer([row(),row(103,95,400,115)]).values()]).toEqual(['left','left']);
    });
    it('不跨重叠、大间距、悬殊行高、窄竖块和不相交栏位',()=>{
        for(const b of [row(100,50,400,70),row(100,111,400,131),row(100,95,400,156),row(100,95,140,115),row(400,95,800,115)])
            expect(infer([row(),b]).size).toBe(0);
    });
    it('正文注音、竖排、数值保护和旁置/合并物理框不作为独立行证据',()=>{
        const extras=[{vertical:true},{guardOnly:true},{numericUncertain:true},{ruby:[{text:'か',bbox:row().bbox}]},
            {sourceBoxes:[]},{sourceBoxes:[row().bbox,row().bbox]},{sourceBoxes:[row(101).bbox]},{sourceBoxes:[undefined]},{sourceBoxes:{length:1,0:row().bbox}}];
        for(const extra of extras){const rows=pair();Object.assign(rows[0],extra);expect(infer(rows).size).toBe(0);}
    });
    it('任何夹在两行间的识别区域都会撤回提示，接触或在包络之外的区域不误阻挡',()=>{
        const rows=pair(),eligible=new Set(rows);
        expect(infer([...rows,row(200,75,250,85)],eligible).size).toBe(0);
        for(const outside of [row(500,70,600,90),row(0,70,100,90),row(200,115,300,135),row(200,10,300,40)])
            expect([...infer([...rows,outside],eligible).values()]).toEqual(['left','left']);
    });
    it('同一行冲突的边线不能投票覆盖，连续一致边线保持一致',()=>{
        const consistent=[...pair(),row(100,150,300,170)];expect([...infer(consistent).values()]).toEqual(['left','left','left']);
        const conflicting=[...pair(),row(150,150,400,170)],hints=infer(conflicting);
        expect(hints.get(conflicting[0])).toBe('left');expect(hints.has(conflicting[1])).toBe(false);expect(hints.get(conflicting[2])).toBe('right');
    });
    it('尺寸、区域及数量无效时整体保持原排版',()=>{
        for(const dimensions of [[0,900],[-1,900],[NaN,900],[1200.5,900],[8193,900],[5000,4000]])expect(infer(pair(),undefined,...dimensions as [number,number]).size).toBe(0);
        for(const bbox of [undefined,{x0:NaN,y0:0,x1:500,y1:60},row(-1).bbox,row(100,-1).bbox,row(100,40,1201).bbox,row(100,40,500,1601).bbox,row(100,40,100,60).bbox,row(100,40,500,40).bbox]){
            const rows=pair();rows[0].bbox=bbox as never;expect(infer(rows).size).toBe(0);
        }
        expect(infer([undefined] as never).size).toBe(0);expect(infer(Array.from({length:4097},()=>row())).size).toBe(0);
    });
    it('候选与障碍比较都共享预算，耗尽后撤回已得到的提示',()=>{
        const rows=[...pair(),...Array.from({length:258},()=>row(700,1400,1100,1420))];expect(infer(rows).size).toBe(0);
        const heads=Array.from({length:9},(_,i)=>[row(100,40+i*150,500,60+i*150),row(100,95+i*150,400,115+i*150)]).flat();
        const all=[...heads,...Array.from({length:4000},()=>row(700,1400,1100,1420))];expect(infer(all,new Set(heads)).size).toBe(0);
    });
});

describe('单行有界控件居中对齐检测',()=>{
    const makePill=(w=200,h=100,x0=40,y0=30,x1=160,y1=60)=>{
        const pixels=new Uint8ClampedArray(w*h*4);
        for(let i=0;i<pixels.length;i+=4)pixels.set([255,255,255,255],i);
        for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)pixels.set([0,174,66,255],(y*w+x)*4);
        return pixels;
    };
    it('对称胶囊返回 center，左对齐、无上下边框、透明像素、越界或非法参数均返回 undefined',()=>{
        const bbox={x0:85,y0:38,x1:115,y1:52};
        const pill=makePill();
        expect(detectImageSingleLineAlignment(pill,200,100,bbox)).toBe('center');

        // 非法尺寸、缓冲或过小/过高文本框
        expect(detectImageSingleLineAlignment(pill,0,100,bbox)).toBeUndefined();
        expect(detectImageSingleLineAlignment(new Uint8ClampedArray(4),200,100,bbox)).toBeUndefined();
        expect(detectImageSingleLineAlignment(pill,200,100,{x0:85,y0:38,x1:87,y1:52})).toBeUndefined();
        expect(detectImageSingleLineAlignment(pill,200,100,{x0:85,y0:10,x1:115,y1:95})).toBeUndefined();

        // 水平扫描遇到透明像素
        const hAlpha=makePill();
        hAlpha[(45*200+70)*4+3]=128;
        expect(detectImageSingleLineAlignment(hAlpha,200,100,bbox)).toBeUndefined();

        // 左对齐输入框（左右边距均在搜索半径内但不对称）
        expect(detectImageSingleLineAlignment(pill,200,100,{x0:50,y0:38,x1:110,y1:52})).toBeUndefined();

        // 纵向扫描撞到图边（无上边框）
        const topOpen=makePill(200,100,40,0,160,60);
        expect(detectImageSingleLineAlignment(topOpen,200,100,{x0:85,y0:10,x1:115,y1:24})).toBeUndefined();

        // 纵向扫描遇到透明像素
        const vAlpha=makePill();
        vAlpha[(34*200+100)*4+3]=100;
        expect(detectImageSingleLineAlignment(vAlpha,200,100,bbox)).toBeUndefined();

        // 纵向超出搜索半径无上下边框（例如同排间隔文字而非按钮）
        const tallNoBorder=makePill(200,140,40,0,160,140);
        expect(detectImageSingleLineAlignment(tallNoBorder,200,140,{x0:85,y0:60,x1:115,y1:74})).toBeUndefined();

        // 仅有上边框无下边框
        const bottomOpen=makePill(200,140,40,30,160,140);
        expect(detectImageSingleLineAlignment(bottomOpen,200,140,{x0:85,y0:38,x1:115,y1:52})).toBeUndefined();

        // 紧贴图像左右边缘、中线侧翼透明、左右侧翼色差过大与水平扫描越界均返回 undefined
        expect(detectImageSingleLineAlignment(pill,200,100,{x0:1,y0:38,x1:30,y1:52})).toBeUndefined();
        expect(detectImageSingleLineAlignment(pill,200,100,{x0:170,y0:38,x1:199,y1:52})).toBeUndefined();
        const openSides=makePill(200,100,0,30,200,60);
        expect(detectImageSingleLineAlignment(openSides,200,100,{x0:10,y0:38,x1:40,y1:52})).toBeUndefined();
        const seedAlpha=makePill();
        seedAlpha[(45*200+84)*4+3]=128;
        expect(detectImageSingleLineAlignment(seedAlpha,200,100,bbox)).toBeUndefined();
        const seedMismatch=makePill();
        seedMismatch.set([200,40,40,255],(45*200+115)*4);
        expect(detectImageSingleLineAlignment(seedMismatch,200,100,bbox)).toBeUndefined();
    });

    it('白底深灰细边圆角 Cancel 胶囊（含框压边与偏置留白）按真实墨迹对称边距返回 center',()=>{
        const w=220,h=100;
        const pixels=new Uint8ClampedArray(w*h*4);
        for(let i=0;i<pixels.length;i+=4)pixels.set([255,255,255,255],i);
        // 绘制白底 1.5px 深灰圆角胶囊 [60..140, 32..60]，半径 14
        const x0=60,y0=32,x1=140,y1=60,rad=14;
        const cL=x0+rad,cR=x1-rad,cY=(y0+y1)/2;
        for(let y=y0-1;y<=y1+1;y++){
            for(let x=x0-1;x<=x1+1;x++){
                const dx=x<cL?cL-x:x>cR?x-cR:0;
                const d=Math.hypot(dx,Math.abs(y-cY));
                if(Math.abs(d-(rad-0.5))<=0.9)pixels.set([96,96,96,255],(y*w+x)*4);
            }
        }
        // 在胶囊内居中绘制深色 "Cancel" 墨迹 [78..122, 41..51)
        for(let lx=78;lx<122;lx+=8){
            for(let y=41;y<51;y++)for(let x=lx;x<lx+4;x++)pixels.set([40,40,40,255],(y*w+x)*4);
        }
        // 即使 DBNet 框上下压在胶囊灰边上（y0=32, y1=61）且左右非对称外扩（x0=75, x1=128），仍能过滤边框并识别 center
        expect(detectImageSingleLineAlignment(pixels,w,h,{x0:75,y0:32,x1:128,y1:61})).toBe('center');
        // 仅隔 1 个空行即触及整行边框（emptyRun===1 && d>=spanW*0.6）同样正确过滤并返回 center
        const tightBorder=new Uint8ClampedArray(w*h*4);
        for(let i=0;i<tightBorder.length;i+=4)tightBorder.set([255,255,255,255],i);
        for(let x=60;x<140;x++){tightBorder.set([96,96,96,255],(38*w+x)*4);tightBorder.set([96,96,96,255],(52*w+x)*4);}
        for(let y=38;y<=52;y++){tightBorder.set([96,96,96,255],(y*w+60)*4);tightBorder.set([96,96,96,255],(y*w+139)*4);}
        for(let lx=78;lx<122;lx+=8)for(let y=40;y<51;y++)for(let x=lx;x<lx+4;x++)tightBorder.set([40,40,40,255],(y*w+x)*4);
        expect(detectImageSingleLineAlignment(tightBorder,w,h,{x0:75,y0:38,x1:128,y1:53})).toBe('center');
        // 真实 02_image-9.png 场景：3~4 个空行外出现 1px 左侧弧角噪点（不构成整行边框），由 emptyRun>=2 截断不偏移 inkX0
        const cornerPoke=pixels.slice();
        cornerPoke.set([96,96,96,255],(35*w+74)*4);
        cornerPoke.set([96,96,96,255],(56*w+74)*4);
        expect(detectImageSingleLineAlignment(cornerPoke,w,h,{x0:74,y0:35,x1:128,y1:57})).toBe('center');
        // 紧贴 2px 边距的紧凑按钮也返回 center，而左对齐输入框仍返回 undefined
        expect(detectImageSingleLineAlignment(pixels,w,h,{x0:76,y0:38,x1:124,y1:54})).toBe('center');
        const leftInput=new Uint8ClampedArray(w*h*4);
        for(let i=0;i<leftInput.length;i+=4)leftInput.set([255,255,255,255],i);
        for(let x=20;x<200;x++){leftInput.set([180,180,180,255],(32*w+x)*4);leftInput.set([180,180,180,255],(59*w+x)*4);}
        for(let y=32;y<60;y++){leftInput.set([180,180,180,255],(y*w+20)*4);leftInput.set([180,180,180,255],(y*w+199)*4);}
        for(let y=41;y<51;y++)for(let x=28;x<58;x++)leftInput.set([40,40,40,255],(y*w+x)*4);
        expect(detectImageSingleLineAlignment(leftInput,w,h,{x0:26,y0:36,x1:60,y1:55})).toBeUndefined();
    });
});

describe('isAmbiguousEqualWidthParagraph 等宽多行歧义判断',()=>{
    it('缺失、单行、同排分片或包含非法框时返回 false',()=>{
        expect(isAmbiguousEqualWidthParagraph(undefined as never)).toBe(false);
        expect(isAmbiguousEqualWidthParagraph(row())).toBe(false);
        expect(isAmbiguousEqualWidthParagraph({...row(),sourceBoxes:[row().bbox]})).toBe(false);
        expect(isAmbiguousEqualWidthParagraph({...row(),sourceBoxes:[{x0:100,y0:40,x1:100,y1:60},row(100,70,500,90).bbox]})).toBe(false);
        expect(isAmbiguousEqualWidthParagraph({...row(),sourceBoxes:[{x0:NaN,y0:40,x1:200,y1:60},row(100,70,500,90).bbox]})).toBe(false);
        expect(isAmbiguousEqualWidthParagraph({...row(),sourceBoxes:[row(200,40,300,60).bbox,row(100,40,180,60).bbox]})).toBe(false);
    });

    it('两个及以上物理行且左/右/中心离散度均近乎相等时返回 true，含同行分片合并',()=>{
        const equal2:ImageTextRegion={
            text:'L1 L2',
            bbox:{x0:100,y0:40,x1:300,y1:90},
            sourceBoxes:[
                {x0:100,y0:40,x1:300,y1:60},
                {x0:101,y0:70,x1:301,y1:90},
            ],
        };
        expect(isAmbiguousEqualWidthParagraph(equal2)).toBe(true);

        const stitchedRows:ImageTextRegion={
            text:'A B C D',
            bbox:{x0:100,y0:40,x1:300,y1:88},
            sourceBoxes:[
                {x0:210,y0:40,x1:300,y1:60},
                {x0:100,y0:42,x1:200,y1:58},
                {x0:100,y0:70,x1:300,y1:88},
            ],
        };
        expect(isAmbiguousEqualWidthParagraph(stitchedRows)).toBe(true);
    });

    it('明确左/右/居中、轻微宽度差或中心偏移时返回 false',()=>{
        const left:ImageTextRegion={...row(100,40,300,90),sourceBoxes:[{x0:100,y0:40,x1:300,y1:60},{x0:100,y0:70,x1:240,y1:90}]};
        const right:ImageTextRegion={...row(100,40,300,90),sourceBoxes:[{x0:100,y0:40,x1:300,y1:60},{x0:160,y0:70,x1:300,y1:90}]};
        const centered:ImageTextRegion={...row(100,40,300,90),sourceBoxes:[{x0:100,y0:40,x1:300,y1:60},{x0:130,y0:70,x1:270,y1:90}]};
        const asymDelta:ImageTextRegion={...row(100,40,300,90),sourceBoxes:[{x0:100,y0:40,x1:300,y1:60},{x0:100,y0:70,x1:306,y1:90}]};
        const shifted:ImageTextRegion={...row(100,40,300,90),sourceBoxes:[{x0:100,y0:40,x1:300,y1:60},{x0:105,y0:70,x1:305,y1:90}]};
        for(const r of [left,right,centered,asymDelta,shifted])expect(isAmbiguousEqualWidthParagraph(r)).toBe(false);
    });
});

describe('inferNormalImageAlignments 五类普通图片对齐信号',()=>{
    const makeCanvas=(w:number,h:number,bg:[number,number,number,number]=[255,255,255,255])=>{
        const pixels=new Uint8ClampedArray(w*h*4);
        for(let i=0;i<pixels.length;i+=4)pixels.set(bg,i);
        return pixels;
    };
    const fillRect=(pixels:Uint8ClampedArray,w:number,x0:number,y0:number,x1:number,y1:number,color:[number,number,number,number])=>{
        for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)pixels.set(color,(y*w+x)*4);
    };
    const drawTextInk=(pixels:Uint8ClampedArray,w:number,bbox:{x0:number;y0:number;x1:number;y1:number},color:[number,number,number,number]=[25,25,25,255])=>{
        for(let x=Math.floor(bbox.x0)+2;x<Math.ceil(bbox.x1)-2;x+=6){
            fillRect(pixels,w,x,Math.floor(bbox.y0)+3,Math.min(Math.ceil(bbox.x1)-1,x+3),Math.ceil(bbox.y1)-3,color);
        }
    };

    it('非法尺寸、超限区域、无效框及截断像素缓冲返回空 Map',()=>{
        expect(inferNormalImageAlignments([row()],0,400).size).toBe(0);
        expect(inferNormalImageAlignments([row()],8193,400).size).toBe(0);
        expect(inferNormalImageAlignments([row()],5000,4000).size).toBe(0);
        expect(inferNormalImageAlignments(Array.from({length:4097},()=>row()),1200,1600).size).toBe(0);
        expect(inferNormalImageAlignments([undefined as never],1200,1600).size).toBe(0);
        expect(inferNormalImageAlignments([row(-1,40,200,60)],1200,1600).size).toBe(0);
        expect(inferNormalImageAlignments([row()],400,300,new Uint8ClampedArray(16)).size).toBe(0);
    });

    it('Signal B：识别 center/left/right 堆叠列轴线，包含保留行，跳过非水平/guardOnly，冲突票互消并遵守预算',()=>{
        const title=row(260,40,740,68);
        const retained:ImageTextRegion={...row(360,84,640,112),preserveSource:true};
        const skippedGuard:ImageTextRegion={...row(20,40,120,68),guardOnly:true};
        const skippedVert:ImageTextRegion={...row(800,40,830,200),vertical:true};
        const skippedTurn:ImageTextRegion={...row(850,40,880,200),quarterTurn:1};
        const map=inferNormalImageAlignments([title,retained,skippedGuard,skippedVert,skippedTurn],1000,600);
        expect(map.get(title)).toBe('center');
        expect(map.get(retained)).toBe('center');
        expect(map.has(skippedGuard)).toBe(false);
        expect(map.has(skippedVert)).toBe(false);
        expect(map.has(skippedTurn)).toBe(false);

        const l1=row(100,40,500,60),l2=row(100,80,380,100);
        const r1=row(100,200,500,220),r2=row(220,240,500,260);
        const sides=inferNormalImageAlignments([l1,l2,r1,r2],1000,600);
        expect(sides.get(l1)).toBe('left');expect(sides.get(l2)).toBe('left');
        expect(sides.get(r1)).toBe('right');expect(sides.get(r2)).toBe('right');

        // 冲突票抵消后保持 undefined，即使再获第三票也不恢复
        const c1=row(100,40,500,60),c2=row(100,80,380,100),c3=row(220,120,380,140),c4=row(100,160,380,180);
        const conflict=inferNormalImageAlignments([c1,c2,c3,c4],1000,600);
        expect(conflict.get(c1)).toBe('left');
        expect(conflict.has(c2)).toBe(false);
        expect(conflict.get(c3)).toBe('right');

        // 高度悬殊、间距过大/过重叠、水平交叠不足、宽度差不足、无明显轴线及中间阻挡均不投票
        const rejects=[
            [row(100,40,500,60),row(100,80,300,150)],
            [row(100,40,500,60),row(100,160,300,180)],
            [row(100,40,500,80),row(100,60,300,100)],
            [row(100,40,300,60),row(260,80,460,100)],
            [row(100,40,300,60),row(100,80,290,100)],
            [row(100,40,500,60),row(120,80,400,100)],
        ];
        for(const pairRows of rejects)expect(inferNormalImageAlignments(pairRows,1000,600).size).toBe(0);

        const blocked=[row(100,40,500,60),row(100,100,300,120),{...row(200,72,260,88),guardOnly:true as const}];
        expect(inferNormalImageAlignments(blocked,1000,600).size).toBe(0);

        // fontSize 存在时按典型行高参与比较
        const multiLine:ImageTextRegion={...row(100,40,500,110),fontSize:20};
        const followLine:ImageTextRegion={...row(100,125,300,145),fontSize:20};
        expect(inferNormalImageAlignments([multiLine,followLine],1000,600).get(followLine)).toBe('left');

        // 比较预算耗尽（外层循环与内层阻挡循环）返回空 Map
        const manyPairs=[l1,l2,...Array.from({length:258},(_,i)=>row(600,40+(i%20)*20,700,56+(i%20)*20))];
        expect(inferNormalImageAlignments(manyPairs,1000,600).size).toBe(0);
        const blockerHeads=Array.from({length:9},(_,i)=>[row(100,40+i*150,500,60+i*150),row(100,80+i*150,350,100+i*150)]).flat();
        const blockerFlood=[...blockerHeads,...Array.from({length:4000},()=>row(700,1400,900,1420))];
        expect(inferNormalImageAlignments(blockerFlood,1000,1600).size).toBe(0);
    });

    it('Signal A：单行对称胶囊返回 center，多行段落跳过，超大/过小框跳过且不吞噬后续像素预算',()=>{
        const w=260,h=120;
        const pixels=makeCanvas(w,h);
        fillRect(pixels,w,60,30,200,70,[0,174,66,255]);
        const btn=row(110,42,150,58);
        const stitchedBtn:ImageTextRegion={...btn,sourceBoxes:[{x0:110,y0:42,x1:128,y1:58},{x0:130,y0:42,x1:150,y1:58}]};
        const multiBtn:ImageTextRegion={...btn,sourceBoxes:[{x0:110,y0:42,x1:150,y1:49},{x0:110,y0:51,x1:150,y1:58}]};
        const tallBox=row(20,10,50,110);
        expect(inferNormalImageAlignments([tallBox,btn],w,h,pixels).get(btn)).toBe('center');
        expect(inferNormalImageAlignments([stitchedBtn],w,h,pixels).get(stitchedBtn)).toBe('center');
        expect(inferNormalImageAlignments([multiBtn],w,h,pixels).has(multiBtn)).toBe(false);
    });

    it('Signal C：孤立图标上方居中检测，覆盖分段图标、尺寸/间距/遮挡/隔离/偏移/底色及像素预算拒绝',()=>{
        const w=400,h=300;
        const base=makeCanvas(w,h);
        // 偏离页中（cx=120 != 200），避免 Signal D 掩盖 Signal C 的正负断言
        // 带 2px 内部空隙且上宽下窄的分段图标（如叶柄+主体），覆盖 ix0/ix1 向外扩展分支
        fillRect(base,w,94,40,146,48,[40,90,220,255]);
        fillRect(base,w,98,50,142,82,[40,90,220,255]);
        const caption=row(80,96,160,114);
        drawTextInk(base,w,caption.bbox);
        expect(inferNormalImageAlignments([caption],w,h,base).get(caption)).toBe('center');

        // 已有 center 或强烈 left/right 投票时跳过 Signal C
        const topW=row(40,150,200,170),botL=row(40,190,120,210);
        const sidePixels=makeCanvas(w,h);
        fillRect(sidePixels,w,60,140,100,180,[40,90,220,255]);
        expect(inferNormalImageAlignments([topW,botL],w,h,sidePixels).get(botL)).toBe('left');

        // 侧翼底色：优先 dx=2 跳过 1px 抗锯齿灰边（如 Pair 1 A19 Pro Chip 的 (234,234,234)），失败再回退 dx=1
        const aaFringe=base.slice();aaFringe.set([234,234,234,255],(105*w+160)*4);
        expect(inferNormalImageAlignments([caption],w,h,aaFringe).get(caption)).toBe('center');
        const fallbackAlpha=base.slice();fallbackAlpha[(105*w+78)*4+3]=128;
        expect(inferNormalImageAlignments([caption],w,h,fallbackAlpha).get(caption)).toBe('center');
        const fallbackDiff=base.slice();fallbackDiff.set([200,0,0,255],(105*w+161)*4);
        expect(inferNormalImageAlignments([caption],w,h,fallbackDiff).get(caption)).toBe('center');
        const oobFallback=makeCanvas(w,h);
        fillRect(oobFallback,w,16,40,64,82,[40,90,220,255]);
        const oobCap=row(1,96,80,114);
        expect(inferNormalImageAlignments([oobCap],w,h,oobFallback).get(oobCap)).toBe('center');

        // 侧翼底色在 dx=2 与 dx=1 均无效（越界、透明、左右色差过大）
        expect(inferNormalImageAlignments([row(0,96,80,114)],w,h,makeCanvas(w,h)).size).toBe(0);
        const alphaSide=base.slice();alphaSide[(105*w+78)*4+3]=128;alphaSide[(105*w+79)*4+3]=128;
        expect(inferNormalImageAlignments([caption],w,h,alphaSide).size).toBe(0);
        const diffSide=base.slice();diffSide.set([200,0,0,255],(105*w+160)*4);diffSide.set([200,0,0,255],(105*w+161)*4);
        expect(inferNormalImageAlignments([caption],w,h,diffSide).size).toBe(0);

        // 无图标、过小图标、过高(>120px)图标、间距过近(<2)、文字遮挡图标、左右/顶部未隔离、偏心图标
        expect(inferNormalImageAlignments([caption],w,h,makeCanvas(w,h)).size).toBe(0);

        const tiny=makeCanvas(w,h);fillRect(tiny,w,114,74,126,86,[40,90,220,255]);
        expect(inferNormalImageAlignments([caption],w,h,tiny).size).toBe(0);

        const tall=makeCanvas(w,h);fillRect(tall,w,100,5,140,130,[40,90,220,255]);
        expect(inferNormalImageAlignments([row(80,140,160,158)],w,h,tall).size).toBe(0);

        const tooClose=makeCanvas(w,h);fillRect(tooClose,w,100,55,140,95,[40,90,220,255]);
        expect(inferNormalImageAlignments([row(80,96.5,160,114)],w,h,tooClose).size).toBe(0);

        expect(inferNormalImageAlignments([caption,{...row(100,55,140,75),guardOnly:true}],w,h,base).size).toBe(0);

        const leftDirty=base.slice();fillRect(leftDirty,w,58,50,96,82,[40,90,220,255]);
        expect(inferNormalImageAlignments([caption],w,h,leftDirty).size).toBe(0);

        const topEdge=makeCanvas(w,h);fillRect(topEdge,w,100,0,140,30,[40,90,220,255]);
        expect(inferNormalImageAlignments([row(80,40,160,58)],w,h,topEdge).size).toBe(0);

        const offCenter=makeCanvas(w,h);fillRect(offCenter,w,70,44,110,82,[40,90,220,255]);
        expect(inferNormalImageAlignments([caption],w,h,offCenter).size).toBe(0);

        // 触发像素预算上限（Phase 1、Phase 2 与隔离校验）；偏离页中避免触发 Signal D
        const budgetPx=makeCanvas(1400,1200);
        const wideBlocks=Array.from({length:25},(_,i)=>{
            const y=100+i*40;
            fillRect(budgetPx,1400,510,y-36,590,y-6,[20,60,180,255]);
            return row(50,y,1050,y+20);
        });
        expect(inferNormalImageAlignments(wideBlocks,1400,1200,budgetPx)).toBeInstanceOf(Map);
        // 精确击中 Phase 2（1000x30）与隔离检查（left/right/top）预算分支
        const p2Px=makeCanvas(1400,600);
        const p2Fillers=Array.from({length:11},(_,i)=>{
            const y=40+i*40;
            const r=row(50,y,1050,y+10);
            fillRect(p2Px,1400,r.bbox.x0+2,y+1,r.bbox.x1-2,y+9,[10,10,10,255]);
            return r;
        });
        const iconNearEnd=row(50,500,1050,520);
        fillRect(p2Px,1400,530,460,570,490,[20,60,180,255]);
        expect(inferNormalImageAlignments([...p2Fillers,iconNearEnd],1400,600,p2Px)).toBeInstanceOf(Map);
        // 大量带图标且高 100px 区域的扫描稳定命中 Signal C 像素预算，覆盖所有耗尽分支
        for(const gap of [12,20,30]){
            const scanPx=makeCanvas(1400,900);
            const items=Array.from({length:8},(_,i)=>{
                const y=120+i*95;
                fillRect(scanPx,1400,680,y-gap-30,720,y-gap,[20,60,180,255]);
                return row(50,y,1350,y+18);
            });
            expect(inferNormalImageAlignments(items,1400,900,scanPx)).toBeInstanceOf(Map);
        }
        // 在无图标、底色不一致及有同行同伴的场景下，确认预算用尽时 Signal D 同样安全返回
        const flankPx=makeCanvas(1400,900);
        const heading=row(500,450,900,480);
        drawTextInk(flankPx,1400,heading.bbox);
        const fillers=Array.from({length:12},(_,i)=>row(200,40+i*30,1200,60+i*30));
        fillRect(flankPx,1400,200,36,1200,39,[20,60,180,255]);
        expect(inferNormalImageAlignments([...fillers,heading],1400,900,flankPx)).toBeInstanceOf(Map);
    });

    it('Signal D：页中独立标题需要大图尺寸、对称留白、洁净侧翼、无同行同伴与真实墨迹',()=>{
        const w=600,h=400;
        const pixels=makeCanvas(w,h);
        const heading=row(200,180,400,204);
        drawTextInk(pixels,w,heading.bbox);
        expect(inferNormalImageAlignments([heading],w,h,pixels).get(heading)).toBe('center');

        // 极小画布（64x48、200x150）与无墨迹画布必须拒绝
        expect(inferNormalImageAlignments([row(16,20,48,32)],64,48,makeCanvas(64,48)).size).toBe(0);
        expect(inferNormalImageAlignments([row(60,60,140,80)],200,150,makeCanvas(200,150)).size).toBe(0);
        expect(inferNormalImageAlignments([heading],w,h,makeCanvas(w,h)).size).toBe(0);

        // 留白不足、偏离页中、同行同伴、左右侧翼污染、侧翼透明、局部底色不匹配
        expect(inferNormalImageAlignments([row(20,180,580,204)],w,h,pixels).size).toBe(0);
        expect(inferNormalImageAlignments([row(240,180,440,204)],w,h,pixels).size).toBe(0);
        expect(inferNormalImageAlignments([heading,{...row(450,182,520,202),guardOnly:true}],w,h,pixels).size).toBe(0);

        const dirtyL=pixels.slice();fillRect(dirtyL,w,20,188,60,196,[20,20,20,255]);
        expect(inferNormalImageAlignments([heading],w,h,dirtyL).size).toBe(0);
        const dirtyR=pixels.slice();fillRect(dirtyR,w,540,188,580,196,[20,20,20,255]);
        expect(inferNormalImageAlignments([heading],w,h,dirtyR).size).toBe(0);
        const badBg=pixels.slice();badBg[(192*w+198)*4+3]=0;badBg[(192*w+199)*4+3]=0;
        expect(inferNormalImageAlignments([heading],w,h,badBg).size).toBe(0);

        // 已有 center 或强烈 left/right 的标题跳过 Signal D；比较预算耗尽返回空 Map
        const leftTop=row(200,180,400,204),leftBot=row(200,220,300,244);
        expect(inferNormalImageAlignments([leftTop,leftBot],w,h,pixels).get(leftTop)).toBe('left');
        const hugePeers=Array.from({length:250},(_,i)=>row(200,40+(i%50)*10,400,52+(i%50)*10));
        expect(inferNormalImageAlignments(hugePeers,1000,1000,makeCanvas(1000,1000)).size).toBe(0);
        // 触发 Signal D 同行同伴检查处的预算耗尽：180 个水平区域（Signal B 耗费约 16,110 对），
        // 再放 20 个满足页中条件且处于不同垂直位置、被阻挡的区域
        const dBase=makeCanvas(1200,2400);
        const dNoise=Array.from({length:170},(_,i)=>row(40+(i%10)*100,40+Math.floor(i/10)*20,120+(i%10)*100,52+Math.floor(i/10)*20));
        const dCentered=Array.from({length:110},(_,i)=>row(500,500+i*15,700,510+i*15));
        expect(inferNormalImageAlignments([...dNoise,...dCentered],1200,2400,dBase).size).toBe(0);
    });

    it('Signal D 与 Signal C 的像素预算耗尽路径直接返回 false 不抛错',()=>{
        // 14 个恰好 1000x70 的框在 Signal A 不超预算（boxH=70<=80），总计 ~1_005_000 > 1_000_000
        // 第 14 个跳过 Signal A，随后在 Signal D 的侧翼/墨迹扫描中验证耗尽分支
        const w=1200,h=1200;
        const px=makeCanvas(w,h);
        const rows13=Array.from({length:13},(_,i)=>row(100,20+i*85,1100,90+i*85));
        const last=row(400,1130,800,1180);
        drawTextInk(px,w,last.bbox);
        // 在 last 上方留出图标并测试无像素消耗冲突
        fillRect(px,w,580,1095,620,1120,[20,60,180,255]);
        expect(inferNormalImageAlignments([...rows13,last],w,h,px)).toBeInstanceOf(Map);

        // 精确验证 Signal D 墨迹循环内像素预算耗尽：13 个 986x70 框在 Signal A 中共耗约 921k，
        // 若不先耗在 Signal C，只需让 preA 处于同一侧翼或带 guardOnly 阻挡？改用 y=30 上贴满色条让 Signal C 立即在 y=28 退出且 vGap<2!
        const dInkW=1000,dInkH=500;
        const dInkPx=makeCanvas(dInkW,dInkH);
        const preA=Array.from({length:13},(_,i)=>row(50,10+i*10,1036,80+i*10));
        // 在 preA 上方 2px 处画一条 1000px 色带，使 Signal C 立即命中并以 vGap<2 早退（几乎不耗像素）
        for(let i=0;i<13;i++)fillRect(dInkPx,dInkW,50,8+i*10,1036,9+i*10,[20,60,180,255]);
        const target=row(300,360,700,410);
        // 仅在 bottom 行（第 49 行）绘墨迹，预算足够测 flank + 前几行，不足扫完整个 target
        fillRect(dInkPx,dInkW,310,400,690,408,[20,20,20,255]);
        expect(inferNormalImageAlignments([...preA,target],dInkW,dInkH,dInkPx).has(target)).toBe(false);
        // 精确击中 Signal C 隔离校验像素预算耗尽分支（行 282）：
        // 14 * (980*70+1824)=985_936；drainA2 (412*20+1824)=10_064 -> 996_000；
        // iconCaption Signal A (20*20+1824)=2_224 -> 998_224；Phase1+2 = 29*60 = 1_740 -> 999_964，
        // 仅剩 36px < 隔离校验所需的 24*2 + 28 = 76px
        const isoW=1000,isoH=300;
        const isoPx=makeCanvas(isoW,isoH);
        const drainA1=Array.from({length:14},()=>row(0,10,980,80));
        const drainA2=row(0,10,412,30);
        const iconCaption=row(20,200,40,220);
        fillRect(isoPx,isoW,18,174,42,198,[20,60,180,255]);
        expect(inferNormalImageAlignments([...drainA1,drainA2,iconCaption],isoW,isoH,isoPx).has(iconCaption)).toBe(false);
    });

    it('Signal E：从显式 textAlign="center" 或既有信号向同中心轴上下三行迭代传播，阻挡/偏移/强左右票不传播',()=>{
        const l1:ImageTextRegion={...row(100,40,300,60),textAlign:'center'};
        const l2=row(102,72,298,92);
        const l3=row(98,104,302,124);
        const l0=row(100,10,300,30);
        const propagated=inferNormalImageAlignments([l0,l1,l2,l3],600,400);
        expect(propagated.get(l0)).toBe('center');
        expect(propagated.get(l2)).toBe('center');
        expect(propagated.get(l3)).toBe('center');

        // 强左右票、间距过大、中心偏移、水平交叠不足、存在阻挡区域均不传播
        const far=row(100,190,300,210);
        const shifted=row(130,72,330,92);
        const blocker:ImageTextRegion={...row(180,62,220,70),guardOnly:true};
        const leftAnchor=row(100,320,400,340),leftPeer=row(100,350,250,370);
        const sideChecked=inferNormalImageAlignments([l1,far,leftAnchor,leftPeer],600,400);
        expect(sideChecked.has(far)).toBe(false);
        expect(sideChecked.get(leftAnchor)).toBe('left');
        expect(sideChecked.get(leftPeer)).toBe('left');
        expect(inferNormalImageAlignments([l1,shifted],600,400).has(shifted)).toBe(false);
        expect(inferNormalImageAlignments([l1,l2,blocker],600,400).has(l2)).toBe(false);
        // 强 left 票紧贴居中锚点正下方仍不被传播覆盖
        const vetoSeed:ImageTextRegion={...row(100,40,300,60),textAlign:'center'};
        const vetoBelow=row(100,72,300,92),vetoWide=row(100,104,450,124);
        expect(inferNormalImageAlignments([vetoSeed,vetoBelow,vetoWide],600,400).get(vetoBelow)).toBe('left');
        // 水平重叠 < minW*0.5 但中心仍在误差外也拒绝；同时构造窄行+宽行但中心接近而交叠不足（通过重叠为负测试）
        const overlapAnchor:ImageTextRegion={...row(100,40,200,60),textAlign:'center'};
        const narrowShift=row(156,72,176,92);
        expect(inferNormalImageAlignments([overlapAnchor,narrowShift],600,400).has(narrowShift)).toBe(false);

        // 精确击中 Signal D 同行同伴检查预算耗尽（行 416）：249 个同宽噪声 + 1 个无同行页中标题 + 2000 个 guardOnly
        const dNoise=Array.from({length:249},(_,i)=>row(40,10+i*11,240,20+i*11));
        const dTarget=row(400,2800,600,2810);
        const dGuards=Array.from({length:2000},()=>({...row(40,2900,240,2910),guardOnly:true as const}));
        expect(inferNormalImageAlignments([...dNoise,dTarget,...dGuards],1000,3000,makeCanvas(1000,3000)).size).toBe(0);

        // 精确击中 Signal E 候选循环预算耗尽（行 445）：255 个同宽区域（Signal B 耗费 32_385）+ 2 个 center 种子
        const eNoise=Array.from({length:253},(_,i)=>row(40,10+i*11,240,20+i*11));
        const eSeed1:ImageTextRegion={...row(400,100,600,110),textAlign:'center'};
        const eSeed2:ImageTextRegion={...row(400,500,600,510),textAlign:'center'};
        expect(inferNormalImageAlignments([...eNoise,eSeed1,eSeed2],1000,3000).size).toBe(0);

        // 精确击中 Signal E 阻挡循环预算耗尽（行 454）：255 个同宽区域（Signal B 耗费 32_385）+ 1 个紧邻候选 + 500 个 guardOnly
        const bNoise=Array.from({length:253},(_,i)=>row(40,10+i*11,240,20+i*11));
        const bSeed:ImageTextRegion={...row(400,100,600,110),textAlign:'center'};
        const bCand=row(400,115,600,125);
        const bGuards=Array.from({length:500},()=>({...row(40,2900,240,2910),guardOnly:true as const}));
        expect(inferNormalImageAlignments([...bNoise,bSeed,bCand,...bGuards],1000,3000).size).toBe(0);
    });

    it('Pair 1 信息图布局：标题、MacBook Neo 2、来源、Expected Specifications 与 6 组双行图标栈全部居中',()=>{
        const w=1000,h=1200;
        const px=makeCanvas(w,h);
        const headline=row(200,60,800,120);
        const product:ImageTextRegion={...row(340,145,660,185),preserveSource:true};
        const subhead=row(260,210,740,242);
        const source=row(370,262,630,282);
        const specs=row(330,380,670,412);
        for(const r of [headline,product,subhead,source,specs])drawTextInk(px,w,r.bbox);

        const iconLines:ImageTextRegion[]=[];
        const cols=[200,500,800];
        const rowsY=[540,760];
        for(const baseY of rowsY){
            for(const cx of cols){
                fillRect(px,w,cx-20,baseY-54,cx+20,baseY-14,[30,80,200,255]);
                const topLine=row(cx-60,baseY,cx+60,baseY+20);
                const botLine=row(cx-60,baseY+28,cx+60,baseY+48);
                drawTextInk(px,w,topLine.bbox);
                drawTextInk(px,w,botLine.bbox);
                iconLines.push(topLine,botLine);
            }
        }
        const all=[headline,product,subhead,source,specs,...iconLines];
        const map=inferNormalImageAlignments(all,w,h,px);
        expect(map.get(headline)).toBe('center');
        expect(map.get(product)).toBe('center');
        expect(map.get(subhead)).toBe('center');
        expect(map.get(source)).toBe('center');
        expect(map.get(specs)).toBe('center');
        for(const r of iconLines)expect(map.get(r)).toBe('center');
    });

    it('Pair 2 左对齐文章布局（含蓝底高亮与上方宽配图）：绝不误判为居中',()=>{
        const w=1036,h=794;
        const px=makeCanvas(w,h);
        // 上方宽配图（超过 120px 高）
        fillRect(px,w,28,20,1008,340,[60,90,120,255]);
        // 左对齐文章行，首两行带局部浅蓝选区高亮
        fillRect(px,w,602,472,920,502,[180,213,255,255]);
        fillRect(px,w,28,513,654,543,[180,213,255,255]);
        const article=[
            row(28,472,922,502),
            row(28,513,890,543),
            row(28,554,910,584),
            row(28,595,520,625),
        ];
        for(const r of article)drawTextInk(px,w,r.bbox);
        const map=inferNormalImageAlignments(article,w,h,px);
        for(const r of article){
            expect(map.get(r)).not.toBe('center');
            expect(map.get(r)).toBe('left');
        }
    });
});

