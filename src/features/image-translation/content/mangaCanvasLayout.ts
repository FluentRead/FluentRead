/**
 * @file src/features/image-translation/content/mangaCanvasLayout.ts
 * 文件职责：实现漫画画布/背景/分段的批量布局测量与写回、阅读可见性判定及按需译文读取流程。
 * 主要内容：封装 updateMangaCanvasLayouts、resolveCanvasReadingIdentity、isMangaCanvasReadingVisible 与 readMangaCanvasLines。
 * 模块边界：仅操作 MangaCanvasRuntime 与 DOM 只读测量/样式写回；翻译管线与失败恢复控件创建位于 mangaCanvas.ts。
 */
import {encodeReadingImageCanvas, readingImageEncodingBusy} from '../services/imageEncoding';
import {prepareMangaReadingLines} from './mangaReadingSnapshots';
import type {MangaReadingResult} from './mangaReadingCoordinator';
import {
    anchorElement,
    captureNativeCanvas,
    hideSource,
    imageDigest,
    inactiveCanvas,
    matchesStyleProperty,
    releaseCanvasState,
    resolveCanvasIdentity,
    restoreSource,
    simpleCanvasStyle,
    syncFeedbackTheme,
    viewportKey,
    type CanvasState,
    type MangaCanvasRuntime,
} from './mangaCanvasStyle';

type LayoutPlan<T> =
    | {kind: 'release'; canvas: T}
    | {
        kind: 'apply';
        canvas: T;
        state: CanvasState;
        leaseBroken: boolean;
        rect: DOMRect;
        left: number;
        right: number;
        top: number;
        bottom: number;
        visible: boolean;
        loadingVisible: boolean;
        canHide: boolean;
        sourceOpacity: string;
    };

function collectCanvasLayoutPlans<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    knownIdentities?: ReadonlyMap<T, string | null>,
): LayoutPlan<T>[] {
    const {ports} = runtime;
    const plans: LayoutPlan<T>[] = [];
    const ancestorStyles = new Map<Element, CSSStyleDeclaration>();
    const ancestorRects = new Map<Element, DOMRect>();
    for (const [canvas, state] of runtime.states) {
        const element = anchorElement(runtime, canvas);
        const currentId = knownIdentities?.has(canvas) ? knownIdentities.get(canvas)! : resolveCanvasIdentity(runtime, canvas);
        if (!element.isConnected || currentId !== state.identity) {plans.push({kind: 'release', canvas}); continue;}
        const leaseBroken = !!state.sourceLease && (
            element.style.getPropertyValue('opacity') !== '0'
            || element.style.getPropertyPriority('opacity') !== 'important'
            || element.getAttribute('class') !== state.sourceLease.classAttribute
            || state.sourceLease.ownedTransition.some((saved) => !matchesStyleProperty(element.style, saved))
        );
        if (!leaseBroken && !state.surface && !state.presentation && !state.recovery && !state.loading) continue;
        const rect = ports.source ? ports.source.bounds(canvas) : element.getBoundingClientRect();
        let left = Math.max(0, rect.left), right = Math.min(window.innerWidth, rect.right);
        let top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom);
        let baseVisible = !leaseBroken && state.showing && ports.enabled() && !document.hidden && rect.width > 0 && rect.height > 0;
        let canHide = !ports.source, sourceOpacity = '1';
        for (let parent: Element | null = element; parent; parent = parent.parentElement) {
            let style = ancestorStyles.get(parent);
            if (!style) {style = getComputedStyle(parent); ancestorStyles.set(parent, style);}
            const alpha = parent === element && state.sourceLease ? state.sourceLease.computedOpacity : style.opacity;
            if (parent === element) sourceOpacity = alpha || '1';
            if (canHide) canHide = (parent === element || !alpha || alpha === '1') && simpleCanvasStyle(style, parent === element) && inactiveCanvas(parent);
            if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || alpha === '0') baseVisible = false;
            if (parent === document.documentElement || parent === document.scrollingElement) continue;
            const clipX = /^(hidden|clip|auto|scroll)$/.test(style.overflowX);
            const clipY = /^(hidden|clip|auto|scroll)$/.test(style.overflowY);
            if (clipX || clipY) {
                let bounds = ancestorRects.get(parent);
                if (!bounds) {bounds = parent.getBoundingClientRect(); ancestorRects.set(parent, bounds);}
                if (clipX) {left = Math.max(left, bounds.left); right = Math.min(right, bounds.right);}
                if (clipY) {top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom);}
            }
        }
        baseVisible &&= right > left && bottom > top;
        let visible = baseVisible && !state.validationPending;
        let loadingVisible = baseVisible && !!state.loading;
        if (visible || loadingVisible) {
            const x = (left + right) / 2, y = (top + bottom) / 2;
            let hit = document.elementFromPoint?.(x, y) ?? null;
            if (hit === runtime.host) hit = document.elementsFromPoint?.(x, y).find((item) => item !== runtime.host) ?? null;
            const unoccluded = !!hit && (hit === element || hit.contains(element) || ports.acceptsInteractionLayer?.(canvas, hit) === true);
            visible &&= unoccluded;
            loadingVisible &&= unoccluded;
        }
        plans.push({kind: 'apply', canvas, state, leaseBroken, rect, left, right, top, bottom, visible, loadingVisible, canHide, sourceOpacity});
    }
    return plans;
}

function applyCanvasLayoutPlans<T extends object>(runtime: MangaCanvasRuntime<T>, plans: LayoutPlan<T>[]): void {
    for (const plan of plans) {
        if (plan.kind === 'release') {releaseCanvasState(runtime, plan.canvas); continue;}
        const {canvas, state, leaseBroken, rect, left, right, top, bottom, visible, loadingVisible, canHide, sourceOpacity} = plan;
        const surface = state.surface;
        if (leaseBroken) {restoreSource(runtime, canvas, state); state.showing = false; surface?.remove();}
        const overlayVisible = visible && !runtime.peekingOriginal;
        if (surface) {
            surface.style.cssText = `position:fixed;pointer-events:none;display:${overlayVisible ? 'block' : 'none'};left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;clip-path:inset(${Math.max(0, top - rect.top)}px ${Math.max(0, rect.right - right)}px ${Math.max(0, rect.bottom - bottom)}px ${Math.max(0, left - rect.left)}px);`;
        }
        if (surface && !runtime.ports.source) {
            surface.style.opacity = canHide ? sourceOpacity : '1';
            if (overlayVisible && canHide && state.completed && surface.isConnected) hideSource(runtime, canvas, state, sourceOpacity);
            else restoreSource(runtime, canvas, state);
        }
        if (state.presentation) {
            if (!overlayVisible) state.presentation.hide();
            else if (!state.presentation.show()) {state.presentation.hide(); state.showing = false;}
        }
        if (state.loading) {
            state.loading.hidden = !loadingVisible;
            state.loading.style.cssText = `left:${left + 8}px;top:${top + 8}px;max-width:${Math.max(0, Math.min(220, right - left - 16))}px;max-height:${Math.max(0, bottom - top - 16)}px;`;
        }
        if (state.recovery) {
            const feedback = state.recovery.feedback;
            syncFeedbackTheme(runtime, feedback);
            feedback.hidden = !visible;
            feedback.style.cssText = `position:fixed;left:${left + 8}px;top:${top + 8}px;max-width:${Math.max(0, Math.min(280, right - left - 16))}px;max-height:${Math.max(0, bottom - top - 16)}px;`;
        }
    }
}

export function updateMangaCanvasLayouts<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    knownIdentities?: ReadonlyMap<T, string | null>,
): void {
    const plans = collectCanvasLayoutPlans(runtime, knownIdentities);
    applyCanvasLayoutPlans(runtime, plans);
}

export function resolveCanvasReadingIdentity<T extends object>(runtime: MangaCanvasRuntime<T>, canvas: T): string | null {
    if (!runtime.ports.source) return resolveCanvasIdentity(runtime, canvas);
    if (!runtime.ports.source.readingIdentity) return null;
    const fingerprint = runtime.ports.source.readingIdentity(canvas), id = runtime.ids.get(canvas);
    return fingerprint && id
        ? `${id}:${fingerprint}:${runtime.ports.configurationIdentity()}${viewportKey(runtime.ports.source.viewport?.(canvas))}`
        : null;
}

export function isMangaCanvasReadingVisible<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    canvas: T,
    verifiedIdentity?: string | null,
    readingHost?: HTMLElement | null,
    waiting = false,
): boolean {
    try {
        const state = runtime.states.get(canvas), element = anchorElement(runtime, canvas);
        const id = verifiedIdentity === undefined ? resolveCanvasReadingIdentity(runtime, canvas) : verifiedIdentity;
        if (!id || !element.isConnected || document.hidden || !runtime.ports.enabled()
            || (!waiting && (!state || !state.showing || id !== state.identity))) return false;
        const rect = runtime.ports.source ? runtime.ports.source.readingBounds?.(canvas) : element.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return false;
        let left = Math.max(0, rect.left), right = Math.min(window.innerWidth, rect.right);
        let top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom);
        for (let parent: Element | null = element; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            const opacity = parent === element && state?.identity === id && state.sourceLease ? state.sourceLease.computedOpacity : style.opacity;
            if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || opacity === '0') return false;
            if (parent === document.documentElement || parent === document.scrollingElement) continue;
            if (/^(hidden|clip|auto|scroll)$/.test(style.overflowX) || /^(hidden|clip|auto|scroll)$/.test(style.overflowY)) {
                const bounds = parent.getBoundingClientRect();
                if (/^(hidden|clip|auto|scroll)$/.test(style.overflowX)) {left = Math.max(left, bounds.left); right = Math.min(right, bounds.right);}
                if (/^(hidden|clip|auto|scroll)$/.test(style.overflowY)) {top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom);}
            }
        }
        if (right <= left || bottom <= top || typeof document.elementFromPoint !== 'function') return false;
        const x = (left + right) / 2, y = (top + bottom) / 2;
        let hit = document.elementFromPoint(x, y);
        if (hit === runtime.host || runtime.host?.contains(hit) || hit === readingHost || readingHost?.contains(hit)) {
            hit = document.elementsFromPoint?.(x, y)
                .find((item) => item !== runtime.host && !runtime.host?.contains(item) && item !== readingHost && !readingHost?.contains(item)) ?? null;
        }
        return !!hit && (hit === element || hit.contains(element) || runtime.ports.acceptsInteractionLayer?.(canvas, hit) === true);
    } catch {
        return false;
    }
}

export async function readMangaCanvasLines<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    canvas: T,
    signal: AbortSignal,
): Promise<MangaReadingResult> {
    if (signal.aborted) return {status: 'cancelled'};
    if (runtime.ports.source && !runtime.ports.source.readingIdentity) return {status: 'unavailable'};
    const state = runtime.states.get(canvas);
    if (!state) return {status: 'unavailable'};
    if (!state.completed) return {status: state.failed ? 'error' : 'pending'};
    const current = () => {
        try {
            return !runtime.disposed && !signal.aborted && !document.hidden && runtime.states.get(canvas) === state
                && state.showing && !state.validationPending && anchorElement(runtime, canvas).isConnected
                && runtime.ports.enabled() && resolveCanvasReadingIdentity(runtime, canvas) === state.identity;
        } catch {
            return false;
        }
    };
    if (!current()) return {status: 'stale'};
    let original: HTMLCanvasElement | undefined;
    let failure: MangaReadingResult | undefined;
    try {
        if (!runtime.ports.source) {
            // 可取消地重捕获已发布的完整像素；这是捕获时刻验证，不能保证之后的无事件重绘。
            if (readingImageEncodingBusy()) return {status: 'unavailable'};
            original = document.createElement('canvas');
            captureNativeCanvas(canvas, original);
            const image = await encodeReadingImageCanvas(original, signal);
            if (!current()) return {status: signal.aborted ? 'cancelled' : 'stale'};
            // 摘要本身无法物理取消，等待前先释放整页临时画布。
            original.width = original.height = 0;
            original = undefined;
            // data URL 已编码完成；限制后续 UTF-8 摘要输入，不代表浏览器内部编码的硬内存峰值。
            if (image.length > 32 * 1024 * 1024) return {status: 'overBudget'};
            const digest = await imageDigest(image);
            if (!current()) return {status: signal.aborted ? 'cancelled' : 'stale'};
            if (`${state.identity}:${digest}` !== state.contentKey) return {status: 'stale'};
        }
        const cached = runtime.ports.cacheEnabled() && state.contentKey ? runtime.lightCache.get(state.contentKey) : undefined;
        const lines = cached?.lines ?? (state.readingKey === undefined ? undefined : runtime.ports.readingSnapshots?.get(state.readingKey));
        if (!lines) return {status: state.readingFailure ?? 'unavailable'};
        const prepared = prepareMangaReadingLines(lines);
        if (prepared.status !== 'ready') return {status: prepared.status === 'overBudget' ? 'overBudget' : 'error'};
        return prepared.lines.length ? {status: 'ready', lines: prepared.lines} : {status: 'empty'};
    } catch {
        failure = signal.aborted ? {status: 'cancelled'} : {status: 'error'};
    } finally {
        if (original) original.width = original.height = 0;
    }
    return failure!;
}
