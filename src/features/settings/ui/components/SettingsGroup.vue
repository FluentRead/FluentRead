<!--
@file src/features/settings/ui/components/SettingsGroup.vue
文件职责：建立设置页面的二级分组容器，用清晰的标题、说明和单层细边框区分相关配置而不重复页面级介绍。
主要内容：通过共用卡片 token 统一圆角、细边框、轻阴影与留白，标题和说明构成纵向文案区，右侧保留辅助操作插槽；分组使用中性色层级，品牌色留给选择和主操作，组内设置行保持分隔与窄屏对齐。
模块边界：本组件是无业务状态的布局壳，不解释配置、不读写 store，也不决定导航分类；具体字段及控件由调用页面和 SettingsItem 提供。
-->
<template>
  <section class="settings-group">
    <header v-if="title || description || $slots['heading-extra']" class="settings-group-heading settings-card-heading">
      <div v-if="title || description" class="settings-card-heading-copy">
        <h2 v-if="title">{{ title }}</h2>
        <p v-if="description">{{ description }}</p>
      </div>
      <slot name="heading-extra" />
    </header>
    <div class="settings-group-body">
      <slot />
    </div>
  </section>
</template>

<script setup lang="ts">
import './settings-card-heading.css'
defineProps<{
  title?: string
  description?: string
}>()
</script>

<style scoped>
.settings-group {
  --fr-sg-specular: rgba(255, 255, 255, 0.72);
  box-sizing: border-box;
  width: min(100%, 1080px);
  min-width: 0;
  margin: 0 auto var(--fr-card-gap, 20px);
  border: 1px solid var(--fr-card-border, var(--line));
  border-radius: var(--fr-card-radius, var(--fr-radius-lg, 12px));
  background: var(--fr-card-background, var(--surface));
  box-shadow: inset 0 1px 0 var(--fr-sg-specular), var(--fr-card-shadow, var(--fr-shadow-xs));
}

:global(:root.dark) .settings-group {
  --fr-sg-specular: rgba(255, 255, 255, 0.08);
}

.settings-group + .settings-group {
  margin-top: var(--fr-space-6, 24px);
}

.settings-group-heading {
  position: relative;
  margin: 0;
  padding: calc(var(--fr-card-heading-padding-block, 16px) + 4px) var(--fr-card-padding-inline, 20px) calc(var(--fr-card-heading-padding-block, 16px) - 4px);
  border-bottom: 0;
  border-radius: calc(var(--fr-card-radius, var(--fr-radius-lg, 12px)) - 1px) calc(var(--fr-card-radius, var(--fr-radius-lg, 12px)) - 1px) 0 0;
  background: transparent;
}

.settings-group-heading::after {
  content: '';
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  height: 1px;
  background: var(--fr-border-subtle, var(--line));
  pointer-events: none;
}

.settings-group-body {
  overflow: clip;
  border-radius: calc(var(--fr-card-radius, var(--fr-radius-lg, 12px)) - 1px);
  background: transparent;
}

.settings-group-heading + .settings-group-body {
  border-top-left-radius: 0;
  border-top-right-radius: 0;
}

.settings-group-body :deep(.el-row) {
  min-height: 60px !important;
  margin: 0 !important;
  padding: var(--fr-settings-row-padding-block, 14px) var(--fr-card-padding-inline, 20px) !important;
  border: 0 !important;
  border-radius: 0 !important;
  background: transparent !important;
  box-shadow: none !important;
}

.settings-group-body :deep(:is(.settings-item, .el-row):first-child) {
  padding-top: calc(var(--fr-settings-row-padding-block, 14px) + 4px);
}

.settings-group-body :deep(:is(.settings-item, .el-row):last-child) {
  padding-bottom: calc(var(--fr-settings-row-padding-block, 14px) + 4px);
}

.settings-group-body :deep(:is(.settings-item, .el-row) + :is(.settings-item, .el-row)) {
  position: relative;
  border-top: 0 !important;
}

.settings-group-body :deep(:is(.settings-item, .el-row) + :is(.settings-item, .el-row))::before {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
  height: 1px;
  background: var(--fr-border-subtle, var(--line));
  pointer-events: none;
}

.settings-group-body :deep(.el-row:hover) {
  background: transparent !important;
  transform: none !important;
}

@media (forced-colors: active) {
  .settings-group {
    border: 1px solid CanvasText;
    box-shadow: none;
  }
  .settings-group-heading::after,
  .settings-group-body :deep(:is(.settings-item, .el-row) + :is(.settings-item, .el-row))::before {
    background: CanvasText;
  }
}
</style>
