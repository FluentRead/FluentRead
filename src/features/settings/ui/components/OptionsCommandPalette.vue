<!--
 * @file src/features/settings/ui/components/OptionsCommandPalette.vue
 * 文件职责：实现 Options 设置中心的 cmdk 风格全局命令面板，提供毛玻璃浮层、光束边框、分组实时检索、匹配高亮与全键盘导航。
 * 主要内容：复用 useModalFocusTrap 管理焦点陷阱、背景 inert 隔离与 Escape 关闭归还焦点；集成 FrBorderBeam、.fr-glass-surface 与 highlightPaletteSegments 高亮片段渲染；支持最近使用、快捷操作与设置项三组展示及 ArrowUp/ArrowDown/Home/End/Enter 键盘闭环，使用结构化 kbd 快捷键底栏与完整四维无障碍样式（焦点环、降动效、高对比、粗指针）。
 * 模块边界：仅负责命令面板的展示、过滤交互与键盘导航，不直接修改配置存储或路由状态；选项执行与最近记录持久化由宿主组件通过 select 事件完成。
 -->
<template>
  <Transition name="fr-options-palette" :css="supportsCssTransition">
    <div
      v-if="modelValue"
      class="fr-options-palette-backdrop"
      data-testid="options-command-palette-backdrop"
      @click.self="close"
    >
    <div
      ref="dialogRef"
      class="fr-options-palette-panel fr-glass-surface"
      role="dialog"
      aria-modal="true"
      :aria-label="t('uiCraft.optionsPalette.title')"
      data-testid="options-command-palette"
      @keydown="handleDialogKeydown"
    >
      <FrBorderBeam :active="modelValue" tone="brand" />

      <div class="fr-options-palette-header">
        <UiIcon name="search" :size="16" class="fr-options-palette-search-icon" />
        <input
          ref="inputRef"
          v-model="searchQuery"
          type="search"
          class="fr-options-palette-input"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          :aria-controls="listboxId"
          :aria-activedescendant="activeOptionDomId"
          :placeholder="t('uiCraft.optionsPalette.placeholder')"
          :aria-label="t('uiCraft.optionsPalette.placeholder')"
          data-testid="options-command-palette-input"
          @keydown="handleInputKeydown"
        />
        <button
          type="button"
          class="fr-options-palette-close"
          :aria-label="t('uiCraft.optionsPalette.footerClose')"
          data-testid="options-command-palette-close"
          @click="close"
        >
          <kbd>Esc</kbd>
        </button>
      </div>

      <div
        v-if="flatOptions.length > 0"
        :id="listboxId"
        ref="listboxRef"
        class="fr-options-palette-list"
        role="listbox"
        :aria-label="t('uiCraft.optionsPalette.title')"
      >
        <section
          v-for="group in groups"
          :key="group.id"
          class="fr-options-palette-group"
          role="group"
          :aria-labelledby="groupHeadingId(group.id)"
        >
          <h3 :id="groupHeadingId(group.id)" class="fr-options-palette-group-title">
            {{ groupLabel(group.id) }}
          </h3>
          <button
            v-for="entry in group.entries"
            :id="entry.domId"
            :key="entry.domId"
            type="button"
            role="option"
            tabindex="-1"
            class="fr-options-palette-option"
            :class="{ 'is-active': entry.flatIndex === activeIndex }"
            :aria-selected="entry.flatIndex === activeIndex"
            :data-option-id="entry.item.id"
            :data-group="group.id"
            @mouseenter="activeIndex = entry.flatIndex"
            @click="selectItem(entry.item)"
          >
            <span class="fr-options-palette-option-copy">
              <strong class="fr-options-palette-option-label">
                <template
                  v-for="(seg, idx) in highlightPaletteSegments(entry.item.label, searchQuery)"
                  :key="idx"
                >
                  <mark v-if="seg.matched" class="fr-options-palette-mark">{{ seg.text }}</mark>
                  <span v-else>{{ seg.text }}</span>
                </template>
              </strong>
              <small
                v-if="entry.item.description"
                class="fr-options-palette-option-desc"
              >
                <template
                  v-for="(seg, idx) in highlightPaletteSegments(entry.item.description, searchQuery)"
                  :key="idx"
                >
                  <mark v-if="seg.matched" class="fr-options-palette-mark">{{ seg.text }}</mark>
                  <span v-else>{{ seg.text }}</span>
                </template>
              </small>
            </span>
            <span class="fr-options-palette-option-meta">
              <span v-if="entry.item.badge" class="fr-options-palette-badge">{{ entry.item.badge }}</span>
              <kbd v-if="entry.item.shortcut" class="fr-options-palette-kbd">{{ entry.item.shortcut }}</kbd>
              <UiIcon name="arrow-right" :size="14" class="fr-options-palette-arrow" />
            </span>
          </button>
        </section>
      </div>

      <div
        v-else
        class="fr-options-palette-empty"
        role="status"
        data-testid="options-command-palette-empty"
      >
        {{ t('uiCraft.optionsPalette.empty') }}
      </div>

      <footer class="fr-options-palette-footer" aria-hidden="true">
        <span class="fr-options-palette-hint">
          <kbd>↑</kbd><kbd>↓</kbd>
          <span>{{ t('uiCraft.optionsPalette.footerNavigate') }}</span>
        </span>
        <span class="fr-options-palette-hint">
          <kbd>↵</kbd>
          <span>{{ t('uiCraft.optionsPalette.footerSelect') }}</span>
        </span>
        <span class="fr-options-palette-hint">
          <kbd>Esc</kbd>
          <span>{{ t('uiCraft.optionsPalette.footerClose') }}</span>
        </span>
      </footer>
    </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  buildOptionsPaletteGroups,
  highlightPaletteSegments,
  type OptionsPaletteGroupId,
  type OptionsPaletteItem,
} from '@/src/features/settings/model/optionsCommandPalette';
import FrBorderBeam from '@/src/ui/components/FrBorderBeam.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import { useUiI18n } from '@/src/ui/i18n/useUiI18n';
import { useModalFocusTrap } from '@/src/ui/useModalFocusTrap';

let instanceCounter = 0;
const supportsCssTransition = typeof requestAnimationFrame === 'function';

interface IndexedPaletteEntry {
  readonly domId: string;
  readonly flatIndex: number;
  readonly item: OptionsPaletteItem;
}

interface IndexedPaletteGroup {
  readonly id: OptionsPaletteGroupId;
  readonly entries: IndexedPaletteEntry[];
}

const props = withDefaults(defineProps<{
  modelValue: boolean;
  items: readonly OptionsPaletteItem[];
  recentIds?: readonly string[];
}>(), {
  recentIds: () => [],
});

const emit = defineEmits<{
  'update:modelValue': [open: boolean];
  select: [item: OptionsPaletteItem];
}>();

const { t } = useUiI18n();
const instanceId = ++instanceCounter;
const listboxId = `fr-options-palette-list-${instanceId}`;
const dialogRef = ref<HTMLElement | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);
const listboxRef = ref<HTMLElement | null>(null);
const searchQuery = ref('');
const activeIndex = ref(0);

const close = () => {
  emit('update:modelValue', false);
};

const { onKeydown: handleDialogKeydown } = useModalFocusTrap({
  isOpen: () => props.modelValue,
  dialogRef,
  initialFocus: () => inputRef.value,
  onEscape: close,
  preventScroll: true,
});

const rawGroups = computed(() =>
  buildOptionsPaletteGroups(props.items, searchQuery.value, props.recentIds),
);

const indexedData = computed(() => {
  const groups: IndexedPaletteGroup[] = [];
  const flatOptions: IndexedPaletteEntry[] = [];
  let flatIndex = 0;
  for (const group of rawGroups.value) {
    const entries: IndexedPaletteEntry[] = [];
    for (const item of group.items) {
      const safeId = item.id.replace(/[^a-zA-Z0-9_-]/gu, '-');
      const entry: IndexedPaletteEntry = {
        domId: `fr-options-palette-opt-${instanceId}-${group.id}-${safeId}-${flatIndex}`,
        flatIndex,
        item,
      };
      entries.push(entry);
      flatOptions.push(entry);
      flatIndex += 1;
    }
    groups.push({ id: group.id, entries });
  }
  return { groups, flatOptions };
});

const groups = computed(() => indexedData.value.groups);
const flatOptions = computed(() => indexedData.value.flatOptions);

const activeOptionDomId = computed(() => flatOptions.value[activeIndex.value]?.domId);

const groupHeadingId = (id: OptionsPaletteGroupId) =>
  `fr-options-palette-group-${instanceId}-${id}`;

const groupLabel = (id: OptionsPaletteGroupId): string => {
  if (id === 'recent') return t('uiCraft.optionsPalette.groupRecent');
  if (id === 'quick-actions') return t('uiCraft.optionsPalette.groupQuickActions');
  return t('uiCraft.optionsPalette.groupSettings');
};

watch(() => props.modelValue, (open) => {
  if (open) {
    searchQuery.value = '';
    activeIndex.value = 0;
  }
});

watch(searchQuery, () => {
  activeIndex.value = 0;
});

watch(flatOptions, (list) => {
  if (activeIndex.value >= list.length) {
    activeIndex.value = Math.max(0, list.length - 1);
  }
});

const scrollActiveIntoView = () => {
  void nextTick(() => {
    const domId = activeOptionDomId.value;
    if (!domId || !listboxRef.value) return;
    const option = listboxRef.value.querySelector<HTMLElement>(`#${domId}`);
    option?.scrollIntoView?.({ block: 'nearest' });
  });
};

const selectItem = (item: OptionsPaletteItem) => {
  emit('select', item);
  emit('update:modelValue', false);
};

const handleInputKeydown = (event: KeyboardEvent) => {
  if (event.isComposing) return;
  const count = flatOptions.value.length;
  if (event.key === 'ArrowDown') {
    if (count === 0) return;
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % count;
    scrollActiveIntoView();
    return;
  }
  if (event.key === 'ArrowUp') {
    if (count === 0) return;
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + count) % count;
    scrollActiveIntoView();
    return;
  }
  if (event.key === 'Home') {
    if (count === 0) return;
    event.preventDefault();
    activeIndex.value = 0;
    scrollActiveIntoView();
    return;
  }
  if (event.key === 'End') {
    if (count === 0) return;
    event.preventDefault();
    activeIndex.value = count - 1;
    scrollActiveIntoView();
    return;
  }
  if (event.key === 'Enter') {
    const current = flatOptions.value[activeIndex.value];
    if (!current) return;
    event.preventDefault();
    selectItem(current.item);
  }
};
</script>

<style scoped>
.fr-options-palette-backdrop {
  --fr-palette-specular: rgba(255, 255, 255, 0.72);
  --fr-palette-key-bevel: rgba(15, 23, 42, 0.08);
  position: fixed;
  inset: 0;
  z-index: 2100;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: min(14vh, 112px) 16px 24px;
  background-color: color-mix(in srgb, var(--fr-color-ink) 32%, transparent);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

:global(:root.dark) .fr-options-palette-backdrop {
  --fr-palette-specular: rgba(255, 255, 255, 0.10);
  --fr-palette-key-bevel: rgba(0, 0, 0, 0.34);
}

.fr-options-palette-panel {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(620px, 100%);
  max-height: min(588px, calc(100dvh - 120px));
  overflow: hidden;
  border-radius: var(--fr-radius-xl, 16px);
  border: 1px solid var(--fr-glass-border, var(--fr-color-line));
  background-color: color-mix(in srgb, var(--fr-color-surface) 95%, transparent);
  backdrop-filter: blur(18px) saturate(1.4);
  -webkit-backdrop-filter: blur(18px) saturate(1.4);
  box-shadow: inset 0 1px 0 var(--fr-palette-specular), var(--fr-shadow-lg);
  color: var(--fr-color-ink);
  transform-origin: top center;
}

.fr-options-palette-enter-active,
.fr-options-palette-leave-active {
  transition: opacity 180ms var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-options-palette-enter-active .fr-options-palette-panel {
  transition:
    opacity 180ms var(--fr-ease-spring, cubic-bezier(0.22, 1, 0.36, 1)),
    transform 180ms var(--fr-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
}

.fr-options-palette-leave-active .fr-options-palette-panel {
  transition:
    opacity 140ms var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform 140ms var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-options-palette-enter-from,
.fr-options-palette-leave-to {
  opacity: 0;
}

.fr-options-palette-enter-from .fr-options-palette-panel,
.fr-options-palette-leave-to .fr-options-palette-panel {
  opacity: 0;
  transform: translate3d(0, -6px, 0) scale(0.97);
}

.fr-options-palette-header {
  display: flex;
  flex: none;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-options-palette-header:focus-within {
  border-bottom-color: color-mix(in srgb, var(--fr-color-brand) 55%, var(--fr-border-subtle, var(--fr-color-line)));
}

.fr-options-palette-search-icon {
  flex: none;
  color: var(--fr-color-muted);
}

.fr-options-palette-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 32px;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--fr-color-ink);
  font: inherit;
  font-size: var(--fr-text-md, 14px);
  line-height: var(--fr-leading-ui, 1.45);
}

.fr-options-palette-input::placeholder {
  color: var(--fr-color-muted);
}

.fr-options-palette-input:focus-visible {
  outline: 0;
}

.fr-options-palette-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 36px;
  min-height: 26px;
  padding: 2px 7px;
  border: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  border-radius: var(--fr-radius-xs, 6px);
  background-color: var(--fr-color-surface-soft);
  box-shadow: inset 0 -1px 0 var(--fr-palette-key-bevel);
  color: var(--fr-color-muted);
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    transform var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease);
}

.fr-options-palette-close:hover {
  background-color: var(--fr-color-surface-hover);
  border-color: var(--fr-color-line-strong);
  color: var(--fr-color-ink);
}

.fr-options-palette-close:active {
  transform: scale(0.96);
}

.fr-options-palette-close:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
  outline-offset: 2px;
}

.fr-options-palette-close kbd,
.fr-options-palette-kbd,
.fr-options-palette-hint kbd {
  font-family: var(--fr-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.2;
}

.fr-options-palette-list {
  position: relative;
  z-index: 0;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 8px 14px;
  scroll-padding-block: 8px 14px;
  overscroll-behavior: contain;
}

.fr-options-palette-group + .fr-options-palette-group {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--fr-border-subtle, var(--fr-color-line));
}

.fr-options-palette-group-title {
  margin: 0 0 4px;
  padding: 2px 10px;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  line-height: var(--fr-leading-ui, 1.45);
  letter-spacing: var(--fr-tracking-label, 0.04em);
}

.fr-options-palette-option {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-height: 42px;
  padding: 8px 10px 8px 13px;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-sm, 8px);
  background-color: transparent;
  color: var(--fr-color-ink);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    transform var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease);
}

.fr-options-palette-option::before {
  content: "";
  position: absolute;
  left: 3px;
  top: 7px;
  bottom: 7px;
  width: 2.5px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-brand-strong);
  opacity: 0;
  transform: scaleY(0.4);
  transform-origin: center;
  transition:
    opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-fast, 160ms) var(--fr-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
}

.fr-options-palette-option:hover {
  background-color: var(--fr-color-surface-hover);
}

.fr-options-palette-option.is-active {
  border-color: var(--fr-color-brand-border);
  background-color: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
}

.fr-options-palette-option.is-active::before {
  opacity: 1;
  transform: scaleY(1);
}

.fr-options-palette-option:active {
  transform: scale(0.992);
}

.fr-options-palette-option:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
  outline-offset: -2px;
}

.fr-options-palette-option-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 2px;
}

.fr-options-palette-option-label {
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  line-height: var(--fr-leading-ui, 1.45);
  overflow-wrap: anywhere;
}

.fr-options-palette-option-desc {
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: var(--fr-leading-ui, 1.4);
  overflow-wrap: anywhere;
}

.fr-options-palette-option.is-active .fr-options-palette-option-desc {
  color: var(--fr-color-brand-on-soft, var(--fr-color-brand-strong));
}

.fr-options-palette-mark {
  padding: 0 1px;
  border-radius: 3px;
  background-color: color-mix(in srgb, var(--fr-color-brand) 18%, transparent);
  color: var(--fr-color-brand-strong);
}

.fr-options-palette-option-meta {
  display: inline-flex;
  align-items: center;
  flex: none;
  gap: 6px;
}

.fr-options-palette-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: var(--fr-radius-full, 9999px);
  background-color: var(--fr-color-surface-soft);
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.fr-options-palette-kbd {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  border-radius: var(--fr-radius-xs, 6px);
  background-color: var(--fr-color-surface-soft);
  box-shadow: inset 0 -1px 0 var(--fr-palette-key-bevel);
  color: var(--fr-color-muted);
}

.fr-options-palette-arrow {
  color: var(--fr-color-muted);
  opacity: 0.72;
  transition:
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    opacity var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    transform var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease);
}

.fr-options-palette-option.is-active .fr-options-palette-arrow {
  color: var(--fr-color-brand-strong);
  opacity: 1;
  transform: translate3d(2px, 0, 0);
}

.fr-options-palette-empty {
  padding: 36px 20px;
  text-align: center;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-base, 13px);
  line-height: var(--fr-leading-body, 1.6);
}

.fr-options-palette-footer {
  position: relative;
  z-index: 2;
  display: flex;
  flex: none;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
  min-height: 40px;
  padding: 10px 14px;
  border-top: 1px solid var(--fr-color-line);
  background-color: var(--fr-color-surface-soft);
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs, 11px);
}

.fr-options-palette-hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.fr-options-palette-hint kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  border-radius: 4px;
  background-color: var(--fr-color-surface);
  box-shadow: inset 0 -1px 0 var(--fr-palette-key-bevel);
  color: var(--fr-color-ink);
}

@media (any-pointer: coarse) {
  .fr-options-palette-close {
    min-width: 44px;
    min-height: 44px;
  }
  .fr-options-palette-option {
    min-height: 48px;
    padding-block: 10px;
  }
  .fr-options-palette-input {
    font-size: 16px;
  }
}

@media (forced-colors: active) {
  .fr-options-palette-panel {
    background-color: Canvas;
    border-color: CanvasText;
    box-shadow: none;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  .fr-options-palette-option.is-active,
  .fr-options-palette-option:hover {
    background-color: Highlight;
    color: HighlightText;
  }
  .fr-options-palette-option.is-active::before {
    background: HighlightText;
  }
  .fr-options-palette-mark {
    background-color: Highlight;
    color: HighlightText;
  }
  .fr-options-palette-close {
    border-color: ButtonText;
    background-color: ButtonFace;
    box-shadow: none;
    color: ButtonText;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-options-palette-enter-active,
  .fr-options-palette-leave-active,
  .fr-options-palette-enter-active .fr-options-palette-panel,
  .fr-options-palette-leave-active .fr-options-palette-panel,
  .fr-options-palette-header,
  .fr-options-palette-close,
  .fr-options-palette-option,
  .fr-options-palette-option::before,
  .fr-options-palette-arrow {
    transition: none;
  }
  .fr-options-palette-close:active,
  .fr-options-palette-option:active,
  .fr-options-palette-option.is-active .fr-options-palette-arrow {
    transform: none;
  }
}

:global(:root[data-reduced-motion="true"]) .fr-options-palette-enter-active,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-leave-active,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-enter-active .fr-options-palette-panel,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-leave-active .fr-options-palette-panel,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-header,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-close,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-option,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-option::before,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-arrow {
  transition: none;
}

:global(:root[data-reduced-motion="true"]) .fr-options-palette-close:active,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-option:active,
:global(:root[data-reduced-motion="true"]) .fr-options-palette-option.is-active .fr-options-palette-arrow {
  transform: none;
}
</style>
