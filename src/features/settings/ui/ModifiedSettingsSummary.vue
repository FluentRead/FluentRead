<!--
 * @file src/features/settings/ui/ModifiedSettingsSummary.vue
 * 文件职责：在 Options 页面以弹窗形式展示所有与默认配置不同的公开设置项，支持多词搜索、分类筛选、高对比度差异对比、直达定位、二次确认恢复默认与重置后一键撤销。
 * 主要内容：消费 `buildModifiedSettingsOverview` 生成的脱敏分组差异（排除凭据与敏感键），每行以清晰卡片对比默认值与当前值；单项恢复默认须经过行内二次确认，确认后通过权威配置 store `requestConfigPatch` 提交并提供可撤销提示条；关闭弹窗或切换筛选时自动重置临时状态。
 * 模块边界：不直接读写 browser.storage，不维护独立配置副本；导航跳转交由父组件 OptionsApp.vue 执行。
 -->
<template>
  <el-dialog
    :model-value="visible"
    class="modified-settings-dialog"
    data-testid="modified-settings-dialog"
    :title="t('settingsUx.modified.title')"
    width="min(740px, calc(100vw - 32px))"
    align-center
    :append-to-body="!optionsUiRoot"
    :close-on-press-escape="confirmingKey === null && !searchQuery"
    destroy-on-close
    @update:model-value="emit('update:visible', Boolean($event))"
  >
    <div class="modified-overview-body" @keydown.esc.capture="handleDialogEscape">
      <header class="modified-overview-header">
        <p class="modified-overview-subtitle">{{ t('settingsUx.modified.subtitle') }}</p>
        <div class="modified-header-pills">
          <span
            v-if="hasActiveFilter && overview.count > 0"
            class="modified-filtered-pill"
            data-testid="modified-settings-filtered-count"
          >
            {{ t('settingsUx.modified.filteredCount', {shown: filtered.matchedCount, total: overview.count}) }}
          </span>
          <span class="modified-count-pill" :class="{'is-empty': overview.count === 0}" data-testid="modified-settings-count">
            {{ t('settingsUx.modified.countBadge', {count: overview.count}) }}
          </span>
        </div>
      </header>

      <div
        v-if="lastResetUndo"
        class="modified-undo-bar"
        role="status"
        data-testid="modified-settings-undo-bar"
      >
        <div class="modified-undo-copy">
          <UiIcon name="check-circle" :size="15" />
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
            <UiIcon name="rotate-ccw" :size="13" />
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

      <div v-if="overview.groups.length > 0" class="modified-toolbar">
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

        <div
          class="modified-category-bar"
          role="group"
          :aria-label="t('options.categories')"
          data-testid="modified-settings-categories"
        >
          <button
            type="button"
            class="modified-category-chip"
            :class="{'is-active': selectedGroupId === 'all'}"
            data-modified-category="all"
            :aria-pressed="selectedGroupId === 'all'"
            @click="selectCategory('all')"
          >
            <span>{{ t('settingsUx.modified.filterAll') }}</span>
            <small>{{ overview.count }}</small>
          </button>
          <button
            v-for="group in overview.groups"
            :key="group.id"
            type="button"
            class="modified-category-chip"
            :class="{'is-active': selectedGroupId === group.id}"
            :data-modified-category="group.id"
            :aria-pressed="selectedGroupId === group.id"
            @click="selectCategory(group.id)"
          >
            <span>{{ translateLegacy(group.label) }}</span>
            <small>{{ group.items.length }}</small>
          </button>
        </div>
      </div>

      <div v-if="overview.groups.length === 0" class="modified-empty-state" role="status" data-testid="modified-settings-empty">
        <UiIcon name="check-circle" :size="24" />
        <strong>{{ t('settingsUx.modified.emptyTitle') }}</strong>
        <p>{{ t('settingsUx.modified.emptyDescription') }}</p>
      </div>

      <div
        v-else-if="filtered.groups.length === 0"
        class="modified-empty-state is-search-empty"
        role="status"
        data-testid="modified-settings-search-empty"
      >
        <UiIcon name="search" :size="22" />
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

      <div v-else class="modified-groups-list" data-testid="modified-settings-groups">
        <section v-for="group in filtered.groups" :key="group.id" class="modified-group" :data-modified-group="group.id">
          <h3 class="modified-group-heading">
            <span>{{ translateLegacy(group.label) }}</span>
            <small>{{ group.items.length }}</small>
          </h3>
          <ul class="modified-items-list">
            <li
              v-for="item in group.items"
              :key="item.key"
              class="modified-item-row"
              :class="{'is-confirming': confirmingKey === item.key}"
              :data-modified-key="item.key"
              :data-modified-confirm-row="confirmingKey === item.key ? item.key : undefined"
            >
              <div class="modified-item-top">
                <strong class="modified-item-label">{{ translateLegacy(item.label) }}</strong>
                <div class="modified-item-actions">
                  <span
                    v-if="!item.canReset"
                    class="modified-manage-hint"
                    :data-modified-non-resettable="item.key"
                  >
                    {{ t('settingsUx.modified.manageInSection') }}
                  </span>
                  <button
                    type="button"
                    class="modified-action-btn is-jump"
                    :data-modified-jump="item.key"
                    :disabled="busyKey === item.key"
                    @click="jumpToSetting(item)"
                  >
                    <span>{{ t('settingsUx.modified.jump') }}</span>
                    <UiIcon name="arrow-right" :size="13" />
                  </button>
                  <button
                    v-if="item.canReset"
                    type="button"
                    class="modified-action-btn is-reset"
                    :class="{'is-armed': confirmingKey === item.key}"
                    :data-modified-reset="item.key"
                    :aria-expanded="confirmingKey === item.key"
                    :disabled="busyKey !== null"
                    @click="requestResetConfirmation(item.key)"
                  >
                    <UiIcon name="rotate-ccw" :size="13" />
                    <span>{{ t('settingsUx.modified.reset') }}</span>
                  </button>
                </div>
              </div>

              <div class="modified-diff-grid">
                <div class="modified-diff-pill is-before" :title="formatDiffValue(item.before)">
                  <em class="modified-diff-tag">{{ t('settingsUx.modified.defaultLabel') }}</em>
                  <span class="modified-diff-value">{{ formatDiffValue(item.before) }}</span>
                </div>
                <span class="modified-diff-arrow" aria-hidden="true">
                  <UiIcon name="arrow-right" :size="14" />
                </span>
                <div class="modified-diff-pill is-after" :title="formatDiffValue(item.after)">
                  <em class="modified-diff-tag">{{ t('settingsUx.modified.currentLabel') }}</em>
                  <span class="modified-diff-value">{{ formatDiffValue(item.after) }}</span>
                </div>
              </div>

              <div v-if="confirmingKey === item.key" class="modified-confirm-bar" role="alert">
                <div class="modified-confirm-copy">
                  <UiIcon name="alert-triangle" :size="15" />
                  <span>{{ t('settingsUx.modified.confirmResetPrompt', {defaultValue: truncateDiffPreview(formatDiffValue(item.before))}) }}</span>
                </div>
                <div class="modified-confirm-actions">
                  <button
                    type="button"
                    class="modified-confirm-btn is-cancel"
                    :data-modified-reset-cancel="item.key"
                    :disabled="busyKey !== null"
                    @click="cancelResetConfirmation"
                  >
                    {{ t('settingsUx.modified.cancelResetAction') }}
                  </button>
                  <button
                    type="button"
                    class="modified-confirm-btn is-confirm"
                    :data-modified-reset-confirm="item.key"
                    :disabled="busyKey !== null"
                    @click="confirmResetSingleField(item)"
                  >
                    {{ t('settingsUx.modified.confirmResetAction') }}
                  </button>
                </div>
              </div>
            </li>
          </ul>
        </section>
      </div>

      <p class="modified-privacy-note">
        <UiIcon name="shield" :size="13" />
        <span>{{ t('settingsUx.modified.privacyNote') }}</span>
      </p>
    </div>

    <template #footer>
      <el-button @click="emit('update:visible', false)">{{ t('common.close') }}</el-button>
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
  buildModifiedSettingsOverview,
  buildSingleFieldResetPatch,
  buildSingleFieldRestorePatch,
  filterModifiedSettingsGroups,
  truncateDiffPreview,
  type ModifiedSettingDestination,
  type ModifiedSettingEntry,
} from '../model/modifiedSettings';

interface PendingUndoState {
  readonly key: string;
  readonly label: string;
  readonly restorePatch: Partial<Config>;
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
let disposed = false;

onBeforeUnmount(() => {
  disposed = true;
});

const overview = computed(() => buildModifiedSettingsOverview(props.configSnapshot));
const formatDiffValue = (value: string): string => localizeConfigDiffValue(value, t, translateLegacy);
const filtered = computed(() => filterModifiedSettingsGroups(overview.value.groups, {
  query: searchQuery.value,
  groupId: selectedGroupId.value,
  translate: formatDiffValue,
}));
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
    const label = translateLegacy(item.label);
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
:global(.el-overlay .el-dialog.modified-settings-dialog .el-dialog__body) {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.modified-overview-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  gap: var(--fr-space-3, 12px);
}

.modified-overview-header {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 14px;
}

.modified-overview-subtitle {
  margin: 0;
  flex: 1 1 280px;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
}

.modified-header-pills {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  flex: none;
}

.modified-filtered-pill {
  padding: 4px 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-full, 9999px);
  color: var(--ink);
  background: var(--surface-soft);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.modified-count-pill {
  flex: none;
  padding: 4px 10px;
  border-radius: var(--fr-radius-full, 9999px);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.modified-count-pill.is-empty {
  color: var(--fr-success);
  background: var(--fr-success-soft);
}

.modified-undo-bar {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--fr-success) 34%, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-success-soft);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
}

.modified-undo-copy {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 240px;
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
  gap: 5px;
  min-height: 28px;
  padding: 4px 10px;
  border: 1px solid color-mix(in srgb, var(--fr-success) 44%, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  color: var(--fr-success);
  background: var(--surface);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-undo-btn:hover:not(:disabled) {
  border-color: var(--fr-success);
  background: var(--surface-soft);
}

.modified-undo-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.modified-undo-dismiss {
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  transition: color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-undo-dismiss:hover {
  color: var(--ink);
  background: color-mix(in srgb, var(--ink) 8%, transparent);
}

.modified-toolbar {
  display: grid;
  flex: none;
  gap: 10px;
}

.modified-search-box {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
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
  padding: 8px 0;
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
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  transition: color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-search-clear:hover {
  color: var(--ink);
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.modified-category-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.modified-category-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
  padding: 4px 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-full, 9999px);
  color: var(--ink);
  background: var(--surface);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-category-chip small {
  display: inline-grid;
  place-items: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--fr-radius-full, 9999px);
  color: var(--fr-neutral-badge-ink, var(--muted));
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.modified-category-chip:hover {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--surface-soft);
}

.modified-category-chip.is-active {
  border-color: var(--fr-color-brand-border, var(--brand));
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
  font-weight: 600;
}

.modified-category-chip.is-active small {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--surface);
}

.modified-empty-state {
  display: grid;
  flex: none;
  justify-items: center;
  gap: 8px;
  padding: 32px 20px;
  border: 1px dashed var(--line);
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface-soft);
  color: var(--muted);
  text-align: center;
}

.modified-empty-state strong {
  color: var(--ink);
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
}

.modified-empty-state p {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
}

.modified-clear-filters-btn {
  margin-top: 4px;
  min-height: 32px;
  padding: 5px 14px;
  border: 1px solid var(--fr-color-brand-border, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-clear-filters-btn:hover {
  border-color: var(--brand);
  background: var(--fr-color-brand-soft-strong, var(--brand-soft));
}

.modified-groups-list {
  display: grid;
  align-content: start;
  gap: var(--fr-space-4, 16px);
  flex: 1 1 auto;
  min-height: 0;
  max-height: min(48vh, 440px);
  padding-right: 4px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.modified-group {
  display: grid;
  gap: 8px;
}

.modified-group-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
}

.modified-group-heading small {
  display: inline-grid;
  place-items: center;
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--fr-radius-full, 9999px);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.modified-items-list {
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface);
  overflow: hidden;
}

.modified-item-row {
  display: grid;
  gap: 10px;
  padding: 13px 16px;
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-item-row:hover {
  background: var(--surface-soft);
}

.modified-item-row.is-confirming {
  background: color-mix(in srgb, var(--fr-warning-soft) 55%, var(--surface));
}

.modified-item-row + .modified-item-row {
  border-top: 1px solid var(--line);
}

.modified-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
}

.modified-item-label {
  flex: 1 1 220px;
  min-width: 0;
  color: var(--ink);
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.modified-item-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  flex: none;
  gap: 6px;
}

.modified-manage-hint {
  padding: 3px 8px;
  border-radius: var(--fr-radius-xs, 6px);
  color: var(--fr-neutral-badge-ink, var(--muted));
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  white-space: nowrap;
}

.modified-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 30px;
  padding: 4px 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-control-radius, 8px);
  color: var(--ink);
  background: var(--surface);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-action-btn:hover:not(:disabled) {
  border-color: var(--fr-color-brand-border, var(--brand));
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
}

.modified-action-btn.is-reset {
  color: var(--muted);
}

.modified-action-btn.is-reset.is-armed {
  border-color: color-mix(in srgb, var(--fr-warning) 52%, var(--line));
  color: var(--fr-warning);
  background: var(--fr-warning-soft);
  font-weight: 600;
}

.modified-action-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.modified-diff-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: stretch;
  gap: 8px;
}

.modified-diff-pill {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  padding: 7px 10px;
  border-radius: var(--fr-radius-sm, 8px);
  font-size: var(--fr-text-base, 13px);
  line-height: 1.45;
}

.modified-diff-pill.is-before {
  border: 1px solid var(--line);
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
}

.modified-diff-pill.is-after {
  border: 1px solid var(--fr-color-brand-border, var(--line));
  background: var(--brand-soft);
  color: var(--ink);
}

.modified-diff-tag {
  flex: none;
  font-style: normal;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  letter-spacing: 0.02em;
}

.modified-diff-pill.is-before .modified-diff-tag {
  color: var(--fr-neutral-badge-ink, var(--muted));
}

.modified-diff-pill.is-after .modified-diff-tag {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
}

.modified-diff-value {
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.modified-diff-pill.is-after .modified-diff-value {
  color: var(--ink);
  font-weight: 600;
}

.modified-diff-arrow {
  display: inline-grid;
  place-items: center;
  color: var(--muted);
  flex: none;
}

.modified-confirm-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--fr-danger) 38%, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-danger-soft);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
}

.modified-confirm-copy {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 240px;
  font-weight: 500;
  overflow-wrap: anywhere;
}

.modified-confirm-copy > :deep(.fr-ui-icon) {
  color: var(--fr-danger);
}

.modified-confirm-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.modified-confirm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 30px;
  padding: 4px 12px;
  border-radius: var(--fr-radius-sm, 8px);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.modified-confirm-btn.is-cancel {
  border: 1px solid var(--line);
  color: var(--ink);
  background: var(--surface);
}

.modified-confirm-btn.is-cancel:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--surface-soft);
}

.modified-confirm-btn.is-confirm {
  border: 1px solid var(--fr-color-brand-action, var(--brand-strong));
  color: var(--fr-on-brand);
  background: var(--fr-color-brand-action, var(--brand-strong));
}

.modified-confirm-btn.is-confirm:hover:not(:disabled) {
  border-color: var(--fr-color-brand-action-hover, var(--brand-strong));
  background: var(--fr-color-brand-action-hover, var(--brand-strong));
}

.modified-confirm-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.modified-privacy-note {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.5;
}

.modified-action-btn:focus-visible,
.modified-category-chip:focus-visible,
.modified-search-clear:focus-visible,
.modified-clear-filters-btn:focus-visible,
.modified-confirm-btn:focus-visible,
.modified-undo-btn:focus-visible,
.modified-undo-dismiss:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

@media (max-width: 540px) {
  .modified-diff-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
  }

  .modified-diff-arrow {
    justify-self: center;
    transform: rotate(90deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .modified-action-btn,
  .modified-category-chip,
  .modified-search-box,
  .modified-search-clear,
  .modified-clear-filters-btn,
  .modified-confirm-btn,
  .modified-undo-btn,
  .modified-undo-dismiss,
  .modified-item-row {
    transition: none;
  }
}
</style>
