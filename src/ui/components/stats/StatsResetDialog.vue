<!--
 @file src/ui/components/stats/StatsResetDialog.vue
 文件职责：为统计清除操作提供统一的模态确认弹窗，防止误删本机统计并保证键盘焦点陷阱与失活会话隔离。
 主要内容：通过 Teleport 挂载到 body，以会话版本号绑定遮罩点击、取消、确认与 Escape/Tab 焦点循环事件，在打开时把设置页背景标记为 inert，关闭或卸载时自动恢复并把焦点还给触发按钮。
 模块边界：通用确认弹窗原语，不直接发送 browser.runtime 消息或修改存储；确认动作的异步执行与错误态由父组件回调驱动。
-->
<template>
  <Teleport to="body">
    <div v-if="open" class="fr-stats-dialog-backdrop" :onClick="actions.backdrop">
      <section
        ref="dialog"
        class="fr-stats-dialog"
        role="alertdialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        :aria-describedby="descriptionId"
        tabindex="-1"
        :onKeydown="actions.keydown"
      >
        <div class="fr-stats-dialog-head">
          <span class="fr-stats-dialog-icon" aria-hidden="true">
            <UiIcon name="alert-triangle" :size="18" />
          </span>
          <h2 :id="titleId">{{ title }}</h2>
        </div>
        <p :id="descriptionId">{{ description }}</p>
        <p v-if="error" class="fr-stats-banner fr-stats-banner--danger" role="alert">{{ error }}</p>
        <div class="fr-stats-dialog-actions">
          <button ref="cancelButton" type="button" class="fr-stats-btn" :disabled="busy" :onClick="actions.close">
            {{ cancelLabel }}
          </button>
          <button type="button" class="fr-stats-btn fr-stats-btn--danger" :disabled="busy" :onClick="actions.confirm">
            {{ busy ? busyLabel : confirmLabel }}
          </button>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import {computed, nextTick, ref, watch} from 'vue'
import UiIcon from '@/src/ui/components/UiIcon.vue'

const props = withDefaults(defineProps<{
  open: boolean
  active?: boolean
  busy?: boolean
  title: string
  description: string
  error?: string
  cancelLabel: string
  confirmLabel: string
  busyLabel: string
  titleId: string
  descriptionId: string
  sessionRevision?: number
}>(), {
  active: true,
  busy: false,
  error: '',
  sessionRevision: 0,
})

const emit = defineEmits<{
  close: []
  confirm: []
}>()

const dialog = ref<HTMLElement | null>(null)
const cancelButton = ref<HTMLButtonElement | null>(null)

function handleDialogKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    if (!props.busy) emit('close')
    return
  }
  if (event.key !== 'Tab') return
  const focusable = [...(dialog.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
  if (!focusable.length) {
    event.preventDefault()
    dialog.value?.focus()
    return
  }
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.value)) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

const actions = computed(() => {
  const revision = props.sessionRevision
  const isCurrent = () => props.active && props.open && revision === props.sessionRevision
  return {
    close: () => { if (isCurrent() && !props.busy) emit('close') },
    backdrop: (event: MouseEvent) => { if (isCurrent() && !props.busy && event.target === event.currentTarget) emit('close') },
    confirm: () => { if (isCurrent() && !props.busy) emit('confirm') },
    keydown: (event: KeyboardEvent) => { if (isCurrent()) handleDialogKeydown(event) },
  }
})

watch(() => props.open, (open) => {
  if (open) {
    const revision = props.sessionRevision
    void nextTick(() => {
      if (props.active && props.open && revision === props.sessionRevision) {
        cancelButton.value?.focus()
      }
    })
  }
}, {flush: 'post'})
</script>
