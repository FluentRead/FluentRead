<!--
 @file src/ui/components/stats/StatsDonutChart.vue
 文件职责：提供零依赖、支持悬停联动与键盘方向导航的交互式 SVG 环形占比图组件，用于服务份额与 Token 构成分布可视化。
 主要内容：复用 chartGeometry.ts 的 buildDonutArcs 计算带安全间隙的圆弧描述符，内置 GPU stroke-dashoffset 入场动画、选中态描边强调与非选中淡化、居中 FrNumberTicker 数值滚动以及同步交互图例；完整支持焦点环、强制高对比与系统/应用内双重减少动效守卫。
 模块边界：纯展示型 UI 组件，仅消费传入的切片数据并派发 select / update:activeKey 事件，不执行统计聚合或后台请求，也不直接写入裸色值。
-->
<template>
  <div class="fr-stats-donut" :class="{'fr-stats-donut--inline': !showLegend}">
    <div
      v-if="arcs.length"
      class="fr-stats-donut-stage"
      :style="{width: `${size}px`, height: `${size}px`}"
      @mouseleave="clearHover"
    >
      <svg
        class="fr-stats-donut-svg"
        viewBox="0 0 160 160"
        role="img"
        :aria-label="chartAriaLabel"
      >
        <circle
          class="fr-stats-donut-track"
          cx="80"
          cy="80"
          :r="radius"
          :stroke-width="strokeWidth"
          fill="none"
        />
        <circle
          v-for="arc in renderedArcs"
          :key="arc.key"
          class="fr-stats-donut-arc"
          :class="{
            'is-active': effectiveActiveKey === arc.key,
            'is-dimmed': Boolean(effectiveActiveKey) && effectiveActiveKey !== arc.key,
          }"
          :data-slice-key="arc.key"
          cx="80"
          cy="80"
          :r="radius"
          fill="none"
          :stroke="arc.strokeColor"
          :stroke-width="effectiveActiveKey === arc.key ? strokeWidth + 3 : strokeWidth"
          :stroke-dasharray="arc.dashArray"
          :stroke-dashoffset="arc.dashOffset"
          stroke-linecap="butt"
          transform="rotate(-90 80 80)"
          role="button"
          tabindex="0"
          :aria-label="arc.ariaLabel"
          :aria-pressed="effectiveActiveKey === arc.key"
          @mouseenter="handleHover(arc.key)"
          @focus="handleHover(arc.key)"
          @blur="clearHover"
          @click="handleSelect(arc.key)"
          @keydown="handleKeydown($event, arc.index)"
        />
      </svg>

      <div class="fr-stats-donut-center" aria-live="polite">
        <strong class="fr-stats-donut-center-value">
          <FrNumberTicker
            :value="centerValue"
            :format="centerFormat"
            :aria-label="centerAriaLabel"
          />
        </strong>
        <span class="fr-stats-donut-center-label">{{ centerLabel }}</span>
        <span v-if="centerShare" class="fr-stats-donut-center-share">{{ centerShare }}</span>
      </div>
    </div>

    <p v-else-if="emptyLabel" class="fr-stats-section-hint">{{ emptyLabel }}</p>

    <ul v-if="showLegend && arcs.length" class="fr-stats-donut-legend">
      <li v-for="arc in renderedArcs" :key="arc.key">
        <button
          type="button"
          class="fr-stats-donut-legend-btn"
          :class="{
            'is-active': effectiveActiveKey === arc.key,
            'is-dimmed': Boolean(effectiveActiveKey) && effectiveActiveKey !== arc.key,
          }"
          :data-legend-key="arc.key"
          :aria-pressed="effectiveActiveKey === arc.key"
          @mouseenter="handleHover(arc.key)"
          @mouseleave="clearHover"
          @focus="handleHover(arc.key)"
          @blur="clearHover"
          @click="handleSelect(arc.key)"
          @keydown="handleKeydown($event, arc.index)"
        >
          <i class="fr-stats-donut-dot" :style="{backgroundColor: arc.strokeColor}" aria-hidden="true"></i>
          <span class="fr-stats-donut-legend-label">{{ arc.label }}</span>
          <span class="fr-stats-donut-legend-meta">
            <strong>{{ arc.displayValue }}</strong>
            <small>{{ arc.displayShare }}</small>
          </span>
        </button>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import {computed, ref} from 'vue'
import FrNumberTicker from '@/src/ui/components/FrNumberTicker.vue'
import {useUiI18n} from '@/src/ui/i18n'
import {buildDonutArcs, type StatsChartTone} from './chartGeometry'

export interface StatsDonutSlice {
  key: string
  label: string
  value: number
  formattedValue?: string
  tone?: StatsChartTone
  color?: string
  ariaLabel?: string
}

const props = withDefaults(defineProps<{
  slices: readonly StatsDonutSlice[]
  totalLabel?: string
  ariaLabel?: string
  size?: number
  strokeWidth?: number
  formatValue?: (value: number) => string
  formatShare?: (share: number) => string
  activeKey?: string
  showLegend?: boolean
  emptyLabel?: string
}>(), {
  totalLabel: '',
  ariaLabel: '',
  size: 152,
  strokeWidth: 18,
  formatValue: (value: number) => Math.round(value).toLocaleString(),
  formatShare: (share: number) => `${(share * 100).toFixed(1)}%`,
  activeKey: '',
  showLegend: true,
  emptyLabel: '',
})

const emit = defineEmits<{
  select: [key: string]
  'update:activeKey': [key: string]
}>()

const {t} = useUiI18n()
const hoveredKey = ref('')

const radius = computed(() => Math.max(24, 72 - props.strokeWidth / 2))

const arcs = computed(() => buildDonutArcs(props.slices, {
  radius: radius.value,
  gapPx: 3,
  minArcPx: 2,
}))

const sliceByKey = computed(() => new Map(props.slices.map((slice) => [slice.key, slice])))

function toneColor(tone: StatsChartTone, customColor?: string): string {
  if (customColor) return customColor
  switch (tone) {
  case 'indigo': return 'var(--fr-stats-indigo)'
  case 'teal': return 'var(--fr-stats-teal)'
  case 'amber': return 'var(--fr-stats-amber)'
  case 'neutral': return 'var(--fr-stats-neutral-bar)'
  default: return 'var(--brand)'
  }
}

const renderedArcs = computed(() => arcs.value.map((arc, index) => {
  const slice = sliceByKey.value.get(arc.key)!
  const displayValue = slice.formattedValue ?? props.formatValue(arc.value)
  const displayShare = props.formatShare(arc.share)
  return {
    ...arc,
    index,
    label: slice.label,
    displayValue,
    displayShare,
    strokeColor: toneColor(arc.tone, arc.color),
    ariaLabel: slice.ariaLabel ?? `${slice.label}: ${displayValue} (${displayShare})`,
  }
}))

const totalValue = computed(() => arcs.value.reduce((sum, arc) => sum + arc.value, 0))
const effectiveActiveKey = computed(() => hoveredKey.value || props.activeKey)
const focusedArc = computed(() => renderedArcs.value.find((arc) => arc.key === effectiveActiveKey.value) ?? null)

const centerValue = computed(() => focusedArc.value ? focusedArc.value.value : totalValue.value)
const centerLabel = computed(() => focusedArc.value ? focusedArc.value.label : (props.totalLabel || t('uiCraft.stats.donutTotal')))
const centerShare = computed(() => focusedArc.value ? focusedArc.value.displayShare : '')
const centerFormat = (value: number): string => props.formatValue(value)
const centerAriaLabel = computed(() => focusedArc.value
  ? `${focusedArc.value.label}: ${focusedArc.value.displayValue} (${focusedArc.value.displayShare})`
  : `${centerLabel.value}: ${props.formatValue(totalValue.value)}`)

const chartAriaLabel = computed(() => props.ariaLabel || `${centerLabel.value}: ${props.formatValue(totalValue.value)}`)

function handleHover(key: string): void {
  hoveredKey.value = key
}

function clearHover(): void {
  hoveredKey.value = ''
}

function handleSelect(key: string): void {
  emit('select', key)
  emit('update:activeKey', key)
}

function handleKeydown(event: KeyboardEvent, index: number): void {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    handleSelect(renderedArcs.value[index].key)
    return
  }
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const count = renderedArcs.value.length
  const nextIndex = event.key === 'Home'
    ? 0
    : event.key === 'End'
      ? count - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + count) % count
  const container = (event.currentTarget as Element).closest('.fr-stats-donut')
  const isLegendButton = (event.currentTarget as Element).classList.contains('fr-stats-donut-legend-btn')
  const selector = isLegendButton ? '.fr-stats-donut-legend-btn' : '.fr-stats-donut-arc'
  const items = container?.querySelectorAll<HTMLElement>(selector)
  const target = items?.[nextIndex]
  if (target) {
    target.focus()
    hoveredKey.value = renderedArcs.value[nextIndex].key
  }
}
</script>
