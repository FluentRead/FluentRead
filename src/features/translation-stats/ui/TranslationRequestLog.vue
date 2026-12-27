<!--
 @file src/features/translation-stats/ui/TranslationRequestLog.vue
 文件职责：在翻译概览的折叠抽屉内渲染按需分页的最近翻译请求明细，提供来源、状态、排序筛选与指定页跳转。
 主要内容：精简为时间、服务/模型、文本量、来源与状态、耗时五列，使用统一语义徽标与清晰可读字号，并在错误或空状态下给出明确反馈与重试入口。
 模块边界：只渲染父仪表盘通过后台分页查询获取的记录数组，不直接调用 browser.runtime，也不维护顶层范围筛选状态。
-->
<template>
  <div class="fr-stats-log-controls">
    <div class="fr-stats-log-filters">
      <label class="fr-stats-log-filter">
        <span class="fr-stats-filter-label">{{ t('translationStats.log.source') }}</span>
        <UiSelect
          :model-value="source"
          :disabled="disabled"
          :filterable="false"
          :wrap-label="false"
          :aria-label="t('translationStats.log.source')"
          :placeholder="t('translationStats.log.allSources')"
          @update:model-value="$emit('update:source', $event)"
        >
          <ElOption value="" :label="t('translationStats.log.allSources')" />
          <ElOption v-for="item in TRANSLATION_REQUEST_SOURCES" :key="item" :value="item" :label="t(`translationStats.source.${item}`)" />
        </UiSelect>
      </label>

      <label class="fr-stats-log-filter">
        <span class="fr-stats-filter-label">{{ t('translationStats.log.outcome') }}</span>
        <UiSelect
          :model-value="outcome"
          :disabled="disabled"
          :filterable="false"
          :wrap-label="false"
          :aria-label="t('translationStats.log.outcome')"
          :placeholder="t('translationStats.log.allOutcomes')"
          @update:model-value="$emit('update:outcome', $event)"
        >
          <ElOption value="" :label="t('translationStats.log.allOutcomes')" />
          <ElOption v-for="item in TRANSLATION_REQUEST_OUTCOMES" :key="item" :value="item" :label="t(`translationStats.outcome.${item}`)" />
        </UiSelect>
      </label>

      <div class="fr-stats-toggle" role="group" :aria-label="t('translationStats.log.sort')">
        <button type="button" :aria-pressed="sort === 'recent'" :disabled="disabled" @click="$emit('update:sort', 'recent')">
          {{ t('translationStats.log.sortRecent') }}
        </button>
        <button type="button" :aria-pressed="sort === 'slowest'" :disabled="disabled" @click="$emit('update:sort', 'slowest')">
          {{ t('translationStats.log.sortSlowest') }}
        </button>
      </div>
    </div>

    <span v-if="total" class="fr-stats-section-hint">
      {{ t('translationStats.log.range', {start: formatNumber(range.start), end: formatNumber(range.end), total: formatNumber(total)}) }}
    </span>
  </div>

  <p v-if="error" class="fr-stats-banner fr-stats-banner--danger" role="alert">
    <span>{{ error }}</span>
    <button type="button" class="fr-stats-link" :disabled="disabled" @click="$emit('retry')">{{ t('translationStats.retry') }}</button>
  </p>

  <p v-if="loading && !items.length" class="fr-stats-section-hint" role="status">{{ t('translationStats.log.loading') }}</p>
  <p v-else-if="!items.length && !error" class="fr-stats-section-hint">{{ t('translationStats.log.empty') }}</p>

  <div v-else class="fr-stats-table-wrap">
    <table class="fr-stats-table">
      <thead>
        <tr>
          <th scope="col">{{ t('translationStats.log.column.time') }}</th>
          <th scope="col" class="is-left">{{ t('translationStats.services.column.service') }}</th>
          <th scope="col" class="is-gap-after">{{ t('translationStats.log.column.size') }}</th>
          <th scope="col" class="is-left">{{ t('translationStats.log.column.status') }}</th>
          <th scope="col">{{ t('translationStats.log.column.duration') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="item in items" :key="item.id">
          <td :data-label="t('translationStats.log.column.time')">
            <time :datetime="new Date(item.startedAt).toISOString()">{{ formatRequestTime(item.startedAt) }}</time>
          </td>
          <td class="is-left" :data-label="t('translationStats.services.column.service')">
            <div class="fr-stats-entity">
              <ServiceIcon :service="item.serviceId" :label="serviceLabel(item.serviceId)" size="small" />
              <div class="fr-stats-entity-copy">
                <div class="fr-stats-entity-title">
                  <strong>{{ serviceLabel(item.serviceId) }}</strong>
                  <small v-if="item.model">{{ item.model }}</small>
                  <small v-else-if="item.routes.length">{{ routeSummary(item.routes) }}</small>
                </div>
              </div>
            </div>
          </td>
          <td class="is-gap-after" :data-label="t('translationStats.log.column.size')">
            <span class="fr-stats-cell-primary">{{ t('translationStats.charsValue', {value: formatNumber(item.sourceChars)}) }}</span>
            <span v-if="item.mode === 'image'" class="fr-stats-cell-sub">{{ t('translationStats.log.image') }}</span>
          </td>
          <td class="is-left" :data-label="t('translationStats.log.column.status')">
            <span class="stats-status-stack">
              <span class="stats-status-row">
                <span class="fr-stats-badge" :class="sourceBadgeClass(item.source)">{{ t(`translationStats.source.${item.source}`) }}</span>
                <span class="fr-stats-badge" :class="outcomeBadgeClass(item.outcome)">{{ t(`translationStats.outcome.${item.outcome}`) }}</span>
              </span>
              <span v-if="item.errorKind" class="fr-stats-cell-sub">
                {{ t(`translationStats.errorKind.${item.errorKind}`) }}<template v-if="item.statusCode"> · HTTP {{ item.statusCode }}</template>
              </span>
            </span>
          </td>
          <td :data-label="t('translationStats.log.column.duration')">
            <span class="fr-stats-cell-primary">{{ formatDuration(item.durationMs) }}</span>
          </td>
        </tr>
      </tbody>
    </table>
  </div>

  <footer v-if="total" class="fr-stats-log-footer">
    <label class="fr-stats-page-size">
      <span>{{ t('translationStats.log.pageSize') }}</span>
      <UiSelect
        :model-value="pageSize"
        popper-class="fluentread-select-popper--compact"
        :disabled="disabled"
        :filterable="false"
        :wrap-label="false"
        :aria-label="t('translationStats.log.pageSize')"
        @update:model-value="$emit('update:pageSize', Number($event))"
      >
        <ElOption v-for="size in pageSizeOptions" :key="size" :value="size" :label="formatNumber(size)" />
      </UiSelect>
    </label>

    <nav class="fr-stats-pagination" :aria-label="t('translationStats.log.pagination')">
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
      <span role="status" :aria-label="t('translationStats.log.page', {page: range.pageIndex + 1, pages: range.pageCount})">
        {{ formatNumber(range.pageIndex + 1) }} / {{ formatNumber(range.pageCount) }}
      </span>
      <button type="button" class="fr-stats-btn fr-stats-btn--sm" :disabled="disabled || range.pageIndex === 0" @click="$emit('page', offset - pageSize)">
        {{ t('translationStats.log.previous') }}
      </button>
      <button type="button" class="fr-stats-btn fr-stats-btn--sm" :disabled="disabled || range.end >= total" @click="$emit('page', offset + pageSize)">
        {{ t('translationStats.log.next') }}
      </button>
    </nav>
  </footer>
</template>

<script setup lang="ts">
import {ref, watch} from 'vue'
import {ElOption} from 'element-plus'
import UiSelect from '@/src/ui/components/UiSelect.vue'
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue'
import {useUiI18n} from '@/src/ui/i18n'
import {useRenderDateFormatter} from '@/src/ui/dateFormat'
import {
  TRANSLATION_REQUEST_OUTCOMES,
  TRANSLATION_REQUEST_SOURCES,
  TRANSLATION_STATS_REQUEST_PAGE_SIZE,
  type StoredTranslationRequestEvent,
  type TranslationRequestOutcome,
  type TranslationRequestSource,
  type TranslationStatsRequestSort,
} from '@/src/core/stats/translationStatsTypes'
import {formatStatsDuration, formatStatsNumber} from '../model/presentation'

const pageSizeOptions = [TRANSLATION_STATS_REQUEST_PAGE_SIZE, 50, 100] as const

const props = defineProps<{
  items: readonly StoredTranslationRequestEvent[]
  total: number
  offset: number
  pageSize: number
  range: {start: number; end: number; pageIndex: number; pageCount: number}
  source: '' | TranslationRequestSource
  outcome: '' | TranslationRequestOutcome
  sort: TranslationStatsRequestSort
  loading: boolean
  disabled: boolean
  error: string
  serviceLabel: (serviceId: string) => string
  routeSummary: (routes: readonly string[]) => string
}>()

const emit = defineEmits<{
  'update:source': [value: '' | TranslationRequestSource]
  'update:outcome': [value: '' | TranslationRequestOutcome]
  'update:sort': [value: TranslationStatsRequestSort]
  'update:pageSize': [value: number]
  page: [offset: number]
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

function formatNumber(value: number): string {
  return formatStatsNumber(value, language.value)
}

function formatDuration(value: number | null): string {
  return formatStatsDuration(value, language.value)
}

function sourceBadgeClass(value: TranslationRequestSource): string {
  if (value === 'cache' || value === 'partial') return 'fr-stats-badge--success'
  if (value === 'network') return 'fr-stats-badge--info'
  return ''
}

function outcomeBadgeClass(value: TranslationRequestOutcome): string {
  if (value === 'success') return 'fr-stats-badge--success'
  if (value === 'error') return 'fr-stats-badge--danger'
  if (value === 'timeout') return 'fr-stats-badge--warning'
  return ''
}

function submitJump(): void {
  const page = Number(jumpPage.value)
  if (!Number.isInteger(page) || page < 1 || page > props.range.pageCount) return
  emit('page', (page - 1) * props.pageSize)
}
</script>
