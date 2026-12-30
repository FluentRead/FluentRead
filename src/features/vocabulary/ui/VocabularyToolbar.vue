<!--
 * @file src/features/vocabulary/ui/VocabularyToolbar.vue
 * 文件职责：提供学习中心收藏栏目的顶部概览指标条、主动复习主入口、防抖搜索筛选条与收纳管理菜单。
 * 主要内容：将原大号标题与多行说明收敛为可点击 KPI 过滤胶囊与带提示按钮的复习主 CTA；在单行 LearningToolbar 中集成防抖搜索、词句分段切换、独立 filter 图标筛选面板与 sliders 管理抽屉，同时向父级暴露管理菜单焦点归还句柄。
 * 模块边界：只负责收藏列表的筛选交互与管理命令派发，不直接读写后台存储、不持有词条列表或执行文件导入导出。
 -->
<template>
  <div class="collection-controls">
    <section class="collection-tools" :aria-label="t('learning.collection.actions')">
      <div class="collection-kpi-pills" role="group" :aria-label="lc['saved.statusLabel']">
        <button
          type="button"
          class="kpi-pill"
          :class="{active: statusFilter === 'all'}"
          :aria-pressed="statusFilter === 'all'"
          @click="selectKpiStatus('all')"
        >
          {{ kpiAllLabel }}
        </button>
        <button
          type="button"
          class="kpi-pill is-due"
          :class="{active: statusFilter === 'due', 'has-due': summary.due > 0}"
          :aria-pressed="statusFilter === 'due'"
          @click="selectKpiStatus('due')"
        >
          {{ kpiDueLabel }}
        </button>
        <button
          type="button"
          class="kpi-pill is-mastered"
          :class="{active: statusFilter === 'mastered'}"
          :aria-pressed="statusFilter === 'mastered'"
          @click="selectKpiStatus('mastered')"
        >
          {{ kpiMasteredLabel }}
        </button>
      </div>

      <div class="collection-management">
        <div v-if="summary.total > 0" class="review-cta-group">
          <button
            class="start-review"
            type="button"
            :disabled="loading || actionBusy || reviewCount === 0"
            @click="emit('startReview')"
          >
            <UiIcon name="book" :size="15" />
            <span>{{ reviewButtonLabel }}</span>
          </button>
          <IconActionButton
            icon="info"
            size="sm"
            :icon-size="14"
            :label="lc['saved.reviewTip']"
            :tooltip="lc['saved.reviewTip']"
          />
        </div>

        <details
          ref="moreMenu"
          class="book-more"
          name="fluentread-collection-popover"
          @keydown.esc.stop.prevent="closeMoreMenuAndFocus"
        >
          <summary
            :aria-label="lc['saved.manageTip']"
            :title="lc['saved.manageTip']"
          >
            <UiIcon name="sliders" :size="15" />
          </summary>
          <div class="book-more-menu">
            <div class="collection-switches">
              <FeatureEnableCard
                class="vocabulary-saving-control"
                :title="t('learning.collection.setting')"
                :description="t('learning.collection.settingHelp')"
                :model-value="betaEnabled"
                :disabled="configBusy"
                @update:model-value="emit('toggleBeta', $event)"
              />
              <FeatureEnableCard
                class="vocabulary-reencounter-control vocabulary-saving-control"
                :title="t('reencounter.setting')"
                :description="t(reencounterSupported ? 'reencounter.settingHelp' : 'reencounter.unsupported')"
                :model-value="reencounterEnabled"
                :disabled="configBusy || !reencounterSupported"
                @update:model-value="emit('toggleReencounter', $event)"
              />
            </div>
            <button type="button" :disabled="actionBusy || loading" @click="triggerImport">
              <UiIcon name="upload" :size="14" />
              <span>{{ lc['saved.import'] }}</span>
            </button>
            <button
              type="button"
              :disabled="actionBusy || loading || !hasFilteredEntries"
              @click="triggerMenuAction('exportCollection')"
            >
              <UiIcon name="download" :size="14" />
              <span>{{ lc['saved.exportList'] }}</span>
            </button>
            <button type="button" :disabled="actionBusy || summary.total === 0" @click="emit('exportAnki')">
              <UiIcon name="download" :size="14" />
              <span>{{ lc['saved.exportAnki'] }}</span>
            </button>
            <button
              type="button"
              :disabled="actionBusy || !hasFilteredEntries"
              data-testid="export-anki-cloze"
              @click="emit('exportAnkiCloze')"
            >
              <UiIcon name="download" :size="14" />
              <span>{{ t('readingMemory.exportAnkiCloze') }}</span>
            </button>
            <button
              type="button"
              :disabled="actionBusy || !hasFilteredEntries"
              data-testid="export-obsidian"
              @click="emit('exportObsidian')"
            >
              <UiIcon name="download" :size="14" />
              <span>{{ t('readingMemory.exportObsidian') }}</span>
            </button>
            <button type="button" :disabled="loading" @click="triggerMenuAction('refresh')">
              <UiIcon name="refresh" :size="14" />
              <span>{{ loading ? t('common.loading') : lc['common.refresh'] }}</span>
            </button>
            <button
              type="button"
              class="danger"
              :disabled="actionBusy || (summary.total === 0 && undoCount === 0)"
              @click="emit('clear')"
            >
              <UiIcon name="trash" :size="14" />
              <span>{{ lc['saved.clearAll'] }}</span>
            </button>
          </div>
        </details>
      </div>
      <input
        ref="importInput"
        type="file"
        accept=".json,application/json"
        hidden
        :aria-label="lc['saved.import']"
        @change="emit('importFile', $event)"
      />
    </section>

    <LearningToolbar v-if="summary.total > 0" :label="lc['common.search']">
      <template #search>
        <label class="search-field">
          <UiIcon name="search" :size="15" />
          <input
            :value="localQuery"
            type="search"
            :aria-label="lc['common.search']"
            :placeholder="lc['saved.searchPlaceholder']"
            @input="onQueryInput"
            @keydown.enter="flushQuery"
          />
        </label>
      </template>

      <template #filters>
        <div class="kind-segmented" role="radiogroup" :aria-label="t('learning.collection.type')">
          <button
            v-for="option in kindOptions"
            :key="option.value"
            type="button"
            role="radio"
            :aria-checked="kindFilter === option.value"
            :class="{active: kindFilter === option.value}"
            @click="emit('update:kindFilter', option.value)"
          >
            {{ option.label }}
          </button>
        </div>
      </template>

      <template #actions>
        <details
          ref="filterMenu"
          class="book-filter"
          name="fluentread-collection-popover"
          @keydown.esc.stop.prevent="closeFilterMenu"
        >
          <summary :aria-label="lc['saved.filterTip']" :title="lc['saved.filterTip']">
            <UiIcon name="filter" :size="15" />
            <span v-if="advancedFilterActive" class="filter-dot" aria-label="已调整筛选" />
          </summary>
          <div class="filter-panel">
            <label>{{ lc['saved.statusLabel'] }}</label>
            <UiSelect
              :model-value="statusFilter"
              :aria-label="lc['saved.statusLabel']"
              @update:model-value="emit('update:statusFilter', $event as VocabularyStatusFilter)"
            >
              <ElOption value="all" :label="lc['saved.statusAll']" />
              <ElOption value="due" :label="lc['saved.statusDue']" />
              <ElOption value="new" :label="`${lc['saved.statusNew']} ${summary.newCount}`" />
              <ElOption value="learning" :label="lc['saved.statusLearning']" />
              <ElOption value="familiar" :label="lc['saved.statusFamiliar']" />
              <ElOption value="mastered" :label="lc['saved.statusMastered']" />
            </UiSelect>

            <label>{{ lc['saved.sortLabel'] }}</label>
            <UiSelect
              :model-value="sortOrder"
              :aria-label="lc['saved.sortLabel']"
              @update:model-value="emit('update:sortOrder', $event as VocabularySortOrder)"
            >
              <ElOption value="recent" :label="lc['saved.sortRecent']" />
              <ElOption value="due" :label="lc['saved.sortDue']" />
              <ElOption value="term" :label="lc['saved.sortTerm']" />
            </UiSelect>

            <button v-if="filtersActive" type="button" class="reset-filters" @click="onReset">
              {{ lc['common.resetFilters'] }}
            </button>
          </div>
        </details>
      </template>
    </LearningToolbar>

    <div v-if="summary.total > 0 && filtersActive" class="collection-results" role="status">
      <span>{{ t('learning.collection.matches', {count: filteredCount}) }}</span>
      <button type="button" @click="onReset">{{ lc['common.resetFilters'] }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';
import {ElOption} from 'element-plus';
import FeatureEnableCard from '@/src/ui/components/FeatureEnableCard.vue';
import IconActionButton from '@/src/ui/components/IconActionButton.vue';
import LearningToolbar from '@/src/ui/components/LearningToolbar.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import UiSelect from '@/src/ui/components/UiSelect.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {getLearningCenterMessage, getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter';
import type {
    VocabularyKindFilter,
    VocabularySortOrder,
    VocabularyStatusFilter,
    VocabularySummary,
} from '../model/vocabularyViewModel';

const SEARCH_DEBOUNCE_MS = 130;

const props = defineProps<{
    summary: VocabularySummary;
    reviewCount: number;
    filteredCount: number;
    hasFilteredEntries: boolean;
    undoCount: number;
    loading: boolean;
    actionBusy: boolean;
    configBusy: boolean;
    betaEnabled: boolean;
    reencounterEnabled: boolean;
    reencounterSupported: boolean;
    query: string;
    kindFilter: VocabularyKindFilter;
    statusFilter: VocabularyStatusFilter;
    sortOrder: VocabularySortOrder;
    filtersActive: boolean;
}>();

const emit = defineEmits<{
    'update:query': [value: string];
    'update:kindFilter': [value: VocabularyKindFilter];
    'update:statusFilter': [value: VocabularyStatusFilter];
    'update:sortOrder': [value: VocabularySortOrder];
    startReview: [];
    resetFilters: [];
    toggleBeta: [enabled: boolean];
    toggleReencounter: [enabled: boolean];
    importFile: [event: Event];
    exportCollection: [];
    exportAnki: [];
    exportAnkiCloze: [];
    exportObsidian: [];
    refresh: [];
    clear: [];
}>();

const uiI18n = useUiI18n();
const {t} = uiI18n;
const locale = computed(() => uiI18n.language?.value);
const lc = computed(() => getLearningCenterMessages(locale.value));

const moreMenu = ref<HTMLDetailsElement | null>(null);
const filterMenu = ref<HTMLDetailsElement | null>(null);
const importInput = ref<HTMLInputElement | null>(null);
const localQuery = ref(props.query);
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

watch(() => props.query, (next) => {
    if (next !== localQuery.value) {
        if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }
        localQuery.value = next;
    }
});

function onQueryInput(event: Event): void {
    const raw = (event.target as HTMLInputElement).value.trim();
    localQuery.value = raw;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    if (!raw) {
        debounceTimer = null;
        emit('update:query', '');
        return;
    }
    debounceTimer = setTimeout(() => {
        debounceTimer = null;
        emit('update:query', localQuery.value);
    }, SEARCH_DEBOUNCE_MS);
}

function flushQuery(): void {
    if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
    }
    emit('update:query', localQuery.value.trim());
}

const kpiAllLabel = computed(() => getLearningCenterMessage(locale.value, 'saved.kpiAll', {count: props.summary.total}));
const kpiDueLabel = computed(() => getLearningCenterMessage(locale.value, 'saved.kpiDue', {count: props.summary.due}));
const kpiMasteredLabel = computed(() => getLearningCenterMessage(locale.value, 'saved.kpiMastered', {count: props.summary.mastered}));
const reviewButtonLabel = computed(() => props.reviewCount > 0
    ? getLearningCenterMessage(locale.value, 'saved.reviewBtn', {count: props.reviewCount})
    : lc.value['saved.reviewDone']);

const kindOptions = computed(() => [
    {value: 'all' as const, label: lc.value['saved.kindAll']},
    {value: 'expression' as const, label: lc.value['saved.kindWord']},
    {value: 'sentence' as const, label: lc.value['saved.kindSentence']},
]);

const advancedFilterActive = computed(() => props.statusFilter !== 'all' || props.sortOrder !== 'recent');

function selectKpiStatus(next: VocabularyStatusFilter): void {
    emit('update:statusFilter', props.statusFilter === next && next !== 'all' ? 'all' : next);
}

function closeFilterMenu(): void {
    if (filterMenu.value) {
        filterMenu.value.open = false;
        filterMenu.value.querySelector<HTMLElement>('summary')?.focus();
    }
}

async function closeMoreMenuAndFocus(): Promise<void> {
    const details = moreMenu.value;
    if (!details) return;
    details.open = false;
    await nextTick();
    if (details.isConnected && moreMenu.value === details) {
        details.querySelector<HTMLElement>('summary')?.focus();
    }
}

function triggerImport(): void {
    void closeMoreMenuAndFocus();
    importInput.value?.click();
}

function triggerMenuAction(action: 'exportCollection' | 'refresh'): void {
    void closeMoreMenuAndFocus();
    if (action === 'exportCollection') emit('exportCollection');
    else emit('refresh');
}

function onReset(): void {
    if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
    }
    localQuery.value = '';
    if (filterMenu.value) filterMenu.value.open = false;
    emit('resetFilters');
}

onBeforeUnmount(() => {
    if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
    }
});

defineExpose({
    moreMenu,
    importInput,
    closeMoreMenuAndFocus,
});
</script>

<style scoped>
.collection-controls {
  display: grid;
  gap: var(--fr-space-3, 12px);
}

.collection-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3, 12px);
  flex-wrap: wrap;
}

.collection-kpi-pills {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.kpi-pill {
  display: inline-flex;
  align-items: center;
  min-height: 30px;
  padding: 0 11px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface);
  color: var(--muted);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: color 120ms ease, background-color 120ms ease, border-color 120ms ease;
}

.kpi-pill:hover {
  color: var(--ink);
  border-color: var(--line);
  background: var(--surface-soft);
}

.kpi-pill.active {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  border-color: var(--fr-color-brand-border, color-mix(in srgb, var(--brand) 32%, var(--line)));
  background: var(--brand-soft);
}

.kpi-pill.is-due.has-due:not(.active) {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  border-color: var(--fr-color-brand-border, color-mix(in srgb, var(--brand) 28%, var(--line)));
}

.kpi-pill.is-mastered.active {
  color: var(--fr-success);
  border-color: color-mix(in srgb, var(--fr-success) 32%, var(--line));
  background: var(--fr-success-soft);
}

.collection-management {
  display: flex;
  align-items: center;
  flex: none;
  gap: var(--fr-space-2, 8px);
}

.review-cta-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.start-review {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: 0 13px;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  color: var(--fr-on-brand);
  background: var(--fr-color-brand-action);
  cursor: pointer;
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  transition: background-color 120ms ease, opacity 120ms ease;
}

.start-review:hover:not(:disabled) {
  background: var(--fr-color-brand-action-hover);
}

.start-review:disabled {
  color: var(--muted);
  background: var(--surface-soft);
  cursor: default;
}

.book-more,
.book-filter {
  position: relative;
  flex: none;
}

.collection-controls .book-more > summary,
.collection-controls .book-filter > summary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  position: relative;
  width: 34px;
  height: 34px;
  min-height: 34px;
  padding: 0;
  margin: 0;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  color: var(--muted);
  background: var(--surface);
  cursor: pointer;
  list-style: none;
}

.collection-controls .book-more > summary::-webkit-details-marker,
.collection-controls .book-filter > summary::-webkit-details-marker {
  display: none;
}

.collection-controls .book-more > summary::after,
.collection-controls .book-filter > summary::after {
  display: none;
  content: none;
}

.book-more[open] > summary,
.book-filter[open] > summary,
.book-more > summary:hover,
.book-filter > summary:hover {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  border-color: var(--fr-color-brand-border, color-mix(in srgb, var(--brand) 32%, var(--line)));
  background: var(--brand-soft);
}

.filter-dot {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--brand);
}

.book-more-menu {
  position: absolute;
  z-index: 12;
  top: calc(100% + 6px);
  right: 0;
  display: grid;
  gap: 2px;
  box-sizing: border-box;
  width: 310px;
  max-width: calc(100vw - 48px);
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--fr-surface-elevated, var(--surface));
  box-shadow: var(--fr-shadow-md, 0 10px 28px rgba(15, 23, 42, 0.14));
}

.book-more-menu > button {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  color: var(--ink);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  text-align: left;
}

.book-more-menu > button:hover:not(:disabled) {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
}

.book-more-menu > button.danger {
  color: var(--fr-danger);
}

.book-more-menu > button.danger:hover:not(:disabled) {
  background: var(--fr-danger-soft);
}

.collection-switches {
  display: grid;
  gap: 4px;
  padding: 2px 0 8px;
  margin-bottom: 4px;
  border-bottom: 1px solid var(--fr-border-subtle, var(--line));
}

.collection-switches .vocabulary-saving-control {
  margin: 0;
  border: 0;
  background: transparent;
}

.vocabulary-saving-control :deep(button) {
  min-height: 54px;
  padding: 8px 10px;
  gap: 10px;
}

.vocabulary-saving-control :deep(.feature-enable-heading) {
  min-height: 0;
}

.vocabulary-saving-control :deep(strong) {
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
}

.vocabulary-saving-control :deep(.feature-enable-description) {
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.5;
}

.vocabulary-saving-control :deep(i) {
  width: 32px;
  height: 18px;
  padding: 2px;
}

.vocabulary-saving-control :deep(b) {
  width: 12px;
  height: 12px;
}

.vocabulary-saving-control.enabled :deep(b) {
  transform: translateX(14px);
}

.search-field {
  flex: 1;
  min-width: 0;
  display: flex;
  height: 34px;
  align-items: center;
  gap: 8px;
  padding: 0 11px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--muted);
}

.search-field:focus-within {
  border-color: var(--brand);
}

.search-field input {
  width: 100%;
  min-width: 0;
  border: 0;
  outline: 0;
  color: var(--ink);
  background: transparent;
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
}

.kind-segmented {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  gap: 2px;
}

.kind-segmented button {
  min-height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.kind-segmented button:hover {
  color: var(--ink);
}

.kind-segmented button.active {
  background: var(--surface);
  color: var(--ink);
  box-shadow: var(--fr-shadow-xs, 0 1px 2px rgba(15, 23, 42, 0.08));
}

.filter-panel {
  position: absolute;
  z-index: 12;
  top: calc(100% + 6px);
  right: 0;
  display: grid;
  gap: 8px;
  box-sizing: border-box;
  width: 236px;
  max-width: calc(100vw - 48px);
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--fr-surface-elevated, var(--surface));
  box-shadow: var(--fr-shadow-md, 0 10px 28px rgba(15, 23, 42, 0.14));
}

.filter-panel > label {
  font-size: var(--fr-text-xs, 11px);
  color: var(--muted);
  font-weight: 500;
}

.filter-panel > label:not(:first-child) {
  margin-top: 4px;
}

.collection-results {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
}

.collection-results button,
.reset-filters {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--brand-strong);
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  cursor: pointer;
}

.reset-filters {
  margin-top: 4px;
  text-align: left;
}

.collection-controls button:focus-visible,
.collection-controls summary:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

.collection-controls button:disabled {
  cursor: not-allowed;
  opacity: .55;
}
@media (prefers-reduced-motion: reduce) {
  .kpi-pill,
  .start-review {
    transition: none;
  }
}

:root[data-reduced-motion="true"] .kpi-pill,
:root[data-reduced-motion="true"] .start-review {
  transition: none;
}
</style>
