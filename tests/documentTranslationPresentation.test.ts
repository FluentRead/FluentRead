import {describe, expect, it} from 'vitest';
import {translate, translateLegacyText, type UiLanguage} from '@/src/core/i18n';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';

import {parseDocument, type BinaryDocumentData, type DocumentFormat, type ParsedDocument} from '@/src/features/document-translation/core/document';
import {
    computeHistoryProgress,
    extractDocumentSourceHost,
    filterDocumentHistory,
    formatDocumentFileSize,
    formatDocumentTranslatedTime,
    formatDocumentReaderText,
    getDocumentFormatTone,
    readTranslatedServiceFromFingerprint,
    hasDocumentPlaceholder,
    DOCUMENT_QUICK_SAMPLES,
    getDocumentExportPreview,
    getDocumentEmptyReaderHint,
    getDocxPartLabel,
    getDocumentGeneratedPositionLabels,
    isRichDocumentFormat,
    isSubtitleDocumentFormat,
    parseSubtitleRichText,
} from '@/src/features/document-translation/ui/presentation';
import {documentLandingChineseMessages, documentLandingMessages} from '@/src/core/i18n/messages/documentLanding';

function parsed(format: DocumentFormat, binary?: BinaryDocumentData): ParsedDocument {
    return {
        fileName: `sample.${format}`,
        format,
        label: format,
        parts: [],
        segments: [],
        binary,
    };
}

describe('document translation presentation', () => {
    it('localizes generated PDF and DOCX positions in seven languages without guessing user headings', () => {
        registerAllUiLanguageBundles();
        const pdf = parsed('pdf', {kind: 'pdf', bytes: new Uint8Array(), pages: [{pageNumber: 7, width: 100, height: 100, segmentIndexes: [0, 9], blocks: []}]});
        pdf.segments = [{id: 0, source: 'Original', contextLabel: '第 7 页'}];
        const docx = parsed('docx', {kind: 'docx', bytes: new Uint8Array(), parts: [{path: 'word/header1.xml', source: '', paragraphSegments: [{paragraphIndex: 0, segmentIndex: 0}, {paragraphIndex: 1, segmentIndex: 9}]}]});
        docx.segments = [{id: 0, source: 'Header', pathLabel: '页眉'}];
        const epub = parsed('epub', {kind: 'epub', bytes: new Uint8Array(), chapters: []});
        epub.segments = [{id: 0, source: 'Original', contextLabel: '第 7 页'}];
        for (const language of ['zh-CN', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'] as UiLanguage[]) {
            const labels = (document: ParsedDocument) => getDocumentGeneratedPositionLabels(document, page => translate('document.pageNumber', language, {page}), value => translateLegacyText(value, language));
            expect([...labels(pdf)]).toEqual([[0, translate('document.pageNumber', language, {page: 7})]]);
            expect([...labels(docx)]).toEqual([[0, translateLegacyText('页眉', language)]]);
            expect([...labels(epub)]).toEqual([]);
            expect([...labels(parsed('json'))]).toEqual([]);
        }
        expect(epub.segments[0].contextLabel).toBe('第 7 页');
        expect(pdf.segments[0].contextLabel).toBe('第 7 页');
    });
    it('does not read the rest of a large text document to produce its download excerpt', () => {
        const document = parseDocument('long.txt', 'A'.repeat(1700));
        expect(getDocumentExportPreview(document, [], 'translated')).toBe(`${'A'.repeat(1600)}\n…`);
        document.parts = [
            {kind: 'literal', value: 'A'.repeat(1700)},
            {get kind() {throw new Error('preview read beyond limit');}} as any,
        ];
        expect(getDocumentExportPreview(document, [], 'translated')).toBe(`${'A'.repeat(1600)}\n…`);
    });

    it('does not clone a large JSON tree for a download excerpt', () => {
        const document = parseDocument('large.json', JSON.stringify(Array.from({length: 1000}, (_, index) => `Value ${index}`)));
        Object.defineProperty(document, 'jsonValue', {get: () => {throw new Error('preview cloned the tree');}});
        expect(getDocumentExportPreview(document, ['翻译结果'], 'translated')).toBe('翻译结果\n\nValue 1\n\nValue 2');
    });

    it('local samples use the normal parser and preserve structure when exported', () => {
        for (const sample of DOCUMENT_QUICK_SAMPLES) {
            const document = parseDocument(sample.name, sample.content);
            expect(document.segments.length).toBeGreaterThan(0);
            const translations = document.segments.map(segment => `译文 ${segment.id + 1}`);
            const preview = getDocumentExportPreview(document, translations, 'translated');
            expect(preview).toContain('译文 1');
            expect(preview).not.toContain(document.segments[0].source);
            expect(parseDocument(sample.name, preview).segments).toHaveLength(document.segments.length);
        }
    });

    it('binary export excerpts follow the selected mode', () => {
        const pdf = parsed('pdf', {kind: 'pdf', bytes: new Uint8Array(), pages: []});
        pdf.segments = [{id: 0, source: 'Original'}, {id: 1, source: 'Pending'}];
        expect(getDocumentExportPreview(pdf, ['译文', ' '], 'translated')).toBe('译文\n\nPending');
        expect(getDocumentExportPreview(pdf, ['译文'], 'bilingual')).toBe('Original\n译文\n\nPending');
        const word = parsed('docx', {kind: 'docx', bytes: new Uint8Array(), parts: []});
        word.segments = [{id: 0, source: 'Read the <g1>guide</g1>.', docxInline: true}];
        expect(getDocumentExportPreview(word, ['阅读<g1>指南</g1>。'], 'bilingual')).toBe('Read the guide.\n阅读指南。');
    });

    it('区分格式族和空态提示', () => {
        expect(isSubtitleDocumentFormat('vtt')).toBe(true);
        expect(isSubtitleDocumentFormat('txt')).toBe(false);
        expect(isSubtitleDocumentFormat()).toBe(false);
        expect(isRichDocumentFormat('epub')).toBe(true);
        expect(isRichDocumentFormat('pdf')).toBe(false);
        expect(isRichDocumentFormat()).toBe(false);

        expect(getDocumentEmptyReaderHint(parsed('pdf', {kind: 'pdf', bytes: new Uint8Array(), pages: []}))).toBe('document.pdfReading.startHint');
        expect(getDocumentEmptyReaderHint(parsed('ass'))).toContain('时间轴');
        expect(getDocumentEmptyReaderHint(parsed('json'))).toContain('JSON 路径');
        expect(getDocumentEmptyReaderHint(null)).toContain('阅读结构');

    });

    it('把 DOCX 部件路径映射为中文阅读标签', () => {
        expect(getDocxPartLabel('word/document.xml')).toBe('正文');
        expect(getDocxPartLabel('word/header1.xml')).toBe('页眉');
        expect(getDocxPartLabel('word/footer1.xml')).toBe('页脚');
        expect(getDocxPartLabel('word/footnotes.xml')).toBe('脚注');
        expect(getDocxPartLabel('word/endnotes.xml')).toBe('尾注');
        expect(getDocxPartLabel('word/comments.xml')).toBe('文档内容');
    });

    it('把预览片段清理为可读文本并识别 Markdown 标题', () => {
        expect(formatDocumentReaderText('html', ' <b>Hello</b> ')).toBe('Hello');
        expect(formatDocumentReaderText('markdown', ' # **Read** [guide](https://example.com) `now` ![cover](x) '))
            .toBe('Read guide now cover');
        expect(formatDocumentReaderText('ass', ' {\\i1}<i>Hello</i> ')).toBe('Hello');
        expect(formatDocumentReaderText(undefined, '  Plain text  ')).toBe('Plain text');
        expect(formatDocumentReaderText('ass', '{\\i1}Today{\\i0} we build a small\\Nweather\\hstation\\nnow')).toBe('Today we build a small\nweather station\nnow');
        expect(formatDocumentReaderText('srt', 'C:\\New folder\\notes')).toBe('C:\\New folder\\notes');
        expect(formatDocumentReaderText('vtt', '今天我们搭一个 &lt;i&gt; 小 &lt;/i&gt; 气象站，温度 &lt; 5 度')).toBe('今天我们搭一个  小  气象站，温度 &lt; 5 度');
        expect(formatDocumentReaderText('epub', ' Read <a href="#n">the note</a> ')).toBe('Read the note');
        expect(formatDocumentReaderText('markdown', '阅读<g1>指南</g1>并运行<g2/>')).toBe('阅读指南并运行');
        expect(formatDocumentReaderText('docx', 'Read <g1>guide</g1>.', true)).toBe('Read guide.');
        expect([hasDocumentPlaceholder('阅读<g1>指南</g1>'), hasDocumentPlaceholder('运行<g2/>'), hasDocumentPlaceholder('a < g1 > b'), hasDocumentPlaceholder(''), hasDocumentPlaceholder(undefined)]).toEqual([true, true, false, false, false]);
    });

    it('安全解析字幕的说话人标签与粗斜下划线样式片段', () => {
        expect(parseSubtitleRichText('vtt', 'Plain line without speaker')).toEqual({
            runs: [{text: 'Plain line without speaker'}],
        });
        expect(parseSubtitleRichText('vtt', '  <v.loud Alice>Hello <b>bold</b> <i>italic</i> <u>under</u></v>  ')).toEqual({
            speaker: 'Alice',
            runs: [
                {text: 'Hello '},
                {text: 'bold', bold: true},
                {text: ' '},
                {text: 'italic', italic: true},
                {text: ' '},
                {text: 'under', underline: true},
            ],
        });
        expect(parseSubtitleRichText('vtt', '<v   ><i>Solo</i></v>')).toEqual({
            runs: [{text: 'Solo', italic: true}],
        });
        expect(parseSubtitleRichText('srt', '&lt;i&gt;Hi&lt;/i&gt; <script>alert(1)</script> &lt;font color="red"&gt;safe&lt;/font&gt;')).toEqual({
            runs: [
                {text: 'Hi', italic: true},
                {text: ' alert(1) safe'},
            ],
        });
        expect(parseSubtitleRichText('ass', '{\\b1\\i1}Act\\hOne\\N{\\u1}Sub{\\b0\\i0\\u0} end{\\r} done')).toEqual({
            runs: [
                {text: 'Act One\n', bold: true, italic: true},
                {text: 'Sub', bold: true, italic: true, underline: true},
                {text: ' end done'},
            ],
        });
        expect(parseSubtitleRichText('ass', '{\\i1\\r}Plain')).toEqual({
            runs: [{text: 'Plain'}],
        });
        // ASS 滤镜/边框/裁切标签不得误判为 \b / \i / \u
        expect(parseSubtitleRichText('ass', '{\\blur3\\bord2\\be1\\iclip(0,0,10,10)}Clean{\\b1}Bold')).toEqual({
            runs: [{text: 'Clean'}, {text: 'Bold', bold: true}],
        });
        expect(parseSubtitleRichText('srt', '  <b> </b>  ')).toEqual({runs: []});
        expect(parseSubtitleRichText('srt', '<b>A</b><b>B</b>')).toEqual({
            runs: [{text: 'AB', bold: true}],
        });
    });

    it('计算首页文件大小、来源域名、进度状态、历史筛选与格式色调', () => {
        expect(formatDocumentFileSize(0)).toBe('');
        expect(formatDocumentFileSize(-12)).toBe('');
        expect(formatDocumentFileSize(Number.NaN)).toBe('');
        expect(formatDocumentFileSize(400)).toBe('1 KB');
        expect(formatDocumentFileSize(512 * 1024)).toBe('512 KB');
        expect(formatDocumentFileSize(2.25 * 1024 * 1024)).toBe('2.3 MB');
        expect(formatDocumentFileSize(14.6 * 1024 * 1024)).toBe('15 MB');

        expect(extractDocumentSourceHost()).toBe('');
        expect(extractDocumentSourceHost('not a url')).toBe('');
        expect(extractDocumentSourceHost('https://www.arxiv.org/pdf/1706.03762')).toBe('arxiv.org');
        expect(extractDocumentSourceHost('https://docs.example.edu/paper.pdf')).toBe('docs.example.edu');

        expect(computeHistoryProgress({completed: 0, total: 0})).toEqual({percent: 0, tone: 'idle'});
        expect(computeHistoryProgress({completed: 0, total: 10})).toEqual({percent: 0, tone: 'idle'});
        expect(computeHistoryProgress({completed: 1, total: 200})).toEqual({percent: 4, tone: 'progress'});
        expect(computeHistoryProgress({completed: 199, total: 200})).toEqual({percent: 99, tone: 'progress'});
        expect(computeHistoryProgress({completed: 10, total: 10})).toEqual({percent: 100, tone: 'complete'});
        expect(computeHistoryProgress({completed: 0, total: 10, pendingOcrPages: 2})).toEqual({percent: 0, tone: 'ocr'});
        expect(computeHistoryProgress({completed: 10, total: 10, pendingOcrPages: 1})).toEqual({percent: 99, tone: 'ocr'});

        const items = [
            {name: 'attention.pdf', format: 'pdf', sourceUrl: 'https://arxiv.org/pdf/1706.03762'},
            {name: 'guide.md', format: 'markdown'},
            {name: 'notes.txt', format: 'txt', sourceUrl: 'invalid-url'},
        ];
        expect(filterDocumentHistory(items, '  ')).toEqual(items);
        expect(filterDocumentHistory(items, 'ARXIV').map(item => item.name)).toEqual(['attention.pdf']);
        expect(filterDocumentHistory(items, 'md').map(item => item.name)).toEqual(['guide.md']);
        expect(filterDocumentHistory(items, 'notes').map(item => item.name)).toEqual(['notes.txt']);
        expect(filterDocumentHistory(items, 'nonexistent')).toEqual([]);

        expect(getDocumentFormatTone('PDF')).toBe('coral');
        expect(getDocumentFormatTone('epub')).toBe('teal');
        expect(getDocumentFormatTone('docx')).toBe('slate');
        expect(getDocumentFormatTone('markdown')).toBe('sand');
        expect(getDocumentFormatTone('srt')).toBe('violet');
        expect(getDocumentFormatTone('unknown')).toBe('slate');

        const now = new Date(2026, 11, 4, 15, 30).getTime();
        expect(formatDocumentTranslatedTime(undefined, 'zh-CN', now)).toBe('');
        expect(formatDocumentTranslatedTime(0, 'zh-CN', now)).toBe('');
        expect(formatDocumentTranslatedTime(Number.NaN, 'zh-CN', now)).toBe('');
        expect(formatDocumentTranslatedTime(new Date(2026, 11, 4, 9, 5).getTime(), 'zh-CN', now)).toMatch(/09:05/);
        expect(formatDocumentTranslatedTime(new Date(2026, 9, 12, 14, 20).getTime(), 'en-US', now)).toMatch(/14:20/);
        expect(formatDocumentTranslatedTime(new Date(2025, 4, 3, 8, 0).getTime(), 'en-US', now)).toMatch(/2025/);

        expect(readTranslatedServiceFromFingerprint(undefined)).toBe('');
        expect(readTranslatedServiceFromFingerprint('not-json')).toBe('');
        expect(readTranslatedServiceFromFingerprint('null')).toBe('');
        expect(readTranslatedServiceFromFingerprint(JSON.stringify({service: 123}))).toBe('');
        expect(readTranslatedServiceFromFingerprint(JSON.stringify({service: 'microsoft'}))).toBe('microsoft');
    });

    it('文档首页八语文案键与占位符完全对齐且无中文回漏', () => {
        const expectedKeys = Object.keys(documentLandingChineseMessages).sort();
        expect(expectedKeys.length).toBeGreaterThan(15);
        for (const [locale, catalog] of Object.entries(documentLandingMessages)) {
            expect(Object.keys(catalog).sort(), locale).toEqual(expectedKeys);
            for (const key of expectedKeys) {
                expect(catalog[key].trim(), `${locale} ${key}`).not.toBe('');
                const placeholders = [...catalog[key].matchAll(/\{(\w+)\}/gu)].map(match => match[1]).sort();
                const basePlaceholders = [...documentLandingChineseMessages[key as keyof typeof documentLandingChineseMessages].matchAll(/\{(\w+)\}/gu)].map(match => match[1]).sort();
                expect(placeholders, `${locale} ${key}`).toEqual(basePlaceholders);
                if (locale !== 'zh-CN' && locale !== 'zh-TW' && locale !== 'ja-JP') {
                    expect(catalog[key], `${locale} ${key}`).not.toMatch(/[\u3400-\u9fff]/u);
                }
            }
        }
    });
});
