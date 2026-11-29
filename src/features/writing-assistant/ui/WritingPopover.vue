<!--
 * @file src/features/writing-assistant/ui/WritingPopover.vue
 * 文件职责：将写作面板安全定位在宿主入口或编辑框附近，并优先使用原生 Top-Layer 浮层避免被页面层级遮挡。
 * 主要内容：基于 visualViewport 与 clientWidth 精确计算定位与宽度（不使用 100vw），随滚动空间动态上下翻转；仅在展开期间挂载滚动、视口变化和尺寸观察器，彻底移除整页 body MutationObserver；初始测量采用 opacity:0 并在定位完成后发出 positioned 事件，确保输入框可靠获得焦点。
 * 模块边界：只管理浮层定位、Top-Layer 切换与观察器生命周期，不读取正文、不保存偏好，也不触发模型请求。
 -->
<template>
  <div
    v-show="active"
    ref="popover"
    class="writing-popover"
    :popover="topLayerSupported ? 'manual' : undefined"
    :style="{
      left: `${left}px`,
      top: `${top}px`,
      width: `${popoverWidth}px`,
      opacity: positioned ? '1' : '0',
      pointerEvents: positioned ? 'auto' : 'none',
    }"
  >
    <slot />
  </div>
</template>
<script setup lang="ts">
import {nextTick, onBeforeUnmount, ref, watch} from 'vue';

const props = defineProps<{active: boolean; anchor?: HTMLElement; width?: number}>();
const emit = defineEmits<{positioned: []}>();

const MARGIN = 12;
const GAP = 8;

const popover = ref<HTMLElement>();
const left = ref(MARGIN);
const top = ref(MARGIN);
const popoverWidth = ref(props.width ?? 520);
const positioned = ref(false);

const topLayerSupported = typeof (HTMLElement.prototype as HTMLElement & {showPopover?: unknown}).showPopover === 'function'
  && typeof (HTMLElement.prototype as HTMLElement & {hidePopover?: unknown}).hidePopover === 'function';

let direction: 'above' | 'below' | undefined;
let frame = 0;
let disposed = false;
let activeAbort: AbortController | undefined;
let resizeObserver: ResizeObserver | undefined;
let anchorStyleObserver: MutationObserver | undefined;

function supportsNativePopover(element: HTMLElement | undefined): element is HTMLElement & {showPopover(): void; hidePopover(): void} {
  return Boolean(element
    && typeof (element as HTMLElement & {showPopover?: unknown}).showPopover === 'function'
    && typeof (element as HTMLElement & {hidePopover?: unknown}).hidePopover === 'function');
}

function isPopoverOpen(element: HTMLElement): boolean {
  try {
    return typeof element.matches === 'function' && element.matches(':popover-open');
  } catch {
    return false;
  }
}

function syncTopLayer(open: boolean) {
  const element = popover.value;
  if (!supportsNativePopover(element)) return;
  try {
    if (open) {
      if (!isPopoverOpen(element)) element.showPopover();
    } else {
      element.hidePopover();
    }
  } catch {
    /* 宿主环境不支持或节点已脱离文档时平滑回退固定定位。 */
  }
}

function viewportMetrics() {
  const viewport = window.visualViewport;
  const x = viewport?.offsetLeft ?? 0;
  const y = viewport?.offsetTop ?? 0;
  const width = viewport?.width ?? (document.documentElement?.clientWidth || window.innerWidth);
  const height = viewport?.height ?? (document.documentElement?.clientHeight || window.innerHeight);
  return {x, y, width, height};
}

function place() {
  frame = 0;
  const {x, y, width, height} = viewportMetrics();
  const maxWidth = Math.max(240, Math.floor(width - MARGIN * 2));
  popoverWidth.value = Math.min(props.width ?? 520, maxWidth);

  const box = popover.value!.getBoundingClientRect();
  const boxWidth = box.width || popoverWidth.value;
  const boxHeight = box.height || 0;
  const minTop = y + MARGIN;
  const maxBottom = y + height - MARGIN;
  const maxLeft = Math.max(x + MARGIN, x + width - boxWidth - MARGIN);
  const maxTop = Math.max(minTop, maxBottom - boxHeight);

  if (!props.anchor?.isConnected) {
    left.value = Math.round(Math.max(x + MARGIN, Math.min(x + (width - boxWidth) / 2, maxLeft)));
    top.value = Math.round(Math.max(minTop, Math.min(y + (height - boxHeight) / 3, maxTop)));
  } else {
    const anchorRect = props.anchor.getBoundingClientRect();
    const above = anchorRect.top - boxHeight - GAP;
    const below = anchorRect.bottom + GAP;
    const fitsAbove = above >= minTop;
    const fitsBelow = below + boxHeight <= maxBottom;
    const spaceAbove = anchorRect.top - minTop;
    const spaceBelow = maxBottom - anchorRect.bottom;

    if (!direction) {
      direction = fitsAbove || (!fitsBelow && spaceAbove >= spaceBelow) ? 'above' : 'below';
    } else if (direction === 'above' && !fitsAbove && fitsBelow) {
      direction = 'below';
    } else if (direction === 'below' && !fitsBelow && fitsAbove) {
      direction = 'above';
    } else if (!fitsAbove && !fitsBelow) {
      direction = spaceAbove >= spaceBelow ? 'above' : 'below';
    }

    left.value = Math.round(Math.max(x + MARGIN, Math.min(anchorRect.right - boxWidth, maxLeft)));
    top.value = Math.round(Math.max(minTop, Math.min(direction === 'above' ? above : below, maxTop)));
  }

  const wasPositioned = positioned.value;
  positioned.value = true;
  if (!wasPositioned) emit('positioned');
}

function schedule() {
  if (!disposed && props.active && !frame) frame = requestAnimationFrame(place);
}

function onScroll(event: Event) {
  const path = event.composedPath();
  if (path.some(node => node === popover.value || (node instanceof HTMLElement && node.id === 'fluent-read-writing-assistant'))) return;
  schedule();
}

function detachTracking() {
  activeAbort?.abort();
  activeAbort = undefined;
  resizeObserver?.disconnect();
  resizeObserver = undefined;
  anchorStyleObserver?.disconnect();
  anchorStyleObserver = undefined;
  if (frame) {
    cancelAnimationFrame(frame);
    frame = 0;
  }
}

function attachTracking() {
  detachTracking();
  activeAbort = new AbortController();
  const {signal} = activeAbort;
  resizeObserver = new ResizeObserver(schedule);
  resizeObserver.observe(popover.value!);
  if (props.anchor?.isConnected) {
    resizeObserver.observe(props.anchor);
    anchorStyleObserver = new MutationObserver(schedule);
    anchorStyleObserver.observe(props.anchor, {attributes: true, attributeFilter: ['style']});
  }
  document.addEventListener('scroll', onScroll, {capture: true, passive: true, signal});
  window.addEventListener('resize', schedule, {passive: true, signal});
  window.visualViewport?.addEventListener('resize', schedule, {passive: true, signal});
  window.visualViewport?.addEventListener('scroll', schedule, {passive: true, signal});
}

watch(
  () => [props.active, props.anchor, props.width] as const,
  async () => {
    positioned.value = false;
    direction = undefined;
    if (!props.active) {
      detachTracking();
      syncTopLayer(false);
      return;
    }
    await nextTick();
    if (disposed || !props.active) return;
    syncTopLayer(true);
    attachTracking();
    schedule();
  },
  {immediate: true},
);

onBeforeUnmount(() => {
  disposed = true;
  detachTracking();
  syncTopLayer(false);
});
</script>
<style scoped>
.writing-popover {
  position: fixed;
  z-index: 2147483646;
  margin: 0;
  padding: 0;
  border: 0;
  inset: auto;
  background: transparent;
  color: inherit;
  overflow: visible;
  max-height: calc(100dvh - 24px);
  box-sizing: border-box;
  transition: opacity 0.1s ease-out;
}
@media (prefers-reduced-motion: reduce) {
  .writing-popover {
    transition: none;
  }
}
</style>
