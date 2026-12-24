import {beforeEach, describe, expect, it, vi} from 'vitest';

const runtime = vi.hoisted(() => ({
    slots: [] as Array<{node: Text; prefix: string; source: string; suffix: string}>,
    collectLiveTranslationTextSlots: vi.fn(),
    translations: [] as string[],
    translateTextSlots: vi.fn(),
    tryTranslateInlineCodeSentence: vi.fn(),
    shouldSkipTranslationWithEvidence: vi.fn(),
    getCurrentTranslationCore: vi.fn(() => ({shouldStayOriginal: () => false, textOptions: (options?: import('@/src/core/translation/public').TranslationTextProtectionOptions) => options})),
}));

vi.mock('@/src/core/translation/public', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/core/translation/public')>();
    return {
        collectLiveTranslationTextSlots: (...args: unknown[]) => {
            runtime.collectLiveTranslationTextSlots(...args);
            return runtime.slots;
        },
        getCurrentTranslationCore: runtime.getCurrentTranslationCore,
        // 属性型按钮标签的安全边界由 core 唯一定义，测试不复制其判定规则。
        getTranslatableControlValueAttribute: actual.getTranslatableControlValueAttribute,
        normalizeTranslationText: actual.normalizeTranslationText,
        // 整块请求的骨架判定只由 core 定义，这里直接复用真实实现。
        createTranslationSourceSnapshot: actual.createTranslationSourceSnapshot,
        buildWholeBlockTranslationSource: actual.buildWholeBlockTranslationSource,
        buildSingleTranslationSlots: actual.buildSingleTranslationSlots,
        createInlineCodePacket: actual.createInlineCodePacket,
        normalizeParagraphTranslationSource: actual.normalizeParagraphTranslationSource,
    };
});

// 请求单元测试不启动浏览器配置存储；个人校订另有真实请求套件。
vi.mock('@/src/services/config/store', () => ({config: {personalCorrectionsEnabled: false}}));

vi.mock('@/src/features/full-page-translation/content/translationRequest', () => ({
    translateTextSlots: runtime.translateTextSlots,
    tryTranslateInlineCodeSentence: runtime.tryTranslateInlineCodeSentence,
    shouldSkipTranslationWithEvidence: runtime.shouldSkipTranslationWithEvidence,
}));

import {parseHTML} from 'linkedom';
import {createTranslationRequest, translateControlValue, translateLiveText} from '@/src/features/full-page-translation/content/liveTextTranslation';
// 真实槽位收集器绕过上方对 public 的替身，让请求槽与 DOM 骨架保持一致。
import {collectLiveTranslationTextSlots as collectRealSlots} from '@/src/core/translation/serialization';

const snapshot = {service: 'microsoft', model: 'default', thinking: false, sourceLanguage: 'en', targetLanguage: 'zh',
    useCache: true, enableAIContext: false, enableAIMultiSegment: false, enableNativeBatch: true, displayMode: 'single' as const, style: 0};
// 旧调用方可省略 AI 预算；请求入口必须补齐默认值后再将完整快照交给翻译层。
const requestSnapshot = {...snapshot, aiMultiSegmentMaxSegments: 8, aiMultiSegmentMaxCharacters: 2_000};

describe('实时文本翻译快照', () => {
    beforeEach(() => {
        runtime.slots = [];
        runtime.translations = [];
        runtime.translateTextSlots.mockReset();
        runtime.translateTextSlots.mockImplementation(async () => runtime.translations);
        runtime.tryTranslateInlineCodeSentence.mockReset().mockResolvedValue(null);
        runtime.shouldSkipTranslationWithEvidence.mockReset().mockResolvedValue(false);
    });

    it('正文双语请求只提交可译文本槽，空内容不调用服务', async () => {
        const {document} = parseHTML('<html><body><p>Source text</p></body></html>');
        const owner = document.querySelector('p')!;
        expect(await createTranslationRequest(owner, 'content', 'bilingual', snapshot)).toEqual({kind: 'snapshot', sources: [], translations: []});
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
        runtime.slots = [{node: owner.firstChild as Text, prefix: '', source: 'Source text', suffix: ''}];
        runtime.translations = ['来源文字'];
        const result = await createTranslationRequest(owner, 'content', 'bilingual', snapshot, undefined, undefined, undefined, undefined, true, 'all');
        expect(result).toEqual({kind: 'snapshot', sources: ['Source text'], translations: ['来源文字']});
        expect(runtime.getCurrentTranslationCore).toHaveBeenLastCalledWith('all');
        expect(runtime.translateTextSlots).toHaveBeenLastCalledWith(['Source text'], requestSnapshot, undefined, undefined, undefined, true);
        expect(owner.textContent).toBe('Source text');
    });

    it.each([{kind: 'content', mode: 'single'}, {kind: 'control', mode: 'bilingual'}] as const)(
        '$kind / $mode 请求返回原位 Text 槽并保留 all 范围', async ({kind, mode}) => {
            const {document} = parseHTML('<html><body><button>Execute</button></body></html>');
            const owner = document.querySelector('button')!;
            runtime.slots = [{node: owner.firstChild as Text, prefix: '', source: 'Execute', suffix: ''}];
            runtime.translations = ['执行'];
            const result = await createTranslationRequest(owner, kind, mode, snapshot, undefined, undefined, undefined, undefined, false, 'all');
            expect(result).toMatchObject({kind: 'live-text', changed: true, sources: ['Execute'], translations: ['执行']});
            expect(runtime.getCurrentTranslationCore).toHaveBeenLastCalledWith('all');
            expect(owner.textContent).toBe('Execute');
        },
    );

    it('按钮型 input 走属性替换请求，不再尝试寻找不存在的文本槽', async () => {
        const {document} = parseHTML('<html><body><input type="button" value="Preview changes"></body></html>');
        const owner = document.querySelector<HTMLElement>('input')!;
        runtime.translations = ['预览更改'];

        const result = await createTranslationRequest(owner, 'control', 'bilingual', snapshot);
        expect(result).toEqual({
            kind: 'control-value', attribute: 'value', complete: true, changed: true,
            sources: ['Preview changes'], translations: ['预览更改'], text: '预览更改',
        });
        expect(runtime.translateTextSlots).toHaveBeenLastCalledWith(
            ['Preview changes'], requestSnapshot, undefined, undefined, undefined, false);
        // 请求阶段绝不改写宿主属性，写入由渲染层在提交时完成。
        expect(owner.getAttribute('value')).toBe('Preview changes');
    });

    it('按钮标签缺失或译文与原文相同时结果标记为未完成或无变化', async () => {
        const {document} = parseHTML('<html><body><input id="a" type="button" value="Preview changes">' +
            '<input id="b" type="button"></body></html>');
        const labelled = document.querySelector<HTMLElement>('#a')!;
        const missing = document.querySelector<HTMLElement>('#b')!;

        runtime.translations = ['Preview changes'];
        expect(await translateControlValue(labelled, 'value', snapshot))
            .toMatchObject({complete: true, changed: false, text: 'Preview changes'});

        runtime.translations = [];
        expect(await translateControlValue(missing, 'value', snapshot))
            .toMatchObject({complete: false, changed: false, sources: [''], text: ''});
    });

    it('空槽位返回未完成的空结果', async () => {
        const {document} = parseHTML('<html><body></body></html>');
        const result = await translateLiveText(document.body, snapshot);
        expect(result).toMatchObject({kind: 'live-text', complete: false, changed: false, sources: [], translations: []});
        expect(result.nodes).toEqual([]);
        expect(result.slots).toEqual([]);
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
    });

    it('保留槽位前后缀，并区分 unchanged、changed 与不完整响应', async () => {
        const {document} = parseHTML('<html><body></body></html>');
        const node = document.createTextNode('source');
        runtime.slots = [{node, prefix: '[', source: 'source', suffix: ']'}];

        runtime.translations = ['source'];
        const unchanged = await translateLiveText(document.body, snapshot);
        expect(unchanged).toMatchObject({complete: true, changed: false, sources: ['source'], translations: ['source']});
        expect(unchanged.slots[0]?.text).toBe('[source]');

        runtime.translations = ['译文'];
        const changed = await translateLiveText(document.body, snapshot);
        expect(changed).toMatchObject({complete: true, changed: true, sources: ['source'], translations: ['译文']});
        expect(changed.slots[0]?.text).toBe('[译文]');

        runtime.translations = [];
        const incomplete = await translateLiveText(document.body, snapshot);
        expect(incomplete.complete).toBe(false);
        expect(incomplete.slots[0]?.text).toBe('[source]');

        runtime.slots = [{node, prefix: '', source: '', suffix: ''}];
        runtime.translations = ['译文'];
        expect((await translateLiveText(document.body, snapshot)).changed).toBe(true);
    });
});

describe('双语正文整块翻译', () => {
    const bilingual = {...snapshot, displayMode: 'bilingual' as const};
    const bilingualRequestSnapshot = {...requestSnapshot, displayMode: 'bilingual' as const};
    beforeEach(() => {
        runtime.slots = [];
        runtime.translations = [];
        runtime.translateTextSlots.mockReset();
        runtime.translateTextSlots.mockImplementation(async () => runtime.translations);
        runtime.tryTranslateInlineCodeSentence.mockReset().mockResolvedValue(null);
        runtime.shouldSkipTranslationWithEvidence.mockReset().mockResolvedValue(false);
    });
    const owner = (html: string) => {
        const {document} = parseHTML(`<html><body>${html}</body></html>`);
        const element = document.body.firstElementChild as HTMLElement;
        runtime.slots = collectRealSlots(element);
        return element;
    };
    const paragraph = () => owner('<p id="t">Read <a href="/g">the guide</a>.</p>');

    it('AI 上下文或已启用的多段会话向四种请求形态传递当前单元', async () => {
        const session = {} as import('@/src/features/full-page-translation/content/translationRequest').FullPageTranslationSessionCache;
        const settings = [
            {enableAIContext: false, enableAIMultiSegment: false, requestSession: session, carriesNode: false},
            {enableAIContext: false, enableAIMultiSegment: true, requestSession: session, carriesNode: true},
            {enableAIContext: true, enableAIMultiSegment: false, requestSession: undefined, carriesNode: true},
            {enableAIContext: false, enableAIMultiSegment: true, requestSession: undefined, carriesNode: false},
            {enableAIContext: true, enableAIMultiSegment: true, requestSession: session, carriesNode: true},
        ];
        for (const {enableAIContext, enableAIMultiSegment, requestSession, carriesNode} of settings) {
            const active = {...bilingual, enableAIContext, enableAIMultiSegment};
            const targets = [paragraph(), owner('<p>Read the guide.</p>'), owner('<input type="button" value="Read the guide.">'), owner('<button>Read the guide.</button>')];
            for (let index = 0; index < targets.length; index++) {
                const target = targets[index]!; runtime.slots = collectRealSlots(target); runtime.translations = ['读完这份指南。'];
                runtime.translateTextSlots.mockClear();
                await createTranslationRequest(target, index === 3 ? 'control' : 'content', 'bilingual', active, undefined, undefined, requestSession);
                expect(runtime.translateTextSlots).toHaveBeenCalledOnce();
                expect(runtime.translateTextSlots.mock.calls[0]).toHaveLength(carriesNode ? 7 : 6);
                if (carriesNode) expect(runtime.translateTextSlots.mock.calls[0]![6]).toBe(target);
            }
        }
    });

    it('多槽候选整块请求，整段译文只回填首个槽位', async () => {
        const target = paragraph();
        runtime.translateTextSlots.mockImplementation(async () => ['读完这份指南。']);

        const result = await createTranslationRequest(target, 'content', 'bilingual', bilingual);
        expect(runtime.translateTextSlots).toHaveBeenCalledTimes(1);
        expect(runtime.translateTextSlots).toHaveBeenCalledWith(
            ['Read the guide.'], bilingualRequestSnapshot, undefined, undefined, undefined, false);
        expect(result).toEqual({
            kind: 'snapshot',
            sources: ['Read', 'the guide', '.'],
            translations: ['读完这份指南。', '', ''],
        });
    });

    it('整块请求没有有效译文时回退逐槽请求', async () => {
        for (const empty of [[], [''], [' \u00a0']]) {
            const target = paragraph();
            runtime.translateTextSlots.mockReset();
            runtime.translateTextSlots
                .mockImplementationOnce(async () => empty)
                .mockImplementation(async () => runtime.translations);
            runtime.translations = ['译:Read', '译:the guide', '译:.'];

            const result = await createTranslationRequest(target, 'content', 'bilingual', bilingual);
            expect(runtime.translateTextSlots).toHaveBeenNthCalledWith(2,
                ['Read', 'the guide', '.'], bilingualRequestSnapshot, undefined, undefined, undefined, false);
            expect(result).toEqual({
                kind: 'snapshot',
                sources: ['Read', 'the guide', '.'],
                translations: ['译:Read', '译:the guide', '译:.'],
            });
        }
    });

    it('整块请求等待后回退逐槽仍沿用入口配置，外部修改不切换语言、模型或术语', async () => {
        const target = paragraph();
        const ids = ['library-a'];
        const excluded = ['de'];
        const mutable = {...bilingual, model: 'original-model', glossaryIds: ids, excludedLanguages: excluded};
        const options: unknown[] = [];
        runtime.translateTextSlots
            .mockImplementationOnce(async (_origins, requestSnapshot) => {
                options.push({...requestSnapshot, glossaryIds: [...requestSnapshot.glossaryIds], excludedLanguages: [...requestSnapshot.excludedLanguages]});
                mutable.targetLanguage = 'ja';
                mutable.model = 'edited-model';
                ids.push('library-b');
                excluded.push('fr');
                await Promise.resolve();
                return [];
            })
            .mockImplementationOnce(async (_origins, requestSnapshot) => {
                options.push(requestSnapshot);
                return ['译:Read', '译:the guide', '译:.'];
            });
        const result = await createTranslationRequest(target, 'content', 'bilingual', mutable);
        expect(result).toMatchObject({translations: ['译:Read', '译:the guide', '译:.']});
        expect(options).toHaveLength(2);
        for (const option of options) expect(option).toMatchObject({targetLanguage: 'zh', model: 'original-model',
            glossaryIds: ['library-a'], excludedLanguages: ['de']});
    });

    it('整块译文与原文一致时按未变化上报，不再逐槽请求', async () => {
        const target = paragraph();
        runtime.translateTextSlots.mockImplementation(async () => ['Read the guide.']);

        const result = await createTranslationRequest(target, 'content', 'bilingual', bilingual);
        expect(runtime.translateTextSlots).toHaveBeenCalledTimes(1);
        expect(result).toEqual({
            kind: 'snapshot',
            sources: ['Read', 'the guide', '.'],
            translations: ['Read', 'the guide', '.'],
        });
    });

    it('含行内代码等无法拍平内容的段落直接逐槽请求，不发整块请求', async () => {
        const target = owner('<p>Use <code>fetch</code> to <b>load</b> data</p>');
        runtime.translations = ['译:Use', '译:to', '译:load', '译:data'];

        const result = await createTranslationRequest(target, 'content', 'bilingual', bilingual);
        expect(runtime.translateTextSlots).toHaveBeenCalledTimes(1);
        expect(runtime.translateTextSlots).toHaveBeenCalledWith(
            ['Use', 'to', 'load', 'data'], bilingualRequestSnapshot, undefined, undefined, undefined, false);
        expect(result).toMatchObject({translations: ['译:Use', '译:to', '译:load', '译:data']});
    });

    it('简单行内代码可整句试探、原代码不发送，失败仍回退逐槽', async () => {
        const target = owner('<p>But, the variable <code>früh</code> is not the same as <code>Früh</code> because JavaScript is case sensitive.</p>');
        const style = {display: 'inline', visibility: 'visible', contentVisibility: 'visible', opacity: '1', whiteSpace: 'normal',
            fontFamily: 'Arial', position: 'static', overflow: 'visible', width: '20px', height: '20px', clip: 'auto', clipPath: 'none'};
        Object.defineProperty(target.ownerDocument.defaultView, 'getComputedStyle', {configurable: true, value: () => style});
        const zh = {...bilingual, targetLanguage: 'zh-Hans'};
        runtime.tryTranslateInlineCodeSentence.mockImplementationOnce(async (source, decode) => {
            expect(source).not.toContain('früh');
            expect(source).not.toContain('Früh');
            const [a, b] = source.match(/__FRCODE_[a-f0-9]+_\d+__/gu);
            return decode(`但是变量${a}与${b}不同，因为 JavaScript 区分大小写。`);
        });
        const result = await createTranslationRequest(target, 'content', 'bilingual', zh);
        expect(result).toMatchObject({kind: 'snapshot', translations: ['但是变量', '与', '不同，因为 JavaScript 区分大小写。']});
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
        expect(target.querySelectorAll('code')).toHaveLength(2);

        runtime.translations = ['逐槽一', '逐槽二', '逐槽三'];
        const fallback = await createTranslationRequest(target, 'content', 'bilingual', zh);
        expect(fallback).toMatchObject({kind: 'snapshot', translations: runtime.translations});
        expect(runtime.translateTextSlots).toHaveBeenCalledOnce();
    });

    it('行内代码请求等待期间插入受控 spinner 后仍可提交，取消时不发逐槽回退', async () => {
        const target = owner('<p>Use <code>fetch</code> before <code>parse</code> now.</p>');
        const style = {display: 'inline', visibility: 'visible', contentVisibility: 'visible', opacity: '1', whiteSpace: 'normal',
            fontFamily: 'Arial', position: 'static', overflow: 'visible', width: '20px', height: '20px', clip: 'auto', clipPath: 'none'};
        Object.defineProperty(target.ownerDocument.defaultView, 'getComputedStyle', {configurable: true, value: () => style});
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        let spinner: HTMLElement | undefined;
        runtime.tryTranslateInlineCodeSentence.mockImplementationOnce(async (source, decode, _snapshot, _signal, _queue, isCurrent) => {
            await pending;
            expect(isCurrent()).toBe(true);
            const [a, b] = source.match(/__FRCODE_[a-f0-9]+_\d+__/gu);
            return decode(`使用${a}之前先${b}，现在。`);
        });
        const request = createTranslationRequest(target, 'content', 'bilingual', {...bilingual, targetLanguage: 'zh-Hans'},
            undefined, undefined, undefined, undefined, false, undefined, () => spinner);
        await vi.waitFor(() => expect(runtime.tryTranslateInlineCodeSentence).toHaveBeenCalledOnce());
        spinner = target.ownerDocument.createElement('span');
        spinner.textContent = 'Loading';
        target.appendChild(spinner);
        release();
        expect(await request).toMatchObject({kind: 'snapshot', translations: ['使用', '之前先', '，现在。']});
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();

        target.removeChild(spinner);
        const controller = new AbortController();
        runtime.tryTranslateInlineCodeSentence.mockClear();
        runtime.tryTranslateInlineCodeSentence.mockImplementationOnce((_source, _decode, _snapshot, signal) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {once: true});
        }));
        const cancelled = createTranslationRequest(target, 'content', 'bilingual', {...bilingual, targetLanguage: 'zh-Hans'},
            controller.signal, undefined, undefined, undefined, false, undefined, () => spinner);
        await vi.waitFor(() => expect(runtime.tryTranslateInlineCodeSentence).toHaveBeenCalledOnce());
        target.appendChild(spinner);
        controller.abort();
        await expect(cancelled).rejects.toMatchObject({name: 'AbortError'});
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
    });

    it('整句响应期间代码变化时不显示旧译文，也不发逐槽回退', async () => {
        const target = owner('<p>Use <code>fetch</code> before <code>parse</code> now.</p>');
        const style = {display: 'inline', visibility: 'visible', contentVisibility: 'visible', opacity: '1', whiteSpace: 'normal',
            fontFamily: 'Arial', position: 'static', overflow: 'visible', width: '20px', height: '20px', clip: 'auto', clipPath: 'none'};
        Object.defineProperty(target.ownerDocument.defaultView, 'getComputedStyle', {configurable: true, value: () => style});
        runtime.tryTranslateInlineCodeSentence.mockImplementationOnce(async () => {
            target.querySelector('code')!.textContent = 'changed';
            return null;
        });
        expect(await createTranslationRequest(target, 'content', 'bilingual', {...bilingual, targetLanguage: 'zh-Hans'}))
            .toMatchObject({kind: 'snapshot', staleInlineCode: true});
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
    });

    it('整句原样回显时继续尝试原有逐槽翻译', async () => {
        const target = owner('<p>Use <code>fetch</code> before <code>parse</code> now.</p>');
        const style = {display: 'inline', visibility: 'visible', contentVisibility: 'visible', opacity: '1', whiteSpace: 'normal',
            fontFamily: 'Arial', position: 'static', overflow: 'visible', width: '20px', height: '20px', clip: 'auto', clipPath: 'none'};
        Object.defineProperty(target.ownerDocument.defaultView, 'getComputedStyle', {configurable: true, value: () => style});
        runtime.tryTranslateInlineCodeSentence.mockImplementationOnce(async (source, decode) => decode(source));
        runtime.translations = ['使用', '之前', '现在。'];
        const result = await createTranslationRequest(target, 'content', 'bilingual', {...bilingual, targetLanguage: 'zh-Hans'});
        expect(result).toMatchObject({kind: 'snapshot', translations: runtime.translations});
        expect(runtime.translateTextSlots).toHaveBeenCalledOnce();
        runtime.translateTextSlots.mockClear();
        runtime.tryTranslateInlineCodeSentence.mockImplementationOnce(async (source, decode) => decode(source.replace('now.', 'now。')));
        const punctuationOnly = await createTranslationRequest(target, 'content', 'bilingual', {...bilingual, targetLanguage: 'zh-Hans'});
        expect(punctuationOnly).toMatchObject({kind: 'snapshot', translations: runtime.translations});
        expect(runtime.translateTextSlots).toHaveBeenCalledOnce();
    });

    it('请求槽与渲染骨架不一致时放弃整块请求', async () => {
        const target = paragraph();
        runtime.slots = runtime.slots.slice(0, 2);
        runtime.translations = ['译:Read', '译:the guide'];

        await createTranslationRequest(target, 'content', 'bilingual', bilingual);
        expect(runtime.translateTextSlots).toHaveBeenCalledTimes(1);
        expect(runtime.translateTextSlots).toHaveBeenCalledWith(
            ['Read', 'the guide'], bilingualRequestSnapshot, undefined, undefined, undefined, false);
    });

    it('宿主保留换行时整段原文保留文本换行，样式读取失败时按普通空白处理', async () => {
        const html = '<p>one\n<a href="/x">two</a></p>';
        const request = async (getComputedStyle: (() => {whiteSpace: string}) | null) => {
            const target = owner(html);
            Object.defineProperty(target.ownerDocument, 'defaultView', {configurable: true,
                value: getComputedStyle ? {getComputedStyle} : null});
            runtime.translateTextSlots.mockReset();
            runtime.translateTextSlots.mockImplementation(async () => ['一二']);
            await createTranslationRequest(target, 'content', 'bilingual', bilingual);
            return runtime.translateTextSlots.mock.calls[0]?.[0];
        };

        expect(await request(() => ({whiteSpace: 'pre-wrap'}))).toEqual(['one\ntwo']);
        expect(await request(() => ({whiteSpace: 'normal'}))).toEqual(['one two']);
        expect(await request(null)).toEqual(['one two']);
        expect(await request(() => {
            throw new Error('detached');
        })).toEqual(['one two']);
    });

    it('单槽普通段落展开源码软换行，预格式折行段落自动合并并保留原始 DOM 槽来源', async () => {
        const wrapped = [
            'The opaque rect that we report to the compositor is derived from the',
            'opaque rectangle of the render node, shrunk to whole surface pixels.',
        ].join('\n');
        const unwrapped = 'The opaque rect that we report to the compositor is derived from the opaque rectangle of the render node, shrunk to whole surface pixels.';

        const normalParagraph = owner(`<p>${wrapped}</p>`);
        runtime.translations = ['译文'];
        const normalResult = await createTranslationRequest(normalParagraph, 'content', 'bilingual', bilingual);
        expect(runtime.translateTextSlots).toHaveBeenLastCalledWith(
            [unwrapped], bilingualRequestSnapshot, undefined, undefined, undefined, false);
        expect(normalResult).toEqual({kind: 'snapshot', sources: [wrapped], translations: ['译文']});

        const preParagraph = owner(`<div style="white-space: pre-wrap">${wrapped}\n\nKeep the edges that cannot be proven opaque out of the region in\n\`gdk_surface_set_opaque_rect()\`, using the exact buffer ratio.</div>`);
        Object.defineProperty(preParagraph.ownerDocument, 'defaultView', {configurable: true,
            value: {getComputedStyle: () => ({whiteSpace: 'pre-wrap'})}});
        runtime.translateTextSlots.mockClear();
        const preResult = await createTranslationRequest(preParagraph, 'content', 'single', snapshot);
        expect(runtime.translateTextSlots).toHaveBeenLastCalledWith(
            [`${unwrapped}\n\nKeep the edges that cannot be proven opaque out of the region in \`gdk_surface_set_opaque_rect()\`, using the exact buffer ratio.`],
            requestSnapshot, undefined, undefined, undefined, false);
        expect(preResult.sources).toEqual([preParagraph.textContent!]);
    });

    it('仅译文含斜体/加粗等纯行内强调段落整块送翻，保留中性锚槽且不拆碎上下文（Issue #1521）', async () => {
        const target = owner(
            '<p dir="auto">The word <em>time</em> appears 13 times (:D) in this article. My inner writer rebels at overusing it this way.</p>',
        );
        const single = {...snapshot, displayMode: 'single' as const, targetLanguage: 'zh-Hans'};
        const translated = '“时间”这个词在这篇文章中出现了 13 次 (:D)。我内心的写作本能反感如此反复使用它。';
        runtime.translateTextSlots.mockImplementationOnce(async () => [translated]);

        const result = await createTranslationRequest(target, 'content', 'single', single);
        expect(runtime.translateTextSlots).toHaveBeenCalledTimes(1);
        expect(runtime.translateTextSlots).toHaveBeenCalledWith(
            ['The word time appears 13 times (:D) in this article. My inner writer rebels at overusing it this way.'],
            {...requestSnapshot, displayMode: 'single', targetLanguage: 'zh-Hans'},
            undefined, undefined, undefined, false,
        );
        expect(result).toMatchObject({
            kind: 'live-text',
            complete: true,
            changed: true,
            sources: ['The word', 'time', 'appears 13 times (:D) in this article. My inner writer rebels at overusing it this way.'],
            translations: [translated, '', ''],
        });
        if (result.kind === 'live-text') {
            expect(result.slots.map(slot => slot.text)).toEqual([translated, '', '']);
        }

        // 仅译文整块译文与原文一致时标记为未变化，不再逐槽回退。
        runtime.translateTextSlots.mockClear();
        runtime.translateTextSlots.mockImplementationOnce(async () => [
            'The word time appears 13 times (:D) in this article. My inner writer rebels at overusing it this way.',
        ]);
        const unchanged = await createTranslationRequest(target, 'content', 'single', single);
        expect(runtime.translateTextSlots).toHaveBeenCalledTimes(1);
        expect(unchanged).toMatchObject({kind: 'live-text', complete: true, changed: false});

        // 仅译文空槽不发起请求。
        runtime.slots = [];
        runtime.translateTextSlots.mockClear();
        expect(await createTranslationRequest(target, 'content', 'single', single)).toEqual({
            kind: 'live-text', complete: false, changed: false, sources: [], translations: [], nodes: [], slots: [],
        });
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
    });

    it('仅译文含链接或原生 <br> 不拍平以保可点击与换行，含简单行内代码走整句试探', async () => {
        const single = {...snapshot, displayMode: 'single' as const, targetLanguage: 'zh-Hans'};
        const linked = owner('<p>Read <a href="/guide">the guide</a> carefully.</p>');
        runtime.translations = ['阅读', '指南', '仔细。'];
        await createTranslationRequest(linked, 'content', 'single', single);
        expect(runtime.translateTextSlots).toHaveBeenLastCalledWith(
            ['Read', 'the guide', 'carefully.'],
            {...requestSnapshot, displayMode: 'single', targetLanguage: 'zh-Hans'},
            undefined, undefined, undefined, false,
        );

        const broken = owner('<p>First <em>line</em>.<br>Second line.</p>');
        runtime.translations = ['第一', '行', '。', '第二行。'];
        await createTranslationRequest(broken, 'content', 'single', single);
        expect(runtime.translateTextSlots).toHaveBeenLastCalledWith(
            ['First', 'line', '.', 'Second line.'],
            {...requestSnapshot, displayMode: 'single', targetLanguage: 'zh-Hans'},
            undefined, undefined, undefined, false,
        );

        const coded = owner('<p>The word <code>time</code> appears 13 times.</p>');
        const style = {display: 'inline', visibility: 'visible', contentVisibility: 'visible', opacity: '1', whiteSpace: 'normal',
            fontFamily: 'Arial', position: 'static', overflow: 'visible', width: '20px', height: '20px', clip: 'auto', clipPath: 'none'};
        Object.defineProperty(coded.ownerDocument.defaultView, 'getComputedStyle', {configurable: true, value: () => style});
        runtime.translateTextSlots.mockClear();
        runtime.tryTranslateInlineCodeSentence.mockImplementationOnce(async (source, decode) => {
            const [marker] = source.match(/__FRCODE_[a-f0-9]+_\d+__/gu)!;
            return decode(`单词 ${marker} 出现了 13 次。`);
        });
        const codedResult = await createTranslationRequest(coded, 'content', 'single', single);
        expect(codedResult).toMatchObject({
            kind: 'live-text',
            complete: true,
            changed: true,
            translations: ['单词', '出现了 13 次。'],
        });
        if (codedResult.kind === 'live-text') {
            expect(codedResult.inlineCodePacket?.codeTexts).toEqual(['time']);
        }
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();

        // 仅译文行内代码等待期间变动时标记 staleInlineCode，不回退逐槽。
        runtime.tryTranslateInlineCodeSentence.mockImplementationOnce(async () => {
            coded.querySelector('code')!.textContent = 'mutated';
            return null;
        });
        expect(await createTranslationRequest(coded, 'content', 'single', single))
            .toMatchObject({kind: 'live-text', complete: false, changed: false, staleInlineCode: true});
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
    });
});


describe('目标语言排版回显保持网页原文', () => {
    beforeEach(() => {
        runtime.slots = [];
        runtime.translations = [];
        runtime.translateTextSlots.mockReset();
        runtime.translateTextSlots.mockImplementation(async () => runtime.translations);
        runtime.tryTranslateInlineCodeSentence.mockReset().mockResolvedValue(null);
        runtime.shouldSkipTranslationWithEvidence.mockReset().mockResolvedValue(false);
    });

    it.each(['single', 'bilingual'] as const)('%s 模式不把仅改变句尾标点的同语言结果显示为翻译', async mode => {
        const {document} = parseHTML('<html><body><p>我们已经完成文档翻译。</p></body></html>');
        const owner = document.querySelector('p')!;
        const source = owner.textContent!;
        runtime.slots = [{node: owner.firstChild as Text, prefix: '', source, suffix: ''}];
        runtime.translations = ['我们已经完成文档翻译'];
        runtime.translateTextSlots.mockImplementation(async () => runtime.translations);
        const active = {...snapshot, sourceLanguage: 'auto', targetLanguage: 'zh-Hans', displayMode: mode};
        const result = await createTranslationRequest(owner, 'content', mode, active);
        if (result.kind === 'live-text') expect(result.changed).toBe(false);
        expect(owner.textContent).toBe(source);
    });

    it('行内代码试探触发语言跳过回调时直接返回原文槽，不再回退逐槽翻译', async () => {
        const {document} = parseHTML('<html><body><p>请检查 <code>cache</code> 并在本地启用 <code>proxy</code> 配置。</p></body></html>');
        const target = document.querySelector('p')!;
        const style = {display: 'inline', visibility: 'visible', contentVisibility: 'visible', opacity: '1', whiteSpace: 'normal',
            fontFamily: 'Arial', position: 'static', overflow: 'visible', width: '20px', height: '20px', clip: 'auto', clipPath: 'none'};
        Object.defineProperty(target.ownerDocument.defaultView, 'getComputedStyle', {configurable: true, value: () => style});
        runtime.slots = collectRealSlots(target, () => false);
        runtime.tryTranslateInlineCodeSentence.mockImplementationOnce(async (_source, _decode, _snap, _signal, _onReady, _onRetry, onLanguageSkipped) => {
            onLanguageSkipped?.();
            return null;
        });
        const result = await createTranslationRequest(target, 'content', 'bilingual', {
            ...snapshot, displayMode: 'bilingual', sourceLanguage: 'auto', targetLanguage: 'zh-Hans',
        });
        expect(result).toMatchObject({kind: 'snapshot', translations: runtime.slots.map(slot => slot.source)});
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
    });

    it('含图片且无法拍平的多槽同目标候选在本地与补充证据命中时均跳过逐槽提交', async () => {
        const {document} = parseHTML('<html><body><p>Gemini 黑五活动 <img alt="🤡"> 建议直接申请吉尼斯，史上让最多用户当小丑的营销。</p></body></html>');
        const target = document.querySelector('p')!;
        runtime.slots = collectRealSlots(target, () => false);
        expect(runtime.slots.length).toBeGreaterThan(1);
        const localSkipped = await createTranslationRequest(target, 'content', 'bilingual', {
            ...snapshot, displayMode: 'bilingual', sourceLanguage: 'auto', targetLanguage: 'zh-Hans',
        });
        expect(localSkipped).toMatchObject({kind: 'snapshot', translations: runtime.slots.map(slot => slot.source)});
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();

        const {document: enDoc} = parseHTML('<html><body><p>Astronomical instruments capture electromagnetic radiation <img alt="🔭"> alongside computational simulations.</p></body></html>');
        const enTarget = enDoc.querySelector('p')!;
        runtime.slots = collectRealSlots(enTarget, () => false);
        runtime.shouldSkipTranslationWithEvidence.mockResolvedValueOnce(true);
        const supplementalSkipped = await createTranslationRequest(enTarget, 'content', 'bilingual', {
            ...snapshot, displayMode: 'bilingual', sourceLanguage: 'auto', targetLanguage: 'en',
        });
        expect(supplementalSkipped).toMatchObject({kind: 'snapshot', translations: runtime.slots.map(slot => slot.source)});
        expect(runtime.shouldSkipTranslationWithEvidence).toHaveBeenCalledOnce();
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
    });

    it('合成行内段含行内代码与加粗文本时透传自身边界，英文正常翻译、中文仍跳过、未授权伪造标记仍被保护', async () => {
        const {document: enDoc} = parseHTML(
            '<html><body><div id="message-content-1"><span data-fr-translation-segment="true"><strong><span>New in the beta: a feature you can try today</span></strong><span> Type </span><code class="inline"><span>/</span></code><span> to see available actions.</span></span></div></body></html>',
        );
        const enSegment = enDoc.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        runtime.collectLiveTranslationTextSlots.mockClear();
        runtime.slots = collectRealSlots(enSegment, () => false, enSegment);
        expect(runtime.slots.map(slot => slot.source)).toEqual([
            'New in the beta: a feature you can try today',
            'Type',
            'to see available actions.',
        ]);
        runtime.translations = ['测试版新功能：今天就能体验', '输入', '查看可用操作。'];

        const enResult = await createTranslationRequest(
            enSegment,
            'content',
            'bilingual',
            {...snapshot, displayMode: 'bilingual', sourceLanguage: 'auto', targetLanguage: 'zh-Hans'},
            undefined,
            undefined,
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            enSegment,
        );
        expect(runtime.collectLiveTranslationTextSlots).toHaveBeenCalledWith(
            enSegment,
            expect.any(Function),
            enSegment,
            undefined,
        );
        expect(runtime.translateTextSlots).toHaveBeenCalledOnce();
        expect(enResult).toMatchObject({
            kind: 'snapshot',
            sources: ['New in the beta: a feature you can try today', 'Type', 'to see available actions.'],
            translations: ['测试版新功能：今天就能体验', '输入', '查看可用操作。'],
        });

        // 同目标语言（简体中文）的合成行内段仍应被整段语言预检跳过，不发逐槽请求。
        const {document: zhDoc} = parseHTML(
            '<html><body><div id="message-content-2"><span data-fr-translation-segment="true"><strong><span>测试版新功能介绍</span></strong><span> 输入 </span><code class="inline"><span>/</span></code><span> 查看全部可用操作说明。</span></span></div></body></html>',
        );
        const zhSegment = zhDoc.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        runtime.slots = collectRealSlots(zhSegment, () => false, zhSegment);
        runtime.translateTextSlots.mockClear();
        const zhResult = await createTranslationRequest(
            zhSegment,
            'content',
            'bilingual',
            {...snapshot, displayMode: 'bilingual', sourceLanguage: 'auto', targetLanguage: 'zh-Hans'},
            undefined,
            undefined,
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            zhSegment,
        );
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
        expect(zhResult).toMatchObject({
            kind: 'snapshot',
            translations: runtime.slots.map(slot => slot.source),
        });

        // 仅译文 / 控件路径同样把合成段边界透传给实时文本槽收集。
        runtime.collectLiveTranslationTextSlots.mockClear();
        runtime.translations = ['仅译文一', '仅译文二', '仅译文三'];
        await createTranslationRequest(
            enSegment,
            'content',
            'single',
            {...snapshot, displayMode: 'single', sourceLanguage: 'auto', targetLanguage: 'zh-Hans'},
            undefined,
            undefined,
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            enSegment,
        );
        expect(runtime.collectLiveTranslationTextSlots).toHaveBeenCalledWith(
            enSegment,
            expect.any(Function),
            enSegment,
            undefined,
        );

        // 未声明 ignoredExtensionElement 时，宿主伪造的 data-fr-translation-segment 仍按受保护扩展节点跳过。
        runtime.slots = collectRealSlots(enSegment, () => false, enSegment);
        runtime.translateTextSlots.mockClear();
        const spoofedResult = await createTranslationRequest(
            enSegment,
            'content',
            'bilingual',
            {...snapshot, displayMode: 'bilingual', sourceLanguage: 'auto', targetLanguage: 'zh-Hans'},
        );
        expect(runtime.translateTextSlots).not.toHaveBeenCalled();
        expect(spoofedResult).toMatchObject({
            kind: 'snapshot',
            translations: runtime.slots.map(slot => slot.source),
        });
    });

    it('只翻译指定源语言模式下，整块原文未匹配源语言时不按整块合并提交', async () => {
        const {document} = parseHTML('<html><body><p>これは日本語の文です。<em>More</em></p></body></html>');
        const owner = document.querySelector<HTMLElement>('p')!;
        runtime.slots = collectRealSlots(owner, () => false);
        runtime.translations = ['これは日本語の文です。', 'More'];

        const result = await createTranslationRequest(
            owner,
            'content',
            'bilingual',
            {...snapshot, displayMode: 'bilingual', sourceLanguage: 'en', sourceLanguageOnly: true, targetLanguage: 'zh-Hans'},
        );
        expect(runtime.translateTextSlots).toHaveBeenCalledWith(
            ['これは日本語の文です。', 'More'],
            expect.objectContaining({sourceLanguage: 'en', sourceLanguageOnly: true}),
            undefined, undefined, undefined, false,
        );
        expect(result).toEqual({
            kind: 'snapshot',
            sources: ['これは日本語の文です。', 'More'],
            translations: ['これは日本語の文です。', 'More'],
        });
    });
});
