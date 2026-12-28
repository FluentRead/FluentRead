/**
 * @file src/features/full-page-translation/content/sameOriginIframes.ts
 * 文件职责：为可见同源 iframe 提供按需挂载、导航复核、断开清理与恢复原文时的完整卸载编排。
 * 主要内容：复用 embeddedFrames.ts 的安全与资格判定，通过单一 IntersectionObserver 仅在 iframe 进入或接近视口时挂载其 contentDocument（共享主页面翻译队列与并发限制），监听 load 事件以在重新导航后卸载旧文档并重新校验同源/敏感表单/尺寸资格，并在 iframe 移除、禁用或会话销毁时释放所有观察器、样式与监听。
 * 模块边界：不直接访问全局 config、browser 或翻译 provider；只通过注入端口与 FullPageSession 协作，严格跳过跨源 iframe 且绝不读取表单输入值。
 */
import {resolveSameOriginIframeEligibility} from '../sameOriginFrameRules';

export const MAX_SAME_ORIGIN_IFRAME_DEPTH = 3;

const SENSITIVE_INPUT_SELECTOR = [
    'input[type="password"]',
    'input[autocomplete~="cc-number"]',
    'input[autocomplete~="cc-csc"]',
    'input[autocomplete~="cc-exp"]',
    'input[autocomplete~="cc-exp-month"]',
    'input[autocomplete~="cc-exp-year"]',
    'input[autocomplete~="current-password"]',
    'input[autocomplete~="new-password"]',
    'input[autocomplete~="one-time-code"]',
].join(',');

const SENSITIVE_FORM_ACTION_RE = /\b(?:login|log[-_]?in|sign[-_]?in|oauth|sso|auth|checkout|payment|billing|card|pay|2fa|mfa|otp)\b/iu;

export interface SameOriginIframeCoordinatorPorts {
    readonly topDocument: Document;
    readonly topUrl: () => string;
    readonly prefetchMarginPx: number;
    readonly eager?: boolean;
    readonly isActive: () => boolean;
    readonly isSiteDisabled: () => boolean;
    readonly observeRoot: (root: Node) => void;
    readonly enqueueRescan: (root: Node) => void;
    readonly onDocumentMounted?: (doc: Document) => void;
    readonly onDocumentUnmounted?: (doc: Document, restore: boolean) => void;
    readonly attachStyles?: (doc: Document) => (() => void) | void;
    readonly createIntersectionObserver?: (
        callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
    ) => IntersectionObserver;
}

export interface SameOriginIframeCoordinator {
    /** 扫描容器内的 iframe 并纳入懒观察；对嵌套同源文档自动限制深度。 */
    observeContainer(container: Node): void;
    /** 清理已脱离文档的 iframe 及其挂载文档、监听和样式。 */
    pruneDisconnected(): void;
    /** 返回当前已挂载的同源 iframe 文档列表。 */
    getMountedDocuments(): Document[];
    /** 检查某文档是否由本协调器挂载。 */
    hasMountedDocument(doc: Document): boolean;
    /** 完整销毁：断开所有观察器、取消全部 load 监听、卸载样式并按需恢复子文档原文。 */
    dispose(restore?: boolean): void;
}

interface TrackedIframeRecord {
    readonly iframe: HTMLIFrameElement;
    readonly depth: number;
    readonly listeners: AbortController;
    intersecting: boolean;
    mountedDoc: Document | null;
    detachStyles: (() => void) | null;
}

function isIframeElement(node: Node | null | undefined): node is HTMLIFrameElement {
    return Boolean(node && node.nodeType === 1 && (node as Element).localName === 'iframe');
}

function readAccessibleContentDocument(iframe: HTMLIFrameElement): Document | null {
    try {
        return iframe.contentDocument ?? null;
    } catch {
        return null;
    }
}

function readFrameOrigin(iframe: HTMLIFrameElement, frameDoc: Document): string | null {
    try {
        const origin = frameDoc.defaultView?.origin;
        if (typeof origin === 'string' && origin.length > 0) return origin;
    } catch {
        // 沙箱或已销毁窗口读取 origin 可能抛异常，回退检查 URL。
    }
    try {
        const locationOrigin = frameDoc.defaultView?.location?.origin;
        if (typeof locationOrigin === 'string' && locationOrigin.length > 0) return locationOrigin;
    } catch {
        return 'null';
    }
    // 缺少 defaultView 时，带 sandbox 的框架保守视为不透明源（fail-closed）。
    return iframe.hasAttribute('sandbox') ? 'null' : null;
}

function isElementCssHidden(iframe: HTMLIFrameElement): boolean {
    const view = iframe.ownerDocument?.defaultView;
    if (!view || typeof view.getComputedStyle !== 'function') return false;
    try {
        const style = view.getComputedStyle(iframe);
        return style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse';
    } catch {
        return false;
    }
}

function readIframeDimensions(iframe: HTMLIFrameElement): {width: number; height: number} | null {
    if (typeof iframe.getBoundingClientRect !== 'function') return null;
    try {
        const rect = iframe.getBoundingClientRect();
        return {width: rect.width, height: rect.height};
    } catch {
        return null;
    }
}

/** 仅检查结构与属性以识别登录/支付敏感表单，严格不读取任何输入控件的 value。 */
export function documentHasSensitiveForm(doc: Document): boolean {
    try {
        if (doc.querySelector(SENSITIVE_INPUT_SELECTOR)) return true;
        const forms = doc.querySelectorAll('form');
        for (let index = 0; index < forms.length; index += 1) {
            const form = forms[index]!;
            const hint = `${form.getAttribute('action') ?? ''} ${form.getAttribute('id') ?? ''} ${form.getAttribute('name') ?? ''}`;
            if (!SENSITIVE_FORM_ACTION_RE.test(hint)) continue;
            if (form.querySelector('input, select, textarea')) return true;
        }
    } catch {
        // 已卸载或受限文档无法查询时保守跳过。
        return true;
    }
    return false;
}

function collectIframes(container: Node): HTMLIFrameElement[] {
    const result: HTMLIFrameElement[] = [];
    if (isIframeElement(container)) result.push(container);
    const queryRoot = container as Node & ParentNode;
    if (typeof queryRoot.querySelectorAll === 'function') {
        const nodes = queryRoot.querySelectorAll('iframe');
        for (let index = 0; index < nodes.length; index += 1) {
            result.push(nodes[index]!);
        }
    }
    return result;
}

function readSandboxTokens(iframe: HTMLIFrameElement): string | null {
    return iframe.hasAttribute('sandbox') ? (iframe.getAttribute('sandbox') || '') : null;
}

/** 创建受限于可见同源 iframe 的懒挂载协调器，与主页面共享翻译调度与恢复生命周期。 */
export function createSameOriginIframeCoordinator(
    ports: SameOriginIframeCoordinatorPorts,
): SameOriginIframeCoordinator {
    let disposed = false;
    const tracked = new Map<HTMLIFrameElement, TrackedIframeRecord>();
    const docToRecord = new Map<Document, TrackedIframeRecord>();
    const docDepth = new Map<Document, number>([[ports.topDocument, 0]]);

    const observerFactory = ports.createIntersectionObserver
        ?? ((cb: IntersectionObserverCallback, options?: IntersectionObserverInit) => new IntersectionObserver(cb, options));

    const lazyObserver = observerFactory((entries) => {
        if (disposed || !ports.isActive() || ports.isSiteDisabled()) return;
        for (const entry of entries) {
            const record = tracked.get(entry.target as HTMLIFrameElement);
            if (!record) continue;
            record.intersecting = entry.isIntersecting;
            if (!entry.isIntersecting) continue;
            if (!record.iframe.isConnected) {
                teardownRecord(record, false);
                continue;
            }
            attemptMount(record);
        }
    }, {root: null, rootMargin: `${ports.prefetchMarginPx}px 0px`, threshold: 0.01});

    const unmountDocument = (record: TrackedIframeRecord, restore: boolean): void => {
        const doc = record.mountedDoc;
        if (!doc) return;
        record.mountedDoc = null;
        docToRecord.delete(doc);
        docDepth.delete(doc);
        // 同步清理挂在该子文档内的嵌套 iframe，防止旧文档卸载后遗留孤立观察器。
        for (const child of Array.from(tracked.values())) {
            if (child !== record && child.iframe.ownerDocument === doc) {
                teardownRecord(child, restore);
            }
        }
        const detachStyles = record.detachStyles;
        record.detachStyles = null;
        ports.onDocumentUnmounted?.(doc, restore);
        detachStyles?.();
    };

    const teardownRecord = (record: TrackedIframeRecord, restore: boolean): void => {
        tracked.delete(record.iframe);
        lazyObserver.unobserve(record.iframe);
        record.listeners.abort();
        unmountDocument(record, restore);
    };

    const checkIframeEligibility = (record: TrackedIframeRecord): Document | null => {
        const {iframe} = record;
        const frameDoc = readAccessibleContentDocument(iframe);
        if (!frameDoc || !frameDoc.documentElement) return null;
        let frameUrl = '';
        try {
            frameUrl = frameDoc.URL || frameDoc.defaultView?.location?.href || iframe.getAttribute('src') || '';
        } catch {
            return null;
        }
        const ariaHidden = iframe.getAttribute('aria-hidden') === 'true';
        const decision = resolveSameOriginIframeEligibility({
            topUrl: ports.topUrl(),
            frameUrl,
            frameOrigin: readFrameOrigin(iframe, frameDoc),
            sandboxTokens: readSandboxTokens(iframe),
            dimensions: readIframeDimensions(iframe),
            frameName: iframe.getAttribute('name'),
            frameTitle: iframe.getAttribute('title'),
            ariaHidden,
            hidden: iframe.hidden === true || iframe.hasAttribute('hidden'),
            cssHidden: isElementCssHidden(iframe),
            hasSensitiveForm: documentHasSensitiveForm(frameDoc),
            siteDisabled: ports.isSiteDisabled(),
        });
        return decision.eligible ? frameDoc : null;
    };

    const attemptMount = (record: TrackedIframeRecord): void => {
        const frameDoc = checkIframeEligibility(record);
        if (!frameDoc) {
            if (record.mountedDoc) unmountDocument(record, true);
            return;
        }
        if (record.mountedDoc === frameDoc) return;
        if (record.mountedDoc) unmountDocument(record, true);

        record.mountedDoc = frameDoc;
        docToRecord.set(frameDoc, record);
        docDepth.set(frameDoc, record.depth);
        const cleanup = ports.attachStyles?.(frameDoc);
        record.detachStyles = typeof cleanup === 'function' ? cleanup : null;
        ports.onDocumentMounted?.(frameDoc);
        ports.observeRoot(frameDoc.documentElement);
        ports.enqueueRescan(frameDoc.documentElement);
        // 若子文档内还有嵌套同源 iframe，按深度上限递归纳入懒观察。
        if (record.depth < MAX_SAME_ORIGIN_IFRAME_DEPTH) {
            observeContainer(frameDoc.documentElement);
        }
    };

    const trackIframe = (iframe: HTMLIFrameElement): void => {
        if (disposed || tracked.has(iframe) || !iframe.isConnected) return;
        const parentDepth = docDepth.get(iframe.ownerDocument);
        if (parentDepth === undefined) return;
        const depth = parentDepth + 1;
        if (depth > MAX_SAME_ORIGIN_IFRAME_DEPTH) return;

        const listeners = new AbortController();
        const record: TrackedIframeRecord = {
            iframe,
            depth,
            listeners,
            intersecting: ports.eager === true,
            mountedDoc: null,
            detachStyles: null,
        };
        tracked.set(iframe, record);

        iframe.addEventListener('load', () => {
            if (disposed || !ports.isActive() || !tracked.has(iframe)) return;
            // 子页面重新导航后先卸载旧文档状态，再按新文档重新核对同源与安全资格。
            if (record.mountedDoc) unmountDocument(record, true);
            if (!iframe.isConnected) {
                teardownRecord(record, false);
                return;
            }
            if (record.intersecting && !ports.isSiteDisabled()) attemptMount(record);
        }, {signal: listeners.signal});

        lazyObserver.observe(iframe);
        if (ports.eager === true) attemptMount(record);
    };

    const observeContainer = (container: Node): void => {
        if (disposed || !ports.isActive() || ports.isSiteDisabled()) return;
        for (const iframe of collectIframes(container)) {
            trackIframe(iframe);
        }
    };

    const pruneDisconnected = (): void => {
        for (const record of Array.from(tracked.values())) {
            if (!record.iframe.isConnected) {
                teardownRecord(record, false);
            }
        }
    };

    const dispose = (restore = false): void => {
        if (disposed) return;
        disposed = true;
        lazyObserver.disconnect();
        for (const record of Array.from(tracked.values())) {
            teardownRecord(record, restore);
        }
        tracked.clear();
        docToRecord.clear();
        docDepth.clear();
    };

    return {
        observeContainer,
        pruneDisconnected,
        getMountedDocuments: () => Array.from(docToRecord.keys()),
        hasMountedDocument: (doc: Document) => docToRecord.has(doc),
        dispose,
    };
}
