<!--
 @file src/app/document-translation/components/WorkspaceTopbar.vue
 文件职责：实现文档翻译工作台的 52px 单行三区顶部栏（V10 双栏 Studio 克制壳层），彻底替换旧版多排工具栏与 display: contents 布局。
 主要内容：左区包含返回首页、侧栏开关与文档标题/进度摘要；中区包含恒定 font-weight: 500 的三段式阅读模式控件（原文 | 双语 | 译文）与紧凑页码/控件插槽；右区包含配置预设胶囊、动态主操作拆分按钮（空闲：开始翻译/随读即译；运行：暂停 XX% 或随读 XX%；完成：导出双语）、统一 Aa 外观弹层、搜索开关与 ⋯ 更多菜单；底部以纯 GPU scaleX() 进度细线呈现进度。
 模块边界：零 Element Plus 依赖，仅消费 --fr-* 语义令牌并向 DocumentWorkspace 发射明确用户意图，不直接发起翻译或导出。
-->
<template>
  <header class="fr-doc-topbar" :aria-label="labels.topbarAria" data-testid="workspace-topbar">
    <div class="fr-doc-topbar-left">
      <button
        type="button"
        class="fr-doc-topbar-icon-btn"
        :aria-label="labels.backHome"
        :title="labels.backHome"
        :disabled="backDisabled"
        data-testid="workspace-back-button"
        @click="emit('back')"
      >
        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M12.5 4.5 7 10l5.5 5.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>

      <button
        type="button"
        class="fr-doc-topbar-icon-btn"
        :class="{ 'is-active': sidebarOpen }"
        :aria-expanded="sidebarOpen"
        :aria-label="labels.toggleSidebar"
        :title="labels.toggleSidebar"
        data-testid="workspace-sidebar-toggle"
        @click="emit('toggle-sidebar')"
      >
        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" stroke="currentColor" stroke-width="1.4" />
          <path d="M7.5 3.5v13" stroke="currentColor" stroke-width="1.4" />
        </svg>
        <span v-if="queueCount > 1" class="fr-doc-topbar-count">{{ queueCount }}</span>
      </button>

      <div class="fr-doc-topbar-heading">
        <h1 class="fr-doc-topbar-title" data-i18n-ignore :title="title">{{ title }}</h1>
        <p class="fr-doc-topbar-meta" role="status" :title="statusTooltip || translatedMetaTooltip || progressLabel">
          <span v-if="hasStatusMeta" class="fr-doc-status-dot" :class="statusDotClass" aria-hidden="true" />
          <span v-if="statusText">{{ statusText }}</span>
          <span v-if="showProgress && compactProgressText" class="fr-doc-topbar-progress-text" data-testid="document-translation-count"><span v-if="statusText" class="fr-doc-topbar-sep" aria-hidden="true">·</span>{{ compactProgressText }}</span>
          <span v-if="translatedMetaLabel" class="fr-doc-topbar-meta-time" :title="translatedMetaTooltip" data-testid="document-translated-meta"><span v-if="statusText || (showProgress && compactProgressText)" class="fr-doc-topbar-sep" aria-hidden="true">·</span>{{ translatedMetaLabel }}</span>
          <a
            v-if="articleSourceUrl"
            class="fr-doc-topbar-source-link"
            :href="articleSourceUrl"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="web-article-source"
          >{{ labels.viewSourceUrl }}</a>
        </p>
      </div>
    </div>

    <div class="fr-doc-topbar-center">
      <div v-if="readerTab === 'read'" class="fr-doc-segmented" role="group" :aria-label="labels.readingModeAria">
        <button
          v-for="item in modeOptions"
          :key="item.value"
          type="button"
          class="fr-doc-segmented-item"
          :class="{ selected: previewMode === item.value }"
          :aria-pressed="previewMode === item.value"
          :disabled="!canCompare && item.value !== 'source'"
          @click="emit('update:previewMode', item.value)"
        >
          {{ item.label }}
        </button>
      </div>
      <div v-else class="fr-doc-segmented" role="group" :aria-label="labels.workspaceTabAria">
        <button
          type="button"
          class="fr-doc-segmented-item"
          @click="emit('update:readerTab', 'read')"
        >
          {{ labels.tabRead }}
        </button>
        <button
          type="button"
          class="fr-doc-segmented-item selected"
          aria-pressed="true"
        >
          {{ labels.tabEdit }}
        </button>
      </div>

      <div v-if="$slots.centerExtra" class="fr-doc-topbar-center-extra">
        <slot name="centerExtra" />
      </div>
    </div>

    <div class="fr-doc-topbar-right">
      <slot name="activity" />

      <button
        ref="presetPillRef"
        type="button"
        class="fr-doc-preset-pill"
        :class="`is-${presetStatus}`"
        :aria-expanded="configOpen"
        aria-haspopup="dialog"
        :title="presetTooltip"
        data-testid="workspace-config-pill"
        @click="emit('toggle-config', presetPillRef)"
      >
        <span class="fr-doc-preset-dot" :class="`is-${presetStatus}`" aria-hidden="true" />
        <span class="fr-doc-preset-service" data-i18n-ignore>{{ presetService }}</span>
        <span class="fr-doc-preset-sep" aria-hidden="true">·</span>
        <span class="fr-doc-preset-langs" data-i18n-ignore>{{ presetLanguages }}</span>
        <UiIcon name="chevron-down" :size="12" />
      </button>

      <div
        v-if="showPrimaryCta"
        ref="translateSplitRef"
        class="fr-doc-split-cta"
        :data-state="ctaState"
        :data-emphasis="translateEmphasis"
        :class="{ 'is-open': openMenu === 'translate' }"
        data-testid="translate-split-button"
      >
        <FrBorderBeam :active="ctaState === 'running'" radius="var(--fr-radius-sm, 8px)" />
        <button
          v-if="ctaState === 'running'"
          type="button"
          class="fr-doc-split-primary is-running"
          data-testid="translate-split-primary"
          @click="emit('pause-translation')"
        >
          <span class="fr-doc-cta-spinner" aria-hidden="true" />
          <span>{{ jitActive ? labels.jitRunning : labels.pausePercent }}</span>
        </button>
        <button
          v-else
          type="button"
          class="fr-doc-split-primary"
          :class="`is-${translateEmphasis}`"
          data-testid="translate-split-primary"
          :disabled="translateDisabled"
          @click="emit('start-translation')"
        >
          <span>{{ translateLabel }}</span>
        </button>

        <span class="fr-doc-split-divider" aria-hidden="true" />
        <button
          type="button"
          class="fr-doc-split-caret"
          :class="`is-${translateEmphasis}`"
          aria-haspopup="menu"
          :aria-expanded="openMenu === 'translate'"
          :aria-label="labels.moreTranslateActions"
          data-testid="translate-split-caret"
          :disabled="ctaState !== 'running' && translateDisabled"
          @click.stop="toggleMenu('translate')"
        >
          <UiIcon name="chevron-down" :size="12" />
        </button>

        <div
          v-if="openMenu === 'translate'"
          class="fr-doc-cta-menu"
          role="menu"
          data-testid="translate-split-menu"
          @keydown.esc.stop.prevent="closeMenus(true)"
        >
          <template v-if="ctaState === 'running'">
            <button
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              @click="closeMenus(false); emit('pause-translation')"
            >
              <span>{{ jitActive ? labels.stopJit : labels.pause }}</span>
            </button>
            <button
              v-if="jitActive"
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              data-testid="translate-menu-switch-full"
              @click="closeMenus(false); emit('switch-to-full')"
            >
              <span>{{ labels.switchFull }}</span>
            </button>
            <button
              v-else
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              data-testid="translate-menu-switch-jit"
              @click="closeMenus(false); emit('start-jit-translation')"
            >
              <span>{{ labels.jitLabel }}</span>
            </button>
          </template>
          <template v-else>
            <button
              type="button"
              role="menuitem"
              class="fr-doc-menu-item is-stacked"
              data-testid="translate-menu-jit"
              :disabled="translateDisabled"
              @click="closeMenus(false); emit('start-jit-translation')"
            >
              <span>{{ labels.jitLabel }}</span>
              <small>{{ labels.jitHint }}</small>
            </button>
            <button
              v-if="showResume"
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              data-testid="translate-menu-resume"
              @click="closeMenus(false); emit('resume-translation')"
            >
              <span>{{ labels.resume }}</span>
            </button>
            <button
              v-if="showRetryFailed"
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              data-testid="translate-menu-retry-failed"
              @click="closeMenus(false); emit('resume-translation')"
            >
              <span>{{ labels.retryFailed }}</span>
            </button>
            <button
              v-if="showRetranslateAll"
              type="button"
              role="menuitem"
              class="fr-doc-menu-item is-stacked"
              data-testid="translate-menu-retranslate-all"
              @click="closeMenus(false); emit('retranslate-all')"
            >
              <span>{{ labels.retranslateAll }}</span>
              <small>{{ labels.retranslateAllHint }}</small>
            </button>
            <template v-if="showPdfScope">
              <div class="fr-doc-menu-sep" role="separator" />
              <span class="fr-doc-menu-heading">{{ labels.pdfScopeHeading }}</span>
              <button
                type="button"
                role="menuitemradio"
                class="fr-doc-menu-item"
                :aria-checked="pdfScopeMode === 'all'"
                data-testid="translate-menu-scope-all"
                @click="closeMenus(false); emit('select-pdf-scope', 'all')"
              >
                <span>{{ labels.pdfScopeAll }}</span>
                <span v-if="pdfScopeMode === 'all'" aria-hidden="true">✓</span>
              </button>
              <button
                type="button"
                role="menuitemradio"
                class="fr-doc-menu-item"
                :aria-checked="pdfScopeMode === 'current'"
                data-testid="translate-menu-scope-current"
                @click="closeMenus(false); emit('select-pdf-scope', 'current')"
              >
                <span>{{ labels.pdfScopeCurrent }}</span>
                <span v-if="pdfScopeMode === 'current'" aria-hidden="true">✓</span>
              </button>
              <button
                type="button"
                role="menuitemradio"
                class="fr-doc-menu-item"
                :aria-checked="pdfScopeMode === 'range'"
                data-testid="translate-menu-scope-custom"
                @click="closeMenus(false); emit('open-pdf-scope-settings')"
              >
                <span>{{ labels.pdfScopeCustom }}</span>
                <span v-if="pdfScopeMode === 'range'" aria-hidden="true">✓</span>
              </button>
            </template>
            <template v-if="showRerecognizePage">
              <div class="fr-doc-menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                class="fr-doc-menu-item"
                data-testid="translate-menu-rerecognize-page"
                @click="closeMenus(false); emit('rerecognize-page')"
              >
                <span>{{ labels.rerecognizePage }}</span>
              </button>
            </template>
          </template>
        </div>
      </div>

      <div
        v-if="showExportSplit"
        ref="exportSplitRef"
        class="fr-doc-split-cta"
        :data-emphasis="exportEmphasis"
        :class="{ 'is-open': openMenu === 'export' }"
        data-testid="download-split-button"
      >
        <button
          type="button"
          class="fr-doc-split-primary"
          :class="`is-${exportEmphasis}`"
          data-testid="download-split-primary"
          :disabled="!canDirectExport"
          @click="emit('direct-download', 'bilingual')"
        >
          <span>{{ preparingDownload ? labels.exporting : (ctaState === 'complete' ? labels.exportBilingual : labels.exportShort) }}</span>
        </button>

        <span class="fr-doc-split-divider" aria-hidden="true" />
        <button
          type="button"
          class="fr-doc-split-caret"
          :class="`is-${exportEmphasis}`"
          aria-haspopup="menu"
          :aria-expanded="openMenu === 'export'"
          :aria-label="labels.moreExportActions"
          data-testid="download-split-caret"
          :disabled="!canOpenExportMenu"
          @click.stop="toggleMenu('export')"
        >
          <UiIcon name="chevron-down" :size="12" />
        </button>

        <DocumentExportMenu
          v-if="openMenu === 'export'"
          :can-direct-export="canDirectExport"
          :show-original-option="showOriginalOption"
          :show-pdf-options="isPdf"
          :disabled="queueBusy"
          :pdf-presentation="downloadPdfPresentation"
          :pdf-quality-preset="downloadPdfQualityPreset"
          :quality-presets="downloadPdfQualityPresets"
          :labels="exportMenuLabels"
          @close="closeMenus(true)"
          @direct-download="closeMenus(false); emit('direct-download', $event)"
          @download-original="closeMenus(false); emit('download-original')"
          @export-archive="closeMenus(false); emit('export-archive')"
          @update:pdf-presentation="emit('update:downloadPdfPresentation', $event)"
          @update:pdf-quality-preset="emit('update:downloadPdfQualityPreset', $event)"
          @more-options="closeMenus(false); emit('open-download')"
        />
      </div>

      <slot name="appearance" />

      <FrThemeToggle
        :mode="themeMode"
        :is-dark="isDarkTheme"
        size="sm"
        @toggle="handleThemeToggle"
      />

      <button
        type="button"
        class="fr-doc-topbar-icon-btn"
        :aria-label="labels.search"
        :title="labels.search"
        data-testid="workspace-search-button"
        @click="emit('search')"
      >
        <UiIcon name="search" :size="15" />
      </button>

      <div ref="moreWrapRef" class="fr-doc-more-wrap">
        <button
          ref="moreTriggerRef"
          type="button"
          class="fr-doc-topbar-icon-btn"
          :class="{ 'is-active': openMenu === 'more' }"
          aria-haspopup="menu"
          :aria-expanded="openMenu === 'more'"
          :aria-label="labels.more"
          :title="labels.more"
          data-testid="workspace-more-button"
          @click.stop="toggleMenu('more')"
        >
          <span class="fr-doc-ellipsis" aria-hidden="true">⋯</span>
        </button>

        <div
            v-if="openMenu === 'more'"
            class="fr-doc-cta-menu"
            role="menu"
            data-testid="workspace-more-menu"
            @keydown.esc.stop.prevent="closeMenus(true)"
          >
            <button
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              data-testid="more-toggle-editor"
              @click="closeMenus(false); emit('update:readerTab', readerTab === 'edit' ? 'read' : 'edit')"
            >
              <span>{{ readerTab === 'edit' ? labels.tabRead : labels.tabEdit }}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              @click="closeMenus(false); emit('enter-focus')"
            >
              <span>{{ labels.focusMode }}</span>
            </button>
            <button
              v-if="showReadAlong"
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              data-testid="read-along-open-button"
              @click="closeMenus(false); emit('toggle-read-along')"
            >
              <span>{{ labels.readAlong }}</span>
              <span v-if="readAlongOpen" aria-hidden="true">✓</span>
            </button>
            <button
              v-if="showSaveMaterial"
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              :disabled="saveMaterialDisabled"
              @click="closeMenus(false); emit('save-material')"
            >
              <span>{{ saveMaterialLabel }}</span>
            </button>
            <div class="fr-doc-menu-sep" role="separator" />
            <button
              v-if="!showExportSplit && canOpenExportMenu"
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              @click="closeMenus(false); emit('open-download')"
            >
              <span>{{ labels.moreExportActions }}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              :disabled="queueBusy"
              @click="closeMenus(false); emit('change-document')"
            >
              <span>{{ labels.changeDocument }}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="fr-doc-menu-item"
              @click="closeMenus(false); emit('open-global-settings')"
            >
              <span>{{ labels.globalSettings }}</span>
            </button>
          </div>
      </div>
    </div>

    <div
      v-if="showProgress"
      class="fr-doc-topbar-progress"
      :class="{ 'is-complete': ctaState === 'complete', 'is-idle': progress === 0 && ctaState !== 'running' }"
      role="progressbar"
      :aria-label="labels.progressAria"
      :aria-valuetext="progressLabel"
      :aria-valuenow="progress"
      aria-valuemin="0"
      aria-valuemax="100"
      data-testid="document-translation-progress"
    >
      <i :style="{ transform: `scaleX(${Math.max(0, Math.min(1, progress / 100))})` }" />
    </div>
  </header>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue';
import FrBorderBeam from '@/src/ui/components/FrBorderBeam.vue';
import FrThemeToggle, {type ThemeToggleMode} from '@/src/ui/components/FrThemeToggle.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {config as runtimeConfig, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import DocumentExportMenu, {type DocumentExportMenuLabels} from './DocumentExportMenu.vue';

export interface WorkspaceTopbarLabels {
  topbarAria: string;
  backHome: string;
  toggleSidebar: string;
  viewSourceUrl: string;
  readingModeAria: string;
  workspaceTabAria: string;
  modeSource: string;
  modeBilingual: string;
  modeTranslated: string;
  tabRead: string;
  tabEdit: string;
  jitLabel: string;
  jitHint: string;
  jitRunning: string;
  stopJit: string;
  switchFull: string;
  pause: string;
  pausePercent: string;
  exportBilingual: string;
  exportShort: string;
  exporting: string;
  moreTranslateActions: string;
  moreExportActions: string;
  resume: string;
  retryFailed: string;
  retranslateAll: string;
  retranslateAllHint: string;
  pdfScopeHeading: string;
  pdfScopeAll: string;
  pdfScopeCurrent: string;
  pdfScopeCustom: string;
  rerecognizePage: string;
  search: string;
  more: string;
  focusMode: string;
  readAlong: string;
  changeDocument: string;
  globalSettings: string;
  progressAria: string;
}

const props = defineProps<{
  title: string;
  statusText: string;
  progress: number;
  showProgress: boolean;
  progressLabel: string;
  compactProgressText: string;
  statusTooltip?: string;
  translatedMetaLabel?: string;
  translatedMetaTooltip?: string;
  articleSourceUrl?: string | null;
  sidebarOpen: boolean;
  queueCount: number;
  backDisabled: boolean;
  readerTab: 'read' | 'edit';
  previewMode: 'source' | 'bilingual' | 'translated';
  canCompare: boolean;
  configOpen: boolean;
  presetStatus: 'ready' | 'warning' | 'paused';
  presetService: string;
  presetLanguages: string;
  presetTooltip: string;
  ctaState: 'idle' | 'running' | 'complete';
  runState?: 'ready' | 'paused' | 'failed';
  hasTranslation: boolean;
  jitActive: boolean;
  showPrimaryCta: boolean;
  translateLabel: string;
  translateDisabled: boolean;
  preparingDownload: boolean;
  canDirectExport: boolean;
  canOpenExportMenu: boolean;
  showOriginalOption: boolean;
  isPdf: boolean;
  queueBusy: boolean;
  downloadPdfPresentation: 'layout' | 'readable';
  downloadPdfQualityPreset: string;
  downloadPdfQualityPresets: ReadonlyArray<{value: string; label: string}>;
  showResume: boolean;
  showRetryFailed: boolean;
  showRetranslateAll: boolean;
  showPdfScope: boolean;
  pdfScopeMode: 'all' | 'current' | 'range';
  showRerecognizePage: boolean;
  showReadAlong: boolean;
  readAlongOpen: boolean;
  showSaveMaterial: boolean;
  saveMaterialDisabled: boolean;
  saveMaterialLabel: string;
  labels: WorkspaceTopbarLabels;
  exportMenuLabels: DocumentExportMenuLabels;
}>();

const emit = defineEmits<{
  (event: 'back'): void;
  (event: 'toggle-sidebar'): void;
  (event: 'update:previewMode', value: 'source' | 'bilingual' | 'translated'): void;
  (event: 'update:readerTab', value: 'read' | 'edit'): void;
  (event: 'toggle-config', anchor: HTMLElement | null): void;
  (event: 'start-translation'): void;
  (event: 'start-jit-translation'): void;
  (event: 'switch-to-full'): void;
  (event: 'pause-translation'): void;
  (event: 'resume-translation'): void;
  (event: 'retranslate-all'): void;
  (event: 'select-pdf-scope', mode: 'all' | 'current'): void;
  (event: 'open-pdf-scope-settings'): void;
  (event: 'rerecognize-page'): void;
  (event: 'direct-download', mode: 'bilingual' | 'translated'): void;
  (event: 'download-original'): void;
  (event: 'export-archive'): void;
  (event: 'update:downloadPdfPresentation', value: 'layout' | 'readable'): void;
  (event: 'update:downloadPdfQualityPreset', value: string): void;
  (event: 'open-download'): void;
  (event: 'search'): void;
  (event: 'enter-focus'): void;
  (event: 'toggle-read-along'): void;
  (event: 'save-material'): void;
  (event: 'change-document'): void;
  (event: 'open-global-settings'): void;
}>();

const presetPillRef = ref<HTMLElement | null>(null);
const translateSplitRef = ref<HTMLElement | null>(null);
const exportSplitRef = ref<HTMLElement | null>(null);
const moreWrapRef = ref<HTMLElement | null>(null);
const moreTriggerRef = ref<HTMLButtonElement | null>(null);
const openMenu = ref<'translate' | 'export' | 'more' | null>(null);

function normalizeThemeMode(value: unknown): ThemeToggleMode {
  return value === 'dark' || value === 'light' || value === 'auto' ? value : 'auto';
}

const darkMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;
const systemDark = ref(Boolean(darkMedia?.matches));
const themeMode = ref<ThemeToggleMode>(normalizeThemeMode(runtimeConfig.theme));
const isDarkTheme = computed(() => themeMode.value === 'dark' || (themeMode.value === 'auto' && systemDark.value));
let unsubscribeThemeConfig: (() => void) | undefined;

function handleSystemThemeChange(): void {
  systemDark.value = Boolean(darkMedia?.matches);
}

function syncThemeFromConfig(): void {
  themeMode.value = normalizeThemeMode(runtimeConfig.theme);
}

async function handleThemeToggle(nextMode: ThemeToggleMode): Promise<void> {
  themeMode.value = nextMode;
  runtimeConfig.theme = nextMode;
  if (typeof document !== 'undefined') {
    const dark = nextMode === 'dark' || (nextMode === 'auto' && systemDark.value);
    document.documentElement.classList.toggle('dark', dark);
  }
  try {
    await requestConfigPatch({theme: nextMode});
  } catch {
    // Keep optimistic theme locally when config bridge is unavailable.
  }
}

onMounted(() => {
  if (typeof subscribeConfig === 'function') {
    unsubscribeThemeConfig = subscribeConfig(syncThemeFromConfig);
  }
  if (darkMedia && typeof darkMedia.addEventListener === 'function') {
    darkMedia.addEventListener('change', handleSystemThemeChange);
  }
});

const translateEmphasis = computed<'primary' | 'running' | 'secondary'>(() =>
  props.ctaState === 'running' ? 'running' : props.ctaState === 'complete' ? 'secondary' : 'primary',
);
const exportEmphasis = computed<'primary' | 'secondary'>(() =>
  props.ctaState === 'complete' ? 'primary' : 'secondary',
);
const showExportSplit = computed(() =>
  props.ctaState === 'complete' || (props.hasTranslation && props.ctaState !== 'running' && props.canOpenExportMenu),
);
const hasStatusMeta = computed(() =>
  Boolean(props.statusText || (props.showProgress && props.compactProgressText) || props.translatedMetaLabel || props.articleSourceUrl),
);
const statusDotClass = computed<'is-complete' | 'is-running' | 'is-paused' | 'is-failed' | 'is-idle'>(() => {
  if (props.ctaState === 'complete') return 'is-complete';
  if (props.ctaState === 'running') return 'is-running';
  if (props.runState === 'failed') return 'is-failed';
  if (props.runState === 'paused') return 'is-paused';
  return 'is-idle';
});

const modeOptions = computed(() => [
  {value: 'source' as const, label: props.labels.modeSource},
  {value: 'bilingual' as const, label: props.labels.modeBilingual},
  {value: 'translated' as const, label: props.labels.modeTranslated},
]);

function toggleMenu(menu: 'translate' | 'export' | 'more'): void {
  openMenu.value = openMenu.value === menu ? null : menu;
}

function closeMenus(restoreFocus = false): void {
  const prev = openMenu.value;
  openMenu.value = null;
  if (restoreFocus) {
    void nextTick(() => {
      if (prev === 'more') moreTriggerRef.value?.focus?.();
      else if (prev === 'export') exportSplitRef.value?.querySelector<HTMLButtonElement>('.fr-doc-split-caret')?.focus?.();
      else translateSplitRef.value?.querySelector<HTMLButtonElement>('.fr-doc-split-caret')?.focus?.();
    });
  }
}

function handleOutsidePointerDown(event: PointerEvent): void {
  const target = event.target as Node | null;
  if (!target) return;
  if (openMenu.value === 'translate' && translateSplitRef.value?.contains(target)) return;
  if (openMenu.value === 'export' && exportSplitRef.value?.contains(target)) return;
  if (openMenu.value === 'more' && moreWrapRef.value?.contains(target)) return;
  closeMenus(false);
}

watch(openMenu, (menu) => {
  if (menu) window.addEventListener('pointerdown', handleOutsidePointerDown, true);
  else window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
});

onBeforeUnmount(() => {
  unsubscribeThemeConfig?.();
  unsubscribeThemeConfig = undefined;
  if (darkMedia && typeof darkMedia.removeEventListener === 'function') {
    darkMedia.removeEventListener('change', handleSystemThemeChange);
  }
  window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
});
</script>

<style>
.fr-doc-topbar {
  position: relative;
  height: 52px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: var(--fr-space-3);
  padding: 0 var(--fr-space-4);
  border-bottom: 1px solid var(--fr-border-subtle);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  z-index: 40;
}

.fr-doc-topbar-left {
  display: flex;
  align-items: center;
  gap: var(--fr-space-1);
  min-width: 0;
}

.fr-doc-topbar-center {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--fr-space-2);
  min-width: 0;
}

.fr-doc-topbar-center-extra {
  display: flex;
  align-items: center;
  gap: var(--fr-space-1);
  min-width: 0;
}

.fr-doc-topbar-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--fr-space-1);
  min-width: 0;
}

.fr-doc-topbar-icon-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  flex-shrink: 0;
  border: 0;
  border-radius: var(--fr-radius-sm);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
}

.fr-doc-topbar-icon-btn svg {
  width: 16px;
  height: 16px;
}

.fr-doc-topbar-icon-btn:hover:not(:disabled),
.fr-doc-topbar-icon-btn.is-active {
  background: var(--fr-nav-hover);
  color: var(--fr-color-ink);
}

.fr-doc-topbar-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.fr-doc-topbar-count {
  position: absolute;
  top: 1px;
  right: 1px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  line-height: 14px;
  font-variant-numeric: tabular-nums;
}

.fr-doc-ellipsis {
  font-size: var(--fr-text-md);
  line-height: 1;
}

.fr-doc-topbar-heading {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-left: var(--fr-space-1);
}

.fr-doc-topbar-title {
  margin: 0;
  font-size: var(--fr-text-base);
  font-weight: 500;
  line-height: var(--fr-leading-tight);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fr-doc-topbar-meta {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fr-text-xs);
  line-height: 1.2;
  color: var(--fr-color-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
}

.fr-doc-status-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-muted);
}

.fr-doc-status-dot.is-complete {
  background: var(--fr-success-indicator);
}

.fr-doc-status-dot.is-running {
  background: var(--fr-color-brand);
}

.fr-doc-status-dot.is-paused,
.fr-doc-status-dot.is-failed {
  background: var(--fr-warning);
}

.fr-doc-status-dot.is-idle {
  background: var(--fr-color-muted);
}

.fr-doc-topbar-source-link {
  color: var(--fr-color-brand-strong);
  text-decoration: none;
}

.fr-doc-topbar-source-link:hover {
  text-decoration: underline;
}

.fr-doc-topbar .fr-doc-segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-md);
  background: var(--fr-field-bg);
}

.fr-doc-topbar .fr-doc-segmented-item {
  min-height: 24px;
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.fr-doc-topbar .fr-doc-segmented-item:hover:not(:disabled):not(.selected) {
  color: var(--fr-color-ink);
}

.fr-doc-topbar .fr-doc-segmented-item.selected {
  background: var(--fr-thumb-bg);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-thumb);
}

.fr-doc-topbar .fr-doc-segmented-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fr-doc-topbar .fr-doc-preset-pill {
  max-width: clamp(210px, 24vw, 320px);
  min-width: 0;
  flex-shrink: 1;
  min-height: 30px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 var(--fr-space-2) 0 10px;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.fr-doc-topbar .fr-doc-preset-pill:hover {
  background: var(--fr-color-surface-hover);
  border-color: var(--fr-color-line-strong);
}

.fr-doc-preset-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: var(--fr-radius-full);
  background: var(--fr-success-indicator);
}

.fr-doc-preset-dot.is-warning {
  background: var(--fr-warning);
}

.fr-doc-preset-dot.is-paused {
  background: var(--fr-color-muted);
}

.fr-doc-preset-service,
.fr-doc-preset-langs {
  overflow: hidden;
  text-overflow: ellipsis;
}

.fr-doc-preset-sep {
  color: var(--fr-color-muted);
}

.fr-doc-split-cta {
  position: relative;
  display: inline-flex;
  align-items: stretch;
  height: 30px;
  border-radius: var(--fr-radius-sm);
  overflow: visible;
  flex-shrink: 0;
}

.fr-doc-split-primary,
.fr-doc-split-caret {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 0;
  font-size: var(--fr-text-xs);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
}

.fr-doc-split-primary {
  padding: 0 11px;
  border-radius: var(--fr-radius-sm) 0 0 var(--fr-radius-sm);
}

.fr-doc-split-caret {
  width: 24px;
  padding: 0;
  border-radius: 0 var(--fr-radius-sm) var(--fr-radius-sm) 0;
}

.fr-doc-topbar-sep {
  margin-inline: 4px;
  opacity: 0.7;
}

.fr-doc-topbar-meta-time .fr-doc-topbar-sep,
.fr-doc-topbar-progress-text .fr-doc-topbar-sep {
  margin-inline-start: 0;
}

.fr-doc-split-primary.is-primary,
.fr-doc-split-caret.is-primary {
  background: var(--fr-color-brand-action);
  color: var(--fr-on-brand);
}

.fr-doc-split-primary.is-primary:hover:not(:disabled),
.fr-doc-split-caret.is-primary:hover:not(:disabled) {
  background: var(--fr-color-brand-action-hover);
}

.fr-doc-split-primary:is(.is-running,.is-secondary),.fr-doc-split-caret:is(.is-running,.is-secondary){background:var(--fr-color-surface-soft);color:var(--fr-color-ink);border:1px solid var(--fr-color-line)}
.fr-doc-split-primary:is(.is-running,.is-secondary){border-right:0}
.fr-doc-split-caret:is(.is-running,.is-secondary){border-left:0}
.fr-doc-split-primary:is(.is-running,.is-secondary):hover:not(:disabled),.fr-doc-split-caret:is(.is-running,.is-secondary):hover:not(:disabled){background:var(--fr-color-surface-hover)}
.fr-doc-split-cta:is([data-emphasis="running"],[data-emphasis="secondary"]):has(> :is(.fr-doc-split-primary,.fr-doc-split-caret):hover:not(:disabled)) > :is(.fr-doc-split-primary,.fr-doc-split-caret){border-color:var(--fr-color-line-strong)}
.fr-doc-split-cta:is([data-emphasis="running"],[data-emphasis="secondary"]):has(> :is(.fr-doc-split-primary,.fr-doc-split-caret):hover:not(:disabled)) .fr-doc-split-divider{background:var(--fr-color-line-strong)}

.fr-doc-split-primary:active:not(:disabled),
.fr-doc-split-caret:active:not(:disabled) {
  transform: scale(0.98);
}

.fr-doc-split-primary:disabled,
.fr-doc-split-caret:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fr-doc-split-divider {
  width: 1px;
  background: color-mix(in srgb, var(--fr-on-brand) 24%, transparent);
}

.fr-doc-split-cta[data-emphasis="running"] .fr-doc-split-divider,
.fr-doc-split-cta[data-emphasis="secondary"] .fr-doc-split-divider {
  background: var(--fr-color-line);
}

.fr-doc-cta-spinner {
  width: 11px;
  height: 11px;
  border-radius: var(--fr-radius-full);
  border: 1.5px solid var(--fr-color-line-strong);
  border-top-color: var(--fr-color-brand);
  animation: fr-doc-spin 700ms linear infinite;
}

@keyframes fr-doc-spin {
  to {
    transform: rotate(360deg);
  }
}

.fr-doc-more-wrap {
  position: relative;
  display: inline-flex;
}

.fr-doc-cta-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 1100;
  min-width: 224px;
  max-width: min(280px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--fr-space-1);
  border-radius: var(--fr-radius-lg);
  border: 1px solid var(--fr-border-subtle);
  background: var(--fr-surface-elevated);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-md);
}

.fr-doc-cta-menu .fr-doc-menu-item {
  width: 100%;
  padding: 6px var(--fr-space-3);
  border-radius: var(--fr-radius-sm);
  font-size: var(--fr-text-sm);
  font-weight: 500;
}

.fr-doc-menu-item.is-stacked {
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
}

.fr-doc-menu-item small {
  font-size: var(--fr-text-xs);
  font-weight: 400;
  color: var(--fr-color-muted);
}

.fr-doc-menu-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fr-doc-menu-sep {
  height: 1px;
  margin: var(--fr-space-1) var(--fr-space-2);
  background: var(--fr-border-subtle);
}

.fr-doc-menu-heading {
  padding: var(--fr-space-1) var(--fr-space-3) 2px;
  font-size: var(--fr-text-xs);
  font-weight: 500;
  color: var(--fr-color-muted);
}

.fr-doc-topbar-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  overflow: hidden;
  background: transparent;
  pointer-events: none;
}

.fr-doc-topbar .fr-doc-segmented-item,.fr-doc-topbar .fr-doc-preset-pill,.fr-doc-split-primary,.fr-doc-split-caret{transition:background-color var(--fr-duration-micro) var(--fr-ease-out),border-color var(--fr-duration-micro) var(--fr-ease-out),color var(--fr-duration-micro) var(--fr-ease-out),transform var(--fr-duration-instant) var(--fr-ease-out)}
.fr-doc-topbar-progress i {
  display: block;
  width: 100%;
  height: 100%;
  transform-origin: left center;
  background: var(--fr-color-brand);
  transition: transform var(--fr-duration-fast) var(--fr-ease-out), opacity var(--fr-duration-fast) var(--fr-ease-out);
}

.fr-doc-topbar-progress.is-complete i {
  background: var(--fr-success-indicator);
  opacity: 0.65;
}

.fr-doc-topbar-progress.is-idle i {
  opacity: 0;
}

.fr-doc-cta-menu {
  animation: fr-doc-pop-in var(--fr-duration-fast) var(--fr-ease-out);
  transform-origin: top right;
}

@media (max-width: 1100px) {
  .fr-doc-topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fr-space-2);
    padding: 0 var(--fr-space-3);
  }
  .fr-doc-topbar-left {
    flex: 1 1 auto;
    min-width: 0;
  }
  .fr-doc-topbar-center,
  .fr-doc-topbar-right {
    flex: 0 0 auto;
  }
  .fr-doc-topbar-heading {
    overflow: hidden;
  }
  .fr-doc-topbar .fr-doc-preset-pill {
    max-width: 160px;
  }
  .fr-doc-preset-langs,
  .fr-doc-preset-sep,
  .fr-doc-topbar-meta-time {
    display: none;
  }
}

@media (max-width: 860px) {
  .fr-doc-topbar .fr-doc-preset-pill {
    flex-shrink: 0;
    padding: 0 8px;
    gap: 4px;
  }
  .fr-doc-preset-service {
    display: none;
  }
}

@media (max-width: 680px) {
  .fr-doc-topbar {
    gap: var(--fr-space-1);
    padding: 0 var(--fr-space-2);
  }
  .fr-doc-topbar-left {
    flex: 0 0 auto;
  }
  .fr-doc-topbar-heading {
    display: none;
  }
  .fr-doc-topbar .fr-doc-segmented-item {
    padding: 0 7px;
  }
  .fr-doc-split-primary {
    padding: 0 8px;
  }
  .fr-doc-split-caret {
    width: 20px;
  }
  .fr-doc-topbar-icon-btn {
    width: 28px;
    height: 28px;
  }
}
@media (prefers-reduced-motion:reduce){.fr-doc-cta-menu,.fr-doc-topbar-progress i,.fr-doc-cta-spinner{transition:none!important;animation:none!important}}
:root[data-reduced-motion="true"] :is(.fr-doc-cta-menu,.fr-doc-topbar-progress i,.fr-doc-cta-spinner){transition:none!important;animation:none!important}
</style>
