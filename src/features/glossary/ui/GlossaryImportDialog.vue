<!--
 * @file src/features/glossary/ui/GlossaryImportDialog.vue
 * 文件职责：提供本地文件与文本粘贴双模式的术语库导入弹窗，先预览三条样本并完成格式、警告与容量校验后再显式确认导入。
 * 主要内容：采用双来源选择卡、行内格式切换条、文件拖放/选择区与结构化预览结果；保留文件与粘贴独立草稿，支持大词表按需展开完整清单和错误原地重试。
 * 模块边界：所有解析、文件读取状态与保存动作由父级 composable 驱动，本组件只负责界面呈现与事件派发。
 -->
<template>
  <el-dialog
    :model-value="open"
    :title="t('glossary.import')"
    width="min(600px, calc(100vw - 28px))"
    top="8vh"
    :close-on-click-modal="false"
    class="glossary-import-dialog"
    @update:model-value="$emit('update:open', Boolean($event))"
  >
    <div class="fluentread-glossary glossary-import-body" data-i18n-ignore>
      <fieldset class="glossary-import-methods" :disabled="busy">
        <legend class="glossary-visually-hidden">{{ t('glossary.import') }}</legend>
        <label
          v-for="method in (['file', 'text'] as const)"
          :key="method"
          :data-selected="importMethod === method"
        >
          <UiIcon :name="method === 'file' ? 'upload' : 'pen'" :size="17" />
          <span>{{ t(method === 'file' ? 'glossary.file' : 'glossary.importPaste') }}</span>
          <input
            type="radio"
            name="glossary-import-method"
            :value="method"
            :checked="importMethod === method"
            @change="$emit('change-method', method)"
          />
        </label>
      </fieldset>

      <div
        v-if="importMethod === 'file'"
        class="glossary-import-file fr-pattern-dots"
        :class="{'has-file': importFileName && !readingImportFile, 'is-drag-accept': dropState === 'drag-accept', 'is-drag-reject': dropState === 'drag-reject'}"
        :data-drop-state="dropState"
        :aria-busy="readingImportFile"
        @dragenter.prevent="onDropzoneEnter"
        @dragover.prevent="onDropzoneOver"
        @dragleave.prevent="onDropzoneLeave"
        @drop.prevent="onDropzoneDrop"
      >
        <FrBorderBeam :active="dropState === 'drag-accept'" radius="inherit" />
        <input
          ref="importFileInput"
          class="glossary-visually-hidden"
          type="file"
          tabindex="-1"
          :aria-label="t('glossary.file')"
          :accept="GLOSSARY_ACCEPT"
          @change="$emit('read-file', $event)"
        />
        <UiIcon name="file-text" :size="26" />
        <strong v-if="importFileName">{{ importFileName }}</strong>
        <span v-else>{{ dropState === 'drag-reject' ? t('uiCraft.dropzone.dragReject') : dropState === 'drag-accept' ? t('uiCraft.dropzone.dragAccept') : ws('importDropHint') }}</span>
        <button type="button" :disabled="busy || readingImportFile" @click.stop="importFileInput?.click()">
          {{ t(readingImportFile ? 'glossary.importReading' : importFileName ? 'glossary.importReplace' : 'glossary.importChoose') }}
        </button>
      </div>

      <label v-else class="glossary-field glossary-import-paste">
        <span class="glossary-field-label">{{ t('glossary.importPaste') }}</span>
        <textarea
          :value="importText"
          rows="5"
          spellcheck="false"
          placeholder="source,target,tgt_lng&#10;large language model,大语言模型,zh-Hans"
          @input="$emit('update:importText', ($event.target as HTMLTextAreaElement).value); $emit('invalidate-file')"
        />
      </label>

      <div class="glossary-import-format-bar">
        <span class="glossary-format-label">{{ t('glossary.format') }}</span>
        <ElSelect
          class="glossary-select glossary-format-select"
          :model-value="importFormat"
          :aria-label="t('glossary.format')"
          @update:model-value="$emit('update:importFormat', $event as GlossaryImportFormat); $emit('invalidate-file')"
        >
          <ElOption value="csv" label="CSV" />
          <ElOption value="tsv" label="TSV" />
          <ElOption value="json" label="JSON" />
          <ElOption value="tbx" label="TBX" />
        </ElSelect>
      </div>

      <p v-if="fileError" class="glossary-error glossary-import-notice" role="alert">{{ fileError }}</p>
      <p v-if="importSaveError" class="glossary-error glossary-import-notice" role="alert">{{ importSaveError }}</p>

      <section v-if="importText.trim()" class="glossary-import-review">
        <h3>{{ t('glossary.importReview') }}</h3>
        <p class="glossary-help" role="status">
          {{ t('glossary.importSummary', {total: importPreview.totalEntries, accepted: importPreview.acceptedEntries, libraries: importPreview.libraries.length}) }}
        </p>
        <div v-if="importErrors.length" class="glossary-import-notice glossary-error" role="alert">
          <p v-for="(message, index) in importErrors" :key="index">{{ message }}</p>
        </div>
        <table v-if="importSample.length" class="glossary-import-sample">
          <thead>
            <tr>
              <th>{{ t('glossary.source') }}</th>
              <th>{{ t('glossary.target') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(entry, index) in importSample" :key="index">
              <td>{{ entry.source }}</td>
              <td>{{ entry.target || t('glossary.keepOriginal') }}</td>
            </tr>
          </tbody>
        </table>
        <div v-if="importPreview.acceptedEntries > 3" class="glossary-import-expand">
          <button
            type="button"
            class="glossary-disclosure-trigger"
            :aria-expanded="fullPreviewOpen"
            @click="fullPreviewOpen = !fullPreviewOpen"
          >
            <span>{{ t('glossary.importMore') }}</span>
            <UiIcon name="chevron-down" :size="14" class="glossary-disclosure-chevron" :class="{'is-open': fullPreviewOpen}" />
          </button>
          <div v-if="fullPreviewOpen" class="glossary-import-full-list">
            <div v-for="library in importPreview.libraries" :key="library.id" class="glossary-import-group">
              <strong>{{ library.name }} · {{ t('glossary.entryCount', {count: library.entries.length}) }}</strong>
              <p v-for="entry in library.entries" :key="entry.id">
                {{ entry.source }} → {{ entry.target || t('glossary.keepOriginal') }}
              </p>
            </div>
          </div>
        </div>
        <div v-if="importPreview.warnings.length" class="glossary-import-notice glossary-warning">
          <p v-for="(message, index) in importPreview.warnings" :key="index">{{ message }}</p>
          <label class="glossary-check">
            <input
              :checked="acceptWarnings"
              type="checkbox"
              @change="$emit('update:acceptWarnings', ($event.target as HTMLInputElement).checked)"
            />
            <span>{{ t('glossary.acceptWarnings') }}</span>
          </label>
        </div>
      </section>
    </div>

    <template #footer>
      <div class="fluentread-glossary glossary-import-footer" data-i18n-ignore>
        <p class="glossary-help">{{ t('glossary.importPreserves') }}</p>
        <div class="glossary-actions">
          <button type="button" @click="$emit('update:open', false)">{{ t('common.cancel') }}</button>
          <button
            type="button"
            class="primary"
            :disabled="!canImport || busy || readingImportFile"
            @click="$emit('confirm')"
          >
            {{ t('glossary.confirmImport') }}
          </button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import {ref, watch} from 'vue';
import {ElOption} from 'element-plus';
import 'element-plus/es/components/select/style/css';
import ElSelect from '@/src/ui/components/UiSelect.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import FrBorderBeam from '@/src/ui/components/FrBorderBeam.vue';
import {createDropzoneController, type DropzoneState} from '@/src/ui/fileDropzone';
import type {GlossaryEntry, GlossaryImportFormat} from '@/src/core/glossary';
import type {GlossaryImportPreview} from '@/src/core/glossary/transfer';
import {getGlossaryWorkspaceMessage, type GlossaryWorkspaceMessageKey} from '@/src/core/i18n/messages/glossaryWorkspace';
import {useUiI18n} from '@/src/ui/i18n';

const props = defineProps<{
  open: boolean;
  busy: boolean;
  importMethod: 'file' | 'text';
  importFileName: string;
  readingImportFile: boolean;
  importText: string;
  importFormat: GlossaryImportFormat;
  acceptWarnings: boolean;
  fileError: string;
  importSaveError: string;
  importPreview: GlossaryImportPreview;
  importSample: readonly GlossaryEntry[];
  importErrors: readonly string[];
  canImport: boolean;
}>();

const emit = defineEmits<{
  'update:open': [open: boolean];
  'update:importText': [text: string];
  'update:importFormat': [format: GlossaryImportFormat];
  'update:acceptWarnings': [accepted: boolean];
  'change-method': [method: 'file' | 'text'];
  'read-file': [event: Event];
  'invalidate-file': [];
  confirm: [];
}>();

const GLOSSARY_ACCEPT = '.csv,.tsv,.json,.tbx,.xml,text/csv,text/tab-separated-values,application/json,application/x-tbx+xml,application/xml,text/xml';
const {t, language} = useUiI18n();
const ws = (key: GlossaryWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getGlossaryWorkspaceMessage(language.value, key, values);

const importFileInput = ref<HTMLInputElement>();
const fullPreviewOpen = ref(false);
const dropzone = createDropzoneController({
  accept: GLOSSARY_ACCEPT,
  multiple: false,
  busy: props.busy || props.readingImportFile,
});
const dropState = ref<DropzoneState>(dropzone.getState());

watch(() => props.busy || props.readingImportFile, (busy) => {
  dropzone.setBusy(busy);
  dropState.value = dropzone.getState();
});

function onDropzoneEnter(event: DragEvent): void {
  const next = dropzone.handleDragEnter(event);
  dropState.value = event.dataTransfer ? next : 'drag-accept';
}

function onDropzoneOver(event: DragEvent): void {
  const next = dropzone.handleDragOver(event);
  dropState.value = event.dataTransfer ? next : 'drag-accept';
}

function onDropzoneLeave(): void {
  dropState.value = dropzone.handleDragLeave();
}

function onDropzoneDrop(event: DragEvent): void {
  const {state, result} = dropzone.handleDrop(event);
  dropState.value = state;
  const file = result.accepted[0] ?? event.dataTransfer?.files?.[0];
  if (file && !props.busy && !props.readingImportFile) {
    emit('read-file', {target: {files: [file], value: ''}} as unknown as Event);
  }
}
</script>

<style scoped>
.glossary-import-file {
  position: relative;
  overflow: hidden;
}
.glossary-import-file.is-drag-accept {
  border-color: var(--fr-color-brand);
  background-color: var(--fr-color-brand-soft);
}
.glossary-import-file.is-drag-reject {
  border-color: var(--fr-danger);
  background-color: var(--fr-danger-soft);
  color: var(--fr-danger);
}
</style>
