<!--
 * @file src/features/settings/ui/site-rules/SiteRuleBackupDialog.vue
 * 文件职责：以独立任务弹窗承载自定义规则的 JSON 编辑、示例插入、合并/替换导入、多来源导出与草稿恢复撤销，让日常规则视图保持干净清爽。
 * 主要内容：复用 Element Plus el-dialog 与统一弹窗样式，提供文件导入选择、导入模式切换、草稿校验/清空/恢复/撤销、冲突保护提示及规则编写教程入口，并在弹窗底部提供直接保存应用按钮。
 * 模块边界：不拥有持久化队列或权威配置状态，仅通过 props/emits 与 SiteAdaptationSettings 协同管理同一份草稿。
 -->
<template>
  <el-dialog
    :model-value="open"
    class="site-rule-backup-dialog"
    :title="wt('adaptation.backupTitle')"
    width="min(760px, calc(100vw - 32px))"
    align-center
    :close-on-click-modal="!saving"
    :close-on-press-escape="!saving"
    @update:model-value="emit('update:open', Boolean($event))"
  >
    <div class="rule-workspace backup-dialog-body" data-testid="site-rule-backup-dialog">
      <div class="backup-intro">
        <p class="rule-hint">{{ wt('adaptation.backupDesc') }}</p>
        <span v-if="isDirty" class="rule-badge is-warning">{{ tr('未保存') }}</span>
      </div>

      <p v-if="draftConflict" class="rule-error" role="alert">
        {{ tr('已保存规则在其他页面发生变化。草稿已保留，请先导出或复制草稿，再恢复最新配置并重新合并。') }}
      </p>

      <div
        class="backup-toolbar fr-pattern-dots"
        :class="{'is-drag-accept': dropState === 'drag-accept', 'is-drag-reject': dropState === 'drag-reject'}"
        :data-drop-state="dropState"
        @dragenter.prevent="onDropzoneEnter"
        @dragover.prevent="onDropzoneOver"
        @dragleave.prevent="onDropzoneLeave"
        @drop.prevent="onDropzoneDrop"
      >
        <FrBorderBeam :active="dropState === 'drag-accept'" radius="var(--fr-radius-md, 10px)" />
        <div class="rule-actions">
          <button type="button" :disabled="disabled" @click="emit('insert-example')">
            <UiIcon name="sparkles" :size="13" />
            <span>{{ tr('插入示例') }}</span>
          </button>
          <label class="import-mode">
            <span>{{ tr('导入方式') }}</span>
            <UiSelect
              :aria-label="tr('导入方式')"
              :model-value="importMode"
              :disabled="saving"
              @update:model-value="emit('update:importMode', String($event))"
            >
              <el-option value="merge" :label="tr('合并（同 ID 替换）')" />
              <el-option value="replace" :label="tr('替换整个草稿')" />
            </UiSelect>
          </label>
          <button type="button" :disabled="disabled" @click="fileInput?.click()">
            <UiIcon name="upload" :size="13" />
            <span>{{ tr('导入 JSON') }}</span>
          </button>
          <input ref="fileInput" hidden type="file" accept=".json,application/json" @change="emit('import-file', $event)" />
        </div>

        <div class="rule-actions export-actions">
          <button type="button" @click="emit('export-saved')">
            <UiIcon name="download" :size="13" />
            <span>{{ tr('导出已保存规则') }}</span>
          </button>
          <button v-if="canExportDraft" type="button" @click="emit('export-draft')">
            <UiIcon name="download" :size="13" />
            <span>{{ tr('导出草稿') }}</span>
          </button>
          <button type="button" @click="emit('export-builtin')">
            <UiIcon name="download" :size="13" />
            <span>{{ tr('导出内置规则') }}</span>
          </button>
        </div>
      </div>

      <div class="json-editor-section">
        <div class="json-editor-header">
          <span class="rule-field-label">
            <UiIcon name="code" :size="14" />
            <span>{{ tr('高级 JSON 编辑') }}</span>
          </span>
          <div class="rule-actions">
            <button type="button" :disabled="disabled" @click="emit('validate')">{{ tr('校验草稿') }}</button>
            <button type="button" class="rule-danger-ghost" :disabled="disabled" @click="emit('clear')">
              {{ tr('清空自定义草稿') }}
            </button>
          </div>
        </div>
        <label class="rule-field">
          <span class="sr-only">{{ tr('JSON 编辑草稿') }}</span>
          <textarea
            :value="draft"
            data-i18n-ignore
            rows="14"
            spellcheck="false"
            autocomplete="off"
            :disabled="disabled"
            :aria-label="tr('JSON 编辑草稿')"
            :aria-invalid="issues.length > 0"
            @input="emit('edit-draft', ($event.target as HTMLTextAreaElement).value)"
          />
        </label>
      </div>

      <div v-if="issues.length || status" class="backup-feedback" aria-live="polite">
        <ul v-if="issues.length" class="rule-error" role="alert">
          <li v-for="(issue, index) in issues" :key="index">
            <code data-i18n-ignore>{{ issue.path }}</code> {{ tr(issue.message) }}
          </li>
        </ul>
        <p v-else-if="status" class="rule-hint" role="status">{{ tr(status) }}</p>
      </div>

      <details class="rule-guide">
        <summary>{{ tr('如何编写规则') }}</summary>
        <p class="rule-hint">
          {{ tr('“补充识别”在通用正文中增加指定区域，“限定范围”仅翻译匹配的正文区域；所有匹配规则的保护区域共同生效，存在限定范围规则时会限制通用识别') }}
        </p>
        <p class="rule-hint">
          {{ tr('修改规则会恢复正在翻译的页面，请重新触发翻译；网址预览不验证网站当前 DOM') }}
        </p>
        <a href="https://read.thinkstu.com/guide/custom-site-rules" target="_blank" rel="noopener noreferrer">
          {{ tr('查看完整自定义教程') }}
        </a>
      </details>
    </div>

    <template #footer>
      <div class="rule-workspace backup-footer">
        <div class="rule-actions">
          <button type="button" :disabled="!isDirty || disabled" @click="emit('restore')">
            {{ tr('恢复已保存草稿') }}
          </button>
          <button v-if="canUndo" type="button" :disabled="disabled" @click="emit('undo')">
            {{ tr('撤销草稿替换') }}
          </button>
        </div>
        <div class="rule-actions">
          <button type="button" :disabled="saving" @click="emit('update:open', false)">
            {{ i18n.t('common.close') }}
          </button>
          <button
            type="button"
            class="rule-primary"
            :disabled="!isDirty || disabled || draftConflict"
            :aria-busy="saving"
            @click="emit('save')"
          >
            {{ tr(saving ? '正在保存' : '保存并应用') }}
          </button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import {ref, watch} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import UiSelect from '@/src/ui/components/UiSelect.vue';
import FrBorderBeam from '@/src/ui/components/FrBorderBeam.vue';
import {createDropzoneController, type DropzoneState} from '@/src/ui/fileDropzone';
import {useUiI18n} from '@/src/ui/i18n';
import {getSiteRulesWorkspaceMessage, type SiteRulesWorkspaceMessageKey} from '@/src/core/i18n/messages/siteRulesWorkspace';
import type {SiteRuleIssue} from '@/src/core/site-adaptation/types';

const props = defineProps<{
  open: boolean;
  draft: string;
  importMode: string;
  isDirty: boolean;
  canExportDraft: boolean;
  canUndo: boolean;
  saving: boolean;
  disabled: boolean;
  draftConflict: boolean;
  issues: readonly SiteRuleIssue[];
  status: string;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  'update:importMode': [value: string];
  'edit-draft': [value: string];
  'insert-example': [];
  'import-file': [event: Event];
  'export-saved': [];
  'export-draft': [];
  'export-builtin': [];
  validate: [];
  clear: [];
  restore: [];
  undo: [];
  save: [];
}>();

const fileInput = ref<HTMLInputElement | null>(null);
const dropzone = createDropzoneController({
  accept: '.json,application/json',
  multiple: false,
  busy: props.disabled,
});
const dropState = ref<DropzoneState>(dropzone.getState());

watch(() => props.disabled, (busy) => {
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
  const file = result.accepted[0];
  if (file && !props.disabled) {
    emit('import-file', {target: {files: [file], value: ''}} as unknown as Event);
  }
}

const i18n = useUiI18n();
const tr = i18n.translateLegacy;
const wt = (key: SiteRulesWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getSiteRulesWorkspaceMessage(i18n.language?.value, key, values);
</script>

<style scoped>
.backup-dialog-body {
  display: grid;
  gap: var(--fr-space-3, 12px);
}

.backup-intro {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.backup-intro .rule-hint {
  margin: 0;
}

.backup-toolbar {
  position: relative;
  overflow: hidden;
  display: grid;
  gap: var(--fr-space-2, 8px);
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
}
.backup-toolbar.is-drag-accept {
  border-color: var(--fr-color-brand);
  background-color: var(--fr-color-brand-soft);
}
.backup-toolbar.is-drag-reject {
  border-color: var(--fr-danger);
  background-color: var(--fr-danger-soft);
}

.import-mode {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  font-size: var(--fr-text-sm, 12px);
  color: var(--muted);
}

.import-mode .fluentread-select {
  width: 210px;
  max-width: 100%;
}

.json-editor-section {
  display: grid;
  gap: 8px;
}

.json-editor-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.json-editor-section .rule-field {
  margin: 0;
}

.json-editor-section textarea {
  font: 12px/1.65 var(--fr-font-mono);
}

.rule-guide {
  padding-top: 8px;
  border-top: 1px solid var(--line);
}

.rule-guide a {
  color: var(--brand-strong);
  font-size: var(--fr-text-sm, 12px);
}

.backup-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}
</style>
