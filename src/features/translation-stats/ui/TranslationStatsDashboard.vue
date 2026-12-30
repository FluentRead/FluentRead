<!--
 @file src/features/translation-stats/ui/TranslationStatsDashboard.vue
 文件职责：在 Options 设置页以清爽直观的层次展示翻译概览统计，突出请求量、译文字数、平均耗时与缓存节省，并将口径与异常原因以悬停图标提示收纳。
 主要内容：复用统一 StatsToolbar、StatsKpiCard、StatsInfoHint、StatsTrendChart、StatsDisclosureCard 与 StatsResetDialog 原语；默认 7 天范围、按需展开并懒加载最近请求明细、将异常原因分布收纳至请求卡失败角标旁的图标浮层、对可见性自动刷新施加 4 秒冷却，并在面板失活或卸载时严格作废迟到响应与确认会话。
 模块边界：组件只通过后台 translationStats 消息协议读取精简 v2 快照与分页记录，不直接访问 IndexedDB、不修改翻译配置，所有界面文案均由模块化 i18n 键提供。
-->
<template>
  <section id="settings-translation-stats" class="fr-stats-dashboard translation-stats" :aria-label="t('translationStats.aria.dashboard')">
    <StatsToolbar
      ref="toolbar"
      :range="range"
      :range-options="rangeOptions"
      :range-label="t('translationStats.filter.range')"
      :filters-aria-label="t('translationStats.aria.filters')"
      :info-label="t('translationStats.info.label')"
      :refresh-label="t('translationStats.refresh')"
      :refreshing-label="t('translationStats.refreshing')"
      :reset-label="t('translationStats.reset.action')"
      :loading="loading"
      @update:range="handleRangeChange"
      @refresh="loadSnapshot"
      @reset="openResetDialog"
    >
      <template #filters>
        <label class="fr-stats-filter">
          <span class="fr-stats-filter-label">{{ t('translationStats.filter.service') }}</span>
          <div class="fr-stats-select-shell">
            <ServiceIcon v-if="selectedService" :service="selectedService" :label="serviceLabel(selectedService)" size="small" />
            <UiSelect
              v-model="selectedService"
              :wrap-label="false"
              :aria-label="t('translationStats.filter.service')"
              :placeholder="t('translationStats.filter.allServices')"
              @change="handleServiceChange"
            >
              <ElOption value="" :label="t('translationStats.filter.allServices')" />
              <ElOption v-for="service in serviceOptions" :key="service.id" :value="service.id" :label="service.label" />
            </UiSelect>
          </div>
        </label>

        <label v-if="modelOptions.length" class="fr-stats-filter">
          <span class="fr-stats-filter-label">{{ t('translationStats.filter.model') }}</span>
          <div class="fr-stats-select-shell">
            <UiSelect v-model="selectedModel" :wrap-label="false" :aria-label="t('translationStats.filter.model')">
              <ElOption :value="ALL_MODELS" :label="t('translationStats.filter.allModels')" />
              <ElOption v-for="model in modelOptions" :key="model" :value="model" :label="model" />
            </UiSelect>
          </div>
        </label>
      </template>

      <template #info>
        <strong>{{ t('translationStats.info.title') }}</strong>
        <p>{{ t('translationStats.info.localNote') }}</p>
        <p>{{ t('translationStats.info.latencyNote') }}</p>
        <p>{{ t('translationStats.info.cacheNote') }}</p>
        <div v-if="snapshot" class="fr-stats-popover-meta">
          <span>{{ t('common.updatedAt', {value: formatDateTime(snapshot.updatedAt)}) }}</span>
          <span v-if="snapshot.earliestTimestamp">{{ t('translationStats.recordingSince', {value: formatDateTime(snapshot.earliestTimestamp)}) }}</span>
        </div>
      </template>
    </StatsToolbar>

    <div v-if="hasScopeFilter && snapshot" class="fr-stats-active-bar">
      <span>{{ t('translationStats.filter.activeScope', {scope: activeScopeLabel}) }}</span>
      <button type="button" class="fr-stats-link" @click="clearFilters">{{ t('translationStats.filter.reset') }}</button>
    </div>

    <p v-if="resetMessage" class="fr-stats-banner fr-stats-banner--success" role="status">{{ resetMessage }}</p>
    <p v-if="errorMessage && snapshot" class="fr-stats-banner fr-stats-banner--danger" role="status">
      <span>{{ errorMessage }}</span>
      <button type="button" class="fr-stats-link" @click="loadSnapshot">{{ t('translationStats.retry') }}</button>
    </p>

    <div v-if="loading && !snapshot" class="fr-stats-state" aria-live="polite">
      <span class="fr-stats-loader" aria-hidden="true"></span>
      <strong>{{ t('translationStats.loading') }}</strong>
    </div>

    <div v-else-if="errorMessage && !snapshot" class="fr-stats-state fr-stats-state--error" role="alert">
      <span class="fr-stats-state-icon" aria-hidden="true"><UiIcon name="alert-triangle" :size="22" /></span>
      <strong>{{ t('translationStats.loadFailed') }}</strong>
      <p>{{ errorMessage }}</p>
      <button type="button" class="fr-stats-btn" @click="loadSnapshot">{{ t('translationStats.reload') }}</button>
    </div>

    <template v-else-if="snapshot">
      <div class="fr-stats-kpi-grid stats-summary" :aria-busy="loading">
        <StatsKpiCard
          :label="t('translationStats.card.requests')"
          :value="formatNumber(totals.requestCount)"
          :numeric-value="totals.requestCount"
          :format-value="formatNumber"
          icon="activity"
          tone="brand"
          :meter="totals.successRate"
        >
          <template #hint>
            <p>{{ t('translationStats.card.requestsHint') }}</p>
            <p>
              {{ t('translationStats.outcome.successCount', {count: formatNumber(totals.completed)}) }} ·
              {{ t('translationStats.outcome.failedCount', {count: formatNumber(totals.failed)}) }} ·
              {{ t('translationStats.outcome.cancelledCount', {count: formatNumber(totals.cancelled)}) }}
            </p>
          </template>
          <template #footer>
            <span>{{ t('translationStats.card.successRate', {value: formatPercent(totals.successRate)}) }}</span>
            <span v-if="totals.failed > 0" class="fr-stats-kpi-alert-wrap">
              <span class="fr-stats-kpi-alert">
                {{ t('translationStats.outcome.failedCount', {count: formatNumber(totals.failed)}) }}
              </span>
              <StatsInfoHint
                v-if="errorRows.length"
                tone="danger"
                icon="alert-triangle"
                :size="13"
                trigger-test-id="stats-failure-reasons-hint"
                :label="failureReasonsAriaLabel"
              >
                <strong>{{ t('translationStats.failures.title') }} · {{ t('translationStats.failures.subtitle', {count: formatNumber(totals.failed)}) }}</strong>
                <p v-for="row in errorRows" :key="row.kind" class="fr-stats-tooltip-row">
                  <span>{{ t(`translationStats.errorKind.${row.kind}`) }}</span>
                  <strong>{{ formatNumber(row.count) }} ({{ formatPercent(row.share) }})</strong>
                </p>
              </StatsInfoHint>
            </span>
          </template>
        </StatsKpiCard>

        <StatsKpiCard
          :label="t('translationStats.card.volume')"
          :value="formatCompact(totals.sourceChars)"
          :numeric-value="totals.sourceChars"
          :format-value="formatCompact"
          :unit="t('translationStats.unit.chars')"
          icon="file-text"
          tone="indigo"
          :value-title="t('translationStats.charsValue', {value: formatNumber(totals.sourceChars)})"
        >
          <template #hint>
            <p>{{ t('translationStats.card.volumeHint') }}</p>
            <p>{{ t('translationStats.charsValue', {value: formatNumber(totals.sourceChars)}) }}</p>
          </template>
          <template #footer>
            <span>{{ t('translationStats.card.averageSize', {value: formatAverage(totals.averageSourceChars)}) }}</span>
          </template>
        </StatsKpiCard>

        <StatsKpiCard
          :label="t('translationStats.card.latency')"
          :value="formatDuration(totals.averageDurationMs)"
          :numeric-value="totals.averageDurationMs"
          :format-value="formatDuration"
          icon="clock"
          tone="amber"
          :hint="t('translationStats.card.latencyHint')"
        >
          <template #footer>
            <span v-if="totals.latencyCount">{{ t('translationStats.card.latencyMax', {value: formatDuration(totals.maxDurationMs)}) }}</span>
            <span v-else>{{ t('translationStats.card.latencyEmpty') }}</span>
          </template>
        </StatsKpiCard>

        <StatsKpiCard
          :label="t('translationStats.card.reuse')"
          :value="formatPercent(totals.reuseRate)"
          :numeric-value="totals.reuseRate"
          :format-value="formatPercent"
          icon="zap"
          tone="teal"
        >
          <template #hint>
            <p>{{ t('translationStats.card.reuseHint') }}</p>
            <p>
              {{ t('translationStats.card.reuseCache', {count: formatNumber(totals.cacheHits)}) }} ·
              {{ t('translationStats.card.reuseShared', {count: formatNumber(totals.sharedHits)}) }}
            </p>
          </template>
          <template #footer>
            <span>{{ t('translationStats.card.reuseHits', {count: formatNumber(totals.cacheHits + totals.sharedHits)}) }}</span>
          </template>
        </StatsKpiCard>
      </div>

      <div v-if="!totals.requestCount" class="fr-stats-state">
        <span class="fr-stats-state-icon" aria-hidden="true"><UiIcon name="gauge" :size="22" /></span>
        <strong>{{ showFilteredEmpty ? t('translationStats.emptyFiltered.title') : t('translationStats.empty.title') }}</strong>
        <p>{{ showFilteredEmpty ? t('translationStats.emptyFiltered.description') : t('translationStats.empty.description') }}</p>
        <button v-if="showFilteredEmpty" type="button" class="fr-stats-btn" @click="clearFilters">
          {{ t('translationStats.emptyFiltered.action') }}
        </button>
      </div>

      <div v-else class="fr-stats-section-stack">
        <div class="stats-overview-grid">
          <StatsTrendChart
            :title="t('translationStats.trend.title')"
            :granularity-label="trendScaleLabel"
            :metrics="trendMetricOptions"
            :metric="trendMetric"
            :metric-toggle-aria-label="t('translationStats.aria.trendMetric')"
            :maximum-label="trendMaximumLabel"
            :empty-label="t('translationStats.trend.empty')"
            :bar-tone="trendBarTone"
            :bars="chartBars"
            :active-key="inspectedBar?.key || ''"
            :legend="chartLegend"
            @update:metric="trendMetric = $event as TranslationStatsTrendMetric"
            @select="selectedBarKey = $event"
          >
            <template v-if="inspectedBar" #readout>
              <strong>{{ inspectedBar.label }}</strong>
              <span>{{ t('translationStats.trend.requests', {count: formatNumber(inspectedBar.totals.requestCount)}) }}</span>
              <span v-if="inspectedBar.totals.failed > 0" class="fr-stats-kpi-alert">
                {{ t('translationStats.trend.failed', {count: formatNumber(inspectedBar.totals.failed)}) }}
              </span>
              <span>{{ t('translationStats.trend.latency', {value: formatDuration(inspectedBar.totals.averageDurationMs)}) }}</span>
              <span>{{ t('translationStats.charsValue', {value: formatNumber(inspectedBar.totals.sourceChars)}) }}</span>
            </template>
          </StatsTrendChart>

          <section class="fr-stats-card stats-share-card" :aria-label="t('uiCraft.stats.serviceShareAria')">
            <header class="fr-stats-section-header">
              <div class="fr-stats-section-heading">
                <UiIcon name="pie-chart" :size="16" />
                <strong>{{ t('uiCraft.stats.serviceShareTitle') }}</strong>
              </div>
            </header>
            <StatsDonutChart
              :slices="serviceShareSlices"
              :aria-label="t('uiCraft.stats.serviceShareAria')"
              :total-label="t('uiCraft.stats.donutTotal')"
              :active-key="selectedService"
              :format-value="formatNumber"
              :format-share="formatPercent"
              @select="selectServiceShareSlice"
            />
          </section>
        </div>

        <TranslationServiceTable
          :services="snapshot.services"
          :routes="snapshot.routes"
          :show-routes="appliedFilter.serviceId === 'freeTranslation'"
          :active-filter="appliedFilter"
          :service-label="serviceLabel"
          :route-label="routeLabel"
          @select="selectServiceRow"
        />

        <StatsDisclosureCard
          :open="logOpen"
          :title="t('translationStats.log.title')"
          heading-id="stats-log-title"
          panel-id="stats-log-panel"
          :badge="logBadge"
          :expand-label="t('translationStats.log.expand')"
          :collapse-label="t('translationStats.log.collapse')"
          :busy="logLoading"
          @update:open="handleLogToggle"
        >
          <TranslationRequestLog
            :items="logItems"
            :total="logTotal"
            :offset="logOffset"
            :page-size="logPageSize"
            :range="logRange"
            :source="logSource"
            :outcome="logOutcome"
            :sort="logSort"
            :loading="logLoading"
            :disabled="loading || logLoading"
            :error="logError"
            :service-label="serviceLabel"
            :route-summary="routeSummary"
            @update:source="logSource = $event"
            @update:outcome="logOutcome = $event"
            @update:sort="logSort = $event"
            @update:page-size="logPageSize = $event"
            @page="loadRequestPage"
            @retry="loadRequestPage(logOffset)"
          />
        </StatsDisclosureCard>
      </div>
    </template>

    <StatsResetDialog
      :open="resetDialogOpen"
      :active="props.active"
      :busy="resetting"
      :title="t('translationStats.reset.title')"
      :description="t('translationStats.reset.description')"
      :error="resetError"
      :cancel-label="t('translationStats.reset.cancel')"
      :confirm-label="t('translationStats.reset.confirm')"
      :busy-label="t('translationStats.reset.clearing')"
      title-id="stats-reset-title"
      description-id="stats-reset-description"
      :session-revision="resetRevision"
      @close="closeResetDialog"
      @confirm="resetStats"
    />
  </section>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue'
import browser from 'webextension-polyfill'
import {ElOption} from 'element-plus'
import '@/src/ui/components/stats/stats-primitives.css'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import UiSelect from '@/src/ui/components/UiSelect.vue'
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue'
import {
  createStatsBackgroundInertController,
  StatsDisclosureCard,
  StatsDonutChart,
  StatsInfoHint,
  StatsKpiCard,
  StatsResetDialog,
  StatsToolbar,
  StatsTrendChart,
  type StatsChartTone,
  type StatsDonutSlice,
  type StatsRangeOption,
  type StatsTrendBarItem,
  type StatsTrendLegendItem,
} from '@/src/ui/components/stats'
import {useUiI18n} from '@/src/ui/i18n'
import {useRenderDateFormatter} from '@/src/ui/dateFormat'
import {options} from '@/src/core/config/catalog'
import {getCustomOpenAIProviderLabel, type CustomOpenAIProvider} from '@/src/core/config/customOpenAI'
import {getCompositeTranslationProvider, type CompositeTranslationProvider} from '@/src/core/config/compositeTranslation'
import {FREE_TRANSLATION_PROVIDERS} from '@/src/core/config/freeTranslation'
import {config, subscribeConfig} from '@/src/services/config/store'
import {
  TRANSLATION_STATS_REQUEST_PAGE_SIZE,
  type StoredTranslationRequestEvent,
  type TranslationRequestOutcome,
  type TranslationRequestSource,
  type TranslationStatsFilter,
  type TranslationStatsRange,
  type TranslationStatsRequestPage,
  type TranslationStatsRequestSort,
  type TranslationStatsServiceItem,
  type TranslationStatsSnapshot,
  type TranslationStatsTotals,
} from '@/src/core/stats/translationStatsTypes'
import {
  buildErrorKindRows,
  buildTrendBars,
  formatStatsCompact,
  formatStatsDuration,
  formatStatsNumber,
  formatStatsPercent,
  requestPageRange,
  type TranslationStatsTrendBar,
  type TranslationStatsTrendMetric,
} from '../model/presentation'
import TranslationServiceTable from './TranslationServiceTable.vue'
import TranslationRequestLog from './TranslationRequestLog.vue'

type StatsResponse<T> = {success?: boolean; data?: T; error?: string}

const ALL_MODELS = '__all_models__'
const VISIBILITY_COOLDOWN_MS = 4_000
const rangeValues: readonly TranslationStatsRange[] = ['today', '7d', '30d']
const trendMetrics: readonly TranslationStatsTrendMetric[] = ['requests', 'chars', 'latency']

const props = withDefaults(defineProps<{active?: boolean}>(), {active: true})
const {t, translateLegacy, language} = useUiI18n()

const customOpenAIProviders = ref<CustomOpenAIProvider[]>(config.customOpenAIProviders)
const compositeProviders = ref<CompositeTranslationProvider[]>(config.compositeTranslationProviders ?? [])
const snapshot = ref<TranslationStatsSnapshot | null>(null)
const loading = ref(false)
const errorMessage = ref('')
const selectedService = ref('')
const selectedModel = ref(ALL_MODELS)
const range = ref<TranslationStatsRange>('7d')
const trendMetric = ref<TranslationStatsTrendMetric>('requests')
const selectedBarKey = ref('')
const logOpen = ref(false)
const logItems = ref<StoredTranslationRequestEvent[]>([])
const logTotal = ref(0)
const logOffset = ref(0)
const logPageSize = ref<number>(TRANSLATION_STATS_REQUEST_PAGE_SIZE)
const logSource = ref<'' | TranslationRequestSource>('')
const logOutcome = ref<'' | TranslationRequestOutcome>('')
const logSort = ref<TranslationStatsRequestSort>('recent')
const logLoading = ref(false)
const logError = ref('')
const resetDialogOpen = ref(false)
const resetting = ref(false)
const resetError = ref('')
const resetMessage = ref('')
const toolbar = ref<{focusResetButton: () => void} | null>(null)

let snapshotRevision = 0
let logRevision = 0
const resetRevision = ref(0)
let mounted = false
let lastLoadedAt = 0
const backgroundInert = createStatsBackgroundInertController()

const unsubscribeConfig = subscribeConfig((nextConfig) => {
  customOpenAIProviders.value = nextConfig.customOpenAIProviders.map((provider) => ({...provider, models: [...provider.models]}))
  compositeProviders.value = (nextConfig.compositeTranslationProviders ?? []).map((provider) => ({...provider, services: [...provider.services]}))
})

const rangeOptions = computed<StatsRangeOption[]>(() => rangeValues.map((value) => ({
  value,
  label: t(`translationStats.range.${value}`),
})))

const trendMetricOptions = computed(() => trendMetrics.map((value) => ({
  value,
  label: t(`translationStats.trend.metric.${value}`),
})))

const totals = computed<TranslationStatsTotals>(() => snapshot.value!.totals)
const appliedFilter = computed<TranslationStatsFilter>(() => snapshot.value?.filter ?? {range: range.value})

const serviceOptions = computed(() => (snapshot.value?.dimensions ?? []).map((dimension) => ({
  id: dimension.serviceId,
  label: serviceLabel(dimension.serviceId),
})).sort((left, right) => left.label.localeCompare(right.label, language.value)))

const modelOptions = computed(() => selectedService.value
  ? (snapshot.value?.dimensions.find((dimension) => dimension.serviceId === selectedService.value)?.models ?? []).filter(Boolean)
  : [])

const hasScopeFilter = computed(() => Boolean(appliedFilter.value.serviceId))
const hasActiveFilter = computed(() => hasScopeFilter.value || appliedFilter.value.range !== '7d')
const hasStoredRecords = computed(() => Boolean(snapshot.value?.earliestTimestamp || snapshot.value?.dimensions.length))
const showFilteredEmpty = computed(() => hasActiveFilter.value && hasStoredRecords.value)
const activeScopeLabel = computed(() => {
  const service = appliedFilter.value.serviceId ? serviceLabel(appliedFilter.value.serviceId) : t('translationStats.filter.allServices')
  return appliedFilter.value.model ? `${service} · ${appliedFilter.value.model}` : service
})

const trend = computed(() => buildTrendBars(snapshot.value?.timeline ?? [], trendMetric.value))
const inspectedBar = computed(() => trend.value.bars.find((bar) => bar.key === selectedBarKey.value)
  ?? [...trend.value.bars].reverse().find((bar) => bar.totals.requestCount > 0))
const trendScaleLabel = computed(() => appliedFilter.value.range === 'today' ? t('translationStats.trend.hourly') : t('translationStats.trend.daily'))
const trendBarTone = computed(() => trendMetric.value === 'latency' ? 'indigo' : trendMetric.value === 'chars' ? 'teal' : 'brand')
const trendMaximumLabel = computed(() => trendMetric.value === 'latency'
  ? formatDuration(trend.value.maximum)
  : trendMetric.value === 'chars'
    ? t('translationStats.charsValue', {value: formatCompact(trend.value.maximum)})
    : t('translationStats.trend.requests', {count: formatNumber(trend.value.maximum)}))

const chartBars = computed<StatsTrendBarItem[]>(() => trend.value.bars.map((bar) => ({
  key: bar.key,
  label: bar.label,
  height: bar.height,
  ariaLabel: trendBarLabel(bar),
  segments: bar.segments.map((segment) => ({
    key: segment.key,
    tone: segment.key === 'failed' ? 'amber' : segment.key === 'cancelled' ? 'neutral' : 'brand',
    share: segment.share,
  })),
})))

const chartLegend = computed<StatsTrendLegendItem[]>(() => {
  if (trendMetric.value !== 'requests') return []
  const items: StatsTrendLegendItem[] = [{key: 'success', label: t('translationStats.trend.segment.success'), tone: 'brand'}]
  if (totals.value.failed > 0) items.push({key: 'failed', label: t('translationStats.trend.segment.failed'), tone: 'amber'})
  if (totals.value.cancelled > 0) items.push({key: 'cancelled', label: t('translationStats.trend.segment.cancelled'), tone: 'neutral'})
  return items.length > 1 ? items : []
})

const shareTones: readonly StatsChartTone[] = ['brand', 'indigo', 'teal', 'amber', 'neutral']
const serviceShareSlices = computed<StatsDonutSlice[]>(() => {
  const counts = new Map<string, number>()
  for (const row of snapshot.value?.services ?? []) {
    if (row.requestCount <= 0) continue
    counts.set(row.serviceId, (counts.get(row.serviceId) ?? 0) + row.requestCount)
  }
  const sorted = [...counts.entries()].sort((left, right) => right[1] - left[1])
  return sorted.slice(0, 5).map(([serviceId, count], index) => ({
    key: serviceId,
    label: serviceLabel(serviceId),
    value: count,
    formattedValue: formatNumber(count),
    tone: shareTones[index % shareTones.length],
  }))
})

function selectServiceShareSlice(serviceId: string): void {
  if (!serviceId) return
  if (selectedService.value === serviceId) {
    selectedService.value = ''
    selectedModel.value = ALL_MODELS
  } else {
    selectedService.value = serviceId
    selectedModel.value = ALL_MODELS
  }
}

const errorRows = computed(() => buildErrorKindRows(totals.value.errorKinds))
const failureReasonsAriaLabel = computed(() => {
  const details = errorRows.value
    .map((row) => `${t(`translationStats.errorKind.${row.kind}`)} ${formatNumber(row.count)} (${formatPercent(row.share)})`)
    .join(' · ')
  return details ? `${t('translationStats.failures.title')} · ${details}` : t('translationStats.failures.title')
})
const logRange = computed(() => requestPageRange(logOffset.value, logPageSize.value, logTotal.value))
const logBadge = computed(() => {
  const count = logOpen.value ? logTotal.value : (snapshot.value?.logTotalCount ?? 0)
  return count > 0 ? t('translationStats.log.countBadge', {count: formatNumber(count)}) : ''
})

function serviceLabel(serviceId: string): string {
  const composite = getCompositeTranslationProvider(compositeProviders.value, serviceId)
  if (composite) return composite.name
  const label = options.services.find((option) => option.value === serviceId)?.label
    || getCustomOpenAIProviderLabel(customOpenAIProviders.value, serviceId)
  return label ? translateLegacy(label) : serviceId
}

function routeLabel(route: string): string {
  const provider = FREE_TRANSLATION_PROVIDERS.find((item) => item.id === route)
  return provider ? translateLegacy(provider.label) : serviceLabel(route)
}

function routeSummary(routes: readonly string[]): string {
  const [first, ...rest] = routes
  return rest.length ? `${routeLabel(first)} +${formatNumber(rest.length)}` : routeLabel(first)
}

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

function formatAverage(value: number | null): string {
  return value === null ? '—' : t('translationStats.charsValue', {value: formatNumber(Math.round(value))})
}

const formatDateTime = useRenderDateFormatter({
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
}, () => language.value)

function trendBarLabel(bar: TranslationStatsTrendBar): string {
  return [
    bar.label,
    t('translationStats.trend.requests', {count: formatNumber(bar.totals.requestCount)}),
    t('translationStats.trend.latency', {value: formatDuration(bar.totals.averageDurationMs)}),
    t('translationStats.charsValue', {value: formatNumber(bar.totals.sourceChars)}),
  ].join(' · ')
}

function handleRangeChange(value: string): void {
  range.value = value as TranslationStatsRange
}

function handleServiceChange(): void {
  selectedModel.value = ALL_MODELS
}

function selectServiceRow(row: TranslationStatsServiceItem): void {
  const cancel = selectedService.value === row.serviceId
    && selectedModel.value === (row.model || ALL_MODELS)
  selectedService.value = cancel ? '' : row.serviceId
  selectedModel.value = cancel || !row.model ? ALL_MODELS : row.model
}

function clearFilters(): void {
  selectedService.value = ''
  selectedModel.value = ALL_MODELS
  range.value = '7d'
  logSource.value = ''
  logOutcome.value = ''
}

function currentFilter(): TranslationStatsFilter {
  return {
    range: range.value,
    ...(selectedService.value ? {serviceId: selectedService.value} : {}),
    ...(selectedService.value && selectedModel.value !== ALL_MODELS ? {model: selectedModel.value} : {}),
  }
}

async function sendStatsMessage<T>(message: Record<string, unknown>, missingMessage: string): Promise<T> {
  const response = await browser.runtime.sendMessage({type: 'translationStats', ...message}) as StatsResponse<T> | undefined
  if (response?.success !== true || response.data === undefined) throw new Error(response?.error || missingMessage)
  return response.data
}

function resetLog(): void {
  logRevision += 1
  logItems.value = []
  logTotal.value = 0
  logOffset.value = 0
  logLoading.value = false
  logError.value = ''
}

async function loadSnapshot(): Promise<void> {
  if (!mounted || !props.active) return
  const revision = ++snapshotRevision
  logRevision += 1
  logLoading.value = false
  loading.value = true
  errorMessage.value = ''
  try {
    const data = await sendStatsMessage<TranslationStatsSnapshot>({action: 'query', filter: currentFilter()}, t('translationStats.error.noSnapshot'))
    if (revision !== snapshotRevision) return
    snapshot.value = data
    lastLoadedAt = Date.now()
    selectedBarKey.value = ''
    if (logOpen.value && data.totals.requestCount > 0) void loadRequestPage(0)
    else resetLog()
  } catch (error) {
    if (revision !== snapshotRevision) return
    errorMessage.value = error instanceof Error ? error.message : t('translationStats.error.unknown')
  } finally {
    if (revision === snapshotRevision) loading.value = false
  }
}

async function loadRequestPage(offset: number): Promise<void> {
  if (!mounted || !props.active || !snapshot.value) return
  const revision = ++logRevision
  const target = Math.max(0, offset)
  logLoading.value = true
  logError.value = ''
  try {
    const page = await sendStatsMessage<TranslationStatsRequestPage>({
      action: 'list',
      query: {
        filter: {
          ...appliedFilter.value,
          ...(logSource.value ? {source: logSource.value} : {}),
          ...(logOutcome.value ? {outcome: logOutcome.value} : {}),
        },
        sort: logSort.value,
        offset: target,
        limit: logPageSize.value,
      },
    }, t('translationStats.error.noPage'))
    if (revision !== logRevision) return
    logItems.value = page.items
    logTotal.value = page.totalCount
    logOffset.value = page.offset
  } catch (error) {
    if (revision !== logRevision) return
    logError.value = error instanceof Error ? error.message : t('translationStats.error.unknown')
  } finally {
    if (revision === logRevision) logLoading.value = false
  }
}

function handleLogToggle(nextOpen: boolean): void {
  logOpen.value = nextOpen
  if (nextOpen && snapshot.value && totals.value.requestCount > 0) {
    void loadRequestPage(0)
  } else if (!nextOpen) {
    logRevision += 1
    logLoading.value = false
  }
}

function openResetDialog(): void {
  if (!mounted || !props.active || resetting.value || resetDialogOpen.value) return
  resetRevision.value += 1
  resetError.value = ''
  resetMessage.value = ''
  backgroundInert.lock()
  resetDialogOpen.value = true
}

function closeResetDialog(): void {
  if (resetting.value) return
  const revision = ++resetRevision.value
  resetDialogOpen.value = false
  backgroundInert.release()
  void nextTick(() => {
    if (mounted && props.active && revision === resetRevision.value && !resetDialogOpen.value) {
      toolbar.value?.focusResetButton()
    }
  })
}

async function resetStats(): Promise<void> {
  if (!mounted || !props.active || !resetDialogOpen.value || resetting.value) return
  const revision = ++resetRevision.value
  resetting.value = true
  resetError.value = ''
  try {
    await sendStatsMessage<{cleared: true}>({action: 'reset'}, t('translationStats.reset.failed'))
    if (!mounted || revision !== resetRevision.value) return
    resetDialogOpen.value = false
    backgroundInert.release()
    resetMessage.value = t('translationStats.reset.done')
    resetting.value = false
    const refresh = loadSnapshot()
    await nextTick()
    if (mounted && props.active && revision === resetRevision.value && !resetDialogOpen.value) {
      toolbar.value?.focusResetButton()
    }
    await refresh
  } catch (error) {
    if (mounted && revision === resetRevision.value) {
      resetError.value = error instanceof Error ? error.message : t('translationStats.reset.failed')
    }
  } finally {
    if (mounted && revision === resetRevision.value) resetting.value = false
  }
}

watch([selectedService, selectedModel, range], () => {
  if (mounted && props.active) void loadSnapshot()
}, {flush: 'post'})

watch([logSource, logOutcome, logSort, logPageSize], () => {
  if (mounted && props.active && logOpen.value && snapshot.value && !loading.value) {
    void loadRequestPage(0)
  }
}, {flush: 'post'})

watch(() => props.active, (active, previous) => {
  if (!mounted || active === previous) return
  if (active) {
    void loadSnapshot()
    return
  }
  snapshotRevision += 1
  logRevision += 1
  resetRevision.value += 1
  loading.value = false
  logLoading.value = false
  resetting.value = false
  resetDialogOpen.value = false
  resetError.value = ''
  resetMessage.value = ''
  backgroundInert.release()
}, {flush: 'sync'})

function handleVisibilityChange(): void {
  if (document.visibilityState === 'visible' && props.active && Date.now() - lastLoadedAt >= VISIBILITY_COOLDOWN_MS) {
    void loadSnapshot()
  }
}

onMounted(() => {
  mounted = true
  document.addEventListener('visibilitychange', handleVisibilityChange)
  if (props.active) void loadSnapshot()
})

onBeforeUnmount(() => {
  mounted = false
  resetRevision.value += 1
  snapshotRevision += 1
  logRevision += 1
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  unsubscribeConfig()
  backgroundInert.release()
})
</script>

<style src="./translation-stats-dashboard.css"></style>
