import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

import {
    createDocumentDownloadName,
    formatJsonPath,
    getDocumentFormat,
    parseDocument,
    renderDocument,
    type ParsedDocument,
} from '@/src/features/document-translation/core/document';
import {createDocumentPreviewHtml} from '@/src/features/document-translation/core/preview';
import {decodeTextareaHtml} from '@/src/shared/text/htmlEntities';

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('document translation edge contracts', () => {
    it('restores adjacent nested Markdown link and emphasis markers without losing protected code', () => {
        const document = parseDocument('nested.md', '*emphasis* [link](https://example.test/path) `code`', {markdownSentences: true});
        expect(document.segments[0].source).toBe('<g1>emphasis</g1> <g2>link</g2> <g3/>');
        expect(renderDocument(document, ['<g2><g1>链接强调</g1></g2>和<g3/>'], 'translated'))
            .toBe('[*链接强调*](https://example.test/path)和`code`');
    });

    it.each(['</g1>译文<g2/><g3/>', '</g99><g1>译文</g1><g2/><g3/>'])
    ('keeps code and URL when a Markdown translation starts with a misplaced closing marker: %s', translation => {
        const document = parseDocument('broken.md', '*emphasis* `code` https://example.test/path', {markdownSentences: true});
        expect(renderDocument(document, [translation], 'translated')).toBe('译文 `code` https://example.test/path');
    });

    it.each(['', '   ', '\n\t'])('empty reviewed subtitle falls back to source for partial export (%j)', blank => {
        const source = '1\r\n00:00:01,000 --> 00:00:02,000\r\nHello\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nPending\r\n';
        const document = parseDocument('episode.srt', source);
        const output = renderDocument(document, ['你好', blank], 'translated');
        expect(output).toBe(source.replace('Hello', '你好'));
        expect(parseDocument('episode.srt', output).segments.map(segment => segment.source)).toEqual(['你好', 'Pending']);
        const json = parseDocument('sample.json', '{"title":"Hello"}');
        expect(JSON.parse(renderDocument(json, [blank], 'translated'))).toEqual({title: 'Hello'});
    });

    it('覆盖无扩展名、CR 换行、非常规 JSON 路径和无扩展名下载名', () => {
        expect(getDocumentFormat('README')).toBeNull();
        expect(parseDocument('notes.txt', 'One\r\nTwo\nThree\rFour').segments.map(({source}) => source))
            .toEqual(['One', 'Two', 'Three', 'Four']);
        expect(formatJsonPath(['normal', 'with-dash', 2])).toBe('$.normal["with-dash"][2]');
        expect(createDocumentDownloadName('README', 'translated')).toBe('README.translated');
        expect(createDocumentDownloadName('', 'bilingual')).toBe('.bilingual');
        expect(() => parseDocument('unknown.yaml', 'value')).toThrow('暂不支持该文件格式');
    });

    it('浏览器环境保留完整实体解码，且不再创建 textarea', () => {
        const createElement = vi.fn(() => {throw new Error('entity decoder must not create DOM');});
        vi.stubGlobal('document', {createElement});
        expect(parseDocument('page.html', '<p>A&amp;B &NotEqualTilde;</p>').segments[0].source).toBe('A&B ≂̸');
        expect(createElement).not.toHaveBeenCalled();
    });

    it.each([
        ['&amp;lt;', '&lt;'],
        ['&notit;', '¬it;'],
        ['&NotEqualTilde;', '≂̸'],
        ['&#128;', '€'],
        ['&#0;', '�'],
        ['&#xD800;', '�'],
        ['A&#13;&#10;B', 'A\nB'],
        ['A\r\nB\rC', 'A\nB\nC'],
        ['A\0B', 'AB'],
        ['&am\0p;', '&amp;'],
        ['&#1\0' + '3;', '\x013;'],
        ['before</textarea><b>after', 'before</textarea><b>after'],
    ])('不构造 DOM 时模拟 textarea 的一次解码与规范化：%j', (input, expected) => {
        expect(decodeTextareaHtml(input)).toBe(expected);
    });

    it('使用固定文本探测浏览器对原始小于号后 NUL 的处理，不改变引用解码边界', () => {
        function documentFor(result: string) {
            let captured = '';
            const doc = {
                createElement: vi.fn(() => ({
                    set innerHTML(value: string) {captured = value;},
                    get value() {return result;},
                })),
            };
            return {doc: doc as unknown as Document, getCaptured: () => captured};
        }
        const firefox = documentFor('<');
        const chromium = documentFor('<�');
        const input = '&lt;\0A<\0B&#1\0' + '3;';
        expect(decodeTextareaHtml(input, firefox.doc)).toBe('<A<B\x013;');
        expect(decodeTextareaHtml(input, chromium.doc)).toBe('<A<�B\x013;');
        expect(firefox.getCaptured()).toBe('<\0');
        expect(chromium.getCaptured()).toBe('<\0');
        expect(chromium.doc.createElement).toHaveBeenCalledTimes(1);
    });

    it('未传入文档时使用当前浏览器文档探测特殊输入', () => {
        const createElement = vi.fn(() => ({innerHTML: '', value: '<�'}));
        vi.stubGlobal('document', {createElement});
        expect(decodeTextareaHtml('</a\0 &amp;')).toBe('</a� &');
        expect(createElement).toHaveBeenCalledWith('textarea');
    });

    it('没有 DOM 或文档不提供元素创建能力时仍能安全解码特殊输入', () => {
        vi.stubGlobal('document', undefined);
        expect(decodeTextareaHtml('</a\0 &amp;')).toBe('</a &');
        vi.stubGlobal('document', {});
        expect(decodeTextareaHtml('</a\0 &amp;')).toBe('</a &');
    });

    it.each([
        ['<\0', '<�', '<'],
        ['</\0', '</�', '</'],
        ['</TEXTAREA\0>', '</TEXTAREA�>', '</TEXTAREA>'],
        ['</foo\0\0', '</foo�', '</foo'],
        ['</123\0', '</123', '</123'],
        ['</foo-\0', '</foo-', '</foo-'],
        ['&lt;\0', '<', '<'],
    ])('保留浏览器 RCDATA 结束标签与空字符语义：%j', (input, chromiumExpected, firefoxExpected) => {
        const mock = (value: string) => ({createElement: () => ({innerHTML: '', value})}) as unknown as Document;
        expect(decodeTextareaHtml(input, mock('<�'))).toBe(chromiumExpected);
        expect(decodeTextareaHtml(input, mock('<'))).toBe(firefoxExpected);
    });

    it('容忍未知或无效实体、HTML 注释、伪标签和未闭合保护标签', () => {
        expect(parseDocument('page.html', '<p>&bogus; &#0; &#x41;</p>').segments[0].source)
            .toBe('&bogus; � A');
        expect(parseDocument('page.html', '<!-- note --><p>Hello</p>').segments.map(({source}) => source))
            .toEqual(['Hello']);
        expect(parseDocument('page.html', '<!-- unfinished').segments).toEqual([]);
        expect(parseDocument('page.html', '2 < 3 <p>Hello</p>').segments.map(({source}) => source))
            .toEqual(['2 < 3', 'Hello']);
        expect(parseDocument('page.html', '<script>const value = 1').segments).toEqual([]);
        expect(parseDocument('page.html', '<p title="unfinished"').segments[0].source)
            .toBe('<p title="unfinished"');
    });

    it('把空字幕、损坏 ASS 行和无时间 LRC 行保留为字面量', () => {
        const emptyCue = parseDocument('empty.srt', '00:00:01,000 --> 00:00:02,000\n\n');
        expect(emptyCue.segments).toEqual([]);
        expect(renderDocument(emptyCue, [], 'translated')).toContain('00:00:01,000 --> 00:00:02,000');
        const trailingNumber = parseDocument('trailing.srt', '00:00:01,000 --> 00:00:02,000\nFirst\n2');
        expect(trailingNumber.segments[0].source).toBe('First\n2');

        const malformedAss = parseDocument('broken.ass', 'Dialogue: 0,too,few,fields\nComment: keep');
        expect(malformedAss.segments).toEqual([]);
        expect(renderDocument(malformedAss, [], 'translated')).toContain('Dialogue: 0,too,few,fields');

        const lrc = parseDocument('lyrics.lrc', 'plain line\n[00:01.00]\n');
        expect(lrc.segments).toEqual([]);
        expect(renderDocument(lrc, [], 'translated')).toBe('plain line\n[00:01.00]\n');
    });

    it('保留字幕标签、空译文以及非分组 Markdown 的双语结构', () => {
        const subtitle = parseDocument('episode.srt', '00:00:01,000 --> 00:00:02,000\n<i>Hello</i>\n');
        expect(renderDocument(subtitle, ['你好'], 'bilingual')).toContain('<i>你好</i>');
        expect(renderDocument(subtitle, [''], 'translated')).toContain('<i>Hello</i>');

        const markdown: ParsedDocument = {
            fileName: 'manual.md',
            format: 'markdown',
            label: 'Markdown 文件',
            segments: [{id: 0, source: 'Source'}],
            parts: [{
                kind: 'segment',
                segmentIndex: 0,
                source: 'Source',
                prefix: '',
                suffix: '',
            }],
        };
        expect(renderDocument(markdown, ['译文'], 'bilingual')).toBe('Source\n> 译文');
    });

    it('JSON 渲染跳过失效路径并支持根路径替换', () => {
        const invalidPath: ParsedDocument = {
            fileName: 'data.json',
            format: 'json',
            label: 'JSON 文件',
            parts: [],
            segments: [{id: 0, source: 'source'}],
            jsonValue: {item: 42},
            jsonEntries: [{path: ['item', 'missing'], segmentIndex: 0, prefix: '', suffix: ''}],
        };
        expect(JSON.parse(renderDocument(invalidPath, ['译文'], 'translated'))).toEqual({item: 42});

        const rootPath: ParsedDocument = {
            ...invalidPath,
            jsonValue: ' source ',
            jsonEntries: [{path: [], segmentIndex: 0, prefix: ' ', suffix: ' '}],
        };
        expect(JSON.parse(renderDocument(rootPath, ['译文'], 'bilingual'))).toBe(' source\n译文 ');

        const parsedJson = parseDocument('data.json', '{"blank":"   ","text":" source "}');
        expect(parsedJson.segments.map(({source}) => source)).toEqual(['source']);
        expect(JSON.parse(renderDocument(parsedJson, [], 'translated'))).toEqual({blank: '   ', text: ' source '});
    });

    it('富预览覆盖完整 HTML 壳、Markdown 结构和不支持格式', () => {
        const withHead = parseDocument('page.html', '<html><head><title>Safe</title></head><body><p>Hello</p></body></html>');
        expect(createDocumentPreviewHtml(withHead, ['你好'], 'source')).toContain('<head><meta charset="utf-8">');

        const withoutHead = parseDocument('page.html', '<html><body><p>Hello</p></body></html>');
        expect(createDocumentPreviewHtml(withoutHead, ['你好'], 'translated')).toContain('<html><head>');

        const markdown = parseDocument('guide.md', [
            '```ts',
            'const value = 1;',
            '```',
            '',
            '---',
            '',
            '- Item',
            '',
            '> Quote',
        ].join('\n'));
        const preview = createDocumentPreviewHtml(markdown, ['', '项目', '引用'], 'bilingual');
        expect(preview).toContain('<pre data-reader-unit>');
        expect(preview).toContain('horizontal-rule');
        expect(preview).toContain('reader-unit list-item');
        expect(preview).toContain('reader-unit quote');
        expect(renderDocument(markdown, [], 'bilingual')).toBe(renderDocument(markdown, [], 'translated'));
        expect(createDocumentPreviewHtml(markdown, [], 'source')).toContain('Item');

        const text = parseDocument('notes.txt', 'First\n\nSecond');
        expect(createDocumentPreviewHtml(text, ['第一'], 'translated')).toContain('Second');
        const emptyFirstTranslation = createDocumentPreviewHtml(text, ['', '第二'], 'translated');
        expect(emptyFirstTranslation).toContain('<p class="reader-source">First</p>');
        expect(emptyFirstTranslation).not.toContain('<p class="reader-translation fluentread-translation"></p>');
        expect(emptyFirstTranslation).toContain('<p class="reader-translation fluentread-translation">第二</p>');

        expect(() => createDocumentPreviewHtml(parseDocument('episode.srt', 'WEBVTT\n'), [], 'source'))
            .toThrow('不支持为 srt 生成富文档预览');

        // RSEC-2 & RSEC-7: 网页阅读器模式允许远程图片且附带 no-referrer，同时剥离所有实体编码的 meta http-equiv
        const articleHtml = parseDocument(
            'article.html',
            '<html><head><meta http-equiv="&#x72;efresh" content="0;url=https://evil.example"><meta http-equiv="set-cookie" content="a=1"></head><body><p>Hello</p><img src="https://cdn.example.com/a.png"></body></html>',
        );
        const defaultPreview = createDocumentPreviewHtml(articleHtml, ['你好'], 'source');
        expect(defaultPreview).toContain("img-src data: blob:");
        expect(defaultPreview).not.toContain('no-referrer');
        expect(defaultPreview).not.toMatch(/refresh|set-cookie/iu);
        expect(defaultPreview.match(/http-equiv/giu)).toHaveLength(1);
        const readerPreview = createDocumentPreviewHtml(articleHtml, ['你好'], 'source', {allowRemoteImages: true});
        expect(readerPreview).toContain("img-src https: http: data: blob:");
        expect(readerPreview).toContain('<meta name="referrer" content="no-referrer">');
        expect(readerPreview).not.toMatch(/refresh|set-cookie/iu);
        expect(readerPreview.match(/http-equiv/giu)).toHaveLength(1);
    });

    it.each(['txt', 'md'].flatMap(extension => [
        {kind: 'missing', translation: undefined},
        {kind: 'sparse', translation: undefined},
        {kind: 'empty', translation: ''},
        {kind: 'whitespace-only', translation: ' \n\t\u3000'},
        {kind: 'identical', translation: 'Café  world'},
        {kind: 'Unicode-equivalent', translation: 'Cafe\u0301  world'},
        {kind: 'whitespace-equivalent', translation: '  Café \nworld\u3000'},
        {kind: 'Unicode-and-whitespace-equivalent', translation: '  Cafe\u0301 \nworld\u3000'},
    ].map(value => ({extension, ...value}))))('translated $extension preview retains source for $kind translation', ({extension, kind, translation}) => {
        const source = extension === 'md' ? '# Café  world' : 'Café  world';
        const document = parseDocument(`source.${extension}`, source);
        const before = JSON.stringify(document);
        const translations: string[] = kind === 'sparse' ? new Array(1) : translation === undefined ? [] : [translation];
        const html = createDocumentPreviewHtml(document, translations, 'translated');
        const dom = parseHTML(html).document;
        expect(dom.body.textContent).toBe('Café  world');
        expect(dom.querySelectorAll('.reader-source')).toHaveLength(1);
        expect(dom.querySelectorAll('.fluentread-translation, [data-fluent-read-document-translation]')).toHaveLength(0);
        expect(JSON.stringify(document)).toBe(before);
    });

    it.each(['txt', 'md'])('translated %s preview renders a distinct translation once', extension => {
        const document = parseDocument(`source.${extension}`, extension === 'md' ? '# Café  world' : 'Café  world');
        const dom = parseHTML(createDocumentPreviewHtml(document, ['咖啡世界'], 'translated')).document;
        expect(dom.body.textContent).toBe('咖啡世界');
        expect(dom.querySelectorAll('.reader-source')).toHaveLength(0);
        expect(dom.querySelectorAll('.fluentread-translation')).toHaveLength(1);
    });
});
