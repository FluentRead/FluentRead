/**
 * @file userscript/quickPanel.ts
 * 文件职责：管理油猴独立版锚定快捷控制面板的懒加载挂载、桌面锚定与移动端底部抽屉布局、键盘分层 Escape 与焦点恢复。
 * 主要内容：首次打开时在 closed ShadowRoot（仅 page 核心 CSS）内挂载 QuickPanel.vue；桌面端（>=480px）通过 positionAnchoredPopup 紧贴悬浮球展开并随视口更新，移动端（<480px）切换为带遮罩的底部抽屉；维护打开态订阅，供悬浮球同步 popupOpen 激活态。
 * 模块边界：不实现配置字段读写或业务翻译，只管理 QuickPanel Shadow UI 生命周期、定位与窗口事件隔离。
 */
import {reactive} from 'vue';
import type {ShadowRootContentScriptUi} from 'wxt/utils/content-script-ui/shadow-root';
import {positionAnchoredPopup} from '@/src/features/floating-ball/content/anchoredPopup';
import {getSafeVisualViewportRect, observeVisualViewport} from '@/src/platform/dom/visualViewport';
import {createVueShadowUi, type VueShadowMount} from '@/src/platform/shadow-ui';
import {ensureAppShadowUiDefaults} from '@/src/app/content/shadowUiDefaults';
import QuickPanel from './QuickPanel.vue';
import {createFloatingBallOverlayGuard} from './overlayGuard';

export interface UserscriptQuickPanelOpenOptions {
    anchorRect?: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'> | null;
    anchorElement?: HTMLElement | null;
    onOpenOptions?: (options?: {section?: string; service?: string; newTab?: boolean}) => void;
    onStartSectionTranslation?: () => void;
    onTogglePageTranslation?: () => Promise<{success?: boolean; error?: string} | void> | {success?: boolean; error?: string} | void;
}

interface QuickPanelExposed {
    handleEscape?: () => boolean;
    focusInitial?: () => void;
}

const DESKTOP_BREAKPOINT = 480;
const DESKTOP_PANEL_WIDTH = 378;
const DESKTOP_MAX_HEIGHT = 560;
const QUICK_PANEL_HOST_ID = 'fluent-read-userscript-quick-panel-container';
const QUICK_PANEL_UI_NAME = 'fluent-read-userscript-quick-panel-ui';
const FLOATING_BALL_HOST_ID = 'fluent-read-floating-ball-container';

let quickPanelUi: ShadowRootContentScriptUi<VueShadowMount> | null = null;
let quickPanelMountPromise: Promise<void> | null = null;
let quickPanelGeneration = 0;
let activeAnchorElement: HTMLElement | null = null;
let activeAnchorRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'> | null = null;
let stopObservingViewport: (() => void) | undefined;
let resizeObserver: ResizeObserver | null = null;
let anchorReflowRaf: number | null = null;
let anchorReflowTimers: ReturnType<typeof setTimeout>[] = [];
let backdropElement: HTMLElement | null = null;
let outsidePointerListener: ((event: Event) => void) | null = null;
let windowEscapeListener: ((event: KeyboardEvent) => void) | null = null;
let shadowEscapeCleanup: (() => void) | null = null;
const sheetOverlayGuard = createFloatingBallOverlayGuard();

const openListeners = new Set<(open: boolean) => void>();
const layoutState = reactive<{layoutMode: 'anchored' | 'sheet'}>({layoutMode: 'anchored'});

function notifyOpenChange(open: boolean): void {
    for (const listener of [...openListeners]) {
        try {
            listener(open);
        } catch (error) {
            console.error('[FluentRead userscript] 快捷面板状态通知失败', error);
        }
    }
}

export function subscribeUserscriptQuickPanelOpen(listener: (open: boolean) => void): () => void {
    openListeners.add(listener);
    return () => {
        openListeners.delete(listener);
    };
}

export function isUserscriptQuickPanelOpen(): boolean {
    return Boolean(quickPanelUi || quickPanelMountPromise);
}

function resolveAnchorRect(): Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'> | null {
    if (activeAnchorElement && activeAnchorElement.isConnected && typeof activeAnchorElement.getBoundingClientRect === 'function') {
        const rect = activeAnchorElement.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0) return rect;
    }
    return activeAnchorRect;
}

function syncBackdrop(shadow: ShadowRoot, show: boolean): void {
    if (!show) {
        backdropElement?.remove();
        backdropElement = null;
        return;
    }
    if (!backdropElement) {
        const backdrop = document.createElement('div');
        backdrop.setAttribute('data-fluent-read-qp-backdrop', 'true');
        backdrop.style.cssText = [
            'position:fixed',
            'inset:0',
            'background:rgba(15, 23, 42, 0.36)',
            'pointer-events:auto',
            'z-index:0',
        ].join(';');
        backdrop.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            event.stopPropagation();
            closeUserscriptQuickPanel(true);
        });
        shadow.insertBefore(backdrop, shadow.firstChild);
        backdropElement = backdrop;
    }
}

function updatePlacement(): void {
    const ui = quickPanelUi;
    if (!ui) return;
    const viewport = getSafeVisualViewportRect();
    const isSheet = viewport.width < DESKTOP_BREAKPOINT;
    layoutState.layoutMode = isSheet ? 'sheet' : 'anchored';

    const container = ui.uiContainer;
    syncBackdrop(ui.shadow, isSheet);
    if (isSheet) sheetOverlayGuard.hide();
    else sheetOverlayGuard.restore();

    if (isSheet) {
        const maxHeight = Math.max(240, Math.floor(viewport.height * 0.84));
        container.style.cssText = [
            'position:fixed',
            'left:0',
            'right:0',
            'bottom:0',
            'top:auto',
            'width:100%',
            `max-height:min(${maxHeight}px, 84dvh)`,
            'display:flex',
            'flex-direction:column',
            'pointer-events:auto',
            'z-index:1',
            'overscroll-behavior:contain',
        ].join(';');
        return;
    }

    const width = Math.min(DESKTOP_PANEL_WIDTH, Math.max(260, viewport.width - 16));
    const maxHeight = Math.min(DESKTOP_MAX_HEIGHT, Math.max(260, viewport.height - 16));
    const measuredHeight = container.scrollHeight > 0 ? Math.min(container.scrollHeight, maxHeight) : Math.min(440, maxHeight);
    const anchor = resolveAnchorRect();
    let left: number;
    let top: number;
    let placedHeight = maxHeight;
    if (anchor) {
        const bounds = positionAnchoredPopup(anchor, {width, height: measuredHeight}, viewport);
        left = bounds.left;
        top = bounds.top;
        placedHeight = Math.min(maxHeight, Math.max(240, viewport.height - 16));
    } else {
        left = Math.max(viewport.left + 8, viewport.left + viewport.width - width - 16);
        top = viewport.top + 16;
    }

    container.style.cssText = [
        'position:fixed',
        `left:${Math.round(left)}px`,
        `top:${Math.round(top)}px`,
        `width:${Math.round(width)}px`,
        `max-height:${Math.round(placedHeight)}px`,
        'display:flex',
        'flex-direction:column',
        'pointer-events:auto',
        'z-index:1',
    ].join(';');
}

function handleEscapeKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const exposed = quickPanelUi?.mounted?.instance as QuickPanelExposed | null | undefined;
    if (exposed?.handleEscape?.()) {
        event.preventDefault();
        event.stopPropagation();
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    closeUserscriptQuickPanel(true);
}

function detachListeners(): void {
    shadowEscapeCleanup?.();
    shadowEscapeCleanup = null;
    if (windowEscapeListener && typeof window !== 'undefined') {
        window.removeEventListener('keydown', windowEscapeListener, true);
    }
    windowEscapeListener = null;
    if (outsidePointerListener && typeof window !== 'undefined') {
        window.removeEventListener('pointerdown', outsidePointerListener, true);
    }
    outsidePointerListener = null;
    stopObservingViewport?.();
    stopObservingViewport = undefined;
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (anchorReflowRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(anchorReflowRaf);
    }
    anchorReflowRaf = null;
    for (const timer of anchorReflowTimers) clearTimeout(timer);
    anchorReflowTimers = [];
}

function scheduleAnchorReflow(): void {
    if (typeof requestAnimationFrame === 'function') {
        if (anchorReflowRaf !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(anchorReflowRaf);
        }
        anchorReflowRaf = requestAnimationFrame(() => {
            anchorReflowRaf = null;
            updatePlacement();
        });
    }
    for (const timer of anchorReflowTimers) clearTimeout(timer);
    anchorReflowTimers = [160, 320].map((delay) => setTimeout(() => updatePlacement(), delay));
}

function attachListeners(ui: ShadowRootContentScriptUi<VueShadowMount>): void {
    detachListeners();
    const shadowTarget = ui.shadow && typeof ui.shadow.addEventListener === 'function' ? ui.shadow : ui.uiContainer;
    if (shadowTarget && typeof shadowTarget.addEventListener === 'function') {
        const shadowListener = (event: Event) => handleEscapeKey(event as KeyboardEvent);
        shadowTarget.addEventListener('keydown', shadowListener, true);
        shadowEscapeCleanup = () => shadowTarget.removeEventListener('keydown', shadowListener, true);
    }
    if (typeof window !== 'undefined') {
        windowEscapeListener = handleEscapeKey;
        window.addEventListener('keydown', windowEscapeListener, true);
        outsidePointerListener = (event: Event) => {
            const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
            if (path.includes(ui.shadowHost)) return;
            const ballHost = typeof document !== 'undefined' ? document.getElementById(FLOATING_BALL_HOST_ID) : null;
            if (ballHost && path.includes(ballHost)) return;
            closeUserscriptQuickPanel(false);
        };
        window.addEventListener('pointerdown', outsidePointerListener, true);
    }
    stopObservingViewport = observeVisualViewport(updatePlacement);
    if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => updatePlacement());
        resizeObserver.observe(ui.uiContainer);
        if (activeAnchorElement?.isConnected) resizeObserver.observe(activeAnchorElement);
    }
    scheduleAnchorReflow();
}

export async function openUserscriptQuickPanel(
    ctx: unknown,
    options: UserscriptQuickPanelOpenOptions = {},
): Promise<void> {
    if (options.anchorElement !== undefined) activeAnchorElement = options.anchorElement;
    if (options.anchorRect !== undefined) activeAnchorRect = options.anchorRect;
    if (quickPanelUi) {
        updatePlacement();
        return;
    }
    if (quickPanelMountPromise) return quickPanelMountPromise;

    const generation = quickPanelGeneration;
    notifyOpenChange(true);
    const mountPromise = (async () => {
        ensureAppShadowUiDefaults();
        const ui = await createVueShadowUi(ctx as never, {
            name: QUICK_PANEL_UI_NAME,
            hostId: QUICK_PANEL_HOST_ID,
            component: QuickPanel,
            props: {
                layoutState,
                onClose: (restoreFocus = true) => closeUserscriptQuickPanel(restoreFocus),
                onOpenOptions: options.onOpenOptions,
                onStartSectionTranslation: options.onStartSectionTranslation,
                onTogglePageTranslation: options.onTogglePageTranslation,
            },
            cssScope: 'page',
            scopeRoot: true,
            zIndex: 2_147_483_646,
            mode: 'closed',
        });
        if (generation !== quickPanelGeneration) {
            ui.remove();
            return;
        }
        quickPanelUi = ui;
        updatePlacement();
        attachListeners(ui);
        const exposed = ui.mounted?.instance as QuickPanelExposed | null | undefined;
        exposed?.focusInitial?.();
    })();
    quickPanelMountPromise = mountPromise;
    try {
        await mountPromise;
    } catch (error) {
        if (generation === quickPanelGeneration) {
            detachListeners();
            notifyOpenChange(false);
        }
        throw error;
    } finally {
        if (quickPanelMountPromise === mountPromise) quickPanelMountPromise = null;
    }
}

export async function toggleUserscriptQuickPanel(
    ctx: unknown,
    options: UserscriptQuickPanelOpenOptions = {},
): Promise<void> {
    if (isUserscriptQuickPanelOpen()) {
        closeUserscriptQuickPanel(true);
        return;
    }
    await openUserscriptQuickPanel(ctx, options);
}

export function closeUserscriptQuickPanel(restoreFocus = false): void {
    const wasOpen = isUserscriptQuickPanelOpen();
    quickPanelGeneration += 1;
    quickPanelMountPromise = null;
    const ui = quickPanelUi;
    quickPanelUi = null;
    const anchorToRestore = restoreFocus ? activeAnchorElement : null;
    activeAnchorElement = null;
    activeAnchorRect = null;
    backdropElement?.remove();
    backdropElement = null;
    try {
        detachListeners();
        sheetOverlayGuard.restore();
        ui?.remove();
    } finally {
        if (wasOpen) notifyOpenChange(false);
        if (anchorToRestore && anchorToRestore.isConnected && typeof anchorToRestore.focus === 'function') {
            anchorToRestore.focus({preventScroll: true});
        }
    }
}
