/**
 * @file tests/informationHighlightContent.test.ts
 * 文件职责：验证纯本地信息高亮的文本/TF-IDF 算法、只读收集、页内会话、旧缓存清理及所有权边界。
 * 主要内容：使用真实 DOM Text 身份与可控原生绘制端口，覆盖段词分词器单次实例化缓存、跨段 TF-IDF 与全文 seedTexts、双语事件零闪烁保留、O(1) 点击查词与 1.5px 容差、color(srgb) 与 refreshTheme、分帧/稳定窗口、同文本替换与旧模型 Cache 清理，断言原文和宿主节点不变。
 * 模块边界：测试不访问网络或真实浏览器；真实浏览器 CSS 绘制由独立回归验证。
 */
import {informationHighlightOpacity} from '@/src/features/information-highlight/domain/presentation';
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {alignInformationWordSpans, scoreInformationKeywords, selectInformationSpans} from '@/src/features/information-highlight/domain/keywords';
import {informationGraphemeBoundaries, informationSliceEnd} from '@/src/features/information-highlight/domain/textBoundaries';
import {collectInformationParagraphs, informationRangeFragments, isInformationParagraphCurrent} from '@/src/features/information-highlight/content/readingText';
import {installInformationHighlight, INFORMATION_HIGHLIGHT_NAME} from '@/src/features/information-highlight/public';
import {cleanupLegacyInformationHighlightModels, LEGACY_INFORMATION_HIGHLIGHT_MODEL_CACHES} from '@/src/features/information-highlight/services/legacyModelCleanup';
import {DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES as defaultPreferences, INFORMATION_HIGHLIGHT_VISUAL_HIDDEN_KEY as visualHiddenKey} from '@/src/core/config/informationHighlight';
import {registerVisibleTranslationRoot, readVisibleTranslationRoot} from '@/src/features/full-page-translation/content/visibleTranslation';
import {createInformationHighlightContentRuntime, createPageInformationHighlightRuntime, handleInformationHighlightMessage} from '@/src/app/content/informationHighlight';

// 主动启用快捷键以验证页内会话，保留背景与下划线的既有选择行为；真实默认关闭和热力外观另行覆盖。
const defaults = {...defaultPreferences, hotkeyEnabled: true, style: 'background' as const};

const pageNotice = vi.hoisted(() => vi.fn());
vi.mock('@/src/features/page-notice/public', () => ({showPageNotice: pageNotice}));

function fixture(html = '<article><p id="paragraph">The extraordinary algorithm preserves original paragraphs and inline links.</p></article>', native = true, top = false) {
    const {document, window} = parseHTML(`<html><head></head><body>${html}</body></html>`);
    const registry = new Map<string, Set<Range>>(), frames = new Map<number, FrameRequestCallback>(); let frameId = 0, clock = 0, tick = 0;
    const observers: Array<{root?: Node; options?: MutationObserverInit; callback: MutationCallback; disconnect: ReturnType<typeof vi.fn>}> = [];
    const Observer = class {
        readonly entry;
        constructor(callback: MutationCallback) {this.entry = {callback, disconnect: vi.fn()}; observers.push(this.entry);}
        observe(root: Node, options: MutationObserverInit) {Object.assign(this.entry, {root, options});}
        disconnect() {this.entry.disconnect();}
    };
    const view = new Proxy(window, {get(target, key) {
        if (key === 'CSS') return native ? {highlights: registry} : undefined;
        if (key === 'Highlight') return native ? Set : undefined;
        if (key === 'MutationObserver') return Observer;
        if (key === 'innerHeight') return 600;
        if (key === 'performance') return {now: () => {clock += tick; return clock;}};
        if (key === 'requestAnimationFrame') return (callback: FrameRequestCallback) => {frames.set(++frameId, callback); return frameId;};
        if (key === 'cancelAnimationFrame') return (id: number) => frames.delete(id);
        if (key === 'setTimeout') return (callback: () => void, ms: number) => setTimeout(callback, ms);
        if (key === 'clearTimeout') return (id: number) => clearTimeout(id);
        if (key === 'getComputedStyle') return (element: HTMLElement) => ({display: element.style.display || 'inline', visibility: element.style.visibility || 'visible', color: element.getAttribute('data-color') ?? undefined});
        return Reflect.get(target, key);
    }});
    Object.defineProperty(document, 'defaultView', {value: view, configurable: true});
    if (top) Reflect.set(window, 'top', view);
    Object.defineProperty(window.HTMLElement.prototype, 'getBoundingClientRect', {configurable: true, value() {
        const top = Number(this.getAttribute('data-top') || 20); return {top, bottom: top + Number(this.getAttribute('data-height') || 40)};
    }});
    document.createRange = () => {let node: Text, endNode: Text, start = 0, end = 0; return {
        setStart(n: Text, s: number) {node = n; start = s;}, setEnd(n: Text, e: number) {endNode = n; end = e;},
        get startContainer() {return node;}, get endContainer() {return endNode;},
        get startOffset() {return start;}, get endOffset() {return end;},
        toString() {
            if (node === endNode) return node.data.slice(start, end);
            const walker = document.createTreeWalker(node.getRootNode(), 4);
            let next = walker.nextNode();
            while (next && next !== node) next = walker.nextNode();
            let text = node.data.slice(start);
            for (next = walker.nextNode(); next; next = walker.nextNode()) {
                if (next === endNode) return text + endNode.data.slice(0, end);
                text += (next as Text).data;
            }
            return '';
        },
        getBoundingClientRect() {const top = Number(node.parentElement!.getAttribute('data-text-top') ?? 20); return {top, bottom: top + 20};},
        getClientRects() {return [{left: start * 10, right: end * 10, top: 20, bottom: 40, width: (end - start) * 10, height: 20}];},
    } as unknown as Range;};
    const flush = async () => {const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback(0)); for (let i = 0; i < 6; i++) await Promise.resolve();};
    // 1440ms 覆盖页面只改样式时放慢后的最长稳定窗口。
    const settle = async () => {vi.advanceTimersByTime(1440); for (let i = 0; i < 350; i++) await flush();};
    const mutate = (target: Node, type = 'characterData', addedNodes: Node[] = [], removedNodes: Node[] = []) => {
        for (const entry of observers) if (entry.root === target.getRootNode() && !entry.disconnect.mock.calls.length) entry.callback([{target, type, addedNodes, removedNodes} as unknown as MutationRecord], {} as MutationObserver);
    };
    return {document, window: view, registry, frames, observers, flush, settle, mutate, slow: () => {tick = 5;},
        painted: () => [...registry].filter(([name]) => name.startsWith(INFORMATION_HIGHLIGHT_NAME)).flatMap(([, paint]) => [...paint].map(range => range.toString()))};
}
function collect(f: ReturnType<typeof fixture>, readRoot?: (host: Element) => ShadowRoot | undefined) {
    const work = collectInformationParagraphs(f.document, readRoot); const paragraphs = []; let result = work.next();
    while (!result.done) {if (result.value) paragraphs.push(result.value); result = work.next();}
    return {paragraphs, roots: result.value.roots};
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();});

describe('local keyword and Unicode coordinates', () => {
    it('keeps original UTF-16 positions, excludes common words and scores repeated distinctive terms deterministically', () => {
        const text = 'The extraordinary algorithm and extraordinary metrics in 2026. 中文信息与阅读理解。';
        const result = scoreInformationKeywords(text);
        expect(result.engine).toBe('local-tfidf-v6');
        expect(result.spans.map(span => text.slice(span.start, span.end))).toContain('extraordinary');
        expect(result.spans.map(span => text.slice(span.start, span.end))).not.toContain('The');
        expect(scoreInformationKeywords(text)).toEqual(result);
        expect(scoreInformationKeywords('the and 的 是 a I')).toEqual({engine: 'local-tfidf-v6', spans: []});
        const score = (source: string, word: string, occurrence = 0) => {
            const spans = scoreInformationKeywords(source).spans.filter(span => source.slice(span.start, span.end) === word); return spans[occurrence].score;
        };
        const shapes = 'Later the ADHD group met Levy near 2013 while plain words stayed. Reading plain words again.';
        expect(score(shapes, 'ADHD')).toBeGreaterThan(score(shapes, 'near') + 0.6); expect(score(shapes, 'Levy')).toBeGreaterThan(score(shapes, 'near'));
        expect(score(shapes, '2013')).toBeGreaterThan(score(shapes, 'near')); expect(score(shapes, 'Later')).toBeLessThan(score(shapes, 'Levy'));
        expect(score(shapes, 'Reading')).toBeLessThan(score(shapes, 'stayed') + 0.5);
        expect(score(shapes, 'plain', 0)).toBeGreaterThan(score(shapes, 'plain', 1) + 0.6); expect(score(shapes, 'words', 1)).toBeLessThan(score(shapes, 'near'));
        const mixed = '预测意外度 predicts 阅读';
        expect(score(mixed, '阅读')).toBeGreaterThan(Math.log2(6)); expect(scoreInformationKeywords('我们已经可以通过这个').spans).toEqual([]);
    });
    it('caches Intl.Segmenter word instance across repeated scoring calls', () => {
        const RealSegmenter = Intl.Segmenter;
        let constructed = 0;
        const TrackedSegmenter = class extends RealSegmenter {
            constructor(locale?: string | string[], options?: Intl.SegmenterOptions) {
                super(locale, options);
                if (options?.granularity === 'word') constructed++;
            }
        };
        vi.stubGlobal('Intl', {...Intl, Segmenter: TrackedSegmenter});
        for (let i = 0; i < 20; i++) scoreInformationKeywords(`Paragraph ${i} discusses distinctive algorithms.`);
        expect(constructed).toBe(1);
    });
    it.each([true, false])('keeps emoji modifiers, flag pairs and CRLF intact and always advances (native segmentation: %s)', native => {
        if (!native) vi.stubGlobal('Intl', {...Intl, Segmenter: undefined});
        for (const cluster of ['😀', '👍🏽', '🇨🇳', '👩‍💻', 'a\u0301', '\r\n']) {
            const boundaries = informationGraphemeBoundaries(cluster + 'z');
            for (let offset = 1; offset < cluster.length; offset++) {
                expect(boundaries.has(offset), `${cluster} offset ${offset}`).toBe(false);
                expect(informationSliceEnd(cluster + 'z', 0, offset)).toBe(cluster.length);
                expect(informationSliceEnd('x' + cluster + 'z', 0, offset + 1)).toBe(1);
            }
        }
    });
    it('fallback preserves composed accents and CJK units without Intl.Segmenter', () => {
        vi.stubGlobal('Intl', {...Intl, Segmenter: undefined});
        const text = 'cafe\u0301 中文阅读 学习测试 ab-cd';
        expect(scoreInformationKeywords(text).spans.map(span => text.slice(span.start, span.end))).toEqual(['cafe\u0301', '中文', '阅读', '学习', '测试', 'ab-cd']);
        expect([...informationGraphemeBoundaries('a\u0301👩‍💻x')]).toEqual(expect.arrayContaining([0, 2, 7, 8]));
        expect(informationSliceEnd('a\u0301👩‍💻x', 0, 1)).toBe(2);
        expect(informationSliceEnd('a👩‍💻x', 0, 3)).toBe(1);
        expect(informationSliceEnd('a😀b', 0, 2)).toBe(1);
        const join = 'ab‍cd'; expect(selectInformationSpans(join, [{start: 0, end: 5, score: 1}], 'high')).toEqual([]);
    });
    it('aggregates pieces into whole words, rejects bad boundaries, and makes density a bounded paint budget', () => {
        expect(alignInformationWordSpans('Alpha beta.', [{start: 0, end: 10, score: 1}, {start: 1, end: 2, score: 3}]))
            .toEqual([{start: 0, end: 5, score: 4}, {start: 6, end: 10, score: 1}]);
        const text = 'extraordinary algorithms preserve cafe\u0301 and emoji 👩‍💻 safely';
        const spans = [...scoreInformationKeywords(text).spans, {start: 0, end: 5, score: 5}, {start: 5, end: 13, score: 5},
            {start: -1, end: 3, score: 10}, {start: 0.5, end: 3, score: 10}, {start: 0, end: 0, score: 2},
            {start: 0, end: 999, score: 2}, {start: 0, end: 2, score: Infinity}, {start: 38, end: 39, score: 999}];
        const low = selectInformationSpans(text, spans, 'low');
        expect(text.slice(low[0].start, low[0].end)).toBe('extraordinary');
        expect(selectInformationSpans(text, spans, 'high').length).toBeGreaterThanOrEqual(low.length);
        expect(selectInformationSpans('!🙂', [{start: 0, end: 1, score: 1}], 'medium')).toEqual([]);
        expect(informationSliceEnd('abc', 0, 10)).toBe(3);
        expect(informationSliceEnd('a👩‍💻x', 0, 3)).toBe(1);
        const adjacent = '中文阅读 ' + 'a '.repeat(40);
        expect(selectInformationSpans(adjacent, [{start: 0, end: 2, score: 10}, {start: 2, end: 4, score: 10}], 'high')).toEqual([{start: 0, end: 4, score: 10}]);
        const many = 'ab '.repeat(200); expect(selectInformationSpans(many, scoreInformationKeywords(many).spans, 'high')).toHaveLength(48);
    });
});

describe('read-only body collection and native mapping', () => {
    it('collects inline links and separates visible original and translated text, excluding protected and offscreen content', () => {
        const f = fixture('<nav>Navigation should stay protected.</nav><article><p id="paragraph">A long <a href="/next">inline linked</a> <b>paragraph</b> for reading.<br>Second readable paragraph fragment.<span class="fluent-read-bilingual-content" data-fr-translation-owned="true">这是独立分析的译文段落，保留原文结构。</span><i hidden>Hidden long paragraph.</i><i inert>Inert long paragraph.</i><i aria-hidden="true">Aria hidden long paragraph.</i><i style="display:none">Invisible long paragraph.</i><i style="visibility:hidden">Invisible paragraph.</i><i style="visibility:collapse">Collapsed paragraph.</i><code>Protected long code text.</code><math>Protected mathematical text.</math><span class="katex">Katex formula text.</span><span class="MathJax">MathJax formula text.</span><span class="mwe-math-element">Wiki math text.</span><div role="navigation">Role navigation text.</div><input value="editor"><span translate="no">Protected long translation.</span><button>Button protected text.</button><span contenteditable>Editor long text.</span><span data-fluent-read-ui>Extension interface text.</span><span data-fluentread-pdf-decoration>PDF decoration text.</span><span id="fluent-read-badge">Badge text.</span><!-- comment --></p><p data-top="1500">A distant paragraph beyond the scanning band.</p><p data-top="-1000">A distant preceding paragraph.</p></article>');
        const before = f.document.body.innerHTML; const scan = collect(f);
        expect(scan.paragraphs.map(p => p.text)).toEqual(['A long inline linked paragraph for reading.', 'Second readable paragraph fragment.', '这是独立分析的译文段落，保留原文结构。']);
        const paragraph = scan.paragraphs[0];
        expect(informationRangeFragments(f.document, paragraph, [{start: 7, end: 32, score: 1}]).map(({range}) => range.toString()).join('')).toBe(paragraph.text.slice(7, 32));
        expect(f.document.body.innerHTML).toBe(before);
        expect(isInformationParagraphCurrent(paragraph)).toBe(true);
        paragraph.runs[0].node.replaceWith(paragraph.runs[0].node.cloneNode());
        expect(isInformationParagraphCurrent(paragraph)).toBe(false);
        expect(informationRangeFragments(f.document, paragraph, [{start: 0, end: 4, score: 1}])).toEqual([]);
    });
    it('streams long blocks completely across grapheme-safe chunks with bounded run arrays', () => {
        const text = 'A'.repeat(2399) + '👩‍💻' + 'B'.repeat(5300);
        const f = fixture(`<p>${text}</p><p>${'<i>inline </i>'.repeat(150)}</p>`);
        const scan = collect(f); const chunks = scan.paragraphs.filter(p => p.text.includes('A') || p.text.includes('B'));
        expect(chunks.map(p => p.text).join('')).toBe(text);
        expect(chunks.every(p => p.text.length <= 2400)).toBe(true);
        expect(scan.paragraphs.every(p => p.runs.length <= 96)).toBe(true);
        const short = fixture(''); expect(collect(short).paragraphs).toEqual([]);
        Object.defineProperty(short.document, 'body', {value: null});
        expect(collect(short).paragraphs).toEqual([]);
        const inline = fixture('<span>A readable standalone inline scope.</span>');
        Object.defineProperty(inline.document, 'body', {value: inline.document.querySelector('span')});
        expect(collect(inline).paragraphs[0].text).toBe('A readable standalone inline scope.');
    });
    it('deduplicates discovered root handles when the translation resolver reuses a root during handoff', () => {
        const f = fixture('<article><span id="first"></span><span id="alias"></span></article>');
        const host = f.document.querySelector('#first')!, root = host.attachShadow({mode: 'closed'});
        root.innerHTML = '<p>Shared translated readable paragraph contents.</p>';
        const scan = collect(f, element => element.id === 'first' || element.id === 'alias' ? root : undefined);
        expect(scan.roots).toEqual([f.document, root]);
        expect(scan.paragraphs.every(paragraph => paragraph.root === root && paragraph.text === 'Shared translated readable paragraph contents.')).toBe(true);
        expect(scan.paragraphs.length).toBeGreaterThan(0);
    });
    it('reads registered closed translation text only while attached, and discovers open roots and slot projection', () => {
        const f = fixture('<article><span id="closed" class="fluent-read-single-slot" data-fr-translation-owned="true" translate="no">Original preserved hidden text.</span><span id="open"></span><span id="projection"></span></article>');
        const closed = f.document.querySelector('#closed')!; const root = closed.attachShadow({mode: 'closed'});
        root.innerHTML = '<span data-fr-translation-owned="true" translate="no">Visible translated paragraph contents.</span>';
        registerVisibleTranslationRoot(closed, root);
        const open = f.document.querySelector('#open')!.attachShadow({mode: 'open'}); open.innerHTML = '<p>Open shadow readable paragraph contents.</p>';
        const projection = f.document.querySelector('#projection')!.attachShadow({mode: 'open'}); projection.innerHTML = '<slot></slot>';
        const projected = f.document.createTextNode('Projected slot readable paragraph contents.'); f.document.querySelector('#projection')!.appendChild(projected);
        Object.assign(projection.querySelector('slot')!, {assignedNodes: () => [projected]});
        expect(closed.shadowRoot).toBeNull();
        expect(readVisibleTranslationRoot(f.document.querySelector('#open')!)).toBeUndefined();
        const scan = collect(f, readVisibleTranslationRoot);
        expect(scan.paragraphs.map(p => p.text)).toEqual(['Visible translated paragraph contents.', 'Open shadow readable paragraph contents.', 'Projected slot readable paragraph contents.']);
        expect(scan.roots).toContain(root);
        closed.remove(); expect(readVisibleTranslationRoot(closed)).toBeUndefined();
        expect(isInformationParagraphCurrent(scan.paragraphs[0])).toBe(false);
    });
    it('permits short controlled translation slots without including short host UI, preserves source and paints zero stop words', async () => {
        const f = fixture('<p>Bright idea.</p><span class="fluent-read-bilingual-content" data-fr-translation-owned="true">Bright idea.</span><span id="closed-one" class="fluent-read-single-slot" data-fr-translation-owned="true" translate="no">Original source one.</span><span id="closed-two" class="fluent-read-single-slot" data-fr-translation-owned="true" translate="no">Original source two.</span>');
        for (const [id, text] of [['closed-one', 'Bright idea.'], ['closed-two', 'the and']]) {
            const host = f.document.getElementById(id)!; const root = host.attachShadow({mode: 'closed'}); root.innerHTML = `<span data-fr-translation-owned="true" translate="no">${text}</span>`; registerVisibleTranslationRoot(host, root);
        }
        const original = f.document.body.innerHTML;
        expect(collect(f, readVisibleTranslationRoot).paragraphs.map(p => p.text)).toEqual(['Bright idea.', 'the and']);
        const controller = installInformationHighlight(f.document, {...defaults}, {readTranslationRoot: readVisibleTranslationRoot});
        controller.setEnabled(true); await f.settle(); expect(controller.getState()).toMatchObject({phase: 'active', processedParagraphs: 2, highlightedSpans: 1});
        expect(f.painted()).toEqual(['Bright']); expect(f.document.body.innerHTML).toBe(original);
        const removed = f.document.getElementById('closed-one')!; removed.remove(); f.mutate(f.document.body, 'childList', [], [removed]); await f.settle();
        expect(controller.getState()).toMatchObject({processedParagraphs: 1, highlightedSpans: 0}); controller.dispose();
    });
    it('keeps PDF spaces virtual, permits positioned text-layer words and verifies changed parents, data and roots', () => {
        const f = fixture('<p data-top="700">A nearby following paragraph.</p><p data-top="-100">A nearby preceding paragraph.</p><p>short</p><p>    </p><div data-fluentread-pdf-text><span style="display:block">Original</span><span style="display:block">PDF</span><span style="display:block">words</span><span> ending</span><slot></slot></div>');
        const original = f.document.querySelector('[data-fluentread-pdf-text]')!.innerHTML;
        const scan = collect(f), paragraph = scan.paragraphs.at(-1)!;
        expect(paragraph.text).toBe('Original PDF words ending');
        expect(informationRangeFragments(f.document, paragraph, [{start: 9, end: 18, score: 1}]).map(({range}) => range.toString())).toEqual(['PDF', 'words']);
        expect(informationRangeFragments(f.document, paragraph, [{start: 2, end: 3, score: 1}]).map(({range}) => range.toString())).toEqual(['i']);
        expect(f.document.querySelector('[data-fluentread-pdf-text]')!.innerHTML).toBe(original);
        const run = paragraph.runs[0]; run.node.data += ' changed'; expect(isInformationParagraphCurrent(paragraph)).toBe(false); run.node.data = run.data;
        f.document.querySelector('p')!.append(run.node); expect(isInformationParagraphCurrent(paragraph)).toBe(false);
        run.parent.appendChild(run.node); expect(isInformationParagraphCurrent({...paragraph, root: f.document.querySelector('slot')!.attachShadow({mode: 'open'})})).toBe(false);
        expect(informationSliceEnd('abc\u0301x', 0, 3)).toBe(2);
    });
    it('reads a line-laid PDF translation as one paragraph, spacing Latin line breaks but not CJK ones', () => {
        const f = fixture('<p data-fluentread-pdf-lines><span style="display:block">Translated</span><span style="display:block">paragraphs</span><span style="display:block">保持可读的</span><span style="display:block">科学词汇，</span><span style="display:block">and stay whole.</span></p>');
        const before = f.document.body.innerHTML, paragraph = collect(f).paragraphs.at(-1)!;
        expect(paragraph.text).toBe('Translated paragraphs 保持可读的科学词汇， and stay whole.');
        expect(informationRangeFragments(f.document, paragraph, [{start: 11, end: 21, score: 1}]).map(({range}) => range.toString())).toEqual(['paragraphs']);
        expect(f.document.body.innerHTML).toBe(before);
    });
});

describe('page-owned pure-local TF-IDF scoring, paint and interaction', () => {
    it('only opens an opted-in translation for a trusted click on a current painted word, supporting caret fast-path and 1.5px edge padding', async () => {
        const f = fixture('<article><p id="paragraph">The extraordinary algorithm preserves original paragraphs and <a href="/next">unusual vocabulary</a> <label for="x">extraordinary</label> <span role="tab">extraordinary</span>.</p></article>');
        const register = vi.spyOn(f.document, 'addEventListener');
        const translateRange = vi.fn();
        const controller = installInformationHighlight(f.document, defaults, {translateRange});
        controller.setEnabled(true);
        await f.settle();
        const target = f.document.querySelector('#paragraph')!;
        const pointerDown = (overrides: Record<string, unknown> = {}) => {
            const listener = register.mock.calls.find(([name]) => name === 'pointerdown')?.[1] as EventListener | undefined;
            listener?.({isTrusted: true, button: 0, clientX: 50, clientY: 25, ...overrides} as unknown as Event);
        };
        const click = (overrides: Record<string, unknown> = {}) => {
            const listener = register.mock.calls.find(([name]) => name === 'click')?.[1] as EventListener | undefined;
            const event = {isTrusted: true, button: 0, detail: 1, clientX: 50, clientY: 25, composedPath: () => [target],
                preventDefault: vi.fn(), ...overrides};
            listener?.(event as unknown as Event);
            expect(event.preventDefault).not.toHaveBeenCalled();
        };
        click();
        expect(translateRange).not.toHaveBeenCalled();
        controller.updatePreferences({...defaults, clickToTranslate: true});
        for (const ignored of [
            {isTrusted: false}, {defaultPrevented: true}, {button: 2}, {detail: 2},
            {ctrlKey: true}, {altKey: true}, {metaKey: true}, {shiftKey: true},
            {clientX: 0}, {clientX: 999}, {clientY: 10}, {clientY: 60},
            {composedPath: () => [f.document]},
            {composedPath: () => [target.querySelector('a')!, target]},
            {composedPath: () => [target.querySelector('label')!, target]},
            {composedPath: () => [target.querySelector('[role="tab"]')!, target]},
        ]) click(ignored);
        // 拖拽超阈值（>6px）后的 click 不触发划词；非主键/不可信 pointerdown 清除记录，轻点抖动（<=6px）照常触发
        pointerDown({clientX: 40, clientY: 25});
        click({clientX: 50, clientY: 25});
        expect(translateRange).not.toHaveBeenCalled();
        pointerDown({isTrusted: false, clientX: 0, clientY: 0});
        pointerDown({button: 2, clientX: 0, clientY: 0});
        let selectionCollapsed = false;
        Object.defineProperty(f.document, 'getSelection', {configurable: true, value: () => ({isCollapsed: selectionCollapsed})});
        click();
        expect(translateRange).not.toHaveBeenCalled();
        selectionCollapsed = true;
        // 1) 回退扫描命中 + 1.5px 边界容差命中（extraordinary 在 [40, 170) x [20, 40)），轻点小位移允许通过
        pointerDown({clientX: 41, clientY: 25});
        click({clientX: 39, clientY: 25});
        expect(translateRange).toHaveBeenCalledTimes(1);
        expect(translateRange.mock.calls[0][0].toString()).toBe('extraordinary');
        // 2) caretPositionFromPoint O(1) 快路径命中与空返回回退
        const textNode = target.firstChild as Text;
        (f.document as unknown as Record<string, unknown>).caretPositionFromPoint = vi.fn()
            .mockReturnValueOnce({offsetNode: textNode})
            .mockReturnValueOnce({offsetNode: textNode})
            .mockReturnValueOnce(null);
        click({clientX: 50, clientY: 25});
        click({clientX: 39, clientY: 25});
        click({clientX: 50, clientY: 25});
        expect(translateRange).toHaveBeenCalledTimes(4);
        delete (f.document as unknown as Record<string, unknown>).caretPositionFromPoint;
        // 3) caretRangeFromPoint O(1) 快路径命中与空返回回退
        (f.document as unknown as Record<string, unknown>).caretRangeFromPoint = vi.fn()
            .mockReturnValueOnce({startContainer: textNode})
            .mockReturnValueOnce(null);
        click({clientX: 50, clientY: 25});
        click({clientX: 50, clientY: 25});
        expect(translateRange).toHaveBeenCalledTimes(6);
        delete (f.document as unknown as Record<string, unknown>).caretRangeFromPoint;

        const paintedRange = [...f.registry.values()].flatMap(paint => [...paint]).find(range => range.toString() === 'extraordinary')!;
        const savedStart = paintedRange.startOffset;
        paintedRange.setStart(paintedRange.startContainer, savedStart + 1);
        click();
        paintedRange.setStart(paintedRange.startContainer, savedStart);
        (target.firstChild as Text).data = 'The extraordinary phrase changed just before the click. ';
        click();
        controller.dispose();
        click();
        expect(translateRange).toHaveBeenCalledTimes(6);
    });

    it('translates the whole highlighted word from either inline fragment and rejects an intervening mutation', async () => {
        const f = fixture('<article><p id="paragraph">The extra<em>ordinary</em> algorithm preserves original paragraphs.</p></article>');
        const register = vi.spyOn(f.document, 'addEventListener');
        const translateRange = vi.fn();
        const controller = installInformationHighlight(f.document, {...defaults, clickToTranslate: true}, {translateRange});
        controller.setEnabled(true);
        await f.settle();
        const paragraph = f.document.querySelector('#paragraph')!;
        const inline = paragraph.querySelector('em')!;
        const listener = register.mock.calls.find(([name]) => name === 'click')![1] as EventListener;
        const click = (target: Element, clientX: number) => listener({
            isTrusted: true, button: 0, detail: 1, clientX, clientY: 25, composedPath: () => [target],
        } as unknown as Event);
        click(paragraph, 50);
        click(inline, 20);
        expect(translateRange.mock.calls.map(([range]) => range.toString())).toEqual(['extraordinary', 'extraordinary']);

        const shadowHost = f.document.createElement('div');
        f.document.body.append(shadowHost);
        const other = shadowHost.attachShadow({mode: 'open'}).appendChild(f.document.createElement('span'));
        click(other, 20);
        expect(translateRange).toHaveBeenCalledTimes(2);

        const first = [...f.registry.values()].flatMap(paint => [...paint]).find(range => range.toString() === 'extra')!;
        const last = [...f.registry.values()].flatMap(paint => [...paint]).find(range => range.toString() === 'ordinary')!;
        const start = first.startOffset;
        first.setStart(first.startContainer, start + 1);
        click(inline, 20);
        expect(translateRange).toHaveBeenCalledTimes(2);
        first.setStart(first.startContainer, start);
        const end = last.endOffset;
        last.setEnd(last.endContainer, end - 1);
        click(paragraph, 50);
        expect(translateRange).toHaveBeenCalledTimes(2);
        last.setEnd(last.endContainer, end);

        const hidden = f.document.createElement('span');
        hidden.hidden = true;
        hidden.textContent = 'unpainted';
        inline.before(hidden);
        click(inline, 20);
        expect(translateRange).toHaveBeenCalledTimes(2);
        controller.dispose();
    });

    it('redraws split paragraphs sharing one Text node without retaining ranges from another slice', async () => {
        const text = 'Extraordinary scientific vocabulary preserves algorithmic information. '.repeat(80), f = fixture(`<p>${text}</p>`);
        const controller = installInformationHighlight(f.document, {...defaults, density: 'low'}, {}); controller.setEnabled(true); await f.settle(); expect(controller.getState().processedParagraphs).toBeGreaterThan(1);
        // 缩短共享同一 Text 节点的长段：首片先被替换（同节点仍有其余切片保留在 runOwners），尾片随后被 sweep 清除。
        const node = f.document.querySelector('p')!.firstChild as Text;
        node.data = 'Extraordinary scientific vocabulary preserves algorithmic information.';
        f.mutate(node); await f.settle(); expect(controller.getState().processedParagraphs).toBe(1);
        node.data = text; f.mutate(node); await f.settle();
        controller.updatePreferences({...defaults, density: 'high'}); await f.settle();
        const fresh = fixture(`<p>${text}</p>`), expected = installInformationHighlight(fresh.document, {...defaults, density: 'high'}, {}); expected.setEnabled(true); await fresh.settle();
        expect(f.painted().sort()).toEqual(fresh.painted().sort()); controller.dispose(); expected.dispose();
    });
    it('does not finish the last paragraph as active after cancellation during its rendering-budget yield', async () => {
        const f = fixture(); f.slow(); const controller = installInformationHighlight(f.document, {...defaults}, {}); controller.setEnabled(true); vi.advanceTimersByTime(180);
        for (let i = 0; i < 200 && controller.getState().processedParagraphs === 0; i++) await f.flush();
        expect(controller.getState().processedParagraphs).toBe(1); expect(f.frames.size).toBe(1); controller.dispose(); await f.flush();
        expect(controller.getState().enabled).toBe(false); expect(f.painted()).toEqual([]); expect(f.frames.size).toBe(0);
    });
    it('paints heatmap score levels with monotonic density, reuses extraction cache and supports legacy styles', async () => {
        const f = fixture('<article><p>people things making stories questions researchers studied arbitrary mechanisms WebGPU ADHD 2026 quokka zymurgy fjords zephyrs brumal backpropagation quantization shader</p></article>'), before = f.document.body.innerHTML;
        const nodes = [...f.document.querySelectorAll('p')].map(paragraph => paragraph.firstChild);
        const preferences = {...defaultPreferences, style: 'heatmap' as const};
        const controller = installInformationHighlight(f.document, {...preferences, density: 'low'}, {});
        const populated = () => [...f.registry].filter(([name, paint]) => name.startsWith(INFORMATION_HIGHLIGHT_NAME) && paint.size > 0);
        controller.setEnabled(true); await f.settle(); const low = f.painted();
        controller.updatePreferences({...preferences, density: 'medium'}); await f.settle(); const medium = f.painted();
        controller.updatePreferences({...preferences, density: 'high'}); await f.settle(); const high = f.painted();
        expect(low.length).toBeLessThan(medium.length); expect(medium.length).toBeLessThan(high.length);
        expect(low.every(term => medium.includes(term))).toBe(true); expect(medium.every(term => high.includes(term))).toBe(true);
        expect(populated().length).toBeGreaterThanOrEqual(3);
        const ranges = populated().flatMap(([, paint]) => [...paint]); expect(new Set(ranges).size).toBe(ranges.length);
        const style = f.document.querySelector('[data-fr-information-highlight-style]')!;
        const firstRules = style.textContent, originalPaints = new Map(populated());
        controller.updatePreferences({...preferences, density: 'high', color: 'violet'}); await f.settle();
        expect(style.textContent).not.toBe(firstRules); expect(f.painted()).toEqual(high);
        const violetRules = style.textContent!; expect(violetRules).toContain('/ 0.5)');
        controller.updatePreferences({...preferences, density: 'high', color: 'violet', intensity: 'strong'});
        expect(style.textContent).toContain('/ 0.74)'); expect(style.textContent).not.toBe(violetRules); expect(f.painted()).toEqual(high); expect(controller.getState().phase).toBe('active');
        controller.updatePreferences({...preferences, density: 'high', color: 'violet', intensity: 'soft'}); expect(style.textContent).toContain('/ 0.3)'); expect(f.painted()).toEqual(high);
        for (const [name, paint] of originalPaints) expect(f.registry.get(name)).toBe(paint);
        controller.updatePreferences({...preferences, density: 'high', style: 'underline'}); await f.settle();
        expect(populated()).toHaveLength(1); expect(populated()[0][0]).toBe(INFORMATION_HIGHLIGHT_NAME);
        expect(style.textContent).toContain('text-decoration-line: underline'); expect(f.painted().length).toBeLessThan(high.length);
        controller.updatePreferences({...preferences, density: 'high', style: 'background'}); await f.settle();
        expect(populated()).toHaveLength(1); expect(style.textContent).toContain('background-color');
        controller.updatePreferences({...preferences, density: 'high'}); await f.settle();
        expect(f.painted()).toEqual(high);
        expect(f.document.body.innerHTML).toBe(before); expect(nodes.every(node => node?.isConnected)).toBe(true);
        controller.setEnabled(false); expect(f.painted()).toEqual([]); controller.dispose();
    });
    it('keeps heatmap ranges read-only in shadow roots and PDF text layers and preserves every later registry owner', async () => {
        const f = fixture('<article><p>alpha bravo charlie delta epsilon zeta theta iota</p><span id="shadow"></span></article><div data-fluentread-pdf-text><span style="display:block">Original</span><span style="display:block">PDF</span><span style="display:block">words</span><span> ending</span></div>');
        const shadowHost = f.document.querySelector('#shadow')!, shadow = shadowHost.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p>alpha bravo charlie delta epsilon zeta theta iota</p>';
        const body = f.document.body.innerHTML, pdf = f.document.querySelector('[data-fluentread-pdf-text]')!, pdfBefore = pdf.innerHTML;
        const pdfNodes = [...pdf.querySelectorAll('span')].map(span => span.firstChild), shadowNodes = [...shadow.querySelectorAll('p')].map(p => p.firstChild);
        const foreign = new Set<Range>(); f.registry.set('host-search', foreign);
        const controller = installInformationHighlight(f.document, {...defaultPreferences, style: 'heatmap', density: 'high'}, {});
        controller.setEnabled(true); await f.settle();
        const paints = [...f.registry].filter(([name, paint]) => name.startsWith(INFORMATION_HIGHLIGHT_NAME) && paint.size > 0);
        expect(paints.length).toBeGreaterThanOrEqual(2); expect(f.painted()).toEqual(expect.arrayContaining(['Original', 'PDF', 'words', 'ending']));
        expect(f.document.body.innerHTML).toBe(body); expect(pdf.innerHTML).toBe(pdfBefore);
        expect(pdfNodes.every(node => node?.isConnected && pdf.contains(node))).toBe(true); expect(shadowNodes.every(node => node?.isConnected && shadow.contains(node))).toBe(true);
        expect(shadow.querySelector('[data-fr-information-highlight-style]')?.textContent).toBe(f.document.querySelector('[data-fr-information-highlight-style]')?.textContent);
        shadowHost.remove(); f.mutate(f.document.querySelector('article')!, 'childList', [], [shadowHost]); await f.settle();
        expect(shadow.querySelector('style')).toBeNull();
        const laterOwners = new Map(paints.slice(0, 2).map(([name, paint]) => [name, new Set([...paint].slice(0, 1))]));
        for (const [name, later] of laterOwners) f.registry.set(name, later);
        controller.dispose();
        for (const [name, later] of laterOwners) {expect(f.registry.get(name)).toBe(later); expect(later.size).toBe(1);}
        expect(f.registry.get('host-search')).toBe(foreign); expect(f.registry.size).toBe(laterOwners.size + 1);
        expect(f.document.querySelector('[data-fr-information-highlight-style]')).toBeNull();
    });
    it('applies one page range cap across all heatmap buckets and clears every owned bucket on disable', async () => {
        const paragraph = '<p>' + Array.from({length: 80}, (_, index) => `<i>word${String(index).padStart(2, '0')} </i>`).join('') + '</p>';
        const f = fixture(`<article>${paragraph.repeat(70)}</article>`), before = f.document.body.innerHTML;
        const controller = installInformationHighlight(f.document, {...defaultPreferences, style: 'heatmap', density: 'high'}, {});
        controller.setEnabled(true); await f.settle();
        const paints = [...f.registry].filter(([name]) => name.startsWith(INFORMATION_HIGHLIGHT_NAME));
        expect(paints.filter(([, paint]) => paint.size > 0).length).toBeGreaterThanOrEqual(2);
        const rangeCount = paints.reduce((total, [, paint]) => total + paint.size, 0);
        expect(rangeCount).toBeLessThanOrEqual(4096); expect(rangeCount).toBeGreaterThan(3500);
        expect(controller.getState()).toMatchObject({phase: 'error', errorCode: 'INFORMATION_HIGHLIGHT_PAGE_LIMIT'});
        expect(controller.getState().queuedParagraphs).toBeGreaterThan(0);
        expect(f.document.body.innerHTML).toBe(before); controller.setEnabled(false);
        expect(f.painted()).toEqual([]); expect([...f.registry.keys()].some(name => name.startsWith(INFORMATION_HIGHLIGHT_NAME))).toBe(false); controller.dispose();
    });
    it('keeps unchanged paragraphs painted across scroll and bilingual translation events without flashing', async () => {
        const f = fixture('<article><p id="near">alpha bravo charlie delta echo foxtrot</p><p id="far" data-top="700">golf hotel india juliet kilo lima</p></article>');
        for (const style of ['heatmap', 'background'] as const) {
            const controller = installInformationHighlight(f.document, {...defaultPreferences, style, density: 'high'}, {});
            const ranges = () => [...f.registry].filter(([name]) => name.startsWith(INFORMATION_HIGHLIGHT_NAME)).flatMap(([, paint]) => [...paint]);
            controller.setEnabled(true); await f.settle(); const first = ranges(), spans = controller.getState().highlightedSpans;
            const isFar = (range: Range) => 'golf hotel india juliet kilo lima'.includes(String(range)), isNear = (range: Range) => 'alpha bravo charlie delta echo foxtrot'.includes(String(range));
            expect(first.some(isFar)).toBe(true); expect(first.some(isNear)).toBe(true);
            // 双语译文事件走非破坏性 rescan，立即保持原绘制对象零闪烁。
            for (const eventName of ['fluentread-shadow-root-attached', 'fluentread-translation-started', 'fluentread-translation-ended']) {
                f.document.dispatchEvent(new f.window.Event(eventName));
                expect(ranges()).toEqual(first);
                await f.settle();
                expect(new Set(ranges())).toEqual(new Set(first));
            }
            f.document.dispatchEvent(new f.window.Event('scroll')); expect(ranges()).toEqual(first); expect(controller.getState().phase).toBe('paused');
            vi.advanceTimersByTime(180); expect(ranges()).toEqual(first); await f.settle();
            expect(new Set(ranges())).toEqual(new Set(first));
            expect(controller.getState()).toMatchObject({phase: 'active', highlightedSpans: spans, processedParagraphs: 2});
            f.document.querySelector('#far')!.setAttribute('data-top', '5000'); f.document.dispatchEvent(new f.window.Event('scroll')); await f.settle();
            const kept = ranges(); expect(kept.length).toBeGreaterThan(0); expect(kept.every(range => first.includes(range))).toBe(true);
            expect(kept.some(isFar)).toBe(false); expect(kept).toEqual(first.filter(isNear));
            f.document.querySelector('#far')!.setAttribute('data-top', '700'); f.document.dispatchEvent(new f.window.Event('scroll')); await f.settle();
            expect(ranges().some(isFar)).toBe(true); expect(ranges().filter(range => first.includes(range))).toEqual(kept);
            const near = f.document.querySelector('#near')!; near.firstChild!.textContent = 'mike november oscar papa quebec romeo'; f.mutate(near.firstChild!);
            expect(ranges().some(isFar)).toBe(true); await f.settle(); expect(ranges().some(isFar)).toBe(true); expect(ranges().some(range => 'mike november oscar papa quebec romeo'.includes(String(range)))).toBe(true); expect(ranges().some(isNear)).toBe(false);
            near.firstChild!.textContent = 'alpha bravo charlie delta echo foxtrot'; controller.dispose(); expect(f.registry.size).toBe(0);
        }
    });
    it('supports full-document seedTexts corpus (capped at 512) to suppress ubiquitous boilerplate on page 1', async () => {
        const f = fixture('<article><p>ubiquitousboilerplate appears with quokkaterminology in this short note.</p></article>');
        const seeds = ['', '   ', ...Array.from({length: 520}, (_, i) => `ubiquitousboilerplate note ${i} about topic${i}detail`)];
        const controller = installInformationHighlight(f.document, {...defaults, style: 'background', density: 'low'}, {seedTexts: () => seeds});
        controller.setEnabled(true); await f.settle();
        const painted = f.painted();
        expect(painted).toContain('quokkaterminology');
        expect(painted).not.toContain('ubiquitousboilerplate');
        controller.refresh(); await f.settle();
        expect(f.painted()).toContain('quokkaterminology');
        controller.dispose();
    });
    it('replaces a kept paragraph whose visible text changed without a mutation record instead of stacking stale ranges', async () => {
        const f = fixture('<article><p>alpha bravo charlie delta <b id="tail">echo foxtrot golf</b></p></article>');
        const controller = installInformationHighlight(f.document, {...defaultPreferences, density: 'high'}, {});
        controller.setEnabled(true); await f.settle(); expect(f.painted()).toEqual(expect.arrayContaining(['alpha', 'golf']));
        (f.document.querySelector('#tail') as HTMLElement).style.visibility = 'hidden';
        f.document.dispatchEvent(new f.window.Event('scroll')); await f.settle();
        expect(f.painted().sort()).toEqual(['alpha', 'bravo', 'charlie', 'delta']); expect(controller.getState().highlightedSpans).toBe(4);
        controller.dispose(); expect(f.registry.size).toBe(0);
    });
    it('bounds repeated paragraph work with single-pass extraction cache and zero redundant segmentations on refresh/density changes', async () => {
        const f = fixture('<article>' + '<p>Distinctive algorithm improves readable paragraph metrics.</p>'.repeat(100) + '</article>');
        const register = vi.spyOn(f.registry, 'set'), segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
        const controller = installInformationHighlight(f.document, {...defaults}, {});
        controller.setEnabled(true); vi.advanceTimersByTime(180);
        let frames = 0;
        for (let i = 0; i < 300 && (f.frames.size || controller.getState().phase !== 'active'); i++) {frames += f.frames.size; await f.flush();}
        expect({registrations: register.mock.calls.length, segmentations: segment.mock.calls.length}).toEqual({registrations: 1, segmentations: 1});
        expect(frames).toBeLessThan(25); expect(controller.getState().processedParagraphs).toBe(100);
        const painted = f.painted(); controller.refresh(); await f.settle(); expect(segment).toHaveBeenCalledTimes(1); expect(f.painted()).toEqual(painted);
        controller.updatePreferences({...defaults, density: 'low'}); await f.settle(); expect(segment).toHaveBeenCalledTimes(1);
        controller.updatePreferences({...defaults}); await f.settle(); expect(segment).toHaveBeenCalledTimes(1);
        controller.dispose(); register.mockRestore(); segment.mockRestore();
    });
    it('keeps screenshot caret and editor/code/form updates from interrupting reading, then rescans eligibility, body styles and controlled translation text', async () => {
        const f = fixture('<article><p>Scientific original paragraphs preserve readable vocabulary.</p><span class="fluent-read-single-slot" data-fr-translation-owned="true"></span></article>'
            + '<div id="editor" contenteditable="true"><p>Editable scientific paragraphs should initially be excluded.</p></div>'
            + '<pre><code id="code">const protectedScientificVocabulary = true;</code></pre>'
            + '<form><p id="form-label">Form interface vocabulary should never start analysis.</p><textarea>Protected control scientific vocabulary.</textarea></form>');
        const host = f.document.querySelector('span')!, root = host.attachShadow({mode: 'closed'});
        root.innerHTML = '<p translate="no">Translated scientific paragraphs remain independently readable.</p>'; registerVisibleTranslationRoot(host, root);
        const controller = installInformationHighlight(f.document, {...defaults}, {readTranslationRoot: readVisibleTranslationRoot});
        const attribute = (target: Element, name: string, oldValue: string | null) => f.observers.find(entry => entry.root === target.getRootNode())!.callback([
            {target, type: 'attributes', attributeName: name, oldValue} as unknown as MutationRecord,
        ], {} as MutationObserver);
        controller.setEnabled(true); await f.settle(); expect(controller.getState().processedParagraphs).toBe(2);
        const painted = f.painted(), editor = f.document.getElementById('editor')!, editorText = editor.querySelector('p')!.firstChild as Text;
        editor.setAttribute('style', 'caret-color: transparent !important'); attribute(editor, 'style', null);
        editor.removeAttribute('style'); attribute(editor, 'style', 'caret-color: transparent !important');
        editorText.data = 'Former editable scientific vocabulary becomes readable after eligibility changes.'; f.mutate(editorText);
        const added = f.document.createElement('p'); added.textContent = 'Additional editor scientific vocabulary.'; editor.append(added); f.mutate(editor, 'childList', [added]);
        added.remove(); f.mutate(editor, 'childList', [], [added]);
        for (const selector of ['#code', '#form-label', 'textarea']) {
            const element = f.document.querySelector(selector)!; element.setAttribute('style', 'color: blue'); attribute(element, 'style', null);
            const text = element.firstChild as Text; text.data += ' Changed interface text.'; f.mutate(text);
            const child = f.document.createTextNode(' More interface text.'); element.append(child); f.mutate(element, 'childList', [child]);
        }
        await f.settle(); expect(f.painted()).toEqual(painted);
        expect(controller.getState().phase).toBe('active'); expect(f.frames.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
        editor.removeAttribute('contenteditable'); attribute(editor, 'contenteditable', 'true');
        expect(controller.getState().phase).toBe('paused'); expect(f.painted()).toEqual(painted);
        await f.settle(); expect(controller.getState().processedParagraphs).toBe(3);
        editor.setAttribute('contenteditable', 'true'); attribute(editor, 'contenteditable', null); await f.settle(); expect(controller.getState().processedParagraphs).toBe(2);
        editor.setAttribute('contenteditable', 'false'); attribute(editor, 'contenteditable', 'true'); await f.settle(); expect(controller.getState().processedParagraphs).toBe(3);
        f.document.body.setAttribute('class', 'reader-theme'); attribute(f.document.body, 'class', null); expect(controller.getState().phase).toBe('paused'); await f.settle();
        f.document.body.setAttribute('style', 'font-size: 22px'); attribute(f.document.body, 'style', null); expect(controller.getState().phase).toBe('paused'); await f.settle();
        const translated = root.querySelector('p')!.firstChild as Text; translated.data += ' Meaningful updated translation.'; f.mutate(translated); await f.settle();
        expect(controller.getState().processedParagraphs).toBe(3);
        f.mutate(f.document, 'childList', [f.document.createComment('document lifecycle marker')]); expect(controller.getState().phase).toBe('paused'); controller.dispose();
    });
    it('ignores redundant framework style writes and duplicate state notifications while invalidating real attribute changes', async () => {
        const f = fixture(), changed = vi.fn();
        const controller = installInformationHighlight(f.document, {...defaults}, {changed});
        controller.setEnabled(true); await f.settle();
        expect(f.observers[0].options?.attributeOldValue).toBe(true);
        const paragraph = f.document.querySelector('p')!;
        paragraph.setAttribute('style', '--pdf-page-width: 600px');
        const attribute = (oldValue: string) => f.observers[0].callback([{target: paragraph, type: 'attributes', attributeName: 'style', oldValue} as unknown as MutationRecord], {} as MutationObserver);
        const count = changed.mock.calls.length;
        attribute(paragraph.getAttribute('style')!); controller.updatePreferences({...defaults});
        expect(changed).toHaveBeenCalledTimes(count); expect(controller.getState().phase).toBe('active');
        const oldValue = paragraph.getAttribute('style')!; paragraph.setAttribute('style', '--pdf-page-width: 620px'); attribute(oldValue);
        expect(controller.getState().phase).toBe('paused'); expect(f.painted()).toEqual(['extraordinary', 'paragraphs']);
        const paused = changed.mock.calls.length;
        for (let i = 0; i < 20; i++) attribute(paragraph.getAttribute('style')!);
        expect(changed).toHaveBeenCalledTimes(paused);
        await f.settle(); expect(controller.getState().phase).toBe('active'); expect(f.painted().length).toBeGreaterThan(0); controller.dispose();
    });
    it('starts only on explicit enable, coalesces settling, updates paint styles without host mutation and releases all owned resources', async () => {
        const f = fixture(), changed = vi.fn(); const before = f.document.body.innerHTML;
        const foreign = new Set<Range>(); f.registry.set('host-search', foreign);
        const controller = installInformationHighlight(f.document, {...defaults}, {changed});
        expect(controller.getState().enabled).toBe(false); expect(f.observers).toHaveLength(0);
        controller.setEnabled(true); controller.setEnabled(true);
        vi.advanceTimersByTime(0); expect(f.frames.size).toBe(1);
        f.document.dispatchEvent(new f.window.Event('scroll')); expect(f.frames.size).toBe(1);
        await f.settle(); await f.settle(); expect(controller.getState().phase).toBe('active');
        f.document.dispatchEvent(new f.window.Event('scroll')); vi.advanceTimersByTime(100); f.document.dispatchEvent(new f.window.Event('scroll'));
        vi.advanceTimersByTime(100); expect(f.frames.size).toBe(0);
        await f.settle(); expect(controller.getState()).toMatchObject({phase: 'active', processedParagraphs: 1, queuedParagraphs: 0});
        expect(f.painted().join('')).toContain('extraordinary');
        const style = f.document.querySelector('[data-fr-information-highlight-style]')!;
        controller.updatePreferences({...defaults, color: 'mint', style: 'underline'});
        expect(f.document.querySelector('[data-fr-information-highlight-style]')).toBe(style); expect(style.textContent).toContain('underline');
        expect(style.textContent).not.toMatch(/(?:opacity:|font-size|position|padding)/u);
        expect(f.document.body.innerHTML).toBe(before);
        controller.updatePreferences({...defaults, density: 'high'}); await f.settle();
        controller.setEnabled(false); expect(f.painted()).toEqual([]); expect(style.isConnected).toBe(true);
        expect(f.registry.get('host-search')).toBe(foreign); expect(f.observers.every(o => o.disconnect.mock.calls.length)).toBe(true);
        controller.setEnabled(true); await f.settle(); expect(f.document.querySelectorAll('[data-fr-information-highlight-style]')).toHaveLength(1); expect(f.document.querySelector('[data-fr-information-highlight-style]')).toBe(style);
        controller.dispose(); expect(style.isConnected).toBe(false); controller.dispose(); controller.refresh(); controller.retry(); controller.setEnabled(true);
        expect(controller.getState()).toMatchObject({enabled: false, phase: 'idle'}); expect(f.frames.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
    });
    it.each(['background', 'heatmap'] as const)('rebuilds %s paint when the same text moves between existing Text nodes without re-segmenting', async style => {
        const f = fixture('<p>Hello extraordinary <em>scientific vocabulary preserves original paragraphs.</em></p>');
        const paragraph = f.document.querySelector('p')!, first = paragraph.firstChild as Text, second = paragraph.querySelector('em')!.firstChild as Text;
        const text = paragraph.textContent;
        const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
        const controller = installInformationHighlight(f.document, {...defaults, style}, {});
        controller.setEnabled(true); await f.settle(); const words = f.painted();
        const ranges = () => [...f.registry.values()].flatMap(paint => [...paint]); const old = ranges(); expect(words.length).toBeGreaterThan(0);
        first.data = 'Hello '; second.data = 'extraordinary scientific vocabulary preserves original paragraphs.';
        expect(paragraph.textContent).toBe(text); expect(paragraph.firstChild).toBe(first); expect(paragraph.querySelector('em')!.firstChild).toBe(second);
        f.mutate(first); await f.settle(); expect(f.painted()).toEqual(words); expect(ranges().some(range => old.includes(range))).toBe(false); expect(segment).toHaveBeenCalledTimes(1);
        const restored = ranges(); f.document.dispatchEvent(new f.window.Event('scroll')); f.window.dispatchEvent(new f.window.Event('resize')); await f.settle();
        expect(ranges()).toEqual(restored); expect(segment).toHaveBeenCalledTimes(1); controller.dispose(); segment.mockRestore();
    });
    it.each(['startContainer', 'endContainer', 'startOffset', 'endOffset'] as const)('rebuilds paint after the existing Range %s changes while Text snapshots stay identical', async endpoint => {
        const f = fixture();
        const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
        const controller = installInformationHighlight(f.document, {...defaults}, {});
        controller.setEnabled(true); await f.settle(); const words = f.painted(), old = [...f.registry.get(INFORMATION_HIGHLIGHT_NAME)!];
        const range = old[0], node = range.startContainer as Text;
        if (endpoint === 'startContainer') range.setStart(f.document.createTextNode(node.data), range.startOffset);
        else if (endpoint === 'endContainer') range.setEnd(f.document.createTextNode(node.data), range.endOffset);
        else if (endpoint === 'startOffset') range.setStart(node, 0);
        else range.setEnd(node, 0);
        f.mutate(node); await f.settle(); const restored = [...f.registry.get(INFORMATION_HIGHLIGHT_NAME)!];
        expect(restored.some(item => old.includes(item))).toBe(false); expect(f.painted()).toEqual(words); expect(segment).toHaveBeenCalledTimes(1); controller.dispose(); segment.mockRestore();
    });
    it('reports missing native paint and refuses invalid owners without observers or DOM fallback', async () => {
        const f = fixture(undefined, false), before = f.document.body.innerHTML;
        const controller = installInformationHighlight(f.document, {...defaults}, {});
        expect(controller.setEnabled(true)).toMatchObject({phase: 'unsupported', errorCode: 'INFORMATION_HIGHLIGHT_NATIVE_UNSUPPORTED'});
        controller.retry(); await f.settle(); expect(f.observers).toHaveLength(0); expect(f.document.body.innerHTML).toBe(before);
        controller.setEnabled(false); controller.dispose();
        const invalid = installInformationHighlight(f.document, {...defaults}, {isCurrent: () => false});
        expect(invalid.setEnabled(true).enabled).toBe(false); invalid.dispose();
    });
    it('starts a scan within 600ms of the first request even when the page keeps scrolling', async () => {
        const f = fixture(); f.slow();
        const controller = installInformationHighlight(f.document, {...defaults}, {});
        controller.setEnabled(true);
        for (let i = 0; i < 130; i++) {vi.advanceTimersByTime(4); f.document.dispatchEvent(new f.window.Event('scroll'));}
        expect(f.frames.size).toBe(1); await f.settle(); expect(f.painted().length).toBeGreaterThan(0);
        controller.dispose();
    });
    it('culls text by its own position inside a block far taller than the reading area and paints visible text first', async () => {
        const f = fixture('<article><div id="essay" data-top="-3000" data-height="9000">'
            + '<span data-text-top="-900">Remote earlier paragraphs mention forgotten historical vocabulary.</span><br>'
            + '<span data-text-top="900">Upcoming lookahead paragraphs mention anticipated vocabulary.</span><br>'
            + '<span data-text-top="100">Visible distinctive <b data-text-top="100">algorithm</b> paragraphs stay readable.</span><br>'
            + '<span data-text-top="5000">Distant unreachable paragraphs mention concluding vocabulary.</span></div></article>');
        const controller = installInformationHighlight(f.document, {...defaults, density: 'high'}, {});
        controller.setEnabled(true); await f.settle();
        expect(f.painted()).toEqual(expect.arrayContaining(['distinctive', 'anticipated']));
        expect(f.painted()).not.toContain('historical'); expect(f.painted()).not.toContain('concluding');
        controller.dispose();
    });
    it('slows rescans down while the page keeps changing without touching the text, and speeds up again when the reader scrolls', async () => {
        const f = fixture(), controller = installInformationHighlight(f.document, {...defaults}, {});
        const body = f.document.body, restyle = (value: string) => {const oldValue = body.getAttribute('class'); body.setAttribute('class', value);
            f.observers[0].callback([{target: body, type: 'attributes', attributeName: 'class', oldValue} as unknown as MutationRecord], {} as MutationObserver);};
        const finish = async () => {for (let i = 0; i < 20; i++) await f.flush();};
        controller.setEnabled(true); await f.settle(); const painted = f.painted();
        restyle('a'); vi.advanceTimersByTime(180); expect(f.frames.size).toBe(1); await finish(); expect(controller.getState().phase).toBe('active');
        restyle('b'); vi.advanceTimersByTime(180); expect(f.frames.size).toBe(0); vi.advanceTimersByTime(180); expect(f.frames.size).toBe(1); await finish();
        restyle('c'); vi.advanceTimersByTime(719); expect(f.frames.size).toBe(0); vi.advanceTimersByTime(1); expect(f.frames.size).toBe(1); await finish();
        for (const value of ['d', 'e']) {restyle(value); vi.advanceTimersByTime(1439); expect(f.frames.size).toBe(0); vi.advanceTimersByTime(1); expect(f.frames.size).toBe(1); await finish();}
        expect(f.painted()).toEqual(painted);
        f.document.dispatchEvent(new f.window.Event('scroll')); vi.advanceTimersByTime(180); expect(f.frames.size).toBe(1); await finish();
        const text = f.document.querySelector('p')!.firstChild as Text; text.data = 'Changed scientific vocabulary offers entirely different paragraphs.'; f.mutate(text);
        vi.advanceTimersByTime(360); await finish(); expect(f.painted()).not.toEqual(painted);
        restyle('f'); vi.advanceTimersByTime(180); expect(f.frames.size).toBe(1); await finish();
        controller.dispose();
    });
    it('deepens background tints on dark pages (rgb and color(srgb)) and updates via refreshTheme without rescanning', async () => {
        const f = fixture(), controller = installInformationHighlight(f.document, {...defaults, style: 'heatmap'}, {});
        const top = () => Number(/-7\) \{ background-color: rgb\([^/]+\/ ([\d.]+)\)/u.exec(f.document.querySelector('[data-fr-information-highlight-style]')!.textContent!)![1]);
        f.document.body.setAttribute('data-color', 'rgb(230, 232, 235)'); controller.setEnabled(true); await f.settle();
        expect(top()).toBe(informationHighlightOpacity('heatmap', 7, 'standard', true));
        // refreshTheme 未变化时为幂等空操作；切换到浅色 color(srgb) 立即更新样式表而不触发重扫。
        controller.refreshTheme();
        expect(top()).toBe(informationHighlightOpacity('heatmap', 7, 'standard', true));
        f.document.body.setAttribute('data-color', 'color(srgb 0.1 0.1 0.1)');
        controller.refreshTheme();
        expect(top()).toBe(0.5);
        expect(f.frames.size).toBe(0);
        // color(srgb) 浅字（深色页）同样准确识别。
        f.document.body.setAttribute('data-color', 'color(srgb 0.92 0.94 0.96)');
        controller.refreshTheme();
        expect(top()).toBe(informationHighlightOpacity('heatmap', 7, 'standard', true));
        controller.updatePreferences({...defaults, style: 'underline'}); f.document.body.setAttribute('data-color', 'rgb(255, 255, 255)'); await f.settle();
        expect(f.document.querySelector('[data-fr-information-highlight-style]')!.textContent).toContain('/ 0.8)');
        controller.dispose();
        controller.refreshTheme();
        expect(informationHighlightOpacity('heatmap', 0, 'standard', true)).toBe(0.053);
        expect(informationHighlightOpacity('background', undefined, 'strong', true)).toBeLessThanOrEqual(0.62);
    });
    it('leaves dates, counters and tag or navigation link lists unpainted while keeping linked headlines and prose with links', async () => {
        const f = fixture('<article><p id="date">Oct 9 (3 hours ago)</p><p id="count">12 reactions · 4 comments</p><p id="symbols">2026-10-10 / 08:30 / v1.2.3 !!</p>'
            + '<h2><a href="#story">Mitigating phantom executions across autonomous agents</a></h2>'
            + '<p id="tags"><a href="#a">#modulefederation</a> <a href="#b">#microfrontends</a> <a href="#c">#webperformance</a></p>'
            + '<p id="prose">Researchers compared <a href="#x">attention</a>, <a href="#y">inhibition</a> and <a href="#z">memory</a> across several long studies of adult readers.</p>'
            + '<p id="tag"><a href="#t">#softwareengineering</a></p><p id="zh">这句话没有空格但确实是要读的正文。</p><p id="figures">The 2013 study measured 4 groups of readers.</p><p id="bare">Bare paragraph without any anchors here.</p></article>');
        const controller = installInformationHighlight(f.document, {...defaults, density: 'high', style: 'heatmap'}, {});
        controller.setEnabled(true); await f.settle(); const words = f.painted();
        expect(words).toEqual(expect.arrayContaining(['phantom', 'inhibition', 'study', 'paragraph']));
        for (const noise of ['Oct', 'hours', 'reactions', 'comments', 'modulefederation', 'microfrontends', 'webperformance', 'softwareengineering']) expect(words).not.toContain(noise);
        expect(words).toContain('正文'); expect(controller.getState().processedParagraphs).toBe(5); controller.dispose();
    });
    it('replaces paint that starts inside a re-segmented paragraph instead of stacking colours', async () => {
        const f = fixture('<article><p id="a">Scientific original paragraphs preserve readable vocabulary. </p><p id="b">Distinctive algorithm improves readable paragraph metrics.</p></article>');
        const controller = installInformationHighlight(f.document, {...defaults, density: 'high'}, {});
        controller.setEnabled(true); await f.settle(); const separate = f.painted();
        const a = f.document.querySelector('#a')!, b = f.document.querySelector('#b')!, moved = b.firstChild!;
        a.append(moved); f.mutate(a, 'childList', [moved]);
        vi.advanceTimersByTime(180); await f.flush(); await f.flush();
        const words = f.painted(); expect(new Set(words).size).toBe(words.length); expect(words.length).toBeGreaterThan(0);
        await f.settle(); expect(f.painted()).toEqual(words); expect(separate.length).toBeGreaterThan(0);
        controller.dispose();
    });
    it('tolerates subscriber exceptions, reschedules on mid-analysis DOM replacement and preserves shadow ownership', async () => {
        const f = fixture('<article><p id="first">Distinctive algorithm improves readable paragraph metrics.</p><p id="second">Scientific original paragraphs preserve readable vocabulary.</p><span id="shadow"></span></article>');
        const shadowHost = f.document.querySelector('#shadow')!; const shadow = shadowHost.attachShadow({mode: 'open'}); shadow.innerHTML = '<p>A separate shadow paragraph with vocabulary.</p>';
        const controller = installInformationHighlight(f.document, {...defaults}, {changed: () => {throw new Error('subscription');}});
        controller.setEnabled(true); await f.settle();
        expect(controller.getState().processedParagraphs).toBe(3);
        const style = f.document.querySelector('[data-fr-information-highlight-style]')!; f.mutate(style, 'childList', [...style.childNodes]);
        expect(controller.getState().phase).toBe('active');
        style.remove(); f.window.dispatchEvent(new f.window.Event('resize')); await f.settle(); expect(f.document.querySelector('[data-fr-information-highlight-style]')).not.toBe(style);
        shadowHost.remove(); f.mutate(f.document.querySelector('article')!, 'childList', [], [shadowHost]); await f.settle();
        expect(shadow.querySelector('style')).toBeNull();
        // 分析跨帧让步期间替换第二段文本节点：必须放弃旧快照并重新调度，不绘制失效节点。
        const slowDoc = fixture('<article><p id="p1">First scientific vocabulary paragraph for testing.</p><p id="p2">Second scientific vocabulary paragraph for testing.</p></article>');
        slowDoc.slow();
        const slowCtrl = installInformationHighlight(slowDoc.document, {...defaults}, {});
        slowCtrl.setEnabled(true); vi.advanceTimersByTime(180);
        for (let i = 0; i < 200 && slowCtrl.getState().processedParagraphs === 0; i++) await slowDoc.flush();
        const p2Node = slowDoc.document.querySelector('#p2')!.firstChild!;
        p2Node.replaceWith(p2Node.cloneNode());
        await slowDoc.flush();
        expect(slowCtrl.getState().phase).toBe('paused');
        await slowDoc.settle();
        expect(slowCtrl.getState().phase).toBe('active');
        slowCtrl.dispose();
        const later = new Set<Range>(); f.registry.set(INFORMATION_HIGHLIGHT_NAME, later); controller.dispose(); expect(f.registry.get(INFORMATION_HIGHLIGHT_NAME)).toBe(later);
    });
    it('yields at time and checkpoint budgets and cancels queued callbacks and next-paragraph work on disable', async () => {
        const f = fixture(); f.slow(); const controller = installInformationHighlight(f.document, {...defaults}, {});
        controller.setEnabled(true); vi.advanceTimersByTime(180); await f.flush(); expect(f.frames.size).toBe(1);
        const queued = [...f.frames.values()][0]; controller.dispose(); queued(0); await f.flush(); expect(f.painted()).toEqual([]);
        const huge = fixture('<p>' + '<i>word </i>'.repeat(9000) + '</p>');
        const chunks = installInformationHighlight(huge.document, {...defaults}, {}); chunks.setEnabled(true); vi.advanceTimersByTime(180); await huge.flush(); chunks.setEnabled(false); await huge.flush(); expect(huge.frames.size).toBe(0); chunks.dispose();
        const next = fixture('<article><p>First scientific vocabulary paragraph.</p><p>Second scientific vocabulary paragraph.</p></article>'); next.slow();
        const pending = installInformationHighlight(next.document, {...defaults}, {}); pending.setEnabled(true); vi.advanceTimersByTime(180);
        for (let i = 0; i < 200 && pending.getState().processedParagraphs === 0; i++) await next.flush();
        expect(pending.getState().processedParagraphs).toBe(1); expect(next.frames.size).toBe(1);
        pending.dispose(); await next.flush(); expect(next.frames.size).toBe(0); expect(pending.getState().processedParagraphs).toBe(1);
    });
    it('evicts bounded text cache (>128 entries / >160k chars) and reports the page paint limit', async () => {
        const f = fixture('<article>' + Array.from({length: 135}, (_, i) => `<p>Unique${i} scientific vocabulary paragraph for reading.</p>`).join('') + '</article>');
        const controller = installInformationHighlight(f.document, {...defaults}, {});
        controller.setEnabled(true); await f.settle(); expect(controller.getState().processedParagraphs).toBe(135);
        controller.refresh(); await f.settle(); expect(controller.getState().processedParagraphs).toBe(135); controller.dispose();
        const long = fixture('<article>' + Array.from({length: 70}, (_, i) => `<p>Unique${i} ` + 'x'.repeat(2370) + '</p>').join('') + '</article>');
        const cache = installInformationHighlight(long.document, {...defaults}, {}); cache.setEnabled(true); await long.settle(); expect(cache.getState().processedParagraphs).toBe(70); cache.dispose();
        const dense = fixture('<article>' + ('<p>' + '<i>xx</i>'.repeat(95) + '</p>').repeat(50) + '</article>');
        const limit = installInformationHighlight(dense.document, {...defaults}, {}); limit.setEnabled(true); await dense.settle(); expect(limit.getState()).toMatchObject({phase: 'error', errorCode: 'INFORMATION_HIGHLIGHT_PAGE_LIMIT'}); expect(limit.getState().queuedParagraphs).toBeGreaterThan(0); limit.dispose();
    });
    it('handles an empty document, style fallback, missing documentElement and externally invalidated owners', async () => {
        const empty = fixture(''); Object.defineProperty(empty.document, 'body', {value: empty.document.body}); Object.defineProperty(empty.document, 'head', {value: null});
        const controller = installInformationHighlight(empty.document, {...defaults}, {}); controller.setEnabled(true); await empty.settle(); expect(controller.getState().phase).toBe('active'); controller.dispose();
        const bare = fixture(''); Object.defineProperty(bare.document, 'head', {value: null}); Object.defineProperty(bare.document, 'body', {value: null}); Object.defineProperty(bare.document, 'documentElement', {value: null});
        const bareCtrl = installInformationHighlight(bare.document, {...defaults}, {}); bareCtrl.setEnabled(true); await bare.settle(); bareCtrl.dispose();
        const f = fixture(); let owned = true; const current = installInformationHighlight(f.document, {...defaults}, {isCurrent: () => owned});
        current.setEnabled(true); vi.advanceTimersByTime(180); owned = false; await f.flush(); expect(f.painted()).toEqual([]); current.dispose();
        const waiting = installInformationHighlight(f.document, {...defaults}, {isCurrent: () => owned}); owned = true; waiting.setEnabled(true); owned = false; await f.settle(); expect(f.painted()).toEqual([]); waiting.dispose();
    });
    it('limits observers and reading scope and stops synchronously when a state subscriber disables the session', async () => {
        const f = fixture('<div id="reader"><p>A scoped paragraph preserves original readable text.</p><p>Second scoped paragraph stays untouched after synchronous disable.</p></div><p>Outside reader content stays unchanged.</p>');
        f.slow();
        let controller: ReturnType<typeof installInformationHighlight>;
        controller = installInformationHighlight(f.document, {...defaults}, {scope: f.document.querySelector('#reader') as HTMLElement,
            changed: state => {if (state.processedParagraphs === 1) controller.setEnabled(false);}});
        controller.setEnabled(true); await f.settle(); expect(f.observers[0].root).toBe(f.document.querySelector('#reader'));
        expect(controller.getState().enabled).toBe(false); expect(f.frames.size).toBe(0); controller.dispose();
    });
});

describe('content composition, runtime messages and legacy cache cleanup', () => {
    it('routes feature messages without swallowing others and preserves read/disable access across every page gate', () => {
        let site = false, paused = false;
        const snapshot = {enabled: false, phase: 'idle', sessionId: '0', processedParagraphs: 0, queuedParagraphs: 0, highlightedSpans: 0, mode: 'keywords'} as const;
        const feature = {getState: vi.fn(() => snapshot), setEnabled: vi.fn((enabled: boolean) => ({...snapshot, enabled})), retry: vi.fn(() => snapshot), setVisualHidden: vi.fn()};
        const state = {informationHighlight: feature, isSiteDisabled: () => site, isPageSuspended: () => paused};
        const respond = vi.fn();
        expect(handleInformationHighlightMessage({type: 'OTHER'}, state, false, respond)).toBeUndefined(); expect(respond).not.toHaveBeenCalled();
        expect(handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_ENABLED', enabled: 'yes'}, state, false, respond)).toBe(false); expect(respond).not.toHaveBeenCalled();
        for (const restriction of ['context', 'site', 'suspend', 'none']) {
            site = restriction === 'site'; paused = restriction === 'suspend'; const disabled = restriction === 'context';
            expect(handleInformationHighlightMessage({type: 'GET_INFORMATION_HIGHLIGHT_STATE'}, state, disabled, respond)).toBe(true);
            expect(respond).toHaveBeenLastCalledWith({success: true, state: snapshot});
            handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_ENABLED', enabled: true}, state, disabled, respond);
            expect(respond).toHaveBeenLastCalledWith(restriction === 'none' ? {success: true, state: {...snapshot, enabled: true}} : {success: false, state: snapshot, error: 'INFORMATION_HIGHLIGHT_PAGE_DISABLED'});
            handleInformationHighlightMessage({type: 'RETRY_INFORMATION_HIGHLIGHT'}, state, disabled, respond);
            handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_ENABLED', enabled: false}, state, disabled, respond); expect(respond).toHaveBeenLastCalledWith({success: true, state: snapshot});
        }
        expect(feature.retry).toHaveBeenCalledOnce();
        handleInformationHighlightMessage({type: 'RETRY_INFORMATION_HIGHLIGHT'}, {informationHighlight: feature, isSiteDisabled: () => false}, false, respond); expect(feature.retry).toHaveBeenCalledTimes(2);
        expect(handleInformationHighlightMessage({type: 'GET_INFORMATION_HIGHLIGHT_STATE'}, {isSiteDisabled: () => false}, false, respond)).toBe(true);
        expect(respond).toHaveBeenLastCalledWith({success: false, error: 'INFORMATION_HIGHLIGHT_PAGE_UNAVAILABLE'});
    });
    it('assembles page registry ownership and the controlled closed translation text port without automatic enable', async () => {
        const f = fixture('<article><p>Original paragraphs preserve scientific vocabulary.</p><span class="fluent-read-single-slot" data-fr-translation-owned="true"></span></article>');
        const host = f.document.querySelector('span')!, root = host.attachShadow({mode: 'closed'}); root.innerHTML = '<p>Bright idea.</p>'; registerVisibleTranslationRoot(host, root);
        const config = {on: true, informationHighlight: {...defaults}};
        const runtime = createPageInformationHighlightRuntime({document: f.document, config});
        const activation = new AbortController();
        expect(runtime.feature.isEnabled()).toBe(true); config.on = false; expect(runtime.feature.isEnabled()).toBe(false); config.on = true;
        runtime.feature.mount({ctx: {} as never, signal: activation.signal, isCurrent: () => true});
        expect(runtime.getState().enabled).toBe(false); runtime.setEnabled(true); await f.settle();
        expect(f.painted()).toContain('Bright'); runtime.feature.unmount!(); expect(runtime.getState().phase).toBe('idle'); activation.abort();

        const g = fixture('<article><p id="paragraph">The extraordinary algorithm preserves original paragraphs.</p></article>');
        const register = vi.spyOn(g.document, 'addEventListener');
        let allowed = false;
        const translateRange = vi.fn();
        const guarded = createPageInformationHighlightRuntime({
            document: g.document, config: {on: true, informationHighlight: {...defaults, enabled: true, clickToTranslate: true}},
            canToggle: () => allowed, translateRange,
        });
        guarded.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        await g.settle();
        const clickListener = register.mock.calls.find(([name]) => name === 'click')![1] as EventListener;
        const paragraph = g.document.querySelector('#paragraph')!;
        const clickWord = () => clickListener({isTrusted: true, button: 0, detail: 1, clientX: 50, clientY: 25, composedPath: () => [paragraph]} as unknown as Event);
        clickWord();
        expect(translateRange).not.toHaveBeenCalled();
        allowed = true;
        clickWord();
        expect(translateRange).toHaveBeenCalledOnce();
        expect(translateRange.mock.calls[0][0].toString()).toBe('extraordinary');
        guarded.feature.unmount!();

        const h = fixture('<article><p id="paragraph">The extraordinary algorithm preserves original paragraphs.</p></article>');
        const registerUnchecked = vi.spyOn(h.document, 'addEventListener');
        const translateUnchecked = vi.fn();
        const unchecked = createPageInformationHighlightRuntime({
            document: h.document, config: {on: true, informationHighlight: {...defaults, enabled: true, clickToTranslate: true}},
            translateRange: translateUnchecked,
        });
        unchecked.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        await h.settle();
        const uncheckedListener = registerUnchecked.mock.calls.find(([name]) => name === 'click')![1] as EventListener;
        uncheckedListener({isTrusted: true, button: 0, detail: 1, clientX: 50, clientY: 25, composedPath: () => [h.document.querySelector('#paragraph')!]} as unknown as Event);
        expect(translateUnchecked).toHaveBeenCalledOnce();
        unchecked.feature.unmount!();
    });
    it('shows localized page notices for shortcut on/off/error/unsupported unless a notice port is injected', async () => {
        const press = (f: ReturnType<typeof fixture>) => {
            const event = new f.window.Event('keydown', {bubbles: true, cancelable: true}) as KeyboardEvent;
            Object.assign(event, {key: 'h', code: 'KeyH', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, repeat: false});
            Object.defineProperty(event, 'isTrusted', {value: true}); f.document.dispatchEvent(event);
        };
        pageNotice.mockClear();
        const f = fixture(), runtime = createPageInformationHighlightRuntime({document: f.document, config: {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults}}});
        runtime.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        press(f); await f.settle(); press(f);
        expect(pageNotice.mock.calls.map(([message, tone, options]) => [message, tone, options.key])).toEqual([
            ['智能高亮已开启', 'success', 'information-highlight'],
            ['智能高亮已关闭', 'success', 'information-highlight']]);
        runtime.feature.unmount!(); pageNotice.mockClear();
        const dense = fixture('<article>' + ('<p>' + '<i>xx</i>'.repeat(95) + '</p>').repeat(50) + '</article>');
        const limited = createPageInformationHighlightRuntime({document: dense.document, config: {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults}}});
        limited.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        press(dense); await dense.settle();
        expect(pageNotice.mock.calls.at(-1)!.slice(0, 2)).toEqual(['此页分析没有完成，可再按一次快捷键重试', 'error']);
        limited.feature.unmount!(); pageNotice.mockClear();
        const unsupported = fixture(undefined, false);
        const unsupRuntime = createPageInformationHighlightRuntime({document: unsupported.document, config: {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults}}});
        unsupRuntime.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        press(unsupported);
        expect(pageNotice.mock.calls.at(-1)!.slice(0, 2)).toEqual(['当前浏览器不支持智能高亮', 'error']);
        unsupRuntime.feature.unmount!(); pageNotice.mockClear();
        const injected = vi.fn(), g = fixture(), custom = createPageInformationHighlightRuntime({document: g.document, config: {on: true, informationHighlight: {...defaults}}, notice: injected});
        custom.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true}); press(g);
        expect(injected).toHaveBeenCalledWith('on'); expect(pageNotice).not.toHaveBeenCalled(); custom.feature.unmount!();
    });
    it('follows the saved switch on mount, setting changes and route changes, and normalizes malformed updates to off', async () => {
        const f = fixture();
        const runtime = createInformationHighlightContentRuntime({document: f.document, preferences: {...defaults, enabled: true}});
        runtime.updatePreferences({...defaults, enabled: true}); expect(runtime.getState().enabled).toBe(false);
        runtime.mount(new AbortController().signal, () => true); expect(runtime.getState().enabled).toBe(true);
        await f.settle(); expect(runtime.getState().phase).toBe('active'); expect(f.painted().length).toBeGreaterThan(0);
        runtime.updatePreferences({...defaults, enabled: true, color: 'mint'}); expect(runtime.getState().enabled).toBe(true); expect(f.painted().length).toBeGreaterThan(0);
        runtime.routeChanged(); expect(runtime.getState().enabled).toBe(true); expect(f.painted()).toEqual([]);
        await f.settle(); expect(f.painted().length).toBeGreaterThan(0);
        runtime.updatePreferences({...defaults, enabled: false}); expect(runtime.getState()).toMatchObject({enabled: false, phase: 'idle'}); expect(f.painted()).toEqual([]);
        runtime.setEnabled(true); await f.settle(); expect(f.painted().length).toBeGreaterThan(0);
        runtime.updatePreferences({...defaults, enabled: false, density: 'high'}); expect(runtime.getState().enabled).toBe(true);
        runtime.updatePreferences({...defaults, enabled: true}); runtime.updatePreferences(undefined as never); expect(runtime.getState().enabled).toBe(false);
        runtime.unmount(); runtime.mount(new AbortController().signal, () => true); expect(runtime.getState().enabled).toBe(false); runtime.unmount();
    });
    it('toggles only the current page with the configured shortcut and never writes the saved switch', async () => {
        const f = fixture(), activation = new AbortController(); let allowed = true;
        const runtime = createInformationHighlightContentRuntime({document: f.document, preferences: {...defaultPreferences}, canToggle: () => allowed});
        const press = (init: {key: string; code: string; altKey?: boolean; shiftKey?: boolean; repeat?: boolean}, trusted = true) => {
            const event = new f.window.Event('keydown', {bubbles: true, cancelable: true}) as KeyboardEvent;
            Object.assign(event, {altKey: false, ctrlKey: false, shiftKey: false, metaKey: false, repeat: false, ...init});
            Object.defineProperty(event, 'isTrusted', {value: trusted}); f.document.dispatchEvent(event); return event;
        };
        const altH = {key: 'h', code: 'KeyH', altKey: true};
        press(altH); expect(runtime.getState().enabled).toBe(false);
        runtime.mount(activation.signal, () => true);
        expect(press(altH).defaultPrevented).toBe(false); await f.settle();
        expect(runtime.getState().enabled).toBe(false); expect(f.painted()).toEqual([]);
        runtime.updatePreferences({...defaults});
        const first = press(altH); expect(first.defaultPrevented).toBe(true); expect(runtime.getState().enabled).toBe(true);
        await f.settle(); expect(f.painted().length).toBeGreaterThan(0);
        for (const ignored of [press(altH, false), press({...altH, repeat: true}), press({key: 'h', code: 'KeyH'}), press({key: 'j', code: 'KeyJ', altKey: true})]) expect(ignored.defaultPrevented).toBe(false);
        expect(runtime.getState().enabled).toBe(true);
        allowed = false; expect(press(altH).defaultPrevented).toBe(false); expect(runtime.getState().enabled).toBe(true); allowed = true;
        press(altH); expect(runtime.getState().enabled).toBe(false); expect(f.painted()).toEqual([]);
        runtime.updatePreferences({...defaults, hotkey: 'Alt+Shift+J'}); press(altH); expect(runtime.getState().enabled).toBe(false);
        press({key: 'J', code: 'KeyJ', altKey: true, shiftKey: true}); expect(runtime.getState().enabled).toBe(true);
        runtime.routeChanged(); expect(runtime.getState().enabled).toBe(false);
        runtime.updatePreferences({...defaults, hotkeyEnabled: false}); expect(press(altH).defaultPrevented).toBe(false); expect(runtime.getState().enabled).toBe(false);
        runtime.updatePreferences({...defaults, hotkey: ''}); press(altH); press({key: 'J', code: 'KeyJ', altKey: true, shiftKey: true}); expect(runtime.getState().enabled).toBe(false);
        runtime.updatePreferences({...defaults}); activation.abort(); expect(press(altH).defaultPrevented).toBe(false); expect(runtime.getState().enabled).toBe(false);
        const stale = new AbortController(); let current = true; runtime.mount(stale.signal, () => current); current = false;
        expect(press(altH).defaultPrevented).toBe(false); runtime.unmount();
    });
    it('announces shortcut sessions once while automatic sessions stay quiet and ignores non-Ctrl/Meta keys inside editors', async () => {
        const press = (f: ReturnType<typeof fixture>) => {
            const event = new f.window.Event('keydown', {bubbles: true, cancelable: true}) as KeyboardEvent;
            Object.assign(event, {key: 'h', code: 'KeyH', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, repeat: false});
            Object.defineProperty(event, 'isTrusted', {value: true}); f.document.dispatchEvent(event);
        };
        const run = async (preferences: typeof defaults, html?: string, native = true) => {
            const f = fixture(html, native), notice = vi.fn();
            const runtime = createInformationHighlightContentRuntime({document: f.document, preferences, notice});
            runtime.mount(new AbortController().signal, () => true); return {f, notice, runtime};
        };
        const typing = await run({...defaults}), field = typing.f.document.createElement('textarea'); typing.f.document.body.append(field);
        const type = (target: unknown, ctrlKey: boolean) => {
            const event = new typing.f.window.Event('keydown', {bubbles: true, cancelable: true}) as KeyboardEvent;
            Object.assign(event, {key: 'h', code: 'KeyH', altKey: true, ctrlKey, shiftKey: false, metaKey: false, repeat: false});
            Object.defineProperty(event, 'isTrusted', {value: true}); Object.defineProperty(event, 'composedPath', {value: () => target === undefined ? [] : [target]});
            typing.f.document.dispatchEvent(event); return event.defaultPrevented;
        };
        expect(type(field, false)).toBe(false); expect(typing.runtime.getState().enabled).toBe(false);
        expect(type(undefined, false)).toBe(true); expect(typing.runtime.getState().enabled).toBe(true); expect(type(typing.f.document, false)).toBe(true); expect(type(typing.f.document, false)).toBe(true); expect(typing.runtime.getState().enabled).toBe(true);
        expect(type(typing.f.document.querySelector('p'), false)).toBe(true); expect(typing.runtime.getState().enabled).toBe(false);
        typing.runtime.updatePreferences({...defaults, hotkey: 'Ctrl+Alt+H'}); expect(type(field, true)).toBe(true); expect(typing.runtime.getState().enabled).toBe(true); typing.runtime.unmount();

        const keywords = await run({...defaults});
        press(keywords.f); await keywords.f.settle(); press(keywords.f); expect(keywords.notice.mock.calls).toEqual([['on'], ['off']]); keywords.runtime.unmount();

        const denseHtml = '<article>' + ('<p>' + '<i>xx</i>'.repeat(95) + '</p>').repeat(50) + '</article>';
        const automatic = await run({...defaults, enabled: true}, denseHtml);
        await automatic.f.settle(); expect(automatic.runtime.getState().phase).toBe('error'); expect(automatic.notice).not.toHaveBeenCalled(); automatic.runtime.unmount();

        const silent = fixture(denseHtml), quiet = createInformationHighlightContentRuntime({document: silent.document, preferences: {...defaults}});
        quiet.mount(new AbortController().signal, () => true); press(silent); await silent.settle(); expect(quiet.getState().phase).toBe('error'); quiet.unmount();

        const unsupported = await run({...defaults}, undefined, false);
        press(unsupported.f); expect(unsupported.notice.mock.calls).toEqual([['unsupported']]); unsupported.runtime.unmount();
    });
    it('mounts only current activation, owns abort, supports retry and returns idle after route change', async () => {
        const f = fixture(), activation = new AbortController();
        const runtime = createInformationHighlightContentRuntime({document: f.document, preferences: {...defaults}});
        expect(runtime.setEnabled(true).enabled).toBe(false); expect(runtime.retry().phase).toBe('idle');
        const aborted = new AbortController(); aborted.abort(); runtime.mount(aborted.signal, () => true); runtime.mount(activation.signal, () => false);
        runtime.mount(activation.signal, () => true); runtime.mount(activation.signal, () => true);
        runtime.setEnabled(true); await f.settle(); expect(runtime.getState().phase).toBe('active');
        runtime.retry(); await f.settle(); expect(runtime.getState().phase).toBe('active');
        runtime.routeChanged(); expect(runtime.getState().enabled).toBe(false); expect(f.painted()).toEqual([]);
        runtime.setEnabled(true); await f.settle(); expect(runtime.getState().phase).toBe('active');
        runtime.unmount();
        runtime.mount(new AbortController().signal, () => true); activation.abort(); expect(runtime.getState().phase).toBe('idle'); runtime.unmount();
    });
    it('cleans up legacy Qwen2.5/Qwen3 Cache API caches idempotently and handles absent or failing caches safely', async () => {
        const deleted: string[] = [];
        vi.stubGlobal('caches', {delete: vi.fn(async (name: string) => {deleted.push(name); return true;})});
        expect(await cleanupLegacyInformationHighlightModels()).toBe(true);
        expect(deleted).toEqual([...LEGACY_INFORMATION_HIGHLIGHT_MODEL_CACHES]);

        vi.stubGlobal('caches', {delete: vi.fn(async () => {throw new Error('denied');})});
        expect(await cleanupLegacyInformationHighlightModels()).toBe(false);

        vi.stubGlobal('caches', undefined);
        expect(await cleanupLegacyInformationHighlightModels()).toBe(false);

        // Firefox 受限环境访问 globalThis.caches 同步抛出 SecurityError 时安全返回 false，不阻断维护初始化。
        const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
        Object.defineProperty(globalThis, 'caches', {
            configurable: true,
            get() { throw new DOMException('The operation is insecure.', 'SecurityError'); },
        });
        try {
            expect(await cleanupLegacyInformationHighlightModels()).toBe(false);
        } finally {
            if (originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches);
            else delete (globalThis as Record<string, unknown>).caches;
        }
    });

    it('teardown 释放 ShadowRoot 强引用并保留主文档样式，dispose 后 updatePreferences/refresh 严格短路，styleRoot 清理断连宿主', async () => {
        const f = fixture('<article><p>Main document scientific vocabulary paragraph.</p><div id="shadow-host"></div></article>');
        const host = f.document.querySelector('#shadow-host')!;
        const shadowRoot = host.attachShadow({mode: 'open'});
        shadowRoot.innerHTML = '<p>Shadow subtree scientific vocabulary paragraph.</p>';
        const controller = installInformationHighlight(f.document, {...defaults}, {});

        controller.setEnabled(true);
        await f.settle();
        expect(f.document.head.querySelector('[data-fr-information-highlight-style="true"]')).not.toBeNull();
        expect(shadowRoot.querySelector('[data-fr-information-highlight-style="true"]')).not.toBeNull();

        // 宿主断连后调用 updatePreferences，styleRoot 必须移除旧样式并释放该 ShadowRoot。
        host.remove();
        controller.updatePreferences({...defaults, color: 'mint'});
        expect(shadowRoot.querySelector('[data-fr-information-highlight-style="true"]')).toBeNull();

        // 重新挂接后关闭开关（teardown），必须保留主文档样式避免重算同时移除 ShadowRoot 样式释放强引用。
        f.document.body.append(host);
        controller.setEnabled(false);
        controller.setEnabled(true);
        await f.settle();
        expect(shadowRoot.querySelector('[data-fr-information-highlight-style="true"]')).not.toBeNull();
        controller.setEnabled(false);
        expect(f.document.head.querySelector('[data-fr-information-highlight-style="true"]')).not.toBeNull();
        expect(shadowRoot.querySelector('[data-fr-information-highlight-style="true"]')).toBeNull();

        // dispose 后 updatePreferences 与 refresh 均不得再执行任何状态变更或样式写入。
        controller.dispose();
        const beforeState = controller.getState();
        controller.updatePreferences({...defaults, style: 'heatmap', density: 'high'});
        controller.refresh();
        expect(controller.getState()).toEqual(beforeState);
        expect(f.document.head.querySelector('[data-fr-information-highlight-style="true"]')).toBeNull();
    });

    it('ensureSeeded 不写爆视口缓存、按 4ms 时间片让出并响应中途取消，同时选区缓存量化 ceiling 且仅保留最新一份', async () => {
        const f = fixture('<article><p>Viewport alpha scientific vocabulary paragraph.</p><p>Viewport beta engineering architecture paragraph.</p><p>Viewport gamma distributed consensus paragraph.</p></article>');
        f.slow();
        let seedYielded = 0;
        const seeds = Array.from({length: 140}, (_, i) => `Seed${i} distributed telemetry consensus vocabulary paragraph.`);
        const controller = installInformationHighlight(f.document, {...defaults, style: 'heatmap'}, {
            seedTexts: function* () {
                for (const text of seeds) {
                    seedYielded += 1;
                    yield text;
                }
            },
        });
        controller.setEnabled(true);
        vi.advanceTimersByTime(180);
        // 推进直到 ensureSeeded 实际开始并在 4ms 预算处通过 rAF 让出，再于让出期间取消以覆盖唤醒后的失活守卫。
        for (let i = 0; i < 40 && seedYielded === 0; i += 1) await f.flush();
        expect(seedYielded).toBeGreaterThan(0);
        expect(seedYielded).toBeLessThan(seeds.length);
        expect(f.frames.size).toBe(1);
        controller.setEnabled(false);
        await f.flush();
        expect(controller.getState().enabled).toBe(false);

        // 重新开启并跑完整个分帧预热与绘制，确认热力模式在切换密度/颜色时仅保留最新选区并稳定完成。
        controller.setEnabled(true);
        await f.settle();
        expect(controller.getState().phase).toBe('active');
        expect(controller.getState().processedParagraphs).toBe(3);

        // 再验证 ensureSeeded 在进入 rAF 之前已失活的早退路径。
        let abortedMidSeed = false;
        const f2 = fixture('<article><p>Mid-seed abort scientific vocabulary paragraph.</p></article>');
        f2.slow();
        let ctrl2!: ReturnType<typeof installInformationHighlight>;
        ctrl2 = installInformationHighlight(f2.document, {...defaults}, {
            seedTexts: function* () {
                yield 'First seed scientific vocabulary paragraph.';
                if (!abortedMidSeed) {
                    abortedMidSeed = true;
                    ctrl2.setEnabled(false);
                }
                yield 'Second seed triggers budget check after disable.';
            },
        });
        ctrl2.setEnabled(true);
        await f2.settle();
        expect(ctrl2.getState().enabled).toBe(false);
        ctrl2.dispose();
        controller.dispose();
    });
    it('applies per-site shouldAutoEnable on mount, config changes, and SPA routeChanged while preserving manual toggles and notifying subscribers', async () => {
        const f = fixture();
        let currentUrl = 'https://martinfowler.com/articles/foo';
        const autoFor = (href = currentUrl) => href.includes('martinfowler.com');
        const runtime = createInformationHighlightContentRuntime({
            document: f.document,
            preferences: {...defaults, enabled: false},
            shouldAutoEnable: autoFor,
        });
        expect(runtime.isSupported()).toBe(true);
        const events: boolean[] = [];
        const badListener = vi.fn(() => {throw new Error('listener boom');});
        const unsubBad = runtime.subscribe(badListener);
        const unsubGood = runtime.subscribe(state => events.push(state.enabled));

        const controller = new AbortController();
        runtime.mount(controller.signal, () => true);
        await f.settle();
        expect(runtime.getState().enabled).toBe(true);
        expect(events).toContain(true);
        expect(badListener).toHaveBeenCalled();

        // 手动关闭当前页；修改无关外观配置不覆盖当前页手动开关态
        runtime.setEnabled(false);
        expect(runtime.getState().enabled).toBe(false);
        runtime.updatePreferences({...defaults, enabled: false, color: 'mint'}, currentUrl);
        expect(runtime.getState().enabled).toBe(false);

        // 路由切换到未自动开启站点：保持关闭
        currentUrl = 'https://mail.google.com/mail';
        runtime.routeChanged(currentUrl);
        expect(runtime.getState().enabled).toBe(false);

        // 路由切换回自动开启站点：自动开启
        currentUrl = 'https://martinfowler.com/articles/bar';
        runtime.routeChanged(currentUrl);
        await f.settle();
        expect(runtime.getState().enabled).toBe(true);

        // 站点规则改为禁用当前站（shouldAutoEnable 从 true 变 false）：触发自动关闭
        runtime.updatePreferences({...defaults, enabled: false}, 'https://mail.google.com/mail');
        expect(runtime.getState().enabled).toBe(false);

        // 卸载/abort 通知订阅者回落 idle 并清理
        runtime.setEnabled(true);
        unsubBad();
        controller.abort();
        expect(events.at(-1)).toBe(false);
        unsubGood();

        // 无原生 CSS.highlights 时 isSupported 返回 false
        const unsupported = fixture(undefined, false);
        const unsupportedRuntime = createInformationHighlightContentRuntime({document: unsupported.document, preferences: {...defaults}});
        expect(unsupportedRuntime.isSupported()).toBe(false);
    });
});

describe('highlight visibility toggle', () => {
    it('toggles visual hidden on the controller, restores css and suppresses click translation while hidden', async () => {
        const f = fixture('<article><p id="paragraph">The extraordinary algorithm preserves original paragraphs and metrics.</p></article>');
        const register = vi.spyOn(f.document, 'addEventListener');
        const translateRange = vi.fn();
        const runtime = createInformationHighlightContentRuntime({document: f.document, preferences: {...defaults, enabled: true, clickToTranslate: true}, translateRange});
        expect(runtime.isVisualHidden()).toBe(false);
        runtime.setVisualHidden(true);
        expect(runtime.isVisualHidden()).toBe(true);
        expect(runtime.getState()).toMatchObject({enabled: false, hidden: true});
        runtime.setVisualHidden(false);
        const activation = new AbortController();
        runtime.mount(activation.signal, () => true);
        await f.settle();
        const style = f.document.querySelector('style[data-fr-information-highlight-style]') as HTMLStyleElement;
        const visibleCss = style.textContent;
        expect(visibleCss).not.toContain('transparent');
        const observer = vi.fn(), unsubscribe = runtime.subscribe(observer);
        runtime.setVisualHidden(true);
        expect(runtime.isVisualHidden()).toBe(true);
        expect(runtime.getState().hidden).toBe(true);
        expect(observer).toHaveBeenCalledWith(expect.objectContaining({hidden: true}));
        expect(style.textContent).toContain('transparent');
        expect(f.painted().length).toBeGreaterThan(0);
        const clickListener = register.mock.calls.find(([name]) => name === 'click')![1] as EventListener;
        const paragraph = f.document.querySelector('#paragraph')!;
        const click = () => clickListener({isTrusted: true, button: 0, detail: 1, clientX: 50, clientY: 25, composedPath: () => [paragraph]} as unknown as Event);
        click();
        expect(translateRange).not.toHaveBeenCalled();
        runtime.setVisualHidden(false);
        expect(style.textContent).toBe(visibleCss);
        click();
        expect(translateRange).toHaveBeenCalledOnce();
        runtime.setVisualHidden(false);
        runtime.setVisualHidden(true);
        expect(runtime.setEnabled(true).hidden).toBe(false);
        expect(runtime.isVisualHidden()).toBe(false);
        runtime.toggleVisualHidden();
        expect(runtime.isVisualHidden()).toBe(true);
        runtime.toggleVisualHidden();
        expect(runtime.isVisualHidden()).toBe(false);
        expect(runtime.retry().hidden).toBe(false);
        unsubscribe();
        runtime.unmount();
        activation.abort();
    });
    it('handles visibility messages with restriction, enable branches and storage persistence failures', async () => {
        const respond = vi.fn();
        const snapshot = {enabled: false, phase: 'idle', sessionId: '0', processedParagraphs: 0, queuedParagraphs: 0, highlightedSpans: 0, mode: 'keywords'} as const;
        let enabled = false, hidden = false;
        const feature = {
            getState: vi.fn(() => ({...snapshot, enabled, hidden})),
            setEnabled: vi.fn((value: boolean) => {enabled = value; return {...snapshot, enabled, hidden};}),
            retry: vi.fn(() => snapshot),
            setVisualHidden: vi.fn((value: boolean) => {hidden = value;}),
        };
        const state = {informationHighlight: feature, isSiteDisabled: () => false, isPageSuspended: () => false};
        expect(handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: 'yes'}, state, false, respond)).toBe(false);
        expect(respond).not.toHaveBeenCalled();
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: false}, state, true, respond);
        expect(respond).toHaveBeenLastCalledWith({success: false, state: feature.getState(), error: 'INFORMATION_HIGHLIGHT_PAGE_DISABLED'});
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: true}, state, true, respond);
        expect(feature.setVisualHidden).toHaveBeenLastCalledWith(true);
        expect(respond).toHaveBeenLastCalledWith(expect.objectContaining({success: true}));
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: false, enable: true}, state, false, respond);
        expect(feature.setEnabled).toHaveBeenCalledTimes(1);
        expect(feature.setEnabled).toHaveBeenLastCalledWith(true);
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: false, enable: true}, state, false, respond);
        expect(feature.setEnabled).toHaveBeenCalledTimes(1);
        enabled = false;
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: false}, state, false, respond);
        expect(feature.setEnabled).toHaveBeenCalledTimes(1);
        const set = vi.fn((_items: Record<string, unknown>) => Promise.resolve());
        vi.stubGlobal('chrome', {storage: {local: {get: vi.fn(() => Promise.resolve({})), set}, onChanged: {addListener: vi.fn(), removeListener: vi.fn()}}});
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: true}, state, false, respond);
        expect(set).toHaveBeenCalledWith({[visualHiddenKey]: true});
        const rejecting = vi.fn(() => Promise.reject(new Error('reject')));
        vi.stubGlobal('chrome', {storage: {local: {get: vi.fn(), set: rejecting}}});
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: true}, state, false, respond);
        await Promise.resolve(); await Promise.resolve();
        const throwing = vi.fn(() => {throw new Error('sync');});
        vi.stubGlobal('chrome', {storage: {local: {get: vi.fn(), set: throwing}}});
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: false}, state, false, respond);
        vi.stubGlobal('chrome', {storage: {}});
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: false}, state, false, respond);
        vi.stubGlobal('browser', {storage: {local: {get: vi.fn(() => Promise.resolve({})), set}}});
        vi.stubGlobal('chrome', undefined);
        handleInformationHighlightMessage({type: 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', hidden: false}, state, false, respond);
    });
    it('shows the floating visibility pill, auto-enables analysis on show, follows storage and cleans up listeners', async () => {
        const storageListeners = new Set<(changes: Record<string, {newValue?: unknown}>, area: string) => void>();
        const data: Record<string, unknown> = {};
        const set = vi.fn((items: Record<string, unknown>) => {
            Object.assign(data, items);
            const changes = Object.fromEntries(Object.entries(items).map(([key, value]) => [key, {newValue: value}]));
            storageListeners.forEach(listener => listener(changes, 'local'));
            return Promise.resolve();
        });
        const get = vi.fn((key: string) => Promise.resolve({[key]: data[key]}));
        const addListener = vi.fn((listener: (changes: Record<string, {newValue?: unknown}>, area: string) => void) => storageListeners.add(listener));
        const removeListener = vi.fn((listener: (changes: Record<string, {newValue?: unknown}>, area: string) => void) => storageListeners.delete(listener));
        vi.stubGlobal('chrome', {storage: {local: {get, set}, onChanged: {addListener, removeListener}}});
        const f = fixture('<article><p id="paragraph">The extraordinary algorithm preserves original paragraphs and metrics.</p></article>', true, true);
        const config = {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults, hotkeyEnabled: false}};
        const runtime = createPageInformationHighlightRuntime({document: f.document, config});
        const aborted = new AbortController(); aborted.abort();
        runtime.feature.mount({ctx: {} as never, signal: aborted.signal, isCurrent: () => true});
        expect(f.document.getElementById('fluent-read-highlight-visibility-toggle')).toBeNull();
        const activation = new AbortController();
        runtime.feature.mount({ctx: {} as never, signal: activation.signal, isCurrent: () => true});
        runtime.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        await Promise.resolve(); await Promise.resolve();
        const host = f.document.getElementById('fluent-read-highlight-visibility-toggle') as HTMLElement;
        expect(host).toBeTruthy();
        expect(host.style.display).toBe('');
        const button = host.shadowRoot!.querySelector('button') as HTMLButtonElement;
        expect(button.textContent).toBe('显示词汇标注');
        expect(addListener).toHaveBeenCalledTimes(1);
        const click = () => button.dispatchEvent(new f.window.Event('click', {bubbles: true, cancelable: true}));
        pageNotice.mockClear();
        click();
        expect(runtime.getState()).toMatchObject({enabled: true, hidden: false});
        expect(button.textContent).toBe('隐藏词汇标注');
        expect(button.title).toBe('隐藏词汇标注 (Alt+Shift+H)');
        expect(button.classList.contains('is-hidden-state')).toBe(false);
        expect(data[visualHiddenKey]).toBe(false);
        await f.settle();
        expect(f.painted().length).toBeGreaterThan(0);
        click();
        expect(runtime.getState().hidden).toBe(true);
        expect(button.textContent).toBe('显示词汇标注');
        expect(button.classList.contains('is-hidden-state')).toBe(true);
        expect(data[visualHiddenKey]).toBe(true);
        expect(pageNotice).toHaveBeenLastCalledWith('词汇标注已隐藏', 'success', {key: 'information-highlight'});
        click();
        expect(runtime.getState()).toMatchObject({enabled: true, hidden: false});
        expect(pageNotice).toHaveBeenLastCalledWith('词汇标注已显示', 'success', {key: 'information-highlight'});
        const [storageListener] = [...storageListeners];
        storageListener({other: {newValue: 1}}, 'local');
        storageListener({[visualHiddenKey]: {newValue: true}}, 'session');
        expect(runtime.getState().hidden).toBe(false);
        storageListener({[visualHiddenKey]: {newValue: true}}, 'local');
        expect(runtime.getState().hidden).toBe(true);
        storageListener({[visualHiddenKey]: {newValue: false}}, 'local');
        expect(runtime.getState().hidden).toBe(false);
        config.on = false;
        runtime.setVisualHidden(true);
        expect(host.style.display).toBe('none');
        config.on = true;
        runtime.setVisualHidden(false);
        expect(host.style.display).toBe('');
        const press = (init: Partial<KeyboardEvent> = {}, path: Element[] = [], trusted = true) => {
            const event = new f.window.Event('keydown', {bubbles: true, cancelable: true}) as KeyboardEvent;
            Object.assign(event, {altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, repeat: false, key: 'h', code: 'KeyH', ...init});
            Object.defineProperty(event, 'isTrusted', {value: trusted});
            Object.defineProperty(event, 'composedPath', {value: () => path});
            f.document.dispatchEvent(event);
            return event;
        };
        for (const event of [
            press({}, [], false), press({repeat: true}), press({ctrlKey: true}), press({metaKey: true}),
            press({altKey: false}), press({shiftKey: false}), press({code: 'KeyJ', key: 'j'}),
        ]) expect(event.defaultPrevented).toBe(false);
        expect(runtime.getState().hidden).toBe(false);
        const input = f.document.createElement('input');
        f.document.body.appendChild(input);
        expect(press({}, [input]).defaultPrevented).toBe(false);
        expect(press({}, [f.document.body]).defaultPrevented).toBe(true);
        expect(runtime.getState().hidden).toBe(true);
        expect(press({code: 'Abc', key: 'h'}).defaultPrevented).toBe(true);
        expect(runtime.getState().hidden).toBe(false);
        expect(press({}, []).defaultPrevented).toBe(true);
        expect(runtime.getState().hidden).toBe(true);
        runtime.feature.unmount!();
        expect(f.document.getElementById('fluent-read-highlight-visibility-toggle')).toBeNull();
        expect(storageListeners.size).toBe(0);
        expect(removeListener).toHaveBeenCalledTimes(1);
        runtime.feature.unmount!();
        await Promise.resolve(); await Promise.resolve();
        data[visualHiddenKey] = true;
        const second = new AbortController();
        runtime.feature.mount({ctx: {} as never, signal: second.signal, isCurrent: () => true});
        await Promise.resolve(); await Promise.resolve();
        expect(runtime.getState().hidden).toBe(true);
        second.abort();
    });
    it('guards storage reads, unsupported browsers, toggle port restrictions and storage listener failures', async () => {
        const f = fixture('<article><p id="paragraph">The extraordinary algorithm preserves original paragraphs.</p></article>', true, false);
        const runtime = createPageInformationHighlightRuntime({document: f.document, config: {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults}}});
        runtime.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        runtime.setVisualHidden(true);
        runtime.feature.unmount!();
        await Promise.resolve();
        const deferredRead = (() => {let resolve!: (value: Record<string, unknown>) => void; const promise = new Promise<Record<string, unknown>>(res => {resolve = res;}); return {promise, resolve};})();
        vi.stubGlobal('chrome', {storage: {local: {get: vi.fn(() => deferredRead.promise), set: vi.fn(() => Promise.resolve())}, onChanged: {addListener: vi.fn(), removeListener: vi.fn()}}});
        const top = fixture('<article><p id="paragraph">The extraordinary algorithm preserves original paragraphs.</p></article>', true, true);
        const pendingRuntime = createPageInformationHighlightRuntime({document: top.document, config: {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults}}});
        const pendingController = new AbortController();
        pendingRuntime.feature.mount({ctx: {} as never, signal: pendingController.signal, isCurrent: () => true});
        pendingRuntime.feature.unmount!();
        deferredRead.resolve({});
        await Promise.resolve(); await Promise.resolve();
        const rejectingRuntime = createPageInformationHighlightRuntime({document: top.document, config: {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults}}});
        vi.stubGlobal('chrome', {storage: {local: {get: vi.fn(() => Promise.reject(new Error('fail'))), set: vi.fn(() => Promise.resolve())}, onChanged: {addListener: vi.fn(), removeListener: vi.fn()}}});
        rejectingRuntime.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        await Promise.resolve(); await Promise.resolve();
        rejectingRuntime.feature.unmount!();
        const throwingRuntime = createPageInformationHighlightRuntime({document: top.document, config: {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults}}});
        vi.stubGlobal('chrome', {storage: {local: {get: vi.fn(() => {throw new Error('sync get');}), set: vi.fn()}, onChanged: {addListener: vi.fn(() => {throw new Error('add');}), removeListener: vi.fn(() => {throw new Error('remove');})}}});
        throwingRuntime.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        expect(top.document.getElementById('fluent-read-highlight-visibility-toggle')).toBeTruthy();
        throwingRuntime.feature.unmount!();
        let allowed = true;
        const restricted = fixture('<article><p id="paragraph">The extraordinary algorithm preserves original paragraphs.</p></article>', true, true);
        const restrictedRuntime = createPageInformationHighlightRuntime({document: restricted.document, config: {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults, hotkeyEnabled: false}}, canToggle: () => allowed});
        const restrictedActivation = new AbortController();
        restrictedRuntime.feature.mount({ctx: {} as never, signal: restrictedActivation.signal, isCurrent: () => true});
        const restrictedHost = restricted.document.getElementById('fluent-read-highlight-visibility-toggle') as HTMLElement;
        expect(restrictedHost.style.display).toBe('');
        allowed = false;
        restrictedRuntime.setVisualHidden(true);
        expect(restrictedHost.style.display).toBe('none');
        allowed = true;
        restrictedRuntime.setVisualHidden(false);
        expect(restrictedHost.style.display).toBe('');
        const press = (f2: ReturnType<typeof fixture>) => {
            const event = new f2.window.Event('keydown', {bubbles: true, cancelable: true}) as KeyboardEvent;
            Object.assign(event, {altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, repeat: false, key: 'h', code: 'KeyH'});
            Object.defineProperty(event, 'isTrusted', {value: true});
            Object.defineProperty(event, 'composedPath', {value: () => []});
            f2.document.dispatchEvent(event);
            return event;
        };
        allowed = false;
        expect(press(restricted).defaultPrevented).toBe(false);
        allowed = true;
        expect(press(restricted).defaultPrevented).toBe(true);
        restrictedRuntime.feature.unmount!();
        restrictedActivation.abort();
        const unsupported = fixture('<article><p>Unsupported browser paragraph.</p></article>', false, true);
        const unsupportedRuntime = createPageInformationHighlightRuntime({document: unsupported.document, config: {on: true, uiLanguage: 'zh-CN', informationHighlight: {...defaults, enabled: true, hotkeyEnabled: false}}});
        unsupportedRuntime.feature.mount({ctx: {} as never, signal: new AbortController().signal, isCurrent: () => true});
        const unsupportedHost = unsupported.document.getElementById('fluent-read-highlight-visibility-toggle') as HTMLElement;
        expect(unsupportedHost).toBeTruthy();
        expect(unsupportedHost.style.display).toBe('none');
        pageNotice.mockClear();
        press(unsupported);
        expect(pageNotice).toHaveBeenLastCalledWith('当前浏览器不支持智能高亮', 'error', {key: 'information-highlight'});
        unsupportedRuntime.setVisualHidden(true);
        expect(unsupportedHost.style.display).toBe('none');
        unsupportedRuntime.feature.unmount!();
    });

    it('reads controller visibility directly and tolerates a throwing defaultView getter', () => {
        const direct = fixture();
        const controller = installInformationHighlight(direct.document, {...defaults}, {});
        expect(controller.isVisualHidden()).toBe(false);
        controller.setVisualHidden(true);
        expect(controller.isVisualHidden()).toBe(true);
        controller.dispose();
        const broken = fixture();
        Object.defineProperty(broken.document, 'defaultView', {configurable: true, get() {throw new Error('no view');}});
        const runtime = createPageInformationHighlightRuntime({document: broken.document, config: {on: true, informationHighlight: {...defaults}}});
        expect(runtime.feature.id).toBe('information-highlight');
    });
});
