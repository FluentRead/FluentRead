<!--
 @file src/app/document-translation/DocumentLanding.vue
 文件职责：呈现 FluentRead 文档翻译页的 V10 双栏 Studio 黄金比例首页（58:42 桌面分栏），统一承载编辑式标题与格式能力标签、引擎与语言分段条、全宽触感拖放区、在线链接输入栏、剪贴板粘贴自动导入与现代卡片式最近翻译库。
 主要内容：遵循 Meso + Craft + Raycast Notes 克制美学与 FluentRead DESIGN.md 语义令牌；左栏为全高 --fr-color-surface 编辑工作区，右栏为 --fr-color-canvas 最近文档库（支持搜索、格式筛选胶囊与带 GPU scaleX 进度条的卡片列表）；配置胶囊保留既有 ref/testid/懒加载 DocumentConfigPopover 契约；修复拖放区嵌套按钮回车/空格劫持、子元素 dragleave 闪烁及 forced-colors 焦点轮廓。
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
          <div class="doc-landing-header-actions">
            <FrThemeToggle
              :mode="themeMode"
              :is-dark="isDarkTheme"
              size="sm"
              @toggle="handleThemeToggle"
            />
          </div>
        </header>

        <div class="doc-landing-primary">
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

          <div class="doc-landing-hero">
            <h1 class="doc-landing-headline">{{ t('document.landing.title') }}</h1>
            <ul class="doc-landing-chips" :aria-label="t('document.landing.formatsLabel')">
              <li
                v-for="chip in formatChips"
                :key="chip"
                class="doc-landing-chip"
                :class="{ 'is-highlighted': isChipHighlighted(chip) }"
              >{{ chip }}</li>
            </ul>
          </div>

          <div v-if="hydrated" class="doc-landing-engine-wrap">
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
              <span class="doc-landing-preset-segment is-service">
                <span class="doc-landing-preset-service-group">
                  <i class="doc-landing-preset-dot" :class="`is-${presetStatus}`" aria-hidden="true" />
                  <span class="doc-landing-preset-service" data-i18n-ignore>{{ serviceDisplay }}</span>
                </span>
                <UiIcon class="doc-landing-preset-chevron" name="chevron-down" :size="13" />
              </span>
              <span class="doc-landing-preset-segment is-langs">
                <span class="doc-landing-preset-langs" data-i18n-ignore>{{ languageDisplay }}</span>
              </span>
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

          <div class="doc-landing-studio" :class="{ 'is-dragging': isDragging, 'is-reject': dropState === 'drag-reject' }">
            <div
              class="doc-landing-drop"
              :class="{ 'is-dragging': isDragging, 'is-reject': dropState === 'drag-reject', 'is-busy': isBusyImporting }"
              :data-drop-state="dropState"
              role="button"
              tabindex="0"
              :aria-busy="openingFile"
              :aria-label="t('document.landing.dropAria')"
              @click="handleDropClick"
              @keydown.enter="handleDropKeydown"
              @keydown.space="handleDropKeydown"
              @dragenter.prevent="handleDragEnter"
              @dragover.prevent="handleDragOver"
              @dragleave.prevent="handleDragLeave"
              @drop.prevent="handleDrop"
            >
              <FrBorderBeam :active="dropState === 'drag-accept'" radius="var(--fr-radius-xl, 16px)" />
              <div class="doc-landing-drop-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none">
                  <path d="M14 3.5H7.5A2.5 2.5 0 0 0 5 6v12a2.5 2.5 0 0 0 2.5 2.5h9A2.5 2.5 0 0 0 19 18V8.5l-5-5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
                  <path d="M14 3.5v5h5M12 16v-5.5m-2.5 2.5L12 10.5l2.5 2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </div>
              <h2 class="doc-landing-drop-title">
                {{ dropTitle }}
              </h2>
              <p class="doc-landing-drop-caption">
                <span>{{ dropCaption }}</span>
                <kbd v-if="!isBusyImporting && dropState !== 'drag-reject'" class="doc-landing-kbd" :aria-label="t('document.landing.pasteAria')">{{ pasteShortcut }}</kbd>
              </p>

              <template v-if="!isBusyImporting">
                <div class="doc-landing-actions">
                  <button
                    type="button"
                    class="doc-landing-cta fr-shimmer-cta"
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

          <p v-if="pasteNotice" class="doc-landing-paste-status" role="status" aria-live="polite">
            {{ pasteNotice }}
          </p>

          <p v-if="importError || errorMessage || rejectNotice" class="doc-landing-error" role="alert">
            {{ importError || errorMessage || rejectNotice }}
          </p>
        </div>

        <footer class="doc-landing-caption" :title="sizeLimitText">
          <UiIcon name="shield" :size="12" />
          <span>{{ t('document.localProcessingNote') }}</span>
        </footer>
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

      <div
        v-if="historyEntries.length > 1"
        class="doc-landing-filter-row"
        role="group"
        :aria-label="t('document.landing.formatsLabel')"
        data-testid="landing-history-filters"
      >
        <button
          v-for="option in filterOptions"
          :key="option.id"
          type="button"
          class="doc-landing-filter-pill"
          :aria-pressed="activeFilter === option.id"
          :data-testid="`landing-history-filter-${option.id}`"
          @click="activeFilter = option.id"
        >
          {{ option.label }}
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
        <UiIcon name="history" :size="20" />
        <strong>{{ t('document.landing.historyEmptyTitle') }}</strong>
        <p>{{ t('document.landing.historyEmptyHint') }}</p>
      </div>

      <div v-else-if="historyEntries.length && !filteredHistoryItems.length" class="doc-landing-library-empty">
        <p>{{ t('document.landing.historyNoMatch') }}</p>
        <button type="button" class="doc-landing-library-clear" @click="resetHistoryFilters">
          {{ t('document.landing.historySearchClear') }}
        </button>
      </div>

      <ul v-else-if="filteredHistoryItems.length" class="doc-landing-history-list">
        <li
          v-for="item in filteredHistoryItems"
          :key="item.entry.id"
          class="doc-landing-history-item"
        >
          <button
            type="button"
            class="doc-landing-history-open"
            :disabled="queueBusy"
            @click="emit('open-history', item.entry)"
          >
            <span class="doc-landing-history-top">
              <span class="doc-landing-history-badge" :data-tone="item.formatTone">{{ item.formatLabel }}</span>
              <strong class="doc-landing-history-title" data-i18n-ignore :title="item.entry.name">{{ item.entry.name }}</strong>
              <time class="doc-landing-history-time" :datetime="new Date(item.entry.updatedAt).toISOString()">{{ formatRelativeTime(item.entry.updatedAt) }}</time>
            </span>
            <span v-if="item.detailLine" class="doc-landing-history-detail" :title="item.detailLine">{{ item.detailLine }}</span>
            <span
              v-if="hasHistoryProgressBar(item.progress) || item.progressBadge"
              class="doc-landing-history-footer"
            >
              <span
                v-if="hasHistoryProgressBar(item.progress)"
                class="doc-landing-history-progress"
                aria-hidden="true"
              >
                <i
                  :class="item.progress.tone === 'complete' ? 'is-complete' : 'is-progress'"
                  :style="{ transform: `scaleX(${(item.progress.tone === 'complete' ? 100 : item.progress.percent) / 100})` }"
                />
              </span>
              <span
                v-if="item.progressBadge"
                class="doc-landing-history-status"
                :class="`is-${item.progress.tone}`"
              >{{ item.progressBadge }}</span>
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
import {computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue';
import browser from 'webextension-polyfill';
import FrBorderBeam from '@/src/ui/components/FrBorderBeam.vue';
import FrThemeToggle, {type ThemeToggleMode} from '@/src/ui/components/FrThemeToggle.vue';
import {createDropzoneController, type DropzoneState} from '@/src/ui/fileDropzone';
import {
  DOCUMENT_QUICK_SAMPLES,
  getDocumentAcceptAttribute,
  getPdfWorkspaceMessage,
  GlossaryLibrarySelect,
  requestConfigPatch,
  runtimeConfig,
  subscribeConfig,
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

type HistoryFormatFilter = 'all' | 'pdf' | 'ebook' | 'other';

const EBOOK_FORMAT_RE = /^(epub|docx|doc|rtf|markdown|md|html|txt|tex|pptx|ppt|xlsx|xls)$/i;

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
const DOCUMENT_DROP_MIME_TYPES = [
  'application/pdf',
  'application/epub+zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'text/html',
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'text/csv',
  'text/tab-separated-values',
  'text/vtt',
  'text/x-tex',
  'application/x-tex',
  'application/x-subrip',
  'application/json',
  'application/vnd.fluentread.bilingual-archive+json',
].join(',');

const dropzone = createDropzoneController({
  accept: `${getDocumentAcceptAttribute()},${DOCUMENT_DROP_MIME_TYPES}`,
  multiple: true,
  busy: props.openingFile || props.downloadingPdf,
});
const dropState = ref<DropzoneState>(dropzone.getState());
const draggedMimes = ref<string[]>([]);
const rejectNotice = ref('');
const isDragging = computed(() => dropState.value === 'drag-accept');
const samplesOpen = ref(false);
const configOpen = ref(false);
const configPopoverMounted = ref(false);
const activeFilter = ref<HistoryFormatFilter>('all');
const presetPillRef = shallowRef<HTMLElement | null>(null);
const pasteShortcut = /Mac|iPhone|iPad|iPod/iu.test(globalThis.navigator?.userAgent || '') ? '⌘V' : 'Ctrl+V';

const isBusyImporting = computed(() => props.openingFile || props.downloadingPdf);

watch(isBusyImporting, (busy) => {
  dropzone.setBusy(busy);
  dropState.value = dropzone.getState();
}, {immediate: true});

const dropTitle = computed(() => {
  if (isBusyImporting.value) return t('document.landing.parsingTitle');
  if (dropState.value === 'drag-reject') return t('uiCraft.dropzone.dragReject');
  if (dropState.value === 'drag-accept') return t('uiCraft.dropzone.dragAccept');
  return t('document.landing.dropHint');
});

const dropCaption = computed(() => {
  if (isBusyImporting.value) return props.importProgress || t('document.landing.parsingHint');
  if (dropState.value === 'drag-reject') return t('uiCraft.dropzone.unsupportedType');
  return t('document.landing.pasteAria');
});

function normalizeThemeMode(value: unknown): ThemeToggleMode {
  return value === 'dark' || value === 'light' || value === 'auto' ? value : 'auto';
}

const darkMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;
const systemDark = ref(Boolean(darkMedia?.matches));
const themeMode = ref<ThemeToggleMode>(normalizeThemeMode(props.config.theme || runtimeConfig.theme));
const isDarkTheme = computed(() => themeMode.value === 'dark' || (themeMode.value === 'auto' && systemDark.value));
let unsubscribeThemeConfig: (() => void) | undefined;

function handleSystemThemeChange(): void {
  systemDark.value = Boolean(darkMedia?.matches);
}

function syncThemeFromConfig(): void {
  themeMode.value = normalizeThemeMode(runtimeConfig.theme ?? props.config.theme);
}

async function handleThemeToggle(nextMode: ThemeToggleMode): Promise<void> {
  themeMode.value = nextMode;
  props.config.theme = nextMode;
  runtimeConfig.theme = nextMode;
  if (typeof document !== 'undefined') {
    const dark = nextMode === 'dark' || (nextMode === 'auto' && systemDark.value);
    document.documentElement.classList.toggle('dark', dark);
  }
  try {
    await requestConfigPatch({theme: nextMode}, browser.runtime.sendMessage.bind(browser.runtime));
  } catch {
    // Keep optimistic theme applied locally if persistence bridge is unavailable.
  }
}

watch(() => props.config.theme, (theme) => {
  if (theme) themeMode.value = normalizeThemeMode(theme);
});

onMounted(() => {
  if (typeof subscribeConfig === 'function') {
    unsubscribeThemeConfig = subscribeConfig(syncThemeFromConfig);
  }
  if (darkMedia && typeof darkMedia.addEventListener === 'function') {
    darkMedia.addEventListener('change', handleSystemThemeChange);
  }
});

onBeforeUnmount(() => {
  unsubscribeThemeConfig?.();
  unsubscribeThemeConfig = undefined;
  if (darkMedia && typeof darkMedia.removeEventListener === 'function') {
    darkMedia.removeEventListener('change', handleSystemThemeChange);
  }
});

const formatChips = computed(() => [
  'PDF',
  'EPUB',
  'Office',
  'Markdown',
  t('document.landing.chipSubtitles'),
  t('document.landing.chipSnapshot'),
]);

function collectDraggedMimes(event: DragEvent): string[] {
  const items = event.dataTransfer?.items;
  if (!items || items.length === 0) return [];
  const mimes: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === 'file' && item.type) mimes.push(item.type.toLowerCase());
  }
  return mimes;
}

function isChipHighlighted(chip: string): boolean {
  if (dropState.value !== 'drag-accept') return false;
  if (draggedMimes.value.length === 0) return true;
  if (chip === 'PDF') return draggedMimes.value.some(m => m === 'application/pdf');
  if (chip === 'EPUB') return draggedMimes.value.some(m => m === 'application/epub+zip');
  if (chip === 'Office') {
    return draggedMimes.value.some(m =>
      /(?:wordprocessingml|msword|presentationml|ms-powerpoint|spreadsheetml|ms-excel)/u.test(m),
    );
  }
  if (chip === 'Markdown') return draggedMimes.value.some(m => m.includes('markdown') || m === 'text/plain');
  if (chip === t('document.landing.chipSubtitles')) {
    return draggedMimes.value.some(m => m === 'text/vtt' || m.includes('subrip') || m.includes('subtitle'));
  }
  if (chip === t('document.landing.chipSnapshot')) return draggedMimes.value.some(m => m === 'application/json');
  return false;
}

const filterOptions = computed(() => [
  {id: 'all' as const, label: t('document.landing.filterAll')},
  {id: 'pdf' as const, label: t('document.landing.filterPdf')},
  {id: 'ebook' as const, label: t('document.landing.filterEbook')},
  {id: 'other' as const, label: t('document.landing.filterOther')},
]);

function matchesHistoryFilter(format: string, filter: HistoryFormatFilter): boolean {
  const normalized = format.toLowerCase();
  if (filter === 'pdf') return normalized === 'pdf';
  if (filter === 'ebook') return EBOOK_FORMAT_RE.test(normalized);
  return normalized !== 'pdf' && !EBOOK_FORMAT_RE.test(normalized);
}

const filteredHistoryItems = computed(() => {
  if (props.historyEntries.length <= 1 || activeFilter.value === 'all') {
    return props.visibleHistoryItems;
  }
  return props.visibleHistoryItems.filter(item => matchesHistoryFilter(item.entry.format, activeFilter.value));
});

function hasHistoryProgressBar(progress: DocumentLandingHistoryItem['progress']): boolean {
  return progress.tone === 'complete' || (progress.tone === 'progress' && progress.percent > 0 && progress.percent < 100);
}

function resetHistoryFilters(): void {
  activeFilter.value = 'all';
  emit('update:historyQuery', '');
}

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

function handleDropKeydown(event: KeyboardEvent): void {
  if (props.queueBusy) return;
  if (event.target && event.currentTarget && event.target !== event.currentTarget) return;
  event.preventDefault?.();
  emit('open-file-picker');
}

function handleDragEnter(event: DragEvent): void {
  rejectNotice.value = '';
  draggedMimes.value = collectDraggedMimes(event);
  const next = dropzone.handleDragEnter(event);
  if (event.dataTransfer) {
    dropState.value = next;
  } else if (!isBusyImporting.value) {
    dropState.value = 'drag-accept';
  }
}

function handleDragOver(event: DragEvent): void {
  draggedMimes.value = collectDraggedMimes(event);
  const next = dropzone.handleDragOver(event);
  if (event.dataTransfer) {
    dropState.value = next;
  } else if (!isBusyImporting.value) {
    dropState.value = 'drag-accept';
  }
}

function handleDragLeave(event: DragEvent): void {
  const currentTarget = event.currentTarget as HTMLElement | null;
  const relatedTarget = event.relatedTarget as Node | null;
  const stayedInside = Boolean(
    currentTarget && relatedTarget && typeof currentTarget.contains === 'function' && currentTarget.contains(relatedTarget),
  );
  const next = dropzone.handleDragLeave();
  if (stayedInside) return;
  draggedMimes.value = [];
  dropState.value = next;
}

function handleDrop(event: DragEvent): void {
  const {state, result} = dropzone.handleDrop(event);
  draggedMimes.value = [];
  dropState.value = state;
  if (result.accepted.length === 0 && result.rejected.length > 0) {
    rejectNotice.value = t('uiCraft.dropzone.unsupportedType');
  } else {
    rejectNotice.value = '';
  }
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
.doc-landing{display:grid;grid-template-columns:minmax(0,58fr) minmax(340px,42fr);width:100%;height:100dvh;min-height:0;overflow:hidden;background:var(--fr-color-canvas);color:var(--fr-color-ink)}
.doc-landing-stage{display:flex;min-width:0;min-height:0;height:100%;border-right:1px solid var(--fr-border-subtle);background:var(--fr-color-surface)}
.doc-landing-sheet{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;overflow-y:auto;background:var(--fr-color-surface)}
.doc-landing-header,.doc-landing-alert,.doc-landing-library-header,.doc-landing-library-error{display:flex;align-items:center;justify-content:space-between;gap:var(--fr-space-3)}
.doc-landing-header{flex:none;height:58px;padding:0 var(--fr-space-6);gap:var(--fr-space-4)}
.doc-landing-header-actions{display:inline-flex;align-items:center;gap:var(--fr-space-2);flex:none}
.doc-landing-brand{display:inline-flex;align-items:center;gap:10px;min-width:0}
.doc-landing-brand img{width:24px;height:24px;border-radius:var(--fr-radius-xs);flex:none}
.doc-landing-brand span{display:inline-flex;align-items:baseline;gap:7px;min-width:0}
.doc-landing-brand strong{font-size:var(--fr-text-md);font-weight:600;color:var(--fr-color-ink);letter-spacing:var(--fr-tracking-heading);white-space:nowrap}
.doc-landing-brand-sep{font-style:normal;font-size:var(--fr-text-sm);color:var(--fr-color-line-strong)}
.doc-landing-brand small{font-size:var(--fr-text-sm);color:var(--fr-color-muted);white-space:nowrap}
.doc-landing-primary{flex:1;display:flex;flex-direction:column;align-items:stretch;justify-content:center;gap:18px;width:100%;max-width:580px;margin:0 auto;padding:var(--fr-space-6) var(--fr-space-8) var(--fr-space-5);min-width:0}
.doc-landing-alert{padding:9px 14px;border-radius:var(--fr-radius-md);font-size:var(--fr-text-sm);line-height:1.45}
.doc-landing-alert.is-muted{background:var(--fr-color-surface-soft);color:var(--fr-color-muted);border:1px solid var(--fr-border-subtle)}
.doc-landing-alert.is-warning{background:var(--fr-warning-soft);color:var(--fr-warning);border:1px solid color-mix(in srgb,var(--fr-warning) 24%,transparent)}
.doc-landing-alert-actions,.doc-landing-library-heading{display:inline-flex;align-items:center;gap:var(--fr-space-2);flex:none}
.doc-landing-alert-btn,.doc-landing-sample-btn{min-height:28px;padding:0 11px;border-radius:var(--fr-radius-xs);border:1px solid var(--fr-color-line);background:var(--fr-color-surface);color:var(--fr-color-ink);font-size:var(--fr-text-sm);font-weight:500;cursor:pointer}
.doc-landing-alert-link{padding:0;border:0;background:transparent;color:var(--fr-color-brand-strong);font-size:var(--fr-text-sm);font-weight:500;cursor:pointer}
.doc-landing-hero{display:flex;flex-direction:column;align-items:flex-start;gap:12px;width:100%}
.doc-landing-headline{margin:0;font-size:27px;font-weight:600;line-height:var(--fr-leading-tight);color:var(--fr-color-ink);letter-spacing:var(--fr-tracking-display);text-wrap:balance}
.doc-landing-chips{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.doc-landing-chip,.doc-landing-library-count,.doc-landing-history-badge,.doc-landing-history-status{display:inline-flex;align-items:center;justify-content:center;font-size:var(--fr-text-xs);font-weight:500}
.doc-landing-chip{min-height:22px;padding:0 9px;border-radius:var(--fr-radius-full);border:1px solid var(--fr-border-subtle);background:var(--fr-color-surface-soft);color:var(--fr-color-muted);letter-spacing:.01em;transition:background-color var(--fr-duration-fast) var(--fr-ease-out),border-color var(--fr-duration-fast) var(--fr-ease-out),color var(--fr-duration-fast) var(--fr-ease-out)}
.doc-landing-chip.is-highlighted{border-color:var(--fr-color-brand-border);background:var(--fr-color-brand-soft);color:var(--fr-color-brand-strong)}
.doc-landing-engine-wrap{position:relative;width:100%}
.doc-landing-preset-pill{width:100%;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:4px;padding:4px;border-radius:var(--fr-radius-lg);border:1px solid var(--fr-border-subtle);background:var(--fr-color-surface-soft);box-shadow:var(--fr-shadow-ring);color:var(--fr-color-ink);font-size:var(--fr-text-sm);font-weight:500;text-align:left;cursor:pointer}
.doc-landing-preset-pill.is-warning{border-color:color-mix(in srgb,var(--fr-warning) 36%,var(--fr-border-subtle))}
.doc-landing-preset-pill:hover,.doc-landing-sample-btn:hover:not(:disabled),.doc-landing-sample-link:hover,.doc-landing-url-submit:hover:not(:disabled){background:var(--fr-color-surface-hover);border-color:var(--fr-color-line-strong)}
.doc-landing-preset-pill:active,.doc-landing-cta:active:not(:disabled){transform:scale(.985)}
.doc-landing-preset-segment{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;min-height:36px;padding:0 12px;border-radius:var(--fr-radius-sm);background:var(--fr-color-surface);box-shadow:var(--fr-shadow-thumb)}
.doc-landing-preset-segment.is-langs{justify-content:center}
.doc-landing-preset-service-group{display:inline-flex;align-items:center;gap:8px;min-width:0}
.doc-landing-preset-dot{width:7px;height:7px;border-radius:var(--fr-radius-full);background:var(--fr-success-indicator);flex:none}
.doc-landing-preset-dot.is-warning{background:var(--fr-warning)}
.doc-landing-preset-dot.is-paused{background:var(--fr-color-muted)}
.doc-landing-preset-service,.doc-landing-preset-langs,.doc-landing-history-title,.doc-landing-history-detail{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.doc-landing-preset-langs{color:var(--fr-color-muted)}
.doc-landing-preset-chevron{color:var(--fr-color-muted);flex:none}
.doc-landing-studio{width:100%}
.doc-landing-drop{position:relative;isolation:isolate;overflow:hidden;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:248px;padding:40px 28px 34px;border-radius:var(--fr-radius-xl);border:1.5px dashed var(--fr-color-line);background:var(--fr-color-surface-soft);text-align:center;cursor:pointer}
.doc-landing-drop:focus-visible{outline-offset:-3px}
.doc-landing-drop:hover,.doc-landing-drop.is-dragging{border-color:var(--fr-color-brand);background:var(--fr-color-brand-soft)}
.doc-landing-drop.is-reject{border-color:var(--fr-danger);background:var(--fr-danger-soft)}
.doc-landing-drop.is-reject .doc-landing-drop-icon{background:var(--fr-color-surface);color:var(--fr-danger)}
.doc-landing-drop.is-busy{cursor:default;border-style:solid;border-color:var(--fr-border-subtle);background:var(--fr-color-surface-soft)}
.doc-landing-drop-icon{display:inline-flex;align-items:center;justify-content:center;width:48px;height:48px;border-radius:var(--fr-radius-lg);background:var(--fr-color-brand-soft);color:var(--fr-color-brand);margin-bottom:var(--fr-space-1);transition:background-color var(--fr-duration-fast) var(--fr-ease-out)}
.doc-landing-drop:hover .doc-landing-drop-icon,.doc-landing-drop.is-dragging .doc-landing-drop-icon{background:var(--fr-color-surface);box-shadow:var(--fr-shadow-ring)}
.doc-landing-drop-icon svg{width:22px;height:22px}
.doc-landing-drop-title{margin:0;font-size:var(--fr-text-lg);font-weight:600;line-height:var(--fr-leading-heading);color:var(--fr-color-ink);letter-spacing:var(--fr-tracking-heading)}
.doc-landing-drop-caption{margin:0;display:inline-flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;font-size:var(--fr-text-sm);line-height:1.5;color:var(--fr-color-muted);max-width:440px}
.doc-landing-kbd{display:inline-flex;align-items:center;padding:1px 6px;border-radius:var(--fr-radius-xs);border:1px solid var(--fr-color-line);background:var(--fr-color-surface);color:var(--fr-color-muted);font-family:var(--fr-font-mono);font-size:var(--fr-text-xs);font-weight:500;line-height:1.35}
.doc-landing-actions{display:inline-flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:10px;margin-top:var(--fr-space-2)}
.doc-landing-cta{min-height:36px;padding:0 20px;border:0;border-radius:var(--fr-radius-sm);background:var(--fr-color-brand-action-gradient);color:var(--fr-on-brand);font-size:var(--fr-text-base);font-weight:500;cursor:pointer;box-shadow:var(--fr-shadow-brand-action)}
.doc-landing-cta:hover:not(:disabled){background:var(--fr-color-brand-action-gradient-hover)}
.doc-landing-cta:disabled,.doc-landing-url-submit:disabled{opacity:.45;cursor:not-allowed}
.doc-landing-sample-link{min-height:36px;padding:0 14px;border:1px solid var(--fr-border-subtle);border-radius:var(--fr-radius-sm);background:var(--fr-color-surface);color:var(--fr-color-ink);font-size:var(--fr-text-sm);font-weight:500;cursor:pointer}
.doc-landing-samples{display:flex;flex-direction:column;align-items:center}
.doc-landing-sample-row{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;padding-top:var(--fr-space-1)}
.doc-landing-progress{width:min(260px,80%);height:4px;margin-top:var(--fr-space-2);border-radius:var(--fr-radius-full);background:var(--fr-color-line);overflow:hidden}
.doc-landing-progress-bar{display:block;width:100%;height:100%;border-radius:var(--fr-radius-full);background:var(--fr-color-brand);transform-origin:left center;transform:scaleX(.25);transition:transform var(--fr-duration-fast) var(--fr-ease-out)}
.doc-landing-progress.is-indeterminate .doc-landing-progress-bar{animation:doc-landing-indeterminate 1.4s var(--fr-ease-in-out) infinite}
@keyframes doc-landing-indeterminate{0%{transform:translate3d(-40%,0,0) scaleX(.35)}50%{transform:translate3d(40%,0,0) scaleX(.45)}100%{transform:translate3d(110%,0,0) scaleX(.35)}}
.doc-landing-cancel,.doc-landing-library-clear{padding:3px 8px;border:0;border-radius:var(--fr-radius-xs);background:transparent;color:var(--fr-color-muted);font-size:var(--fr-text-sm);font-weight:500;cursor:pointer}
.doc-landing-cancel:hover,.doc-landing-library-clear:hover:not(:disabled),.doc-landing-filter-pill:hover{color:var(--fr-color-ink);background:var(--fr-nav-hover)}
.doc-landing-url-bar{display:flex;align-items:center;gap:var(--fr-space-2);padding:6px 6px 6px 14px;border-radius:var(--fr-radius-lg);border:1px solid var(--fr-border-subtle);background:var(--fr-color-surface);box-shadow:var(--fr-shadow-ring)}
.doc-landing-url-bar:focus-within,.doc-landing-library-search:focus-within{border-color:var(--fr-color-brand-border);box-shadow:var(--fr-focus-ring)}
.doc-landing-url-icon{flex:none;display:inline-flex;color:var(--fr-color-muted)}
.doc-landing-url-icon svg{width:15px;height:15px}
.doc-landing-url-bar input,.doc-landing-library-search input{flex:1;min-width:0;border:0;outline:none;background:transparent;color:var(--fr-color-ink);font-size:var(--fr-text-sm);line-height:1.5;padding:5px 0}
.doc-landing-url-bar input:focus-visible,.doc-landing-library-search input:focus-visible{outline:none;outline-offset:0}
.doc-landing-library-search input{padding:0}
.doc-landing-url-bar input::placeholder,.doc-landing-library-search input::placeholder{color:var(--fr-color-muted)}
.doc-landing-url-submit{min-height:30px;padding:0 12px;border-radius:var(--fr-radius-xs);border:1px solid var(--fr-color-line);background:var(--fr-color-surface-soft);color:var(--fr-color-ink);font-size:var(--fr-text-xs);font-weight:500;white-space:nowrap;cursor:pointer}
.doc-landing-url-submit.is-ready{border-color:var(--fr-color-brand-action);background:var(--fr-color-brand-action);color:var(--fr-on-brand)}
.doc-landing-url-submit.is-ready:hover:not(:disabled){background:var(--fr-color-brand-action-hover);border-color:var(--fr-color-brand-action-hover)}
.doc-landing-caption{flex:none;display:flex;align-items:center;justify-content:center;gap:6px;padding:0 var(--fr-space-6) var(--fr-space-5);font-size:var(--fr-text-xs);line-height:1.5;color:var(--fr-color-muted);text-align:center}
.doc-landing-paste-status,.doc-landing-error{width:100%;margin:0;padding:9px 12px;border-radius:var(--fr-radius-sm);font-size:var(--fr-text-sm);line-height:1.45}
.doc-landing-paste-status{background:var(--fr-color-surface-soft);color:var(--fr-color-ink);border:1px solid var(--fr-border-subtle)}
.doc-landing-error{background:var(--fr-danger-soft);color:var(--fr-danger);border:1px solid color-mix(in srgb,var(--fr-danger) 24%,transparent)}
.doc-landing-library{display:flex;flex-direction:column;gap:var(--fr-space-3);min-width:0;min-height:0;height:100%;padding:var(--fr-space-6);background:var(--fr-color-canvas)}
.doc-landing-library-header{flex:none;min-height:28px}
.doc-landing-library-heading h2{margin:0;font-size:var(--fr-text-md);font-weight:600;color:var(--fr-color-ink);letter-spacing:var(--fr-tracking-heading)}
.doc-landing-library-count{min-width:22px;height:20px;padding:0 7px;border-radius:var(--fr-radius-full);background:var(--fr-neutral-badge-bg);color:var(--fr-neutral-badge-ink);font-variant-numeric:tabular-nums}
.doc-landing-library-search{flex:none;display:flex;align-items:center;gap:8px;padding:0 11px;min-height:34px;border-radius:var(--fr-radius-md);border:1px solid var(--fr-border-subtle);background:var(--fr-color-surface);box-shadow:var(--fr-shadow-xs);color:var(--fr-color-muted)}
.doc-landing-library-search-clear,.doc-landing-history-remove{flex:none;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;background:transparent;color:var(--fr-color-muted);cursor:pointer}
.doc-landing-library-search-clear{width:22px;height:22px;border-radius:var(--fr-radius-full)}
.doc-landing-filter-row{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.doc-landing-filter-pill{display:inline-flex;align-items:center;justify-content:center;min-height:26px;padding:0 10px;border-radius:var(--fr-radius-full);border:1px solid transparent;background:transparent;color:var(--fr-color-muted);font-size:var(--fr-text-xs);font-weight:500;cursor:pointer}
.doc-landing-filter-pill[aria-pressed="true"]{border-color:var(--fr-border-subtle);background:var(--fr-color-surface);color:var(--fr-color-ink);box-shadow:var(--fr-shadow-thumb)}
.doc-landing-library-state,.doc-landing-library-error{margin:0;font-size:var(--fr-text-sm);color:var(--fr-color-muted)}
.doc-landing-library-error{gap:8px;color:var(--fr-danger)}
.doc-landing-library-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:24px 12px;color:var(--fr-color-muted);text-align:center}
.doc-landing-library-empty strong{font-size:var(--fr-text-base);font-weight:500;color:var(--fr-color-ink)}
.doc-landing-library-empty p{margin:0;font-size:var(--fr-text-sm);line-height:1.5}
.doc-landing-history-list{flex:1 1 0;min-height:0;list-style:none;margin:0;padding:2px 2px 24px 0;display:flex;flex-direction:column;gap:8px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;-webkit-mask-image:linear-gradient(to bottom,var(--fr-color-ink) calc(100% - 20px),transparent 100%);mask-image:linear-gradient(to bottom,var(--fr-color-ink) calc(100% - 20px),transparent 100%)}
.doc-landing-history-item{position:relative;border-radius:var(--fr-radius-lg);border:1px solid var(--fr-border-subtle);background:var(--fr-color-surface)}
.doc-landing-history-item:hover,.doc-landing-history-item:focus-within{border-color:var(--fr-color-line-strong);background:var(--fr-color-surface-hover)}
.doc-landing-history-open{width:100%;min-width:0;display:flex;flex-direction:column;gap:7px;padding:12px 14px;border:0;border-radius:var(--fr-radius-lg);background:transparent;color:var(--fr-color-ink);text-align:left;cursor:pointer}
.doc-landing-history-open:focus-visible{outline-offset:-2px}
.doc-landing-history-top{display:flex;align-items:center;gap:8px;width:100%;min-width:0}
.doc-landing-history-badge{flex:none;min-width:44px;height:20px;padding:0 6px;border-radius:var(--fr-radius-xs);background:var(--fr-neutral-badge-bg);color:var(--fr-neutral-badge-ink);font-family:var(--fr-font-mono);letter-spacing:.02em}
.doc-landing-history-badge[data-tone="coral"]{background:var(--fr-color-brand-soft);color:var(--fr-color-brand-on-soft)}
.doc-landing-history-badge[data-tone="teal"]{background:var(--fr-info-soft);color:var(--fr-info)}
.doc-landing-history-badge[data-tone="sand"]{background:var(--fr-warning-soft);color:var(--fr-warning)}
.doc-landing-history-badge[data-tone="violet"]{background:var(--fr-success-soft);color:var(--fr-success)}
.doc-landing-history-title{flex:1;min-width:0;font-size:var(--fr-text-base);font-weight:600;color:var(--fr-color-ink)}
.doc-landing-history-time{flex:none;font-size:var(--fr-text-xs);color:var(--fr-color-muted);font-variant-numeric:tabular-nums;transition:opacity var(--fr-duration-micro) var(--fr-ease-out)}
.doc-landing-history-detail{width:100%;min-width:0;font-size:var(--fr-text-xs);color:var(--fr-color-muted);font-variant-numeric:tabular-nums}
.doc-landing-history-footer{display:flex;align-items:center;gap:10px;width:100%;min-width:0}
.doc-landing-history-progress{flex:1;display:block;width:100%;height:4px;border-radius:var(--fr-radius-full);background:var(--fr-border-subtle);overflow:hidden}
.doc-landing-history-progress i{display:block;width:100%;height:100%;border-radius:var(--fr-radius-full);transform-origin:left center}
.doc-landing-history-progress i.is-progress{background:var(--fr-color-brand)}
.doc-landing-history-progress i.is-complete{background:var(--fr-success-indicator)}
.doc-landing-history-status{flex:none;min-height:18px;padding:0 6px;border-radius:var(--fr-radius-full);background:var(--fr-neutral-badge-bg);color:var(--fr-neutral-badge-ink);font-variant-numeric:tabular-nums}
.doc-landing-history-status.is-complete{background:var(--fr-success-soft);color:var(--fr-success)}
.doc-landing-history-status.is-progress{background:var(--fr-color-brand-soft);color:var(--fr-color-brand-on-soft)}
.doc-landing-history-status.is-ocr{background:var(--fr-warning-soft);color:var(--fr-warning)}
.doc-landing-history-remove{position:absolute;top:9px;right:10px;width:24px;height:24px;border-radius:var(--fr-radius-xs);opacity:0;pointer-events:none}
.doc-landing-history-item:hover .doc-landing-history-remove,.doc-landing-history-item:focus-within .doc-landing-history-remove{opacity:1;pointer-events:auto}
.doc-landing-history-remove:hover:not(:disabled){color:var(--fr-danger);background:var(--fr-danger-soft)}
.doc-landing :is(button,.doc-landing-drop,.doc-landing-url-bar,.doc-landing-library-search,.doc-landing-history-item){transition:background-color var(--fr-duration-micro) var(--fr-ease-out),border-color var(--fr-duration-micro) var(--fr-ease-out),color var(--fr-duration-micro) var(--fr-ease-out),opacity var(--fr-duration-micro) var(--fr-ease-out),transform var(--fr-duration-instant) var(--fr-ease-out)}
@media (hover:hover){.doc-landing-history-item:hover .doc-landing-history-time,.doc-landing-history-item:focus-within .doc-landing-history-time{opacity:0}}
@media (max-width:960px){.doc-landing{display:flex;flex-direction:column;height:auto;min-height:100dvh;overflow:visible}.doc-landing-stage{height:auto;border-right:0;border-bottom:1px solid var(--fr-border-subtle)}.doc-landing-sheet,.doc-landing-history-list{overflow:visible}.doc-landing-header{padding:0 var(--fr-space-4)}.doc-landing-primary{padding:var(--fr-space-5) var(--fr-space-4) var(--fr-space-4)}.doc-landing-headline{font-size:24px}.doc-landing-drop{min-height:210px;padding:32px 20px 26px}.doc-landing-library{height:auto;padding:var(--fr-space-5) var(--fr-space-4) var(--fr-space-6)}.doc-landing-history-list{-webkit-mask-image:none;mask-image:none}}
@media (max-width:520px){.doc-landing-preset-pill{grid-template-columns:minmax(0,1fr)}.doc-landing-preset-segment.is-langs{justify-content:flex-start}}
@media (prefers-reduced-motion:reduce){.doc-landing-progress.is-indeterminate .doc-landing-progress-bar{animation:none;transform:scaleX(.5)}.doc-landing-chip{transition:none}}
:root[data-reduced-motion="true"] .doc-landing-progress.is-indeterminate .doc-landing-progress-bar{animation:none;transform:scaleX(.5)}
:root[data-reduced-motion="true"] .doc-landing-chip{transition:none}
@media (forced-colors:active){.doc-landing-drop:focus-visible,.doc-landing-url-bar:focus-within,.doc-landing-library-search:focus-within,.doc-landing-preset-pill:focus-visible{outline:2px solid Highlight;outline-offset:2px}.doc-landing-filter-pill[aria-pressed="true"]{outline:1px solid Highlight}}
@media (any-pointer:coarse){.doc-landing-history-top{padding-right:30px}.doc-landing-history-remove{opacity:1;pointer-events:auto;min-width:32px;min-height:32px;top:6px;right:6px}.doc-landing-sample-link,.doc-landing-sample-btn,.doc-landing-filter-pill{min-height:36px}}
</style>
