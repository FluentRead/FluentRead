/**
 * @file src/features/document-translation/ui/pdfPaperWorkbench.ts
 * 文件职责：协调 PDF 阅读器的学术实体增量索引、常驻页内部 Link 懒解析、180ms 防误触悬浮卡状态机、阅读位置回跳栈与同符号全文高亮。
 * 主要内容：封装基于 requestAnimationFrame 的按页 8ms 分帧索引调度、常驻页 PDF.js 链接注解去重读取、悬停防误触与移入卡片保活定时器、定位出处前自动压栈与 Alt+← 一键回跳，以及卸载时的全量资源清理。
 * 模块边界：无 Vue 模板耦合的纯控制器模块，仅依赖 paper-index 纯核与同 feature 服务/高亮辅助模块；滚动与文档租约由调用方通过 ports 注入。
 */

import {
    createIncrementalPaperIndexer,
    createReadingPositionStack,
    formatPaperSymbolDisplay,
    getPaperEntity,
    type IncrementalPaperIndexer,
    type PaperAnchor,
    type PaperAnchorHit,
    type PaperEntityEntry,
    type PaperEntityIndex,
    type PaperReadingPosition,
    type PaperReadingPositionStack,
} from '@/src/core/paper-index/public';
import type {ParsedDocument, PdfDocumentPage} from '../core/document';
import {
    buildPdfPaperDocumentInput,
    extractPdfPageInternalLinks,
    type PdfJsDocumentDestinationLike,
} from '../services/pdfLinkAnnotations';
import {computePaperPopoverPosition, type PopoverAnchorRect, type PopoverPositionResult} from './paperPopoverPosition';
import {createPaperSymbolHighlightController, type PaperSymbolHighlightController} from './paperSymbolHighlight';

export const PAPER_HOVER_OPEN_DELAY_MS = 180;
export const PAPER_HOVER_CLOSE_DELAY_MS = 180;
const ESTIMATED_POPOVER_SIZE = {width: 380, height: 240} as const;

export interface PdfPaperWorkbenchState {
    readonly index?: PaperEntityIndex;
    readonly activeEntity?: PaperEntityEntry;
    readonly activeOrderKey: number;
    readonly position?: PopoverPositionResult;
    readonly pinned: boolean;
    readonly highlightSupported: boolean;
    readonly highlightActive: boolean;
    readonly highlightCount: number;
    readonly highlightedTerm?: string;
    readonly returnTarget?: PaperReadingPosition;
}

export interface PdfPaperWorkbenchPorts {
    readonly document: Document;
    readonly resolveScope: () => ParentNode | null | undefined;
    readonly resolveViewportSize: () => {width: number; height: number};
    readonly captureReadingPosition: () => PaperReadingPosition | undefined;
    readonly restoreReadingPosition: (position: PaperReadingPosition) => void;
    readonly jumpToAnchor: (anchor: PaperAnchor) => void;
    readonly acquirePdf?: (bytes: Uint8Array) => {promise: Promise<PdfJsDocumentDestinationLike>; release: () => void};
    readonly onStateChange: (state: PdfPaperWorkbenchState) => void;
    readonly openDelayMs?: number;
    readonly closeDelayMs?: number;
}

export interface PdfPaperWorkbenchController {
    loadDocument(doc: ParsedDocument, translations?: readonly string[]): void;
    syncResidentPages(pageNumbers: readonly number[]): void;
    scheduleHoverHit(hit: PaperAnchorHit, anchorRect: PopoverAnchorRect): void;
    cancelHoverOpen(): void;
    openHitPinned(hit: PaperAnchorHit, anchorRect: PopoverAnchorRect): void;
    handlePopoverPointerEnter(): void;
    handlePopoverPointerLeave(): void;
    togglePin(): void;
    closePopover(): void;
    jumpToAnchor(anchor: PaperAnchor): void;
    returnBack(): boolean;
    dismissReturnPill(): void;
    toggleHighlight(entity: PaperEntityEntry): void;
    clearHighlight(): void;
    getState(): PdfPaperWorkbenchState;
    dispose(): void;
}

/** 创建 PDF 学术精读工作台控制器，负责全部实体索引、热区交互与资源回收生命周期。 */
export function createPdfPaperWorkbench(ports: PdfPaperWorkbenchPorts): PdfPaperWorkbenchController {
    const openDelay = ports.openDelayMs ?? PAPER_HOVER_OPEN_DELAY_MS;
    const closeDelay = ports.closeDelayMs ?? PAPER_HOVER_CLOSE_DELAY_MS;
    const stack: PaperReadingPositionStack = createReadingPositionStack(20);
    const highlighter: PaperSymbolHighlightController = createPaperSymbolHighlightController(ports.document, ports.resolveScope);

    let indexer: IncrementalPaperIndexer | undefined;
    let currentDoc: ParsedDocument | undefined;
    let currentIndex: PaperEntityIndex | undefined;
    let activeEntity: PaperEntityEntry | undefined;
    let activeOrderKey = 0;
    let position: PopoverPositionResult | undefined;
    let pinned = false;
    let highlightedTerm: string | undefined;
    let highlightCount = 0;
    let returnTarget: PaperReadingPosition | undefined;
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let disposed = false;
    const loadedLinkPages = new Set<number>();

    const clearTimers = (): void => {
        clearTimeout(openTimer); openTimer = undefined;
        clearTimeout(closeTimer); closeTimer = undefined;
    };

    const getState = (): PdfPaperWorkbenchState => {
        const activeTerm = activeEntity?.kind === 'acronym'
            ? activeEntity.acronym
            : activeEntity?.kind === 'symbol'
                ? activeEntity.canonicalKey
                : undefined;
        return {
            index: currentIndex,
            activeEntity,
            activeOrderKey,
            position,
            pinned,
            highlightSupported: highlighter.isSupported(),
            highlightActive: Boolean(activeTerm && highlightedTerm === activeTerm),
            highlightCount,
            highlightedTerm,
            returnTarget,
        };
    };

    const emitState = (): void => {
        ports.onStateChange(getState());
    };

    const showHit = (hit: PaperAnchorHit, anchorRect: PopoverAnchorRect, pin: boolean): void => {
        if (disposed || !currentIndex) return;
        const entity = getPaperEntity(currentIndex, hit.entityId);
        if (!entity) return;
        clearTimers();
        activeEntity = entity;
        activeOrderKey = hit.orderKey;
        pinned = pin;
        position = computePaperPopoverPosition(
            anchorRect,
            ESTIMATED_POPOVER_SIZE,
            ports.resolveViewportSize(),
            returnTarget ? {topMargin: 58} : undefined,
        );
        emitState();
    };

    const closePopover = (): void => {
        clearTimers();
        if (!activeEntity && !position && !pinned) return;
        activeEntity = undefined;
        position = undefined;
        pinned = false;
        emitState();
    };

    const clearHighlight = (): void => {
        highlighter.clear();
        if (!highlightedTerm && highlightCount === 0) return;
        highlightedTerm = undefined;
        highlightCount = 0;
        emitState();
    };

    const loadPageLinks = async (pageNumber: number, doc: ParsedDocument, runGeneration: number): Promise<void> => {
        if (!ports.acquirePdf || doc.binary?.kind !== 'pdf' || loadedLinkPages.has(pageNumber)) return;
        const pageModel: PdfDocumentPage | undefined = doc.binary.pages.find(page => page.pageNumber === pageNumber);
        if (!pageModel) return;
        loadedLinkPages.add(pageNumber);
        const lease = ports.acquirePdf(doc.binary.bytes);
        try {
            const pdf = await lease.promise;
            if (disposed || runGeneration !== generation || typeof pdf.getPage !== 'function') return;
            const pdfPage = await pdf.getPage(pageNumber);
            try {
                if (disposed || runGeneration !== generation) return;
                const links = await extractPdfPageInternalLinks(pdf, pdfPage, pageModel, doc.binary.pages);
                if (disposed || runGeneration !== generation || !links.length) return;
                currentIndex = indexer!.mergeLinks(pageNumber, links);
                emitState();
            } finally {
                (pdfPage as {cleanup?: () => void}).cleanup?.();
            }
        } catch {
            // 单页 PDF 内部链接读取失败不影响正文与文本正则回退索引。
        } finally {
            lease.release();
        }
    };

    const loadDocument = (doc: ParsedDocument, translations: readonly string[] = []): void => {
        generation += 1;
        indexer?.cancel();
        clearTimers();
        highlighter.clear();
        stack.clear();
        loadedLinkPages.clear();
        currentDoc = doc;
        currentIndex = undefined;
        activeEntity = undefined;
        position = undefined;
        pinned = false;
        highlightedTerm = undefined;
        highlightCount = 0;
        returnTarget = undefined;

        if (doc.binary?.kind !== 'pdf' || !doc.binary.pages.length) {
            indexer = undefined;
            emitState();
            return;
        }

        const view = ports.document.defaultView;
        const input = buildPdfPaperDocumentInput(doc, translations);
        const scheduleFrame = typeof view?.requestAnimationFrame === 'function'
            ? (cb: () => void) => view.requestAnimationFrame(cb)
            : (cb: () => void) => setTimeout(cb, 0);
        const cancelFrame = typeof view?.cancelAnimationFrame === 'function'
            ? (handle: unknown) => view.cancelAnimationFrame(handle as number)
            : (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>);

        indexer = createIncrementalPaperIndexer(input, {
            scheduleFrame,
            cancelFrame,
            onProgress(snapshot) {
                currentIndex = snapshot;
                emitState();
            },
        });
        void indexer.run();
    };

    const syncResidentPages = (pageNumbers: readonly number[]): void => {
        if (disposed || !pageNumbers.length) return;
        indexer?.prioritizePages(pageNumbers);
        const doc = currentDoc;
        if (!doc) return;
        const runGeneration = generation;
        for (const pageNumber of pageNumbers) {
            void loadPageLinks(pageNumber, doc, runGeneration);
        }
    };

    const scheduleHoverHit = (hit: PaperAnchorHit, anchorRect: PopoverAnchorRect): void => {
        if (disposed || pinned) return;
        clearTimeout(closeTimer); closeTimer = undefined;
        clearTimeout(openTimer);
        openTimer = setTimeout(() => {
            openTimer = undefined;
            showHit(hit, anchorRect, false);
        }, openDelay);
    };

    const cancelHoverOpen = (): void => {
        clearTimeout(openTimer); openTimer = undefined;
        if (pinned || !activeEntity) return;
        clearTimeout(closeTimer);
        closeTimer = setTimeout(() => {
            closeTimer = undefined;
            closePopover();
        }, closeDelay);
    };

    const openHitPinned = (hit: PaperAnchorHit, anchorRect: PopoverAnchorRect): void => {
        showHit(hit, anchorRect, true);
    };

    const handlePopoverPointerEnter = (): void => {
        clearTimeout(closeTimer); closeTimer = undefined;
    };

    const handlePopoverPointerLeave = (): void => {
        if (pinned) return;
        clearTimeout(closeTimer);
        closeTimer = setTimeout(() => {
            closeTimer = undefined;
            closePopover();
        }, closeDelay);
    };

    const togglePin = (): void => {
        if (!activeEntity) return;
        clearTimeout(closeTimer); closeTimer = undefined;
        pinned = !pinned;
        emitState();
    };

    const jumpToAnchor = (anchor: PaperAnchor): void => {
        const origin = ports.captureReadingPosition();
        if (origin) {
            stack.push(origin);
            returnTarget = stack.peek();
        }
        closePopover();
        ports.jumpToAnchor(anchor);
        emitState();
    };

    const returnBack = (): boolean => {
        const target = stack.pop();
        if (!target) return false;
        returnTarget = stack.peek();
        ports.restoreReadingPosition(target);
        emitState();
        return true;
    };

    const dismissReturnPill = (): void => {
        stack.clear();
        if (!returnTarget) return;
        returnTarget = undefined;
        emitState();
    };

    const toggleHighlight = (entity: PaperEntityEntry): void => {
        if (entity.kind === 'citation') return;
        const term = entity.kind === 'acronym' ? entity.acronym : entity.canonicalKey;
        if (highlightedTerm === term) {
            clearHighlight();
            return;
        }
        const variants: string[] = [];
        if (entity.kind === 'symbol') {
            variants.push(formatPaperSymbolDisplay(entity.displayText, entity.displayLatex));
            if (entity.displayLatex) variants.push(entity.displayLatex);
        }
        const result = highlighter.highlight(term, variants);
        highlightedTerm = result.supported && result.count > 0 ? term : undefined;
        highlightCount = result.count;
        emitState();
    };

    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        generation += 1;
        indexer?.cancel();
        indexer = undefined;
        clearTimers();
        highlighter.dispose();
        stack.clear();
        loadedLinkPages.clear();
        currentDoc = undefined;
        currentIndex = undefined;
        activeEntity = undefined;
        position = undefined;
        returnTarget = undefined;
    };

    return {
        loadDocument,
        syncResidentPages,
        scheduleHoverHit,
        cancelHoverOpen,
        openHitPinned,
        handlePopoverPointerEnter,
        handlePopoverPointerLeave,
        togglePin,
        closePopover,
        jumpToAnchor,
        returnBack,
        dismissReturnPill,
        toggleHighlight,
        clearHighlight,
        getState,
        dispose,
    };
}
