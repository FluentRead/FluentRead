<!--
 @file src/features/model-usage/ui/ModelRequestLog.vue
 文件职责：在模型用量的折叠抽屉内渲染按需分页的最近 AI 调用记录，提供场景、状态与缓存筛选及清晰可读的 Token 胶囊。
 主要内容：将旧版 7.5px 嵌套四格微卡片重构为 >=11px 可读行内 Token 胶囊（入/缓存/出/总及可选推理与缓存写入副注），附带隐私边界提示与标准指定页跳转分页栏。
 模块边界：只消费父组件传入的分页结果与格式化回调，不直接发送后台查询消息，也不持有顶层服务或时间范围状态。
-->
<template>
  <div class="fr-stats-log-controls">
    <div class="fr-stats-log-filters">
      <label class="fr-stats-log-filter">
        <span class="fr-stats-filter-label">{{ t('modelUsage.log.purpose') }}</span>
        <UiSelect
          :model-value="purpose"
          :disabled="disabled"
          :filterable="false"
          :wrap-label="false"
          :aria-label="t('modelUsage.log.purpose')"
          :placeholder="t('modelUsage.log.allPurposes')"
          @update:model-value="$emit('update:purpose', $event)"
        >
          <ElOption value="" :label="t('modelUsage.log.allPurposes')" />
          <ElOption v-for="item in MODEL_USAGE_PURPOSES" :key="item" :value="item" :label="t(`modelUsage.purpose.${item}`)" />
        </UiSelect>
      </label>

      <label class="fr-stats-log-filter">
        <span class="fr-stats-filter-label">{{ t('modelUsage.log.outcome') }}</span>
        <UiSelect
          :model-value="outcome"
          :disabled="disabled"
          :filterable="false"
          :wrap-label="false"
          :aria-label="t('modelUsage.log.outcome')"
          :placeholder="t('modelUsage.log.allOutcomes')"
          @update:model-value="$emit('update:outcome', $event)"
        >
          <ElOption value="" :label="t('modelUsage.log.allOutcomes')" />
          <ElOption v-for="item in MODEL_USAGE_OUTCOMES" :key="item" :value="item" :label="t(`modelUsage.outcome.${item}`)" />
        </UiSelect>
      </label>

      <label class="fr-stats-log-filter">
        <span class="fr-stats-filter-label">{{ t('modelUsage.log.cache') }}</span>
        <UiSelect
          :model-value="cacheStatus"
          :disabled="disabled"
          :filterable="false"
          :wrap-label="false"
          :aria-label="t('modelUsage.log.cache')"
          :placeholder="t('modelUsage.log.allCache')"
          @update:model-value="$emit('update:cacheStatus', $event)"
        >
          <ElOption value="" :label="t('modelUsage.log.allCache')" />
          <ElOption value="hit" :label="t('modelUsage.log.cacheHit')" />
          <ElOption value="miss" :label="t('modelUsage.log.cacheMiss')" />
          <ElOption value="unreported" :label="t('modelUsage.log.cacheUnreported')" />
        </UiSelect>
      </label>

      <button v-if="purpose || outcome || cacheStatus" type="button" class="fr-stats-link" :disabled="disabled" @click="$emit('resetFilters')">
        {{ t('modelUsage.log.resetFilters') }}
      </button>
    </div>

    <span class="usage-cell-inline">
      <span v-if="total" class="fr-stats-section-hint">
        {{ t('modelUsage.log.range', {start: formatNumber(range.start), end: formatNumber(range.end), total: formatNumber(total)}) }}
      </span>
      <StatsInfoHint :content="t('modelUsage.log.privacyHint')" :label="t('modelUsage.log.title')" :size="14" />
    </span>
  </div>

  <p v-if="error" class="fr-stats-banner fr-stats-banner--danger" role="alert">
    <span>{{ error }}</span>
    <button type="button" class="fr-stats-link" :disabled="disabled" @click="$emit('retry')">{{ t('modelUsage.retry') }}</button>
  </p>

  <p v-if="loading && !items.length" class="fr-stats-section-hint" role="status">{{ t('modelUsage.log.loading') }}</p>
  <p v-else-if="!items.length && !error" class="fr-stats-section-hint">{{ t('modelUsage.log.empty') }}</p>

  <div v-else class="fr-stats-table-wrap">
    <table class="fr-stats-table">
      <thead>
        <tr>
          <th scope="col">{{ t('modelUsage.log.column.time') }}</th>
          <th scope="col" class="is-left">{{ t('modelUsage.log.column.service') }}</th>
          <th scope="col" class="is-left">{{ t('modelUsage.log.column.purpose') }}</th>
          <th scope="col" class="is-left">{{ t('modelUsage.log.column.status') }}</th>
          <th scope="col">{{ t('modelUsage.log.column.duration') }}</th>
          <th scope="col">{{ t('modelUsage.log.column.tokens') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="item in items" :key="item.id">
          <td :data-label="t('modelUsage.log.column.time')">
            <time :datetime="new Date(item.startedAt).toISOString()">{{ formatRequestTime(item.startedAt) }}</time>
          </td>

          <td class="is-left" :data-label="t('modelUsage.log.column.service')">
            <div class="fr-stats-entity">
              <ServiceIcon :service="item.serviceId" :label="serviceLabel(item.serviceId)" size="small" />
              <div class="fr-stats-entity-copy">
                <div class="fr-stats-entity-title">
                  <strong>{{ serviceLabel(item.serviceId) }}</strong>
                  <small>{{ modelLabel(item.model) }}</small>
                </div>
                <span v-if="item.actualModel && item.actualModel !== item.configuredModel" class="fr-stats-cell-sub">
                  {{ t('modelUsage.log.configuredModel', {model: modelLabel(item.configuredModel)}) }}
                </span>
              </div>
            </div>
          </td>

          <td class="is-left" :data-label="t('modelUsage.log.column.purpose')">
            <span class="fr-stats-badge fr-stats-badge--info">{{ t(`modelUsage.purpose.${item.purpose}`) }}</span>
          </td>

          <td class="is-left" :data-label="t('modelUsage.log.column.status')">
            <span class="fr-stats-badge" :class="outcomeBadgeClass(item.outcome)">{{ t(`modelUsage.outcome.${item.outcome}`) }}</span>
            <span v-if="item.statusCode" class="fr-stats-cell-sub">HTTP {{ item.statusCode }}</span>
          </td>

          <td :data-label="t('modelUsage.log.column.duration')">
            <span class="fr-stats-cell-primary">{{ formatDuration(item.durationMs) }}</span>
            <span v-if="requestSpeed(item) !== null" class="fr-stats-cell-sub">
              {{ formatSpeed(requestSpeed(item)) }} {{ t('modelUsage.card.speedUnit') }}
            </span>
          </td>

          <td :data-label="t('modelUsage.log.column.tokens')">
            <template v-if="item.usageAvailability === 'reported'">
              <div class="usage-token-pills">
                <span class="usage-token-pill" :title="tokenExactTitle(item.inputTokens || 0)">
                  {{ t('modelUsage.log.tokenInput') }} <b>{{ formatToken(item.inputTokens || 0) }}</b>
                </span>
                <span
                  v-if="item.cachedInputTokens !== undefined"
                  class="usage-token-pill"
                  :class="{'usage-token-pill--cache': item.cachedInputTokens > 0}"
                  :title="tokenExactTitle(item.cachedInputTokens)"
                >
                  {{ t('modelUsage.log.tokenCache') }} <b>{{ formatToken(item.cachedInputTokens) }}</b>
                </span>
                <span class="usage-token-pill" :title="tokenExactTitle(item.outputTokens || 0)">
                  {{ t('modelUsage.log.tokenOutput') }} <b>{{ formatToken(item.outputTokens || 0) }}</b>
                </span>
                <span class="usage-token-pill" :title="tokenExactTitle(item.totalTokens || 0)">
                  {{ t('modelUsage.log.tokenTotal') }} <b>{{ formatToken(item.totalTokens || 0) }}</b>
                </span>
              </div>
              <div v-if="item.cacheWriteTokens || item.reasoningTokens" class="usage-token-extra">
                <span v-if="item.cacheWriteTokens">{{ t('modelUsage.log.tokenCacheWrite', {value: formatToken(item.cacheWriteTokens)}) }}</span>
                <span v-if="item.reasoningTokens">{{ t('modelUsage.log.tokenReasoning', {value: formatToken(item.reasoningTokens)}) }}</span>
              </div>
            </template>
            <span v-else class="fr-stats-cell-sub">
              {{ item.usageAvailability === 'malformed' ? t('modelUsage.log.malformed') : t('modelUsage.log.unreported') }}
            </span>
          </td>
        </tr>
      </tbody>
    </table>
  </div>

  <footer v-if="total" class="fr-stats-log-footer">
    <label class="fr-stats-page-size">
      <span>{{ t('modelUsage.log.pageSize') }}</span>
      <UiSelect
        :model-value="pageSize"
        popper-class="fluentread-select-popper--compact"
        :disabled="disabled"
        :filterable="false"
        :wrap-label="false"
        :aria-label="t('modelUsage.log.pageSize')"
        @update:model-value="$emit('update:pageSize', Number($event))"
      >
        <ElOption v-for="size in pageSizeOptions" :key="size" :value="size" :label="formatNumber(size)" />
      </UiSelect>
    </label>

    <nav class="fr-stats-pagination" :aria-label="t('modelUsage.log.pagination')">
      <form class="fr-stats-page-jump" @submit.prevent="submitJump">
        <input
          v-model="jumpPage"
          type="number"
          min="1"
          :max="range.pageCount"
          step="1"
          :disabled="disabled"
          :aria-label="t('common.pagination.jump')"
        />
        <button type="submit" class="fr-stats-btn fr-stats-btn--sm" :disabled="disabled">{{ t('common.pagination.go') }}</button>
      </form>
      <span role="status" :aria-label="t('modelUsage.log.page', {page: range.pageIndex + 1, pages: range.pageCount})">
        {{ formatNumber(range.pageIndex + 1) }} / {{ formatNumber(range.pageCount) }}
      </span>
      <button type="button" class="fr-stats-btn fr-stats-btn--sm" :disabled="disabled || range.pageIndex === 0" @click="$emit('page', range.pageIndex - 1)">
        {{ t('modelUsage.log.previous') }}
      </button>
      <button type="button" class="fr-stats-btn fr-stats-btn--sm" :disabled="disabled || range.pageIndex + 1 >= range.pageCount" @click="$emit('page', range.pageIndex + 1)">
        {{ t('modelUsage.log.next') }}
      </button>
    </nav>
  </footer>
</template>

<script setup lang="ts">
import {ref, watch} from 'vue'
import {ElOption} from 'element-plus'
import UiSelect from '@/src/ui/components/UiSelect.vue'
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue'
import {StatsInfoHint} from '@/src/ui/components/stats'
import {useUiI18n} from '@/src/ui/i18n'
import {useRenderDateFormatter} from '@/src/ui/dateFormat'
import {requestOutputTokensPerSecond} from '@/src/core/stats/modelUsageCodec'
import {
  MODEL_USAGE_OUTCOMES,
  MODEL_USAGE_PURPOSES,
  MODEL_USAGE_REQUEST_MAX_PAGE_SIZE,
  type ModelUsageCacheStatus,
  type ModelUsageOutcome,
  type ModelUsagePurpose,
  type StoredModelUsageEvent,
} from '@/src/core/stats/modelUsageTypes'

const pageSizeOptions = [20, 50, MODEL_USAGE_REQUEST_MAX_PAGE_SIZE] as const

const props = defineProps<{
  items: readonly StoredModelUsageEvent[]
  total: number
  pageSize: number
  range: {start: number; end: number; pageIndex: number; pageCount: number}
  purpose: '' | ModelUsagePurpose
  outcome: '' | ModelUsageOutcome
  cacheStatus: '' | ModelUsageCacheStatus
  loading: boolean
  disabled: boolean
  error: string
  serviceLabel: (serviceId: string) => string
  modelLabel: (model: string) => string
  formatToken: (value: number) => string
  tokenExactTitle: (value: number) => string
  formatNumber: (value: number) => string
  formatDuration: (value: number | null) => string
  formatSpeed: (value: number | null) => string
}>()

const emit = defineEmits<{
  'update:purpose': [value: '' | ModelUsagePurpose]
  'update:outcome': [value: '' | ModelUsageOutcome]
  'update:cacheStatus': [value: '' | ModelUsageCacheStatus]
  'update:pageSize': [value: number]
  resetFilters: []
  page: [pageIndex: number]
  retry: []
}>()

const {t, language} = useUiI18n()
const jumpPage = ref<number | string>(props.range.pageIndex + 1)

watch(() => props.range.pageIndex, (index) => {
  jumpPage.value = index + 1
})

const formatRequestTime = useRenderDateFormatter({
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
}, () => language.value)

function requestSpeed(item: StoredModelUsageEvent): number | null {
  return requestOutputTokensPerSecond(item)
}

function outcomeBadgeClass(value: ModelUsageOutcome): string {
  if (value === 'success') return 'fr-stats-badge--success'
  if (value === 'error') return 'fr-stats-badge--danger'
  if (value === 'timeout') return 'fr-stats-badge--warning'
  return ''
}

function submitJump(): void {
  const page = Number(jumpPage.value)
  if (!Number.isInteger(page) || page < 1 || page > props.range.pageCount) return
  emit('page', page - 1)
}
</script>
