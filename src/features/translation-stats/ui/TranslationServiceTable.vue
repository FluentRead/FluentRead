<!--
 @file src/features/translation-stats/ui/TranslationServiceTable.vue
 文件职责：在翻译概览中以精简四列展示各翻译服务的翻译量、成功率与平均耗时，并支持行点击筛选与免费线路明细展示。
 主要内容：渲染带品牌图标与占比进度条的服务表现排行，把平均请求规模和最长耗时收纳至悬停提示中，并在筛选免费翻译组合时按同样四列节奏呈现内部免费线路表现。
 模块边界：本组件仅接收已聚合的服务与线路数组并派发筛选/排序事件，不请求后台消息也不修改全局翻译配置。
-->
<template>
  <section class="fr-stats-card" aria-labelledby="stats-services-title">
    <header class="fr-stats-section-header">
      <div class="fr-stats-section-heading">
        <UiIcon name="layers" :size="16" />
        <strong id="stats-services-title">{{ t('translationStats.services.title') }}</strong>
        <StatsInfoHint
          :content="t('translationStats.services.hint')"
          :label="t('translationStats.services.title')"
          trigger-test-id="stats-services-hint"
        />
      </div>
    </header>

    <div class="fr-stats-table-wrap">
      <table class="fr-stats-table fr-stats-table--clickable fr-stats-table--breakdown">
        <colgroup>
          <col />
          <col class="fr-stats-col-metric-md" />
          <col class="fr-stats-col-metric-sm" />
          <col class="fr-stats-col-metric-hint" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">{{ t('translationStats.services.column.service') }}</th>
            <th
              v-for="column in serviceColumns"
              :key="column"
              scope="col"
              :class="{'fr-stats-th-hint': column === 'average'}"
              :aria-sort="ariaSort(serviceSort, serviceDirection, column)"
            >
              <button
                type="button"
                class="fr-stats-sort"
                :class="{active: serviceSort === column}"
                @click="toggleServiceSort(column)"
              >
                <span>{{ t(`translationStats.services.column.${column}`) }}</span>
                <span v-if="serviceSort === column" class="fr-stats-sort-arrow" aria-hidden="true">{{ serviceDirection === 'asc' ? '↑' : '↓' }}</span>
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in visibleServices"
            :key="`${row.serviceId}:${row.model}`"
            :class="{active: isServiceActive(row)}"
            :aria-selected="isServiceActive(row)"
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
                    <small v-if="row.model">{{ row.model }}</small>
                  </div>
                  <span class="fr-stats-share-bar" aria-hidden="true">
                    <i :style="{width: `${Math.max(row.share * 100, row.requestCount > 0 ? 3 : 0)}%`}"></i>
                  </span>
                </div>
              </div>
            </th>
            <td :data-label="t('translationStats.services.column.requests')">
              <span class="fr-stats-cell-primary">{{ formatNumber(row.requestCount) }}</span>
              <span class="fr-stats-cell-sub">{{ t('translationStats.charsValue', {value: formatCompact(row.sourceChars)}) }}</span>
            </td>
            <td :data-label="t('translationStats.services.column.successRate')">
              <span class="fr-stats-cell-primary" :class="rateClass(row.successRate)">{{ formatPercent(row.successRate) }}</span>
            </td>
            <td :data-label="t('translationStats.services.column.average')">
              <span class="stats-cell-inline fr-stats-cell-with-hint" @click.stop>
                <span class="fr-stats-cell-primary">{{ formatDuration(row.averageDurationMs) }}</span>
                <span class="fr-stats-cell-hint-slot">
                  <StatsInfoHint
                    v-if="row.averageSourceChars !== null || row.maxDurationMs !== null"
                    :content="rowDetailText(row)"
                    :label="rowDetailText(row)"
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
      v-if="services.length > PREVIEW_COUNT"
      type="button"
      class="fr-stats-link stats-show-all"
      :aria-expanded="showAll"
      @click="showAll = !showAll"
    >
      {{ showAll ? t('translationStats.services.collapse') : t('translationStats.services.showAll', {count: services.length}) }}
    </button>
  </section>

  <section v-if="showRoutes && routes.length" class="fr-stats-card" aria-labelledby="stats-routes-title">
    <header class="fr-stats-section-header">
      <div class="fr-stats-section-heading">
        <UiIcon name="swap" :size="16" />
        <strong id="stats-routes-title">{{ t('translationStats.routes.title') }}</strong>
        <StatsInfoHint :content="t('translationStats.routes.hint')" :label="t('translationStats.routes.title')" />
      </div>
    </header>

    <div class="fr-stats-table-wrap">
      <table class="fr-stats-table fr-stats-table--breakdown">
        <colgroup>
          <col />
          <col class="fr-stats-col-metric-sm" />
          <col class="fr-stats-col-metric-sm" />
          <col class="fr-stats-col-metric-md" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">{{ t('translationStats.routes.column.route') }}</th>
            <th v-for="column in routeColumns" :key="column" scope="col" :aria-sort="ariaSort(routeSort, routeDirection, column)">
              <button
                type="button"
                class="fr-stats-sort"
                :class="{active: routeSort === column}"
                @click="toggleRouteSort(column)"
              >
                <span>{{ t(`translationStats.routes.column.${column}`) }}</span>
                <span v-if="routeSort === column" class="fr-stats-sort-arrow" aria-hidden="true">{{ routeDirection === 'asc' ? '↑' : '↓' }}</span>
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in visibleRoutes" :key="`${row.serviceId}:${row.route}`">
            <th scope="row">
              <div class="fr-stats-entity">
                <ServiceIcon :service="row.route" :label="routeLabel(row.route)" size="small" />
                <div class="fr-stats-entity-copy">
                  <div class="fr-stats-entity-title">
                    <strong>{{ routeLabel(row.route) }}</strong>
                  </div>
                  <span class="fr-stats-share-bar" aria-hidden="true">
                    <i :style="{width: `${Math.max(row.share * 100, row.attemptCount > 0 ? 3 : 0)}%`}"></i>
                  </span>
                </div>
              </div>
            </th>
            <td :data-label="t('translationStats.routes.column.attempts')">
              <span class="fr-stats-cell-primary">{{ formatNumber(row.attemptCount) }}</span>
            </td>
            <td :data-label="t('translationStats.routes.column.successRate')">
              <span class="fr-stats-cell-primary" :class="rateClass(row.successRate)">{{ formatPercent(row.successRate) }}</span>
            </td>
            <td :data-label="t('translationStats.routes.column.average')">
              <span class="fr-stats-cell-primary">{{ formatDuration(row.averageDurationMs) }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<script setup lang="ts">
import {computed, ref} from 'vue'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue'
import {StatsInfoHint} from '@/src/ui/components/stats'
import {useUiI18n} from '@/src/ui/i18n'
import type {TranslationRouteItem, TranslationStatsFilter, TranslationStatsServiceItem} from '@/src/core/stats/translationStatsTypes'
import {
  formatStatsCompact,
  formatStatsDuration,
  formatStatsNumber,
  formatStatsPercent,
  sortRoutes,
  sortServices,
  type TranslationRouteSortKey,
  type TranslationStatsServiceSortKey,
  type TranslationStatsSortDirection,
} from '../model/presentation'

const PREVIEW_COUNT = 8
const serviceColumns: readonly TranslationStatsServiceSortKey[] = ['requests', 'successRate', 'average']
const routeColumns: readonly TranslationRouteSortKey[] = ['attempts', 'successRate', 'average']

const props = defineProps<{
  services: readonly TranslationStatsServiceItem[]
  routes: readonly TranslationRouteItem[]
  showRoutes: boolean
  activeFilter: TranslationStatsFilter
  serviceLabel: (serviceId: string) => string
  routeLabel: (route: string) => string
}>()

defineEmits<{
  select: [row: TranslationStatsServiceItem]
}>()

const {t, language} = useUiI18n()
const serviceSort = ref<TranslationStatsServiceSortKey>('requests')
const serviceDirection = ref<TranslationStatsSortDirection>('desc')
const routeSort = ref<TranslationRouteSortKey>('attempts')
const routeDirection = ref<TranslationStatsSortDirection>('desc')
const showAll = ref(false)

const visibleServices = computed(() => {
  const sorted = sortServices(props.services, serviceSort.value, serviceDirection.value)
  return showAll.value ? sorted : sorted.slice(0, PREVIEW_COUNT)
})

const visibleRoutes = computed(() => sortRoutes(props.routes, routeSort.value, routeDirection.value))

function formatNumber(value: number): string {
  return formatStatsNumber(value, language.value)
}

function formatCompact(value: number): string {
  return formatStatsCompact(value, language.value)
}

function formatPercent(value: number | null): string {
  return formatStatsPercent(value, language.value)
}

function formatDuration(value: number | null): string {
  return formatStatsDuration(value, language.value)
}

function rateClass(rate: number | null): string {
  if (rate === null) return ''
  if (rate >= 0.98) return 'fr-stats-rate--ok'
  if (rate >= 0.9) return 'fr-stats-rate--warn'
  return 'fr-stats-rate--bad'
}

function rowDetailText(row: TranslationStatsServiceItem): string {
  const avgSize = row.averageSourceChars === null
    ? '—'
    : t('translationStats.charsValue', {value: formatNumber(Math.round(row.averageSourceChars))})
  return t('translationStats.services.rowDetail', {
    avgSize,
    maxDuration: formatDuration(row.maxDurationMs),
  })
}

function isServiceActive(row: TranslationStatsServiceItem): boolean {
  return props.activeFilter.serviceId === row.serviceId
    && (row.model ? props.activeFilter.model === row.model : props.activeFilter.model === undefined)
}

function toggleServiceSort(column: TranslationStatsServiceSortKey): void {
  if (serviceSort.value === column) {
    serviceDirection.value = serviceDirection.value === 'desc' ? 'asc' : 'desc'
    return
  }
  serviceSort.value = column
  serviceDirection.value = column === 'average' ? 'asc' : 'desc'
}

function toggleRouteSort(column: TranslationRouteSortKey): void {
  if (routeSort.value === column) {
    routeDirection.value = routeDirection.value === 'desc' ? 'asc' : 'desc'
    return
  }
  routeSort.value = column
  routeDirection.value = column === 'average' ? 'asc' : 'desc'
}

function ariaSort(current: string, direction: TranslationStatsSortDirection, column: string): 'ascending' | 'descending' | 'none' {
  if (current !== column) return 'none'
  return direction === 'asc' ? 'ascending' : 'descending'
}
</script>
