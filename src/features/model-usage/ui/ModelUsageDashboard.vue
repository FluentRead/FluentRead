<!--
 @file src/features/model-usage/ui/ModelUsageDashboard.vue
 文件职责：在 Options 设置页以与翻译概览完全一致的视觉体系展示本机 AI 模型用量，提供清晰的 Token 概览、构成分布、趋势与按需展开的调用明细。
 主要内容：复用 StatsToolbar、StatsKpiCard、StatsTrendChart、StatsDisclosureCard 与 StatsResetDialog；采用等权四列摘要卡、精简三主类 Token 构成卡、四列服务与模型分布及默认折叠懒加载的调用记录；全部文案走模块化 i18n 键（零硬编码中文），复用有界数字格式器并带 4 秒可见性刷新冷却与严格会话作废保护。
 模块边界：组件仅通过后台 modelUsage 消息协议读取精简 v2 快照、分页日志和重置操作，不执行导入导出、不访问 IndexedDB，也不接触 API Key 或用户正文。
-->
<template>
  <section id="settings-model-usage" class="fr-stats-dashboard model-usage-dashboard" :aria-label="t('modelUsage.aria.dashboard')">
    <StatsToolbar
      ref="toolbar"
      :range="range"
      :range-options="rangeOptions"
      :range-label="t('modelUsage.filter.range')"
      :filters-aria-label="t('modelUsage.aria.filters')"
      :info-label="t('modelUsage.info.label')"
      :refresh-label="t('modelUsage.refresh')"
      :refreshing-label="t('modelUsage.refreshing')"
      :reset-label="t('modelUsage.reset.action')"
      :loading="loading"
      @update:range="handleRangeChange"
      @refresh="loadSnapshot"
      @reset="openResetDialog"
    >
      <template #filters>
        <label class="fr-stats-filter">
          <span class="fr-stats-filter-label">{{ t('modelUsage.filter.service') }}</span>
          <div class="fr-stats-select-shell">
            <ServiceIcon v-if="selectedService" :service="selectedService" :label="serviceLabel(selectedService)" size="small" />
            <UiSelect
              v-model="selectedService"
              :wrap-label="false"
              :aria-label="t('modelUsage.filter.service')"
              :placeholder="t('modelUsage.filter.allServices')"
              @change="handleServiceChange"
            >
              <ElOption value="" :label="t('modelUsage.filter.allServices')" />
              <ElOption v-for="service in serviceOptions" :key="service.id" :value="service.id" :label="service.label" />
            </UiSelect>
          </div>
        </label>

        <label v-if="modelOptions.length" class="fr-stats-filter">
          <span class="fr-stats-filter-label">{{ t('modelUsage.filter.model') }}</span>
          <div class="fr-stats-select-shell">
            <UiSelect
              v-model="selectedModel"
              :wrap-label="false"
              :aria-label="t('modelUsage.filter.model')"
              :placeholder="t('modelUsage.filter.allModels')"
            >
              <ElOption value="" :label="t('modelUsage.filter.allModels')" />
              <ElOption v-for="model in modelOptions" :key="model" :value="model" :label="modelLabel(model)" />
            </UiSelect>
          </div>
        </label>
      </template>

      <template #info>
        <strong>{{ t('modelUsage.info.title') }}</strong>
        <p>{{ t('modelUsage.info.localNote', {limit: formatNumber(MODEL_USAGE_MAX_STORED_EVENTS)}) }}</p>
        <p>{{ t('modelUsage.info.tokenNote') }}</p>
        <p>{{ t('modelUsage.info.speedNote') }}</p>
        <div v-if="snapshot" class="fr-stats-popover-meta">
          <span>{{ t('common.updatedAt', {value: formatDate(snapshot.updatedAt)}) }}</span>
          <span>{{ recordingStartLabel }}</span>
        </div>
      </template>
    </StatsToolbar>

    <div v-if="hasScopeFilter && snapshot" class="fr-stats-active-bar">
      <span>{{ t('modelUsage.filter.activeScope', {scope: appliedScopeLabel}) }}</span>
      <button type="button" class="fr-stats-link" @click="clearFilters">{{ t('modelUsage.filter.reset') }}</button>
    </div>

    <p v-if="resetMessage" class="fr-stats-banner fr-stats-banner--success" role="status">{{ resetMessage }}</p>
    <p v-if="errorMessage && snapshot" class="fr-stats-banner fr-stats-banner--danger" role="status">
      <span>{{ errorMessage }}</span>
      <button type="button" class="fr-stats-link" @click="loadSnapshot">{{ t('modelUsage.retry') }}</button>
    </p>

    <div v-if="loading && !snapshot" class="fr-stats-state" aria-live="polite">
      <span class="fr-stats-loader" aria-hidden="true"></span>
      <strong>{{ t('modelUsage.loading') }}</strong>
      <p>{{ t('modelUsage.loadingHint') }}</p>
    </div>

    <div v-else-if="errorMessage && !snapshot" class="fr-stats-state fr-stats-state--error" role="alert">
      <span class="fr-stats-state-icon" aria-hidden="true"><UiIcon name="alert-triangle" :size="22" /></span>
      <strong>{{ t('modelUsage.loadFailed') }}</strong>
      <p>{{ errorMessage }}</p>
      <button type="button" class="fr-stats-btn" @click="loadSnapshot">{{ t('modelUsage.reload') }}</button>
    </div>

    <template v-else-if="snapshot">
      <div class="fr-stats-kpi-grid" :aria-busy="loading">
        <StatsKpiCard
          :label="t('modelUsage.card.tokens')"
          :value="tokenValue(summary, 'totalTokens')"
          :numeric-value="summary.requestCount > 0 && summary.reportedRequestCount === 0 ? null : summary.totalTokens"
          :format-value="formatToken"
          icon="sparkles"
          tone="brand"
          :hint-icon="health.unreportedRequests > 0 ? 'alert-triangle' : 'help-circle'"
          :hint-tone="health.unreportedRequests > 0 ? 'warning' : 'default'"
          :hint-test-id="health.unreportedRequests > 0 ? 'usage-coverage-hint' : 'usage-tokens-hint'"
          :hint-label="tokenHintLabel"
          :value-title="summary.reportedRequestCount ? tokenExactTitle(summary.totalTokens) : t('modelUsage.card.tokensEmpty')"
          :value-aria-label="summary.reportedRequestCount ? tokenAriaLabel(summary.totalTokens) : t('modelUsage.card.tokensEmpty')"
        >
          <template #hint>
            <template v-if="health.unreportedRequests > 0">
              <strong>{{ t('modelUsage.coverage.title', {rate: formatUsageRate(health.tokenCoverageRate)}) }}</strong>
              <p>{{ t('modelUsage.coverage.description', {count: formatNumber(health.unreportedRequests)}) }}</p>
            </template>
            <p>{{ t('modelUsage.card.tokensHint') }}</p>
            <p v-if="summary.reportedRequestCount">{{ tokenExactTitle(summary.totalTokens) }}</p>
          </template>
          <template #footer>
            <span>{{ t('modelUsage.card.inputShort', {value: tokenValue(summary, 'inputTokens')}) }}</span>
            <span>{{ t('modelUsage.card.outputShort', {value: tokenValue(summary, 'outputTokens')}) }}</span>
          </template>
        </StatsKpiCard>

        <StatsKpiCard
          :label="t('modelUsage.card.requests')"
          :value="formatNumber(summary.requestCount)"
          :numeric-value="summary.requestCount"
          :format-value="formatNumber"
          icon="activity"
          tone="indigo"
          :meter="health.successRate"
        >
          <template #hint>
            <p>{{ t('modelUsage.card.requestsHint') }}</p>
            <p>
              {{ t('modelUsage.outcome.successCount', {count: formatNumber(summary.completed)}) }} ·
              {{ t('modelUsage.outcome.errorCount', {count: formatNumber(summary.errorCount)}) }} ·
              {{ t('modelUsage.outcome.timeoutCount', {count: formatNumber(summary.timeoutCount)}) }} ·
              {{ t('modelUsage.outcome.cancelledCount', {count: formatNumber(summary.cancelledCount)}) }}
            </p>
          </template>
          <template #footer>
            <span>{{ t('modelUsage.card.successRate', {value: formatUsageRate(health.successRate)}) }}</span>
            <span v-if="summary.failed > 0" class="fr-stats-kpi-alert">
              {{ t('modelUsage.outcome.errorCount', {count: formatNumber(summary.failed)}) }}
            </span>
          </template>
        </StatsKpiCard>

        <StatsKpiCard
          :label="t('modelUsage.card.cache')"
          :value="formatUsageRate(summary.cacheTokenHitRate)"
          :numeric-value="summary.cacheTokenHitRate"
          :format-value="formatUsageRate"
          icon="zap"
          tone="teal"
          :hint="t('modelUsage.card.cacheHint')"
        >
          <template #footer>
            <span v-if="summary.cacheReportedRequestCount">{{ t('modelUsage.card.cacheHits', {value: formatToken(summary.cachedInputTokens)}) }}</span>
            <span v-else>{{ t('modelUsage.card.cacheUnreported') }}</span>
          </template>
        </StatsKpiCard>

        <StatsKpiCard
          :label="t('modelUsage.card.speed')"
          :value="formatSpeed(summary.outputTokensPerSecond)"
          :numeric-value="summary.outputTokensPerSecond"
          :format-value="formatSpeed"
          :unit="summary.outputTokensPerSecond !== null ? t('modelUsage.card.speedUnit') : ''"
          icon="clock"
          tone="amber"
        >
          <template #hint>
            <p>{{ t('modelUsage.card.speedHint') }}</p>
            <p v-if="summary.speedSampleCount">{{ t('modelUsage.card.speedSamples', {count: formatNumber(summary.speedSampleCount)}) }}</p>
          </template>
          <template #footer>
            <span>{{ t('modelUsage.card.avgDuration', {value: formatDuration(summary.averageDurationMs)}) }}</span>
          </template>
        </StatsKpiCard>
      </div>

      <div v-if="!summary.requestCount" class="fr-stats-state">
        <span class="fr-stats-state-icon" aria-hidden="true"><UiIcon name="chart" :size="22" /></span>
        <strong>{{ showFilteredEmpty ? t('modelUsage.emptyFiltered.title') : t('modelUsage.empty.title') }}</strong>
        <p>{{ showFilteredEmpty ? t('modelUsage.emptyFiltered.description') : t('modelUsage.empty.description') }}</p>
        <button v-if="showFilteredEmpty" type="button" class="fr-stats-btn" @click="clearFilters">
          {{ t('modelUsage.emptyFiltered.action') }}
        </button>
      </div>

      <div v-else class="fr-stats-section-stack">
        <div class="usage-detail-grid">
          <StatsTrendChart
            :title="t('modelUsage.trend.title')"
            :plot-aria-label="t('modelUsage.aria.trendPlot')"
            :granularity-label="trendScaleLabel"
            :metrics="trendMetricOptions"
            :metric="trendMetric"
            :metric-toggle-aria-label="t('modelUsage.aria.trendMetric')"
            :maximum-label="trendMaximumLabel"
            :empty-label="t('modelUsage.trend.empty')"
            :bars="chartBars"
            :active-key="inspectedPoint?.key || ''"
            :legend="chartLegend"
            @update:metric="trendMetric = $event as UsageTimelineMetric"
            @select="selectedPointKey = $event"
          >
            <template v-if="inspectedPoint" #readout>
              <strong>{{ inspectedPoint.label }}</strong>
              <span>{{ t('modelUsage.trend.tokensUnit', {value: exactTokenValue(inspectedPoint.summary, 'totalTokens')}) }}</span>
              <span>{{ t('modelUsage.trend.requestsUnit', {count: formatNumber(inspectedPoint.summary.requestCount)}) }}</span>
              <StatsInfoHint
                v-if="inspectedPoint.unreportedRequests > 0"
                tone="warning"
                icon="alert-triangle"
                :size="13"
                trigger-test-id="usage-trend-unreported-hint"
                :content="t('modelUsage.trend.unreportedCount', {count: formatNumber(inspectedPoint.unreportedRequests)})"
                :label="t('modelUsage.trend.unreportedCount', {count: formatNumber(inspectedPoint.unreportedRequests)})"
              />
            </template>
          </StatsTrendChart>

          <ModelTokenComposition
            :summary="summary"
            :composition="composition"
            :format-token="formatToken"
            :token-exact-title="tokenExactTitle"
            :format-rate="formatUsageRate"
            :format-number="formatNumber"
          />
        </div>

        <ModelBreakdownList
          :items="snapshot.breakdown"
          :active-filter="appliedFilter"
          :service-label="serviceLabel"
          :model-label="modelLabel"
          :format-token="formatToken"
          :token-exact-title="tokenExactTitle"
          :format-rate="formatUsageRate"
          :format-number="formatNumber"
          :format-speed="formatSpeed"
          :format-duration="formatDuration"
          @select="selectBreakdownRow"
        />

        <StatsDisclosureCard
          :open="logOpen"
          :title="t('modelUsage.log.title')"
          heading-id="usage-request-log-title"
          panel-id="usage-request-log-panel"
          :badge="logBadge"
          :expand-label="t('modelUsage.log.expand')"
          :collapse-label="t('modelUsage.log.collapse')"
          :busy="requestLogLoading"
          @update:open="handleLogToggle"
        >
          <ModelRequestLog
            :items="requestLogItems"
            :total="requestLogTotalCount"
            :page-size="requestPageSize"
            :range="requestLogRange"
            :purpose="requestPurpose"
            :outcome="requestOutcome"
            :cache-status="requestCacheStatus"
            :loading="requestLogLoading"
            :disabled="loading || requestLogLoading"
            :error="requestLogError"
            :service-label="serviceLabel"
            :model-label="modelLabel"
            :format-token="formatToken"
            :token-exact-title="tokenExactTitle"
            :format-number="formatNumber"
            :format-duration="formatDuration"
            :format-speed="formatSpeed"
            @update:purpose="requestPurpose = $event"
            @update:outcome="requestOutcome = $event"
            @update:cache-status="requestCacheStatus = $event"
            @update:page-size="requestPageSize = $event"
            @reset-filters="clearRequestFilters"
            @page="loadRequestPage"
            @retry="loadRequestPage(requestLogRetryPageIndex)"
          />
        </StatsDisclosureCard>
      </div>
    </template>

    <StatsResetDialog
      :open="resetDialogOpen"
      :active="props.active"
      :busy="resetting"
      :title="t('modelUsage.reset.title')"
      :description="t('modelUsage.reset.description', {brand: t('common.brand')})"
      :error="resetError"
      :cancel-label="t('modelUsage.reset.cancel')"
      :confirm-label="t('modelUsage.reset.confirm')"
      :busy-label="t('modelUsage.reset.clearing')"
      title-id="usage-reset-title"
      description-id="usage-reset-description"
      :session-revision="resetRevision"
      @close="closeResetDialog"
      @confirm="resetUsage"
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
  StatsInfoHint,
  StatsKpiCard,
  StatsResetDialog,
  StatsToolbar,
  StatsTrendChart,
  type StatsBarTone,
  type StatsRangeOption,
  type StatsTrendBarItem,
  type StatsTrendLegendItem,
} from '@/src/ui/components/stats'
import {useUiI18n} from '@/src/ui/i18n'
import {useRenderDateFormatter} from '@/src/ui/dateFormat'
import {createNumberFormatter} from '@/src/core/i18n/numberFormat'
import {options} from '@/src/core/config/catalog'
import {getCustomOpenAIProviderLabel, type CustomOpenAIProvider} from '@/src/core/config/customOpenAI'
import {config, subscribeConfig} from '@/src/services/config/store'
import {
  MODEL_USAGE_MAX_STORED_EVENTS,
  MODEL_USAGE_REQUEST_PAGE_SIZE,
  type ModelUsageBreakdownItem,
  type ModelUsageCacheStatus,
  type ModelUsageFilter,
  type ModelUsageOutcome,
  type ModelUsagePurpose,
  type ModelUsageRange,
  type ModelUsageRequestPage,
  type ModelUsageSnapshot,
  type ModelUsageSummary,
  type StoredModelUsageEvent,
} from '@/src/core/stats/modelUsageTypes'
import {
  buildUsageComposition,
  buildUsageHealth,
  buildUsageTimeline,
  type UsageCompositionKey,
  type UsageOutcomeKey,
  type UsageTimelineMetric,
} from '../model/insights'
import {formatTokenCount, formatUsageRate as formatRate} from '../model/tokenFormat'
import ModelTokenComposition from './ModelTokenComposition.vue'
import ModelBreakdownList from './ModelBreakdownList.vue'
import ModelRequestLog from './ModelRequestLog.vue'

type ModelUsageResponse<T> = {success?: boolean; data?: T; error?: string}

const VISIBILITY_COOLDOWN_MS = 4_000
const rangeValues: readonly ModelUsageRange[] = ['today', '7d', '30d']
const trendMetrics: readonly UsageTimelineMetric[] = ['tokens', 'requests']
const numberFormatter = createNumberFormatter({maximumFractionDigits: 0})
const speedFormatter = createNumberFormatter({maximumFractionDigits: 2})
const secondFormatter = createNumberFormatter({style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 2})
const minuteFormatter = createNumberFormatter({style: 'unit', unit: 'minute', unitDisplay: 'short', maximumFractionDigits: 2})

const props = withDefaults(defineProps<{
  active?: boolean
  /** userscript 设置页的 modal 背景位于 closed ShadowRoot 内。 */
  queryRoot?: ParentNode | null
}>(), {active: true, queryRoot: null})

const {t, translateLegacy, language} = useUiI18n()
const customOpenAIProviders = ref<CustomOpenAIProvider[]>(config.customOpenAIProviders)
const snapshot = ref<ModelUsageSnapshot | null>(null)
const selectedService = ref('')
const selectedModel = ref('')
const range = ref<ModelUsageRange>('7d')
const loading = ref(false)
const errorMessage = ref('')
const trendMetric = ref<UsageTimelineMetric>('tokens')
const selectedPointKey = ref('')
const logOpen = ref(false)
const requestPurpose = ref<'' | ModelUsagePurpose>('')
const requestOutcome = ref<'' | ModelUsageOutcome>('')
const requestCacheStatus = ref<'' | ModelUsageCacheStatus>('')
const requestLogItems = ref<StoredModelUsageEvent[]>([])
const requestLogTotalCount = ref(0)
const requestPageSize = ref<number>(MODEL_USAGE_REQUEST_PAGE_SIZE)
const requestPageIndex = ref(0)
const requestLogRetryPageIndex = ref(0)
const requestLogLoading = ref(false)
const requestLogError = ref('')
const resetMessage = ref('')
const resetDialogOpen = ref(false)
const resetting = ref(false)
const resetError = ref('')
const toolbar = ref<{focusResetButton: () => void} | null>(null)

let dashboardRevision = 0
let requestLogRevision = 0
const resetRevision = ref(0)
let mounted = false
let lastLoadedAt = 0
const backgroundInert = createStatsBackgroundInertController(() => props.queryRoot)

const unsubscribeConfig = subscribeConfig((nextConfig) => {
  customOpenAIProviders.value = nextConfig.customOpenAIProviders.map((provider) => ({
    ...provider,
    models: [...provider.models],
  }))
})

const rangeOptions = computed<StatsRangeOption[]>(() => rangeValues.map((value) => ({
  value,
  label: t(`modelUsage.range.${value}`),
})))

const trendMetricOptions = computed(() => trendMetrics.map((value) => ({
  value,
  label: t(`modelUsage.trend.metric.${value}`),
})))

const summary = computed<ModelUsageSummary>(() => snapshot.value!.summary)
const appliedFilter = computed<ModelUsageFilter>(() => snapshot.value?.filter ?? {range: range.value})

const serviceOptions = computed(() => (snapshot.value?.dimensions ?? []).map((dimension) => ({
  id: dimension.serviceId,
  label: serviceLabel(dimension.serviceId),
})).sort((left, right) => left.label.localeCompare(right.label, language.value)))

const modelOptions = computed(() => {
  const dimensions = snapshot.value?.dimensions ?? []
  const source = selectedService.value
    ? dimensions.filter((dimension) => dimension.serviceId === selectedService.value)
    : dimensions
  return [...new Set(source.flatMap((dimension) => dimension.models))]
    .sort((left, right) => modelLabel(left).localeCompare(modelLabel(right), language.value))
})

const hasScopeFilter = computed(() => Boolean(appliedFilter.value.serviceId || appliedFilter.value.model))
const hasActiveFilter = computed(() => hasScopeFilter.value || appliedFilter.value.range !== '7d')
const hasStoredRecords = computed(() => Boolean(snapshot.value?.earliestTimestamp || snapshot.value?.dimensions.length))
const showFilteredEmpty = computed(() => hasActiveFilter.value && hasStoredRecords.value)
const appliedScopeLabel = computed(() => {
  const service = appliedFilter.value.serviceId ? serviceLabel(appliedFilter.value.serviceId) : t('modelUsage.filter.allServices')
  return appliedFilter.value.model ? `${service} · ${modelLabel(appliedFilter.value.model)}` : service
})

const health = computed(() => buildUsageHealth(summary.value))
const tokenHintLabel = computed(() => health.value.unreportedRequests > 0
  ? `${t('modelUsage.coverage.title', {rate: formatUsageRate(health.value.tokenCoverageRate)})} ${t('modelUsage.coverage.description', {count: formatNumber(health.value.unreportedRequests)})}`
  : t('modelUsage.card.tokens'))
const composition = computed(() => buildUsageComposition(summary.value))
const timeline = computed(() => buildUsageTimeline(
  (snapshot.value?.timeline ?? []).filter((point) => point.startedAt <= (snapshot.value?.updatedAt ?? 0)),
  trendMetric.value,
))
const inspectedPoint = computed(() => timeline.value.points.find((point) => point.key === selectedPointKey.value)
  ?? [...timeline.value.points].reverse().find((point) => point.summary.requestCount > 0)
  ?? timeline.value.points.at(-1))

const trendScaleLabel = computed(() => appliedFilter.value.range === 'today' ? t('modelUsage.trend.hourly') : t('modelUsage.trend.daily'))
const trendMaximumLabel = computed(() => trendMetric.value === 'tokens'
  ? t('modelUsage.trend.tokensUnit', {value: formatToken(timeline.value.maximum)})
  : t('modelUsage.trend.requestsUnit', {count: formatNumber(timeline.value.maximum)}))

function segmentTone(key: UsageCompositionKey | UsageOutcomeKey): StatsBarTone {
  switch (key) {
  case 'regular-input': return 'indigo'
  case 'cached-input':
  case 'success': return 'teal'
  case 'output':
  case 'error': return 'brand'
  case 'other':
  case 'timeout': return 'amber'
  default: return 'neutral'
  }
}

const chartBars = computed<StatsTrendBarItem[]>(() => timeline.value.points.map((point) => ({
  key: point.key,
  label: point.label,
  height: point.height,
  ariaLabel: `${point.label} · ${t('modelUsage.trend.tokensUnit', {value: exactTokenValue(point.summary, 'totalTokens')})} · ${t('modelUsage.trend.requestsUnit', {count: formatNumber(point.summary.requestCount)})}`,
  segments: point.segments.map((segment) => ({
    key: segment.key,
    tone: segmentTone(segment.key),
    share: segment.share,
  })),
})))

const chartLegend = computed<StatsTrendLegendItem[]>(() => {
  const keys = new Set(timeline.value.points.flatMap((point) => point.segments.map((segment) => segment.key)))
  if (trendMetric.value === 'tokens') {
    const order: Array<{key: UsageCompositionKey; labelKey: string}> = [
      {key: 'regular-input', labelKey: 'modelUsage.composition.regularInput'},
      {key: 'cached-input', labelKey: 'modelUsage.composition.cachedInput'},
      {key: 'output', labelKey: 'modelUsage.composition.output'},
      {key: 'unknown-cache-input', labelKey: 'modelUsage.composition.unknownInput'},
      {key: 'other', labelKey: 'modelUsage.composition.other'},
    ]
    return order.filter((item) => keys.has(item.key)).map((item) => ({
      key: item.key,
      label: t(item.labelKey),
      tone: segmentTone(item.key),
    }))
  }
  const order: Array<{key: UsageOutcomeKey; labelKey: string}> = [
    {key: 'success', labelKey: 'modelUsage.outcome.success'},
    {key: 'error', labelKey: 'modelUsage.outcome.error'},
    {key: 'timeout', labelKey: 'modelUsage.outcome.timeout'},
    {key: 'cancelled', labelKey: 'modelUsage.outcome.cancelled'},
  ]
  const items = order.filter((item) => keys.has(item.key)).map((item) => ({
    key: item.key,
    label: t(item.labelKey),
    tone: segmentTone(item.key),
  }))
  return items.length > 1 ? items : []
})

const requestLogRange = computed(() => {
  const total = requestLogTotalCount.value
  const pageCount = Math.max(1, Math.ceil(total / requestPageSize.value))
  const start = total > 0 ? requestPageIndex.value * requestPageSize.value + 1 : 0
  const end = Math.min((requestPageIndex.value + 1) * requestPageSize.value, total)
  return {start, end, pageIndex: requestPageIndex.value, pageCount}
})

const logBadge = computed(() => {
  const count = logOpen.value ? requestLogTotalCount.value : (snapshot.value?.logTotalCount ?? 0)
  return count > 0 ? t('modelUsage.log.countBadge', {count: formatNumber(count)}) : ''
})

const formatDate = useRenderDateFormatter({
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
}, () => language.value)

const recordingStartLabel = computed(() => snapshot.value?.earliestTimestamp
  ? t('modelUsage.recordingSince', {value: formatDate(snapshot.value.earliestTimestamp)})
  : t('modelUsage.recordingEmpty'))

function serviceLabel(serviceId: string): string {
  const label = options.services.find((option) => option.value === serviceId)?.label
    || getCustomOpenAIProviderLabel(customOpenAIProviders.value, serviceId)
  return label ? translateLegacy(label) : t('modelUsage.unknownService')
}

function modelLabel(model: string): string {
  return model === 'unknown' ? t('modelUsage.unknownModel') : model
}

function formatNumber(value: number): string {
  return numberFormatter(language.value).format(Number.isFinite(value) && value > 0 ? value : 0)
}

function formatToken(value: number): string {
  return formatTokenCount(value, language.value).compact
}

function formatUsageRate(value: number | null): string {
  return formatRate(value, language.value)
}

function tokenExactTitle(value: number): string {
  return t('modelUsage.card.tokensExact', {value: formatTokenCount(value, language.value).exact})
}

function tokenAriaLabel(value: number): string {
  return t('modelUsage.trend.tokensUnit', {value: formatTokenCount(value, language.value).exact})
}

function tokenValue(target: ModelUsageSummary, key: 'totalTokens' | 'inputTokens' | 'outputTokens'): string {
  return target.requestCount > 0 && target.reportedRequestCount === 0 ? '—' : formatToken(target[key])
}

function exactTokenValue(target: ModelUsageSummary, key: 'totalTokens' | 'inputTokens' | 'outputTokens'): string {
  return target.requestCount > 0 && target.reportedRequestCount === 0 ? t('modelUsage.log.unreported') : formatNumber(target[key])
}

function formatSpeed(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? '—' : speedFormatter(language.value).format(value)
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) return '—'
  if (durationMs < 1_000) return `${Math.round(durationMs)} ms`
  const unit = (value: number, name: 'second' | 'minute') => (name === 'second' ? secondFormatter : minuteFormatter)(language.value).format(value)
  if (durationMs < 60_000) return unit(durationMs / 1_000, 'second')
  const totalSeconds = Math.round(durationMs / 1_000)
  return `${unit(Math.floor(totalSeconds / 60), 'minute')} ${unit(totalSeconds % 60, 'second')}`
}

function handleRangeChange(value: string): void {
  range.value = value as ModelUsageRange
}

function handleServiceChange(): void {
  if (selectedModel.value && !modelOptions.value.includes(selectedModel.value)) selectedModel.value = ''
}

function selectBreakdownRow(row: ModelUsageBreakdownItem): void {
  const cancel = selectedService.value === row.serviceId && selectedModel.value === row.model
  selectedService.value = cancel ? '' : row.serviceId
  selectedModel.value = cancel ? '' : row.model
}

function clearFilters(): void {
  selectedService.value = ''
  selectedModel.value = ''
  range.value = '7d'
  clearRequestFilters()
}

function clearRequestFilters(): void {
  requestPurpose.value = ''
  requestOutcome.value = ''
  requestCacheStatus.value = ''
}

function currentFilter(): ModelUsageFilter {
  return {
    range: range.value,
    ...(selectedService.value ? {serviceId: selectedService.value} : {}),
    ...(selectedModel.value ? {model: selectedModel.value} : {}),
  }
}

function resetLogState(): void {
  requestLogRevision += 1
  requestLogLoading.value = false
  requestLogItems.value = []
  requestLogTotalCount.value = 0
  requestPageIndex.value = 0
  requestLogRetryPageIndex.value = 0
  requestLogError.value = ''
}

async function loadSnapshot(): Promise<void> {
  if (!mounted || !props.active) return
  const revision = ++dashboardRevision
  requestLogRevision += 1
  requestLogLoading.value = false
  loading.value = true
  errorMessage.value = ''
  try {
    const response = await browser.runtime.sendMessage({
      type: 'modelUsage',
      action: 'query',
      filter: currentFilter(),
    }) as ModelUsageResponse<ModelUsageSnapshot>
    if (revision !== dashboardRevision) return
    if (response?.success !== true || !response.data) {
      throw new Error(response?.error || t('modelUsage.error.noSnapshot'))
    }
    snapshot.value = response.data
    lastLoadedAt = Date.now()
    selectedPointKey.value = ''
    if (logOpen.value && response.data.summary.requestCount > 0) void loadRequestPage(0)
    else resetLogState()
  } catch (error) {
    if (revision !== dashboardRevision) return
    errorMessage.value = error instanceof Error ? error.message : t('modelUsage.error.unknown')
  } finally {
    if (revision === dashboardRevision) loading.value = false
  }
}

async function loadRequestPage(pageIndex: number): Promise<void> {
  if (!mounted || !props.active || !snapshot.value || pageIndex < 0) return
  const revision = ++requestLogRevision
  requestLogRetryPageIndex.value = pageIndex
  requestLogLoading.value = true
  requestLogError.value = ''
  try {
    const response = await browser.runtime.sendMessage({
      type: 'modelUsage',
      action: 'list',
      query: {
        filter: {
          ...appliedFilter.value,
          ...(requestPurpose.value ? {purpose: requestPurpose.value} : {}),
          ...(requestOutcome.value ? {outcome: requestOutcome.value} : {}),
          ...(requestCacheStatus.value ? {cacheStatus: requestCacheStatus.value} : {}),
        },
        offset: pageIndex * requestPageSize.value,
        asOf: snapshot.value.updatedAt,
        limit: requestPageSize.value,
      },
    }) as ModelUsageResponse<ModelUsageRequestPage>
    if (revision !== requestLogRevision) return
    if (response?.success !== true || !response.data) {
      throw new Error(response?.error || t('modelUsage.error.noPage'))
    }
    requestLogItems.value = response.data.items
    requestPageIndex.value = Math.floor(response.data.offset / requestPageSize.value)
    requestLogTotalCount.value = response.data.totalCount
  } catch (error) {
    if (revision !== requestLogRevision) return
    requestLogError.value = error instanceof Error ? error.message : t('modelUsage.error.noPage')
  } finally {
    if (revision === requestLogRevision) requestLogLoading.value = false
  }
}

function handleLogToggle(nextOpen: boolean): void {
  logOpen.value = nextOpen
  if (nextOpen && snapshot.value && summary.value.requestCount > 0) {
    void loadRequestPage(0)
  } else if (!nextOpen) {
    requestLogRevision += 1
    requestLogLoading.value = false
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
  resetError.value = ''
  void nextTick(() => {
    if (mounted && props.active && revision === resetRevision.value && !resetDialogOpen.value) {
      toolbar.value?.focusResetButton()
    }
  })
}

async function resetUsage(): Promise<void> {
  if (!mounted || !props.active || !resetDialogOpen.value || resetting.value) return
  const revision = ++resetRevision.value
  resetting.value = true
  resetError.value = ''
  try {
    const response = await browser.runtime.sendMessage({type: 'modelUsage', action: 'reset'}) as ModelUsageResponse<{cleared?: boolean}>
    if (!mounted || revision !== resetRevision.value) return
    if (response?.success !== true) throw new Error(response?.error || t('modelUsage.reset.failed'))
    resetDialogOpen.value = false
    backgroundInert.release()
    resetMessage.value = t('modelUsage.reset.done')
    resetting.value = false
    const refresh = loadSnapshot()
    await nextTick()
    if (mounted && props.active && revision === resetRevision.value && !resetDialogOpen.value) {
      toolbar.value?.focusResetButton()
    }
    await refresh
  } catch (error) {
    if (mounted && revision === resetRevision.value) {
      resetError.value = error instanceof Error ? error.message : t('modelUsage.reset.failed')
    }
  } finally {
    if (mounted && revision === resetRevision.value) resetting.value = false
  }
}

watch([selectedService, selectedModel, range], () => {
  if (mounted && props.active) void loadSnapshot()
}, {flush: 'post'})

watch([requestPurpose, requestOutcome, requestCacheStatus, requestPageSize], () => {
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
  dashboardRevision += 1
  requestLogRevision += 1
  resetRevision.value += 1
  loading.value = false
  requestLogLoading.value = false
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
  dashboardRevision += 1
  requestLogRevision += 1
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  unsubscribeConfig()
  backgroundInert.release()
})
</script>

<style src="./model-usage-dashboard.css"></style>
