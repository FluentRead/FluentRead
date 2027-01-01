/**
 * @file src/features/image-translation/content/runtimeInteraction.ts
 * 文件职责：实现网页图片翻译的指针悬停命中、左下角热区、右键菜单目标捕获、大图查看器接管与按需 DOM 布局观察。
 * 主要内容：导出 handlePointerOver、handlePointerOut、handlePointerMove、handleImageContextMenu、handleImagePreviewClick、clearPendingPreview、beginPendingPreview、updateImagePreview、scheduleOverlayPositionUpdate、scheduleViewportLayout、syncLayoutObservation 与 contextMenuImageAllowed。
 * 模块边界：协调 pointer/contextmenu/click/MutationObserver 事件与 runtimeStore；状态创建与销毁由 runtimeStore.hooks 执行。
 */
import {config} from '@/src/services/config/store';
import {isFluentReadUiMutationRecord, releaseTranslatedSurfaceResources} from './imageMemoryCache';
import {isImagePresentationOccluded, resolveImagePresentation} from './presentation';
import {isOpenImageViewer, samePreviewImage, visibleImageViewers} from './imagePreview';
import {isImageHoverEligible} from './hoverEligibility';
import {resolveMangaSite} from '@/src/core/config/manga';
import {
    cancelPointerMoveFrame,
    clearHoverTimer,
    clearPointerRevealTimer,
    configurationIdentity,
    IMAGE_PREVIEW_TIMEOUT_MS,
    imageTranslationAllowed,
    MIN_IMAGE_HEIGHT,
    MIN_IMAGE_WIDTH,
    runtimeStore,
    sourceIdentity,
    type PendingImagePreview,
    type PointerHitEvent,
} from './runtimeState';
import {loadImage} from './runtimeImageData';
import {HYBRID_COMPOSITOR_HOST_ATTR} from './hybridCompositor';
import {clipVisibleRectToAncestors, getOverlayHybridCompositor, ignorePreviewInputLayer, updateOverlayPosition} from './runtimeOverlay';
import {cacheResult, isSurfaceReferenced, pruneDisconnectedCacheEntries} from './runtimeCache';
import {showTranslatedImage} from './runtimeTranslation';

function pointInVisibleControl(element: HTMLElement, x: number, y: number): boolean {
    if (element.hidden) return false;
    const bounds = element.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0
        && x >= bounds.left - 6 && x <= bounds.right + 6
        && y >= bounds.top - 6 && y <= bounds.bottom + 6;
}

const NON_OVERLAY_LEAF_TAGS = new Set([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'CODE', 'KBD', 'SAMP',
    'EM', 'STRONG', 'SMALL', 'SUB', 'SUP', 'MARK', 'B', 'I', 'U', 'S', 'DEL', 'INS',
    'ABBR', 'CITE', 'TIME', 'Q', 'BLOCKQUOTE', 'LI', 'DT', 'DD', 'TD', 'TH',
    'LABEL', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'SVG', 'PATH', 'USE', 'G',
    'CIRCLE', 'RECT', 'LINE', 'POLYGON', 'POLYLINE', 'CANVAS', 'VIDEO', 'AUDIO',
]);
const POINTER_SCAN_STOP_SELECTOR = 'button, [role="button"], [role="dialog"], main, article, section, nav, header, footer, aside, form, table, ul, ol';
const POINTER_SCAN_TERMINAL_CONTAINER_TAGS = new Set([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'LI', 'DT', 'DD', 'TD', 'TH', 'LABEL',
]);

function imageAtPointer(event: Pick<MouseEvent, 'target' | 'clientX' | 'clientY'>): HTMLImageElement | null {
    const target = event.target as Element | null;
    if (!target || typeof target.closest !== 'function') return null;
    // 封闭 Shadow DOM 会把译图指针重定向到 host；先命中可见控件再按图片范围归还所属状态，避免 pointermove 把宽操作条隐藏。
    if (target === runtimeStore.imageOverlayHost) {
        if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
            for (const state of runtimeStore.activeStates) {
                if (pointInVisibleControl(state.controls.element, event.clientX, event.clientY)
                    || pointInVisibleControl(state.controls.reader, event.clientX, event.clientY)) return state.image;
            }
        }
        for (const state of runtimeStore.activeStates) {
            const rect = state.image.getBoundingClientRect();
            if (event.clientX >= rect.left && event.clientX < rect.right
                && event.clientY >= rect.top && event.clientY < rect.bottom) return state.image;
        }
        return null;
    }
    const hybridHost = target.closest(`[data-fluent-read-ui="${HYBRID_COMPOSITOR_HOST_ATTR}"]`);
    if (hybridHost) {
        for (const state of runtimeStore.activeStates) {
            if (getOverlayHybridCompositor(state)?.host === hybridHost) return state.image;
        }
        return null;
    }
    if (target.closest('[data-fluent-read-ui]')) return null;
    if (target instanceof HTMLImageElement) return target;
    for (const state of runtimeStore.activeStates) {
        if (state.overlay === target || state.overlay.contains(target) || state.controls.reader.contains(target)) return state.image;
    }
    // 纯文本/行内排版/表单/矢量叶子节点不会作为图片覆盖层，直接短路避免沿祖先反复 querySelectorAll('img')。
    if (target.childElementCount === 0 && NON_OVERLAY_LEAF_TAGS.has(target.tagName)) return null;
    // 只在局部媒体容器里查找覆盖层下的图片；不穿透弹窗，也不扫描整个页面。
    // 嵌套容器会再次包含同图，只在本次命中检查内复用几何与显隐判定；下一帧仍重新读取，避免换图或叠图后沿用旧结果。
    const pointerHits = new Map<HTMLImageElement, boolean>();
    for (let container: Element | null = target, depth = 0; container && depth < 4; container = container.parentElement, depth++) {
        if (container === document.body || container === document.documentElement) break;
        if (container.matches(POINTER_SCAN_STOP_SELECTOR)) break;
        if (container.childElementCount > 0) {
            let candidate: HTMLImageElement | null = null;
            for (const image of container.querySelectorAll('img')) {
                const cached = pointerHits.get(image);
                let hit = cached;
                if (hit === undefined) {
                    const rect = image.getBoundingClientRect();
                    hit = rect.width >= MIN_IMAGE_WIDTH && rect.height >= MIN_IMAGE_HEIGHT
                        && event.clientX >= rect.left && event.clientX < rect.right
                        && event.clientY >= rect.top && event.clientY < rect.bottom;
                    // 指针每帧都会扫描容器内图片；只有覆盖指针的图片才需要读取计算样式。
                    if (hit) {
                        const style = getComputedStyle(image);
                        hit = style.visibility !== 'hidden' && style.display !== 'none';
                    }
                    pointerHits.set(image, hit);
                }
                if (!hit) continue;
                if (candidate) return null;
                candidate = image;
            }
            if (candidate) return candidate;
        }
        if (POINTER_SCAN_TERMINAL_CONTAINER_TAGS.has(container.tagName)) break;
    }
    if (typeof document.elementsFromPoint === 'function'
        && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
        && !target.closest('button, [role="button"], [role="dialog"]')) {
        for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
            if (element.matches?.('[role="dialog"]')) break;
            if (!(element instanceof HTMLImageElement) || pointerHits.has(element)) continue;
            const rect = element.getBoundingClientRect();
            if (rect.width < MIN_IMAGE_WIDTH || rect.height < MIN_IMAGE_HEIGHT) continue;
            const style = getComputedStyle(element);
            if (style.visibility !== 'hidden' && style.display !== 'none') return element;
        }
    }
    return null;
}

/** 仅在指针落入图片可见左下角热区或已在可见控件几何范围内时显示悬浮入口，避免浏览图片主体时弹出干扰。 */
function pointerInImageCornerZone(image: HTMLImageElement, x: number, y: number, target?: EventTarget | null): boolean {
    const state = runtimeStore.states.get(image);
    if (state && target instanceof Node && (state.controls.element.contains(target) || state.controls.reader.contains(target))) return true;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return true;
    if (state && (pointInVisibleControl(state.controls.element, x, y) || pointInVisibleControl(state.controls.reader, x, y))) return true;
    const rect = image.getBoundingClientRect();
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return false;
    const {left: visibleLeft, top: visibleTop, right: visibleRight, bottom: visibleBottom} = clipVisibleRectToAncestors(image, rect);
    if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) return false;
    const visibleWidth = visibleRight - visibleLeft, visibleHeight = visibleBottom - visibleTop;
    const hotWidth = Math.min(visibleWidth, Math.max(72, Math.min(136, visibleWidth * 0.28)));
    const hotHeight = Math.min(visibleHeight, Math.max(48, Math.min(84, visibleHeight * 0.28)));
    return x >= visibleLeft && x <= visibleLeft + hotWidth && y >= visibleBottom - hotHeight && y <= visibleBottom;
}

function hasInteractiveMangaState(): boolean {
    if (!imageTranslationAllowed(true)) return false;
    for (const state of runtimeStore.activeStates) {
        if (state.manga && state.phase === 'translated' && (state.translatedImage || getOverlayHybridCompositor(state))) return true;
    }
    return false;
}

function mangaContextMenuAllowed(): boolean {
    return config.on && config.imageTranslationMangaEnabled !== false
        && (runtimeStore.mangaStatus.available || Boolean(resolveMangaSite(window.location?.href || '', config.imageTranslationMangaSites)));
}

export function contextMenuImageAllowed(): boolean {
    return config.on && config.imageTranslationContextMenuEnabled !== false
        && (!config.disableImageTranslator || mangaContextMenuAllowed());
}

export function handlePointerOver(event: PointerHitEvent): void {
    if (!event.isTrusted || event.pointerType === 'touch') return;
    const ordinaryHover = imageTranslationAllowed(false) && config.imageTranslationHoverEnabled !== false;
    if (!ordinaryHover && !hasInteractiveMangaState()) return;
    const rawImage = imageAtPointer(event);
    const image = rawImage && pointerInImageCornerZone(rawImage, event.clientX, event.clientY, event.target) ? rawImage : null;
    // 在安排计时器之前过滤；明确发起的翻译仍保留进度、取消和恢复入口。
    const existing = image && runtimeStore.states.get(image);
    const mangaActionHover = Boolean(existing?.manga && existing.phase === 'translated'
        && (existing.translatedImage || getOverlayHybridCompositor(existing)) && imageTranslationAllowed(true));
    if (!ordinaryHover) {
        clearPointerRevealTimer();
        const next = mangaActionHover ? image : null;
        if (runtimeStore.pointerImage && runtimeStore.pointerImage !== next) runtimeStore.hooks.hideImageButton(runtimeStore.pointerImage);
        runtimeStore.pointerImage = next;
        if (next && existing) {
            runtimeStore.hooks.setStateHovered(existing, true);
            updateOverlayPosition(existing);
        }
        return;
    }
    if (image && (!existing || existing.phase === 'idle') && !isImageHoverEligible(image)) {
        clearPointerRevealTimer();
        if (runtimeStore.pointerImage) runtimeStore.hooks.hideImageButton(runtimeStore.pointerImage);
        runtimeStore.pointerImage = null;
        return;
    }
    if (runtimeStore.pointerImage === image && image && (runtimeStore.pointerRevealTimer !== null || runtimeStore.states.has(image))) {
        if (runtimeStore.pointerRevealTimer !== null) runtimeStore.pointerRevealPoint = {x: event.clientX, y: event.clientY};
        else if (existing && !existing.hovered) runtimeStore.hooks.showImageButton(image);
        return;
    }
    clearPointerRevealTimer();
    if (runtimeStore.pointerImage && runtimeStore.pointerImage !== image) runtimeStore.hooks.hideImageButton(runtimeStore.pointerImage);
    runtimeStore.pointerImage = image;
    if (!image) return;
    if (runtimeStore.states.has(image)) {runtimeStore.hooks.showImageButton(image); return;}
    const source = sourceIdentity(image);
    runtimeStore.pointerRevealPoint = {x: event.clientX, y: event.clientY};
    // 同一张图片左下角停留后再显示；快速扫过或浏览图片主体时不创建 DOM、观察器或请求。
    runtimeStore.pointerRevealTimer = window.setTimeout(() => {
        const pointer = runtimeStore.pointerRevealPoint;
        runtimeStore.pointerRevealTimer = null;
        runtimeStore.pointerRevealPoint = null;
        if (runtimeStore.mounted && runtimeStore.pointerImage === image && image.isConnected && sourceIdentity(image) === source
            && config.on && !config.disableImageTranslator && config.imageTranslationHoverEnabled !== false) {
            const pointerStillInCorner = !pointer || pointerInImageCornerZone(image, pointer.x, pointer.y);
            const style = getComputedStyle(image);
            if (pointerStillInCorner && style.display !== 'none' && style.visibility !== 'hidden'
                && isImageHoverEligible(image)) runtimeStore.hooks.showImageButton(image);
        }
    }, 600);
}

export function pointerRemainsOnImage(image: HTMLImageElement, event: PointerEvent): boolean {
    const related = event.relatedTarget;
    if (!(related instanceof Node)) return false;
    if (related === runtimeStore.imageOverlayHost || Boolean(runtimeStore.imageOverlayHost?.contains(related))) return true;
    const state = runtimeStore.states.get(image);
    const compositor = state && getOverlayHybridCompositor(state);
    if (compositor && (related === compositor.host || compositor.host.contains(related))) return true;
    if (state && (state.overlay === related || state.overlay.contains(related) || state.controls.reader.contains(related))) return true;
    const sameImage = related === image || image.contains(related)
        || imageAtPointer({target: related, clientX: event.clientX, clientY: event.clientY}) === image;
    return sameImage && pointerInImageCornerZone(image, event.clientX, event.clientY, related);
}

export function handlePointerOut(event: PointerEvent): void {
    if (!event.isTrusted) return;
    if (runtimeStore.pointerImage && pointerRemainsOnImage(runtimeStore.pointerImage, event)) return;
    cancelPointerMoveFrame();
    clearPointerRevealTimer();
    if (runtimeStore.pointerImage) runtimeStore.hooks.hideImageButton(runtimeStore.pointerImage);
    runtimeStore.pointerImage = null;
}

export function handlePointerMove(event: PointerEvent): void {
    if (!event.isTrusted || event.pointerType === 'touch') return;
    const ordinaryHover = imageTranslationAllowed(false) && config.imageTranslationHoverEnabled !== false;
    if (!ordinaryHover && !hasInteractiveMangaState()) {cancelPointerMoveFrame(); return;}
    const target = event.target as Element | null;
    if (!runtimeStore.pointerImage && runtimeStore.pointerRevealTimer === null && runtimeStore.activeStates.size === 0
        && target && target.childElementCount === 0 && NON_OVERLAY_LEAF_TAGS.has(target.tagName)) return;
    runtimeStore.pendingPointerMove = {
        target: event.target,
        clientX: event.clientX,
        clientY: event.clientY,
        isTrusted: event.isTrusted,
        pointerType: event.pointerType,
    };
    if (runtimeStore.pointerMoveFrame !== null) return;
    runtimeStore.pointerMoveFrame = window.requestAnimationFrame(() => {
        runtimeStore.pointerMoveFrame = null;
        const pending = runtimeStore.pendingPointerMove;
        runtimeStore.pendingPointerMove = null;
        if (pending) handlePointerOver(pending);
    });
}

export function handleImageContextMenu(event: MouseEvent): void {
    if (!event.isTrusted) return;
    const image = contextMenuImageAllowed() ? imageAtPointer(event) : null;
    runtimeStore.contextImage = image ? {image, source: sourceIdentity(image)} : null;
}

export function clearPendingPreview(): void {
    const pending = runtimeStore.pendingPreview;
    if (!pending) return;
    runtimeStore.pendingPreview = null;
    window.clearTimeout(pending.timer);
    pending.controller.abort();
    if (pending.bitmap) {
        releaseTranslatedSurfaceResources(pending.bitmap, {
            stillReferenced: isSurfaceReferenced(pending.bitmap),
        });
    }
    syncLayoutObservation();
}

export function beginPendingPreview(
    input: Omit<PendingImagePreview, 'controller' | 'timer' | 'openingAnimations' | 'loadedImages'>,
): PendingImagePreview {
    const pending = runtimeStore.pendingPreview = {
        ...input,
        controller: new AbortController(),
        openingAnimations: new WeakSet(),
        loadedImages: new WeakSet(),
        timer: window.setTimeout(clearPendingPreview, IMAGE_PREVIEW_TIMEOUT_MS),
    };
    scheduleOverlayPositionUpdate();
    return pending;
}

export function handleImagePreviewClick(event: MouseEvent): void {
    if (!event.isTrusted || event.button !== 0) return;
    clearPendingPreview();
    if (!imageTranslationAllowed(false) || event.target === runtimeStore.imageOverlayHost
        || !Array.from(runtimeStore.activeStates).some((state) => !state.manga && state.phase === 'translated')) return;
    if (typeof window.getSelection === 'function' && window.getSelection()?.isCollapsed === false) return;
    const image = imageAtPointer(event);
    const source = image && runtimeStore.states.get(image);
    const bitmap = source?.translatedImage;
    const compositor = source && getOverlayHybridCompositor(source);
    const hasBitmap = bitmap instanceof HTMLImageElement;
    const hasHybrid = Boolean(compositor && compositor.isVisible());
    if (!source || source === runtimeStore.imagePreview?.state || source.manga || source.phase !== 'translated'
        || (!hasBitmap && !hasHybrid)
        || (source.overlay.style.display === 'none' && (!hasBitmap || !source.localBitmapHost?.isConnected || bitmap.style.visibility !== 'visible'))
        || source.resultIdentity !== configurationIdentity() || sourceIdentity(source.image) !== source.sourceIdentity) return;
    const pending = beginPendingPreview({
        sourceImage: source.image,
        lines: source.lines,
        resource: {url: source.image.currentSrc || source.image.src, width: source.image.naturalWidth, height: source.image.naturalHeight},
        existingViewers: new Set(visibleImageViewers(document)),
        revision: runtimeStore.configurationRevision,
    });
    if (hasBitmap) {
        // 点击时准备同一位图。宿主可以重排或重用缩略图节点，查看器仍只匹配点击时冻结的资源。
        void loadImage(bitmap.src, pending.controller.signal).then((prepared) => {
            if (pending !== runtimeStore.pendingPreview) return;
            pending.bitmap = prepared;
            scheduleOverlayPositionUpdate();
        }, () => {if (pending === runtimeStore.pendingPreview) clearPendingPreview();});
        return;
    }
    if (!compositor || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        clearPendingPreview();
        return;
    }
    let objectUrl: string | undefined;
    void compositor.exportCompositeBlob(pending.controller.signal)
        .then((blob) => {
            if (pending !== runtimeStore.pendingPreview) return undefined;
            objectUrl = URL.createObjectURL(blob);
            return loadImage(objectUrl, pending.controller.signal);
        })
        .then((prepared) => {
            if (!prepared) return;
            if (pending !== runtimeStore.pendingPreview) {
                URL.revokeObjectURL(objectUrl!);
                return;
            }
            pending.bitmap = prepared;
            scheduleOverlayPositionUpdate();
        }, () => {
            if (objectUrl) URL.revokeObjectURL(objectUrl);
            if (pending === runtimeStore.pendingPreview) clearPendingPreview();
        });
}

function findPreviewTarget(
    pending: PendingImagePreview,
): {viewer: HTMLElement; image: HTMLImageElement; surface: HTMLElement; rect: DOMRect} | undefined {
    let match: {viewer: HTMLElement; image: HTMLImageElement; surface: HTMLElement; rect: DOMRect} | undefined;
    for (const viewer of pending.viewer ? [pending.viewer] : visibleImageViewers(document)) {
        if (pending.existingViewers.has(viewer)) continue;
        for (const image of viewer.querySelectorAll('img')) {
            if (image === pending.sourceImage || image.closest('[data-fluent-read-ui], [hidden], [aria-hidden="true"]')
                || !samePreviewImage(pending.resource, image)) continue;
            const surface = resolveImagePresentation(image).element;
            const rect = surface.getBoundingClientRect();
            const style = getComputedStyle(surface);
            if (rect.width < MIN_IMAGE_WIDTH || rect.height < MIN_IMAGE_HEIGHT
                || style.visibility === 'hidden' || style.visibility === 'collapse') continue;
            if (match?.image === image) continue;
            if (match) return;
            match = {viewer, image, surface, rect};
        }
    }
    return match;
}

function previewOpening(pending: PendingImagePreview, surface: HTMLElement): boolean {
    let waiting = false;
    for (let element: HTMLElement | null = surface; element; element = element.parentElement) {
        for (const animation of element.getAnimations?.() || []) {
            if ((!animation.pending && animation.playState !== 'running')
                || !Number.isFinite(animation.effect?.getComputedTiming().endTime)) continue;
            waiting = true;
            if (pending.openingAnimations.has(animation)) continue;
            pending.openingAnimations.add(animation);
            const {controller} = pending;
            const recheck = () => {if (runtimeStore.pendingPreview?.controller === controller) scheduleOverlayPositionUpdate();};
            void animation.finished.then(recheck, recheck);
        }
    }
    return waiting;
}

function inheritPreviewResult(
    pending: PendingImagePreview,
    viewer: HTMLElement,
    image: HTMLImageElement,
    bitmap: HTMLImageElement,
): void {
    const existing = runtimeStore.states.get(image);
    if (existing && (existing.manga || existing.phase !== 'idle')) {clearPendingPreview(); return;}
    if (runtimeStore.imagePreview) runtimeStore.hooks.removeState(runtimeStore.imagePreview.state);
    const state = existing || runtimeStore.hooks.createState(image);
    runtimeStore.imagePreview = {
        viewer, state, resource: pending.resource, bitmap, revision: pending.revision,
        declaredSrc: image.src, variantLoading: false,
    };
    pending.bitmap = undefined;
    clearPendingPreview();
    clearHoverTimer(state);
    state.hoverEntry = false;
    state.resultIdentity = configurationIdentity();
    state.translatedImage = bitmap;
    state.lines = pending.lines;
    cacheResult(state, state.resultIdentity);
    showTranslatedImage(state);
}

export function updateImagePreview(): void {
    if (runtimeStore.imagePreview) {
        const {viewer, state} = runtimeStore.imagePreview;
        if (!isOpenImageViewer(viewer) || !viewer.contains(state.image)) runtimeStore.hooks.removeState(state);
    }
    const pending = runtimeStore.pendingPreview;
    if (!pending) return;
    if (pending.revision !== runtimeStore.configurationRevision || !imageTranslationAllowed(false)
        || (pending.viewer && !isOpenImageViewer(pending.viewer))) {clearPendingPreview(); return;}
    if (!pending.bitmap) return;
    const target = findPreviewTarget(pending);
    if (!target) {pending.settlingImage = undefined; return;}
    if (previewOpening(pending, target.surface)) return;
    const {rect, surface, viewer, image} = target;
    const visible = {
        left: Math.max(0, rect.left), top: Math.max(0, rect.top),
        right: Math.min(window.innerWidth, rect.right), bottom: Math.min(window.innerHeight, rect.bottom),
    };
    const ignorePreviewLayer = ignorePreviewInputLayer(viewer);
    const ignoreOwnedForeground = (element: Element) => {
        for (const activeState of runtimeStore.activeStates) {
            const host = getOverlayHybridCompositor(activeState)?.host;
            if (host && (element === host || host.contains(element))) return true;
        }
        return ignorePreviewLayer(element);
    };
    if (visible.right <= visible.left || visible.bottom <= visible.top
        || isImagePresentationOccluded(surface, visible, runtimeStore.imageOverlayHost, image, null, ignoreOwnedForeground)) return;
    if (!pending.loadedImages.has(image) && pending.settlingImage !== image) {
        // complete 可能先于首次 load 任务。给浏览器一帧结算，避免接管后把首次 load 当成同地址重载。
        pending.settlingImage = image;
        scheduleOverlayPositionUpdate();
        return;
    }
    inheritPreviewResult(pending, viewer, image, pending.bitmap);
}

export function scheduleOverlayPositionUpdate(scrollOnly = false): void {
    if (!runtimeStore.mounted || (runtimeStore.activeStates.size === 0 && !runtimeStore.pendingPreview)) return;
    runtimeStore.layoutRecheckPending ||= !scrollOnly;
    if (runtimeStore.positionFrame !== null) return;
    runtimeStore.positionFrame = window.requestAnimationFrame(() => {
        runtimeStore.positionFrame = null;
        const onlyScroll = !runtimeStore.layoutRecheckPending;
        runtimeStore.layoutRecheckPending = false;
        for (const state of runtimeStore.activeStates) updateOverlayPosition(state, onlyScroll);
        updateImagePreview();
    });
}

export function scheduleViewportLayout(scrollOnly: boolean): void {
    if (runtimeStore.pointerRevealTimer !== null) {
        clearPointerRevealTimer();
        runtimeStore.pointerImage = null;
    }
    scheduleOverlayPositionUpdate(scrollOnly);
}

function handleLayoutMutations(records: MutationRecord[]): void {
    if (records.length > 0 && records.every(isFluentReadUiMutationRecord)) return;
    // 资源替换必须在下一次绘制之前撤下旧译图；一般布局变化合并到一帧。
    const sourceChanged = records.some((record) => {
        if (record.type !== 'childList') return ['src', 'srcset', 'sizes', 'media', 'type'].includes(record.attributeName || '');
        if (record.removedNodes?.length !== 0 || !record.addedNodes?.length || record.addedNodes.length > 8 || record.target.nodeType !== 1) return true;
        const target = record.target as Element;
        try {
            if (target.closest('picture, head, style')) return true;
            for (const node of record.addedNodes) {
                if (node.nodeType !== 1) continue;
                const element = node as Element;
                if (element.matches('img, picture, source, style, link') || element.querySelector('img, picture, source')) {
                    return true;
                }
            }
            return false;
        } catch {
            // 宿主覆盖 DOM 方法时保守复核，不让观察回调失去布局更新。
            return true;
        }
    });
    if (sourceChanged) {
        runtimeStore.activeStates.forEach((state) => {
            if (!state.image.isConnected) runtimeStore.hooks.removeState(state);
            else runtimeStore.hooks.syncImageSource(state);
        });
        pruneDisconnectedCacheEntries();
    }
    // 无关 DOM 更新不应取消仍在指针下的图片；计时器到期时重新检查位置和资格。
    scheduleOverlayPositionUpdate();
}

/** 空闲时不接收整页变更；首个覆盖层出现时恢复观察，最后一个移除时释放。 */
export function syncLayoutObservation(): void {
    if (!runtimeStore.mounted || (runtimeStore.activeStates.size === 0 && !runtimeStore.pendingPreview)) {
        runtimeStore.layoutObserver?.disconnect();
        runtimeStore.layoutObserver = null;
        if (runtimeStore.positionFrame !== null) window.cancelAnimationFrame(runtimeStore.positionFrame);
        runtimeStore.positionFrame = null;
        runtimeStore.layoutRecheckPending = false;
        return;
    }
    if (runtimeStore.layoutObserver) return;
    runtimeStore.layoutObserver = new MutationObserver(handleLayoutMutations);
    runtimeStore.layoutObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'id', 'data-testid', 'itemprop', 'alt', 'aria-label', 'aria-hidden', 'aria-modal', 'role', 'href', 'style', 'src', 'srcset', 'sizes', 'media', 'type', 'width', 'height', 'hidden', 'open'],
        childList: true,
        subtree: true,
    });
}
