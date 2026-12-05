<!--
 @file src/features/model-usage/ui/ModelBreakdownList.vue
 文件职责：以统一四列排行表呈现各 AI 服务与模型的 Token 总量、缓存读取与调用次数，并支持点击行快速联动筛选。
 主要内容：将原 6 列极小字号分布收敛为服务/模型（含品牌图标与占比条）、总 Token（副行显示输入/输出）、缓存读取（副行显示命中率）和调用次数（悬停提示输出速度与平均耗时）四列，支持排序与展开全部。
 模块边界：只消费已聚合的 ModelUsageBreakdownItem 数组并派发模型选中事件，不直接读写后台或维护顶层筛选状态。
-->
<template>
  <section class="fr-stats-card" aria-labelledby="usage-breakdown-title">
    <header class="fr-stats-section-header">
      <div class="fr-stats-section-heading">
        <UiIcon name="layers" :size="16" />
        <strong id="usage-breakdown-title">{{ t('modelUsage.breakdown.title') }}</strong>
        <StatsInfoHint
          :content="t('modelUsage.breakdown.hint')"
          :label="t('modelUsage.breakdown.title')"
          trigger-test-id="usage-breakdown-hint"
        />
      </div>
    </header>

    <div class="fr-stats-table-wrap">
      <table class="fr-stats-table fr-stats-table--clickable fr-stats-table--breakdown">
        <colgroup>
          <col />
          <col class="fr-stats-col-metric-lg" />
          <col class="fr-stats-col-metric-sm" />
          <col class="fr-stats-col-metric-hint" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">{{ t('modelUsage.breakdown.column.service') }}</th>
            <th
              v-for="column in columns"
              :key="column"
              scope="col"
              :class="{'fr-stats-th-hint': column === 'requests'}"
              :aria-sort="ariaSort(column)"
            >
              <button
                type="button"
                class="fr-stats-sort"
                :class="{active: sortKey === column}"
                @click="toggleSort(column)"
              >
                <span>{{ t(`modelUsage.breakdown.column.${column}`) }}</span>
                <span v-if="sortKey === column" class="fr-stats-sort-arrow" aria-hidden="true">{{ sortDirection === 'asc' ? '↑' : '↓' }}</span>
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in visibleRows"
            :key="`${row.serviceId}:${row.model}`"
            :class="{active: isRowActive(row)}"
            :aria-selected="isRowActive(row)"
            tabindex="0"
            @click="$emit('select', row)"
            @keydown.enter.prevent="$emit('select', row)"
            @keydown.space.prevent="$emit('select', row)"
          >
            <th scope="row">
              <div class="fr-stats-entity">
                <ServiceIcon :service="row.serviceId" :label="serviceLabel(row.serviceId)" size="small" />
                <div class="fr-stats-entity-copy">
                  <div class="fr-stats-entity-title">
                    <strong>{{ serviceLabel(row.serviceId) }}</strong>
                    <small>{{ modelLabel(row.model) }}</small>
                  </div>
                  <span class="fr-stats-share-bar" aria-hidden="true">
                    <i :style="{width: `${Math.max(row.share * 100, row.requestCount > 0 ? 3 : 0)}%`}"></i>
                  </span>
                </div>
              </div>
            </th>

            <td :data-label="t('modelUsage.breakdown.column.total')">
              <span class="fr-stats-cell-primary" :title="row.reportedRequestCount ? tokenExactTitle(row.totalTokens) : t('modelUsage.card.tokensEmpty')">
                {{ row.reportedRequestCount ? formatToken(row.totalTokens) : '—' }}
              </span>
              <span v-if="row.reportedRequestCount" class="fr-stats-cell-sub">
                {{ t('modelUsage.breakdown.ioSummary', {input: formatToken(row.inputTokens), output: formatToken(row.outputTokens)}) }}
              </span>
            </td>

            <td :data-label="t('modelUsage.breakdown.column.cache')">
              <span class="fr-stats-cell-primary" :title="row.cacheReportedRequestCount ? tokenExactTitle(row.cachedInputTokens) : t('modelUsage.card.cacheUnreported')">
                {{ row.cacheReportedRequestCount ? formatToken(row.cachedInputTokens) : '—' }}
              </span>
              <span v-if="row.cacheReportedRequestCount" class="fr-stats-cell-sub">
                {{ formatRate(row.cacheTokenHitRate) }}
              </span>
            </td>

            <td :data-label="t('modelUsage.breakdown.column.requests')">
              <span class="usage-cell-inline fr-stats-cell-with-hint" @click.stop>
                <span class="fr-stats-cell-primary">{{ formatNumber(row.requestCount) }}</span>
                <span class="fr-stats-cell-hint-slot">
                  <StatsInfoHint
                    v-if="row.outputTokensPerSecond !== null || row.averageDurationMs !== null"
                    :content="speedTooltip(row)"
                    :label="speedTooltip(row)"
                    :size="13"
                  />
                </span>
              </span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <button
      v-if="items.length > PREVIEW_COUNT"
      type="button"
      class="fr-stats-link usage-show-all"
      :aria-expanded="showAll"
      @click="showAll = !showAll"
    >
      {{ showAll ? t('modelUsage.breakdown.collapse') : t('modelUsage.breakdown.showAll', {count: items.length}) }}
    </button>
  </section>
</template>

<script setup lang="ts">
import {computed, ref} from 'vue'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue'
import {StatsInfoHint} from '@/src/ui/components/stats'
import {useUiI18n} from '@/src/ui/i18n'
import type {ModelUsageBreakdownItem, ModelUsageFilter} from '@/src/core/stats/modelUsageTypes'
import {sortModelBreakdown, type ModelBreakdownSortDirection, type ModelBreakdownSortKey} from '../model/insights'

const PREVIEW_COUNT = 8
const columns: readonly ModelBreakdownSortKey[] = ['total', 'cache', 'requests']

const props = defineProps<{
  items: readonly ModelUsageBreakdownItem[]
  activeFilter: ModelUsageFilter
  serviceLabel: (serviceId: string) => string
  modelLabel: (model: string) => string
  formatToken: (value: number) => string
  tokenExactTitle: (value: number) => string
  formatRate: (value: number | null) => string
  formatNumber: (value: number) => string
  formatSpeed: (value: number | null) => string
  formatDuration: (value: number | null) => string
}>()

defineEmits<{
  select: [row: ModelUsageBreakdownItem]
}>()

const {t} = useUiI18n()
const sortKey = ref<ModelBreakdownSortKey>('total')
const sortDirection = ref<ModelBreakdownSortDirection>('desc')
const showAll = ref(false)

const visibleRows = computed(() => {
  const sorted = sortModelBreakdown(props.items, sortKey.value, sortDirection.value)
  return showAll.value ? sorted : sorted.slice(0, PREVIEW_COUNT)
})

function isRowActive(row: ModelUsageBreakdownItem): boolean {
  return props.activeFilter.serviceId === row.serviceId && props.activeFilter.model === row.model
}

function toggleSort(column: ModelBreakdownSortKey): void {
  if (sortKey.value === column) {
    sortDirection.value = sortDirection.value === 'desc' ? 'asc' : 'desc'
    return
  }
  sortKey.value = column
  sortDirection.value = 'desc'
}

function ariaSort(column: ModelBreakdownSortKey): 'ascending' | 'descending' | 'none' {
  if (sortKey.value !== column) return 'none'
  return sortDirection.value === 'asc' ? 'ascending' : 'descending'
}

function speedTooltip(row: ModelUsageBreakdownItem): string {
  return t('modelUsage.breakdown.speedTooltip', {
    speed: props.formatSpeed(row.outputTokensPerSecond),
    duration: props.formatDuration(row.averageDurationMs),
  })
}
</script>
