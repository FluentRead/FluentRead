import {describe, expect, it, vi} from 'vitest';
import {groupMangaText, groupMangaOcrLines, mergeMangaParagraphContinuations, sortMangaRegions, type MangaOcrItem, type MangaRegion} from '@/src/features/image-translation/services/mangaRegions';
import type {ImageParagraphContinuations} from '@/src/features/image-translation/paragraphs';
import {drawMangaTranslations,mangaRegionBackground} from '@/src/features/image-translation/services/mangaRendering';
import {layoutImageTranslationText} from '@/src/features/image-translation/services/rendering';
import {numericEvidenceKey,numericInformation,numericProtection} from '@/src/features/image-translation/services/mangaNumeric';

const item = (text: string, x = 20, y = 20, width = 80, height = 20, confidence = 0.99): MangaOcrItem =>
    ({text, box: {x, y, width, height}, confidence});

describe('漫画整段识别与噪声边界', () => {
    it('俄语和韩语通用 OCR 补足修补字号，合并连续对白，原框与原文不被修改', () => {
        const lines = [
            {text: '  Что-то\n ', bbox: {x0: 20, y0: 20, x1: 100, y1: 40}},
            {text: 'забыл', bbox: {x0: 20, y0: 44, x1: 100, y1: 64}},
            {text: 'Другой', bbox: {x0: 220, y0: 20, x1: 300, y1: 40}},
        ];
        const original = structuredClone(lines), regions = groupMangaOcrLines(lines, ' RU_ru ', 400, 300);
        expect(regions.map(region => region.text)).toEqual(['Что-то забыл', 'Другой']);
        expect(regions[0]).toMatchObject({fontSize: 20, bbox: {x0: 20, y0: 20, x1: 100, y1: 64}, sourceBoxes: [lines[0].bbox, lines[1].bbox]});
        expect(lines).toEqual(original);regions[0].sourceBoxes![0].x0 = 0;expect(lines).toEqual(original);
        expect(groupMangaOcrLines([{text: '시작했다고?', bbox: lines[0].bbox}], 'ko-KR', 400, 300)[0].fontSize).toBe(20);
    });
    it('通用漫画识别拒绝无效尺寸、越界框和短异文噪声，保留合法单字、长英文与竖排字号', () => {
        const box = {x0: 20, y0: 20, x1: 100, y1: 40};
        for (const [width, height] of [[0, 20], [20, NaN], [10.5, 20]]) expect(groupMangaOcrLines([], 'ru', width, height)).toEqual([]);
        const noisy = ['', '--', 'a!', 'N', 'ㅁ2'].map(text => ({text, bbox: box}));
        expect(groupMangaOcrLines(noisy, 'ko', 400, 300)).toEqual([]);
        expect(groupMangaOcrLines([{text: 'Я', bbox: box}], 'ru', 400, 300)[0].text).toBe('Я');
        expect(groupMangaOcrLines([{text: 'HELLO', bbox: box}], 'ko', 400, 300)[0].text).toBe('HELLO');
        expect(groupMangaOcrLines([{text: '通用', bbox: {x0: -5, y0: -5, x1: 10, y1: 60}, vertical: true}], 'auto', 400, 300)[0]).toMatchObject({fontSize: 10, vertical: true});
        for (const bbox of [{...box, x0: NaN}, {...box, x0: 401}, {...box, y0: 301}, {...box, x1: 0}]) expect(groupMangaOcrLines([{text: 'слово', bbox}], 'ru', 400, 300)).toEqual([]);
    });
    it('通用漫画识别保留并裁剪多源框、过滤非法/退化源框并取中位字号，全非法源框返回空', () => {
        const result = groupMangaOcrLines([
            {
                text: 'Привет',
                bbox: {x0: 10, y0: 10, x1: 140, y1: 90},
                sourceBoxes: [
                    {x0: -5, y0: 10, x1: 100, y1: 40}, // 裁剪后高 30
                    {x0: 10, y0: 44, x1: 120, y1: 56}, // 高 12
                    {x0: 10, y0: 60, x1: 420, y1: 80}, // 裁剪后高 20（中位数）
                    {x0: NaN, y0: 10, x1: 50, y1: 30}, // 非有限数值被过滤
                    {x0: 50, y0: 10, x1: 50, y1: 30}, // 宽退化（x1 <= x0）被过滤
                    {x0: 10, y0: 30, x1: 50, y1: 20}, // 高退化（y1 <= y0）被过滤
                ],
            },
        ], 'ru', 400, 300);
        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({
            text: 'Привет',
            fontSize: 20,
            sourceBoxes: [
                {x0: 0, y0: 10, x1: 100, y1: 40},
                {x0: 10, y0: 44, x1: 120, y1: 56},
                {x0: 10, y0: 60, x1: 400, y1: 80},
            ],
        });
        // 全部 sourceBoxes 非法或为空时过滤该行
        expect(groupMangaOcrLines([
            {
                text: 'Привет',
                bbox: {x0: 10, y0: 10, x1: 100, y1: 40},
                sourceBoxes: [
                    {x0: NaN, y0: 10, x1: 50, y1: 30},
                    {x0: 50, y0: 10, x1: 10, y1: 30},
                ],
            },
            {
                text: 'Другой',
                bbox: {x0: 10, y0: 50, x1: 100, y1: 80},
                sourceBoxes: [],
            },
        ], 'ru', 400, 300)).toEqual([]);
    });
    it('韩文 OCR 保留分解音节、连续兼容及扩展字母，不改原文或源框', () => {
        const bbox = {x0: 20, y0: 20, x1: 100, y1: 40};
        const texts = ['안녕하세요'.normalize('NFD'), 'ㅋㅋㅋ', 'ㅇㅋ', '\uA960\uD7B0', '안녕하세요'];
        for (const source of ['ko', ' KO_kr ']) for (const text of texts) {
            const input = [{text, bbox: {...bbox}}], original = structuredClone(input);
            const result = groupMangaOcrLines(input, source, 400, 300);
            expect(result).toMatchObject([{text, bbox, fontSize: 20, sourceBoxes: [bbox]}]);
            result[0].sourceBoxes![0].x0 = 1;
            expect(input).toEqual(original);
        }
        for (const text of ['ㅁ2', 'ㅁ〮', 'ㅁ㉠', '\u115F\u1160', '\u3164\uFFA0', 'abc', '漢', '😀'])
            expect(groupMangaOcrLines([{text, bbox}], 'ko', 400, 300)).toEqual([]);
        expect(groupMangaOcrLines([{text:'HELLO',bbox}], 'ko',400,300)[0].text).toBe('HELLO');
    });
    it('韩文分解文字跨行与预组音节保持一致，原编码和源框不被改写', () => {
        const first = '나는'.normalize('NFD'), second = '학생이다'.normalize('NFD');
        const lines = [{text:first,bbox:{x0:20,y0:20,x1:100,y1:40}}, {text:second,bbox:{x0:20,y0:44,x1:100,y1:64}}];
        expect(groupMangaOcrLines(lines,'ko',400,300).map(row=>row.text)).toEqual([`${first}${second}`]);
        const composed = lines.map(line => ({...line, text: line.text.normalize('NFC')}));
        expect(groupMangaOcrLines(composed,'ko',400,300)[0].text).toBe((first + second).normalize('NFC'));
        expect(groupMangaOcrLines(lines,'ko',400,300)[0].sourceBoxes).toEqual(lines.map(line=>line.bbox));
        expect(groupMangaOcrLines([{text:'안녕 Hi',bbox:lines[0].bbox}], 'ko',400,300)[0].text).toBe('안녕 Hi');
    });
    it('英文源语言一致过滤预组、分解、兼容和扩展韩文，保留英文与数字', () => {
        for (const source of ['en','en-US']) {
            for (const text of ['Hi한','Hi'+'한'.normalize('NFD'),'Hiㅋㅋ','Hi\uA960','Hi\uD7B0'])
                expect(groupMangaText([item(text)],source,400,300)).toEqual([]);
            expect(groupMangaText([item('Hello')],source,400,300).map(row=>row.text)).toEqual(['Hello']);
            expect(groupMangaText([item('42')],source,400,300).map(row=>row.text)).toEqual(['42']);
        }
    });
    it('日文页排除绘画上误识别的短拉丁片段，保留日文对白和完整拉丁词', () => {
        const fragments=[item('A'),item('HU'),item('B ou'),item('Q')];
        expect(groupMangaText(fragments,'ja',400,400)).toEqual([]);
        expect(groupMangaText([item('やった'),item('口',220,100,20,20),item('HELLO',100,200)],'jpn',400,400).map(r=>r.text)).toEqual(['やった','口','HELLO']);
    });
    it('将同一旁白的多行整句合并，旁边和远处的气泡保持独立', () => {
        const result = groupMangaText([item('THIS', 60, 20, 40), item('STORY', 20, 43, 120),
            item('CONTINUES.', 30, 67, 100), item('Another bubble', 180, 44, 100), item('Next panel', 20, 220)], 'en', 400, 500);
        expect(result.map(line => line.text)).toEqual(['THIS STORY CONTINUES.', 'Another bubble', 'Next panel']);
        expect(result[0].bbox).toEqual({x0: 20, y0: 20, x1: 140, y1: 87});
    });
    it('已定位气泡中的大写行按实际字形高度容许正常留白，整页和远距行仍独立', () => {
        const first=item('THE TRAIN',145,215,201,27),next=item('LEAVES AT NINE',105,280,298,26);
        const regions=groupMangaText([first,next],'en',1000,1400,'bubble');
        expect(regions.map(region=>region.text)).toEqual(['THE TRAIN LEAVES AT NINE']);
        expect(regions[0].sourceBoxes).toEqual([{x0:145,y0:215,x1:346,y1:242},{x0:105,y0:280,x1:403,y1:306}]);
        expect(groupMangaText([first,next],'en',1000,1400)).toHaveLength(2);
        expect(groupMangaText([first,{...next,box:{...next.box,y:283}}],'en',1000,1400,'bubble')).toHaveLength(2);
        expect(groupMangaText([item('First',40,40,60,8),item('Distant',40,80,60,8)],'en',400,400,'bubble')).toHaveLength(2);
    });
    it('像素续行消费者保留单行、空输入与被拒绝的远距续行',()=>{
        const single=groupMangaText([item('First line',20,20,80,14)],'en',200,200)[0];
        const emptyProof:ImageParagraphContinuations={successor:()=>undefined,permits:()=>true};
        expect(mergeMangaParagraphContinuations([],emptyProof)).toEqual([]);
        expect(mergeMangaParagraphContinuations([single],emptyProof)).toEqual([single]);

        const pair=groupMangaText([item('First line',20,20,80,14),item('Second line',20,54,80,14)],'en',200,200)
            .map(({sourceBoxes:_sourceBoxes,...line})=>line);
        const [first,next]=pair;
        const denied:ImageParagraphContinuations={successor:previous=>previous===first?next:undefined,permits:()=>false};
        expect(mergeMangaParagraphContinuations(pair,denied)).toHaveLength(2);
    });
    it('同一行分词按从左到右排序，并按行合并完整对白', () => {
        const result = groupMangaText([item('world', 82, 19, 50), item('Hello', 20, 20, 55), item('again', 50, 44)], 'en', 300, 200);
        expect(result[0].text).toBe('Hello world again');
    });
    it('横排日文和中文跨行合句不插入模型原文中没有的空格，英文保留词间空格', () => {
        expect(groupMangaText([item('そう',20,20),item('だね！',20,44)],'ja',400,300)[0].text).toBe('そうだね！');
        expect(groupMangaText([item('そう。',20,20),item('ですね！',20,44)],'ja',400,300)[0].text).toBe('そう。ですね！');
        expect(groupMangaOcrLines([{text:'原来',bbox:{x0:20,y0:20,x1:100,y1:40}},{text:'如此。',bbox:{x0:20,y0:44,x1:100,y1:64}}],'zh',400,300)[0].text).toBe('原来如此。');
        expect(groupMangaText([item('Hello',20,20),item('again',20,44)],'en',400,300)[0].text).toBe('Hello again');
    });
    it('自动源语言下修复假名与汉字之间的 OCR 空格而保留拉丁词界', () => {
        const source='雨あがり の市場へ';
        expect(groupMangaText([item(source)],'auto',400,300).map(row=>row.text)).toEqual(['雨あがりの市場へ']);
        expect(groupMangaText([item(source)],'ja',400,300).map(row=>row.text)).toEqual(['雨あがりの市場へ']);
        expect(groupMangaOcrLines([{text:source,bbox:{x0:20,y0:20,x1:180,y1:40}}],'auto',400,300).map(row=>row.text)).toEqual(['雨あがりの市場へ']);
        const mixed='雨あがり POSTCARD FROMTHE FERRY';
        expect(groupMangaText([item(mixed)],'auto',400,300).map(row=>row.text)).toEqual([mixed]);
    });
    it.each([
        ['扩展 B 两侧', '你好𠀀', '𠀁世界', '你好𠀀𠀁世界'],
        ['基本区到扩展 B', '你好', '𠀁世界', '你好𠀁世界'],
        ['扩展 G 到基本区', '你好𰀀', '世界', '你好𰀀世界'],
        ['全角句号到扩展 B', '你好。', '𠀁世界', '你好。𠀁世界'],
        ['补充平面汉字后接 IVS', '你好𠀀\u{E0100}', '𠀁世界', '你好𠀀\u{E0100}𠀁世界'],
        ['基本区汉字后接 IVS', '你好字\u{E0101}', '𠀁世界', '你好字\u{E0101}𠀁世界'],
        ['emoji 变体不当作东亚文字', 'hello☕\uFE0F', '𠀁世界', 'hello☕\uFE0F 𠀁世界'],
        ['半角假名到补充假名', 'ｶﾅ', '𛀁𛀂', 'ｶﾅ𛀁𛀂'],
        ['半角浊音到补充假名', 'ｶﾞ', '𛀁𛀂', 'ｶﾞ𛀁𛀂'],
        ['分解浊音', 'それか\u3099', 'なです', 'それか\u3099なです'],
        ['分解半浊音', 'それは\u309A', 'なです', 'それは\u309Aなです'],
        ['扩展 B 到拉丁词', '你好𠀀', 'again', '你好𠀀 again'],
        ['拉丁词到扩展 B', 'again', '𠀁世界', 'again 𠀁世界'],
        ['扩展 B 到 emoji 和拉丁词', '你好𠀀', '😀again', '你好𠀀 😀again'],
        ['emoji 和拉丁词到扩展 B', 'again😀', '𠀁世界', 'again😀 𠀁世界'],
        ['半角长音', 'ｶｰ', 'ﾄﾞ文字', 'ｶｰﾄﾞ文字'],
        ['表情变体', '秘密㊙\uFE0F', '文字', '秘密㊙\uFE0F 文字'],
        ['标准句号变体', '案内。\uFE00', '文字', '案内。\uFE00文字'],
        ['标准逗号变体', '案内、\uFE01', '文字', '案内、\uFE01文字'],
        ['非标准标点选择符保守分隔', '案内。\uFE0E', '文字', '案内。\uFE0E 文字'],
        ['英文及连字符', 'some-', 'thing', 'some-thing'],
        ['英文常规空格', 'Hello', 'again', 'Hello again'],
    ])('漫画跨行边界按完整 Unicode 码点处理（%s）', (_label, first, second, expected) => {
        const items = [item(first,20,20), item(second,20,44)];
        const ocr = items.map(({text,box}) => ({text,bbox:{x0:box.x,y0:box.y,x1:box.x+box.width,y1:box.y+box.height}}));
        for (const context of ['page', 'bubble'] as const) {
            for (const protectNumeric of [false, true]) {
                const result = groupMangaText(items, 'zh', 400, 300, context, protectNumeric);
                expect(result.map(region=>region.text)).toEqual([expected]);
                expect(result[0].sourceBoxes).toEqual(ocr.map(line=>line.bbox));
            }
        }
        const result = groupMangaOcrLines(ocr, 'zh', 400, 300);
        expect(result.map(region=>region.text)).toEqual([expected]);
        expect(result[0].sourceBoxes).toEqual(ocr.map(line=>line.bbox));
    });
    it('日文源语言保留补充平面汉字，同时继续过滤短拉丁噪声', () => {
        for (const source of ['ja', 'jpn']) {
            expect(groupMangaText([item('𠀀𠀁')],source,400,300).map(region=>region.text)).toEqual(['𠀀𠀁']);
            expect(groupMangaText([item('𰀀字')],source,400,300).map(region=>region.text)).toEqual(['𰀀字']);
            expect(groupMangaText([item('A𠀀')],source,400,300).map(region=>region.text)).toEqual(['A𠀀']);
            expect(groupMangaText([item('ｶﾅ')],source,400,300).map(region=>region.text)).toEqual(['ｶﾅ']);
            expect(groupMangaText([item('𛀁𛀂')],source,400,300).map(region=>region.text)).toEqual(['𛀁𛀂']);
            expect(groupMangaText([item('HU')],source,400,300)).toEqual([]);
        }
    });
    it('通用 OCR 的扩展汉字行也保留完整码点并连写', () => {
        const lines = [
            {text:'你好𠀀', bbox:{x0:20,y0:20,x1:100,y1:40}},
            {text:'𠀁世界', bbox:{x0:20,y0:44,x1:100,y1:64}},
        ];
        const result=groupMangaOcrLines(lines,'ja',400,300);
        expect(result.map(region=>region.text)).toEqual(['你好𠀀𠀁世界']);
        expect(result[0].sourceBoxes).toEqual(lines.map(line=>line.bbox));
    });
    it('英文源语言对基本区与补充平面汉字一致过滤，保留英文和数字例外', () => {
        for (const source of ['en', 'en-US']) {
            for (const text of ['Hi漢', 'Hi𠀀', 'Hi𰀀', 'Hiｶ', 'Hi𛀁']) expect(groupMangaText([item(text)],source,400,300)).toEqual([]);
            expect(groupMangaText([item('Hello')],source,400,300).map(region=>region.text)).toEqual(['Hello']);
            expect(groupMangaText([item('I')],source,400,300).map(region=>region.text)).toEqual(['I']);
            expect(groupMangaText([item('42')],source,400,300).map(region=>region.text)).toEqual(['42']);
        }
    });
    it('不同字号标题和正文、横排和竖排不被合并', () => {
        const result = groupMangaText([item('TITLE', 20, 20, 100, 50), item('body', 20, 65, 80, 20),
            item('縦書き', 100, 20, 15, 80)], 'auto', 300, 300);
        expect(result).toHaveLength(3);
    });
    it('竖排按右到左、同列从上到下合段，保留高置信度小气泡单字', () => {
        const result = groupMangaText([item('左列', 100, 20, 20, 70), item('右列', 124, 20, 20, 70),
            item('続き', 124, 97, 20, 70), item('啊', 220, 200, 20, 20)], 'ja', 400, 400);
        expect(result[0]).toMatchObject({text: '右列続き左列', vertical: true});
        expect(result[1].text).toBe('啊');
    });
    it('宽竖列仅在同一已定位气泡内合段，仍限制列距、纵向覆盖与字号，横排行距不扩大',()=>{
        const right=item('右の列',200,20,40,240),left=item('左の列',20,20,40,240);
        expect(groupMangaText([left,right],'ja',500,500,'bubble')[0].text).toBe('右の列左の列');
        expect(groupMangaText([left,right],'ja',500,500)).toHaveLength(2);
        const pageRight=item('右の列',200,20,44,240),pageLeft=item('左の列',88,20,44,240);
        expect(groupMangaText([pageLeft,pageRight],'ja',500,500).map(line=>line.text)).toEqual(['右の列左の列']);
        expect(groupMangaText([item('遠い列',75,20,44,240),pageRight],'ja',500,500)).toHaveLength(2);
        for(const separate of [item('遠い列',201,20,40,240),item('低い列',200,150,40,240),item('小さな注音',200,20,20,100)]){
            expect(groupMangaText([left,separate],'ja',500,500,'bubble')).toHaveLength(2);
        }
        expect(groupMangaText([item('First',20,20,100,20),item('Second',20,71,100,20)],'en',500,500,'bubble')).toHaveLength(2);
    });
    it('过滤低置信度、符号、数字艺术碎片和英文漫画里的错误汉字，不丢掉合法 I/A 短句', () => {
        const bad = [item('noise', 20, 20, 80, 20, 0.64), item('nan', 20, 20, 80, 20, NaN),
            item(''), item('=='), item('3 3'), item('才', 200, 200, 100, 200), item('noise才'), item('j')];
        expect(groupMangaText(bad, 'en', 500, 500)).toEqual([]);
        expect(groupMangaText([item('I'), item('A', 200, 200)], 'en', 500, 500).map(line => line.text)).toEqual(['I', 'A']);
        expect(groupMangaText([item('才', 20, 20, 150, 200), item('啊', 20, 20, 20, 20, 0.85)], 'auto', 500, 500)).toEqual([]);
    });
    it.each(['en','ja','jpn','auto','zh','ko','ru'])('高置信数字信息不受源语言限制，判定可用 NFKC 但原文与框不变：%s', language => {
        for(const text of ['42','123456','23:59','7:05','00:00:59','2024-02-29','2026/10/25','2026.1.3',
            '$8','-£9.50','¥1,280.50','12.99€','１２３４','０９：１７','￥１２８０','２０２４／０２／２９']) {
            const source=item(text,20,30,90,18,.9),original=structuredClone(source);
            const result=groupMangaText([source],language,500,500);
            expect(result).toEqual([{text,bbox:{x0:20,y0:30,x1:110,y1:48},fontSize:18,sourceBoxes:[{x0:20,y0:30,x1:110,y1:48}]}]);
            expect(source).toEqual(original);
        }
    });
    it('数字支路不放开低置信、孤立数字、无效日期时间与金额及空格艺术碎片', () => {
        const noise=['1','７','3 3','①②','²³','..',':','$','09::17','24:00','12:60','9:5','99:99',
            '2023-02-29','2024-02-30','2026-13-01','2026-00-01','2026-01-00','0000-01-01','2026-1-32','2026/01-02',
            '$1,2345','12 34€','123--'];
        for(const language of ['en','ja','auto']) {
            expect(groupMangaText(noise.map(text=>item(text)),language,500,500,'bubble')).toEqual([]);
            for(const text of ['42','23:59','2024-02-29','$8','￥１２８０']) {
                expect(groupMangaText([item(text,20,20,80,20,.899999)],language,500,500,'bubble')).toEqual([]);
            }
        }
        expect(groupMangaText([item('hello',20,20,80,20,.65)],'en',500,500)[0].text).toBe('hello');
        for(const bad of [item('12:34',NaN),item('12:34',20,20,0),item('12:34',600),item('12:34',20,600)]) {
            expect(groupMangaText([bad],'en',500,500)).toEqual([]);
        }
    });
    it('实际聊天截图 SDK 的高置信时间框进入结果，不改变识别原文或几何', () => {
        const actual=item('08:45',878,42,76,24,.998395),original=structuredClone(actual);
        expect(groupMangaText([actual],'en',1024,1536)).toEqual([{text:'08:45',bbox:{x0:878,y0:42,x1:954,y1:66},
            fontSize:24,sourceBoxes:[{x0:878,y0:42,x1:954,y1:66}]}]);
        expect(actual).toEqual(original);
    });
    it('拒绝坏坐标、无效尺寸、图外框，夹紧可用区域且规范化空白', () => {
        for (const [width, height] of [[0, 20], [20, Infinity], [10.5, 20]]) expect(groupMangaText([item('text')], 'en', width, height)).toEqual([]);
        expect(groupMangaText([item('bad', NaN), item('bad', 20, 20, 0), item('bad', 20, 20, 10, -1),
            item('outside', 600), item('outside', 20, 600), item('outside', -120, 20)], 'en', 500, 500)).toEqual([]);
        expect(groupMangaText([item('  Hello\n world  ', -5, -5, 100, 30)], 'en', 80, 20)[0])
            .toMatchObject({text: 'Hello world', bbox: {x0: 0, y0: 0, x1: 80, y1: 20}});
    });
    it('方向与行带感知的气泡阅读顺序：拉丁/韩/俄横排从左到右，中日/竖排从右到左，重叠不足按自上而下', () => {
        for (const ltrLang of ['en', 'ko', 'ru', 'fr', 'es', 'de']) {
            expect(groupMangaText([item('right', 200, 20), item('left', 20, 22)], ltrLang, 400, 300).map(line => line.text))
                .toEqual(['left', 'right']);
        }
        // 同 X0 重叠时按 y0 稳定排序。
        expect(groupMangaText([item('lower', 20, 24, 80, 20), item('upper', 20, 20, 80, 20)], 'en', 400, 300, 'page', true))
            .toHaveLength(1);
        for (const rtlLang of ['ja', 'zh', 'auto']) {
            expect(groupMangaText([item('左段', 20, 20), item('右段', 200, 22)], rtlLang, 400, 300).map(line => line.text))
                .toEqual(['右段', '左段']);
        }
        // 多数为竖排时即使源语为 ko 仍按右到左。
        expect(groupMangaText([item('왼쪽', 20, 20, 20, 80), item('오른쪽', 200, 22, 20, 80)], 'ko', 400, 300).map(line => line.text))
            .toEqual(['오른쪽', '왼쪽']);
        // 纵向重叠不足较矮气泡 50% 时按自上而下。
        expect(groupMangaText([item('lower', 20, 32, 80, 20), item('upper', 200, 20, 80, 20)], 'en', 400, 300).map(line => line.text))
            .toEqual(['upper', 'lower']);
        // 同中心 RTL 气泡按 y0 排序，且 guardOnly 不计入竖排比例。
        const guard = {text: '', bbox: {x0: 0, y0: 0, x1: 10, y1: 80}, fontSize: 10, vertical: true as const, guardOnly: true as const};
        const a = {text: 'top', bbox: {x0: 100, y0: 20, x1: 180, y1: 40}, fontSize: 20};
        const b = {text: 'mid', bbox: {x0: 100, y0: 24, x1: 180, y1: 44}, fontSize: 20};
        expect(groupMangaText([item('上段', 100, 20, 80, 20), item('下段', 100, 200, 80, 20)], 'ja', 400, 300).map(l => l.text)).toEqual(['上段', '下段']);
        // 直接覆盖 sortMangaRegions 的 guardOnly 与同 x0/同中心 tie-break。
        expect(mergeMangaParagraphContinuations([b, a, guard], {successor: () => undefined, permits: () => false}, 'en').map(l => l.text)).toEqual(['', 'top', 'mid']);
        expect(mergeMangaParagraphContinuations([b, a, guard], {successor: () => undefined, permits: () => false}, 'ja').map(l => l.text)).toEqual(['top', 'mid', '']);
    });
    it('气泡排序与组内排序严格可传递，对阶梯气泡和漂移段落的所有排列输出完全一致', () => {
        const permute = <T,>(items: readonly T[]): T[][] => items.length <= 1 ? [[...items]]
            : items.flatMap((value, index) => permute([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [value, ...rest]));
        const A: MangaRegion = {text: 'A', bbox: {x0: 0, y0: 0, x1: 50, y1: 100}, fontSize: 20};
        const B: MangaRegion = {text: 'B', bbox: {x0: 100, y0: 40, x1: 150, y1: 140}, fontSize: 20};
        const C: MangaRegion = {text: 'C', bbox: {x0: 200, y0: 80, x1: 250, y1: 180}, fontSize: 20};
        const perms = permute([A, B, C]);
        expect(perms).toHaveLength(6);
        for (const order of perms) {
            expect(sortMangaRegions([...order], 'en').map(r => r.text)).toEqual(['A', 'B', 'C']);
            expect(sortMangaRegions([...order], 'ja').map(r => r.text)).toEqual(['B', 'A', 'C']);
            expect(sortMangaRegions([...order], 'auto').map(r => r.text)).toEqual(['B', 'A', 'C']);
        }
        // 组内漂移横排和竖排成员在全部 6 种输入排列下也得到完全一致的合段结果。
        const hDrift = [item('one', 20, 20, 30, 20), item('two', 55, 26, 30, 20), item('three', 90, 32, 30, 20)];
        const hExpected = groupMangaText(hDrift, 'en', 400, 300).map(r => r.text);
        for (const order of permute(hDrift)) expect(groupMangaText(order, 'en', 400, 300).map(r => r.text)).toEqual(hExpected);
        const vDrift = [item('甲段', 120, 20, 20, 50), item('乙段', 114, 74, 20, 50), item('丙段', 108, 128, 20, 50)];
        const vExpected = groupMangaText(vDrift, 'ja', 400, 300, 'bubble').map(r => r.text);
        for (const order of permute(vDrift)) expect(groupMangaText(order, 'ja', 400, 300, 'bubble').map(r => r.text)).toEqual(vExpected);
    });
    it('中文与自动源语言清理汉字及中文标点前的多余空格，保留拉丁词界与数字', () => {
        for (const lang of ['zh', 'zh-Hans', 'auto', 'ja']) {
            expect(groupMangaText([item('你 好 世 界 ！')], lang, 400, 300).map(r => r.text)).toEqual(['你好世界！']);
            expect(groupMangaText([item('中文 Hello World 测试 。')], lang, 400, 300).map(r => r.text)).toEqual(['中文 Hello World 测试。']);
        }
        expect(groupMangaText([item('안녕 하세요')], 'ko', 400, 300).map(r => r.text)).toEqual(['안녕 하세요']);
        expect(groupMangaText([item('90 %')], 'zh', 400, 300, 'page', true).map(r => r.text)).toEqual(['90 %']);
    });
    it('竖列同列碎片按水平中心归列，气泡内竖列标点续行间距放宽至 1.25 倍字宽', () => {
        // 较窄竖列碎片水平居中于同一竖列，x0 偏移较大但水平中心一致，应排在下方而非右侧新列。
        const top = item('大変だ', 120, 20, 28, 90);
        const cont = item('っ！', 126, 128, 16, 40);
        expect(groupMangaText([cont, top], 'ja', 400, 400, 'bubble').map(r => r.text)).toEqual(['大変だっ！']);
        // 整页竖列保持严格 0.8 倍同列续行上限，避免误合并。
        expect(groupMangaText([cont, top], 'ja', 400, 400, 'page')).toHaveLength(2);
    });
    it('日文已定位气泡内保留高置信短大写拉丁感叹词，气泡外及低置信短噪声仍过滤', () => {
        for (const term of ['OK', 'NO!', 'GO', 'SOS', 'HP', 'MP', 'LV']) {
            expect(groupMangaText([item(term, 20, 20, 50, 20, 0.95)], 'ja', 400, 300, 'bubble').map(r => r.text)).toEqual([term]);
            expect(groupMangaText([item(term, 20, 20, 50, 20, 0.85)], 'ja', 400, 300, 'bubble')).toEqual([]);
            expect(groupMangaText([item(term, 20, 20, 50, 20, 0.95)], 'ja', 400, 300, 'page')).toEqual([]);
        }
        expect(groupMangaText([item('hu', 20, 20, 50, 20, 0.95)], 'ja', 400, 300, 'bubble')).toEqual([]);
    });
    it('只删除明确的行末软连字符，保留复合词的硬连字符与口吃前缀',()=>{
        expect(groupMangaText([item('UNDER\u00ad',20,20),item('STOOD...',20,44)],'en',400,300)[0].text).toBe('UNDERSTOOD...');
        expect(groupMangaText([item('A-ABSO\u00ad',20,20),item('LUTELY NOT!',20,44)],'en',400,300)[0].text).toBe('A-ABSOLUTELY NOT!');
        expect(groupMangaText([item('well-',20,20),item('known',20,44)],'en',400,300)[0].text).toBe('well-known');
        expect(groupMangaText([item('part-',20,20),item('2nd line',20,44)],'en',400,300)[0].text).toBe('part- 2nd line');
    });
    it('只在已定位气泡保留高置信度大单字，常规气泡单字放宽至 0.75，并支持标点 I/A 与首字母大写短拉丁感叹', () => {
        const single=item('え',40,40,70,70);
        expect(groupMangaText([single],'ja',400,400)).toEqual([]);
        expect(groupMangaText([single],'ja',400,400,'bubble').map(r=>r.text)).toEqual(['え']);
        expect(groupMangaText([{...single,confidence:.85}],'ja',400,400,'bubble')).toEqual([]);
        // 常规尺寸单字气泡（如「え？」「何？」「뭐?」）在已定位气泡内放宽至 0.75，整页仍需 >=0.9
        const dialogueSingle=item('え？',40,40,28,40,.80);
        expect(groupMangaText([dialogueSingle],'ja',400,400,'bubble').map(r=>r.text)).toEqual(['え？']);
        expect(groupMangaText([dialogueSingle],'ja',400,400,'page')).toEqual([]);
        expect(groupMangaText([{...dialogueSingle,confidence:.74}],'ja',400,400,'bubble')).toEqual([]);
        expect(groupMangaText([item('뭐?',40,40,30,24,.80)],'ko',400,400,'bubble').map(r=>r.text)).toEqual(['뭐?']);
        // 英文 I/A 携带连续标点与日文气泡内首字母大写短感叹
        expect(groupMangaText([item('I...',20,20,40,20,.92),item('I?!',20,80,40,20,.92)],'en',400,400,'bubble').map(r=>r.text)).toEqual(['I...','I?!']);
        expect(groupMangaText([item('No!',20,20,40,20,.95),item('Hey!',20,80,50,20,.94)],'ja',400,400,'bubble').map(r=>r.text)).toEqual(['No!','Hey!']);
        expect(groupMangaText([item('No!',20,20,40,20,.95)],'ja',400,400,'page')).toEqual([]);
    });
});

describe('漫画字号和安全绘制', () => {
    it.each([128,180,254,255])('同 RGB 边缘的 alpha=%i 仅完全不透明时才可作为均匀清字依据', alpha => {
        const width=64,height=48,pixels=new Uint8ClampedArray(width*height*4);
        for(let offset=0;offset<pixels.length;offset+=4)pixels.set([160,176,192,alpha],offset);
        const before=pixels.slice(),bbox={x0:16,y0:12,x1:48,y1:36};
        expect(mangaRegionBackground(pixels,width,height,bbox)).toEqual({color:'rgb(160,176,192)',uniform:alpha===255});
        expect(pixels).toEqual(before);
    });
    it.each([0,254])('单个 alpha=%i 的已采样边缘点否决均匀底色，不套用 RGB 的九成容差', alpha => {
        const width=64,height=48,pixels=new Uint8ClampedArray(width*height*4).fill(255),bbox={x0:16,y0:12,x1:48,y1:36};
        pixels[(11*width+16)*4+3]=alpha;
        expect(mangaRegionBackground(pixels,width,height,bbox)).toEqual({color:'rgb(255,255,255)',uniform:false});
    });
    it('混合半透明与不透明边缘仍走复杂背景，纯不透明边缘保留既有 RGB 噪声容差',()=>{
        const width=64,height=48,pixels=new Uint8ClampedArray(width*height*4).fill(255),bbox={x0:16,y0:12,x1:48,y1:36};
        for(let y=0;y<height;y++)for(let x=0;x<width;x++)pixels[(y*width+x)*4+3]=(x+y)%2?180:255;
        expect(mangaRegionBackground(pixels,width,height,bbox).uniform).toBe(false);
        for(let offset=3;offset<pixels.length;offset+=4)pixels[offset]=255;
        pixels[(11*width+16)*4]=0;
        expect(mangaRegionBackground(pixels,width,height,bbox)).toEqual({color:'rgb(255,255,255)',uniform:true});
    });
    it('边缘采样不能证明框内透明孔洞安全，保留该局限而不新增内部扫描',()=>{
        const width=64,height=48,pixels=new Uint8ClampedArray(width*height*4).fill(255),bbox={x0:16,y0:12,x1:48,y1:36};
        for(let y=20;y<28;y++)for(let x=24;x<40;x++)pixels[(y*width+x)*4+3]=0;
        expect(mangaRegionBackground(pixels,width,height,bbox)).toEqual({color:'rgb(255,255,255)',uniform:true});
    });
    it('短译文限制为统一字号，长译文继续完整换行', () => {
        const measure = (text: string, size: number) => Array.from(text).length * size;
        expect(layoutImageTranslationText('你好', 300, 500, measure, 26).fontSize).toBe(26);
        const text = '完整译文'.repeat(30), layout = layoutImageTranslationText(text, 60, 60, measure, 26);
        expect(layout.lines.join('')).toBe(text); expect(layout.fontSize).toBeLessThan(26);
    });
    it('均匀气泡保持原色，复杂区域使用可读底色并恢复 Canvas 状态', () => {
        const width = 100, height = 100;
        const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
        const context = {save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), fillStyle: '', font: '',
            beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), measureText: vi.fn(() => ({width: 1})), strokeText: vi.fn(), fillText: vi.fn()};
        drawMangaTranslations(context as any, pixels, width, height, [{text:'译文',fontSize:20,bbox:{x0:20,y0:20,x1:80,y1:60}}]);
        expect(context.fillRect).toHaveBeenCalledWith(20,20,60,40); expect(context.fillStyle).toBe('#111111');
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * 4; pixels[offset] = (x+y)%2 ? 0 : 255;
        }
        drawMangaTranslations(context as any, pixels, width, height, [{text:'译文',fontSize:20,bbox:{x0:20,y0:20,x1:80,y1:60}}]);
        expect(context.save).toHaveBeenCalledTimes(2); expect(context.restore).toHaveBeenCalledTimes(2);
        expect(context.fillRect).toHaveBeenCalledTimes(2);
        drawMangaTranslations(context as any,pixels,width,height,[{text:'译文',fontSize:20,bbox:{x0:20,y0:20,x1:80,y1:60}}],true);
        expect(context.fillRect).toHaveBeenCalledTimes(2); // 已修补画面不再铺白底。
    });
    it('无效像素预算和区域不进入绘图，贴边小区域仍可读', () => {
        const context = {save:vi.fn(),restore:vi.fn(),fillRect:vi.fn(),measureText:vi.fn(()=>({width:1})),beginPath:vi.fn(),rect:vi.fn(),clip:vi.fn(),strokeText:vi.fn(),fillText:vi.fn()};
        for (const [width,height] of [[0,10],[10,NaN],[10,10]]) drawMangaTranslations(context as any,new Uint8ClampedArray(4),width,height,[]);
        const p=new Uint8ClampedArray(4*4*4);
        drawMangaTranslations(context as any,p,4,4,[{text:'x',fontSize:10,bbox:{x0:5,y0:0,x1:8,y1:2}},
            {text:'x',fontSize:10,bbox:{x0:0,y0:5,x1:2,y1:8}}, {text:'x',fontSize:10,bbox:{x0:-1,y0:-1,x1:2,y1:2}}]);
        expect(context.fillRect).toHaveBeenCalledOnce();
    });
    it('网点背景（稀疏 4x4 圆点、2x2 点阵、水平细纹、浅灰网点）不被误判为均匀底色，但气泡外侧网点不穿透黑边墙', () => {
        const w = 128, h = 96;
        // 1) 稀疏 4x4 网点（即使 box 外沿落在点行之间，1..4px 外带仍检出）
        const dot4 = new Uint8ClampedArray(w * h * 4).fill(255);
        for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) dot4.set([180, 180, 180, 255], (y * w + x) * 4);
        expect(mangaRegionBackground(dot4, w, h, {x0: 18, y0: 14, x1: 98, y1: 66}).uniform).toBe(false);

        // 2) 2x2 浅灰网点（255 与 228 交替，色差 27）
        const dot2 = new Uint8ClampedArray(w * h * 4).fill(255);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            if (x % 4 < 2 && y % 4 < 2) dot2.set([228, 228, 228, 255], (y * w + x) * 4);
        }
        expect(mangaRegionBackground(dot2, w, h, {x0: 18, y0: 14, x1: 98, y1: 66}).uniform).toBe(false);

        // 3) 水平细条纹网点（顶底边为纯行但左右边呈现高频交替，且在左右边命中）
        const hStripe = new Uint8ClampedArray(w * h * 4).fill(255);
        for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x++) hStripe.set([220, 220, 220, 255], (y * w + x) * 4);
        expect(mangaRegionBackground(hStripe, w, h, {x0: 18, y0: 14, x1: 98, y1: 66}).uniform).toBe(false);

        // 4) 仅底边命中网点（顶边靠图顶 y0=0 越界提前退出，底边网点检出）
        const bottomOnly = new Uint8ClampedArray(w * h * 4).fill(255);
        for (let x = 0; x < w; x += 2) bottomOnly.set([200, 200, 200, 255], (30 * w + x) * 4);
        expect(mangaRegionBackground(bottomOnly, w, h, {x0: 16, y0: 0, x1: 96, y1: 28}).uniform).toBe(false);

        // 5) 仅右边命中网点（且外带 d=1 含半透明点，跳过半透明邻域不崩溃并在 d=2 命中网点）
        const rightOnly = new Uint8ClampedArray(w * h * 4).fill(255);
        rightOnly[(18 * w + 99) * 4 + 3] = 128;
        for (let y = 10; y < 70; y += 2) rightOnly.set([200, 200, 200, 255], (y * w + 100) * 4);
        expect(mangaRegionBackground(rightOnly, w, h, {x0: 0, y0: 12, x1: 98, y1: 68}).uniform).toBe(false);

        // 6) 纯白气泡四周 2px 处有连续黑边墙，墙外为网点：扫到墙即停止，气泡仍判定 uniform=true
        const bubbleInTone = new Uint8ClampedArray(w * h * 4).fill(255);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const inside = x > 14 && x < 102 && y > 10 && y < 70;
            const onWall = !inside && x >= 13 && x <= 103 && y >= 9 && y <= 71;
            if (onWall) bubbleInTone.set([10, 10, 10, 255], (y * w + x) * 4);
            else if (!inside && (x + y) % 2 === 0) bubbleInTone.set([120, 120, 120, 255], (y * w + x) * 4);
        }
        expect(mangaRegionBackground(bubbleInTone, w, h, {x0: 17, y0: 13, x1: 99, y1: 67}).uniform).toBe(true);

        // 7) 极窄框（span < 4）安全返回 uniform=true
        const tinyWhite = new Uint8ClampedArray(32 * 32 * 4).fill(255);
        expect(mangaRegionBackground(tinyWhite, 32, 32, {x0: 10, y0: 10, x1: 13, y1: 13}).uniform).toBe(true);
    });
    it('均匀弯曲黑边气泡绘制时清字矩形严格停在黑边内侧，不向外打穿气泡墙', () => {
        const w = 128, h = 96, cx = 64, cy = 48, rx = 44, ry = 24;
        const px = new Uint8ClampedArray(w * h * 4).fill(255);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
            if (d >= 0.94 && d <= 1.04) px.set([15, 15, 15, 255], (y * w + x) * 4);
        }
        for (let y = 40; y < 56; y++) for (let x = 42; x < 86; x += 3) px.set([20, 20, 20, 255], (y * w + x) * 4);
        const fillRects: Array<[number, number, number, number]> = [];
        const ctx = {
            save: vi.fn(), restore: vi.fn(),
            fillRect: vi.fn((x: number, y: number, rw: number, rh: number) => fillRects.push([x, y, rw, rh])),
            fillStyle: '', font: '', beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
            measureText: vi.fn(() => ({width: 20})), strokeText: vi.fn(), fillText: vi.fn(),
        };
        const region: MangaRegion = {
            text: '译文', fontSize: 22,
            bbox: {x0: 28, y0: 30, x1: 100, y1: 66},
            sourceBoxes: [{x0: 28, y0: 30, x1: 100, y1: 66}],
        };
        drawMangaTranslations(ctx as any, px, w, h, [region], true, [{color: 'rgb(255,255,255)', uniform: true}]);
        expect(fillRects.length).toBeGreaterThan(1);
        for (const [rx0, ry0, rw, rh] of fillRects) {
            for (let y = ry0; y < ry0 + rh; y++) for (let x = rx0; x < rx0 + rw; x++) {
                expect(Math.hypot((x - cx) / rx, (y - cy) / ry)).toBeLessThan(0.94);
            }
        }
    });
});

describe('漫画数字证据：Tesseract 数字保留与分组',()=>{
    const bbox={x0:20,y0:20,x1:100,y1:40};
    it.each(['ru','ko'])('高置信独立数字信息在 %s 中保留原文和物理框',language=>{
        for(const text of ['42','23:59','2024-02-29','₩12,000','￥１２８０']) {
            const line={text,bbox,numericConfidence:90};expect(groupMangaOcrLines([line],language,400,300)).toEqual([{text,bbox,fontSize:20,sourceBoxes:[bbox]}]);
        }
    });
    it('缺失/低值/非法置信和非法数字形态仍不作为可读数字',()=>{
        for(const confidence of [undefined,89.999,NaN,Infinity,-1,101]) {
            expect(groupMangaOcrLines([{text:'12:34',bbox,numericConfidence:confidence}],'ko',400,300)).toEqual([]);
        }
        for(const text of ['1','3 3','①②','24:00','2023-02-29','$1,2345']) {
            expect(groupMangaOcrLines([{text,bbox,numericConfidence:99}],'ko',400,300)).toEqual([]);
        }
    });
    it('数字与近邻正文及其他数字始终独立，正文之间的现有合段不受影响',()=>{
        const a={text:'안녕',bbox:{x0:20,y0:20,x1:100,y1:40}},n={text:'12:34',bbox:{x0:20,y0:44,x1:100,y1:64},numericConfidence:99};
        const b={text:'반가워',bbox:{x0:20,y0:68,x1:100,y1:88}},n2={text:'2024-02-29',bbox:{x0:20,y0:92,x1:100,y1:112},numericConfidence:99};
        expect(groupMangaOcrLines([a,n,b,n2],'ko',400,300).map(x=>x.text)).toEqual(['안녕','12:34','반가워','2024-02-29']);
    });
});


describe('漫画数字与对白分组',()=>{
    it('Paddle 漫画保留高置信数字且不与对白合段，普通分组契约不变',()=>{
        const samples=[item('Hello',20,20,80,20),item('12:34',20,42,80,20),item('again',20,64,80,20)];
        expect(groupMangaText(samples,'en',400,400,'bubble',true).map(row=>row.text)).toEqual(['Hello again','12:34']);
        expect(groupMangaText(samples,'en',400,400,'bubble').map(row=>row.text)).toEqual(['Hello 12:34 again']);
        expect(groupMangaText([item('12:34',20,20,80,20,.89)],'en',400,400,'bubble',true)).toEqual([]);
    });
});


describe('漫画与图片的完整数值形态',()=>{
    it.each(['90  %','90\t%','90　%','1  000','1\t000','12/31/2026','31/12/2026','2026年10月28日','10:30 AM','USD 10','+¥100','١٢','١٢:٣٠','۱۲','۱۲:۳۰','02/29/2024','29/02/2024','29/02/2000','2024年2月29日','12:30 PM','EUR 1.234,56','−¥100','90%','９０％','-3.5%','3.14','3,14','1,000','1,000,000','1 000','123 456','90 %','1,234.50','€1.234,56','1.234,50 €','$1,23','$1.234','3,14%','38,5°C','−20','1/2','38°C','３８℃','−10℉'])('保留高置信数值 %s 的原文和位置',text=>{
        for(const language of ['en','ja','auto']) {
            const source=item(text,20,30,90,18,.99),regions=groupMangaText([source],language,500,500,'page',true);
            expect(regions).toEqual([{text,bbox:{x0:20,y0:30,x1:110,y1:48},fontSize:18,sourceBoxes:[{x0:20,y0:30,x1:110,y1:48}]}]);
            expect(groupMangaText([{...source,confidence:.89}],language,500,500,'page',true)).toEqual([]);
        }
        const bbox={x0:20,y0:30,x1:110,y1:48};
        expect(groupMangaOcrLines([{text,bbox,numericConfidence:99}],'ko',500,500)).toMatchObject([{text,bbox}]);
        expect(groupMangaOcrLines([{text,bbox,numericConfidence:89}],'ko',500,500)).toEqual([]);
    });
    it.each(['31/02/2026','29/02/1900','01/01/0000','3  3','3\t3','02/29/2023','00/12/2026','2026年2月29日','2026年13月1日','2026年10月28日発売','13:30 PM','00:30 AM','10:60 AM','USD 10 sale','BOOK 10','USD','XXX 10','+¥100 OFF','١٢ cats','१२'])('不把无效日期、未知单位或混合正文 %s 当作纯数值',text=>{
        expect(numericInformation(text)).toBe(false);expect(numericProtection(text)).toBe(false);
    });
    it.each(['١','۱'])('单个阿拉伯数字 %s 只作图片保护，不放宽漫画识别',text=>{
        expect(numericInformation(text)).toBe(false);expect(numericProtection(text)).toBe(true);
        expect(groupMangaText([item(text)],'ja',500,500,'page',true)).toEqual([]);
    });
    it.each(['①②','²³','1/0','3 / 4','90%%','20C','38°','3.','--20','3..14','3 3','4/0','1,,000','1,00,0','€1,234,56','1.234.50 €'])('不把无效或装饰形态 %s 当作完整数字',text=>{
        expect(groupMangaText([item(text)],'ja',500,500,'page',true)).toEqual([]);
        expect(groupMangaOcrLines([{text,bbox:{x0:20,y0:20,x1:100,y1:40},numericConfidence:99}],'ko',500,500)).toEqual([]);
    });
});

describe('数值证据键',()=>{
    it('只处理百分号前空白，保留数字内部和小数间空格',()=>{
        expect(numericEvidenceKey(' 90   % ')).toBe(numericEvidenceKey('90%'));
        expect(numericEvidenceKey('90　％')).toBe(numericEvidenceKey('90％'));
        expect(numericEvidenceKey('$1 000')).not.toBe(numericEvidenceKey('$1000'));
        expect(numericEvidenceKey('12 .30')).not.toBe(numericEvidenceKey('12.30'));
        expect(numericEvidenceKey('1 0%')).not.toBe(numericEvidenceKey('10%'));
    });
});
