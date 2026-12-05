<!--
 * @file src/ui/components/LearningToolbar.vue
 * 文件职责：为学习中心四个栏目提供统一的单行响应式工具栏布局容器，保持搜索、筛选与操作区节奏一致。
 * 主要内容：通过 search、filters 与 actions 三个具名插槽组织水平排列控件，宽屏对齐为单行紧凑条，窄屏自动折行并保持输入框可读宽度，避免各面板重复编写布局样式。
 * 模块边界：纯布局原语组件，不持有搜索值、筛选条件或业务事件，所有表单控件与按钮交互均由调用方管理。
 -->
<template>
  <section class="fr-learning-toolbar" :aria-label="label || undefined">
    <div v-if="$slots.search" class="fr-learning-toolbar-search">
      <slot name="search" />
    </div>
    <div v-if="$slots.filters" class="fr-learning-toolbar-filters">
      <slot name="filters" />
    </div>
    <div v-if="$slots.actions" class="fr-learning-toolbar-actions">
      <slot name="actions" />
    </div>
  </section>
</template>

<script setup lang="ts">
defineProps<{label?: string}>()
</script>

<style scoped>
.fr-learning-toolbar {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2, 8px);
  min-width: 0;
}

.fr-learning-toolbar-search {
  display: flex;
  align-items: center;
  flex: 1 1 200px;
  min-width: 0;
}

.fr-learning-toolbar-filters {
  display: flex;
  align-items: center;
  flex: 0 1 auto;
  gap: 6px;
  min-width: 0;
}

.fr-learning-toolbar-actions {
  display: flex;
  align-items: center;
  flex: none;
  gap: 6px;
  margin-inline-start: auto;
}

@media (max-width: 640px) {
  .fr-learning-toolbar {
    flex-wrap: wrap;
  }

  .fr-learning-toolbar-search {
    flex: 1 1 100%;
  }

  .fr-learning-toolbar-filters {
    flex: 1 1 auto;
    flex-wrap: wrap;
  }
}
</style>
