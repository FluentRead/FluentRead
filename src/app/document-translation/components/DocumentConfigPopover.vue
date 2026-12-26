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
          <strong class="fr-doc-popover-title">{{ resolvedLabels.title }}</strong>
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
            <label class="fr-doc-popover-field">
              <span>{{ resolvedLabels.sourceLanguage }}</span>
              <UiSelectLite
                class="fr-doc-config-select"
                :model-value="config.from"
                :options="sourceOptions"
                :disabled="disabled"
                :filterable="true"
                :show-search-icon="false"
                :wrap-label="false"
                :ignore-i18n="true"
                :aria-label="resolvedLabels.sourceLanguage"
                @update:model-value="emit('update:from', $event)"
              />
            </label>
            <span class="fr-doc-config-lang-arrow" aria-hidden="true">→</span>
            <label class="fr-doc-popover-field">
              <span>{{ resolvedLabels.targetLanguage }}</span>
              <UiSelectLite
                class="fr-doc-config-select"
                :model-value="config.to"
                :options="targetOptions"
                :disabled="disabled"
                :filterable="true"
                :show-search-icon="false"
                :wrap-label="false"
                :ignore-i18n="true"
                :aria-label="resolvedLabels.targetLanguage"
                @update:model-value="emit('update:to', $event)"
              />
            </label>
          </div>

          <label class="fr-doc-popover-field">
            <span>{{ resolvedLabels.service }}</span>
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
              <span>{{ resolvedLabels.model }}</span>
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

          <div class="fr-doc-popover-divider" role="separator" />

          <div class="fr-doc-popover-toggles">
            <label v-if="inWorkspace" class="fr-doc-toggle-row">
              <span class="fr-doc-toggle-copy">
                <strong>{{ resolvedLabels.batchLabel }}</strong>
                <small>{{ resolvedLabels.batchHint }}</small>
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
              <span class="fr-doc-toggle-copy">
                <strong>{{ resolvedLabels.imagesLabel }}</strong>
                <small>{{ resolvedLabels.imagesHint }}</small>
              </span>
              <input
                type="checkbox"
                class="fr-doc-switch-input"
                :checked="Boolean(config.documentTranslateImages)"
                :disabled="disabled"
                @change="emit('update:translateImages', ($event.target as HTMLInputElement).checked)"
              >
            </label>

            <div v-if="inWorkspace" class="fr-doc-toggle-block">
              <label class="fr-doc-toggle-row" data-testid="document-ai-context-toggle">
                <span class="fr-doc-toggle-copy">
                  <strong>{{ resolvedLabels.contextLabel }}</strong>
                  <small>{{ documentAIContextSupported ? resolvedLabels.contextHint : resolvedLabels.contextUnavailable }}</small>
                </span>
                <input
                  type="checkbox"
                  class="fr-doc-switch-input"
                  :checked="Boolean(documentAIContextPreference)"
                  :disabled="disabled || !documentAIContextSupported"
                  @change="emit('update:documentAIContextPreference', ($event.target as HTMLInputElement).checked)"
                >
              </label>
              <button
                v-if="documentAIContextOverride !== null && documentAIContextOverride !== undefined"
                type="button"
                class="fr-doc-popover-inline-link"
                :disabled="disabled"
                @click="emit('inherit-ai-context')"
              >
                {{ resolvedLabels.inheritGlobal }}
              </button>
            </div>
          </div>

          <div v-if="$slots.glossary" class="fr-doc-popover-slot">
            <slot name="glossary" />
          </div>

          <div v-if="canExtractGlossary" class="fr-doc-popover-row">
            <button
              type="button"
              class="fr-doc-popover-secondary-btn"
              :disabled="disabled"
              @click="emit('extract-glossary')"
            >
              {{ glossaryExtractLabel || resolvedLabels.extractGlossary }}
            </button>
          </div>

          <div v-if="inWorkspace && isPdf" class="fr-doc-popover-pdf-section">
            <div v-if="pdfPageCount > 1" class="fr-doc-popover-field" data-testid="pdf-translation-scope">
              <span>{{ resolvedLabels.pdfScopeLabel }}</span>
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
              <p v-else-if="pdfScopeSummary" class="fr-doc-popover-hint">{{ pdfScopeSummary }}</p>
            </div>
            <div class="fr-doc-popover-btn-pair">
              <button
                v-if="canEditPdfSource"
                type="button"
                class="fr-doc-popover-secondary-btn"
                :disabled="disabled"
                @click="emit('open-source-editor')"
              >
                {{ resolvedLabels.editSource }}
              </button>
              <button
                type="button"
                class="fr-doc-popover-secondary-btn"
                :disabled="disabled || !hydrated || !on"
                @click="emit('rerecognize-page')"
              >
                {{ resolvedLabels.rerecognizePage }}
              </button>
            </div>
          </div>

          <slot name="extra" />
        </div>

        <footer class="fr-doc-popover-footer">
          <button
            type="button"
            class="fr-doc-popover-global-link"
            data-testid="config-popover-global-settings"
            @click="emit('open-global-settings')"
          >
            {{ resolvedLabels.globalSettings }}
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
}

const DEFAULT_LABELS: DocumentConfigPopoverLabels = {
  title: '翻译设置',
  close: '关闭',
  done: '完成',
  sourceLanguage: '源语言',
  targetLanguage: '目标语言',
  service: '翻译服务',
  model: '模型',
  manageModels: '管理模型 ↗',
  configure: '去配置',
  settingsChanged: '设置已更改。现有译文保留，按新设置翻译会从头开始。',
  batchLabel: '批量合并翻译',
  batchHint: '合并相邻短段以保持上下文连贯',
  imagesLabel: '翻译 PDF 插图文字',
  imagesHint: '识别并翻译图表中的标注文本',
  contextLabel: '文档级上下文',
  contextHint: '附带邻近段落与术语提升一致性',
  contextUnavailable: '当前服务不支持额外上下文',
  inheritGlobal: '恢复全局默认',
  extractGlossary: '提取术语候选',
  pdfScopeLabel: '翻译范围',
  pdfScopeAll: '全部页面',
  pdfScopeCurrent: '当前页',
  pdfScopeRange: '自定义页码',
  pdfRangePlaceholder: '例如 1-5 或 1,3,7-10',
  pdfRangeInvalid: '请输入有效页码范围',
  editSource: '校订原文',
  rerecognizePage: '重识当前页',
  globalSettings: '前往全局设置 ↗',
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

const resolvedLabels = computed<DocumentConfigPopoverLabels>(() => ({
  ...DEFAULT_LABELS,
  ...(props.labels ?? {}),
}));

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

<style scoped>
.fr-doc-popover {
  position: fixed;
  z-index: 1200;
  width: min(340px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--fr-radius-lg);
  border: 1px solid var(--fr-color-line);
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
  padding: var(--fr-space-3) var(--fr-space-4);
  border-bottom: 1px solid var(--fr-border-subtle);
  flex-shrink: 0;
}

.fr-doc-popover-title {
  font-size: var(--fr-text-base);
  font-weight: 600;
  line-height: var(--fr-leading-tight);
}

.fr-doc-popover-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
  transition: background-color var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out);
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
  gap: var(--fr-space-3);
  padding: var(--fr-space-3) var(--fr-space-4);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.fr-doc-config-lang-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: end;
  gap: var(--fr-space-2);
}

.fr-doc-config-lang-arrow {
  padding-bottom: 10px;
  font-size: var(--fr-text-sm);
  color: var(--fr-color-muted);
}

.fr-doc-popover-field {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
  min-width: 0;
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
  gap: var(--fr-space-2);
}

.fr-doc-toggle-block {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--fr-space-1);
}

.fr-doc-toggle-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3);
  padding: var(--fr-space-1) 0;
  cursor: pointer;
}

.fr-doc-toggle-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.fr-doc-toggle-copy strong {
  font-size: var(--fr-text-sm);
  font-weight: 500;
  color: var(--fr-color-ink);
}

.fr-doc-toggle-copy small {
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  line-height: var(--fr-leading-ui);
}

.fr-doc-switch-input {
  appearance: none;
  position: relative;
  width: 34px;
  height: 20px;
  flex-shrink: 0;
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-line-strong);
  cursor: pointer;
  transition: background-color var(--fr-duration-fast) var(--fr-ease-out);
}

.fr-doc-switch-input::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-thumb-bg);
  box-shadow: var(--fr-shadow-thumb);
  transform: translate3d(0, 0, 0);
  transition: transform var(--fr-duration-fast) var(--fr-ease-out);
}

.fr-doc-switch-input:checked {
  background: var(--fr-color-brand);
}

.fr-doc-switch-input:checked::after {
  transform: translate3d(14px, 0, 0);
}

.fr-doc-switch-input:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fr-doc-popover-pdf-section {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
}

.fr-doc-mini-segmented {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 2px;
  padding: 2px;
  border-radius: var(--fr-radius-sm);
  background: var(--fr-field-bg);
}

.fr-doc-mini-segmented button {
  min-height: 28px;
  padding: 0 var(--fr-space-2);
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out);
}

.fr-doc-mini-segmented button.selected {
  background: var(--fr-thumb-bg);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-thumb);
}

.fr-doc-popover-input {
  width: 100%;
  min-height: 34px;
  padding: 0 var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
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
  gap: var(--fr-space-2);
}

.fr-doc-popover-secondary-btn {
  min-height: 32px;
  padding: 0 var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--fr-duration-micro) var(--fr-ease-out), border-color var(--fr-duration-micro) var(--fr-ease-out);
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
  padding: var(--fr-space-3) var(--fr-space-4);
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
  transition: color var(--fr-duration-micro) var(--fr-ease-out);
}

.fr-doc-popover-global-link:hover {
  color: var(--fr-color-brand-strong);
}

.fr-doc-popover-done-btn {
  min-height: 32px;
  padding: 0 var(--fr-space-3);
  border: 0;
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-brand-action);
  color: var(--fr-on-brand);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--fr-duration-micro) var(--fr-ease-out), transform var(--fr-duration-instant) var(--fr-ease-out);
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

@keyframes fr-doc-pop-in {
  from {
    opacity: 0;
    transform: translate3d(0, -4px, 0) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-doc-popover,
  .fr-doc-popover * {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}

:root[data-reduced-motion="true"] .fr-doc-popover,
:root[data-reduced-motion="true"] .fr-doc-popover * {
  transition-duration: 0.01ms !important;
  animation-duration: 0.01ms !important;
}

@media (forced-colors: active) {
  .fr-doc-popover,
  .fr-doc-popover-secondary-btn,
  .fr-doc-popover-input {
    border: 1px solid ButtonText;
    forced-color-adjust: auto;
  }
  .fr-doc-popover-close:focus-visible,
  .fr-doc-popover-done-btn:focus-visible {
    outline: 2px solid Highlight;
  }
}

@media (any-pointer: coarse) {
  .fr-doc-popover-close,
  .fr-doc-popover-done-btn,
  .fr-doc-popover-secondary-btn,
  .fr-doc-mini-segmented button {
    min-height: 44px;
    min-width: 44px;
  }
  .fr-doc-popover-input {
    min-height: 44px;
    font-size: 16px;
  }
}
</style>
