import {describe, expect, it, vi} from 'vitest';
import {
    mountHoverTranslationContentFeature,
    type HoverTranslationContentDependencies,
} from '@/src/features/hover-translation/content';
import {HoverGestureController} from '@/src/features/hover-translation/content/hoverGestureController';

type Listener = (event: any) => unknown;

class FakeTarget {
    listeners = new Map<string, Listener[]>();
    hidden = false;
    activeElement: any = null;
    location = {href: 'https://example.test/article'};
    selection: {isCollapsed: boolean; rangeCount: number; toString: () => string} | null = null;

    addEventListener(type: string, listener: Listener, options?: AddEventListenerOptions): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
        options?.signal?.addEventListener('abort', () => {
            this.listeners.set(type, (this.listeners.get(type) ?? []).filter(fn => fn !== listener));
        }, {once: true});
    }

    emit(type: string, event: Record<string, unknown> = {}): void {
        for (const listener of [...(this.listeners.get(type) ?? [])]) {
            listener(event);
        }
    }

    getSelection() {
        return this.selection;
    }

    requestAnimationFrame() { return 1; }
    cancelAnimationFrame() {}
}

function trusted(extra: Record<string, unknown> = {}) {
    return {
        isTrusted: true,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...extra,
    };
}

function setup(overrides: Partial<HoverTranslationContentDependencies> = {}) {
    const documentTarget = new FakeTarget();
    const windowTarget = new FakeTarget();
    const controller = new AbortController();
    const deps: HoverTranslationContentDependencies = {
        config: {on: true, hotkey: 'Control', customHotkey: '', mouseHoverTranslationDelay: 0},
        constants: {
            TwoFinger: 'TwoFinger',
            ThreeFinger: 'ThreeFinger',
            FourFinger: 'FourFinger',
            DoubleClick: 'DoubleClick',
            LongPress: 'LongPress',
            MiddleClick: 'MiddleClick',
            DoubleClickScreen: 'DoubleClickScreen',
            TripleClickScreen: 'TripleClickScreen',
        },
        document: documentTarget as unknown as Document,
        window: windowTarget as unknown as Window,
        navigator: {platform: 'MacIntel'} as Navigator,
        isSiteDisabled: () => false,
        getCenterPoint: () => null,
        handleTranslation: vi.fn(),
        cancelPendingHoverTranslation: vi.fn(),
        noteBilingualHostGesture: vi.fn(),
        hasActiveSelectionTranslationCandidate: () => false,
        getConfiguredSelectionHotkey: () => 'none',
        getCustomSelectionHotkey: () => '',
        matchesSelectionTranslatorShortcut: () => false,
        shouldReserveSelectionShortcut: () => false,
        ...overrides,
    };
    mountHoverTranslationContentFeature(deps, controller.signal);
    return {deps, documentTarget, windowTarget, controller};
}

describe('hover-translation scan-without-mousemove & non-intrusive selection guard', () => {
    it('缓存 pointermove（mouse/pen）坐标与目标，按下纯修饰键无需 mousemove 立即触发查词且 keyup 不重复触发', () => {
        const onHoverModifierLookup = vi.fn();
        const target = {tagName: 'P', isContentEditable: false};
        const {deps, documentTarget, windowTarget, controller} = setup({
            config: {on: true, hotkey: 'Control', scanWithoutMouseMove: true},
            onHoverModifierLookup,
        });

        // 非可信或触摸 pointermove 忽略
        documentTarget.emit('pointermove', trusted({isTrusted: false, pointerType: 'mouse', clientX: 1, clientY: 2, target}));
        documentTarget.emit('pointermove', trusted({pointerType: 'touch', clientX: 3, clientY: 4, target}));
        windowTarget.emit('keydown', trusted({key: 'Control', code: 'ControlLeft', ctrlKey: true}));
        expect(onHoverModifierLookup).not.toHaveBeenCalled();
        windowTarget.emit('keyup', trusted({key: 'Control', code: 'ControlLeft'}));

        // 合法 mouse pointermove 缓存坐标和目标，随后仅按 Control 立即触发
        documentTarget.emit('pointermove', trusted({pointerType: 'mouse', clientX: 120, clientY: 240, target}));
        windowTarget.emit('keydown', trusted({key: 'Control', code: 'ControlLeft', ctrlKey: true}));
        expect(onHoverModifierLookup).toHaveBeenCalledWith(120, 240, target);
        expect(deps.handleTranslation).toHaveBeenCalledTimes(1);
        expect(deps.handleTranslation).toHaveBeenCalledWith(120, 240, {inputSource: 'mouse-shortcut'});

        // 松开 Control 不重复触发第二次
        windowTarget.emit('keyup', trusted({key: 'Control', code: 'ControlLeft'}));
        expect(deps.handleTranslation).toHaveBeenCalledTimes(1);

        // pen 指针同样支持
        documentTarget.emit('pointermove', trusted({pointerType: 'pen', clientX: 50, clientY: 60, target}));
        windowTarget.emit('keydown', trusted({key: 'Control', code: 'ControlLeft', ctrlKey: true}));
        expect(onHoverModifierLookup).toHaveBeenLastCalledWith(50, 60, target);
        controller.abort();
    });

    it('在可编辑元素（INPUT/TEXTAREA/contentEditable）或存在手动非折叠选区时不抢占触发', () => {
        const onHoverModifierLookup = vi.fn();
        const paragraph = {tagName: 'P', isContentEditable: false};
        const editableChild = {tagName: 'SPAN', isContentEditable: false, parentElement: {tagName: 'DIV', isContentEditable: true}};
        const inputEl = {tagName: 'INPUT', isContentEditable: false};
        const {documentTarget, windowTarget, controller} = setup({
            config: {on: true, hotkey: 'Alt', scanWithoutMouseMove: true},
            onHoverModifierLookup,
        });

        // 1. 缓存目标在 contentEditable 内
        documentTarget.emit('pointermove', trusted({pointerType: 'mouse', clientX: 20, clientY: 30, target: editableChild}));
        windowTarget.emit('keydown', trusted({key: 'Alt', code: 'AltLeft', altKey: true}));
        windowTarget.emit('keyup', trusted({key: 'Alt', code: 'AltLeft'}));
        expect(onHoverModifierLookup).not.toHaveBeenCalled();

        // 2. activeElement 为 INPUT
        documentTarget.emit('pointermove', trusted({pointerType: 'mouse', clientX: 20, clientY: 30, target: paragraph}));
        documentTarget.activeElement = inputEl;
        windowTarget.emit('keydown', trusted({key: 'Alt', code: 'AltLeft', altKey: true}));
        windowTarget.emit('keyup', trusted({key: 'Alt', code: 'AltLeft'}));
        expect(onHoverModifierLookup).not.toHaveBeenCalled();
        documentTarget.activeElement = null;

        // 3. 存在非折叠文本选区（window.getSelection）
        windowTarget.selection = {isCollapsed: false, rangeCount: 1, toString: () => 'selected text'};
        windowTarget.emit('keydown', trusted({key: 'Alt', code: 'AltLeft', altKey: true}));
        windowTarget.emit('keyup', trusted({key: 'Alt', code: 'AltLeft'}));
        expect(onHoverModifierLookup).not.toHaveBeenCalled();

        // 4. 仅存在空白选区或折叠选区时正常放行（测试 document.getSelection 回退）
        (windowTarget as any).getSelection = undefined;
        documentTarget.selection = {isCollapsed: false, rangeCount: 1, toString: () => '   '};
        windowTarget.emit('keydown', trusted({key: 'Alt', code: 'AltLeft', altKey: true}));
        expect(onHoverModifierLookup).toHaveBeenCalledWith(20, 30, paragraph);
        windowTarget.emit('keyup', trusted({key: 'Alt', code: 'AltLeft'}));

        // 5. window/document 均不支持 getSelection 时安全回退为 null 并放行，且 pointermove 无 target 时缓存 null
        (documentTarget as any).getSelection = undefined;
        documentTarget.emit('pointermove', trusted({pointerType: 'mouse', clientX: 25, clientY: 35, target: undefined}));
        windowTarget.emit('keydown', trusted({key: 'Alt', code: 'AltLeft', altKey: true}));
        expect(onHoverModifierLookup).toHaveBeenLastCalledWith(25, 35, null);
        controller.abort();
    });

    it('handlePointerMove 在 signal 已中止时直接忽略', () => {
        const aborted = new AbortController();
        aborted.abort();
        const {deps} = setup();
        const gesture = new HoverGestureController(deps, aborted.signal);
        gesture.handlePointerMove({pointerType: 'mouse', clientX: 11, clientY: 22} as PointerEvent);
        expect(gesture.screen.pointerKnown).toBe(false);
    });

    it('blur、visibilitychange(hidden) 与 dispose 清理指针目标和监听', () => {
        const onHoverModifierLookup = vi.fn();
        const target = {tagName: 'P', isContentEditable: false};
        const {documentTarget, windowTarget, controller} = setup({
            config: {on: true, hotkey: 'Control'},
            onHoverModifierLookup,
        });

        documentTarget.emit('pointermove', trusted({pointerType: 'mouse', clientX: 80, clientY: 90, target}));
        windowTarget.emit('blur', trusted());
        windowTarget.emit('keydown', trusted({key: 'Control', code: 'ControlLeft', ctrlKey: true}));
        expect(onHoverModifierLookup).toHaveBeenCalledWith(80, 90, null);
        windowTarget.emit('keyup', trusted({key: 'Control', code: 'ControlLeft'}));

        documentTarget.emit('pointermove', trusted({pointerType: 'mouse', clientX: 81, clientY: 91, target}));
        documentTarget.hidden = true;
        documentTarget.emit('visibilitychange');
        documentTarget.hidden = false;
        windowTarget.emit('keydown', trusted({key: 'Control', code: 'ControlLeft', ctrlKey: true}));
        expect(onHoverModifierLookup).toHaveBeenLastCalledWith(81, 91, null);
        windowTarget.emit('keyup', trusted({key: 'Control', code: 'ControlLeft'}));

        controller.abort();
        onHoverModifierLookup.mockClear();
        documentTarget.emit('pointermove', trusted({pointerType: 'mouse', clientX: 99, clientY: 99, target}));
        windowTarget.emit('keydown', trusted({key: 'Control', code: 'ControlLeft', ctrlKey: true}));
        expect(onHoverModifierLookup).not.toHaveBeenCalled();
    });

    it('覆盖无 target 的 rememberMousePosition、纯修饰键非编辑区允许冒泡以及按键/释放组合键映射', async () => {
        const {addPressedKey, removeReleasedKey} = await import('@/src/features/hover-translation/content/hoverHotkeyMatch');
        const {deps} = setup({
            config: {on: true, hotkey: 'Control'},
            shouldAllowModifierPropagation: () => true,
        });
        const controller = new AbortController();
        const gesture = new HoverGestureController(deps, controller.signal);
        gesture.rememberMousePosition({clientX: 10, clientY: 20});
        expect(gesture.screen.pointerKnown).toBe(true);
        const stopProp = vi.fn();
        const preventDef = vi.fn();
        gesture.handleKeyDown({
            isTrusted: true,
            key: 'Control',
            code: 'ControlLeft',
            ctrlKey: true,
            altKey: false,
            metaKey: false,
            shiftKey: false,
            repeat: false,
            target: {tagName: 'P', isContentEditable: false},
            preventDefault: preventDef,
            stopPropagation: stopProp,
        } as unknown as KeyboardEvent);
        expect(preventDef).toHaveBeenCalledOnce();
        expect(stopProp).not.toHaveBeenCalled();
        controller.abort();

        // hoverHotkeyMatch: Windows/Linux 下 metaKey 映射到 control，以及 macOS 下 meta 独立跟踪
        const pressed = new Set<string>();
        const keyByCode = new Map<string, string>();
        addPressedKey({key: 'Meta', code: 'MetaLeft', altKey: false, ctrlKey: false, metaKey: true, shiftKey: false} as KeyboardEvent, pressed, keyByCode, false);
        expect(pressed.has('control')).toBe(true);
        expect(pressed.has('meta')).toBe(false);
        removeReleasedKey({key: 'Meta', code: 'MetaLeft', altKey: false, ctrlKey: false, metaKey: true, shiftKey: false} as KeyboardEvent, pressed, keyByCode, false);
        expect(pressed.has('control')).toBe(true);
        removeReleasedKey({key: 'Meta', code: 'MetaLeft', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false} as KeyboardEvent, pressed, keyByCode, false);
        expect(pressed.has('control')).toBe(false);

        addPressedKey({key: 'Meta', code: 'MetaLeft', altKey: false, ctrlKey: false, metaKey: true, shiftKey: false} as KeyboardEvent, pressed, keyByCode, true);
        expect(pressed.has('meta')).toBe(true);
        removeReleasedKey({key: 'Meta', code: 'MetaLeft', altKey: false, ctrlKey: false, metaKey: true, shiftKey: false} as KeyboardEvent, pressed, keyByCode, true);
        expect(pressed.has('meta')).toBe(true);
        removeReleasedKey({key: 'Meta', code: 'MetaLeft', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false} as KeyboardEvent, pressed, keyByCode, true);
        expect(pressed.has('meta')).toBe(false);
    });

    it('handlePointerMove 仅记录 mouse/pen/空类型，纯修饰键在可编辑目标上不拦截默认行为', () => {
        const {deps} = setup({config: {on: true, hotkey: 'Control'}});
        const controller = new AbortController();
        const gesture = new HoverGestureController(deps, controller.signal);

        gesture.handlePointerMove({pointerType: 'touch', clientX: 5, clientY: 6} as PointerEvent);
        expect(gesture.screen.pointerKnown).toBe(false);
        gesture.handlePointerMove({pointerType: 'pen', clientX: 15, clientY: 26} as PointerEvent);
        expect(gesture.screen.pointerKnown).toBe(true);
        expect(gesture.screen.mouseX).toBe(15);
        expect(gesture.screen.mouseY).toBe(26);

        const preventDefault = vi.fn();
        const stopPropagation = vi.fn();
        gesture.handleKeyDown({
            isTrusted: true,
            key: 'Control',
            code: 'ControlLeft',
            ctrlKey: true,
            altKey: false,
            metaKey: false,
            shiftKey: false,
            repeat: false,
            target: {tagName: 'INPUT', isContentEditable: false},
            preventDefault,
            stopPropagation,
        } as unknown as KeyboardEvent);
        expect(preventDefault).not.toHaveBeenCalled();
        expect(stopPropagation).not.toHaveBeenCalled();
        controller.abort();
    });

    it('存在普通或 ShadowRoot 选区（isCollapsed 为 true 但 toString 非空）时，纯 Control 不拦截 Ctrl+C 默认行为', () => {
        const onHoverModifierLookup = vi.fn();
        const paragraph = {tagName: 'P', isContentEditable: false};
        const {documentTarget, windowTarget, controller} = setup({
            config: {on: true, hotkey: 'Control', scanWithoutMouseMove: true},
            onHoverModifierLookup,
        });
        documentTarget.emit('pointermove', trusted({pointerType: 'mouse', clientX: 40, clientY: 50, target: paragraph}));

        // 1. 普通非折叠选区
        windowTarget.selection = {isCollapsed: false, rangeCount: 1, toString: () => 'Hello'};
        const normalCtrl = trusted({key: 'Control', code: 'ControlLeft', ctrlKey: true});
        windowTarget.emit('keydown', normalCtrl);
        expect(normalCtrl.preventDefault).not.toHaveBeenCalled();
        expect(normalCtrl.stopPropagation).not.toHaveBeenCalled();
        expect(onHoverModifierLookup).not.toHaveBeenCalled();
        windowTarget.emit('keydown', trusted({key: 'c', code: 'KeyC', ctrlKey: true}));
        windowTarget.emit('keyup', trusted({key: 'c', code: 'KeyC', ctrlKey: true}));
        windowTarget.emit('keyup', trusted({key: 'Control', code: 'ControlLeft'}));

        // 2. ShadowRoot 选区：Chromium 下 isCollapsed 为 true 但 rangeCount === 1 且 toString 非空
        windowTarget.selection = {isCollapsed: true, rangeCount: 1, toString: () => '译文'};
        const shadowCtrl = trusted({key: 'Control', code: 'ControlLeft', ctrlKey: true});
        windowTarget.emit('keydown', shadowCtrl);
        expect(shadowCtrl.preventDefault).not.toHaveBeenCalled();
        expect(shadowCtrl.stopPropagation).not.toHaveBeenCalled();
        expect(onHoverModifierLookup).not.toHaveBeenCalled();
        windowTarget.emit('keydown', trusted({key: 'c', code: 'KeyC', ctrlKey: true}));
        windowTarget.emit('keyup', trusted({key: 'c', code: 'KeyC', ctrlKey: true}));
        windowTarget.emit('keyup', trusted({key: 'Control', code: 'ControlLeft'}));

        // 3. 空白选区仍维持原有拦截行为
        windowTarget.selection = {isCollapsed: false, rangeCount: 1, toString: () => '   '};
        const emptyCtrl = trusted({key: 'Control', code: 'ControlLeft', ctrlKey: true});
        windowTarget.emit('keydown', emptyCtrl);
        expect(emptyCtrl.preventDefault).toHaveBeenCalledOnce();
        expect(emptyCtrl.stopPropagation).toHaveBeenCalledOnce();
        expect(onHoverModifierLookup).toHaveBeenCalledWith(40, 50, paragraph);
        controller.abort();
    });
});
