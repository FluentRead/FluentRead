<!--
 * @file src/features/command-palette/ui/CommandPalette.vue
 * 文件职责：在封闭 Shadow DOM 中渲染全局命令面板对话框，提供实时搜索过滤、内联子选择器（切换翻译服务与目标语言）、键盘导航、分组展示与动作执行反馈。
 * 主要内容：遵循 Calm Reading 语义设计令牌与无障碍对话框规范（dialog/combobox/listbox），跟随扩展主题与系统深浅色偏好，支持上下方向键/Home/End 导航并自动滚动激活项入视口、子模式 Backspace/Esc 返回、Dialog 内 Tab/Shift+Tab 焦点闭环、Enter 执行与 Esc 关闭，关闭时通过穿透 Shadow DOM 的深层焦点记录自动归还打开前的页面焦点，并隔离宿主页面点击与滚轮事件。
 * 模块边界：组件不直接调用翻译或导航服务，也不持久化配置；所有命令目录、子选择项与动作执行均通过运行时传入的回调和快照驱动。
-->
<template>
  <div
    v-if="opened"
    class="fr-palette-backdrop fr-shadow-tokens"
    :class="{ 'fr-palette-dark': isDark, 'fr-dark-theme': isDark }"
    :data-theme="isDark ? 'dark' : 'light'"
    :lang="language"
    data-testid="command-palette-backdrop"
    @pointerdown.stop
    @click.self="close"
    @wheel.stop.passive
  >
    <div
      class="fr-palette-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fr-command-palette-title"
      data-testid="command-palette-dialog"
      @keydown.stop="handleKeydown"
      @keyup.stop
      @keypress.stop
      @click.stop
    >
      <header class="fr-palette-header">
        <span id="fr-command-palette-title" class="fr-palette-sr-only">{{ activeSubmenu ? activeSubmenu.title : t('commandPalette.title') }}</span>
        <button
          v-if="activeSubmenu"
          ref="backBtnRef"
          type="button"
          class="fr-palette-back"
          :aria-label="t('commandPalette.submenu.back')"
          data-testid="command-palette-back"
          @click="exitSubmenu"
        >
          <span aria-hidden="true">←</span>
          <span>{{ activeSubmenu.title }}</span>
        </button>
        <span v-else class="fr-palette-search-icon" aria-hidden="true">⌘</span>
        <input
          ref="inputRef"
          v-model="query"
          type="text"
          class="fr-palette-input"
          role="combobox"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls="fr-command-palette-listbox"
          :aria-activedescendant="activeOptionId"
          :aria-label="activePlaceholder"
          :placeholder="activePlaceholder"
          spellcheck="false"
          autocomplete="off"
          data-testid="command-palette-input"
        />
        <kbd v-if="!activeSubmenu && shortcutHint" class="fr-palette-kbd">{{ shortcutHint }}</kbd>
        <button
          ref="closeBtnRef"
          type="button"
          class="fr-palette-close"
          :aria-label="t('common.close')"
          data-testid="command-palette-close"
          @click="close"
        >
          ×
        </button>
      </header>

      <div
        id="fr-command-palette-listbox"
        ref="listboxRef"
        class="fr-palette-list"
        role="listbox"
        :aria-label="activeSubmenu ? activeSubmenu.title : t('commandPalette.listLabel')"
        data-testid="command-palette-listbox"
      >
        <template v-if="activeSubmenu">
          <template v-if="submenuChoices.length > 0">
            <button
              v-for="(choice, index) in submenuChoices"
              :id="`fr-cmd-choice-${index}`"
              :key="choice.id"
              type="button"
              role="option"
              class="fr-palette-option"
              :class="{ 'is-active': activeIndex === index, 'is-current': choice.active }"
              :aria-selected="activeIndex === index"
              :data-choice-id="choice.id"
              :title="choice.description || choice.title"
              @mouseenter="activeIndex = index"
              @click="selectChoice(choice)"
            >
              <span class="fr-palette-option-main">
                <span class="fr-palette-option-title">{{ choice.title }}</span>
                <span v-if="choice.description" class="fr-palette-option-desc">{{ choice.description }}</span>
              </span>
              <span class="fr-palette-option-meta">
                <span v-if="choice.badge" class="fr-palette-badge" :class="{ 'is-current': choice.active }">{{ choice.badge }}</span>
              </span>
            </button>
          </template>
          <p v-else class="fr-palette-empty" role="status" data-testid="command-palette-empty">
            {{ t('commandPalette.empty') }}
          </p>
        </template>
        <template v-else-if="projection.groups.length > 0">
          <section v-for="group in projection.groups" :key="group.category" class="fr-palette-group">
            <div class="fr-palette-group-label">{{ t(`commandPalette.category.${group.category}`) }}</div>
            <button
              v-for="item in group.items"
              :id="`fr-cmd-opt-${item.id}`"
              :key="item.id"
              type="button"
              role="option"
              class="fr-palette-option"
              :class="{ 'is-active': activeId === item.id }"
              :aria-selected="activeId === item.id"
              :data-command-id="item.id"
              :title="item.description || undefined"
              @mouseenter="setActiveById(item.id)"
              @click="executeItem(item)"
            >
              <span class="fr-palette-option-main">
                <span class="fr-palette-option-title">{{ item.title }}</span>
              </span>
              <span class="fr-palette-option-meta">
                <span v-if="item.badge" class="fr-palette-badge">{{ item.badge }}</span>
                <kbd v-if="item.shortcut" class="fr-palette-kbd">{{ item.shortcut }}</kbd>
                <span v-if="item.hasSubmenu" class="fr-palette-chevron" aria-hidden="true">›</span>
              </span>
            </button>
          </section>
        </template>
        <p v-else class="fr-palette-empty" role="status" data-testid="command-palette-empty">
          {{ t('commandPalette.empty') }}
        </p>
      </div>

      <footer class="fr-palette-footer">
        <span>{{ activeSubmenu ? t('commandPalette.submenu.footerHint') : t('commandPalette.footerHint') }}</span>
      </footer>
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue';
import {deepActiveElement} from '@/src/shared/dom/editingTarget';
import {useUiI18n} from '@/src/ui/i18n';
import {
    filterAndGroupCommands,
    filterPaletteChoices,
    resolvePaletteKeyAction,
    type CommandPaletteActionId,
    type CommandPaletteChoiceItem,
    type CommandPaletteItem,
    type CommandPaletteSubmenuSpec,
} from '../core';

export interface CommandPaletteOpenPayload {
    readonly commands: readonly CommandPaletteItem[];
    readonly recentIds: readonly CommandPaletteActionId[];
    readonly shortcutHint: string;
    readonly theme?: string;
    readonly onExecute: (id: CommandPaletteActionId) => void | Promise<void>;
    readonly resolveSubmenu?: (id: CommandPaletteActionId) => CommandPaletteSubmenuSpec | null;
    readonly onSelectChoice?: (actionId: CommandPaletteActionId, choiceId: string) => void | Promise<void>;
}

const {t, language} = useUiI18n();
const opened = ref(false);
const query = ref('');
const activeIndex = ref(0);
const commands = ref<readonly CommandPaletteItem[]>([]);
const recentIds = ref<readonly CommandPaletteActionId[]>([]);
const shortcutHint = ref('');
const configuredTheme = ref('auto');
const prefersDark = ref(false);
const activeSubmenu = ref<CommandPaletteSubmenuSpec | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);
const backBtnRef = ref<HTMLButtonElement | null>(null);
const closeBtnRef = ref<HTMLButtonElement | null>(null);
const listboxRef = ref<HTMLElement | null>(null);
let darkModeMediaQuery: MediaQueryList | null = null;
let executeHandler: ((id: CommandPaletteActionId) => void | Promise<void>) | null = null;
let submenuResolver: ((id: CommandPaletteActionId) => CommandPaletteSubmenuSpec | null) | null = null;
let choiceHandler: ((actionId: CommandPaletteActionId, choiceId: string) => void | Promise<void>) | null = null;
let previousFocused: HTMLElement | null = null;

const isDark = computed(() => configuredTheme.value === 'dark'
    || (configuredTheme.value !== 'light' && prefersDark.value));
const projection = computed(() => filterAndGroupCommands(commands.value, query.value, recentIds.value));
const submenuChoices = computed(() => filterPaletteChoices(activeSubmenu.value!.choices, query.value));
const currentItemCount = computed(() => activeSubmenu.value ? submenuChoices.value.length : projection.value.flatItems.length);
const activeItem = computed(() => projection.value.flatItems[activeIndex.value]);
const activeId = computed(() => activeItem.value?.id ?? '');
const activePlaceholder = computed(() => activeSubmenu.value?.placeholder ?? t('commandPalette.searchPlaceholder'));
const activeOptionId = computed(() => {
    if (activeSubmenu.value) return activeIndex.value >= 0 && activeIndex.value < submenuChoices.value.length ? `fr-cmd-choice-${activeIndex.value}` : undefined;
    return activeId.value ? `fr-cmd-opt-${activeId.value}` : undefined;
});

function updatePreferredTheme(event?: MediaQueryListEvent): void {
    prefersDark.value = event?.matches ?? darkModeMediaQuery?.matches ?? false;
}

function focusSearchInput(): void {
    void nextTick(() => {
        if (!opened.value) return;
        inputRef.value?.focus({preventScroll: true});
    });
}

function scrollActiveOptionIntoView(): void {
    if (!listboxRef.value || activeIndex.value < 0) return;
    const option = listboxRef.value.querySelector('[role="option"][aria-selected="true"]') as HTMLElement | null;
    if (typeof option?.scrollIntoView === 'function') option.scrollIntoView({block: 'nearest'});
}

watch(currentItemCount, (count) => {
    if (count === 0) activeIndex.value = -1;
    else if (activeIndex.value < 0 || activeIndex.value >= count) activeIndex.value = 0;
});

watch(query, () => {
    activeIndex.value = currentItemCount.value > 0 ? 0 : -1;
});

function restoreFocus(): void {
    const target = previousFocused;
    previousFocused = null;
    if (target && target.isConnected && typeof target.focus === 'function') {
        try {
            target.focus({preventScroll: true});
        } catch {
            target.focus();
        }
    }
}

function setActiveById(id: CommandPaletteActionId): void {
    activeIndex.value = Math.max(0, projection.value.flatItems.findIndex((item) => item.id === id));
}

function open(payload: CommandPaletteOpenPayload): void {
    if (!opened.value) {
        const active = deepActiveElement(document);
        previousFocused = active instanceof HTMLElement ? active : null;
    }
    commands.value = payload.commands;
    recentIds.value = payload.recentIds;
    shortcutHint.value = payload.shortcutHint;
    configuredTheme.value = payload.theme || 'auto';
    updatePreferredTheme();
    executeHandler = payload.onExecute;
    submenuResolver = payload.resolveSubmenu ?? null;
    choiceHandler = payload.onSelectChoice ?? null;
    activeSubmenu.value = null;
    query.value = '';
    opened.value = true;
    activeIndex.value = projection.value.flatItems.length > 0 ? 0 : -1;
    focusSearchInput();
}

function close(): void {
    if (!opened.value) return;
    opened.value = false;
    activeSubmenu.value = null;
    query.value = '';
    executeHandler = null;
    submenuResolver = null;
    choiceHandler = null;
    restoreFocus();
}

function exitSubmenu(): void {
    activeSubmenu.value = null;
    query.value = '';
    activeIndex.value = 0;
    focusSearchInput();
}

function executeItem(item: CommandPaletteItem): void {
    if (item.hasSubmenu && submenuResolver) {
        const submenu = submenuResolver(item.id);
        if (submenu && submenu.choices.length > 0) {
            activeSubmenu.value = submenu;
            query.value = '';
            activeIndex.value = 0;
            focusSearchInput();
            return;
        }
    }
    const handler = executeHandler;
    close();
    void Promise.resolve(handler!(item.id)).catch(() => undefined);
}

function selectChoice(choice: CommandPaletteChoiceItem): void {
    const actionId = activeSubmenu.value!.actionId;
    const handler = choiceHandler;
    close();
    if (handler) void Promise.resolve(handler(actionId, choice.id)).catch(() => undefined);
}

function currentFocusedElement(): Element | null {
    const root = inputRef.value!.getRootNode() as Document | ShadowRoot;
    return root.activeElement ?? deepActiveElement(document);
}

function cycleHeaderFocus(backwards: boolean): void {
    const focusables = [backBtnRef.value, inputRef.value, closeBtnRef.value]
        .filter((el): el is HTMLInputElement | HTMLButtonElement => el !== null);
    const currentIndex = focusables.indexOf(currentFocusedElement() as HTMLInputElement | HTMLButtonElement);
    const step = backwards ? -1 : 1;
    const nextIndex = currentIndex < 0 ? 0 : (currentIndex + step + focusables.length) % focusables.length;
    focusables[nextIndex]!.focus({preventScroll: true});
}

function handleKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab') {
        event.preventDefault();
        cycleHeaderFocus(event.shiftKey === true);
        return;
    }
    const focused = currentFocusedElement();
    if ((event.key === 'Enter' || event.key === ' ') && focused === closeBtnRef.value) {
        event.preventDefault();
        close();
        return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && activeSubmenu.value && focused === backBtnRef.value) {
        event.preventDefault();
        exitSubmenu();
        return;
    }
    const action = resolvePaletteKeyAction(event.key, activeIndex.value, currentItemCount.value, {
        inSubmenu: activeSubmenu.value !== null,
        queryEmpty: query.value.length === 0,
    });
    if (action.type === 'noop') return;
    event.preventDefault();
    if (action.type === 'close') {
        close();
        return;
    }
    if (action.type === 'back') {
        exitSubmenu();
        return;
    }
    if (action.type === 'move') {
        activeIndex.value = action.nextIndex;
        void nextTick(scrollActiveOptionIntoView);
        return;
    }
    if (activeSubmenu.value) {
        selectChoice(submenuChoices.value[action.index]!);
        return;
    }
    executeItem(projection.value.flatItems[action.index]!);
}

onMounted(() => {
    if (typeof window.matchMedia === 'function') {
        darkModeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
        updatePreferredTheme();
        darkModeMediaQuery.addEventListener?.('change', updatePreferredTheme);
    }
});

onBeforeUnmount(() => {
    darkModeMediaQuery?.removeEventListener?.('change', updatePreferredTheme);
    darkModeMediaQuery = null;
    opened.value = false;
    activeSubmenu.value = null;
    executeHandler = null;
    submenuResolver = null;
    choiceHandler = null;
    previousFocused = null;
});

defineExpose({
    open,
    close,
    isOpen: () => opened.value,
});
</script>

<style scoped>
.fr-palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483646;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: min(14vh, 112px) 16px 24px;
  background: rgba(15, 23, 42, 0.36);
  backdrop-filter: blur(4px);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans TC", "Microsoft YaHei", sans-serif;
}

.fr-palette-dialog {
  width: min(560px, 100%);
  max-height: min(72vh, 540px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 14px;
  border: 1px solid var(--fr-color-line, #e7eaf1);
  background: var(--fr-color-surface, #ffffff);
  color: var(--fr-color-ink, #172033);
  box-shadow: var(--fr-shadow-lg, 0 24px 60px rgba(15, 23, 42, 0.22));
}

.fr-palette-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--fr-color-line, #e7eaf1);
}

.fr-palette-search-icon {
  color: var(--fr-color-muted, #5d6678);
  font-size: 14px;
  flex-shrink: 0;
}

.fr-palette-back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid var(--fr-color-line, rgb(231 234 241));
  border-radius: 7px;
  background: var(--fr-color-surface-soft, rgb(247 248 251));
  color: var(--fr-color-ink, rgb(23 32 51));
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}

.fr-palette-back:hover {
  background: var(--fr-color-surface-hover, rgb(238 241 246));
}

.fr-palette-input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: inherit;
  font-size: 14px;
  line-height: 1.5;
}

.fr-palette-close {
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--fr-color-muted, #5d6678);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}

.fr-palette-close:hover {
  background: var(--fr-color-surface-soft, #f7f8fb);
  color: var(--fr-color-ink, #172033);
}

.fr-palette-back:focus-visible,
.fr-palette-close:focus-visible,
.fr-palette-option:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong, rgb(212 35 90)));
  outline-offset: 2px;
}

.fr-palette-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  overscroll-behavior: contain;
}

.fr-palette-group + .fr-palette-group {
  margin-top: 8px;
}

.fr-palette-group-label {
  padding: 4px 10px;
  font-size: 11px;
  font-weight: 600;
  color: var(--fr-color-muted, #5d6678);
  letter-spacing: 0.02em;
}

.fr-palette-option {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.fr-palette-option.is-active {
  background: var(--fr-color-brand-soft, #fff0f5);
  border-color: var(--fr-color-brand-border, rgba(239, 71, 118, 0.32));
}

.fr-palette-option-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.fr-palette-option-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--fr-color-ink, #172033);
}

.fr-palette-option-desc {
  font-size: 12px;
  color: var(--fr-color-muted, #5d6678);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fr-palette-option-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.fr-palette-badge {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--fr-color-surface-soft, #f7f8fb);
  color: var(--fr-color-muted, #5d6678);
  font-size: 11px;
  font-weight: 500;
}

.fr-palette-badge.is-current {
  background: var(--fr-color-brand-soft, rgb(255 240 245));
  color: var(--fr-color-brand-strong, rgb(212 35 90));
  font-weight: 600;
}

.fr-palette-chevron {
  color: var(--fr-color-muted, rgb(93 102 120));
  font-size: 14px;
  line-height: 1;
}

.fr-palette-kbd {
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid var(--fr-color-line, #e7eaf1);
  background: var(--fr-color-surface-soft, #f7f8fb);
  color: var(--fr-color-muted, #5d6678);
  font-size: 11px;
  font-family: var(--fr-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}

.fr-palette-empty {
  margin: 24px 12px;
  text-align: center;
  color: var(--fr-color-muted, #5d6678);
  font-size: 13px;
}

.fr-palette-footer {
  padding: 8px 14px;
  border-top: 1px solid var(--fr-color-line, #e7eaf1);
  color: var(--fr-color-muted, #5d6678);
  font-size: 11px;
}

.fr-palette-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.fr-palette-backdrop.fr-palette-dark .fr-palette-dialog {
  background: var(--fr-color-surface, #1c2028);
  border-color: var(--fr-color-line, #2f3542);
  color: var(--fr-color-ink, #f1f3f7);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-header,
.fr-palette-backdrop.fr-palette-dark .fr-palette-footer {
  border-color: var(--fr-color-line, #2f3542);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-back {
  background: var(--fr-color-surface-soft, rgb(35 40 51));
  border-color: var(--fr-color-line, rgb(47 53 66));
  color: var(--fr-color-ink, rgb(241 243 247));
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-back:hover {
  background: var(--fr-color-surface-hover, rgb(43 49 62));
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-close:hover {
  background: var(--fr-color-surface-hover, rgb(43 49 62));
  color: var(--fr-color-ink, rgb(241 243 247));
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-back:focus-visible,
.fr-palette-backdrop.fr-palette-dark .fr-palette-close:focus-visible,
.fr-palette-backdrop.fr-palette-dark .fr-palette-option:focus-visible {
  outline-color: var(--fr-color-brand-strong, rgb(255 133 171));
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-option.is-active {
  background: var(--fr-color-brand-soft, rgba(244, 101, 144, 0.16));
  border-color: var(--fr-color-brand-border, rgba(244, 101, 144, 0.36));
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-option-title {
  color: var(--fr-color-ink, #f1f3f7);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-option-desc,
.fr-palette-backdrop.fr-palette-dark .fr-palette-group-label,
.fr-palette-backdrop.fr-palette-dark .fr-palette-footer,
.fr-palette-backdrop.fr-palette-dark .fr-palette-empty,
.fr-palette-backdrop.fr-palette-dark .fr-palette-chevron {
  color: var(--fr-color-muted, #b0b9ca);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-badge,
.fr-palette-backdrop.fr-palette-dark .fr-palette-kbd {
  background: var(--fr-color-surface-soft, #232833);
  border-color: var(--fr-color-line, #2f3542);
  color: var(--fr-color-muted, #b0b9ca);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-badge.is-current {
  background: var(--fr-color-brand-soft, rgba(244, 101, 144, 0.2));
  color: var(--fr-color-brand-strong, rgb(255 133 171));
}
</style>
