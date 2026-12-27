/**
 * @file src/features/hover-translation/content/hoverGestureController.ts
 * 文件职责：封装悬浮翻译内容手势控制器的完整运行态，协调键盘按压集合、失焦窗格修饰键回退、rAF 连续滑译节流、触摸/长按/双击/中键手势以及路由与配置变更清理。
 * 主要内容：导出 HoverGestureController；将原本集中于 mountHoverTranslationContentFeature 的长闭包拆解为按事件类型和清理职责划分的短小方法，确保单次切换、连续滑动与划词仲裁语义完全等价。
 * 模块边界：拥有手势状态、计时器与动画帧句柄，不直接注册 DOM/Window 监听（由 content/index.ts 绑定并做 isTrusted 校验），不直接调用翻译服务。
 */
import {isEditingInPage} from '@/src/shared/dom/editingTarget';
import {
    addPressedKey,
    computePureModifierMask,
    matchesMouseEventModifiers,
    matchesPressedHotkeyParts,
    normalizeHoverHotkeyParts,
    removeReleasedKey,
    type HoverTranslationContentDependencies,
    type HoverTranslationInvocation,
    type HoverTranslationScreenState,
} from './hoverHotkeyMatch';

const HOVER_POINTER_INTERACTIVE_SELECTOR = [
    '[data-fluent-read-ui]',
    'a[href]',
    'button',
    'input',
    'textarea',
    'select',
    'video',
    'audio',
    'summary',
    'label',
    '[role="button"]',
    '[role="link"]',
    '[role="menuitem"]',
    '[role="tab"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[role="combobox"]',
    '[role="spinbutton"]',
    '[role="slider"]',
    '[role="scrollbar"]',
    '[role="checkbox"]',
    '[role="option"]',
    '[role="switch"]',
    '[role="treeitem"]',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
].join(',');

function hasPointerModifier(event: MouseEvent): boolean {
    return Boolean(event.ctrlKey || event.altKey || event.metaKey || event.shiftKey);
}

const EDITABLE_TAG_NAMES = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

function isEditableElementNode(node: EventTarget | null | undefined): boolean {
    let current = node as (Partial<HTMLElement> & {parentElement?: HTMLElement | null}) | null | undefined;
    while (current) {
        if (current.isContentEditable) return true;
        if (typeof current.tagName === 'string' && EDITABLE_TAG_NAMES.has(current.tagName.toUpperCase())) return true;
        current = current.parentElement ?? null;
    }
    return false;
}

/** 仅在存在非空文本选区时返回 true（兼容 ShadowRoot 选区下 isCollapsed 为 true 的情况），防止悬停修饰键覆盖用户手动划选或复制。 */
function hasManualNonCollapsedSelection(doc: Document, win: Window): boolean {
    const selection = typeof win.getSelection === 'function'
        ? win.getSelection()
        : typeof doc.getSelection === 'function'
            ? doc.getSelection()
            : null;
    if (!selection || selection.rangeCount === 0) return false;
    return selection.toString().trim().length > 0;
}

/** 指针型悬浮手势仅审查当前点击路径，拦截输入框、链接、控件与扩展自身 UI，防止双击/中键/长按误触。 */
function isBlockedPointerTarget(event: MouseEvent): boolean {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    for (const node of path) {
        const element = node as Partial<HTMLElement> | null;
        if (!element || typeof element.matches !== 'function') continue;
        if (element.isContentEditable
            || element.id?.startsWith('fluent-read-')
            || element.matches(HOVER_POINTER_INTERACTIVE_SELECTOR)) {
            return true;
        }
    }
    return false;
}

export class HoverGestureController {
    readonly deps: HoverTranslationContentDependencies;
    readonly signal: AbortSignal;
    readonly isMac: boolean;
    readonly screen: HoverTranslationScreenState = {
        mouseX: 0,
        mouseY: 0,
        pointerKnown: false,
        lastPointerTarget: null,
        hotkeyPressed: false,
        otherKeyPressed: false,
        hasSlideTranslation: false,
        gestureHotkey: '',
        gestureSharedWithSelection: false,
    };

    private readonly mouseHotkeysPressed = new Set<string>();
    private readonly mouseHotkeyByCode = new Map<string, string>();
    private longPressTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly longPressStart = {x: 0, y: 0};
    private touchCount = 0;
    private touchTimer: ReturnType<typeof setTimeout> | undefined;
    private touchGestureHotkey = '';
    private hoverFrame: number | undefined;
    private hoverPointDirty = false;
    private hoverFrameGeneration = 0;
    private lastHoverX: number | undefined;
    private lastHoverY: number | undefined;
    private hasHoverWork = false;
    private pointerModifierFallback = false;
    // 固定热键激活时的位置；mouseover 可以先于 mousemove 更新当前坐标。
    private gestureStartKnown = false;
    private gestureObservedMovement = false;
    private gestureStartX = 0;
    private gestureStartY = 0;
    private mouseShortcutRaw: string | undefined;
    private mouseShortcut = {parts: [] as string[], identity: '', pureModifierMask: 0};
    private selectionShortcutRaw: string | undefined;
    private selectionShortcutParts: string[] = [];
    private routeHref: string;

    constructor(deps: HoverTranslationContentDependencies, signal: AbortSignal) {
        this.deps = deps;
        this.signal = signal;
        this.isMac = /Mac|iPod|iPhone|iPad/.test(deps.navigator.platform);
        this.routeHref = deps.window.location.href;
    }

    rememberMousePosition(event: Pick<MouseEvent, 'clientX' | 'clientY'> & {target?: EventTarget | null}): void {
        this.screen.mouseX = event.clientX;
        this.screen.mouseY = event.clientY;
        this.screen.pointerKnown = true;
        if ('target' in event) this.screen.lastPointerTarget = event.target ?? null;
    }

    handlePointerMove(event: PointerEvent): void {
        if (this.signal.aborted) return;
        if (event.pointerType && event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
        this.rememberMousePosition(event);
    }

    clearPointerTarget = (): void => {
        this.screen.lastPointerTarget = null;
    };

    private getConfiguredMouseShortcut() {
        const raw = this.deps.config.hotkey === 'custom' ? this.deps.config.customHotkey : this.deps.config.hotkey;
        if (raw !== this.mouseShortcutRaw) {
            this.mouseShortcutRaw = raw;
            const parts = normalizeHoverHotkeyParts(raw).sort();
            this.mouseShortcut = {parts, identity: parts.join('+'), pureModifierMask: computePureModifierMask(parts)};
        }
        return this.mouseShortcut;
    }

    private getConfiguredSelectionHotkeyParts(): string[] {
        const hotkey = this.deps.getConfiguredSelectionHotkey();
        const raw = hotkey === 'custom' ? this.deps.getCustomSelectionHotkey() : hotkey;
        if (raw !== this.selectionShortcutRaw) {
            const parts = normalizeHoverHotkeyParts(raw);
            this.selectionShortcutRaw = raw;
            this.selectionShortcutParts = parts;
        }
        return this.selectionShortcutParts;
    }

    private matchesPressed(hotkeyParts: string[]): boolean {
        return matchesPressedHotkeyParts(hotkeyParts, this.mouseHotkeysPressed);
    }

    private resetHoverHotkeyState(): void {
        this.screen.hotkeyPressed = false;
        this.screen.otherKeyPressed = false;
        this.screen.hasSlideTranslation = false;
        this.screen.gestureHotkey = '';
        this.screen.gestureSharedWithSelection = false;
        this.pointerModifierFallback = false;
        this.gestureStartKnown = false;
        this.gestureObservedMovement = false;
        this.mouseHotkeysPressed.clear();
        this.mouseHotkeyByCode.clear();
    }

    private resetTouchGesture = (): void => {
        clearTimeout(this.touchTimer);
        this.touchTimer = undefined;
        this.touchCount = 0;
        this.touchGestureHotkey = '';
    };

    cancelLongPress = (): void => {
        if (this.longPressTimer !== undefined) clearTimeout(this.longPressTimer);
        this.longPressTimer = undefined;
    };

    private cancelHoverFrame(): void {
        if (this.hoverFrame !== undefined) this.deps.window.cancelAnimationFrame(this.hoverFrame);
        this.hoverFrame = undefined;
        this.hoverPointDirty = false;
        this.hoverFrameGeneration += 1;
    }

    private cancelHoverWork(): void {
        this.cancelHoverFrame();
        this.deps.cancelPendingHoverTranslation();
        this.hasHoverWork = false;
    }

    private invokeTranslation(x: number, y: number, invocation?: HoverTranslationInvocation): void {
        this.hasHoverWork = true;
        if (invocation) this.deps.handleTranslation(x, y, invocation);
        else this.deps.handleTranslation(x, y);
    }

    private hasHoverGestureOrWork(): boolean {
        return this.screen.hotkeyPressed || this.screen.otherKeyPressed || this.mouseHotkeysPressed.size > 0
            || this.longPressTimer !== undefined || this.touchCount > 0 || this.hoverFrame !== undefined || this.hasHoverWork;
    }

    cancelAndResetHoverHotkeyState = (): void => {
        const active = this.hasHoverGestureOrWork();
        this.resetHoverHotkeyState();
        this.lastHoverX = this.lastHoverY = undefined;
        this.cancelLongPress();
        this.resetTouchGesture();
        if (active) this.cancelHoverWork();
    };

    invalidatePointerGesture = (): void => {
        this.cancelAndResetHoverHotkeyState();
        this.screen.pointerKnown = false;
        this.screen.lastPointerTarget = null;
    };

    invalidateRouteGesture = (): void => {
        if (this.routeHref === this.deps.window.location.href) return;
        this.routeHref = this.deps.window.location.href;
        this.invalidatePointerGesture();
    };

    private discardTypingGesture(event: KeyboardEvent): boolean {
        // 输入法正在组词时始终让行；纯 Control/Alt 悬浮热键不产生字符输入，允许焦点停留在搜索框或自定义组件时继续悬浮翻译非输入正文。
        if (event.isComposing) {
            this.cancelAndResetHoverHotkeyState();
            return true;
        }
        const parts = this.getConfiguredMouseShortcut().parts;
        const isModifierOnly = parts.length > 0 && parts.every(part => part === 'control' || part === 'alt' || (this.isMac && part === 'meta'));
        if (isModifierOnly && (event.ctrlKey || event.altKey || (this.isMac && event.metaKey)
            || event.key === 'Control' || event.key === 'Alt' || (this.isMac && event.key === 'Meta'))) return false;
        if (event.keyCode !== 229 && !isEditingInPage(event, this.deps.document)) return false;
        this.cancelAndResetHoverHotkeyState();
        return true;
    }

    private discardUnavailableHoverGesture(): boolean {
        const unavailable = this.signal.aborted || this.deps.document.hidden || !this.deps.config.on || this.deps.isSiteDisabled()
            || (this.screen.hotkeyPressed && this.screen.gestureHotkey !== this.getConfiguredMouseShortcut().identity);
        if (unavailable && this.hasHoverGestureOrWork()) {
            this.cancelAndResetHoverHotkeyState();
        }
        return unavailable;
    }

    private cancelHotkeyGesture(): void {
        if (!this.screen.hotkeyPressed) return;
        this.screen.hotkeyPressed = false;
        this.screen.otherKeyPressed = true;
        this.screen.hasSlideTranslation = false;
        this.cancelHoverWork();
    }

    cancelPointerInteraction = (): void => {
        this.cancelLongPress();
        this.cancelHotkeyGesture();
    };

    cancelHoverForActiveSelection = (): boolean => {
        if (!this.screen.hotkeyPressed || !this.matchesPressed(this.getConfiguredSelectionHotkeyParts())) return false;
        if (!this.deps.hasActiveSelectionTranslationCandidate()) return false;
        this.cancelHotkeyGesture();
        return true;
    };

    handleSelectionChange = (): void => {
        this.cancelLongPress();
        this.cancelHoverForActiveSelection();
    };

    handleMouseOver(event: MouseEvent): void {
        if (this.screen.hotkeyPressed && this.gestureStartKnown
            && (event.clientX !== this.gestureStartX || event.clientY !== this.gestureStartY)) {
            this.gestureObservedMovement = true;
        }
        this.rememberMousePosition(event);
    }

    handleScroll(): void {
        this.deps.noteBilingualHostGesture();
        this.cancelLongPress();
        if (this.hoverFrame !== undefined || this.hasHoverWork) this.cancelHoverWork();
        // 坐标仍属于当前视口，但滚动已经换掉其下方内容；下一次移动或单次热键须重新识别目标。
        this.lastHoverX = this.lastHoverY = undefined;
    }

    handleKeyDown(event: KeyboardEvent): void {
        if (this.discardTypingGesture(event) || this.discardUnavailableHoverGesture() || event.repeat) return;
        this.pointerModifierFallback = false;
        const shortcut = this.getConfiguredMouseShortcut();
        if (this.isMac && event.metaKey && !shortcut.parts.includes('meta')) {
            if (this.screen.hotkeyPressed) {
                this.screen.otherKeyPressed = true;
                this.cancelHoverWork();
            }
            return;
        }
        const matchesSelectionShortcut = this.deps.matchesSelectionTranslatorShortcut(event);
        if (this.deps.shouldReserveSelectionShortcut(event)) {
            this.cancelAndResetHoverHotkeyState();
            this.screen.otherKeyPressed = true;
            return;
        }
        // 步骤 1：记录当前可信按键集合，只有与配置完全一致时才进入悬浮候选态。
        const wasShortcutComplete = this.matchesPressed(shortcut.parts);
        addPressedKey(event, this.mouseHotkeysPressed, this.mouseHotkeyByCode, this.isMac);
        if (this.matchesPressed(shortcut.parts) && !this.screen.otherKeyPressed) {
            const allowPropagation = matchesSelectionShortcut || Boolean(this.deps.shouldAllowModifierPropagation?.(event));
            if (!this.screen.hotkeyPressed) this.screen.gestureSharedWithSelection = allowPropagation;
            // 部分松键再按回时，完整组合重新生效，但旧滑动态仍保持至所有键松开。
            if (!wasShortcutComplete) {
                this.gestureStartKnown = this.screen.pointerKnown;
                this.gestureObservedMovement = false;
                this.gestureStartX = this.screen.mouseX;
                this.gestureStartY = this.screen.mouseY;
            }
            this.screen.hotkeyPressed = true;
            this.screen.otherKeyPressed = false;
            this.screen.gestureHotkey = shortcut.identity;
            if (this.deps.config.on) {
                const inEditable = shortcut.pureModifierMask !== 0 && isEditableElementNode(event.target);
                const hasSelection = !inEditable && shortcut.pureModifierMask !== 0
                    && hasManualNonCollapsedSelection(this.deps.document, this.deps.window);
                if (!inEditable && !hasSelection) {
                    event.preventDefault();
                    if (!allowPropagation) event.stopPropagation();
                }
                if (!wasShortcutComplete && shortcut.pureModifierMask !== 0 && this.screen.pointerKnown) {
                    this.tryImmediateModifierHoverLookup(event, hasSelection);
                }
            }
        } else if (this.screen.hotkeyPressed) {
            // 步骤 2：Ctrl+C 等额外组合键会作废已排队的悬浮翻译。
            this.screen.otherKeyPressed = true;
            this.cancelHoverWork();
        }
    }

    private tryImmediateModifierHoverLookup(event: KeyboardEvent, hasSelection: boolean): void {
        if (!this.deps.onHoverModifierLookup && !this.deps.config.scanWithoutMouseMove) return;
        if (isEditableElementNode(event.target)
            || isEditableElementNode(this.deps.document.activeElement)
            || isEditableElementNode(this.screen.lastPointerTarget)) return;
        if (hasSelection || this.deps.hasActiveSelectionTranslationCandidate()) return;
        this.deps.onHoverModifierLookup?.(this.screen.mouseX, this.screen.mouseY, this.screen.lastPointerTarget);
        if (this.deps.config.scanWithoutMouseMove) {
            this.screen.hasSlideTranslation = true;
            this.invokeTranslation(this.screen.mouseX, this.screen.mouseY, {inputSource: 'mouse-shortcut'});
        }
    }

    handlePointerDown(event: PointerEvent): void {
        if (this.discardUnavailableHoverGesture()) return;
        // 内容脚本可能在鼠标静止时挂载。可信鼠标点击也提供位置；触摸/笔输入不能借用鼠标快捷键。
        if (event.pointerType === 'mouse') this.rememberMousePosition(event);
        // 任意可信指针按下（如 Ctrl+Click、Shift+Click、Alt+Click 或开始划词）立即取消当前悬浮手势，避免误触或卡死。
        this.cancelHotkeyGesture();
    }

    handleKeyUp(event: KeyboardEvent): void {
        if (this.discardTypingGesture(event) || this.discardUnavailableHoverGesture()) return;
        this.cancelHoverForActiveSelection();
        removeReleasedKey(event, this.mouseHotkeysPressed, this.mouseHotkeyByCode, this.isMac);
        // 完整快捷键开始释放时提交本帧最新位置，保留已经停留目标的延迟；帧回调不能在松手后再启动工作。
        if (this.screen.hotkeyPressed && !this.matchesPressed(this.getConfiguredMouseShortcut().parts)) {
            if (this.hoverPointDirty && !this.screen.otherKeyPressed && this.screen.pointerKnown
                && (this.screen.mouseX !== this.lastHoverX || this.screen.mouseY !== this.lastHoverY)) {
                this.invokeTranslation(this.screen.mouseX, this.screen.mouseY, {
                    delayMs: this.deps.config.mouseHoverTranslationDelay,
                    continuous: true,
                });
                this.lastHoverX = this.screen.mouseX;
                this.lastHoverY = this.screen.mouseY;
            }
            this.cancelHoverFrame();
        }
        if (this.screen.hotkeyPressed && this.screen.pointerKnown && this.mouseHotkeysPressed.size === 0
            && !this.screen.otherKeyPressed && !this.screen.hasSlideTranslation) {
            const inEditable = isEditableElementNode(event.target);
            if (this.deps.config.on && !inEditable) {
                event.preventDefault();
                // 共享归属绑定手势开始；释放修饰键后仍须让 Document 清理划词/全文按键状态。
                if (!this.screen.gestureSharedWithSelection) event.stopPropagation();
                this.invokeTranslation(this.screen.mouseX, this.screen.mouseY, {inputSource: 'mouse-shortcut'});
            }
        }
        if (this.mouseHotkeysPressed.size === 0) {
            this.resetHoverHotkeyState();
            this.lastHoverX = this.lastHoverY = undefined;
        }
    }

    private dispatchContinuousHover(): void {
        if (this.cancelHoverForActiveSelection()) return;
        this.hoverPointDirty = false;
        this.lastHoverX = this.screen.mouseX;
        this.lastHoverY = this.screen.mouseY;
        const generation = this.hoverFrameGeneration;
        this.invokeTranslation(this.screen.mouseX, this.screen.mouseY, {
            delayMs: this.deps.config.mouseHoverTranslationDelay,
            continuous: true,
        });
        if (generation !== this.hoverFrameGeneration || this.signal.aborted) return;
        // 首点立即响应；同一绘制帧内其余移动只保留最后位置，减少候选识别和配置快照的重复开销。
        this.hoverFrame = this.deps.window.requestAnimationFrame(() => {
            if (generation !== this.hoverFrameGeneration) return;
            this.hoverFrame = undefined;
            if (this.discardUnavailableHoverGesture() || !this.hoverPointDirty || !this.screen.pointerKnown
                || !this.screen.hotkeyPressed || this.screen.otherKeyPressed
                || !this.matchesPressed(this.getConfiguredMouseShortcut().parts)) return;
            this.dispatchContinuousHover();
        });
    }

    handleMouseMove(event: MouseEvent): void {
        if (this.signal.aborted) return;
        this.deps.noteBilingualHostGesture();
        this.rememberMousePosition(event);
        if (this.longPressTimer !== undefined
            && (Math.abs(event.clientX - this.longPressStart.x) > 10 || Math.abs(event.clientY - this.longPressStart.y) > 10)) {
            this.cancelLongPress();
        }
        // 按住鼠标按键拖拽（如拖选文本、拖滚动条/滑块）时禁止触发连续滑译与失焦修饰键回退。
        if (event.buttons) {
            this.cancelHotkeyGesture();
            return;
        }
        const hasModifierKey = Boolean(event.ctrlKey || event.altKey || event.shiftKey || event.metaKey);
        const canCheckPointerFallback = hasModifierKey && !this.screen.hotkeyPressed
            && !this.screen.otherKeyPressed && this.mouseHotkeysPressed.size === 0;
        // 完全空闲时仅记录位置与宿主交互；已有手势、待工作或带修饰键的回退候选才检查快捷键与可用性。
        if (!this.hasHoverGestureOrWork() && !canCheckPointerFallback) return;
        const shortcut = this.getConfiguredMouseShortcut();
        const shouldStartPointerFallback = canCheckPointerFallback && matchesMouseEventModifiers(event, shortcut.pureModifierMask, this.isMac);
        if (!this.hasHoverGestureOrWork() && !shouldStartPointerFallback) return;
        if (this.discardUnavailableHoverGesture()) return;
        if (this.pointerModifierFallback) {
            if (!matchesMouseEventModifiers(event, shortcut.pureModifierMask, this.isMac)) {
                if (hasModifierKey) this.cancelHoverWork();
                else this.cancelHoverFrame();
                this.resetHoverHotkeyState();
                this.lastHoverX = this.lastHoverY = undefined;
                return;
            }
        } else if (shouldStartPointerFallback) {
            // isEditingInPage 仅读取事件 composedPath 与 document.activeElement；此处复用同一编辑区判定。
            if (isEditingInPage(event as unknown as KeyboardEvent, this.deps.document)) return;
            for (const part of shortcut.parts) this.mouseHotkeysPressed.add(part);
            if (this.matchesPressed(this.getConfiguredSelectionHotkeyParts()) && this.deps.hasActiveSelectionTranslationCandidate()) {
                this.mouseHotkeysPressed.clear();
                return;
            }
            this.screen.hotkeyPressed = true;
            this.screen.otherKeyPressed = false;
            this.screen.hasSlideTranslation = true;
            this.screen.gestureHotkey = shortcut.identity;
            this.pointerModifierFallback = true;
        }
        // 额外按键已取消的手势保持作废，释放组合键的一部分也不能再启动新任务。
        // hasSlideTranslation 仍保留至完整释放，避免把连续移动的结尾误当成单次切换。
        if (this.screen.hotkeyPressed && !this.screen.otherKeyPressed && this.matchesPressed(shortcut.parts)) {
            // 相同坐标不构成滑动；未知初始位置的首个可信移动仍保留原有行为。
            if (!this.screen.hasSlideTranslation && !this.gestureObservedMovement && this.gestureStartKnown
                && event.clientX === this.gestureStartX && event.clientY === this.gestureStartY) return;
            this.screen.hasSlideTranslation = true;
            // 连续移动与延迟是两个独立维度。0ms 只是立即响应，不能退化成
            // “再次命中已译句子就恢复原文”的单次切换手势。
            this.hoverPointDirty = this.screen.mouseX !== this.lastHoverX || this.screen.mouseY !== this.lastHoverY;
            if (!this.hoverPointDirty) return;
            if (this.hoverFrame === undefined) this.dispatchContinuousHover();
        }
    }

    handleTouchStart(event: TouchEvent): void {
        const hotkey = this.deps.config.hotkey || '';
        const unavailable = this.discardUnavailableHoverGesture();
        if (!unavailable) {
            let coordinate;
            switch (hotkey) {
                case this.deps.constants.TwoFinger: coordinate = this.deps.getCenterPoint(event.touches, 2); break;
                case this.deps.constants.ThreeFinger: coordinate = this.deps.getCenterPoint(event.touches, 3); break;
                case this.deps.constants.FourFinger: coordinate = this.deps.getCenterPoint(event.touches, 4); break;
                default: break;
            }
            if (coordinate) this.invokeTranslation(coordinate.x, coordinate.y);
        }
        if (unavailable || ![this.deps.constants.DoubleClickScreen, this.deps.constants.TripleClickScreen].includes(hotkey)
            || event.touches.length !== 1) {
            this.resetTouchGesture();
            return;
        }
        if (this.touchGestureHotkey !== hotkey) this.resetTouchGesture();
        this.touchGestureHotkey = hotkey;
        const requiredTouches = this.deps.config.hotkey === this.deps.constants.DoubleClickScreen ? 2 : 3;
        this.touchCount += 1;
        if (this.touchCount === 1) {
            this.touchTimer = setTimeout(this.resetTouchGesture, 500);
        } else if (this.touchCount === requiredTouches) {
            this.resetTouchGesture();
            this.invokeTranslation(event.touches[0].clientX, event.touches[0].clientY);
        }
    }

    handleDblClick(event: MouseEvent): void {
        if (this.discardUnavailableHoverGesture()) return;
        if (this.deps.config.hotkey !== this.deps.constants.DoubleClick) return;
        if (event.button !== 0 || hasPointerModifier(event) || isBlockedPointerTarget(event)) return;
        this.invokeTranslation(event.clientX, event.clientY);
    }

    handleMouseDown(event: MouseEvent): void {
        if (this.discardUnavailableHoverGesture()) return;
        if (hasPointerModifier(event)) {
            this.cancelLongPress();
            return;
        }
        if (this.deps.config.hotkey === this.deps.constants.LongPress && event.button === 0) {
            this.cancelLongPress();
            if (isBlockedPointerTarget(event)) return;
            this.longPressStart.x = event.clientX;
            this.longPressStart.y = event.clientY;
            this.longPressTimer = setTimeout(() => {
                this.longPressTimer = undefined;
                if (!this.discardUnavailableHoverGesture() && this.deps.config.hotkey === this.deps.constants.LongPress) {
                    this.invokeTranslation(event.clientX, event.clientY);
                }
            }, 500);
        } else if (this.deps.config.hotkey === this.deps.constants.MiddleClick && event.button === 1) {
            if (isBlockedPointerTarget(event)) return;
            this.invokeTranslation(event.clientX, event.clientY);
        }
    }
}
