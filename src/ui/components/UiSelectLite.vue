<!--
 @file src/ui/components/UiSelectLite.vue
 文件职责：提供零 Element Plus 依赖的轻量可搜索单选/多选下拉控件，用于 Popup 与文档翻译等首屏敏感界面。
 主要内容：原生 combobox 触发器与 Teleport listbox 弹层，支持单选与 multiple 多选模式（#tag 槽位、aria-multiselectable、切换不关闭弹层）、关键字筛选、ArrowUp/ArrowDown/Home/End/Enter/Space/Escape 键盘导航、ARIA aria-expanded/aria-controls/aria-activedescendant/aria-selected、按需挂接外部点击与重定位监听、触屏可见视口高度变量及完整卸载清理。
 模块边界：不读写配置或浏览器持久化状态，仅受控发射 update:modelValue 与 visibleChange。
-->
<template>
  <div
    ref="rootRef"
    class="fr-select-lite"
    :class="{
      'is-open': open,
      'is-disabled': disabled,
      'is-multiple': multiple,
      'fr-select-lite--wrap-label': wrapLabel && !open,
    }"
  >
    <button
      ref="triggerRef"
      type="button"
      class="fr-select-lite__trigger"
      role="combobox"
      aria-haspopup="listbox"
      :aria-expanded="open"
      :aria-controls="listboxId"
      :aria-activedescendant="open && activeOptionId ? activeOptionId : undefined"
      :aria-disabled="disabled ? 'true' : undefined"
      :disabled="disabled"
      :title="title"
      v-bind="$attrs"
      @click="toggleOpen"
      @keydown="handleKeydown"
    >
      <span class="fr-select-lite__label">
        <slot v-if="multiple" name="tag" :values="selectedValues" :count="selectedValues.length">
          {{ selectedLabel }}
        </slot>
        <slot v-else name="label">{{ selectedLabel }}</slot>
      </span>
      <svg class="fr-select-lite__caret" viewBox="0 0 16 16" aria-hidden="true">
        <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>

    <Teleport to="body">
      <Transition name="fr-select-lite-pop">
        <div
          v-if="open"
          ref="popperRef"
          class="fr-select-lite-popper"
          :class="popperClass"
          :data-placement="popperCoords.up ? 'top' : 'bottom'"
          :style="popperStyle"
          @pointerdown.stop
        >
          <div v-if="filterable" class="fr-select-lite__search-wrap">
            <svg v-if="showSearchIcon" class="fr-select-lite__search-icon" viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="8.5" cy="8.5" r="5.5" />
              <path d="m12.5 12.5 4 4" />
            </svg>
            <input
              ref="searchInputRef"
              v-model="query"
              type="text"
              class="fr-select-lite__search"
              role="searchbox"
              :placeholder="searchPlaceholder"
              :aria-label="searchPlaceholder"
              autocomplete="off"
              @keydown="handleKeydown"
            >
          </div>
          <div
            :id="listboxId"
            ref="listRef"
            role="listbox"
            class="fr-select-lite__list"
            :aria-multiselectable="multiple ? 'true' : undefined"
          >
            <div v-if="options.length === 0" class="fr-select-lite__empty">{{ noDataText }}</div>
            <div v-else-if="filteredOptions.length === 0" class="fr-select-lite__empty">{{ noMatchText }}</div>
            <div
              v-for="(item, index) in filteredOptions"
              :id="optionDomId(index)"
              :key="item.value"
              role="option"
              class="fr-select-lite__option"
              :class="{
                'is-selected': isSelected(item.value),
                'is-active': index === activeIndex,
                'is-disabled': Boolean(item.disabled),
              }"
              :aria-selected="isSelected(item.value)"
              :aria-disabled="item.disabled ? 'true' : undefined"
              :data-value="item.value"
              :data-i18n-ignore="ignoreI18n ? '' : undefined"
              @pointerenter="setActiveIndex(index)"
              @click="chooseItem(item)"
            >
              {{ item.label }}
            </div>
          </div>
          <div v-if="$slots.footer" class="fr-select-lite__footer">
            <slot name="footer" />
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onDeactivated, ref, shallowRef, useId, watch} from 'vue';

export type UiSelectLiteValue = string | number;

export interface UiSelectLiteOption {
  readonly value: UiSelectLiteValue;
  readonly label: string;
  readonly disabled?: boolean;
}

defineOptions({inheritAttrs: false});

const props = withDefaults(defineProps<{
  modelValue: UiSelectLiteValue | readonly UiSelectLiteValue[];
  options: readonly UiSelectLiteOption[];
  multiple?: boolean;
  placeholder?: string;
  disabled?: boolean;
  title?: string;
  filterable?: boolean;
  showSearchIcon?: boolean;
  wrapLabel?: boolean;
  popperClass?: string;
  touchHeight?: number | null;
  searchPlaceholder?: string;
  noMatchText?: string;
  noDataText?: string;
  ignoreI18n?: boolean;
}>(), {
  multiple: false,
  placeholder: '',
  disabled: false,
  filterable: false,
  showSearchIcon: true,
  wrapLabel: true,
  touchHeight: null,
  searchPlaceholder: '',
  noMatchText: 'No matching data',
  noDataText: 'No data',
  ignoreI18n: false,
});

const emit = defineEmits<{
  (event: 'update:modelValue', value: any): void;
  (event: 'visibleChange', open: boolean): void;
}>();

const listboxId = `fr-select-lite-list-${useId()}`;
const rootRef = shallowRef<HTMLElement | null>(null);
const triggerRef = shallowRef<HTMLButtonElement | null>(null);
const popperRef = shallowRef<HTMLElement | null>(null);
const searchInputRef = shallowRef<HTMLInputElement | null>(null);
const listRef = shallowRef<HTMLElement | null>(null);

const open = ref(false);
const query = ref('');
const activeIndex = ref(0);
const popperCoords = ref<{top: number; left?: number; right?: number; width: number; maxWidth: number; maxHeight: number; up: boolean}>({
  top: 0,
  left: 0,
  width: 220,
  maxWidth: 320,
  maxHeight: 320,
  up: false,
});

const selectedValues = computed<UiSelectLiteValue[]>(() =>
  Array.isArray(props.modelValue) ? [...props.modelValue] : [],
);

function isSelected(value: UiSelectLiteValue): boolean {
  return props.multiple ? selectedValues.value.includes(value) : value === props.modelValue;
}

const selectedLabel = computed(() => {
  if (props.multiple) {
    if (selectedValues.value.length === 0) return props.placeholder;
    return selectedValues.value
      .map(value => props.options.find(item => item.value === value)?.label ?? String(value))
      .join(', ');
  }
  return props.options.find(item => item.value === props.modelValue)?.label ?? String(props.modelValue);
});

const filteredOptions = computed(() => {
  const term = query.value.trim().toLowerCase();
  if (!props.filterable || !term) return props.options;
  return props.options.filter(item =>
    item.label.toLowerCase().includes(term) || String(item.value).toLowerCase().includes(term),
  );
});

const optionDomId = (index: number) => `${listboxId}-opt-${index}`;
const activeOptionId = computed(() => (filteredOptions.value[activeIndex.value] ? optionDomId(activeIndex.value) : ''));

const popperStyle = computed(() => {
  const coords = popperCoords.value;
  return {
    position: 'fixed' as const,
    top: coords.up ? undefined : `${coords.top}px`,
    bottom: coords.up ? `${Math.max(4, window.innerHeight - coords.top)}px` : undefined,
    left: coords.left !== undefined ? `${coords.left}px` : undefined,
    right: coords.right !== undefined ? `${coords.right}px` : undefined,
    minWidth: `${coords.width}px`,
    maxWidth: `${coords.maxWidth}px`,
    maxHeight: `${coords.maxHeight}px`,
    ...(props.touchHeight ? {'--fluentread-popup-language-height': `${props.touchHeight}px`} : {}),
  };
});

function updatePosition(): void {
  if (!triggerRef.value) return;
  const rect = triggerRef.value.getBoundingClientRect();
  const viewportHeight = props.touchHeight ?? window.innerHeight;
  const viewportWidth = window.innerWidth;
  const spaceBelow = Math.max(0, viewportHeight - rect.bottom - 8);
  const spaceAbove = Math.max(0, rect.top - 8);
  const maxAllowed = Math.min(320, Math.max(120, viewportHeight - 16));
  const up = spaceBelow < 180 && spaceAbove > spaceBelow;
  const avail = Math.min(maxAllowed, Math.max(120, up ? spaceAbove : spaceBelow));
  const width = Math.min(Math.max(rect.width, props.filterable ? 220 : rect.width), viewportWidth - 16);
  const alignRight = rect.left + rect.width / 2 > viewportWidth / 2;
  let left: number | undefined;
  let right: number | undefined;
  let maxWidth = viewportWidth - 16;
  if (alignRight) {
    const desiredRight = Math.max(8, viewportWidth - rect.right);
    const availableLeft = viewportWidth - desiredRight - 8;
    if (availableLeft >= width) {
      right = desiredRight;
      maxWidth = availableLeft;
    } else {
      right = 8;
    }
  } else {
    const desiredLeft = Math.max(8, rect.left);
    const availableRight = viewportWidth - desiredLeft - 8;
    if (availableRight >= width) {
      left = desiredLeft;
      maxWidth = availableRight;
    } else {
      left = 8;
    }
  }
  popperCoords.value = {
    top: up ? rect.top - 6 : rect.bottom + 6,
    left,
    right,
    width,
    maxWidth,
    maxHeight: avail,
    up,
  };
}

function syncActiveToSelected(): void {
  const idx = filteredOptions.value.findIndex(item => isSelected(item.value) && !item.disabled);
  activeIndex.value = idx >= 0 ? idx : Math.max(0, filteredOptions.value.findIndex(item => !item.disabled));
}

function scrollActiveIntoView(): void {
  (listRef.value?.children[activeIndex.value] as HTMLElement | undefined)?.scrollIntoView?.({block: 'nearest'});
}

function setOpen(next: boolean, restoreFocus = false): void {
  if (open.value === next) return;
  open.value = next;
  emit('visibleChange', next);
  if (next) {
    query.value = '';
    syncActiveToSelected();
    updatePosition();
    void nextTick(() => {
      updatePosition();
      if (props.filterable) searchInputRef.value?.focus?.();
      scrollActiveIntoView();
    });
  } else if (restoreFocus) {
    triggerRef.value?.focus?.();
  }
}

function toggleOpen(): void {
  setOpen(!open.value);
}

function chooseItem(item: UiSelectLiteOption): void {
  if (item.disabled) return;
  if (props.multiple) {
    const next = selectedValues.value.includes(item.value)
      ? selectedValues.value.filter(value => value !== item.value)
      : [...selectedValues.value, item.value];
    emit('update:modelValue', next);
    return;
  }
  emit('update:modelValue', item.value);
  setOpen(false, true);
}

function setActiveIndex(index: number): void {
  const item = filteredOptions.value[index];
  if (item && !item.disabled) activeIndex.value = index;
}

function moveActive(step: 1 | -1): void {
  const list = filteredOptions.value;
  if (!list.length) return;
  let index = activeIndex.value;
  for (let i = 0; i < list.length; i += 1) {
    index = (index + step + list.length) % list.length;
    if (!list[index]?.disabled) {
      activeIndex.value = index;
      scrollActiveIntoView();
      return;
    }
  }
}

function handleKeydown(event: KeyboardEvent): void {
  if (props.disabled) return;
  if (!open.value) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setOpen(true);
    }
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    setOpen(false, true);
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    moveActive(1);
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    moveActive(-1);
    return;
  }
  if (event.key === 'Home') {
    event.preventDefault();
    const first = filteredOptions.value.findIndex(item => !item.disabled);
    if (first >= 0) { activeIndex.value = first; scrollActiveIntoView(); }
    return;
  }
  if (event.key === 'End') {
    event.preventDefault();
    for (let i = filteredOptions.value.length - 1; i >= 0; i -= 1) {
      if (!filteredOptions.value[i]?.disabled) { activeIndex.value = i; scrollActiveIntoView(); break; }
    }
    return;
  }
  if (event.key === 'Enter' || (event.key === ' ' && event.target !== searchInputRef.value)) {
    event.preventDefault();
    const item = filteredOptions.value[activeIndex.value];
    if (item && !item.disabled) chooseItem(item);
  }
}

function handlePointerOutside(event: Event): void {
  const target = event.target as Node | null;
  if (!target || rootRef.value?.contains(target) || popperRef.value?.contains(target)) return;
  setOpen(false);
}

let listening = false;
function attachOpenListeners(): void {
  detachOpenListeners();
  document.addEventListener('pointerdown', handlePointerOutside, true);
  window.addEventListener('resize', updatePosition);
  window.addEventListener('scroll', updatePosition, true);
  listening = true;
}
function detachOpenListeners(): void {
  if (!listening) return;
  document.removeEventListener('pointerdown', handlePointerOutside, true);
  window.removeEventListener('resize', updatePosition);
  window.removeEventListener('scroll', updatePosition, true);
  listening = false;
}

watch(open, value => {
  if (value) attachOpenListeners();
  else detachOpenListeners();
}, {flush: 'sync'});

watch(() => props.disabled, isDisabled => {
  if (isDisabled && open.value) setOpen(false);
});

watch(() => props.touchHeight, () => {
  if (open.value) updatePosition();
});

watch(filteredOptions, () => {
  if (open.value) syncActiveToSelected();
});

onDeactivated(() => {
  setOpen(false);
  detachOpenListeners();
});
onBeforeUnmount(() => {
  detachOpenListeners();
});

defineExpose({
  focus: () => triggerRef.value?.focus?.(),
  blur: () => {
    setOpen(false);
    triggerRef.value?.blur?.();
  },
});
</script>

<style>
.fr-select-lite { position: relative; min-width: 0; width: 100%; }
.fr-select-lite__trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: var(--fr-control-min-height, 38px);
  padding: 6px 12px;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface, var(--fr-color-surface));
  color: var(--ink, var(--fr-color-ink));
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition:
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.fr-select-lite__trigger:not(:disabled):hover {
  border-color: var(--fr-color-line-strong, var(--line, var(--fr-color-line)));
  background: var(--fr-color-surface-hover, var(--surface-soft, var(--fr-color-surface-soft)));
}
.fr-select-lite__trigger:not(:disabled):active {
  transform: scale(0.99);
}
.fr-select-lite__trigger:focus-visible,
.fr-select-lite.is-open .fr-select-lite__trigger {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
  outline-offset: 2px;
  border-color: var(--brand-strong, var(--fr-color-brand-strong));
  background: var(--surface, var(--fr-color-surface));
}
.fr-select-lite__trigger:disabled { opacity: 0.6; cursor: not-allowed; }
.fr-select-lite__label { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fr-select-lite--wrap-label .fr-select-lite__label { white-space: normal; overflow: visible; line-height: 1.4; overflow-wrap: break-word; word-break: normal; }
.fr-select-lite__caret { width: 14px; height: 14px; flex: none; color: var(--muted, var(--fr-color-muted)); transition: transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)); }
.fr-select-lite.is-open .fr-select-lite__caret { transform: rotate(180deg); }

.fr-select-lite-popper {
  z-index: 2600;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--fr-surface-elevated, var(--surface, var(--fr-color-surface)));
  box-shadow: var(--fr-shadow-md, var(--fr-menu-shadow));
  overflow: hidden;
}
.fr-select-lite__search-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px 6px;
  border-bottom: 1px solid var(--fr-border-subtle, var(--line, var(--fr-color-line)));
}
.fr-select-lite__search-icon { width: 14px; height: 14px; flex: none; fill: none; stroke: var(--muted, var(--fr-color-muted)); stroke-width: 1.5; stroke-linecap: round; }
.fr-select-lite__search {
  width: 100%;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--ink, var(--fr-color-ink));
  font-size: var(--fr-text-base, 13px);
  padding: 2px 0;
}
.fr-select-lite__list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px;
  overscroll-behavior: contain;
}
.fr-select-lite__option {
  display: flex;
  align-items: center;
  position: relative;
  min-height: 32px;
  margin: 0;
  padding: 6px 32px 6px 10px;
  border-radius: var(--fr-radius-sm, 8px);
  color: var(--ink, var(--fr-color-ink));
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  line-height: 1.45;
  cursor: pointer;
  overflow-wrap: break-word;
  word-break: normal;
  transition:
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.fr-select-lite__option.is-active:not(.is-disabled) { background: var(--fr-color-surface-hover, var(--surface-soft, var(--fr-color-surface-soft))); }
.fr-select-lite__option.is-selected {
  color: var(--brand-strong, var(--fr-color-brand-strong));
  background: var(--brand-soft, var(--fr-color-brand-soft));
}
.fr-select-lite__option.is-selected::after {
  content: '';
  position: absolute;
  right: 12px;
  top: 50%;
  width: 5px;
  height: 9px;
  border: solid currentColor;
  border-width: 0 1.7px 1.7px 0;
  transform: translateY(-65%) rotate(45deg);
}
.fr-select-lite__option.is-disabled { color: var(--muted, var(--fr-color-muted)); opacity: 0.6; cursor: not-allowed; }
.fr-select-lite__empty { padding: 16px 12px; color: var(--muted, var(--fr-color-muted)); font-size: var(--fr-text-sm, 12px); text-align: center; }
.fr-select-lite-pop-enter-active {
  transition:
    opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.fr-select-lite-pop-leave-active {
  pointer-events: none;
  transition:
    opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.fr-select-lite-pop-enter-from,
.fr-select-lite-pop-leave-to {
  opacity: 0;
  transform: translate3d(0, -4px, 0) scale(0.98);
}
.fr-select-lite-pop-enter-from[data-placement="top"],
.fr-select-lite-pop-leave-to[data-placement="top"] {
  transform: translate3d(0, 4px, 0) scale(0.98);
}
.fr-select-lite__footer { border-top: 1px solid var(--fr-border-subtle, var(--line, var(--fr-color-line))); padding: 4px; }

@media (prefers-reduced-motion: reduce) {
  .fr-select-lite__trigger,
  .fr-select-lite__caret,
  .fr-select-lite__option,
  .fr-select-lite-pop-enter-active,
  .fr-select-lite-pop-leave-active {
    transition: none;
    animation: none;
  }
  .fr-select-lite__trigger:not(:disabled):active { transform: none; }
}
:root[data-reduced-motion="true"] .fr-select-lite__trigger,
:root[data-reduced-motion="true"] .fr-select-lite__caret,
:root[data-reduced-motion="true"] .fr-select-lite__option,
:root[data-reduced-motion="true"] .fr-select-lite-pop-enter-active,
:root[data-reduced-motion="true"] .fr-select-lite-pop-leave-active {
  transition: none;
  animation: none;
}
@media (forced-colors: active) {
  .fr-select-lite__trigger,
  .fr-select-lite-popper {
    border: 1px solid ButtonText;
    forced-color-adjust: auto;
  }
  .fr-select-lite__trigger:focus-visible { outline: 2px solid Highlight; }
}
@media (any-pointer: coarse) {
  .fr-select-lite__trigger,
  .fr-select-lite__option {
    min-height: 44px;
  }
  .fr-select-lite__search { font-size: 16px; }
}
</style>
