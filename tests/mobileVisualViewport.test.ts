import {afterEach, describe, expect, it, vi} from 'vitest';
import {clampToVisualViewport, getRootCssZoom, getSafeVisualViewportRect, getVisualViewportRect, observeVisualViewport} from '@/src/platform/dom/visualViewport';

afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals();});

describe('mobile visual viewport platform port', () => {
    it('uses visible keyboard and pinch-pan bounds in layout CSS pixels without multiplying scale', () => {
        const view = {innerWidth: 980, innerHeight: 800,
            visualViewport: {width: 390, height: 320, offsetLeft: 90, offsetTop: 140, scale: 2.5}} as Window;
        expect(getVisualViewportRect(view)).toEqual({left: 90, top: 140, width: 390, height: 320, right: 480, bottom: 460});
        expect(clampToVisualViewport({left: 10, top: 700}, {width: 366, height: 140}, getVisualViewportRect(view)))
            .toEqual({left: 102, top: 308});
    });

    it('falls back on desktop and rejects invalid or temporarily zero visual viewport readings', () => {
        expect(getVisualViewportRect({innerWidth: 1200, innerHeight: 800} as Window))
            .toEqual({left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800});
        const view = {innerWidth: 390, innerHeight: 780,
            visualViewport: {width: NaN, height: 0, offsetLeft: Infinity, offsetTop: -10}} as Window;
        expect(getVisualViewportRect(view)).toEqual({left: 0, top: 0, width: 390, height: 780, right: 390, bottom: 780});
        expect(getVisualViewportRect({innerWidth: 0, innerHeight: 0} as Window).width).toBe(1);
        expect(clampToVisualViewport({left: 90, top: 90}, {width: 1000, height: 1000}, getVisualViewportRect(view), NaN))
            .toEqual({left: 12, top: 12});
    });

    it('measures safe-area CSS only when explicitly called and immediately removes the owned probe', () => {
        const probe = {style: {cssText: ''}, setAttribute: vi.fn(), remove: vi.fn()};
        const appendChild = vi.fn();
        const getComputedStyle = vi.fn(() => ({paddingLeft: '44px', paddingRight: '44px', paddingTop: '0px', paddingBottom: '21px'}));
        const view = {innerWidth: 780, innerHeight: 390, document: {body: {appendChild}, createElement: () => probe}, getComputedStyle} as unknown as Window;
        vi.stubGlobal('window', view);
        expect(getVisualViewportRect()).toEqual({left: 0, top: 0, right: 780, bottom: 390, width: 780, height: 390});
        expect(getSafeVisualViewportRect()).toEqual({left: 44, top: 0, right: 736, bottom: 369, width: 692, height: 369});
        expect(appendChild).toHaveBeenCalledWith(probe);
        expect(probe.style.cssText).toContain('safe-area-inset-left');
        expect(probe.setAttribute).toHaveBeenCalledWith('aria-hidden', 'true');
        expect(probe.remove).toHaveBeenCalledOnce();
        expect(getComputedStyle).toHaveBeenCalledOnce();
        getComputedStyle.mockReturnValue({paddingLeft: '-8px', paddingRight: 'Infinity', paddingTop: 'initial', paddingBottom: '0px'});
        expect(getSafeVisualViewportRect(view)).toEqual(getVisualViewportRect(view));
        getComputedStyle.mockReturnValue({paddingLeft: '900px', paddingRight: '900px', paddingTop: '500px', paddingBottom: '500px'});
        expect(getSafeVisualViewportRect(view)).toMatchObject({left: 900, top: 500, width: 1, height: 1});
        getComputedStyle.mockImplementation(() => {throw new Error('body replaced');});
        expect(getSafeVisualViewportRect(view)).toEqual(getVisualViewportRect(view));
        expect(probe.remove).toHaveBeenCalledTimes(4);
    });

    it('keeps the DOM-free fallback and supports subscription without optional viewport or document ports', () => {
        vi.useFakeTimers();
        const addEventListener = vi.fn(), removeEventListener = vi.fn(), cancelAnimationFrame = vi.fn();
        const callbacks: FrameRequestCallback[] = [];
        const requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {callbacks.push(callback); return 17;});
        const view = {innerWidth: 1000, innerHeight: 800, addEventListener, removeEventListener, requestAnimationFrame, cancelAnimationFrame} as unknown as Window;
        vi.stubGlobal('window', view);
        expect(getSafeVisualViewportRect(view)).toEqual(getVisualViewportRect(view));
        expect(getSafeVisualViewportRect({...view, document: {body: {}}} as Window)).toEqual(getVisualViewportRect(view));
        const callback = vi.fn();
        const cleanup = observeVisualViewport(callback);
        const schedule = addEventListener.mock.calls[0][1] as () => void;
        schedule(); schedule();
        expect(requestAnimationFrame).toHaveBeenCalledOnce();
        cleanup();
        expect(cancelAnimationFrame).toHaveBeenCalledWith(17);
        callbacks[0](0); schedule();
        expect(callback).not.toHaveBeenCalled();
        expect(requestAnimationFrame).toHaveBeenCalledOnce();
        cleanup();
        expect(clampToVisualViewport({left: 0, top: 0}, {width: 200, height: 100}, getVisualViewportRect(view), -5)).toEqual({left: 0, top: 0});
    });

    it('coalesces keyboard, rotation, pan and bfcache events and disposes all owned listeners and queued work', () => {
        vi.useFakeTimers();
        const view = Object.assign(new EventTarget(), {document: Object.assign(new EventTarget(), {visibilityState: 'visible'}),
            visualViewport: new EventTarget(), requestAnimationFrame: (callback: () => void) => setTimeout(callback, 16),
            cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)}) as unknown as Window;
        const callback = vi.fn();
        const cleanup = observeVisualViewport(callback, view);
        for (const event of ['resize', 'orientationchange', 'pageshow']) view.dispatchEvent(new Event(event));
        for (const event of ['resize', 'scroll']) view.visualViewport!.dispatchEvent(new Event(event));
        vi.advanceTimersByTime(16);
        expect(callback).toHaveBeenCalledOnce();
        Object.assign(view.document, {visibilityState: 'hidden'});
        view.document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(16);
        expect(callback).toHaveBeenCalledOnce();
        Object.assign(view.document, {visibilityState: 'visible'});
        view.document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(16);
        expect(callback).toHaveBeenCalledTimes(2);
        view.visualViewport!.dispatchEvent(new Event('resize'));
        cleanup(); cleanup();
        vi.runAllTimers();
        for (const event of ['resize', 'orientationchange', 'pageshow']) view.dispatchEvent(new Event(event));
        view.document.dispatchEvent(new Event('visibilitychange'));
        view.visualViewport!.dispatchEvent(new Event('scroll'));
        view.visualViewport!.dispatchEvent(new Event('resize'));
        expect(vi.getTimerCount()).toBe(0);
        expect(callback).toHaveBeenCalledTimes(2);
    });

    it('reads effective root CSS zoom preferring parent currentCSSZoom and falling back to computed numeric/percent zoom', () => {
        const computedZoom = {value: '0.9' as unknown};
        const documentElement: {currentCSSZoom?: number} = {};
        const getComputedStyle = vi.fn(() => ({zoom: computedZoom.value}));
        const view = {document: {documentElement}, getComputedStyle} as unknown as Window;
        vi.stubGlobal('window', view);

        // Prefers host.parentElement.currentCSSZoom when available
        const zoomedParent = {currentCSSZoom: 0.9} as unknown as Element;
        const hostWithParent = {parentElement: zoomedParent} as unknown as Element;
        expect(getRootCssZoom(hostWithParent, view)).toBe(0.9);
        expect(getComputedStyle).not.toHaveBeenCalled();

        // Invalid or non-positive currentCSSZoom falls back to 1
        expect(getRootCssZoom({parentElement: {currentCSSZoom: 0}} as unknown as Element, view)).toBe(1);
        expect(getRootCssZoom({parentElement: {currentCSSZoom: -0.5}} as unknown as Element, view)).toBe(1);
        expect(getRootCssZoom({parentElement: {currentCSSZoom: Number.NaN}} as unknown as Element, view)).toBe(1);
        expect(getRootCssZoom({parentElement: {currentCSSZoom: Infinity}} as unknown as Element, view)).toBe(1);

        // Falls back to documentElement.currentCSSZoom when host is omitted or detached
        documentElement.currentCSSZoom = 1.25;
        expect(getRootCssZoom()).toBe(1.25);
        expect(getRootCssZoom({parentElement: null} as unknown as Element, view)).toBe(1.25);
        delete documentElement.currentCSSZoom;

        // Falls back to getComputedStyle(documentElement).zoom for numeric and percentage values
        expect(getRootCssZoom(null, view)).toBe(0.9);
        computedZoom.value = ' 1.25 ';
        expect(getRootCssZoom(null, view)).toBe(1.25);
        computedZoom.value = '90%';
        expect(getRootCssZoom(null, view)).toBe(0.9);
        computedZoom.value = '125%';
        expect(getRootCssZoom(null, view)).toBe(1.25);
        computedZoom.value = '100%';
        expect(getRootCssZoom(null, view)).toBe(1);

        // Guards NaN, normal, empty, non-positive, and non-string computed zoom values
        for (const invalid of ['normal', '', '0', '0%', '-50%', 'NaN', undefined, null]) {
            computedZoom.value = invalid;
            expect(getRootCssZoom(null, view)).toBe(1);
        }

        // Falls back to parent element when documentElement is absent, and returns 1 if neither exists or API missing/throws
        const parentOnly = {} as Element;
        computedZoom.value = '80%';
        expect(getRootCssZoom({parentElement: parentOnly} as unknown as Element, {document: {}, getComputedStyle} as unknown as Window)).toBe(0.8);
        expect(getRootCssZoom(null, {document: {}, getComputedStyle} as unknown as Window)).toBe(1);
        expect(getRootCssZoom(null, {document: {documentElement}} as unknown as Window)).toBe(1);
        getComputedStyle.mockImplementationOnce(() => { throw new Error('detached frame'); });
        expect(getRootCssZoom(null, view)).toBe(1);
    });
});
