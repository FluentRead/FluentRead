<!--
 @file src/ui/components/UiTooltip.vue
 文件职责：为扩展轻量弹窗提供零 Element Plus 依赖的无障碍悬浮/聚焦提示层，替代重型 ElTooltip。
 主要内容：支持悬停与键盘聚焦延迟展示、可移入交互内容（enterable）、Escape 关闭、禁用态立即收起、上下六向定位与视口防溢出，严格零 innerHTML（Trusted Types 安全），并兼容现有 .el-popper 提示样式钩子。
 模块边界：纯 UI 展示与定位组件，不读取业务配置或扩展存储，不依赖 Popper.js / Floating UI。
-->
<template>
  <span
    ref="triggerRef"
    class="ui-tooltip-trigger"
    @mouseenter="handleTriggerEnter"
    @mouseleave="handleTriggerLeave"
    @focusin="handleTriggerFocusIn"
    @focusout="handleTriggerFocusOut"
  >
    <slot />
    <Teleport to="body">
      <Transition :name="transition || 'fr-tooltip-fade'">
        <div
          v-if="visible && !disabled"
          :id="tooltipId"
          ref="popperRef"
          class="ui-tooltip-popper el-popper"
          :class="[popperClass, effect === 'dark' ? 'is-dark' : 'is-light']"
          :data-popper-placement="resolvedPlacement"
          :style="popperStyle"
          role="tooltip"
          @mouseenter="handlePopperEnter"
          @mouseleave="handlePopperLeave"
          @focusin="handlePopperEnter"
          @focusout="handlePopperFocusOut"
        >
          <slot name="content" />
          <span v-if="showArrow" class="el-popper__arrow" aria-hidden="true" />
        </div>
      </Transition>
    </Teleport>
  </span>
</template>

<script setup lang="ts">
import {nextTick, onBeforeUnmount, ref, useId, watch} from 'vue';

export type UiTooltipPlacement =
  | 'top'
  | 'top-start'
  | 'top-end'
  | 'bottom'
  | 'bottom-start'
  | 'bottom-end';

export interface UiTooltipInstance {
  hide: () => void;
  onClose: () => void;
}

const props = withDefaults(defineProps<{
  disabled?: boolean;
  showAfter?: number;
  hideAfter?: number;
  enterable?: boolean;
  showArrow?: boolean;
  placement?: UiTooltipPlacement;
  popperClass?: string;
  effect?: 'light' | 'dark';
  transition?: string;
  persistent?: boolean;
  trigger?: unknown;
  triggerKeys?: unknown;
}>(), {
  disabled: false,
  showAfter: 350,
  hideAfter: 0,
  enterable: true,
  showArrow: false,
  placement: 'top',
  popperClass: '',
  effect: 'light',
  transition: '',
  persistent: false,
});

const tooltipId = `ui-tooltip-${useId()}`;
const triggerRef = ref<HTMLElement | null>(null);
const popperRef = ref<HTMLElement | null>(null);
const visible = ref(false);
const resolvedPlacement = ref<UiTooltipPlacement>(props.placement);
const popperStyle = ref<Record<string, string>>({
  position: 'fixed',
  top: '0px',
  left: '0px',
  zIndex: '2050',
  visibility: 'hidden',
});

let showTimer: ReturnType<typeof setTimeout> | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;
let describedTarget: HTMLElement | null = null;

function syncAriaDescribedBy(active: boolean): void {
  if (active) {
    const target = (triggerRef.value?.firstElementChild as HTMLElement | null) ?? null;
    if (!target) return;
    const tokens = (target.getAttribute('aria-describedby') ?? '').split(/\s+/u).filter(Boolean);
    if (!tokens.includes(tooltipId)) tokens.push(tooltipId);
    target.setAttribute('aria-describedby', tokens.join(' '));
    describedTarget = target;
    return;
  }
  if (!describedTarget) return;
  const remaining = (describedTarget.getAttribute('aria-describedby') ?? '')
    .split(/\s+/u)
    .filter(id => id && id !== tooltipId);
  if (remaining.length > 0) describedTarget.setAttribute('aria-describedby', remaining.join(' '));
  else describedTarget.removeAttribute('aria-describedby');
  describedTarget = null;
}

function clearTimers(): void {
  if (showTimer !== undefined) {
    clearTimeout(showTimer);
    showTimer = undefined;
  }
  if (hideTimer !== undefined) {
    clearTimeout(hideTimer);
    hideTimer = undefined;
  }
}

function handleEscapeKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') hide();
}

function detachEscape(): void {
  document.removeEventListener('keydown', handleEscapeKey);
}

function updatePosition(): void {
  const triggerEl = triggerRef.value;
  const popperEl = popperRef.value;
  if (!triggerEl || !popperEl) return;
  const target = (triggerEl.firstElementChild as HTMLElement | null) ?? triggerEl;
  const rect = target.getBoundingClientRect();
  const popperRect = popperEl.getBoundingClientRect();
  const vw = Math.max(window.innerWidth, 320);
  const vh = Math.max(window.innerHeight, 320);
  const gap = props.showArrow ? 10 : 6;
  const margin = 6;
  const baseBottom = props.placement.startsWith('bottom');
  let placeBottom = baseBottom;
  if (!baseBottom && rect.top - gap - popperRect.height < margin && rect.bottom + gap + popperRect.height <= vh - margin) {
    placeBottom = true;
  } else if (baseBottom && rect.bottom + gap + popperRect.height > vh - margin && rect.top - gap - popperRect.height >= margin) {
    placeBottom = false;
  }
  const suffix = props.placement.endsWith('-start') ? '-start' : props.placement.endsWith('-end') ? '-end' : '';
  resolvedPlacement.value = `${placeBottom ? 'bottom' : 'top'}${suffix}` as UiTooltipPlacement;

  let left: number;
  if (suffix === '-start') {
    left = rect.left;
  } else if (suffix === '-end') {
    left = rect.right - popperRect.width;
  } else {
    left = rect.left + (rect.width - popperRect.width) / 2;
  }
  const maxLeft = Math.max(margin, vw - popperRect.width - margin);
  left = Math.min(Math.max(margin, left), maxLeft);
  const top = placeBottom
    ? Math.min(vh - popperRect.height - margin, rect.bottom + gap)
    : Math.max(margin, rect.top - popperRect.height - gap);

  popperStyle.value = {
    position: 'fixed',
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
    zIndex: '2050',
    visibility: 'visible',
  };
}

function showNow(): void {
  resolvedPlacement.value = props.placement;
  popperStyle.value = {
    position: 'fixed',
    top: '0px',
    left: '0px',
    zIndex: '2050',
    visibility: 'hidden',
  };
  visible.value = true;
  syncAriaDescribedBy(true);
  document.addEventListener('keydown', handleEscapeKey);
  void nextTick(updatePosition);
}

function scheduleShow(): void {
  if (props.disabled) return;
  clearTimers();
  if (props.showAfter <= 0) {
    showNow();
    return;
  }
  showTimer = setTimeout(() => {
    showTimer = undefined;
    showNow();
  }, props.showAfter);
}

function scheduleHide(): void {
  clearTimers();
  const delay = props.enterable ? Math.max(props.hideAfter, 60) : props.hideAfter;
  if (delay <= 0) {
    hide();
    return;
  }
  hideTimer = setTimeout(() => {
    hideTimer = undefined;
    hide();
  }, delay);
}

function hide(): void {
  clearTimers();
  visible.value = false;
  syncAriaDescribedBy(false);
  detachEscape();
}

function handleTriggerEnter(): void {
  scheduleShow();
}

function handleTriggerLeave(): void {
  scheduleHide();
}

function handleTriggerFocusIn(): void {
  scheduleShow();
}

function handleTriggerFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget as Node | null;
  if (props.enterable && next && (popperRef.value?.contains(next) || triggerRef.value?.contains(next))) return;
  scheduleHide();
}

function handlePopperEnter(): void {
  if (!props.enterable) return;
  clearTimers();
}

function handlePopperLeave(): void {
  if (!props.enterable) return;
  scheduleHide();
}

function handlePopperFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget as Node | null;
  if (next && (popperRef.value?.contains(next) || triggerRef.value?.contains(next))) return;
  scheduleHide();
}

watch(() => props.disabled, (isDisabled) => {
  if (isDisabled) hide();
});

onBeforeUnmount(hide);

defineExpose<UiTooltipInstance>({
  hide,
  onClose: hide,
});
</script>

<style>
.ui-tooltip-trigger {
  display: contents;
}

.ui-tooltip-popper.el-popper {
  position: fixed;
  z-index: 2050;
  pointer-events: auto;
  box-sizing: border-box;
}

.ui-tooltip-popper.el-popper .el-popper__arrow {
  position: absolute;
  width: 10px;
  height: 10px;
  left: 50%;
  margin-left: -5px;
  pointer-events: none;
}

.ui-tooltip-popper.el-popper[data-popper-placement^="top"] .el-popper__arrow {
  bottom: -5px;
}

.ui-tooltip-popper.el-popper[data-popper-placement^="bottom"] .el-popper__arrow {
  top: -5px;
}

.ui-tooltip-popper.el-popper .el-popper__arrow::before {
  content: '';
  position: absolute;
  width: 10px;
  height: 10px;
  transform: rotate(45deg);
  box-sizing: border-box;
}

.fr-tooltip-fade-enter-active,
.popup-brand-tooltip-enter-active {
  transition: opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-tooltip-fade-leave-active,
.popup-brand-tooltip-leave-active {
  pointer-events: none;
  transition: opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-tooltip-fade-enter-from,
.fr-tooltip-fade-leave-to,
.popup-brand-tooltip-enter-from,
.popup-brand-tooltip-leave-to {
  opacity: 0;
  transform: translateY(2px) scale(0.98);
}

.fr-tooltip-fade-enter-from[data-popper-placement^="bottom"],
.fr-tooltip-fade-leave-to[data-popper-placement^="bottom"],
.popup-brand-tooltip-enter-from[data-popper-placement^="bottom"],
.popup-brand-tooltip-leave-to[data-popper-placement^="bottom"] {
  transform: translateY(-2px) scale(0.98);
}

@media (prefers-reduced-motion: reduce) {
  .fr-tooltip-fade-enter-active,
  .fr-tooltip-fade-leave-active,
  .popup-brand-tooltip-enter-active,
  .popup-brand-tooltip-leave-active {
    transition: none;
  }
}
</style>
