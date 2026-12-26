<!--
 @file src/app/document-translation/DocumentLanding.vue
 文件职责：呈现 FluentRead 文档翻译页的 Meso 单纸面首页（14:10 桌面双栏），统一承载文件拖放、在线链接输入、剪贴板粘贴自动导入、轻量翻译配置胶囊与无边框发丝线最近翻译库。
 主要内容：遵循 Apple HIG 安静底壳、Material 3 响应式断点、Fluent 2 4px 栅格、IBM Carbon 间距阶梯、Atlassian 语义令牌与 Ant Design 24 列 14:10 比例；顶部仅保留品牌标识与单个配置预设胶囊（点击按需懒加载 DocumentConfigPopover）；主栏统一接受多格式文档与双语快照，取消旧版 12 色格式贴纸、重复快照按钮、导入确认拦截墙、独立示例卡与营销页脚；侧栏以发丝线呈现最近记录，仅在 0% < 进度 < 100% 时显示 GPU scaleX 细进度条。
 模块边界：纯展示与交互分发组件，不直接解析文件、不读写配置或 IndexedDB；所有文件/链接/历史动作通过事件交由 DocumentApp 执行，零 Element Plus 依赖。
-->
<template>
  <section class="doc-landing" :aria-label="t('document.landing.title')">
    <header class="doc-landing-header">
      <div class="doc-landing-brand" :aria-label="`${t('document.landing.brandName')} ${t('document.landing.brandSub')}`">
        <img src="/icon/128.png" alt="" width="28" height="28" />
        <span>
          <strong>{{ t('document.landing.brandName') }}</strong>
          <small>{{ t('document.landing.brandSub') }}</small>
        </span>
      </div>

      <div v-if="hydrated" class="doc-landing-header-right">
        <button
          ref="presetPillRef"
          type="button"
          class="doc-landing-preset-pill"
          :class="`is-${presetStatus}`"
          :aria-label="t('document.landing.presetAria')"
          :aria-expanded="configOpen"
          :title="presetTooltip"
          data-testid="landing-preset-button"
          @click="toggleConfigPopover"
        >
          <i class="doc-landing-preset-dot" :class="`is-${presetStatus}`" aria-hidden="true" />
          <span class="doc-landing-preset-service" data-i18n-ignore>{{ serviceDisplay }}</span>
          <span class="doc-landing-preset-sep" aria-hidden="true">·</span>
          <span class="doc-landing-preset-langs" data-i18n-ignore>{{ languageDisplay }}</span>
          <UiIcon class="doc-landing-preset-chevron" name="chevron-down" :size="12" />
        </button>

        <DocumentConfigPopover
          v-if="configPopoverMounted"
          :open="configOpen"
          :anchor-el="presetPillRef"
          :config="config"
          :service-options="serviceOptions"
          :source-options="sourceOptions"
          :target-options="targetOptions"
          :follow-default-label="followDefaultLabel"
          :unavailable-service-label="unavailableServiceLabel"
          :document-uses-model="documentUsesModel"
          :model-selection="modelSelection"
          :model-options="modelOptions"
          :default-model-label="defaultModelLabel"
          :isCustomOpenAIProvider="isCustomOpenAIProvider"
          :supports-glossary="documentSupportsGlossary"
          :disabled="queueBusy"
          :in-workspace="false"
          :credential-warning="credentialWarning"
          :config-save-error="configSaveError"
          :hydrated="hydrated"
          :on="config.on"
          :labels="configPopoverLabels"
          @close="configOpen = false"
          @update:from="emit('update:from', $event)"
          @update:to="emit('update:to', $event)"
          @update:service="emit('update:service', $event)"
          @update:model-selection="emit('update:model', $event)"
          @update:translate-images="emit('update:translateImages', $event)"
          @open-global-settings="handleOpenGlobalSettings"
        >
          <template #glossary>
            <GlossaryLibrarySelect
              v-if="config.glossaryLibraries.length || config.glossaryEnabled"
              :model-value="config.documentGlossaryIds"
              :libraries="config.glossaryLibraries"
              :enabled="config.glossaryEnabled"
              :unsupported="!documentSupportsGlossary"
              :disabled="queueBusy"
              @update:model-value="emit('update:glossaryIds', $event)"
            />
          </template>
        </DocumentConfigPopover>
      </div>
    </header>

    <div
      v-if="hydrated && !config.on"
      class="doc-landing-alert is-muted"
      role="status"
      data-testid="document-translation-paused"
    >
      <span>{{ t('popup.heroDisabled') }}</span>
      <button type="button" class="doc-landing-alert-link" @click="emit('open-general-settings')">
        {{ t('document.landing.generalSettings') }}
      </button>
    </div>

    <div
      v-else-if="hydrated && config.on && credentialWarning"
      class="doc-landing-alert is-warning"
      role="alert"
      data-testid="landing-credential-warning"
    >
      <span>{{ credentialWarning }}</span>
      <div class="doc-landing-alert-actions">
        <button type="button" class="doc-landing-alert-btn" @click="openConfigPopover">
          {{ t('document.landing.presetSwitchService') }}
        </button>
        <button type="button" class="doc-landing-alert-link" @click="emit('open-global-settings')">
          {{ t('document.landing.configure') }}
        </button>
      </div>
    </div>

    <div class="doc-landing-grid">
      <div class="doc-landing-primary">
        <div
          class="doc-landing-drop"
          :class="{ 'is-dragging': isDragging, 'is-busy': isBusyImporting }"
          role="button"
          tabindex="0"
          :aria-busy="openingFile"
          :aria-label="t('document.landing.dropAria')"
          @click="handleDropClick"
          @keydown.enter.prevent="emit('open-file-picker')"
          @keydown.space.prevent="emit('open-file-picker')"
          @dragover.prevent="isDragging = true"
          @dragleave.prevent="isDragging = false"
          @drop.prevent="handleDrop"
        >
          <div class="doc-landing-drop-icon" aria-hidden="true">
            <svg viewBox="0 0 40 40" fill="none">
              <path d="M23.5 6.5H11a2.5 2.5 0 0 0-2.5 2.5v22A2.5 2.5 0 0 0 11 33.5h18a2.5 2.5 0 0 0 2.5-2.5V14.5l-8-8Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
              <path d="M23.5 6.5v8h8M20 26.5V17m-4 4 4-4 4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </div>
          <h1 class="doc-landing-drop-title">
            {{ isBusyImporting ? t('document.landing.parsingTitle') : t('document.landing.dropTitle') }}
          </h1>
          <p class="doc-landing-drop-caption">
            {{ isBusyImporting ? (importProgress || t('document.landing.parsingHint')) : t('document.landing.dropHint') }}
          </p>

          <button
            v-if="!isBusyImporting"
            type="button"
            class="doc-landing-cta"
            :disabled="queueBusy"
            @click.stop="emit('open-file-picker')"
          >
            {{ t('document.landing.selectFile') }}
          </button>

          <template v-else>
            <div
              class="doc-landing-progress"
              :class="{ 'is-indeterminate': !importRatio }"
              role="progressbar"
              :aria-valuenow="Math.round(importRatio * 100)"
              aria-valuemin="0"
              aria-valuemax="100"
            >
              <i
                class="doc-landing-progress-bar"
                :style="importRatio ? { transform: `scaleX(${Math.max(0.04, Math.min(1, importRatio))})` } : undefined"
              />
            </div>
            <button
              type="button"
              class="doc-landing-cancel"
              @click.stop="emit('cancel-import')"
            >
              {{ t('document.pdfReading.cancelImport') }}
            </button>
          </template>

          <div v-if="!isBusyImporting" class="doc-landing-samples" @click.stop>
            <button
              type="button"
              class="doc-landing-sample-link"
              :aria-expanded="samplesOpen"
              data-testid="landing-sample-toggle"
              @click="samplesOpen = !samplesOpen"
            >
              {{ samplesOpen ? t('document.landing.closeSample') : t('document.landing.trySample') }}
            </button>
            <div v-if="samplesOpen" class="doc-landing-sample-row">
              <button
                v-for="sample in DOCUMENT_QUICK_SAMPLES"
                :key="sample.name"
                type="button"
                class="doc-landing-sample-btn"
                :disabled="queueBusy"
                @click="emit('load-sample', sample)"
              >
                {{ sample.label }}
              </button>
            </div>
          </div>
        </div>

        <form class="doc-landing-url-bar" @submit.prevent="emit('open-online-url')">
          <label class="visually-hidden" for="online-pdf-url">{{ t('document.pdfReading.onlineLabel') }}</label>
          <input
            id="online-pdf-url"
            :value="onlinePdfUrl"
            type="url"
            inputmode="url"
            required
            :placeholder="t('document.landing.urlPlaceholder')"
            :disabled="queueBusy"
            @input="emit('update:onlinePdfUrl', ($event.target as HTMLInputElement).value)"
          />
          <button type="submit" class="doc-landing-url-submit" :disabled="queueBusy || !onlinePdfUrl.trim()">
            {{ t('document.pdfReading.openOnline') }}
          </button>
        </form>

        <div class="doc-landing-caption" :title="sizeLimitText">
          <span class="doc-landing-caption-formats">{{ t('document.landing.dropCaption') }}</span>
          <span class="doc-landing-caption-privacy">
            <UiIcon name="shield" :size="12" />
            <span>{{ t('document.localProcessingNote') }}</span>
          </span>
        </div>

        <p v-if="pasteNotice" class="doc-landing-paste-status" role="status" aria-live="polite">
          {{ pasteNotice }}
        </p>

        <p v-if="importError || errorMessage" class="doc-landing-error" role="alert">
          {{ importError || errorMessage }}
        </p>
      </div>

      <aside class="doc-landing-library" :aria-label="t('document.landing.recentTitle')" :aria-busy="historyLoading">
        <header class="doc-landing-library-header">
          <div class="doc-landing-library-heading">
            <h2>{{ t('document.landing.recentTitle') }}</h2>
            <span v-if="historyEntries.length" class="doc-landing-library-count">{{ historyEntries.length }}</span>
          </div>
          <button
            v-if="historyEntries.length"
            type="button"
            class="doc-landing-library-clear"
            :disabled="queueBusy || historyMutationPending"
            @click="emit('clear-history')"
          >
            {{ t('document.landing.clearHistory') }}
          </button>
        </header>

        <div v-if="historyEntries.length > 4" class="doc-landing-library-search">
          <UiIcon name="search" :size="13" />
          <input
            :value="historyQuery"
            type="search"
            :placeholder="t('document.landing.historySearchPlaceholder')"
            :aria-label="t('document.landing.historySearchPlaceholder')"
            data-testid="landing-history-search"
            @input="emit('update:historyQuery', ($event.target as HTMLInputElement).value)"
          />
          <button
            v-if="historyQuery"
            type="button"
            class="doc-landing-library-search-clear"
            :aria-label="t('document.landing.historySearchClear')"
            @click="emit('update:historyQuery', '')"
          >
            <UiIcon name="close" :size="12" />
          </button>
        </div>

        <p v-if="historyLoading" class="doc-landing-library-state">{{ t('document.historyLoading') }}</p>
        <p v-if="historyError" class="doc-landing-library-error" role="alert" data-testid="document-history-list-error">
          <span>{{ t(historyError) }}</span>
          <button type="button" :disabled="historyLoading || historyMutationPending" @click="emit('refresh-history')">
            {{ t('document.historyRetry') }}
          </button>
        </p>

        <div v-if="!historyLoading && !historyError && !historyEntries.length" class="doc-landing-library-empty">
          <UiIcon name="history" :size="18" />
          <strong>{{ t('document.landing.historyEmptyTitle') }}</strong>
          <p>{{ t('document.landing.historyEmptyHint') }}</p>
        </div>

        <div v-else-if="historyEntries.length && !visibleHistoryItems.length" class="doc-landing-library-empty">
          <p>{{ t('document.landing.historyNoMatch') }}</p>
          <button type="button" class="doc-landing-library-clear" @click="emit('update:historyQuery', '')">
            {{ t('document.landing.historySearchClear') }}
          </button>
        </div>

        <ul v-else-if="visibleHistoryItems.length" class="doc-landing-history-list">
          <li
            v-for="item in visibleHistoryItems"
            :key="item.entry.id"
            class="doc-landing-history-item"
          >
            <button
              type="button"
              class="doc-landing-history-open"
              :disabled="queueBusy"
              @click="emit('open-history', item.entry)"
            >
              <span class="doc-landing-history-badge">{{ item.formatLabel }}</span>
              <span class="doc-landing-history-meta">
                <span class="doc-landing-history-top">
                  <strong class="doc-landing-history-title" data-i18n-ignore :title="item.entry.name">{{ item.entry.name }}</strong>
                  <time class="doc-landing-history-time" :datetime="new Date(item.entry.updatedAt).toISOString()">{{ formatRelativeTime(item.entry.updatedAt) }}</time>
                </span>
                <span
                  v-if="item.progress.tone === 'progress' && item.progress.percent > 0 && item.progress.percent < 100"
                  class="doc-landing-history-progress"
                  aria-hidden="true"
                >
                  <i :style="{ transform: `scaleX(${item.progress.percent / 100})` }" />
                </span>
              </span>
            </button>
            <button
              type="button"
              class="doc-landing-history-remove"
              :disabled="queueBusy || historyMutationPending"
              :aria-label="t('document.landing.removeHistoryAria', {name: item.entry.name})"
              @click="emit('remove-history', item.entry)"
            >
              <UiIcon name="close" :size="12" />
            </button>
          </li>
        </ul>
      </aside>
    </div>
  </section>
</template>

<script setup lang="ts">
import {computed, defineAsyncComponent, ref, shallowRef} from 'vue';
import {
  DOCUMENT_QUICK_SAMPLES,
  getPdfWorkspaceMessage,
  GlossaryLibrarySelect,
  UiIcon,
  useUiI18n,
  type Config,
  type DocumentHistorySummary,
  type PdfWorkspaceMessageKey,
  type UiSelectLiteOption,
} from '@/src/app/document-translation';

const DocumentConfigPopover = defineAsyncComponent(() => import('./components/DocumentConfigPopover.vue'));

export interface DocumentLandingHistoryItem {
  entry: DocumentHistorySummary;
  formatLabel: string;
  formatTone: string;
  progress: {percent: number; tone: string};
  progressBadge: string;
  detailLine: string;
}

const props = defineProps<{
  config: Config;
  hydrated: boolean;
  queueBusy: boolean;
  openingFile: boolean;
  downloadingPdf: boolean;
  importProgress: string;
  importRatio: number;
  importError: string;
  errorMessage: string;
  pasteNotice: string;
  onlinePdfUrl: string;
  sizeLimitText: string;
  presetStatus: 'ready' | 'warning' | 'paused';
  serviceDisplay: string;
  languageDisplay: string;
  presetTooltip: string;
  followDefaultLabel: string;
  unavailableServiceLabel: string;
  serviceUnavailable: boolean;
  documentUsesModel: boolean;
  modelSelection: string;
  defaultModelLabel: string;
  sourceOptions: readonly UiSelectLiteOption[];
  targetOptions: readonly UiSelectLiteOption[];
  serviceOptions: readonly UiSelectLiteOption[];
  modelOptions: readonly string[];
  isCustomOpenAIProvider: boolean;
  documentSupportsGlossary: boolean;
  credentialWarning: string;
  configSaveError: string;
  historyEntries: readonly DocumentHistorySummary[];
  visibleHistoryItems: readonly DocumentLandingHistoryItem[];
  historyQuery: string;
  historyLoading: boolean;
  historyError: string;
  historyMutationPending: boolean;
}>();

const emit = defineEmits<{
  'open-file-picker': [];
  'drop-files': [files: File[]];
  'cancel-import': [];
  'load-sample': [sample: (typeof DOCUMENT_QUICK_SAMPLES)[number]];
  'update:onlinePdfUrl': [value: string];
  'open-online-url': [];
  'update:historyQuery': [value: string];
  'open-history': [entry: DocumentHistorySummary];
  'remove-history': [entry: DocumentHistorySummary];
  'clear-history': [];
  'refresh-history': [];
  'open-global-settings': [];
  'open-general-settings': [];
  'update:from': [value: string];
  'update:to': [value: string];
  'update:service': [value: string];
  'update:model': [value: string];
  'update:translateImages': [value: boolean];
  'update:glossaryIds': [value: string[] | null];
}>();

const {t, language} = useUiI18n();
const wsText = (key: PdfWorkspaceMessageKey) => getPdfWorkspaceMessage(language.value, key);
const configPopoverLabels = computed(() => ({
  title: wsText('workspace.config.title'),
  close: t('document.landing.settingsDone'),
  done: t('document.landing.settingsDone'),
  sourceLanguage: wsText('workspace.config.sourceLanguage'),
  targetLanguage: wsText('workspace.config.targetLanguage'),
  service: wsText('workspace.config.service'),
  model: wsText('workspace.config.model'),
  manageModels: wsText('workspace.config.manageModels'),
  configure: wsText('workspace.config.configure'),
  settingsChanged: wsText('workspace.config.settingsChanged'),
  globalSettings: wsText('workspace.topbar.globalSettings'),
  imagesLabel: t('document.pdfFigures.settingLabel'),
  imagesHint: t('document.pdfFigures.settingHint'),
}));
const isDragging = ref(false);
const samplesOpen = ref(false);
const configOpen = ref(false);
const configPopoverMounted = ref(false);
const presetPillRef = shallowRef<HTMLElement | null>(null);

const isBusyImporting = computed(() => props.openingFile || props.downloadingPdf);

function toggleConfigPopover(): void {
  if (!configPopoverMounted.value) configPopoverMounted.value = true;
  configOpen.value = !configOpen.value;
}

function openConfigPopover(): void {
  if (!configPopoverMounted.value) configPopoverMounted.value = true;
  configOpen.value = true;
}

function handleOpenGlobalSettings(): void {
  configOpen.value = false;
  emit('open-global-settings');
}

function handleDropClick(event: MouseEvent): void {
  if (props.queueBusy) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.('button, a, input, label')) return;
  emit('open-file-picker');
}

function handleDrop(event: DragEvent): void {
  isDragging.value = false;
  emit('drop-files', Array.from(event.dataTransfer?.files || []));
}

function formatRelativeTime(timestamp: number): string {
  const diffSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSeconds < 60) return t('document.landing.justNow');
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return t('document.landing.minutesAgo', {count: diffMinutes});
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return t('document.landing.hoursAgo', {count: diffHours});
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return t('document.landing.daysAgo', {count: diffDays});
  return new Date(timestamp).toLocaleDateString(language.value, {month: 'short', day: 'numeric'});
}
</script>

<style scoped>
.doc-landing {
  width: min(1040px, calc(100% - 32px));
  margin: 32px auto;
  padding: 24px 28px 28px;
  border-radius: var(--fr-radius-sheet, 14px);
  background: var(--fr-color-surface);
  box-shadow: var(--fr-shadow-sheet, var(--fr-shadow-xs));
  border: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.doc-landing-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.doc-landing-brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.doc-landing-brand img {
  width: 28px;
  height: 28px;
  border-radius: var(--fr-radius-sm, 8px);
  flex: none;
}

.doc-landing-brand span {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.doc-landing-brand strong {
  font-size: var(--fr-text-lg, 15px);
  font-weight: 600;
  color: var(--fr-color-ink);
  letter-spacing: -0.01em;
}

.doc-landing-brand small {
  font-size: var(--fr-text-sm, 12px);
  font-weight: 400;
  color: var(--fr-color-muted);
}

.doc-landing-header-right {
  position: relative;
  min-width: 0;
}

.doc-landing-preset-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  min-height: 32px;
  padding: 0 12px;
  border-radius: var(--fr-radius-full, 9999px);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    border-color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out);
}

.doc-landing-preset-pill:hover {
  background: var(--fr-color-surface-hover);
  border-color: var(--fr-color-line-strong);
}

.doc-landing-preset-pill:active {
  transform: scale(0.98);
}

.doc-landing-preset-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-success-indicator, var(--fr-success));
  flex: none;
}

.doc-landing-preset-dot.is-warning {
  background: var(--fr-warning);
}

.doc-landing-preset-dot.is-paused {
  background: var(--fr-color-muted);
}

.doc-landing-preset-service,
.doc-landing-preset-langs {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 180px;
}

.doc-landing-preset-sep,
.doc-landing-preset-chevron {
  color: var(--fr-color-muted);
  flex: none;
}

.doc-landing-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-radius: var(--fr-radius-md, 10px);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
}

.doc-landing-alert.is-muted {
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-muted);
  border: 1px solid var(--fr-border-subtle, var(--fr-color-line));
}

.doc-landing-alert.is-warning {
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
  border: 1px solid color-mix(in srgb, var(--fr-warning) 24%, transparent);
}

.doc-landing-alert-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.doc-landing-alert-btn {
  min-height: 28px;
  padding: 0 10px;
  border-radius: var(--fr-radius-xs, 6px);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.doc-landing-alert-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--fr-color-brand-strong);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.doc-landing-grid {
  display: grid;
  grid-template-columns: minmax(0, 14fr) minmax(0, 10fr);
  gap: 28px;
  align-items: start;
}

.doc-landing-primary {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.doc-landing-drop {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 296px;
  padding: 36px 24px 28px;
  border-radius: var(--fr-radius-lg, 12px);
  border: 1px dashed var(--fr-color-line-strong);
  background: var(--fr-color-surface-soft);
  text-align: center;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out),
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out);
}

.doc-landing-drop:hover,
.doc-landing-drop.is-dragging {
  border-color: var(--fr-color-brand);
  background: var(--fr-color-brand-soft);
}

.doc-landing-drop.is-busy {
  cursor: default;
}

.doc-landing-drop-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-color-surface);
  color: var(--fr-color-brand);
  box-shadow: var(--fr-shadow-ring, var(--fr-shadow-xs));
  margin-bottom: 4px;
}

.doc-landing-drop-icon svg {
  width: 24px;
  height: 24px;
}

.doc-landing-drop-title {
  margin: 0;
  font-size: var(--fr-text-xl, 18px);
  font-weight: 600;
  line-height: 1.35;
  color: var(--fr-color-ink);
  letter-spacing: -0.015em;
}

.doc-landing-drop-caption {
  margin: 0;
  font-size: var(--fr-text-base, 13px);
  line-height: 1.5;
  color: var(--fr-color-muted);
  max-width: 420px;
}

.doc-landing-cta {
  margin-top: 8px;
  min-height: 36px;
  padding: 0 20px;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-brand-action-gradient, var(--fr-color-brand-action));
  color: var(--fr-color-on-brand, var(--fr-color-surface));
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  cursor: pointer;
  box-shadow: var(--fr-shadow-brand-action);
  transition:
    opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out);
}

.doc-landing-cta:hover:not(:disabled) {
  background: var(--fr-color-brand-action-hover);
}

.doc-landing-cta:active:not(:disabled) {
  transform: scale(0.98);
}

.doc-landing-cta:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.doc-landing-progress {
  width: min(260px, 80%);
  height: 4px;
  margin-top: 8px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-line);
  overflow: hidden;
}

.doc-landing-progress-bar {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-brand);
  transform-origin: left center;
  transform: scaleX(0.25);
  transition: transform var(--fr-duration-fast, 160ms) var(--fr-ease-out);
}

.doc-landing-progress.is-indeterminate .doc-landing-progress-bar {
  animation: doc-landing-indeterminate 1.4s var(--fr-ease-in-out, ease-in-out) infinite;
}

@keyframes doc-landing-indeterminate {
  0% { transform: translate3d(-40%, 0, 0) scaleX(0.35); }
  50% { transform: translate3d(40%, 0, 0) scaleX(0.45); }
  100% { transform: translate3d(110%, 0, 0) scaleX(0.35); }
}

.doc-landing-cancel {
  padding: 2px 8px;
  border: 0;
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.doc-landing-cancel:hover {
  color: var(--fr-color-ink);
}

.doc-landing-samples {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}

.doc-landing-sample-link {
  padding: 2px 6px;
  border: 0;
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.doc-landing-sample-link:hover {
  color: var(--fr-color-brand-strong);
}

.doc-landing-sample-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
}

.doc-landing-sample-btn {
  min-height: 28px;
  padding: 0 10px;
  border-radius: var(--fr-radius-xs, 6px);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    border-color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.doc-landing-sample-btn:hover:not(:disabled) {
  background: var(--fr-color-surface-hover);
  border-color: var(--fr-color-line-strong);
}

.doc-landing-url-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 4px 4px 12px;
  border-radius: var(--fr-radius-md, 10px);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  transition: border-color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.doc-landing-url-bar:focus-within {
  border-color: var(--fr-color-brand-strong);
  box-shadow: var(--fr-focus-ring);
}

.doc-landing-url-bar input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--fr-color-ink);
  font-size: var(--fr-text-base, 13px);
  line-height: 1.5;
  padding: 6px 0;
}

.doc-landing-url-bar input::placeholder {
  color: var(--fr-color-muted);
}

.doc-landing-url-submit {
  min-height: 30px;
  padding: 0 12px;
  border-radius: var(--fr-radius-xs, 6px);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.doc-landing-url-submit:hover:not(:disabled) {
  background: var(--fr-color-surface-hover);
}

.doc-landing-url-submit:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.doc-landing-caption {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 2px;
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.5;
  color: var(--fr-color-muted);
}

.doc-landing-caption-privacy {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.doc-landing-paste-status {
  margin: 0;
  padding: 6px 10px;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm, 12px);
}

.doc-landing-error {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
}

.doc-landing-library {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding-inline-start: 20px;
  border-inline-start: 1px solid var(--fr-border-subtle, var(--fr-color-line));
}

.doc-landing-library-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 28px;
}

.doc-landing-library-heading {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.doc-landing-library-heading h2 {
  margin: 0;
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
  color: var(--fr-color-ink);
}

.doc-landing-library-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-neutral-badge-bg, var(--fr-color-surface-soft));
  color: var(--fr-neutral-badge-ink, var(--fr-color-muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.doc-landing-library-clear {
  padding: 2px 6px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition:
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.doc-landing-library-clear:hover:not(:disabled) {
  color: var(--fr-color-ink);
  background: var(--fr-color-surface-hover);
}

.doc-landing-library-search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px;
  min-height: 32px;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-field-bg, var(--fr-color-surface-soft));
  color: var(--fr-color-muted);
}

.doc-landing-library-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm, 12px);
}

.doc-landing-library-search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-full, 9999px);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
}

.doc-landing-library-state,
.doc-landing-library-error {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  color: var(--fr-color-muted);
}

.doc-landing-library-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--fr-danger);
}

.doc-landing-library-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 180px;
  padding: 24px 12px;
  color: var(--fr-color-muted);
  text-align: center;
}

.doc-landing-library-empty strong {
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  color: var(--fr-color-ink);
}

.doc-landing-library-empty p {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
}

.doc-landing-history-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 360px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.doc-landing-history-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  border-bottom: 1px solid var(--fr-border-subtle, var(--fr-color-line));
}

.doc-landing-history-item:last-child {
  border-bottom: 0;
}

.doc-landing-history-open {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 6px;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  background: transparent;
  color: var(--fr-color-ink);
  text-align: left;
  cursor: pointer;
  transition: background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.doc-landing-history-open:hover:not(:disabled) {
  background: var(--fr-color-surface-hover);
}

.doc-landing-history-badge {
  flex: none;
  min-width: 40px;
  padding: 2px 6px;
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--fr-neutral-badge-bg, var(--fr-color-surface-soft));
  color: var(--fr-neutral-badge-ink, var(--fr-color-muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.doc-landing-history-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.doc-landing-history-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.doc-landing-history-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  color: var(--fr-color-ink);
}

.doc-landing-history-time {
  flex: none;
  font-size: var(--fr-text-xs, 11px);
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
}

.doc-landing-history-progress {
  display: block;
  width: 100%;
  height: 2px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-line);
  overflow: hidden;
}

.doc-landing-history-progress i {
  display: block;
  width: 100%;
  height: 100%;
  background: var(--fr-color-brand);
  transform-origin: left center;
}

.doc-landing-history-remove {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: var(--fr-color-muted);
  opacity: 0;
  cursor: pointer;
  transition:
    opacity var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.doc-landing-history-item:hover .doc-landing-history-remove,
.doc-landing-history-item:focus-within .doc-landing-history-remove {
  opacity: 1;
}

.doc-landing-history-remove:hover:not(:disabled) {
  color: var(--fr-danger);
  background: var(--fr-danger-soft);
}

.doc-landing button:focus-visible,
.doc-landing-drop:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
  outline-offset: 2px;
}

@media (max-width: 900px) {
  .doc-landing {
    margin: 16px auto;
    padding: 16px;
  }
  .doc-landing-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 20px;
  }
  .doc-landing-library {
    padding-inline-start: 0;
    border-inline-start: 0;
    padding-top: 16px;
    border-top: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  }
  .doc-landing-preset-service,
  .doc-landing-preset-langs {
    max-width: 120px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .doc-landing-preset-pill,
  .doc-landing-drop,
  .doc-landing-cta,
  .doc-landing-progress-bar,
  .doc-landing-sample-link,
  .doc-landing-sample-btn,
  .doc-landing-url-bar,
  .doc-landing-url-submit,
  .doc-landing-library-clear,
  .doc-landing-history-open,
  .doc-landing-history-remove {
    transition: none;
    animation: none;
  }
  .doc-landing-progress.is-indeterminate .doc-landing-progress-bar {
    animation: none;
    transform: scaleX(0.5);
  }
  .doc-landing-preset-pill:active,
  .doc-landing-cta:active:not(:disabled) {
    transform: none;
  }
}

:root[data-reduced-motion="true"] .doc-landing-preset-pill,
:root[data-reduced-motion="true"] .doc-landing-drop,
:root[data-reduced-motion="true"] .doc-landing-cta,
:root[data-reduced-motion="true"] .doc-landing-progress-bar,
:root[data-reduced-motion="true"] .doc-landing-sample-link,
:root[data-reduced-motion="true"] .doc-landing-sample-btn,
:root[data-reduced-motion="true"] .doc-landing-url-bar,
:root[data-reduced-motion="true"] .doc-landing-url-submit,
:root[data-reduced-motion="true"] .doc-landing-library-clear,
:root[data-reduced-motion="true"] .doc-landing-history-open,
:root[data-reduced-motion="true"] .doc-landing-history-remove {
  transition: none;
  animation: none;
}

@media (forced-colors: active) {
  .doc-landing,
  .doc-landing-preset-pill,
  .doc-landing-drop,
  .doc-landing-url-bar {
    border: 1px solid ButtonText;
    forced-color-adjust: auto;
  }
  .doc-landing button:focus-visible,
  .doc-landing-drop:focus-visible {
    outline: 2px solid Highlight;
  }
}

@media (any-pointer: coarse) {
  .doc-landing-preset-pill,
  .doc-landing-cta,
  .doc-landing-url-submit,
  .doc-landing-history-remove,
  .doc-landing-sample-btn {
    min-height: 44px;
    min-width: 44px;
  }
  .doc-landing-history-remove {
    opacity: 1;
  }
  .doc-landing-url-bar input,
  .doc-landing-library-search input {
    font-size: 16px;
  }
}
</style>
