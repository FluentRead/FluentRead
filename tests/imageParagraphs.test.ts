import {describe, expect, it} from 'vitest';
import {groupImageParagraphs, groupSourceBoxesIntoRows, type ImageTextRegion, type ImageParagraphContinuations} from '@/src/features/image-translation/paragraphs';
function physical(text: string, top: number, size = 15, left = 30): ImageTextRegion {
    return {text, bbox: {x0: left, y0: top, x1: left + 120, y1: top + size}, fontSize: size};
}

describe('只豁免行距的受控布局能力端口',()=>{
    // These ports test the grouping contract only. Production pixel evidence,
    // adoption, graph identity and filtered guards have separate real consumers.
    function capability(pairs:Array<[ImageTextRegion,ImageTextRegion]>,allow=true):ImageParagraphContinuations{
        const successors=new Map(pairs);
        return {successor:line=>successors.get(line),permits:(previous,next,members,bounds)=>{
            expect(members.at(-1)).toBe(previous);expect(bounds.y0).toBe(members[0].bbox.y0);
            return allow&&successors.get(previous)===next;
        }};
    }
    it('只延长到实际指定后继，跨过另一列的交错y排序且保留逐物理行清字框',()=>{
        const a=physical('LEFT FIRST',0,20),b=physical('LEFT SECOND',50,20),c=physical('RIGHT FIRST',49,20,300),d=physical('RIGHT SECOND',98,20,300);
        expect(groupImageParagraphs([d,b,c,a])).toHaveLength(4);
        const result=groupImageParagraphs([d,b,c,a],capability([[a,b],[c,d]]));
        expect(result.map(line=>line.text)).toEqual(['LEFT FIRST LEFT SECOND','RIGHT FIRST RIGHT SECOND']);
        expect(result[0].sourceBoxes).toEqual([a.bbox,b.bbox]);expect(result[1].sourceBoxes).toEqual([c.bbox,d.bbox]);
    });
    it('缺失、已使用、被过滤或clone后继不扩大原扫描边界',()=>{
        const a=physical('FIRST',0,20),b=physical('SECOND',50,20);
        for(const pairs of [[],[[a,a]],[[a,{...b}]],[[a,physical('FILTERED',48,20)]]] as Array<Array<[ImageTextRegion,ImageTextRegion]>>)
            expect(groupImageParagraphs([a,b],capability(pairs))).toEqual([a,b]);
        const outOfOrder=capability([[a,b]]);expect(groupImageParagraphs([a,physical('AFTER TARGET',60,20)],outOfOrder)).toHaveLength(2);
    });
    it('拒绝的关系保持两段；能力只可豁免gap，不绕过其他布局条件',()=>{
        const a=physical('FIRST',0,20),b=physical('SECOND',50,20);
        expect(groupImageParagraphs([a,b],capability([[a,b]],false))).toEqual([a,b]);
        const invalid=[physical('LARGE',50,30),physical('2. ITEM',50,20),physical('OTHER COLUMN',50,20,300),
            {...b,sourceBoxes:[b.bbox]},{...b,vertical:true as const},physical('OVERLAP',10,20),physical('SAME ROW',0,20,300)];
        for(const next of invalid)expect(groupImageParagraphs([a,next],capability([[a,next]]))).toHaveLength(2);
    });
    it.each([false,true])('允许gap仍受完整段包络内其他物理文字遮挡%s',large=>{
        const a=physical('FIRST',0,20),b=physical('SECOND',50,20),block=physical('CONTROL',30,5,80);
        const far=large?Array.from({length:64},(_,i)=>physical('FAR'+i,1000+i*100,20,500)):[];
        const result=groupImageParagraphs([a,b,block,...far],capability([[a,b]]));
        expect(result).toContain(a);expect(result).toContain(b);expect(result).toHaveLength(3+far.length);
    });
    it('能力不传到竖排投影，完整两列的大间距仍按旧规则',()=>{
        const right:ImageTextRegion={text:'右列',bbox:{x0:100,y0:20,x1:120,y1:140},vertical:true};
        const left:ImageTextRegion={text:'左列',bbox:{x0:50,y0:20,x1:70,y1:140},vertical:true};
        expect(groupImageParagraphs([right,left],capability([[right,left]]))).toHaveLength(2);
    });
    it.each(['cumulative alignment','list boundary'])('无效后继不延长扫描：%s',kind=>{
        const a=physical('FIRST',0,20),b=physical('SECOND',50,20,45);
        const c=physical(kind==='list boundary'?'2. ITEM':'THIRD',100,20,60);
        const far=Array.from({length:15},(_,i)=>physical('FAR'+i,85+i,20,300));
        const port=capability([[a,b],[b,c]]), original=port.successor;
        let bLookups=0;
        port.successor=line=>{if(line===b)bLookups++;return original(line);};
        const result=groupImageParagraphs([a,b,...far,c],port);
        expect(result[0].text).toBe('FIRST SECOND');
        expect(result).toContain(c);
        // Pairwise alignment can pass while the cumulative paragraph cannot.
        // An invalid target must stop before scanning the unrelated labels.
        expect(bLookups).toBe(1);
    });
});

describe('源像素行距的缩放量化边界', () => {
    it('保存的自然漫画物理坐标不再因0.0167源像素拆段，不改原框或虚构逐框OCR文字', () => {
        // 来源：35c03a2三场景native的最终sourceBoxes；这里只复现几何，逐框文字使用显式标签。
        const boxes = [
            {x0: 861.3333333333334, y0: 1265, x1: 935, y1: 1281},
            {x0: 856.6666666666666, y0: 1289.3333333333333, x1: 939.3333333333333, y1: 1303.6666666666665},
            {x0: 849.3333333333334, y0: 1313, x1: 950, y1: 1327.3333333333333},
        ];
        const input = boxes.map((bbox, index) => ({text: `physical ${index}`, bbox, fontSize: bbox.y1 - bbox.y0}));
        const before = structuredClone(input), [paragraph] = groupImageParagraphs(input);
        expect(groupImageParagraphs(input)).toHaveLength(1);
        expect(paragraph.text).toBe('physical 0 physical 1 physical 2');
        expect(paragraph.sourceBoxes).toEqual(boxes);
        expect(paragraph.bbox).toEqual({x0: boxes[2].x0, y0: 1265, x1: 950, y1: boxes[2].y1});
        expect(input).toEqual(before);
    });

    it.each([0, 1 / 3, 1289 + 1 / 3, 10000 + 2 / 3])('分数坐标平移%s不改变完整像素边界，ULP也不能吞掉真实下一像素', offset => {
        for (const [gap, count] of [[9.75, 1], [9.76, 1], [10 - 1e-6, 1], [10, 2], [10 + 1e-6, 2]] as const) {
            const first = physical('FIRST', offset), next = physical('SECOND', offset + 15 + gap);
            expect(groupImageParagraphs([next, first])).toHaveLength(count);
        }
    });

    it('完整整数行距沿用旧阈值，不把round(9.75)误作允许10像素', () => {
        for (const size of [5, 10, 12, 15, 16, 20, 28, 32]) for (let gap = 0; gap <= 30; gap++) {
            expect(groupImageParagraphs([physical('FIRST', 0, size), physical('SECOND', size + gap, size)]))
                .toHaveLength(gap <= size * 0.65 ? 1 : 2);
        }
    });

    it('早停仍使用当前段的行高上界，不能被旁栏较小字号提前截断', () => {
        const first = physical('FIRST', 0, 20), unrelated = physical('SMALL LABEL', 32.5, 16, 300);
        const next = physical('SECOND', 33.5, 20);
        const result = groupImageParagraphs([next, unrelated, first]);
        expect(result.map(region => region.text)).toEqual(['FIRST SECOND', 'SMALL LABEL']);
        expect(result[0].sourceBoxes).toEqual([first.bbox, next.bbox]);
    });

    it('缩放误差不能跨过字号、列表、同行控件、重叠、旁栏或已有段落边界', () => {
        const first = physical('FIRST', 0, 16), top = 26.45;
        const blocked = [
            physical('SECOND', top, 12), physical('2. NEW ITEM', top, 16), physical('• NEW ITEM', top, 16),
            physical('CONTROL', 0, 16, 300), physical('OVERLAP', 12, 16), physical('OTHER COLUMN', top, 16, 300),
            {...physical('PREVIOUSLY GROUPED', top, 16), sourceBoxes: [physical('source', top, 16).bbox]},
            {...physical('VERTICAL', top, 16), vertical: true as const},
        ];
        for (const next of blocked) expect(groupImageParagraphs([first, next])).toHaveLength(2);
        const grouped = {...first, sourceBoxes: [first.bbox]};
        expect(groupImageParagraphs([grouped, physical('SECOND', top, 16)])).toHaveLength(2);
    });

    it.each([false, true])('亚像素续行仍不能跨遮挡%s，索引与扫描给出相同结果', large => {
        const first = physical('FIRST', 0, 16), next = physical('SECOND', 26.45, 16);
        const blocker: ImageTextRegion = {text: 'LABEL', bbox: {x0: 60, y0: 20, x1: 80, y1: 22}, fontSize: 2};
        const far = large ? Array.from({length: 64}, (_, index) => physical(`FAR ${index}`, 1000 + index * 100, 16, 500)) : [];
        const result = groupImageParagraphs([next, blocker, first, ...far]);
        expect(result.find(region => region.text === 'FIRST')).toBe(first);
        expect(result.find(region => region.text === 'SECOND')).toBe(next);
        expect(result).toHaveLength(3 + far.length);
    });

    it.each([0, 1 / 3, 1000 + 2 / 3])('竖列投影%s复用同一完整像素边界且保留原坐标', offset => {
        for (const [gap, count] of [[9.76, 1], [10, 2], [10 + 1e-6, 2]] as const) {
            const right: ImageTextRegion = {text: '右列', bbox: {x0: offset + 100, y0: 20, x1: offset + 115, y1: 120}, vertical: true};
            const left: ImageTextRegion = {text: '左列', bbox: {x0: offset + 85 - gap, y0: 20, x1: offset + 100 - gap, y1: 120}, vertical: true};
            const result = groupImageParagraphs([left, right]);
            expect(result).toHaveLength(count);
            if (count === 1) expect(result[0]).toMatchObject({text: '右列左列', sourceBoxes: [right.bbox, left.bbox], vertical: true});
        }
    });

    it('Atlas大行距与竖列中间横排标记均不因量化合并', () => {
        const left = [physical('FIRST', 298, 28, 138), physical('SECOND', 362, 28, 138)];
        const right = [physical('FIRST', 301, 23, 925), physical('SECOND', 365, 23, 924)];
        expect(groupImageParagraphs([...left, ...right])).toHaveLength(4);
        const columns: ImageTextRegion[] = [
            {text: '右列', bbox: {x0: 100, y0: 20, x1: 115, y1: 120}, vertical: true},
            {text: '左列', bbox: {x0: 75.24, y0: 20, x1: 90.24, y1: 120}, vertical: true},
            {text: 'MARKER', bbox: {x0: 94, y0: 60, x1: 96, y1: 80}},
        ];
        expect(groupImageParagraphs(columns)).toHaveLength(3);
    });
});

describe('源框按行归并、无偏对齐与同行片段拼合', () => {
    it('groupSourceBoxesIntoRows 归并同排片段且不修改输入', () => {
        expect(groupSourceBoxesIntoRows([])).toEqual([]);
        const input = [
            {x0: 20, y0: 60, x1: 120, y1: 80},
            {x0: 130, y0: 10, x1: 260, y1: 30},
            {x0: 20, y0: 10, x1: 110, y1: 28},
            {x0: 20, y0: 36, x1: 120, y1: 56},
        ];
        const snapshot = structuredClone(input);
        const rows = groupSourceBoxesIntoRows(input);
        expect(rows).toEqual([
            {x0: 20, y0: 10, x1: 260, y1: 30},
            {x0: 20, y0: 36, x1: 120, y1: 56},
            {x0: 20, y0: 60, x1: 120, y1: 80},
        ]);
        expect(rows[1]).not.toBe(input[3]);
        expect(input).toEqual(snapshot);
        // 垂直重叠不足较小高度 50% 时保持独立行
        const slight = [
            {x0: 10, y0: 0, x1: 60, y1: 20},
            {x0: 70, y0: 12, x1: 120, y1: 32},
        ];
        expect(groupSourceBoxesIntoRows(slight)).toHaveLength(2);
    });

    it('resolveParagraphAlignment 按最小扩散度无偏判定居中/右/左对齐并覆盖所有回退分支', () => {
        const box = (text: string, x0: number, x1: number, y0: number, h = 20): ImageTextRegion => ({
            text, bbox: {x0, y0, x1, y1: y0 + h}, fontSize: h,
        });
        // Price hike / expected 居中不等宽
        expect(groupImageParagraphs([box('Price hike', 100, 220, 0), box('expected', 112, 208, 28)])[0].textAlign).toBe('center');
        // 右对齐
        expect(groupImageParagraphs([box('Short', 140, 220, 0), box('Longer right line', 80, 220, 28)])[0].textAlign).toBe('right');
        // 左对齐
        expect(groupImageParagraphs([box('Longer left line', 40, 220, 0), box('Short', 40, 120, 28)])[0].textAlign).toBe('left');
        // 等宽平局默认左对齐
        expect(groupImageParagraphs([box('Equal width one', 40, 180, 0), box('Equal width two', 40, 180, 28)])[0].textAlign).toBe('left');
        // dL > tol 且 dR <= tol 且 dC 未胜出 margin -> 右对齐回退分支
        expect(groupImageParagraphs([box('R1', 0, 100, 0), box('R2', 15, 115, 28), box('R3', 17, 114, 56)])[0].textAlign).toBe('right');
        // dL > tol 且 dR > tol 且 dC <= tol 但未胜出 margin -> 居中兜底分支
        expect(groupImageParagraphs([box('C1', 0, 100, 0), box('C2', 17, 113, 28), box('C3', 13, 117, 56)])[0].textAlign).toBe('center');
    });

    const allowStitch: ImageParagraphContinuations = {
        successor: () => undefined,
        permits: () => false,
        permitsHorizontal: () => true,
    };

    it('AI + Model Company, Jensen 三行标题先拼合再纵向合段，并保留逐框擦除与源引用', () => {
        const l1: ImageTextRegion = {text: 'Next-Gen', bbox: {x0: 100, y0: 20, x1: 680, y1: 73}, fontSize: 53};
        const ai: ImageTextRegion = {text: 'AI', bbox: {x0: 100, y0: 100, x1: 170, y1: 149}, fontSize: 49};
        const model: ImageTextRegion = {text: 'Model Company, Jensen', bbox: {x0: 196, y0: 90, x1: 760, y1: 158}, fontSize: 68};
        const l3: ImageTextRegion = {text: 'Confirms Roadmap', bbox: {x0: 100, y0: 182, x1: 720, y1: 248}, fontSize: 66};
        const isolated: ImageTextRegion = {text: 'Footer note', bbox: {x0: 100, y0: 500, x1: 300, y1: 520}, fontSize: 20};
        const before = structuredClone([l1, ai, model, l3, isolated]);
        const grouped = groupImageParagraphs([model, l3, ai, l1, isolated], allowStitch);
        expect(grouped).toHaveLength(2);
        expect(grouped[0].text).toBe('Next-Gen AI Model Company, Jensen Confirms Roadmap');
        expect(grouped[0].fontSize).toBe(66);
        expect(grouped[0].sourceBoxes).toEqual([l1.bbox, ai.bbox, model.bbox, l3.bbox]);
        expect(groupSourceBoxesIntoRows(grouped[0].sourceBoxes!)).toHaveLength(3);
        expect(grouped[1]).toBe(isolated);
        expect([l1, ai, model, l3, isolated]).toEqual(before);

        // 未提供 permitsHorizontal 时纯几何调用绝不横向拼合（输出按 y0 排序）
        expect(groupImageParagraphs([ai, model])).toEqual([model, ai]);
        expect(groupImageParagraphs([ai, model], {successor: () => undefined, permits: () => false})).toEqual([model, ai]);

        // 三片段链（含宽首段与轻微负重叠）及单行拼合后独立输出
        const f1: ImageTextRegion = {text: 'Superlonghead', bbox: {x0: 10, y0: 10, x1: 200, y1: 40}, fontSize: 30};
        const f2: ImageTextRegion = {text: 'mid', bbox: {x0: 198, y0: 10, x1: 240, y1: 38}, fontSize: 28};
        const f3: ImageTextRegion = {text: 'end', bbox: {x0: 250, y0: 10, x1: 290, y1: 38}, fontSize: 28};
        const single = groupImageParagraphs([f1, f2, f3], allowStitch);
        expect(single).toHaveLength(1);
        expect(single[0].text).toBe('Superlonghead mid end');
        expect(single[0].fontSize).toBe(30);
        expect(single[0].sourceBoxes).toEqual([f1.bbox, f2.bbox, f3.bbox]);
    });

    it('拦截数值/符号、冒号、列表、句柄、字高/对齐/间距、句末、表格栏、遮挡、不可拼合标志与竖排投影', () => {
        const seg = (text: string, x0: number, x1: number, y0 = 20, h = 20, extra: Partial<ImageTextRegion> = {}): ImageTextRegion => ({
            text, bbox: {x0, y0, x1, y1: y0 + h}, fontSize: h, ...extra,
        });
        const cases: ImageTextRegion[][] = [
            [seg('100', 10, 60), seg('items', 70, 140)],
            [seg('Price', 10, 60), seg('50%', 70, 120)],
            [seg('Title:', 10, 60), seg('Value', 70, 140)],
            [seg('Intro', 10, 60), seg('2. Next', 70, 140)],
            [seg('@user', 10, 70), seg('says', 80, 130)],
            [seg('by', 10, 40), seg('@user', 50, 110)],
            [seg('Tiny', 10, 50, 20, 10), seg('Huge', 58, 120, 12, 26)],
            [seg('High', 10, 60, 20, 20), seg('Low', 68, 120, 32, 20)],
            [seg('A', 10, 40, 20, 20), seg('B', 48, 80, 29, 20)], // vOverlap=11 < 13
            [seg('Touch', 10, 60), seg('FarOverlap', 50, 140)], // gapX=-10 < -3
            [seg('Wide', 10, 60), seg('Gap', 90, 140)], // gapX=30 > 17
            [seg('Done.', 10, 60), seg('Next', 74, 140)], // sentence-end gapX=14 > 11
            [seg('Block', 10, 60), seg('Right', 72, 130), seg('|', 64, 68, 22, 16, {guardOnly: true})], // gap obstruction
            [seg('Status', 10, 70, 20, 20), seg('Active', 80, 140, 20, 20), seg('Owner', 10, 70, 80, 20), seg('Alice', 80, 140, 80, 20)], // column peer veto
            [seg('Vert', 10, 30, 20, 60, {vertical: true}), seg('Text', 36, 90, 30, 20)],
            [seg('Guard', 10, 60, 20, 20, {guardOnly: true}), seg('Text', 68, 120)],
            [seg('Num', 10, 60, 20, 20, {numericUncertain: true}), seg('Text', 68, 120)],
            [seg('Turn', 10, 60, 20, 20, {quarterTurn: 1}), seg('Text', 68, 120)],
            [seg('Keep', 10, 60, 20, 20, {preserveSource: true}), seg('Text', 68, 120)],
            [seg('Ruby', 10, 60, 20, 20, {ruby: [{text: 'r', bbox: {x0: 10, y0: 10, x1: 20, y1: 18}}]}), seg('Text', 68, 120)],
            [seg('Pre', 10, 60, 20, 20, {sourceBoxes: [{x0: 10, y0: 20, x1: 60, y1: 40}]}), seg('Text', 68, 120)],
        ];
        for (const items of cases) {
            const out = groupImageParagraphs(items, allowStitch);
            expect(out).toHaveLength(items.length);
            for (const item of items) expect(out).toContain(item);
        }

        // 句末但极紧词距仍可拼合；下方行无左侧同行项、重叠行、远行竖排同行项均不构成表格栏否决
        expect(groupImageParagraphs([seg('Dr.', 10, 50), seg('Smith', 58, 120)], allowStitch).map(r => r.text)).toEqual(['Dr. Smith']);
        const nonTable = [
            seg('Lead', 10, 60, 20, 20),
            seg('Body', 70, 130, 20, 20),
            seg('Below', 70, 130, 80, 20),
            seg('VertPeer', 10, 30, 80, 40, {vertical: true}),
            seg('LowPeer', 10, 60, 99, 20),
            seg('FarLeft', 0, 5, 20, 10, {y0: 100} as Partial<ImageTextRegion>),
        ];
        expect(groupImageParagraphs(nonTable, allowStitch).some(r => r.text === 'Lead Body')).toBe(true);

        // 同 band 中前一段被使用或跳过时，剩余片段仍可正常拼合；且 A 跳过重叠过深的 B 直接拼合 C 后，B 扫描 C 命中 used.has(j)
        const band = [seg('First', 10, 60, 20, 20), seg('Second', 68, 130, 20, 20), seg('123', 138, 180, 20, 20), seg('Tail', 188, 240, 20, 20)];
        expect(groupImageParagraphs(band, allowStitch).map(r => r.text)).toEqual(['First Second', '123', 'Tail']);
        const skipUsed = [seg('A', 10, 50, 20, 20), seg('B', 45, 49, 20, 20), seg('C', 50, 90, 20, 20)];
        expect(groupImageParagraphs(skipUsed, allowStitch).map(r => r.text)).toEqual(['A C', 'B']);
        // 省略 fontSize 且同 band 内 x0 相等覆盖行高回退与 band 排序平局分支
        const noFontLeft: ImageTextRegion = {text: 'NoFont', bbox: {x0: 10, y0: 20, x1: 60, y1: 40}};
        const noFontRight: ImageTextRegion = {text: 'SameX', bbox: {x0: 10, y0: 22, x1: 58, y1: 42}};
        expect(groupImageParagraphs([noFontLeft, noFontRight], allowStitch)).toHaveLength(2);

        const stackedVertical: ImageTextRegion[] = [
            {text: '上列', bbox: {x0: 100, y0: 10, x1: 120, y1: 100}, vertical: true},
            {text: '下列', bbox: {x0: 100, y0: 108, x1: 120, y1: 200}, vertical: true},
        ];
        expect(groupImageParagraphs(stackedVertical, allowStitch)).toHaveLength(2);
    });

    it('permitsHorizontal 返回 false 时阻止同行拼合，forbids 按原片段展开阻止拼合行纵向合并，缺失 forbids 时安全跳过', () => {
        const left: ImageTextRegion = {text: 'Left', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}, fontSize: 20};
        const right: ImageTextRegion = {text: 'Right', bbox: {x0: 80, y0: 20, x1: 140, y1: 40}, fontSize: 20};
        const nextRow: ImageTextRegion = {text: 'Next row', bbox: {x0: 20, y0: 48, x1: 140, y1: 68}, fontSize: 20};
        const denyHorizontal: ImageParagraphContinuations = {
            successor: () => undefined,
            permits: () => false,
            permitsHorizontal: () => false,
        };
        expect(groupImageParagraphs([left, right], denyHorizontal)).toEqual([left, right]);

        // 许可拼合且无 forbids 时允许拼合后再合并下一行
        expect(groupImageParagraphs([left, right, nextRow], allowStitch).map(r => r.text)).toEqual(['Left Right Next row']);

        // forbids 命中拼合行中的任一原片段时阻止纵向合并
        const verticalVeto: ImageParagraphContinuations = {
            successor: () => undefined,
            permits: () => false,
            permitsHorizontal: (a, b) => a === left && b === right,
            forbids: (prev, next) => prev === right && next === nextRow,
        };
        const res = groupImageParagraphs([left, right, nextRow], verticalVeto);
        expect(res.map(r => r.text)).toEqual(['Left Right', 'Next row']);
        expect(res[1]).toBe(nextRow);
    });
});


