<!--
 * @file src/features/glossary/ui/GlossaryHelpTip.vue
 * 文件职责：为术语库工作区的字段标签、开关与功能入口提供可悬停、可键盘聚焦的信息提示图标，替代冗长的行内说明段落。
 * 主要内容：复用 Element Plus ElTooltip 与 15px 信息图标、24×24 交互热区及 Esc 关闭行为；在 Shadow Root 内关闭 teleport 避免污染宿主样式，视觉与设置中心 FieldHelp 保持一致。
 * 模块边界：仅展示调用方传入的本地化说明文案，不读取配置、不修改状态、不依赖其他 feature 目录。
 -->
<template>
  <ElTooltip
    ref="tooltip"
    :content="content"
    :teleported="teleported"
    trigger="hover"
    :show-after="200"
    :hide-after="400"
    :enterable="true"
    :placement="placement"
    popper-class="fluentread-glossary-tip-popper"
    @hide="onTooltipHide"
  >
    <template #content>
      <div @mouseenter="onContentEnter" @mouseleave="onContentLeave">{{ content }}</div>
    </template>
    <button
      ref="trigger"
      type="button"
      class="glossary-help-tip"
      :aria-label="label || content"
      @focus="openFromFocus"
      @blur="onTriggerBlur"
      @keydown.esc.stop="onTriggerEscape"
    >
      <UiIcon name="info" :size="15" />
    </button>
  </ElTooltip>
</template>

<script setup lang="ts">
import {ref} from 'vue';
import {ElTooltip, type TooltipInstance} from 'element-plus';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useShadowTooltip} from '@/src/ui/useShadowTooltip';

withDefaults(defineProps<{
  content: string;
  label?: string;
  placement?: 'top' | 'top-start' | 'top-end' | 'bottom' | 'bottom-start' | 'bottom-end' | 'left' | 'right';
}>(), {placement: 'top'});

const trigger = ref<HTMLButtonElement | null>(null);
const tooltip = ref<TooltipInstance>();
const {
  teleported,
  openFromFocus,
  onTriggerBlur,
  onTriggerEscape,
  onContentEnter,
  onContentLeave,
  onTooltipHide,
} = useShadowTooltip({trigger, tooltip, popperSelector: '.fluentread-glossary-tip-popper'});
</script>

<style scoped>
.glossary-help-tip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  color: var(--muted, var(--el-text-color-secondary));
  background: transparent;
  cursor: help;
  vertical-align: middle;
  transition: color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}
.glossary-help-tip:hover,
.glossary-help-tip:focus-visible {
  color: var(--brand-strong, var(--el-color-primary));
  background: var(--brand-soft, var(--el-color-primary-light-9));
}
.glossary-help-tip:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong, var(--el-color-primary)));
  outline-offset: 2px;
}
:global(.fluentread-glossary-tip-popper) {
  max-width: min(360px, calc(100vw - 32px));
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.65;
  overflow-wrap: anywhere;
  user-select: text;
  cursor: text;
}
@media (prefers-reduced-motion: reduce) {
  .glossary-help-tip { transition: none; }
}
</style>
