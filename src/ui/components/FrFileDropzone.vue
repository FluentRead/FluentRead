<!--
 * @file src/ui/components/FrFileDropzone.vue
 * 文件职责：提供可复用的无障碍文件拖拽上传区域组件，支持类型校验反馈、键盘唤起文件选择与拖放接收态光束边框。
 * 主要内容：集成 src/ui/fileDropzone.ts 状态机与 FrBorderBeam，处理嵌套 dragenter/dragleave、文件接收与拒绝事件派发（files / reject / state-change），支持 role="button" 与 Enter/Space 触发、插槽定制及完整四维无障碍样式（焦点环、降动效、高对比、粗指针）。
 * 模块边界：仅负责文件选择与拖拽交互采集，不读取文件内容或执行导入解析逻辑；业务回调由调用方监听事件处理。
 -->
<template>
  <div
    class="fr-file-dropzone"
    :class="[`is-${state}`, { 'is-disabled': disabled }]"
    role="button"
    :tabindex="disabled ? -1 : 0"
    :aria-disabled="disabled ? 'true' : undefined"
    :aria-busy="busy ? 'true' : undefined"
    :data-state="state"
    @click="openPicker"
    @keydown.enter.prevent="openPicker"
    @keydown.space.prevent="openPicker"
    @dragenter.prevent="onDragEnter"
    @dragover.prevent="onDragOver"
    @dragleave="onDragLeave"
    @drop.prevent="onDrop"
  >
    <FrBorderBeam :active="state === 'drag-accept' && !disabled" tone="brand" />
    <input
      ref="inputEl"
      class="fr-file-dropzone-input"
      type="file"
      :accept="accept"
      :multiple="multiple"
      :disabled="disabled || busy"
      tabindex="-1"
      aria-hidden="true"
      @click.stop
      @change="onInputChange"
    >
    <slot :state="state" :open="openPicker">
      <div class="fr-file-dropzone-body">
        <span class="fr-file-dropzone-message">{{ displayMessage }}</span>
        <span class="fr-file-dropzone-action">{{ resolvedBrowseLabel }}</span>
      </div>
    </slot>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  createDropzoneController,
  validateFiles,
  type DropzoneState,
} from '@/src/ui/fileDropzone';
import { useUiI18n } from '@/src/ui/i18n/useUiI18n';
import FrBorderBeam from './FrBorderBeam.vue';

const props = withDefaults(defineProps<{
  accept?: string;
  multiple?: boolean;
  disabled?: boolean;
  busy?: boolean;
  hint?: string;
  browseLabel?: string;
  dragAcceptLabel?: string;
  dragRejectLabel?: string;
}>(), {
  multiple: false,
  disabled: false,
  busy: false,
});

const emit = defineEmits<{
  files: [files: File[]];
  reject: [files: File[]];
  'state-change': [state: DropzoneState];
}>();

const { t } = useUiI18n();
const inputEl = ref<HTMLInputElement | null>(null);
const controller = createDropzoneController({
  accept: props.accept,
  multiple: props.multiple,
  busy: props.busy,
});
const state = ref<DropzoneState>(controller.getState());

const syncState = (next: DropzoneState) => {
  if (state.value !== next) {
    state.value = next;
    emit('state-change', next);
  }
};

watch(() => props.accept, (next) => controller.setAccept(next));
watch(() => props.multiple, (next) => controller.setMultiple(next));
watch(() => props.busy, (next) => {
  controller.setBusy(next);
  syncState(controller.getState());
});

const resolvedBrowseLabel = computed(() => props.browseLabel ?? t('uiCraft.dropzone.browseButton'));

const displayMessage = computed(() => {
  if (state.value === 'drag-accept') return props.dragAcceptLabel ?? t('uiCraft.dropzone.dragAccept');
  if (state.value === 'drag-reject' || state.value === 'error') {
    return props.dragRejectLabel ?? t('uiCraft.dropzone.dragReject');
  }
  return props.hint ?? t('uiCraft.dropzone.backupHint');
});

const openPicker = () => {
  if (props.disabled || props.busy) return;
  inputEl.value?.click();
};

const emitValidation = (accepted: File[], rejected: File[]) => {
  if (accepted.length > 0) emit('files', accepted);
  if (rejected.length > 0) emit('reject', rejected);
};

const onDragEnter = (event: DragEvent) => {
  if (props.disabled) return;
  syncState(controller.handleDragEnter(event));
};

const onDragOver = (event: DragEvent) => {
  if (props.disabled) return;
  syncState(controller.handleDragOver(event));
};

const onDragLeave = () => {
  if (props.disabled) return;
  syncState(controller.handleDragLeave());
};

const onDrop = (event: DragEvent) => {
  if (props.disabled) return;
  const { state: next, result } = controller.handleDrop(event);
  syncState(next);
  emitValidation(result.accepted, result.rejected);
};

const onInputChange = (event: Event) => {
  const target = event.target as HTMLInputElement;
  const fileList = target.files;
  if (!fileList || fileList.length === 0) return;
  const result = validateFiles(fileList, props.accept, props.multiple);
  controller.setError(result.accepted.length === 0 && result.rejected.length > 0);
  syncState(controller.getState());
  emitValidation(result.accepted, result.rejected);
  target.value = '';
};
</script>

<style scoped>
.fr-file-dropzone {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 84px;
  padding: var(--fr-space-4, 16px) var(--fr-space-5, 20px);
  border: 1.5px dashed var(--fr-color-line-strong);
  border-radius: var(--fr-radius-lg, 12px);
  background-color: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  cursor: pointer;
  transition:
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-file-dropzone:hover:not(.is-disabled) {
  background-color: var(--fr-color-surface-hover);
  border-color: var(--fr-color-brand-border);
}

.fr-file-dropzone.is-drag-accept {
  border-color: var(--fr-color-brand);
  background-color: var(--fr-color-brand-soft);
}

.fr-file-dropzone.is-drag-reject,
.fr-file-dropzone.is-error {
  border-color: var(--fr-danger);
  background-color: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.fr-file-dropzone.is-busy {
  opacity: 0.72;
  cursor: progress;
}

.fr-file-dropzone.is-disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.fr-file-dropzone:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
  outline-offset: -3px;
}

.fr-file-dropzone-input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  pointer-events: none;
}

.fr-file-dropzone-body {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--fr-space-2, 8px);
  text-align: center;
}

.fr-file-dropzone-message {
  font-size: var(--fr-text-sm, 12px);
  line-height: var(--fr-leading-ui, 1.45);
  font-weight: 500;
}

.fr-file-dropzone-action {
  display: inline-flex;
  align-items: center;
  padding: 5px 12px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm, 8px);
  background-color: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
}

@media (any-pointer: coarse) {
  .fr-file-dropzone {
    min-height: 96px;
  }
  .fr-file-dropzone-action {
    min-height: 44px;
    padding-inline: 16px;
  }
}

@media (forced-colors: active) {
  .fr-file-dropzone {
    border-color: CanvasText;
    background-color: Canvas;
    color: CanvasText;
  }
  .fr-file-dropzone.is-drag-accept {
    border-color: Highlight;
  }
  .fr-file-dropzone-action {
    border-color: ButtonText;
    background-color: ButtonFace;
    color: ButtonText;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-file-dropzone {
    transition: none;
  }
}

:root[data-reduced-motion="true"] .fr-file-dropzone,
:host([data-reduced-motion="true"]) .fr-file-dropzone {
  transition: none;
}
</style>
