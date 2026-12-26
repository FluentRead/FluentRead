import {describe, expect, it, vi} from 'vitest';
import {
    DEFAULT_MAX_RETAINED_BYTES,
    DEFAULT_MAX_RETAINED_CANVASES,
    DEFAULT_VIEWPORT_BUFFER_PAGES,
    PdfCanvasReclaimer,
    reclaimCanvasBackingStore,
    type ReclaimableCanvasLike,
    type ReclaimablePageContainerLike,
} from '@/src/features/document-translation/pdf/canvasReclaimer';
import {
    PdfReaderScheduler,
    type PdfReaderRenderedPage,
    type PdfReaderRenderPort,
    type PdfReaderSettings,
} from '@/src/features/document-translation/ui/pdfReader';
import type {PdfDocumentPage} from '@/src/features/document-translation/core/document';

function createMockCanvas(
    width = 800,
    height = 1200,
    options: {
        withClearRect?: boolean;
        nullContext?: boolean;
        withDataset?: boolean;
        withRemove?: boolean;
    } = {},
) {
    const clearRect = vi.fn();
    const remove = vi.fn();
    const context = options.nullContext
        ? null
        : options.withClearRect === false
            ? {}
            : {clearRect};
    const canvas: ReclaimableCanvasLike & {
        clearRectSpy: ReturnType<typeof vi.fn>;
        removeSpy: ReturnType<typeof vi.fn>;
    } = {
        width,
        height,
        style: {width: '612px', height: '792px'},
        dataset: options.withDataset === false ? undefined : {rendered: 'true'},
        getContext: vi.fn(() => context),
        remove: options.withRemove === false ? undefined : remove,
        clearRectSpy: clearRect,
        removeSpy: remove,
    };
    return canvas;
}

function createContainer(): ReclaimablePageContainerLike {
    return {style: {}};
}

describe('reclaimCanvasBackingStore', () => {
    it('safely ignores undefined canvases', () => {
        expect(() => reclaimCanvasBackingStore(undefined)).not.toThrow();
    });

    it('clears 2D context, removes rendered dataset flag, shrinks to 0x0 by default, and supports 1x1 and DOM removal', () => {
        const canvas = createMockCanvas(640, 480);
        reclaimCanvasBackingStore(canvas);
        expect(canvas.clearRectSpy).toHaveBeenCalledWith(0, 0, 640, 480);
        expect(canvas.dataset?.rendered).toBeUndefined();
        expect(canvas.width).toBe(0);
        expect(canvas.height).toBe(0);
        expect(canvas.removeSpy).not.toHaveBeenCalled();

        const shrinkOne = createMockCanvas(320, 240);
        reclaimCanvasBackingStore(shrinkOne, {shrinkDimension: 1, removeFromDom: true});
        expect(shrinkOne.clearRectSpy).toHaveBeenCalledWith(0, 0, 320, 240);
        expect(shrinkOne.width).toBe(1);
        expect(shrinkOne.height).toBe(1);
        expect(shrinkOne.removeSpy).toHaveBeenCalledOnce();
    });

    it('handles zero-sized canvases, missing getContext/clearRect/dataset/remove without throwing', () => {
        const zeroCanvas = createMockCanvas(0, 100, {withDataset: false, withRemove: false});
        reclaimCanvasBackingStore(zeroCanvas, {removeFromDom: true});
        expect(zeroCanvas.getContext).not.toHaveBeenCalled();
        expect(zeroCanvas.width).toBe(0);
        expect(zeroCanvas.height).toBe(0);

        const nullCtxCanvas = createMockCanvas(100, 100, {nullContext: true});
        nullCtxCanvas.dataset = {other: 'keep'};
        reclaimCanvasBackingStore(nullCtxCanvas);
        expect(nullCtxCanvas.dataset.other).toBe('keep');
        expect(nullCtxCanvas.width).toBe(0);

        const noClearRectCanvas = createMockCanvas(100, 100, {withClearRect: false});
        reclaimCanvasBackingStore(noClearRectCanvas);
        expect(noClearRectCanvas.width).toBe(0);

        const minimalCanvas: ReclaimableCanvasLike = {width: 50, height: 50};
        reclaimCanvasBackingStore(minimalCanvas);
        expect(minimalCanvas.width).toBe(0);
        expect(minimalCanvas.height).toBe(0);
    });
});

describe('PdfCanvasReclaimer', () => {
    it('enforces bounded LRU cap while protecting visible and newly registered pages and preserving container CSS size', () => {
        expect(DEFAULT_MAX_RETAINED_CANVASES).toBe(8);
        expect(DEFAULT_VIEWPORT_BUFFER_PAGES).toBe(2);

        const reclaimer = new PdfCanvasReclaimer({
            maxRetainedCanvases: 4,
            viewportBufferPages: 10,
        });
        const onReclaim0 = vi.fn();
        const container0 = createContainer();
        const canvas0a = createMockCanvas(600, 800);
        const canvas0b = createMockCanvas(600, 800);
        const canvas1 = createMockCanvas(600, 800);
        const canvas2 = createMockCanvas(600, 800);
        const canvas3 = createMockCanvas(600, 800);

        reclaimer.registerRendered({
            pageIndex: 0,
            container: container0,
            cssWidth: 612,
            cssHeight: 792,
            canvases: [canvas0a, undefined, canvas0b],
            onReclaim: onReclaim0,
        });
        expect(container0.style.width).toBe('612px');
        expect(container0.style.height).toBe('792px');
        expect(reclaimer.getRetainedCanvasCount()).toBe(2);

        // Registering page with no canvases removes it from tracked map
        reclaimer.registerRendered({pageIndex: 99, canvases: [undefined]});
        expect(reclaimer.getTrackedPageIndexes()).toEqual([0]);

        reclaimer.registerRendered({pageIndex: 1, canvases: [canvas1]});
        reclaimer.registerRendered({pageIndex: 2, canvases: [canvas2]});
        expect(reclaimer.getRetainedCanvasCount()).toBe(4);

        // Mark page 0 visible so LRU skips it and evicts page 1 instead when page 3 arrives
        reclaimer.updateVisiblePages([0]);
        const evicted = reclaimer.registerRendered({pageIndex: 3, canvases: [canvas3]});
        expect(evicted).toEqual([1]);
        expect(canvas1.width).toBe(0);
        expect(canvas1.height).toBe(0);
        expect(canvas0a.width).toBe(600);
        expect(reclaimer.needsRerender(1)).toBe(true);
        expect(reclaimer.needsRerender(0)).toBe(false);

        // Re-registering page 1 clears needsRerender, and replacing an already-tracked page updates retained count in O(1)
        const freshCanvas1 = createMockCanvas(600, 800);
        reclaimer.registerRendered({pageIndex: 1, canvases: [freshCanvas1]});
        expect(reclaimer.needsRerender(1)).toBe(false);
        const replacementCanvas1 = createMockCanvas(600, 800);
        reclaimer.registerRendered({pageIndex: 1, canvases: [replacementCanvas1]});
        expect(reclaimer.getRetainedCanvasCount()).toBe(4);

        // Manually clearing needsRerender works too
        expect(reclaimer.reclaimPage(0)).toBe(true);
        expect(onReclaim0).toHaveBeenCalledOnce();
        expect(container0.style.width).toBe('612px');
        expect(container0.style.height).toBe('792px');
        expect(reclaimer.needsRerender(0)).toBe(true);
        reclaimer.clearNeedsRerender(0);
        expect(reclaimer.needsRerender(0)).toBe(false);
        expect(reclaimer.reclaimPage(0)).toBe(false);
    });

    it('reclaims offscreen pages outside viewport buffer, supports dynamic cap changes, and normalizes invalid options', () => {
        const reclaimer = new PdfCanvasReclaimer({
            maxRetainedCanvases: Number.NaN,
            viewportBufferPages: Number.POSITIVE_INFINITY,
            shrinkDimension: 1,
        });
        const canvases = Array.from({length: 6}, () => createMockCanvas(500, 700));
        canvases.forEach((canvas, index) => {
            reclaimer.registerRendered({
                pageIndex: index,
                container: createContainer(),
                cssWidth: 0,
                cssHeight: 700,
                canvases: [canvas],
            });
        });

        // Visible page 0 with default buffer 2 keeps pages 0, 1, 2 and reclaims 3, 4, 5
        const reclaimedByScroll = reclaimer.updateVisiblePages([0]);
        expect(reclaimedByScroll).toEqual([3, 4, 5]);
        expect(canvases[3].width).toBe(1);
        expect(canvases[3].height).toBe(1);
        expect(reclaimer.needsRerender(3)).toBe(true);
        expect(reclaimer.getTrackedPageIndexes()).toEqual([1, 2, 0]);

        // Empty visible list skips buffer eviction and allows cap reduction to reclaim oldest pages
        expect(reclaimer.updateVisiblePages([])).toEqual([]);
        const reclaimedByCap = reclaimer.setMaxRetainedCanvases(1);
        expect(reclaimedByCap).toEqual([1, 2]);
        expect(reclaimer.getRetainedCanvasCount()).toBe(1);

        // Dispose releases all remaining canvases without leaving stale rerender flags
        reclaimer.dispose(true);
        expect(canvases[0].width).toBe(1);
        expect(canvases[0].removeSpy).toHaveBeenCalledOnce();
        expect(reclaimer.getRetainedCanvasCount()).toBe(0);
        expect(reclaimer.needsRerender(3)).toBe(false);
    });

    it('breaks out of cap enforcement early when all remaining tracked pages are protected', () => {
        const reclaimer = new PdfCanvasReclaimer({maxRetainedCanvases: 1, viewportBufferPages: 5});
        const c0 = createMockCanvas(200, 200);
        const c1 = createMockCanvas(200, 200);
        const containerOnlyW = {style: {} as {width?: string; height?: string}};
        reclaimer.registerRendered({pageIndex: 0, canvases: [c0], container: containerOnlyW, cssWidth: 200});
        expect(containerOnlyW.style.width).toBe('200px');
        expect(containerOnlyW.style.height).toBeUndefined();
        reclaimer.updateVisiblePages([0]);
        // Page 0 is visible and page 1 is protected as the just-registered page -> neither evicted
        expect(reclaimer.registerRendered({pageIndex: 1, canvases: [c1]})).toEqual([]);
        expect(reclaimer.getRetainedCanvasCount()).toBe(2);
    });

    it('integrates cleanly with PdfReaderScheduler to reclaim offscreen canvases and track rerender state', async () => {
        const pages: PdfDocumentPage[] = Array.from({length: 8}, (_, index) => ({
            pageNumber: index + 1,
            width: 612,
            height: 792,
            segmentIndexes: [index],
            blocks: [],
        }));
        const renderedCanvases = new Map<number, ReturnType<typeof createMockCanvas>>();
        const port: PdfReaderRenderPort = {
            render: async (page) => {
                const canvas = createMockCanvas(612, 792);
                renderedCanvases.set(page.pageNumber - 1, canvas);
                const output: PdfReaderRenderedPage = {
                    sourceCanvas: canvas as unknown as HTMLCanvasElement,
                    dispose: () => {
                        reclaimCanvasBackingStore(canvas, {removeFromDom: true});
                    },
                };
                return output;
            },
            dispose: vi.fn(),
        };
        const settingsFor = (): PdfReaderSettings => ({key: 'layout', scale: 1, mode: 'source'});
        const scheduler = new PdfReaderScheduler(pages, port, () => {});

        scheduler.update([0, 1], settingsFor);
        await Promise.resolve();
        await Promise.resolve();
        expect(renderedCanvases.get(0)?.width).toBe(612);
        expect(scheduler.needsPageRerender(0)).toBe(false);

        // Scroll far away so page 0 is evicted and marked as needing re-render
        scheduler.update([5, 6], settingsFor);
        await Promise.resolve();
        await Promise.resolve();
        expect(renderedCanvases.get(0)?.width).toBe(0);
        expect(renderedCanvases.get(0)?.clearRectSpy).toHaveBeenCalledWith(0, 0, 612, 792);
        expect(scheduler.needsPageRerender(0)).toBe(true);

        // Scrolling back to page 0 re-renders it and clears needsPageRerender
        scheduler.update([0], settingsFor);
        await Promise.resolve();
        await Promise.resolve();
        expect(scheduler.needsPageRerender(0)).toBe(false);

        // Disposing scheduler reclaims all active canvases
        scheduler.dispose();
        expect(renderedCanvases.get(0)?.width).toBe(0);
        expect(port.dispose).toHaveBeenCalledOnce();
    });

    it('enforces the 128 MB default byte cap and dynamic setMaxRetainedBytes limits while protecting visible pages', () => {
        expect(DEFAULT_MAX_RETAINED_BYTES).toBe(128 * 1024 * 1024);
        const reclaimer = new PdfCanvasReclaimer({maxRetainedCanvases: 20, viewportBufferPages: 10});
        const c0 = createMockCanvas(1000, 1000); // 4 MB
        const c1 = createMockCanvas(1000, 1000); // 4 MB
        const c2 = createMockCanvas(1000, 1000); // 4 MB
        const onReclaim0 = vi.fn();
        reclaimer.registerRendered({pageIndex: 0, canvases: [c0], onReclaim: onReclaim0});
        reclaimer.registerRendered({pageIndex: 1, canvases: [c1]});
        reclaimer.registerRendered({pageIndex: 2, canvases: [c2]});
        expect(reclaimer.getRetainedBytes()).toBe(12 * 1000 * 1000);

        reclaimer.updateVisiblePages([2]);
        const evicted = reclaimer.setMaxRetainedBytes(8 * 1000 * 1000);
        expect(evicted).toEqual([0]);
        expect(onReclaim0).toHaveBeenCalledOnce();
        expect(c0.width).toBe(0);
        expect(reclaimer.getRetainedBytes()).toBe(8 * 1000 * 1000);
        expect(reclaimer.needsRerender(0)).toBe(true);
    });
});
