<!--
 @file src/ui/components/stats/StatsDisclosureCard.vue
 文件职责：将请求明细等次要诊断区域封装为默认折叠的卡片抽屉，降低主视口噪音并支持按需展开懒加载。
 主要内容：提供带语义图标、计数徽标、操作状态文案与旋转箭头的无障碍折叠按钮，以及只在展开状态下挂载的插槽主体，避免未展开时渲染大量表格节点。
 模块边界：纯交互容器组件，不发起后台分页请求，展开状态与数据加载时机完全由父级仪表盘通过 v-model:open 控制。
-->
<template>
  <section class="fr-stats-card fr-stats-disclosure" :aria-labelledby="headingId" :aria-busy="busy">
    <button
      type="button"
      class="fr-stats-disclosure-trigger"
      :aria-expanded="open"
      :aria-controls="panelId"
      @click="$emit('update:open', !open)"
    >
      <span class="fr-stats-section-heading">
        <UiIcon :name="icon" :size="16" />
        <strong :id="headingId">{{ title }}</strong>
        <span v-if="badge" class="fr-stats-pill">{{ badge }}</span>
      </span>
      <span class="fr-stats-disclosure-meta">
        <span>{{ open ? collapseLabel : expandLabel }}</span>
        <UiIcon name="chevron-down" :size="15" class="fr-stats-disclosure-chevron" />
      </span>
    </button>

    <div v-if="open" :id="panelId" class="fr-stats-disclosure-body">
      <slot />
    </div>
  </section>
</template>

<script setup lang="ts">
import UiIcon from '@/src/ui/components/UiIcon.vue'

withDefaults(defineProps<{
  open: boolean
  title: string
  headingId: string
  panelId: string
  icon?: string
  badge?: string
  expandLabel: string
  collapseLabel: string
  busy?: boolean
}>(), {
  icon: 'history',
  badge: '',
  busy: false,
})

defineEmits<{
  'update:open': [value: boolean]
}>()
</script>
