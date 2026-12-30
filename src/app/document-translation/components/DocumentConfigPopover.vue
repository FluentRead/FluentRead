<!--
 @file src/app/document-translation/components/DocumentConfigPopover.vue
 文件职责：提供零 Element Plus 依赖的锚定式 Meso 文档翻译配置弹层，供首页 DocumentLanding 与工作台 WorkspaceTopbar 共同复用。
 主要内容：使用 UiSelectLite 承接源语言、目标语言、翻译服务与模型选择，提供批量翻译、PDF 插图翻译、文档级 AI 上下文覆盖开关，通过 #glossary 与 #extra 插槽承接术语库选择器和 PDF 范围/重识扩展；支持视口钳制定位、外部指针关闭、捕获阶段 Escape 关闭并归还焦点，以及完整的亮暗主题、高对比度、触屏命中区与减少动效契约。
 模块边界：纯受控交互弹层，不直接读写浏览器持久化或发起翻译请求，所有修改经由显式 emits 交回父组件处理。
-->
<template>
  <Teleport to="body" :disabled="!canTeleport">
    <div
        v-if="open"
        ref="popoverRef"
        class="fr-doc-popover fr-doc-config-popover"
        role="dialog"
        :aria-label="resolvedLabels.title"
        :style="popoverStyle"
        data-testid="document-config-popover"
        @pointerdown.stop
      >
        <header class="fr-doc-popover-header">
          <strong class="fr-doc-popover-title">
            <UiIcon name="sliders" :size="15" />
            <span>{{ resolvedLabels.title }}</span>
          </strong>
          <button
            type="button"
            class="fr-doc-popover-close"
            :aria-label="resolvedLabels.close"
            @click="emitClose(true)"
          >
            <UiIcon name="close" :size="14" />
          </button>
        </header>

        <div class="fr-doc-popover-body">
          <div class="fr-doc-config-lang-grid">
            <div class="fr-doc-popover-field">
              <UiSelectLite
                class="fr-doc-config-select"
                :model-value="config.from"
                :options="sourceOptions"
                :disabled="disabled"
                :filterable="true"
                :show-search-icon="false"
                :wrap-label="false"
                :ignore-i18n="true"
                :title="sourceTrigger.title"
                :aria-label="resolvedLabels.sourceLanguage"
                @update:model-value="emit('update:from', $event)"
              >
                <template #label>{{ sourceTrigger.label }}</template>
              </UiSelectLite>
            </div>
            <span class="fr-doc-config-lang-arrow" aria-hidden="true">
              <UiIcon name="arrow-right" :size="14" />
            </span>
            <div class="fr-doc-popover-field">
              <UiSelectLite
                class="fr-doc-config-select"
                :model-value="config.to"
                :options="targetOptions"
                :disabled="disabled"
                :filterable="true"
                :show-search-icon="false"
                :wrap-label="false"
                :ignore-i18n="true"
                :title="targetTrigger.title"
                :aria-label="resolvedLabels.targetLanguage"
                @update:model-value="emit('update:to', $event)"
              >
                <template #label>{{ targetTrigger.label }}</template>
              </UiSelectLite>
            </div>
          </div>

          <label class="fr-doc-popover-field">
            <span class="fr-doc-field-label">
              <UiIcon name="plug" :size="14" />
              <span>{{ resolvedLabels.service }}</span>
            </span>
            <UiSelectLite
              class="fr-doc-config-select"
              :model-value="config.documentService"
              :options="mergedServiceOptions"
              :disabled="disabled"
              :filterable="true"
              :show-search-icon="false"
              :wrap-label="false"
              :aria-label="resolvedLabels.service"
              @update:model-value="emit('update:service', $event)"
            />
          </label>

          <div v-if="documentUsesModel" class="fr-doc-popover-field">
            <span class="fr-doc-config-model-head">
              <span class="fr-doc-field-label">
                <UiIcon name="sparkles" :size="14" />
                <span>{{ resolvedLabels.model }}</span>
              </span>
              <button
                v-if="!isCustomOpenAIProvider"
                type="button"
                class="fr-doc-popover-inline-link"
                @click="emit('open-global-settings')"
              >
                {{ resolvedLabels.manageModels }}
              </button>
            </span>
            <UiSelectLite
              class="fr-doc-config-select"
              :model-value="modelSelection"
              :options="mergedModelOptions"
              :disabled="disabled"
              :filterable="true"
              :show-search-icon="false"
              :wrap-label="false"
              :ignore-i18n="true"
              :aria-label="resolvedLabels.model"
              @update:model-value="emit('update:modelSelection', $event)"
            />
          </div>

          <div v-if="credentialWarning" class="fr-doc-popover-alert is-warning" role="alert">
            <span>{{ credentialWarning }}</span>
            <button type="button" class="fr-doc-popover-inline-link" @click="emit('open-global-settings')">
              {{ resolvedLabels.configure }}
            </button>
          </div>

          <p v-if="settingsChanged && inWorkspace" class="fr-doc-popover-alert is-warning" role="status">
            {{ resolvedLabels.settingsChanged }}
          </p>

          <p v-if="configSaveError" class="fr-doc-popover-alert is-error" role="alert">
            {{ configSaveError }}
          </p>

          <div class="fr-doc-popover-toggles">
            <label v-if="inWorkspace" class="fr-doc-toggle-row">
              <span class="fr-doc-toggle-main">
                <UiIcon name="layers" :size="15" class="fr-doc-toggle-icon" />
                <span class="fr-doc-toggle-label">{{ resolvedLabels.batchLabel }}</span>
                <span class="fr-doc-help-tip" :title="resolvedLabels.batchHint" :aria-label="resolvedLabels.batchHint">
                  <UiIcon name="help-circle" :size="13" />
                </span>
              </span>
              <input
                type="checkbox"
                class="fr-doc-switch-input"
                :checked="Boolean(documentBatchTranslation)"
                :disabled="disabled"
                @change="emit('update:documentBatchTranslation', ($event.target as HTMLInputElement).checked)"
              >
            </label>

            <label v-if="!inWorkspace || isPdf" class="fr-doc-toggle-row" data-testid="document-translate-images-toggle">
              <span class="fr-doc-toggle-main">
                <UiIcon name="image" :size="15" class="fr-doc-toggle-icon" />
                <span class="fr-doc-toggle-label">{{ resolvedLabels.imagesLabel }}</span>
                <span class="fr-doc-help-tip" :title="resolvedLabels.imagesHint" :aria-label="resolvedLabels.imagesHint">
                  <UiIcon name="help-circle" :size="13" />
                </span>
              </span>
              <input
                type="checkbox"
                class="fr-doc-switch-input"
                :checked="Boolean(config.documentTranslateImages)"
                :disabled="disabled"
                @change="emit('update:translateImages', ($event.target as HTMLInputElement).checked)"
              >
            </label>

            <label v-if="inWorkspace" class="fr-doc-toggle-row" data-testid="document-ai-context-toggle">
              <span class="fr-doc-toggle-main">
                <UiIcon name="book" :size="15" class="fr-doc-toggle-icon" />
                <span class="fr-doc-toggle-label">{{ resolvedLabels.contextLabel }}</span>
                <span
                  class="fr-doc-help-tip"
                  :title="documentAIContextSupported ? resolvedLabels.contextHint : resolvedLabels.contextUnavailable"
                  :aria-label="documentAIContextSupported ? resolvedLabels.contextHint : resolvedLabels.contextUnavailable"
                >
                  <UiIcon name="help-circle" :size="13" />
                </span>
              </span>
              <span class="fr-doc-toggle-controls">
                <button
                  v-if="documentAIContextOverride !== null && documentAIContextOverride !== undefined"
                  type="button"
                  class="fr-doc-popover-inline-link fr-doc-toggle-reset"
                  :disabled="disabled"
                  @click.stop.prevent="emit('inherit-ai-context')"
                >
                  {{ resolvedLabels.inheritGlobal }}
                </button>
                <input
                  type="checkbox"
                  class="fr-doc-switch-input"
                  :checked="Boolean(documentAIContextPreference)"
                  :disabled="disabled || !documentAIContextSupported"
                  @change="emit('update:documentAIContextPreference', ($event.target as HTMLInputElement).checked)"
                >
              </span>
            </label>
          </div>

          <div v-if="inWorkspace && isPdf && pdfPageCount > 1" class="fr-doc-popover-field fr-doc-popover-scope" data-testid="pdf-translation-scope">
            <span class="fr-doc-config-model-head">
              <span class="fr-doc-field-label">
                <UiIcon name="file-text" :size="14" />
                <span>{{ resolvedLabels.pdfScopeLabel }}</span>
              </span>
              <span v-if="pdfScopeSummary && !(pdfScopeMode === 'range' && !pdfScopeValid)" class="fr-doc-scope-pill">{{ pdfScopeSummary }}</span>
            </span>
            <div class="fr-doc-mini-segmented" role="group" :aria-label="resolvedLabels.pdfScopeLabel">
              <button
                v-for="item in pdfScopeChoices"
                :key="item.value"
                type="button"
                :class="{ selected: pdfScopeMode === item.value }"
                :aria-pressed="pdfScopeMode === item.value"
                :disabled="disabled"
                @click="emit('update:pdfScopeMode', item.value)"
              >
                {{ item.label }}
              </button>
            </div>
            <input
              v-if="pdfScopeMode === 'range'"
              type="text"
              class="fr-doc-popover-input"
              data-testid="pdf-scope-range-input"
              :value="pdfScopeRangeInput"
              :placeholder="resolvedLabels.pdfRangePlaceholder"
              :aria-label="resolvedLabels.pdfScopeRange"
              :disabled="disabled"
              @input="emit('update:pdfScopeRangeInput', ($event.target as HTMLInputElement).value)"
            >
            <p v-if="pdfScopeMode === 'range' && !pdfScopeValid" class="fr-doc-popover-alert is-warning" role="alert">
              {{ resolvedLabels.pdfRangeInvalid }}
            </p>
          </div>

          <details v-if="$slots.glossary || canExtractGlossary || showPdfActions" class="fr-doc-popover-more" data-testid="config-popover-more">
            <summary class="fr-doc-popover-more-summary">
              <span class="fr-doc-field-label">
                <UiIcon name="glossary" :size="14" />
                <span>{{ resolvedLabels.moreTools }}</span>
              </span>
              <UiIcon name="chevron-down" :size="14" class="fr-doc-more-chevron" />
            </summary>
            <div class="fr-doc-popover-more-body">
              <div v-if="$slots.glossary" class="fr-doc-popover-slot">
                <slot name="glossary" />
              </div>

              <div v-if="canExtractGlossary || showPdfActions" class="fr-doc-popover-btn-pair">
                <button
                  v-if="canExtractGlossary"
                  type="button"
                  class="fr-doc-popover-secondary-btn fr-doc-icon-btn-label"
                  :disabled="disabled"
                  @click="emit('extract-glossary')"
                >
                  <UiIcon name="sparkles" :size="13" />
                  <span>{{ glossaryExtractLabel || resolvedLabels.extractGlossary }}</span>
                </button>
                <button
                  v-if="showPdfActions && canEditPdfSource"
                  type="button"
                  class="fr-doc-popover-secondary-btn fr-doc-icon-btn-label"
                  :disabled="disabled"
                  @click="emit('open-source-editor')"
                >
                  <UiIcon name="pen" :size="13" />
                  <span>{{ resolvedLabels.editSource }}</span>
                </button>
                <button
                  v-if="showPdfActions"
                  type="button"
                  class="fr-doc-popover-secondary-btn fr-doc-icon-btn-label"
                  :disabled="disabled || !hydrated || !on"
                  @click="emit('rerecognize-page')"
                >
                  <UiIcon name="scan" :size="13" />
                  <span>{{ resolvedLabels.rerecognizePage }}</span>
                </button>
              </div>
            </div>
          </details>

          <slot name="extra" />
        </div>

        <footer class="fr-doc-popover-footer">
          <button
            type="button"
            class="fr-doc-popover-global-link fr-doc-icon-btn-label"
            data-testid="config-popover-global-settings"
            @click="emit('open-global-settings')"
          >
            <UiIcon name="settings" :size="13" />
            <span>{{ resolvedLabels.globalSettings }}</span>
          </button>
          <button
            type="button"
            class="fr-doc-popover-done-btn"
            @click="emitClose(true)"
          >
            {{ resolvedLabels.done }}
          </button>
        </footer>
      </div>
  </Teleport>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import UiSelectLite, {type UiSelectLiteOption} from '@/src/ui/components/UiSelectLite.vue';

export interface DocumentConfigPopoverLabels {
  title: string;
  close: string;
  done: string;
  sourceLanguage: string;
  targetLanguage: string;
  service: string;
  model: string;
  manageModels: string;
  configure: string;
  settingsChanged: string;
  batchLabel: string;
  batchHint: string;
  imagesLabel: string;
  imagesHint: string;
  contextLabel: string;
  contextHint: string;
  contextUnavailable: string;
  inheritGlobal: string;
  extractGlossary: string;
  pdfScopeLabel: string;
  pdfScopeAll: string;
  pdfScopeCurrent: string;
  pdfScopeRange: string;
  pdfRangePlaceholder: string;
  pdfRangeInvalid: string;
  editSource: string;
  rerecognizePage: string;
  globalSettings: string;
  moreTools: string;
}

const DEFAULT_LABELS: DocumentConfigPopoverLabels = {
  title: 'Translation settings',
  close: 'Close',
  done: 'Done',
  sourceLanguage: 'Source language',
  targetLanguage: 'Target language',
  service: 'Service',
  model: 'Model',
  manageModels: 'Manage models ↗',
  configure: 'Configure',
  settingsChanged: 'Settings changed. Existing translations are kept; retranslating restarts from the beginning.',
  batchLabel: 'Batch translate',
  batchHint: 'Merge adjacent short segments to preserve context',
  imagesLabel: 'Translate PDF figure text',
  imagesHint: 'Recognize and translate labels inside charts and figures',
  contextLabel: 'Document context',
  contextHint: 'Include neighboring paragraphs and glossary for consistency',
  contextUnavailable: 'Current service does not support extra context',
  inheritGlobal: 'Restore global default',
  extractGlossary: 'Extract glossary terms',
  pdfScopeLabel: 'Translation scope',
  pdfScopeAll: 'All',
  pdfScopeCurrent: 'Page',
  pdfScopeRange: 'Range',
  pdfRangePlaceholder: 'e.g. 1-5 or 1,3,7-10',
  pdfRangeInvalid: 'Enter a valid page range',
  editSource: 'Edit source',
  rerecognizePage: 'Re-recognize page',
  globalSettings: 'Open global settings ↗',
  moreTools: 'Glossary & tools',
};

const props = withDefaults(defineProps<{
  open: boolean;
  anchorEl: HTMLElement | null;
  config: {
    from: string;
    to: string;
    documentService: string;
    documentTranslateImages?: boolean;
  };
  serviceOptions: readonly UiSelectLiteOption[];
  sourceOptions: readonly UiSelectLiteOption[];
  targetOptions: readonly UiSelectLiteOption[];
  followDefaultLabel: string;
  unavailableServiceLabel?: string;
  documentUsesModel: boolean;
  modelSelection: string;
  modelOptions: readonly string[];
  defaultModelLabel: string;
  isCustomOpenAIProvider?: boolean;
  supportsGlossary?: boolean;
  disabled?: boolean;
  inWorkspace?: boolean;
  isPdf?: boolean;
  pdfPageCount?: number;
  pdfPage?: number;
  pdfScopeMode?: 'all' | 'current' | 'range';
  pdfScopeRangeInput?: string;
  pdfScopeValid?: boolean;
  pdfScopeSummary?: string;
  documentBatchTranslation?: boolean;
  documentAIContextPreference?: boolean;
  documentAIContextSupported?: boolean;
  documentAIContextOverride?: boolean | null;
  canEditPdfSource?: boolean;
  canExtractGlossary?: boolean;
  glossaryExtractLabel?: string;
  credentialWarning?: string;
  settingsChanged?: boolean;
  configSaveError?: string;
  hydrated?: boolean;
  on?: boolean;
  labels?: Partial<DocumentConfigPopoverLabels>;
}>(), {
  unavailableServiceLabel: '',
  isCustomOpenAIProvider: false,
  supportsGlossary: false,
  disabled: false,
  inWorkspace: false,
  isPdf: false,
  pdfPageCount: 0,
  pdfPage: 1,
  pdfScopeMode: 'all',
  pdfScopeRangeInput: '',
  pdfScopeValid: true,
  pdfScopeSummary: '',
  documentBatchTranslation: true,
  documentAIContextPreference: false,
  documentAIContextSupported: false,
  documentAIContextOverride: null,
  canEditPdfSource: false,
  canExtractGlossary: false,
  glossaryExtractLabel: '',
  credentialWarning: '',
  settingsChanged: false,
  configSaveError: '',
  hydrated: true,
  on: true,
});

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'update:from', value: string): void;
  (event: 'update:to', value: string): void;
  (event: 'update:service', value: string): void;
  (event: 'update:modelSelection', value: string): void;
  (event: 'update:translateImages', value: boolean): void;
  (event: 'update:pdfScopeMode', value: 'all' | 'current' | 'range'): void;
  (event: 'update:pdfScopeRangeInput', value: string): void;
  (event: 'update:documentBatchTranslation', value: boolean): void;
  (event: 'update:documentAIContextPreference', value: boolean): void;
  (event: 'inherit-ai-context'): void;
  (event: 'open-global-settings'): void;
  (event: 'extract-glossary'): void;
  (event: 'open-source-editor'): void;
  (event: 'rerecognize-page'): void;
}>();

const canTeleport = typeof document !== 'undefined' && typeof document.querySelector === 'function' && Boolean(document.body);
const popoverRef = ref<HTMLElement | null>(null);
const coords = ref<{top: number; left: number; maxHeight: number}>({top: 56, left: 16, maxHeight: 520});

const showPdfActions = computed(() => props.inWorkspace && props.isPdf);
const resolvedLabels = computed<DocumentConfigPopoverLabels>(() => ({
  ...DEFAULT_LABELS,
  ...(props.labels ?? {}),
}));

function resolveLanguageTrigger(options: readonly UiSelectLiteOption[], value: string): {label: string; title: string} {
  const full = options.find((item) => item.value === value)?.label ?? value;
  return {label: full.split(' / ')[0], title: full};
}
const sourceTrigger = computed(() => resolveLanguageTrigger(props.sourceOptions, props.config.from));
const targetTrigger = computed(() => resolveLanguageTrigger(props.targetOptions, props.config.to));

const mergedServiceOptions = computed<UiSelectLiteOption[]>(() => {
  const list: UiSelectLiteOption[] = [{value: '', label: props.followDefaultLabel}];
  if (props.config.documentService && props.unavailableServiceLabel && !props.serviceOptions.some(item => item.value === props.config.documentService)) {
    list.push({value: props.config.documentService, label: props.unavailableServiceLabel, disabled: true});
  }
  return list.concat(props.serviceOptions);
});

const mergedModelOptions = computed<UiSelectLiteOption[]>(() => [
  {value: '', label: props.defaultModelLabel},
  ...props.modelOptions.map(model => ({value: model, label: model})),
]);

const pdfScopeChoices = computed(() => [
  {value: 'all' as const, label: resolvedLabels.value.pdfScopeAll},
  {value: 'current' as const, label: resolvedLabels.value.pdfScopeCurrent},
  {value: 'range' as const, label: resolvedLabels.value.pdfScopeRange},
]);

const popoverStyle = computed(() => ({
  top: `${coords.value.top}px`,
  left: `${coords.value.left}px`,
  maxHeight: `${coords.value.maxHeight}px`,
}));

function updatePosition(): void {
  const anchor = props.anchorEl;
  const width = Math.min(340, Math.max(260, window.innerWidth - 24));
  if (!anchor?.getBoundingClientRect) {
    coords.value = {top: 56, left: Math.max(12, window.innerWidth - width - 12), maxHeight: Math.max(240, window.innerHeight - 72)};
    return;
  }
  const rect = anchor.getBoundingClientRect();
  const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
  const spaceBelow = Math.max(180, window.innerHeight - rect.bottom - 16);
  const top = Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - 180));
  coords.value = {top, left, maxHeight: Math.min(580, spaceBelow)};
}

function emitClose(restoreFocus = false): void {
  emit('close');
  if (restoreFocus) {
    void nextTick(() => props.anchorEl?.focus?.());
  }
}

function handleOutsidePointerDown(event: PointerEvent): void {
  const target = event.target as HTMLElement | null;
  if (!target) return;
  if (popoverRef.value?.contains(target) || props.anchorEl?.contains(target)) return;
  if (target.closest?.('.fr-select-lite-popper')) return;
  emitClose(false);
}

function handleKeydownCapture(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  // 若内部下拉正处于展开态，让下拉自身消费 Escape，避免误关外层配置弹层。
  if (window.document.querySelector?.('.fr-select-lite-popper')) return;
  event.preventDefault();
  event.stopPropagation();
  emitClose(true);
}

function bindListeners(): void {
  window.addEventListener('pointerdown', handleOutsidePointerDown, true);
  window.addEventListener('keydown', handleKeydownCapture, true);
  window.addEventListener('resize', updatePosition);
  window.addEventListener('scroll', updatePosition, true);
}

function unbindListeners(): void {
  window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
  window.removeEventListener('keydown', handleKeydownCapture, true);
  window.removeEventListener('resize', updatePosition);
  window.removeEventListener('scroll', updatePosition, true);
}

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    updatePosition();
    bindListeners();
    void nextTick(updatePosition);
  } else {
    unbindListeners();
  }
}, {immediate: true});

onBeforeUnmount(unbindListeners);
</script>

<style>
.fr-doc-popover {
  position: fixed;
  z-index: 1200;
  width: min(340px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-lg);
  background: var(--fr-surface-elevated);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-md);
  font-family: var(--interface-font-family, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
}

.fr-doc-popover-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  padding: 8px 14px;
  border-bottom: 1px solid var(--fr-border-subtle);
  flex-shrink: 0;
}

.fr-doc-popover-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fr-text-base);
  font-weight: 600;
  line-height: var(--fr-leading-tight);
}

.fr-doc-popover-title .fr-ui-icon {
  color: var(--fr-color-muted);
}

.fr-doc-popover-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: var(--fr-radius-sm);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
}

.fr-doc-popover-close:hover {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
}

.fr-doc-popover-close:focus-visible,
.fr-doc-popover-inline-link:focus-visible,
.fr-doc-popover-secondary-btn:focus-visible,
.fr-doc-popover-global-link:focus-visible,
.fr-doc-popover-done-btn:focus-visible,
.fr-doc-mini-segmented button:focus-visible,
.fr-doc-popover-input:focus-visible,
.fr-doc-switch-input:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}

.fr-doc-popover-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.fr-doc-config-popover .fr-doc-config-select .fr-select-lite__trigger {
  min-height: 32px;
  height: 32px;
  padding-top: 0;
  padding-bottom: 0;
}

.fr-doc-config-lang-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.fr-doc-config-lang-arrow {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--fr-color-muted);
}

.fr-doc-field-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fr-text-xs);
  font-weight: 500;
  color: var(--fr-color-muted);
}

.fr-doc-popover-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex-shrink: 0;
}

.fr-doc-popover-field > span {
  font-size: var(--fr-text-xs);
  font-weight: 500;
  color: var(--fr-color-muted);
}

.fr-doc-config-model-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
}

.fr-doc-popover-inline-link {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--fr-color-brand-strong);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
}

.fr-doc-popover-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  margin: 0;
  padding: var(--fr-space-2) var(--fr-space-3);
  border-radius: var(--fr-radius-sm);
  font-size: var(--fr-text-xs);
  line-height: var(--fr-leading-ui);
}

.fr-doc-popover-alert.is-warning {
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}

.fr-doc-popover-alert.is-error {
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.fr-doc-popover-divider {
  height: 1px;
  background: var(--fr-border-subtle);
}

.fr-doc-popover-toggles {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
  overflow: hidden;
}

.fr-doc-toggle-row {
  width: 100%;
  min-height: 32px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  padding: 4px 10px;
  box-sizing: border-box;
  cursor: pointer;
}

.fr-doc-toggle-row + .fr-doc-toggle-row {
  border-top: 1px solid var(--fr-border-subtle);
}

.fr-doc-toggle-main {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 auto;
}

.fr-doc-toggle-icon {
  color: var(--fr-color-muted);
}

.fr-doc-toggle-label {
  font-size: var(--fr-text-sm);
  font-weight: 500;
  color: var(--fr-color-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fr-doc-help-tip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--fr-color-muted);
  cursor: help;
}

.fr-doc-toggle-controls {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.fr-doc-toggle-reset {
  white-space: nowrap;
}

.fr-doc-popover-scope {
  gap: 6px;
}

.fr-doc-scope-pill {
  padding: 1px 6px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.fr-doc-mini-segmented {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-md);
  background: var(--fr-field-bg);
}

.fr-doc-mini-segmented button {
  min-height: 26px;
  height: 26px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

.fr-doc-mini-segmented button.selected {
  background: var(--fr-thumb-bg);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-thumb);
}

.fr-doc-popover-more {
  flex-shrink: 0;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
}

.fr-doc-popover-more-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  min-height: 30px;
  padding: 0 10px;
  list-style: none;
  cursor: pointer;
  user-select: none;
}

.fr-doc-popover-more-summary::-webkit-details-marker {
  display: none;
}

.fr-doc-popover-more-summary:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: -2px;
  border-radius: var(--fr-radius-md);
}

.fr-doc-more-chevron {
  color: var(--fr-color-muted);
  transition: transform var(--fr-duration-fast) var(--fr-ease-out);
}

.fr-doc-popover-more[open] .fr-doc-more-chevron {
  transform: rotate(180deg);
}

.fr-doc-popover-more-body {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  padding: 8px 10px 10px;
  border-top: 1px solid var(--fr-border-subtle);
}

.fr-doc-glossary-compact {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.fr-doc-icon-btn-label {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
}

.fr-doc-popover-input {
  width: 100%;
  min-height: 34px;
  padding: 0 var(--fr-space-3);
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm);
  font-variant-numeric: tabular-nums;
}

.fr-doc-popover-hint {
  margin: 0;
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
}

.fr-doc-popover-btn-pair {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.fr-doc-popover-secondary-btn {
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.fr-doc-popover-secondary-btn:hover:not(:disabled) {
  background: var(--fr-color-surface-hover);
  border-color: var(--fr-color-line-strong);
}

.fr-doc-popover-secondary-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fr-doc-popover-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  padding: 8px 14px;
  border-top: 1px solid var(--fr-border-subtle);
  flex-shrink: 0;
}

.fr-doc-popover-global-link {
  border: 0;
  padding: var(--fr-space-1) 0;
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
}

.fr-doc-popover-global-link:hover {
  color: var(--fr-color-brand-strong);
}

.fr-doc-popover-done-btn {
  min-height: 28px;
  padding: 0 var(--fr-space-3);
  border: 0;
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-brand-action);
  color: var(--fr-on-brand);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
}

.fr-doc-popover-done-btn:hover {
  background: var(--fr-color-brand-action-hover);
}

.fr-doc-popover-done-btn:active {
  transform: scale(0.98);
}

.fr-doc-popover {
  animation: fr-doc-pop-in var(--fr-duration-fast) var(--fr-ease-out);
  transform-origin: top right;
}
:is(.fr-doc-popover-close,.fr-doc-mini-segmented button,.fr-doc-popover-secondary-btn,.fr-doc-popover-global-link,.fr-doc-popover-done-btn){transition:background-color var(--fr-duration-micro) var(--fr-ease-out),border-color var(--fr-duration-micro) var(--fr-ease-out),color var(--fr-duration-micro) var(--fr-ease-out),transform var(--fr-duration-instant) var(--fr-ease-out)}
@media (prefers-reduced-motion:reduce){.fr-doc-popover,.fr-doc-popover-close,.fr-doc-mini-segmented button,.fr-doc-popover-secondary-btn,.fr-doc-popover-global-link,.fr-doc-popover-done-btn,.fr-doc-more-chevron{animation:none!important;transition:none!important}}
</style>
