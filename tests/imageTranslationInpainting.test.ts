import {afterEach, describe, expect, it, vi} from 'vitest';
import {createHash} from 'node:crypto';
import {consumeInpaintExtraDirtyRects,getInpaintDirtyRects,imageMaskBoxIntersects,imageMaskBoxes,inpaintTextRegions,planImageGradientRepair} from '@/src/features/image-translation/services/inpainting';
import {IMAGE_DIRECTIONAL_REPAIR_BUDGET,repairDirectionalImageBackground} from '@/src/features/image-translation/services/directionalTextRepair';
import {ImageAlphaProtectionUnavailableError,type MangaAlphaProtection} from '@/src/features/image-translation/services/mangaAlphaProtection';
import {rotatedSpineFixture} from './helpers/rotatedSpineFixture';

function solidPixels(width: number, height: number, color = [180, 200, 220, 255]): Uint8ClampedArray {
    const result = new Uint8ClampedArray(width * height * 4);
    for (let index = 0; index < result.length; index += 4) result.set(color, index);
    return result;
}

function line(x0: number, y0: number, x1: number, y1: number) {
    return {text: '文字', bbox: {x0, y0, x1, y1}};
}

function clippedOutlineFixture(side: 'top' | 'bottom', count = 9, connected = false) {
    const width = 92, height = 64, region = line(24, 21, 63, 37);
    const source = solidPixels(width, height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        source.set([122 + x % 26 * 5, 131 + y * 2, 181 + (x + y) % 13 * 3, 255], (y * width + x) * 4);
    }
    const original = source.slice();
    const [mask] = imageMaskBoxes(region, width, height);
    const edge = side === 'top' ? mask.y0 - 1 : mask.y1;
    const direction = side === 'top' ? 1 : -1;
    const mark = (x: number, y: number) => source.set([14, 18, 23, 255], (y * width + x) * 4);
    for (let y = mask.y0 + 4; y < mask.y1 - 4; y++) for (let x = 27; x < 51; x++) mark(x, y);
    for (let x = 28; x < 28 + count; x++) {
        mark(x, edge);
        if (connected) {mark(x, edge + direction);mark(x, edge + direction * 2);}
    }
    const referenceWithoutSamples = source.slice();
    // 此透明点在扩散通常读取的单像素外沿之外，只拒绝新的多层取样。
    referenceWithoutSamples[((mask.y0 - 4) * width + mask.x0 - 3) * 4 + 3] = 254;
    const before = inpaintTextRegions(referenceWithoutSamples, width, height, [region]);
    const interior = (data: Uint8ClampedArray) => {
        const rows = [];
        for (let y = mask.y0; y < mask.y1; y++) rows.push(...data.slice((y * width + mask.x0) * 4, (y * width + mask.x1) * 4));
        return rows;
    };
    return {source, original, width, height, region, edge, direction, mask, before, interior};
}

describe('普通不透明图的外沿重新取样', () => {
    it.each(['top', 'bottom'] as const)('仅用可靠外层颜色降低 %s 侧在框内形成的暗带，保留整个框外', side => {
        const {source, original, width, height, region, edge, direction, mask, before} = clippedOutlineFixture(side);
        const saved = source.slice(), after = inpaintTextRegions(source, width, height, [region], true);
        expect(after).toBe(source);
        const point = ((edge + direction) * width + 31) * 4;
        expect(Math.abs(after[point] - original[point])).toBeLessThan(Math.abs(before[point] - original[point]));
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            if (x >= mask.x0 && x < mask.x1 && y >= mask.y0 && y < mask.y1) continue;
            const start = (y * width + x) * 4;
            if (after.subarray(start, start + 4).some((value, i) => value !== saved[start + i]))
                throw new Error(`像素 ${x}, ${y} 超出擦除范围`);
        }
    });

    it.each([{count: 3, connected: false}, {count: 9, connected: true}])('离群样本稀疏或连续进入内部时沿用扩散 %j', ({count, connected}) => {
        const {source, width, height, region, before, interior} = clippedOutlineFixture('top', count, connected);
        expect(interior(inpaintTextRegions(source, width, height, [region]))).toEqual(interior(before));
    });

    it('外层取样接近另一个擦除框时，对处理顺序保持一致', () => {
        const {source, width, height, region, before, interior} = clippedOutlineFixture('top');
        const neighbor = line(23, 5, 32, 16);
        const first = inpaintTextRegions(source.slice(), width, height, [region, neighbor], true);
        const last = inpaintTextRegions(source.slice(), width, height, [neighbor, region], true);
        expect(interior(first)).toEqual(interior(before));
        expect(interior(last)).toEqual(interior(before));
    });

    it.each([200, 400])('密集独立框耗尽外层扫描或分离核对预算后继续普通扩散 %i', count => {
        const fixture = clippedOutlineFixture('top');
        const {mask, region} = fixture, columns = 20;
        const tile = {x:mask.x0 - 4, y:mask.y0 - 4, width:mask.x1 - mask.x0 + 8, height:mask.y1 - mask.y0 + 8};
        const width = tile.width * columns, height = tile.height * Math.ceil(count / columns);
        const bitmap = new Uint8ClampedArray(width * height * 4);
        const regions = Array.from({length: count}, (_, i) => {
            const x = i % columns * tile.width, y = Math.floor(i / columns) * tile.height;
            for (let row = 0; row < tile.height; row++) {
                const src = ((row + tile.y) * fixture.width + tile.x) * 4;
                bitmap.set(fixture.source.subarray(src, src + tile.width * 4), ((y + row) * width + x) * 4);
            }
            return line(region.bbox.x0 - tile.x + x, region.bbox.y0 - tile.y + y,
                region.bbox.x1 - tile.x + x, region.bbox.y1 - tile.y + y);
        });
        const repaired = inpaintTextRegions(bitmap, width, height, regions, true);
        const first = ((mask.y0 - tile.y) * width + 31 - tile.x) * 4;
        const prior = fixture.before[(mask.y0 * fixture.width + 31) * 4];
        const lastTile = count - 1;
        const last = first + ((lastTile % columns) * tile.width + Math.floor(lastTile / columns) * tile.height * width) * 4;
        expect(repaired[first]).not.toBe(prior);
        expect(repaired[last]).toBe(prior);
    });
});

function protectedRuns(height:number,coordinates:Array<[number,number,number]>):MangaAlphaProtection {
    const sorted=coordinates.slice().sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
    const rowStarts=new Uint32Array(height+1);let cursor=0;
    for(let y=0;y<=height;y++){while(cursor<sorted.length&&sorted[cursor][0]<y)cursor++;rowStarts[y]=cursor;}
    return {runs:Uint16Array.from(sorted.flat()),rowStarts,rectangles:[]};
}

function boundaryFixture(kind: string) {
    const width = 300, height = 120, background = [231, 242, 247, 185];
    const source = solidPixels(width, height, background);
    const pixel = (x: number, y: number, color: number[]) => source.set(color, (y * width + x) * 4);
    for (let y = 35; y < 76; y++) for (let x = 60; x < 76; x++) pixel(x, y, [15, 24, 29, 255]);
    if (kind === 'gray-fringe' || kind === 'color-fringe') {
        const color = kind === 'gray-fringe' ? [245, 245, 245, 255] : [255, 250, 245, 255];
        for (let y = 74; y < 76; y++) for (let x = 60; x < 76; x++) pixel(x, y, color);
    } else if (kind === 'long-rule') {
        for (let x = 45; x < 235; x++) pixel(x, 75, [15, 24, 29, 255]);
    } else if (kind === 'short-icon') {
        for (let y = 69; y < 76; y++) for (let x = 130; x < 138; x++) pixel(x, y, [15, 24, 29, 255]);
    } else if (kind === 'touching-decoration') {
        for (let x = 75; x < 95; x++) pixel(x, 75, [15, 24, 29, 255]);
    } else if (kind === 'isolated-dot') {
        pixel(160, 75, [15, 24, 29, 255]);
    } else if (kind === 'nearby-pattern') {
        pixel(150, 80, [255, 0, 0, 255]);
    } else if (kind === 'gradient') {
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixel(x, y, [220 + Math.floor(x / 15), 231 + Math.floor(x / 15), 236 + Math.floor(x / 15), 185]);
        for (let y = 35; y < 76; y++) for (let x = 60; x < 76; x++) pixel(x, y, [15, 24, 29, 255]);
    } else if (kind === 'alpha-edge') {
        for (let y = 76; y < height; y++) for (let x = 0; x < width; x++) pixel(x, y, [0, 0, 0, 0]);
    } else if (kind === 'outer-texture') {
        pixel(100, 76, [110, 170, 180, 185]);
    } else if (kind.startsWith('channel-')) {
        const channel = Number(kind.slice(-1)), color = [...background];
        color[channel] -= 1;
        for (let y = 74; y < 76; y++) for (let x = 60; x < 76; x++) pixel(x, y, background);
        // 紧邻蒙版的上、下、左、右四段均需完整验证，单字节差异也不可被多数色吞掉。
        const [x, y] = [[100, 25], [100, 74], [35, 45], [244, 45]][channel];
        pixel(x, y, color);
    }
    return {source, width, height, background, boxes: [line(40, 30, 240, 70)]};
}

function knownHoleFixture() {
    const width = 64, height = 48, source = solidPixels(width, height);
    const boxes = [line(16, 12, 44, 16), line(16, 16, 20, 32), line(16, 32, 44, 36), line(40, 16, 44, 32)];
    for (let y = 22; y < 27; y++) for (let x = 27; x < 32; x++) source.set([255, 0, 0, 155], (y * width + x) * 4);
    // 一条红线接触孔洞左边界；仅检查外矩形周长会漏掉它。
    for (let y = 22; y < 27; y++) source.set([255, 0, 0, 155], (y * width + 22) * 4);
    source.set([0, 0, 0, 255], (14 * width + 30) * 4);
    return {source, width, height, boxes};
}

function diagonalImage(direction: number) {
    const width = 160, height = 96, clean = new Uint8ClampedArray(width * height * 4);
    const region = line(31, 34, 129, 49);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const distance = x - direction * (y - 41);
        const start = distance < 65 ? [26, 70, 125] : [230, 222, 200];
        const color = distance < 78 ? start : [155, 58, 29];
        clean.set([...color, 255], (y * width + x) * 4);
    }
    const source = clean.slice();
    for (let y = 34; y < 49; y++) for (let x = 31; x < 129; x++) {
        if (x % 8 < 3 || y === 34 || y === 48) source.set([245, 244, 242, 255], (y * width + x) * 4);
    }
    return {source, clean, width, height, region};
}

function directionalFrame(direction = 1) {
    const {source, clean, width, height, region} = diagonalImage(direction);
    const [box] = imageMaskBoxes(region, width, height);
    return {source, clean, width, height, left: box.x0 - 1, top: box.y0 - 1,
        columns: box.x1 - box.x0 + 2, rows: box.y1 - box.y0 + 2};
}

afterEach(() => vi.unstubAllGlobals());

describe('图片文字背景修复', () => {
    it.each([-1, 1])('沿四边可核实的斜向背景恢复字框里的图案 %s', direction => {
        const {source, clean, width, height, region} = diagonalImage(direction);
        const original = source.slice();
        expect(inpaintTextRegions(source, width, height, [region])).toEqual(clean);
        expect(source).toEqual(original);
    });
    it('沿半像素斜向采样时只修补框内，已核实的斜边没有被摊开成色带', () => {
        const {source, clean, width, left, top, columns, rows} = directionalFrame(.5);
        const original = source.slice();
        expect(repairDirectionalImageBackground(source, width, left, top, columns, rows,
            {remaining: IMAGE_DIRECTIONAL_REPAIR_BUDGET})).toBe(true);
        let edgePixels = 0, outsideChanges = 0;
        for (let y = 0; y < source.length / (width * 4); y++) for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * 4;
            if (x <= left || x >= left + columns - 1 || y <= top || y >= top + rows - 1) {
                for (let c = 0; c < 4; c++) {
                    if (source[offset + c] !== original[offset + c]) outsideChanges++;
                }
            } else if (source[offset] !== clean[offset]) edgePixels++;
        }
        expect(outsideChanges).toBe(0);
        expect(edgePixels).toBeLessThanOrEqual(2 * rows);
    });
    it.each([[47, 20], [90, 8], [150, 57], [60, 35], [350, 56]])(
        '过窄、过深或过大的观察区保持原样 %s × %s', (columns, rows) => {
            const width = columns + 2, source = solidPixels(width, rows + 2), original = source.slice();
            const budget = {remaining: IMAGE_DIRECTIONAL_REPAIR_BUDGET};
            expect(repairDirectionalImageBackground(source, width, 1, 1, columns, rows, budget)).toBe(false);
            expect(source).toEqual(original);
            expect(budget.remaining).toBe(IMAGE_DIRECTIONAL_REPAIR_BUDGET);
        },
    );
    it.each(['budget', 'transparent', 'poor-match', 'independent-columns', 'repeated', 'left-side', 'right-side'] as const)(
        '斜向条件未确认则不改写原像素 %s', kind => {
            const {source, width, left, top, columns, rows} = directionalFrame();
            const right = left + columns - 1, bottom = top + rows - 1;
            const maxShift = Math.min(32, Math.floor((columns - 1) / 4), Math.floor((rows - 1) * 1.5));
            const at = (x: number, y: number) => (y * width + x) * 4;
            if (kind === 'transparent') source[at(left + 12, top + 10) + 3] = 120;
            if (kind === 'poor-match') {
                for (let x = left; x <= right; x++) {
                    const offset = at(x, bottom);
                    for (let c = 0; c < 3; c++) source[offset + c] = Math.min(255, source[offset + c] + 58);
                }
            }
            if (kind === 'independent-columns') {
                const parity = (maxShift + rows - 1 + 1) % 2;
                for (let x = left + parity; x <= right; x += 2) source.set([255, 0, 255, 255], at(x, bottom));
            }
            if (kind === 'repeated') {
                for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
                    const color = ((x - y + 140) % 7) < 3 ? [20, 54, 72, 255] : [224, 198, 140, 255];
                    source.set(color, at(x, y));
                }
            }
            if (kind === 'left-side' || kind === 'right-side') {
                const x = kind === 'left-side' ? left : right;
                for (let y = top + 1; y < bottom; y++) source.set([255, 0, 255, 255], at(x, y));
            }
            const budget = {remaining: kind === 'budget' ? 1 : IMAGE_DIRECTIONAL_REPAIR_BUDGET};
            const original = source.slice(), remaining = budget.remaining;
            expect(repairDirectionalImageBackground(source, width, left, top, columns, rows, budget)).toBe(false);
            expect(source).toEqual(original);
            if (kind === 'budget') expect(budget.remaining).toBe(remaining);
            else expect(budget.remaining).toBeLessThan(remaining);
        },
    );
    it('普通图片的独立旋转字框恢复书脊逐列原像素，未知、相接或组合框沿用既有修补',()=>{
        const f=rotatedSpineFixture(),before=f.pixels.slice(),{width,height,region}=f;
        expect(inpaintTextRegions(f.pixels,width,height,[region])).toEqual(f.background);
        expect(f.pixels).toEqual(before);
        const normal={...region,quarterTurn:undefined};
        const neighbour={text:'OTHER',bbox:{x0:57,y0:24,x1:69,y1:38}};
        expect(inpaintTextRegions(f.pixels,width,height,[region,neighbour])).toEqual(inpaintTextRegions(f.pixels,width,height,[normal,neighbour]));
        const sourceBoxes=[region.bbox,neighbour.bbox];
        expect(inpaintTextRegions(f.pixels,width,height,[{...region,sourceBoxes}])).toEqual(inpaintTextRegions(f.pixels,width,height,[{...normal,sourceBoxes}]));
        f.pixels[f.offset(40,12)]++;
        expect(inpaintTextRegions(f.pixels,width,height,[region])).toEqual(inpaintTextRegions(f.pixels,width,height,[normal]));
    });
    it.each([
        [0,1,1,4,4],[12,-1,1,4,4],[12,1,-1,4,4],[12,1,1,2,4],[12,1,1,4,2],
        [12,10,1,4,4],[12,1,10,4,4],[12,1.5,1,4,4],[NaN,1,1,4,4],
    ])('无效渐变范围不建立写入计划：%j',(...args:number[])=>{
        expect(planImageGradientRepair(solidPixels(12,12),...args as [number,number,number,number,number])).toBeUndefined();
    });
    it('渐变计划不写原图，冻结四角颜色并限制目标尺寸和写入边界',()=>{
        const width=16,height=16,source=solidPixels(width,height);
        for(let y=0;y<height;y++)for(let x=0;x<width;x++)source.set([30+x*4,40+y*3,90+x+y,255],(y*width+x)*4);
        const clean=source.slice();source.set([0,0,0,255],(7*width+7)*4);
        const original=source.slice(),repair=planImageGradientRepair(source,width,3,3,10,10,true)!;
        expect(repair).toBeTypeOf('function');expect(source).toEqual(original);
        const wrong=new Uint8ClampedArray(12).fill(37);expect(()=>repair(wrong)).toThrow('尺寸不一致');expect(wrong.every(value=>value===37)).toBe(true);
        source.fill(0);const result=original.slice();repair(result);expect(result).toEqual(clean);
    });
    it.each([0,127,254])('内部 alpha=%s 时不能仅凭不透明渐变外周铺平透明图案',alpha=>{
        const pixels=solidPixels(12,12);
        for(let y=0;y<12;y++)for(let x=0;x<12;x++)pixels.set([50+x,70+y,90,255],(y*12+x)*4);
        pixels[(6*12+6)*4+3]=alpha;const original=pixels.slice();
        expect(planImageGradientRepair(pixels,12,2,2,8,8,true)).toBeUndefined();expect(pixels).toEqual(original);
    });
    it('已判为复杂的同色边界不被渐变专用准入降为纯色；普通修补仍可使用它',()=>{
        const pixels=solidPixels(12,12);
        expect(planImageGradientRepair(pixels,12,2,2,8,8,true)).toBeUndefined();
        expect(planImageGradientRepair(pixels,12,2,2,8,8)).toBeTypeOf('function');
    });
    it('渐变边界中存在透明变化时保持原有alpha扩散，不按不透明底色铺平',()=>{
        const width=64,height=48,pixels=solidPixels(width,height),region=line(16,16,48,32);
        for(let y=0;y<height;y++)for(let x=0;x<width;x++)pixels.set([100+x,120+y,180,255],(y*width+x)*4);
        const [box]=imageMaskBoxes(region,width,height);
        for(let x=box.x0;x<box.x1;x++)pixels[(box.y1*width+x)*4+3]=120;
        const result=inpaintTextRegions(pixels,width,height,[region]);
        expect(result[((box.y1-1)*width+32)*4+3]).toBeLessThan(255);
        expect(result[(box.y1*width+32)*4+3]).toBe(120);
    });
    it('二维渐变清字不产生扩散接缝，修复边界外逐字节不变', () => {
        const width=160,height=100,clean=solidPixels(width,height);
        for(let y=0;y<height;y++)for(let x=0;x<width;x++)clean.set([Math.round(30+x*.6+y*.3),Math.round(80+y*.5),Math.round(170-x*.2),255],(y*width+x)*4);
        const source=clean.slice(),region=line(20,25,140,75);
        for(let y=25;y<75;y++)for(let x=20;x<140;x++)if(x%12<6)source.set([5,5,5,255],(y*width+x)*4);
        const result=inpaintTextRegions(source,width,height,[region]);
        const [box]=imageMaskBoxes(region,width,height);
        let maxError=0;
        for(let y=0;y<height;y++)for(let x=0;x<width;x++)for(let channel=0;channel<4;channel++){
            const index=(y*width+x)*4+channel;
            if(x>=box.x0&&x<box.x1&&y>=box.y0&&y<box.y1)maxError=Math.max(maxError,Math.abs(result[index]-clean[index]));
            else expect(result[index]).toBe(source[index]);
        }
        expect(maxError).toBeLessThanOrEqual(1);
    });
    it('只读上下文的低alpha也不作为种子，纯色仍无队列且不改保护RGBA',()=>{
        const w=64,h=48,p=solidPixels(w,h,[232,219,191,96]),queues:number[]=[],Queue=Uint32Array;
        const r=line(20,20,40,28),hole=(22*w+42)*4;
        // 真实mask为[18,18,42,30)，x42只在其一像素读取上下文。
        p.set([17,53,191,32],hole);p.set([1,3,5,255],(24*w+25)*4);
        const proof=protectedRuns(h,[[22,0,1],[22,2,3],[22,42,43],[22,62,63]]);
        vi.stubGlobal('Uint32Array',class extends Queue {constructor(size:number){super(size);queues.push(size);}});
        const result=inpaintTextRegions(p,w,h,[r],true,proof);
        expect(queues).toEqual([]);expect(Array.from(result.subarray(hole,hole+4))).toEqual([17,53,191,32]);
        expect(Array.from(result.subarray((22*w+41)*4,(22*w+41)*4+4))).toEqual([232,219,191,96]);
        expect(Array.from(result.subarray((24*w+25)*4,(24*w+25)*4+4))).toEqual([232,219,191,96]);
    });
    it.each([false,true])('透明保护闭环不能跨环填纯色，非均匀=%s均拒绝不可达原字岛',nonuniform=>{
        const w=64,h=48,p=solidPixels(w,h),r=line(12,12,52,36),coordinates:Array<[number,number,number]>=[];
        for(let y=16;y<32;y++){
            const spans:Array<[number,number]>=y===16||y===31?[[20,44]]:[[20,21],[43,44]];
            for(const [x0,x1] of spans){coordinates.push([y,x0,x1]);for(let x=x0;x<x1;x++)p.set([17,53,191,0],(y*w+x)*4);}
        }
        p.set([1,3,5,255],(24*w+30)*4);
        if(nonuniform)p.set([181,200,220,255],(9*w+24)*4);
        const before=p.slice(),proof=protectedRuns(h,coordinates);
        expect(()=>inpaintTextRegions(p,w,h,[r],false,proof)).toThrow(ImageAlphaProtectionUnavailableError);
        expect(p).toEqual(before);
    });
    it('实际待修蒙版全部受保护时不分配队列，不写入原RGBA',()=>{
        const w=32,h=24,p=solidPixels(w,h,[17,53,191,0]),before=p.slice(),Queue=Uint32Array,queues:number[]=[];
        const proof=protectedRuns(h,Array.from({length:10},(_,y)=>[y+6,6,20]));
        vi.stubGlobal('Uint32Array',class extends Queue {constructor(size:number){super(size);queues.push(size);}});
        expect(inpaintTextRegions(p,w,h,[line(8,8,18,14)],true,proof)).toBe(p);
        expect(p).toEqual(before);expect(queues).toEqual([]);
    });
    it('非均匀边界仍只采mask0，两个分离簇共同保护孔与隐藏RGB',()=>{
        const w=64,h=48,p=solidPixels(w,h),boxes=[line(10,16,18,26),line(40,16,48,26)];
        const proof=protectedRuns(h,[[20,0,1],[20,12,13],[20,42,43],[20,62,63]]);
        p.set([17,53,191,0],(20*w+12)*4);p.set([27,63,181,32],(20*w+42)*4);
        p.set([181,200,220,255],(13*w+12)*4);p.set([179,200,220,255],(13*w+42)*4);
        const result=inpaintTextRegions(p,w,h,boxes,false,proof);
        expect(Array.from(result.subarray((20*w+12)*4,(20*w+12)*4+4))).toEqual([17,53,191,0]);
        expect(Array.from(result.subarray((20*w+42)*4,(20*w+42)*4+4))).toEqual([27,63,181,32]);
        for(let y=14;y<28;y++)for(const [x0,x1]of [[8,20],[38,50]])for(let x=x0;x<x1;x++){
            if(x===12&&y===20||x===42&&y===20)continue;
            expect(result[(y*w+x)*4+3]).toBe(255);
        }
    });
    it('保护规划复用普通图精确余量与半开边界，不使用漫画字号扩张',()=>{
        expect(imageMaskBoxes({...line(10,10,40,40),fontSize:100},64,48)).toEqual([{x0:7,y0:7,x1:43,y1:43}]);
        expect(imageMaskBoxes({...line(10,10,40,40),sourceBoxes:[line(-1,0,4,4).bbox,line(60,44,68,52).bbox,line(NaN,0,1,1).bbox]},64,48))
            .toEqual([{x0:0,y0:0,x1:6,y1:6},{x0:58,y0:42,x1:64,y1:48}]);
        expect(imageMaskBoxes({...line(10,10,40,40),sourceBoxes:[]},64,48)).toEqual([]);
    });
    it.each([
        ['分离和触图边', [[-2, -2, 8, 8], [60, 60, 72, 72], [30, 20, 40, 30]], '8eb6e03e85b61098bc3f80a55d308193350aa391e407bc441f34e1dbd4f8d034'],
        ['后来桥接', [[10, 10, 20, 20], [35, 10, 45, 20], [19, 10, 36, 20]], '70a03e5e598e7c03179856fbb641d13899201714c0a6e3fa12ce566e6a8ea7e5'],
        ['八邻域角相接', [[10, 10, 20, 20], [24, 24, 34, 34]], 'bdf0a4d17a937c881cc31a33483de88098b07443971d6ea16d603ccecf850545'],
    ] as const)('%s 的半透明渐变逐字节保留基线修补结果', (_name, coordinates, expected) => {
        const source = new Uint8ClampedArray(80 * 80 * 4);
        for (let y = 0; y < 80; y++) for (let x = 0; x < 80; x++) {
            source.set([x * 3, y * 3, (x + y) * 2, (x + y) % 4 === 0 ? 0 : 128], (y * 80 + x) * 4);
        }
        const boxes = coordinates.map(([x0, y0, x1, y1]) => line(x0, y0, x1, y1));
        // 摘要来自性能修改前 55cb1513 的整图蒙版算法，防止局部坐标或簇边界改变颜色/透明度。
        const result = inpaintTextRegions(source, 80, 80, boxes);
        expect(createHash('sha256').update(result).digest('hex')).toBe(expected);
        expect(inpaintTextRegions(source.slice(), 80, 80, boxes, true)).toEqual(result);
    });

    it('可显式复用独占像素，默认仍保留输入；无框时也不复制独占缓冲', () => {
        const source = solidPixels(30, 20);
        source.set([0, 0, 0, 255], (8 * 30 + 12) * 4);
        const boxes = [line(5, 5, 15, 12)];
        const expected = inpaintTextRegions(source, 30, 20, boxes);
        const owned = source.slice();
        expect(inpaintTextRegions(owned, 30, 20, boxes, true)).toBe(owned);
        expect(owned).toEqual(expected);
        expect(source[(8 * 30 + 12) * 4]).toBe(0);
        expect(inpaintTextRegions(owned, 30, 20, [], true)).toBe(owned);
    });

    it('大图稀疏文字只分配局部蒙版，不分配整图蒙版或额外 RGBA 副本', () => {
        const source = solidPixels(1024, 1024);
        const boxes = [line(20, 20, 40, 30), line(900, 900, 920, 910)];
        source.set([0, 0, 0, 255], (25 * 1024 + 30) * 4);
        source.set([0, 0, 0, 255], (905 * 1024 + 910) * 4);
        const masks: number[] = [];
        const Mask = Uint8Array, Pixels = Uint8ClampedArray;
        vi.stubGlobal('Uint8Array', class extends Mask {
            constructor(size: number) {super(size); masks.push(size);}
        });
        const copies = vi.fn();
        vi.stubGlobal('Uint8ClampedArray', class extends Pixels {
            constructor(input: Uint8ClampedArray) {super(input); copies();}
        });
        const output = inpaintTextRegions(source, 1024, 1024, boxes, true);
        expect(output).toBe(source);
        expect(masks).toEqual([26 * 16, 26 * 16]);
        expect(copies).not.toHaveBeenCalled();
        expect(Array.from(output.slice((25 * 1024 + 30) * 4, (25 * 1024 + 30) * 4 + 4))).toEqual([180, 200, 220, 255]);
        expect(Array.from(output.slice((905 * 1024 + 910) * 4, (905 * 1024 + 910) * 4 + 4))).toEqual([180, 200, 220, 255]);
    });

    it('后来的文字桥接两个相邻修复区域，跨簇去重且不改变像素结果', () => {
        const source = solidPixels(60, 60);
        const boxes = [line(8, 8, 16, 16), line(32, 8, 40, 16), line(15, 8, 33, 16), line(8, 32, 16, 40)];
        for (const {bbox} of boxes) source.set([0, 0, 0, 255], (bbox.y0 * 60 + bbox.x0) * 4);
        expect(inpaintTextRegions(source, 60, 60, boxes)).toEqual(solidPixels(60, 60));
        expect(inpaintTextRegions(source, 60, 60, boxes.slice().reverse())).toEqual(solidPixels(60, 60));
    });
    it('小字两像素边缘清理覆盖 OCR 未含的链接下划线，不把绿色向背景扩散', () => {
        const source = solidPixels(60, 25, [255, 255, 255, 255]);
        for (let x = 10; x < 40; x++) source.set([0, 180, 70, 255], (16 * 60 + x) * 4);
        source.set([0, 180, 70, 255], (8 * 60 + 20) * 4);
        expect(inpaintTextRegions(source, 60, 25, [line(10, 6, 40, 15)])).toEqual(solidPixels(60, 25, [255, 255, 255, 255]));
    });
    it('整段排版只擦除源行框，行间图案与短末行旁的像素保持原样', () => {
        const source = solidPixels(60, 40);
        const boxes = [line(5, 5, 45, 13).bbox, line(5, 25, 25, 33).bbox];
        source.set([0, 0, 0, 255], (9 * 60 + 10) * 4);
        source.set([0, 0, 0, 255], (29 * 60 + 10) * 4);
        source.set([255, 0, 0, 255], (19 * 60 + 30) * 4);
        source.set([0, 255, 0, 255], (29 * 60 + 40) * 4);
        const result = inpaintTextRegions(source, 60, 40, [{...line(5, 5, 45, 33), sourceBoxes: boxes}]);
        const pixel = (x: number, y: number) => Array.from(result.slice((y * 60 + x) * 4, (y * 60 + x) * 4 + 4));
        expect(pixel(10, 9)).toEqual([180, 200, 220, 255]);
        expect(pixel(10, 29)).toEqual([180, 200, 220, 255]);
        expect(pixel(30, 19)).toEqual([255, 0, 0, 255]);
        expect(pixel(40, 29)).toEqual([0, 255, 0, 255]);
    });
    it('忽略不安全尺寸、无效边界和图片以外的识别框，始终保持独立输出', () => {
        const source = solidPixels(4, 4);
        for (const [width, height] of [[NaN, 4], [4, Infinity], [1.5, 4], [0, 4], [4, 0], [-1, 4], [10, 10]]) {
            const output = inpaintTextRegions(source, width, height, [line(0, 0, 1, 1)]);
            expect(output).toEqual(source);
            expect(output).not.toBe(source);
        }
        const invalid = [line(NaN, 0, 1, 1), line(2, 0, 1, 1), line(0, 2, 1, 1),
            line(-3, 0, -1, 1), line(0, -3, 1, -1), line(4, 0, 5, 1), line(0, 4, 1, 5)];
        expect(inpaintTextRegions(source, 4, 4, invalid)).toEqual(source);
        expect(inpaintTextRegions(source, 4, 4, [])).toEqual(source);
    });

    it('填满超过旧算法 96 层上限的大字区域，保留蒙版外像素和输入缓冲', () => {
        const width = 400;
        const height = 400;
        const source = solidPixels(width, height);
        for (let y = 75; y < 325; y += 1) {
            for (let x = 75; x < 325; x += 1) source.set([0, 0, 0, 255], (y * width + x) * 4);
        }
        const output = inpaintTextRegions(source, width, height, [line(75, 75, 325, 325)]);
        expect(Array.from(output.slice((200 * width + 200) * 4, (200 * width + 200) * 4 + 4)))
            .toEqual([180, 200, 220, 255]);
        const expected = solidPixels(width, height);
        expect(output.every((value, index) => value === expected[index])).toBe(true);
        expect(source[(200 * width + 200) * 4]).toBe(0);
    });

    it('重叠框只修复一次，输入顺序不影响修复结果', () => {
        const source = solidPixels(30, 20);
        const first = line(5, 5, 15, 12);
        const second = line(10, 6, 25, 13);
        source.set([0, 0, 0, 255], (8 * 30 + 12) * 4);
        const output = inpaintTextRegions(source, 30, 20, [first, second, first]);
        expect(output).toEqual(solidPixels(30, 20));
        expect(output).toEqual(inpaintTextRegions(source, 30, 20, [second, first]));
    });

    it('大量相接源框不反复复制已合并成员，完整输出和邻近图案保持不变', () => {
        const source = solidPixels(12, 12);
        source.set([0, 0, 0, 255], (5 * 12 + 5) * 4);
        source.set([255, 0, 0, 255], (10 * 12 + 10) * 4);
        const boxes = Array.from({length: 5000}, () => line(4, 4, 6, 6));
        const expected = inpaintTextRegions(source, 12, 12, [boxes[0]]);
        const before = source.slice();
        const originalPush = Array.prototype.push;
        let appended = 0;
        let output!: Uint8ClampedArray;
        try {
            // 单独计数实际数组写入，仍调用原 push；同步算法结束后立即恢复。
            Array.prototype.push = function (...values: unknown[]) {
                appended += values.length;
                return originalPush.apply(this, values);
            };
            output = inpaintTextRegions(source, 12, 12, boxes);
        } finally {
            Array.prototype.push = originalPush;
        }
        expect(output).toEqual(expected);
        expect(source).toEqual(before);
        expect(boxes).toHaveLength(5000);
        expect(appended).toBeLessThan(30_000);
    });

    it('透明背景移除原文字的不透明度，预乘插值不会引入透明像素的杂色', () => {
        const transparent = solidPixels(12, 12, [255, 0, 0, 0]);
        transparent.set([0, 0, 0, 255], (6 * 12 + 6) * 4);
        const output = inpaintTextRegions(transparent, 12, 12, [line(4, 4, 8, 8)]);
        expect(Array.from(output.slice((6 * 12 + 6) * 4, (6 * 12 + 6) * 4 + 4))).toEqual([0, 0, 0, 0]);
        expect(Array.from(output.slice(0, 4))).toEqual([255, 0, 0, 0]);

        const translucent = solidPixels(12, 12, [0, 120, 240, 128]);
        translucent.set([0, 0, 0, 255], (6 * 12 + 6) * 4);
        const repaired = inpaintTextRegions(translucent, 12, 12, [line(4, 4, 8, 8)]);
        expect(Array.from(repaired.slice((6 * 12 + 6) * 4, (6 * 12 + 6) * 4 + 4))).toEqual([0, 120, 240, 128]);
    });

    it('图像边缘框仍能扩散，但完全没有已知边界时保留原图', () => {
        const source = solidPixels(12, 12);
        source.set([0, 0, 0, 255], 0);
        expect(inpaintTextRegions(source, 12, 12, [line(-1, -1, 3, 3)])).toEqual(solidPixels(12, 12));
        expect(inpaintTextRegions(source, 12, 12, [line(-1, -1, 13, 13)])).toEqual(source);
    });

    it('对称渐变保持对称，单层的左右处理顺序不会污染相邻像素', () => {
        const source = solidPixels(21, 21);
        for (let y = 0; y < 21; y += 1) {
            for (let x = 0; x < 21; x += 1) source.set([Math.abs(x - 10) * 20, y * 10, 100, 255], (y * 21 + x) * 4);
        }
        const output = inpaintTextRegions(source, 21, 21, [line(7, 7, 14, 14)]);
        for (let y = 6; y < 15; y += 1) {
            for (let x = 6; x < 15; x += 1) expect(output[(y * 21 + x) * 4]).toBe(output[(y * 21 + 20 - x) * 4]);
        }
    });

    it.each([
        ['black-fringe', 'c0a794dd6cd0f74d445a0cc34176aed42524eec43a8ed7a642b988ddf18892a6'], ['gray-fringe', '18ccb52c3f76704661d08f4774730a0c517d3a2d9c4958b629f56d4494b7475e'], ['color-fringe', 'bd00db1a09923db596d1df16eaca50f7486893662a75b6053c1f40d1e640b224'],
        ['long-rule', 'afd095de5d204761a71e8a951e19ea000659e8422d66a70bbeeb7bd170a5999c'], ['short-icon', '54ca5ace82b2fa01fb51a4957923e3a743cb9339f71aecac34e8794df51035a0'], ['touching-decoration', '2ae4955dbb4a38d3a33ff9b78884b1eef531fc007907d4028bb10920de4f48a0'],
        ['isolated-dot', 'e27f487fdcfef48ffc365d7cb7ab818baf5cced50ad9628dbcfd82e76610d298'], ['nearby-pattern', 'a92b2159cf202d26936995febc5ac1433a86181ff3d6b2684569dae45c386bb0'],
        ['gradient', 'f8764f0cb9e1daccf9ef23bef67cea5166cf1d97b340d427cec403cbea56f236'], ['alpha-edge', '9c353db42363ee5b108eba2a47e1ae0b6981730987fdfce493e7a89059fa0e7f'], ['outer-texture', '2e822eacae3a9115b658c14a619e8d8f3f7e10a74d223b4314d93395999b7c75'],
        ['channel-0', '82872665579fdd93242c773aecdfb010b371f1dae61accde2f333b5e3a3fd742'], ['channel-1', 'cdb0778073e31a46d34e2b27c1b7faf9adc146cdfa55cc42412ed08d9e1abd0b'], ['channel-2', 'b76c5c6e2b0308d625de48af7ab34616fb3bdf97ca5ce966f44852c37e1d7c86'], ['channel-3', '206eb909b97a2835ea794b606ba1747d2e681d6f51b6c66777a9f4228971b267'],
    ])('%s：实际已知边界不同则保留旧扩散的完整像素与框外内容', (kind, expected) => {
        const {source, width, height, boxes} = boundaryFixture(kind);
        const before = source.slice();
        const output = inpaintTextRegions(source, width, height, boxes);
        expect(createHash('sha256').update(output).digest('hex')).toBe(expected);
        expect(source).toEqual(before);
        let outsideChanged = 0;
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            if (x >= 36 && x < 244 && y >= 26 && y < 74) continue;
            for (let channel = 0; channel < 4; channel++) {
                const offset = (y * width + x) * 4 + channel;
                if (before[offset] !== output[offset]) outsideChanged++;
            }
        }
        expect(outsideChanged).toBe(0);
    });

    it('远白圈中的黑卡仍使用紧邻黑色底边，白字修复后不把整张卡填白', () => {
        const source = solidPixels(64, 48, [255, 255, 255, 255]);
        for (let y = 16; y < 32; y++) for (let x = 16; x < 44; x++) source.set([0, 0, 0, 255], (y * 64 + x) * 4);
        for (let y = 21; y < 26; y++) for (let x = 23; x < 37; x++) source.set([255, 255, 255, 255], (y * 64 + x) * 4);
        const output = inpaintTextRegions(source, 64, 48, [line(20, 20, 40, 28)]);
        for (let y = 16; y < 32; y++) for (let x = 16; x < 44; x++) expect(Array.from(output.slice((y * 64 + x) * 4, (y * 64 + x) * 4 + 4))).toEqual([0, 0, 0, 255]);
    });

    it('真实四边框围出的彩色半透明孔洞属于已知边界，不能被外矩形纯色吞掉', () => {
        const {source, width, height, boxes} = knownHoleFixture(), queues: number[] = [], Queue = Uint32Array;
        vi.stubGlobal('Uint32Array', class extends Queue {constructor(size: number) {super(size); queues.push(size);}});
        const output = inpaintTextRegions(source, width, height, boxes);
        expect(createHash('sha256').update(output).digest('hex')).toBe('61b152f159621f53106b61427013ee7288e72f7492ec00bb36c83f5a3c9ef8f9');
        expect(queues).toHaveLength(1);
        expect(Array.from(output.slice((24 * width + 22) * 4, (24 * width + 22) * 4 + 4))).toEqual([255, 0, 0, 155]);
    });

    it.each([[12, 12], [18, 12], [12, 18], [18, 18]])('薄框的对角已知像素也参与准入：%j', (x, y) => {
        const source = solidPixels(40, 40), Queue = Uint32Array, queues: number[] = [];
        source.set([0, 0, 0, 255], (15 * 40 + 15) * 4);
        source.set([255, 0, 0, 155], (y * 40 + x) * 4);
        vi.stubGlobal('Uint32Array', class extends Queue {constructor(size: number) {super(size); queues.push(size);}});
        const output = inpaintTextRegions(source, 40, 40, [line(15, 15, 16, 16)]);
        expect(queues).toEqual([25]);
        expect(Array.from(output.slice((y * 40 + x) * 4, (y * 40 + x) * 4 + 4))).toEqual([255, 0, 0, 155]);
    });

    it.each([[15, 15, 16, 16], [15, 15, 15.1, 40], [15, 15, 40, 15.1]])('一像素或不足一像素的源框仍有完整周边：%j', (x0, y0, x1, y1) => {
        const source = solidPixels(60, 60), Queue = Uint32Array, queues: number[] = [];
        source.set([0, 0, 0, 255], (15 * 60 + 15) * 4);
        vi.stubGlobal('Uint32Array', class extends Queue {constructor(size: number) {super(size); queues.push(size);}});
        expect(inpaintTextRegions(source, 60, 60, [line(x0, y0, x1, y1)])).toEqual(solidPixels(60, 60));
        expect(queues).toEqual([]);
    });

    it('成员内周被更大蒙版覆盖时不把待擦字误作已知边界', () => {
        const source = solidPixels(60, 60), Queue = Uint32Array, queues: number[] = [];
        source.set([0, 0, 0, 255], (17 * 60 + 17) * 4);
        source.set([255, 0, 0, 155], (23 * 60 + 23) * 4);
        vi.stubGlobal('Uint32Array', class extends Queue {constructor(size: number) {super(size); queues.push(size);}});
        const boxes = [line(20, 20, 21, 21), line(15, 15, 35, 35)];
        expect(inpaintTextRegions(source, 60, 60, boxes)).toEqual(solidPixels(60, 60));
        expect(inpaintTextRegions(source, 60, 60, boxes.slice().reverse())).toEqual(solidPixels(60, 60));
        expect(queues).toEqual([]);
    });

    it.each([[0, 20, 4, 24], [20, 0, 24, 4], [56, 20, 60, 24], [20, 56, 24, 60]])('外圈不完整时保留扩散路径：%j', (x0, y0, x1, y1) => {
        const source = solidPixels(60, 60), Queue = Uint32Array, queues: number[] = [];
        source.set([0, 0, 0, 255], (y0 * 60 + x0) * 4);
        vi.stubGlobal('Uint32Array', class extends Queue {constructor(size: number) {super(size); queues.push(size);}});
        expect(inpaintTextRegions(source, 60, 60, [line(x0, y0, x1, y1)])).toEqual(solidPixels(60, 60));
        expect(queues).toHaveLength(1);
    });

    it('全透明外圈不使用隐藏 RGB 作为背景，保持旧预乘扩散语义', () => {
        const source = solidPixels(60, 60, [255, 10, 20, 0]), queues: number[] = [], Queue = Uint32Array;
        source.set([0, 0, 0, 255], (22 * 60 + 22) * 4);
        vi.stubGlobal('Uint32Array', class extends Queue {constructor(size: number) {super(size); queues.push(size);}});
        const output = inpaintTextRegions(source, 60, 60, [line(20, 20, 24, 24)]);
        expect(Array.from(output.slice((22 * 60 + 22) * 4, (22 * 60 + 22) * 4 + 4))).toEqual([0, 0, 0, 0]);
        expect(queues).toEqual([64]);
    });

    it.each([1, 2, 127, 128, 185, 254, 255])('已知边界 alpha=%i 的常量 RGBA 快填与原逐层扩散相同', alpha => {
        const source = solidPixels(64, 48, [17, 83, 211, alpha]), queues: number[] = [], Queue = Uint32Array;
        source.set([230, 30, 100, 255], (22 * 64 + 30) * 4);
        vi.stubGlobal('Uint32Array', class extends Queue {constructor(size: number) {super(size); queues.push(size);}});
        expect(inpaintTextRegions(source, 64, 48, [line(20, 20, 40, 28)])).toEqual(solidPixels(64, 48, [17, 83, 211, alpha]));
        expect(queues).toEqual([]);
    });

    it('大量重叠框只填去重后的局部蒙版一次，纯色簇不分配队列或额外 RGBA', () => {
        const source = solidPixels(60, 60, [20, 60, 90, 185]), Mask = Uint8Array, Queue = Uint32Array, Pixels = Uint8ClampedArray;
        source.set([0, 0, 0, 255], (22 * 60 + 22) * 4);
        const masks: number[] = [], queues: number[] = [], copies = vi.fn();
        vi.stubGlobal('Uint8Array', class extends Mask {constructor(size: number) {super(size); masks.push(size);}});
        vi.stubGlobal('Uint32Array', class extends Queue {constructor(size: number) {super(size); queues.push(size);}});
        vi.stubGlobal('Uint8ClampedArray', class extends Pixels {constructor(input: Uint8ClampedArray) {super(input); copies();}});
        expect(inpaintTextRegions(source, 60, 60, Array.from({length: 1000}, () => line(20, 20, 24, 24)), true)).toBe(source);
        expect(masks).toEqual([100]);
        expect(queues).toEqual([]);
        expect(copies).not.toHaveBeenCalled();
        expect(Array.from(source.slice((22 * 60 + 22) * 4, (22 * 60 + 22) * 4 + 4))).toEqual([20, 60, 90, 185]);
    });

    it('相邻独立簇逐簇等价快填，紧邻的非均匀边界仍使用原扩散', () => {
        const source = solidPixels(60, 60), boxes = [line(10, 20, 14, 24), line(20, 20, 24, 24)];
        source.set([0, 0, 0, 255], (18 * 60 + 18) * 4);
        source.set([0, 0, 0, 255], (22 * 60 + 16) * 4);
        source.set([0, 0, 0, 255], (22 * 60 + 12) * 4);
        const first = inpaintTextRegions(source, 60, 60, boxes);
        const reversed = inpaintTextRegions(source, 60, 60, boxes.slice().reverse());
        expect(first).toEqual(reversed);
        // 只依据实际紧邻边界，第二簇的快填不会抹去第一簇边界旁的黑色残字影响。
        expect(first[(22 * 60 + 15) * 4]).toBeLessThan(180);
        expect(inpaintTextRegions(source.slice(), 60, 60, boxes, true)).toEqual(first);
    });

    it('边框感知夹紧覆盖透明内边、靠边延伸、左右图标与竖向紧凑控件、退化夹紧与脏矩形校验', () => {
        // 1. 内边下/左/右存在透明像素时退出边框夹紧走常规扩散
        for (const [px, py] of [[15, 19], [10, 15], [29, 15]] as const) {
            const img = solidPixels(60, 40, [255, 255, 255, 255]);
            img[(py * 60 + px) * 4 + 3] = 200;
            expect(inpaintTextRegions(img, 60, 40, [line(10, 10, 30, 20)]).length).toBe(60 * 40 * 4);
        }

        // 2. 紧贴图左沿的 1px 水平细边框（isDiff 越界 + 右延触发）与左侧独立图标（sawCleanLeft）
        const edgeImg = solidPixels(80, 50, [255, 255, 255, 255]);
        for (let x = 0; x < 35; x++) edgeImg.set([180, 180, 180, 255], (14 * 80 + x) * 4);
        for (let y = 15; y < 35; y++) edgeImg.set([180, 180, 180, 255], (y * 80 + 34) * 4);
        const edgeOut = inpaintTextRegions(edgeImg, 80, 50, [line(0, 15, 25, 27)]);
        expect(edgeOut[(14 * 80 + 10) * 4]).toBe(180);

        const leftIconImg = solidPixels(80, 50, [255, 255, 255, 255]);
        for (let y = 18; y < 26; y++) leftIconImg.set([30, 30, 30, 255], (y * 80 + 18) * 4); // x=18 图标，x=19 白缝，bbox x0=20
        for (let y = 18; y < 28; y++) leftIconImg.set([180, 180, 180, 255], (y * 80 + 50) * 4); // x=50 仅向下延展的 1px 边框
        leftIconImg.set([180, 180, 180, 255], (29 * 80 + 50) * 4);
        leftIconImg.set([180, 180, 180, 255], (30 * 80 + 50) * 4);
        const iconOut = inpaintTextRegions(leftIconImg, 80, 50, [line(20, 15, 49, 29)]);
        expect(iconOut[(20 * 80 + 18) * 4]).toBe(30);
        expect(iconOut[(20 * 80 + 50) * 4]).toBe(180);

        // 3. 左右 1px 竖边框（左侧仅向下延展触发 baseBottom+1，右侧上下延展）
        const lrBorderImg = solidPixels(80, 50, [255, 255, 255, 255]);
        for (let y = 15; y < 36; y++) lrBorderImg.set([180, 180, 180, 255], (y * 80 + 18) * 4);
        for (let y = 10; y < 36; y++) lrBorderImg.set([180, 180, 180, 255], (y * 80 + 51) * 4);
        const lrOut = inpaintTextRegions(lrBorderImg, 80, 50, [line(19, 15, 50, 29)]);
        expect(lrOut[(20 * 80 + 18) * 4]).toBe(180);
        expect(lrOut[(20 * 80 + 51) * 4]).toBe(180);

        // 4. 紧凑控件：上下均匀 + 左右触及边框（planCompactInteriorFill 的 tb 分支）、弱跳变回退及左右外周含透明跳过
        const tbPill = solidPixels(80, 60, [255, 255, 255, 255]);
        for (let y = 10; y < 50; y++) for (let x = 20; x < 60; x++) tbPill.set([0, 174, 66, 255], (y * 80 + x) * 4);
        for (let y = 24; y < 36; y++) for (let x = 25; x < 55; x++) tbPill.set([255, 255, 255, 255], (y * 80 + x) * 4);
        const tbRepaired = inpaintTextRegions(tbPill, 80, 60, [line(20, 22, 60, 38)]);
        expect(Array.from(tbRepaired.slice((30 * 80 + 40) * 4, (30 * 80 + 40) * 4 + 4))).toEqual([0, 174, 66, 255]);

        const tbWeak = solidPixels(80, 60, [255, 255, 255, 255]);
        for (let y = 20; y < 40; y++) tbWeak.set([250, 250, 250, 255], (y * 80 + 17) * 4);
        expect(inpaintTextRegions(tbWeak, 80, 60, [line(20, 22, 60, 38)]).length).toBe(80 * 60 * 4);

        const tbAlpha = tbPill.slice();
        tbAlpha[(30 * 80 + 19) * 4 + 3] = 128;
        expect(inpaintTextRegions(tbAlpha, 80, 60, [line(20, 22, 60, 38)]).length).toBe(80 * 60 * 4);

        // 5. getInpaintDirtyRects、imageMaskBoxIntersects 与退化夹紧边界
        expect(imageMaskBoxIntersects({x0: 10, y0: 10, x1: 20, y1: 20}, 60, 40, {x0: 15, y0: 15, x1: 25, y1: 25})).toBe(true);
        expect(imageMaskBoxIntersects({x0: NaN, y0: 10, x1: 20, y1: 20}, 60, 40, {x0: 15, y0: 15, x1: 25, y1: 25})).toBe(false);
        expect(imageMaskBoxIntersects({x0: 10, y0: 10, x1: 20, y1: 20}, 60, 40, {x0: 0, y0: 10, x1: 5, y1: 20})).toBe(false);
        expect(imageMaskBoxIntersects({x0: 10, y0: 10, x1: 20, y1: 20}, 60, 40, {x0: 30, y0: 10, x1: 40, y1: 20})).toBe(false);
        expect(imageMaskBoxIntersects({x0: 10, y0: 10, x1: 20, y1: 20}, 60, 40, {x0: 10, y0: 0, x1: 20, y1: 5})).toBe(false);
        expect(imageMaskBoxIntersects({x0: 10, y0: 10, x1: 20, y1: 20}, 60, 40, {x0: 10, y0: 30, x1: 20, y1: 35})).toBe(false);
        expect(getInpaintDirtyRects([], 60, 40)).toEqual([]);
        expect(getInpaintDirtyRects([line(10, 10, 20, 20)], 0, 40)).toEqual([]);
        expect(getInpaintDirtyRects([line(NaN, 10, 20, 20)], 60, 40)).toEqual([]);
        const item = line(10, 10, 20, 20);
        const disjoint = new Map([[item, {x0: 40, y0: 40, x1: 50, y1: 50}]]);
        expect(getInpaintDirtyRects([item], 60, 40, disjoint)).toEqual([]);
        expect(inpaintTextRegions(solidPixels(60, 40), 60, 40, [item], false, undefined, disjoint)).toEqual(solidPixels(60, 40));

        // 6. 多矩形合并簇带多个夹紧边界时，intersectClamps 取交集并透传给近纯色背景重建
        const clampedImg = solidPixels(80, 60, [252, 252, 252, 255]);
        for (let y = 0; y < 60; y++) for (let x = 0; x < 80; x++) {
            const d = (x + y) % 3 - 1;
            clampedImg.set([252 + d, 252, 252 - d, 255], (y * 80 + x) * 4);
        }
        for (let y = 14; y < 30; y++) for (let x = 14; x < 64; x++) clampedImg.set([30, 30, 30, 255], (y * 80 + x) * 4);
        const topLine = line(14, 14, 64, 22);
        const bottomLine = line(14, 21, 64, 30);
        const clamps = new Map([
            [topLine, {x0: 8, y0: 8, x1: 72, y1: 42}],
            [bottomLine, {x0: 10, y0: 10, x1: 70, y1: 40}],
        ]);
        const clampedOut = inpaintTextRegions(clampedImg, 80, 60, [topLine, bottomLine], false, undefined, clamps);
        expect(clampedOut[(20 * 80 + 30) * 4]).toBeGreaterThan(245);

        // 7. 外扩二像素紧邻深色边框的 JPEG 卡片：二环核验退让后由 planNearFlatOpaqueRepair 安全填平内部且绝不触碰外框
        const framedCard = solidPixels(70, 44, [30, 40, 50, 255]);
        for (let y = 11; y <= 30; y++) for (let x = 11; x <= 56; x++) {
            const n = ((x * 5 + y * 3) % 5) - 2;
            framedCard.set([242 + n, 242 + n, 242 + n, 255], (y * 70 + x) * 4);
        }
        for (let y = 17; y < 25; y++) for (let x = 18; x < 48; x++) framedCard.set([20, 20, 20, 255], (y * 70 + x) * 4);
        const framedOut = inpaintTextRegions(framedCard, 70, 44, [line(14, 14, 54, 28)]);
        expect(framedOut[(20 * 70 + 30) * 4]).toBeGreaterThanOrEqual(238);
        expect(Array.from(framedOut.slice((10 * 70 + 30) * 4, (10 * 70 + 30) * 4 + 4))).toEqual([30, 40, 50, 255]);
    });

    it('逐簇透明保护隔离、斜向伪匹配守卫与离群边采样清洗、四边扩散种子离群剔除及多框控件簇', () => {
        // 1. 页内远端存在低 alpha 保护区时，不透明绿色胶囊簇仍走边框夹紧与控件底色填平，绝不产生白色 X 缺口
        const pw = 160, ph = 80;
        const page = solidPixels(pw, ph, [255, 255, 255, 255]);
        page.set([17, 53, 191, 96], (10 * pw + 10) * 4);
        for (let y = 30; y < 56; y++) for (let x = 60; x < 140; x++) page.set([0, 174, 66, 255], (y * pw + x) * 4);
        for (let y = 37; y < 49; y++) for (let x = 86; x < 114; x++) if (x % 6 < 3) page.set([255, 255, 255, 255], (y * pw + x) * 4);
        const prot = protectedRuns(ph, [[10, 10, 11]]);
        const pageOut = inpaintTextRegions(page, pw, ph, [line(86, 29, 114, 57)], false, prot);
        for (let y = 31; y < 55; y++) for (let x = 86; x < 114; x++) {
            expect(Array.from(pageOut.slice((y * pw + x) * 4, (y * pw + x) * 4 + 4))).toEqual([0, 174, 66, 255]);
        }
        expect(Array.from(pageOut.slice((10 * pw + 10) * 4, (10 * pw + 10) * 4 + 4))).toEqual([17, 53, 191, 96]);

        // 2. directionalTextRepair 低对比平边拒绝、1~2px 薄边框/残墨脉冲拒绝、以及斜向边 1px 孤立离群点清洗
        const flatDir = solidPixels(90, 40, [250, 250, 250, 255]);
        expect(repairDirectionalImageBackground(flatDir, 90, 10, 10, 60, 20, {remaining: IMAGE_DIRECTIONAL_REPAIR_BUDGET})).toBe(false);

        const impulseDir = solidPixels(90, 40, [255, 255, 255, 255]);
        // 上边 x=30..31 与下边 x=35..36 各有 2px 孤立暗脉冲（unshifted > 6，shift=5 时 best=0，但 sustainedDiffs < 4 必须拒绝）
        for (let dx = 0; dx < 2; dx++) {
            impulseDir.set([10, 10, 10, 255], (10 * 90 + 30 + dx) * 4);
            impulseDir.set([10, 10, 10, 255], (29 * 90 + 35 + dx) * 4);
        }
        const beforeImpulse = impulseDir.slice();
        expect(repairDirectionalImageBackground(impulseDir, 90, 10, 10, 60, 20, {remaining: IMAGE_DIRECTIONAL_REPAIR_BUDGET})).toBe(false);
        expect(impulseDir).toEqual(beforeImpulse);

        // 真斜向背景上边注入 1px 孤立黑点，射线插值时经 cleanEdge 过滤不拉出斜向黑线
        const {source: diagOutlier, clean: diagClean, width: dw, left: dl, top: dt, columns: dc, rows: dr} = directionalFrame(1);
        const spikeX = dl + 12;
        diagOutlier.set([0, 0, 0, 255], (dt * dw + spikeX) * 4);
        expect(repairDirectionalImageBackground(diagOutlier, dw, dl, dt, dc, dr, {remaining: IMAGE_DIRECTIONAL_REPAIR_BUDGET})).toBe(true);
        expect(diagOutlier[((dt + 5) * dw + spikeX + 5) * 4]).toBe(diagClean[((dt + 5) * dw + spikeX + 5) * 4]);

        // 3. 四边 planBoundarySampleRows（左右裁切描边）与 BFS 回退内底共识离群剔除（屏蔽四角/四边暗边框种子）
        const lrW = 92, lrH = 64, lrRegion = line(24, 21, 63, 37);
        const lrSrc = solidPixels(lrW, lrH);
        for (let y = 0; y < lrH; y++) for (let x = 0; x < lrW; x++) {
            lrSrc.set([122 + x % 26 * 5, 131 + y * 2, 181 + (x + y) % 13 * 3, 255], (y * lrW + x) * 4);
        }
        const lrOrig = lrSrc.slice();
        const [lrMask] = imageMaskBoxes(lrRegion, lrW, lrH);
        for (let y = lrMask.y0 + 3; y < lrMask.y1 - 3; y++) {
            lrSrc.set([14, 18, 23, 255], (y * lrW + lrMask.x0 - 1) * 4);
            lrSrc.set([14, 18, 23, 255], (y * lrW + lrMask.x1) * 4);
        }
        const lrRef = lrSrc.slice();
        lrRef[((lrMask.y0 - 4) * lrW + lrMask.x0 - 3) * 4 + 3] = 254;
        const lrBefore = inpaintTextRegions(lrRef, lrW, lrH, [lrRegion]);
        const lrAfter = inpaintTextRegions(lrSrc, lrW, lrH, [lrRegion]);
        const leftProbe = ((lrMask.y0 + 5) * lrW + lrMask.x0) * 4;
        const rightProbe = ((lrMask.y0 + 5) * lrW + lrMask.x1 - 1) * 4;
        expect(Math.abs(lrAfter[leftProbe] - lrOrig[leftProbe])).toBeLessThan(Math.abs(lrBefore[leftProbe] - lrOrig[leftProbe]));
        expect(Math.abs(lrAfter[rightProbe] - lrOrig[rightProbe])).toBeLessThan(Math.abs(lrBefore[rightProbe] - lrOrig[rightProbe]));

        // BFS 回退路径：高噪声内底（方差 > 25 但 <= 36 使 planBoundedControlFill 退让）+ 竖向框（跳过 planBoundarySampleRows）+ 四边暗边框，planInteriorConsensusEdges 拦截暗边防 45° 暗带
        const bfsW = 80, bfsH = 60;
        const bfsImg = solidPixels(bfsW, bfsH, [240, 240, 240, 255]);
        for (let y = 12; y < 44; y++) for (let x = 20; x < 44; x++) {
            const v = (x + y) % 2 === 0 ? 234 : 246;
            bfsImg.set([v, v, v, 255], (y * bfsW + x) * 4);
        }
        for (let x = 20; x < 44; x++) bfsImg.set([60, 60, 60, 255], (11 * bfsW + x) * 4);
        for (let y = 11; y <= 44; y++) bfsImg.set([60, 60, 60, 255], (y * bfsW + 19) * 4);
        bfsImg.set([218, 240, 240, 255], (44 * bfsW + 30) * 4); // maxDiff=22>20 且 L1=22<45
        for (let y = 18; y < 38; y++) for (let x = 25; x < 39; x += 3) bfsImg.set([20, 20, 20, 255], (y * bfsW + x) * 4);
        const bfsRegion = line(22, 14, 42, 42);
        const bfsOut = inpaintTextRegions(bfsImg, bfsW, bfsH, [bfsRegion], false, undefined, new Map([[bfsRegion, {x0: 20, y0: 12, x1: 44, y1: 44}]]));
        expect(bfsOut[(26 * bfsW + 32) * 4]).toBeGreaterThan(220);

        // 4. 多框合并簇（同一边框控件内的相邻两行文字）通过 planBoundedControlFill 整体干净填平，以及四边全贴框圆角控件（cleanSides=0）
        const multiW = 140, multiH = 70;
        const multi = solidPixels(multiW, multiH, [255, 255, 255, 255]);
        for (let y = 16; y < 54; y++) for (let x = 20; x < 120; x++) multi.set([0, 174, 66, 255], (y * multiW + x) * 4);
        for (let y = 20; y < 30; y++) for (let x = 40; x < 100; x += 4) multi.set([255, 255, 255, 255], (y * multiW + x) * 4);
        for (let y = 36; y < 46; y++) for (let x = 40; x < 100; x += 4) multi.set([255, 255, 255, 255], (y * multiW + x) * 4);
        const multiOut = inpaintTextRegions(multi, multiW, multiH, [line(38, 16, 102, 34), line(38, 34, 102, 54)]);
        for (let y = 16; y < 54; y++) for (let x = 38; x < 102; x++) {
            expect(Array.from(multiOut.slice((y * multiW + x) * 4, (y * multiW + x) * 4 + 4))).toEqual([0, 174, 66, 255]);
        }
        // 四边全贴 1px 深灰边框的白底控件（cleanSides===0, borderSides===4）命中 planBoundedControlFill Case C
        const fourBorder = solidPixels(80, 50, [255, 255, 255, 255]);
        for (let x = 15; x <= 60; x++) {
            fourBorder.set([130, 130, 130, 255], (11 * 80 + x) * 4);
            fourBorder.set([130, 130, 130, 255], (32 * 80 + x) * 4);
        }
        for (let y = 11; y <= 32; y++) {
            fourBorder.set([130, 130, 130, 255], (y * 80 + 15) * 4);
            fourBorder.set([130, 130, 130, 255], (y * 80 + 60) * 4);
        }
        for (let y = 17; y < 27; y++) for (let x = 24; x < 52; x += 5) fourBorder.set([30, 30, 30, 255], (y * 80 + x) * 4);
        const fourOut = inpaintTextRegions(fourBorder, 80, 50, [line(16, 12, 60, 32)]);
        expect(Array.from(fourOut.slice((22 * 80 + 34) * 4, (22 * 80 + 34) * 4 + 4))).toEqual([255, 255, 255, 255]);
        expect(fourOut[(11 * 80 + 30) * 4]).toBe(130);
        expect(fourOut[(22 * 80 + 15) * 4]).toBe(130);

        // 5. 覆盖内缩环/右侧翼透明退让、向内裁切无跳变回退、精确同宽外侧延续、单干净边拒绝、BFS 共识退让与 consumeInpaintExtraDirtyRects
        for (const [ax, ay] of [[15, 11], [11, 15], [30, 15]] as const) {
            const insetAlpha = solidPixels(60, 40, [255, 255, 255, 255]);
            insetAlpha[(ay * 60 + ax) * 4 + 3] = 200;
            expect(inpaintTextRegions(insetAlpha, 60, 40, [line(10, 10, 30, 20)]).length).toBe(60 * 40 * 4);
        }
        // 平滑渐变坡道落于框四边（相邻步长 L1=15 < 24）触发 trimTop/trimBottom/trimRight 无锐利跳变回退
        const tbRamp = solidPixels(80, 60, [255, 255, 255, 255]);
        for (let x = 15; x < 65; x++) {
            for (let k = 0; k < 5; k++) {
                const v = 180 + k * 5;
                tbRamp.set([v, v, v, 255], ((10 + k) * 80 + x) * 4);
                tbRamp.set([v, v, v, 255], ((39 - k) * 80 + x) * 4);
            }
        }
        expect(inpaintTextRegions(tbRamp, 80, 60, [line(20, 10, 60, 40)]).length).toBe(80 * 60 * 4);
        const rightRamp = solidPixels(80, 60, [255, 255, 255, 255]);
        for (let y = 8; y < 42; y++) {
            for (let k = 0; k < 5; k++) {
                const v = 180 + k * 5;
                rightRamp.set([v, v, v, 255], (y * 80 + 59 - k) * 4);
            }
        }
        expect(inpaintTextRegions(rightRamp, 80, 60, [line(20, 10, 60, 40)]).length).toBe(80 * 60 * 4);
        // 精确同宽/同高边框（左右/上下端点不延出框外，依赖 outY/outX 连续外底判定）
        const exactRowSpan = solidPixels(80, 60, [255, 255, 255, 255]);
        for (let x = 20; x < 60; x++) {
            exactRowSpan.set([160, 160, 160, 255], (11 * 80 + x) * 4);
            exactRowSpan.set([160, 160, 160, 255], (12 * 80 + x) * 4);
        }
        expect(inpaintTextRegions(exactRowSpan, 80, 60, [line(20, 12, 60, 36)])[(12 * 80 + 30) * 4]).toBe(160);
        const exactColSpan = solidPixels(80, 60, [255, 255, 255, 255]);
        for (let y = 13; y < 36; y++) {
            exactColSpan.set([160, 160, 160, 255], (y * 80 + 19) * 4);
            exactColSpan.set([160, 160, 160, 255], (y * 80 + 20) * 4);
        }
        expect(inpaintTextRegions(exactColSpan, 80, 60, [line(20, 13, 60, 36)])[(22 * 80 + 20) * 4]).toBe(160);
        // 单干净边仅 1 边框（bottom/left 使用 L1=21 浅灰使其既非 clean 也非 border -> cleanSides=1, borderSides=1 < 2）
        const oneBorder = solidPixels(60, 50, [255, 255, 255, 255]);
        for (let x = 10; x < 50; x++) {
            oneBorder.set([120, 120, 120, 255], (11 * 60 + x) * 4);
            oneBorder.set([248, 248, 248, 255], (29 * 60 + x) * 4);
        }
        for (let y = 12; y < 29; y++) oneBorder.set([248, 248, 248, 255], (y * 60 + 9) * 4);
        for (let y = 16; y < 24; y++) for (let x = 16; x < 40; x += 3) oneBorder.set([20, 20, 20, 255], (y * 60 + x) * 4);
        const oneBorderRegion = line(10, 12, 46, 29);
        expect(inpaintTextRegions(oneBorder, 60, 50, [oneBorderRegion], false, undefined, new Map([[oneBorderRegion, {x0: 10, y0: 12, x1: 46, y1: 29}]])).length).toBe(60 * 50 * 4);
        // 单干净边靠近图像右沿（bounds.right = 49 < 50，bounds.right + 2 >= 50）
        const edgeClean = solidPixels(50, 40, [255, 255, 255, 255]);
        for (let x = 10; x < 49; x++) {
            edgeClean.set([120, 120, 120, 255], (9 * 50 + x) * 4);
            edgeClean.set([120, 120, 120, 255], (26 * 50 + x) * 4);
        }
        for (let y = 10; y < 26; y++) edgeClean.set([120, 120, 120, 255], (y * 50 + 9) * 4);
        for (let y = 14; y < 22; y++) for (let x = 16; x < 40; x += 4) edgeClean.set([20, 20, 20, 255], (y * 50 + x) * 4);
        const edgeRegion = line(10, 10, 48, 26);
        expect(inpaintTextRegions(edgeClean, 50, 40, [edgeRegion], false, undefined, new Map([[edgeRegion, {x0: 10, y0: 10, x1: 49, y1: 26}]])).length).toBe(50 * 40 * 4);
        // 单干净边外延 2px 处遇深色障碍（extHits < 0.6）
        const blockedClean = solidPixels(70, 40, [255, 255, 255, 255]);
        for (let x = 10; x < 50; x++) {
            blockedClean.set([120, 120, 120, 255], (9 * 70 + x) * 4);
            blockedClean.set([120, 120, 120, 255], (26 * 70 + x) * 4);
        }
        for (let y = 10; y < 26; y++) {
            blockedClean.set([120, 120, 120, 255], (y * 70 + 9) * 4);
            for (let dx = 50; dx < 54; dx++) blockedClean.set([120, 120, 120, 255], (y * 70 + dx) * 4);
        }
        for (let y = 14; y < 22; y++) for (let x = 16; x < 40; x += 4) blockedClean.set([20, 20, 20, 255], (y * 70 + x) * 4);
        const blockedRegion = line(10, 10, 46, 26);
        expect(inpaintTextRegions(blockedClean, 70, 40, [blockedRegion], false, undefined, new Map([[blockedRegion, {x0: 10, y0: 10, x1: 48, y1: 26}]])).length).toBe(70 * 40 * 4);
        // BFS 共识退让：外周白底但框内 >85% 为双色杂块（跳过 boundedControlFill 的 25% 并命中 consensus BFS 的 <40%）与外环顶部含透明像素
        const denseInner = solidPixels(70, 60, [255, 255, 255, 255]);
        for (let y = 13; y < 45; y++) for (let x = 13; x < 37; x++) {
            const c = (x + y) % 2 === 0 ? [15, 15, 15, 255] : [120, 40, 200, 255];
            denseInner.set(c, (y * 70 + x) * 4);
        }
        for (let x = 12; x < 38; x++) denseInner.set([120, 120, 120, 255], (11 * 70 + x) * 4);
        const denseRegion = line(12, 12, 38, 46);
        expect(inpaintTextRegions(denseInner, 70, 60, [denseRegion], false, undefined, new Map([[denseRegion, {x0: 12, y0: 12, x1: 38, y1: 46}]])).length).toBe(70 * 60 * 4);
        const bfsRingAlpha = bfsImg.slice();
        bfsRingAlpha[(11 * bfsW + 25) * 4 + 3] = 200;
        const bfsTightRegion = line(20, 12, 44, 44);
        expect(inpaintTextRegions(bfsRingAlpha, bfsW, bfsH, [bfsTightRegion], false, undefined, new Map([[bfsTightRegion, {x0: 20, y0: 12, x1: 44, y1: 44}]])).length).toBe(bfsW * bfsH * 4);
        // 触发近纯色额外脏矩形收集并消费
        const nearFlatDirty = solidPixels(60, 40, [245, 245, 245, 255]);
        for (let y = 0; y < 40; y++) for (let x = 0; x < 60; x++) {
            const j = (x + y) % 3 - 1;
            nearFlatDirty.set([245 + j, 245, 245 - j, 255], (y * 60 + x) * 4);
        }
        for (let y = 14; y < 24; y++) for (let x = 16; x < 44; x += 3) nearFlatDirty.set([20, 20, 20, 255], (y * 60 + x) * 4);
        const nfOut = inpaintTextRegions(nearFlatDirty, 60, 40, [line(15, 14, 45, 24)]);
        expect(consumeInpaintExtraDirtyRects(nfOut).length).toBeGreaterThan(0);
        expect(consumeInpaintExtraDirtyRects(nfOut)).toEqual([]);
    });

    it('外连轮廓保护覆盖 L 形双框、紧贴红框白字、深侵入双色分割拒绝、满额截断、高方差四边框退让与抗锯齿灰晕拦截', () => {
        // 1. L 形双框簇紧贴顶底红色高亮边框，同时白字贴近红框（触发 !adj、ri<0、颜色区间分离与外连轮廓保护填色）
        const w = 100, h = 70;
        const lShape = solidPixels(w, h, [54, 54, 54, 255]);
        // 红色标注框（顶边 y=15, 底边 y=52, 左右边 x=16 / x=82），故意让红框 1px 渗入上框顶缘
        for (let x = 16; x <= 82; x++) {
            lShape.set([235, 95, 95, 255], (15 * w + x) * 4);
            lShape.set([235, 95, 95, 255], (16 * w + x) * 4);
            lShape.set([235, 95, 95, 255], (52 * w + x) * 4);
        }
        for (let y = 15; y <= 52; y++) {
            lShape.set([235, 95, 95, 255], (y * w + 16) * 4);
            lShape.set([235, 95, 95, 255], (y * w + 82) * 4);
        }
        // 紧贴红框内沿 y=17 的白色正文墨迹（不应随红框轮廓被误保护，应被擦回深灰底色）
        for (let x = 24; x < 54; x += 4) {
            lShape.set([245, 245, 245, 255], (17 * w + x) * 4);
            lShape.set([245, 245, 245, 255], (18 * w + x) * 4);
        }
        for (let y = 30; y < 40; y++) for (let x = 24; x < 44; x += 4) lShape.set([245, 245, 245, 255], (y * w + x) * 4);
        // L 形双框：上宽框 [18..78, 16..30] + 左下窄框 [18..50, 29..46]（右下角为 mask===0 非邻接区）
        const lTop = line(18, 16, 78, 30);
        const lBot = line(18, 29, 50, 46);
        const lOut = inpaintTextRegions(lShape, w, h, [lTop, lBot], false, undefined, new Map([
            [lTop, {x0: 18, y0: 16, x1: 78, y1: 30}],
            [lBot, {x0: 18, y0: 29, x1: 50, y1: 46}],
        ]));
        // 红框完整保留
        expect(Array.from(lOut.slice((16 * w + 35) * 4, (16 * w + 35) * 4 + 4))).toEqual([235, 95, 95, 255]);
        // 紧贴红框的白字被干净擦回 [54,54,54]
        expect(lOut[(17 * w + 28) * 4]).toBe(54);
        expect(lOut[(17 * w + 28) * 4 + 1]).toBe(54);

        // 2. 过厚外连色块超限（toUnmask 触发 maxUnmask 上限，含后续种子首步触发返回 false）安全退让
        const thick = solidPixels(80, 50, [255, 255, 255, 255]);
        for (let y = 10; y < 38; y++) for (let x = 8; x < 34; x++) thick.set([100, 140, 220, 255], (y * 80 + x) * 4);
        for (let y = 18; y < 30; y++) for (let x = 40; x < 62; x += 4) thick.set([30, 30, 30, 255], (y * 80 + x) * 4);
        const thickRegion = line(16, 14, 66, 34);
        expect(inpaintTextRegions(thick, 80, 50, [thickRegion], false, undefined, new Map([[thickRegion, {x0: 16, y0: 14, x1: 66, y1: 34}]])).length).toBe(80 * 50 * 4);

        // 3. 四边外周全为实心边框但内部存在轻微棋盘抖动（varMax=20 > 16 且 <= 25，命中 ringBgCount<0.15 && varMax>16 退让）
        const noisyBox = solidPixels(80, 50, [240, 240, 240, 255]);
        for (let y = 12; y < 34; y++) for (let x = 14; x < 60; x++) {
            const v = (x + y) % 2 === 0 ? 235 : 244; // var = 20.25 (> 16, <= 25)
            noisyBox.set([v, v, v, 255], (y * 80 + x) * 4);
        }
        for (let x = 13; x <= 60; x++) {
            noisyBox.set([100, 100, 100, 255], (11 * 80 + x) * 4);
            noisyBox.set([100, 100, 100, 255], (34 * 80 + x) * 4);
        }
        for (let y = 11; y <= 34; y++) {
            noisyBox.set([100, 100, 100, 255], (y * 80 + 13) * 4);
            noisyBox.set([100, 100, 100, 255], (y * 80 + 60) * 4);
        }
        for (let y = 18; y < 28; y++) for (let x = 22; x < 50; x += 4) noisyBox.set([20, 20, 20, 255], (y * 80 + x) * 4);
        noisyBox.set([105, 100, 100, 255], (11 * 80 + 13) * 4);
        const noisyBoxRegion = line(14, 12, 60, 34);
        const noisyBoxOut = inpaintTextRegions(noisyBox, 80, 50, [noisyBoxRegion], false, undefined, new Map([[noisyBoxRegion, {x0: 14, y0: 12, x1: 60, y1: 34}]]));
        expect(noisyBoxOut[(11 * 80 + 30) * 4]).toBe(100);

        // 3b. 四边外周全为实心边框但内部内点占比仅 ~42%（介于 0.35 与 0.5 之间），命中 ringBgCount<0.15 && inliers<0.5 退让
        const denseBordered = solidPixels(80, 50, [240, 240, 240, 255]);
        for (let x = 13; x <= 60; x++) {
            denseBordered.set([100, 100, 100, 255], (11 * 80 + x) * 4);
            denseBordered.set([100, 100, 100, 255], (34 * 80 + x) * 4);
        }
        for (let y = 11; y <= 34; y++) {
            denseBordered.set([100, 100, 100, 255], (y * 80 + 13) * 4);
            denseBordered.set([100, 100, 100, 255], (y * 80 + 60) * 4);
        }
        for (let y = 14; y < 32; y++) for (let x = 16; x < 48; x++) denseBordered.set([20, 20, 20, 255], (y * 80 + x) * 4); // 576/1012 墨迹 -> 43% 内点
        denseBordered.set([105, 100, 100, 255], (11 * 80 + 13) * 4);
        const denseBorderedRegion = line(14, 12, 60, 34);
        expect(inpaintTextRegions(denseBordered, 80, 50, [denseBorderedRegion], false, undefined, new Map([[denseBorderedRegion, {x0: 14, y0: 12, x1: 60, y1: 34}]])).length).toBe(80 * 50 * 4);

        // 3c. 四边外周全为实心边框但内周匹配率低（避开 boundedControlFill），且内部低方差 >50% 内点命中外连轮廓直填
        const tightRingFill = solidPixels(80, 50, [240, 240, 240, 255]);
        for (let x = 13; x <= 60; x++) {
            tightRingFill.set([100, 100, 100, 255], (11 * 80 + x) * 4);
            tightRingFill.set([100, 100, 100, 255], (34 * 80 + x) * 4);
            tightRingFill.set([100, 100, 100, 255], (12 * 80 + x) * 4); // 渗入上沿 1px，使 innerMatches<0.25 跳过 boundedControlFill
        }
        for (let y = 11; y <= 34; y++) {
            tightRingFill.set([100, 100, 100, 255], (y * 80 + 13) * 4);
            tightRingFill.set([100, 100, 100, 255], (y * 80 + 60) * 4);
        }
        for (let y = 18; y < 28; y++) for (let x = 22; x < 50; x += 4) tightRingFill.set([20, 20, 20, 255], (y * 80 + x) * 4);
        tightRingFill.set([105, 100, 100, 255], (14 * 80 + 13) * 4);
        const tightRingRegion = line(14, 12, 60, 34);
        const tightRingOut = inpaintTextRegions(tightRingFill, 80, 50, [tightRingRegion], false, undefined, new Map([[tightRingRegion, {x0: 14, y0: 12, x1: 60, y1: 34}]]));
        expect(tightRingOut[(12 * 80 + 30) * 4]).toBe(100);
        expect(tightRingOut[(22 * 80 + 30) * 4]).toBe(240);

        // 4. 外周 >=80% 为纯底色、仅一侧出现未渗入蒙版的外部短延伸线条（toUnmask.length === 0 && ringBgCount >= 0.8 交回 nearFlat）
        const deferImg = solidPixels(90, 50, [252, 252, 252, 255]);
        for (let y = 0; y < 50; y++) for (let x = 0; x < 90; x++) {
            const j = (x + y) % 2;
            deferImg.set([252 - j, 252, 252 - j, 255], (y * 90 + x) * 4);
        }
        // 在顶边外侧 y=11 放一条 8px 外部连续线段（仅占外周 <10%，且不进入蒙版 y>=12）
        for (let x = 20; x < 28; x++) deferImg.set([80, 80, 80, 255], (11 * 90 + x) * 4);
        for (let y = 16; y < 26; y++) for (let x = 20; x < 68; x += 4) deferImg.set([25, 25, 25, 255], (y * 90 + x) * 4);
        const deferRegion = line(14, 12, 74, 30);
        const deferOut = inpaintTextRegions(deferImg, 90, 50, [deferRegion], false, undefined, new Map([[deferRegion, {x0: 14, y0: 12, x1: 74, y1: 30}]]));
        expect(deferOut[(20 * 90 + 40) * 4]).toBeGreaterThanOrEqual(248);

        // 5. BFS 共识边缘清洗拦截抗锯齿浅灰边（L1=30 介于 24..44），防止灰晕向内扩散
        const aaBfsW = 80, aaBfsH = 60;
        const aaBfs = solidPixels(aaBfsW, aaBfsH, [240, 240, 240, 255]);
        for (let y = 12; y < 44; y++) for (let x = 20; x < 44; x++) {
            const v = (x + y) % 2 === 0 ? 234 : 246;
            aaBfs.set([v, v, v, 255], (y * aaBfsW + x) * 4);
        }
        for (let x = 20; x < 44; x++) aaBfs.set([230, 230, 230, 255], (11 * aaBfsW + x) * 4); // L1=30
        for (let y = 18; y < 38; y++) for (let x = 25; x < 39; x += 3) aaBfs.set([20, 20, 20, 255], (y * aaBfsW + x) * 4);
        const aaRegion = line(20, 12, 44, 44);
        const aaOut = inpaintTextRegions(aaBfs, aaBfsW, aaBfsH, [aaRegion], false, undefined, new Map([[aaRegion, {x0: 20, y0: 12, x1: 44, y1: 44}]]));
        expect(aaOut[(12 * aaBfsW + 30) * 4]).toBeGreaterThanOrEqual(238);

        // 6. 竖向长框内部含透明点及纵向棋盘低连贯退让（覆盖 sampleInteriorBackground 竖向采样早退分支）
        const vAlpha = solidPixels(60, 100, [240, 240, 240, 255]);
        vAlpha[(50 * 60 + 25) * 4 + 3] = 200;
        expect(inpaintTextRegions(vAlpha, 60, 100, [line(15, 10, 35, 80)]).length).toBe(60 * 100 * 4);
        const vChecker = solidPixels(60, 100, [240, 240, 240, 255]);
        for (let y = 10; y < 80; y++) {
            for (let x = 15; x < 35; x++) {
                const c = y % 2 === 0 ? [240, 240, 240, 255] : [30, 30, 30, 255];
                vChecker.set(c, (y * 60 + x) * 4);
            }
        }
        expect(inpaintTextRegions(vChecker, 60, 100, [line(15, 10, 35, 80)]).length).toBe(60 * 100 * 4);
    });
});
