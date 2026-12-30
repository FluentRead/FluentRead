<!--
 @file src/ui/components/stats/StatsTrendChart.vue
 文件职责：提供零抖动、支持柱状图/平滑面积样条图切换、悬浮十字准星毛玻璃提示框与键盘方向导航的统一统计趋势图组件。
 主要内容：默认渲染柱状图以兼容既有交互，同时内置基于 chartGeometry.ts Fritsch-Carlson 单调三次样条的平滑面积图模式切换；悬停或聚焦数据桶时显示边界夹紧的毛玻璃提示框与垂直准星并淡化非关注项，完整保留键盘 ArrowLeft/ArrowRight/Home/End 导航、图例、空状态与 ARIA 语义。
 模块边界：本组件仅消费已计算好的柱高与分段数据并派发选中键、指标切换与视图模式切换事件，不进行时间聚合、数值格式化或后台通信。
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
      <div class="fr-stats-chart-controls">
        <div
          v-if="showModeToggle && bars.length"
          class="fr-stats-toggle fr-stats-mode-toggle"
          role="group"
          :aria-label="t('uiCraft.stats.chartModeToggleAria')"
        >
          <button
            type="button"
            data-chart-mode="bar"
            :aria-pressed="currentMode === 'bar'"
            @click="setMode('bar')"
          >
            {{ t('uiCraft.stats.chartModeBar') }}
          </button>
          <button
            type="button"
            data-chart-mode="area"
            :aria-pressed="currentMode === 'area'"
            @click="setMode('area')"
          >
            {{ t('uiCraft.stats.chartModeArea') }}
          </button>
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
      </div>
    </figcaption>

    <div v-if="bars.length" class="fr-stats-chart-scale">
      <span>{{ maximumLabel }}</span>
      <span v-if="scaleHint">{{ scaleHint }}</span>
    </div>

    <div
      v-if="bars.length"
      class="fr-stats-chart-stage"
      @mouseleave="clearHover"
    >
      <div
        v-if="hoveredBucket"
        class="fr-stats-chart-crosshair"
        :style="{left: `${crosshairLeftPercent}%`}"
        aria-hidden="true"
      ></div>

      <div
        v-if="hoveredBucket"
        class="fr-stats-chart-tooltip fr-glass-surface"
        :style="{left: `${tooltipLeftPercent}%`}"
        role="tooltip"
      >
        <strong>{{ tooltipLines.title }}</strong>
        <span v-for="(line, lineIdx) in tooltipLines.details" :key="lineIdx">{{ line }}</span>
      </div>

      <ol
        v-if="currentMode === 'bar'"
        class="fr-stats-chart-plot"
        :class="{'fr-stats-chart-plot--dense': isDense}"
        :aria-label="plotAriaLabel || title"
        :style="{gridTemplateColumns: `repeat(${bars.length}, minmax(0, 1fr))`}"
      >
        <li v-for="(bar, index) in bars" :key="bar.key">
          <button
            type="button"
            class="fr-stats-chart-bar"
            :class="{
              selected: activeKey === bar.key,
              'is-dimmed': Boolean(hoveredKey) && hoveredKey !== bar.key,
            }"
            :aria-label="bar.ariaLabel"
            :aria-pressed="activeKey === bar.key"
            @click="$emit('select', bar.key)"
            @mouseenter="handleBucketEnter(bar.key)"
            @focus="handleBucketEnter(bar.key)"
            @blur="clearHover"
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

      <div v-else class="fr-stats-area-wrap">
        <div class="fr-stats-area-canvas">
          <svg
            class="fr-stats-area-svg"
            :viewBox="`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <defs>
              <linearGradient :id="areaGradientId" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" :stop-color="areaStrokeColor" stop-opacity="0.28" />
                <stop offset="100%" :stop-color="areaStrokeColor" stop-opacity="0.02" />
              </linearGradient>
            </defs>
            <line class="fr-stats-area-gridline" x1="0" :y1="TOP_PAD" :x2="VIEW_WIDTH" :y2="TOP_PAD" vector-effect="non-scaling-stroke" />
            <line class="fr-stats-area-gridline" x1="0" :y1="midGridY" :x2="VIEW_WIDTH" :y2="midGridY" vector-effect="non-scaling-stroke" />
            <line class="fr-stats-area-gridline" x1="0" :y1="PLOT_BOTTOM" :x2="VIEW_WIDTH" :y2="PLOT_BOTTOM" vector-effect="non-scaling-stroke" />
            <path
              class="fr-stats-area-fill"
              :d="areaPath"
              :fill="`url(#${areaGradientId})`"
            />
            <path
              class="fr-stats-area-line"
              :d="splinePath"
              fill="none"
              :stroke="areaStrokeColor"
              stroke-width="2"
              stroke-linejoin="round"
              stroke-linecap="round"
              vector-effect="non-scaling-stroke"
            />
          </svg>

          <span
            v-if="highlightedPoint"
            class="fr-stats-area-dot"
            :style="{
              left: `${(highlightedPoint.x / VIEW_WIDTH) * 100}%`,
              top: `${(highlightedPoint.y / VIEW_HEIGHT) * 100}%`,
              borderColor: areaStrokeColor,
            }"
            aria-hidden="true"
          ></span>

          <ol
            class="fr-stats-area-hits"
            :aria-label="plotAriaLabel || title"
            :style="{gridTemplateColumns: `repeat(${bars.length}, minmax(0, 1fr))`}"
          >
            <li v-for="(bar, index) in bars" :key="bar.key">
              <button
                type="button"
                class="fr-stats-chart-bar fr-stats-area-hit"
                :class="{selected: activeKey === bar.key}"
                :aria-label="bar.ariaLabel"
                :aria-pressed="activeKey === bar.key"
                @click="$emit('select', bar.key)"
                @mouseenter="handleBucketEnter(bar.key)"
                @focus="handleBucketEnter(bar.key)"
                @blur="clearHover"
                @keydown="handleBarKeydown($event, index)"
              ></button>
            </li>
          </ol>
        </div>

        <div
          class="fr-stats-area-labels"
          :class="{'fr-stats-chart-plot--dense': isDense}"
          :style="{gridTemplateColumns: `repeat(${bars.length}, minmax(0, 1fr))`}"
          aria-hidden="true"
        >
          <span
            v-for="(bar, index) in bars"
            :key="bar.key"
            class="fr-stats-chart-label"
            :class="{muted: !shouldShowLabel(index)}"
          >
            {{ shouldShowLabel(index) ? bar.label : '·' }}
          </span>
        </div>
      </div>
    </div>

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
import {computed, ref} from 'vue'
import '@/src/ui/styles/magic-craft.css'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import {useUiI18n} from '@/src/ui/i18n'
import StatsInfoHint from './StatsInfoHint.vue'
import {
  buildAreaPath,
  buildMonotoneSplinePath,
  computeClampedTooltipLeftPercent,
  type ChartPoint,
} from './chartGeometry'

export type StatsBarTone = 'brand' | 'indigo' | 'teal' | 'amber' | 'neutral'
export type StatsTrendViewMode = 'bar' | 'area'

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

const VIEW_WIDTH = 600
const VIEW_HEIGHT = 160
const TOP_PAD = 10
const PLOT_BOTTOM = VIEW_HEIGHT - 2
const PLOT_HEIGHT = PLOT_BOTTOM - TOP_PAD

let areaGradientCounter = 0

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
  mode?: StatsTrendViewMode
  showModeToggle?: boolean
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
  mode: undefined,
  showModeToggle: true,
})

const emit = defineEmits<{
  'update:metric': [value: string]
  'update:mode': [value: StatsTrendViewMode]
  select: [key: string]
}>()

const {t} = useUiI18n()
const internalMode = ref<StatsTrendViewMode>('bar')
const hoveredKey = ref('')
const areaGradientId = `fr-stats-area-grad-${++areaGradientCounter}`

const currentMode = computed<StatsTrendViewMode>(() => props.mode ?? internalMode.value)
const isDense = computed(() => props.bars.length > 10)
const midGridY = TOP_PAD + PLOT_HEIGHT / 2

const areaStrokeColor = computed(() => {
  if (props.barTone === 'indigo') return 'var(--fr-stats-indigo)'
  if (props.barTone === 'teal') return 'var(--fr-stats-teal)'
  return 'var(--brand)'
})

const areaPoints = computed<ChartPoint[]>(() => {
  const count = props.bars.length
  if (count === 0) return []
  return props.bars.map((bar, index) => {
    const clampedHeight = Math.max(0, Math.min(100, Number.isFinite(bar.height) ? bar.height : 0))
    const x = count === 1 ? VIEW_WIDTH / 2 : ((index + 0.5) / count) * VIEW_WIDTH
    const y = PLOT_BOTTOM - (clampedHeight / 100) * PLOT_HEIGHT
    return {x, y}
  })
})

const splinePath = computed(() => buildMonotoneSplinePath(areaPoints.value))
const areaPath = computed(() => buildAreaPath(areaPoints.value, PLOT_BOTTOM))

const hoveredIndex = computed(() => hoveredKey.value
  ? props.bars.findIndex((bar) => bar.key === hoveredKey.value)
  : -1)
const hoveredBucket = computed(() => hoveredIndex.value >= 0 ? props.bars[hoveredIndex.value] : null)

const crosshairLeftPercent = computed(() => {
  if (hoveredIndex.value < 0 || props.bars.length === 0) return 50
  return ((hoveredIndex.value + 0.5) / props.bars.length) * 100
})

const tooltipLeftPercent = computed(() => computeClampedTooltipLeftPercent(hoveredIndex.value, props.bars.length, 16))

const tooltipLines = computed(() => {
  const bucket = hoveredBucket.value
  if (!bucket) return {title: '', details: [] as string[]}
  const parts = bucket.ariaLabel.split(' · ').map((item) => item.trim()).filter(Boolean)
  if (parts.length === 0) return {title: bucket.label, details: [] as string[]}
  return {title: parts[0], details: parts.slice(1)}
})

const highlightedPoint = computed<ChartPoint | null>(() => {
  const key = hoveredKey.value || props.activeKey
  if (!key) return null
  const idx = props.bars.findIndex((bar) => bar.key === key)
  return idx >= 0 ? areaPoints.value[idx] ?? null : null
})

function setMode(nextMode: StatsTrendViewMode): void {
  internalMode.value = nextMode
  emit('update:mode', nextMode)
}

function handleBucketEnter(key: string): void {
  hoveredKey.value = key
  emit('select', key)
}

function clearHover(): void {
  hoveredKey.value = ''
}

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
