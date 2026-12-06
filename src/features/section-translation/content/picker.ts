/**
 * @file src/features/section-translation/content/picker.ts
 * 文件职责：实现局部翻译区域选择器的会话入口与全局可信事件拦截装配，负责在进入选择模式时接管指针、键盘、视口和工具条按钮事件，并在退出后恢复页面交互。
 * 主要内容：导出 startSectionPicker、stopSectionPicker、isSectionPickerActive 及共享类型；把所有带 isTrusted 守卫的事件监听绑定到 SectionPickerController 实例，并接入单手势指针会话仲裁。
 * 模块边界：本模块只负责单实例会话生命周期入口和可信事件分发，不直接实现高亮渲染、划选算法或观察器细节（归属 pickerController.ts 与 pickerDrag.ts），也不直接发起翻译。
 */

import {claimPointerSelectionSession} from '@/src/shared/dom/pointerSelectionSession';
import {resolveSectionElement} from '../core';
import {
    containsContent,
    containsPoint,
    elementAtPoint,
    SECTION_PICKER_HOST_ATTRIBUTE,
    sectionGeometry as geometry,
    type SectionPickerPoint,
} from './pickerOverlay';
import {SectionPickerController} from './pickerController';
import {
    INTERCEPTED_MOUSE_EVENTS,
    POINTER_TOLERANCE,
    SUPPRESSED_HOVER_EVENTS,
    type PickerSession,
    type SectionPickerOptions,
    type SectionRememberChoice,
} from './pickerTypes';

export {SECTION_PICKER_HOST_ATTRIBUTE, type SectionPickerOptions, type SectionPickerPoint, type SectionRememberChoice};

let activeSession: PickerSession | null = null;

export function isSectionPickerActive(): boolean {
    return activeSession !== null;
}

/** 退出选择模式且不做任何翻译；未处于选择模式时无副作用。 */
export function stopSectionPicker(): void {
    activeSession?.dispose(false);
}

/** 进入选择模式；已在选择中时保持原状态并返回 true。 */
export function startSectionPicker(options: SectionPickerOptions): boolean {
    if (activeSession) return true;
    if (!document.documentElement) return false;
    activeSession = createPickerSession(options);
    return true;
}

function consume(event: Event, preventDefault = true): void {
    if (preventDefault) event.preventDefault();
    event.stopImmediatePropagation();
}

function bindPointerListeners(picker: SectionPickerController): void {
    const {signal} = picker;
    const listen = <K extends keyof WindowEventMap>(
        type: K,
        listener: (event: WindowEventMap[K]) => void,
        passive = false,
    ): void => window.addEventListener(type, listener, {capture: true, passive, signal});

    listen('pointermove', (event) => {
        if (!event.isTrusted) return;
        picker.pointer = {x: event.clientX, y: event.clientY};
        if (picker.drag && event.pointerId === picker.drag.id) {
            if ((event.buttons & 1) === 0) { picker.finishDrag(picker.drag); return; }
            if (!picker.drag.moved && Math.hypot(picker.pointer.x - picker.drag.start.x, picker.pointer.y - picker.drag.start.y) > POINTER_TOLERANCE) {
                picker.drag.moved = true;
                picker.cancelSettling();
                picker.expansion = [];
                picker.sweepExpansion = [];
                picker.setSwept(picker.drag.anchor ? [picker.drag.anchor] : []);
            }
            picker.collectDrag(picker.pointer);
            event.stopImmediatePropagation();
            return;
        }
        if (picker.locked) return;
        picker.targetDirty = true;
        picker.scheduleRender();
    }, true);
    listen('pointerdown', (event) => {
        if (!event.isTrusted) return;
        picker.suppressDragClick = false;
        if (picker.isExtensionUiEvent(event)) return;
        consume(event, false);
        if (picker.locked || event.button !== 0 || event.isPrimary === false || event.pointerType === 'touch') return;
        picker.pointer = {x: event.clientX, y: event.clientY};
        picker.drag = {
            id: event.pointerId,
            start: picker.pointer,
            last: picker.pointer,
            points: [],
            anchor: resolveSectionElement(elementAtPoint(picker.pointer), geometry),
            moved: false,
        };
    });
    listen('pointerup', (event) => {
        if (!event.isTrusted) return;
        if (picker.drag && event.pointerId === picker.drag.id && event.button === 0) {
            picker.collectDrag({x: event.clientX, y: event.clientY});
            picker.finishDrag(picker.drag);
        }
        if (!picker.isExtensionUiEvent(event)) consume(event, false);
    });
    listen('pointercancel', (event) => {
        if (!event.isTrusted || !picker.drag || event.pointerId !== picker.drag.id) return;
        picker.drag = null;
        picker.commitBase(null);
        picker.targetDirty = true;
        picker.scheduleRender();
    });
    listen('blur', (event) => {
        // 捕获监听也会收到网页控件及旧选择器的 blur，只有窗口失焦才中止当前划选。
        if (!event.isTrusted || event.target !== window || !picker.drag) return;
        picker.drag = null;
        picker.commitBase(null);
        picker.updateControls();
    });
}

function bindMouseAndKeyboardListeners(picker: SectionPickerController): void {
    const {signal, options} = picker;
    const {host, shadow, bar, rememberCheckbox, rememberScope, rememberMode} = picker.overlay;
    const listen = <K extends keyof WindowEventMap>(
        type: K,
        listener: (event: WindowEventMap[K]) => void,
        passive = false,
    ): void => window.addEventListener(type, listener, {capture: true, passive, signal});

    for (const type of INTERCEPTED_MOUSE_EVENTS) {
        listen(type, (event) => {
            if (!event.isTrusted) return;
            if (event.type === 'click' && picker.suppressDragClick) { picker.suppressDragClick = false; consume(event); return; }
            if (picker.isExtensionUiEvent(event)) return;
            consume(event);
            if (event.type !== 'click' || event.button !== 0) return;
            if (picker.drag && !picker.drag.moved) picker.drag = null;
            // 点击当前高亮边缘时锁定用户看到的范围；触屏或远处点击按落点即时解析。
            picker.pointer = {x: event.clientX, y: event.clientY};
            if (picker.locked) return;
            const clicked = resolveSectionElement(elementAtPoint(picker.pointer), geometry);
            if (!picker.target?.isConnected || (clicked !== picker.target && clicked && containsContent(picker.target, clicked))
                || !containsPoint(geometry.rect(picker.target), picker.pointer, POINTER_TOLERANCE)) picker.refreshTarget(true);
            picker.lockSelection();
        });
    }
    for (const type of SUPPRESSED_HOVER_EVENTS) {
        listen(type, (event) => {
            if (!event.isTrusted) return;
            if (!picker.isExtensionUiEvent(event)) event.stopImmediatePropagation();
        });
    }
    listen('contextmenu', (event) => {
        if (!event.isTrusted) return;
        if (picker.isExtensionUiEvent(event)) return;
        consume(event);
        picker.dispose(false);
    });
    listen('keydown', (event) => {
        if (!event.isTrusted) return;
        if (event.key === 'Escape' || options.isExitHotkey?.(event) === true) {
            consume(event);
            picker.dispose(false);
            return;
        }
        // 封闭 ShadowRoot 的按键在 window 上只暴露 host，通用输入保护会把它误判为不透明编辑器。
        // 自己的工具条和按钮都支持范围键；按钮保留原生 Enter 激活，网页及其他扩展界面仍让行。
        const isPickerEvent = typeof event.composedPath === 'function' && event.composedPath().includes(host);
        if (isPickerEvent) {
            // 原生下拉框与复选框保留方向键、Enter 和空格的浏览器语义。
            if (shadow.activeElement === rememberCheckbox || shadow.activeElement === rememberScope || shadow.activeElement === rememberMode) return;
            if (event.key === 'Enter' && shadow.activeElement !== bar) return;
        } else if (picker.isExtensionUiEvent(event) || options.isEditing?.(event) === true) return;
        if (event.key === 'ArrowUp') { consume(event); picker.expand(); }
        else if (event.key === 'ArrowDown') { consume(event); picker.shrink(); }
        else if (event.key === 'Enter' && picker.target) {
            picker.cancelSettling();
            consume(event);
            picker.pick(picker.target);
        }
    });
}

function bindViewportAndToolbarListeners(picker: SectionPickerController): void {
    const {signal} = picker;
    const {larger, smaller, reselect, confirm, close, rememberCheckbox, rememberScope, rememberMode, rememberStatus} = picker.overlay;
    const onViewportChange = (event: Event): void => {
        if (!event.isTrusted) return;
        picker.handleViewportChange(event);
    };
    window.addEventListener('scroll', onViewportChange, {capture: true, passive: true, signal});
    window.addEventListener('resize', onViewportChange, {capture: true, passive: true, signal});
    document.addEventListener('visibilitychange', (event) => {
        if (!event.isTrusted) return;
        if (document.visibilityState === 'hidden') picker.dispose(false);
    }, {signal});
    const onButton = (element: HTMLButtonElement, action: () => void): void => {
        element.addEventListener('click', (event) => {
            if (!event.isTrusted || element.disabled) return;
            consume(event);
            action();
        }, {signal});
    };
    onButton(larger, () => { picker.lockSelection(); picker.expand(); });
    onButton(smaller, () => { picker.lockSelection(); picker.shrink(); });
    onButton(reselect, () => picker.resetSelection());
    // onButton 只接收启用控件的可信点击，updateControls 已要求连接的目标与有效摘要。
    onButton(confirm, () => picker.pick(picker.target!));
    for (const control of [rememberCheckbox, rememberScope, rememberMode]) {
        control.addEventListener('change', (event) => {
            if (!event.isTrusted || picker.remembering) return;
            rememberStatus.textContent = '';
            picker.updateControls();
        }, {signal});
    }
    close.addEventListener('click', (event) => {
        if (!event.isTrusted) return;
        consume(event);
        picker.dispose(false);
    }, {signal});
}

function createPickerSession(options: SectionPickerOptions): PickerSession {
    const picker = new SectionPickerController(options, () => { activeSession = null; });
    // Step 2: 在 window 捕获阶段接管指针、键盘和视口事件；所有监听随 signal 一次移除。
    bindPointerListeners(picker);
    bindMouseAndKeyboardListeners(picker);
    bindViewportAndToolbarListeners(picker);
    picker.scheduleRender();
    // 完成挂载后才接管指针；仅取消尚未确认的另一选择模式，翻译任务保持独立。
    picker.setReleasePointerSelection(claimPointerSelectionSession(() => picker.dispose(false)));
    return {dispose: picker.dispose};
}
