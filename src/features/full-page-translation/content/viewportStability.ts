/**
 * @file src/features/full-page-translation/content/viewportStability.ts
 * 文件职责：隔离全文翻译对页面滚动稳定性的辅助逻辑，避免动态页面在插入译文时发生视觉跳动或重复重排。
 * 主要内容：局部变化只补偿同一滚动面上方的内容并在面内命中，全量恢复按已知 owner 保护各滚动面上沿；同步只读捕获共享祖先与几何，写入后复验滚动面并重新测量，按实际滚动响应有界校正缩放单位与取整，另提供滚动空闲门控。
 * 模块边界：本文件只管理可逆的浏览器视口状态与延迟回调，具体重启目标仍由全文 runtime 决定。
 */
import {createAbortError} from '@/src/shared/function/abort';
import {getComposedParent, maxComposedAncestorDepth} from '@/src/core/translation/public';
import {createSynchronousDomReadCache, getActiveDomReadCache, getCachedComputedStyle, withSynchronousDomReadCache} from '@/src/core/translation/dom';
import type {FullPageScrollDirection} from './fullPagePriority';
import {asHTMLElement, isElementNode} from './mutationObservation';

const TRANSLATION_ARTIFACT_SELECTOR = [
    '[data-fr-translation-segment="true"]',
    '[data-fr-translation-owned="true"]',
    '.fluent-read-bilingual-content',
].join(',');

const FULL_PAGE_SCROLL_IDLE_MS = 220;
const MAX_FULL_PAGE_COMMIT_BATCH_SIZE = 12;
const FULL_PAGE_COMMIT_RAF_FALLBACK_MS = 32;
const DEFAULT_LOCAL_ANCHOR_RATIOS = [0.5, 0.33, 0.66] as const;
const BACKWARD_LOCAL_ANCHOR_RATIOS = [0.68, 0.55, 0.8] as const;
const SELF_SCROLL_COMPENSATION_TTL_MS = 250;

interface SelfScrollCompensation {
    target: number;
    expiresAt: number;
}

let documentScrollDirection: FullPageScrollDirection = 'unknown';
let surfaceScrollDirections = new WeakMap<HTMLElement, FullPageScrollDirection>();
let documentSelfCompensation: SelfScrollCompensation | undefined;
let surfaceSelfCompensations = new WeakMap<HTMLElement, SelfScrollCompensation>();

/** 记录各滚动面最近一次滚动方向，供局部译文提交选择向上滚动锚点策略。 */
export function noteViewportScrollDirection(surface: HTMLElement | null, direction: FullPageScrollDirection): void {
    if (surface) surfaceScrollDirections.set(surface, direction);
    else documentScrollDirection = direction;
}

/** 识别并消费由译文视口锚点补偿触发的异步 scroll 事件，防止正向补偿把向上滚动方向翻转为向下。 */
export function consumeSelfCompensatedScroll(surface: HTMLElement | null, currentPosition: number): boolean {
    const record = surface ? surfaceSelfCompensations.get(surface) : documentSelfCompensation;
    if (!record) return false;
    if (surface) surfaceSelfCompensations.delete(surface);
    else documentSelfCompensation = undefined;
    return Date.now() <= record.expiresAt && Math.abs(currentPosition - record.target) <= 1.5;
}

/** 会话结束或整页恢复时清空滚动方向记忆，避免跨会话遗留状态。 */
export function resetViewportScrollDirections(): void {
    documentScrollDirection = 'unknown';
    surfaceScrollDirections = new WeakMap();
    documentSelfCompensation = undefined;
    surfaceSelfCompensations = new WeakMap();
}

function getViewportScrollDirection(surface: HTMLElement | null): FullPageScrollDirection {
    return surface ? (surfaceScrollDirections.get(surface) ?? 'unknown') : documentScrollDirection;
}

interface FullPageViewportAnchor {
    element: HTMLElement;
    top: number;
    scrollContainer: HTMLElement | null;
    relativeToScrollContainer?: boolean;
    /** 向上滚动期间仅抵消视口上半区译文插入造成的向下推挤，不反向拉扯。 */
    positiveOnly?: boolean;
}

function isExcluded(element: HTMLElement, excludedNodes: readonly Node[]): boolean {
    return excludedNodes.some((excluded) => excluded === element ||
        (isElementNode(excluded) && (excluded.contains(element) || element.contains(excluded))));
}

interface ViewportCaptureMeasurements {
    scrollContainers: Map<HTMLElement, HTMLElement | null | undefined>;
    rects: Map<HTMLElement, DOMRect>;
}

function captureRect(element: HTMLElement, measurements: ViewportCaptureMeasurements): DOMRect {
    if (measurements.rects.has(element)) return measurements.rects.get(element)!;
    const rect = element.getBoundingClientRect();
    measurements.rects.set(element, rect);
    return rect;
}

function findScrollableAncestor(element: HTMLElement, measurements: ViewportCaptureMeasurements): HTMLElement | null | undefined {
    let current = asHTMLElement(getComposedParent(element));
    const path: HTMLElement[] = [];
    let container: HTMLElement | null | undefined = null;
    while (current && current !== document.body) {
        if (measurements.scrollContainers.has(current)) {
            container = measurements.scrollContainers.get(current);
            break;
        }
        if (path.length >= maxComposedAncestorDepth) {
            container = undefined;
            break;
        }
        path.push(current);
        try {
            // scrollHeight/clientHeight 会在每次译文写入后强制整页布局。先排除普通的
            // overflow:visible 祖先，只对实际允许滚动的容器测量几何；两项条件仍需同时成立。
            const style = getCachedComputedStyle(current);
            if (style && /(auto|scroll|overlay)/u.test(style.overflowY) &&
                current.scrollHeight > current.clientHeight) {
                container = current;
                break;
            }
        } catch {
            // Host custom elements can throw while their layout is being rebuilt.
        }
        current = asHTMLElement(getComposedParent(current));
    }
    for (const ancestor of path) measurements.scrollContainers.set(ancestor, container);
    return container;
}

function viewportTopOf(scrollContainer: HTMLElement | null, measurements: ViewportCaptureMeasurements): number {
    return scrollContainer
        ? captureRect(scrollContainer, measurements).top + scrollContainer.clientTop
        : 0;
}

function changedElement(node: Node): HTMLElement | null {
    const element = asHTMLElement(node) ?? asHTMLElement(node.parentElement);
    return element?.isConnected ? element : null;
}

/** 变化元素位于给定滚动面视口上沿之上或跨过上沿时，会推动该滚动面中的阅读位置。 */
function isAboveOrStraddlingViewportTop(element: HTMLElement, scrollContainer: HTMLElement | null,
    measurements: ViewportCaptureMeasurements): boolean {
    const rect = captureRect(element, measurements);
    if (!(rect.width > 0 || rect.height > 0)) return false;
    const surfaceTop = viewportTopOf(scrollContainer, measurements);
    return rect.bottom <= surfaceTop || (rect.top < surfaceTop && rect.bottom > surfaceTop);
}

/** 只为视口上方、跨上沿或向上滚动时位于阅读锚点上方的变化涉及的滚动面命中；窄容器不必覆盖文档中点。 */
function captureLocalViewportAnchors(changedNodes: readonly Node[]): Array<FullPageViewportAnchor | null> {
    if (typeof document === 'undefined' || typeof window === 'undefined' ||
        typeof document.elementFromPoint !== 'function') return [];
    const measurements: ViewportCaptureMeasurements = {scrollContainers: new Map(), rects: new Map()};
    const surfaces = new Map<HTMLElement | null, {above: boolean; minChangedTop: number}>();
    for (const node of changedNodes) {
        try {
            const element = changedElement(node);
            if (!element) continue;
            const surface = findScrollableAncestor(element, measurements);
            if (surface === undefined || (surface?.scrollTop ?? window.scrollY) === 0) continue;
            const existing = surfaces.get(surface);
            if (existing?.above) continue;
            if (isAboveOrStraddlingViewportTop(element, surface, measurements)) {
                surfaces.set(surface, {above: true, minChangedTop: Number.NEGATIVE_INFINITY});
                continue;
            }
            if (getViewportScrollDirection(surface) !== 'backward') continue;
            const rect = captureRect(element, measurements);
            if (!(rect.width > 0 || rect.height > 0) || !Number.isFinite(rect.top)) continue;
            if (!existing) surfaces.set(surface, {above: false, minChangedTop: rect.top});
            else if (rect.top < existing.minChangedTop) existing.minChangedTop = rect.top;
        } catch { /* 几何不可读的变化不能推测其滚动面，继续处理其它已知变化。 */ }
    }
    const anchors: Array<FullPageViewportAnchor | null> = [];
    for (const [surface, info] of surfaces) {
        const ratios = getViewportScrollDirection(surface) === 'backward'
            ? BACKWARD_LOCAL_ANCHOR_RATIOS
            : DEFAULT_LOCAL_ANCHOR_RATIOS;
        const anchor = captureSurfaceAnchor(surface, measurements, ratios, changedNodes);
        if (!anchor) continue;
        if (!info.above) {
            const anchorViewportTop = captureRect(anchor.element, measurements).top;
            if (!(info.minChangedTop < anchorViewportTop)) continue;
            anchor.positiveOnly = true;
        }
        anchors.push(anchor);
    }
    return anchors;
}

function captureViewportAnchor(): FullPageViewportAnchor | null {
    if (typeof document === 'undefined' || typeof window === 'undefined' ||
        typeof document.elementFromPoint !== 'function') return null;
    const measurements: ViewportCaptureMeasurements = {scrollContainers: new Map(), rects: new Map()};
    for (const ratio of [0.01, 0.02, 0.04]) {
        const x = Math.max(0, Math.floor((window.innerWidth || 0) / 2));
        const y = Math.max(0, Math.min((window.innerHeight || 1) - 1,
            Math.floor((window.innerHeight || 1) * ratio)));
        try {
            const element = asHTMLElement(document.elementFromPoint(x, y));
            if (!element || element.matches(TRANSLATION_ARTIFACT_SELECTOR)) continue;
            const rect = captureRect(element, measurements);
            if (!(rect.width || rect.height)) continue;
            const scrollContainer = findScrollableAncestor(element, measurements);
            if (scrollContainer === undefined) continue;
            if ((scrollContainer?.scrollTop ?? window.scrollY) === 0) continue;
            return {element, top: rect.top, scrollContainer};
        } catch {
            // The page may detach the candidate between hit testing and layout.
        }
    }
    return null;
}

/** 读取浏览器实际采用的滚动量；仅对亚像素取整试一次修正，更差时回到首个结果。 */
function applyScrollCompensation(scrollContainer: HTMLElement | null, offset: number): number {
    const read = () => scrollContainer ? scrollContainer.scrollTop : window.scrollY;
    const apply = (delta: number) => {
        if (scrollContainer) scrollContainer.scrollTop += delta;
        else window.scrollBy(0, delta);
    };
    const initial = read();
    apply(offset);
    if (!Number.isFinite(initial)) return NaN;
    const desired = initial + offset;
    const first = read();
    const error = desired - first;
    // 大差值可能来自边界夹紧、滚动吸附或异步平滑滚动，不能追加推测性的滚动。
    if (Math.abs(error) > 0.01 && Math.abs(error) < 1) {
        apply(desired + error - read());
        if (Math.abs(read() - desired) > Math.abs(error)) apply(first - read());
    }
    const finalPosition = read();
    const applied = finalPosition - initial;
    if (Number.isFinite(applied) && applied !== 0) {
        const record: SelfScrollCompensation = {target: finalPosition, expiresAt: Date.now() + SELF_SCROLL_COMPENSATION_TTL_MS};
        if (scrollContainer) surfaceSelfCompensations.set(scrollContainer, record);
        else documentSelfCompensation = record;
    }
    return applied;
}

function anchorTop(anchor: FullPageViewportAnchor, measurements: ViewportCaptureMeasurements): number {
    const surfaceTop = anchor.relativeToScrollContainer ? viewportTopOf(anchor.scrollContainer, measurements) : 0;
    return captureRect(anchor.element, measurements).top - surfaceTop;
}

function restoreViewportAnchor(anchor: FullPageViewportAnchor | null): void {
    if (!anchor?.element.isConnected) return;
    try {
        const measurements: ViewportCaptureMeasurements = {scrollContainers: new Map(), rects: new Map()};
        // 页面同步重挂锚点后，其新位置不再是原滚动面的位移证据；无论使用
        // 视口绝对坐标还是容器相对坐标，都不能向旧容器或文档追加滚动。
        if (findScrollableAncestor(anchor.element, measurements) !== anchor.scrollContainer) return;
        const offset = anchorTop(anchor, measurements) - anchor.top;
        if (anchor.positiveOnly ? offset <= 0.5 : Math.abs(offset) <= 0.5) return;
        const surface = anchor.scrollContainer;
        if (!surface && typeof window.scrollBy !== 'function') return;
        const applied = applyScrollCompensation(surface, offset);
        if (!Number.isFinite(applied) || applied === 0 || !anchor.element.isConnected) return;
        // rect 使用视口坐标，scrollTop 使用布局坐标。缩放下从本次真实滚动响应
        // 求换算，最多再补一次；只清 rects 保留 scrollContainers，避免重复查滚动面。
        measurements.rects.clear();
        const remaining = anchorTop(anchor, measurements) - anchor.top;
        const response = (offset - remaining) / applied;
        if (Math.abs(remaining) > 0.5 && Number.isFinite(response) && response !== 0 && response !== 1) {
            applyScrollCompensation(surface, remaining / response);
        }
    } catch {
        // Scroll anchoring is a best-effort visual safeguard and must not break translation.
    }
}

/** 命中滚动面的可见区域；整体恢复使用上沿，局部上方变化使用面内中部。 */
function captureSurfaceAnchor(scrollContainer: HTMLElement | null, measurements: ViewportCaptureMeasurements,
    ratios: readonly number[], excludedNodes: readonly Node[] = []): FullPageViewportAnchor | null {
    if ((scrollContainer?.scrollTop ?? window.scrollY) === 0) return null;
    try {
        const rect = scrollContainer ? captureRect(scrollContainer, measurements) : null;
        const left = Math.max(0, rect?.left ?? 0);
        const right = Math.min(window.innerWidth, rect?.right ?? window.innerWidth);
        const top = Math.max(0, viewportTopOf(scrollContainer, measurements));
        const bottom = Math.min(window.innerHeight, rect?.bottom ?? window.innerHeight);
        if (right <= left || bottom <= top) return null;
        for (const ratio of ratios) {
            const x = Math.floor((left + right) / 2), y = Math.floor(top + (bottom - top) * ratio);
            let element = asHTMLElement(document.elementFromPoint(x, y));
            while (element?.shadowRoot && typeof element.shadowRoot.elementFromPoint === 'function') {
                const inner = asHTMLElement(element.shadowRoot.elementFromPoint(x, y));
                if (!inner || inner === element) break;
                element = inner;
            }
            while (element && (element.matches(TRANSLATION_ARTIFACT_SELECTOR) || isExcluded(element, excludedNodes))) {
                element = asHTMLElement(getComposedParent(element));
            }
            if (!element || findScrollableAncestor(element, measurements) !== scrollContainer) continue;
            const anchorRect = captureRect(element, measurements);
            if (!(anchorRect.width || anchorRect.height)) continue;
            return {element, top: anchorRect.top - viewportTopOf(scrollContainer, measurements),
                scrollContainer, relativeToScrollContainer: true};
        }
    } catch { /* 局部布局或命中测试不可读时，不能阻断其它滚动面与恢复。 */ }
    return null;
}

let anchorDepth = 0;

/**
 * 锚点捕获要做命中测试、边界矩形和滚动祖先查找，成本等同一次强制重排。
 * 嵌套调用复用最外层锚点：内层写入仍被同一次补偿覆盖，而每个 DOM 写入
 * 不再各自付一遍测量开销。
 */
export function withFullPageViewportAnchor<T>(callback: () => T, excludedNodes: readonly Node[] = []): T {
    if (anchorDepth > 0) return callback();
    const anchors = excludedNodes.length > 0 ? captureLocalViewportAnchors(excludedNodes) : [captureViewportAnchor()];
    anchorDepth += 1;
    try {
        return callback();
    } finally {
        anchorDepth -= 1;
        anchors.forEach(restoreViewportAnchor);
    }
}

interface QueuedFullPageCommit {
    readonly node: Node;
    readonly prepare?: () => void;
    readonly run: () => void;
    readonly cancel: (reason: Error) => void;
    readonly wrapBatch?: <T>(run: () => T) => T;
}

export interface FullPageTwoPhaseCommit<P, T> {
    readonly prepare: () => P;
    readonly apply: (prepared: P) => T;
}

let queuedFullPageCommits: QueuedFullPageCommit[] = [];
let commitFlushScheduled = false;
let cancelScheduledCommitFlush: (() => void) | null = null;

/** 取消尚未执行的全文提交批次并释放挂起 DOM 节点与计时器，避免恢复/卸载后继续测量锚点。 */
export function cancelQueuedFullPageCommits(): void {
    cancelScheduledCommitFlush?.();
    cancelScheduledCommitFlush = null;
    commitFlushScheduled = false;
    if (queuedFullPageCommits.length === 0) return;
    const cancelled = queuedFullPageCommits;
    queuedFullPageCommits = [];
    const reason = createAbortError('全文翻译提交已取消');
    for (const item of cancelled) item.cancel(reason);
}

function scheduleFullPageCommitFlush(): void {
    if (commitFlushScheduled) return;
    commitFlushScheduled = true;
    const useRaf = typeof window.requestAnimationFrame === 'function' && document.visibilityState !== 'hidden';
    if (useRaf) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let flushed = false;
        const cancelTimers = () => {
            flushed = true;
            clearTimeout(timer);
            window.cancelAnimationFrame?.(frame);
        };
        const flushOnce = (fromRaf: boolean) => {
            if (flushed) return;
            flushed = true;
            cancelScheduledCommitFlush = null;
            if (fromRaf) clearTimeout(timer);
            else window.cancelAnimationFrame?.(frame);
            flushFullPageCommitBatch();
        };
        const frame = window.requestAnimationFrame(() => flushOnce(true));
        timer = setTimeout(() => flushOnce(false), FULL_PAGE_COMMIT_RAF_FALLBACK_MS);
        cancelScheduledCommitFlush = cancelTimers;
    } else {
        const timer = setTimeout(() => {
            cancelScheduledCommitFlush = null;
            flushFullPageCommitBatch();
        }, 0);
        cancelScheduledCommitFlush = () => clearTimeout(timer);
    }
}

function flushFullPageCommitBatch(): void {
    commitFlushScheduled = false;
    cancelScheduledCommitFlush = null;
    const batch = queuedFullPageCommits.splice(0, MAX_FULL_PAGE_COMMIT_BATCH_SIZE);
    const wrapBatch = batch.find((item) => item.wrapBatch)?.wrapBatch;
    withFullPageViewportAnchor(() => {
        const execute = () => {
            // 阶段 1：集中完成本批所有两阶段提交的纯只读快照与样式准备，杜绝读写交错触发逐项同步重排。
            const hasPrepare = batch.some((item) => item.prepare);
            if (hasPrepare) {
                withSynchronousDomReadCache(getActiveDomReadCache() ?? createSynchronousDomReadCache(true), () => {
                    for (const item of batch) item.prepare?.();
                });
            }
            // 阶段 2：集中写入 DOM，再由 wrapBatch 统一执行截断复核与渲染隔离。
            for (const item of batch) item.run();
        };
        if (wrapBatch) wrapBatch(execute);
        else execute();
    }, batch.map(item => item.node));
    if (queuedFullPageCommits.length > 0) scheduleFullPageCommitFlush();
}

/** 合并同帧就绪的全文译文提交到单次锚点事务中，支持纯读准备 + 批量写入两阶段消除同步重排，同时按批上限让出渲染帧。 */
export function runInFullPageCommitBatch<T, P = undefined>(
    node: Node,
    run: (() => T) | FullPageTwoPhaseCommit<P, T>,
    wrapBatch?: <R>(execute: () => R) => R,
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        if (typeof run === 'function') {
            queuedFullPageCommits.push({
                node,
                ...(wrapBatch ? {wrapBatch} : {}),
                cancel: reject,
                run: () => {
                    try { resolve(run()); }
                    catch (error) { reject(error); }
                },
            });
        } else {
            let prepared!: P;
            let failed = false;
            queuedFullPageCommits.push({
                node,
                ...(wrapBatch ? {wrapBatch} : {}),
                cancel: reject,
                prepare: () => {
                    try { prepared = run.prepare(); }
                    catch (error) {
                        failed = true;
                        reject(error);
                    }
                },
                run: () => {
                    if (failed) return;
                    try { resolve(run.apply(prepared)); }
                    catch (error) { reject(error); }
                },
            });
        }
        scheduleFullPageCommitFlush();
    });
}

/** 使用待恢复 owner 的祖先发现滚动面，不扫描整页；补偿采用面内相对位置。 */
export function withFullPageRestorationAnchors<T>(callback: () => T, changedNodes: readonly Node[]): T {
    if (anchorDepth > 0 || changedNodes.length === 0 || typeof document === 'undefined' ||
        typeof window === 'undefined' || typeof document.elementFromPoint !== 'function') return callback();
    const measurements: ViewportCaptureMeasurements = {scrollContainers: new Map(), rects: new Map()};
    const surfaces = new Set<HTMLElement | null>([null]);
    for (const node of changedNodes) {
        const element = changedElement(node);
        if (!element) continue;
        for (let container = findScrollableAncestor(element, measurements); container;
            container = findScrollableAncestor(container, measurements)) surfaces.add(container);
    }
    const anchors = [...surfaces].map(surface => captureSurfaceAnchor(surface, measurements, [0.01, 0.02, 0.04]));
    anchorDepth += 1;
    try { return callback(); }
    finally {
        anchorDepth -= 1;
        anchors.forEach(restoreViewportAnchor);
    }
}

export interface FullPageScrollController {
    readonly isScrolling: boolean;
    note(): void;
    defer(target: HTMLElement): boolean;
    dispose(): void;
}

export function createFullPageScrollController(options: {
    isActive: () => boolean;
    onIdle: (targets: readonly HTMLElement[]) => void;
    afterIdle: () => void;
}): FullPageScrollController {
    let scrolling = false;
    let idleTimer: number | null = null;
    const deferredTargets = new Set<HTMLElement>();

    const settle = (): void => {
        idleTimer = null;
        if (!options.isActive()) return;
        scrolling = false;
        const targets = [...deferredTargets];
        deferredTargets.clear();
        options.onIdle(targets);
        options.afterIdle();
    };

    return {
        get isScrolling(): boolean { return scrolling; },
        note(): void {
            if (!options.isActive()) return;
            scrolling = true;
            if (idleTimer !== null) window.clearTimeout(idleTimer);
            idleTimer = window.setTimeout(settle, FULL_PAGE_SCROLL_IDLE_MS);
        },
        defer(target: HTMLElement): boolean {
            if (!scrolling || !target.isConnected) return false;
            deferredTargets.add(target);
            return true;
        },
        dispose(): void {
            if (idleTimer !== null) window.clearTimeout(idleTimer);
            idleTimer = null;
            scrolling = false;
            deferredTargets.clear();
        },
    };
}
