<!--
 @file src/ui/components/stats/StatsTrendChart.vue
 文件职责：提供零抖动、支持键盘方向导航与悬停/点击检视的统一统计趋势柱状图组件。
 主要内容：采用纵向弹性卡片容器使图表区域在等高双列布局中自然伸展、底部检视摘要与相邻卡片底栏平齐；渲染等高头部、连续水平参考线、稀疏与密集自适应对齐的横轴刻度以及无底部突出的选中态柱轨。
 模块边界：本组件仅消费已计算好的柱高与分段数据并派发选中键和指标切换事件，不进行时间聚合、数值格式化或后台通信。
-->
<template>
  <figure class="fr-stats-card fr-stats-trend-card" :aria-label="ariaLabel || title">
    <figcaption class="fr-stats-section-header">
      <div class="fr-stats-section-heading">
        <UiIcon :name="icon" :size="16" />
        <strong>{{ title }}</strong>
        <span v-if="granularityLabel" class="fr-stats-pill">{{ granularityLabel }}</span>
        <StatsInfoHint v-if="hint" :content="hint" :label="hintLabel || title" />
      </div>
      <div v-if="metrics.length > 1" class="fr-stats-toggle" role="group" :aria-label="metricToggleAriaLabel">
        <button
          v-for="option in metrics"
          :key="option.value"
          type="button"
          :aria-pressed="metric === option.value"
          @click="$emit('update:metric', option.value)"
        >
          {{ option.label }}
        </button>
      </div>
    </figcaption>

    <div v-if="bars.length" class="fr-stats-chart-scale">
      <span>{{ maximumLabel }}</span>
      <span v-if="scaleHint">{{ scaleHint }}</span>
    </div>

    <ol
      v-if="bars.length"
      class="fr-stats-chart-plot"
      :class="{'fr-stats-chart-plot--dense': isDense}"
      :aria-label="plotAriaLabel || title"
      :style="{gridTemplateColumns: `repeat(${bars.length}, minmax(0, 1fr))`}"
    >
      <li v-for="(bar, index) in bars" :key="bar.key">
        <button
          type="button"
          class="fr-stats-chart-bar"
          :class="{selected: activeKey === bar.key}"
          :aria-label="bar.ariaLabel"
          :aria-pressed="activeKey === bar.key"
          @click="$emit('select', bar.key)"
          @mouseenter="$emit('select', bar.key)"
          @focus="$emit('select', bar.key)"
          @keydown="handleBarKeydown($event, index)"
        >
          <span class="fr-stats-chart-track" aria-hidden="true">
            <span
              class="fr-stats-chart-fill"
              :class="bar.segments.length ? undefined : `is-${barTone}`"
              :style="{height: `${bar.height}%`}"
            >
              <span
                v-for="segment in bar.segments"
                :key="segment.key"
                :class="`fr-stats-seg-${segment.tone}`"
                :style="{height: `${segment.share * 100}%`}"
              ></span>
            </span>
          </span>
        </button>
        <span class="fr-stats-chart-label" :class="{muted: !shouldShowLabel(index)}" aria-hidden="true">
          {{ shouldShowLabel(index) ? bar.label : '·' }}
        </span>
      </li>
    </ol>

    <div v-else class="fr-stats-state">
      <p>{{ emptyLabel }}</p>
    </div>

    <div v-if="$slots.readout || (legend.length > 0)" class="fr-stats-chart-readout" aria-live="polite">
      <div v-if="$slots.readout" class="fr-stats-chart-readout-items">
        <slot name="readout" />
      </div>
      <div v-if="legend.length" class="fr-stats-legend">
        <span v-for="item in legend" :key="item.key">
          <i :class="`fr-stats-seg-${item.tone}`" aria-hidden="true"></i>{{ item.label }}
        </span>
      </div>
    </div>
  </figure>
</template>

<script setup lang="ts">
import {computed} from 'vue'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import StatsInfoHint from './StatsInfoHint.vue'

export type StatsBarTone = 'brand' | 'indigo' | 'teal' | 'amber' | 'neutral'

export interface StatsTrendBarSegment {
  key: string
  tone: StatsBarTone
  share: number
}

export interface StatsTrendBarItem {
  key: string
  label: string
  height: number
  ariaLabel: string
  segments: readonly StatsTrendBarSegment[]
}

export interface StatsTrendMetricOption {
  value: string
  label: string
}

export interface StatsTrendLegendItem {
  key: string
  label: string
  tone: StatsBarTone
}

const props = withDefaults(defineProps<{
  title: string
  icon?: string
  ariaLabel?: string
  plotAriaLabel?: string
  granularityLabel?: string
  hint?: string
  hintLabel?: string
  metrics?: readonly StatsTrendMetricOption[]
  metric?: string
  metricToggleAriaLabel?: string
  maximumLabel?: string
  scaleHint?: string
  emptyLabel?: string
  barTone?: 'brand' | 'indigo' | 'teal'
  bars: readonly StatsTrendBarItem[]
  activeKey?: string
  legend?: readonly StatsTrendLegendItem[]
}>(), {
  icon: 'chart',
  ariaLabel: '',
  plotAriaLabel: '',
  granularityLabel: '',
  hint: '',
  hintLabel: '',
  metrics: () => [],
  metric: '',
  metricToggleAriaLabel: '',
  maximumLabel: '',
  scaleHint: '',
  emptyLabel: '',
  barTone: 'brand',
  activeKey: '',
  legend: () => [],
})

defineEmits<{
  'update:metric': [value: string]
  select: [key: string]
}>()

const isDense = computed(() => props.bars.length > 10)

function shouldShowLabel(index: number): boolean {
  const count = props.bars.length
  if (count <= 8) return true
  if (index === 0 || index === count - 1) return true
  const interval = count <= 14 ? 2 : count <= 24 ? 4 : 5
  if (count - 1 - index < Math.ceil(interval / 2)) return false
  return index % interval === 0
}

function handleBarKeydown(event: KeyboardEvent, index: number): void {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const bars = (event.currentTarget as HTMLElement).closest('ol')?.querySelectorAll<HTMLButtonElement>('.fr-stats-chart-bar')
  if (!bars?.length) return
  const next = event.key === 'Home'
    ? 0
    : event.key === 'End'
      ? bars.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + bars.length) % bars.length
  bars[next].focus()
}
</script>
