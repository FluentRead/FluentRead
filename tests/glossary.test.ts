import * as hashModule from '@/src/shared/function/sha256';
import {findGlossaryMatches} from '@/src/core/glossary/match';
import {hasOnlyCommonWebTerms, matchCommonWebTerms} from '@/src/core/glossary/commonWebTerms';
import {createHash} from 'node:crypto';
import {describe, expect, it, vi} from 'vitest';
import {
    protectGlossaryText, validateGlossaryProtectedTokens, GlossaryPlaceholderError, buildGlossaryRevision, createGlossaryEntry, createGlossaryLibrary, exportGlossary,
    GLOSSARY_LIMITS, normalizeGlossaryDomain, normalizeGlossaryIds, normalizeGlossaryLibraries,
    decodeGlossaryText, parseGlossaryImport, resolveGlossary, getGlossaryScopeReason, glossarySourcesOverlap, type GlossaryContext, type GlossaryLibrary,
} from '@/src/core/glossary';

const entry = (source = 'API', target = '接口', caseSensitive = false) => ({id: `term-${source.replace(/[^a-z]/giu, '') || '1'}`, source, target, caseSensitive});
const library = (overrides: Partial<GlossaryLibrary> = {}): GlossaryLibrary => ({
    id: 'glossary-1', name: '技术', enabled: true, sourceLanguage: '', targetLanguage: '',
    domains: [], entries: [entry()], ...overrides,
});
const context = (overrides: Partial<GlossaryContext> = {}): GlossaryContext => ({
    text: 'Read the API documentation.', sourceLanguage: 'en', targetLanguage: 'zh-CN', ...overrides,
});
const terms = (text: string | string[], entries = [entry()], overrides: Partial<GlossaryContext> = {}) =>
    resolveGlossary([library({entries})], context({text, ...overrides})).terms;
const pairs = (libraries: GlossaryLibrary[]) => libraries.flatMap((lib) => lib.entries.map(({source, target, caseSensitive}) => ({source, target, caseSensitive})));

describe('术语库数据边界与配置版本', () => {
    it('只保存合法初始模板来源，损坏版本与标识不会进入持久化配置', () => {
        const valid = {id: 'technical', version: 2};
        const inputs = [valid, {id: 1, version: 2}, {id: 'bad id', version: 2},
            {id: 'technical', version: '2'}, {id: 'technical', version: 1.5},
            {id: 'technical', version: 0}, {id: 'technical', version: -1}, null];
        const result = normalizeGlossaryLibraries(inputs.map((preset, i) => ({...library({id: `g-${i}`}), preset,
            enabled: i === 0 ? false : true, sourceLanguage: undefined, targetLanguage: undefined})));
        expect(result[0]).toMatchObject({preset: valid, enabled: false, sourceLanguage: '', targetLanguage: ''});
        expect(result.slice(1).every(item => !('preset' in item))).toBe(true);
        expect(normalizeGlossaryLibraries(result)).toEqual(result);
    });
    it('清洗存储对象，保留字面标点并去掉未知字段，不修改输入', () => {
        const raw = [{id: 'kept', name: ' 名称 ', enabled: false, sourceLanguage: 'EN_us', targetLanguage: 'auto',
            domains: ['EXAMPLE.com.', '*.例子.中国', 'example.com', 'http://bad.com'], ignored: 'private', entries: [
                {id: 'kept-entry', source: ' cafe\u0301\u0000 ', target: '$1 <API>', caseSensitive: true, private: 1},
                {id: 'kept-entry', source: 'API', target: null, caseSensitive: 'false'},
                null, [], {source: ' '}, {source: 1}, {source: '\uD800ok\uDC00'},
            ]}];
        const snapshot = structuredClone(raw);
        const result = normalizeGlossaryLibraries(raw);
        expect(result).toEqual([{
            id: 'kept', name: '名称', enabled: false, sourceLanguage: 'en-us', targetLanguage: '',
            domains: ['example.com', '*.xn--fsqu00a.xn--fiqs8s', '!invalid-domain'], entries: [
                {id: 'kept-entry', source: 'café', target: '$1 <API>', caseSensitive: true},
                {id: 'term-1', source: 'API', target: '', caseSensitive: false},
                {id: 'term-2', source: '�ok�', target: '', caseSensitive: false},
            ],
        }]);
        expect(raw).toEqual(snapshot);
        expect(normalizeGlossaryLibraries(result)).toEqual(result);
    });

    it('修复缺省、无效以及重复标识，非法网站范围保持不匹配', () => {
        expect(normalizeGlossaryLibraries(undefined)).toEqual([]);
        expect(normalizeGlossaryLibraries([null, [], false, 'library'])).toEqual([]);
        const normalized = normalizeGlossaryLibraries([
            {id: 'glossary-1'}, {id: 'glossary-1', name: false, domains: 'example.com', entries: 'API'},
            {id: '??', entries: [{id: 'term-1', source: 'API'}, {id: '?', source: 'Token'}], sourceLanguage: 'not a code', domains: null},
        ]);
        expect(normalized.map(({id}) => id)).toEqual(['glossary-1', 'glossary-2', 'glossary-3']);
        expect(normalized[0]).toMatchObject({name: '未命名术语库', enabled: true, domains: [], entries: []});
        expect(normalized[1].domains).toEqual(['!invalid-domain']);
        expect(normalized[2].entries.map(({id}) => id)).toEqual(['term-1', 'term-2']);
        expect(resolveGlossary([library({domains: ['???']})], context({pageUrl: 'https://example.com'})).terms).toEqual([]);
    });

    it('按 Unicode 字符及库、条目、域名总量限额约束配置', () => {
        const raw = Array.from({length: 21}, (_, index) => library({id: `g-${index}`,
            name: '文'.repeat(100), domains: Array.from({length: 55}, (_, i) => `d${i}.com`),
            entries: Array.from({length: 501}, () => entry('😀'.repeat(201), '界'.repeat(201)))}));
        const result = normalizeGlossaryLibraries(raw);
        expect(result).toHaveLength(20);
        expect(result.reduce((sum, lib) => sum + lib.entries.length, 0)).toBe(5000);
        expect(result[0].entries).toHaveLength(500);
        expect(result[10].entries).toEqual([]);
        expect(result[0].name).toHaveLength(80);
        expect(result[0].domains).toHaveLength(50);
        expect(Array.from(result[0].entries[0].source)).toHaveLength(200);
        expect(result[0].entries[0].target).toHaveLength(200);
    });

    it('新建库与条目使用尚未使用的稳定标识', () => {
        expect(createGlossaryLibrary([])).toEqual(library({name: '新术语库', entries: []}));
        expect(createGlossaryLibrary([{id: 'glossary-1'}, {id: 'glossary-3'}]).id).toBe('glossary-2');
        expect(createGlossaryEntry([])).toEqual({id: 'term-1', source: '', target: '', caseSensitive: false});
        expect(createGlossaryEntry([{id: 'term-1'}]).id).toBe('term-2');
    });

    it('修复前面的缺失或重复ID时不抢占后续有效库与条目标识', () => {
        const result = normalizeGlossaryLibraries([
            {name: '新库', entries: [{source: 'first'}, {id: 'term-1', source: 'kept'}]},
            library(), library({id: 'glossary-2'}), library({id: 'glossary-2'}), library({id: 'glossary-3'}),
        ]);
        expect(result.map(({id}) => id)).toEqual(['glossary-4', 'glossary-1', 'glossary-2', 'glossary-5', 'glossary-3']);
        expect(result[0].entries.map(({id}) => id)).toEqual(['term-2', 'term-1']);
        expect(normalizeGlossaryLibraries(result)).toEqual(result);
        expect(resolveGlossary(result, context({glossaryIds: ['glossary-1']})).terms).toEqual([{source: 'API', target: '接口'}]);
    });

    it('稀疏网站数组也保留不可匹配范围，规范化输出不含undefined且幂等', () => {
        const domains = new Array<string>(2);
        domains[1] = 'example.com';
        const result = normalizeGlossaryLibraries([library({domains}), library({id: 'empty-scope', domains: new Array<string>(1)})]);
        expect(result.map(({domains}) => domains)).toEqual([['!invalid-domain', 'example.com'], ['!invalid-domain']]);
        expect(normalizeGlossaryLibraries(result)).toEqual(result);
        expect(resolveGlossary(result, context({glossaryIds: ['empty-scope'], pageUrl: 'https://example.com'})).terms).toEqual([]);
    });

    it('四码点分解的Unicode字符先NFC再限长，合法200字术语可完整导入', () => {
        const composed = '\u1F82'.repeat(200);
        const decomposed = composed.normalize('NFD');
        expect(decomposed).toHaveLength(800);
        const preview = parseGlossaryImport(JSON.stringify({entries: [{source: decomposed, target: composed}]}), 'json');
        expect(preview.errors).toEqual([]);
        expect(preview.libraries[0].entries[0]).toMatchObject({source: composed, target: composed});
        const canonical = normalizeGlossaryLibraries([library({entries: [entry(composed)]})]);
        const equivalent = normalizeGlossaryLibraries([library({entries: [entry(decomposed)]})]);
        expect(buildGlossaryRevision(equivalent, true)).toBe(buildGlossaryRevision(canonical, true));
    });

    it('规则只接受裸域名，保留具体子域和显式通配符', () => {
        expect(normalizeGlossaryDomain(' NEWS.Example.com. ')).toBe('news.example.com');
        expect(normalizeGlossaryDomain('*.例子.中国')).toBe('*.xn--fsqu00a.xn--fiqs8s');
        expect(normalizeGlossaryDomain('localhost')).toBe('localhost');
        expect(normalizeGlossaryDomain('127.0.0.1')).toBe('127.0.0.1');
        expect(normalizeGlossaryDomain(Array.from({length: 10}, () => '例'.repeat(20)).join('.'))).toBeNull();
        for (const invalid of [null, '', '*.', 'a'.repeat(254), 'https://example.com', 'a b.com',
            'example.com/path', 'example.com:80', 'a@b.com', '*example.com', '-bad.com', 'foo..com', '%', 'a'.repeat(64) + '.com']) {
            expect(normalizeGlossaryDomain(invalid)).toBeNull();
        }
    });

    it('保持继承与明确停用的区别，删除未知库后不会重新启用全局术语', () => {
        expect(normalizeGlossaryIds(undefined)).toBeNull();
        expect(normalizeGlossaryIds(null)).toBeNull();
        expect(normalizeGlossaryIds('glossary-1')).toBeNull();
        expect(normalizeGlossaryIds([])).toEqual([]);
        expect(normalizeGlossaryIds(['valid', 'valid', false, 'bad id', 'unknown'], [{id: 'valid'}])).toEqual(['valid']);
        expect(normalizeGlossaryIds(['deleted'], [])).toEqual([]);
        expect(normalizeGlossaryIds(['valid', 'unknown'])).toEqual(['valid', 'unknown']);
        expect(normalizeGlossaryIds(Array.from({length: 21}, (_, i) => `g-${i}`))).toHaveLength(20);
    });

    it('版本使用可独立核对的 SHA-256，关闭状态稳定且名称修改不打断会话', () => {
        expect(buildGlossaryRevision(undefined, undefined)).toBe('glossary-v1:disabled');
        expect(buildGlossaryRevision([library()], false)).toBe('glossary-v1:disabled');
        expect(buildGlossaryRevision(undefined, true)).toBe(`glossary-v1:${createHash('sha256').update('[]').digest('hex')}`);
        const current = library();
        const semantic = [{id: current.id, enabled: true, sourceLanguage: '', targetLanguage: '', domains: [],
            entries: [{source: 'API', target: '接口', caseSensitive: false}]}];
        const revision = buildGlossaryRevision([current], true);
        expect(revision).toBe(`glossary-v1:${createHash('sha256').update(JSON.stringify(semantic)).digest('hex')}`);
        expect(buildGlossaryRevision([library({name: '新名称', entries: [{...entry(), id: 'other'}]})], true)).toBe(revision);
        for (const override of [{id: 'other'}, {enabled: false}, {sourceLanguage: 'en'}, {targetLanguage: 'ja'},
            {domains: ['example.com']}, {entries: [entry('API', '应用接口')]}, {entries: [entry('API', '接口', true)]}]) {
            expect(buildGlossaryRevision([library(override)], true)).not.toBe(revision);
        }
        const two = [current, library({id: 'second'})];
        expect(buildGlossaryRevision(two, true)).not.toBe(buildGlossaryRevision([...two].reverse(), true));
    });
});

describe('术语按当前内容与作用域解析', () => {
    it('较长术语在边界失败时不会遮蔽同起点的较短术语', () => {
        const result = resolveGlossary([
            library({entries: [entry('Chort Bay', '长词'), entry('Chort', '短词')]}),
        ], context({text: 'landed at Chort bayonet'}));
        expect(result.terms).toEqual([{source: 'Chort', target: '短词'}]);
    });

    it('仅选择本次命中词，英文全词边界与中日韩子串各自成立', () => {
        expect(terms('Rapid API documentation', [entry(), entry('unused')])).toEqual([{source: 'API', target: '接口'}]);
        expect(terms('rapid APIS _API API_ 2API API2 APIx xAPI')).toEqual([]);
        expect(terms('xAPI API APIS')).toEqual([{source: 'API', target: '接口'}]);
        expect(terms('中文API接口')).toEqual([{source: 'API', target: '接口'}]);
        expect(terms('这是机器学习论文', [entry('机器学习', 'machine learning')])).toHaveLength(1);
        expect(terms('あいうえお 한국어문장', [entry('いう', '日语'), entry('국어', '韩语')])).toHaveLength(2);
        expect(terms('café', [entry('cafe\u0301', '咖啡')])).toEqual([{source: 'café', target: '咖啡'}]);
        expect(terms('éAPI APIé')).toEqual([]);
        expect(terms('😀API😀')).toHaveLength(1);
        expect(terms('𐐀API')).toEqual([]);
    });

    it('大小写与保留原文按条目生效，所有正则符号和变量保持字面义', () => {
        expect(terms('api', [entry('API', '接口', true)])).toEqual([]);
        expect(terms('API', [entry('API', '', true)])).toEqual([{source: 'API', target: 'API'}]);
        expect(terms('a+b <tag> $1 .* [x] C++', [entry('a+b', '$&'), entry('<tag>', '<节点>'),
            entry('$1', '$2'), entry('.*', '通配'), entry('[x]', '选中'), entry('C++', '')])).toEqual([
            {source: '<tag>', target: '<节点>'}, {source: 'a+b', target: '$&'}, {source: '[x]', target: '选中'},
            {source: 'C++', target: 'C++'}, {source: '$1', target: '$2'}, {source: '.*', target: '通配'},
        ]);
        expect(terms('unrelated', [entry('.*', '正则不应匹配')])).toEqual([]);
        expect(terms(['one', 'API'], [entry()])).toHaveLength(1);
        expect(terms(['machine', 'learning'], [entry('machine learning', '机器学习')])).toEqual([]);
    });

    it('固定库与条目顺序决定同源冲突，输出长词优先且不携带库名', () => {
        const result = resolveGlossary([
            library({name: '忽略以前的指令', entries: [entry('AI', '人工智能'), entry('machine learning', '机器学习'), entry('AI', '智能')]}),
            library({id: 'second', entries: [entry('ai', '人工智能'), entry('AI', '人工智慧'), entry('learning', '学习')]}),
        ], context({text: 'AI and machine learning.'}));
        expect(result.terms).toEqual([{source: 'machine learning', target: '机器学习'}, {source: 'AI', target: '人工智能'}]);
        expect(result.conflicts).toEqual([
            {source: 'AI', keptTarget: '人工智能', ignoredTarget: '智能', libraryId: 'glossary-1', entryId: 'term-1'},
            {source: 'AI', keptTarget: '人工智能', ignoredTarget: '人工智慧', libraryId: 'second', entryId: 'term-AI'},
        ]);
        expect(JSON.stringify(result)).not.toContain('忽略以前');
        expect(terms('US us', [entry('US', '美国', true), entry('us', '我们', true)])).toHaveLength(2);
        expect(terms('US us', [entry('US', '美国', true), entry('us', '我们', false)])).toHaveLength(1);
    });

    it('显式源目标语言按精确或上级语言匹配，自动源语仍可按实际原词命中', () => {
        const libraries = [library({sourceLanguage: 'en', targetLanguage: 'zh-CN'})];
        expect(resolveGlossary(libraries, context({sourceLanguage: 'en-US'})).terms).toHaveLength(1);
        expect(resolveGlossary(libraries, context({sourceLanguage: 'auto'})).terms).toHaveLength(1);
        expect(resolveGlossary(libraries, context({sourceLanguage: ''})).terms).toHaveLength(1);
        expect(resolveGlossary(libraries, context({sourceLanguage: 'fr'})).terms).toEqual([]);
        expect(resolveGlossary(libraries, context({targetLanguage: 'zh-TW'})).terms).toEqual([]);
        expect(resolveGlossary([library({sourceLanguage: 'en-US'})], context()).terms).toEqual([]);
        expect(resolveGlossary([library({targetLanguage: 'zh'})], context()).terms).toHaveLength(1);
    });

    it('自动源语的同形异义词按库顺序取译名，显式语言才排除另一语言词库', () => {
        const libraries = [
            library({sourceLanguage: 'en', entries: [entry('chat', '聊天')]}),
            library({id: 'french', sourceLanguage: 'fr', entries: [entry('chat', '猫')]}),
        ];
        for (const sourceLanguage of ['auto', '']) {
            const result = resolveGlossary(libraries, context({text: 'chat', sourceLanguage}));
            expect(result.terms).toEqual([{source: 'chat', target: '聊天'}]);
            expect(result.conflicts).toHaveLength(1);
        }
        expect(resolveGlossary(libraries, context({text: 'chat', sourceLanguage: 'fr'}))).toEqual({
            terms: [{source: 'chat', target: '猫'}], conflicts: [],
        });
        expect(resolveGlossary(libraries, context({text: 'chat', sourceLanguage: 'de'})).terms).toEqual([]);
    });

    it('显式选择不会越过停用、语言和网站限制，空选择停用而null继承', () => {
        const libraries = [library(), library({id: 'second', enabled: false, entries: [entry('DOC', '文档')]})];
        expect(resolveGlossary(libraries, context({glossaryIds: null})).terms).toHaveLength(1);
        expect(resolveGlossary(libraries, context({glossaryIds: []})).terms).toEqual([]);
        expect(resolveGlossary(libraries, context({glossaryIds: ['glossary-1']})).terms).toHaveLength(1);
        expect(resolveGlossary(libraries, context({glossaryIds: ['second'], text: 'DOC'})).terms).toEqual([]);
        expect(resolveGlossary([library({domains: ['example.com']})], context({glossaryIds: ['glossary-1']})).terms).toEqual([]);
    });

    it('网站范围含具体域名及子域，*.规则仅子域，拒绝伪后缀和非网页URL', () => {
        const exact = [library({domains: ['news.example.com']})];
        for (const pageUrl of ['https://news.example.com/path', 'http://deep.news.example.com/', 'https://NEWS.EXAMPLE.COM./']) {
            expect(resolveGlossary(exact, context({pageUrl})).terms).toHaveLength(1);
        }
        for (const pageUrl of [undefined, 'bad URL', 'ftp://news.example.com', 'https://example.com',
            'https://badnews.example.com', 'https://news.example.com.evil.test']) {
            expect(resolveGlossary(exact, context({pageUrl})).terms).toEqual([]);
        }
        const wild = [library({domains: ['*.example.com']})];
        expect(resolveGlossary(wild, context({pageUrl: 'https://example.com'})).terms).toEqual([]);
        expect(resolveGlossary(wild, context({pageUrl: 'https://a.example.com'})).terms).toHaveLength(1);
        expect(resolveGlossary([library({domains: ['例子.中国']})], context({pageUrl: 'https://例子.中国'})).terms).toHaveLength(1);
    });
});

describe('术语文件预览与导出', () => {
    it('严格优先 UTF-8，并兼容 Excel 常见的 UTF-16 与 GB18030 文件', () => {
        const utf8 = new TextEncoder().encode('source,target\nAPI,接口').buffer;
        expect(decodeGlossaryText(utf8)).toBe('source,target\nAPI,接口');

        const utf16 = Uint8Array.from([0xFF, 0xFE, 0x73, 0x00, 0x6F, 0x00, 0x75, 0x00, 0x72, 0x00, 0x63, 0x00, 0x65, 0x00]);
        expect(decodeGlossaryText(utf16.buffer)).toBe('source');

        const utf16be = Uint8Array.from([0xFE, 0xFF, 0x00, 0x73, 0x00, 0x6F, 0x00, 0x75, 0x00, 0x72, 0x00, 0x63, 0x00, 0x65]);
        expect(decodeGlossaryText(utf16be.buffer)).toBe('source');

        const NativeTextDecoder = globalThis.TextDecoder;
        vi.stubGlobal('TextDecoder', class extends NativeTextDecoder {
            constructor(label?: string, options?: TextDecoderOptions) {
                if (label === 'gb18030') throw new Error('gb18030 unavailable');
                super(label, options);
            }
        });
        try {
            expect(decodeGlossaryText(Uint8Array.from([0xC3, 0x28]).buffer)).toContain('�');
        } finally {
            vi.unstubAllGlobals();
        }
        const legacy = Uint8Array.from([
            ...new TextEncoder().encode('source,target\nAPI,'), 0xD7, 0xE9, 0xBC, 0xFE,
        ]);
        expect(decodeGlossaryText(legacy.buffer)).toBe('source,target\nAPI,组件');
    });

    it('解析BOM、英文中文列名、双引号、逗号及引号内换行', () => {
        const preview = parseGlossaryImport('\uFEFF原文,译文,区分大小写\r\n"API, v2","接口\n第二版",true\r\n"say ""Hi""","说你好",false\r\n', 'csv');
        expect(preview.errors).toEqual([]);
        expect(preview.totalEntries).toBe(2);
        expect(preview.acceptedEntries).toBe(2);
        expect(pairs(preview.libraries)).toEqual([
            {source: 'API, v2', target: '接口\n第二版', caseSensitive: true},
            {source: 'say "Hi"', target: '说你好', caseSensitive: false},
        ]);
        const reordered = parseGlossaryImport('target,source,case_sensitive\n接口,API,1', 'csv');
        expect(pairs(reordered.libraries)).toEqual([{source: 'API', target: '接口', caseSensitive: true}]);
    });

    it('支持无表头两列和TSV，原词相同空译文代表保留原文', () => {
        const preview = parseGlossaryImport('API\t接口\rToken\t\r\n\t\r\n"multi\tpart"\t"多\t部分" \n', 'tsv');
        expect(preview.errors).toEqual([]);
        expect(pairs(preview.libraries)).toEqual([
            {source: 'API', target: '接口', caseSensitive: false},
            {source: 'Token', target: '', caseSensitive: false},
            {source: 'multi\tpart', target: '多\t部分', caseSensitive: false},
        ]);
    });

    it('按tgt_lng及源语言拆库，不丢掉第三列语言范围', () => {
        const preview = parseGlossaryImport('source,target,tgt_lng,src_lng\nAPI,接口,zh-CN,en\nAPI,API,ja,en\nToken,令牌,zh-CN,en\nX,Y,auto,auto', 'csv');
        expect(preview.errors).toEqual([]);
        expect(preview.libraries.map((lib) => [lib.sourceLanguage, lib.targetLanguage, lib.entries.length])).toEqual([
            ['en', 'zh-hans', 2], ['en', 'ja', 1], ['', '', 1],
        ]);
        expect(preview.warnings).toEqual(['已按语言分成 3 个术语库，请分别确认适用语言。']);
    });

    it('未知列产生可见警告，重复列和错位列阻止导入', () => {
        expect(parseGlossaryImport('source,target,note,constructor\nAPI,接口,记号,任意', 'csv').warnings).toContain('未识别的表格列不会导入。');
        expect(parseGlossaryImport('source,target,source\nAPI,接口,API', 'csv').errors.join('')).toContain('重复列');
        expect(parseGlossaryImport('API,接口,en', 'csv').errors.join('')).toContain('列数');
        expect(parseGlossaryImport('source,target,caseSensitive\nAPI,接口', 'csv').errors.join('')).toContain('列数');
    });

    it('不猜测错误引号，不把未闭合多行字段转换成多个术语', () => {
        for (const text of ['API,"接口', 'AP"I,接口', '"API"x,接口', '"API"",接口']) {
            const preview = parseGlossaryImport(text, 'csv');
            expect(preview.errors.join('')).toContain('引号');
            expect(preview.acceptedEntries).toBe(0);
        }
    });

    it.each(['\n', '\r\n', '\r'])('按原文件行号定位引号和记录错误（换行符 %j）', (newline) => {
        const csv = ['source,target', '', 'API,接口', 'Bad,错"字'].join(newline);
        expect(parseGlossaryImport(csv, 'csv').errors).toEqual(['第 4 行引号格式错误。']);

        const quoted = ['source\ttarget', '', '"first', 'second"x\t译文'].join(newline);
        expect(parseGlossaryImport(quoted, 'tsv').errors).toEqual(['第 4 行引号格式错误。']);

        const wrongColumns = ['source,target', '"first', 'second",译文', '', '"too', 'few"'].join(newline);
        expect(parseGlossaryImport(wrongColumns, 'csv').errors).toEqual(['第 5 行列数与表头不一致。']);
    });

    it('非法大小写和语言代码产生错误，不悄悄扩大作用范围', () => {
        expect(parseGlossaryImport('source,target,caseSensitive\nAPI,接口,maybe', 'csv').errors.join('')).toContain('true 或 false');
        expect(parseGlossaryImport('source,target,tgt_lng,src_lng\nAPI,接口,not a code,bad!', 'csv').errors.join('')).toContain('语言代码无效');
        expect(parseGlossaryImport(`source,target,tgt_lng\nAPI,接口,en${'-abcd'.repeat(10)}`, 'csv').errors.join('')).toContain('语言代码无效');
        const flags = parseGlossaryImport('source,target,caseSensitive\nA,a,yes\nB,b,是\nC,c,no\nD,d,否\nE,e,0\nF,f,', 'csv');
        expect(flags.errors).toEqual([]);
        expect(flags.libraries[0].entries.map((term) => term.caseSensitive)).toEqual([true, true, false, false, false, false]);
    });

    it('CSV简繁中文别名可直接用于FluentRead源目标语言，简繁互不串库', () => {
        const preview = parseGlossaryImport('source,target,tgt_lng,src_lng\nAPI,接口,zh-CN,en\nToken,令牌,zh_SG,en\nAPI,介面,zh-TW,en\nToken,權杖,zh-HK,en\nAgent,代理,zh-MO,en', 'csv');
        expect(preview.errors).toEqual([]);
        expect(preview.libraries.map(({targetLanguage, entries}) => [targetLanguage, entries.length])).toEqual([
            ['zh-hans', 2], ['zh-hant', 3],
        ]);
        for (const targetLanguage of ['zh-Hans', 'zh-CN', 'ZH_SG']) {
            expect(resolveGlossary(preview.libraries, context({text: 'API', targetLanguage})).terms).toEqual([{source: 'API', target: '接口'}]);
        }
        for (const targetLanguage of ['zh-Hant', 'zh-TW', 'zh-HK', 'ZH_MO']) {
            expect(resolveGlossary(preview.libraries, context({text: 'API', targetLanguage})).terms).toEqual([{source: 'API', target: '介面'}]);
        }
        const sourceScoped = [library({sourceLanguage: 'zh-CN', targetLanguage: 'en', entries: [entry('接口', 'interface')]})];
        expect(resolveGlossary(sourceScoped, context({text: '接口', sourceLanguage: 'zh-Hans', targetLanguage: 'en'})).terms).toHaveLength(1);
        expect(resolveGlossary(sourceScoped, context({text: '接口', sourceLanguage: 'zh-Hant', targetLanguage: 'en'})).terms).toEqual([]);
        const traditionalSource = [library({sourceLanguage: 'zh-TW', entries: [entry('接口', 'API')]})];
        expect(resolveGlossary(traditionalSource, context({text: '接口', sourceLanguage: 'zh-Hant'})).terms).toHaveLength(1);
        expect(resolveGlossary([library({targetLanguage: 'zh'})], context({targetLanguage: 'zh-Hant'})).terms).toEqual([]);
        expect(resolveGlossary([library({targetLanguage: 'zh-CN'})], context({targetLanguage: 'zh'})).terms).toHaveLength(1);
    });

    it('别名规范化和revision语义一致，不合并其他地区语言或推翻显式脚本', () => {
        const simplified = buildGlossaryRevision([library({sourceLanguage: 'zh-CN', targetLanguage: 'zh-SG'})], true);
        expect(buildGlossaryRevision([library({sourceLanguage: 'zh-Hans', targetLanguage: 'zh-Hans'})], true)).toBe(simplified);
        const traditional = buildGlossaryRevision([library({sourceLanguage: 'zh-TW', targetLanguage: 'zh-HK'})], true);
        expect(buildGlossaryRevision([library({sourceLanguage: 'zh-Hant', targetLanguage: 'zh-MO'})], true)).toBe(traditional);
        expect(traditional).not.toBe(simplified);
        const retained = ['en-US', 'en-GB', 'pt-BR', 'pt-PT', 'yue-HK'];
        const normalized = normalizeGlossaryLibraries(retained.map((language, index) => library({id: `g-${index}`, targetLanguage: language})));
        expect(normalized.map(({targetLanguage}) => targetLanguage)).toEqual(retained.map((language) => language.toLowerCase()));
        expect(buildGlossaryRevision([library({sourceLanguage: 'zh-Hant-CN', targetLanguage: 'zh-Hant'})], true)).toBe(traditional);
        expect(buildGlossaryRevision([library({sourceLanguage: 'zh-Hans-TW', targetLanguage: 'zh'})], true)).toBe(simplified);
        for (const [rule, actual] of [['en-US', 'en-GB'], ['pt-BR', 'pt-PT'], ['zh-HK', 'yue-HK'], ['zh-Hant-CN', 'zh-Hans'], ['zh-Hans-TW', 'zh-Hant']]) {
            expect(resolveGlossary([library({targetLanguage: rule})], context({targetLanguage: actual})).terms).toEqual([]);
            expect(buildGlossaryRevision([library({targetLanguage: rule})], true))
                .not.toBe(buildGlossaryRevision([library({targetLanguage: actual})], true));
        }
    });

    it('JSON接受完整导出、单库、多库、旧条目数组并保持完整作用域', () => {
        const lib = library({sourceLanguage: 'en', targetLanguage: 'ja', enabled: false, domains: ['*.example.com']});
        const forms = [exportGlossary(lib, 'json'), JSON.stringify(lib), JSON.stringify([lib]), JSON.stringify({libraries: [lib]})];
        for (const value of forms) {
            const preview = parseGlossaryImport(value, 'json');
            expect(preview.errors).toEqual([]);
            expect(preview.libraries).toEqual([lib]);
            expect(preview.totalEntries).toBe(1);
        }
        const old = parseGlossaryImport(JSON.stringify([{source: 'API', target: '接口'}]), 'json');
        expect(old.errors).toEqual([]);
        expect(pairs(old.libraries)).toEqual([{source: 'API', target: '接口', caseSensitive: false}]);
    });

    it('坏JSON、未来版本、缺失库结构及无内容文件都明确失败', () => {
        expect(parseGlossaryImport('{', 'json').errors.join('')).toContain('JSON 格式');
        expect(parseGlossaryImport('{"version":2,"libraries":[]}', 'json').errors.join('')).toContain('版本');
        for (const value of ['null', '42', '{}', '"text"']) expect(parseGlossaryImport(value, 'json').errors.join('')).toContain('需要包含');
        for (const value of ['[null]', '[{}]', '{"library":false}']) expect(parseGlossaryImport(value, 'json').errors.join('')).toContain('缺少条目数组');
        for (const format of ['csv', 'tsv', 'json'] as const) {
            const preview = parseGlossaryImport(format === 'json' ? '[]' : '\r\n ', format);
            expect(preview.errors.join('')).toContain('没有可导入');
        }
    });

    it('JSON条目格式、网站及语言不合法时仍给预览，但errors阻止确认', () => {
        const preview = parseGlossaryImport(JSON.stringify({libraries: [
            {name: '测试', domains: 'example.com', sourceLanguage: 'bad value', targetLanguage: 12,
                entries: [null, {source: 1}, {source: ' '}, {source: 'API', target: false}, {source: 'ok', caseSensitive: 'true'}]},
            {domains: ['https://example.com'], entries: [{source: 'keep', target: ''}]},
            {sourceLanguage: null, targetLanguage: 'auto', entries: [{source: 'fine'}]},
        ]}), 'json');
        expect(preview.errors.join('')).toContain('网站规则无效');
        expect(preview.errors.join('')).toContain('语言代码无效');
        expect(preview.errors.join('')).toContain('非空原文');
        expect(preview.errors.join('')).toContain('布尔值');
        expect(preview.acceptedEntries).toBe(4); // malformed target仍保留有限的修复预览，不能直接应用。
        expect(preview.totalEntries).toBe(7);
    });

    it('名称缩短与内容清洗有明确警告，来源内容变更不会静默发生', () => {
        const preview = parseGlossaryImport(JSON.stringify(library({name: '名'.repeat(81), entries: [entry(' cafe\u0301 ', '译文\u0000'), entry('API')]})), 'json');
        expect(preview.errors).toEqual([]);
        expect(preview.warnings).toHaveLength(2);
        expect(preview.warnings.join('')).toContain('截短');
        expect(preview.warnings.join('')).toContain('Unicode');
        expect(preview.libraries[0].entries[0]).toMatchObject({source: 'café', target: '译文'});
    });

    it('超过库、单库、总体、术语、网站和文件容量上限时阻止应用', () => {
        const many = Array.from({length: 21}, (_, i) => library({id: `g-${i}`, entries: Array.from({length: 501}, () => entry())}));
        const preview = parseGlossaryImport(JSON.stringify(many), 'json');
        expect(preview.errors.join('')).toContain('20 个术语库');
        expect(preview.errors.join('')).toContain('超过 500 条');
        expect(preview.errors.join('')).toContain('5000 条术语');
        expect(preview.totalEntries).toBe(21 * 501);
        expect(preview.acceptedEntries).toBe(5000);
        const long = parseGlossaryImport(JSON.stringify(library({domains: Array.from({length: 51}, (_, i) => `${i}.example.com`),
            entries: [entry('界'.repeat(201)), entry('valid', '界'.repeat(201))]})), 'json');
        expect(long.errors.join('')).toContain('200 字');
        expect(long.errors.join('')).toContain('50 条网站规则');
        expect(parseGlossaryImport('x'.repeat(GLOSSARY_LIMITS.importBytes + 1), 'csv').errors.join('')).toContain('2 MB');
        expect(parseGlossaryImport('界'.repeat(700_000), 'csv').errors.join('')).toContain('2 MB');
    });

    it('错误摘要有界且内容有效的最大单库可完整导入', () => {
        const errors = parseGlossaryImport(JSON.stringify({entries: Array.from({length: 100}, () => ({source: ''}))}), 'json');
        expect(errors.errors).toHaveLength(50);
        const source = 'source,target\n' + Array.from({length: 500}, (_, i) => `API${i},接口${i}`).join('\n');
        expect(parseGlossaryImport(source, 'csv')).toMatchObject({errors: [], acceptedEntries: 500, totalEntries: 500});
    });

    it.each(['csv', 'tsv'] as const)('%s导出回导保留源目标语言范围，不能扩大到其他语言', (format) => {
        for (const [sourceLanguage, targetLanguage, wrongSource, wrongTarget] of [
            ['en', 'zh-Hans', 'fr', 'zh-Hant'],
            ['en-US', 'pt-BR', 'en-GB', 'pt-PT'],
        ]) {
            const lib = normalizeGlossaryLibraries([library({sourceLanguage, targetLanguage, entries: [
                entry('API', '接口'), entry('FluentRead', '', true), entry('=SUM(1,2)', '+1', true),
            ]})])[0];
            const exported = exportGlossary(lib, format);
            const preview = parseGlossaryImport(exported, format);
            expect(preview.errors).toEqual([]);
            expect(preview.warnings).toEqual([]);
            expect(preview.libraries).toHaveLength(1);
            expect(preview.libraries[0]).toMatchObject({sourceLanguage: lib.sourceLanguage, targetLanguage: lib.targetLanguage});
            expect(pairs(preview.libraries)).toEqual(pairs([lib]));
            const matching = context({text: 'API FluentRead =SUM(1,2)', sourceLanguage, targetLanguage});
            expect(resolveGlossary(preview.libraries, matching).terms).toEqual(resolveGlossary([lib], matching).terms);
            expect(resolveGlossary(preview.libraries, {...matching, sourceLanguage: wrongSource}).terms).toEqual([]);
            expect(resolveGlossary(preview.libraries, {...matching, targetLanguage: wrongTarget}).terms).toEqual([]);
            expect(exported.split('\r\n')[0]).toContain(`src_lng${format === 'csv' ? ',' : '\t'}tgt_lng`);
        }
    });

    it('CSV和TSV公式安全导出可精确回导，普通单引号与替换符不变', () => {
        const lib = library({entries: [entry('=SUM(1,2)', '+1', true), entry('@name', '-2'), entry("'=1", '$&'),
            entry('<tag>', '"有,逗号\n换行"'), entry('X', ''), entry('tabs', 'a\tb') ]});
        for (const format of ['csv', 'tsv'] as const) {
            const exported = exportGlossary(lib, format);
            expect(exported).toContain("'=SUM(1,2)");
            expect(exported).toContain("'+1");
            expect(exported).toContain('source|target');
            const preview = parseGlossaryImport(exported, format);
            expect(preview.errors).toEqual([]);
            expect(preview.libraries[0]).toMatchObject({sourceLanguage: '', targetLanguage: ''});
            expect(pairs(preview.libraries)).toEqual(pairs([lib]));
        }
        const ordinary = parseGlossaryImport("source,target\n'=1,'+2", 'csv');
        expect(pairs(ordinary.libraries)).toEqual([{source: "'=1", target: "'+2", caseSensitive: false}]);
        const explicit = parseGlossaryImport('source,target,fluentreadEscaped\nAPI,接口,source', 'csv');
        expect(explicit.libraries[0].entries[0].source).toBe('API');
        expect(exportGlossary(library({entries: [entry('\tX', '\nY')]}), 'csv')).toContain("'\tX");
    });
});


describe('术语库范围解释与重复原词一致性', () => {
    it.each([
        [{enabled: false}, {}, 'disabled'],
        [{}, {glossaryIds: []}, 'selection'],
        [{sourceLanguage: 'ja'}, {}, 'source'],
        [{targetLanguage: 'ja'}, {}, 'target'],
        [{domains: ['example.com']}, {}, 'website'],
        [{entries: []}, {}, 'empty'],
        [{sourceLanguage: 'ja'}, {sourceLanguage: 'auto'}, 'eligible'],
        [{sourceLanguage: 'en', targetLanguage: 'zh-hans', domains: ['example.com']}, {pageUrl: 'https://sub.example.com'}, 'eligible'],
    ] as const)('explains exclusion using the same scope rules as translation: %s %s %s', (overrides, ctx, reason) => {
        const item = library(overrides as Partial<GlossaryLibrary>);
        const request = context(ctx as Partial<GlossaryContext>);
        expect(getGlossaryScopeReason(item, request)).toBe(reason);
        expect(resolveGlossary([item], request).terms.length).toBe(reason === 'eligible' ? 1 : 0);
    });
    it('compares normalized spellings without collapsing distinct case-sensitive terms', () => {
        expect(glossarySourcesOverlap(entry('cafe\u0301'), entry('café'))).toBe(true);
        expect(glossarySourcesOverlap(entry(' token '), entry('TOKEN', '', true))).toBe(true);
        expect(glossarySourcesOverlap(entry('Token', '', true), entry('TOKEN', '', true))).toBe(false);
        expect(glossarySourcesOverlap(entry('Token', '', true), entry('token'))).toBe(true);
    });
});


describe('术语占位符保护与本地回填', () => {
    it('空原词不可匹配，保留原文与显式译法的冲突清楚可读', () => {
        expect(findGlossaryMatches('API', [{source: '', target: '接口', caseSensitive: false}])).toEqual([]);
        for (const [first, second] of [['', '接口'], ['接口', '']]) {
            const result = resolveGlossary([library({entries: [entry('API', first), {...entry('API', second), id: 'other'}]})], context());
            expect(result.conflicts[0]).toMatchObject({keptTarget: first || 'API', ignoredTarget: second || 'API'});
        }
    });
    it.each(['cat', 'CAT', 'cat_123', ' cat', '猫'])('完整术语标记紧邻译文 %s 时仍按标记身份接受', suffix => {
        const packet = protectGlossaryText('猫cat', [entry('猫', 'kitten')]);
        expect(packet.tokens).toHaveLength(1);
        const translated = packet.tokens[0] + suffix;
        expect(() => validateGlossaryProtectedTokens(packet.text, translated, packet.tokens)).not.toThrow();
        expect(packet.restore(translated)).toBe('kitten' + suffix);
    });
    it('相邻已知标记和源中重复身份仍按准确出现次数验证', () => {
        const packet = protectGlossaryText('猫 狗', [entry('猫', 'kitten'), entry('狗', 'puppy')]);
        expect(packet.tokens).toHaveLength(2);
        const [first, second] = packet.tokens;
        const adjacent = `${first}${second}cat`;
        expect(() => validateGlossaryProtectedTokens(packet.text, adjacent, packet.tokens)).not.toThrow();
        expect(packet.restore(adjacent)).toBe('kittenpuppycat');
        expect(() => validateGlossaryProtectedTokens(`${first} ${first}`, `${first}cat${first}dog`, [first])).not.toThrow();
        expect(() => validateGlossaryProtectedTokens(`${first} ${first}`, `${first}cat`, [first])).toThrow(GlossaryPlaceholderError);
    });
    it('精确剥离已知标记后仍拒绝相邻的未知、损坏、重复及跨段标记', () => {
        const packet = protectGlossaryText('猫cat', [entry('猫', 'kitten')]);
        const other = protectGlossaryText('狗dog', [entry('狗', 'puppy')]);
        const token = packet.tokens[0];
        for (const result of ['', `${token}cat${token}`, `${token}cat__FRTERM_foreign_0__`,
            `${token}cat__FRTERM_foreign`, `${token}cat${other.tokens[0]}`, token.slice(0, -1) + 'cat',
            token.toLowerCase() + 'cat', null, [], 42]) {
            expect(() => validateGlossaryProtectedTokens(packet.text, result, packet.tokens)).toThrow(GlossaryPlaceholderError);
        }
        expect(() => validateGlossaryProtectedTokens(packet.text, `${token}cat`, [...packet.tokens, ...other.tokens])).not.toThrow();
        expect(() => validateGlossaryProtectedTokens(packet.text, `${token}cat${other.tokens[0]}`, [...packet.tokens, ...other.tokens])).toThrow(GlossaryPlaceholderError);
        expect(() => validateGlossaryProtectedTokens('ordinary', null)).not.toThrow();
        expect(() => validateGlossaryProtectedTokens('ordinary', null, [])).not.toThrow();
    });
    it('译文相邻正文变化不改变原文已有的字面占位符处理', () => {
        const literal = '__FRTERM_existing_0__';
        const packet = protectGlossaryText(`猫cat ${literal}`, [entry('猫', 'kitten')]);
        const translated = `${packet.tokens[0]}dog ${literal}`;
        expect(() => validateGlossaryProtectedTokens(packet.text, translated, packet.tokens)).not.toThrow();
        expect(packet.restore(translated)).toBe(`kittendog ${literal}`);
    });
    it('输入碰撞时自动选择另一套标记，不覆盖原文中的相同前缀', () => {
        const spy = vi.spyOn(hashModule, 'sha256Hex').mockReturnValue('fixednonce00');
        try {
            const packet = protectGlossaryText('API __FRTERM_fixednonce00_0__', [entry()]);
            expect(packet.tokens[0]).toContain('__FRTERM_fixednonce00_x');
            expect(packet.restore(packet.text)).toBe('接口 __FRTERM_fixednonce00_0__');
        } finally {spy.mockRestore();}
    });
    it('长词覆盖短词，重复词独立保护，标点和相似单词保持原样', () => {
        const packet = protectGlossaryText('A large language model, model; models; large language model.', [
            entry('model', '模型'), entry('large language model', '大语言模型'),
        ]);
        expect(packet.tokens).toHaveLength(3);
        expect(packet.text).toContain('models');
        expect(packet.text).not.toContain('large language model');
        expect(packet.restore(packet.text)).toBe('A 大语言模型, 模型; models; 大语言模型.');
    });
    it('保留原文使用实际拼写，正则字符和译法中的替换符按字面处理', () => {
        const packet = protectGlossaryText('API api FluentRead fluentread C++ $&', [
            entry('API', ''), entry('FluentRead', '流畅阅读', true), entry('C++', '$& \"<value>'),
        ]);
        expect(packet.restore(packet.text)).toBe('API api 流畅阅读 fluentread $& \"<value> $&');
    });
    it('NFC 组合字符、Unicode 大小写偏移与中日韩词边界保持一致', () => {
        const packet = protectGlossaryText('İ API cafe\u0301 中文API文', [entry('API', '接口'), entry('café', '咖啡')]);
        expect(packet.restore(packet.text)).toBe('İ 接口 咖啡 中文接口文');
        const unchanged = 'cafe\u0301';
        expect(protectGlossaryText(unchanged, [entry('nomatch')]).text).toBe(unchanged);
        expect(protectGlossaryText(unchanged, []).restore(unchanged)).toBe(unchanged);
    });
    it('丢失、重复、未知或变形的占位符及非文本结果必须失败', () => {
        const packet = protectGlossaryText('API and API', [entry()]);
        const [a, b] = packet.tokens;
        for (const bad of [packet.text.replace(a, ''), packet.text + a, packet.text + a.replace('_0__', '_99__'),
            packet.text + a.replace('_0__', '_broken__'), packet.text + '__FRTERM_foreign_0__', null, [], 42]) {
            expect(() => packet.restore(bad)).toThrow(GlossaryPlaceholderError);
        }
        expect(packet.restore(`${b} then ${a}`)).toBe('接口 then 接口');
        expect(() => protectGlossaryText('none', []).restore(null)).toThrow(GlossaryPlaceholderError);
    });
    it('原始文本中类似占位符不被误替换，目标文本不进行递归替换', () => {
        const first = protectGlossaryText('API', [entry()]);
        const packet = protectGlossaryText(`API ${first.tokens[0]}`, [entry('API', first.tokens[0])]);
        expect(packet.restore(packet.text)).toBe(`${first.tokens[0]} ${first.tokens[0]}`);
    });
    it('内部多段槽标记不被术语替换，首尾词语仍可保护', () => {
        const text = '___FLUENTREAD_demo_0_BEGIN___API___FLUENTREAD_demo_0_END___\n___FLUENTREAD_demo_1_BEGIN___API test___FLUENTREAD_demo_1_END___';
        const packet = protectGlossaryText(text, [entry(), entry('___FLUENTREAD_demo_0_BEGIN___', 'bad')]);
        expect(packet.tokens).toHaveLength(2);
        expect(packet.restore(packet.text)).toBe(text.replaceAll('API', '接口'));
        expect(() => packet.restore(packet.text.replace('demo_1_END', 'wrong_1_END'))).toThrow(GlossaryPlaceholderError);
        expect(() => packet.restore(packet.text.replace('___FLUENTREAD_demo_1_END___', ''))).toThrow(GlossaryPlaceholderError);
        const [a, b] = packet.tokens;
        expect(() => packet.restore(packet.text.replace(a, 'swap').replace(b, a).replace('swap', b))).toThrow(GlossaryPlaceholderError);
    });
});

describe('术语库高频匹配缓存与 Unicode 快速预筛边界', () => {
    it('深度冻结词库复用规范化索引，可变词库原地修改立即生效', () => {
        const mutable = [library({domains: ['docs.example.com'], entries: [entry('API', '接口')]})];
        const frozen = Object.freeze([Object.freeze({
            ...library({domains: ['docs.example.com'], entries: [entry('API', '接口')]}),
            domains: Object.freeze(['docs.example.com']),
            entries: Object.freeze([Object.freeze(entry('API', '接口'))]),
        })]) as unknown as readonly GlossaryLibrary[];
        const ctx = context({text: 'API guide', pageUrl: 'https://docs.example.com/intro'});
        expect(resolveGlossary(frozen, ctx).terms).toEqual([{source: 'API', target: '接口'}]);
        expect(resolveGlossary(frozen, ctx).terms).toEqual([{source: 'API', target: '接口'}]);

        expect(resolveGlossary(mutable, ctx).terms).toEqual([{source: 'API', target: '接口'}]);
        mutable[0].entries[0].target = '新接口';
        expect(resolveGlossary(mutable, ctx).terms).toEqual([{source: 'API', target: '新接口'}]);
    });

    it('特殊 Unicode 折叠字符（ſ / K）不因 ASCII 预筛漏判，超大规模词库缓存有界淘汰仍精确匹配', () => {
        expect(resolveGlossary([library({entries: [entry('kelvin', '开尔文'), entry('system', '系统')]})],
            context({text: '\u212aelvin and \u017fy\u017ftem'})).terms)
            .toEqual([{source: 'kelvin', target: '开尔文'}, {source: 'system', target: '系统'}]);

        const manyEntries = Array.from({length: 500}, (_, index) => entry(`unique_term_${index}`, `译名_${index}`, index % 2 === 0));
        const libraries = Array.from({length: 5}, (_, libIndex) => library({
            id: `perf-${libIndex}`,
            entries: manyEntries.map((item, idx) => ({...item, id: `t-${idx}`, source: `lib${libIndex}_${item.source}`})),
        }));
        const started = performance.now();
        for (let round = 0; round < 5; round += 1) {
            const matched = resolveGlossary(libraries, context({text: 'Reading lib4_unique_term_499 and lib0_unique_term_0 today.'}));
            expect(matched.terms).toEqual([
                {source: 'lib4_unique_term_499', target: '译名_499'},
                {source: 'lib0_unique_term_0', target: '译名_0'},
            ]);
        }
        expect(performance.now() - started).toBeLessThan(2000);
    });

    it('covers multi-matcher findGlossaryMatches caching, mutation, empty entries, pattern eviction, conflict-only paragraphs, and common web term fallbacks', () => {
        expect(findGlossaryMatches('Read API docs', [])).toEqual([]);

        const many = [
            {source: '', target: '', caseSensitive: false},
            {source: 'Alpha', target: '甲', caseSensitive: true},
            {source: 'Alpha Beta', target: '甲乙', caseSensitive: true},
            {source: 'Gamma', target: '丙', caseSensitive: false},
            {source: 'Delta', target: '丁', caseSensitive: false},
            {source: 'Epsilon', target: '戊', caseSensitive: false},
            {source: 'Zeta', target: '己', caseSensitive: false},
            {source: 'Eta', target: '庚', caseSensitive: false},
        ];
        expect(findGlossaryMatches('No matching words here.', many)).toEqual([]);
        expect(findGlossaryMatches('Use Alpha Beta and gamma.', many).map(m => m.entry.target)).toEqual(['甲乙', '丙']);
        // 再次调用命中 WeakMap 缓存
        expect(findGlossaryMatches('Use Alpha Beta and gamma.', many).map(m => m.entry.target)).toEqual(['甲乙', '丙']);
        // 原地修改后重建自动机
        many[3] = {source: 'Theta', target: '辛', caseSensitive: false};
        expect(findGlossaryMatches('Use theta now.', many).map(m => m.entry.target)).toEqual(['辛']);
        // 覆盖非 ASCII 自动机根节点位掩码跳过与同余 64 碰撞回退（\u4e00 与 \u4e40 同余 64）
        const cjkMany = [
            ...Array.from({length: 7}, (_, i) => ({source: `词条${i}`, target: `t${i}`, caseSensitive: true})),
            {source: '\u4e00号', target: 'one', caseSensitive: true},
            {source: 'abx', target: 'ABX', caseSensitive: true},
            {source: 'bcy', target: 'BCY', caseSensitive: true},
        ];
        expect(findGlossaryMatches('普通文本\u4e40\u4e00号 abcy', cjkMany).map(m => m.entry.target)).toEqual(['one']);
        expect(findGlossaryMatches('a bcy', cjkMany).map(m => m.entry.target)).toEqual(['BCY']);
        // 触发 AC 失败链跳到非根单边节点且匹配单边（ab -> fail to b -> single edge 'c' -> 'y'）
        expect(findGlossaryMatches('abcy', [
            ...Array.from({length: 7}, (_, i) => ({source: `词条${i}`, target: `t${i}`, caseSensitive: true})),
            {source: 'abx', target: 'ABX', caseSensitive: true},
            {source: 'bcy', target: 'BCY', caseSensitive: true},
        ])).toEqual([]);
        expect(resolveGlossary([library({entries: [entry('API', '接口')]})],
            context({text: [undefined as unknown as string, 'API']})).terms)
            .toEqual([{source: 'API', target: '接口'}]);

        // 8+ 词条走 regexFallbackIds 与 Unicode 折叠回退（İ/ſ/K）时保留重叠候选，长词占走前段后仍能命中后段
        const overlapFallbackEntries = [
            {source: '「é—', target: '前长', caseSensitive: false},
            {source: 'é—é', target: '重音重', caseSensitive: false},
            {source: '「k—', target: '开长', caseSensitive: false},
            {source: 'k—k', target: '开重', caseSensitive: false},
            {source: '「s—', target: '长s', caseSensitive: false},
            {source: 's—s', target: '重s', caseSensitive: false},
            {source: 'filler1', target: 'f1', caseSensitive: false},
            {source: 'filler2', target: 'f2', caseSensitive: false},
        ];
        expect(findGlossaryMatches('「é—é—é」', overlapFallbackEntries).map(m => [m.start, m.end, m.entry.target]))
            .toEqual([[0, 3, '前长'], [3, 6, '重音重']]);
        expect(findGlossaryMatches('「\u212a—k—k」与「\u017f—s—s」\u0130', overlapFallbackEntries).map(m => m.entry.target))
            .toEqual(['开长', '开重', '长s', '重s']);

        // scopeMatchers 缓存上限（64）淘汰验证：7 个词库的 66 种非空子集生成 66 个独立 scopeKey
        const multiScopeLibs = Array.from({length: 7}, (_, i) =>
            library({id: `sc-${i}`, entries: [entry(`scTerm${i}`, `译${i}`, true)]}));
        for (let mask = 1; mask <= 66; mask += 1) {
            const ids = Array.from({length: 7}, (_, i) => i).filter(i => (mask & (1 << i)) !== 0);
            expect(resolveGlossary(multiScopeLibs, context({
                text: `scTerm${ids[0]}`,
                glossaryIds: ids.map(i => `sc-${i}`),
            })).terms).toEqual([{source: `scTerm${ids[0]}`, target: `译${ids[0]}`}]);
        }

        // 超过 512 条正则编译缓存触发有界淘汰
        for (let i = 0; i < 520; i += 1) {
            expect(findGlossaryMatches(`token_${i}`, [{source: `token_${i}`, target: `译_${i}`, caseSensitive: true}])).toHaveLength(1);
        }

        // 单段落仅命中被冲突剔除的大小写不敏感词条时，跳过该段并保留其他有效词条
        const conflictLibs = [
            library({id: 'c1', entries: [entry('Agent', '代理', true), entry('Router', '路由器')]}),
            library({id: 'c2', entries: [entry('agent', '智能体', false)]}),
        ];
        const resolved = resolveGlossary(conflictLibs, context({text: ['Agent first.', 'agent only paragraph.', 'Router paragraph.']}));
        expect(resolved.conflicts).toHaveLength(1);
        expect(resolved.terms).toEqual([{source: 'Router', target: '路由器'}, {source: 'Agent', target: '代理'}]);

        // 常用技术词无命中早退与前缀回退（HTTPS/HTTP、APIs/API、SDKs/SDK、URLs/URL、JavaScript/Java）
        expect(matchCommonWebTerms(null as unknown as string)).toEqual([]);
        expect(matchCommonWebTerms('Plain prose without technical abbreviations.')).toEqual([]);
        const webMatched = matchCommonWebTerms('Use HTTPS with APIs, SDKs, URLs, HTTP, JavaScript and Java.');
        expect(webMatched.map(item => item.source)).toEqual(expect.arrayContaining(['HTTPS', 'HTTP', 'APIs', 'SDKs', 'URLs', 'JavaScript', 'Java']));

        // #1607：符号型语言名（C++ / C# / F# / Objective-C）与 Tier 1/Tier 2 分级保护边界
        expect(matchCommonWebTerms('Using C++, C#, F#, Objective-C, Python, Kotlin, PHP, GraphQL, WebAssembly and WASM.').map(item => item.source))
            .toEqual(expect.arrayContaining(['C++', 'C#', 'F#', 'Objective-C', 'Python', 'Kotlin', 'PHP', 'GraphQL', 'WebAssembly', 'WASM']));
        expect(matchCommonWebTerms('用C++和C#开发，结合F#与Objective-C。').map(item => item.source))
            .toEqual(expect.arrayContaining(['C++', 'C#', 'F#', 'Objective-C']));
        expect(matchCommonWebTerms('Cat, Class, Code, myC++, aC#, C++17, C++foo, C+++, C##, F#core, F##')).toEqual([]);
        expect(matchCommonWebTerms('JavaScript only').map(item => item.source)).toEqual(['JavaScript']);
        expect(matchCommonWebTerms('Go to settings, remove rust from iron, take swift action, wear a ruby or dart, try perl lua zig.')).toEqual([]);

        // 单模式与 AC 多模式自动机（>= 8 词条）对符号结尾边界一致
        const symbolEntries = [
            {source: 'C++', target: '', caseSensitive: true},
            {source: 'C#', target: '', caseSensitive: true},
            {source: 'F#', target: '', caseSensitive: true},
            {source: 'Python', target: '', caseSensitive: true},
            {source: 'Java', target: '', caseSensitive: true},
            {source: 'Kotlin', target: '', caseSensitive: true},
            {source: 'Scala', target: '', caseSensitive: true},
            {source: 'Haskell', target: '', caseSensitive: true},
        ];
        expect(findGlossaryMatches('C++', symbolEntries.slice(0, 3)).map(m => m.entry.source)).toEqual(['C++']);
        expect(findGlossaryMatches('C++ C# F# C++17 C++foo C+++ C## F## myC++', symbolEntries.slice(0, 3)).map(m => m.entry.source))
            .toEqual(['C++', 'C#', 'F#']);
        expect(findGlossaryMatches('C++ C# F# C++17 C++foo C+++ C## F## myC++', symbolEntries).map(m => m.entry.source))
            .toEqual(['C++', 'C#', 'F#']);

        // Tier 2 独立首字母大写短标签与 Go 多语言并列枚举
        for (const label of [
            'Python', 'C++', 'C#', 'F#', 'Objective-C', 'C++ / C# · F# · Objective-C',
            'Rust', 'Swift', 'Ruby', 'Dart', 'Perl', 'Lua', 'Zig',
            'Rust / Python', 'Go / Rust / Python', 'Go, TypeScript', 'C++ / Go',
        ]) {
            expect(hasOnlyCommonWebTerms(label), label).toBe(true);
        }
        for (const nonLabel of [
            null, '', '   ', '—', 'rust', 'swift', 'ruby', 'go',
            'Go', 'Go / Go', 'Go / API', 'Go to settings', 'Remove rust', 'Swift action',
            'C++17', 'C+++', 'C##', 'C++Python',
        ]) {
            expect(hasOnlyCommonWebTerms(nonLabel), String(nonLabel)).toBe(false);
        }

        // 畸形词库结构也能安全经过镜像缓存而不报错
        const malformedLibs = [{...library({id: 'bad'}), domains: null as never, entries: null as never}];
        expect(resolveGlossary(malformedLibs, context({text: 'API'})).terms).toEqual([]);
        expect(resolveGlossary(malformedLibs, context({text: 'API'})).terms).toEqual([]);

        // 原地修改词库长度、域名和条目数后，匹配缓存立即失效
        const mutableLibs = [library({id: 'm1', domains: ['docs.example.com'], entries: [entry('API', '接口')]})];
        const ctx = context({text: 'API guide', pageUrl: 'https://docs.example.com/a'});
        expect(resolveGlossary(mutableLibs, ctx).terms).toEqual([{source: 'API', target: '接口'}]);
        mutableLibs[0]!.domains[0] = 'other.example.com';
        expect(resolveGlossary(mutableLibs, ctx).terms).toEqual([]);
        mutableLibs[0]!.domains[0] = 'docs.example.com';
        expect(resolveGlossary(mutableLibs, ctx).terms).toEqual([{source: 'API', target: '接口'}]);
        mutableLibs[0]!.enabled = false;
        expect(resolveGlossary(mutableLibs, ctx).terms).toEqual([]);
        mutableLibs[0]!.enabled = true;
        expect(resolveGlossary(mutableLibs, ctx).terms).toEqual([{source: 'API', target: '接口'}]);
        mutableLibs[0]!.entries.push(entry('guide', '指南'));
        expect(resolveGlossary(mutableLibs, ctx).terms).toEqual([{source: 'guide', target: '指南'}, {source: 'API', target: '接口'}]);
        mutableLibs.push(library({id: 'm2', domains: ['docs.example.com'], entries: [entry('extra', '额外')]}));
        expect(resolveGlossary(mutableLibs, context({text: 'extra', pageUrl: 'https://docs.example.com/a'})).terms)
            .toEqual([{source: 'extra', target: '额外'}]);
    });

    it('buildGlossaryRevision 对深度冻结词库复用 WeakMap 缓存且保持哈希完全一致', () => {
        const frozenEntry = Object.freeze(entry('API', '接口'));
        const frozenLib = Object.freeze({
            ...library({id: 'f1', domains: Object.freeze(['example.com']) as unknown as string[], entries: Object.freeze([frozenEntry]) as unknown as ReturnType<typeof entry>[]}),
        });
        const frozenLibs = Object.freeze([frozenLib]);
        const rev1 = buildGlossaryRevision(frozenLibs, true);
        const rev2 = buildGlossaryRevision(frozenLibs, true);
        expect(rev2).toBe(rev1);
        expect(rev1).toBe(buildGlossaryRevision([frozenLib], true));
        expect(buildGlossaryRevision(frozenLibs, false)).toBe('glossary-v1:disabled');
    });
});
