<!--
 * @file src/features/command-palette/ui/CommandPalette.vue
 * 文件职责：在封闭 Shadow DOM 中渲染全局命令面板对话框，提供实时搜索过滤、内联子选择器（切换翻译服务与目标语言）、键盘导航、分组展示与动作执行反馈。
 * 主要内容：遵循 Calm Reading 语义设计令牌与无障碍对话框规范（dialog/combobox/listbox），跟随扩展主题与系统深浅色偏好，支持上下方向键/Home/End 导航并自动滚动激活项入视口、子模式 Backspace/Esc 返回、Dialog 内 Tab/Shift+Tab 焦点闭环、Enter 执行与 Esc 关闭，关闭时通过穿透 Shadow DOM 的深层焦点记录自动归还打开前的页面焦点，并隔离宿主页面点击与滚轮事件。
 * 模块边界：组件不直接调用翻译或导航服务，也不持久化配置；所有命令目录、子选择项与动作执行均通过运行时传入的回调和快照驱动。
-->
<template>
  <Transition name="fr-palette">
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
      <FrBorderBeam :active="opened" radius="var(--fr-radius-xl, 16px)" :duration-ms="4200" />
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
                <span class="fr-palette-option-title">
                  <template v-for="(seg, segIdx) in highlightMatchSegments(choice.title, query)" :key="segIdx">
                    <mark v-if="seg.matched" class="fr-palette-match">{{ seg.text }}</mark>
                    <template v-else>{{ seg.text }}</template>
                  </template>
                </span>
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
              <span
                class="fr-palette-option-icon"
                :data-category="group.category === 'recent' ? 'recent' : item.category"
                aria-hidden="true"
              >
                <svg v-if="group.category === 'recent'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="12" cy="12" r="8.5" />
                  <path d="M12 7.5v4.8l3.2 1.8" />
                </svg>
                <svg v-else-if="item.category === 'translate'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="m5 8 6 6m-7 0 6-6 2-3M2 5h12M7 2h1" />
                  <path d="m14 20 3.5-8 3.5 8m-5.8-2.5h4.6" />
                </svg>
                <svg v-else-if="item.category === 'workspace'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="3.5" y="4.5" width="7" height="7" rx="1.6" />
                  <rect x="13.5" y="4.5" width="7" height="7" rx="1.6" />
                  <rect x="3.5" y="14.5" width="7" height="5" rx="1.6" />
                  <rect x="13.5" y="14.5" width="7" height="5" rx="1.6" />
                </svg>
                <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="2.5" y="7" width="19" height="10" rx="5" />
                  <circle cx="16.5" cy="12" r="2.5" />
                </svg>
              </span>
              <span class="fr-palette-option-main">
                <span class="fr-palette-option-title">
                  <template v-for="(seg, segIdx) in highlightMatchSegments(item.title, query)" :key="segIdx">
                    <mark v-if="seg.matched" class="fr-palette-match">{{ seg.text }}</mark>
                    <template v-else>{{ seg.text }}</template>
                  </template>
                </span>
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

      <footer class="fr-palette-footer" data-testid="command-palette-footer">
        <div
          class="fr-palette-legend"
          :aria-label="activeSubmenu ? t('commandPalette.submenu.footerHint') : t('commandPalette.footerHint')"
        >
          <span class="fr-palette-legend-item">
            <kbd class="fr-palette-kbd">↑↓</kbd>
            <span>{{ t('uiCraft.optionsPalette.footerNavigate') }}</span>
          </span>
          <span class="fr-palette-legend-item">
            <kbd class="fr-palette-kbd">↵</kbd>
            <span>{{ t('uiCraft.optionsPalette.footerSelect') }}</span>
          </span>
          <span v-if="activeSubmenu" class="fr-palette-legend-item">
            <kbd class="fr-palette-kbd">⌫</kbd>
            <span>{{ t('uiCraft.optionsPalette.footerBack') }}</span>
          </span>
          <span class="fr-palette-legend-item">
            <kbd class="fr-palette-kbd">Esc</kbd>
            <span>{{ activeSubmenu ? t('uiCraft.optionsPalette.footerBack') : t('uiCraft.optionsPalette.footerClose') }}</span>
          </span>
        </div>
      </footer>
    </div>
  </div>
  </Transition>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue';
import {deepActiveElement} from '@/src/shared/dom/editingTarget';
import {useUiI18n} from '@/src/ui/i18n';
import FrBorderBeam from '@/src/ui/components/FrBorderBeam.vue';
import {
    filterAndGroupCommands,
    filterPaletteChoices,
    highlightMatchSegments,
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
  position: relative;
  width: min(560px, 100%);
  max-height: min(72vh, 540px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--fr-radius-xl, 16px);
  border: 1px solid var(--fr-glass-border, var(--fr-color-line));
  background: color-mix(in srgb, var(--fr-color-surface) 94%, transparent);
  -webkit-backdrop-filter: blur(16px) saturate(140%);
  backdrop-filter: blur(16px) saturate(140%);
  color: var(--fr-color-ink);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.72), var(--fr-shadow-lg);
}

.fr-palette-enter-active,
.fr-palette-leave-active {
  transition: opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-palette-enter-active .fr-palette-dialog {
  transition:
    opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-normal, 220ms) var(--fr-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
}

.fr-palette-leave-active {
  pointer-events: none;
  transition-duration: var(--fr-duration-instant, 120ms);
}

.fr-palette-leave-active .fr-palette-dialog {
  transition: opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-palette-enter-from,
.fr-palette-leave-to {
  opacity: 0;
}

.fr-palette-enter-from .fr-palette-dialog,
.fr-palette-leave-to .fr-palette-dialog {
  opacity: 0;
  transform: translateY(-6px) scale(0.98);
}

.fr-palette-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--fr-border-subtle, var(--fr-color-line));
}

.fr-palette-search-icon {
  color: var(--fr-color-muted);
  font-size: 14px;
  flex-shrink: 0;
}

.fr-palette-back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid var(--fr-color-line);
  border-radius: 7px;
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-palette-back:hover {
  background: var(--fr-color-surface-hover);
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
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: var(--fr-color-muted);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-palette-close:hover {
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
}

.fr-palette-back:focus-visible,
.fr-palette-close:focus-visible,
.fr-palette-option:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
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
  color: var(--fr-color-muted);
  letter-spacing: 0.02em;
}

.fr-palette-option {
  position: relative;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px 8px 12px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-palette-option:hover:not(.is-active) {
  background: var(--fr-color-surface-hover);
}

.fr-palette-option:active {
  transform: scale(0.992);
}

.fr-palette-option::before {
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

.fr-palette-option.is-active {
  background: var(--fr-color-brand-soft);
  border-color: var(--fr-color-brand-border);
}

.fr-palette-option.is-active::before {
  opacity: 1;
  transform: scaleY(1);
}

.fr-palette-option-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  border-radius: var(--fr-radius-xs, 6px);
  border: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-muted);
  transition:
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-palette-option-icon svg {
  width: 14px;
  height: 14px;
}

.fr-palette-option.is-active .fr-palette-option-icon {
  color: var(--fr-color-brand-strong);
  border-color: var(--fr-color-brand-border);
  background: var(--fr-color-surface);
}

.fr-palette-option-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.fr-palette-option-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--fr-color-ink);
}

.fr-palette-match {
  padding: 0 1px;
  border-radius: 3px;
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
  font-weight: 700;
}

.fr-palette-option-desc {
  font-size: 12px;
  color: var(--fr-color-muted);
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
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-muted);
  font-size: 11px;
  font-weight: 500;
}

.fr-palette-badge.is-current {
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
  font-weight: 600;
}

.fr-palette-chevron {
  color: var(--fr-color-muted);
  font-size: 14px;
  line-height: 1;
}

.fr-palette-kbd {
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface-soft);
  box-shadow: inset 0 -1px 0 var(--fr-color-line-strong), 0 1px 0 rgba(15, 23, 42, 0.04);
  color: var(--fr-color-muted);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  font-family: var(--fr-font-mono);
}

.fr-palette-empty {
  margin: 24px 12px;
  text-align: center;
  color: var(--fr-color-muted);
  font-size: 13px;
}

.fr-palette-footer {
  padding: 8px 14px;
  border-top: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  background: color-mix(in srgb, var(--fr-color-surface-soft) 92%, transparent);
  color: var(--fr-color-muted);
  font-size: 11px;
}

.fr-palette-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
}

.fr-palette-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  line-height: 1.4;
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
  background: color-mix(in srgb, var(--fr-color-surface) 94%, transparent);
  border-color: var(--fr-glass-border, var(--fr-color-line));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.11), var(--fr-shadow-lg);
  color: var(--fr-color-ink);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-header,
.fr-palette-backdrop.fr-palette-dark .fr-palette-footer {
  border-color: var(--fr-border-subtle, var(--fr-color-line));
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-back {
  background: var(--fr-color-surface-soft);
  border-color: var(--fr-color-line);
  color: var(--fr-color-ink);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-back:hover {
  background: var(--fr-color-surface-hover);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-close:hover {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-back:focus-visible,
.fr-palette-backdrop.fr-palette-dark .fr-palette-close:focus-visible,
.fr-palette-backdrop.fr-palette-dark .fr-palette-option:focus-visible {
  outline-color: var(--fr-color-brand-strong);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-option.is-active {
  background: var(--fr-color-brand-soft);
  border-color: var(--fr-color-brand-border);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-option-title {
  color: var(--fr-color-ink);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-option-desc,
.fr-palette-backdrop.fr-palette-dark .fr-palette-group-label,
.fr-palette-backdrop.fr-palette-dark .fr-palette-footer,
.fr-palette-backdrop.fr-palette-dark .fr-palette-empty,
.fr-palette-backdrop.fr-palette-dark .fr-palette-chevron {
  color: var(--fr-color-muted);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-badge,
.fr-palette-backdrop.fr-palette-dark .fr-palette-kbd {
  background: var(--fr-color-surface-soft);
  border-color: var(--fr-color-line);
  color: var(--fr-color-muted);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-kbd {
  box-shadow: inset 0 -1px 0 var(--fr-color-line-strong), 0 1px 0 rgba(0, 0, 0, 0.3);
}
.fr-palette-backdrop.fr-palette-dark .fr-palette-badge.is-current {
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
}

@media (any-pointer: coarse) {
  .fr-palette-close {
    width: 40px;
    height: 40px;
  }
  .fr-palette-back {
    min-height: 40px;
    padding-inline: 10px;
  }
  .fr-palette-option {
    min-height: 44px;
  }
}

@media (forced-colors: active) {
  .fr-palette-dialog {
    background: Canvas;
    border-color: CanvasText;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
  .fr-palette-option.is-active {
    border-color: Highlight;
  }
  .fr-palette-match {
    background: Highlight;
    color: HighlightText;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-palette-enter-active,
  .fr-palette-leave-active,
  .fr-palette-enter-active .fr-palette-dialog,
  .fr-palette-leave-active .fr-palette-dialog,
  .fr-palette-back,
  .fr-palette-close,
  .fr-palette-option,
  .fr-palette-option::before,
  .fr-palette-option-icon {
    transition: none;
  }
  .fr-palette-option:active {
    transform: none;
  }
}

:root[data-reduced-motion="true"] :is(
  .fr-palette-enter-active,
  .fr-palette-leave-active,
  .fr-palette-enter-active .fr-palette-dialog,
  .fr-palette-leave-active .fr-palette-dialog,
  .fr-palette-back,
  .fr-palette-close,
  .fr-palette-option,
  .fr-palette-option::before,
  .fr-palette-option-icon
),
:host([data-reduced-motion="true"]) :is(
  .fr-palette-enter-active,
  .fr-palette-leave-active,
  .fr-palette-enter-active .fr-palette-dialog,
  .fr-palette-leave-active .fr-palette-dialog,
  .fr-palette-back,
  .fr-palette-close,
  .fr-palette-option,
  .fr-palette-option::before,
  .fr-palette-option-icon
),
:host([data-animations="false"]) :is(
  .fr-palette-enter-active,
  .fr-palette-leave-active,
  .fr-palette-enter-active .fr-palette-dialog,
  .fr-palette-leave-active .fr-palette-dialog,
  .fr-palette-back,
  .fr-palette-close,
  .fr-palette-option,
  .fr-palette-option::before,
  .fr-palette-option-icon
) {
  transition: none;
}

:root[data-reduced-motion="true"] .fr-palette-option:active,
:host([data-reduced-motion="true"]) .fr-palette-option:active,
:host([data-animations="false"]) .fr-palette-option:active {
  transform: none;
}
</style>
