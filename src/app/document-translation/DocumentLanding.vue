<!--
 @file src/app/document-translation/DocumentLanding.vue
 文件职责：呈现 FluentRead 文档翻译页的 Meso 单纸面首页（14:10 桌面双栏），统一承载文件拖放、在线链接输入、剪贴板粘贴自动导入、轻量翻译配置胶囊与无边框发丝线最近翻译库。
 主要内容：遵循 Apple HIG 安静底壳、Material 3 响应式断点、Fluent 2 4px 栅格、IBM Carbon 间距阶梯、Atlassian 语义令牌与 Ant Design 24 列 14:10 比例；顶部仅保留品牌标识与单个配置预设胶囊（点击按需懒加载 DocumentConfigPopover）；主栏统一接受多格式文档与双语快照，取消旧版 12 色格式贴纸、重复快照按钮、导入确认拦截墙、独立示例卡与营销页脚；侧栏以发丝线呈现最近记录，仅在 0% < 进度 < 100% 时显示 GPU scaleX 细进度条。
 模块边界：纯展示与交互分发组件，不直接解析文件、不读写配置或 IndexedDB；所有文件/链接/历史动作通过事件交由 DocumentApp 执行，零 Element Plus 依赖。
-->
<template>
  <section class="doc-landing" :aria-label="t('document.landing.title')">
    <div class="doc-landing-stage">
      <div class="doc-landing-sheet">
        <header class="doc-landing-header">
          <div class="doc-landing-brand" :aria-label="`${t('document.landing.brandName')} ${t('document.landing.brandSub')}`">
            <img src="/icon/128.png" alt="" width="24" height="24" />
            <span>
              <strong>{{ t('document.landing.brandName') }}</strong>
              <i class="doc-landing-brand-sep" aria-hidden="true">/</i>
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

        <div class="doc-landing-primary">
          <div class="doc-landing-studio" :class="{ 'is-dragging': isDragging }">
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
                <svg viewBox="0 0 24 24" fill="none">
                  <path d="M14 3.5H7.5A2.5 2.5 0 0 0 5 6v12a2.5 2.5 0 0 0 2.5 2.5h9A2.5 2.5 0 0 0 19 18V8.5l-5-5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
                  <path d="M14 3.5v5h5M12 16v-5.5m-2.5 2.5L12 10.5l2.5 2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </div>
              <h1 class="doc-landing-drop-title">
                {{ isBusyImporting ? t('document.landing.parsingTitle') : t('document.landing.title') }}
              </h1>
              <p class="doc-landing-drop-caption">
                <span>{{ isBusyImporting ? (importProgress || t('document.landing.parsingHint')) : t('document.landing.dropHint') }}</span>
                <kbd v-if="!isBusyImporting" class="doc-landing-kbd" :aria-label="t('document.landing.pasteAria')">{{ pasteShortcut }}</kbd>
              </p>

              <template v-if="!isBusyImporting">
                <div class="doc-landing-actions">
                  <button
                    type="button"
                    class="doc-landing-cta"
                    :disabled="queueBusy"
                    @click.stop="emit('open-file-picker')"
                  >
                    {{ t('document.landing.selectFile') }}
                  </button>
                  <button
                    type="button"
                    class="doc-landing-sample-link"
                    :aria-expanded="samplesOpen"
                    data-testid="landing-sample-toggle"
                    @click="samplesOpen = !samplesOpen"
                  >
                    {{ samplesOpen ? t('document.landing.closeSample') : t('document.landing.trySample') }}
                  </button>
                </div>

                <div class="doc-landing-samples" @click.stop>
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
              </template>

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
            </div>

            <form class="doc-landing-url-bar" @submit.prevent="emit('open-online-url')">
              <span class="doc-landing-url-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16" fill="none">
                  <path d="M6.7 9.3a3 3 0 0 0 4.24 0l2.12-2.12a3 3 0 1 0-4.24-4.24L7.76 4M9.3 6.7a3 3 0 0 0-4.24 0L2.94 8.82a3 3 0 1 0 4.24 4.24L8.24 12" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </span>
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
              <button
                type="submit"
                class="doc-landing-url-submit"
                :class="{ 'is-ready': Boolean(onlinePdfUrl.trim()) && !queueBusy }"
                :disabled="queueBusy || !onlinePdfUrl.trim()"
              >
                {{ t('document.pdfReading.openOnline') }}
              </button>
            </form>
          </div>

          <div class="doc-landing-caption" :title="sizeLimitText">
            <span class="doc-landing-caption-formats">{{ t('document.landing.dropCaption') }}</span>
            <span class="doc-landing-caption-dot" aria-hidden="true">·</span>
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
      </div>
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
            <span class="doc-landing-history-badge" :data-tone="item.formatTone">{{ item.formatLabel }}</span>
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
const pasteShortcut = /Mac|iPhone|iPad|iPod/iu.test(globalThis.navigator?.userAgent || '') ? '⌘V' : 'Ctrl+V';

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

<style>
.doc-landing { display: grid; grid-template-columns: minmax(0, 1fr) clamp(300px, 28vw, 372px); width: 100%; height: 100dvh; min-height: 0; overflow: hidden; background: var(--fr-color-canvas); color: var(--fr-color-ink); }
.doc-landing-stage { display: flex; min-width: 0; min-height: 0; padding: 12px 0 12px 12px; }
.doc-landing-sheet { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow-y: auto; border-radius: var(--fr-radius-sheet); background: var(--fr-color-surface); box-shadow: var(--fr-shadow-sheet); }
.doc-landing-header, .doc-landing-alert, .doc-landing-library-header, .doc-landing-library-error { display: flex; align-items: center; justify-content: space-between; gap: var(--fr-space-3); }
.doc-landing-header { flex: none; height: 56px; padding: 0 var(--fr-space-6); border-bottom: 1px solid var(--fr-border-subtle); gap: var(--fr-space-4); }
.doc-landing-brand { display: inline-flex; align-items: center; gap: 10px; min-width: 0; }
.doc-landing-brand img { width: 24px; height: 24px; border-radius: var(--fr-radius-xs); flex: none; }
.doc-landing-brand span { display: inline-flex; align-items: baseline; gap: 7px; min-width: 0; }
.doc-landing-brand strong { font-size: var(--fr-text-md); font-weight: 600; color: var(--fr-color-ink); letter-spacing: var(--fr-tracking-heading); white-space: nowrap; }
.doc-landing-brand-sep { font-style: normal; font-size: var(--fr-text-sm); color: var(--fr-color-line-strong); }
.doc-landing-brand small { font-size: var(--fr-text-sm); color: var(--fr-color-muted); white-space: nowrap; }
.doc-landing-header-right { position: relative; min-width: 0; }
.doc-landing-preset-pill { display: inline-flex; align-items: center; gap: 7px; max-width: 100%; min-height: 30px; padding: 0 11px; border-radius: var(--fr-radius-full); border: 1px solid var(--fr-border-subtle); background: var(--fr-color-surface-soft); color: var(--fr-color-ink); font-size: var(--fr-text-sm); font-weight: 500; cursor: pointer; transition: background-color var(--fr-duration-micro) var(--fr-ease-out), border-color var(--fr-duration-micro) var(--fr-ease-out), transform var(--fr-duration-instant) var(--fr-ease-out); }
.doc-landing-preset-pill:hover, .doc-landing-sample-btn:hover:not(:disabled) { background: var(--fr-color-surface-hover); border-color: var(--fr-color-line-strong); }
.doc-landing-preset-pill:active, .doc-landing-cta:active:not(:disabled) { transform: scale(0.98); }
.doc-landing-preset-dot { width: 6px; height: 6px; border-radius: var(--fr-radius-full); background: var(--fr-success-indicator); flex: none; }
.doc-landing-preset-dot.is-warning { background: var(--fr-warning); }
.doc-landing-preset-dot.is-paused { background: var(--fr-color-muted); }
.doc-landing-preset-service, .doc-landing-preset-langs { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 170px; }
.doc-landing-preset-sep, .doc-landing-preset-chevron { color: var(--fr-color-muted); flex: none; }
.doc-landing-alert { margin: var(--fr-space-3) var(--fr-space-6) 0; padding: 9px 14px; border-radius: var(--fr-radius-md); font-size: var(--fr-text-sm); line-height: 1.45; }
.doc-landing-alert.is-muted { background: var(--fr-color-surface-soft); color: var(--fr-color-muted); border: 1px solid var(--fr-border-subtle); }
.doc-landing-alert.is-warning { background: var(--fr-warning-soft); color: var(--fr-warning); border: 1px solid color-mix(in srgb, var(--fr-warning) 24%, transparent); }
.doc-landing-alert-actions, .doc-landing-library-heading { display: inline-flex; align-items: center; gap: var(--fr-space-2); flex: none; }
.doc-landing-alert-btn, .doc-landing-sample-btn { min-height: 28px; padding: 0 10px; border-radius: var(--fr-radius-xs); border: 1px solid var(--fr-color-line); background: var(--fr-color-surface); color: var(--fr-color-ink); font-size: var(--fr-text-sm); font-weight: 500; cursor: pointer; transition: background-color var(--fr-duration-micro) var(--fr-ease-out), border-color var(--fr-duration-micro) var(--fr-ease-out); }
.doc-landing-alert-link { padding: 0; border: 0; background: transparent; color: var(--fr-color-brand-strong); font-size: var(--fr-text-sm); font-weight: 500; cursor: pointer; }
.doc-landing-primary { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--fr-space-4); width: min(600px, 100%); margin: 0 auto; padding: var(--fr-space-8) var(--fr-space-6); min-width: 0; }
.doc-landing-studio { width: 100%; border-radius: var(--fr-radius-sheet); border: 1px solid var(--fr-border-subtle); background: var(--fr-color-surface); box-shadow: var(--fr-shadow-xs); overflow: hidden; transition: border-color var(--fr-duration-fast) var(--fr-ease-out); }
.doc-landing-studio.is-dragging { border-color: var(--fr-color-brand); box-shadow: 0 0 0 3px color-mix(in srgb, var(--fr-color-brand) 16%, transparent); }
.doc-landing-drop { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 48px 32px 36px; background: var(--fr-color-surface); text-align: center; cursor: pointer; transition: background-color var(--fr-duration-fast) var(--fr-ease-out); }
.doc-landing-drop:hover { background: var(--fr-color-surface-soft); }
.doc-landing-drop.is-dragging { background: var(--fr-color-brand-soft); }
.doc-landing-drop.is-busy { cursor: default; }
.doc-landing-drop-icon { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; border-radius: var(--fr-radius-lg); background: var(--fr-color-surface-soft); color: var(--fr-color-brand); box-shadow: var(--fr-shadow-ring); margin-bottom: var(--fr-space-1); }
.doc-landing-drop-icon svg { width: 22px; height: 22px; }
.doc-landing-drop-title { margin: 0; font-size: 20px; font-weight: 600; line-height: var(--fr-leading-heading); color: var(--fr-color-ink); letter-spacing: var(--fr-tracking-display); }
.doc-landing-drop-caption { margin: 0; display: inline-flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px; font-size: var(--fr-text-base); line-height: 1.5; color: var(--fr-color-muted); max-width: 440px; }
.doc-landing-kbd { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 5px; border: 1px solid var(--fr-color-line); background: var(--fr-color-surface-soft); color: var(--fr-color-muted); font-family: var(--fr-font-mono); font-size: var(--fr-text-xs); font-weight: 500; line-height: 1.35; box-shadow: 0 1px 0 var(--fr-border-subtle); }
.doc-landing-actions { display: inline-flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 10px; margin-top: var(--fr-space-3); }
.doc-landing-cta { min-height: 36px; padding: 0 20px; border: 0; border-radius: var(--fr-radius-sm); background: var(--fr-color-brand-action-gradient); color: var(--fr-on-brand); font-size: var(--fr-text-base); font-weight: 500; cursor: pointer; box-shadow: var(--fr-shadow-brand-action); transition: opacity var(--fr-duration-instant) var(--fr-ease-out), transform var(--fr-duration-instant) var(--fr-ease-out); }
.doc-landing-cta:hover:not(:disabled) { background: var(--fr-color-brand-action-hover); }
.doc-landing-cta:disabled, .doc-landing-url-submit:disabled { opacity: 0.45; cursor: not-allowed; }
.doc-landing-sample-link { min-height: 34px; padding: 0 12px; border: 1px solid transparent; border-radius: var(--fr-radius-sm); background: transparent; color: var(--fr-color-muted); font-size: var(--fr-text-sm); font-weight: 500; cursor: pointer; transition: color var(--fr-duration-micro) var(--fr-ease-out), background-color var(--fr-duration-micro) var(--fr-ease-out); }
.doc-landing-sample-link:hover { color: var(--fr-color-ink); background: var(--fr-nav-hover); }
.doc-landing-samples { display: flex; flex-direction: column; align-items: center; }
.doc-landing-sample-row { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; padding-top: var(--fr-space-1); }
.doc-landing-progress { width: min(260px, 80%); height: 4px; margin-top: var(--fr-space-2); border-radius: var(--fr-radius-full); background: var(--fr-color-line); overflow: hidden; }
.doc-landing-progress-bar { display: block; width: 100%; height: 100%; border-radius: var(--fr-radius-full); background: var(--fr-color-brand); transform-origin: left center; transform: scaleX(0.25); transition: transform var(--fr-duration-fast) var(--fr-ease-out); }
.doc-landing-progress.is-indeterminate .doc-landing-progress-bar { animation: doc-landing-indeterminate 1.4s var(--fr-ease-in-out) infinite; }
@keyframes doc-landing-indeterminate { 0% { transform: translate3d(-40%, 0, 0) scaleX(0.35); } 50% { transform: translate3d(40%, 0, 0) scaleX(0.45); } 100% { transform: translate3d(110%, 0, 0) scaleX(0.35); } }
.doc-landing-cancel, .doc-landing-library-clear { padding: 2px 7px; border: 0; border-radius: var(--fr-radius-xs); background: transparent; color: var(--fr-color-muted); font-size: var(--fr-text-sm); font-weight: 500; cursor: pointer; transition: color var(--fr-duration-micro) var(--fr-ease-out), background-color var(--fr-duration-micro) var(--fr-ease-out); }
.doc-landing-cancel:hover, .doc-landing-library-clear:hover:not(:disabled) { color: var(--fr-color-ink); background: var(--fr-nav-hover); }
.doc-landing-url-bar { display: flex; align-items: center; gap: var(--fr-space-2); padding: 8px 10px 8px 14px; border-top: 1px solid var(--fr-border-subtle); background: var(--fr-color-surface-soft); transition: background-color var(--fr-duration-micro) var(--fr-ease-out); }
.doc-landing-url-bar:focus-within { background: var(--fr-color-surface); box-shadow: inset 0 0 0 1px var(--fr-color-brand-border); }
.doc-landing-url-icon { flex: none; display: inline-flex; color: var(--fr-color-muted); }
.doc-landing-url-icon svg { width: 15px; height: 15px; }
.doc-landing-url-bar input, .doc-landing-library-search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--fr-color-ink); font-size: var(--fr-text-sm); line-height: 1.5; padding: 5px 0; }
.doc-landing-url-bar input:focus-visible, .doc-landing-library-search input:focus-visible { outline: none; outline-offset: 0; }
.doc-landing-library-search input { padding: 0; }
.doc-landing-url-bar input::placeholder, .doc-landing-library-search input::placeholder { color: var(--fr-color-muted); }
.doc-landing-url-submit { min-height: 28px; padding: 0 11px; border-radius: var(--fr-radius-xs); border: 1px solid var(--fr-color-line); background: var(--fr-color-surface); color: var(--fr-color-ink); font-size: var(--fr-text-xs); font-weight: 500; white-space: nowrap; cursor: pointer; transition: background-color var(--fr-duration-micro) var(--fr-ease-out), border-color var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out); }
.doc-landing-url-submit:hover:not(:disabled) { background: var(--fr-color-surface-hover); border-color: var(--fr-color-line-strong); }
.doc-landing-url-submit.is-ready { border-color: var(--fr-color-brand-action); background: var(--fr-color-brand-action); color: var(--fr-on-brand); }
.doc-landing-url-submit.is-ready:hover:not(:disabled) { background: var(--fr-color-brand-action-hover); border-color: var(--fr-color-brand-action-hover); }
.doc-landing-caption { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px; padding: 0 var(--fr-space-2); font-size: var(--fr-text-xs); line-height: 1.5; color: var(--fr-color-muted); text-align: center; }
.doc-landing-caption-dot { opacity: 0.6; }
.doc-landing-caption-privacy { display: inline-flex; align-items: center; gap: 4px; }
.doc-landing-paste-status, .doc-landing-error { width: 100%; margin: 0; padding: 8px 12px; border-radius: var(--fr-radius-sm); font-size: var(--fr-text-sm); line-height: 1.45; }
.doc-landing-paste-status { background: var(--fr-color-surface-soft); color: var(--fr-color-ink); border: 1px solid var(--fr-border-subtle); }
.doc-landing-error { background: var(--fr-danger-soft); color: var(--fr-danger); border: 1px solid color-mix(in srgb, var(--fr-danger) 24%, transparent); }
.doc-landing-library { display: flex; flex-direction: column; gap: 10px; min-width: 0; min-height: 0; height: 100%; padding: 16px 14px 12px 16px; }
.doc-landing-library-header { flex: none; min-height: 28px; padding: 0 4px; }
.doc-landing-library-heading h2 { margin: 0; font-size: var(--fr-text-sm); font-weight: 600; color: var(--fr-color-ink); letter-spacing: 0.01em; }
.doc-landing-library-count { display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 18px; padding: 0 6px; border-radius: var(--fr-radius-full); background: var(--fr-neutral-badge-bg); color: var(--fr-neutral-badge-ink); font-size: var(--fr-text-xs); font-weight: 500; font-variant-numeric: tabular-nums; }
.doc-landing-library-search { flex: none; display: flex; align-items: center; gap: 6px; padding: 0 10px; min-height: 30px; border-radius: var(--fr-radius-sm); background: var(--fr-field-bg); color: var(--fr-color-muted); transition: background-color var(--fr-duration-micro) var(--fr-ease-out); }
.doc-landing-library-search:focus-within { background: var(--fr-color-surface); box-shadow: inset 0 0 0 1px var(--fr-color-line-strong), var(--fr-focus-ring); }
.doc-landing-library-search-clear, .doc-landing-history-remove { flex: none; display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 0; background: transparent; color: var(--fr-color-muted); cursor: pointer; }
.doc-landing-library-search-clear { width: 20px; height: 20px; border-radius: var(--fr-radius-full); }
.doc-landing-library-state, .doc-landing-library-error { margin: 0; padding: 0 4px; font-size: var(--fr-text-sm); color: var(--fr-color-muted); }
.doc-landing-library-error { gap: 8px; color: var(--fr-danger); }
.doc-landing-library-empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; padding: 24px 12px; color: var(--fr-color-muted); text-align: center; }
.doc-landing-library-empty strong { font-size: var(--fr-text-base); font-weight: 500; color: var(--fr-color-ink); }
.doc-landing-library-empty p { margin: 0; font-size: var(--fr-text-sm); line-height: 1.5; }
.doc-landing-history-list { flex: 1 1 0; min-height: 0; list-style: none; margin: 0; padding: 2px 2px 24px; display: flex; flex-direction: column; gap: 2px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; -webkit-mask-image: linear-gradient(to bottom, var(--fr-color-ink) calc(100% - 20px), transparent 100%); mask-image: linear-gradient(to bottom, var(--fr-color-ink) calc(100% - 20px), transparent 100%); }
.doc-landing-history-item { position: relative; display: flex; align-items: center; gap: 2px; border-radius: var(--fr-radius-sm); transition: background-color var(--fr-duration-micro) var(--fr-ease-out); }
.doc-landing-history-item:hover, .doc-landing-history-item:focus-within { background: var(--fr-nav-hover); }
.doc-landing-history-open { flex: 1; min-width: 0; display: flex; align-items: center; gap: 9px; padding: 8px 6px 8px 8px; border: 0; border-radius: var(--fr-radius-sm); background: transparent; color: var(--fr-color-ink); text-align: left; cursor: pointer; }
.doc-landing-history-badge { flex: none; display: inline-flex; align-items: center; justify-content: center; min-width: 36px; height: 20px; padding: 0 5px; border-radius: var(--fr-radius-xs); background: var(--fr-neutral-badge-bg); color: var(--fr-neutral-badge-ink); font-family: var(--fr-font-mono); font-size: var(--fr-text-xs); font-weight: 500; letter-spacing: 0.02em; }
.doc-landing-history-badge[data-tone="coral"] { background: color-mix(in srgb, var(--fr-color-brand) 10%, transparent); color: var(--fr-color-brand-strong); }
.doc-landing-history-badge[data-tone="teal"] { background: color-mix(in srgb, var(--fr-info) 12%, transparent); color: var(--fr-info); }
.doc-landing-history-badge[data-tone="sand"] { background: var(--fr-warning-soft); color: var(--fr-warning); }
.doc-landing-history-badge[data-tone="violet"] { background: color-mix(in srgb, var(--fr-success) 11%, transparent); color: var(--fr-success); }
.doc-landing-history-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.doc-landing-history-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0; }
.doc-landing-history-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--fr-text-base); font-weight: 500; color: var(--fr-color-ink); }
.doc-landing-history-time { flex: none; font-size: var(--fr-text-xs); color: var(--fr-color-muted); font-variant-numeric: tabular-nums; }
.doc-landing-history-progress { display: block; width: 100%; height: 2px; border-radius: var(--fr-radius-full); background: var(--fr-color-line); overflow: hidden; }
.doc-landing-history-progress i { display: block; width: 100%; height: 100%; background: var(--fr-color-brand); transform-origin: left center; }
.doc-landing-history-remove { width: 24px; height: 24px; margin-inline-end: 4px; border-radius: var(--fr-radius-xs); opacity: 0; transition: opacity var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out), background-color var(--fr-duration-micro) var(--fr-ease-out); }
.doc-landing-history-item:hover .doc-landing-history-remove, .doc-landing-history-item:focus-within .doc-landing-history-remove { opacity: 1; }
.doc-landing-history-remove:hover:not(:disabled) { color: var(--fr-danger); background: var(--fr-danger-soft); }
@media (max-width: 900px) { .doc-landing { display: flex; flex-direction: column; height: auto; min-height: 100dvh; overflow: visible; } .doc-landing-stage { padding: var(--fr-space-3); } .doc-landing-sheet { overflow: visible; } .doc-landing-header { padding: 0 var(--fr-space-4); } .doc-landing-primary { padding: var(--fr-space-6) var(--fr-space-4); } .doc-landing-drop { padding: 36px 20px 28px; } .doc-landing-library { height: auto; padding: 4px 16px 24px; } .doc-landing-history-list { overflow: visible; -webkit-mask-image: none; mask-image: none; } .doc-landing-preset-service, .doc-landing-preset-langs { max-width: 120px; } }
@media (prefers-reduced-motion: reduce) { .doc-landing-progress.is-indeterminate .doc-landing-progress-bar { animation: none; transform: scaleX(0.5); } .doc-landing :is(button, .doc-landing-studio, .doc-landing-drop, .doc-landing-url-bar, .doc-landing-library-search, .doc-landing-history-item) { transition: none; } }
@media (any-pointer: coarse) { .doc-landing-history-remove { opacity: 1; } }
</style>
