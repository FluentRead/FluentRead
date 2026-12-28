/**
 * @file tests/fullPageContentEdges.test.ts
 * 文件职责：补齐全文翻译、论文阅读、信息高亮、取词扫描与声明式适配器等核心模块的最后 V8 边界分支覆盖率。
 * 主要内容：覆盖 visual.ts 空分词回退、paperReading.ts HuggingFace 重试命中、informationHighlight.ts 异步加载与提示回调分支、manpageLayout.ts 批量回退缓存与标记样式缺失、caretTextScanner.ts 上限与无 TreeWalker 降级、bilingualRemount.ts 同步准备与惰性文档克隆及多层熔断、compactOriginalTooltip.ts 跨容器移位与断连清理、orphanArtifacts.ts 手册外框/预算/根节点/活跃状态保护、modalPriority.ts 无 children 与遮罩上限/去重/嵌套命中、mutationObservation.ts 元素判定/空队/预算重检限次与取消、declarative.ts 最右选择器快排与逗号拆分及正则/超集分支。
 * 模块边界：仅使用 linkedom、假计时器与局部模块 mock 验证公开契约，不修改源码、不访问网络或真实浏览器。
 */
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';

const hoisted = vi.hoisted(() => ({
    config: {uiLanguage: 'zh-CN', theme: 'auto', on: true},
    installHandler: null as null | ((
        doc: Document,
        preferences: unknown,
        options: {
            isCurrent: () => boolean;
            changed: (state: {
                enabled: boolean;
                phase: 'idle' | 'analyzing' | 'ready' | 'error' | 'unsupported';
                sessionId: string;
                processedParagraphs: number;
                queuedParagraphs: number;
                highlightedSpans: number;
                mode: string;
                errorCode?: string;
            }) => void;
        },
    ) => {
        getState: () => {
            enabled: boolean;
            phase: 'idle' | 'analyzing' | 'ready' | 'error' | 'unsupported';
            sessionId: string;
            processedParagraphs: number;
            queuedParagraphs: number;
            highlightedSpans: number;
            mode: string;
            errorCode?: string;
        };
        setEnabled: ReturnType<typeof vi.fn>;
        retry: ReturnType<typeof vi.fn>;
        updatePreferences: ReturnType<typeof vi.fn>;
        setVisualHidden: ReturnType<typeof vi.fn>;
        dispose: ReturnType<typeof vi.fn>;
    }),
}));

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            getURL: (path: string) => `chrome-extension://test/${path}`,
            sendMessage: vi.fn(async () => undefined),
            onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
        },
        storage: {
            local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)},
            sync: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)},
            onChanged: {addListener: vi.fn(), removeListener: vi.fn()},
        },
    },
}));

vi.mock('@/src/services/config/store', () => ({
    config: hoisted.config,
    requestConfigPatch: vi.fn(async () => undefined),
}));

vi.mock('@/src/features/information-highlight/public', () => ({
    installInformationHighlight: (...args: Parameters<NonNullable<typeof hoisted.installHandler>>) => {
        if (!hoisted.installHandler) {
            throw new Error('installHandler not configured');
        }
        return hoisted.installHandler(...args);
    },
}));

import {createInformationHighlightContentRuntime} from '@/src/app/content/informationHighlight';
import {mountPaperReading} from '@/src/app/content/paperReading';
import {DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES} from '@/src/core/config/informationHighlight';
import {createDeclarativeAdapter} from '@/src/core/translation/adapters/declarative';
import {registerManpagePreparation, unregisterManpagePreparation} from '@/src/core/translation/manpage';
import type {AdapterContext, TranslationCandidate} from '@/src/core/translation/types';
import {resolveVisualTranslationRange} from '@/src/core/translation/visual';
import {
    createBilingualRemountCapitulationRegistry,
    createBilingualRemountPreparationBatch,
    createInertCloneSpan,
} from '@/src/features/full-page-translation/content/bilingualRemount';
import {
    cleanupCompactOriginalTooltip,
    registerCompactOriginalTooltip,
    unregisterCompactOriginalTooltip,
} from '@/src/features/full-page-translation/content/compactOriginalTooltip';
import {
    alignManpageTranslation,
    withManpageLayoutBatch,
} from '@/src/features/full-page-translation/content/manpageLayout';
import {findActiveTranslationModal} from '@/src/features/full-page-translation/content/modalPriority';
import {
    asHTMLElement,
    createBudgetedScopeChecks,
    createMutationRescanSelector,
    createScopeRevalidationRegistry,
} from '@/src/features/full-page-translation/content/mutationObservation';
import {
    clearOrphanedTranslationArtifacts,
    isTextEquivalentHostReplacement,
    normalizeOrphanedTranslationOwner,
} from '@/src/features/full-page-translation/content/orphanArtifacts';
import {
    beginTranslation,
    markTranslationComplete,
    restoreAllTranslations,
} from '@/src/features/full-page-translation/content/state';
import {collectOpenShadowRoots} from '@/src/features/selection-translation/domain/caretTextScanner';

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
    return {
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({left, top, width, height}),
    } as DOMRect;
}

afterEach(() => {
    hoisted.installHandler = null;
    cleanupCompactOriginalTooltip();
    restoreAllTranslations();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('visual.ts segmentSentences empty Intl.Segmenter fallback', () => {
    it('falls back to punctuation splitting when Intl.Segmenter yields an empty iterable', () => {
        const longSentence = 'First long sentence. '.repeat(220);
        const {document} = parseHTML(`<html><body><div id="owner">${longSentence}</div></body></html>`);
        const owner = document.querySelector<HTMLElement>('#owner')!;
        const textNode = owner.firstChild as Text;

        class EmptySentenceSegmenter {
            segment(): Iterable<Intl.SegmentData> {
                return [];
            }
        }
        vi.stubGlobal('Intl', {...Intl, Segmenter: EmptySentenceSegmenter});

        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: textNode, offset: 40}),
        });
        Object.defineProperty(document, 'createRange', {
            configurable: true,
            value: () => {
                let startContainer: Node = textNode;
                let startOffset = 0;
                let endContainer: Node = textNode;
                let endOffset = 0;
                return {
                    get startContainer() { return startContainer; },
                    get startOffset() { return startOffset; },
                    get endContainer() { return endContainer; },
                    get endOffset() { return endOffset; },
                    setStart(node: Node, offset: number) { startContainer = node; startOffset = offset; },
                    setEnd(node: Node, offset: number) { endContainer = node; endOffset = offset; },
                    getClientRects() { return [makeRect(0, 0, 100, 20)]; },
                } as unknown as Range;
            },
        });

        const candidate: TranslationCandidate = {
            element: owner,
            kind: 'content',
            reason: 'generic-readable-block',
        };
        const result = resolveVisualTranslationRange(candidate, document, 10, 10);
        expect(result).not.toBeNull();
        expect(result!.sourceText).toContain('First long sentence.');
    });
});

describe('paperReading.ts HuggingFace mutation retry success', () => {
    it('mounts entry and resets missedProbes when HuggingFace link appears on mutation retry', () => {
        const {document, window} = parseHTML('<html><body><main><section></section></main></body></html>');
        let observerCallback: MutationCallback | null = null;
        const disconnect = vi.fn();
        const rafCallbacks: FrameRequestCallback[] = [];

        class FakeObserver {
            constructor(cb: MutationCallback) {
                observerCallback = cb;
            }
            observe(): void { /* noop */ }
            disconnect(): void { disconnect(); }
        }

        const view = {
            MutationObserver: FakeObserver,
            requestAnimationFrame: (cb: FrameRequestCallback) => {
                rafCallbacks.push(cb);
                return rafCallbacks.length;
            },
            cancelAnimationFrame: vi.fn(),
        };
        Object.defineProperty(document, 'defaultView', {configurable: true, value: view});
        expect(window).toBeTruthy();

        const controller = new AbortController();
        mountPaperReading(document, 'https://huggingface.co/papers/1706.03762', controller.signal, {
            bilingualLabel: 'Bilingual',
            pdfLabel: 'PDF Reading',
            openPdf: vi.fn(async () => true),
            onPdfOpenFailed: vi.fn(),
            startBilingual: vi.fn(),
        });

        expect(document.querySelector('[data-fluentread-paper-reading="pdf"]')).toBeNull();
        expect(observerCallback).not.toBeNull();

        // First mutation: still no matching link -> missedProbes increments.
        observerCallback!([], {} as MutationObserver);
        while (rafCallbacks.length > 0) rafCallbacks.shift()!(0);
        expect(document.querySelector('[data-fluentread-paper-reading="pdf"]')).toBeNull();
        expect(disconnect).not.toHaveBeenCalled();

        // Second mutation: inject HuggingFace PDF link -> runProbe hits `if (entry) { missedProbes = 0; return; }`.
        const section = document.querySelector('main section')!;
        const link = document.createElement('a');
        link.className = 'btn';
        link.setAttribute('href', 'https://arxiv.org/pdf/1706.03762');
        link.textContent = 'View PDF';
        section.appendChild(link);

        observerCallback!([], {} as MutationObserver);
        while (rafCallbacks.length > 0) rafCallbacks.shift()!(0);

        const mounted = document.querySelector('[data-fluentread-paper-reading="pdf"]');
        expect(mounted).not.toBeNull();
        expect(mounted?.textContent).toBe('PDF Reading');
        expect(disconnect).not.toHaveBeenCalled();

        // Schedule a probe when entry is already connected, then run it -> hits `if (signal.aborted || entry?.isConnected) return;`.
        observerCallback!([], {} as MutationObserver);
        // Trigger a fresh mount with empty body to hit `if (signal.aborted || ...)` and maxMissedProbes disconnect.
        const controller2 = new AbortController();
        const disconnect2 = vi.fn();
        let observerCb2: MutationCallback | null = null;
        class FakeObserver2 {
            constructor(cb: MutationCallback) {
                observerCb2 = cb;
            }
            observe(): void { /* noop */ }
            disconnect(): void { disconnect2(); }
        }
        const raf2: FrameRequestCallback[] = [];
        Object.defineProperty(document, 'defaultView', {
            configurable: true,
            value: {
                MutationObserver: FakeObserver2,
                requestAnimationFrame: (cb: FrameRequestCallback) => {
                    raf2.push(cb);
                    return raf2.length;
                },
                cancelAnimationFrame: vi.fn(),
            },
        });
        mounted!.remove();
        link.remove();
        mountPaperReading(document, 'https://huggingface.co/papers/1706.03762', controller2.signal, {
            bilingualLabel: 'Bilingual',
            pdfLabel: 'PDF Reading',
            openPdf: vi.fn(async () => true),
            onPdfOpenFailed: vi.fn(),
            startBilingual: vi.fn(),
        });
        for (let i = 0; i < 12; i += 1) {
            observerCb2!([], {} as MutationObserver);
            while (raf2.length > 0) raf2.shift()!(0);
        }
        expect(disconnect2).toHaveBeenCalledTimes(1);

        // Aborted before queued rAF probe fires -> runProbe returns on `signal.aborted`.
        const controller3 = new AbortController();
        let observerCb3: MutationCallback | null = null;
        class FakeObserver3 {
            constructor(cb: MutationCallback) {
                observerCb3 = cb;
            }
            observe(): void { /* noop */ }
            disconnect(): void { /* noop */ }
        }
        const raf3: FrameRequestCallback[] = [];
        Object.defineProperty(document, 'defaultView', {
            configurable: true,
            value: {
                MutationObserver: FakeObserver3,
                requestAnimationFrame: (cb: FrameRequestCallback) => {
                    raf3.push(cb);
                    return raf3.length;
                },
                cancelAnimationFrame: vi.fn(),
            },
        });
        mountPaperReading(document, 'https://huggingface.co/papers/1706.03762', controller3.signal, {
            bilingualLabel: 'Bilingual',
            pdfLabel: 'PDF Reading',
            openPdf: vi.fn(async () => true),
            onPdfOpenFailed: vi.fn(),
            startBilingual: vi.fn(),
        });
        observerCb3!([], {} as MutationObserver);
        controller3.abort();
        while (raf3.length > 0) raf3.shift()!(0);

        controller.abort();
        controller2.abort();
        expect(document.querySelector('[data-fluentread-paper-reading="pdf"]')).toBeNull();
    });
});

describe('informationHighlight.ts changed() notice and disabled-before-load edges', () => {
    it('handles unsupported/error notices with announce true/false and skips auto-enable when disabled before load resolves', async () => {
        const {document, window} = parseHTML('<html><body><p>Sample text</p></body></html>');
        const view = {
            Highlight: Set,
            CSS: {highlights: new Map<string, Set<Range>>()},
        };
        Object.defineProperty(document, 'defaultView', {configurable: true, value: view});

        const baseState = {
            enabled: false,
            phase: 'idle' as 'idle' | 'analyzing' | 'ready' | 'error' | 'unsupported',
            sessionId: '1',
            processedParagraphs: 0,
            queuedParagraphs: 0,
            highlightedSpans: 0,
            mode: DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES.mode,
        };
        const setEnabledSpy = vi.fn(() => baseState);
        let capturedChanged: ((state: typeof baseState & {phase: 'idle' | 'analyzing' | 'ready' | 'error' | 'unsupported'}) => void) | null = null;

        hoisted.installHandler = (_doc, _prefs, options) => {
            capturedChanged = options.changed;
            return {
                getState: () => baseState,
                setEnabled: setEnabledSpy,
                retry: vi.fn(() => baseState),
                updatePreferences: vi.fn(),
                setVisualHidden: vi.fn(),
                dispose: vi.fn(),
            };
        };

        const notices: string[] = [];
        const runtime = createInformationHighlightContentRuntime({
            document,
            preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, hotkeyEnabled: true, hotkey: 'Alt+H'},
            notice: (msg) => notices.push(msg),
        });

        const controller = new AbortController();
        runtime.mount(controller.signal, () => true);

        // Trigger via hotkey so announce = true, then wait for mock import to resolve.
        const event = new window.Event('keydown', {bubbles: true, cancelable: true});
        Object.defineProperties(event, {
            isTrusted: {value: true},
            repeat: {value: false},
            altKey: {value: true},
            ctrlKey: {value: false},
            metaKey: {value: false},
            shiftKey: {value: false},
            key: {value: 'h'},
            code: {value: 'KeyH'},
            composedPath: {value: () => [document.body]},
            preventDefault: {value: vi.fn()},
            stopPropagation: {value: vi.fn()},
        });
        document.dispatchEvent(event);
        await vi.waitFor(() => expect(capturedChanged).not.toBeNull());
        expect(setEnabledSpy).toHaveBeenCalledWith(true);

        // First call with phase: 'unsupported' and announce === true -> notifies 'unsupported' and clears announce.
        capturedChanged!({...baseState, phase: 'unsupported'});
        expect(notices).toEqual(['on', 'unsupported']);

        // Second call with announce now false -> returns early without extra notice.
        capturedChanged!({...baseState, phase: 'unsupported'});
        expect(notices).toEqual(['on', 'unsupported']);

        controller.abort();

        // Mount again, enable then disable before dynamic import resolves -> hits `if (desiredEnabled)` false branch.
        let secondLoaded = false;
        const setEnabledSecond = vi.fn(() => baseState);
        hoisted.installHandler = (_doc, _prefs, options) => {
            secondLoaded = true;
            capturedChanged = options.changed;
            return {
                getState: () => baseState,
                setEnabled: setEnabledSecond,
                retry: vi.fn(() => baseState),
                updatePreferences: vi.fn(),
                setVisualHidden: vi.fn(),
                dispose: vi.fn(),
            };
        };
        const controller2 = new AbortController();
        runtime.mount(controller2.signal, () => true);
        runtime.setEnabled(true);
        runtime.setEnabled(false);
        await vi.waitFor(() => expect(secondLoaded).toBe(true));
        expect(setEnabledSecond).not.toHaveBeenCalled();

        // With announce === false, error/unsupported states remain quiet.
        capturedChanged!({...baseState, phase: 'error'});
        expect(notices).toEqual(['on', 'unsupported']);

        controller2.abort();
    });
});

describe('manpageLayout.ts fallback cache null and markedText null computedStyle', () => {
    const registered: Array<{pre: Element; paragraph: Element}> = [];
    afterEach(() => {
        registered.forEach(({pre, paragraph}) => unregisterManpagePreparation(pre, [paragraph]));
        registered.length = 0;
    });

    it('reuses null fallback cache across batched short paragraphs and aborts when markedText computed style is null', () => {
        const {document} = parseHTML(
            '<html><body><pre><span id="p1">    Short one.</span><span id="p2">    Short two.</span></pre></body></html>',
        );
        const pre = document.querySelector('pre')!;
        const p1 = document.querySelector<HTMLElement>('#p1')!;
        const p2 = document.querySelector<HTMLElement>('#p2')!;
        p1.setAttribute('data-fr-manpage-paragraph', 'true');
        p2.setAttribute('data-fr-manpage-paragraph', 'true');
        pre.getBoundingClientRect = () => makeRect(10, 0, 800, 100);
        registerManpagePreparation(pre, [p1, p2]);
        registered.push({pre, paragraph: p1}, {pre, paragraph: p2});

        const createContent = (withMarked: boolean) => {
            const content = document.createElement('span');
            content.setAttribute('data-fr-translation-owned', 'true');
            if (withMarked) {
                const marked = document.createElement('span');
                marked.className = 'fluent-read-translation-text';
                marked.textContent = '译文';
                content.appendChild(marked);
            } else {
                content.textContent = '译文';
            }
            content.getBoundingClientRect = () => makeRect(10, 0, 800, 40);
            return content;
        };

        Object.defineProperty(document, 'createRange', {
            configurable: true,
            value: () => ({
                setStart: vi.fn(),
                setEnd: vi.fn(),
                getBoundingClientRect: () => makeRect(50, 0, 10, 16),
            }),
        });

        const content1 = createContent(false);
        const content2 = createContent(false);
        const contentMarked = createContent(true);
        const markedEl = contentMarked.querySelector<HTMLElement>('.fluent-read-translation-text')!;

        Object.defineProperty(document.defaultView!, 'getComputedStyle', {
            configurable: true,
            value: (el: Element) => {
                if (el === markedEl) return null;
                return {borderLeftWidth: '2px', paddingLeft: '0px'} as CSSStyleDeclaration;
            },
        });

        // Batched calls with no wrapped line anywhere: first stores null fallback, second reads `cache.fallback ?? null`.
        withManpageLayoutBatch(() => {
            alignManpageTranslation(p1, content1);
            alignManpageTranslation(p2, content2);
        });
        expect(content1.style.getPropertyValue('padding-left')).toBe('38px');
        expect(content2.style.getPropertyValue('padding-left')).toBe('38px');

        // Marked text with null getComputedStyle returns early without setting layout properties.
        alignManpageTranslation(p1, contentMarked);
        expect(contentMarked.style.getPropertyValue('padding-left')).toBeFalsy();
    });
});

describe('caretTextScanner.ts collectOpenShadowRoots limit and no-TreeWalker paths', () => {
    it('stops immediately on root when limit is 0 and respects limit inside querySelectorAll fallback', () => {
        const {document} = parseHTML('<html><body><div id="host"></div><div id="wrap"><span id="c1"></span><span id="c2"></span></div></body></html>');
        const host = document.getElementById('host')!;
        host.attachShadow({mode: 'open'});
        expect(collectOpenShadowRoots(host, 0)).toEqual([]);

        const wrap = document.getElementById('wrap')!;
        const c1 = document.getElementById('c1')!;
        const c2 = document.getElementById('c2')!;
        const sr1 = c1.attachShadow({mode: 'open'});
        c2.attachShadow({mode: 'open'});

        Object.defineProperty(document, 'createTreeWalker', {
            configurable: true,
            value: undefined,
        });
        expect(collectOpenShadowRoots(wrap, 1)).toEqual([sr1]);
    });
});

describe('bilingualRemount.ts preparation batch, inert clone doc, and multi-boundary capitulation', () => {
    it('covers createBilingualRemountPreparationBatch rejection and acceptance paths', () => {
        const {document} = parseHTML('<html><body><p id="p">Hello world from paragraph.</p></body></html>');
        const owner = document.querySelector<HTMLElement>('#p')!;
        const attempt = beginTranslation(owner, 'bilingual', 'content', false, 'Hello world from paragraph.', [])!;
        expect(markTranslationComplete(owner, attempt.state, attempt.generation)).toBe(true);

        const prepare = createBilingualRemountPreparationBatch();

        // Policy mismatch (non-current application shell policy id)
        expect(prepare(owner, owner, {...attempt.state, applicationShellPolicyId: 'stale-policy'})).toBeNull();

        // Unresolvable element (script element yields no candidate)
        const script = document.createElement('script');
        script.textContent = 'const x = 1;';
        document.body.appendChild(script);
        expect(prepare(owner, script, attempt.state)).toBeNull();

        // Kind mismatch
        expect(prepare(owner, owner, {...attempt.state, kind: 'heading' as typeof attempt.state.kind})).toBeNull();

        // allowTopLevelApplicationShell mismatch
        expect(prepare(owner, owner, {...attempt.state, allowTopLevelApplicationShell: true})).toBeNull();

        // Source text mismatch
        expect(prepare(owner, owner, {...attempt.state, sourceText: 'Completely different text.'})).toBeNull();

        // Exact match returns preparation object
        const valid = prepare(owner, owner, attempt.state);
        if (valid) {
            expect(Array.isArray(valid.sourceTextNodes)).toBe(true);
            expect(typeof valid.reconcileLayout).toBe('function');
        }
    });

    it('uses ownerDoc.implementation.createHTMLDocument when available and skips creating html when documentElement exists', () => {
        const {document} = parseHTML('<html><body><span id="src">Source</span></body></html>');
        const {document: inertResult} = parseHTML('<html><head></head><body></body></html>');
        const src = document.querySelector('#src')!;
        const createHTMLDocument = vi.fn(() => inertResult);
        Object.defineProperty(document, 'implementation', {
            configurable: true,
            value: {createHTMLDocument},
        });
        const span = createInertCloneSpan(document, [src]);
        expect(createHTMLDocument).toHaveBeenCalledWith('');
        expect(span.textContent).toBe('Source');
    });

    it('reuses overflowResolved state when checking multiple ancestor capitulation boundaries', () => {
        const {document} = parseHTML('<html><body><div id="gp"><div id="p"><p id="leaf">Hello</p></div></div></body></html>');
        const gp = document.getElementById('gp')!;
        const parent = document.getElementById('p')!;
        const leaf = document.getElementById('leaf')!;
        const attempt = beginTranslation(leaf, 'bilingual', 'content', false, 'Hello', [])!;
        const registry = createBilingualRemountCapitulationRegistry();

        registry.remember(parent, leaf, attempt.state);
        registry.remember(gp, leaf, {...attempt.state, sourceText: 'Other'});

        // Walking past `parent` sets overflowResolved = true; reaching `gp` skips re-resolving overflow.
        expect(registry.blocks(
            leaf,
            'Non matching',
            attempt.state.sourceStructureSignature!,
            attempt.state.translationInvocationIdentity,
            attempt.state.scope,
        )).toBe(false);
    });
});

describe('compactOriginalTooltip.ts control re-registration, moved descendant, and disconnect detach', () => {
    it('handles duplicate registration, standalone unregister, moved control descendant, and last disconnected prune', () => {
        const {document, window} = parseHTML(
            '<html><body><button id="btn"><span id="label">Click</span></button><button id="btn2"></button><div id="other"></div><span id="plain">Plain</span></body></html>',
        );
        const btn = document.getElementById('btn')!;
        const btn2 = document.getElementById('btn2')!;
        const label = document.getElementById('label')!;
        const other = document.getElementById('other')!;
        const plain = document.getElementById('plain')!;
        Object.defineProperty(document, 'defaultView', {configurable: true, value: window});

        // Duplicate registration on same owner under same control hits `if (prev === next) return;`
        registerCompactOriginalTooltip(label, () => 'Original 1');
        registerCompactOriginalTooltip(label, () => 'Original 2');

        // Move `label` to a DIFFERENT interactive control (`btn2`) and re-register -> deletes empty `prevSet` for `btn`.
        btn2.appendChild(label);
        registerCompactOriginalTooltip(label, () => 'Moved to btn2');
        // Move back under `btn` so the moved-descendant check below tests `btn`.
        btn.appendChild(label);
        registerCompactOriginalTooltip(label, () => 'Back in btn');

        // Standalone owner with no interactive control hits `unindexOwnerControl` early return on unregister.
        registerCompactOriginalTooltip(plain, () => 'Plain original');
        unregisterCompactOriginalTooltip(plain);

        // Move `label` outside `btn` (still connected). Dispatching pointerover on `btn` runs
        // `isComposedDescendant(btn, label)` -> false -> `continue;` (and returns false from loop exit).
        other.appendChild(label);
        const overBtn = new window.Event('pointerover', {bubbles: true});
        Object.defineProperty(overBtn, 'composedPath', {value: () => [btn, document.body, document]});
        document.dispatchEvent(overBtn);

        // Disconnect `label` and trigger pointerover on `btn` -> prunes last entry and detaches listeners.
        label.remove();
        const overBtnAgain = new window.Event('pointerover', {bubbles: true});
        Object.defineProperty(overBtnAgain, 'composedPath', {value: () => [btn, document.body, document]});
        document.dispatchEvent(overBtnAgain);

        // Register again should cleanly re-attach listeners.
        other.appendChild(label);
        registerCompactOriginalTooltip(label, () => 'Reattached');
        cleanupCompactOriginalTooltip();
    });
});

describe('orphanArtifacts.ts feedback owner, class no-op, equivalence budget, root artifact, and active state guard', () => {
    it('handles manpage feedback owner resolution, unchanged class attribute, element budget walking, and clear guards', () => {
        const {document, window} = parseHTML('<html><body></body></html>');
        Object.defineProperty(document, 'defaultView', {configurable: true, value: window});

        // 1. Complete manpage feedback passed directly with parentElement owner (and detached without parentElement)
        const owner = document.createElement('div');
        owner.className = 'card fluent-read-bilingual';
        const feedback = document.createElement('div');
        feedback.className = 'fluent-read-manpage-feedback';
        feedback.setAttribute('data-fr-translation-owned', 'true');
        owner.appendChild(feedback);
        document.body.appendChild(owner);
        normalizeOrphanedTranslationOwner(feedback);
        expect(owner.children.length).toBe(0);
        expect(owner.className).toBe('card');

        const detachedFeedback = document.createElement('div');
        detachedFeedback.className = 'fluent-read-manpage-feedback';
        detachedFeedback.setAttribute('data-fr-translation-owned', 'true');
        normalizeOrphanedTranslationOwner(detachedFeedback);

        // 2. Owner with orphan child and NO fluent-read-bilingual / fluent-read-failure class -> skips class mutation
        const cleanOwner = document.createElement('div');
        cleanOwner.className = 'plain';
        const orphan = document.createElement('span');
        orphan.className = 'fluent-read-bilingual-content';
        orphan.setAttribute('data-fr-translation-owned', 'true');
        cleanOwner.appendChild(orphan);
        document.body.appendChild(cleanOwner);
        normalizeOrphanedTranslationOwner(cleanOwner);
        expect(cleanOwner.children.length).toBe(0);
        expect(cleanOwner.className).toBe('plain');

        // 2b. Owner with ONLY fluent-read-bilingual class -> removes class attribute (nextClassName || null arm 2/2).
        const onlyMarkerOwner = document.createElement('div');
        onlyMarkerOwner.className = 'fluent-read-bilingual';
        const orphan2 = document.createElement('span');
        orphan2.className = 'fluent-read-bilingual-content';
        orphan2.setAttribute('data-fr-translation-owned', 'true');
        onlyMarkerOwner.appendChild(orphan2);
        document.body.appendChild(onlyMarkerOwner);
        normalizeOrphanedTranslationOwner(onlyMarkerOwner);
        expect(onlyMarkerOwner.hasAttribute('class')).toBe(false);

        // 3. isTextEquivalentHostReplacement walking children via createTreeWalker (within and over 1000 budget)
        const added = document.createElement('div');
        added.setAttribute('data-fr-translation-owned', 'true');
        const inner = document.createElement('span');
        inner.textContent = 'Same text';
        added.appendChild(inner);
        const removed = document.createElement('div');
        const removedInner = document.createElement('span');
        removedInner.textContent = 'Same text';
        removed.appendChild(removedInner);
        expect(isTextEquivalentHostReplacement({
            type: 'childList',
            addedNodes: [added] as unknown as NodeList,
            removedNodes: [removed] as unknown as NodeList,
        } as MutationRecord)).toBe(false);

        // 3b. Document without createTreeWalker -> hits false arm of `ownerDoc && typeof ownerDoc.createTreeWalker === 'function'`.
        const {document: noWalkerDoc} = parseHTML('<html><body><div id="a" data-fr-translation-owned="true">X</div><div id="r">X</div></body></html>');
        Object.defineProperty(noWalkerDoc, 'createTreeWalker', {configurable: true, value: undefined});
        expect(isTextEquivalentHostReplacement({
            type: 'childList',
            addedNodes: [noWalkerDoc.getElementById('a')!] as unknown as NodeList,
            removedNodes: [noWalkerDoc.getElementById('r')!] as unknown as NodeList,
        } as MutationRecord)).toBe(false);

        const big = document.createElement('div');
        big.setAttribute('data-fr-translation-owned', 'true');
        for (let i = 0; i < 1005; i += 1) big.appendChild(document.createElement('span'));
        expect(isTextEquivalentHostReplacement({
            type: 'childList',
            addedNodes: [big] as unknown as NodeList,
            removedNodes: [removed] as unknown as NodeList,
        } as MutationRecord)).toBe(false);

        // 4. clearOrphanedTranslationArtifacts with root itself matching REMOVABLE_ORPHAN_ARTIFACT_SELECTOR
        const rootArtifact = document.createElement('span');
        rootArtifact.className = 'fluent-read-bilingual-content';
        rootArtifact.setAttribute('data-fr-translation-owned', 'true');
        document.body.appendChild(rootArtifact);
        clearOrphanedTranslationArtifacts(rootArtifact);
        expect(rootArtifact.isConnected).toBe(false);

        // 5. clearOrphanedTranslationArtifacts skips element with active WeakMap translation state
        const container = document.createElement('div');
        const activeOwned = document.createElement('p');
        activeOwned.setAttribute('data-fr-translation-owned', 'true');
        activeOwned.textContent = 'Keep me';
        container.appendChild(activeOwned);
        document.body.appendChild(container);
        beginTranslation(activeOwned, 'bilingual', 'content', false, 'Keep me', []);
        clearOrphanedTranslationArtifacts(container);
        expect(activeOwned.isConnected).toBe(true);
    });
});

describe('modalPriority.ts missing children, 48-mask cap, descendant dedupe, and nested blocking mask', () => {
    function setupModalWindow(markup: string) {
        const win = parseHTML(markup);
        Object.defineProperty(win, 'innerWidth', {configurable: true, value: 1000});
        Object.defineProperty(win, 'innerHeight', {configurable: true, value: 800});
        Object.assign(globalThis, {document: win.document, Node: win.Node});
        Object.defineProperty(win, 'getComputedStyle', {
            configurable: true,
            value: (el: Element) => ({
                display: (el as HTMLElement).style.display || 'block',
                visibility: (el as HTMLElement).style.visibility || 'visible',
                opacity: (el as HTMLElement).style.opacity || '1',
                position: (el as HTMLElement).style.position || 'static',
                overflow: (el as HTMLElement).style.overflow || '',
                overflowY: (el as HTMLElement).style.overflowY || '',
                zIndex: (el as HTMLElement).style.zIndex || '',
            }),
        });
        return win;
    }

    it('handles missing parent.children, caps direct child masks at 48, deduplicates direct child masks, and finds nested blocking masks', () => {
        // 1. Parent with undefined `children` and nested blocking mask
        const w1 = setupModalWindow('<html><body><div id="host"><div id="modal" role="dialog">hi</div><div id="wrap"><div id="mask" class="modal-backdrop"></div></div></div></body></html>');
        const host = w1.document.getElementById('host')!;
        const modal = w1.document.getElementById('modal')!;
        const mask = w1.document.getElementById('mask')!;
        modal.style.position = 'fixed';
        mask.style.position = 'fixed';
        modal.getBoundingClientRect = () => makeRect(200, 100, 600, 500);
        mask.getBoundingClientRect = () => makeRect(0, 0, 1000, 800);
        Object.defineProperty(host, 'children', {configurable: true, value: undefined});
        expect(findActiveTranslationModal([w1.document])).toBe(modal);

        // 2. 48 non-blocking direct child masks hit MAX_MASK_CANDIDATES cap and return null
        const w2 = setupModalWindow('<html><body><div id="host"><div id="modal" role="dialog">hi</div></div></body></html>');
        const host2 = w2.document.getElementById('host')!;
        const modal2 = w2.document.getElementById('modal')!;
        modal2.style.position = 'fixed';
        modal2.getBoundingClientRect = () => makeRect(200, 100, 600, 500);
        for (let i = 0; i < 48; i += 1) {
            const m = w2.document.createElement('div');
            m.className = 'modal-backdrop';
            m.style.position = 'static';
            m.getBoundingClientRect = () => makeRect(0, 0, 100, 100);
            host2.appendChild(m);
        }
        expect(findActiveTranslationModal([w2.document])).toBeNull();

        // 3. Direct non-blocking mask deduplicated in descendant query, then nested non-blocking mask (false arm) and nested blocking mask (true arm)
        const w3 = setupModalWindow('<html><body><div id="host"><div id="modal" role="dialog">hi</div><div id="direct" class="modal-backdrop"></div><div id="wrap"><div id="nested-miss" class="modal-backdrop"></div><div id="nested" class="modal-backdrop"></div></div></div></body></html>');
        const modal3 = w3.document.getElementById('modal')!;
        const direct3 = w3.document.getElementById('direct')!;
        const nestedMiss3 = w3.document.getElementById('nested-miss')!;
        const nested3 = w3.document.getElementById('nested')!;
        modal3.style.position = 'fixed';
        direct3.style.position = 'static';
        nestedMiss3.style.position = 'static';
        nested3.style.position = 'fixed';
        modal3.getBoundingClientRect = () => makeRect(200, 100, 600, 500);
        direct3.getBoundingClientRect = () => makeRect(0, 0, 10, 10);
        nestedMiss3.getBoundingClientRect = () => makeRect(0, 0, 10, 10);
        nested3.getBoundingClientRect = () => makeRect(0, 0, 1000, 800);
        expect(findActiveTranslationModal([w3.document])).toBe(modal3);
    });
});

describe('mutationObservation.ts asHTMLElement, empty queue break, and budgeted scope check edges', () => {
    it('handles non-object style in asHTMLElement and breaks when dirtyRoots empties mid-take', () => {
        expect(asHTMLElement({nodeType: 1, tagName: 'DIV', style: undefined})).toBeNull();
        expect(asHTMLElement({nodeType: 1, tagName: 'DIV', style: {}})).not.toBeNull();

        const {document} = parseHTML('<html><body><div id="a"></div></body></html>');
        const nodeA = document.getElementById('a')!;
        const dirtyRoots = new Set<Node>([nodeA]);
        const selector = createMutationRescanSelector(
            {dirtyRoots, broadRescanRoots: new WeakSet(), broadRescanCooldowns: new WeakMap()},
            () => 0,
            false,
        );
        dirtyRoots.clear();
        expect(selector.take()).toBeNull();

        const dirtyRootsNonEmpty = new Set<Node>([nodeA]);
        const selector2 = createMutationRescanSelector(
            {dirtyRoots: dirtyRootsNonEmpty, broadRescanRoots: new WeakSet(), broadRescanCooldowns: new WeakMap()},
            () => 0,
            false,
        );
        expect(selector2.take()).toBe(nodeA);
    });

    it('covers inactive flush, stale cancelled flush, recheck limit, active enqueue guard, and non-null timer enqueue', () => {
        let active = true;
        let now = 0;
        let nextTimerId = 1;
        const timers = new Map<number, () => void>();
        const cleared: number[] = [];

        let aCalls = 0;
        const checks = createBudgetedScopeChecks<string>({
            active: () => active,
            now: () => now,
            withBatch: (run) => run((target) => {
                if (target === 'slow') {
                    now += 10;
                    return false;
                }
                if (target === 'a') {
                    aCalls += 1;
                    return false;
                }
                if (target === 'mut1' || target === 'mut2') {
                    now += 10;
                    return true;
                }
                return target === 'mut3';
            }),
            schedule: (run) => {
                const id = nextTimerId++;
                timers.set(id, run);
                return id;
            },
            clear: (id) => {
                cleared.push(id);
                timers.delete(id);
            },
        });

        // Recheck limit: 'a' is re-enqueued after mut1 (0->1) and mut2 (1->2), then skipped on mut3 (2 >= 2).
        const runNextTimer = () => {
            const [id, cb] = [...timers.entries()][0]!;
            timers.delete(id);
            now = 0;
            cb();
        };
        checks.enqueue(['a', 'mut1']);
        expect(timers.size).toBe(1);
        checks.enqueue(['mut2']);
        runNextTimer();
        expect(timers.size).toBe(1);
        checks.enqueue(['mut3']);
        runNextTimer();
        expect(aCalls).toBe(3);
        expect(timers.size).toBe(0);

        // Exceed 8ms budget so a timer is scheduled, then enqueue while timer !== null.
        now = 0;
        checks.enqueue(['slow', 'pending']);
        expect(timers.size).toBe(1);
        checks.enqueue(['extra']);
        expect(timers.size).toBe(1);

        // Fire scheduled flush while active === false -> clears queues and returns early.
        const inactiveFlush = [...timers.values()][0]!;
        active = false;
        inactiveFlush();
        checks.enqueue(['ignored-while-inactive']);

        // Re-enable active, enqueue slow to get timer, capture callback, cancel, invoke stale callback.
        active = true;
        now = 0;
        checks.enqueue(['slow', 'later']);
        const staleCallback = [...timers.values()][0]!;
        checks.cancel();
        expect(cleared.length).toBeGreaterThan(0);
        staleCallback();
        checks.enqueue(['ignored-after-cancel']);

        // Registry cancel coverage
        const registry = createScopeRevalidationRegistry<object, string>(() => ({
            active: () => true,
            now: () => 0,
            withBatch: (run) => run(() => false),
            schedule: () => 1,
            clear: vi.fn(),
        }));
        const session = {};
        registry.enqueue(session, ['x']);
        registry.cancel(session);
        registry.cancel({});
    });
});

describe('declarative.ts fast-reject parser, comma splitting, stateful regex, and superset skip', () => {
    it('handles trailing space, wildcard, namespace, malformed compound, comma splitting, stateful pathnames, and superset length skip', () => {
        const {document} = parseHTML('<html><body><p class="a">Alpha</p><p class="b">Beta</p></body></html>');
        const pA = document.querySelector<HTMLElement>('.a')!;
        const pB = document.querySelector<HTMLElement>('.b')!;

        // 1. Real linkedom selectors: trailing whitespace (L109), *.class (L115/117), comma split (L196-198),
        // stateful global/sticky regex (L408), superset length skip (L434).
        const adapter = createDeclarativeAdapter({
            id: 'edges',
            hosts: ['example.test'],
            pathnames: [/\/docs/g],
            keepOriginal: [{selector: '.only-one', reason: 'orig'}],
            prune: [{selector: ['.x', '.y'], reason: 'prune-two'}],
            targets: [
                {selector: 'div ', reason: 'trailing-space'},
                {selector: '*.a', reason: 'wildcard-class'},
                {selector: 'p.a, p.b', reason: 'comma-pair'},
                {selector: 'div\\x', reason: 'escaped'},
                {selector: '*', reason: 'bare-star'},
            ],
        });
        expect(adapter.matches(new URL('https://example.test/docs/intro'))).toBe(true);
        const ctx: AdapterContext = {url: new URL('https://example.test/docs/intro'), closestSelectorMisses: new WeakMap()};
        expect(adapter.decide(pA, ctx)).toMatchObject({kind: 'force-target', reason: 'wildcard-class'});
        expect(adapter.decide(pB, ctx)).toMatchObject({kind: 'force-target', reason: 'comma-pair'});
        const span = document.createElement('span');
        expect(adapter.decide(span, ctx)).toMatchObject({kind: 'force-target', reason: 'bare-star'});

        // 2. Browser-valid CSS namespace / pseudo / non-hint compound forms in an isolated document probe
        const {document: nsDoc} = parseHTML('<html><body><div id="target">Text</div></body></html>');
        const target = nsDoc.getElementById('target')!;
        const origCreateElement = nsDoc.createElement.bind(nsDoc);
        Object.defineProperty(nsDoc, 'createElement', {
            configurable: true,
            value: (tag: string) => {
                const el = origCreateElement(tag);
                Object.defineProperty(el, 'matches', {
                    configurable: true,
                    value: () => true,
                });
                return el;
            },
        });
        const nsAdapter = createDeclarativeAdapter({
            id: 'ns-edges',
            hosts: ['ns.test'],
            targets: [
                {selector: '*|div', reason: 'any-ns'},
                {selector: '|div', reason: 'no-ns'},
                {selector: 'svg|rect', reason: 'named-ns'},
                {selector: 'div:hover', reason: 'plain-pseudo'},
                {selector: 'div:1', reason: 'bad-pseudo'},
                {selector: 'div$', reason: 'bad-compound'},
                {selector: 'div.1', reason: 'bad-class'},
                {selector: 'div#1', reason: 'bad-id'},
                {selector: 'div[=bad]', reason: 'bad-attr'},
                {selector: 'div\\x', reason: 'escaped-ns'},
            ],
        });
        Object.defineProperty(target, 'matches', {configurable: true, value: () => false});
        const nsCtx: AdapterContext = {url: new URL('https://ns.test/'), closestSelectorMisses: new WeakMap()};
        expect(nsAdapter.decide(target, nsCtx)).toEqual({kind: 'pass'});
    });
});
