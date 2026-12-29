/**
 * @file tests/fullPagePointerGesture.test.ts
 * 文件职责：验证全文翻译指针手势的长按定时器清理（abort/blur/visibilitychange/fluentread-route-change）、回调护栏与 passive mousemove 监听契约。
 * 主要内容：模拟长按期间触发失焦、隐藏标签页、SPA 路由变化与信号中止，断言不会误触 toggleFullPage，并验证 mousemove 注册为 passive。
 * 模块边界：仅测试 src/app/content/fullPagePointerGesture.ts。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {installFullPagePointerGesture} from '@/src/app/content/fullPagePointerGesture';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function createMouseEvent(EventCtor: typeof Event, type: string, init: Record<string, unknown> = {}) {
    const event = new EventCtor(type, {bubbles: true, cancelable: true});
    Object.defineProperty(event, 'isTrusted', {value: true});
    Object.assign(event, {
        button: 0,
        clientX: 10,
        clientY: 10,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: false,
        ...init,
    });
    return event;
}

describe('fullPagePointerGesture lifecycle cleanup and passive listeners', () => {
    it('cancels pending long-press timer on abort, blur, visibilitychange(hidden), and route change, and registers passive mousemove', () => {
        vi.useFakeTimers();
        const {window: rawWindow, document, Event: DomEvent} = parseHTML('<html><body><p>Hello</p></body></html>');
        // linkedom 的 window Proxy 未向 `in` 暴露 addEventListener，使用原生 EventTarget 承载以便 spyOn 并真实验证 AbortSignal 卸载。
        const window = Object.assign(new EventTarget(), {
            getSelection: () => rawWindow.getSelection?.(),
        }) as unknown as Window & typeof globalThis;
        vi.stubGlobal('window', window);
        vi.stubGlobal('document', document);

        const addDocSpy = vi.spyOn(document, 'addEventListener');
        const addWinSpy = vi.spyOn(window, 'addEventListener');
        const toggleFullPage = vi.fn();
        const controller = new AbortController();
        installFullPagePointerGesture({
            signal: controller.signal,
            getActiveGesture: () => 'LongPress',
            toggleFullPage,
        });

        const mouseMoveCall = addDocSpy.mock.calls.find(([type]) => type === 'mousemove');
        expect(mouseMoveCall?.[2]).toMatchObject({capture: true, passive: true});
        const winWheelCall = addWinSpy.mock.calls.find(([type]) => type === 'wheel');
        expect(winWheelCall?.[2]).toMatchObject({capture: true, passive: true, signal: controller.signal});
        expect(addDocSpy.mock.calls.some(([type]) => type === 'wheel')).toBe(false);

        // 1. blur cancels long press
        document.dispatchEvent(createMouseEvent(DomEvent, 'mousedown'));
        window.dispatchEvent(new Event('blur'));
        vi.advanceTimersByTime(600);
        expect(toggleFullPage).not.toHaveBeenCalled();

        // 2. visibilitychange when hidden cancels long press; visible leaves it armed
        document.dispatchEvent(createMouseEvent(DomEvent, 'mousedown'));
        Object.defineProperty(document, 'hidden', {configurable: true, value: false});
        document.dispatchEvent(new DomEvent('visibilitychange'));
        vi.advanceTimersByTime(600);
        expect(toggleFullPage).toHaveBeenCalledTimes(1);

        document.dispatchEvent(createMouseEvent(DomEvent, 'mousedown'));
        Object.defineProperty(document, 'hidden', {configurable: true, value: true});
        document.dispatchEvent(new DomEvent('visibilitychange'));
        vi.advanceTimersByTime(600);
        expect(toggleFullPage).toHaveBeenCalledTimes(1);

        // 3. route change cancels long press
        document.dispatchEvent(createMouseEvent(DomEvent, 'mousedown'));
        document.dispatchEvent(new DomEvent('fluentread-route-change'));
        vi.advanceTimersByTime(600);
        expect(toggleFullPage).toHaveBeenCalledTimes(1);

        // 4. abort cancels long press
        document.dispatchEvent(createMouseEvent(DomEvent, 'mousedown'));
        controller.abort();
        vi.advanceTimersByTime(600);
        expect(toggleFullPage).toHaveBeenCalledTimes(1);

        // 5. wheel on window (passive), contextmenu and pointercancel on document cancel long press
        const ctrl2 = new AbortController();
        addDocSpy.mockClear();
        addWinSpy.mockClear();
        installFullPagePointerGesture({
            signal: ctrl2.signal,
            getActiveGesture: () => 'LongPress',
            toggleFullPage,
        });
        const wheelCall = addWinSpy.mock.calls.find(([type]) => type === 'wheel');
        expect(wheelCall?.[2]).toMatchObject({capture: true, passive: true, signal: ctrl2.signal});
        expect(addDocSpy.mock.calls.some(([type]) => type === 'wheel')).toBe(false);
        expect(addDocSpy.mock.calls.some(([type]) => type === 'contextmenu')).toBe(true);
        expect(addDocSpy.mock.calls.some(([type]) => type === 'pointercancel')).toBe(true);

        document.dispatchEvent(createMouseEvent(DomEvent, 'mousedown'));
        window.dispatchEvent(new Event('wheel', {bubbles: true, cancelable: true}));
        vi.advanceTimersByTime(600);
        expect(toggleFullPage).toHaveBeenCalledTimes(1);

        for (const cancelType of ['contextmenu', 'pointercancel'] as const) {
            document.dispatchEvent(createMouseEvent(DomEvent, 'mousedown'));
            document.dispatchEvent(new DomEvent(cancelType, {bubbles: true, cancelable: true}));
            vi.advanceTimersByTime(600);
            expect(toggleFullPage).toHaveBeenCalledTimes(1);
        }
        ctrl2.abort();
        // Verify aborted controller tears down listeners and no longer triggers toggleFullPage
        expect(ctrl2.signal.aborted).toBe(true);
        document.dispatchEvent(createMouseEvent(DomEvent, 'mousedown'));
        vi.advanceTimersByTime(600);
        expect(toggleFullPage).toHaveBeenCalledTimes(1);
    });
});
