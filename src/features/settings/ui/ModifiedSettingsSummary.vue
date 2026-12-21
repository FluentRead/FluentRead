<!--
 * @file src/features/settings/ui/ModifiedSettingsSummary.vue
 * 文件职责：在 Options 页面以 FluentRead 原生三段式分组内嵌卡片弹窗展示所有与默认配置不同的公开设置项，支持多词搜索、单行可滚动分类轨道、三栏瑞士网格对齐差异展示、直达定位、克制行内二次确认与固定撤销条。
 * 主要内容：消费 `buildModifiedSettingsOverview` 与 `buildModifiedDiffPresentation` 生成的脱敏分组差异（排除凭据与敏感键）；采用白色顶栏（标题、摘要、搜索框与 FluentRead 原生风格分类轨道）+ 固定撤销条 + 画布内嵌分组卡片滚动区 + 底部隐私说明栏；卡片行采用顶部对齐三栏网格，左侧分层展示语境标签与设置名，中栏呈现无框排版单值对比或中性微胶囊复合差异，右侧提供均衡的直达与复位操作；单项恢复默认经行内二次确认后通过权威配置 store `requestConfigPatch` 提交并提供一键撤销。
 * 模块边界：不直接读写 browser.storage，不维护独立配置副本；导航跳转交由父组件 OptionsApp.vue 执行。
 -->
<template>
  <el-dialog
    :model-value="visible"
    class="modified-settings-dialog"
    data-testid="modified-settings-dialog"
    :title="t('settingsUx.modified.title')"
    width="min(840px, calc(100vw - 32px))"
    align-center
    :append-to-body="!optionsUiRoot"
    :close-on-press-escape="confirmingKey === null && !searchQuery"
    destroy-on-close
    @update:model-value="emit('update:visible', Boolean($event))"
  >
    <div class="modified-overview-body" @keydown.esc.capture="handleDialogEscape">
      <div class="modified-chrome">
        <div class="modified-meta-row">
          <p class="modified-overview-subtitle">{{ t('settingsUx.modified.subtitle') }}</p>
          <div class="modified-meta-counts">
            <span
              v-if="hasActiveFilter && overview.count > 0"
              class="modified-meta-filtered"
              data-testid="modified-settings-filtered-count"
            >
              {{ t('settingsUx.modified.filteredCount', {shown: filtered.matchedCount, total: overview.count}) }}
            </span>
            <span class="modified-meta-total" :class="{'is-empty': overview.count === 0}" data-testid="modified-settings-count">
              {{ t('settingsUx.modified.countBadge', {count: overview.count}) }}
            </span>
          </div>
        </div>

        <template v-if="overview.groups.length > 0">
          <label class="modified-search-box" data-testid="modified-settings-search">
            <UiIcon name="search" :size="15" />
            <input
              :value="searchQuery"
              type="search"
              class="modified-search-input"
              data-testid="modified-settings-search-input"
              :placeholder="t('settingsUx.modified.searchPlaceholder')"
              :aria-label="t('settingsUx.modified.searchPlaceholder')"
              @input="searchQuery = ($event.target as HTMLInputElement).value"
            />
            <button
              v-if="searchQuery"
              type="button"
              class="modified-search-clear"
              data-testid="modified-settings-search-clear"
              :aria-label="t('settingsUx.modified.searchClear')"
              @click="searchQuery = ''"
            >
              <UiIcon name="close" :size="13" />
            </button>
          </label>

          <nav
            class="modified-tabs"
            role="group"
            :aria-label="t('options.categories')"
            data-testid="modified-settings-categories"
          >
            <button
              type="button"
              class="modified-tab"
              :class="{'is-active': selectedGroupId === 'all'}"
              data-modified-category="all"
              :aria-pressed="selectedGroupId === 'all'"
              @click="selectCategory('all')"
            >
              <span>{{ t('settingsUx.modified.filterAll') }}</span>
              <small>{{ searchMatchedTotal }}</small>
            </button>
            <button
              v-for="tab in categoryTabs"
              :key="tab.id"
              type="button"
              class="modified-tab"
              :class="{
                'is-active': selectedGroupId === tab.id,
                'is-muted': tab.count === 0,
              }"
              :data-modified-category="tab.id"
              :aria-pressed="selectedGroupId === tab.id"
              @click="selectCategory(tab.id)"
            >
              <span>{{ tab.label }}</span>
              <small>{{ tab.count }}</small>
            </button>
          </nav>
        </template>
      </div>

      <div
        v-if="lastResetUndo"
        class="modified-undo-bar"
        role="status"
        data-testid="modified-settings-undo-bar"
      >
        <div class="modified-undo-copy">
          <UiIcon name="check-circle" :size="14" />
          <span>{{ t('settingsUx.modified.resetSuccess', {label: lastResetUndo.label}) }}</span>
        </div>
        <div class="modified-undo-actions">
          <button
            type="button"
            class="modified-undo-btn"
            data-modified-undo
            :disabled="busyKey !== null"
            @click="undoLastReset"
          >
            <UiIcon name="rotate-ccw" :size="12" />
            <span>{{ t('settingsUx.modified.undo') }}</span>
          </button>
          <button
            type="button"
            class="modified-undo-dismiss"
            data-modified-undo-dismiss
            :aria-label="t('settingsUx.modified.dismissUndo')"
            @click="lastResetUndo = null"
          >
            <UiIcon name="close" :size="13" />
          </button>
        </div>
      </div>

      <div v-if="overview.groups.length === 0" class="modified-empty-state" role="status" data-testid="modified-settings-empty">
        <span class="modified-empty-icon is-success">
          <UiIcon name="check-circle" :size="20" />
        </span>
        <strong>{{ t('settingsUx.modified.emptyTitle') }}</strong>
        <p>{{ t('settingsUx.modified.emptyDescription') }}</p>
      </div>

      <div
        v-else-if="displayGroups.length === 0"
        class="modified-empty-state"
        role="status"
        data-testid="modified-settings-search-empty"
      >
        <span class="modified-empty-icon">
          <UiIcon name="search" :size="18" />
        </span>
        <strong>{{ t('settingsUx.modified.noMatchTitle') }}</strong>
        <p>{{ t('settingsUx.modified.noMatchDescription') }}</p>
        <button
          type="button"
          class="modified-clear-filters-btn"
          data-testid="modified-settings-clear-filters"
          @click="clearFilters"
        >
          {{ t('settingsUx.modified.clearFilters') }}
        </button>
      </div>

      <div
        v-else
        ref="groupsListRef"
        class="modified-groups-list"
        data-testid="modified-settings-groups"
      >
        <section
          v-for="group in displayGroups"
          :key="group.id"
          class="modified-group"
          :data-modified-group="group.id"
        >
          <h3 class="modified-group-heading">
            <span>{{ translateLegacy(group.label) }}</span>
            <small>{{ group.items.length }}</small>
          </h3>
          <ul class="modified-items-list">
            <li
              v-for="item in group.items"
              :key="item.entry.key"
              class="modified-item-row"
              :class="{'is-confirming': confirmingKey === item.entry.key}"
              :data-modified-key="item.entry.key"
              :data-modified-confirm-row="confirmingKey === item.entry.key ? item.entry.key : undefined"
            >
              <div class="modified-row-label" :class="{'has-context': Boolean(item.contextLabel)}">
                <span v-if="item.contextLabel" class="modified-item-context" data-modified-context>
                  {{ item.contextLabel }}
                </span>
                <strong class="modified-item-label">{{ item.displayTitle }}</strong>
                <span
                  v-if="!item.entry.canReset"
                  class="modified-manage-hint"
                  :data-modified-non-resettable="item.entry.key"
                >
                  {{ t('settingsUx.modified.manageInSection') }}
                </span>
              </div>

              <div
                v-if="item.diff.mode === 'scalar'"
                class="modified-diff-line"
                data-modified-diff-mode="scalar"
              >
                <span class="modified-val-before" :class="{'is-empty': item.diff.beforeEmpty}">
                  {{ item.diff.before }}
                </span>
                <UiIcon name="arrow-right" :size="12" class="modified-val-arrow" />
                <span class="modified-val-after" :class="`is-tone-${item.diff.stateTone}`">
                  {{ item.diff.after }}
                </span>
              </div>

              <div
                v-else
                class="modified-diff-composite"
                data-modified-diff-mode="segments"
              >
                <div class="modified-segment-inline">
                  <span
                    v-for="(seg, segIdx) in item.diff.segments"
                    :key="segIdx"
                    class="modified-segment-item"
                    :class="`is-${seg.kind}`"
                    :data-modified-segment="seg.kind"
                  >
                    <template v-if="seg.kind === 'changed'">
                      <span v-if="seg.label" class="modified-seg-muted">{{ seg.label }}：</span>
                      <span class="modified-seg-muted">{{ seg.before }}</span>
                      <UiIcon name="arrow-right" :size="11" class="modified-val-arrow" />
                      <span class="modified-seg-strong">{{ seg.after }}</span>
                    </template>
                    <template v-else-if="seg.kind === 'added'">
                      <span class="modified-seg-sign" aria-hidden="true">+</span>
                      <span v-if="seg.label" class="modified-seg-muted">{{ seg.label }}：</span>
                      <span class="modified-seg-strong">{{ seg.value }}</span>
                    </template>
                    <template v-else>
                      <span class="modified-seg-sign" aria-hidden="true">−</span>
                      <span class="modified-seg-removed">{{ seg.value }}</span>
                    </template>
                  </span>
                </div>
              </div>

              <div class="modified-row-actions">
                <button
                  type="button"
                  class="modified-action-btn is-jump"
                  :data-modified-jump="item.entry.key"
                  :disabled="busyKey === item.entry.key"
                  @click="jumpToSetting(item.entry)"
                >
                  <span>{{ t('settingsUx.modified.jump') }}</span>
                  <UiIcon name="arrow-right" :size="11" />
                </button>
                <button
                  v-if="item.entry.canReset"
                  type="button"
                  class="modified-action-btn is-reset"
                  :class="{'is-armed': confirmingKey === item.entry.key}"
                  :data-modified-reset="item.entry.key"
                  :aria-expanded="confirmingKey === item.entry.key"
                  :disabled="busyKey !== null"
                  @click="requestResetConfirmation(item.entry.key)"
                >
                  <UiIcon name="rotate-ccw" :size="12" />
                  <span>{{ t('settingsUx.modified.reset') }}</span>
                </button>
              </div>

              <div v-if="confirmingKey === item.entry.key" class="modified-confirm-bar" role="alert">
                <span class="modified-confirm-copy">
                  <UiIcon name="alert-triangle" :size="14" class="modified-confirm-icon" />
                  <span>{{ t('settingsUx.modified.confirmResetPrompt', {defaultValue: truncateDiffPreview(item.beforeText)}) }}</span>
                </span>
                <div class="modified-confirm-actions">
                  <button
                    type="button"
                    class="modified-confirm-btn is-cancel"
                    :data-modified-reset-cancel="item.entry.key"
                    :disabled="busyKey !== null"
                    @click="cancelResetConfirmation"
                  >
                    {{ t('settingsUx.modified.cancelResetAction') }}
                  </button>
                  <button
                    type="button"
                    class="modified-confirm-btn is-confirm"
                    :data-modified-reset-confirm="item.entry.key"
                    :disabled="busyKey !== null"
                    @click="confirmResetSingleField(item.entry)"
                  >
                    {{ t('settingsUx.modified.confirmResetAction') }}
                  </button>
                </div>
              </div>
            </li>
          </ul>
        </section>
      </div>
    </div>

    <template #footer>
      <div class="modified-dialog-footer">
        <p class="modified-privacy-note">
          <UiIcon name="shield" :size="13" />
          <span>{{ t('settingsUx.modified.privacyNote') }}</span>
        </p>
        <el-button @click="emit('update:visible', false)">{{ t('common.close') }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import {computed, inject, onBeforeUnmount, ref, watch} from 'vue';
import browser from 'webextension-polyfill';
import {ElMessage} from 'element-plus';
import type {ConfigDiffGroupId} from '@/src/core/config/diff';
import {localizeConfigDiffValue} from '@/src/core/config/diffFormatters';
import {type Config, normalizeConfig} from '@/src/core/config/model';
import {requestConfigPatch} from '@/src/services/config/store';
import {useUiI18n} from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {
  buildModifiedDiffPresentation,
  buildModifiedSettingsOverview,
  buildSingleFieldResetPatch,
  buildSingleFieldRestorePatch,
  filterModifiedSettingsGroups,
  truncateDiffPreview,
  type ModifiedDiffPresentation,
  type ModifiedSettingDestination,
  type ModifiedSettingEntry,
} from '../model/modifiedSettings';

interface PendingUndoState {
  readonly key: string;
  readonly label: string;
  readonly restorePatch: Partial<Config>;
}

interface DisplayModifiedItem {
  readonly entry: ModifiedSettingEntry;
  readonly contextLabel?: string;
  readonly displayTitle: string;
  readonly beforeText: string;
  readonly diff: ModifiedDiffPresentation;
}

interface DisplayModifiedGroup {
  readonly id: ConfigDiffGroupId;
  readonly label: string;
  readonly items: readonly DisplayModifiedItem[];
}

const props = defineProps<{
  visible: boolean;
  configSnapshot: unknown;
}>();

const emit = defineEmits<{
  'update:visible': [value: boolean];
  navigate: [destination: ModifiedSettingDestination];
}>();

const optionsUiRoot = inject<HTMLElement | null | undefined>('fluentread:options-ui-root', undefined);
const {t, translateLegacy} = useUiI18n();
const busyKey = ref<string | null>(null);
const searchQuery = ref('');
const selectedGroupId = ref<ConfigDiffGroupId | 'all'>('all');
const confirmingKey = ref<string | null>(null);
const lastResetUndo = ref<PendingUndoState | null>(null);
const groupsListRef = ref<HTMLElement | null>(null);
let disposed = false;

onBeforeUnmount(() => {
  disposed = true;
});

function formatEntryToastLabel(entry: ModifiedSettingEntry): string {
  if (entry.contextLabel && entry.shortLabel) {
    return `${translateLegacy(entry.contextLabel)} · ${translateLegacy(entry.shortLabel)}`;
  }
  return translateLegacy(entry.label);
}

const overview = computed(() => buildModifiedSettingsOverview(props.configSnapshot));
const formatDiffValue = (value: string): string => localizeConfigDiffValue(value, t, translateLegacy);
const localizedOverview = computed(() => {
  const valueCache = new Map<string, string>();
  const translateCached = (raw: string): string => {
    const cached = valueCache.get(raw);
    if (cached !== undefined) return cached;
    const translated = formatDiffValue(raw);
    valueCache.set(raw, translated);
    return translated;
  };
  const groupLabels = new Map<ConfigDiffGroupId, string>();
  const itemsByKey = new Map<string, DisplayModifiedItem>();
  for (const group of overview.value.groups) {
    groupLabels.set(group.id, translateLegacy(group.label));
    for (const entry of group.items) {
      const diff = buildModifiedDiffPresentation(entry.before, entry.after, translateCached, entry.diffSegments);
      const beforeText = diff.mode === 'scalar' ? diff.before : translateCached(entry.before);
      itemsByKey.set(entry.key, {
        entry,
        contextLabel: entry.contextLabel ? translateLegacy(entry.contextLabel) : undefined,
        displayTitle: entry.shortLabel ? translateLegacy(entry.shortLabel) : translateLegacy(entry.label),
        beforeText,
        diff,
      });
    }
  }
  return {translateCached, groupLabels, itemsByKey};
});
const searchScoped = computed(() => filterModifiedSettingsGroups(overview.value.groups, {
  query: searchQuery.value,
  groupId: 'all',
  translate: localizedOverview.value.translateCached,
}));
const searchMatchedTotal = computed(() => searchScoped.value.matchedCount);
const categoryTabs = computed(() => {
  const counts = new Map<ConfigDiffGroupId, number>(
    searchScoped.value.groups.map(group => [group.id, group.items.length]),
  );
  return overview.value.groups.map(group => ({
    id: group.id,
    label: localizedOverview.value.groupLabels.get(group.id)!,
    count: counts.get(group.id) ?? 0,
  }));
});
const filtered = computed(() => {
  const groups = selectedGroupId.value === 'all'
    ? searchScoped.value.groups
    : searchScoped.value.groups.filter(group => group.id === selectedGroupId.value);
  return {
    groups,
    matchedCount: selectedGroupId.value === 'all'
      ? searchScoped.value.matchedCount
      : groups.reduce((total, group) => total + group.items.length, 0),
  };
});
const displayGroups = computed<readonly DisplayModifiedGroup[]>(() =>
  filtered.value.groups.map(group => ({
    id: group.id,
    label: group.label,
    items: group.items.map(entry => localizedOverview.value.itemsByKey.get(entry.key)!),
  })),
);
const hasActiveFilter = computed(() => selectedGroupId.value !== 'all' || searchQuery.value.trim().length > 0);

watch(searchQuery, () => {
  confirmingKey.value = null;
});

watch(overview, (next) => {
  if (selectedGroupId.value !== 'all' && !next.groups.some(group => group.id === selectedGroupId.value)) {
    selectedGroupId.value = 'all';
  }
  if (confirmingKey.value !== null && !next.groups.some(group => group.items.some(item => item.key === confirmingKey.value))) {
    confirmingKey.value = null;
  }
});

watch(() => props.visible, (open) => {
  if (!open) {
    searchQuery.value = '';
    selectedGroupId.value = 'all';
    confirmingKey.value = null;
    lastResetUndo.value = null;
  }
});

function showToast(kind: 'success' | 'error', message: string): void {
  ElMessage[kind](optionsUiRoot ? {message, appendTo: optionsUiRoot} : message);
}

function selectCategory(groupId: ConfigDiffGroupId | 'all'): void {
  confirmingKey.value = null;
  selectedGroupId.value = selectedGroupId.value === groupId ? 'all' : groupId;
  groupsListRef.value?.scrollTo({top: 0});
}

function clearFilters(): void {
  searchQuery.value = '';
  selectedGroupId.value = 'all';
  confirmingKey.value = null;
}

function handleDialogEscape(event: KeyboardEvent): void {
  if (confirmingKey.value !== null) {
    event.stopPropagation();
    event.preventDefault();
    confirmingKey.value = null;
    return;
  }
  if (searchQuery.value) {
    event.stopPropagation();
    event.preventDefault();
    searchQuery.value = '';
  }
}

function requestResetConfirmation(key: string): void {
  confirmingKey.value = confirmingKey.value === key ? null : key;
}

function cancelResetConfirmation(): void {
  confirmingKey.value = null;
}

function jumpToSetting(item: ModifiedSettingEntry): void {
  confirmingKey.value = null;
  emit('update:visible', false);
  emit('navigate', item.destination);
}

async function confirmResetSingleField(item: ModifiedSettingEntry): Promise<void> {
  if (busyKey.value !== null) return;
  const currentConfig = normalizeConfig(props.configSnapshot);
  // 重置按钮仅对 item.canReset 渲染，isSafeResettableDiffKey 保证补丁非空。
  const patch = buildSingleFieldResetPatch(item.key, currentConfig)!;
  const restorePatch = buildSingleFieldRestorePatch(item.key, currentConfig)!;
  busyKey.value = item.key;
  try {
    await requestConfigPatch(patch, browser.runtime.sendMessage.bind(browser.runtime));
    if (disposed) return;
    const label = formatEntryToastLabel(item);
    confirmingKey.value = null;
    lastResetUndo.value = {key: item.key, label, restorePatch};
    showToast('success', t('settingsUx.modified.resetSuccess', {label}));
  } catch (error) {
    console.warn('[FluentRead] 单项恢复默认失败', error);
    if (disposed) return;
    showToast('error', t('settingsUx.modified.resetFailed'));
  } finally {
    if (!disposed) busyKey.value = null;
  }
}

async function undoLastReset(): Promise<void> {
  const undo = lastResetUndo.value;
  if (!undo || busyKey.value !== null) return;
  busyKey.value = undo.key;
  confirmingKey.value = null;
  try {
    await requestConfigPatch(undo.restorePatch, browser.runtime.sendMessage.bind(browser.runtime));
    if (disposed) return;
    lastResetUndo.value = null;
    showToast('success', t('settingsUx.modified.undoSuccess', {label: undo.label}));
  } catch (error) {
    console.warn('[FluentRead] 撤销单项恢复默认失败', error);
    if (disposed) return;
    showToast('error', t('settingsUx.modified.undoFailed'));
  } finally {
    if (!disposed) busyKey.value = null;
  }
}
</script>

<style scoped>
/* 三段全幅检查器弹窗：白色顶栏 + 画布卡片滚动井 + 白色底栏 */
:global(.el-overlay .el-dialog.modified-settings-dialog) {
  padding: 0;
  overflow: hidden;
  max-height: min(88dvh, 820px);
}

:global(.el-overlay .el-dialog.modified-settings-dialog .el-dialog__header) {
  margin: 0;
  padding: 18px 52px 6px 20px;
  background: var(--surface);
}

:global(.el-overlay .el-dialog.modified-settings-dialog .el-dialog__headerbtn) {
  top: 14px;
  right: 16px;
}

:global(.el-overlay .el-dialog.modified-settings-dialog .el-dialog__body) {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: min(360px, 50dvh);
  padding: 0;
  overflow: hidden;
}

:global(.el-overlay .el-dialog.modified-settings-dialog .el-dialog__footer) {
  padding: 12px 20px;
  background: var(--surface);
  border-top: 1px solid var(--line);
}

:global(.el-overlay .el-dialog.modified-settings-dialog .el-dialog__footer .el-button) {
  min-height: 34px;
  padding: 6px 14px;
}

.modified-overview-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  background: var(--fr-color-canvas);
}

.modified-chrome {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 10px;
  padding: 0 20px 14px;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
}

.modified-meta-row {
  display: flex;
  flex: none;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
}

.modified-overview-subtitle {
  margin: 0;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
}

.modified-meta-counts {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
  font-variant-numeric: tabular-nums;
}

.modified-meta-filtered {
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
}

.modified-meta-total {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  line-height: 1.45;
}

.modified-meta-total.is-empty {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.modified-search-box {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  color: var(--muted);
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    box-shadow var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-search-box:focus-within {
  border-color: var(--brand);
  background: var(--surface);
  box-shadow: var(--fr-focus-ring);
}

.modified-search-input {
  width: 100%;
  min-width: 0;
  padding: 6px 0;
  border: 0;
  outline: 0;
  color: var(--ink);
  background: transparent;
  font: inherit;
  font-size: var(--fr-text-base, 13px);
}

.modified-search-input::placeholder {
  color: var(--muted);
}

.modified-search-clear {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  color: var(--muted);
  background: transparent;
  cursor: pointer;
}

.modified-search-clear:hover {
  color: var(--ink);
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

/* 对齐 FluentRead 原生 .settings-subnavigation 轨道样式，保留细滚动条防止多分类无声隐藏 */
.modified-tabs {
  display: flex;
  flex: none;
  flex-wrap: nowrap;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: thin;
  overscroll-behavior-x: contain;
}

.modified-tab {
  display: inline-flex;
  flex: none;
  align-items: baseline;
  gap: 5px;
  padding: 5px 9px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  color: var(--muted);
  background: transparent;
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  transition: color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-tab small {
  color: inherit;
  opacity: 0.78;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.modified-tab:hover {
  color: var(--ink);
  background: var(--surface-soft);
}

.modified-tab.is-muted {
  opacity: 0.42;
}

.modified-tab.is-active {
  color: var(--brand-strong);
  background: var(--brand-soft);
  font-weight: 600;
}

.modified-tab.is-active small {
  opacity: 1;
  font-weight: 600;
}

/* 固定于滚动井顶部的撤销条，复位列表深处设置时始终可见 */
.modified-undo-bar {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 9px 20px;
  border-bottom: 1px solid var(--line);
  background: var(--fr-success-soft);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
}

.modified-undo-copy {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 220px;
  font-weight: 500;
}

.modified-undo-copy > :deep(.fr-ui-icon) {
  color: var(--fr-success);
}

.modified-undo-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.modified-undo-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-xs, 6px);
  color: var(--ink);
  background: var(--surface);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-undo-btn:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  color: var(--brand-strong);
}

.modified-undo-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.modified-undo-dismiss {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  color: var(--muted);
  background: transparent;
  cursor: pointer;
}

.modified-undo-dismiss:hover {
  color: var(--ink);
  background: color-mix(in srgb, var(--surface) 70%, transparent);
}

.modified-empty-state {
  display: grid;
  flex: 1 1 auto;
  align-content: center;
  justify-items: center;
  gap: 8px;
  padding: 48px 24px;
  color: var(--muted);
  text-align: center;
}

.modified-empty-icon {
  display: inline-grid;
  place-items: center;
  width: 40px;
  height: 40px;
  margin-bottom: 4px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface);
  color: var(--muted);
  box-shadow: var(--fr-shadow-xs);
}

.modified-empty-icon.is-success {
  color: var(--fr-success);
}

.modified-empty-state strong {
  color: var(--ink);
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
}

.modified-empty-state p {
  margin: 0;
  max-width: 340px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
}

.modified-clear-filters-btn {
  margin-top: 6px;
  min-height: 30px;
  padding: 0 14px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  color: var(--ink);
  background: var(--surface);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-clear-filters-btn:hover {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--surface-soft);
}

/* 画布滚动井 + 分组内嵌卡片 */
.modified-groups-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex: 1 1 auto;
  min-height: 0;
  padding: 16px 20px 20px;
  background: var(--fr-color-canvas);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.modified-group {
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-lg, 12px);
  box-shadow: var(--fr-shadow-xs);
  overflow: clip;
}

.modified-group-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 0;
  padding: 9px 16px;
  background: var(--surface-soft);
  border-bottom: 1px solid var(--line);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  line-height: 1.4;
}

.modified-group-heading small {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.modified-items-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

/* 顶部对齐三栏瑞士网格：左 204px 标签 | 中弹性差异 | 右操作按钮 */
.modified-item-row {
  display: grid;
  grid-template-columns: 204px minmax(0, 1fr) auto;
  column-gap: 16px;
  row-gap: 0;
  align-items: start;
  padding: 11px 16px;
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-item-row + .modified-item-row {
  border-top: 1px solid var(--fr-border-subtle, var(--line));
}

.modified-item-row:hover {
  background: color-mix(in srgb, var(--surface-soft) 55%, transparent);
}

.modified-item-row.is-confirming {
  background: var(--surface-soft);
  box-shadow: inset 3px 0 0 var(--fr-danger);
}

.modified-row-label {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
  padding-top: 4px;
}

.modified-row-label.has-context {
  padding-top: 1px;
}

.modified-item-context {
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.modified-item-label {
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.modified-manage-hint {
  margin-top: 2px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 400;
  line-height: 1.4;
}

/* 纯排版单值对比：无彩框，启停状态使用纯 CSS 状态点 */
.modified-diff-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  min-width: 0;
  padding-top: 4px;
  font-size: var(--fr-text-base, 13px);
  line-height: 20px;
}

.modified-val-before {
  color: var(--muted);
  overflow-wrap: anywhere;
  word-break: break-word;
}

.modified-val-before.is-empty {
  opacity: 0.72;
}

.modified-val-arrow {
  color: var(--muted);
  opacity: 0.55;
  flex: none;
  align-self: center;
}

.modified-val-after {
  color: var(--ink);
  font-weight: 600;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.modified-val-after.is-tone-on,
.modified-val-after.is-tone-off {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.modified-val-after.is-tone-on {
  color: var(--fr-success);
}

.modified-val-after.is-tone-on::before {
  content: '';
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-success-indicator);
  box-shadow: var(--fr-success-indicator-ring);
}

.modified-val-after.is-tone-off {
  color: var(--muted);
}

.modified-val-after.is-tone-off::before {
  content: '';
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--muted);
  opacity: 0.5;
}

/* 复合差异：中性微胶囊承载多维变更，下方配静默默认值摘要 */
.modified-diff-composite {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding-top: 2px;
}

.modified-segment-inline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.modified-segment-item {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  min-height: 24px;
  padding: 2px 8px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--surface-soft);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.modified-segment-item.is-removed {
  border-style: dashed;
}

.modified-seg-muted {
  color: var(--muted);
}

.modified-seg-strong {
  color: var(--ink);
  font-weight: 600;
}

.modified-segment-item.is-added .modified-seg-strong {
  font-weight: 500;
}

.modified-seg-removed {
  color: var(--muted);
  text-decoration: line-through;
}

.modified-seg-sign {
  font-weight: 700;
}

.modified-segment-item.is-added .modified-seg-sign {
  color: var(--fr-success);
}

.modified-segment-item.is-removed .modified-seg-sign {
  color: var(--fr-danger);
}

/* 均衡的 28px 操作按钮组：描边直达 + 静默幽灵复位 */
.modified-row-actions {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex: none;
}

.modified-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 28px;
  padding: 0 9px;
  border-radius: var(--fr-radius-xs, 6px);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-action-btn.is-jump {
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--ink);
}

.modified-action-btn.is-jump:hover:not(:disabled) {
  border-color: var(--fr-color-brand-border);
  background: var(--brand-soft);
  color: var(--brand-strong);
}

.modified-action-btn.is-reset {
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
}

.modified-action-btn.is-reset:hover:not(:disabled),
.modified-action-btn.is-reset.is-armed {
  border-color: color-mix(in srgb, var(--fr-danger) 26%, transparent);
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.modified-action-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

/* 静默行内确认条：白色底 + 微弱危险边框，零黄粉撞色 */
.modified-confirm-bar {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin-top: 10px;
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, var(--fr-danger) 28%, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
}

.modified-confirm-copy {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--ink);
  flex: 1 1 220px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.modified-confirm-icon {
  color: var(--fr-danger);
}

.modified-confirm-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.modified-confirm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 11px;
  border-radius: var(--fr-radius-xs, 6px);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-confirm-btn.is-cancel {
  border: 1px solid var(--line);
  color: var(--ink);
  background: var(--surface);
}

.modified-confirm-btn.is-cancel:hover:not(:disabled) {
  background: var(--surface-soft);
}

.modified-confirm-btn.is-confirm {
  border: 1px solid var(--fr-color-brand-action, var(--brand-strong));
  color: var(--fr-on-brand);
  background: var(--fr-color-brand-action, var(--brand-strong));
  font-weight: 600;
}

.modified-confirm-btn.is-confirm:hover:not(:disabled) {
  border-color: var(--fr-color-brand-action-hover, var(--brand-strong));
  background: var(--fr-color-brand-action-hover, var(--brand-strong));
}

.modified-confirm-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.modified-dialog-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
}

.modified-privacy-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.5;
  text-align: left;
}

.modified-action-btn:focus-visible,
.modified-tab:focus-visible,
.modified-search-clear:focus-visible,
.modified-clear-filters-btn:focus-visible,
.modified-confirm-btn:focus-visible,
.modified-undo-btn:focus-visible,
.modified-undo-dismiss:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

@media (max-width: 680px) {
  :global(.el-overlay .el-dialog.modified-settings-dialog) {
    width: calc(100vw - 24px);
  }

  :global(.el-overlay .el-dialog.modified-settings-dialog .el-dialog__header) {
    padding: 14px 44px 6px 14px;
  }

  :global(.el-overlay .el-dialog.modified-settings-dialog .el-dialog__footer) {
    padding: 10px 14px;
  }

  .modified-chrome {
    padding: 0 14px 12px;
  }

  .modified-undo-bar {
    padding: 9px 14px;
  }

  .modified-groups-list {
    padding: 12px 14px 16px;
  }

  .modified-item-row {
    grid-template-columns: minmax(0, 1fr) auto;
    padding: 11px 14px;
  }

  .modified-row-label {
    grid-column: 1;
    grid-row: 1;
    padding-top: 2px;
  }

  .modified-row-actions {
    grid-column: 2;
    grid-row: 1;
  }

  .modified-diff-line,
  .modified-diff-composite {
    grid-column: 1 / -1;
    grid-row: 2;
    margin-top: 6px;
    padding-top: 0;
  }

  .modified-confirm-bar {
    grid-column: 1 / -1;
    grid-row: 3;
  }
}

@media (max-width: 480px) {
  .modified-action-btn,
  .modified-confirm-btn {
    min-height: 32px;
    height: auto;
  }

  .modified-confirm-actions {
    width: 100%;
    justify-content: flex-end;
  }
}

@media (max-width: 420px) {
  .modified-item-row {
    grid-template-columns: minmax(0, 1fr);
  }

  .modified-row-actions {
    grid-column: 1;
    grid-row: 3;
    justify-content: flex-start;
    flex-wrap: wrap;
    margin-top: 8px;
  }

  .modified-confirm-bar {
    grid-column: 1;
    grid-row: 4;
  }
}

@media (any-pointer: coarse) {
  .modified-search-input {
    font-size: 16px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .modified-action-btn,
  .modified-tab,
  .modified-search-box,
  .modified-clear-filters-btn,
  .modified-confirm-btn,
  .modified-undo-btn,
  .modified-item-row {
    transition: none;
  }
}
</style>
