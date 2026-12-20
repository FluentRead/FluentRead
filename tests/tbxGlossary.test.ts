import {describe, expect, it} from 'vitest';
import {
    SafeXmlError,
    escapeXmlAttribute,
    escapeXmlText,
    parseSafeXml,
    serializeSafeXml,
    xmlAttr,
    xmlChildElements,
    xmlLocalName,
    xmlTextContent,
} from '@/src/core/xml/safeXml';
import {
    createGlossaryLibrary,
    exportGlossary,
    parseGlossaryImport,
    parseTbxGlossary,
    serializeGlossaryToTbx,
} from '@/src/core/glossary';

describe('safeXml anti-XXE parser and serializer', () => {
    it('parses XML declarations, comments, PIs, CDATA, quotes, entities, namespaces, and helpers', () => {
        const xml = [
            '\uFEFF<?xml version="1.0" encoding="UTF-8"?>',
            '<!-- leading comment -->',
            '<?custom-pi data?>',
            '<ns:root xml:lang="en" single=\'a&amp;b&lt;c&gt;&quot;&apos;&#65;&#x4E2D;&#x1F600;&#9;&#10;&#13;\'>',
            '  <!-- inner comment -->',
            '  <?inner-pi ok?>',
            '  <ns:item id="1" />',
            '  <ns:text>Hello &amp; <![CDATA[<world>]]><![CDATA[]]></ns:text>',
            '</ns:root>',
            '<!-- trailing comment -->',
        ].join('\n');

        const root = parseSafeXml(xml);
        expect(root.name).toBe('ns:root');
        expect(xmlLocalName(root.name)).toBe('root');
        expect(xmlLocalName('plain')).toBe('plain');
        expect(xmlAttr(root, 'xml:lang')).toBe('en');
        expect(xmlAttr(root, 'lang')).toBe('en');
        expect(xmlAttr(root, 'missing')).toBeUndefined();
        expect(xmlAttr(root, 'single')).toBe('a&b<c>"\'A中😀\t\n\r');

        const allChildren = xmlChildElements(root);
        expect(allChildren).toHaveLength(2);
        const textNode = xmlChildElements(root, 'text')[0];
        expect(xmlTextContent(textNode)).toBe('Hello & <world>');
        expect(xmlTextContent(root)).toContain('Hello & <world>');
    });

    it('rejects XXE DOCTYPE/ENTITY declarations and enforces byte, depth, and node limits', () => {
        const expectCode = (xml: string, code: SafeXmlError['code'], opts?: Parameters<typeof parseSafeXml>[1]) => {
            try {
                parseSafeXml(xml, opts);
                expect.unreachable(`Expected SafeXmlError(${code})`);
            } catch (error) {
                expect(error).toBeInstanceOf(SafeXmlError);
                expect((error as SafeXmlError).code).toBe(code);
            }
        };

        expectCode('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root>&xxe;</root>', 'xxe-disallowed');
        expectCode('<root><!entity x "1"></root>', 'xxe-disallowed');
        expectCode('<root>&customEntity;</root>', 'unknown-entity');
        expectCode('<root>&unclosed</root>', 'invalid-entity');
        expectCode('<root>&#notnum;</root>', 'invalid-entity');
        expectCode('<root>&#xZZ;</root>', 'invalid-entity');
        expectCode('<root>&#0;</root>', 'invalid-entity');
        expectCode('<root>&#xD800;</root>', 'invalid-entity');
        expectCode('<root>abcdef</root>', 'size-limit', {maxBytes: 8});
        expectCode('<r>中文测试</r>', 'size-limit', {maxBytes: 12});
        expect(parseSafeXml('<r>中文</r>', {maxBytes: 13}).name).toBe('r');
        expect(parseSafeXml('<r>a</r>', {maxBytes: 30}).name).toBe('r');
        expectCode('<a><b><c/></b></a>', 'depth-limit', {maxDepth: 2});
        expectCode('<a><b/><c/></a>', 'node-limit', {maxNodes: 2});
    });

    it('rejects malformed XML syntax, mismatched/unclosed tags, duplicate attrs, empty and multi-root documents', () => {
        const cases: Array<[string, SafeXmlError['code']]> = [
            ['', 'empty-document'],
            ['   <!-- only comment -->  ', 'empty-document'],
            ['<a/><b/>', 'multiple-roots'],
            ['stray text<a/>', 'syntax'],
            ['<!-- unclosed comment', 'syntax'],
            ['<?unclosed pi', 'syntax'],
            ['<!UNKNOWN foo><a/>', 'syntax'],
            ['<1bad/>', 'syntax'],
            ['<a x="1"y="2"/>', 'syntax'],
            ['<a x="1" x="2"/>', 'duplicate-attribute'],
            ['<a x "1"/>', 'syntax'],
            ['<a x=1/>', 'syntax'],
            ['<a x="unclosed/>', 'syntax'],
            ['<a x="a<b"/>', 'syntax'],
            ['<a', 'unclosed-tag'],
            ['<a>text without close', 'unclosed-tag'],
            ['<a><b/>', 'unclosed-tag'],
            ['<a></b>', 'tag-mismatch'],
            ['<a></a', 'syntax'],
            ['<a><![CDATA[unclosed</a>', 'syntax'],
        ];
        for (const [xml, expected] of cases) {
            try {
                parseSafeXml(xml);
                expect.unreachable(`Expected ${expected} for ${xml}`);
            } catch (error) {
                expect(error).toBeInstanceOf(SafeXmlError);
                expect((error as SafeXmlError).code).toBe(expected);
            }
        }
    });

    it('serializes elements cleanly with escaping, self-closing, text-only, mixed children, and indent modes', () => {
        expect(escapeXmlText('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d');
        expect(escapeXmlAttribute(`"a" & 'b'`)).toBe('&quot;a&quot; &amp; &apos;b&apos;');

        const tree = {
            kind: 'element' as const,
            name: 'root',
            attributes: {title: `A&"B"`},
            children: [
                {kind: 'text' as const, value: 'Lead'},
                {kind: 'element' as const, name: 'empty', attributes: {}, children: []},
                {kind: 'element' as const, name: 'label', attributes: {}, children: [{kind: 'text' as const, value: 'x < y'}]},
            ],
        };
        const pretty = serializeSafeXml(tree);
        expect(pretty).toContain('<?xml version="1.0" encoding="UTF-8"?>');
        expect(pretty).toContain('<empty/>');
        expect(pretty).toContain('<label>x &lt; y</label>');

        const compact = serializeSafeXml(tree, {declaration: false, indent: ''});
        expect(compact).toBe('<root title="A&amp;&quot;B&quot;">Lead<empty/><label>x &lt; y</label></root>');
    });
});

describe('TBX v2/v3 glossary parsing, serialization, and transfer integration', () => {
    it('round-trips GlossaryLibrary via TBX v3 and TBX v2 including special chars, case sensitivity, and keep-original', () => {
        const lib = createGlossaryLibrary([]);
        lib.name = 'AI & NLP <Core>';
        lib.sourceLanguage = 'en';
        lib.targetLanguage = 'zh-Hans';
        lib.entries = [
            {id: 'e1', source: 'Transformer & Attention', target: '变换器与注意力', caseSensitive: true},
            {id: 'e2', source: 'PyTorch', target: '', caseSensitive: false},
        ];

        const tbxV3 = serializeGlossaryToTbx(lib);
        expect(tbxV3).toContain('<tbx style="dca"');
        const parsedV3 = parseTbxGlossary(tbxV3);
        expect(parsedV3.version).toBe('v3');
        expect(parsedV3.errors).toEqual([]);
        expect(parsedV3.libraries).toHaveLength(1);
        expect(parsedV3.libraries[0].name).toBe('AI & NLP <Core>');
        expect(parsedV3.libraries[0].sourceLanguage).toBe('en');
        expect(parsedV3.libraries[0].targetLanguage).toBe('zh-hans');
        expect(parsedV3.libraries[0].entries).toEqual([
            {source: 'Transformer & Attention', target: '变换器与注意力', caseSensitive: true},
            {source: 'PyTorch', target: '', caseSensitive: false},
        ]);

        const tbxV2 = serializeGlossaryToTbx(lib, {version: 'v2'});
        expect(tbxV2).toContain('<martif type="TBX"');
        const parsedV2 = parseTbxGlossary(tbxV2);
        expect(parsedV2.version).toBe('v2');
        expect(parsedV2.errors).toEqual([]);
        expect(parsedV2.libraries[0].entries).toEqual(parsedV3.libraries[0].entries);

        // Keep-original with empty source/target languages uses 'und' and administrativeStatus=keepOriginal
        const keepLib = createGlossaryLibrary([]);
        keepLib.name = 'Brands';
        keepLib.sourceLanguage = '';
        keepLib.targetLanguage = '';
        keepLib.entries = [
            {id: 'b1', source: 'FluentRead', target: '', caseSensitive: true},
            {id: 'b2', source: 'Obsidian', target: '', caseSensitive: false},
        ];
        const keepXml = serializeGlossaryToTbx(keepLib);
        expect(keepXml).toContain('keepOriginal');
        const keepParsed = parseTbxGlossary(keepXml);
        expect(keepParsed.errors).toEqual([]);
        expect(keepParsed.libraries[0].sourceLanguage).toBe('');
        expect(keepParsed.libraries[0].targetLanguage).toBe('');
        expect(keepParsed.libraries[0].entries).toEqual([
            {source: 'FluentRead', target: '', caseSensitive: true},
            {source: 'Obsidian', target: '', caseSensitive: false},
        ]);
    });

    it('parses TBX v2 ntig/termGrp, multi-language splitting, language overrides, and reports warnings/errors cleanly', () => {
        const tbxV2Ntig = `<?xml version="1.0" encoding="UTF-8"?>
        <martif type="TBX">
          <martifHeader><fileDesc><titleStmt><title>ML Terms</title></titleStmt></fileDesc></martifHeader>
          <text><body>
            <termEntry id="1">
              <langSet xml:lang="en">
                <ntig>
                  <termGrp><term>LLM</term><termNote type="caseSensitive">yes</termNote></termGrp>
                </ntig>
                <ntig>
                  <term>Large Language Model</term>
                  <termNote type="caseSensitive">false</termNote>
                </ntig>
                <tig><termNote type="caseSensitive">true</termNote></tig>
              </langSet>
              <langSet xml:lang="zh-CN">
                <tig><term>大语言模型</term></tig>
              </langSet>
              <langSet xml:lang="ja">
                <tig><term>大規模言語モデル</term></tig>
              </langSet>
            </termEntry>
            <termEntry id="2">
              <langSet xml:lang="en"><tig><term>Orphan</term></tig></langSet>
            </termEntry>
            <termEntry id="3"></termEntry>
          </body></text>
        </martif>`;

        const multi = parseTbxGlossary(tbxV2Ntig);
        expect(multi.version).toBe('v2');
        expect(multi.errors).toEqual([]);
        expect(multi.libraries).toHaveLength(2);
        expect(multi.libraries[0].name).toBe('ML Terms (zh-hans)');
        expect(multi.libraries[0].entries).toHaveLength(2);
        expect(multi.libraries[0].entries[0].caseSensitive).toBe(true);
        expect(multi.libraries[1].name).toBe('ML Terms (ja)');
        expect(multi.warnings.length).toBeGreaterThanOrEqual(3);

        // Explicit sourceLanguage / targetLanguage filter
        const filtered = parseTbxGlossary(tbxV2Ntig, {sourceLanguage: 'en', targetLanguage: 'ja'});
        expect(filtered.libraries).toHaveLength(1);
        expect(filtered.libraries[0].targetLanguage).toBe('ja');

        // Unmatched override falls back safely to available language groups
        const unmatchedOverride = parseTbxGlossary(tbxV2Ntig, {sourceLanguage: 'fr', targetLanguage: 'de'});
        expect(unmatchedOverride.libraries).toHaveLength(2);

        // Missing header, missing lang/type attrs, non-keepOriginal administrativeStatus, empty langSec & invalid language codes
        const edgeXml = `<tbx xml:lang="auto"><text><body>
          <conceptEntry>
            <langSec lang="1234-bad!"><termSec><term>Foo</term><termNote>untyped</termNote><termNote type="administrativeStatus">preferredTerm</termNote></termSec></langSec>
            <langSec><termSec><term>Bar</term></termSec></langSec>
            <langSec xml:lang="fr"></langSec>
          </conceptEntry>
        </body></text></tbx>`;
        const edgeRes = parseTbxGlossary(edgeXml);
        expect(edgeRes.libraries[0].name).toBe('导入的术语库');
        expect(edgeRes.errors.some(msg => msg.includes('1234-bad!'))).toBe(true);

        // Structural errors: bad XML, wrong root, missing body, missing fileDesc/titleStmt
        expect(parseTbxGlossary('<broken').version).toBe('unknown');
        expect(parseTbxGlossary('<glossary/>').errors[0]).toContain('不支持的 TBX 根元素');
        expect(parseTbxGlossary('<tbx><tbxHeader/></tbx>').errors[0]).toContain('<body>');
        expect(parseTbxGlossary('<tbx><tbxHeader><fileDesc/></tbxHeader><text><body/></text></tbx>').libraries).toEqual([]);
        expect(parseTbxGlossary('<tbx><tbxHeader><fileDesc><titleStmt/></fileDesc></tbxHeader><text><body/></text></tbx>').libraries).toEqual([]);
    });

    it('integrates TBX format into parseGlossaryImport and exportGlossary with XXE protection', () => {
        const lib = createGlossaryLibrary([]);
        lib.name = 'Transfer TBX';
        lib.sourceLanguage = 'en';
        lib.targetLanguage = 'zh-Hans';
        lib.entries = [{id: '1', source: 'Token', target: '词元', caseSensitive: false}];

        const exported = exportGlossary(lib, 'tbx');
        const preview = parseGlossaryImport(exported, 'tbx');
        expect(preview.errors).toEqual([]);
        expect(preview.acceptedEntries).toBe(1);
        expect(preview.libraries[0].entries[0]).toMatchObject({source: 'Token', target: '词元'});

        const xxePreview = parseGlossaryImport(
            '<!DOCTYPE tbx [<!ENTITY e SYSTEM "file:///etc/passwd">]><tbx><text><body/></text></tbx>',
            'tbx',
        );
        expect(xxePreview.errors[0]).toContain('XXE');
        expect(xxePreview.acceptedEntries).toBe(0);
    });
});
