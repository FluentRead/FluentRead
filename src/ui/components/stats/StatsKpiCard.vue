<!--
 @file src/ui/components/stats/StatsKpiCard.vue
 文件职责：在翻译概览与模型用量顶部四列区域渲染统一视觉层级的指标摘要卡片。
 主要内容：采用严格三段纵向网格（固定高度标题带、等高基线主值带、底对齐进度与摘要带），集成 .fr-magic-card 微妙指针镜面聚光以及可选的 FrNumberTicker 等宽数字平滑滚动，同时完整保留静态 value 字符串回退、valueTitle 与无障碍标签。
 模块边界：纯展示型 UI 组件，不计算统计比率、不格式化语言文本、不持有筛选或后台请求状态，所有文案与数值均由上层传入。
-->
<template>
  <article ref="cardEl" class="fr-stats-kpi fr-magic-card">
    <div class="fr-stats-kpi-head">
      <span class="fr-stats-kpi-title">
        <span class="fr-stats-kpi-icon" :class="toneClass" aria-hidden="true">
          <UiIcon :name="icon" :size="15" />
        </span>
        <span class="fr-stats-kpi-label">{{ label }}</span>
      </span>
      <StatsInfoHint
        v-if="hint || $slots.hint"
        :content="hint"
        :label="hintLabel || label"
        :icon="hintIcon"
        :tone="hintTone"
        :trigger-test-id="hintTestId"
      >
        <slot name="hint">{{ hint }}</slot>
      </StatsInfoHint>
    </div>

    <div class="fr-stats-kpi-metric">
      <strong class="fr-stats-kpi-value" :title="valueTitle || undefined" :aria-label="valueAriaLabel || undefined">
        <FrNumberTicker
          v-if="useTicker"
          :value="numericValue!"
          :format="formatValue!"
          :aria-label="valueAriaLabel || value"
        />
        <template v-else>{{ value }}</template>
        <em v-if="unit" class="fr-stats-kpi-unit">{{ unit }}</em>
      </strong>
    </div>

    <div v-if="meter !== null || $slots.footer" class="fr-stats-kpi-bottom">
      <div v-if="meter !== null" class="fr-stats-kpi-meter" aria-hidden="true">
        <span :style="{width: `${Math.max(0, Math.min(100, meter * 100))}%`}"></span>
      </div>

      <div v-if="$slots.footer" class="fr-stats-kpi-footer">
        <slot name="footer" />
      </div>
    </div>
  </article>
</template>

<script setup lang="ts">
import {computed, ref} from 'vue'
import '@/src/ui/styles/magic-craft.css'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import FrNumberTicker from '@/src/ui/components/FrNumberTicker.vue'
import {useMagicSpotlight} from '@/src/ui/motion'
import StatsInfoHint from './StatsInfoHint.vue'

const props = withDefaults(defineProps<{
  label: string
  value: string
  numericValue?: number | null
  formatValue?: ((v: number) => string) | null
  unit?: string
  icon: string
  tone?: 'brand' | 'indigo' | 'teal' | 'amber'
  meter?: number | null
  hint?: string
  hintLabel?: string
  hintIcon?: string
  hintTone?: 'default' | 'warning' | 'danger'
  hintTestId?: string
  valueTitle?: string
  valueAriaLabel?: string
}>(), {
  numericValue: null,
  formatValue: null,
  unit: '',
  tone: 'brand',
  meter: null,
  hint: '',
  hintLabel: '',
  hintIcon: 'help-circle',
  hintTone: 'default',
  hintTestId: '',
  valueTitle: '',
  valueAriaLabel: '',
})

const cardEl = ref<HTMLElement | null>(null)
useMagicSpotlight(cardEl)

const toneClass = computed(() => props.tone === 'brand' ? '' : `fr-stats-kpi-icon--${props.tone}`)
const useTicker = computed(() => (
  props.numericValue !== null
  && Number.isFinite(props.numericValue)
  && typeof props.formatValue === 'function'
))
</script>
