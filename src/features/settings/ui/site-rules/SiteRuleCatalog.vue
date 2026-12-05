<!--
 * @file src/features/settings/ui/site-rules/SiteRuleCatalog.vue
 * 文件职责：渲染正文适配规则目录，提供跨源即时搜索、分组筛选（默认聚焦我的规则）、零裁切自然流分页列表及规则启停开关。
 * 主要内容：输入搜索词时自动检索全部自定义与内置规则并置顶自定义项；自定义为空时展示友好的开箱即用空状态与内置规则浏览入口；每行仅保留名称、折叠主域名、带图标与提示的识别模式徽章及开关，彻底移除旧版 280px 嵌套滚动盒，避免首行裁切。
 * 模块边界：只负责目录展示与用户交互事件派发，不直接修改配置草稿、不校验 JSON、不执行持久化。
 -->
<template>
  <div class="catalog-directory">
    <div class="catalog-toolbar">
      <label class="rule-field catalog-search">
        <span class="sr-only">{{ tr('搜索网站规则') }}</span>
        <span class="search-input-shell">
          <UiIcon name="search" :size="15" />
          <input
            :value="search"
            type="search"
            :aria-label="tr('搜索网站规则')"
            :placeholder="wt('adaptation.searchPlaceholder')"
            @input="emit('update:search', ($event.target as HTMLInputElement).value)"
          />
          <button
            v-if="search"
            type="button"
            class="search-clear"
            :aria-label="wt('adaptation.clearSearch')"
            :title="wt('adaptation.clearSearch')"
            @click="emit('update:search', '')"
          >
            <UiIcon name="close" :size="13" />
          </button>
        </span>
      </label>
    </div>

    <div class="catalog-filters" role="group" :aria-label="tr('筛选网站规则')">
      <button
        v-for="option in filterTabs"
        :key="option.id"
        type="button"
        class="filter-tab"
        :aria-pressed="!isSearching && filter === option.id"
        :class="{'is-active': !isSearching && filter === option.id}"
        @click="selectFilter(option.id)"
      >
        <span>{{ option.label }}</span>
        <span class="tab-count">{{ option.count }}</span>
      </button>
    </div>

    <p v-if="isSearching" class="rule-hint search-scope-hint" role="status">
      <UiIcon name="filter" :size="13" />
      <span>{{ wt('adaptation.searchAcrossAll', {total: summary.all, matched: pagination.total}) }}</span>
    </p>

    <div v-if="pagination.items.length" class="catalog-list" role="list" :aria-label="tr('网站规则目录')">
      <article
        v-for="item in pagination.items"
        :key="item.rule.id"
        class="catalog-rule"
        :class="{'is-selected': selectedId === item.rule.id, 'is-disabled': !item.enabled}"
        role="listitem"
        :data-adaptation-rule="item.rule.id"
      >
        <button
          class="catalog-name"
          type="button"
          :aria-expanded="selectedId === item.rule.id"
          :aria-controls="selectedId === item.rule.id ? 'site-adaptation-rule-detail' : undefined"
          :class="{'is-selected': selectedId === item.rule.id}"
          @click="emit('select', selectedId === item.rule.id ? '' : item.rule.id)"
        >
          <span class="catalog-row-head">
            <strong data-i18n-ignore>{{ item.rule.name }}</strong>
            <span class="catalog-tags">
              <span
                v-if="item.source === 'custom'"
                class="rule-badge is-brand"
              >
                {{ tr(item.overridesBuiltin ? '自定义覆盖' : '自定义') }}
              </span>
              <span
                v-else-if="isSearching || filter === 'all' || filter === 'disabled'"
                class="rule-badge"
              >
                {{ tr('内置') }}
              </span>
              <el-tooltip
                :content="wt(item.mode === 'focus' ? 'adaptation.modeFocusTip' : 'adaptation.modeAugmentTip')"
                placement="top"
                :show-after="200"
              >
                <span
                  class="rule-badge mode-badge"
                  :class="item.mode === 'focus' ? 'is-info' : ''"
                >
                  <UiIcon :name="item.mode === 'focus' ? 'target' : 'layers'" :size="11" />
                  <span>{{ wt(item.mode === 'focus' ? 'adaptation.modeFocusShort' : 'adaptation.modeAugmentShort') }}</span>
                </span>
              </el-tooltip>
              <span v-if="!item.enabled" class="rule-badge is-warning">{{ tr('已停用') }}</span>
            </span>
          </span>

          <span class="catalog-hosts" data-i18n-ignore>
            <span v-for="host in item.hostSummary.visible" :key="host" class="host-pill">{{ host }}</span>
            <el-tooltip
              v-if="item.hostSummary.overflowCount > 0"
              :content="wt('adaptation.moreHosts', {count: item.hostSummary.overflowCount, hosts: item.hostSummary.overflowText})"
              placement="top"
              :show-after="200"
            >
              <span class="host-pill is-more">
                +{{ item.hostSummary.overflowCount }}
              </span>
            </el-tooltip>
          </span>
        </button>

        <el-switch
          :title="tr('只停用这条规则，其他匹配规则仍会生效')"
          :model-value="item.enabled"
          :disabled="switchDisabled"
          :aria-label="tr('启用规则') + ' ' + item.rule.name"
          @update:model-value="emit('toggle-rule', item.rule.id, Boolean($event))"
        />
      </article>
    </div>

    <div v-else-if="isSearching" class="rule-empty-card">
      <span class="empty-icon"><UiIcon name="search" :size="20" /></span>
      <strong>{{ tr('没有匹配的网站规则') }}</strong>
      <p>{{ tr('试试其他关键词，或切换规则来源') }}</p>
      <div class="rule-actions">
        <button type="button" @click="emit('update:search', '')">{{ wt('adaptation.clearSearch') }}</button>
      </div>
    </div>

    <div v-else-if="filter === 'custom'" class="rule-empty-card">
      <span class="empty-icon is-success"><UiIcon name="check-circle" :size="20" /></span>
      <strong>{{ wt('adaptation.emptyCustomTitle', {count: summary.builtin}) }}</strong>
      <p>{{ wt('adaptation.emptyCustomDesc') }}</p>
      <div class="rule-actions">
        <button type="button" class="rule-primary" :disabled="saving" @click="emit('create')">
          <UiIcon name="plus" :size="14" />
          <span>{{ tr('新建规则') }}</span>
        </button>
        <button type="button" @click="selectFilter('builtin')">
          <UiIcon name="layers" :size="14" />
          <span>{{ wt('adaptation.browseBuiltin', {count: summary.builtin}) }}</span>
        </button>
      </div>
    </div>

    <div v-else-if="filter === 'disabled'" class="rule-empty-card">
      <span class="empty-icon"><UiIcon name="check-circle" :size="20" /></span>
      <strong>{{ wt('adaptation.emptyDisabledTitle') }}</strong>
      <p>{{ wt('adaptation.emptyDisabledDesc') }}</p>
    </div>

    <div v-else class="rule-empty-card">
      <span class="empty-icon"><UiIcon name="search" :size="20" /></span>
      <strong>{{ tr('没有匹配的网站规则') }}</strong>
      <p>{{ tr('试试其他关键词，或切换规则来源') }}</p>
    </div>

    <nav v-if="pagination.totalPages > 1" class="rule-pagination" :aria-label="tr('网站规则目录')">
      <span>{{ wt('adaptation.pageInfo', {start: pagination.start, end: pagination.end, total: pagination.total}) }}</span>
      <div class="rule-actions">
        <button type="button" :disabled="pagination.page <= 1" @click="emit('update:page', pagination.page - 1)">
          <UiIcon name="chevron-left" :size="14" />
          <span>{{ wt('adaptation.prevPage') }}</span>
        </button>
        <span class="page-indicator">{{ pagination.page }} / {{ pagination.totalPages }}</span>
        <button type="button" :disabled="pagination.page >= pagination.totalPages" @click="emit('update:page', pagination.page + 1)">
          <span>{{ wt('adaptation.nextPage') }}</span>
          <UiIcon name="chevron-right" :size="14" />
        </button>
      </div>
    </nav>
  </div>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {getSiteRulesWorkspaceMessage, type SiteRulesWorkspaceMessageKey} from '@/src/core/i18n/messages/siteRulesWorkspace';
import type {
  IndexedSiteRuleCatalogItem,
  PaginatedSlice,
  SiteRuleCatalogSummary,
  SiteRuleFilterId,
} from '../../model/siteRuleWorkspace';

const props = defineProps<{
  search: string;
  filter: SiteRuleFilterId;
  summary: SiteRuleCatalogSummary;
  pagination: PaginatedSlice<IndexedSiteRuleCatalogItem>;
  selectedId: string;
  saving: boolean;
  switchDisabled: boolean;
}>();

const emit = defineEmits<{
  'update:search': [value: string];
  'update:filter': [value: SiteRuleFilterId];
  'update:page': [value: number];
  select: [id: string];
  'toggle-rule': [id: string, enabled: boolean];
  create: [];
}>();

const i18n = useUiI18n();
const tr = i18n.translateLegacy;
const wt = (key: SiteRulesWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getSiteRulesWorkspaceMessage(i18n.language?.value, key, values);

const isSearching = computed(() => props.search.trim().length > 0);
const filterTabs = computed(() => [
  {id: 'custom' as const, label: wt('adaptation.tabCustom'), count: props.summary.custom},
  {id: 'builtin' as const, label: wt('adaptation.tabBuiltin'), count: props.summary.builtin},
  {id: 'disabled' as const, label: wt('adaptation.tabDisabled'), count: props.summary.disabled},
  {id: 'all' as const, label: wt('adaptation.tabAll'), count: props.summary.all},
]);

function selectFilter(id: SiteRuleFilterId) {
  if (props.search) emit('update:search', '');
  emit('update:filter', id);
  emit('update:page', 1);
}
</script>

<style scoped>
@import '../site-rule-workspace.css';

.catalog-directory {
  min-width: 0;
}

.catalog-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: var(--fr-space-4, 16px);
}

.catalog-search {
  flex: 1;
  margin: 0;
}

.search-input-shell {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-control-radius, 8px);
  background: var(--surface-soft);
  color: var(--muted);
}

.search-input-shell:focus-within {
  border-color: var(--brand);
  background: var(--surface);
}

.search-input-shell input {
  min-height: 36px !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
}

.search-clear {
  flex: none;
  min-height: 24px !important;
  width: 24px;
  height: 24px;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  color: var(--muted) !important;
}

.search-clear:hover {
  color: var(--ink) !important;
}

.catalog-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: var(--fr-space-3, 12px);
}

.filter-tab {
  min-height: 32px;
  padding: 5px 11px;
  border-color: var(--line);
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface-soft);
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.filter-tab.is-active {
  border-color: var(--fr-color-brand-border);
  background: var(--brand-soft);
  color: var(--brand-strong);
}

.tab-count {
  font-size: var(--fr-text-xs, 11px);
  opacity: 0.85;
  font-variant-numeric: tabular-nums;
}

.search-scope-hint {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: var(--fr-space-3, 12px) 0 0;
}

.catalog-list {
  margin-top: var(--fr-space-3, 12px);
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface);
  overflow: hidden;
}

.catalog-rule {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--fr-space-3, 12px);
  padding: 8px 14px 8px 10px;
  border-bottom: 1px solid var(--line);
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.catalog-rule:last-child {
  border-bottom: 0;
}

.catalog-rule:hover {
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.catalog-rule.is-selected {
  background: var(--brand-soft);
  box-shadow: inset 3px 0 0 var(--brand-strong);
}

.catalog-rule.is-disabled .catalog-name strong {
  color: var(--muted);
}

.catalog-rule .catalog-name {
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  justify-content: start;
  justify-items: start;
  gap: 4px;
  min-width: 0;
  min-height: 0;
  padding: 4px 6px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  text-align: left;
  font-weight: 400;
}

.catalog-rule .catalog-name:hover {
  background: transparent;
  border-color: transparent;
}

.catalog-row-head {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  flex-wrap: wrap;
  gap: 6px;
  width: 100%;
  min-width: 0;
}

.catalog-name strong {
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.catalog-tags {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.mode-badge {
  cursor: help;
}

.catalog-hosts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  max-width: 100%;
}

.host-pill {
  color: var(--muted);
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.host-pill:not(:last-child):not(.is-more)::after {
  content: '·';
  margin-left: 5px;
  opacity: 0.55;
}

.host-pill.is-more {
  padding: 0 5px;
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--surface-soft);
  border: 1px solid var(--line);
  cursor: help;
}

.empty-icon.is-success {
  color: var(--fr-success);
  background: var(--fr-success-soft);
  border-color: color-mix(in srgb, var(--fr-success) 28%, var(--line));
}

.page-indicator {
  min-width: 48px;
  text-align: center;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  color: var(--ink);
}
</style>
