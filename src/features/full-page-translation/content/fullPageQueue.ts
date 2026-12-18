/**
 * @file src/features/full-page-translation/content/fullPageQueue.ts
 * 文件职责：维护全文翻译 pending 候选的排队元数据，并选择当前最适合启动的候选。
 * 主要内容：保留同源候选的等待时间与稳定序号，显式失败重试去重入队并保留强制刷新意图，按 drain 批次集中读取锚点布局，以线性建堆代替全量排序；共享锚点仅复用本次同步收集的成功有限读数，失败仍可重测、下一计划读取新布局；滚动期间仅派发可见候选，空闲时保持方向预取和后台公平配额。
 * 模块边界：本文件不发现候选、不修改 DOM、不调用 provider；runtime 负责生命周期与资格判断，fullPagePriority 负责纯排序规则。
 */

import {getTranslationCandidateKey, type TranslationCandidate} from '@/src/core/translation/public';
import type {FullPageTranslationConfigSnapshot} from './translationConfigSnapshot';
import {
    compareFullPageCandidatePriority,
    FULL_PAGE_BACKGROUND_MAX_WAIT_MS,
    FULL_PAGE_FOREGROUND_DISPATCH_QUOTA,
    FULL_PAGE_PREFETCH_MARGIN_PX,
    scoreFullPageCandidatePriority,
    type FullPageCandidatePriority,
    type FullPageScrollDirection,
} from './fullPagePriority';
import {consumeSelfCompensatedScroll, noteViewportScrollDirection} from './viewportStability';

export interface FullPagePendingMetadata {
    source: string;
    queuedAt: number;
    sequence: number;
    forceFailedRequest?: boolean;
    retryIsCurrent?: () => boolean;
    translationConfigOverride?: FullPageTranslationConfigSnapshot;
}

export interface FullPageQueueState {
    pending: Map<Node, TranslationCandidate>;
    pendingMetadata: Map<Node, FullPagePendingMetadata>;
    inFlightCandidates: Map<Node, TranslationCandidate>;
    candidateAnchors: Map<Node, HTMLElement>;
    nextPendingSequence: number;
    foregroundDispatchesSinceBackground: number;
    scrollDirection: FullPageScrollDirection;
    lastScrollPosition: number | undefined;
    surfaceScrollPositions: WeakMap<EventTarget, number>;
}

export type FullPageQueueStorage = Omit<FullPageQueueState, 'inFlightCandidates'>;

export interface FullPageQueueSelectionOptions {
    now: number;
    viewportHeight: number;
    /** 滚动中的阅读派发不预取，也不消耗后台公平配额。 */
    visibleOnly?: boolean;
    /** 可选布局代次：同一代次内复用已测几何与三带持久化优先队列，仅增量测量新入队候选。 */
    layoutEpoch?: number;
    isEligible: (candidate: TranslationCandidate) => boolean;
    resolveSource: (candidate: TranslationCandidate) => string;
}

export interface FullPagePendingSelection {
    key: Node;
    candidate: TranslationCandidate;
    priority: FullPageCandidatePriority;
}

export interface FullPageDispatchPlan {
    /** 取出下一个应启动的候选；同一计划内不再重新测量布局。 */
    next(): FullPagePendingSelection | undefined;
}

function readScrollPosition(): number | undefined {
    if (typeof window === 'undefined') return undefined;
    const value = window.scrollY ?? window.pageYOffset;
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function resolveScrollSurface(target: EventTarget | null | undefined): HTMLElement | null {
    if (!target || typeof window === 'undefined' || target === window) return null;
    if (typeof document !== 'undefined' && (
        target === document ||
        target === document.documentElement ||
        target === document.body
    )) return null;
    const candidate = target as Partial<HTMLElement>;
    return candidate.nodeType === 1 && typeof candidate.scrollTop === 'number'
        ? candidate as HTMLElement
        : null;
}

export function createFullPageQueueState(): FullPageQueueStorage {
    return {
        pending: new Map(),
        pendingMetadata: new Map(),
        candidateAnchors: new Map(),
        nextPendingSequence: 0,
        foregroundDispatchesSinceBackground: 0,
        scrollDirection: 'unknown',
        lastScrollPosition: readScrollPosition(),
        surfaceScrollPositions: new WeakMap(),
    };
}

export function clearFullPageQueueState(state: FullPageQueueState): void {
    state.pending.clear();
    state.pendingMetadata.clear();
    state.candidateAnchors.clear();
    state.surfaceScrollPositions = new WeakMap();
    persistentQueueCaches.delete(state);
}

export function noteFullPageScroll(
    state: FullPageQueueState,
    isActive: () => boolean,
    onScroll: () => void,
    target?: EventTarget | null,
): void {
    if (!isActive()) return;
    const surface = resolveScrollSurface(target);
    let nextPosition: number | undefined;
    let previousPosition: number | undefined;
    if (surface) {
        nextPosition = Number.isFinite(surface.scrollTop) ? surface.scrollTop : undefined;
        previousPosition = state.surfaceScrollPositions.get(surface);
        if (nextPosition !== undefined) state.surfaceScrollPositions.set(surface, nextPosition);
    } else {
        nextPosition = readScrollPosition();
        previousPosition = state.lastScrollPosition;
        if (nextPosition !== undefined) state.lastScrollPosition = nextPosition;
    }
    if (nextPosition !== undefined && consumeSelfCompensatedScroll(surface, nextPosition)) return;
    if (nextPosition !== undefined && previousPosition !== undefined) {
        if (nextPosition > previousPosition) {
            state.scrollDirection = 'forward';
            noteViewportScrollDirection(surface, 'forward');
        } else if (nextPosition < previousPosition) {
            state.scrollDirection = 'backward';
            noteViewportScrollDirection(surface, 'backward');
        }
    }
    persistentQueueCaches.delete(state);
    onScroll();
}

export function queueFullPageCandidate(
    state: FullPageQueueState,
    key: Node,
    candidate: TranslationCandidate,
    source: string,
    queuedAt = Date.now(),
    forceFailedRequest = false,
): void {
    const previous = state.pendingMetadata.get(key);
    if (!previous || previous.source !== source) {
        state.pendingMetadata.set(key, {
            source,
            queuedAt,
            sequence: ++state.nextPendingSequence,
        });
    }
    if (forceFailedRequest) state.pendingMetadata.get(key)!.forceFailedRequest = true;
    state.pending.set(key, candidate);
    markPersistentQueueDirty(state, key);
}

interface FullPageFailureQueueState extends FullPageQueueState {
    active: boolean;
    scheduled: Map<Node, TranslationCandidate>;
    candidateOwnerKeys: Map<HTMLElement, Set<Node>>;
}

/** 失败重试只登记意图；原文恢复、重新解析和请求都延后到既有受限 drain。 */
export function queueFullPageFailedCandidate(state: FullPageFailureQueueState, candidate: TranslationCandidate,
    source: string, queued: () => void, retryIsCurrent: () => boolean,
    translationConfigOverride?: FullPageTranslationConfigSnapshot): boolean {
    const key = getTranslationCandidateKey(candidate);
    if (!state.active || state.inFlightCandidates.has(key)) return false;
    const alreadyPending = state.pending.has(key);
    state.scheduled.set(key, candidate);
    let keys = state.candidateOwnerKeys.get(candidate.element);
    if (!keys) {
        keys = new Set();
        state.candidateOwnerKeys.set(candidate.element, keys);
    }
    keys.add(key);
    queueFullPageCandidate(state, key, candidate, source, Date.now(), true);
    const metadata = state.pendingMetadata.get(key)!;
    metadata.retryIsCurrent = retryIsCurrent;
    if (translationConfigOverride) metadata.translationConfigOverride = translationConfigOverride;
    if (alreadyPending && !translationConfigOverride) return false;
    queued();
    return true;
}

export function removeFullPagePending(
    state: FullPageQueueState,
    key: Node,
    candidate?: TranslationCandidate,
): boolean {
    if (candidate && state.pending.get(key) !== candidate) return false;
    const removed = state.pending.delete(key);
    if (removed) state.pendingMetadata.delete(key);
    return removed;
}

function getCandidateRect(
    state: FullPageQueueState,
    key: Node,
    candidate: TranslationCandidate,
    rects: Map<HTMLElement, {top: number; bottom: number}>,
): {top: number; bottom: number} | undefined {
    const anchor = state.candidateAnchors.get(key) ?? candidate.element;
    if (!anchor.isConnected || typeof anchor.getBoundingClientRect !== 'function') return undefined;
    if (rects.has(anchor)) return rects.get(anchor);
    try {
        const rect = anchor.getBoundingClientRect();
        if (!Number.isFinite(rect.top) || !Number.isFinite(rect.bottom)) return undefined;
        const measured = {top: rect.top, bottom: rect.bottom};
        rects.set(anchor, measured);
        return measured;
    } catch {
        return undefined;
    }
}

/** 只对真实可见的候选读语义，不为离屏长文额外遍历祖先或测量布局。 */
function visibleReadingRank({element, kind}: TranslationCandidate, source: string): number {
    if (kind === 'control' || element.closest('nav,aside,footer,[role="navigation"],[role="complementary"],[role="toolbar"]')) return -1;
    if (element.matches('h1,h2,h3,h4,h5,h6,[role="heading"],p,blockquote')) return 1;
    // 表格和卡片列表常直接用链接作标题，短导航标签不提升。
    return source.length >= 20 && element.closest('a[href]') ? 1 : 0;
}

function getCandidatePriority(
    state: FullPageQueueState,
    key: Node,
    candidate: TranslationCandidate,
    options: FullPageQueueSelectionOptions,
    rects: Map<HTMLElement, {top: number; bottom: number}>,
): FullPageCandidatePriority {
    let metadata = state.pendingMetadata.get(key);
    if (!metadata) {
        metadata = {
            source: options.resolveSource(candidate),
            queuedAt: options.now,
            sequence: ++state.nextPendingSequence,
        };
        state.pendingMetadata.set(key, metadata);
    }
    const priority = scoreFullPageCandidatePriority({
        rect: getCandidateRect(state, key, candidate, rects),
        viewportTop: 0,
        viewportBottom: Math.max(0, Number.isFinite(options.viewportHeight) ? options.viewportHeight : 0),
        prefetchMargin: FULL_PAGE_PREFETCH_MARGIN_PX,
        direction: state.scrollDirection,
        queuedAt: metadata.queuedAt,
        now: options.now,
        sequence: metadata.sequence,
    });
    if (priority.band === 'visible') priority.readingRank = visibleReadingRank(candidate, metadata.source);
    return priority;
}

function collectPrioritizedCandidates(
    state: FullPageQueueState,
    options: FullPageQueueSelectionOptions,
): FullPagePendingSelection[] {
    const candidates: FullPagePendingSelection[] = [];
    // 仅在本次只读收集复用成功几何；不把异常/非有限值或 Map 留到 plan.next 与下一轮。
    const rects = new Map<HTMLElement, {top: number; bottom: number}>();
    for (const [key, candidate] of state.pending) {
        if (state.inFlightCandidates.has(key) || !options.isEligible(candidate)) continue;
        const priority = getCandidatePriority(state, key, candidate, options, rects);
        if (!options.visibleOnly || priority.band === 'visible') candidates.push({key, candidate, priority});
    }
    return candidates;
}

/** 候选只在取用时出堆；序号完全相同时沿用本轮收集顺序，保持原稳定排序契约。 */
function createPendingHeap(candidates: readonly FullPagePendingSelection[], heap: number[],
    stillQueued: (entry: FullPagePendingSelection) => boolean): () => FullPagePendingSelection | undefined {
    const compare = (left: number, right: number) =>
        compareFullPageCandidatePriority(candidates[left]!.priority, candidates[right]!.priority) || left - right;
    const siftDown = (start: number) => {
        const entry = heap[start]!;
        let cursor = start;
        while (cursor * 2 + 1 < heap.length) {
            let child = cursor * 2 + 1;
            if (child + 1 < heap.length && compare(heap[child + 1]!, heap[child]!) < 0) child += 1;
            if (compare(entry, heap[child]!) <= 0) break;
            heap[cursor] = heap[child]!;
            cursor = child;
        }
        heap[cursor] = entry;
    };
    for (let index = Math.floor(heap.length / 2) - 1; index >= 0; index -= 1) siftDown(index);
    return () => {
        while (heap.length > 0) {
            const entry = candidates[heap[0]!]!;
            if (stillQueued(entry)) return entry;
            const last = heap.pop()!;
            if (heap.length > 0) {heap[0] = last; siftDown(0);}
        }
        return undefined;
    };
}

interface PersistentHeapEntry {
    readonly key: Node;
    readonly candidate: TranslationCandidate;
    readonly priority: FullPageCandidatePriority;
    readonly queuedAt: number;
    readonly order: number;
}

interface PersistentBandCache {
    epoch: number;
    viewportHeight: number;
    scrollDirection: FullPageScrollDirection;
    maxQueuedAt: number;
    nextOrder: number;
    rects: Map<HTMLElement, {top: number; bottom: number}>;
    liveEntries: Map<Node, PersistentHeapEntry>;
    dirtyKeys: Set<Node>;
    deferred: PersistentHeapEntry[];
    visibleHeap: PersistentHeapEntry[];
    nearHeap: PersistentHeapEntry[];
    bgDirectionalHeap: PersistentHeapEntry[];
    bgOtherHeap: PersistentHeapEntry[];
}

const persistentQueueCaches = new WeakMap<FullPageQueueState, PersistentBandCache>();

function markPersistentQueueDirty(state: FullPageQueueState, key: Node): void {
    persistentQueueCaches.get(state)?.dirtyKeys.add(key);
}

function comparePersistentEntries(left: PersistentHeapEntry, right: PersistentHeapEntry): number {
    // 同代次内所有 queuedAt <= now 时，queuedAt 差值与 ageMs 差值等价且与 now 无关。
    return compareFullPageCandidatePriority(left.priority, right.priority, left.queuedAt - right.queuedAt)
        || left.order - right.order;
}

function heapPush(heap: PersistentHeapEntry[], entry: PersistentHeapEntry): void {
    let cursor = heap.length;
    heap.push(entry);
    while (cursor > 0) {
        const parent = (cursor - 1) >> 1;
        if (comparePersistentEntries(heap[parent]!, entry) <= 0) break;
        heap[cursor] = heap[parent]!;
        cursor = parent;
    }
    heap[cursor] = entry;
}

function heapPop(heap: PersistentHeapEntry[]): PersistentHeapEntry | undefined {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0 && last) {
        let cursor = 0;
        while (cursor * 2 + 1 < heap.length) {
            let child = cursor * 2 + 1;
            if (child + 1 < heap.length && comparePersistentEntries(heap[child + 1]!, heap[child]!) < 0) child += 1;
            if (comparePersistentEntries(last, heap[child]!) <= 0) break;
            heap[cursor] = heap[child]!;
            cursor = child;
        }
        heap[cursor] = last;
    }
    return top;
}

function pushEntryToBandHeap(cache: PersistentBandCache, entry: PersistentHeapEntry): void {
    if (entry.priority.band === 'visible') heapPush(cache.visibleHeap, entry);
    else if (entry.priority.band === 'near') heapPush(cache.nearHeap, entry);
    else if (entry.priority.directional) heapPush(cache.bgDirectionalHeap, entry);
    else heapPush(cache.bgOtherHeap, entry);
}

function createPersistentBandCache(
    state: FullPageQueueState,
    options: FullPageQueueSelectionOptions,
    epoch: number,
    viewportHeight: number,
): PersistentBandCache {
    const cache: PersistentBandCache = {
        epoch,
        viewportHeight,
        scrollDirection: state.scrollDirection,
        maxQueuedAt: -Infinity,
        nextOrder: 0,
        rects: new Map(),
        liveEntries: new Map(),
        dirtyKeys: new Set(),
        deferred: [],
        visibleHeap: [],
        nearHeap: [],
        bgDirectionalHeap: [],
        bgOtherHeap: [],
    };
    for (const [key, candidate] of state.pending) {
        indexPersistentCandidate(state, cache, key, candidate, options);
    }
    persistentQueueCaches.set(state, cache);
    return cache;
}

function indexPersistentCandidate(
    state: FullPageQueueState,
    cache: PersistentBandCache,
    key: Node,
    candidate: TranslationCandidate,
    options: FullPageQueueSelectionOptions,
): void {
    const priority = getCandidatePriority(state, key, candidate, options, cache.rects);
    const meta = state.pendingMetadata.get(key)!;
    const queuedAt = meta.queuedAt;
    if (queuedAt > cache.maxQueuedAt) cache.maxQueuedAt = queuedAt;
    const entry: PersistentHeapEntry = {
        key,
        candidate,
        priority,
        queuedAt,
        order: cache.nextOrder++,
    };
    cache.liveEntries.set(key, entry);
    pushEntryToBandHeap(cache, entry);
}

function createEpochDispatchPlan(
    state: FullPageQueueState,
    options: FullPageQueueSelectionOptions,
    epoch: number,
): FullPageDispatchPlan {
    const viewportHeight = Math.max(0, Number.isFinite(options.viewportHeight) ? options.viewportHeight : 0);
    const finiteNow = Number.isFinite(options.now) ? options.now : 0;
    const existing = persistentQueueCaches.get(state);
    let activeCache: PersistentBandCache;
    if (
        !existing
        || existing.epoch !== epoch
        || existing.viewportHeight !== viewportHeight
        || existing.scrollDirection !== state.scrollDirection
        || existing.maxQueuedAt > finiteNow
    ) {
        activeCache = createPersistentBandCache(state, options, epoch, viewportHeight);
    } else {
        activeCache = existing;
        // 归还上一轮因临时资格检查（如模态框）暂缓的存活条目。
        if (activeCache.deferred.length > 0) {
            const deferred = activeCache.deferred;
            activeCache.deferred = [];
            for (const entry of deferred) {
                if (activeCache.liveEntries.get(entry.key) === entry && state.pending.get(entry.key) === entry.candidate) {
                    pushEntryToBandHeap(activeCache, entry);
                }
            }
        }
        // 仅增量测量并插入本代次内新增或变更的候选，避免重复测量整个队列。
        if (activeCache.dirtyKeys.size > 0) {
            for (const key of activeCache.dirtyKeys) {
                const candidate = state.pending.get(key);
                if (candidate) indexPersistentCandidate(state, activeCache, key, candidate, options);
                else activeCache.liveEntries.delete(key);
            }
            activeCache.dirtyKeys.clear();
        }
    }
    const peekValid = (heap: PersistentHeapEntry[]): PersistentHeapEntry | undefined => {
        while (heap.length > 0) {
            const top = heap[0]!;
            if (activeCache.liveEntries.get(top.key) !== top || state.pending.get(top.key) !== top.candidate) {
                heapPop(heap);
                continue;
            }
            if (state.inFlightCandidates.has(top.key) || !options.isEligible(top.candidate)) {
                heapPop(heap);
                activeCache.deferred.push(top);
                continue;
            }
            return top;
        }
        return undefined;
    };

    const materialize = (entry: PersistentHeapEntry): FullPagePendingSelection => {
        const ageMs = Math.max(0, finiteNow - entry.queuedAt);
        const priority = ageMs === entry.priority.ageMs ? entry.priority : {...entry.priority, ageMs};
        return {key: entry.key, candidate: entry.candidate, priority};
    };

    return {
        next(): FullPagePendingSelection | undefined {
            const primary = peekValid(activeCache.visibleHeap)
                ?? (options.visibleOnly ? undefined : (
                    peekValid(activeCache.nearHeap)
                    ?? peekValid(activeCache.bgDirectionalHeap)
                    ?? peekValid(activeCache.bgOtherHeap)
                ));
            if (!primary) return undefined;
            if (!options.visibleOnly && state.foregroundDispatchesSinceBackground >= FULL_PAGE_FOREGROUND_DISPATCH_QUOTA) {
                const agedDirectional = peekValid(activeCache.bgDirectionalHeap);
                if (agedDirectional && Math.max(0, finiteNow - agedDirectional.queuedAt) >= FULL_PAGE_BACKGROUND_MAX_WAIT_MS) {
                    return materialize(agedDirectional);
                }
                const agedOther = peekValid(activeCache.bgOtherHeap);
                if (agedOther && Math.max(0, finiteNow - agedOther.queuedAt) >= FULL_PAGE_BACKGROUND_MAX_WAIT_MS) {
                    return materialize(agedOther);
                }
            }
            return materialize(primary);
        },
    };
}

/**
 * 创建一次派发计划。drain 写入 loading 前仍在同一只读批次测量全部锚点；
 * 传入 layoutEpoch 时复用三带持久化最小堆与同代次布局缓存，仅增量测量新入队候选；
 * 未传入 layoutEpoch 时按单轮只读收集线性建堆，保持后台公平与即时资格复验。
 */
export function createFullPageDispatchPlan(
    state: FullPageQueueState,
    options: FullPageQueueSelectionOptions,
): FullPageDispatchPlan {
    if (options.layoutEpoch !== undefined) {
        return createEpochDispatchPlan(state, options, options.layoutEpoch);
    }
    const candidates = collectPrioritizedCandidates(state, options);
    const ordered = candidates.map((_entry, index) => index);

    const stillQueued = (entry: FullPagePendingSelection): boolean =>
        state.pending.get(entry.key) === entry.candidate && !state.inFlightCandidates.has(entry.key) &&
        options.isEligible(entry.candidate);
    const next = createPendingHeap(candidates, ordered, stillQueued);
    let nextAged: ReturnType<typeof createPendingHeap> | undefined;

    return {
        next(): FullPagePendingSelection | undefined {
            const entry = next();
            if (!entry) return undefined;
            // 长时间等待的离屏任务不能被当前视口永久淹没；配额未用满时仍优先前景。
            if (state.foregroundDispatchesSinceBackground >= FULL_PAGE_FOREGROUND_DISPATCH_QUOTA) {
                // 少量空闲槽通常只启动前景；只有真正轮到公平配额时才整理超龄后台项。
                if (!nextAged) {
                    const agedBackground: number[] = [];
                    candidates.forEach(({priority}, index) => {
                        if (priority.band === 'background' && priority.ageMs >= FULL_PAGE_BACKGROUND_MAX_WAIT_MS) agedBackground.push(index);
                    });
                    nextAged = createPendingHeap(candidates, agedBackground, stillQueued);
                }
                const aged = nextAged();
                // 顺向但尚未超时的后台项不能抢走超时项的公平配额。
                if (aged) return aged;
            }
            return entry;
        },
    };
}

const queueLayoutEpochs = new WeakMap<object, number>();

export function getFullPageQueueLayoutEpoch(state: object): number {
    return queueLayoutEpochs.get(state) ?? 0;
}

export function bumpFullPageQueueLayoutEpoch(state: object): void {
    queueLayoutEpochs.set(state, (queueLayoutEpochs.get(state) ?? 0) + 1);
}
