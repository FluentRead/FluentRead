<!--
 @file src/features/model-usage/ui/ModelTokenComposition.vue
 文件职责：在模型用量面板右侧展示简洁的 Token 构成比例条、明细清单与单行平均每次调用摘要，取代旧版嵌套三格卡片。
 主要内容：按常规输入、缓存读取与模型输出三大直观分类呈现占比条（仅在存在非零项时展示未知缓存输入或其他差额），配合 StatsInfoHint 说明缓存与输入的包含关系，并在底部给出每次调用的平均输入输出摘要。
 模块边界：纯展示型业务子组件，消费 ModelUsageSummary 与 buildUsageComposition 结果，不发起后台消息也不直接修改筛选条件。
-->
<template>
  <section class="fr-stats-card usage-composition-card" aria-labelledby="usage-composition-title">
    <header class="fr-stats-section-header">
      <div class="fr-stats-section-heading">
        <UiIcon name="sparkles" :size="16" />
        <strong id="usage-composition-title">{{ t('modelUsage.composition.title') }}</strong>
        <StatsInfoHint :label="t('modelUsage.composition.title')" trigger-test-id="usage-composition-hint">
          <p>{{ t('modelUsage.composition.hint') }}</p>
          <p v-if="summary.cacheReportedRequestCount > 0">
            {{ t('modelUsage.composition.cacheHitSummary', {
              hit: formatNumber(summary.cacheHitRequestCount),
              reported: formatNumber(summary.cacheReportedRequestCount),
            }) }}
          </p>
        </StatsInfoHint>
      </div>
    </header>

    <template v-if="composition.compositionTokens > 0">
      <div class="usage-composition-strip" aria-hidden="true">
        <span
          v-for="segment in visibleSegments"
          :key="segment.key"
          :class="segmentToneClass(segment.key)"
          :style="{width: `${segment.share * 100}%`}"
        ></span>
      </div>

      <dl class="usage-composition-list">
        <div v-for="segment in visibleSegments" :key="segment.key" class="usage-composition-row" :data-segment="segment.key">
          <dt>
            <i :class="segmentToneClass(segment.key)" aria-hidden="true"></i>
            <span>{{ segmentLabel(segment.key) }}</span>
          </dt>
          <dd>
            <strong :title="tokenExactTitle(segment.tokens)">{{ formatToken(segment.tokens) }}</strong>
            <small>{{ formatRate(segment.share) }}</small>
          </dd>
        </div>
      </dl>
    </template>

    <p v-else class="fr-stats-section-hint">
      {{ composition.hasReportedTokens ? t('modelUsage.composition.zero') : t('modelUsage.composition.empty') }}
    </p>

    <footer v-if="hasFooter" class="usage-composition-footer">
      <strong>
        {{ t('modelUsage.composition.avgPerRequest', {
          input: formatAverage(summary.averageInputTokensPerReportedRequest),
          output: formatAverage(summary.averageOutputTokensPerReportedRequest),
        }) }}
      </strong>
    </footer>
  </section>
</template>

<script setup lang="ts">
import {computed} from 'vue'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import {StatsInfoHint} from '@/src/ui/components/stats'
import {useUiI18n} from '@/src/ui/i18n'
import type {ModelUsageSummary} from '@/src/core/stats/modelUsageTypes'
import type {UsageComposition, UsageCompositionKey} from '../model/insights'

const props = defineProps<{
  summary: ModelUsageSummary
  composition: UsageComposition
  formatToken: (value: number) => string
  tokenExactTitle: (value: number) => string
  formatRate: (value: number | null) => string
  formatNumber: (value: number) => string
}>()

const {t} = useUiI18n()

const visibleSegments = computed(() => props.composition.segments.filter((segment) => segment.tokens > 0))
const hasFooter = computed(() => props.summary.averageInputTokensPerReportedRequest !== null
  || props.summary.averageOutputTokensPerReportedRequest !== null)

function segmentToneClass(key: UsageCompositionKey): string {
  switch (key) {
  case 'regular-input': return 'fr-stats-seg-indigo'
  case 'cached-input': return 'fr-stats-seg-teal'
  case 'output': return 'fr-stats-seg-brand'
  case 'other': return 'fr-stats-seg-amber'
  default: return 'fr-stats-seg-neutral'
  }
}

function segmentLabel(key: UsageCompositionKey): string {
  switch (key) {
  case 'regular-input': return t('modelUsage.composition.regularInput')
  case 'cached-input': return t('modelUsage.composition.cachedInput')
  case 'output': return t('modelUsage.composition.output')
  case 'other': return t('modelUsage.composition.other')
  default: return t('modelUsage.composition.unknownInput')
  }
}

function formatAverage(value: number | null): string {
  return value === null ? '—' : props.formatToken(Math.round(value))
}
</script>
