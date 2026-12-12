<!--
  @file src/features/document-translation/ui/PdfFigureLabelsPanel.vue
  文件职责：承载 PDF 插图放大查看器右侧的译文标签列表，提供译文行原地点击校订、复制以及一键沉淀到个人校订记忆和术语库的交互面板。
  主要内容：按原始行号索引过滤出可展示的非跳过译文行，支持点击译文进入原地输入框编辑（回车提交、Esc 取消）、实时展示重绘状态与单行操作反馈，并通过纯事件把校订、存记忆和升术语请求回传给宿主。
  模块边界：本组件只管理当前插图面板的临时编辑与复制提示状态，不直接操作 IndexedDB、个人校订服务或术语库存储，也不耦合图片重绘算法。
-->
<template>
  <aside class="pdf-figure-lightbox-labels" data-testid="pdf-figure-labels-panel">
    <h3>{{ t('document.pdfFigures.labelsHeading', {count: visibleLines.length}) }}</h3>
    <p v-if="!visibleLines.length" class="pdf-figure-lightbox-empty">{{ t('document.pdfFigures.labelsEmpty') }}</p>
    <ul v-else>
      <li v-for="{line, lineIndex} in visibleLines" :key="lineIndex" :data-figure-line-index="lineIndex">
        <span class="pdf-figure-label-source" dir="auto" data-i18n-ignore>{{ line.sourceText }}</span>
        <form v-if="editingLineIndex === lineIndex" class="pdf-figure-label-editor" @submit.prevent="submitEdit(lineIndex, line.translatedText)">
          <input
            ref="editInputRef"
            v-model="draftText"
            type="text"
            class="pdf-figure-label-input"
            data-testid="pdf-figure-label-input"
            dir="auto"
            :disabled="busy"
            :aria-label="t('document.pdfFigures.editLabel')"
            @keydown.escape.stop.prevent="cancelEdit"
          />
          <div class="pdf-figure-label-editor-actions">
            <button type="submit" class="pdf-figure-label-action is-primary" data-testid="pdf-figure-label-save" :disabled="busy || !draftText.trim()">
              {{ busy ? t('document.pdfFigures.editingLabel') : t('common.save') }}
            </button>
            <button type="button" class="pdf-figure-label-action" data-testid="pdf-figure-label-cancel" :disabled="busy" @click="cancelEdit">
              {{ t('common.cancel') }}
            </button>
          </div>
        </form>
        <button
          v-else
          type="button"
          class="pdf-figure-label-target"
          :class="{'is-editable': canEdit && !busy}"
          data-testid="pdf-figure-label-target"
          dir="auto"
          data-i18n-ignore
          :disabled="!canEdit || busy"
          :title="canEdit ? t('document.pdfFigures.editLabel') : undefined"
          @click="startEdit(lineIndex, line.translatedText)"
        >
          {{ line.translatedText }}
        </button>
        <div class="pdf-figure-label-actions">
          <button
            v-if="canEdit && editingLineIndex !== lineIndex"
            type="button"
            class="pdf-figure-label-action"
            data-testid="pdf-figure-label-edit"
            :disabled="busy"
            @click="startEdit(lineIndex, line.translatedText)"
          >
            {{ t('document.pdfFigures.editLabel') }}
          </button>
          <button
            type="button"
            class="pdf-figure-label-copy"
            data-testid="pdf-figure-label-copy"
            @click="copyLine(line.translatedText, lineIndex)"
          >
            {{ copiedLineIndex === lineIndex ? t('document.pdfFigures.copied') : t('document.pdfFigures.copyLabel') }}
          </button>
          <button
            v-if="canSaveMemory"
            type="button"
            class="pdf-figure-label-action"
            data-testid="pdf-figure-label-save-memory"
            :disabled="busy"
            @click="emit('save-memory', {lineIndex})"
          >
            {{ t('document.pdfFigures.saveMemory') }}
          </button>
          <button
            v-if="canPromoteGlossary"
            type="button"
            class="pdf-figure-label-action"
            data-testid="pdf-figure-label-promote-glossary"
            :disabled="busy"
            @click="emit('promote-glossary', {lineIndex})"
          >
            {{ t('document.pdfFigures.promoteGlossary') }}
          </button>
        </div>
        <p
          v-if="lineFeedback?.[lineIndex]"
          class="pdf-figure-label-feedback"
          :class="`is-${lineFeedback[lineIndex].tone}`"
          data-testid="pdf-figure-label-feedback"
        >
          {{ lineFeedback[lineIndex].message }}
        </p>
      </li>
    </ul>
  </aside>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';
import {useUiI18n} from '@/src/ui/i18n';
import type {PdfTranslatedFigureImage} from '../core/pdfFigureImages';

export interface PdfFigureLineFeedback {
  readonly tone: 'success' | 'error';
  readonly message: string;
}

const props = withDefaults(defineProps<{
  figure: PdfTranslatedFigureImage;
  busy?: boolean;
  canEdit?: boolean;
  canSaveMemory?: boolean;
  canPromoteGlossary?: boolean;
  lineFeedback?: Readonly<Record<number, PdfFigureLineFeedback>>;
}>(), {
  busy: false,
  canEdit: true,
  canSaveMemory: false,
  canPromoteGlossary: false,
  lineFeedback: () => ({}),
});

const emit = defineEmits<{
  'edit-line': [payload: {lineIndex: number; text: string}];
  'save-memory': [payload: {lineIndex: number}];
  'promote-glossary': [payload: {lineIndex: number}];
}>();

const {t} = useUiI18n();
const editingLineIndex = ref<number | null>(null);
const draftText = ref('');
const copiedLineIndex = ref<number | null>(null);
const editInputRef = ref<HTMLInputElement[] | HTMLInputElement | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

const visibleLines = computed(() =>
  props.figure.lines
    .map((line, lineIndex) => ({line, lineIndex}))
    .filter(item => !item.line.skipped),
);

function resetTransientState(): void {
  editingLineIndex.value = null;
  draftText.value = '';
  copiedLineIndex.value = null;
  clearTimeout(copiedTimer);
  copiedTimer = undefined;
}

watch(() => props.figure.key, resetTransientState);
onBeforeUnmount(() => clearTimeout(copiedTimer));

async function startEdit(lineIndex: number, currentText: string): Promise<void> {
  if (!props.canEdit || props.busy) return;
  editingLineIndex.value = lineIndex;
  draftText.value = currentText;
  await nextTick();
  const target = Array.isArray(editInputRef.value) ? editInputRef.value[0] : editInputRef.value;
  target?.focus?.();
  target?.select?.();
}

function cancelEdit(): void {
  editingLineIndex.value = null;
  draftText.value = '';
}

function submitEdit(lineIndex: number, previousText: string): void {
  if (props.busy) return;
  const trimmed = draftText.value.trim();
  editingLineIndex.value = null;
  draftText.value = '';
  if (!trimmed || trimmed === previousText.trim()) return;
  emit('edit-line', {lineIndex, text: trimmed});
}

async function copyLine(text: string, lineIndex: number): Promise<void> {
  try {
    await navigator.clipboard?.writeText(text);
    copiedLineIndex.value = lineIndex;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copiedLineIndex.value = null;
    }, 1800);
  } catch { /* 剪贴板不可用时静默忽略 */ }
}
</script>
