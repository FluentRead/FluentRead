/**
 * @file src/shared/dom/pointerTracker.ts
 * 文件职责：为同一文档内的悬停翻译、段落复制与局部翻译提供共享的可信指针位置与清空事件 hub。
 * 主要内容：通过 WeakMap<Document, DocumentPointerHub> 与单 hub AbortController 按引用计数维护最多一组 capture/passive pointermove、blur、mouseout、visibilitychange 与 fluentread-route-change 监听；以标量保存最近可信坐标，避免每帧分配对象，并在最后一个订阅者中止时完整中止全部共享监听并释放缓存。
 * 模块边界：零外部依赖，属于低层 shared/dom；不读取配置、不执行 DOM 命中或翻译逻辑；各消费方通过 AbortSignal 管理订阅生命周期。
 */

export type DocumentPointerClearReason = 'blur' | 'mouseout' | 'visibility' | 'route';

export interface DocumentPointerSubscriber {
    onMove?: (event: PointerEvent) => void;
    onClear?: (reason: DocumentPointerClearReason) => void;
}

export interface DocumentPointerSubscription {
    getPoint: () => {x: number; y: number} | null;
    clear: () => void;
}

interface DocumentPointerHub {
    win: Window | null;
    readonly controller: AbortController;
    readonly subscribers: Set<DocumentPointerSubscriber>;
    x: number;
    y: number;
    known: boolean;
}

const hubsByDocument = new WeakMap<Document, DocumentPointerHub>();

function clearHub(hub: DocumentPointerHub, reason: DocumentPointerClearReason): void {
    hub.x = Number.NaN;
    hub.y = Number.NaN;
    hub.known = false;
    for (const subscriber of hub.subscribers) subscriber.onClear?.(reason);
}

function getOrCreateHub(doc: Document, win: Window | null): DocumentPointerHub {
    const existing = hubsByDocument.get(doc);
    if (existing) {
        if (!existing.win && win) {
            existing.win = win;
            win.addEventListener('blur', () => clearHub(existing, 'blur'), {signal: existing.controller.signal});
        }
        return existing;
    }
    const controller = new AbortController();
    const hub: DocumentPointerHub = {
        win,
        controller,
        subscribers: new Set(),
        x: Number.NaN,
        y: Number.NaN,
        known: false,
    };
    const signal = controller.signal;
    doc.addEventListener('pointermove', (event: PointerEvent) => {
        if (!event.isTrusted) return;
        hub.x = event.clientX;
        hub.y = event.clientY;
        hub.known = true;
        for (const subscriber of hub.subscribers) subscriber.onMove?.(event);
    }, {capture: true, passive: true, signal});
    win?.addEventListener('blur', () => clearHub(hub, 'blur'), {signal});
    doc.addEventListener('mouseout', (event: MouseEvent) => {
        if (event.isTrusted && event.relatedTarget === null) clearHub(hub, 'mouseout');
    }, {passive: true, signal});
    doc.addEventListener('visibilitychange', () => {
        if (doc.hidden || doc.visibilityState === 'hidden') clearHub(hub, 'visibility');
    }, {signal});
    doc.addEventListener('fluentread-route-change', () => clearHub(hub, 'route'), {signal});
    hubsByDocument.set(doc, hub);
    return hub;
}

function detachHubIfEmpty(doc: Document, hub: DocumentPointerHub): void {
    if (hub.subscribers.size > 0) return;
    hub.controller.abort();
    hubsByDocument.delete(doc);
}

/** 读取共享 hub 已记录的可信指针位置；无活动订阅者或尚未观察到可信坐标时返回 null。 */
export function readDocumentPointerPoint(doc: Document): {x: number; y: number} | null {
    const hub = hubsByDocument.get(doc);
    if (!hub || !hub.known || !Number.isFinite(hub.x) || !Number.isFinite(hub.y)) return null;
    return {x: hub.x, y: hub.y};
}

/** 订阅文档级共享指针 hub；在 signal 中止时退订并在最后一个订阅者退出后卸载全部共享监听。 */
export function subscribeDocumentPointer(
    doc: Document,
    win: Window | null | undefined,
    subscriber: DocumentPointerSubscriber,
    signal: AbortSignal,
): DocumentPointerSubscription {
    if (signal.aborted) return {getPoint: () => null, clear: () => undefined};
    const hub = getOrCreateHub(doc, win ?? null);
    hub.subscribers.add(subscriber);
    signal.addEventListener('abort', () => {
        hub.subscribers.delete(subscriber);
        detachHubIfEmpty(doc, hub);
    }, {once: true});
    return {
        getPoint: () => (hub.known && Number.isFinite(hub.x) && Number.isFinite(hub.y) ? {x: hub.x, y: hub.y} : null),
        clear: () => {
            hub.x = Number.NaN;
            hub.y = Number.NaN;
            hub.known = false;
        },
    };
}
