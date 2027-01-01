/**
 * @file src/features/image-translation/content/hybridCompositor.ts
 * 文件职责：在宿主图片上方挂载隔离的 Shadow DOM 与原生设备像素比画布合成层，按分层渲染计划实时绘制矢量擦除、高亮保留、纹理补丁与清晰译文。
 * 主要内容：提供 createHybridCompositor 挂载句柄与 computeImageContentRect 几何映射，支持 devicePixelRatio 变化监听与 Backing Store 自适应重绘、object-fit/object-position/padding/border 精确内容盒映射、通过 syncPresentation 承接 runtimeOverlay 的遮挡隐藏/祖先 overflow clip-path/border-radius/opacity/filter/CSS transform 同步、与 renderPlan/textBlockDraw 一致的文本居中与高亮顶对齐及细描边绘制、通过 createImageBitmap(blob) 解码局部纹理补丁、防泄漏位图替换与取消、零开销 setVisible/showOriginal 原译瞬间切换、尊重 <a><img></a> 点击穿透的缩放命中层与不被 overflow:hidden 裁切的原文悬浮提示，以及 currentSrc 监控（无整页 MutationObserver）与导出委托。
 * 模块边界：仅操作传入的目标图片、容器与 Shadow DOM 节点，复用 sceneIr 纯类型、harmonization 字体栈、textBlockDraw 绘制原语与 shadow-tokens.css 令牌；不依赖 app、area-translation、services 或其他 content/runtime 模块，不发起网络请求也不读取全局配置。
 */
import shadowTokensCss from '@/src/ui/styles/shadow-tokens.css?inline';
import type {
    ImageRenderPlan,
    ImageRgb,
    TexturePatchDescriptor,
} from '../core/sceneIr';
import {resolveImageFontFamily} from '../rendering/harmonization';
import {
    drawRenderTextBlocks,
    type DrawableRenderTextBlock,
} from '../rendering/textBlockDraw';

export type HybridRenderTextBlock = DrawableRenderTextBlock;

export interface HybridImageRenderPlan extends Omit<ImageRenderPlan, 'textBlocks'> {
    readonly textBlocks: readonly HybridRenderTextBlock[];
}

export interface HybridCompositeExportRequest {
    readonly image: HTMLImageElement;
    readonly plan: HybridImageRenderPlan;
    readonly width: number;
    readonly height: number;
    readonly patchBitmaps: readonly ImageBitmap[];
    readonly signal?: AbortSignal;
}

export type HybridCompositeExportCallback = (request: HybridCompositeExportRequest) => Promise<Blob>;

export type HybridAutoDestroyReason = 'detached' | 'source-changed';

export interface HybridContentBoxStyle {
    readonly objectFit?: string;
    readonly objectPosition?: string;
    readonly paddingTop?: number;
    readonly paddingRight?: number;
    readonly paddingBottom?: number;
    readonly paddingLeft?: number;
    readonly borderTop?: number;
    readonly borderRight?: number;
    readonly borderBottom?: number;
    readonly borderLeft?: number;
    readonly scaleX?: number;
    readonly scaleY?: number;
}

export interface HybridContentRect {
    readonly contentX: number;
    readonly contentY: number;
    readonly contentWidth: number;
    readonly contentHeight: number;
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

export interface HybridPresentationSync extends HybridContentBoxStyle {
    readonly visible: boolean;
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
    readonly clipPath: string;
    readonly opacity: number;
    readonly borderRadius?: string;
    readonly filter?: string;
    readonly imageClipPath?: string;
    readonly transform?: string;
    readonly transformOrigin?: string;
    readonly translate?: string;
    readonly rotate?: string;
    readonly scale?: string;
    readonly stageWidth?: number;
    readonly stageHeight?: number;
    readonly theme?: 'light' | 'dark' | 'auto';
    readonly container?: HTMLElement;
    readonly zIndex?: string;
    readonly insideLink?: boolean;
}

export interface HybridCompositorOptions {
    readonly container?: HTMLElement;
    readonly zIndex?: number;
    readonly enableHitLayer?: boolean;
    readonly insideLink?: boolean;
    readonly managedByRuntime?: boolean;
    readonly theme?: 'light' | 'dark' | 'auto';
    readonly trackViewport?: boolean;
    readonly trackIntersection?: boolean;
    readonly decodeConcurrency?: number;
    readonly onExportComposite?: HybridCompositeExportCallback;
    readonly onAutoDestroy?: (reason: HybridAutoDestroyReason) => void;
    readonly decodeBitmap?: (blob: Blob) => Promise<ImageBitmap>;
    readonly getDevicePixelRatio?: () => number;
}

export interface HybridCompositorStats {
    readonly dpr: number;
    readonly canvasWidth: number;
    readonly canvasHeight: number;
    readonly decodedPatchCount: number;
    readonly drawCount: number;
    readonly visible: boolean;
}

export interface HybridCompositorHandle {
    readonly host: HTMLDivElement;
    readonly canvas: HTMLCanvasElement;
    updatePlan(plan: HybridImageRenderPlan): Promise<void>;
    setVisible(visible: boolean): void;
    showOriginal(show: boolean): void;
    isVisible(): boolean;
    syncLayout(): void;
    syncPresentation(input: HybridPresentationSync): void;
    exportCompositeBlob(signal?: AbortSignal): Promise<Blob>;
    getStats(): HybridCompositorStats;
    destroy(): void;
    isDestroyed(): boolean;
}

export const HYBRID_COMPOSITOR_HOST_ATTR = 'hybrid-image-compositor';
export const HYBRID_COMPOSITOR_HOST_CLASS = 'fr-hybrid-image-host';
export const HYBRID_COMPOSITOR_CLIP_CLASS = 'fr-hybrid-image-clip';
export const HYBRID_COMPOSITOR_STAGE_CLASS = 'fr-hybrid-image-stage';
export const HYBRID_COMPOSITOR_CANVAS_CLASS = 'fr-hybrid-image-canvas';
export const HYBRID_COMPOSITOR_HIT_LAYER_CLASS = 'fr-hybrid-hit-layer';
export const HYBRID_COMPOSITOR_HIT_REGION_CLASS = 'fr-hybrid-hit-region';
export const HYBRID_COMPOSITOR_TOOLTIP_CLASS = 'fr-hybrid-tooltip';

const DEFAULT_DECODE_CONCURRENCY = 4;
const DEFAULT_Z_INDEX = 2147483644;

const HYBRID_COMPOSITOR_CSS = `
:host {
  all: initial;
  position: fixed;
  display: block;
  box-sizing: border-box;
  overflow: visible;
  pointer-events: none;
}
.${HYBRID_COMPOSITOR_CLIP_CLASS} {
  position: absolute;
  inset: 0;
  overflow: visible;
  pointer-events: none;
}
.${HYBRID_COMPOSITOR_STAGE_CLASS} {
  position: absolute;
  inset: 0;
  box-sizing: border-box;
  overflow: hidden;
  pointer-events: none;
}
.${HYBRID_COMPOSITOR_CANVAS_CLASS} {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.${HYBRID_COMPOSITOR_HIT_LAYER_CLASS} {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.${HYBRID_COMPOSITOR_HIT_REGION_CLASS} {
  position: absolute;
  box-sizing: border-box;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: transparent;
  font-family: var(--fr-font-sans);
  font-size: var(--fr-text-xs);
  line-height: var(--fr-leading-tight);
  user-select: text;
  cursor: text;
  pointer-events: auto;
  overflow: hidden;
  outline: none;
  transition: background-color var(--fr-duration-fast) var(--fr-ease-out);
}
.${HYBRID_COMPOSITOR_HIT_LAYER_CLASS}[data-fr-link-passthrough="true"]:not([data-fr-select-active="true"]) .${HYBRID_COMPOSITOR_HIT_REGION_CLASS} {
  pointer-events: none;
}
.${HYBRID_COMPOSITOR_HIT_REGION_CLASS}:hover {
  background: color-mix(in srgb, var(--fr-color-brand) 8%, transparent);
}
.${HYBRID_COMPOSITOR_HIT_REGION_CLASS}:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 1px;
  background: color-mix(in srgb, var(--fr-color-brand) 10%, transparent);
}
.${HYBRID_COMPOSITOR_TOOLTIP_CLASS} {
  position: absolute;
  z-index: 2;
  max-width: min(320px, max(160px, calc(100vw - var(--fr-space-4))));
  padding: var(--fr-space-1) var(--fr-space-2);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-md);
  font-family: var(--fr-font-sans);
  font-size: var(--fr-text-sm);
  line-height: var(--fr-leading-ui);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  pointer-events: none;
  opacity: 1;
  transition: opacity var(--fr-duration-fast) var(--fr-ease-out);
}
.${HYBRID_COMPOSITOR_TOOLTIP_CLASS}[hidden] {
  display: none;
  opacity: 0;
}
@media (prefers-reduced-motion: reduce) {
  .${HYBRID_COMPOSITOR_HIT_REGION_CLASS},
  .${HYBRID_COMPOSITOR_TOOLTIP_CLASS} {
    transition: none;
  }
}
@media (forced-colors: active) {
  .${HYBRID_COMPOSITOR_TOOLTIP_CLASS} {
    border-color: CanvasText;
    background: Canvas;
    color: CanvasText;
  }
  .${HYBRID_COMPOSITOR_HIT_REGION_CLASS}:focus-visible {
    outline-color: Highlight;
  }
}
@media (any-pointer: coarse) {
  .${HYBRID_COMPOSITOR_HIT_REGION_CLASS} {
    min-width: 24px;
    min-height: 24px;
  }
}
`;

interface DecodedPatch {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly bitmap: ImageBitmap;
}

function formatRgb(rgb: ImageRgb): string {
    return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
}

function normalizeDpr(raw: number): number {
    return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

function createAbortError(): DOMException {
    return new DOMException('图片翻译已取消', 'AbortError');
}

function readSourceSignature(image: HTMLImageElement): string {
    const parts = [
        image.currentSrc ?? '',
        image.getAttribute('src') ?? '',
        image.getAttribute('srcset') ?? '',
    ];
    const picture = typeof image.closest === 'function' ? image.closest('picture') : null;
    if (picture) {
        for (const source of picture.querySelectorAll('source')) {
            parts.push(
                source.getAttribute('srcset') ?? '',
                source.getAttribute('media') ?? '',
                source.getAttribute('type') ?? '',
            );
        }
    }
    return parts.join('\0');
}

function parsePositionOffset(token: string, freeSpace: number, scale: number): number {
    if (token === 'left' || token === 'top') return 0;
    if (token === 'right' || token === 'bottom') return freeSpace;
    if (token === 'center') return freeSpace * 0.5;
    const numeric = Number.parseFloat(token);
    if (!Number.isFinite(numeric)) return freeSpace * 0.5;
    return token.endsWith('%') ? freeSpace * (numeric / 100) : numeric * scale;
}

function splitObjectPosition(raw?: string): readonly [string, string] {
    const tokens = (raw || '50% 50%').trim().toLowerCase().split(/\s+/u).filter(Boolean);
    if (tokens.length === 0) return ['50%', '50%'];
    if (tokens.length === 1) {
        return tokens[0] === 'top' || tokens[0] === 'bottom'
            ? ['50%', tokens[0]]
            : [tokens[0], '50%'];
    }
    return [tokens[0], tokens[1]];
}

/** 按 CSS replaced-element 规范计算 object-fit / object-position / padding / border 后的精确内容映射矩形。 */
export function computeImageContentRect(
    boxWidth: number,
    boxHeight: number,
    naturalWidth: number,
    naturalHeight: number,
    style: HybridContentBoxStyle = {},
): HybridContentRect {
    const scaleX = Number.isFinite(style.scaleX) && style.scaleX! > 0 ? style.scaleX! : 1;
    const scaleY = Number.isFinite(style.scaleY) && style.scaleY! > 0 ? style.scaleY! : 1;
    const contentX = ((style.borderLeft ?? 0) + (style.paddingLeft ?? 0)) * scaleX;
    const contentY = ((style.borderTop ?? 0) + (style.paddingTop ?? 0)) * scaleY;
    const rightInset = ((style.borderRight ?? 0) + (style.paddingRight ?? 0)) * scaleX;
    const bottomInset = ((style.borderBottom ?? 0) + (style.paddingBottom ?? 0)) * scaleY;
    const contentWidth = Math.max(0, boxWidth - contentX - rightInset);
    const contentHeight = Math.max(0, boxHeight - contentY - bottomInset);
    if (contentWidth <= 0 || contentHeight <= 0 || naturalWidth <= 0 || naturalHeight <= 0) {
        return {contentX, contentY, contentWidth, contentHeight, x: contentX, y: contentY, width: contentWidth, height: contentHeight};
    }

    const fit = (style.objectFit || 'fill').trim().toLowerCase();
    let drawWidth = contentWidth;
    let drawHeight = contentHeight;
    if (fit === 'contain') {
        const s = Math.min(contentWidth / naturalWidth, contentHeight / naturalHeight);
        drawWidth = naturalWidth * s;
        drawHeight = naturalHeight * s;
    } else if (fit === 'cover') {
        const s = Math.max(contentWidth / naturalWidth, contentHeight / naturalHeight);
        drawWidth = naturalWidth * s;
        drawHeight = naturalHeight * s;
    } else if (fit === 'none') {
        drawWidth = naturalWidth * scaleX;
        drawHeight = naturalHeight * scaleY;
    } else if (fit === 'scale-down') {
        const s = Math.min(contentWidth / naturalWidth, contentHeight / naturalHeight);
        drawWidth = naturalWidth * Math.min(s, scaleX);
        drawHeight = naturalHeight * Math.min(s, scaleY);
    }

    const [posX, posY] = splitObjectPosition(style.objectPosition);
    const x = contentX + parsePositionOffset(posX, contentWidth - drawWidth, scaleX);
    const y = contentY + parsePositionOffset(posY, contentHeight - drawHeight, scaleY);
    return {contentX, contentY, contentWidth, contentHeight, x, y, width: drawWidth, height: drawHeight};
}

function readComputedBoxStyle(image: HTMLImageElement): HybridContentBoxStyle {
    if (typeof getComputedStyle !== 'function') return {};
    const computed = getComputedStyle(image);
    const parsePx = (value?: string) => Number.parseFloat(value || '0') || 0;
    return {
        objectFit: computed.objectFit || 'fill',
        objectPosition: computed.objectPosition || '50% 50%',
        paddingTop: parsePx(computed.paddingTop),
        paddingRight: parsePx(computed.paddingRight),
        paddingBottom: parsePx(computed.paddingBottom),
        paddingLeft: parsePx(computed.paddingLeft),
        borderTop: parsePx(computed.borderTopWidth),
        borderRight: parsePx(computed.borderRightWidth),
        borderBottom: parsePx(computed.borderBottomWidth),
        borderLeft: parsePx(computed.borderLeftWidth),
    };
}

function base64ToBlob(patch: TexturePatchDescriptor): Blob {
    const raw = patch.dataBase64;
    const comma = raw.indexOf(',');
    const payload = comma >= 0 ? raw.slice(comma + 1) : raw;
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], {type: patch.mimeType});
}

function stripPatchBase64(plan: HybridImageRenderPlan): HybridImageRenderPlan {
    if (plan.texturePatches.length === 0) return plan;
    return {
        ...plan,
        texturePatches: plan.texturePatches.map((patch) => ({...patch, dataBase64: ''})),
    };
}

function wrapBlockLines(
    ctx: CanvasRenderingContext2D,
    block: HybridRenderTextBlock,
    maxWidth: number,
): readonly string[] {
    const paragraphs = block.text.split(/\r?\n/u);
    const result: string[] = [];
    for (const paragraph of paragraphs) {
        if (paragraph.length === 0) {
            result.push('');
            continue;
        }
        let line = '';
        for (const char of paragraph) {
            const candidate = line + char;
            if (line.length > 0 && ctx.measureText(candidate).width > maxWidth) {
                result.push(line.trimEnd());
                line = char.trimStart();
            } else {
                line = candidate;
            }
        }
        if (line.length > 0) result.push(line.trimEnd());
    }
    return result;
}

function closePatches(patches: readonly DecodedPatch[]): void {
    for (const patch of patches) patch.bitmap.close();
}

async function decodeTexturePatches(
    descriptors: readonly TexturePatchDescriptor[],
    decodeBitmap: (blob: Blob) => Promise<ImageBitmap>,
    concurrency: number,
    signal: AbortSignal,
): Promise<DecodedPatch[]> {
    const total = descriptors.length;
    if (total === 0) return [];
    const results: DecodedPatch[] = [];
    const inflight = new Map<number, {promise: Promise<ImageBitmap>; bitmap?: ImageBitmap}>();
    let nextToStart = 0;
    let cancelled = false;

    const startNext = () => {
        while (nextToStart < total && inflight.size < concurrency) {
            const index = nextToStart++;
            const descriptor = descriptors[index];
            const entry: {promise: Promise<ImageBitmap>; bitmap?: ImageBitmap} = {
                promise: Promise.resolve().then(async () => {
                    if (signal.aborted || cancelled) throw createAbortError();
                    const blob = base64ToBlob(descriptor);
                    const bitmap = await decodeBitmap(blob);
                    if (signal.aborted || cancelled) {
                        bitmap.close();
                        throw createAbortError();
                    }
                    entry.bitmap = bitmap;
                    return bitmap;
                }),
            };
            void entry.promise.catch(() => undefined);
            inflight.set(index, entry);
        }
    };

    try {
        startNext();
        for (let index = 0; index < total; index++) {
            const descriptor = descriptors[index];
            const entry = inflight.get(index)!;
            const bitmap = await entry.promise;
            inflight.delete(index);
            if (signal.aborted || cancelled) {
                bitmap.close();
                throw createAbortError();
            }
            if (bitmap.width !== descriptor.width || bitmap.height !== descriptor.height) {
                entry.bitmap = undefined;
                bitmap.close();
                throw new Error('译图补丁尺寸不匹配');
            }
            entry.bitmap = undefined;
            results.push({
                x: descriptor.x,
                y: descriptor.y,
                width: descriptor.width,
                height: descriptor.height,
                bitmap,
            });
            startNext();
        }
        return results;
    } catch (error) {
        cancelled = true;
        for (const entry of inflight.values()) {
            if (entry.bitmap) {
                entry.bitmap.close();
                entry.bitmap = undefined;
            }
        }
        inflight.clear();
        closePatches(results);
        throw error;
    }
}

/** 创建挂载在目标图片上方的原生 DPR Shadow-DOM/Canvas 混合合成器。 */
export function createHybridCompositor(
    image: HTMLImageElement,
    options: HybridCompositorOptions = {},
): HybridCompositorHandle {
    const doc = image.ownerDocument;
    const container = options.container ?? doc.documentElement;
    const zIndex = options.zIndex ?? DEFAULT_Z_INDEX;
    const theme = options.theme ?? 'auto';
    const managedByRuntime = options.managedByRuntime === true;
    const trackViewport = !managedByRuntime && (options.trackViewport ?? true);
    const trackIntersection = !managedByRuntime && (options.trackIntersection ?? false);
    const decodeConcurrency = Math.max(1, Math.floor(options.decodeConcurrency ?? DEFAULT_DECODE_CONCURRENCY));
    const decodeBitmap = options.decodeBitmap ?? ((blob: Blob) => createImageBitmap(blob));
    const getDpr = options.getDevicePixelRatio ?? (() => (typeof window === 'undefined' ? 1 : window.devicePixelRatio));

    const host = doc.createElement('div');
    host.className = HYBRID_COMPOSITOR_HOST_CLASS;
    host.setAttribute('data-fluent-read-ui', HYBRID_COMPOSITOR_HOST_ATTR);
    host.setAttribute('data-theme', theme);
    host.setAttribute('data-fr-hybrid-visible', 'true');
    host.style.position = 'fixed';
    host.style.pointerEvents = 'none';
    host.style.overflow = 'visible';
    host.style.zIndex = String(zIndex);
    host.style.display = 'none';

    const shadow = host.attachShadow({mode: 'closed'});
    const style = doc.createElement('style');
    style.textContent = `${shadowTokensCss}\n${HYBRID_COMPOSITOR_CSS}`;

    const clipLayer = doc.createElement('div');
    clipLayer.className = HYBRID_COMPOSITOR_CLIP_CLASS;
    const stage = doc.createElement('div');
    stage.className = HYBRID_COMPOSITOR_STAGE_CLASS;
    const canvas = doc.createElement('canvas');
    canvas.className = HYBRID_COMPOSITOR_CANVAS_CLASS;
    canvas.setAttribute('aria-hidden', 'true');
    stage.append(canvas);
    clipLayer.append(stage);
    shadow.append(style, clipLayer);

    let hitLayer: HTMLDivElement | null = null;
    let tooltip: HTMLDivElement | null = null;
    let insideLink = options.insideLink ?? Boolean(typeof image.closest === 'function' && image.closest('a[href]'));
    let linkKeyBound = false;
    const hitCleanup: Array<() => void> = [];
    const hitRegions: Array<{region: HTMLSpanElement; block: HybridRenderTextBlock}> = [];

    if (options.enableHitLayer) {
        hitLayer = doc.createElement('div');
        hitLayer.className = HYBRID_COMPOSITOR_HIT_LAYER_CLASS;
        hitLayer.setAttribute('data-fr-link-passthrough', String(insideLink));
        tooltip = doc.createElement('div');
        tooltip.className = HYBRID_COMPOSITOR_TOOLTIP_CLASS;
        tooltip.setAttribute('role', 'tooltip');
        tooltip.hidden = true;
        stage.append(hitLayer);
        shadow.append(tooltip);
    }

    container.appendChild(host);

    const initialSource = readSourceSignature(image);
    let destroyed = false;
    let visible = true;
    let inView = true;
    let currentDpr = normalizeDpr(getDpr());
    let drawCount = 0;
    let currentPlan: HybridImageRenderPlan | null = null;
    let cachedDrawableBlocks: HybridRenderTextBlock[] | null = null;
    let activePatches: DecodedPatch[] = [];
    let activeController: AbortController | null = null;
    let generation = 0;
    let dprMedia: MediaQueryList | null = null;
    let currentBoxWidth = 0;
    let currentBoxHeight = 0;
    let currentStageWidth = 0;
    let currentStageHeight = 0;
    let currentBoxStyle: HybridContentBoxStyle = {};
    let hitRegionsDirty = false;
    let lastPresentation: {
        left: string; top: string; width: string; height: string; display: string;
        clipPath: string; opacity: string; borderRadius: string; filter: string; imageClipPath: string;
        stageInset: string; stageLeft: string; stageTop: string; stageWidth: string; stageHeight: string;
        transformOrigin: string; transform: string; translate: string; rotate: string; scale: string;
    } | null = null;

    const setStyleIfChanged = (
        target: CSSStyleDeclaration,
        prop: 'left' | 'top' | 'width' | 'height' | 'display' | 'clipPath' | 'opacity' | 'borderRadius' | 'filter' | 'inset' | 'transformOrigin' | 'transform' | 'translate' | 'rotate' | 'scale',
        prev: string | undefined,
        next: string,
    ): string => {
        if (prev !== next) target[prop] = next;
        return next;
    };

    const syncSelectMode = (active: boolean) => {
        if (active) hitLayer?.setAttribute('data-fr-select-active', 'true');
        else hitLayer?.removeAttribute('data-fr-select-active');
    };

    const onKeyDown = (event: Event) => {
        if ((event as KeyboardEvent).key === 'Alt') syncSelectMode(true);
    };
    const onKeyUp = (event: Event) => {
        if ((event as KeyboardEvent).key === 'Alt') syncSelectMode(false);
    };
    const onWindowBlur = () => syncSelectMode(false);

    const updateLinkKeyListeners = () => {
        const needed = !destroyed && Boolean(hitLayer) && insideLink && typeof window !== 'undefined';
        if (needed && !linkKeyBound) {
            window.addEventListener('keydown', onKeyDown, true);
            window.addEventListener('keyup', onKeyUp, true);
            window.addEventListener('blur', onWindowBlur);
            linkKeyBound = true;
        } else if (!needed && linkKeyBound && typeof window !== 'undefined') {
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('keyup', onKeyUp, true);
            window.removeEventListener('blur', onWindowBlur);
            linkKeyBound = false;
            syncSelectMode(false);
        }
    };
    updateLinkKeyListeners();

    const clearHitRegions = () => {
        for (const cleanup of hitCleanup.splice(0)) cleanup();
        hitRegions.length = 0;
        if (!hitLayer || !tooltip) return;
        for (const child of Array.from(hitLayer.children)) child.remove();
        tooltip.hidden = true;
    };

    const computeCurrentContentRect = (plan: HybridImageRenderPlan): HybridContentRect => {
        const stageW = currentStageWidth > 0 ? currentStageWidth : currentBoxWidth;
        const stageH = currentStageHeight > 0 ? currentStageHeight : currentBoxHeight;
        if (stageW <= 0 || stageH <= 0) {
            return {contentX: 0, contentY: 0, contentWidth: plan.width, contentHeight: plan.height, x: 0, y: 0, width: plan.width, height: plan.height};
        }
        return computeImageContentRect(stageW, stageH, plan.width, plan.height, currentBoxStyle);
    };

    const positionHitRegions = (plan: HybridImageRenderPlan) => {
        if (hitRegions.length === 0 || plan.width <= 0 || plan.height <= 0) {
            hitRegionsDirty = false;
            return;
        }
        const stageW = currentStageWidth > 0 ? currentStageWidth : currentBoxWidth;
        const stageH = currentStageHeight > 0 ? currentStageHeight : currentBoxHeight;
        const content = computeCurrentContentRect(plan);
        const refW = stageW > 0 ? stageW : plan.width;
        const refH = stageH > 0 ? stageH : plan.height;
        const scaleX = content.width / plan.width;
        const scaleY = content.height / plan.height;
        for (const {region, block} of hitRegions) {
            const leftPx = content.x + block.bbox.x0 * scaleX;
            const topPx = content.y + block.bbox.y0 * scaleY;
            const widthPx = Math.max(0, (block.bbox.x1 - block.bbox.x0) * scaleX);
            const heightPx = Math.max(0, (block.bbox.y1 - block.bbox.y0) * scaleY);
            region.style.left = `${(leftPx / refW) * 100}%`;
            region.style.top = `${(topPx / refH) * 100}%`;
            region.style.width = `${(widthPx / refW) * 100}%`;
            region.style.height = `${(heightPx / refH) * 100}%`;
            const scaledFontSize = Math.max(8, block.fontSize * scaleY);
            const rawLineHeight = block.lineHeight > 0 ? block.lineHeight : block.fontSize * 1.25;
            region.style.fontSize = `${scaledFontSize.toFixed(2)}px`;
            region.style.lineHeight = `${(rawLineHeight * scaleY).toFixed(2)}px`;
        }
        hitRegionsDirty = stageW <= 0 || stageH <= 0;
    };

    const showTooltipForRegion = (
        tooltipEl: HTMLDivElement,
        region: HTMLElement,
        sourceText: string,
        block: HybridRenderTextBlock,
        plan: HybridImageRenderPlan,
    ) => {
        tooltipEl.textContent = sourceText;
        const stageW = currentStageWidth > 0 ? currentStageWidth : currentBoxWidth;
        const stageH = currentStageHeight > 0 ? currentStageHeight : currentBoxHeight;
        const content = computeCurrentContentRect(plan);
        const refW = stageW > 0 ? stageW : plan.width;
        const refH = stageH > 0 ? stageH : plan.height;
        const hostW = currentBoxWidth > 0 ? currentBoxWidth : refW;
        const hostH = currentBoxHeight > 0 ? currentBoxHeight : refH;
        const stageOffsetX = (hostW - refW) * 0.5;
        const stageOffsetY = (hostH - refH) * 0.5;
        const leftPct = Math.max(0, Math.min(92, ((stageOffsetX + content.x + (block.bbox.x0 / plan.width) * content.width) / hostW) * 100));
        const topPct = Math.max(0, Math.min(92, ((stageOffsetY + content.y + (block.bbox.y1 / plan.height) * content.height) / hostH) * 100));
        tooltipEl.style.left = `${leftPct}%`;
        tooltipEl.style.top = `${topPct}%`;
        tooltipEl.hidden = false;
        region.setAttribute('data-fr-tooltip-open', 'true');
    };

    const hideTooltip = (tooltipEl: HTMLDivElement, region: HTMLElement) => {
        tooltipEl.hidden = true;
        region.removeAttribute('data-fr-tooltip-open');
    };

    const rebuildHitLayer = (plan: HybridImageRenderPlan) => {
        clearHitRegions();
        if (!hitLayer || !tooltip || plan.width <= 0 || plan.height <= 0) return;
        const tooltipEl = tooltip;
        for (const block of plan.textBlocks) {
            if (!block.text) continue;
            const region = doc.createElement('span');
            region.className = HYBRID_COMPOSITOR_HIT_REGION_CLASS;
            region.tabIndex = 0;
            region.setAttribute('role', 'region');
            region.setAttribute('data-fr-block-id', String(block.id));
            region.setAttribute('aria-label', block.text);
            const sourceText = block.sourceText;
            if (sourceText) {
                region.setAttribute('data-fr-source-text', sourceText);
                region.title = `${block.text}\n${sourceText}`;
            } else {
                region.title = block.text;
            }
            region.textContent = block.text;

            if (sourceText) {
                const onEnter = () => showTooltipForRegion(tooltipEl, region, sourceText, block, plan);
                const onLeave = () => hideTooltip(tooltipEl, region);
                region.addEventListener('pointerenter', onEnter);
                region.addEventListener('focus', onEnter);
                region.addEventListener('pointerleave', onLeave);
                region.addEventListener('blur', onLeave);
                hitCleanup.push(() => {
                    region.removeEventListener('pointerenter', onEnter);
                    region.removeEventListener('focus', onEnter);
                    region.removeEventListener('pointerleave', onLeave);
                    region.removeEventListener('blur', onLeave);
                });
            }
            hitRegions.push({region, block});
            hitLayer.appendChild(region);
        }
        positionHitRegions(plan);
    };

    const draw = () => {
        if (destroyed || !currentPlan || currentPlan.width <= 0 || currentPlan.height <= 0) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const stageW = currentStageWidth > 0 ? currentStageWidth : currentBoxWidth;
        const stageH = currentStageHeight > 0 ? currentStageHeight : currentBoxHeight;
        const content = stageW > 0 && stageH > 0
            ? computeImageContentRect(stageW, stageH, currentPlan.width, currentPlan.height, currentBoxStyle)
            : {contentX: 0, contentY: 0, contentWidth: currentPlan.width, contentHeight: currentPlan.height, x: 0, y: 0, width: currentPlan.width, height: currentPlan.height};
        const sx = stageW > 0 ? canvas.width / stageW : canvas.width / currentPlan.width;
        const sy = stageH > 0 ? canvas.height / stageH : canvas.height / currentPlan.height;

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.save();
        ctx.beginPath();
        ctx.rect(content.contentX * sx, content.contentY * sy, content.contentWidth * sx, content.contentHeight * sy);
        ctx.clip();
        ctx.setTransform(
            (content.width * sx) / currentPlan.width,
            0,
            0,
            (content.height * sy) / currentPlan.height,
            content.x * sx,
            content.y * sy,
        );

        // 1. 纯色矢量擦除矩形
        for (const rect of currentPlan.vectorErases) {
            ctx.fillStyle = formatRgb(rect.fill);
            ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
        }

        // 2. 高亮色带擦除跨度（保留精确高亮背景）
        for (const span of currentPlan.highlightErases) {
            ctx.fillStyle = formatRgb(span.highlight);
            ctx.fillRect(span.x, span.y, span.width, span.height);
        }

        // 3. 已由 createImageBitmap(blob) 解码的局部纹理补丁
        for (const patch of activePatches) {
            ctx.drawImage(patch.bitmap, patch.x, patch.y, patch.width, patch.height);
        }

        // 4. 原生 DPR 矢量译文（复用 rendering/textBlockDraw，与导出画布零偏差）
        if (!cachedDrawableBlocks) {
            const drawableBlocks: HybridRenderTextBlock[] = [];
            for (const block of currentPlan.textBlocks) {
                if (!block.text) continue;
                if (block.lines && block.lines.length > 0) {
                    drawableBlocks.push(block);
                    continue;
                }
                const boxWidth = Math.max(1, block.bbox.x1 - block.bbox.x0);
                const fontFamily = block.fontFamily ?? resolveImageFontFamily(block.fontStyle);
                ctx.font = `${block.fontWeight} ${block.fontSize}px ${fontFamily}`;
                drawableBlocks.push({...block, lines: wrapBlockLines(ctx, block, boxWidth)});
            }
            cachedDrawableBlocks = drawableBlocks;
        }
        drawRenderTextBlocks(ctx, cachedDrawableBlocks);
        ctx.restore();

        drawCount += 1;
    };

    const resizeAndDraw = (targetCssWidth: number, targetCssHeight: number): boolean => {
        if (targetCssWidth <= 0 || targetCssHeight <= 0) return false;
        currentDpr = normalizeDpr(getDpr());
        const targetWidth = Math.max(1, Math.round(targetCssWidth * currentDpr));
        const targetHeight = Math.max(1, Math.round(targetCssHeight * currentDpr));
        if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
            canvas.width = targetWidth;
            canvas.height = targetHeight;
            draw();
            return true;
        }
        return false;
    };

    let resizeObserver: ResizeObserver | null = null;
    let attrObserver: MutationObserver | null = null;
    let intersectionObserver: IntersectionObserver | null = null;

    const destroyWithReason = (reason?: HybridAutoDestroyReason) => {
        if (destroyed) return;
        destroyed = true;
        generation += 1;
        activeController?.abort();
        activeController = null;
        resizeObserver?.disconnect();
        resizeObserver = null;
        attrObserver?.disconnect();
        attrObserver = null;
        intersectionObserver?.disconnect();
        intersectionObserver = null;
        dprMedia?.removeEventListener('change', onDprChange);
        dprMedia = null;
        updateLinkKeyListeners();
        if (trackViewport && typeof window !== 'undefined') {
            window.removeEventListener('scroll', syncLayout, true);
            window.removeEventListener('resize', syncLayout);
        }
        clearHitRegions();
        closePatches(activePatches);
        activePatches = [];
        currentPlan = null;
        cachedDrawableBlocks = null;
        lastPresentation = null;
        canvas.width = 0;
        canvas.height = 0;
        host.remove();
        if (reason) options.onAutoDestroy?.(reason);
    };

    const checkLifecycle = (): boolean => {
        if (!image.isConnected) {
            destroyWithReason('detached');
            return false;
        }
        if (readSourceSignature(image) !== initialSource) {
            destroyWithReason('source-changed');
            return false;
        }
        return true;
    };

    const applyLayout = (): boolean => {
        if (destroyed || !checkLifecycle()) return false;
        const rect = image.getBoundingClientRect();
        const hasBox = rect.width > 0 && rect.height > 0;
        currentBoxWidth = Math.max(0, rect.width);
        currentBoxHeight = Math.max(0, rect.height);
        currentStageWidth = currentBoxWidth;
        currentStageHeight = currentBoxHeight;
        currentBoxStyle = readComputedBoxStyle(image);
        const shouldShow = visible && inView && hasBox && currentPlan !== null;
        host.style.left = `${rect.left}px`;
        host.style.top = `${rect.top}px`;
        host.style.width = `${currentBoxWidth}px`;
        host.style.height = `${currentBoxHeight}px`;
        host.style.display = shouldShow ? 'block' : 'none';
        if (!hasBox) return false;
        if (currentPlan) positionHitRegions(currentPlan);
        return resizeAndDraw(currentStageWidth, currentStageHeight);
    };

    const syncPresentation = (input: HybridPresentationSync): void => {
        if (destroyed || !checkLifecycle()) return;
        if (input.container && host.parentElement !== input.container) {
            input.container.appendChild(host);
        }
        if (input.theme) host.setAttribute('data-theme', input.theme);
        if (input.zIndex !== undefined) host.style.zIndex = input.zIndex;
        if (input.insideLink !== undefined && input.insideLink !== insideLink) {
            insideLink = input.insideLink;
            hitLayer?.setAttribute('data-fr-link-passthrough', String(insideLink));
            updateLinkKeyListeners();
        }

        const hasBox = input.width > 0 && input.height > 0;
        const prevStageWidth = currentStageWidth;
        const prevStageHeight = currentStageHeight;
        currentBoxWidth = Math.max(0, input.width);
        currentBoxHeight = Math.max(0, input.height);
        const hasCustomStage = Boolean(input.stageWidth && input.stageWidth > 0 && input.stageHeight && input.stageHeight > 0);
        currentStageWidth = hasCustomStage ? input.stageWidth! : currentBoxWidth;
        currentStageHeight = hasCustomStage ? input.stageHeight! : currentBoxHeight;
        const stageSizeChanged = currentStageWidth !== prevStageWidth || currentStageHeight !== prevStageHeight;

        const nextStyle: HybridContentBoxStyle = {
            objectFit: input.objectFit,
            objectPosition: input.objectPosition,
            paddingTop: input.paddingTop,
            paddingRight: input.paddingRight,
            paddingBottom: input.paddingBottom,
            paddingLeft: input.paddingLeft,
            borderTop: input.borderTop,
            borderRight: input.borderRight,
            borderBottom: input.borderBottom,
            borderLeft: input.borderLeft,
            scaleX: hasCustomStage ? 1 : input.scaleX,
            scaleY: hasCustomStage ? 1 : input.scaleY,
        };
        const styleChanged = nextStyle.objectFit !== currentBoxStyle.objectFit
            || nextStyle.objectPosition !== currentBoxStyle.objectPosition
            || nextStyle.paddingTop !== currentBoxStyle.paddingTop
            || nextStyle.paddingRight !== currentBoxStyle.paddingRight
            || nextStyle.paddingBottom !== currentBoxStyle.paddingBottom
            || nextStyle.paddingLeft !== currentBoxStyle.paddingLeft
            || nextStyle.borderTop !== currentBoxStyle.borderTop
            || nextStyle.borderRight !== currentBoxStyle.borderRight
            || nextStyle.borderBottom !== currentBoxStyle.borderBottom
            || nextStyle.borderLeft !== currentBoxStyle.borderLeft
            || nextStyle.scaleX !== currentBoxStyle.scaleX
            || nextStyle.scaleY !== currentBoxStyle.scaleY;
        currentBoxStyle = nextStyle;

        visible = input.visible;
        host.setAttribute('data-fr-hybrid-visible', String(visible));
        if (!visible && tooltip) tooltip.hidden = true;
        const prev = lastPresentation;
        lastPresentation = {
            left: setStyleIfChanged(host.style, 'left', prev?.left, `${input.left}px`),
            top: setStyleIfChanged(host.style, 'top', prev?.top, `${input.top}px`),
            width: setStyleIfChanged(host.style, 'width', prev?.width, `${currentBoxWidth}px`),
            height: setStyleIfChanged(host.style, 'height', prev?.height, `${currentBoxHeight}px`),
            display: setStyleIfChanged(host.style, 'display', prev?.display, visible && hasBox && currentPlan !== null ? 'block' : 'none'),
            clipPath: setStyleIfChanged(clipLayer.style, 'clipPath', prev?.clipPath, input.clipPath),
            opacity: setStyleIfChanged(stage.style, 'opacity', prev?.opacity, String(input.opacity)),
            borderRadius: setStyleIfChanged(stage.style, 'borderRadius', prev?.borderRadius, input.borderRadius ?? ''),
            filter: setStyleIfChanged(stage.style, 'filter', prev?.filter, input.filter ?? ''),
            imageClipPath: setStyleIfChanged(stage.style, 'clipPath', prev?.imageClipPath, input.imageClipPath ?? ''),
            stageInset: setStyleIfChanged(stage.style, 'inset', prev?.stageInset, hasCustomStage ? 'auto' : '0'),
            stageLeft: setStyleIfChanged(stage.style, 'left', prev?.stageLeft, hasCustomStage ? `${(currentBoxWidth - currentStageWidth) * 0.5}px` : ''),
            stageTop: setStyleIfChanged(stage.style, 'top', prev?.stageTop, hasCustomStage ? `${(currentBoxHeight - currentStageHeight) * 0.5}px` : ''),
            stageWidth: setStyleIfChanged(stage.style, 'width', prev?.stageWidth, hasCustomStage ? `${currentStageWidth}px` : ''),
            stageHeight: setStyleIfChanged(stage.style, 'height', prev?.stageHeight, hasCustomStage ? `${currentStageHeight}px` : ''),
            transformOrigin: setStyleIfChanged(stage.style, 'transformOrigin', prev?.transformOrigin, hasCustomStage ? '50% 50%' : ''),
            transform: setStyleIfChanged(stage.style, 'transform', prev?.transform, hasCustomStage ? (input.transform ?? '') : ''),
            translate: setStyleIfChanged(stage.style, 'translate', prev?.translate, hasCustomStage ? (input.translate ?? '') : ''),
            rotate: setStyleIfChanged(stage.style, 'rotate', prev?.rotate, hasCustomStage ? (input.rotate ?? '') : ''),
            scale: setStyleIfChanged(stage.style, 'scale', prev?.scale, hasCustomStage ? (input.scale ?? '') : ''),
        };

        if (!hasBox) return;
        if (currentPlan && (hitRegionsDirty || stageSizeChanged || styleChanged)) positionHitRegions(currentPlan);
        const redrew = resizeAndDraw(currentStageWidth, currentStageHeight);
        if (styleChanged && !redrew && canvas.width > 0 && canvas.height > 0) draw();
    };

    const syncLayout = () => {
        applyLayout();
    };

    const onDprChange = () => {
        if (destroyed) return;
        watchDpr();
        if (managedByRuntime) {
            if (!checkLifecycle()) return;
            resizeAndDraw(currentStageWidth, currentStageHeight);
            return;
        }
        syncLayout();
    };

    const watchDpr = () => {
        dprMedia?.removeEventListener('change', onDprChange);
        dprMedia = null;
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
        const dpr = normalizeDpr(getDpr());
        dprMedia = window.matchMedia(`(resolution: ${dpr}dppx)`);
        dprMedia.addEventListener('change', onDprChange, {once: true});
    };

    if (!managedByRuntime && typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => syncLayout());
        resizeObserver.observe(image);
    }

    if (typeof MutationObserver === 'function') {
        // 仅监听目标 img 自身属性，彻底移除每张图一个的整页 subtree MutationObserver。
        attrObserver = new MutationObserver(() => {
            if (!checkLifecycle()) return;
            if (!managedByRuntime) syncLayout();
        });
        attrObserver.observe(image, {
            attributes: true,
            attributeFilter: managedByRuntime ? ['src', 'srcset'] : ['src', 'srcset', 'style', 'class', 'hidden'],
        });
    }

    if (trackIntersection && typeof IntersectionObserver === 'function') {
        intersectionObserver = new IntersectionObserver((entries) => {
            const entry = entries.at(-1);
            if (!entry) return;
            inView = entry.isIntersecting;
            syncLayout();
        });
        intersectionObserver.observe(image);
    }

    if (trackViewport && typeof window !== 'undefined') {
        window.addEventListener('scroll', syncLayout, {capture: true, passive: true});
        window.addEventListener('resize', syncLayout, {passive: true});
    }

    watchDpr();

    const updatePlan = async (plan: HybridImageRenderPlan): Promise<void> => {
        if (destroyed) throw new Error('Hybrid compositor has been destroyed');
        const nextGeneration = ++generation;
        activeController?.abort();
        const controller = new AbortController();
        activeController = controller;

        const nextPatches = await decodeTexturePatches(
            plan.texturePatches,
            decodeBitmap,
            decodeConcurrency,
            controller.signal,
        );

        if (destroyed || nextGeneration !== generation || controller.signal.aborted) {
            closePatches(nextPatches);
            throw createAbortError();
        }

        const previousPatches = activePatches;
        activePatches = nextPatches;
        currentPlan = stripPatchBase64(plan);
        cachedDrawableBlocks = null;
        activeController = null;
        closePatches(previousPatches);
        hitRegionsDirty = true;
        rebuildHitLayer(currentPlan);
        const redrew = managedByRuntime
            ? resizeAndDraw(currentStageWidth, currentStageHeight)
            : applyLayout();
        if (!redrew && canvas.width > 0 && canvas.height > 0) draw();
    };

    const setVisible = (nextVisible: boolean): void => {
        if (destroyed || visible === nextVisible) return;
        visible = nextVisible;
        host.setAttribute('data-fr-hybrid-visible', String(visible));
        if (!visible && tooltip) tooltip.hidden = true;
        if (managedByRuntime) {
            const nextDisplay = visible && currentBoxWidth > 0 && currentBoxHeight > 0 && currentPlan !== null ? 'block' : 'none';
            host.style.display = nextDisplay;
            if (lastPresentation) lastPresentation.display = nextDisplay;
            return;
        }
        syncLayout();
    };

    const exportCompositeBlob = async (signal?: AbortSignal): Promise<Blob> => {
        if (destroyed) throw new Error('Hybrid compositor has been destroyed');
        if (signal?.aborted) throw createAbortError();
        if (!currentPlan) throw new Error('No render plan mounted');
        if (!options.onExportComposite) throw new Error('Composite export callback is not configured');
        return options.onExportComposite({
            image,
            plan: currentPlan,
            width: currentPlan.width,
            height: currentPlan.height,
            patchBitmaps: activePatches.map((patch) => patch.bitmap),
            signal,
        });
    };

    return {
        host,
        canvas,
        updatePlan,
        setVisible,
        showOriginal: (show: boolean) => setVisible(!show),
        isVisible: () => visible,
        syncLayout,
        syncPresentation,
        exportCompositeBlob,
        getStats: () => ({
            dpr: currentDpr,
            canvasWidth: canvas.width,
            canvasHeight: canvas.height,
            decodedPatchCount: activePatches.length,
            drawCount,
            visible,
        }),
        destroy: () => destroyWithReason(),
        isDestroyed: () => destroyed,
    };
}
