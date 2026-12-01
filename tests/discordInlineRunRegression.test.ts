import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {styles} from '@/src/core/config/constants';

const harness = vi.hoisted(() => ({
    requests: vi.fn<(origins: readonly string[]) => Promise<string[]>>(async (origins) =>
        origins.map((origin) => `译:${origin}`),
    ),
    retryCallbacks: [] as Array<() => void>,
    config: {
        on: true,
        personalCorrectionsEnabled: false,
        pageTitleTranslationEnabled: false,
        service: 'bilibili',
        hoverTranslationService: '',
        model: {} as Record<string, string>,
        customModel: {} as Record<string, string>,
        modelThinking: {} as Record<string, Record<string, boolean>>,
        from: 'auto',
        to: 'zh-Hans',
        excludedLanguages: [] as string[],
        useCache: false,
        enableAIContext: false,
        enableAIMultiSegment: false,
        aiMultiSegmentMaxSegments: 8,
        aiMultiSegmentMaxCharacters: 2_000,
        nativeBatchTranslationEnabled: {} as Record<string, boolean>,
        display: 1,
        style: 0,
        longParagraphLineBreakEnabled: false,
        translationBeforeOriginal: false,
        fullPageTranslationMode: 'viewport' as 'viewport' | 'all',
        translationScope: 'content' as 'content' | 'all',
        eagerTranslationCharacters: 0,
        maxConcurrentTranslations: 4,
    },
}));

vi.mock('@/src/services/config/store', () => ({config: harness.config}));
vi.mock('@/src/features/full-page-translation/content/configCheck', () => ({checkConfig: () => true}));
vi.mock('@/src/features/full-page-translation/ui/modalProgressHint', () => ({syncModalTranslationHint: vi.fn()}));
vi.mock('@/src/services/translation/languagePreflight', () => ({
    shouldSkipTranslationWithEvidence: vi.fn(async () => false),
}));
vi.mock('@/src/services/translation/client', () => ({
    translateText: vi.fn(async (origin: string) => (await harness.requests([origin]))[0]!),
    translateTextBatch: vi.fn((origins: readonly string[]) => harness.requests(origins)),
}));
vi.mock('@/src/features/full-page-translation/ui/translationIndicators', () => ({
    insertLoadingSpinner: (node: HTMLElement) => {
        const spinner = node.ownerDocument.createElement('span');
        spinner.className = 'fluent-read-loading';
        spinner.setAttribute('data-fr-translation-owned', 'true');
        node.appendChild(spinner);
        return spinner;
    },
    insertFailedTip: (node: HTMLElement, _message: string, onRetry: () => void) => {
        harness.retryCallbacks.push(onRetry);
        const wrapper = node.ownerDocument.createElement('span');
        wrapper.className = 'fluent-read-retry-wrapper';
        wrapper.setAttribute('data-fr-translation-owned', 'true');
        node.appendChild(wrapper);
        return wrapper;
    },
    showTranslationRetryWait: vi.fn(),
}));

import {
    autoTranslateEnglishPage,
    restoreOriginalContent,
} from '@/src/features/full-page-translation/content/runtime';

const DISCORD_ANNOUNCEMENT_HTML = `<!doctype html><html><head><title>Discord</title></head><body><main><ol id="messages"><li id="chat-messages-1"><div id="message-content-1576954531395280966" class="markup__75297 messageContent_c19a55"><span>Hey</span><span>\n</span><span class="mention wrapper_f61d60 mention interactive" role="button" tabindex="0">@everyone</span><span>\n</span><span class="emojiContainer__75abc" role="button" tabindex="0"><img aria-label=":jigsaw:" alt="🧩" class="emoji" /></span><span> </span><strong><span>New in the beta: a feature you can try today</span></strong><span>\n\nThe new </span><strong><span>side panel</span></strong><span> is available in your browser.\n\nConnect an existing tool and use it alongside the page you are reading:\n• </span><strong><span>Ask about this page.</span></strong><span> The panel can use the current page as context.\n• </span><strong><span>Hand off tasks.</span></strong><span> Ask it to compare information.\n• </span><strong><span>Open your tools.</span></strong><span> Type </span><code class="inline"><span>/</span></code><span> to see available actions.\n\n</span><strong><span>How to turn it on</span></strong><ol start="1"><li><span>Open the settings page.</span></li><li><span>Find the side panel option.</span></li><li><span>Turn it on.</span></li></ol></div></li></ol></main></body></html>`;

interface TestDomHarness {
    document: Document;
    dispatchMutations(records: MutationRecord[]): void;
}

function setupDiscordDom(html: string): TestDomHarness {
    const dom = parseHTML(html);
    const {document, window} = dom;
    window.setTimeout = globalThis.setTimeout.bind(globalThis);
    window.clearTimeout = globalThis.clearTimeout.bind(globalThis);
    window.addEventListener = window.addEventListener ?? (() => undefined);
    window.removeEventListener = window.removeEventListener ?? (() => undefined);
    Object.assign(globalThis, {
        window,
        document,
        Node: window.Node,
        Element: window.Element,
        HTMLElement: window.HTMLElement,
        Text: window.Text,
        DOMParser: window.DOMParser,
        location: new URL('https://discord.com/channels/1501558783065722972/1504378509513195620'),
    });
    Object.defineProperty(window, 'innerHeight', {value: 900, configurable: true});
    window.getComputedStyle = ((element: Element) => {
        const isBlock = ['div', 'ol', 'li', 'p', 'h1', 'h2', 'h3', 'main', 'body', 'html'].includes(element.localName);
        return {
            display: isBlock ? 'block' : 'inline',
            visibility: 'visible',
            opacity: '1',
            whiteSpace: element.closest?.('[id^="message-content-"]') ? 'break-spaces' : 'normal',
            position: 'static',
            overflow: 'visible',
            overflowX: 'visible',
            overflowY: 'visible',
            maxHeight: 'none',
            height: 'auto',
            webkitLineClamp: 'none',
            fontFamily: 'sans-serif',
            color: 'rgb(255, 255, 255)',
            getPropertyValue: () => '',
        } as unknown as CSSStyleDeclaration;
    }) as typeof window.getComputedStyle;

    const rect = {top: 100, bottom: 400, left: 10, right: 500, width: 490, height: 300};
    (window.HTMLElement.prototype as unknown as {getClientRects: () => unknown[]}).getClientRects = () => [rect];
    (window.HTMLElement.prototype as unknown as {getBoundingClientRect: () => typeof rect}).getBoundingClientRect = () => rect;

    class ImmediateIO {
        private readonly observed = new Set<Element>();
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(element: Element) {
            this.observed.add(element);
            queueMicrotask(() => {
                if (this.observed.has(element)) {
                    this.callback([{target: element, isIntersecting: true, intersectionRatio: 1} as IntersectionObserverEntry], this as unknown as IntersectionObserver);
                }
            });
        }
        unobserve(element: Element) { this.observed.delete(element); }
        disconnect() { this.observed.clear(); }
    }

    const moCallbacks: MutationCallback[] = [];
    class ControllableMO {
        private readonly callback: MutationCallback;
        constructor(callback: MutationCallback) {
            this.callback = callback;
            moCallbacks.push(callback);
        }
        observe() {}
        disconnect() {
            const index = moCallbacks.indexOf(this.callback);
            if (index >= 0) moCallbacks.splice(index, 1);
        }
        takeRecords(): MutationRecord[] { return []; }
    }

    Object.assign(globalThis, {IntersectionObserver: ImmediateIO, MutationObserver: ControllableMO});
    Object.assign(window, {IntersectionObserver: ImmediateIO, MutationObserver: ControllableMO});

    return {
        document,
        dispatchMutations(records: MutationRecord[]) {
            for (const callback of [...moCallbacks]) {
                callback(records, {} as MutationObserver);
            }
        },
    };
}

describe('Issue #1513: Discord inline mixed markup full-page bilingual translation', () => {
    beforeEach(() => {
        harness.requests.mockReset();
        harness.requests.mockImplementation(async (origins) => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return origins.map((origin) => `译:${origin}`);
        });
        harness.retryCallbacks.length = 0;
        harness.config.display = styles.bilingualTranslation;
        harness.config.service = 'bilibili';
        harness.config.from = 'auto';
        harness.config.to = 'zh-Hans';
        harness.config.fullPageTranslationMode = 'viewport';
        harness.config.translationScope = 'content';
    });

    afterEach(() => {
        restoreOriginalContent();
        vi.restoreAllMocks();
    });

    it('全文双语翻译覆盖 Discord 消息中的加粗标题、混排行内正文（含 code）与编号步骤，并支持恢复、重复触发与动态追加', async () => {
        const {document, dispatchMutations} = setupDiscordDom(DISCORD_ANNOUNCEMENT_HTML);
        const message = document.querySelector<HTMLElement>('#message-content-1576954531395280966')!;
        const initialHtml = message.innerHTML;

        autoTranslateEnglishPage();

        await vi.waitFor(() => {
            expect(message.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(5);
        }, {timeout: 2000});

        const bilingualTexts = Array.from(message.querySelectorAll('.fluent-read-bilingual-content'))
            .map((element) => element.textContent ?? '');
        expect(bilingualTexts.some((text) => text.includes('译:Hey'))).toBe(true);
        const mainBodyTranslation = bilingualTexts.find((text) =>
            text.includes('译:New in the beta: a feature you can try today'));
        expect(mainBodyTranslation).toBeDefined();
        expect(mainBodyTranslation).toContain('译:side panel');
        expect(mainBodyTranslation).toContain('译:Ask about this page.');
        expect(mainBodyTranslation).toContain('译:Hand off tasks.');
        expect(mainBodyTranslation).toContain('译:Open your tools.');
        expect(mainBodyTranslation).toContain('译:How to turn it on');
        // 行内代码原样保留，不发送给翻译服务。
        const translatedCodes = Array.from(message.querySelectorAll('.fluent-read-bilingual-content code'))
            .map((code) => code.textContent);
        expect(translatedCodes).toEqual(['/']);
        expect(bilingualTexts.some((text) => text.includes('译:Open the settings page.'))).toBe(true);
        expect(bilingualTexts.some((text) => text.includes('译:Find the side panel option.'))).toBe(true);
        expect(bilingualTexts.some((text) => text.includes('译:Turn it on.'))).toBe(true);

        // 动态新增同结构 Discord 消息及编辑时间戳元数据：新增正文正常翻译、时间戳省略。
        const list = document.querySelector('#messages')!;
        const nextItem = document.createElement('li');
        nextItem.id = 'chat-messages-2';
        nextItem.innerHTML = `<div id="message-content-2" class="markup__75297"><strong><span>Follow-up release note</span></strong><span> Run </span><code class="inline"><span>/help</span></code><span> to inspect commands.</span><ol><li><span>Check shortcuts.</span></li></ol><span class="timestamp_c19a55"><time><span>(edited)</span></time></span></div>`;
        list.appendChild(nextItem);
        dispatchMutations([{
            type: 'childList',
            target: list,
            addedNodes: [nextItem] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
            attributeName: null,
            attributeNamespace: null,
            oldValue: null,
            previousSibling: null,
            nextSibling: null,
        }]);

        const secondMessage = document.querySelector<HTMLElement>('#message-content-2')!;
        await vi.waitFor(() => {
            expect(secondMessage.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(2);
        }, {timeout: 2000});
        const secondTexts = Array.from(secondMessage.querySelectorAll('.fluent-read-bilingual-content'))
            .map((element) => element.textContent ?? '');
        expect(secondTexts.some((text) => text.includes('译:Follow-up release note'))).toBe(true);
        expect(secondTexts.some((text) => text.includes('(edited)'))).toBe(false);
        expect(secondTexts.some((text) => text.includes('译:Check shortcuts.'))).toBe(true);

        // 恢复原文后彻底解包合成段并还原原始结构。
        restoreOriginalContent();
        expect(message.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(0);
        expect(message.querySelectorAll('[data-fr-translation-segment="true"]')).toHaveLength(0);
        expect(message.innerHTML).toBe(initialHtml);

        // 恢复后再次触发全文翻译仍能完整翻译全部段落。
        autoTranslateEnglishPage();
        await vi.waitFor(() => {
            expect(message.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(5);
        }, {timeout: 2000});
    });

    it('合成行内段首次翻译失败后可通过失败重试恢复提交，且同目标语言中文合成段仍跳过不发请求', async () => {
        const mixedDoc = `<!doctype html><html><head><title>Discord</title></head><body><main><div id="message-content-en" class="markup__75297"><strong><span>Retryable announcement title</span></strong><span> Use </span><code class="inline"><span>/sync</span></code><span> to refresh settings.</span><ol><li><span>Open preferences.</span></li></ol></div><div id="message-content-zh" class="markup__75297"><strong><span>简体中文公告标题</span></strong><span> 输入 </span><code class="inline"><span>/help</span></code><span> 查看全部使用说明与命令。</span><ol><li><span>打开设置页面。</span></li></ol></div></main></body></html>`;
        const {document} = setupDiscordDom(mixedDoc);
        let failFirstInlineRun = true;
        harness.requests.mockImplementation(async (origins) => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (failFirstInlineRun && origins.includes('Retryable announcement title')) {
                failFirstInlineRun = false;
                throw new Error('temporary network error');
            }
            return origins.map((origin) => `译:${origin}`);
        });

        autoTranslateEnglishPage();

        const enMessage = document.querySelector<HTMLElement>('#message-content-en')!;
        const zhMessage = document.querySelector<HTMLElement>('#message-content-zh')!;
        await vi.waitFor(() => {
            expect(harness.retryCallbacks.length).toBe(1);
            expect(enMessage.querySelectorAll('li .fluent-read-bilingual-content')).toHaveLength(1);
        }, {timeout: 2000});

        // 简体中文合成行内段不应发起翻译请求也不应插入译文。
        expect(zhMessage.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(0);
        expect(harness.requests.mock.calls.flatMap(([origins]) => [...origins])).not.toContain('简体中文公告标题');

        // 触发失败重试后，英文合成行内段成功补齐译文。
        harness.retryCallbacks[0]!();
        await vi.waitFor(() => {
            expect(enMessage.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(2);
        }, {timeout: 2000});
        expect(enMessage.textContent).toContain('译:Retryable announcement title');
    });
});
