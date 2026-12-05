<!--
 @file src/ui/components/stats/StatsInfoHint.vue
 文件职责：为统计指标卡片、图表与列表提供克制的信息提示按钮，将口径定义、部分上报提醒、异常原因分布与次要诊断收纳到悬停或键盘聚焦浮层中。
 主要内容：复用 Element Plus ElTooltip 的悬停延迟、移入驻留与键盘聚焦/失焦/Escape 关闭体验，支持 default/warning/danger 语义色调与可选测试锚点，自动识别 ShadowRoot 避免跨宿主定位错位，并支持纯文本或结构化插槽内容。
 模块边界：本组件属于无业务语义的通用展示原语，只渲染调用方传入的本地化说明，不访问配置、后台消息或统计聚合逻辑。
-->
<template>
  <ElTooltip
    ref="tooltip"
    :content="content"
    :teleported="teleported"
    trigger="hover"
    :show-after="180"
    :hide-after="280"
    :enterable="true"
    :placement="placement"
    popper-class="fr-stats-tooltip-popper"
    @hide="contentHovered = false"
  >
    <template #content>
      <div class="fr-stats-tooltip-lines" @mouseenter="contentHovered = true" @mouseleave="contentHovered = false">
        <slot>{{ content }}</slot>
      </div>
    </template>
    <button
      ref="trigger"
      type="button"
      class="fr-stats-hint-trigger"
      :class="toneClass"
      :data-testid="triggerTestId || undefined"
      :aria-label="label || content"
      @focus="openFromFocus"
      @blur="!contentHovered && tooltip?.onClose()"
      @keydown.esc.stop="tooltip?.hide()"
    >
      <UiIcon :name="icon" :size="size" />
    </button>
  </ElTooltip>
</template>

<script setup lang="ts">
import {computed, onMounted, ref} from 'vue'
import {ElTooltip, type TooltipInstance} from 'element-plus'
import UiIcon from '@/src/ui/components/UiIcon.vue'

const props = withDefaults(defineProps<{
  content?: string
  label?: string
  icon?: string
  tone?: 'default' | 'warning' | 'danger'
  triggerTestId?: string
  size?: number
  placement?: 'top' | 'top-start' | 'top-end' | 'bottom' | 'bottom-start' | 'bottom-end' | 'left' | 'right'
}>(), {
  content: '',
  label: '',
  icon: 'help-circle',
  tone: 'default',
  triggerTestId: '',
  size: 14,
  placement: 'top',
})

const toneClass = computed(() => props.tone === 'default' ? '' : `fr-stats-hint-trigger--${props.tone}`)

const trigger = ref<HTMLButtonElement | null>(null)
const tooltip = ref<TooltipInstance>()
const teleported = ref(true)
const contentHovered = ref(false)

onMounted(() => {
  teleported.value = !(trigger.value?.getRootNode() instanceof ShadowRoot)
})

function openFromFocus(event: FocusEvent): void {
  if (event.relatedTarget instanceof Element && event.relatedTarget.closest('.fr-stats-tooltip-popper')) return
  tooltip.value?.onOpen(event)
}
</script>
