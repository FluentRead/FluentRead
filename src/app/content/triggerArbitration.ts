/**
 * @file src/app/content/triggerArbitration.ts
 * 文件职责：为内容页的全文快捷键、指针手势、悬停翻译、划词、快捷方案与局部翻译提供统一的防误触护栏与跨通道触发仲裁器，杜绝编辑区误触、拖拽选区冲突与扩展自身浮层回流触发。
 * 主要内容：导出 isFluentReadUiNode、isFluentReadUiEvent、isEditableContext、resolveHoverTargetEvent 与 createTriggerArbitrator；集中判定可编辑上下文（含开放 ShadowRoot 焦点）、扩展自身 UI 宿主或弹窗交互以及主按键拖拽选区状态，维护跨触发通道的互斥锁与短冷却窗口，并在失焦、页面隐藏、路由变化或信号中止时完整重置状态。
 * 模块边界：本模块只负责纯状态判定、事件路径审查与触发通道仲裁，不读取配置存储、不解析具体快捷键组合，也不直接发起任何翻译请求或 DOM 写入。
 */
import {deepActiveElement, isEditablePointerTarget, isEditingInPage, isTypingKeystroke} from '@/src/shared/dom/editingTarget';

export type TriggerChannel =
    | 'full-page'
    | 'full-page-pointer'
    | 'hover'
    | 'selection'
    | 'quick'
    | 'section'
    | 'input'
    | 'command-palette';

export const DEFAULT_TRIGGER_COOLDOWN_MS = 180;
export const SELECTION_DRAG_THRESHOLD_PX = 8;

const FLUENT_READ_UI_SELECTOR = '[data-fluent-read-ui], [data-fr-ui], [data-fluentread-ui], [id^="fluent-read-"], [id^="fluentread-"]';
const FLUENT_READ_UI_ID_PATTERN = /^(?:fluent-read-|fluentread-)/u;
const POINTER_EVENT_TYPE_PATTERN = /^(?:mouse|pointer|click|dblclick|contextmenu)/u;
const FLUENT_READ_UI_ATTRS = ['data-fluent-read-ui', 'data-fr-ui', 'data-fluentread-ui'] as const;
const DRAG_SENSITIVE_CHANNELS: ReadonlySet<TriggerChannel> = new Set([
    'full-page',
    'full-page-pointer',
    'hover',
    'quick',
    'section',
]);
const PAGE_SURFACE_CHANNELS: ReadonlySet<TriggerChannel> = new Set([
    'full-page',
    'full-page-pointer',
    'hover',
    'selection',
    'quick',
    'section',
]);
const EDITABLE_BLOCKED_CHANNELS: ReadonlySet<TriggerChannel> = new Set([
    'hover',
    'quick',
    'section',
]);

export interface TriggerGuardContext {
    event?: Event | null;
    document?: Document | null;
    now?: number;
}

export interface TriggerArbitratorOptions {
    cooldownMs?: number;
    dragThresholdPx?: number;
    now?: () => number;
}

export interface TriggerArbitrator {
    isFluentReadUiEvent(event?: Event | null, pageDocument?: Document | null): boolean;
    isEditableContext(event?: Event | null, pageDocument?: Document | null): boolean;
    isSelectionDragActive(): boolean;
    getActiveLockChannel(): TriggerChannel | null;
    isSuppressedByOtherChannel(channel: TriggerChannel, now?: number): boolean;
    isBlockedFor(channel: TriggerChannel, context?: TriggerGuardContext): boolean;
    tryClaim(channel: TriggerChannel, context?: TriggerGuardContext): boolean;
    noteFired(channel: TriggerChannel, now?: number): void;
    acquireLock(channel: TriggerChannel): () => void;
    beginPointerTrack(x: number, y: number): void;
    updatePointerTrack(x: number, y: number): void;
    noteSelectionChangeWhileDragging(): void;
    endPointerTrack(): void;
    attachLifecycle(pageDocument: Document, pageWindow: Window, signal: AbortSignal): () => void;
    reset(): void;
}

type NodeLike = {
    nodeType?: number;
    id?: string;
    host?: unknown;
    shadowRoot?: {activeElement?: Element | null} | null;
    hasAttribute?: (name: string) => boolean;
    closest?: (selector: string) => Element | null;
};

function isPointerLikeEvent(event: Event): boolean {
    if ('clientX' in event || 'pointerType' in event) return true;
    const type = typeof event.type === 'string' ? event.type : '';
    return POINTER_EVENT_TYPE_PATTERN.test(type);
}

function isKeyboardLikeEvent(event: Event | null | undefined): event is KeyboardEvent {
    return Boolean(event && ('key' in event || 'code' in event));
}

/** 判断节点或其宿主是否属于 FluentRead 自身注入的 UI 容器或弹窗。 */
export function isFluentReadUiNode(node: unknown): boolean {
    const candidate = node as NodeLike | null;
    if (!candidate || typeof candidate !== 'object') return false;
    if (candidate.nodeType === 11 && candidate.host) {
        return isFluentReadUiNode(candidate.host);
    }
    if (typeof candidate.id === 'string' && FLUENT_READ_UI_ID_PATTERN.test(candidate.id)) {
        return true;
    }
    if (typeof candidate.hasAttribute === 'function'
        && FLUENT_READ_UI_ATTRS.some((attr) => candidate.hasAttribute!(attr))) {
        return true;
    }
    if (typeof candidate.closest === 'function') {
        return Boolean(candidate.closest(FLUENT_READ_UI_SELECTOR));
    }
    return false;
}

function isFocusedInsideFluentReadUi(pageDocument: Document | null | undefined): boolean {
    if (!pageDocument) return false;
    let current: Element | null | undefined = pageDocument.activeElement;
    while (current) {
        if (isFluentReadUiNode(current)) return true;
        current = current.shadowRoot?.activeElement ?? null;
    }
    return false;
}

/** 判断事件路径或当前键盘焦点是否落在 FluentRead 自身 UI 宿主/弹窗内。 */
export function isFluentReadUiEvent(
    event?: Event | null,
    pageDocument?: Document | null,
): boolean {
    if (event) {
        const path = typeof event.composedPath === 'function'
            ? event.composedPath()
            : (event.target ? [event.target] : []);
        if (path.some(isFluentReadUiNode)) return true;
        if (isPointerLikeEvent(event)) return false;
    }
    return isFocusedInsideFluentReadUi(pageDocument);
}

/** 判断事件路径或当前焦点（含开放 ShadowRoot 内部）是否位于可编辑输入区域。 */
export function isEditableContext(
    event?: Event | null,
    pageDocument?: Document | null,
): boolean {
    const doc = pageDocument ?? (typeof document !== 'undefined' ? document : null);
    if (!doc) return false;
    if (event) {
        if (isPointerLikeEvent(event)) return isEditablePointerTarget(event);
        return isEditingInPage(event, doc);
    }
    if (!deepActiveElement(doc)) return false;
    return isEditingInPage({} as Event, doc);
}

/** 根据悬停坐标沿开放 ShadowRoot 逐层解析事件路径，供触发仲裁器识别扩展自身 UI。 */
export function resolveHoverTargetEvent(pageDocument: Document, x: number, y: number): Event | undefined {
    if (typeof pageDocument.elementFromPoint !== 'function') return undefined;
    const path: EventTarget[] = [];
    let current = pageDocument.elementFromPoint(x, y);
    while (current) {
        path.unshift(current);
        const nested = current.shadowRoot && typeof current.shadowRoot.elementFromPoint === 'function'
            ? current.shadowRoot.elementFromPoint(x, y)
            : null;
        if (!nested || nested === current || path.includes(nested)) break;
        path.unshift(current.shadowRoot!);
        current = nested;
    }
    return {type: 'pointermove', target: path[0] ?? null, composedPath: () => path} as unknown as Event;
}

/** 创建单文档隔离的统一触发仲裁器，防止编辑区误触、选区拖拽干扰与跨通道重复触发。 */
export function createTriggerArbitrator(options: TriggerArbitratorOptions = {}): TriggerArbitrator {
    const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_TRIGGER_COOLDOWN_MS);
    const dragThresholdPx = Math.max(1, options.dragThresholdPx ?? SELECTION_DRAG_THRESHOLD_PX);
    const clock = options.now ?? (() => Date.now());

    let pointerOrigin: {x: number; y: number} | null = null;
    let selectionDragging = false;
    let activeLock: {channel: TriggerChannel; token: symbol} | null = null;
    let lastFired: {channel: TriggerChannel; at: number} | null = null;

    const endPointerTrack = (): void => {
        pointerOrigin = null;
        selectionDragging = false;
    };

    const reset = (): void => {
        endPointerTrack();
        activeLock = null;
        lastFired = null;
    };

    const beginPointerTrack = (x: number, y: number): void => {
        pointerOrigin = {x, y};
        selectionDragging = false;
    };

    const updatePointerTrack = (x: number, y: number): void => {
        if (!pointerOrigin || selectionDragging) return;
        if (Math.hypot(x - pointerOrigin.x, y - pointerOrigin.y) >= dragThresholdPx) {
            selectionDragging = true;
        }
    };

    const noteSelectionChangeWhileDragging = (): void => {
        if (pointerOrigin) selectionDragging = true;
    };

    const isSuppressedByOtherChannel = (channel: TriggerChannel, now = clock()): boolean => {
        if (activeLock && activeLock.channel !== channel) return true;
        if (lastFired && lastFired.channel !== channel && (now - lastFired.at) < cooldownMs) {
            return true;
        }
        return false;
    };

    const isBlockedAt = (channel: TriggerChannel, context: TriggerGuardContext, now: number): boolean => {
        const doc = context.document === undefined
            ? (typeof document !== 'undefined' ? document : null)
            : context.document;
        const event = context.event ?? null;

        if (isSuppressedByOtherChannel(channel, now)) return true;
        if (PAGE_SURFACE_CHANNELS.has(channel) && isFluentReadUiEvent(event, doc)) return true;
        if (DRAG_SENSITIVE_CHANNELS.has(channel) && selectionDragging) return true;

        if (channel === 'full-page' && isKeyboardLikeEvent(event) && doc) {
            if (isTypingKeystroke(event, doc)) return true;
        } else if (EDITABLE_BLOCKED_CHANNELS.has(channel) && isEditableContext(event, doc)) {
            return true;
        }
        return false;
    };

    const isBlockedFor = (channel: TriggerChannel, context: TriggerGuardContext = {}): boolean => (
        isBlockedAt(channel, context, context.now ?? clock())
    );

    const noteFired = (channel: TriggerChannel, now = clock()): void => {
        lastFired = {channel, at: now};
    };

    const tryClaim = (channel: TriggerChannel, context: TriggerGuardContext = {}): boolean => {
        const now = context.now ?? clock();
        if (isBlockedAt(channel, context, now)) return false;
        noteFired(channel, now);
        return true;
    };

    const acquireLock = (channel: TriggerChannel): (() => void) => {
        const token = Symbol(channel);
        activeLock = {channel, token};
        return () => {
            if (activeLock?.token === token) activeLock = null;
        };
    };

    const attachLifecycle = (
        pageDocument: Document,
        pageWindow: Window,
        signal: AbortSignal,
    ): (() => void) => {
        if (signal.aborted) {
            reset();
            return reset;
        }
        pageDocument.addEventListener('pointerdown', (event) => {
            const pointer = event as PointerEvent;
            if (!pointer.isTrusted || pointer.button !== 0 || pointer.pointerType === 'touch') return;
            beginPointerTrack(pointer.clientX ?? 0, pointer.clientY ?? 0);
        }, {signal, capture: true});
        pageDocument.addEventListener('pointermove', (event) => {
            const pointer = event as PointerEvent;
            if (!pointer.isTrusted || !pointerOrigin) return;
            updatePointerTrack(pointer.clientX ?? 0, pointer.clientY ?? 0);
        }, {signal, capture: true, passive: true});
        pageDocument.addEventListener('selectionchange', (event) => {
            if (event.isTrusted) noteSelectionChangeWhileDragging();
        }, {signal});
        pageDocument.addEventListener('pointerup', endPointerTrack, {signal, capture: true});
        pageDocument.addEventListener('pointercancel', endPointerTrack, {signal, capture: true});
        pageDocument.addEventListener('dragstart', endPointerTrack, {signal, capture: true});
        pageDocument.addEventListener('visibilitychange', () => {
            if (pageDocument.hidden) reset();
        }, {signal});
        pageDocument.addEventListener('fluentread-route-change', reset, {signal});
        pageWindow.addEventListener('blur', reset, {signal});
        pageWindow.addEventListener('pagehide', reset, {signal});
        signal.addEventListener('abort', reset, {once: true});
        return reset;
    };

    return {
        isFluentReadUiEvent,
        isEditableContext,
        isSelectionDragActive: () => selectionDragging,
        getActiveLockChannel: () => activeLock?.channel ?? null,
        isSuppressedByOtherChannel,
        isBlockedFor,
        tryClaim,
        noteFired,
        acquireLock,
        beginPointerTrack,
        updatePointerTrack,
        noteSelectionChangeWhileDragging,
        endPointerTrack,
        attachLifecycle,
        reset,
    };
}
