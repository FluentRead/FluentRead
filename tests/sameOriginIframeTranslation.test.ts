/**
 * @file tests/sameOriginIframeTranslation.test.ts
 * 文件职责：验证 issue #1658 可见同源 iframe 跟随全文翻译的资格判定、懒观察挂载、导航复核、安全排除、站点禁用、样式挂载与完整销毁清理。
 * 主要内容：覆盖 embeddedFrames 的同源判定、sameOriginIframes 协调器的全部生命周期分支、styleRoots 文档样式订阅、站点偏好域名规则与多语言键一致性。
 * 模块边界：不启动真实浏览器或翻译服务；使用可控的 FakeIntersectionObserver 和独立 Document 对象验证跨文档边界与零泄漏。
 */
import {describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

await vi.hoisted(async () => {
    const {parseHTML: initParseHTML} = await import('linkedom');
    const {window} = initParseHTML('<!doctype html><html><head></head><body></body></html>');
    for (const key of ['window', 'document', 'Element', 'HTMLElement', 'HTMLIFrameElement', 'Node', 'Event', 'DOMException']) {
        Object.defineProperty(globalThis, key, {configurable: true, writable: true, value: (window as unknown as Record<string, unknown>)[key]});
    }
});

vi.mock('@/src/services/config/store', () => ({
    config: {on: true, service: 'google', to: 'zh-Hans'},
    configReady: Promise.resolve(),
    subscribeConfig: () => () => undefined,
}));
vi.mock('webextension-polyfill', () => ({default: {}}));

import {
    isSameOriginFrameUrl,
    resolveSameOriginIframeEligibility,
} from '@/src/features/full-page-translation/embeddedFrames';
import {
    createSameOriginIframeCoordinator,
    documentHasSensitiveForm,
    MAX_SAME_ORIGIN_IFRAME_DEPTH,
} from '@/src/features/full-page-translation/content/sameOriginIframes';
import {
    attachTranslationDocumentStyles,
    prepareTranslationStyleRoot,
    subscribeTranslationDocumentStyles,
    subscribeTranslationStyleRoots,
} from '@/src/features/full-page-translation/content/styleRoots';
import {isSameOriginIframeDisabledOnSite} from '@/src/core/site-rules/domain';
import {isSameOriginIframeDisabledOnSite as isSubframeSameOriginIframeDisabledOnSite} from '@/src/core/site-rules/subframeDomain';
import {listSitePreferences, updateSitePreference} from '@/src/features/settings/model/sitePreferences';
import {filterSitePreferences, summarizeSitePreferences} from '@/src/features/settings/model/siteRuleWorkspace';
import {createFullPageSessionState} from '@/src/features/full-page-translation/content/fullPageSession';
import {restorePageTranslationContent} from '@/src/features/full-page-translation/content/orphanArtifacts';
import {createMutationProcessor} from '@/src/features/full-page-translation/content/runtime/mutationProcessor';
import {
    attachSameOriginIframesToSession,
    getCandidateIntersectionObserver,
    handleFullPageCandidateIntersection,
    isSameOriginIframeBlockedOnUrl,
    unmountIframeDocument,
} from '@/src/features/full-page-translation/content/sameOriginIframeSession';
import {beginTranslation, getTranslationState} from '@/src/features/full-page-translation/content/state';

const TOP_URL = 'https://www.alibabacloud.com/en/product/disk/pricing?_p_lc=1';
const SAME_ORIGIN_FRAME_URL = 'https://www.alibabacloud.com/en/pricing-frame/disk-table';

class FakeIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin: string;
    readonly scrollMargin = '0px';
    readonly thresholds: readonly number[];
    readonly observed = new Set<Element>();
    disconnected = false;
    private readonly callback: IntersectionObserverCallback;

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.callback = callback;
        this.rootMargin = options?.rootMargin ?? '0px';
        const threshold = options?.threshold ?? 0;
        this.thresholds = Array.isArray(threshold) ? threshold : [threshold];
    }

    observe(target: Element): void {
        this.observed.add(target);
    }

    unobserve(target: Element): void {
        this.observed.delete(target);
    }

    disconnect(): void {
        this.disconnected = true;
        this.observed.clear();
    }

    takeRecords(): IntersectionObserverEntry[] {
        return [];
    }

    trigger(target: Element, isIntersecting: boolean): void {
        this.callback(
            [{target, isIntersecting} as IntersectionObserverEntry],
            this,
        );
    }
}

function createChildDocument(url = SAME_ORIGIN_FRAME_URL, bodyHtml = '<p>Disk pricing table</p>', origin = 'https://www.alibabacloud.com'): Document {
    const {document: childDoc} = parseHTML(`<!doctype html><html><head></head><body>${bodyHtml}</body></html>`);
    Object.defineProperty(childDoc, 'URL', {value: url, configurable: true});
    Object.defineProperty(childDoc, 'defaultView', {
        value: {origin, location: {origin, href: url}},
        configurable: true,
    });
    return childDoc as unknown as Document;
}

function createIframe(
    containerDoc: Document,
    childDoc: Document | null | 'throw',
    options: {
        width?: number;
        height?: number;
        attrs?: Record<string, string>;
        display?: string;
        visibility?: string;
        hidden?: boolean;
        getBoundingClientRect?: () => DOMRect;
    } = {},
): HTMLIFrameElement {
    const iframe = containerDoc.createElement('iframe');
    for (const [key, value] of Object.entries(options.attrs ?? {})) {
        iframe.setAttribute(key, value);
    }
    if (options.hidden) {
        iframe.hidden = true;
    }
    const width = options.width ?? 640;
    const height = options.height ?? 320;
    iframe.getBoundingClientRect = options.getBoundingClientRect ?? (() => ({
        width,
        height,
        top: 0,
        left: 0,
        right: width,
        bottom: height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
    }) as DOMRect);
    if (options.display || options.visibility) {
        iframe.style.display = options.display ?? '';
        iframe.style.visibility = options.visibility ?? '';
    }
    Object.defineProperty(iframe, 'contentDocument', {
        configurable: true,
        get() {
            if (childDoc === 'throw') throw new DOMException('Blocked cross-origin frame', 'SecurityError');
            return childDoc;
        },
    });
    containerDoc.body.appendChild(iframe);
    return iframe;
}

describe('issue #1658 same-origin iframe eligibility', () => {
    it('accepts matching http(s) origins and inheriting blank/srcdoc frames', () => {
        expect(isSameOriginFrameUrl(TOP_URL, SAME_ORIGIN_FRAME_URL)).toBe(true);
        expect(isSameOriginFrameUrl('http://localhost:3000/page', 'http://localhost:3000/embed')).toBe(true);
        expect(isSameOriginFrameUrl(TOP_URL, 'about:blank')).toBe(true);
        expect(isSameOriginFrameUrl(TOP_URL, 'ABOUT:SRCDOC')).toBe(true);
        expect(isSameOriginFrameUrl(TOP_URL, 'https://other.example.com/embed')).toBe(false);
        expect(isSameOriginFrameUrl('not-a-url', SAME_ORIGIN_FRAME_URL)).toBe(false);
        expect(isSameOriginFrameUrl(TOP_URL, null)).toBe(false);
        expect(isSameOriginFrameUrl(null, 'about:blank')).toBe(false);
        expect(isSameOriginFrameUrl(TOP_URL, 'https://user:pass@www.alibabacloud.com/embed')).toBe(false);

        expect(resolveSameOriginIframeEligibility({
            topUrl: TOP_URL,
            frameUrl: SAME_ORIGIN_FRAME_URL,
            frameOrigin: 'https://www.alibabacloud.com',
            dimensions: {width: 400, height: 240},
        })).toEqual({eligible: true, mode: 'same-origin'});

        expect(resolveSameOriginIframeEligibility({
            topUrl: TOP_URL,
            frameUrl: 'about:blank',
            dimensions: {width: 400, height: 240},
        })).toEqual({eligible: true, mode: 'same-origin'});

        expect(resolveSameOriginIframeEligibility({
            topUrl: TOP_URL,
            frameUrl: SAME_ORIGIN_FRAME_URL,
            sandboxTokens: 'allow-scripts allow-same-origin',
            dimensions: {width: 400, height: 240},
        })).toEqual({eligible: true, mode: 'same-origin'});
    });

    it('rejects disabled, opaque, sandboxed, cross-origin, hidden, tiny, ad, payment, and sensitive-form frames', () => {
        const cases: Array<[string, Parameters<typeof resolveSameOriginIframeEligibility>[0], string]> = [
            ['site-disabled', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, siteDisabled: true}, 'site-disabled'],
            ['opaque-origin', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, frameOrigin: 'null'}, 'opaque-origin'],
            ['sandbox-empty', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, sandboxTokens: ''}, 'sandboxed-opaque'],
            ['sandbox-scripts-only', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, sandboxTokens: ['allow-scripts']}, 'sandboxed-opaque'],
            ['invalid-top', {topUrl: 'chrome://extensions', frameUrl: SAME_ORIGIN_FRAME_URL}, 'invalid-url'],
            ['invalid-frame', {topUrl: TOP_URL, frameUrl: 'javascript:void(0)'}, 'invalid-url'],
            ['cross-origin', {topUrl: TOP_URL, frameUrl: 'https://cdn.example.com/frame'}, 'cross-origin'],
            ['aria-hidden', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, ariaHidden: true}, 'hidden-frame'],
            ['hidden-attr', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, hidden: true}, 'hidden-frame'],
            ['css-hidden', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, cssHidden: true}, 'hidden-frame'],
            ['zero-size', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, dimensions: {width: 0, height: 0}}, 'tiny-decorative'],
            ['tiny-size', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, dimensions: {width: 119, height: 200}}, 'tiny-decorative'],
            ['nan-size', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, dimensions: {width: Number.NaN, height: 200}}, 'tiny-decorative'],
            ['ad-path', {topUrl: TOP_URL, frameUrl: 'https://www.alibabacloud.com/pagead/slot'}, 'ad-frame'],
            ['ad-blank-meta', {topUrl: TOP_URL, frameUrl: 'about:blank', frameName: 'google_ads_iframe_1'}, 'ad-frame'],
            ['payment-meta', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, frameTitle: 'Stripe Checkout'}, 'payment-frame'],
            ['payment-blank-meta', {topUrl: TOP_URL, frameUrl: 'about:blank', frameTitle: 'PayPal payment'}, 'payment-frame'],
            ['sensitive-flag', {topUrl: TOP_URL, frameUrl: SAME_ORIGIN_FRAME_URL, hasSensitiveForm: true}, 'sensitive-form'],
            ['sensitive-path', {topUrl: TOP_URL, frameUrl: 'https://www.alibabacloud.com/account/login'}, 'sensitive-form'],
            ['sensitive-meta', {topUrl: TOP_URL, frameUrl: 'about:blank', frameTitle: 'SSO Sign In'}, 'sensitive-form'],
        ];
        for (const [label, input, reason] of cases) {
            expect(resolveSameOriginIframeEligibility(input), label).toEqual({eligible: false, reason});
        }
    });

    it('detects sensitive login/payment forms without reading input values', () => {
        const pwDoc = createChildDocument(SAME_ORIGIN_FRAME_URL, '<form><input type="password" value="secret"></form>');
        const valueGetter = vi.fn(() => 'should-never-be-read');
        const pwInput = pwDoc.querySelector('input')!;
        Object.defineProperty(pwInput, 'value', {get: valueGetter});
        expect(documentHasSensitiveForm(pwDoc)).toBe(true);
        expect(valueGetter).not.toHaveBeenCalled();

        const ccDoc = createChildDocument(SAME_ORIGIN_FRAME_URL, '<input autocomplete="cc-number">');
        expect(documentHasSensitiveForm(ccDoc)).toBe(true);

        const loginFormDoc = createChildDocument(SAME_ORIGIN_FRAME_URL, '<form action="/oauth/token"><input name="user"></form>');
        expect(documentHasSensitiveForm(loginFormDoc)).toBe(true);

        const emptyLoginFormDoc = createChildDocument(SAME_ORIGIN_FRAME_URL, '<form id="login-container"><p>Info</p></form>');
        expect(documentHasSensitiveForm(emptyLoginFormDoc)).toBe(false);

        const pricingDoc = createChildDocument(SAME_ORIGIN_FRAME_URL, '<form action="/search"><input name="q"></form><table><tr><td>Price</td></tr></table>');
        expect(documentHasSensitiveForm(pricingDoc)).toBe(false);

        const brokenDoc = {
            querySelector: () => { throw new Error('detached'); },
        } as unknown as Document;
        expect(documentHasSensitiveForm(brokenDoc)).toBe(true);
    });
});

describe('issue #1658 same-origin iframe coordinator lifecycle', () => {
    it('lazily mounts only when intersecting, shares root/rescan hooks, and cleans up on dispose', () => {
        document.body.innerHTML = '';
        const childDoc = createChildDocument();
        const iframe = createIframe(document, childDoc);
        const crossIframe = createIframe(document, 'throw');
        let observer!: FakeIntersectionObserver;
        const observedRoots: Node[] = [];
        const rescannedRoots: Node[] = [];
        const mountedDocs: Document[] = [];
        const unmounted: Array<[Document, boolean]> = [];
        const detachStyle = vi.fn();

        const coordinator = createSameOriginIframeCoordinator({
            topDocument: document,
            topUrl: () => TOP_URL,
            prefetchMarginPx: 400,
            isActive: () => true,
            isSiteDisabled: () => false,
            observeRoot: (root) => observedRoots.push(root),
            enqueueRescan: (root) => rescannedRoots.push(root),
            onDocumentMounted: (doc) => mountedDocs.push(doc),
            onDocumentUnmounted: (doc, restore) => unmounted.push([doc, restore]),
            attachStyles: () => detachStyle,
            createIntersectionObserver: (cb, opts) => {
                observer = new FakeIntersectionObserver(cb, opts);
                return observer;
            },
        });

        coordinator.observeContainer(document.documentElement);
        expect(observer.observed.has(iframe)).toBe(true);
        expect(observer.observed.has(crossIframe)).toBe(true);
        expect(coordinator.getMountedDocuments()).toEqual([]);

        // Non-intersecting tick does not mount.
        observer.trigger(iframe, false);
        expect(coordinator.getMountedDocuments()).toEqual([]);

        // Cross-origin frame throws SecurityError and is safely ignored.
        observer.trigger(crossIframe, true);
        expect(coordinator.getMountedDocuments()).toEqual([]);

        // Intersecting same-origin frame mounts once.
        observer.trigger(iframe, true);
        observer.trigger(iframe, true);
        expect(coordinator.getMountedDocuments()).toEqual([childDoc]);
        expect(coordinator.hasMountedDocument(childDoc)).toBe(true);
        expect(observedRoots).toEqual([childDoc.documentElement]);
        expect(rescannedRoots).toEqual([childDoc.documentElement]);
        expect(mountedDocs).toEqual([childDoc]);

        // Dispose is idempotent and tears down observers, styles, and docs.
        coordinator.dispose(true);
        coordinator.dispose(true);
        expect(observer.disconnected).toBe(true);
        expect(detachStyle).toHaveBeenCalledTimes(1);
        expect(unmounted).toEqual([[childDoc, true]]);
        expect(coordinator.getMountedDocuments()).toEqual([]);
    });

    it('re-checks eligibility on iframe load/navigation and unmounts when no longer eligible', () => {
        document.body.innerHTML = '';
        let currentDoc: Document | null = createChildDocument();
        const iframe = createIframe(document, currentDoc);
        let observer!: FakeIntersectionObserver;
        const detachFirst = vi.fn();
        const detachSecond = vi.fn();
        const attachStyles = vi.fn()
            .mockReturnValueOnce(detachFirst)
            .mockReturnValueOnce(detachSecond);
        const unmounted: Array<[Document, boolean]> = [];

        const coordinator = createSameOriginIframeCoordinator({
            topDocument: document,
            topUrl: () => TOP_URL,
            prefetchMarginPx: 200,
            isActive: () => true,
            isSiteDisabled: () => false,
            observeRoot: () => undefined,
            enqueueRescan: () => undefined,
            onDocumentUnmounted: (doc, restore) => unmounted.push([doc, restore]),
            attachStyles,
            createIntersectionObserver: (cb, opts) => {
                observer = new FakeIntersectionObserver(cb, opts);
                return observer;
            },
        });

        coordinator.observeContainer(document.documentElement);
        observer.trigger(iframe, true);
        const firstDoc = currentDoc!;
        expect(coordinator.getMountedDocuments()).toEqual([firstDoc]);

        // Navigate to another eligible same-origin doc.
        const secondDoc = createChildDocument(`${SAME_ORIGIN_FRAME_URL}?page=2`, '<p>Row 2</p>');
        currentDoc = secondDoc;
        Object.defineProperty(iframe, 'contentDocument', {configurable: true, get: () => currentDoc});
        iframe.dispatchEvent(new Event('load'));
        expect(detachFirst).toHaveBeenCalledTimes(1);
        expect(unmounted).toEqual([[firstDoc, true]]);
        expect(coordinator.getMountedDocuments()).toEqual([secondDoc]);

        // Navigate to a login page -> unmounts and stays unmounted.
        currentDoc = createChildDocument('https://www.alibabacloud.com/login', '<form><input type="password"></form>');
        iframe.dispatchEvent(new Event('load'));
        expect(detachSecond).toHaveBeenCalledTimes(1);
        expect(coordinator.getMountedDocuments()).toEqual([]);

        // After disposal, load events are aborted / ignored.
        coordinator.dispose(false);
        currentDoc = createChildDocument();
        iframe.dispatchEvent(new Event('load'));
        expect(attachStyles).toHaveBeenCalledTimes(2);
    });

    it('handles eager mode, nested depth limits, dynamic removal, site disable, and edge fallbacks', () => {
        document.body.innerHTML = '';
        let siteDisabled = false;
        let active = true;
        let observer!: FakeIntersectionObserver;
        const depthDocs: Document[] = [document];
        for (let depth = 1; depth <= MAX_SAME_ORIGIN_IFRAME_DEPTH + 1; depth += 1) {
            const nextDoc = createChildDocument(`${SAME_ORIGIN_FRAME_URL}/d${depth}`);
            createIframe(depthDocs[depth - 1]!, nextDoc);
            depthDocs.push(nextDoc);
        }
        const deepFrame = depthDocs[MAX_SAME_ORIGIN_IFRAME_DEPTH + 1]!.querySelector('iframe');
        expect(deepFrame).toBeNull();

        // Extra frame with broken defaultView origin / computedStyle / rect to cover defensive guards.
        const trickyDoc = createChildDocument(`${SAME_ORIGIN_FRAME_URL}/tricky`);
        Object.defineProperty(trickyDoc, 'defaultView', {
            configurable: true,
            get() {
                return {
                    get origin() { throw new Error('blocked'); },
                    get location() { throw new Error('blocked'); },
                };
            },
        });
        const trickyFrame = createIframe(document, trickyDoc);
        const hiddenFrame = createIframe(document, createChildDocument(`${SAME_ORIGIN_FRAME_URL}/hidden`), {display: 'none'});
        const noDocFrame = createIframe(document, null);
        const noOriginDoc = createChildDocument(`${SAME_ORIGIN_FRAME_URL}/no-origin`);
        Object.defineProperty(noOriginDoc, 'defaultView', {value: undefined, configurable: true});
        const noOriginFrame = createIframe(document, noOriginDoc, {
            attrs: {sandbox: 'allow-same-origin'},
            getBoundingClientRect: () => { throw new Error('layout error'); },
        });
        const nonSandboxNoViewDoc = createChildDocument(`${SAME_ORIGIN_FRAME_URL}/no-view`);
        Object.defineProperty(nonSandboxNoViewDoc, 'defaultView', {value: undefined, configurable: true});
        const nonSandboxNoViewFrame = createIframe(document, nonSandboxNoViewDoc);

        const coordinator = createSameOriginIframeCoordinator({
            topDocument: document,
            topUrl: () => TOP_URL,
            prefetchMarginPx: 200,
            eager: true,
            isActive: () => active,
            isSiteDisabled: () => siteDisabled,
            observeRoot: () => undefined,
            enqueueRescan: () => undefined,
            createIntersectionObserver: (cb, opts) => {
                observer = new FakeIntersectionObserver(cb, opts);
                return observer;
            },
        });

        coordinator.observeContainer(document.documentElement);
        // Only depths 1..MAX_SAME_ORIGIN_IFRAME_DEPTH mount; depth 4 is excluded.
        for (let depth = 1; depth <= MAX_SAME_ORIGIN_IFRAME_DEPTH; depth += 1) {
            expect(coordinator.hasMountedDocument(depthDocs[depth]!)).toBe(true);
        }
        expect(coordinator.hasMountedDocument(depthDocs[MAX_SAME_ORIGIN_IFRAME_DEPTH + 1]!)).toBe(false);
        expect(coordinator.hasMountedDocument(trickyDoc)).toBe(false);
        expect(coordinator.hasMountedDocument(noOriginDoc)).toBe(false);
        expect(coordinator.hasMountedDocument(nonSandboxNoViewDoc)).toBe(true);
        expect(hiddenFrame.style.display).toBe('none');
        expect(noDocFrame.isConnected).toBe(true);
        expect(trickyFrame.isConnected).toBe(true);
        expect(noOriginFrame.isConnected).toBe(true);

        // Remove the top-level nested iframe cascades teardown to its mounted descendants.
        // First verify a dynamically added iframe beyond MAX depth is rejected by trackIframe.
        const maxDepthDoc = depthDocs[MAX_SAME_ORIGIN_IFRAME_DEPTH]!;
        const extraDeep = createIframe(maxDepthDoc, createChildDocument(`${SAME_ORIGIN_FRAME_URL}/extra-deep`));
        coordinator.observeContainer(extraDeep);
        expect(coordinator.hasMountedDocument(extraDeep.contentDocument!)).toBe(false);

        const rootNestedIframe = document.querySelector('iframe')!;
        rootNestedIframe.remove();
        observer.trigger(rootNestedIframe, true);
        expect(coordinator.hasMountedDocument(depthDocs[1]!)).toBe(false);
        expect(coordinator.hasMountedDocument(depthDocs[2]!)).toBe(false);

        // Disconnecting another iframe is cleaned by pruneDisconnected.
        nonSandboxNoViewFrame.remove();
        coordinator.pruneDisconnected();
        expect(coordinator.hasMountedDocument(nonSandboxNoViewDoc)).toBe(false);

        // Site disable blocks new observations & observer notifications.
        siteDisabled = true;
        const blockedFrame = createIframe(document, createChildDocument(`${SAME_ORIGIN_FRAME_URL}/blocked`));
        coordinator.observeContainer(blockedFrame);
        expect(observer.observed.has(blockedFrame)).toBe(false);

        // Passing non-active skips callback work.
        active = false;
        siteDisabled = false;
        observer.trigger(trickyFrame, true);
        coordinator.dispose(false);
    });

    it('covers load on disconnected iframe, URL throw, and default IntersectionObserver fallback', () => {
        document.body.innerHTML = '';
        const originalIO = globalThis.IntersectionObserver;
        globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
        try {
            const urlThrowDoc = createChildDocument();
            Object.defineProperty(urlThrowDoc, 'URL', {
                configurable: true,
                get() { throw new Error('url denied'); },
            });
            const frame = createIframe(document, urlThrowDoc);
            const coordinator = createSameOriginIframeCoordinator({
                topDocument: document,
                topUrl: () => TOP_URL,
                prefetchMarginPx: 100,
                eager: true,
                isActive: () => true,
                isSiteDisabled: () => false,
                observeRoot: () => undefined,
                enqueueRescan: () => undefined,
            });
            coordinator.observeContainer(frame);
            frame.remove();
            frame.dispatchEvent(new Event('load'));
            coordinator.dispose(false);

            // Detached iframe cannot be tracked.
            const detached = document.createElement('iframe');
            const c2 = createSameOriginIframeCoordinator({
                topDocument: document,
                topUrl: () => TOP_URL,
                prefetchMarginPx: 100,
                isActive: () => true,
                isSiteDisabled: () => false,
                observeRoot: () => undefined,
                enqueueRescan: () => undefined,
                createIntersectionObserver: (cb, opts) => new FakeIntersectionObserver(cb, opts),
            });
            c2.observeContainer(detached);
            expect(c2.getMountedDocuments()).toEqual([]);

            // Also cover iframe whose ownerDocument is unknown to docDepth.
            const foreignDoc = createChildDocument('https://other.example.com/');
            const foreignFrame = createIframe(foreignDoc, createChildDocument());
            c2.observeContainer(foreignFrame);
            expect(c2.getMountedDocuments()).toEqual([]);
            c2.dispose(false);
        } finally {
            globalThis.IntersectionObserver = originalIO;
        }
    });

    it('covers mounted doc re-check becoming ineligible and iframe with no defaultView', () => {
        document.body.innerHTML = '';
        const doc = createChildDocument();
        const iframe = createIframe(document, doc);
        let observer!: FakeIntersectionObserver;
        const originalGetComputedStyle = window.getComputedStyle;
        window.getComputedStyle = () => { throw new Error('style error'); };
        try {
            const coordinator = createSameOriginIframeCoordinator({
                topDocument: document,
                topUrl: () => TOP_URL,
                prefetchMarginPx: 100,
                eager: true,
                isActive: () => true,
                isSiteDisabled: () => false,
                observeRoot: () => undefined,
                enqueueRescan: () => undefined,
                createIntersectionObserver: (cb, opts) => {
                    observer = new FakeIntersectionObserver(cb, opts);
                    return observer;
                },
            });
            coordinator.observeContainer(document.documentElement);
            expect(coordinator.hasMountedDocument(doc)).toBe(true);

            // Triggering load after hiding re-checks and unmounts cleanly.
            iframe.setAttribute('aria-hidden', 'true');
            iframe.dispatchEvent(new Event('load'));
            expect(coordinator.hasMountedDocument(doc)).toBe(false);

            // Un-hiding and triggering intersect re-mounts cleanly.
            iframe.removeAttribute('aria-hidden');
            observer.trigger(iframe, true);
            expect(coordinator.hasMountedDocument(doc)).toBe(true);

            coordinator.dispose(true);
        } finally {
            window.getComputedStyle = originalGetComputedStyle;
        }
    });
});

describe('issue #1658 styleRoots document hook & site preferences', () => {
    it('attaches and cleans up document style listeners idempotently', () => {
        const cleanup = vi.fn();
        const listener = vi.fn(() => cleanup);
        const voidListener = vi.fn(() => undefined);
        const unsub = subscribeTranslationDocumentStyles(listener);
        const unsubVoid = subscribeTranslationDocumentStyles(voidListener);
        const childDoc = createChildDocument();

        const detach = attachTranslationDocumentStyles(childDoc);
        expect(listener).toHaveBeenCalledWith(childDoc);
        expect(voidListener).toHaveBeenCalledWith(childDoc);
        detach();
        detach();
        expect(cleanup).toHaveBeenCalledTimes(1);
        unsub();
        unsubVoid();

        const rootListener = vi.fn();
        const unsubRoot = subscribeTranslationStyleRoots(rootListener);
        const host = document.createElement('div');
        const fakeShadow = {nodeType: 11, host} as unknown as ShadowRoot;
        Object.defineProperty(host, 'shadowRoot', {value: fakeShadow, configurable: true});
        const innerNode = {getRootNode: () => fakeShadow} as unknown as Node;
        prepareTranslationStyleRoot(innerNode);
        expect(rootListener).toHaveBeenCalledWith(fakeShadow);
        prepareTranslationStyleRoot(document.createElement('p'));
        expect(rootListener).toHaveBeenCalledTimes(1);
        unsubRoot();
    });

    it('covers remaining coordinator branches (location.origin, empty URL, untracked observer, replaced doc, no getBoundingClientRect)', () => {
        document.body.innerHTML = '';
        let currentDoc = createChildDocument('');
        Object.defineProperty(currentDoc, 'defaultView', {
            value: {origin: '', location: {origin: 'https://www.alibabacloud.com', href: SAME_ORIGIN_FRAME_URL}},
            configurable: true,
        });
        const iframe = createIframe(document, currentDoc, {
            attrs: {src: SAME_ORIGIN_FRAME_URL},
        });
        Object.defineProperty(iframe, 'getBoundingClientRect', {value: undefined, configurable: true});

        let observer!: FakeIntersectionObserver;
        const coordinator = createSameOriginIframeCoordinator({
            topDocument: document,
            topUrl: () => TOP_URL,
            prefetchMarginPx: 100,
            isActive: () => true,
            isSiteDisabled: () => false,
            observeRoot: () => undefined,
            enqueueRescan: () => undefined,
            attachStyles: () => undefined,
            createIntersectionObserver: (cb, opts) => {
                observer = new FakeIntersectionObserver(cb, opts);
                return observer;
            },
        });

        // Untracked target is ignored by observer callback.
        observer.trigger(document.createElement('iframe'), true);
        coordinator.observeContainer(iframe);
        // Track same iframe twice is a no-op.
        coordinator.observeContainer(iframe);
        observer.trigger(iframe, true);
        expect(coordinator.hasMountedDocument(currentDoc)).toBe(true);

        // Replace contentDocument without firing load, then intersect again -> unmounts old doc and mounts new doc.
        const replacedDoc = createChildDocument('', '');
        Object.defineProperty(replacedDoc, 'defaultView', {
            value: {origin: '', location: {origin: 'https://www.alibabacloud.com', href: ''}},
            configurable: true,
        });
        currentDoc = replacedDoc;
        Object.defineProperty(iframe, 'contentDocument', {configurable: true, get: () => currentDoc});
        observer.trigger(iframe, true);
        expect(coordinator.hasMountedDocument(replacedDoc)).toBe(true);

        // Intersecting again after hiding via aria-hidden unmounts directly in attemptMount.
        iframe.setAttribute('aria-hidden', 'true');
        const altDoc = createChildDocument(`${SAME_ORIGIN_FRAME_URL}/hidden-recheck`);
        currentDoc = altDoc;
        observer.trigger(iframe, true);
        expect(coordinator.hasMountedDocument(replacedDoc)).toBe(false);
        iframe.removeAttribute('aria-hidden');

        // Re-mount eligible doc, then test visibility: hidden and collapse exclusion & non-element container.
        currentDoc = replacedDoc;
        iframe.setAttribute('src', SAME_ORIGIN_FRAME_URL);
        observer.trigger(iframe, true);
        expect(coordinator.hasMountedDocument(replacedDoc)).toBe(true);
        const origGetCS = window.getComputedStyle;
        try {
            window.getComputedStyle = (() => ({display: 'block', visibility: 'hidden'})) as unknown as typeof window.getComputedStyle;
            iframe.dispatchEvent(new Event('load'));
            expect(coordinator.hasMountedDocument(replacedDoc)).toBe(false);
            window.getComputedStyle = (() => ({display: 'block', visibility: 'collapse'})) as unknown as typeof window.getComputedStyle;
            observer.trigger(iframe, true);
            expect(coordinator.hasMountedDocument(replacedDoc)).toBe(false);
        } finally {
            window.getComputedStyle = origGetCS;
        }
        coordinator.observeContainer(document.createTextNode('text-only'));

        // Re-mount and trigger load with empty URL and no src -> becomes invalid-url -> unmounts.
        observer.trigger(iframe, true);
        expect(coordinator.hasMountedDocument(replacedDoc)).toBe(true);
        iframe.removeAttribute('src');
        iframe.dispatchEvent(new Event('load'));
        expect(coordinator.hasMountedDocument(replacedDoc)).toBe(false);

        // Non-intersecting load does not mount.
        observer.trigger(iframe, false);
        iframe.setAttribute('src', SAME_ORIGIN_FRAME_URL);
        iframe.dispatchEvent(new Event('load'));
        expect(coordinator.hasMountedDocument(replacedDoc)).toBe(false);

        // Bare sandbox attribute without value still fails closed as sandboxed-opaque.
        iframe.setAttribute('sandbox', '');
        const sandboxAttrOrig = iframe.getAttribute.bind(iframe);
        iframe.getAttribute = (name: string) => name === 'sandbox' ? null : sandboxAttrOrig(name);
        observer.trigger(iframe, true);
        expect(coordinator.hasMountedDocument(replacedDoc)).toBe(false);

        coordinator.dispose(false);
        // Calling observeContainer / pruneDisconnected after dispose is a safe no-op.
        coordinator.observeContainer(document.documentElement);
        coordinator.pruneDisconnected();
    });

    it('matches per-site sameOriginIframeDisabledDomains and integrates with sitePreferences & workspace', () => {
        expect(isSameOriginIframeDisabledOnSite(TOP_URL, ['alibabacloud.com'])).toBe(true);
        expect(isSameOriginIframeDisabledOnSite('https://example.com/', ['alibabacloud.com'])).toBe(false);
        expect(isSubframeSameOriginIframeDisabledOnSite(TOP_URL, ['alibabacloud.com'])).toBe(true);
        expect(isSubframeSameOriginIframeDisabledOnSite('https://example.com/', ['alibabacloud.com'])).toBe(false);

        const updated = updateSitePreference({
            alwaysTranslateDomains: [],
            disabledExtensionDomains: [],
            floatingBallDisabledDomains: [],
            translationOnlyDomains: [],
            informationHighlightEnabledDomains: [],
            informationHighlightDisabledDomains: [],
            sameOriginIframeDisabledDomains: [],
        }, 'https://www.alibabacloud.com/en/product/disk/pricing', {
            alwaysTranslate: false,
            extensionDisabled: false,
            floatingBallHidden: false,
            translationOnly: false,
            sameOriginIframeDisabled: true,
        });
        expect(updated?.sameOriginIframeDisabledDomains).toEqual(['alibabacloud.com']);

        const rows = listSitePreferences(updated!);
        expect(rows).toEqual([expect.objectContaining({
            domain: 'alibabacloud.com',
            sameOriginIframeDisabled: true,
        })]);
        expect(summarizeSitePreferences(rows).iframeDisabled).toBe(1);
        expect(filterSitePreferences(rows, '', 'iframe-disabled')).toHaveLength(1);
        expect(filterSitePreferences(rows, '', 'single')).toHaveLength(0);
    });

    it('cleans up iframeObservers in session dispose, restores extra documents, and observes added nodes in mutationProcessor', () => {
        document.body.innerHTML = '';
        const childDoc = createChildDocument(SAME_ORIGIN_FRAME_URL, '<div data-fr-translation-owned="true">orphan</div><p>keep</p>');
        const docObserver = new FakeIntersectionObserver(() => undefined);
        const session = createFullPageSessionState({
            root: document.documentElement,
            translationMode: 'viewport',
            scope: 'content',
            translationConfig: {
                service: 'google',
                model: '',
                sourceLanguage: 'auto',
                targetLanguage: 'zh-Hans',
                useCache: true,
                enableAIContext: false,
                enableAIMultiSegment: false,
                displayMode: 'bilingual',
                style: 1,
                thinking: 'auto',
            },
            progressSessionId: 1,
            observer: new FakeIntersectionObserver(() => undefined),
            mutationObserver: {disconnect: vi.fn(), observe: vi.fn(), takeRecords: () => []} as unknown as MutationObserver,
            scrollController: {isScrolling: false, note: vi.fn(), defer: () => false, dispose: vi.fn()},
            createAbortError: () => new Error('aborted'),
            clearTimeout: () => undefined,
            clearModalPresentation: () => undefined,
            releaseSourceStability: () => undefined,
            finishProgress: () => undefined,
        });
        session.iframeObservers.set(childDoc, docObserver);

        const observeContainer = vi.fn();
        session.sameOriginIframes = {
            observeContainer,
            pruneDisconnected: vi.fn(),
            getMountedDocuments: () => [childDoc],
            hasMountedDocument: (d) => d === childDoc,
            dispose: vi.fn(),
        };

        const processor = createMutationProcessor({
            getFullPageSession: () => session,
            registerStatefulTarget: () => undefined,
            unregisterStatefulTarget: () => undefined,
            removeScheduledForStateTarget: () => undefined,
            scheduleDiscoveredCandidate: () => undefined,
            refreshCandidateVisibilityBinding: () => undefined,
            refreshModal: () => undefined,
            scheduleDrain: () => undefined,
            scheduleProgressPublish: () => undefined,
            observeRoot: () => undefined,
            schedulePrune: () => undefined,
            transferEquivalentOwners: () => () => [],
            enqueueScopeChecks: () => undefined,
            notifyNoContentIfEmpty: () => undefined,
        });
        const addedEl = document.createElement('div');
        const addedText = document.createTextNode('hi');
        document.body.appendChild(addedEl);
        processor.processFullPageMutations(session, [{
            type: 'childList',
            target: document.body,
            addedNodes: [addedEl, addedText] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
            previousSibling: null,
            nextSibling: null,
            attributeName: null,
            attributeNamespace: null,
            oldValue: null,
        }]);
        expect(observeContainer).toHaveBeenCalledTimes(1);
        expect(observeContainer).toHaveBeenCalledWith(addedEl);

        // Restoring extra documents cleans orphaned owned artifacts and ignores empty doc stubs.
        restorePageTranslationContent([childDoc, {} as Document]);
        expect(childDoc.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
        expect(childDoc.body.textContent).toContain('keep');

        // Disposing the session disconnects every tracked iframeObserver.
        session.dispose();
        expect(docObserver.disconnected).toBe(true);
        expect(session.iframeObservers.size).toBe(0);
    });

    it('covers sameOriginIframeSession helpers (intersection, per-doc observer, unmount, attach, site-block)', () => {
        expect(isSameOriginIframeBlockedOnUrl(TOP_URL, ['alibabacloud.com'], [])).toBe(true);
        expect(isSameOriginIframeBlockedOnUrl(TOP_URL, [], ['alibabacloud.com'])).toBe(true);
        expect(isSameOriginIframeBlockedOnUrl(TOP_URL, [], [])).toBe(false);

        const makeSession = (service = 'google', mode: 'viewport' | 'all' = 'viewport') => createFullPageSessionState({
            root: document.documentElement,
            translationMode: mode,
            scope: 'content',
            translationConfig: {
                service, model: '', sourceLanguage: 'auto', targetLanguage: 'zh-Hans',
                useCache: true, enableAIContext: false, enableAIMultiSegment: false,
                displayMode: 'bilingual', style: 1, thinking: 'auto',
            },
            progressSessionId: 1,
            observer: new FakeIntersectionObserver(() => undefined),
            mutationObserver: {disconnect: vi.fn(), observe: vi.fn(), takeRecords: () => []} as unknown as MutationObserver,
            scrollController: {isScrolling: false, note: vi.fn(), defer: () => false, dispose: vi.fn()},
            createAbortError: () => new Error('aborted'),
            clearTimeout: () => undefined,
            clearModalPresentation: () => undefined,
            releaseSourceStability: () => undefined,
            finishProgress: () => undefined,
        });

        const session = makeSession();
        const childDoc = createChildDocument(SAME_ORIGIN_FRAME_URL, '<p id="c">Pricing row</p><div id="owned" data-fr-translation-owned="true">x</div>');
        const childP = childDoc.querySelector('#c') as HTMLElement;
        const topP = document.createElement('p');
        document.body.appendChild(topP);

        // handleFullPageCandidateIntersection: inactive / non-current / untracked / intersecting / non-intersecting
        const publishProgress = vi.fn();
        const scheduleDrain = vi.fn();
        handleFullPageCandidateIntersection(session, [], () => false, publishProgress, scheduleDrain);
        expect(publishProgress).not.toHaveBeenCalled();

        const candidate = {element: childP, kind: 'content' as const, reason: 'block' as const};
        session.observedCandidates.set(childP, new Map([[childP, candidate]]));
        handleFullPageCandidateIntersection(session, [
            {target: topP, isIntersecting: true} as unknown as IntersectionObserverEntry,
            {target: childP, isIntersecting: true} as unknown as IntersectionObserverEntry,
            {target: childP, isIntersecting: false} as unknown as IntersectionObserverEntry,
        ], () => true, publishProgress, scheduleDrain);
        expect(publishProgress).toHaveBeenCalledTimes(1);
        expect(scheduleDrain).toHaveBeenCalledTimes(1);

        // getCandidateIntersectionObserver: top doc returns session.observer; child doc creates & caches per-doc IO
        const origIO = globalThis.IntersectionObserver;
        globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
        try {
            expect(getCandidateIntersectionObserver(session, topP, () => undefined)).toBe(session.observer);
            const docIo1 = getCandidateIntersectionObserver(session, childP, () => undefined);
            const docIo2 = getCandidateIntersectionObserver(session, childP, () => undefined);
            expect(docIo1).toBe(docIo2);
            expect(docIo1).not.toBe(session.observer);

            // Also cover localTranslation margin branch & fallback ownerDoc.defaultView without IntersectionObserver
            const localSession = makeSession('localTranslation', 'all');
            const childDoc2 = createChildDocument(SAME_ORIGIN_FRAME_URL, '<p id="c2">Row 2</p>');
            const childP2 = childDoc2.querySelector('#c2') as HTMLElement;
            getCandidateIntersectionObserver(localSession, childP2, () => undefined);
            expect(localSession.iframeObservers.has(childDoc2)).toBe(true);

            // unmountIframeDocument: clears observer, roots, dirtyRoots, activeDiscovery, scheduled, ownerKeys, stateful targets, shadow orphans
            const shadowHost = childDoc.createElement('div');
            const fakeShadow = {nodeType: 11, host: shadowHost, querySelectorAll: () => [], childNodes: [], children: []} as unknown as ShadowRoot;
            Object.defineProperty(shadowHost, 'shadowRoot', {value: fakeShadow, configurable: true});
            childDoc.body.appendChild(shadowHost);

            session.roots.add(childDoc.documentElement);
            session.roots.add(document.documentElement);
            session.dirtyRoots.add(childDoc);
            session.dirtyRoots.add(document.documentElement);
            session.activeDiscovery = {root: childDoc.documentElement, steps: (function* () {})()};
            session.scheduled.set(childP, candidate);
            session.candidateOwnerKeys.set(childP, new Set([childP]));
            session.candidateOwnerKeys.set(topP, new Set([topP]));
            session.candidateAnchors.set(childP, childP);
            beginTranslation(childP, 'bilingual', 'content', false, 'Pricing row', []);
            const targets = new Set<HTMLElement>([topP, childP]);
            session.statefulTargetsByAncestor.set(childDoc.body, targets);

            const forgetCandidate = vi.fn();
            const unregisterTarget = vi.fn();
            const ports = {
                session,
                isCurrentSession: () => true,
                isDisabledOnTopPage: () => false,
                onIntersection: () => undefined,
                observeRoot: vi.fn(),
                enqueueRescan: vi.fn(),
                forgetCandidate,
                unregisterTarget,
                publishProgress: vi.fn(),
            };
            unmountIframeDocument(ports, childDoc, true);
            expect(session.iframeObservers.has(childDoc)).toBe(false);
            expect(session.roots.has(childDoc.documentElement)).toBe(false);
            expect(session.roots.has(document.documentElement)).toBe(true);
            expect(session.dirtyRoots.has(childDoc)).toBe(false);
            expect(session.activeDiscovery).toBeNull();
            expect(forgetCandidate).toHaveBeenCalledWith(candidate);
            expect(unregisterTarget).toHaveBeenCalledWith(childP);
            expect(getTranslationState(childP)).toBeUndefined();
            expect(childDoc.querySelector('#owned')).toBeNull();

            // Calling unmount without restore on already-unmounted doc & with non-matching activeDiscovery
            session.activeDiscovery = {root: document.documentElement, steps: (function* () {})()};
            session.scheduled.set(topP, {element: topP, kind: 'content', reason: 'block'});
            unmountIframeDocument(ports, childDoc, false);
            expect(session.activeDiscovery).not.toBeNull();

            // attachSameOriginIframesToSession: disabled early exit + enabled mount (incl. shadow root & localTranslation)
            const origTop = window.top;
            try {
                Object.defineProperty(window, 'top', {value: window, configurable: true});
                attachSameOriginIframesToSession({...ports, isDisabledOnTopPage: () => true}, document.documentElement);
                expect(session.sameOriginIframes).toBeNull();

                document.body.innerHTML = '';
                const mountedFrameDoc = createChildDocument(SAME_ORIGIN_FRAME_URL, '<p>Frame body</p>');
                createIframe(document, mountedFrameDoc);
                const shadowChild = mountedFrameDoc.createElement('div');
                const shadowRootChild = {nodeType: 11, host: shadowChild, children: []} as unknown as ShadowRoot;
                Object.defineProperty(shadowChild, 'shadowRoot', {value: shadowRootChild, configurable: true});
                mountedFrameDoc.body.appendChild(shadowChild);
                const origLocation = window.location;
                Object.defineProperty(window, 'location', {value: {href: TOP_URL}, configurable: true});
                try {
                    const localPorts = {...ports, session: localSession};
                    attachSameOriginIframesToSession(localPorts, document.documentElement);
                    expect(localSession.sameOriginIframes?.hasMountedDocument(mountedFrameDoc)).toBe(true);
                    expect(ports.observeRoot).toHaveBeenCalledWith(mountedFrameDoc.documentElement);
                    localSession.sameOriginIframes?.dispose(true);

                    attachSameOriginIframesToSession({...ports, session: makeSession('google', 'viewport')}, document.documentElement);
                } finally {
                    Object.defineProperty(window, 'location', {value: origLocation, configurable: true});
                }
            } finally {
                Object.defineProperty(window, 'top', {value: origTop, configurable: true});
            }
            session.dispose();
            localSession.dispose();
        } finally {
            globalThis.IntersectionObserver = origIO;
        }
    });
});
