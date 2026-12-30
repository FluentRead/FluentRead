<!--
 * @file src/features/settings/ui/components/SecretInput.vue
 * 文件职责：为 API Key、Token、AppSecret、配对码等非账户密码凭据提供统一掩码输入，避免浏览器密码管理器弹出“保存密码”或跨服务误自动填充。
 * 主要内容：始终以 type="text" 渲染并结合 CSS -webkit-text-security 实现默认圆点遮掩，通过 suffix 按钮切换明文与遮掩态；固定保留 autocomplete="off"、spellcheck="false"、autocapitalize="off"、autocorrect="off" 及第三方密码管理器忽略属性，防止普通文本框被写入表单历史或发送到云端拼写检查；上下文 resetKey 变化、外部 modelValue 替换或 KeepAlive 失活时自动回到遮掩态。
 * 模块边界：本组件仅管理局部显隐状态并透传输入属性与 prefix 插槽，不保存配置、不做凭据校验，也不适用于真正需要浏览器密码管理器托管的账户密码或 E2EE 加密口令。
 -->
<template>
  <ElInput
    v-bind="inputAttrs"
    class="fr-secret-input"
    :class="{ 'is-masked': !visible }"
    :model-value="props.modelValue"
    :disabled="disabled"
    type="text"
    :show-password="false"
    autocomplete="off"
    :spellcheck="false"
    autocapitalize="off"
    autocorrect="off"
    data-secret-input
    :data-secret-masked="visible ? 'false' : 'true'"
    data-1p-ignore="true"
    data-lpignore="true"
    data-bwignore="true"
    :onUpdate:modelValue="handleModelValueUpdate"
  >
    <template v-if="$slots.prefix" #prefix><slot name="prefix" /></template>
    <template #suffix>
      <button
        type="button"
        class="fr-secret-input-toggle fr-tactile-press"
        data-secret-input-toggle
        :disabled="disabled"
        :aria-label="toggleLabel"
        :title="toggleLabel"
        @mousedown.prevent
        @click="toggle"
      >
        <FrMorphIcon name="eye" :active="visible" :size="16" />
      </button>
    </template>
  </ElInput>
</template>

<script setup lang="ts">
import {computed, onDeactivated, ref, useAttrs, watch} from 'vue'
import {ElInput} from 'element-plus'
import FrMorphIcon from '@/src/ui/components/FrMorphIcon.vue'
import {useUiI18n} from '@/src/ui/i18n'

defineOptions({inheritAttrs: false})
const props = withDefaults(defineProps<{
  modelValue?: string
  disabled?: boolean
  resetKey?: unknown
  showLabel?: string
  hideLabel?: string
}>(), {
  modelValue: '',
  disabled: false,
})

const attrs = useAttrs()
const {t} = useUiI18n()
const visible = ref(false)
let lastEmittedValue: string | undefined

const inputAttrs = computed(() => {
  const {'onUpdate:modelValue': _ignored, ...rest} = attrs
  return rest
})

// 按当前渲染帧绑定父级更新回调，保留 useSettingsActionContext 的陈旧闭包拦截语义。
const handleModelValueUpdate = computed(() => {
  const handler = attrs['onUpdate:modelValue']
  if (typeof handler !== 'function') return undefined
  return (value: string) => {
    lastEmittedValue = value
    handler(value)
  }
})

const toggleLabel = computed(() => visible.value
  ? (props.hideLabel || t('settings.services.keys.hideValue'))
  : (props.showLabel || t('settings.services.keys.showValue')))

function remask(): void {
  visible.value = false
  lastEmittedValue = undefined
}

watch(() => props.modelValue, next => {
  if (next === lastEmittedValue) {
    lastEmittedValue = undefined
    return
  }
  remask()
})

watch(() => props.resetKey, remask)

watch(() => props.disabled, disabled => {
  if (disabled) remask()
})

onDeactivated(remask)

function toggle(): void {
  if (props.disabled) return
  visible.value = !visible.value
}
</script>

<style scoped>
.fr-secret-input.is-masked :deep(.el-input__inner) {
  -webkit-text-security: disc;
}

.fr-secret-input.is-masked :deep(.el-input__inner::placeholder),
.fr-secret-input:not(.is-masked) :deep(.el-input__inner) {
  -webkit-text-security: none;
}

.fr-secret-input-toggle {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  transition:
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-micro, 90ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-secret-input-toggle:hover:not(:disabled) {
  color: var(--ink);
  background: color-mix(in srgb, currentColor 8%, transparent);
}

.fr-secret-input-toggle:active:not(:disabled) {
  transform: scale(0.95);
}

.fr-secret-input-toggle:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 1px;
}

.fr-secret-input-toggle:disabled {
  opacity: .45;
  cursor: not-allowed;
}

@media (prefers-reduced-motion: reduce) {
  .fr-secret-input-toggle {
    transition: none;
  }
  .fr-secret-input-toggle:active:not(:disabled) {
    transform: none;
  }
}

:root[data-reduced-motion="true"] .fr-secret-input-toggle,
:host([data-reduced-motion="true"]) .fr-secret-input-toggle {
  transition: none;
}

:root[data-reduced-motion="true"] .fr-secret-input-toggle:active:not(:disabled),
:host([data-reduced-motion="true"]) .fr-secret-input-toggle:active:not(:disabled) {
  transform: none;
}

@media (forced-colors: active) {
  .fr-secret-input-toggle {
    color: ButtonText;
  }

  .fr-secret-input-toggle:focus-visible {
    outline: 2px solid Highlight;
  }
}

@media (any-pointer: coarse) {
  .fr-secret-input-toggle::after {
    content: '';
    position: absolute;
    inset: -10px;
  }
}
</style>
