import {describe, expect, it} from 'vitest';
import {
    createMouseSelectionGestureTracker,
    createPendingModifierShortcutTracker,
    isKeyboardSelectionKeydown,
    isPureModifierSelectionShortcut,
    isSameSelectionIdentity,
    MIN_MOUSE_SELECTION_DRAG_PX,
    MOUSE_DOWN_CORRELATION_WINDOW_MS,
    MULTI_CLICK_MAX_DISTANCE_PX,
    MULTI_CLICK_MAX_INTERVAL_MS,
    shouldAutoTriggerMouseSelection,
} from '@/src/features/selection-translation/core';

describe('selectionGesture domain state machine', () => {
    it('accepts genuine mouse drags at or above the 10px threshold and rejects zero/sloppy jitter clicks', () => {
        const tracker = createMouseSelectionGestureTracker();

        // 0px click
        tracker.begin({pointerId: 1, clientX: 100, clientY: 100}, 1000);
        tracker.noteMouseDown({detail: 1, clientX: 100, clientY: 100}, 1002);
        expect(tracker.finish({pointerId: 1, clientX: 100, clientY: 100}, {selectionShortcut: ''}, 1020)).toBe(false);

        // 9px hand jitter (< MIN_MOUSE_SELECTION_DRAG_PX)
        tracker.begin({pointerId: 1, clientX: 200, clientY: 100}, 2000);
        tracker.noteMouseDown({detail: 1, clientX: 200, clientY: 100}, 2001);
        tracker.track({pointerId: 1, clientX: 200 + MIN_MOUSE_SELECTION_DRAG_PX - 1, clientY: 100});
        expect(tracker.finish({pointerId: 1, clientX: 200 + MIN_MOUSE_SELECTION_DRAG_PX - 1, clientY: 100}, {selectionShortcut: ''}, 2040)).toBe(false);

        // Exact threshold drag (10px)
        tracker.begin({pointerId: 1, clientX: 300, clientY: 100}, 3000);
        tracker.noteMouseDown({detail: 1, clientX: 300, clientY: 100}, 3002);
        tracker.track({pointerId: 1, clientX: 300 + MIN_MOUSE_SELECTION_DRAG_PX, clientY: 100});
        expect(tracker.finish({pointerId: 1, clientX: 300 + MIN_MOUSE_SELECTION_DRAG_PX, clientY: 100}, {selectionShortcut: ''}, 3050)).toBe(true);

        // Drag out then back near origin still counts via maxTravel
        tracker.begin({pointerId: 1, clientX: 400, clientY: 100}, 4000);
        tracker.track({pointerId: 1, clientX: 440, clientY: 100});
        tracker.track({pointerId: 1, clientX: 401, clientY: 100});
        expect(tracker.finish({pointerId: 1, clientX: 401, clientY: 100}, {selectionShortcut: ''}, 4060)).toBe(true);
    });

    it('rejects double-click and triple-click monotonically regardless of event order, detail resets, or 2nd-click slip', () => {
        const tracker = createMouseSelectionGestureTracker();

        // Standard order: pointerdown -> mousedown(detail=2) within 250ms correlation window
        tracker.begin({pointerId: 1, clientX: 120, clientY: 120}, 1000);
        tracker.noteMouseDown({detail: 2, clientX: 120, clientY: 120}, 1000 + MOUSE_DOWN_CORRELATION_WINDOW_MS);
        tracker.track({pointerId: 1, clientX: 136, clientY: 120});
        expect(tracker.finish({pointerId: 1, clientX: 136, clientY: 120}, {selectionShortcut: ''}, 1300)).toBe(false);

        // Triple-click immediately after a jittery 2nd click (>= 10px slip) STILL stays detected via preserved lastNonDragClick
        tracker.begin({pointerId: 1, clientX: 122, clientY: 120}, 1450);
        tracker.noteMouseDown({detail: 1, clientX: 122, clientY: 120}, 1455); // detail=1 must NOT reset multiClick back to false
        expect(tracker.finish({pointerId: 1, clientX: 160, clientY: 120}, {selectionShortcut: ''}, 1500)).toBe(false);

        // Reversed order: mousedown(detail=3) -> pointerdown within correlation window
        tracker.reset();
        tracker.noteMouseDown({detail: 3, clientX: 150, clientY: 150}, 2000);
        tracker.begin({pointerId: 1, clientX: 151, clientY: 150}, 2000 + MOUSE_DOWN_CORRELATION_WINDOW_MS);
        expect(tracker.finish({pointerId: 1, clientX: 180, clientY: 150}, {selectionShortcut: ''}, 2300)).toBe(false);

        // Monotonic multiClick: rapid repeat click at same spot stays multiClick even if mousedown reports detail=1
        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 200, clientY: 200}, 3000);
        expect(tracker.finish({pointerId: 1, clientX: 200, clientY: 200}, {selectionShortcut: ''}, 3010)).toBe(false);
        tracker.noteMouseDown({detail: 1, clientX: 200, clientY: 200}, 3100);
        tracker.begin({pointerId: 1, clientX: 200, clientY: 200}, 3105);
        expect(tracker.finish({pointerId: 1, clientX: 260, clientY: 200}, {selectionShortcut: ''}, 3180)).toBe(false);

        // A fast drag started away from the prior non-drag click (> MULTI_CLICK_MAX_DISTANCE_PX) IS accepted
        tracker.begin({pointerId: 1, clientX: 250, clientY: 250}, 4000);
        expect(tracker.finish({pointerId: 1, clientX: 250, clientY: 250}, {selectionShortcut: ''}, 4010)).toBe(false);
        tracker.begin({pointerId: 1, clientX: 250 + MULTI_CLICK_MAX_DISTANCE_PX + 10, clientY: 250}, 4100);
        tracker.noteMouseDown({detail: 1, clientX: 250 + MULTI_CLICK_MAX_DISTANCE_PX + 10, clientY: 250}, 4105);
        expect(tracker.finish({pointerId: 1, clientX: 330, clientY: 250}, {selectionShortcut: ''}, 4160)).toBe(true);

        // Stale or far pending mousedown is ignored; mousedown without coordinates still correlates if recent
        tracker.reset();
        tracker.noteMouseDown({detail: 2, clientX: 10, clientY: 10}, 5000);
        tracker.begin({pointerId: 1, clientX: 10, clientY: 10}, 5000 + MOUSE_DOWN_CORRELATION_WINDOW_MS + 1);
        expect(tracker.finish({pointerId: 1, clientX: 80, clientY: 10}, {selectionShortcut: ''}, 5300)).toBe(true);

        tracker.noteMouseDown({detail: 2, clientX: 10, clientY: 10}, 6000);
        tracker.begin({pointerId: 1, clientX: 10 + MULTI_CLICK_MAX_DISTANCE_PX + 20, clientY: 10}, 6010);
        expect(tracker.finish({pointerId: 1, clientX: 100, clientY: 10}, {selectionShortcut: ''}, 6050)).toBe(true);

        tracker.noteMouseDown({detail: 2}, 7000);
        tracker.begin({pointerId: 1, clientX: 50, clientY: 50}, 7010);
        expect(tracker.finish({pointerId: 1, clientX: 100, clientY: 50}, {selectionShortcut: ''}, 7050)).toBe(false);

        // Invalid/zero detail on mousedown is ignored
        tracker.noteMouseDown({detail: 0}, 8000);
        tracker.noteMouseDown({}, 8001);
        tracker.begin({pointerId: 1, clientX: 50, clientY: 50}, 8010);
        expect(tracker.finish({pointerId: 1, clientX: 90, clientY: 50}, {selectionShortcut: ''}, 8050)).toBe(true);
    });

    it('uses rapid repeat-click fallback only from prior non-drag clicks, never prior real drags', () => {
        const tracker = createMouseSelectionGestureTracker();

        // Click 1 (non-drag) -> Click 2 within 500ms & 8px without mousedown -> rejected as multiClick
        tracker.begin({clientX: 100, clientY: 100}, 1000);
        expect(tracker.finish({clientX: 100, clientY: 100}, {selectionShortcut: ''}, 1020)).toBe(false);
        tracker.begin({clientX: 100 + MULTI_CLICK_MAX_DISTANCE_PX, clientY: 100}, 1020 + MULTI_CLICK_MAX_INTERVAL_MS);
        expect(tracker.finish({clientX: 180, clientY: 100}, {selectionShortcut: ''}, 1600)).toBe(false);

        // After a real drag, a rapid second drag from the exact same spot is NOT misclassified as multi-click
        tracker.reset();
        tracker.begin({clientX: 100, clientY: 100}, 2000);
        expect(tracker.finish({clientX: 160, clientY: 100}, {selectionShortcut: ''}, 2080)).toBe(true);
        tracker.begin({clientX: 100, clientY: 100}, 2150);
        expect(tracker.finish({clientX: 170, clientY: 100}, {selectionShortcut: ''}, 2220)).toBe(true);

        // After a non-drag click, a click beyond interval is NOT treated as multi-click
        tracker.begin({clientX: 100, clientY: 100}, 3000);
        expect(tracker.finish({clientX: 100, clientY: 100}, {selectionShortcut: ''}, 3010)).toBe(false);
        tracker.begin({clientX: 100, clientY: 100}, 3010 + MULTI_CLICK_MAX_INTERVAL_MS + 1);
        expect(tracker.finish({clientX: 150, clientY: 100}, {selectionShortcut: ''}, 3600)).toBe(true);
    });

    it('rejects Shift+mousedown even in Shift mode, checks release modifiers, and allows drag-then-Shift and Alt+drag', () => {
        const tracker = createMouseSelectionGestureTracker();

        // Shift+mousedown rejected in every mode (including Shift shortcut mode — prevents caret-extension misfire)
        tracker.begin({clientX: 100, clientY: 100, shiftKey: true}, 1000);
        expect(tracker.finish({clientX: 100, clientY: 100, shiftKey: true}, {selectionShortcut: ''}, 1020)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, shiftKey: true}, 2000);
        expect(tracker.finish({clientX: 200, clientY: 100, shiftKey: true}, {selectionShortcut: ''}, 2050)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, shiftKey: true}, 3000);
        expect(tracker.finish({clientX: 200, clientY: 100, shiftKey: true}, {selectionShortcut: 'Shift'}, 3050)).toBe(false);

        // Drag-then-Shift (Shift not held on down, held on up): allowed ONLY in Shift-compatible shortcut modes
        tracker.begin({clientX: 100, clientY: 100, shiftKey: false}, 4000);
        expect(tracker.finish({clientX: 100 + MIN_MOUSE_SELECTION_DRAG_PX, clientY: 100, shiftKey: true}, {selectionShortcut: 'Shift'}, 4050)).toBe(true);

        tracker.begin({clientX: 100, clientY: 100, shiftKey: false}, 4200);
        expect(tracker.finish({clientX: 160, clientY: 100, shiftKey: true}, {selectionShortcut: ''}, 4250)).toBe(false);

        // Alt+drag (>= threshold) is allowed (selecting inside links); Alt+click (< threshold) is rejected
        tracker.begin({clientX: 100, clientY: 100, altKey: true}, 5000);
        expect(tracker.finish({clientX: 102, clientY: 100, altKey: true}, {selectionShortcut: ''}, 5020)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, altKey: true}, 6000);
        expect(tracker.finish({clientX: 150, clientY: 100, altKey: true}, {selectionShortcut: ''}, 6040)).toBe(true);

        // Ctrl on down OR up rejected unless shortcut includes Ctrl/Control
        tracker.begin({clientX: 100, clientY: 100, ctrlKey: true}, 7000);
        expect(tracker.finish({clientX: 150, clientY: 100, ctrlKey: true}, {selectionShortcut: ''}, 7040)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, ctrlKey: false}, 7500);
        expect(tracker.finish({clientX: 150, clientY: 100, ctrlKey: true}, {selectionShortcut: ''}, 7540)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, ctrlKey: true}, 8000);
        expect(tracker.finish({clientX: 150, clientY: 100, ctrlKey: true}, {selectionShortcut: 'Control'}, 8040)).toBe(true);

        tracker.begin({clientX: 100, clientY: 100, ctrlKey: true}, 9000);
        expect(tracker.finish({clientX: 150, clientY: 100, ctrlKey: true}, {selectionShortcut: 'Ctrl+Y'}, 9040)).toBe(true);

        // Meta on down OR up is always rejected
        tracker.begin({clientX: 100, clientY: 100, metaKey: true}, 10000);
        expect(tracker.finish({clientX: 150, clientY: 100, metaKey: true}, {selectionShortcut: 'Control'}, 10040)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, metaKey: false}, 10500);
        expect(tracker.finish({clientX: 150, clientY: 100, metaKey: true}, {selectionShortcut: 'Control'}, 10540)).toBe(false);
    });

    it('handles missing coordinates, mismatched pointerIds, idle calls, cancelActive, and direct decision helper', () => {
        const tracker = createMouseSelectionGestureTracker();

        // Idle track/finish do nothing safely
        tracker.track({clientX: 10, clientY: 10});
        expect(tracker.finish({clientX: 50, clientY: 10}, {selectionShortcut: ''}, 100)).toBe(false);

        // Non-finite coordinates are rejected
        tracker.begin({clientX: Number.NaN, clientY: 10}, 200);
        tracker.track({clientX: 100, clientY: 10});
        expect(tracker.finish({clientX: 100, clientY: 10}, {selectionShortcut: ''}, 250)).toBe(false);

        // Mismatched pointerId on track AND finish is ignored without terminating active primary drag
        tracker.begin({pointerId: 1, clientX: 10, clientY: 10}, 300);
        tracker.track({pointerId: 2, clientX: 500, clientY: 10});
        expect(tracker.finish({pointerId: 2, clientX: 500, clientY: 10}, {selectionShortcut: ''}, 320)).toBe(false);
        tracker.track({pointerId: 1, clientX: Number.NaN, clientY: 10});
        expect(tracker.finish({pointerId: 1, clientX: 12, clientY: 10}, {selectionShortcut: ''}, 340)).toBe(false);

        // cancelActive clears active gesture without forgetting prior state
        tracker.begin({pointerId: 1, clientX: 10, clientY: 10}, 400);
        tracker.track({pointerId: 1, clientX: 90, clientY: 10});
        tracker.cancelActive();
        expect(tracker.finish({pointerId: 1, clientX: 90, clientY: 10}, {selectionShortcut: ''}, 440)).toBe(false);

        // Direct pure helper coverage
        expect(shouldAutoTriggerMouseSelection({
            pointerId: null,
            startX: 0,
            startY: 0,
            hasCoordinates: true,
            maxTravel: 20,
            shiftKey: false,
            ctrlKey: false,
            altKey: false,
            metaKey: false,
            multiClick: false,
            startedAt: 0,
        }, {}, {selectionShortcut: ''})).toBe(true);
    });

    it('allows double-click and triple-click without drag threshold only when allowMultiClick is enabled and target is non-editable', () => {
        const tracker = createMouseSelectionGestureTracker();

        // Default / explicit false keeps double-click rejected
        tracker.begin({pointerId: 1, clientX: 120, clientY: 120}, 1000);
        tracker.noteMouseDown({detail: 2, clientX: 120, clientY: 120}, 1002);
        expect(tracker.finish({pointerId: 1, clientX: 120, clientY: 120}, {selectionShortcut: '', allowMultiClick: false}, 1020)).toBe(false);

        // Single click (< drag threshold) is STILL rejected even when allowMultiClick is true
        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 120, clientY: 120}, 2000);
        tracker.noteMouseDown({detail: 1, clientX: 120, clientY: 120}, 2002);
        expect(tracker.finish({pointerId: 1, clientX: 124, clientY: 120}, {selectionShortcut: '', allowMultiClick: true}, 2020)).toBe(false);

        // Double-click (0px travel) succeeds when allowMultiClick is true on non-editable target
        tracker.begin({pointerId: 1, clientX: 120, clientY: 120}, 2120);
        tracker.noteMouseDown({detail: 2, clientX: 120, clientY: 120}, 2122);
        expect(tracker.finish({pointerId: 1, clientX: 120, clientY: 120}, {selectionShortcut: '', allowMultiClick: true}, 2140)).toBe(true);

        // Triple-click immediately after also succeeds (0px travel)
        tracker.begin({pointerId: 1, clientX: 121, clientY: 120}, 2240);
        tracker.noteMouseDown({detail: 3, clientX: 121, clientY: 120}, 2242);
        expect(tracker.finish({pointerId: 1, clientX: 121, clientY: 120}, {selectionShortcut: '', allowMultiClick: true}, 2260)).toBe(true);

        // Rapid repeat-click fallback (without mousedown detail>=2) also succeeds when allowMultiClick is true
        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 200, clientY: 200}, 3000);
        expect(tracker.finish({pointerId: 1, clientX: 200, clientY: 200}, {selectionShortcut: '', allowMultiClick: true}, 3010)).toBe(false);
        tracker.begin({pointerId: 1, clientX: 202, clientY: 200}, 3150);
        expect(tracker.finish({pointerId: 1, clientX: 202, clientY: 200}, {selectionShortcut: '', allowMultiClick: true}, 3170)).toBe(true);

        // Editable target blocks multi-click auto-trigger even when allowMultiClick is true, while real drags still work
        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 300, clientY: 100}, 4000);
        tracker.noteMouseDown({detail: 2, clientX: 300, clientY: 100}, 4002);
        expect(tracker.finish({pointerId: 1, clientX: 300, clientY: 100}, {selectionShortcut: '', allowMultiClick: true, isEditableTarget: true}, 4020)).toBe(false);

        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 300, clientY: 100}, 5000);
        tracker.noteMouseDown({detail: 1, clientX: 300, clientY: 100}, 5002);
        expect(tracker.finish({pointerId: 1, clientX: 350, clientY: 100}, {selectionShortcut: '', allowMultiClick: true, isEditableTarget: true}, 5050)).toBe(true);

        // Modifier guards (Meta, unmatched Ctrl, Shift on down, unmatched Shift on up) still block multi-click
        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 400, clientY: 100, metaKey: true}, 6000);
        tracker.noteMouseDown({detail: 2, clientX: 400, clientY: 100}, 6002);
        expect(tracker.finish({pointerId: 1, clientX: 400, clientY: 100, metaKey: true}, {selectionShortcut: '', allowMultiClick: true}, 6020)).toBe(false);

        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 400, clientY: 100, ctrlKey: true}, 7000);
        tracker.noteMouseDown({detail: 2, clientX: 400, clientY: 100}, 7002);
        expect(tracker.finish({pointerId: 1, clientX: 400, clientY: 100, ctrlKey: true}, {selectionShortcut: '', allowMultiClick: true}, 7020)).toBe(false);

        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 400, clientY: 100, ctrlKey: true}, 8000);
        tracker.noteMouseDown({detail: 2, clientX: 400, clientY: 100}, 8002);
        expect(tracker.finish({pointerId: 1, clientX: 400, clientY: 100, ctrlKey: true}, {selectionShortcut: 'Control', allowMultiClick: true}, 8020)).toBe(true);

        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 400, clientY: 100, shiftKey: true}, 9000);
        tracker.noteMouseDown({detail: 2, clientX: 400, clientY: 100}, 9002);
        expect(tracker.finish({pointerId: 1, clientX: 400, clientY: 100, shiftKey: true}, {selectionShortcut: 'Shift', allowMultiClick: true}, 9020)).toBe(false);

        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 400, clientY: 100}, 10000);
        tracker.noteMouseDown({detail: 2, clientX: 400, clientY: 100}, 10002);
        expect(tracker.finish({pointerId: 1, clientX: 400, clientY: 100, shiftKey: true}, {selectionShortcut: '', allowMultiClick: true}, 10020)).toBe(false);
    });

    it('tracks pure modifier clean-tap shortcuts and cancels on combo keys, repeat, composing, or external cancel', () => {
        expect(isPureModifierSelectionShortcut('Control')).toBe(true);
        expect(isPureModifierSelectionShortcut('Alt')).toBe(true);
        expect(isPureModifierSelectionShortcut('Shift')).toBe(true);
        expect(isPureModifierSelectionShortcut('F9')).toBe(false);
        expect(isPureModifierSelectionShortcut('')).toBe(false);

        const mod = createPendingModifierShortcutTracker();
        expect(mod.held).toBe(false);
        expect(mod.noteKeyUp({key: 'Control', code: 'ControlLeft'}, 'Control')).toBe(false);

        // Non-pure shortcut is ignored and clears pending
        expect(mod.noteKeyDown({key: 'F9'}, 'F9')).toBe('ignored');

        // Clean Control tap -> armed -> keyup returns true
        expect(mod.noteKeyDown({key: 'Control', code: 'ControlLeft', ctrlKey: true}, 'Control')).toBe('armed');
        expect(mod.held).toBe(true);
        // Repeat while held is ignored without dropping pending
        expect(mod.noteKeyDown({key: 'Control', code: 'ControlLeft', ctrlKey: true, repeat: true}, 'Control')).toBe('ignored');
        expect(mod.held).toBe(true);
        expect(mod.noteKeyUp({key: 'Control', code: 'ControlLeft'}, 'Control')).toBe(true);
        expect(mod.held).toBe(false);

        // Ctrl+C cancels pending -> keyup returns false
        expect(mod.noteKeyDown({key: 'Control', code: 'ControlLeft', ctrlKey: true}, 'Control')).toBe('armed');
        expect(mod.noteKeyDown({key: 'c', code: 'KeyC', ctrlKey: true}, 'Control')).toBe('cancelled');
        expect(mod.held).toBe(false);
        expect(mod.noteKeyDown({key: 'x', code: 'KeyX'}, 'Control')).toBe('ignored');
        expect(mod.noteKeyUp({key: 'Control', code: 'ControlLeft'}, 'Control')).toBe(false);

        // Shift tap without code falls back to key match; Alt tap with mismatched code/shortcut returns false
        expect(mod.noteKeyDown({key: 'Shift', shiftKey: true}, 'Shift')).toBe('armed');
        expect(mod.noteKeyUp({key: 'Shift'}, 'Shift')).toBe(true);

        expect(mod.noteKeyDown({key: 'Alt', code: 'AltLeft', altKey: true}, 'Alt')).toBe('armed');
        expect(mod.noteKeyUp({key: 'Alt', code: 'AltRight'}, 'Alt')).toBe(false);

        // Composing cancels pending; non-string key/code safely handled
        expect(mod.noteKeyDown({key: 'Control', code: 'ControlLeft', ctrlKey: true}, 'Control')).toBe('armed');
        expect(mod.noteKeyDown({key: 'Process', isComposing: true}, 'Control')).toBe('cancelled');
        expect(mod.noteKeyDown({}, 'Control')).toBe('ignored');
        expect(mod.noteKeyDown({key: 'Control', ctrlKey: true}, 'Control')).toBe('armed');
        expect(mod.noteKeyUp({}, 'Control')).toBe(false);

        // External cancel (e.g. pointerdown / wheel / blur) clears pending
        expect(mod.noteKeyDown({key: 'Shift', code: 'ShiftLeft', shiftKey: true}, 'Shift')).toBe('armed');
        mod.cancel();
        expect(mod.held).toBe(false);
        expect(mod.noteKeyUp({key: 'Shift', code: 'ShiftLeft'}, 'Shift')).toBe(false);
    });

    it('identifies only genuine keyboard selection extension keydowns', () => {
        for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
            expect(isKeyboardSelectionKeydown({key, shiftKey: true})).toBe(true);
            expect(isKeyboardSelectionKeydown({key, shiftKey: false})).toBe(false);
        }
        for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'a', 'A', 'Escape', 'Enter']) {
            expect(isKeyboardSelectionKeydown({key, shiftKey: true})).toBe(false);
            expect(isKeyboardSelectionKeydown({key, shiftKey: false})).toBe(false);
        }
    });

    it('compares lightweight selection gesture identities for ranges and text controls', () => {
        const nodeA = {} as Node;
        const nodeB = {} as Node;
        const controlA = {} as Element;
        const controlB = {} as Element;

        const rangeA = {kind: 'range' as const, startContainer: nodeA, startOffset: 0, endContainer: nodeA, endOffset: 5, nativeText: 'hello'};
        const rangeSame = {kind: 'range' as const, startContainer: nodeA, startOffset: 0, endContainer: nodeA, endOffset: 5, nativeText: 'hello'};
        const rangeDiffOffset = {kind: 'range' as const, startContainer: nodeA, startOffset: 1, endContainer: nodeA, endOffset: 5, nativeText: 'hello'};
        const rangeDiffEndNode = {kind: 'range' as const, startContainer: nodeA, startOffset: 0, endContainer: nodeB, endOffset: 5, nativeText: 'hello'};
        const rangeDiffText = {kind: 'range' as const, startContainer: nodeA, startOffset: 0, endContainer: nodeA, endOffset: 5, nativeText: 'world'};
        const controlId = {kind: 'control' as const, element: controlA, start: 0, end: 5, value: 'hello'};
        const controlSame = {kind: 'control' as const, element: controlA, start: 0, end: 5, value: 'hello'};
        const controlDiffEl = {kind: 'control' as const, element: controlB, start: 0, end: 5, value: 'hello'};
        const controlDiffRange = {kind: 'control' as const, element: controlA, start: 0, end: 4, value: 'hello'};
        const controlDiffVal = {kind: 'control' as const, element: controlA, start: 0, end: 5, value: 'hello!'};

        expect(isSameSelectionIdentity(null, rangeA)).toBe(false);
        expect(isSameSelectionIdentity(rangeA, controlId)).toBe(false);
        expect(isSameSelectionIdentity(rangeA, rangeSame)).toBe(true);
        expect(isSameSelectionIdentity(rangeA, rangeDiffOffset)).toBe(false);
        expect(isSameSelectionIdentity(rangeA, rangeDiffEndNode)).toBe(false);
        expect(isSameSelectionIdentity(rangeA, rangeDiffText)).toBe(false);
        expect(isSameSelectionIdentity(controlId, controlSame)).toBe(true);
        expect(isSameSelectionIdentity(controlId, controlDiffEl)).toBe(false);
        expect(isSameSelectionIdentity(controlId, controlDiffRange)).toBe(false);
        expect(isSameSelectionIdentity(controlId, controlDiffVal)).toBe(false);
    });
});
