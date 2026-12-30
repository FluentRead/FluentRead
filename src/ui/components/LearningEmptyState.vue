<!--
 * @file src/ui/components/LearningEmptyState.vue
 * 文件职责：为学习中心各栏目提供视觉统一的空态和无匹配结果展示容器，消除各标签页风格割裂。
 * 主要内容：居中展示品牌柔和圆角图标徽章、清晰标题、简洁说明文案以及可选的操作插槽，支持默认与紧凑两种垂直留白密度，完全遵循共享设计令牌与亮暗主题对比度。
 * 模块边界：纯声明式展示组件，不持有业务状态、不读取存储或触发导航，具体操作按钮由调用方通过默认插槽传入。
 -->
<template>
  <section class="fr-learning-empty fr-pattern-dots" :class="{'is-compact': compact}">
    <span class="fr-learning-empty-badge" aria-hidden="true">
      <slot name="icon">
        <UiIcon :name="icon" :size="iconSize" />
      </slot>
    </span>
    <h3 class="fr-learning-empty-title">{{ title }}</h3>
    <p v-if="description" class="fr-learning-empty-description">{{ description }}</p>
    <div v-if="$slots.default" class="fr-learning-empty-actions">
      <slot />
    </div>
  </section>
</template>

<script setup lang="ts">
import '@/src/ui/styles/magic-craft.css'
import UiIcon from './UiIcon.vue'

withDefaults(defineProps<{
  icon?: string
  iconSize?: number
  title: string
  description?: string
  compact?: boolean
}>(), {
  icon: 'book',
  iconSize: 24,
  description: '',
  compact: false,
})
</script>

<style scoped>
.fr-learning-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--fr-space-2, 8px);
  min-height: 220px;
  padding: var(--fr-space-8, 32px) var(--fr-space-5, 20px);
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface);
  text-align: center;
  color: var(--muted);
}

.fr-learning-empty.is-compact {
  min-height: 156px;
  padding: var(--fr-space-6, 24px) var(--fr-space-4, 16px);
}

.fr-learning-empty-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  margin-bottom: var(--fr-space-1, 4px);
  border-radius: var(--fr-radius-lg, 12px);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
}

.fr-learning-empty-title {
  margin: 0;
  color: var(--ink);
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
  line-height: 1.45;
}

.fr-learning-empty-description {
  margin: 0;
  max-width: 420px;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.65;
}

.fr-learning-empty-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: var(--fr-space-2, 8px);
  margin-top: var(--fr-space-2, 8px);
}
@media (forced-colors: active) {
  .fr-learning-empty {
    background-image: none;
  }
}
</style>
