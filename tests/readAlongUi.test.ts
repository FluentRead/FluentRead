/**
 * @file tests/readAlongUi.test.ts
 * 文件职责：验证 Read-Along 句队列状态机、EPUB srcdoc iframe 跨文档 CSS.highlights 隔离、控制器回退与 ReadAlongBar.vue 真实组件交互。
 * 主要内容：覆盖 `core/readAlong.ts` 三轨分句与 EPUB CFI/PDF 页码映射；验证 `ui/readAlongHighlight.ts` 严格在 `iframe.contentWindow.CSS.highlights` 注册并清理、不污染父窗口且不抢用户滚动；覆盖 `services/readAlongController.ts` Port 预取与 Web Speech 回退；挂载真实 `ReadAlongBar.vue` SFC 验证轨道切换、倍速、播放/暂停/继续/停止、上下句、键盘快捷键、ARIA 与八语言 `readAlongMessages` 完备性。
 * 模块边界：通过 linkedom 与 Vue custom renderer 驱动真实 SFC，不启动浏览器或外部网络。
 */
import './helpers/vueDomFixture';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createRenderer, h, nextTick, ref} from 'vue';
import {
    READ_ALONG_RATES,
    buildReadAlongQueue,
    normalizeReadAlongRate,
    resolveReadAlongLanguage,
    splitTextIntoReadAlongSentences,
    stepReadAlongIndex,
    type ReadAlongStateSnapshot,
    type ReadAlongTrack,
} from '@/src/features/document-translation/core/readAlong';
import {
    READ_ALONG_HIGHLIGHT_CSS,
    READ_ALONG_SENTENCE_HIGHLIGHT_NAME,
    READ_ALONG_WORD_HIGHLIGHT_NAME,
    createReadAlongHighlighter,
} from '@/src/features/document-translation/ui/readAlongHighlight';
import {
    createReadAlongController,
    type ReadAlongFallbackCallbacks,
    type ReadAlongPortLike,
} from '@/src/features/document-translation/services/readAlongController';
import ReadAlongBar from '@/src/features/document-translation/ui/ReadAlongBar.vue';
import {readAlongChineseMessages, readAlongMessages} from '@/src/core/i18n/messages/readAlong';
import {UI_LANGUAGE_OPTIONS} from '@/src/core/i18n/language';
import type {ParsedDocument} from '@/src/features/document-translation/core/document';

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}));

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

function installMockRange(doc: Document): void {
    (doc as unknown as {createRange: () => Range}).createRange = () => {
        const range = {
            startContainer: null as Node | null,
            startOffset: 0,
            endContainer: null as Node | null,
            endOffset: 0,
            setStart(node: Node, offset: number) { this.startContainer = node; this.startOffset = offset; },
            setEnd(node: Node, offset: number) { this.endContainer = node; this.endOffset = offset; },
        };
        return range as unknown as Range;
    };
}

function createStubWindow(extra: Record<string, unknown> = {}) {
    const bus = new EventTarget();
    return Object.assign({
        addEventListener: bus.addEventListener.bind(bus),
        removeEventListener: bus.removeEventListener.bind(bus),
        dispatchEvent: bus.dispatchEvent.bind(bus),
    }, extra);
}

describe('Read-Along queue builder and sentence utilities', () => {
    it('builds source, translated, and bilingual-alternating queues with EPUB CFI and PDF page mapping', () => {
        expect(normalizeReadAlongRate(0.2)).toBe(0.75);
        expect(normalizeReadAlongRate(4)).toBe(2);
        expect(normalizeReadAlongRate(Number.NaN)).toBe(1);
        expect(resolveReadAlongLanguage(undefined, 'Hello')).toBe('en-US');
        expect(resolveReadAlongLanguage('auto', '你好世界')).toBe('zh-CN');
        expect(resolveReadAlongLanguage('auto', 'Hello world')).toBe('en-US');
        expect(resolveReadAlongLanguage('en-GB', '你好')).toBe('en-gb');
        expect(stepReadAlongIndex(-1, 1, 0)).toBe(-1);
        expect(stepReadAlongIndex(-1, 1, 3)).toBe(1);
        expect(stepReadAlongIndex(0, -1, 3)).toBe(0);
        expect(stepReadAlongIndex(2, 1, 3)).toBe(2);
        expect(READ_ALONG_RATES).toEqual([0.75, 1, 1.25, 1.5, 1.75, 2]);

        const epubDoc: ParsedDocument = {
            fileName: 'story.epub',
            format: 'epub',
            label: 'ePub',
            segments: [
                {id: 0, source: 'First sentence. Second sentence.'},
                {id: 1, source: 'Chapter two text.'},
                undefined as unknown as {id: number; source: string},
            ],
            parts: [],
            binary: {
                kind: 'epub',
                bytes: new Uint8Array([1]),
                chapters: [
                    {path: 'ch1.xhtml', source: '<p>First</p>', segmentOffset: 0, segmentCount: 2, title: 'Ch1'},
                    {path: 'ch2.xhtml', source: '<p>Second</p>', segmentOffset: 1, segmentCount: 2, title: 'Ch2'},
                ],
            },
        };

        // 第 0 段有译文、第 1 段无译文，覆盖 bilingual-alternating 双分支。
        const bilingual = buildReadAlongQueue(epubDoc, ['第一句。第二句。', ''], {
            track: 'bilingual-alternating',
            sourceLanguage: 'auto',
            targetLanguage: 'zh-CN',
            chapterIndex: 0,
        });
        expect(bilingual.map(u => u.role)).toEqual(['source', 'source', 'translated', 'translated', 'source']);
        expect(bilingual[0]!.cfi).toBe('epubcfi(/6/2!/4/2)');
        expect(bilingual[0]!.chapterIndex).toBe(0);

        const sourceOnly = buildReadAlongQueue(epubDoc, ['第一句。'], {
            track: 'source',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            chapterIndex: 0,
        });
        expect(sourceOnly.every(u => u.role === 'source')).toBe(true);

        const translatedFallback = buildReadAlongQueue(epubDoc, ['', ''], {
            track: 'translated',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            chapterIndex: 1,
        });
        expect(translatedFallback).toHaveLength(1);
        expect(translatedFallback[0]!.role).toBe('source');

        const pdfDoc: ParsedDocument = {
            fileName: 'p.pdf',
            format: 'pdf',
            label: 'PDF',
            segments: [{id: 0, source: '<g1>Hello</g1> world.'}, {id: 1, source: '   '}],
            parts: [],
            binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 3, width: 100, height: 100, segmentIndexes: [0], blocks: []}]},
        };
        const pdfQueue = buildReadAlongQueue(pdfDoc, ['你好世界。'], {
            track: 'translated',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
        });
        expect(pdfQueue[0]).toMatchObject({pageNumber: 3, role: 'translated', text: '你好世界。'});

        // 合并孤立序号与纯标点分片（如 "1."、"1. 2."、尾随 "..." 与纯数字段），防止朗读与预览条出现无意义断片。
        expect(splitTextIntoReadAlongSentences('1. Introduction: Sequence Transduction Without Recurrence', 'en-US')).toEqual([
            {text: '1. Introduction: Sequence Transduction Without Recurrence', offset: 0},
        ]);
        expect(splitTextIntoReadAlongSentences('1. 2. Method overview. Next sentence.', 'en-US').map(s => s.text)).toEqual([
            '1. 2. Method overview.',
            'Next sentence.',
        ]);
        expect(splitTextIntoReadAlongSentences('Hello world. 2026.', 'en-US').map(s => s.text)).toEqual([
            'Hello world. 2026.',
        ]);
        expect(splitTextIntoReadAlongSentences('1. 2.', 'en-US').map(s => s.text)).toEqual([
            '1. 2.',
        ]);
        expect(splitTextIntoReadAlongSentences('2026.', 'en-US').map(s => s.text)).toEqual([
            '2026.',
        ]);

        // Intl.Segmenter 覆盖空语言回退 'en'、含纯空白分片跳过与非法 locale 异常回退正则。
        expect(splitTextIntoReadAlongSentences('Hello.\n   \nWorld!', '').map(s => s.text)).toEqual(['Hello.', 'World!']);
        expect(splitTextIntoReadAlongSentences('Hello! World?', 'invalid___locale').map(s => s.text)).toEqual(['Hello!', 'World?']);

        // Segmenter 返回空结果或不存在时走正则回退（含纯空白行跳过）。
        const origSegmenter = Intl.Segmenter;
        class EmptySegmenter {
            segment() { return [{segment: '   ', index: 0}]; }
        }
        vi.stubGlobal('Intl', {Segmenter: EmptySegmenter});
        expect(splitTextIntoReadAlongSentences('Alpha.\n   \nBeta!', 'en').map(s => s.text)).toEqual(['Alpha.', 'Beta!']);
        vi.stubGlobal('Intl', {});
        expect(splitTextIntoReadAlongSentences('   ', 'en')).toEqual([]);
        expect(splitTextIntoReadAlongSentences('Hello!\n   \nWorld?', 'en').map(s => s.text)).toEqual(['Hello!', 'World?']);
        vi.stubGlobal('Intl', {Segmenter: origSegmenter});
    });
});

describe('EPUB srcdoc iframe cross-document CSS.highlights isolation', () => {
    it('registers highlights strictly on iframe.contentWindow.CSS.highlights, respects manual scroll, and clears cleanly', () => {
        vi.useFakeTimers();
        expect(READ_ALONG_HIGHLIGHT_CSS).toContain(`::highlight(${READ_ALONG_SENTENCE_HIGHLIGHT_NAME})`);
        expect(READ_ALONG_HIGHLIGHT_CSS).toContain(`::highlight(${READ_ALONG_WORD_HIGHLIGHT_NAME})`);

        const parentRegistry = new Map<string, Set<Range>>();
        const iframeRegistry = new Map<string, Set<Range>>();
        class FakeHighlight extends Set<Range> {}

        const {document: iframeDoc} = parseHTML(
            '<html><body><article>'
            + '<section class="reader-unit" data-segment-id="0"><p class="reader-source">Hello <!-- c --><em>world</em> today.</p><p class="reader-translation">你好世界。</p></section>'
            + '<section data-segment="1"><p class="reader-source"></p></section>'
            + '<p class="reader-source" data-segment-id="2">Direct source</p>'
            + '<p class="reader-translation" data-segment-id="3">Direct translation</p>'
            + '<div data-segment-id="4">Plain fallback</div>'
            + '</article></body></html>',
        );
        // 注入空文本节点，覆盖 collectTextNodes 空串跳过分支。
        iframeDoc.querySelector('.reader-source')!.appendChild(iframeDoc.createTextNode(''));
        installMockRange(iframeDoc);
        const iframeWin = createStubWindow({Highlight: FakeHighlight, CSS: {highlights: iframeRegistry}});
        const scrollIntoView = vi.fn();
        for (const el of Array.from(iframeDoc.querySelectorAll('p, div'))) {
            el.scrollIntoView = scrollIntoView;
        }
        Object.defineProperty(iframeDoc, 'defaultView', {value: iframeWin, configurable: true});
        vi.stubGlobal('window', {Highlight: FakeHighlight, CSS: {highlights: parentRegistry}});

        let reduced = false;
        const onUserScrollInterrupt = vi.fn();
        const highlighter = createReadAlongHighlighter({
            onUserScrollInterrupt,
            reducedMotion: () => reduced,
        });

        // 未附加文档时返回 false。
        expect(highlighter.highlight({segmentIndex: 0, role: 'source', sentenceText: 'Hello'})).toBe(false);
        expect(highlighter.scrollToActive()).toBe(false);

        highlighter.attach(iframeDoc);
        highlighter.attach(iframeDoc); // 幂等

        // 高亮原文句与词：仅写入 iframeRegistry，父窗口 parentRegistry 保持完全空白！
        expect(highlighter.highlight(
            {segmentIndex: 0, role: 'source', sentenceText: 'Hello world today.', progress: {start: 6, end: 11, fraction: 0.5, estimated: true}},
            {followViewport: true},
        )).toBe(true);
        expect(parentRegistry.size).toBe(0);
        expect(iframeRegistry.get(READ_ALONG_SENTENCE_HIGHLIGHT_NAME)?.size).toBe(1);
        expect(iframeRegistry.get(READ_ALONG_WORD_HIGHLIGHT_NAME)?.size).toBe(1);
        expect(scrollIntoView).toHaveBeenCalledWith({block: 'center', behavior: 'smooth'});

        // reducedMotion = true 时使用 'auto'。
        reduced = true;
        expect(highlighter.scrollToActive()).toBe(true);
        expect(scrollIntoView).toHaveBeenLastCalledWith({block: 'center', behavior: 'auto'});

        // 程序滚动释放计时器期间的 wheel 不误触发手动滚动中断。
        iframeWin.dispatchEvent(new Event('wheel'));
        expect(onUserScrollInterrupt).not.toHaveBeenCalled();

        // 计时器过后用户手动滚轮 -> 通知暂停自动跟随。
        vi.advanceTimersByTime(400);
        iframeWin.dispatchEvent(new Event('wheel'));
        expect(onUserScrollInterrupt).toHaveBeenCalledTimes(1);

        // 词进度越界时清除 wordHighlight，但不抛错。
        expect(highlighter.highlight({
            segmentIndex: 0,
            role: 'source',
            sentenceText: 'Hello world today.',
            progress: {start: 500, end: 510, fraction: 1, estimated: true},
        })).toBe(true);
        expect(iframeRegistry.has(READ_ALONG_WORD_HIGHLIGHT_NAME)).toBe(false);

        // 译文高亮（同时触发未传 progress 时清理先前 wordHighlight）、未命中句子文本时回退整段、直接命中自身选择器与回退容器。
        expect(highlighter.highlight({segmentIndex: 0, role: 'translated', sentenceText: '你好世界。'})).toBe(true);
        expect(highlighter.highlight({segmentIndex: 0, role: 'translated', sentenceText: 'unmatched sentence'})).toBe(true);
        expect(highlighter.highlight({segmentIndex: 2, role: 'source', sentenceText: 'Direct source'})).toBe(true);
        expect(highlighter.highlight({segmentIndex: 3, role: 'translated', sentenceText: 'Direct translation'})).toBe(true);
        expect(highlighter.highlight({segmentIndex: 4, role: 'source', sentenceText: 'Plain fallback'})).toBe(true);
        expect(highlighter.highlight({segmentIndex: 4, role: 'translated', sentenceText: 'Plain fallback'})).toBe(true);

        // 空文本段与不存在段落清理高亮。
        expect(highlighter.highlight({segmentIndex: 1, role: 'source', sentenceText: ''})).toBe(true);
        expect(highlighter.highlight({segmentIndex: 99, role: 'source', sentenceText: 'Missing'})).toBe(false);
        expect(iframeRegistry.size).toBe(0);

        // createRange 不支持 setStart（如原生 linkedom）时安全降级不抛错。
        const brokenRangeDoc = parseHTML('<html><body><div data-segment-id="0">Hi</div></body></html>');
        Object.defineProperty(brokenRangeDoc.document, 'defaultView', {
            value: createStubWindow({Highlight: FakeHighlight, CSS: {highlights: new Map()}}),
            configurable: true,
        });
        highlighter.attach(brokenRangeDoc.document);
        expect(highlighter.highlight({segmentIndex: 0, role: 'source', sentenceText: 'Hi'})).toBe(true);
        expect(highlighter.scrollToActive()).toBe(false); // 无 scrollIntoView 方法

        // 无 CSS.highlights 能力与无 defaultView 的文档安全降级。
        const noCssDoc = parseHTML('<html><body><div data-segment-id="0">NoCSS</div></body></html>');
        Object.defineProperty(noCssDoc.document, 'defaultView', {value: {}, configurable: true});
        highlighter.attach(noCssDoc.document);
        expect(highlighter.highlight({segmentIndex: 0, role: 'source', sentenceText: 'NoCSS'})).toBe(true);
        const nullViewDoc = parseHTML('<html><body><div data-segment-id="0">NoView</div></body></html>');
        Object.defineProperty(nullViewDoc.document, 'defaultView', {value: null, configurable: true});
        highlighter.attach(nullViewDoc.document);
        expect(highlighter.highlight({segmentIndex: 0, role: 'source', sentenceText: 'NoView'})).toBe(false);
        highlighter.attach(null);
        expect(highlighter.highlight({segmentIndex: 0, role: 'source', sentenceText: 'NoCSS'})).toBe(false);

        // 默认无参构造函数（不传 onUserScrollInterrupt / reducedMotion）与在途滚动释放计时器在 dispose 时立即清理（覆盖 141-142）。
        const bareHighlighter = createReadAlongHighlighter();
        bareHighlighter.attach(iframeDoc);
        bareHighlighter.highlight({segmentIndex: 0, role: 'source', sentenceText: 'Hello world today.'}, {followViewport: true});
        bareHighlighter.dispose();
        const bareHighlighter2 = createReadAlongHighlighter();
        bareHighlighter2.attach(iframeDoc);
        iframeWin.dispatchEvent(new Event('wheel'));
        bareHighlighter2.dispose();

        // 重新附加并测试 clear（含注册表已被外部覆写不误删）与 dispose。
        highlighter.attach(iframeDoc);
        highlighter.highlight({segmentIndex: 0, role: 'source', sentenceText: 'Hello world today.', progress: {start: 0, end: 5, fraction: 0.5, estimated: true}});
        iframeRegistry.set(READ_ALONG_SENTENCE_HIGHLIGHT_NAME, new FakeHighlight());
        iframeRegistry.set(READ_ALONG_WORD_HIGHLIGHT_NAME, new FakeHighlight());
        highlighter.clear();
        expect(iframeRegistry.size).toBe(2);
        iframeRegistry.clear();
        highlighter.highlight({segmentIndex: 0, role: 'source', sentenceText: 'Hello world today.', progress: {start: 0, end: 5, fraction: 0.5, estimated: true}});
        highlighter.clear();
        expect(iframeRegistry.size).toBe(0);
        highlighter.dispose();
        iframeWin.dispatchEvent(new Event('wheel'));
        expect(onUserScrollInterrupt).toHaveBeenCalledTimes(1);
    });
});

describe('ReadAlongController port prefetch, fallback & lifecycle', () => {
    it('prefetches Ahead=2 over runtime.Port, handles progress/state/pause/resume/step, and falls back to Web Speech', () => {
        const sent: Array<{type: string; generation?: number; action?: string}> = [];
        let portListener: ((msg: unknown) => void) | undefined;
        let disconnectListener: (() => void) | undefined;
        let throwOnPortPost = false;
        let throwOnDisconnect = false;
        const disconnect = vi.fn(() => { if (throwOnDisconnect) throw new Error('already closed'); });
        const fakePort: ReadAlongPortLike = {
            postMessage: (m) => {
                if (throwOnPortPost) throw new Error('disconnected');
                sent.push(m as {type: string; generation?: number; action?: string});
            },
            onMessage: {addListener: fn => { portListener = fn; }, removeListener: vi.fn()},
            onDisconnect: {addListener: fn => { disconnectListener = fn; }, removeListener: vi.fn()},
            disconnect,
        };
        const highlighter = {
            highlight: vi.fn(() => true),
            clear: vi.fn(),
            scrollToActive: vi.fn(() => true),
        };
        let fallbackCbs: ReadAlongFallbackCallbacks | undefined;
        const fallbackStop = vi.fn();
        const states: ReadAlongStateSnapshot[] = [];
        const followChanges: boolean[] = [];

        const controller = createReadAlongController({
            sessionId: 'doc-1',
            connectPort: () => fakePort,
            fallbackSpeak: (_u, _r, cbs) => {
                fallbackCbs = cbs;
                return fallbackStop;
            },
            highlighter,
            onStateChange: (s) => states.push(s),
            onFollowPausedChange: (p) => followChanges.push(p),
        });

        // 空队列边界保护。
        controller.play();
        controller.step(1);
        controller.pause();
        controller.resume();
        controller.markUserScrollInterrupt();

        controller.setQueue([
            {utteranceId: '0:0:source', segmentIndex: 0, role: 'source', text: 'One sentence.', language: 'en-US', charOffsetInSegment: 0},
            {utteranceId: '0:0:translated', segmentIndex: 0, role: 'translated', text: '第一句。', language: 'zh-CN', charOffsetInSegment: 0},
            {utteranceId: '1:0:source', segmentIndex: 1, role: 'source', text: 'Next sentence.', language: 'en-US', charOffsetInSegment: 0},
        ]);

        // 空闲态 step 只移动指针不启动播放。
        controller.step(1);
        expect(controller.getState().activeIndex).toBe(1);
        controller.step(-1);
        expect(controller.getState().activeIndex).toBe(0);

        controller.play();
        const enqueued = sent.filter(m => m.type === 'READ_ALONG_ENQUEUE');
        expect(enqueued).toHaveLength(2);
        const gen = enqueued[0]!.generation!;

        // 忽略非法消息、错误 session、过期代次。
        portListener!({type: 'INVALID'});
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'other', generation: gen, phase: 'playing'});
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen - 1, phase: 'playing'});
        expect(controller.getState().backendLabel).toBeUndefined();

        // 合法代次状态更新与进度事件（含切句、同句、buffering、无 activeUtteranceId、未知 activeUtteranceId）。
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'preparing'});
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'buffering'});
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'playing'});
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'playing', activeUtteranceId: 'unknown-id'});
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'playing', activeUtteranceId: '0:0:source', backend: 'webgpu'});
        expect(controller.getState().backendLabel).toBe('kokoro-webgpu');

        portListener!({
            type: 'READ_ALONG_PROGRESS',
            sessionId: 'doc-1',
            generation: gen,
            utteranceId: '0:0:source',
            progress: {start: 0, end: 3, fraction: 0.5, estimated: true},
            currentTime: 0.2,
            duration: 0.4,
        });
        portListener!({
            type: 'READ_ALONG_PROGRESS',
            sessionId: 'doc-1',
            generation: gen,
            utteranceId: '0:0:translated',
            progress: {start: 0, end: 2, fraction: 0.5, estimated: true},
            currentTime: 0.1,
            duration: 0.4,
        });
        expect(controller.getState().activeIndex).toBe(1);

        // 手动滚动中断与一键回到朗读位置。
        controller.markUserScrollInterrupt();
        controller.markUserScrollInterrupt(); // 幂等
        expect(followChanges).toEqual([true]);
        expect(controller.returnToActive()).toBe(true);
        expect(followChanges).toEqual([true, false]);
        expect(states.length).toBeGreaterThan(0);

        // 暂停、调速、继续、暂停态迟到进度不预取、运行态 step。
        controller.pause();
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'paused', backend: 'wasm'});
        portListener!({
            type: 'READ_ALONG_PROGRESS',
            sessionId: 'doc-1',
            generation: gen,
            utteranceId: '1:0:source',
            progress: {start: 0, end: 2, fraction: 0.2, estimated: true},
            currentTime: 0.1,
            duration: 0.5,
        });
        // 回到句 1 以继续测试 ended 自动推进到句 2。
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'playing', activeUtteranceId: '0:0:translated'});
        controller.pause();
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'paused', backend: 'wasm'});
        expect(controller.getState().backendLabel).toBe('kokoro-wasm');
        controller.setRate(1.5);
        controller.resume();
        expect(controller.getState().phase).toBe('playing');

        // 句末 ended 自动推进到第 3 句，再次 ended 回到 idle。
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'ended'});
        expect(controller.getState().activeIndex).toBe(2);
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen, phase: 'ended'});
        expect(controller.getState().phase).toBe('idle');

        // 再次播放并触发 Kokoro 未下载模型错误 -> 平滑回退 Web Speech。
        controller.play(0);
        const gen2 = sent.filter(m => m.type === 'READ_ALONG_ENQUEUE').at(-1)!.generation!;
        portListener!({
            type: 'READ_ALONG_STATE',
            sessionId: 'doc-1',
            generation: gen2,
            phase: 'error',
            errorCode: 'local-tts-model-not-downloaded',
            error: 'missing',
        });
        expect(disconnect).toHaveBeenCalled();
        expect(controller.getState().backendLabel).toBe('web-speech');
        fallbackCbs!.onStart();
        expect(controller.getState().phase).toBe('playing');
        fallbackCbs!.onBoundary(0);
        fallbackCbs!.onBoundary(-1); // 负索引无匹配词忽略
        // Web Speech 暂停与恢复。
        controller.pause();
        expect(controller.getState().phase).toBe('paused');
        controller.resume();
        fallbackCbs!.onEnd(); // 推进到 1
        fallbackCbs!.onEnd(); // 推进到 2
        fallbackCbs!.onEnd(); // 结束回 idle
        expect(controller.getState().phase).toBe('idle');

        // 运行态 step、语言不支持回退、普通错误（有/无文案）、idle 事件、空闲调速、端口错误与断开清理。
        controller.play(0);
        const gen3 = sent.filter(m => m.type === 'READ_ALONG_ENQUEUE').at(-1)!.generation!;
        portListener!({
            type: 'READ_ALONG_STATE',
            sessionId: 'doc-1',
            generation: gen3,
            phase: 'error',
            errorCode: 'local-tts-language-unsupported',
        });
        expect(controller.getState().backendLabel).toBe('web-speech');
        controller.stop();

        controller.play(0);
        controller.step(1);
        const gen4 = sent.filter(m => m.type === 'READ_ALONG_ENQUEUE').at(-1)!.generation!;
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen4, phase: 'error', error: 'Custom err'});
        expect(controller.getState().errorMessage).toBe('Custom err');
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen4, phase: 'error'});
        expect(controller.getState().phase).toBe('error');
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen4, phase: 'idle'});
        expect(controller.getState().phase).toBe('idle');
        controller.setRate(1.25); // 空闲态仅更新本地倍速，不发控制包
        throwOnPortPost = true;
        throwOnDisconnect = true;
        controller.stop();
        disconnectListener?.();
        controller.setTrack('source');
        controller.setTrack('source'); // 幂等
        controller.setFollowViewport(false);
        controller.markUserScrollInterrupt(); // followViewport=false 时忽略
        controller.setFollowViewport(true);
        // 播放态手动滚动中断后直接 dispose，再调用 setFollowViewport(true) 覆盖 disposed 守卫（line 116）。
        throwOnPortPost = false;
        controller.play(0);
        controller.markUserScrollInterrupt();
        controller.dispose();
        controller.dispose(); // 幂等
        controller.setFollowViewport(true);
        controller.setTrack('translated'); // dispose 后 emitState 静默忽略
        // dispose 后忽略迟到回调。
        portListener!({type: 'READ_ALONG_STATE', sessionId: 'doc-1', generation: gen4, phase: 'playing'});

        // 无 port 且无 fallbackSpeak 时直接回退 idle；有 fallbackSpeak 时走错误回调。
        const noPortCtrl = createReadAlongController({
            sessionId: 'doc-2',
            highlighter,
            fallbackSpeak: (_u, _r, cbs) => {
                fallbackCbs = cbs;
                return vi.fn();
            },
        });
        noPortCtrl.setQueue([{utteranceId: '0:0:source', segmentIndex: 0, role: 'source', text: 'Hi', language: 'en', charOffsetInSegment: 0}]);
        noPortCtrl.play();
        fallbackCbs!.onError('speech err');
        expect(noPortCtrl.getState().phase).toBe('error');
        noPortCtrl.dispose();
        // dispose 后迟到 fallback 回调全部静默忽略。
        fallbackCbs!.onStart();
        fallbackCbs!.onBoundary(0);
        fallbackCbs!.onEnd();
        fallbackCbs!.onError('late');

        const bareCtrl = createReadAlongController({sessionId: 'doc-3', highlighter});
        bareCtrl.setQueue([{utteranceId: '0:0:source', segmentIndex: 0, role: 'source', text: 'Hi', language: 'en', charOffsetInSegment: 0}]);
        bareCtrl.play();
        expect(bareCtrl.getState().phase).toBe('idle');
        bareCtrl.dispose();
    });
});

describe('ReadAlongBar.vue real SFC UI & 8-language i18n', () => {
    it('renders controls, handles track/rate/transport/follow events, keyboard shortcuts, and cleans up on unmount', async () => {
        const {document, window: domWindow} = parseHTML('<html><body></body></html>');
        const stubWindow = createStubWindow({HTMLElement: domWindow.HTMLElement});
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', stubWindow);
        vi.stubGlobal('HTMLElement', domWindow.HTMLElement);
        const removeSpy = vi.spyOn(stubWindow, 'removeEventListener');

        const state = ref<ReadAlongStateSnapshot>({
            phase: 'idle',
            track: 'bilingual-alternating',
            rate: 1,
            followViewport: true,
            activeIndex: 0,
            totalCount: 3,
            activeUtterance: {
                utteranceId: '0:0:source',
                segmentIndex: 0,
                role: 'source',
                text: 'Active sentence preview',
                language: 'en-US',
                charOffsetInSegment: 0,
            },
            progress: {start: 0, end: 6, fraction: 0.5, estimated: true},
            backendLabel: 'kokoro-webgpu',
        });
        const hasTranslation = ref(true);
        const userScrollPaused = ref(false);
        const events: string[] = [];

        const renderer = createRenderer<any, any>({
            createElement: tag => document.createElement(tag),
            createText: value => document.createTextNode(value),
            createComment: value => document.createComment(value),
            setText: (node, text) => { node.nodeValue = text; },
            setElementText: (node, text) => { node.textContent = text; },
            parentNode: node => node.parentNode,
            nextSibling: node => node.nextSibling,
            insert: (node, parent, anchor) => parent.insertBefore(node, anchor || null),
            remove: node => node.remove(),
            patchProp: (node, key, old, value) => {
                if (key.startsWith('on')) {
                    const event = key.slice(2).toLowerCase();
                    if (old) node.removeEventListener(event, old);
                    if (value) node.addEventListener(event, value);
                } else if (key === 'style') {
                    for (const [k, v] of Object.entries(value || {})) node.style.setProperty(k, String(v));
                } else if (key === 'value') {
                    node.setAttribute('value', String(value ?? ''));
                } else if (value == null || (value === false && !key.startsWith('aria-'))) {
                    node.removeAttribute(key);
                } else {
                    node.setAttribute(key, String(value));
                }
            },
        });

        const host = document.createElement('div');
        document.body.append(host);
        const app = renderer.createApp({
            setup: () => () => h(ReadAlongBar, {
                state: state.value,
                hasTranslation: hasTranslation.value,
                userScrollPaused: userScrollPaused.value,
                onPlay: () => events.push('play'),
                onPause: () => events.push('pause'),
                onResume: () => events.push('resume'),
                onStop: () => events.push('stop'),
                onPrev: () => events.push('prev'),
                onNext: () => events.push('next'),
                'onUpdate:track': (t: ReadAlongTrack) => events.push(`track:${t}`),
                'onUpdate:rate': (r: number) => events.push(`rate:${r}`),
                onToggleFollow: () => events.push('toggle-follow'),
                onReturnToActive: () => events.push('return'),
                onClose: () => events.push('close'),
            }),
        });
        app.mount(host);
        await nextTick();

        const click = (sel: string) => host.querySelector(sel)!.dispatchEvent(new domWindow.Event('click', {bubbles: true}));
        click('[data-testid="read-along-toggle"]');
        click('[data-testid="read-along-next"]');
        click('[data-testid="read-along-track-source"]');
        click('[data-testid="read-along-follow"]');
        click('[data-testid="read-along-close"]');

        const rateSelect = host.querySelector('[data-testid="read-along-rate"]') as HTMLSelectElement;
        Object.defineProperty(rateSelect, 'value', {value: '1.5', configurable: true});
        rateSelect.dispatchEvent(new domWindow.Event('change', {bubbles: true}));

        // 播放态 + 手动滚动暂停跟随 -> 显示回到朗读位置按钮与停止按钮。
        state.value = {...state.value, phase: 'playing', activeIndex: 1, progress: undefined, backendLabel: 'kokoro-wasm'};
        userScrollPaused.value = true;
        await nextTick();
        click('[data-testid="read-along-toggle"]');
        click('[data-testid="read-along-prev"]');
        click('[data-testid="read-along-stop"]');
        click('[data-testid="read-along-return"]');

        // 暂停态点击主按钮 -> resume；键盘快捷键验证（含修饰键、输入框、边界索引与无关按键）。
        state.value = {...state.value, phase: 'paused', backendLabel: 'web-speech'};
        await nextTick();
        click('[data-testid="read-along-toggle"]');

        const key = (k: string, opts: {target?: unknown; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; defaultPrevented?: boolean} = {}) => {
            const ev = new Event('keydown', {cancelable: true});
            Object.defineProperty(ev, 'key', {value: k});
            if (opts.ctrlKey) Object.defineProperty(ev, 'ctrlKey', {value: true});
            if (opts.metaKey) Object.defineProperty(ev, 'metaKey', {value: true});
            if (opts.altKey) Object.defineProperty(ev, 'altKey', {value: true});
            if (opts.defaultPrevented) ev.preventDefault();
            if (opts.target !== undefined) Object.defineProperty(ev, 'target', {value: opts.target});
            stubWindow.dispatchEvent(ev);
        };
        key(' ');
        key('ArrowLeft');
        key('ArrowRight');
        key('Escape');
        key('x');
        key(' ', {ctrlKey: true});
        key(' ', {metaKey: true});
        key(' ', {altKey: true});
        key(' ', {defaultPrevented: true});
        key(' ', {target: document.createElement('input')});
        key(' ', {target: document.createElement('textarea')});
        key(' ', {target: document.createElement('select')});
        const ceDiv = document.createElement('div');
        Object.defineProperty(ceDiv, 'isContentEditable', {value: true});
        key(' ', {target: ceDiv});
        key(' ', {target: document.createElement('div')});

        // 其余状态渲染（preparing / buffering / error / 无预览句但有队列 / 无译文禁用 / 空队列）与边界快捷键。
        hasTranslation.value = false;
        for (const phase of ['preparing', 'buffering', 'error'] as const) {
            state.value = {...state.value, phase, errorMessage: phase === 'error' ? 'Failed' : undefined, backendLabel: undefined};
            await nextTick();
        }
        // 纯序号/标点片段（如 "1."）自动过滤并平滑回退为快捷键提示，不向用户展示孤立断片。
        state.value = {
            ...state.value,
            phase: 'idle',
            totalCount: 3,
            activeIndex: 0,
            activeUtterance: {
                utteranceId: '0:0:source',
                segmentIndex: 0,
                role: 'source',
                text: ' 1. ',
                language: 'en-US',
                charOffsetInSegment: 0,
            },
            errorMessage: undefined,
        };
        await nextTick();
        expect(host.querySelector('.read-along-preview')?.textContent?.trim()).toBe('readAlong.shortcutsHint');

        state.value = {...state.value, phase: 'idle', totalCount: 3, activeIndex: 0, activeUtterance: undefined, errorMessage: undefined};
        await nextTick();
        key('ArrowLeft'); // 首句时 ArrowLeft 不触发 prev
        state.value = {...state.value, activeIndex: 2};
        await nextTick();
        key('ArrowRight'); // 末句时 ArrowRight 不触发 next
        state.value = {...state.value, phase: 'idle', totalCount: 0, activeIndex: -1, activeUtterance: undefined, errorMessage: undefined};
        await nextTick();
        key(' ');
        key('ArrowLeft');
        key('ArrowRight');
        key('Escape');

        expect(events).toContain('play');
        expect(events).toContain('pause');
        expect(events).toContain('resume');
        expect(events).toContain('stop');
        expect(events).toContain('prev');
        expect(events).toContain('next');
        expect(events).toContain('track:source');
        expect(events).toContain('rate:1.5');
        expect(events).toContain('toggle-follow');
        expect(events).toContain('return');
        expect(events).toContain('close');

        app.unmount();
        expect(removeSpy).toHaveBeenCalledWith('keydown', expect.any(Function));
    });

    it('ships complete, placeholder-consistent 8-language i18n bundles for readAlong', () => {
        const baseKeys = Object.keys(readAlongChineseMessages).sort() as (keyof typeof readAlongChineseMessages)[];
        expect(baseKeys.length).toBeGreaterThanOrEqual(20);
        for (const {value: locale} of UI_LANGUAGE_OPTIONS) {
            const bundle = readAlongMessages[locale];
            expect(Object.keys(bundle).sort(), locale).toEqual(baseKeys);
            for (const key of baseKeys) {
                expect(bundle[key]?.trim(), `${locale}:${key}`).not.toBe('');
                expect(bundle[key], `${locale}:${key}`).not.toMatch(/^\[[a-z]{2}-[A-Z]{2}\]/u);
                const expectedParams = [...readAlongChineseMessages[key].matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort();
                const actualParams = [...bundle[key].matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort();
                expect(actualParams, `${locale}:${key}`).toEqual(expectedParams);
            }
        }
    });

    it('resolves async ReadAlongBar export from document-translation/public', async () => {
        const publicMod = await import('@/src/features/document-translation/public');
        const loader = (publicMod.ReadAlongBar as unknown as {__asyncLoader?: () => Promise<unknown>}).__asyncLoader;
        expect(typeof loader).toBe('function');
        const resolved = await loader!();
        expect(resolved).toBeTruthy();
    });
});
