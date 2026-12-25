import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {
    beginTranslation,
    ensureTranslationTruncationLayout,
    markTranslationComplete,
    restoreAllTranslations,
    setBilingualContent,
    setBilingualLifecycleExternalManager,
    syncTranslationLayoutObservers,
} from '@/src/features/full-page-translation/content/state';

function createTranslatedParagraph(document: Document, parent: Node, text: string): HTMLElement {
    const p = document.createElement('p');
    p.textContent = text;
    parent.appendChild(p);
    const attempt = beginTranslation(p, 'bilingual', 'content', false, text, [p.firstChild as Text]);
    expect(attempt).not.toBeNull();
    markTranslationComplete(p, attempt!.state, attempt!.generation, false);
    const bilingual = document.createElement('span');
    bilingual.className = 'fluent-read-bilingual-content';
    bilingual.setAttribute('data-fr-translation-owned', 'true');
    bilingual.textContent = `译文:${text}`;
    p.appendChild(bilingual);
    setBilingualContent(p, bilingual);
    return p;
}

function setupWindow(html = '<!doctype html><html><body></body></html>', withRaf = false) {
    const {document, window} = parseHTML(html);
    const resizeListeners = new Set<EventListenerOrEventListenerObject>();
    const frames = new Map<number, FrameRequestCallback>();
    const cancelled: number[] = [];
    let nextFrame = 1;
    let disconnects = 0;
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    class MockMutationObserver {
        observe() {}
        disconnect() { disconnects += 1; }
        takeRecords() { return []; }
    }
    const styleSpy = vi.fn(() => ({
        getPropertyValue: () => '',
        overflow: 'visible',
        overflowY: 'visible',
        overflowX: 'visible',
        display: 'block',
        position: 'static',
        webkitLineClamp: 'none',
        lineClamp: 'none',
    }));
    Object.defineProperty(document, 'defaultView', {
        configurable: true,
        value: {
            MutationObserver: MockMutationObserver,
            HTMLElement: window.HTMLElement,
            getComputedStyle: styleSpy,
            addEventListener: (type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
                if (type === 'resize') resizeListeners.add(listener);
                origAdd(type, listener, opts);
            },
            removeEventListener: (type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
                if (type === 'resize') resizeListeners.delete(listener);
                origRemove(type, listener, opts);
            },
            ...(withRaf ? {
                requestAnimationFrame: (cb: FrameRequestCallback) => {
                    const id = nextFrame++;
                    frames.set(id, cb);
                    return id;
                },
                cancelAnimationFrame: (id: number) => {
                    cancelled.push(id);
                    frames.delete(id);
                },
            } : {}),
        },
    });
    return {document, window, resizeListeners, frames, cancelled, styleSpy, getDisconnects: () => disconnects};
}

describe('CORE-23 layout root observer WeakRef & resize batching', () => {
    afterEach(() => {
        setBilingualLifecycleExternalManager(undefined);
        restoreAllTranslations();
        vi.restoreAllMocks();
    });

    it('releases window resize listener and disconnects observer when ShadowRoot host is detached', () => {
        const {document, window, resizeListeners, getDisconnects} = setupWindow();
        const host = document.createElement('div');
        document.body.appendChild(host);
        const shadow = host.attachShadow({mode: 'open'});
        const p = createTranslatedParagraph(document, shadow, 'Shadow paragraph');

        expect(ensureTranslationTruncationLayout(p)).toBe(true);
        // One listener for ShadowRoot and one for the host's Document root.
        expect(resizeListeners.size).toBe(2);

        host.remove();
        window.dispatchEvent(new window.Event('resize'));

        // The detached ShadowRoot's resize listener must be released immediately.
        expect(resizeListeners.size).toBe(1);
        expect(getDisconnects()).toBe(1);
    });

    it('cleans up detached ShadowRoot observer during syncTranslationLayoutObservers', () => {
        const {document, resizeListeners, getDisconnects} = setupWindow();
        const host = document.createElement('div');
        document.body.appendChild(host);
        const shadow = host.attachShadow({mode: 'open'});
        const p = createTranslatedParagraph(document, shadow, 'Detached during sync');

        expect(ensureTranslationTruncationLayout(p)).toBe(true);
        expect(resizeListeners.size).toBe(2);

        host.remove();
        syncTranslationLayoutObservers();

        expect(resizeListeners.size).toBe(1);
        expect(getDisconnects()).toBe(1);
    });

    it('coalesces multiple resize events in external full-page mode into one batched layout pass and cancels pending rAF on takeover', () => {
        const {document, window, frames, cancelled, styleSpy} = setupWindow(
            '<!doctype html><html><body><div id="a"></div><div id="b"></div></body></html>',
            true,
        );

        const p1 = createTranslatedParagraph(document, document.querySelector('#a')!, 'First paragraph');
        const p2 = createTranslatedParagraph(document, document.querySelector('#b')!, 'Second paragraph');
        expect(ensureTranslationTruncationLayout(p1)).toBe(true);
        expect(ensureTranslationTruncationLayout(p2)).toBe(true);

        // Pending rAF scheduled before entering external takeover must be canceled.
        window.dispatchEvent(new window.Event('resize'));
        expect(frames.size).toBe(1);
        const pendingId = [...frames.keys()][0]!;
        setBilingualLifecycleExternalManager(() => true);
        expect(cancelled).toContain(pendingId);

        // Multiple resizes in external mode coalesce into one rAF and one wave-separated batch.
        styleSpy.mockClear();
        window.dispatchEvent(new window.Event('resize'));
        window.dispatchEvent(new window.Event('resize'));
        expect(frames.size).toBe(1);

        const [id, cb] = [...frames.entries()][0]!;
        frames.delete(id);
        cb(16);
        expect(styleSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
});
