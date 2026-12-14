import {describe, expect, it} from 'vitest';
import {
    createMouseSelectionGestureTracker,
    isKeyboardSelectionKeydown,
    MIN_MOUSE_SELECTION_DRAG_PX,
    MIN_SHIFT_DRAG_PX,
    MOUSE_DOWN_CORRELATION_WINDOW_MS,
    MULTI_CLICK_MAX_DISTANCE_PX,
    MULTI_CLICK_MAX_INTERVAL_MS,
    shouldAutoTriggerMouseSelection,
} from '@/src/features/selection-translation/core';

describe('selectionGesture domain state machine', () => {
    it('accepts genuine mouse drags at or above the threshold and rejects zero/micro-jitter clicks', () => {
        const tracker = createMouseSelectionGestureTracker();

        // 0px click
        tracker.begin({pointerId: 1, clientX: 100, clientY: 100}, 1000);
        tracker.noteMouseDown({detail: 1, clientX: 100, clientY: 100}, 1002);
        expect(tracker.finish({pointerId: 1, clientX: 100, clientY: 100}, {selectionShortcut: ''}, 1020)).toBe(false);

        // 3px jitter (< MIN_MOUSE_SELECTION_DRAG_PX)
        tracker.begin({pointerId: 1, clientX: 200, clientY: 100}, 2000);
        tracker.noteMouseDown({detail: 1, clientX: 200, clientY: 100}, 2001);
        tracker.track({pointerId: 1, clientX: 203, clientY: 100});
        expect(tracker.finish({pointerId: 1, clientX: 203, clientY: 100}, {selectionShortcut: ''}, 2040)).toBe(false);

        // Exact threshold drag (4px)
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

    it('rejects double-click and triple-click regardless of event order or slight slip', () => {
        const tracker = createMouseSelectionGestureTracker();

        // Standard order: pointerdown -> mousedown(detail=2)
        tracker.begin({pointerId: 1, clientX: 120, clientY: 120}, 1000);
        tracker.noteMouseDown({detail: 2, clientX: 120, clientY: 120}, 1005);
        tracker.track({pointerId: 1, clientX: 126, clientY: 120});
        expect(tracker.finish({pointerId: 1, clientX: 126, clientY: 120}, {selectionShortcut: ''}, 1030)).toBe(false);

        // Reversed order: mousedown(detail=3) -> pointerdown within correlation window
        tracker.noteMouseDown({detail: 3, clientX: 150, clientY: 150}, 2000);
        tracker.begin({pointerId: 1, clientX: 151, clientY: 150}, 2000 + MOUSE_DOWN_CORRELATION_WINDOW_MS);
        expect(tracker.finish({pointerId: 1, clientX: 180, clientY: 150}, {selectionShortcut: ''}, 2080)).toBe(false);

        // Reversed order with explicit detail=1 does NOT get overridden by prior non-drag click fallback
        tracker.begin({pointerId: 1, clientX: 200, clientY: 200}, 3000);
        expect(tracker.finish({pointerId: 1, clientX: 200, clientY: 200}, {selectionShortcut: ''}, 3010)).toBe(false);
        tracker.noteMouseDown({detail: 1, clientX: 200, clientY: 200}, 3100);
        tracker.begin({pointerId: 1, clientX: 200, clientY: 200}, 3105);
        expect(tracker.finish({pointerId: 1, clientX: 260, clientY: 200}, {selectionShortcut: ''}, 3180)).toBe(true);

        // Standard order with explicit detail=1 clears fallback multiClick
        tracker.begin({pointerId: 1, clientX: 250, clientY: 250}, 4000);
        expect(tracker.finish({pointerId: 1, clientX: 250, clientY: 250}, {selectionShortcut: ''}, 4010)).toBe(false);
        tracker.begin({pointerId: 1, clientX: 250, clientY: 250}, 4100);
        tracker.noteMouseDown({detail: 1, clientX: 250, clientY: 250}, 4105);
        expect(tracker.finish({pointerId: 1, clientX: 310, clientY: 250}, {selectionShortcut: ''}, 4160)).toBe(true);

        // Stale or far pending mousedown is ignored; mousedown without coordinates still correlates if recent
        tracker.noteMouseDown({detail: 2, clientX: 10, clientY: 10}, 5000);
        tracker.begin({pointerId: 1, clientX: 10, clientY: 10}, 5000 + MOUSE_DOWN_CORRELATION_WINDOW_MS + 1);
        expect(tracker.finish({pointerId: 1, clientX: 80, clientY: 10}, {selectionShortcut: ''}, 5100)).toBe(true);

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

        // After a non-drag click, a click beyond interval or distance is NOT treated as multi-click
        tracker.begin({clientX: 100, clientY: 100}, 3000);
        expect(tracker.finish({clientX: 100, clientY: 100}, {selectionShortcut: ''}, 3010)).toBe(false);
        tracker.begin({clientX: 100, clientY: 100}, 3010 + MULTI_CLICK_MAX_INTERVAL_MS + 1);
        expect(tracker.finish({clientX: 150, clientY: 100}, {selectionShortcut: ''}, 3600)).toBe(true);
    });

    it('rejects Shift+click and non-matching modifier clicks while allowing Shift+drag (Shift shortcut) and Alt+drag', () => {
        const tracker = createMouseSelectionGestureTracker();

        // Shift+click and Shift+mousedown in non-Shift trigger mode -> always rejected
        tracker.begin({clientX: 100, clientY: 100, shiftKey: true}, 1000);
        expect(tracker.finish({clientX: 100, clientY: 100, shiftKey: true}, {selectionShortcut: ''}, 1020)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, shiftKey: true}, 2000);
        expect(tracker.finish({clientX: 200, clientY: 100, shiftKey: true}, {selectionShortcut: ''}, 2050)).toBe(false);

        // Shift shortcut mode: Shift+click (< MIN_SHIFT_DRAG_PX) rejected, Shift+drag (>= MIN_SHIFT_DRAG_PX) accepted
        tracker.begin({clientX: 100, clientY: 100, shiftKey: true}, 3000);
        expect(tracker.finish({clientX: 100 + MIN_SHIFT_DRAG_PX - 1, clientY: 100, shiftKey: true}, {selectionShortcut: 'Shift'}, 3040)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, shiftKey: true}, 4000);
        expect(tracker.finish({clientX: 100 + MIN_SHIFT_DRAG_PX, clientY: 100, shiftKey: true}, {selectionShortcut: 'Shift'}, 4040)).toBe(true);

        // Drag-then-Shift (Shift not held on down, held on up) accepted when drag >= 4px
        tracker.begin({clientX: 100, clientY: 100, shiftKey: false}, 5000);
        expect(tracker.finish({clientX: 104, clientY: 100, shiftKey: true}, {selectionShortcut: 'Shift'}, 5050)).toBe(true);

        // Ctrl+click/drag rejected unless shortcut uses Control/Ctrl; Meta always rejected
        tracker.begin({clientX: 100, clientY: 100, ctrlKey: true}, 6000);
        expect(tracker.finish({clientX: 180, clientY: 100, ctrlKey: true}, {selectionShortcut: ''}, 6050)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, ctrlKey: true}, 7000);
        expect(tracker.finish({clientX: 180, clientY: 100, ctrlKey: true}, {selectionShortcut: 'Control'}, 7050)).toBe(true);

        tracker.begin({clientX: 100, clientY: 100, ctrlKey: true}, 7500);
        expect(tracker.finish({clientX: 180, clientY: 100, ctrlKey: true}, {selectionShortcut: 'Ctrl+Y'}, 7550)).toBe(true);

        tracker.begin({clientX: 100, clientY: 100, metaKey: true}, 8000);
        expect(tracker.finish({clientX: 180, clientY: 100, metaKey: true}, {selectionShortcut: 'Control'}, 8050)).toBe(false);

        // Alt+drag inside links accepted; Alt+click rejected
        tracker.begin({clientX: 100, clientY: 100, altKey: true}, 9000);
        expect(tracker.finish({clientX: 102, clientY: 100, altKey: true}, {selectionShortcut: ''}, 9030)).toBe(false);

        tracker.begin({clientX: 100, clientY: 100, altKey: true}, 10000);
        expect(tracker.finish({clientX: 140, clientY: 100, altKey: true}, {selectionShortcut: ''}, 10050)).toBe(true);
    });

    it('handles missing coordinates, mismatched pointerIds, idle track/finish, cancelActive, and reset cleanly', () => {
        const tracker = createMouseSelectionGestureTracker();

        // Idle calls are no-ops
        tracker.track({clientX: 10, clientY: 10});
        expect(tracker.finish({clientX: 10, clientY: 10}, {selectionShortcut: ''}, 100)).toBe(false);

        // Missing coordinates -> rejected
        const noCoords = tracker.begin({}, 200);
        expect(noCoords.hasCoordinates).toBe(false);
        tracker.track({clientX: 50, clientY: 50});
        expect(shouldAutoTriggerMouseSelection(noCoords, {}, {selectionShortcut: ''})).toBe(false);
        expect(tracker.finish({clientX: 80, clientY: 50}, {selectionShortcut: ''}, 250)).toBe(false);

        // Mismatched pointerId during track/finish is ignored
        tracker.begin({pointerId: 5, clientX: 100, clientY: 100}, 300);
        tracker.track({pointerId: 9, clientX: 300, clientY: 100});
        tracker.track({pointerId: 5});
        expect(tracker.finish({pointerId: 9, clientX: 300, clientY: 100}, {selectionShortcut: ''}, 340)).toBe(false);

        // cancelActive drops current gesture without losing non-drag click memory; reset clears all
        tracker.begin({pointerId: 1, clientX: 100, clientY: 100}, 1000);
        expect(tracker.finish({pointerId: 1, clientX: 100, clientY: 100}, {selectionShortcut: ''}, 1020)).toBe(false);
        tracker.begin({pointerId: 1, clientX: 200, clientY: 200}, 1100);
        tracker.cancelActive();
        expect(tracker.finish({pointerId: 1, clientX: 280, clientY: 200}, {selectionShortcut: ''}, 1150)).toBe(false);
        // Click memory from t=1020 still active
        tracker.begin({pointerId: 1, clientX: 100, clientY: 100}, 1200);
        expect(tracker.finish({pointerId: 1, clientX: 160, clientY: 100}, {selectionShortcut: ''}, 1250)).toBe(false);

        // reset wipes click memory
        tracker.begin({pointerId: 1, clientX: 100, clientY: 100}, 2000);
        expect(tracker.finish({pointerId: 1, clientX: 100, clientY: 100}, {selectionShortcut: ''}, 2010)).toBe(false);
        tracker.reset();
        tracker.begin({pointerId: 1, clientX: 100, clientY: 100}, 2050);
        expect(tracker.finish({pointerId: 1, clientX: 160, clientY: 100}, {selectionShortcut: ''}, 2100)).toBe(true);
    });

    it('identifies only genuine Shift+navigation keyboard selection keys', () => {
        for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
            expect(isKeyboardSelectionKeydown({key, shiftKey: true})).toBe(true);
            expect(isKeyboardSelectionKeydown({key, shiftKey: false})).toBe(false);
        }
        for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'a', 'A', 'Escape', 'Enter', 'Tab', ' ']) {
            expect(isKeyboardSelectionKeydown({key, shiftKey: true})).toBe(false);
            expect(isKeyboardSelectionKeydown({key, shiftKey: false})).toBe(false);
        }
    });
});
