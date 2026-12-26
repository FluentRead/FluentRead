<!--
 * @file src/ui/components/IconActionButton.vue
 * 文件职责：为学习中心及扩展设置面板提供统一的紧凑图标操作按钮，内置悬停与键盘聚焦提示以替代冗长文字按钮。
 * 主要内容：封装 28px/30px 方形图标按钮、Element Plus ElTooltip 延迟提示、subtle/active/brand/danger 四种语义变体、加载态旋转指示、ShadowRoot 宿主页防漂移与无障碍 aria 标签；在无样式计算能力的最小 DOM 环境下优雅回退原生 title 提示。
 * 模块边界：无业务语义的通用展示交互原语，不访问配置存储、不发起网络请求或直接修改数据，点击动作交由父组件响应。
 -->
<template>
  <component
    :is="tooltipComponent"
    :content="tooltipText"
    :disabled="!tooltipText"
    :persistent="false"
    :show-after="showAfter"
    :placement="placement"
    :teleported="teleported"
    :trigger="['hover', 'focus']"
    popper-class="fr-icon-action-tooltip"
  >
    <span class="fr-icon-action-host">
      <button
        ref="buttonElement"
        v-bind="$attrs"
        type="button"
        class="fr-icon-action"
        :class="[`is-${variant}`, `is-${size}`, {'is-loading': loading}]"
        :aria-label="label"
        :aria-pressed="pressed"
        :aria-busy="loading ? 'true' : undefined"
        :title="useFloatingTooltip ? undefined : (tooltipText || undefined)"
        :disabled="disabled || loading"
        @click="emit('click', $event)"
      >
        <span v-if="loading" class="fr-icon-action-spinner" aria-hidden="true" />
        <UiIcon v-else :name="icon" :size="iconSize" />
      </button>
    </span>
  </component>
</template>

<script setup lang="ts">
import {computed, onMounted, ref, type FunctionalComponent} from 'vue'
import {ElTooltip} from 'element-plus'
import UiIcon from './UiIcon.vue'

export type IconActionVariant = 'subtle' | 'danger' | 'active' | 'brand'
export type IconActionSize = 'sm' | 'md'
export type IconActionPlacement =
  | 'top'
  | 'top-start'
  | 'top-end'
  | 'bottom'
  | 'bottom-start'
  | 'bottom-end'
  | 'left'
  | 'right'

const PassThrough: FunctionalComponent = (_props, {slots}) => slots.default?.()

defineOptions({inheritAttrs: false})

const props = withDefaults(defineProps<{
  icon: string
  label: string
  tooltip?: string
  variant?: IconActionVariant
  size?: IconActionSize
  iconSize?: number
  disabled?: boolean
  loading?: boolean
  pressed?: boolean
  placement?: IconActionPlacement
  showAfter?: number
}>(), {
  variant: 'subtle',
  size: 'md',
  iconSize: 15,
  disabled: false,
  loading: false,
  placement: 'top',
  showAfter: 250,
})

const emit = defineEmits<{click: [event: MouseEvent]}>()

const useFloatingTooltip = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
const tooltipComponent = useFloatingTooltip ? ElTooltip : PassThrough
const buttonElement = ref<HTMLButtonElement | null>(null)
const teleported = ref(false)
const tooltipText = computed(() => props.tooltip ?? props.label)

onMounted(() => {
  const root = buttonElement.value?.getRootNode() as {host?: unknown} | undefined
  teleported.value = useFloatingTooltip && !root?.host
})
</script>

<style scoped>
.fr-icon-action-host {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.fr-icon-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  box-sizing: border-box;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-sm, 8px);
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  transition:
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease);
}

.fr-icon-action:active:not(:disabled) {
  transform: scale(0.96);
}

.fr-icon-action.is-sm { width: 28px; height: 28px; }
.fr-icon-action.is-md { width: 30px; height: 30px; }

.fr-icon-action.is-subtle:hover:not(:disabled) {
  color: var(--ink);
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.fr-icon-action.is-active {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
}

.fr-icon-action.is-active:hover:not(:disabled) {
  background: var(--fr-color-brand-soft-strong, var(--brand-soft));
}

.fr-icon-action.is-brand {
  color: var(--brand-strong);
  border-color: var(--fr-color-brand-border, var(--line));
  background: var(--surface);
}

.fr-icon-action.is-brand:hover:not(:disabled) {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
}

.fr-icon-action.is-danger:hover:not(:disabled) {
  color: var(--fr-danger);
  background: var(--fr-danger-soft);
}

.fr-icon-action:disabled {
  opacity: .5;
  cursor: not-allowed;
}

.fr-icon-action.is-loading {
  cursor: wait;
}

.fr-icon-action:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.fr-icon-action-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid color-mix(in srgb, currentColor 28%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: fr-icon-action-spin .7s linear infinite;
}

@keyframes fr-icon-action-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .fr-icon-action { transition: none; }
  .fr-icon-action-spinner { animation: none; }
}

:root[data-reduced-motion="true"] .fr-icon-action { transition: none; }
:root[data-reduced-motion="true"] .fr-icon-action-spinner { animation: none; }
</style>
