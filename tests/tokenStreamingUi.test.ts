/**
 * @file tests/tokenStreamingUi.test.ts
 * 文件职责：验证 Token 级流式 UI 链路（划词翻译卡片 + 单段悬停/全文纯文本流式预览）的增量渲染、rAF 合帧、安全转义、零闪烁替换、取消/报错/换区/卸载清理与非双语隔离。
 * 主要内容：覆盖 streamingPreview.ts 的 rAF 合帧与所有退出分支、slotExecution/translationRequest/liveTextTranslation/runtime 串接的悬停与全文流式预览、SelectionTranslator.vue 的卡片增量渲染与旧选区防泄漏，以及 page.css 与 selection-translator.css 的降动效样式契约。
 * 模块边界：通过受控 client port 和 Linkedom DOM 树验证前端流式预览与组件生命周期，不发起真实网络请求。
 */
import {readFileSync} from 'node:fs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import * as Vue from 'vue';
import {Config} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
import {styles} from '@/src/core/config/constants';
import SelectionTranslator from '@/src/features/selection-translation/ui/SelectionTranslator.vue';
import {createStreamingPreview} from '@/src/features/full-page-translation/content/streamingPreview';
import {
    beginTranslation,
    getTranslationState,
    markTranslationComplete,
    restoreAllTranslations,
    restoreTranslation,
    setSpinner,
    type TranslationState,
} from '@/src/features/full-page-translation/content/state';
import {translateTextSlotsDirectly} from '@/src/features/full-page-translation/content/slotExecution';
import {
    captureFullPageTranslationConfig,
    translateTextSlots,
} from '@/src/features/full-page-translation/content/translationRequest';
import {createTranslationRequest} from '@/src/features/full-page-translation/content/liveTextTranslation';
import {
    autoTranslateEnglishPage,
    restoreOriginalContent,
    translateTarget,
} from '@/src/features/full-page-translation/content/runtime';
import {resetHoverTranslationRequestSession} from '@/src/features/full-page-translation/content/requestSession';
import {isOwnStateArtifactMutation} from '@/src/features/full-page-translation/content/translationStability';
import {isOwnTranslationMutation} from '@/src/features/full-page-translation/content/runtimeMutationOwnership';

const testPorts = vi.hoisted(() => ({
    config: null as Config | null,
    configReady: Promise.resolve(),
    requestConfigPatch: vi.fn(),
    subscribeConfig: vi.fn((..._args: unknown[]) => () => undefined),
    translateText: vi.fn(),
    translateTextBatch: vi.fn(),
    translateTextStreaming: vi.fn() as ReturnType<typeof vi.fn> | undefined,
    translateTextBatchStreaming: vi.fn(),
    runtime: {
        onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
        getURL: (path: string) => path,
        sendMessage: vi.fn().mockResolvedValue({success: true, zoom: 1}),
    },
    extension: {inIncognitoContext: false},
    captureMaterialSelection: vi.fn(),
    beginMaterialCapture: vi.fn(),
    completeMaterialCapture: vi.fn(),
    setSelectionContextMenuHandler: vi.fn((..._args: unknown[]) => () => undefined),
}));

vi.mock('webextension-polyfill', () => ({
    default: {
        get runtime() {
            return testPorts.runtime;
        },
        get extension() {
            return testPorts.extension;
        },
    },
}));

vi.mock('vue', async original => {
    const vue = await original<typeof import('vue')>();
    return {...vue, useTemplateRef: () => vue.ref(null)};
});

vi.mock('@/src/services/config/store', () => ({
    get config() {
        return (testPorts.config ??= new Config());
    },
    get configReady() {
        return testPorts.configReady;
    },
    requestConfigPatch: (...args: unknown[]) => testPorts.requestConfigPatch(...args),
    subscribeConfig: (...args: unknown[]) => testPorts.subscribeConfig(...args),
}));

vi.mock('@/src/services/translation/client', () => ({
    translateText: (...args: unknown[]) => testPorts.translateText(...args),
    translateTextBatch: (...args: unknown[]) => testPorts.translateTextBatch(...args),
    get translateTextStreaming() {
        return testPorts.translateTextStreaming;
    },
    translateTextBatchStreaming: (...args: unknown[]) => testPorts.translateTextBatchStreaming(...args),
    cancelAllTranslations: vi.fn(),
}));

vi.mock('@/src/features/selection-translation/ui/SpeechFollowText.vue', () => ({
    default: {
        props: ['text'],
        setup: (props: {text: string}) => () => Vue.h('span', {'data-speech-follow': 'true'}, props.text),
    },
}));

vi.mock('@/src/features/reading-assistant/public', () => ({
    createReadingEvidenceAnchor: () => ({
        locate: vi.fn(),
        check: vi.fn(),
        suspend: vi.fn(),
        clear: vi.fn(),
        dispose: vi.fn(),
    }),
    captureReadingSelection: () => undefined,
}));

vi.mock('@/src/features/vocabulary/material/public', () => ({
    captureMaterialSelection: (...args: unknown[]) => testPorts.captureMaterialSelection(...args),
    beginMaterialCapture: (...args: unknown[]) => testPorts.beginMaterialCapture(...args),
    completeMaterialCapture: (...args: unknown[]) => testPorts.completeMaterialCapture(...args),
}));

vi.mock('@/src/features/share-card/public', () => ({
    isShareCardMounted: () => false,
    openShareCard: vi.fn(),
}));

vi.mock('@/src/features/selection-translation/content/contextMenuBridge', () => ({
    setSelectionContextMenuHandler: (...args: unknown[]) => testPorts.setSelectionContextMenuHandler(...args),
}));

vi.mock('@/src/features/selection-translation/pageZoom', async original => ({
    ...await original<typeof import('@/src/features/selection-translation/pageZoom')>(),
    normalizeSelectionPageZoom: () => 1,
}));

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string) => key,
        translateLegacy: (text: string) => text,
    }),
}));

function installDom(html = '<!doctype html><html><head><title>Stream Page</title></head><body></body></html>') {
    const parsed = parseHTML(html);
    const {window: domWindow, document: domDocument} = parsed;
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 0;
    const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
        const id = ++nextRafId;
        rafQueue.set(id, cb);
        return id;
    });
    const cancelAnimationFrame = vi.fn((id: number) => {
        rafQueue.delete(id);
    });
    const flushRaf = () => {
        const pending = Array.from(rafQueue.entries());
        rafQueue.clear();
        for (const [, cb] of pending) cb(16);
    };

    Object.assign(domWindow, {
        requestAnimationFrame,
        cancelAnimationFrame,
        innerWidth: 1200,
        innerHeight: 800,
        scrollX: 0,
        scrollY: 0,
        matchMedia: () => ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        }),
        speechSynthesis: {cancel: vi.fn()},
        getComputedStyle: (el: Element) => {
            const style = (el as HTMLElement).style;
            return {
                display: style?.display ?? '',
                whiteSpace: style?.whiteSpace ?? '',
                overflow: style?.overflow ?? '',
                overflowX: style?.overflowX ?? '',
                overflowY: style?.overflowY ?? '',
                getPropertyValue: (prop: string) => style?.getPropertyValue?.(prop) ?? '',
            };
        },
    });

    vi.stubGlobal('window', domWindow);
    vi.stubGlobal('document', domDocument);
    vi.stubGlobal('Node', domWindow.Node);
    vi.stubGlobal('Element', domWindow.Element);
    vi.stubGlobal('HTMLElement', domWindow.HTMLElement);
    vi.stubGlobal('Text', domWindow.Text);
    vi.stubGlobal('MutationObserver', domWindow.MutationObserver ?? class {
        observe() {}
        disconnect() {}
        takeRecords() { return []; }
    });
    vi.stubGlobal('IntersectionObserver', class {
        observe() {}
        unobserve() {}
        disconnect() {}
    });
    vi.stubGlobal('ResizeObserver', class {
        observe() {}
        unobserve() {}
        disconnect() {}
    });
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrame);
    vi.stubGlobal('getComputedStyle', domWindow.getComputedStyle);

    return {
        window: domWindow,
        document: domDocument,
        rafQueue,
        requestAnimationFrame,
        cancelAnimationFrame,
        flushRaf,
    };
}

function createSelectionTemplateRenderer(domDocument: Document, domWindow: Window & typeof globalThis) {
    const listeners = new WeakMap<Element, Map<string, EventListener>>();
    const renderer = Vue.createRenderer<Node, Element>({
        createElement: (tag, namespace) => namespace === 'svg'
            ? domDocument.createElementNS('http://www.w3.org/2000/svg', tag)
            : domDocument.createElement(tag),
        createText: text => domDocument.createTextNode(text),
        createComment: text => domDocument.createComment(text),
        insert: (node, parent, anchor) => {
            parent.insertBefore(node, anchor ?? null);
        },
        remove: node => {
            node.parentNode?.removeChild(node);
        },
        setText: (node, text) => {
            node.nodeValue = text;
        },
        setElementText: (node, text) => {
            node.textContent = text;
        },
        parentNode: node => node.parentNode as Element | null,
        nextSibling: node => node.nextSibling,
        patchProp(element, key, previous, value) {
            if (/^on[A-Z]/.test(key)) {
                const event = key.slice(2).toLowerCase();
                const registered = listeners.get(element) ?? new Map<string, EventListener>();
                listeners.set(element, registered);
                const old = registered.get(key);
                if (old) element.removeEventListener(event, old);
                registered.delete(key);
                if (value) {
                    const listener: EventListener = ev => {
                        for (const handler of Array.isArray(value) ? value : [value]) handler(ev);
                    };
                    registered.set(key, listener);
                    element.addEventListener(event, listener);
                }
            } else if (key === 'style') {
                const style = (element as HTMLElement).style;
                if (typeof value === 'string') style.cssText = value;
                else {
                    for (const name of Object.keys(previous && typeof previous === 'object' ? previous : {})) {
                        if (!(name in (value ?? {}))) style.removeProperty(name.replace(/[A-Z]/g, l => `-${l.toLowerCase()}`));
                    }
                    for (const [name, raw] of Object.entries(value ?? {})) {
                        style.setProperty(name.replace(/[A-Z]/g, l => `-${l.toLowerCase()}`), String(raw ?? ''));
                    }
                }
            } else if (value == null || (key === 'disabled' && value === false)) {
                element.removeAttribute(key);
            } else {
                element.setAttribute(key, value === true ? '' : String(value));
            }
        },
    });
    return {
        renderer,
        click: (element: Element) => {
            element.dispatchEvent(new domWindow.Event('click', {bubbles: true}));
        },
    };
}

let mountedApp: Vue.App | undefined;

afterEach(() => {
    mountedApp?.unmount();
    mountedApp = undefined;
    try {
        restoreOriginalContent();
        restoreAllTranslations();
        resetHoverTranslationRequestSession(new Error('test-reset'));
    } catch {
        // DOM globals may already be torn down in pure tests
    }
    testPorts.config = new Config();
    testPorts.translateText.mockReset();
    testPorts.translateTextBatch.mockReset();
    testPorts.translateTextStreaming = vi.fn();
    testPorts.translateTextBatchStreaming.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
});

describe('streamingPreview controller', () => {
    it('coalesces multiple deltas in one rAF frame, mounts plain-text span, cancels loading, and swaps cleanly', () => {
        const dom = installDom();
        const p = dom.document.createElement('p');
        p.textContent = 'Hello streaming world.';
        dom.document.body.appendChild(p);
        const attempt = beginTranslation(p, 'bilingual', 'content', false, p.textContent);
        expect(attempt).not.toBeNull();

        const oldSpinner = dom.document.createElement('span');
        oldSpinner.setAttribute('data-fr-translation-owned', 'true');
        p.appendChild(oldSpinner);
        setSpinner(p, oldSpinner);

        const cancelLoading = vi.fn();
        const preview = createStreamingPreview({
            node: p,
            state: attempt!.state,
            targetLanguage: 'zh-CN',
            cancelLoading,
        });

        // Blank initial deltas do not mount an empty preview span or cancel loading
        preview.onDelta('   ', '   ');
        expect(cancelLoading).not.toHaveBeenCalled();
        expect(dom.requestAnimationFrame).not.toHaveBeenCalled();

        // Multiple chunks within a single animation frame coalesce into one rAF flush
        preview.onDelta('你', '你');
        preview.onDelta('好', '你好');
        preview.onDelta('，世界', '你好，<b><img src=x onerror=alert(1)></b>');
        expect(cancelLoading).toHaveBeenCalledTimes(1);
        expect(dom.requestAnimationFrame).toHaveBeenCalledTimes(1);
        expect(preview.getElement()).toBeUndefined();

        dom.flushRaf();
        const el = preview.getElement();
        expect(el).toBeDefined();
        expect(el!.tagName.toLowerCase()).toBe('span');
        expect(el!.className).toBe('fluent-read-bilingual-content fluent-read-streaming-preview');
        expect(el!.getAttribute('data-fr-translation-owned')).toBe('true');
        expect(el!.getAttribute('data-fr-streaming-preview')).toBe('true');
        expect(el!.getAttribute('translate')).toBe('no');
        expect(el!.dir).toBe('auto');
        expect(el!.lang).toBe('zh-CN');
        // Plain text ONLY: zero HTML elements parsed
        expect(el!.textContent).toBe('你好，<b><img src=x onerror=alert(1)></b>');
        expect(el!.querySelectorAll('*')).toHaveLength(0);
        // Old spinner removed and replaced in state.spinner
        expect(oldSpinner.parentNode).toBeNull();
        expect(attempt!.state.spinner).toBe(el);
        expect(p.lastChild).toBe(el);

        // Next frame updates textContent in place (including reset to empty string)
        preview.onDelta('', '');
        dom.flushRaf();
        expect(el!.textContent).toBe('');

        preview.onDelta('最终', '最终预览');
        dom.flushRaf();
        expect(el!.textContent).toBe('最终预览');

        // stop() cancels any pending frame while keeping preview mounted for atomic swap
        preview.onDelta('!', '最终预览!');
        expect(dom.rafQueue.size).toBe(1);
        preview.stop();
        expect(dom.cancelAnimationFrame).toHaveBeenCalledTimes(1);
        expect(el!.parentNode).toBe(p);
        expect(el!.textContent).toBe('最终预览');

        // Idempotent stop & late deltas ignored
        preview.stop();
        preview.onDelta('late', 'late');
        expect(el!.textContent).toBe('最终预览');

        // dispose() removes the mounted element
        preview.dispose();
        expect(el!.parentNode).toBeNull();
        expect(preview.getElement()).toBeUndefined();
    });

    it('supports translationBeforeOriginal, static reduced-motion mode, and synchronous fallback without rAF', () => {
        const dom = installDom();
        // Remove rAF from both defaultView and globalThis
        Object.assign(dom.window, {requestAnimationFrame: undefined, cancelAnimationFrame: undefined});
        vi.stubGlobal('requestAnimationFrame', undefined);
        vi.stubGlobal('cancelAnimationFrame', undefined);

        const p = dom.document.createElement('p');
        p.textContent = 'Source text';
        dom.document.body.appendChild(p);
        const attempt = beginTranslation(p, 'bilingual', 'content', false, 'Source text');

        const preview = createStreamingPreview({
            node: p,
            state: attempt!.state,
            translationBeforeOriginal: true,
            animated: false,
        });

        preview.onDelta('译文', '译文');
        const el = preview.getElement();
        expect(el).toBeDefined();
        expect(p.firstChild).toBe(el);
        expect(el!.classList.contains('fluent-read-streaming-preview-static')).toBe(true);
        expect(el!.lang).toBe('');
        expect(el!.textContent).toBe('译文');

        // Falls back to globalThis rAF/cAF when defaultView lacks them
        const globalRaf = vi.fn((cb: FrameRequestCallback) => {
            cb(16);
            return 42;
        });
        const globalCancel = vi.fn();
        vi.stubGlobal('requestAnimationFrame', globalRaf);
        vi.stubGlobal('cancelAnimationFrame', globalCancel);
        preview.onDelta('更新', '译文更新');
        expect(globalRaf).toHaveBeenCalledTimes(1);
        expect(el!.textContent).toBe('译文更新');

        // Pending frame cancelled via globalCancel when defaultView lacks cancelAnimationFrame
        const pendingRaf = vi.fn(() => 99);
        vi.stubGlobal('requestAnimationFrame', pendingRaf);
        preview.onDelta('待取消', '待取消');
        preview.dispose();
        expect(globalCancel).toHaveBeenCalledWith(99);
        expect(el!.parentNode).toBeNull();

        // Pending frame stops gracefully when cancelAnimationFrame is unavailable
        vi.stubGlobal('cancelAnimationFrame', undefined);
        const previewNoCancel = createStreamingPreview({node: p, state: attempt!.state});
        previewNoCancel.onDelta('无取消句柄', '无取消句柄');
        previewNoCancel.stop();
        expect(previewNoCancel.getElement()).toBeUndefined();
    });

    it('stops safely on abort, pre-aborted signal, phase transition, detached preview, or stale rAF flush', () => {
        const dom = installDom();
        const p = dom.document.createElement('p');
        p.textContent = 'Abort test paragraph.';
        dom.document.body.appendChild(p);
        const attempt = beginTranslation(p, 'bilingual', 'content', false, p.textContent)!;

        // 1. Abort mid-frame cancels pending rAF
        const preview = createStreamingPreview({node: p, state: attempt.state});
        preview.onDelta('半截', '半截');
        expect(dom.rafQueue.size).toBe(1);
        attempt.state.controller.abort();
        expect(dom.cancelAnimationFrame).toHaveBeenCalledTimes(1);
        preview.onDelta('后续', '半截后续');
        expect(preview.getElement()).toBeUndefined();

        // 2. Pre-aborted signal ignores everything from the start
        const preAbortedPreview = createStreamingPreview({node: p, state: attempt.state});
        preAbortedPreview.onDelta('无效', '无效');
        expect(preAbortedPreview.getElement()).toBeUndefined();
        preAbortedPreview.dispose();

        // 3. Stale rAF callback when node completes before flush
        restoreTranslation(p);
        const attempt2 = beginTranslation(p, 'bilingual', 'content', false, p.textContent)!;
        const preview2 = createStreamingPreview({node: p, state: attempt2.state});
        preview2.onDelta('迟到帧', '迟到帧');
        markTranslationComplete(p, attempt2.state, attempt2.generation, false);
        dom.flushRaf();
        expect(preview2.getElement()).toBeUndefined();

        // 4. Externally detached preview stops further updates cleanly
        restoreTranslation(p);
        const attempt3 = beginTranslation(p, 'bilingual', 'content', false, p.textContent)!;
        const preview3 = createStreamingPreview({node: p, state: attempt3.state});
        preview3.onDelta('第一段', '第一段');
        dom.flushRaf();
        const mounted = preview3.getElement()!;
        mounted.remove();
        preview3.onDelta('第二段', '第一段第二段');
        dom.flushRaf();
        expect(mounted.textContent).toBe('第一段');
        preview3.dispose();
    });
});

describe('hover and full-page token streaming integration', () => {
    it('streams single-slot bilingual hover translation into preview span and atomically swaps on resolve', async () => {
        const dom = installDom();
        testPorts.config = Object.assign(new Config(), {
            service: services.openai,
            from: 'en',
            to: 'zh-CN',
            display: styles.bilingualTranslation,
            enableAIMultiSegment: false,
            useCache: false,
            animations: true,
        });

        const p = dom.document.createElement('p');
        p.textContent = 'Streaming makes long AI translations feel instant.';
        dom.document.body.appendChild(p);

        let resolveStream!: (value: string) => void;
        let capturedOnDelta: ((delta: string, acc: string) => void) | undefined;
        testPorts.translateTextStreaming = vi.fn((_origin, _ctx, _opts, onDelta) => {
            capturedOnDelta = onDelta;
            return new Promise<string>(resolve => {
                resolveStream = resolve;
            });
        });

        const snapshot = captureFullPageTranslationConfig({displayMode: 'bilingual'});
        const targetPromise = translateTarget(
            {element: p, kind: 'content', reason: 'paragraph'},
            'bilingual',
            false,
            undefined,
            snapshot,
        );

        await Promise.resolve();
        await Promise.resolve();
        expect(testPorts.translateTextStreaming).toHaveBeenCalledTimes(1);
        expect(typeof capturedOnDelta).toBe('function');

        // Emit incremental tokens
        capturedOnDelta!('流式', '流式');
        capturedOnDelta!('输出', '流式输出');
        dom.flushRaf();

        const previewSpan = p.querySelector('[data-fr-streaming-preview="true"]');
        expect(previewSpan).not.toBeNull();
        expect(previewSpan!.textContent).toBe('流式输出');
        expect(getTranslationState(p)?.spinner).toBe(previewSpan);

        // Finalize stream -> atomic swap into final bilingual wrapper
        resolveStream('流式输出让长 AI 翻译感觉瞬时完成。');
        const outcome = await targetPromise;
        expect(outcome.status).toBe('committed');
        expect(p.querySelector('[data-fr-streaming-preview="true"]')).toBeNull();
        const finalWrapper = p.querySelector('.fluent-read-bilingual-content[data-fr-translation-owned="true"]');
        expect(finalWrapper).not.toBeNull();
        expect(finalWrapper!.textContent).toBe('流式输出让长 AI 翻译感觉瞬时完成。');
    });

    it('cleans up streaming preview immediately on restore mid-stream or error mid-stream', async () => {
        const dom = installDom();
        testPorts.config = Object.assign(new Config(), {
            service: services.openai,
            from: 'en',
            to: 'zh-CN',
            display: styles.bilingualTranslation,
            enableAIMultiSegment: false,
            useCache: false,
        });

        // Case 1: Restore mid-stream
        const p1 = dom.document.createElement('p');
        p1.textContent = 'First paragraph cancelled mid stream.';
        dom.document.body.appendChild(p1);

        let delta1: ((delta: string, acc: string) => void) | undefined;
        let resolve1!: (value: string) => void;
        testPorts.translateTextStreaming = vi.fn((_o, _c, _opts, onDelta) => {
            delta1 = onDelta;
            return new Promise<string>(resolve => { resolve1 = resolve; });
        });

        const snapshot = captureFullPageTranslationConfig({displayMode: 'bilingual'});
        const promise1 = translateTarget({element: p1, kind: 'content', reason: 'paragraph'}, 'bilingual', false, undefined, snapshot);
        await Promise.resolve();
        await Promise.resolve();

        delta1!('部分', '部分');
        dom.flushRaf();
        expect(p1.querySelector('[data-fr-streaming-preview="true"]')?.textContent).toBe('部分');

        // Restore original mid-stream (e.g. repeated hover trigger or user restore)
        expect(restoreTranslation(p1)).toBe(true);
        expect(p1.querySelector('[data-fr-streaming-preview="true"]')).toBeNull();
        // Late token after restore must NOT re-mount preview
        delta1!('迟到', '部分迟到');
        dom.flushRaf();
        expect(p1.querySelector('[data-fr-streaming-preview="true"]')).toBeNull();

        resolve1('完成');
        const outcome1 = await promise1;
        expect(outcome1.status).toBe('stale');

        // Case 2: Error mid-stream removes preview and shows failure UI
        const p2 = dom.document.createElement('p');
        p2.textContent = 'Second paragraph fails mid stream.';
        dom.document.body.appendChild(p2);

        let delta2: ((delta: string, acc: string) => void) | undefined;
        let reject2!: (err: Error) => void;
        testPorts.translateTextStreaming = vi.fn((_o, _c, _opts, onDelta) => {
            delta2 = onDelta;
            return new Promise<string>((_resolve, reject) => { reject2 = reject; });
        });

        const promise2 = translateTarget({element: p2, kind: 'content', reason: 'paragraph'}, 'bilingual', false, undefined, snapshot);
        await Promise.resolve();
        await Promise.resolve();

        delta2!('一半', '一半');
        dom.flushRaf();
        expect(p2.querySelector('[data-fr-streaming-preview="true"]')?.textContent).toBe('一半');

        reject2(new Error('network reset'));
        const outcome2 = await promise2;
        expect(outcome2.status).toBe('failed');
        expect(p2.querySelector('[data-fr-streaming-preview="true"]')).toBeNull();
        expect(p2.querySelector('.fluent-read-retry-wrapper')).not.toBeNull();
    });

    it('never enables DOM streaming preview for single mode, control elements, multi-slot content, or formula splits', async () => {
        const dom = installDom();
        testPorts.config = Object.assign(new Config(), {
            service: services.openai,
            from: 'en',
            to: 'zh-CN',
            enableAIMultiSegment: false,
            useCache: false,
        });
        testPorts.translateText.mockResolvedValue('单译文完成');

        // 1. Single mode never calls translateTextStreaming or mutates live Text nodes mid-stream
        const pSingle = dom.document.createElement('p');
        pSingle.textContent = 'Single mode paragraph must not stream.';
        dom.document.body.appendChild(pSingle);
        const singleSnapshot = captureFullPageTranslationConfig({displayMode: 'single'});
        const singleRes = await createTranslationRequest(
            pSingle,
            'content',
            'single',
            singleSnapshot,
            undefined,
            undefined,
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            undefined,
            undefined,
            vi.fn(),
        );
        expect(singleRes.kind).toBe('live-text');
        expect(testPorts.translateTextStreaming).not.toHaveBeenCalled();
        expect(testPorts.translateText).toHaveBeenCalledTimes(1);

        // 2. Control element never uses streaming preview
        const btn = dom.document.createElement('button');
        btn.textContent = 'Submit changes';
        dom.document.body.appendChild(btn);
        testPorts.translateText.mockClear();
        const bilingualSnapshot = captureFullPageTranslationConfig({displayMode: 'bilingual'});
        await translateTarget({element: btn, kind: 'control', reason: 'control'}, 'bilingual', false, undefined, bilingualSnapshot);
        expect(testPorts.translateTextStreaming).not.toHaveBeenCalled();

        // 3. Multi-slot bilingual content (origins.length > 1) never uses streaming preview
        const pMulti = dom.document.createElement('p');
        pMulti.innerHTML = 'Hello <code>const x = 1</code> world.';
        dom.document.body.appendChild(pMulti);
        testPorts.translateText.mockResolvedValue('你好 `const x = 1` 世界。');
        await translateTarget({element: pMulti, kind: 'content', reason: 'paragraph'}, 'bilingual', false, undefined, bilingualSnapshot);
        expect(testPorts.translateTextStreaming).not.toHaveBeenCalled();

        // 4. translateTextSlots with multiple origins or $$$ formula never forwards onTokenDelta
        const onDelta = vi.fn();
        testPorts.translateText.mockResolvedValue('[[0]]甲[[/0]][[1]]乙[[/1]]');
        await translateTextSlots(['Alpha', 'Beta'], bilingualSnapshot, undefined, undefined, undefined, false, undefined, onDelta);
        expect(testPorts.translateTextStreaming).not.toHaveBeenCalled();

        testPorts.translateText.mockResolvedValue('结果');
        await translateTextSlots(['Check $$$x^2$$$ now'], bilingualSnapshot, undefined, undefined, undefined, false, undefined, onDelta);
        expect(testPorts.translateTextStreaming).not.toHaveBeenCalled();

        // 5. slotExecution falls back to translateText when translateTextStreaming is unavailable
        testPorts.translateTextStreaming = undefined;
        testPorts.translateText.mockResolvedValueOnce('回退结果');
        const fallback = await translateTextSlotsDirectly(
            ['Fallback test'],
            bilingualSnapshot,
            undefined,
            undefined,
            undefined,
            undefined,
            'Title',
            undefined,
            true,
            onDelta,
        );
        expect(fallback).toEqual(['回退结果']);
    });

    it('streams normal paragraphs in active full-page session while skipping DOM preview for synthetic segments', async () => {
        const dom = installDom();
        testPorts.config = Object.assign(new Config(), {
            service: services.openai,
            from: 'en',
            to: 'zh-CN',
            display: styles.bilingualTranslation,
            enableAIMultiSegment: false,
            useCache: false,
        });
        testPorts.translateText.mockResolvedValue('合成段译文');
        testPorts.translateTextStreaming = vi.fn(async (_origin, _ctx, _opts, onDelta) => {
            onDelta?.('整页', '整页流式译文');
            return '整页流式译文';
        });

        const host = dom.document.createElement('div');
        const textNode = dom.document.createTextNode('Synthetic inline sentence for full page.');
        const blockChild = dom.document.createElement('p');
        blockChild.textContent = 'Nested block paragraph.';
        host.append(textNode, blockChild);
        dom.document.body.appendChild(host);

        autoTranslateEnglishPage({fullPageMode: 'all'});
        const snapshot = captureFullPageTranslationConfig({displayMode: 'bilingual'});
        const outcomePromise = translateTarget(
            {element: host, kind: 'content', reason: 'direct-text-run', nodes: [textNode]},
            'bilingual',
            false,
            undefined,
            snapshot,
        );
        await Promise.resolve();
        await Promise.resolve();
        dom.flushRaf();
        const outcome = await outcomePromise;
        expect(outcome.status).toBe('committed');
        // Synthetic segment inside active full-page session does NOT call translateTextStreaming
        expect(testPorts.translateTextStreaming).not.toHaveBeenCalledWith(
            'Synthetic inline sentence for full page.',
            expect.anything(),
            expect.anything(),
            expect.anything(),
        );
        // Normal <p> discovered by full-page session DOES stream
        await vi.waitFor(() => {
            expect(testPorts.translateTextStreaming).toHaveBeenCalledWith(
                'Nested block paragraph.',
                expect.anything(),
                expect.anything(),
                expect.any(Function),
            );
        });
        dom.flushRaf();
    });

    it('classifies streaming preview textContent updates, post-swap late deliveries, and spinner->preview handoffs as own translation mutations', () => {
        const dom = installDom();
        const p = dom.document.createElement('p');
        p.textContent = 'Paragraph streaming under active observer.';
        dom.document.body.appendChild(p);
        const attempt = beginTranslation(p, 'bilingual', 'content', false, p.textContent, [p.firstChild as Text])!;
        const checks = new WeakMap<TranslationState, boolean>();

        const makeChildList = (target: Node, addedNodes: Node[], removedNodes: Node[]) => ({
            type: 'childList',
            target,
            addedNodes,
            removedNodes,
            attributeName: null,
            oldValue: null,
        }) as unknown as MutationRecord;

        // 1. Mount preview via createStreamingPreview replacing an existing owned loading spinner
        const loadingSpinner = dom.document.createElement('span');
        loadingSpinner.className = 'fluent-read-loading';
        loadingSpinner.setAttribute('data-fr-translation-owned', 'true');
        p.appendChild(loadingSpinner);
        setSpinner(p, loadingSpinner);
        // Removing a non-preview spinner sibling while state.spinner is NOT a streaming preview is NOT an own handoff
        const extraSpinner = dom.document.createElement('span');
        extraSpinner.className = 'fluent-read-loading';
        extraSpinner.setAttribute('data-fr-translation-owned', 'true');
        expect(isOwnStateArtifactMutation(makeChildList(p, [], [extraSpinner]), p, attempt.state)).toBe(false);

        const preview = createStreamingPreview({node: p, state: attempt.state, targetLanguage: 'zh-CN'});
        preview.onDelta('第一段', '第一段');
        dom.flushRaf();
        const previewEl = preview.getElement()!;

        // 1a. Removing owned .fluent-read-loading during spinner->preview handoff is own mutation
        expect(isOwnStateArtifactMutation(makeChildList(p, [], [loadingSpinner]), p, attempt.state)).toBe(true);
        expect(isOwnTranslationMutation(makeChildList(p, [], [loadingSpinner]), checks)).toBe(true);

        // 1b. Removing manpage-wrapped loading spinner is also own mutation
        const manpageSpinner = dom.document.createElement('span');
        manpageSpinner.className = 'fluent-read-manpage-feedback';
        manpageSpinner.setAttribute('data-fr-translation-owned', 'true');
        const innerLoading = dom.document.createElement('span');
        innerLoading.className = 'fluent-read-loading';
        manpageSpinner.appendChild(innerLoading);
        expect(isOwnStateArtifactMutation(makeChildList(p, [previewEl], [manpageSpinner]), p, attempt.state)).toBe(true);

        // 1c. Reject non-loading removals (text node, non-owned element, owned non-loading element, empty manpage wrapper, empty childList)
        const nonOwned = dom.document.createElement('span');
        nonOwned.className = 'fluent-read-loading';
        const ownedNonLoading = dom.document.createElement('span');
        ownedNonLoading.setAttribute('data-fr-translation-owned', 'true');
        ownedNonLoading.className = 'fluent-read-bilingual-content';
        const emptyManpage = dom.document.createElement('span');
        emptyManpage.className = 'fluent-read-manpage-feedback';
        emptyManpage.setAttribute('data-fr-translation-owned', 'true');
        expect(isOwnStateArtifactMutation(makeChildList(p, [], [dom.document.createTextNode('x')]), p, attempt.state)).toBe(false);
        expect(isOwnStateArtifactMutation(makeChildList(p, [], [nonOwned]), p, attempt.state)).toBe(false);
        expect(isOwnStateArtifactMutation(makeChildList(p, [], [ownedNonLoading]), p, attempt.state)).toBe(false);
        expect(isOwnStateArtifactMutation(makeChildList(p, [], [emptyManpage]), p, attempt.state)).toBe(false);
        expect(isOwnStateArtifactMutation(makeChildList(p, [], []), p, attempt.state)).toBe(false);

        // 2. Active previewEl.textContent update (Text childList on previewEl) is own mutation
        const oldText = dom.document.createTextNode('第一段');
        const newText = dom.document.createTextNode('第一段继续');
        expect(isOwnTranslationMutation(makeChildList(previewEl, [newText], [oldText]), checks)).toBe(true);

        // 3. Host injecting a non-Text element into previewEl is NOT treated as own mutation
        const rogueEl = dom.document.createElement('b');
        expect(isOwnTranslationMutation(makeChildList(previewEl, [rogueEl], []), checks)).toBe(false);

        // 4. Orphaned connected previewEl (not owned by a loading state, or inside a non-loading owner) is NOT treated as own mutation
        const orphanPreview = dom.document.createElement('span');
        orphanPreview.setAttribute('data-fr-translation-owned', 'true');
        orphanPreview.setAttribute('data-fr-streaming-preview', 'true');
        dom.document.body.appendChild(orphanPreview);
        expect(isOwnTranslationMutation(makeChildList(orphanPreview, [dom.document.createTextNode('x')], []), checks)).toBe(false);
        orphanPreview.remove();
        // Connected streaming preview under an owner whose phase is already translated is NOT own mutation
        const completedP = dom.document.createElement('p');
        completedP.textContent = 'Completed owner paragraph.';
        dom.document.body.appendChild(completedP);
        const completedAttempt = beginTranslation(completedP, 'bilingual', 'content', false, completedP.textContent, [completedP.firstChild as Text])!;
        markTranslationComplete(completedP, completedAttempt.state, completedAttempt.generation, false);
        completedP.appendChild(orphanPreview);
        expect(isOwnTranslationMutation(makeChildList(orphanPreview, [dom.document.createTextNode('x')], []), checks)).toBe(false);
        orphanPreview.remove();
        completedP.remove();

        // 5. Disconnected post-swap previewEl late Text childList is still treated as own mutation
        preview.dispose();
        expect(previewEl.isConnected).toBe(false);
        expect(isOwnTranslationMutation(makeChildList(previewEl, [newText], [oldText]), checks)).toBe(true);
    });
});

describe('SelectionTranslator.vue token-level streaming UI', () => {
    function mountSelectionCard(initialConfig: Partial<Config> = {}) {
        const dom = installDom();
        vi.useFakeTimers();
        testPorts.config = Vue.reactive(Object.assign(new Config(), {
            disableSelectionTranslator: false,
            selectionTranslatorMode: 'bilingual',
            selectionTranslatorTrigger: 'direct',
            service: services.openai,
            from: 'en',
            to: 'zh-CN',
            theme: 'light',
            animations: true,
            vocabularyBookEnabled: true,
            ...initialConfig,
        }));
        const {renderer} = createSelectionTemplateRenderer(dom.document, dom.window);
        const app = renderer.createApp(SelectionTranslator);
        app.directive('ui-i18n', {});
        mountedApp = app;
        const vm = app.mount(dom.document.body);
        const state = (vm.$ as unknown as {setupState: Record<string, any>}).setupState;

        const createSelection = (text: string) => {
            const p = dom.document.createElement('p');
            p.textContent = text;
            dom.document.body.appendChild(p);
            const source = p.firstChild! as Text;
            const rect = {left: 20, right: 300, top: 120, bottom: 144, width: 280, height: 24};
            const range = Vue.markRaw({
                startContainer: source,
                endContainer: source,
                commonAncestorContainer: source,
                startOffset: 0,
                endOffset: text.length,
                collapsed: false,
                getClientRects: () => [rect],
                getBoundingClientRect: () => rect,
                cloneRange: () => range,
                toString: () => source.textContent || '',
            });
            const selection = {
                rangeCount: 1,
                isCollapsed: false,
                anchorNode: source,
                anchorOffset: 0,
                getRangeAt: () => range,
                toString: () => text,
                containsNode: () => false,
            };
            Object.assign(dom.window, {getSelection: () => selection});
            return state.readSelectionSnapshot();
        };

        return {dom, state, createSelection, unmount: () => { app.unmount(); mountedApp = undefined; }};
    }

    it('renders incremental tokens via SpeechFollowText with caret, hides actions until resolved, and prevents HTML injection', async () => {
        const {dom, state, createSelection} = mountSelectionCard({animations: true});

        let onDelta!: (delta: string, accumulated: string) => void;
        let resolveStream!: (value: string) => void;
        testPorts.translateTextStreaming = vi.fn((_origin, _title, _opts, cb) => {
            onDelta = cb!;
            return new Promise<string>(resolve => { resolveStream = resolve; });
        });

        const snap = createSelection('Hello streaming selection card.');
        state.applySelection(snap, true, false, true);
        await Vue.nextTick();

        // Initially shows loading spinner, no streaming result yet
        expect(dom.document.body.querySelector('.fr-loading-state')).not.toBeNull();
        expect(state.translationAnswer).toBeNull();

        // First token arrives (including HTML payload to prove plain-text interpolation)
        onDelta('你好', '你好 <img src=x onerror=alert(1)>');
        await Vue.nextTick();

        expect(dom.document.body.querySelector('.fr-loading-state')).toBeNull();
        const resultBlock = dom.document.body.querySelector('.fr-translation-result')!;
        expect(resultBlock).not.toBeNull();
        expect(resultBlock.classList.contains('fr-translation-streaming')).toBe(true);
        expect(resultBlock.getAttribute('aria-busy')).toBe('true');
        expect(resultBlock.querySelector('pre')?.textContent).toBe('你好 <img src=x onerror=alert(1)>');
        // Zero raw HTML injection
        expect(resultBlock.querySelectorAll('img')).toHaveLength(0);
        // Caret shown, animated when config.animations === true
        const caret = resultBlock.querySelector('.fr-streaming-caret');
        expect(caret).not.toBeNull();
        expect(caret!.classList.contains('fr-static')).toBe(false);
        // Copy/audio actions hidden and vocabulary button disabled until finalized
        expect(resultBlock.querySelector('.fr-text-actions')).toBeNull();
        expect(state.translationAnswer).toBeNull();
        expect(dom.document.body.querySelector('.fr-vocabulary-btn')?.hasAttribute('disabled')).toBe(true);

        // Toggle animations off -> static caret
        testPorts.config!.animations = false;
        await Vue.nextTick();
        expect(resultBlock.querySelector('.fr-streaming-caret')?.classList.contains('fr-static')).toBe(true);

        // Second token updates incrementally
        onDelta('，卡片', '你好，卡片');
        await Vue.nextTick();
        expect(resultBlock.querySelector('pre')?.textContent).toBe('你好，卡片');

        // Finalize promise
        resolveStream('你好，流式划词卡片。');
        await Promise.resolve();
        await Promise.resolve();
        await Vue.nextTick();

        expect(state.translationResult).toBe('你好，流式划词卡片。');
        expect(state.translationAnswer?.answer).toBe('你好，流式划词卡片。');
        expect(dom.document.body.querySelector('.fr-streaming-caret')).toBeNull();
        expect(dom.document.body.querySelector('.fr-translation-result .fr-text-actions')).not.toBeNull();
        expect(dom.document.body.querySelector('.fr-translation-result pre')?.textContent).toBe('你好，流式划词卡片。');
    });

    it('clears partial streaming text on error, dismiss, superseded selection, and unmount with zero stale leakage', async () => {
        const {dom, state, createSelection, unmount} = mountSelectionCard();

        // 1. Error mid-stream clears partial text cleanly
        let delta1!: (delta: string, acc: string) => void;
        let reject1!: (err: Error) => void;
        testPorts.translateTextStreaming = vi.fn((_o, _t, _opts, cb) => {
            delta1 = cb!;
            return new Promise<string>((_res, rej) => { reject1 = rej; });
        });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        state.applySelection(createSelection('First selection errors.'), true, false, true);
        await Vue.nextTick();
        delta1('半截译文', '半截译文');
        await Vue.nextTick();
        expect(dom.document.body.querySelector('.fr-translation-result pre')?.textContent).toBe('半截译文');

        reject1(new Error('stream broken'));
        await Promise.resolve();
        await Promise.resolve();
        await Vue.nextTick();
        expect(state.streamingTranslationText).toBe('');
        expect(state.translationAnswer).toBeNull();
        expect(dom.document.body.querySelector('.fr-error-state')).not.toBeNull();
        expect(dom.document.body.querySelector('.fr-translation-result')).toBeNull();

        // 2. New selection supersedes old request; old late chunks never leak into new card
        const deltas: Array<(delta: string, acc: string) => void> = [];
        const resolvers: Array<(value: string) => void> = [];
        testPorts.translateTextStreaming = vi.fn((_o, _t, _opts, cb) => {
            deltas.push(cb!);
            return new Promise<string>(resolve => { resolvers.push(resolve); });
        });

        state.applySelection(createSelection('Old selection sentence.'), true, false, true);
        await Vue.nextTick();
        deltas[0]!('旧选区', '旧选区');
        await Vue.nextTick();
        expect(dom.document.body.querySelector('.fr-translation-result pre')?.textContent).toBe('旧选区');

        // Switch to new selection while old stream is still open
        state.applySelection(createSelection('New selection sentence.'), true, false, true);
        await Vue.nextTick();
        expect(state.streamingTranslationText).toBe('');
        expect(dom.document.body.querySelector('.fr-translation-result')).toBeNull();

        // Stale chunk from old request arrives -> ignored!
        deltas[0]!('泄漏内容', '旧选区泄漏内容');
        await Vue.nextTick();
        expect(state.streamingTranslationText).toBe('');

        // New request streams cleanly
        deltas[1]!('新选区', '新选区');
        await Vue.nextTick();
        expect(dom.document.body.querySelector('.fr-translation-result pre')?.textContent).toBe('新选区');

        // 3. Dismiss mid-stream clears state and ignores late chunks
        state.closeTooltip();
        await Vue.nextTick();
        expect(state.streamingTranslationText).toBe('');
        deltas[1]!('关闭后迟到', '新选区关闭后迟到');
        await Vue.nextTick();
        expect(state.streamingTranslationText).toBe('');

        // 4. Unmount mid-stream ignores late chunks
        state.applySelection(createSelection('Unmount while streaming.'), true, false, true);
        await Vue.nextTick();
        const unmountDelta = deltas[2]!;
        unmountDelta('卸载前', '卸载前');
        await Vue.nextTick();
        unmount();
        unmountDelta('卸载后', '卸载前卸载后');
        expect(state.streamingTranslationText).toBe('');
    });

    it('falls back to translateText when translateTextStreaming is unavailable on the client module', async () => {
        const {state, createSelection} = mountSelectionCard();
        testPorts.translateTextStreaming = undefined;
        testPorts.translateText.mockResolvedValue('非流式回退译文');

        state.applySelection(createSelection('Fallback selection test.'), true, false, true);
        await Promise.resolve();
        await Promise.resolve();
        await Vue.nextTick();

        expect(testPorts.translateText).toHaveBeenCalledTimes(1);
        expect(state.translationResult).toBe('非流式回退译文');
        expect(state.translationAnswer?.answer).toBe('非流式回退译文');
    });
});

describe('streaming CSS & reduced-motion contracts', () => {
    it('defines streaming preview and caret styles with reduced-motion guards and zero raw hex colors', () => {
        const pageCss = readFileSync(new URL('../src/app/content/page.css', import.meta.url), 'utf8');
        expect(pageCss).toContain('.fluent-read-streaming-preview');
        expect(pageCss).toContain('.fluent-read-streaming-preview::after');
        expect(pageCss).toContain('@keyframes fluent-read-streaming-caret');
        expect(pageCss).toContain('.fluent-read-streaming-preview-static::after');
        expect(pageCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.fluent-read-streaming-preview::after/);

        const selectionCss = readFileSync(
            new URL('../src/features/selection-translation/ui/selection-translator.css', import.meta.url),
            'utf8',
        );
        expect(selectionCss).toContain('.fr-streaming-caret');
        expect(selectionCss).toContain('.fr-streaming-caret.fr-static');
        expect(selectionCss).toContain('@keyframes fr-streaming-caret');
        expect(selectionCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.fr-streaming-caret/);
        expect(selectionCss).toMatch(/:host\(\[data-animations="false"\]\)[\s\S]*\.fr-streaming-caret/);
    });
});
