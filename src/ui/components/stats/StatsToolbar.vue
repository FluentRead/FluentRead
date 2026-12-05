<!--
 @file src/ui/components/stats/StatsToolbar.vue
 文件职责：统一翻译概览与模型用量顶部筛选栏、时间范围切换、统计说明浮层及刷新与清除操作布局。
 主要内容：提供服务与模型下拉插槽、支持方向键无障碍切换的时间范围单选组、合并收纳本地存储范围与更新时间的 ElPopover 说明入口，以及带图标和加载旋转状态的刷新与清除按钮。
 模块边界：只负责筛选控件排布与键盘导航事件转发，不直接读写后台统计接口、不持有时间范围业务默认值，也不内置硬编码文案。
-->
<template>
  <div class="fr-stats-toolbar">
    <div class="fr-stats-filters" :aria-label="filtersAriaLabel">
      <slot name="filters" />
      <div class="fr-stats-filter">
        <span class="fr-stats-filter-label">{{ rangeLabel }}</span>
        <div ref="rangeControl" class="fr-stats-range" role="radiogroup" :aria-label="rangeLabel">
          <button
            v-for="(option, index) in rangeOptions"
            :key="option.value"
            type="button"
            role="radio"
            :data-range-index="index"
            :aria-checked="range === option.value"
            :tabindex="range === option.value ? 0 : -1"
            :class="{active: range === option.value}"
            @click="$emit('update:range', option.value)"
            @keydown="handleRangeKeydown($event, index)"
          >
            {{ option.label }}
          </button>
        </div>
      </div>
    </div>

    <div class="fr-stats-actions">
      <ElPopover v-if="$slots.info" trigger="click" placement="bottom-end" :width="340" popper-class="fr-stats-popover">
        <template #reference>
          <button type="button" class="fr-stats-btn fr-stats-btn--icon" :aria-label="infoLabel" :title="infoLabel">
            <UiIcon name="info" :size="16" />
          </button>
        </template>
        <div class="fr-stats-popover-body">
          <slot name="info" />
        </div>
      </ElPopover>

      <button type="button" class="fr-stats-btn" :disabled="loading" @click="$emit('refresh')">
        <UiIcon name="refresh" :size="14" :class="{'fr-stats-spin': loading}" />
        <span>{{ loading ? refreshingLabel : refreshLabel }}</span>
      </button>

      <button ref="resetButton" type="button" class="fr-stats-btn fr-stats-btn--quiet" @click="$emit('reset')">
        <UiIcon name="trash" :size="14" />
        <span>{{ resetLabel }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import {nextTick, ref} from 'vue'
import {ElPopover} from 'element-plus'
import UiIcon from '@/src/ui/components/UiIcon.vue'

export interface StatsRangeOption {
  value: string
  label: string
}

const props = defineProps<{
  range: string
  rangeOptions: readonly StatsRangeOption[]
  rangeLabel: string
  filtersAriaLabel: string
  infoLabel: string
  refreshLabel: string
  refreshingLabel: string
  resetLabel: string
  loading: boolean
}>()

const emit = defineEmits<{
  'update:range': [value: string]
  refresh: []
  reset: []
}>()

const rangeControl = ref<HTMLElement | null>(null)
const resetButton = ref<HTMLButtonElement | null>(null)

function handleRangeKeydown(event: KeyboardEvent, index: number): void {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const count = props.rangeOptions.length
  const next = event.key === 'Home'
    ? 0
    : event.key === 'End'
      ? count - 1
      : (index + (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1) + count) % count
  emit('update:range', props.rangeOptions[next].value)
  void nextTick(() => rangeControl.value?.querySelector<HTMLButtonElement>(`button[data-range-index="${next}"]`)?.focus())
}

defineExpose({
  focusResetButton: () => resetButton.value?.focus(),
})
</script>
