/**
 * @file src/features/image-translation/content/runtimeOverlay.ts
 * 文件职责：实现网页图片译图覆盖层、混合合成器宿主与原生局部变换参考盒的几何校准、外观同步、裁切与遮挡处理。
 * 主要内容：导出 attachHybridCompositorToOverlay、getOverlayHybridCompositor、detachLocalBitmapHost、placeLocalBitmap、hideImageOverlay、ignorePreviewInputLayer、updateBitmapAppearance 与 updateOverlayPosition。
 * 模块边界：操作 runtimeStore、覆盖层 DOM、混合合成器呈现参数与译图外观；不发起网络/翻译任务，不反向导入 runtimeCache，状态销毁和重试通过 runtimeStore.hooks 回调执行。
 */
import type {HybridCompositorHandle} from './hybridCompositor';
import {
    canShareImageOverflowClipping,
    isImagePresentationOccluded,
    presentationMatchesSource,
    resolveImagePresentation,
    resolveMangaPresentationBounds,
    surfaceStyleToBitmap,
    type ImagePresentation,
} from './presentation';
import {isImageHoverEligible} from './hoverEligibility';
import {
    CLIPPING_OVERFLOW_VALUES,
    hideOriginalImage,
    IMAGE_BITMAP_CSS,
    imageTranslationAllowed,
    MIN_IMAGE_HEIGHT,
    MIN_IMAGE_WIDTH,
    ownsHiddenImage,
    removeImageOverlayRoot,
    resolveControlTheme,
    restoreOriginalImage,
    runtimeStore,
    translatedImageMessage,
    type ImageTranslationState,
    type TranslatedSurface,
} from './runtimeState';

const BOX_SIDES = [
    ['Top', 'top'],
    ['Right', 'right'],
    ['Bottom', 'bottom'],
    ['Left', 'left'],
] as const;

const parsePx = (value?: string) => Number.parseFloat(value || '0') || 0;

const imageStyleWrites = new WeakMap<CSSStyleDeclaration, Map<string, [requested: string, serialized: string]>>();
const overlayHybridCompositors = new WeakMap<ImageTranslationState, HybridCompositorHandle>();

/** 注册或解除与状态绑定的混合合成器，供覆盖层统一驱动遮挡、裁切与外观同步。 */
export function attachHybridCompositorToOverlay(
    state: ImageTranslationState,
    handle: HybridCompositorHandle | undefined,
): void {
    const active = Boolean(handle && !handle.isDestroyed());
    if (active) overlayHybridCompositors.set(state, handle!);
    else overlayHybridCompositors.delete(state);
    state.hasHybridCompositor = active;
}

/** 读取当前仍存活且受覆盖层管理的混合合成器句柄。 */
export function getOverlayHybridCompositor(state: ImageTranslationState): HybridCompositorHandle | undefined {
    const handle = overlayHybridCompositors.get(state);
    if (!handle) return undefined;
    if (handle.isDestroyed()) {
        overlayHybridCompositors.delete(state);
        state.hasHybridCompositor = false;
        return undefined;
    }
    return handle;
}

export function detachLocalBitmapHost(state: ImageTranslationState): void {
    const host = state.localBitmapHost;
    if (!host) return;
    state.resizeObserver?.unobserve(host);
    host.remove();
    state.localBitmapHost = null;
    state.localBitmapGeometry = undefined;
}

function imageBoxMatches(box: DOMRect, rect: DOMRect): boolean {
    return Math.abs(box.left - rect.left) <= 0.5 && Math.abs(box.top - rect.top) <= 0.5
        && Math.abs(box.width - rect.width) <= 0.5 && Math.abs(box.height - rect.height) <= 0.5;
}

function updateImageStyle(style: CSSStyleDeclaration, property: string, value: string, priority = ''): void {
    value ??= '';
    const current = style.getPropertyValue(property) || '', currentPriority = style.getPropertyPriority?.(property) || '';
    if (current === value && currentPriority === priority) return;
    const previous = imageStyleWrites.get(style)?.get(property);
    // 浏览器会折叠 calc 和截断 CSS 小数；不把规范化结果误认为宿主改写，避免
    // 自有 style mutation 反复安排下一帧。宿主真正改写值或优先级时仍重新应用。
    if (previous?.[0] === value && previous[1] === current && currentPriority === priority) return;
    style.setProperty(property, value, priority);
    let writes = imageStyleWrites.get(style);
    if (!writes) imageStyleWrites.set(style, writes = new Map());
    writes.set(property, [value, style.getPropertyValue(property) || '']);
}

function hasImageLayoutTransform(style: CSSStyleDeclaration): boolean {
    return [style.transform, style.translate, style.rotate, style.scale, style.perspective].some((value) => value && value !== 'none')
        || Boolean(style.zoom && !['1', 'normal'].includes(style.zoom));
}

/** 正向二维缩放和平移仍可由现有固定层表示；旋转、镜像、斜切及透视需要原生参考盒。 */
function needsImageTransformHost(style: CSSStyleDeclaration): boolean {
    if (style.perspective && style.perspective !== 'none') return true;
    if (style.rotate && style.rotate !== 'none' && Number.parseFloat(style.rotate.split(/\s+/).at(-1)!) !== 0) return true;
    if (style.scale && style.scale !== 'none' && style.scale.split(/\s+/).some((value) => Number.parseFloat(value) <= 0)) return true;
    if (!style.transform || style.transform === 'none') return false;
    const matrix = /^matrix\(([^)]+)\)$/.exec(style.transform)?.[1].split(',').map(Number);
    return !matrix || matrix.length !== 6 || matrix.some((value) => !Number.isFinite(value))
        || matrix[0] <= 0 || matrix[3] <= 0 || Math.abs(matrix[1]) > 1e-8 || Math.abs(matrix[2]) > 1e-8;
}

/** 合成源图及其祖先的 2×2 线性变换矩阵并清零平移分量，防止宿主已定位到 rect 时二次平移。 */
function composeLinearTransformMatrix(surface: HTMLElement, style: CSSStyleDeclaration, stopAt: Element | null): string {
    let a = 1, b = 0, c = 0, d = 1;
    let hasMatrix = false;
    const chain: CSSStyleDeclaration[] = [style];
    for (let ancestor = surface.parentElement; ancestor && ancestor !== stopAt; ancestor = ancestor.parentElement) {
        chain.push(getComputedStyle(ancestor));
    }
    for (let i = chain.length - 1; i >= 0; i -= 1) {
        const raw = chain[i].transform;
        if (!raw || raw === 'none') continue;
        const parsed = /^matrix\(([^)]+)\)$/.exec(raw)?.[1].split(',').map(Number);
        if (!parsed || parsed.length !== 6 || parsed.some((value) => !Number.isFinite(value))) {
            return style.transform && style.transform !== 'none' ? style.transform : raw;
        }
        const [ma, mb, mc, md] = parsed;
        const na = a * ma + c * mb;
        const nb = b * ma + d * mb;
        const nc = a * mc + c * md;
        const nd = b * mc + d * md;
        a = na; b = nb; c = nc; d = nd;
        hasMatrix = true;
    }
    return hasMatrix ? `matrix(${a}, ${b}, ${c}, ${d}, 0, 0)` : (style.transform === 'none' ? '' : style.transform || '');
}

function imageComputedStyleMap(surface: HTMLElement): {get(property: string): unknown} | undefined {
    return (surface as HTMLElement & {computedStyleMap?: () => {get(property: string): unknown}}).computedStyleMap?.();
}

function imageBorderWidth(value: string, scale: number, local: boolean): string {
    const width = (Number.parseFloat(value) || 0) * scale;
    // CSSOM 会截断已经量化的 zoom 边框小数；千分之一 CSS 像素防止二次向下量化，
    // 不改变可见边框宽度，零宽边框保持为零。
    return `${width + (local && width > 0 ? 0.001 : 0)}px`;
}

/** offsetParent 在不同 zoom 层可能不等于绝对定位包含块；只在失配时校准，最多两轮。 */
function alignTransformedImageHost(host: HTMLElement, rect: DOMRect): boolean {
    const style = host.style;
    for (let attempt = 0; attempt < 2; attempt++) {
        const current = host.getBoundingClientRect();
        if (imageBoxMatches(current, rect)) return true;
        const left = Number.parseFloat(style.left), top = Number.parseFloat(style.top);
        updateImageStyle(style, 'left', `${left + 1}px`, 'important');
        const x = host.getBoundingClientRect();
        updateImageStyle(style, 'left', `${left}px`, 'important');
        updateImageStyle(style, 'top', `${top + 1}px`, 'important');
        const y = host.getBoundingClientRect();
        updateImageStyle(style, 'top', `${top}px`, 'important');
        const a = x.left - current.left, b = y.left - current.left, c = x.top - current.top, d = y.top - current.top;
        const determinant = a * d - b * c;
        if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-8) return false;
        const dx = rect.left - current.left, dy = rect.top - current.top;
        const nextLeft = left + (d * dx - b * dy) / determinant, nextTop = top + (a * dy - c * dx) / determinant;
        if (!Number.isFinite(nextLeft) || !Number.isFinite(nextTop)) return false;
        updateImageStyle(style, 'left', `${nextLeft}px`, 'important');
        updateImageStyle(style, 'top', `${nextTop}px`, 'important');
    }
    return imageBoxMatches(host.getBoundingClientRect(), rect);
}

function applyTransformedLocalHostStyle(
    state: ImageTranslationState,
    hostStyle: CSSStyleDeclaration,
    surface: HTMLElement,
    style: CSSStyleDeclaration,
    transformOrigin: string,
    geometry: string,
    existing: HTMLDivElement | null | undefined,
): void {
    const edges = (axis: 'width' | 'height') => (axis === 'width' ? ['Left', 'Right'] : ['Top', 'Bottom'])
        .reduce((sum, side) => sum + (Number.parseFloat(style[`padding${side}` as keyof CSSStyleDeclaration] as string) || 0)
            + (Number.parseFloat(style[`border${side}Width` as keyof CSSStyleDeclaration] as string) || 0), 0);
    const width = Number.parseFloat(style.width), height = Number.parseFloat(style.height);
    const boxWidth = Number.isFinite(width) ? width + (style.boxSizing === 'border-box' ? 0 : edges('width')) : surface.offsetWidth;
    const boxHeight = Number.isFinite(height) ? height + (style.boxSizing === 'border-box' ? 0 : edges('height')) : surface.offsetHeight;
    if (!existing || state.localBitmapGeometry !== geometry) {
        updateImageStyle(hostStyle, 'inset', 'auto', 'important');
        updateImageStyle(hostStyle, 'left', `${surface.offsetLeft}px`, 'important');
        updateImageStyle(hostStyle, 'top', `${surface.offsetTop}px`, 'important');
    }
    updateImageStyle(hostStyle, 'width', `${boxWidth}px`, 'important');
    updateImageStyle(hostStyle, 'height', `${boxHeight}px`, 'important');
    updateImageStyle(hostStyle, 'box-sizing', 'border-box', 'important');
    for (const side of ['Top', 'Right', 'Bottom', 'Left'] as const) {
        updateImageStyle(hostStyle, `padding-${side.toLowerCase()}`, style[`padding${side}`] || '0px', 'important');
        const borderWidth = imageBorderWidth(style[`border${side}Width`], 1, true);
        updateImageStyle(hostStyle, `border-${side.toLowerCase()}`, `${borderWidth} solid transparent`, 'important');
    }
    for (const property of ['transform', 'translate', 'rotate', 'scale', 'transform-box', 'backface-visibility', 'zoom']) {
        updateImageStyle(hostStyle, property, style.getPropertyValue(property), 'important');
    }
    updateImageStyle(hostStyle, 'transform-origin', transformOrigin, 'important');
    // host 的边框和内边距只建立与源图相同的变换参考盒，实际像素由位图绘制一次。
    updateImageStyle(hostStyle, '--fluent-read-bitmap-inset', `${-(Number.parseFloat(style.borderTopWidth) || 0)}px auto auto ${-(Number.parseFloat(style.borderLeftWidth) || 0)}px`);
    updateImageStyle(hostStyle, '--fluent-read-bitmap-width', `${boxWidth}px`);
    updateImageStyle(hostStyle, '--fluent-read-bitmap-height', `${boxHeight}px`);
}

function placeLocalBitmap(
    state: ImageTranslationState,
    surface: HTMLElement,
    rect: DOMRect,
    style: CSSStyleDeclaration,
    bitmap: TranslatedSurface,
    transformed = false,
): boolean {
    const parent = surface.parentElement;
    const offsetParent = surface.offsetParent;
    // 只复用宿主已建立的定位容器；不修改原图或父容器的定位方式。
    const eligible = !state.manga && parent && parent.tagName !== 'PICTURE' && offsetParent && (transformed || offsetParent === parent)
        && style.position !== 'fixed' && style.position !== 'sticky'
        && (style.position !== 'static' || !style.zIndex || style.zIndex === 'auto')
        && (!transformed || canShareImageOverflowClipping(surface, offsetParent));
    if (state.localBitmapHost && (!eligible || state.localBitmapHost.previousElementSibling !== surface)) {
        detachLocalBitmapHost(state);
        state.overlay.prepend(bitmap);
    }
    if (!eligible) return false;
    const existing = state.localBitmapHost;
    if (existing && !transformed) {
        if (existing.style.getPropertyValue('--fluent-read-bitmap-width')) {
            detachLocalBitmapHost(state);
            state.overlay.prepend(bitmap);
            return false;
        }
        updateImageStyle(existing.style, 'inset', '0', 'important');
        updateImageStyle(existing.style, 'z-index', style.zIndex || 'auto', 'important');
        const aligned = existing.parentElement === parent && existing.offsetParent === offsetParent
            && imageBoxMatches(existing.getBoundingClientRect(), rect);
        if (!aligned || !imageBoxMatches(surface.getBoundingClientRect(), rect)) {
            detachLocalBitmapHost(state);
            state.overlay.prepend(bitmap);
            return false;
        }
        return true;
    }
    // Chromium 的 resolved transform-origin 会按 border-box 折算百分比，即使实际
    // transform-box 是 content-box。Typed OM 保留百分比/长度语义，缺失时仍复核实际盒子。
    const typedStyle = imageComputedStyleMap(surface);
    const transformOrigin = String(typedStyle?.get('transform-origin') || style.transformOrigin || '');
    const geometry = JSON.stringify([
        transformed, style.position, style.zIndex, surface.offsetLeft, surface.offsetTop,
        style.width, style.height, style.boxSizing, rect.width, rect.height, parent.offsetWidth, parent.offsetHeight,
        ...BOX_SIDES.flatMap(([side]) => [style[`padding${side}` as keyof CSSStyleDeclaration], style[`border${side}Width` as keyof CSSStyleDeclaration]]),
        style.transform, style.translate, style.rotate, style.scale, transformOrigin, style.transformBox, style.zoom,
    ]);
    const failed = state.localBitmapFailure;
    if (!existing && failed?.parent === parent && failed.offsetParent === offsetParent && failed.geometry === geometry) return false;
    state.localBitmapFailure = {parent, offsetParent, geometry};
    const host = existing || document.createElement('div');
    const hostStyle = host.style;
    if (!existing) {
        host.dataset.fluentReadUi = 'image-translation-bitmap';
        hostStyle.cssText = 'all: initial !important; position: absolute !important; display: block !important; pointer-events: none !important';
    }
    if (transformed) {
        applyTransformedLocalHostStyle(state, hostStyle, surface, style, transformOrigin, geometry, existing);
    } else {
        updateImageStyle(hostStyle, 'inset', '0', 'important');
    }
    // 与原显示面共用层级及相邻绘制顺序，避免落到原图下面的宿主遮片之后。
    updateImageStyle(hostStyle, 'z-index', style.zIndex || 'auto', 'important');
    if (!existing) surface.after(host);
    const aligned = transformed
        ? alignTransformedImageHost(host, rect)
        : host.parentElement === parent && host.offsetParent === offsetParent && imageBoxMatches(host.getBoundingClientRect(), rect);
    if (!aligned || !imageBoxMatches(surface.getBoundingClientRect(), rect)) {
        if (existing) {detachLocalBitmapHost(state); state.overlay.prepend(bitmap);}
        else host.remove();
        return false;
    }
    state.localBitmapFailure = undefined;
    state.localBitmapGeometry = geometry;
    if (existing) return true;
    const sheet = document.createElement('style');
    sheet.textContent = IMAGE_BITMAP_CSS;
    host.attachShadow({mode: 'closed'}).append(sheet, bitmap);
    state.localBitmapHost = host;
    state.resizeObserver?.observe(host);
    return true;
}

export type SingleImageErrorLayout = 'wide' | 'compact' | 'popover';
export interface ErrorPopoverPlacement {
    placement: 'bottom' | 'top' | 'right' | 'left';
    left: number;
    top?: number;
    bottom?: number;
}

export function resolveSingleImageErrorLayout(visibleWidth: number, visibleHeight: number): SingleImageErrorLayout {
    if (visibleWidth < 220 || visibleHeight < 88) return 'popover';
    if (visibleWidth < 380) return 'compact';
    return 'wide';
}

export function computeErrorPopoverPlacement(
    bounds: {left: number; top: number; right: number; bottom: number},
    viewport: {width: number; height: number},
    popoverSize: {width: number; height: number},
): ErrorPopoverPlacement {
    const gap = 8;
    const margin = 8;
    const clampX = (x: number) => Math.max(margin, Math.min(viewport.width - margin - popoverSize.width, x));
    const clampY = (y: number) => Math.max(margin, Math.min(viewport.height - margin - popoverSize.height, y));
    const centeredX = clampX((bounds.left + bounds.right - popoverSize.width) / 2);
    const centeredY = clampY((bounds.top + bounds.bottom - popoverSize.height) / 2);
    if (bounds.bottom + gap + popoverSize.height <= viewport.height - margin) {
        return {placement: 'bottom', left: centeredX, top: bounds.bottom + gap};
    }
    if (bounds.top - gap - popoverSize.height >= margin) {
        return {placement: 'top', left: centeredX, bottom: viewport.height - (bounds.top - gap)};
    }
    if (bounds.right + gap + popoverSize.width <= viewport.width - margin) {
        return {placement: 'right', left: bounds.right + gap, top: centeredY};
    }
    if (bounds.left - gap - popoverSize.width >= margin) {
        return {placement: 'left', left: bounds.left - gap - popoverSize.width, top: centeredY};
    }
    return {placement: 'bottom', left: centeredX, top: clampY(bounds.bottom + gap)};
}

export function hideImageOverlay(state: ImageTranslationState, keepLocal = false): void {
    updateImageStyle(state.overlay.style, 'display', 'none');
    if (state.controls.feedback.parentElement !== state.overlay) {
        updateImageStyle(state.controls.feedback.style, 'display', 'none');
    }
    if (keepLocal) return;
    getOverlayHybridCompositor(state)?.setVisible(false);
    if (state.localBitmapHost && state.translatedImage) updateImageStyle(state.translatedImage.style, 'visibility', 'hidden');
    restoreOriginalImage(state);
}

export function ignorePreviewInputLayer(viewer: HTMLElement): (element: Element) => boolean {
    const inspected = new Map<Element, boolean>();
    return (element) => {
        if (element.tagName !== 'DIV' || element.childElementCount || element.textContent?.trim() || !viewer.contains(element)) return false;
        const known = inspected.get(element);
        if (known !== undefined) return known;
        const style = getComputedStyle(element);
        const emptyContent = (content: string) => !content || content === 'none' || content === 'normal';
        const noPaint = (style.position === 'absolute' || style.position === 'fixed')
            && (style.backgroundColor === 'transparent' || style.backgroundColor === 'rgba(0, 0, 0, 0)')
            && [style.backgroundImage, style.boxShadow, style.filter, style.backdropFilter].every((value) => !value || value === 'none')
            && [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth, style.outlineWidth]
                .every((value) => !Number.parseFloat(value))
            && emptyContent(style.content)
            && ['::before', '::after'].every((pseudo) => emptyContent(getComputedStyle(element, pseudo).content));
        inspected.set(element, noPaint);
        return noPaint;
    };
}

function updateBitmapAppearance(
    bitmap: TranslatedSurface,
    presentation: ImagePresentation,
    style: CSSStyleDeclaration,
    opacity: number,
    scaleX = 1,
    scaleY = 1,
    local = false,
): void {
    const bitmapStyle = bitmap.style;
    const fitting = presentation.kind === 'background'
        ? surfaceStyleToBitmap(style)
        : {objectFit: style.objectFit || 'fill', objectPosition: style.objectPosition || '50% 50%'};
    updateImageStyle(bitmapStyle, 'object-fit', fitting.objectFit);
    updateImageStyle(bitmapStyle, 'object-position', fitting.objectPosition);
    updateImageStyle(bitmapStyle, 'border-radius', style.borderRadius);
    updateImageStyle(bitmapStyle, 'clip-path', style.clipPath);
    updateImageStyle(bitmapStyle, 'image-rendering', style.imageRendering);
    updateImageStyle(bitmapStyle, 'background-color', style.backgroundColor);
    updateImageStyle(bitmapStyle, 'opacity', String(opacity));
    updateImageStyle(bitmapStyle, 'filter', style.filter);
    for (const [side, property] of BOX_SIDES) {
        const scale = side === 'Left' || side === 'Right' ? scaleX : scaleY;
        updateImageStyle(bitmapStyle, `padding-${property}`, `${(Number.parseFloat(style[`padding${side}`]) || 0) * scale}px`);
        updateImageStyle(bitmapStyle, `border-${property}-width`, imageBorderWidth(style[`border${side}Width`], scale, local));
        updateImageStyle(bitmapStyle, `border-${property}-style`, style[`border${side}Style`]);
        updateImageStyle(bitmapStyle, `border-${property}-color`, style[`border${side}Color`]);
    }
}

interface OverlayMetrics {
    left: number;
    top: number;
    right: number;
    bottom: number;
    sourceOpacity: number;
    opacity: number;
    transformed: boolean;
    requiresTransformHost: boolean;
}

export function clipVisibleRectToAncestors(
    element: HTMLElement,
    rect: DOMRect,
    onAncestorStyle?: (style: CSSStyleDeclaration) => void,
): {left: number; top: number; right: number; bottom: number} {
    let left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    let right = Math.min(window.innerWidth, rect.right), bottom = Math.min(window.innerHeight, rect.bottom);
    let rootStyle: CSSStyleDeclaration | undefined;
    for (let ancestor = element.parentElement; ancestor && right > left && bottom > top; ancestor = ancestor.parentElement) {
        const isRoot = ancestor === document.documentElement;
        if (!onAncestorStyle && (isRoot || ancestor === document.scrollingElement)) continue;
        const ancestorStyle = isRoot && rootStyle ? rootStyle : getComputedStyle(ancestor);
        onAncestorStyle?.(ancestorStyle);
        // 根节点的 overflow 作用于视口，其 rect 会随整页滚动移走，不能再次作为普通容器裁切。
        // body 在 quirks 模式或根 overflow 为 visible 时也可能把滚动交给视口。
        if (isRoot || ancestor === document.scrollingElement) continue;
        if (ancestor === document.body) {
            rootStyle = getComputedStyle(document.documentElement);
            if (rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible') continue;
        }
        const clipsX = CLIPPING_OVERFLOW_VALUES.has(ancestorStyle.overflowX);
        const clipsY = CLIPPING_OVERFLOW_VALUES.has(ancestorStyle.overflowY);
        if (!clipsX && !clipsY) continue;
        const clip = ancestor.getBoundingClientRect();
        const scaleX = ancestor.offsetWidth ? clip.width / ancestor.offsetWidth : 1;
        const scaleY = ancestor.offsetHeight ? clip.height / ancestor.offsetHeight : 1;
        if (clipsX) {
            const clipLeft = clip.left + ancestor.clientLeft * scaleX;
            left = Math.max(left, clipLeft);
            right = Math.min(right, clipLeft + ancestor.clientWidth * scaleX);
        }
        if (clipsY) {
            const clipTop = clip.top + ancestor.clientTop * scaleY;
            top = Math.max(top, clipTop);
            bottom = Math.min(bottom, clipTop + ancestor.clientHeight * scaleY);
        }
    }
    return {left, top, right, bottom};
}

function computeOverlayMetrics(
    state: ImageTranslationState,
    surface: HTMLElement,
    rect: DOMRect,
    style: CSSStyleDeclaration,
): OverlayMetrics {
    const sourceOpacity = Number.parseFloat(state.sourceStyleLease?.computedOpacity || style.opacity || '1');
    let opacity = sourceOpacity;
    let transformed = !state.manga && hasImageLayoutTransform(style);
    let requiresTransformHost = !state.manga && needsImageTransformHost(style);
    const {left, top, right, bottom} = clipVisibleRectToAncestors(surface, rect, (ancestorStyle) => {
        transformed ||= !state.manga && hasImageLayoutTransform(ancestorStyle);
        requiresTransformHost ||= !state.manga && needsImageTransformHost(ancestorStyle);
        opacity *= Number.parseFloat(ancestorStyle.opacity || '1');
    });
    return {left, top, right, bottom, sourceOpacity, opacity, transformed, requiresTransformHost};
}

function applyVisibleOverlayAndBitmap(
    state: ImageTranslationState,
    surface: HTMLElement,
    rect: DOMRect,
    style: CSSStyleDeclaration,
    bounds: {left: number; top: number; right: number; bottom: number},
    metrics: OverlayMetrics,
    bitmap: TranslatedSurface | null,
    mangaEdgeClipped: boolean,
): void {
    const {left, top, right, bottom} = bounds;
    const overlayStyle = state.overlay.style, controlStyle = state.controls.element.style, feedback = state.controls.feedback;
    const feedbackStyle = feedback.style;
    updateImageStyle(overlayStyle, 'display', 'block');
    // 有 transform 的原生模态框会为 fixed 译层建立局部坐标系。
    const localHost = runtimeStore.imageOverlayHost?.parentElement !== document.documentElement ? runtimeStore.imageOverlayHost : null;
    const hostRect = localHost?.getBoundingClientRect();
    const hostScaleX = (hostRect && localHost?.offsetWidth && hostRect.width / localHost.offsetWidth) || 1;
    const hostScaleY = (hostRect && localHost?.offsetHeight && hostRect.height / localHost.offsetHeight) || 1;
    updateImageStyle(overlayStyle, 'left', `${(rect.left - (hostRect?.left ?? 0)) / hostScaleX}px`);
    updateImageStyle(overlayStyle, 'top', `${(rect.top - (hostRect?.top ?? 0)) / hostScaleY}px`);
    updateImageStyle(overlayStyle, 'width', `${rect.width / hostScaleX}px`);
    updateImageStyle(overlayStyle, 'height', `${rect.height / hostScaleY}px`);
    updateImageStyle(overlayStyle, 'clip-path', `inset(${(top - rect.top) / hostScaleY}px ${(rect.right - right) / hostScaleX}px ${(rect.bottom - bottom) / hostScaleY}px ${(left - rect.left) / hostScaleX}px)`);
    updateImageStyle(controlStyle, 'left', `${(left - rect.left + 8) / hostScaleX}px`, 'important');
    updateImageStyle(controlStyle, 'bottom', `${(rect.bottom - bottom + 8) / hostScaleY}px`, 'important');
    const edgeFeedback = (state.manga && (state.phase === 'loading' || state.phase === 'error')) || feedback.dataset.warning === 'true';
    const bottomFeedback = !state.manga && state.phase === 'error' && feedback.dataset.warning !== 'true';
    if (bottomFeedback) {
        const layout = resolveSingleImageErrorLayout(right - left, bottom - top);
        state.controls.setErrorLayout(layout);
        if (layout === 'popover') {
            const root = runtimeStore.hooks.ensureImageOverlayRoot();
            if (feedback.parentElement !== root) root.append(feedback);
            updateImageStyle(feedbackStyle, 'display', '');
            updateImageStyle(state.controls.errorBadge.style, 'left', `${(left - rect.left + 8) / hostScaleX}px`);
            updateImageStyle(state.controls.errorBadge.style, 'bottom', `${(rect.bottom - bottom + 8) / hostScaleY}px`);
            const hostLeft = hostRect?.left ?? 0, hostTop = hostRect?.top ?? 0;
            const viewportW = (hostRect ? hostRect.width : window.innerWidth) / hostScaleX;
            const viewportH = (hostRect ? hostRect.height : window.innerHeight) / hostScaleY;
            const popoverW = Math.min(312, Math.max(200, viewportW - 16));
            const popoverH = feedback.offsetHeight || 96;
            const placed = computeErrorPopoverPlacement(
                {
                    left: (left - hostLeft) / hostScaleX,
                    top: (top - hostTop) / hostScaleY,
                    right: (right - hostLeft) / hostScaleX,
                    bottom: (bottom - hostTop) / hostScaleY,
                },
                {width: viewportW, height: viewportH},
                {width: popoverW, height: popoverH},
            );
            feedback.dataset.placement = placed.placement;
            updateImageStyle(feedbackStyle, 'left', `${placed.left}px`);
            updateImageStyle(feedbackStyle, 'top', placed.top !== undefined ? `${placed.top}px` : '');
            updateImageStyle(feedbackStyle, 'bottom', placed.bottom !== undefined ? `${placed.bottom}px` : '');
            updateImageStyle(feedbackStyle, 'max-width', `${popoverW}px`);
            updateImageStyle(feedbackStyle, 'max-height', `${Math.max(0, viewportH - 16)}px`);
        } else {
            if (feedback.parentElement !== state.overlay) state.overlay.insertBefore(feedback, state.controls.element);
            updateImageStyle(feedbackStyle, 'display', '');
            delete feedback.dataset.placement;
            updateImageStyle(feedbackStyle, 'left', `${((left + right) / 2 - rect.left) / hostScaleX}px`);
            updateImageStyle(feedbackStyle, 'top', '');
            updateImageStyle(feedbackStyle, 'bottom', `${(rect.bottom - bottom + 10) / hostScaleY}px`);
            updateImageStyle(feedbackStyle, 'max-height', `${Math.max(0, bottom - top - 16) / hostScaleY}px`);
            updateImageStyle(feedbackStyle, 'max-width', `${Math.max(0, right - left - 16) / hostScaleX}px`);
        }
    } else {
        state.controls.setErrorLayout(null);
        if (feedback.parentElement !== state.overlay) state.overlay.insertBefore(feedback, state.controls.element);
        updateImageStyle(feedbackStyle, 'display', '');
        updateImageStyle(feedbackStyle, 'left', `${(edgeFeedback ? left - rect.left + 8 : (left + right) / 2 - rect.left) / hostScaleX}px`);
        updateImageStyle(feedbackStyle, 'top', `${(edgeFeedback ? top - rect.top + 8 : (top + bottom) / 2 - rect.top) / hostScaleY}px`);
        updateImageStyle(feedbackStyle, 'bottom', '');
        updateImageStyle(feedbackStyle, 'max-height', `${Math.max(0, bottom - top - 16) / hostScaleY}px`);
        updateImageStyle(feedbackStyle, 'max-width', `${Math.max(0, right - left - 16) / hostScaleX}px`);
    }
    const compositor = state.phase === 'translated' ? getOverlayHybridCompositor(state) : undefined;
    if (compositor) {
        const peeking = (state.manga && (runtimeStore.mangaPeekingOriginal || state.mangaOriginalShown))
            || (!state.manga && state.peekingOriginal);
        const fitting = state.presentation.kind === 'background'
            ? surfaceStyleToBitmap(style)
            : {objectFit: style.objectFit || 'fill', objectPosition: style.objectPosition || '50% 50%'};
        const scaleX = surface.offsetWidth ? rect.width / surface.offsetWidth / hostScaleX : 1;
        const scaleY = surface.offsetHeight ? rect.height / surface.offsetHeight / hostScaleY : 1;
        const useTransformStage = metrics.requiresTransformHost && surface.offsetWidth > 0 && surface.offsetHeight > 0;
        const container = localHost?.parentElement ?? document.documentElement;
        const clipPath = `inset(${(top - rect.top) / hostScaleY}px ${(rect.right - right) / hostScaleX}px ${(rect.bottom - bottom) / hostScaleY}px ${(left - rect.left) / hostScaleX}px)`;
        compositor.syncPresentation({
            visible: !peeking && !mangaEdgeClipped,
            left: (rect.left - (hostRect?.left ?? 0)) / hostScaleX,
            top: (rect.top - (hostRect?.top ?? 0)) / hostScaleY,
            width: rect.width / hostScaleX,
            height: rect.height / hostScaleY,
            clipPath,
            opacity: metrics.opacity,
            borderRadius: style.borderRadius || '0px',
            filter: style.filter || 'none',
            imageClipPath: style.clipPath || 'none',
            transform: useTransformStage ? composeLinearTransformMatrix(surface, style, container) : '',
            transformOrigin: useTransformStage ? style.transformOrigin || '' : '',
            translate: '',
            rotate: useTransformStage ? style.getPropertyValue('rotate') : '',
            scale: useTransformStage ? style.getPropertyValue('scale') : '',
            stageWidth: useTransformStage ? surface.offsetWidth : 0,
            stageHeight: useTransformStage ? surface.offsetHeight : 0,
            objectFit: fitting.objectFit,
            objectPosition: fitting.objectPosition,
            paddingTop: parsePx(style.paddingTop),
            paddingRight: parsePx(style.paddingRight),
            paddingBottom: parsePx(style.paddingBottom),
            paddingLeft: parsePx(style.paddingLeft),
            borderTop: parsePx(style.borderTopWidth),
            borderRight: parsePx(style.borderRightWidth),
            borderBottom: parsePx(style.borderBottomWidth),
            borderLeft: parsePx(style.borderLeftWidth),
            scaleX,
            scaleY,
            theme: resolveControlTheme(),
            container,
            insideLink: Boolean(state.image.closest?.('a[href]')),
        });
    }
    if (!bitmap) return;
    if ((state.manga && (runtimeStore.mangaPeekingOriginal || state.mangaOriginalShown)) || (!state.manga && state.peekingOriginal)) {
        updateImageStyle(bitmap.style, 'visibility', 'hidden');
        restoreOriginalImage(state);
        return;
    }
    const localBitmap = placeLocalBitmap(state, surface, rect, style, bitmap, metrics.transformed);
    const layoutFallback = metrics.requiresTransformHost && !localBitmap;
    if (Boolean(state.layoutFallback) !== layoutFallback) {
        state.layoutFallback = layoutFallback;
        runtimeStore.hooks.setButtonState(state, 'translated', translatedImageMessage(state));
    }
    if (layoutFallback) {
        // 无法证明变换参考盒一致时保留原图，文字面板仍可阅读完整译文。
        updateImageStyle(bitmap.style, 'visibility', 'hidden');
        restoreOriginalImage(state);
        return;
    }
    const scaleX = !localBitmap && surface.offsetWidth ? rect.width / surface.offsetWidth / hostScaleX : 1;
    const scaleY = !localBitmap && surface.offsetHeight ? rect.height / surface.offsetHeight / hostScaleY : 1;
    // 原生 replaced element 负责 object-fit 与 object-position。就地挂载时祖先的透明度、缩放与裁切由浏览器应用。
    updateBitmapAppearance(bitmap, state.presentation, style, localBitmap ? metrics.sourceOpacity : metrics.opacity, scaleX, scaleY, localBitmap);
    updateImageStyle(bitmap.style, 'visibility', 'visible');
    // 先挂载并布置已解码的译图，再在同一帧交接显示权；加载和不可见状态不隐藏原图。
    if (localHost && !localBitmap) {
        const rendered = state.overlay.getBoundingClientRect();
        if (Math.abs(rendered.left - rect.left) > 1 || Math.abs(rendered.top - rect.top) > 1
            || Math.abs(rendered.width - rect.width) > 1 || Math.abs(rendered.height - rect.height) > 1) {
            hideImageOverlay(state);
            return;
        }
    }
    if (!localBitmap && mangaEdgeClipped) restoreOriginalImage(state);
    else if (bitmap.isConnected && state.overlay.isConnected) hideOriginalImage(state);
}

export function updateOverlayPosition(state: ImageTranslationState, scrollOnly = false): void {
    if (!state.image.isConnected) {runtimeStore.hooks.removeState(state); return;}
    if (runtimeStore.imageOverlayHost && !runtimeStore.imageOverlayHost.isConnected && ++runtimeStore.overlayRecoveryAttempts > 2) {
        // 宿主持续拒绝覆盖层时停止自动重挂，恢复原图并释放观察器；下次主动悬停可重试。
        Array.from(runtimeStore.activeStates).forEach((active) => runtimeStore.hooks.removeState(active));
        removeImageOverlayRoot();
        return;
    }
    const previousSurface = state.presentation.element;
    const scrollRect = scrollOnly && previousSurface.isConnected ? previousSurface.getBoundingClientRect() : null;
    if (scrollRect && (scrollRect.right <= 0 || scrollRect.bottom <= 0 || scrollRect.left >= window.innerWidth || scrollRect.top >= window.innerHeight)) {
        // 已在原图容器内的译图由浏览器一起裁切，滚回视口前无需恢复原图或重写样式。
        const host = state.localBitmapHost;
        const keepLocal = Boolean(host?.isConnected && host.parentElement === previousSurface.parentElement
            && state.phase === 'translated' && scrollRect.width >= MIN_IMAGE_WIDTH && scrollRect.height >= MIN_IMAGE_HEIGHT
            && imageTranslationAllowed(false));
        hideImageOverlay(state, keepLocal);
        return;
    }
    runtimeStore.hooks.ensureImageOverlayRoot();
    const theme = resolveControlTheme();
    if (state.controls.reader.dataset.theme !== theme) state.controls.reader.dataset.theme = theme;
    if (state.controls.element.dataset.theme !== theme) state.controls.element.dataset.theme = theme;
    if (state.controls.feedback.dataset.theme !== theme) state.controls.feedback.dataset.theme = theme;
    if (state.controls.errorBadge.dataset.theme !== theme) state.controls.errorBadge.dataset.theme = theme;
    runtimeStore.hooks.syncImageSource(state);
    if (!presentationMatchesSource(state.image, state.presentation)) runtimeStore.hooks.invalidateSource(state);
    if (state.hoverEntry && state.phase === 'idle' && !isImageHoverEligible(state.image)) {runtimeStore.hooks.removeState(state); return;}
    if (state.sourceStyleLease && !ownsHiddenImage(state)) {
        // 宿主重新设置 opacity 后不继续覆盖它；恢复显示权，并保留宿主刚写入的样式。
        runtimeStore.hooks.restoreImageTranslation(state);
        return;
    }
    if (!state.sourceStyleLease) runtimeStore.hooks.setPresentation(state, resolveImagePresentation(state.image));
    const surface = state.presentation.element;
    if (!surface.isConnected) {runtimeStore.hooks.invalidateSource(state); return;}
    const rect = surface === previousSurface && scrollRect ? scrollRect : surface.getBoundingClientRect();
    const style = getComputedStyle(surface);
    const metrics = computeOverlayMetrics(state, surface, rect, style);
    let {left, top, right, bottom} = metrics;
    const usable = imageTranslationAllowed(state.manga === true)
        && rect.width >= MIN_IMAGE_WIDTH && rect.height >= MIN_IMAGE_HEIGHT
        && style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.display !== 'none' && metrics.opacity > 0;
    const visible = usable && right > left && bottom > top;
    const ignoreForeground = runtimeStore.imagePreview?.state === state ? ignorePreviewInputLayer(runtimeStore.imagePreview.viewer) : undefined;
    const compositorHost = getOverlayHybridCompositor(state)?.host ?? null;
    let occluded = false, mangaEdgeClipped = false;
    if (visible) {
        if (state.manga) {
            const adjusted = resolveMangaPresentationBounds(surface, {left, top, right, bottom}, runtimeStore.imageOverlayHost, state.image, null, compositorHost);
            if (adjusted) {mangaEdgeClipped = adjusted.top !== top || adjusted.bottom !== bottom; ({left, top, right, bottom} = adjusted);}
            else occluded = true;
        } else {
            occluded = isImagePresentationOccluded(surface, {left, top, right, bottom}, runtimeStore.imageOverlayHost, state.image, null, ignoreForeground,
                metrics.transformed && style.pointerEvents !== 'none', compositorHost);
        }
    }
    const bitmap = state.phase === 'translated' ? state.translatedImage : null;
    if (!visible || occluded) {
        // 非滚动帧仍复核离屏局部译图的盒子和样式。真正遮挡或失配时归还原图。
        // 变换后的外接框角点不一定落在图内。已验证的相邻译图保留原生堆叠和裁切，
        // 即使操作条因命中测试隐藏，也不会借固定层盖住宿主菜单或丢失图片。
        const keepLocal = Boolean((!occluded || metrics.transformed) && usable && bitmap && (state.localBitmapHost || (metrics.transformed && visible))
            && placeLocalBitmap(state, surface, rect, style, bitmap, metrics.transformed));
        hideImageOverlay(state, keepLocal);
        if (keepLocal && bitmap) {
            if (state.layoutFallback) {
                state.layoutFallback = false;
                runtimeStore.hooks.setButtonState(state, 'translated', translatedImageMessage(state));
            }
            updateBitmapAppearance(bitmap, state.presentation, style, metrics.sourceOpacity, 1, 1, true);
            updateImageStyle(bitmap.style, 'visibility', 'visible');
            hideOriginalImage(state);
        }
        if (occluded) state.controls.hideReader();
        return;
    }
    applyVisibleOverlayAndBitmap(state, surface, rect, style, {left, top, right, bottom}, metrics, bitmap, mangaEdgeClipped);
}
