/**
 * @file tests/epubCfi.test.ts
 * 文件职责：验证 IDPF EPUB CFI 1.1 纯算法引擎与 materialLocator 的 CFI 扩展支持。
 * 主要内容：覆盖词法解析、转义断言、单点/范围 CFI 格式化与比较、DOM 树反向生成、ID 断言修复/偏移钳制/祖先回退，以及 DocumentSourceLocator.cfi 的规范化、总字节预算守卫与唯一恢复匹配。
 * 模块边界：纯单测，不依赖真实浏览器或外部库。
 */
import {describe, expect, it} from 'vitest';
import {
    EPUB_CFI_MAX_LENGTH,
    buildEpubCfiFromDomNode,
    buildEpubCfiFromSpineSegment,
    compareEpubCfi,
    escapeEpubCfiAssertion,
    formatEpubCfi,
    isValidEpubCfi,
    parseEpubCfi,
    resolveEpubCfiInDom,
    type EpubCfiDomNode,
} from '@/src/core/epub/cfi';
import {
    DOCUMENT_MATERIAL_REFERENCE_LIMITS,
    createDocumentMaterialReference,
    documentSourceLocators,
    matchDocumentSourceLocators,
    normalizeDocumentMaterialReference,
    resolveDocumentMaterialReference,
} from '@/src/features/document-translation/core/materialLocator';
import type {ParsedDocument, PptxDocumentPart, XlsxDocumentSheet} from '@/src/features/document-translation/core/document';

interface MockNode extends EpubCfiDomNode {
    nodeType: number;
    id?: string;
    parentNode: MockNode | null;
    childNodes: MockNode[];
    nodeValue?: string | null;
}

function el(id?: string, children: MockNode[] = []): MockNode {
    const node: MockNode = {nodeType: 1, ...(id ? {id} : {}), parentNode: null, childNodes: children};
    for (const child of children) child.parentNode = node;
    return node;
}

function txt(value: string): MockNode {
    return {nodeType: 3, parentNode: null, childNodes: [], nodeValue: value};
}

describe('EPUB CFI 1.1 pure engine', () => {
    it('parses and formats point and range CFIs with ID assertions, offsets, side bias, and escaping', () => {
        expect(escapeEpubCfiAssertion('a[b],(c);=^')).toBe('a^[b^]^,^(c^)^;^=^^');

        const point = parseEpubCfi('epubcfi(/6/14[chap^,03]!/4/2[sec1]/8/1:12[pre^,text,post^;text;s=a])');
        expect(point).not.toBeNull();
        expect(point!.start).toEqual({
            spineIndex: 6,
            spineIdRef: 'chap,03',
            steps: [{index: 4}, {index: 2, id: 'sec1'}, {index: 8}, {index: 1}],
            terminus: {
                offset: 12,
                side: 'a',
                assertion: {before: 'pre,text', after: 'post;text'},
            },
        });
        expect(formatEpubCfi(point!)).toBe('epubcfi(/6/14[chap^,03]!/4/2[sec1]/8/1:12[pre^,text,post^;text;s=a])');

        const sideOnly = parseEpubCfi('epubcfi(/6/2!/4/2/1:0[;s=b])');
        expect(sideOnly!.start.terminus).toEqual({offset: 0, side: 'b'});
        expect(formatEpubCfi(sideOnly!)).toBe('epubcfi(/6/2!/4/2/1:0[;s=b])');

        const afterOnly = parseEpubCfi('epubcfi(/6/2!/4/2/1:3[,after])');
        expect(afterOnly!.start.terminus).toEqual({offset: 3, assertion: {after: 'after'}});
        expect(formatEpubCfi(afterOnly!)).toBe('epubcfi(/6/2!/4/2/1:3[,after])');

        const beforeOnly = parseEpubCfi('epubcfi(/6/2!/4/2/1:3[before])');
        expect(beforeOnly!.start.terminus).toEqual({offset: 3, assertion: {before: 'before'}});
        expect(formatEpubCfi(beforeOnly!)).toBe('epubcfi(/6/2!/4/2/1:3[before])');

        const range = parseEpubCfi('epubcfi(/6/4[c1]!/4/2,/8/1:4,/10/1:18)');
        expect(range).not.toBeNull();
        expect(range!.start.steps).toEqual([{index: 4}, {index: 2}, {index: 8}, {index: 1}]);
        expect(range!.end!.steps).toEqual([{index: 4}, {index: 2}, {index: 10}, {index: 1}]);
        expect(formatEpubCfi(range!)).toBe('epubcfi(/6/4[c1]!/4/2,/8/1:4,/10/1:18)');

        // 无 terminus 的范围 CFI 与无 offset 的范围 terminus 序列化。
        const plainRange = parseEpubCfi('epubcfi(/6/4!/4/2,/8,/10)');
        expect(plainRange?.start.terminus).toBeUndefined();
        expect(plainRange?.end?.terminus).toBeUndefined();
        expect(formatEpubCfi(plainRange!)).toBe('epubcfi(/6/4!/4/2,/8,/10)');
        const sideNoOffset = parseEpubCfi('epubcfi(/6/2!/4/2/1,[;s=a],[;s=b])');
        expect(sideNoOffset?.start.terminus).toEqual({side: 'a'});
        expect(sideNoOffset?.end?.terminus).toEqual({side: 'b'});
        expect(formatEpubCfi(sideNoOffset!)).toBe('epubcfi(/6/2!/4/2/1,[;s=a],[;s=b])');

        // 跨 spine 的 end 回退为单点序列化。
        expect(formatEpubCfi({
            start: {spineIndex: 0, steps: [{index: 4}]},
            end: {spineIndex: 1, steps: [{index: 4}]},
        })).toBe('epubcfi(/6/2!/4)');

        expect(isValidEpubCfi('epubcfi(/6/2!/4/2)')).toBe(true);
        expect(isValidEpubCfi(123)).toBe(false);

        // Spine ID assertions containing literal or escaped '!' must not split inside brackets or hang readBracketGroup.
        const bangInId = parseEpubCfi('epubcfi(/6/2[ch!1]!/4/2)');
        expect(bangInId?.start).toEqual({spineIndex: 0, spineIdRef: 'ch!1', steps: [{index: 4}, {index: 2}]});
        const escapedBangInId = parseEpubCfi('epubcfi(/6/2[ch^!1]!/4/2)');
        expect(escapedBangInId?.start).toEqual({spineIndex: 0, spineIdRef: 'ch!1', steps: [{index: 4}, {index: 2}]});
    });

    it('rejects malformed, out-of-bounds, and unescaped invalid CFIs cleanly', () => {
        const invalidInputs = [
            '',
            '   ',
            'epubcfi()',
            'notcfi(/6/2!/4)',
            `epubcfi(/6/2!/4/${'2/'.repeat(600)}2)`,
            'epubcfi(/6/2/4)', // missing !
            'epubcfi(/4/2!/4)', // spine root != 6
            'epubcfi(/6/3!/4)', // odd spine step
            'epubcfi(/6/0!/4)', // zero step
            'epubcfi(/6/02!/4)', // leading zero
            'epubcfi(/6/2!/4/3[bad-id-on-text])', // id assertion on odd step
            'epubcfi(/6/2!/4[])', // empty id assertion
            'epubcfi(/6/2!/4[unterminated)', // unclosed bracket
            'epubcfi(/6/2!/4[bad^])', // dangling caret
            'epubcfi(/6/2!/4/1:abc)', // non-numeric offset
            'epubcfi(/6/2!/4/1:99999999999999999999)', // unsafe integer
            'epubcfi(/6/2!/4/1:2[a,b,c])', // >2 comma parts
            'epubcfi(/6/2!/4/1:2[;s=x])', // unknown side param
            'epubcfi(/6/2!/4/1:2[])', // empty terminus assertion
            'epubcfi(/6/2!/4/1:2[;])', // invalid param
            'epubcfi(/6/2!/4/1:2[,])', // empty before & after
            'epubcfi(/6/2!/4/1:2[unclosed)', // unclosed terminus bracket
            'epubcfi(/6/2!/4extra)', // trailing garbage
            'epubcfi(/6/2!)', // empty local path
            'epubcfi(/6/2!/4,only-two)', // 2 comma parts
            'epubcfi(/6/2!/4:1,/2,/4)', // parent with terminus
            'epubcfi(/6/2!,/2,/4/1:bad)', // invalid end suffix
            'epubcfi(/6/2!,/bad,/4)', // invalid start suffix
            'epubcfi(/6/2!,,)', // empty range steps
            'epubcfi(/6/2!,/2,)', // empty end range steps
            'epubcfi(/6/2!/4^)', // dangling caret in top-level
            'epubcfi(/6/2!/4[abc)', // unclosed bracket in top-level
            'epubcfi(/6/2!/4/2[a]/1:2[a^])', // dangling caret inside terminus
            'epubcfi(/6/2:1!/4)', // spine with terminus
            'epubcfi(/6/2/4!/4)', // spine with 3 steps
            'epubcfi(/6/2[ch!1]/4)', // bang only inside bracketed id assertion, no top-level !
        ];
        for (const raw of invalidInputs) {
            expect(parseEpubCfi(raw), raw).toBeNull();
        }
        expect(parseEpubCfi(null as unknown as string)).toBeNull();
        expect(EPUB_CFI_MAX_LENGTH).toBe(1024);
    });

    it('builds deterministic spine segment CFIs and compares ordering accurately', () => {
        const a = buildEpubCfiFromSpineSegment(0, 0);
        const b = buildEpubCfiFromSpineSegment(0, 1, {spineIdRef: 'ch1', elementId: 'p2', charOffset: 5});
        const c = buildEpubCfiFromSpineSegment(1, 0);
        const negativeSafe = buildEpubCfiFromSpineSegment(-1, -2);
        expect(a).toBe('epubcfi(/6/2!/4/2)');
        expect(b).toBe('epubcfi(/6/2[ch1]!/4/4[p2]/1:5)');
        expect(negativeSafe).toBe('epubcfi(/6/2!/4/2)');

        expect(compareEpubCfi(a, a)).toBe(0);
        expect(compareEpubCfi(a, b)).toBe(-1);
        expect(compareEpubCfi(b, a)).toBe(1);
        expect(compareEpubCfi(b, c)).toBe(-1);
        expect(compareEpubCfi(c, b)).toBe(1);
        expect(compareEpubCfi('epubcfi(/6/2!/4/2)', 'epubcfi(/6/2!/4/2/1)')).toBe(-1);
        expect(compareEpubCfi('epubcfi(/6/2!/4/2/1)', 'epubcfi(/6/2!/4/2)')).toBe(1);
        expect(compareEpubCfi('epubcfi(/6/2!/4/2/1:2)', 'epubcfi(/6/2!/4/2/1:9)')).toBe(-1);
        expect(compareEpubCfi('epubcfi(/6/2!/4/2/1:9)', 'epubcfi(/6/2!/4/2/1:2)')).toBe(1);
        expect(compareEpubCfi('epubcfi(/6/2!/4/2/1:2[;s=b])', 'epubcfi(/6/2!/4/2/1:2)')).toBe(-1);
        expect(compareEpubCfi('epubcfi(/6/2!/4/2/1:2[;s=a])', 'epubcfi(/6/2!/4/2/1:2)')).toBe(1);

        const point = 'epubcfi(/6/2!/4/2/1:0)';
        const range1 = 'epubcfi(/6/2!/4/2,/1:0,/1:4)';
        const range2 = 'epubcfi(/6/2!/4/2,/1:0,/1:8)';
        expect(compareEpubCfi(point, range1)).toBe(-1);
        expect(compareEpubCfi(range1, point)).toBe(1);
        expect(compareEpubCfi(range1, range2)).toBe(-1);
        expect(compareEpubCfi(range2, range1)).toBe(1);
        expect(compareEpubCfi(range1, range1)).toBe(0);
        expect(compareEpubCfi('bad', a)).toBeNull();
        expect(compareEpubCfi(a, 'bad')).toBeNull();
    });

    it('builds from DOM nodes and resolves with ID repair, offset clamping, and ancestor fallback', () => {
        const t1 = txt('Hello ');
        const t2 = txt('world');
        const span = el('em1', [txt('!')]);
        const t3 = txt(' tail');
        const p1 = el('p1', [t1, t2, span, t3]);
        const p2 = el('p2', [txt('Second')]);
        const body = el('body', [p1, p2]);
        const root = el('html', [el('head'), body]);

        // 相邻文本节点 t1 + t2 合并为奇数步 /1，偏移累加。
        const cfiT2 = buildEpubCfiFromDomNode(2, root, t2, 2, 'chap3');
        expect(cfiT2).toBe('epubcfi(/6/6[chap3]!/4[body]/2[p1]/1:8)');
        expect(resolveEpubCfiInDom(cfiT2!, root)).toEqual({node: t2, offset: 2, fallback: false});

        // 元素节点后的文本节点位于奇数步 /3，且覆盖省略 charOffset 与传已解析对象分支。
        const cfiT3 = buildEpubCfiFromDomNode(2, root, t3, 1);
        expect(cfiT3).toBe('epubcfi(/6/6!/4[body]/2[p1]/3:1)');
        expect(resolveEpubCfiInDom(cfiT3!, root)).toEqual({node: t3, offset: 1, fallback: false});
        expect(buildEpubCfiFromDomNode(2, root, t3)).toBe('epubcfi(/6/6!/4[body]/2[p1]/3)');
        const parsedT3 = parseEpubCfi(cfiT3!)!;
        expect(compareEpubCfi(parsedT3, parsedT3)).toBe(0);
        expect(resolveEpubCfiInDom(parsedT3, root)).toEqual({node: t3, offset: 1, fallback: false});
        expect(resolveEpubCfiInDom('epubcfi(/6/6!/4[body]/2[p1]/3)', root)).toEqual({node: t3, offset: 0, fallback: false});
        // 含非元素子节点（nodeType=8 注释）的 DOM 树与无 id 元素（同时覆盖 textChunksOf 跳过非文本非元素节点）。
        const anonText = txt('anon');
        const innerComment: MockNode = {nodeType: 8, parentNode: null, childNodes: []};
        const anonEl = el(undefined, [innerComment, anonText]);
        const commentNode: MockNode = {nodeType: 8, parentNode: null, childNodes: []};
        const mixedRoot = el('mr', [commentNode, anonEl]);
        expect(buildEpubCfiFromDomNode(0, mixedRoot, anonEl)).toBe('epubcfi(/6/2!/2)');
        expect(resolveEpubCfiInDom('epubcfi(/6/2!/2/1:2)', mixedRoot)).toEqual({node: anonText, offset: 2, fallback: false});
        // 多文本节点与空 nodeValue 混合。
        const nullText: MockNode = {nodeType: 3, parentNode: null, childNodes: [], nodeValue: null};
        const afterNull = txt('ok');
        const holder = el('h', [nullText, afterNull]);
        const holderRoot = el('hr', [holder]);
        expect(buildEpubCfiFromDomNode(0, holderRoot, afterNull, 1)).toBe('epubcfi(/6/2!/2[h]/1:1)');
        expect(resolveEpubCfiInDom('epubcfi(/6/2!/2[h]/1:1)', holderRoot)).toEqual({node: afterNull, offset: 1, fallback: false});

        // 根节点自身回退 /4。
        expect(buildEpubCfiFromDomNode(0, root, root)).toBe('epubcfi(/6/2!/4)');

        // 非法 spineIndex 或脱离根树的节点返回 null。
        expect(buildEpubCfiFromDomNode(-1, root, t1)).toBeNull();
        expect(buildEpubCfiFromDomNode(0, root, txt('orphan'))).toBeNull();
        expect(buildEpubCfiFromDomNode(0, root, el('detached'))).toBeNull();
        const ghostParent = el('ghost', []);
        const ghostText = txt('not-in-children');
        ghostText.parentNode = ghostParent;
        expect(buildEpubCfiFromDomNode(0, root, ghostText)).toBeNull();
        const ghostEl = el('not-in-parent');
        ghostEl.parentNode = ghostParent;
        expect(buildEpubCfiFromDomNode(0, ghostParent, ghostEl)).toBeNull();

        // ID 断言漂移修复：步进序号错了但 ID 命中。
        const repaired = resolveEpubCfiInDom('epubcfi(/6/6!/4[body]/8[p2]/1:3)', root);
        expect(repaired).toEqual({node: p2.childNodes[0], offset: 3, fallback: true});

        // ID 不存在但同位置元素存在 -> 位置兜底并标记 fallback。
        const idMiss = resolveEpubCfiInDom('epubcfi(/6/6!/4[body]/2[missing-id])', root);
        expect(idMiss).toEqual({node: p1, offset: 0, fallback: true});

        // 元素越界 -> 祖先回退。
        const ancestorFallback = resolveEpubCfiInDom('epubcfi(/6/6!/4[body]/98)', root);
        expect(ancestorFallback).toEqual({node: body, offset: 0, fallback: true});

        // 文本步不存在 -> 停留在父元素并标记 fallback。
        const missingTextStep = resolveEpubCfiInDom('epubcfi(/6/6!/4[body]/4[p2]/9:2)', root);
        expect(missingTextStep).toEqual({node: p2, offset: 0, fallback: true});

        // 字符偏移超出文本长度 -> 钳制到末字符并标记 fallback。
        const clamped = resolveEpubCfiInDom('epubcfi(/6/6!/4[body]/2[p1]/1:999)', root);
        expect(clamped).toEqual({node: t2, offset: 5, fallback: true});

        // 无效 CFI 返回 null；空 nodeValue 节点安全处理。
        expect(resolveEpubCfiInDom('invalid', root)).toBeNull();
        const emptyValText: MockNode = {nodeType: 3, parentNode: null, childNodes: [], nodeValue: null};
        const emptyHolder = el('empty', [emptyValText]);
        emptyValText.parentNode = emptyHolder;
        const emptyRoot = el('r', [emptyHolder]);
        expect(buildEpubCfiFromDomNode(0, emptyRoot, emptyValText, 0)).toBe('epubcfi(/6/2!/2[empty]/1:0)');
        expect(resolveEpubCfiInDom('epubcfi(/6/2!/2[empty]/1:5)', emptyRoot)).toEqual({node: emptyValText, offset: 0, fallback: true});
    });
});

describe('materialLocator EPUB CFI integration', () => {
    const fingerprint = 'a'.repeat(32);

    it('attaches EPUB CFI to locators, enforces cfi/total budget limits, and resolves by exact CFI', () => {
        expect(DOCUMENT_MATERIAL_REFERENCE_LIMITS.cfi).toBe(1024);
        expect(DOCUMENT_MATERIAL_REFERENCE_LIMITS.total).toBe(36000);

        const epub: ParsedDocument = {
            fileName: 'book.epub',
            format: 'epub',
            label: 'ePub',
            segments: [
                {id: 0, source: 'Repeated line'},
                {id: 1, source: 'Repeated line'},
                {id: 2, source: 'Chapter two line'},
            ],
            parts: [],
            binary: {
                kind: 'epub',
                bytes: new Uint8Array([1, 2, 3]),
                chapters: [
                    {path: 'OEBPS/ch1.xhtml', source: '<p>Repeated line</p>', segmentOffset: 0, segmentCount: 2, title: 'Ch1'},
                    {path: 'OEBPS/ch2.xhtml', source: '<p>Chapter two line</p>', segmentOffset: 2, segmentCount: 1, title: 'Ch2'},
                ],
            },
        };

        const locators = documentSourceLocators(epub);
        expect(locators[0]?.cfi).toBe('epubcfi(/6/2!/4/2)');
        expect(locators[1]?.cfi).toBe('epubcfi(/6/2!/4/4)');
        expect(locators[2]?.cfi).toBe('epubcfi(/6/4!/4/2)');

        const ref = createDocumentMaterialReference(fingerprint, epub, 0)!;
        expect(ref.locator.cfi).toBe('epubcfi(/6/2!/4/2)');
        expect(normalizeDocumentMaterialReference(ref, fingerprint)).toEqual(ref);
        expect(resolveDocumentMaterialReference(ref, fingerprint, epub)).toBe(0);

        // 非法或超长 CFI 与超总预算均被严格拒绝。
        expect(normalizeDocumentMaterialReference({
            ...ref,
            locator: {...ref.locator, cfi: 'not-a-valid-cfi'},
        }, fingerprint)).toBeUndefined();
        expect(normalizeDocumentMaterialReference({
            ...ref,
            locator: {...ref.locator, cfi: `epubcfi(/6/2!/${'2/'.repeat(600)}2)`},
        }, fingerprint)).toBeUndefined();
        expect(normalizeDocumentMaterialReference({
            version: 1,
            materialId: fingerprint,
            locator: {
                version: 1,
                source: 's'.repeat(12000),
                before: 'b'.repeat(12000),
                after: 'a'.repeat(11990),
                cfi: 'epubcfi(/6/2!/4/2)',
            },
        }, fingerprint)).toBeUndefined();

        // 同步验证 PPTX 二进制快照定位（含异常 part / paragraphIndex 容错）。
        const pptxDoc: ParsedDocument = {
            fileName: 'deck.pptx',
            format: 'pptx',
            label: 'PPTX',
            segments: [{id: 0, source: 'Slide 1 title'}],
            parts: [],
            binary: {
                kind: 'pptx',
                bytes: new Uint8Array([1]),
                parts: [
                    null as unknown as PptxDocumentPart,
                    {
                        path: 'ppt/slides/slide1.xml',
                        source: '<p:sld/>',
                        kind: 'slide',
                        slideNumber: 1,
                        paragraphSegments: [
                            {segmentIndex: 0, paragraphIndex: -1},
                            {segmentIndex: 0, paragraphIndex: 0},
                        ],
                    },
                ],
            },
        };
        expect(documentSourceLocators(pptxDoc)[0]).toMatchObject({
            scope: 'pptx:ppt/slides/slide1.xml',
            position: 'paragraph:0',
        });

        // 同步验证 XLSX 畸形表/空 cellRef 容错、重复 origin 匹配与 CFI 失配降级恢复分支。
        const xlsxDoc: ParsedDocument = {
            fileName: 'sheet.xlsx',
            format: 'xlsx',
            label: 'XLSX',
            segments: [{id: 0, source: 'Cell A1'}],
            parts: [],
            binary: {
                kind: 'xlsx',
                bytes: new Uint8Array([1]),
                sheets: [
                    null as unknown as XlsxDocumentSheet,
                    {
                        name: 'Sheet1',
                        path: 'xl/worksheets/sheet1.xml',
                        source: '<worksheet/>',
                        cellSegments: [
                            {segmentIndex: 0, cellRef: '', kind: 'shared'},
                            {segmentIndex: 0, cellRef: 'A1', kind: 'shared'},
                        ],
                    },
                ],
            },
        };
        const xlsxLocators = documentSourceLocators(xlsxDoc);
        expect(xlsxLocators[0]).toMatchObject({scope: 'xlsx:xl/worksheets/sheet1.xml', position: 'cell:A1'});
        expect(matchDocumentSourceLocators(xlsxLocators, [xlsxLocators[0], xlsxLocators[0], xlsxLocators[0]], [0, 0, undefined])).toEqual([undefined, undefined, undefined]);
        expect(resolveDocumentMaterialReference({
            ...ref,
            locator: {...ref.locator, cfi: 'epubcfi(/6/2!/4/98)'},
        }, fingerprint, epub)).toBe(0);
    });
});
