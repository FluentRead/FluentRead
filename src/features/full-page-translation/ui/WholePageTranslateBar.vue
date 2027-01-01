<!--
 * @file src/features/full-page-translation/ui/WholePageTranslateBar.vue
 * 文件职责：以 Google Translate 风格的顶部轻量悬浮条呈现当前网页整页翻译状态与所用引擎，并提供译文/双语/原文一键切换、目标语言重译、浏览器内置翻译语言包准备与回退操作、Google 网页翻译入口、失败重试、始终翻译当前网站与收起控制。
 * 主要内容：订阅 wholePageTranslateState、全文翻译进度与配置变更，在隔离 Shadow DOM 内按 FluentRead 澄明克制的亮暗双轨视觉系统渲染顶部胶囊条，展示引擎徽标与语言包下载/不可用提示，遵循界面动画与减弱动态效果偏好，并在窄屏下自动换行避免按钮裁切或横向溢出。
 * 模块边界：本组件只负责界面呈现与交互委托，不直接维护 DOM 翻译状态或注册全局热键；状态机归 content/wholePageTranslateState.ts，浏览器内置翻译准备归 content/browserBuiltinTranslate.ts，站点规则写回归 config store 的 requestConfigPatch，Shadow DOM 生命周期归 content/wholePageTranslateBar.ts。
 -->
<template>
  <Transition name="fr-whole-page-bar">
    <aside
      v-if="barState.visible"
      class="fr-whole-page-bar"
      :class="{
        'fr-dark': isDark,
        'fr-static': !animationsEnabled,
        'fr-translating': showSpinner,
        'fr-failed': showWarnDot,
        'fr-blocked': isBuiltinBlocked,
        'fr-original': !isBuiltinBlocked && !isDownloading && barState.viewMode === 'original',
      }"
      role="region"
      :aria-label="t('wholePageTranslate.bar.ariaLabel')"
      data-testid="whole-page-translate-bar"
      :data-view-mode="barState.viewMode"
      :data-target-language="barState.targetLanguage"
      :data-session-id="barState.activeSessionId"
      :data-active-engine="barState.activeEngine"
      :data-builtin-status="barState.builtinStatus"
    >
      <FrBorderBeam :active="showSpinner && animationsEnabled" radius="inherit" :duration-ms="3000" />
      <div
        class="fr-wpb-brand"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        :title="statusText"
      >
        <span v-if="showWarnDot" class="fr-wpb-dot fr-wpb-dot-warn" aria-hidden="true">!</span>
        <span v-else-if="showSpinner" class="fr-wpb-spinner" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span v-else-if="barState.viewMode === 'original'" class="fr-wpb-dot fr-wpb-dot-idle" aria-hidden="true" />
        <span v-else class="fr-wpb-dot fr-wpb-dot-ok" aria-hidden="true">
          <svg viewBox="0 0 12 12" fill="none">
            <path d="M2.5 6.2 4.8 8.5 9.5 3.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </span>
        <span v-if="showStatusText" class="fr-wpb-status-text">{{ statusText }}</span>
        <span v-else class="fr-wpb-sr-only">{{ statusText }}</span>
        <span
          class="fr-wpb-engine-badge"
          :class="{ 'is-builtin': barState.activeEngine === 'browser-builtin' }"
          :title="statusText"
          data-testid="whole-page-bar-engine"
        >
          {{ engineLabel }}
        </span>
      </div>

      <div class="fr-wpb-divider" aria-hidden="true" />

      <div
        v-if="!isBuiltinBlocked"
        class="fr-wpb-segmented"
        role="group"
        :aria-label="t('wholePageTranslate.bar.ariaLabel')"
      >
        <button
          type="button"
          class="fr-wpb-seg-btn"
          :class="{ 'is-active': barState.viewMode === 'single' }"
          :aria-pressed="barState.viewMode === 'single'"
          data-testid="whole-page-bar-mode-single"
          @click="handleViewMode('single')"
        >
          {{ t('wholePageTranslate.bar.modeTranslated') }}
        </button>
        <button
          type="button"
          class="fr-wpb-seg-btn"
          :class="{ 'is-active': barState.viewMode === 'bilingual' }"
          :aria-pressed="barState.viewMode === 'bilingual'"
          data-testid="whole-page-bar-mode-bilingual"
          @click="handleViewMode('bilingual')"
        >
          {{ t('wholePageTranslate.bar.modeBilingual') }}
        </button>
        <button
          type="button"
          class="fr-wpb-seg-btn"
          :class="{ 'is-active': barState.viewMode === 'original' }"
          :aria-pressed="barState.viewMode === 'original'"
          data-testid="whole-page-bar-mode-original"
          @click="handleViewMode('original')"
        >
          {{ t('wholePageTranslate.bar.modeOriginal') }}
        </button>
      </div>

      <template v-else>
        <button
          v-if="barState.builtinStatus === 'preparation-failed'"
          type="button"
          class="fr-wpb-action fr-wpb-primary-action"
          data-testid="whole-page-bar-prepare"
          @click="handlePrepareLanguagePack"
        >
          {{ t('wholePageTranslate.bar.prepareLanguagePack') }}
        </button>
        <button
          type="button"
          class="fr-wpb-action"
          :class="{ 'fr-wpb-primary-action': barState.builtinStatus !== 'preparation-failed' }"
          data-testid="whole-page-bar-use-default"
          @click="handleUseDefaultService"
        >
          {{ t('wholePageTranslate.bar.useDefaultService') }}
        </button>
      </template>

      <label class="fr-wpb-lang-wrap">
        <span class="fr-wpb-sr-only">{{ t('wholePageTranslate.bar.targetLanguageLabel') }}</span>
        <select
          class="fr-wpb-select"
          :value="barState.targetLanguage"
          :aria-label="t('wholePageTranslate.bar.targetLanguageLabel')"
          data-testid="whole-page-bar-language"
          @change="handleLanguageChange"
        >
          <option
            v-for="option in languageOptions"
            :key="option.value"
            :value="option.value"
          >
            {{ option.label }}
          </option>
        </select>
      </label>

      <button
        v-if="canRetry && !isBuiltinBlocked"
        type="button"
        class="fr-wpb-action fr-wpb-retry"
        data-testid="whole-page-bar-retry"
        @click="handleRetry"
      >
        {{ t('wholePageTranslate.bar.retryFailed') }}
      </button>

      <button
        v-if="canOpenGoogleWeb"
        type="button"
        class="fr-wpb-action fr-wpb-google-web"
        :class="{ 'fr-wpb-icon-btn': !isBuiltinBlocked }"
        :aria-label="t('wholePageTranslate.bar.openGoogleWebTranslate')"
        :title="t('wholePageTranslate.bar.openGoogleWebTranslate')"
        data-testid="whole-page-bar-google-web"
        @click="handleOpenGoogleWebTranslate"
      >
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="5.75" stroke="currentColor" stroke-width="1.35" />
          <ellipse cx="8" cy="8" rx="2.65" ry="5.75" stroke="currentColor" stroke-width="1.25" />
          <path d="M2.6 8h10.8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" />
        </svg>
        <span v-if="isBuiltinBlocked">{{ t('wholePageTranslate.bar.openGoogleWebTranslate') }}</span>
      </button>

      <button
        v-if="currentSiteDomain && !isBuiltinBlocked"
        type="button"
        class="fr-wpb-action fr-wpb-icon-btn fr-wpb-site-btn"
        :class="{ 'is-active': isAlwaysTranslateSite }"
        :aria-pressed="isAlwaysTranslateSite"
        :aria-label="alwaysSiteLabel"
        :title="alwaysSiteLabel"
        data-testid="whole-page-bar-always-site"
        @click="handleToggleAlwaysTranslateSite"
      >
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M8 1.9 9.85 5.65 14 6.25 11 9.18 11.7 13.3 8 11.35 4.3 13.3 5 9.18 2 6.25 6.15 5.65 8 1.9Z"
            :fill="isAlwaysTranslateSite ? 'currentColor' : 'none'"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linejoin="round"
          />
        </svg>
      </button>

      <button
        type="button"
        class="fr-wpb-close"
        :aria-label="t('wholePageTranslate.bar.close')"
        :title="t('wholePageTranslate.bar.close')"
        data-testid="whole-page-bar-close"
        @click="handleDismiss"
      >
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="m4.5 4.5 7 7m0-7-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </svg>
      </button>
    </aside>
  </Transition>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, ref} from 'vue';
import browser from 'webextension-polyfill';
import {buildGoogleWebTranslateUrl} from '@/src/core/config/wholePageTranslate';
import {translationLanguageOptions} from '@/src/core/language/catalog';
import {getSiteBaseDomain, normalizeAlwaysTranslateDomains} from '@/src/core/site-rules/domain';
import {config, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {useUiI18n} from '@/src/ui/i18n';
import FrBorderBeam from '@/src/ui/components/FrBorderBeam.vue';
import {
    getFullPageTranslationProgress,
    runFullPageFailureAction,
    subscribeFullPageTranslationProgress,
} from '../progress';
import {prepareBrowserBuiltinTranslation} from '../content/browserBuiltinTranslate';
import {
    autoTranslateEnglishPage,
    cancelPendingHoverTranslation,
    getFullPageTranslationSessionId,
    isFullPageTranslationActive,
    restoreOriginalContent,
    switchActiveFullPageDisplayMode,
} from '../content/runtime';
import {
    changeWholePageBarTargetLanguage,
    dismissWholePageBar,
    getWholePageTranslateBarState,
    openWholePageGoogleWebTranslate,
    retryWholePageBuiltinPreparation,
    setWholePageBarViewMode,
    subscribeWholePageTranslateBarState,
    triggerWholePageFallbackToDefaultService,
    type WholePageBarViewMode,
    type WholePageTranslateActionPorts,
} from '../content/wholePageTranslateState';

const {t} = useUiI18n();
const languageOptions = translationLanguageOptions;

const barState = ref(getWholePageTranslateBarState());
const progress = ref(getFullPageTranslationProgress());
const configuredTheme = ref(config.theme);
const animationsEnabled = ref(config.animations !== false);
const alwaysTranslateDomains = ref<string[]>([...config.alwaysTranslateDomains]);
const prefersDark = ref(false);
const darkModeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');

const isDark = computed(() => (
    configuredTheme.value === 'dark' || (configuredTheme.value === 'auto' && prefersDark.value)
));
const isDownloading = computed(() => barState.value.builtinStatus === 'downloading');
const isBuiltinBlocked = computed(() => (
    barState.value.builtinStatus === 'unsupported-browser'
    || barState.value.builtinStatus === 'unsupported-language'
    || barState.value.builtinStatus === 'preparation-failed'
));
const isTranslating = computed(() => (
    progress.value.active && (progress.value.running > 0 || progress.value.queued > 0)
));
const failedCount = computed(() => (progress.value.active ? (progress.value.failed ?? 0) : 0));
const hasFailures = computed(() => failedCount.value > 0);
const showWarnDot = computed(() => (
    isBuiltinBlocked.value || (hasFailures.value && !isTranslating.value && !isDownloading.value)
));
const showSpinner = computed(() => (
    isDownloading.value || (!isBuiltinBlocked.value && isTranslating.value)
));
const canRetry = computed(() => (
    progress.value.active && hasFailures.value && (progress.value.retryable ?? 0) > 0
));
const currentSiteDomain = computed(() => getSiteBaseDomain(window.location.href));
const isAlwaysTranslateSite = computed(() => (
    Boolean(currentSiteDomain.value && alwaysTranslateDomains.value.includes(currentSiteDomain.value))
));
const alwaysSiteLabel = computed(() => (
    isAlwaysTranslateSite.value
        ? t('wholePageTranslate.bar.alwaysTranslateSiteActive')
        : t('wholePageTranslate.bar.alwaysTranslateSite')
));
const showStatusText = computed(() => (
    isDownloading.value
    || isBuiltinBlocked.value
    || isTranslating.value
    || hasFailures.value
    || barState.value.viewMode === 'original'
));
const engineLabel = computed(() => (
    barState.value.activeEngine === 'browser-builtin'
        ? t('wholePageTranslate.bar.engineBrowserBuiltin')
        : t('wholePageTranslate.bar.engineDefaultService')
));
const canOpenGoogleWeb = computed(() => (
    Boolean(buildGoogleWebTranslateUrl(window.location.href, barState.value.targetLanguage))
));

const statusText = computed(() => {
    if (barState.value.builtinStatus === 'downloading') {
        return t('wholePageTranslate.bar.statusDownloading', {percent: barState.value.downloadPercent || 0});
    }
    if (barState.value.builtinStatus === 'unsupported-browser') {
        return t('wholePageTranslate.bar.statusUnsupportedBrowser');
    }
    if (barState.value.builtinStatus === 'unsupported-language') {
        return t('wholePageTranslate.bar.statusUnsupportedLanguage');
    }
    if (barState.value.builtinStatus === 'preparation-failed') {
        return t('wholePageTranslate.bar.statusPreparationFailed');
    }
    if (barState.value.viewMode === 'original') {
        return t('wholePageTranslate.bar.statusOriginal');
    }
    if (isTranslating.value) {
        return t('wholePageTranslate.bar.statusTranslating');
    }
    if (hasFailures.value) {
        return t('wholePageTranslate.bar.statusFailed', {count: failedCount.value});
    }
    return t('wholePageTranslate.bar.statusTranslated');
});

const actionPorts: WholePageTranslateActionPorts = {
    isFullPageActive: isFullPageTranslationActive,
    getSessionId: getFullPageTranslationSessionId,
    startFullPage: autoTranslateEnglishPage,
    restoreOriginal: restoreOriginalContent,
    switchDisplayMode: switchActiveFullPageDisplayMode,
    cancelPendingHover: cancelPendingHoverTranslation,
    prepareBrowserBuiltin: prepareBrowserBuiltinTranslation,
    getConfig: () => ({
        on: config.on !== false,
        to: config.to,
        wholePageTranslateBarVisibility: config.wholePageTranslateBarVisibility,
        wholePageTranslateEngine: config.wholePageTranslateEngine,
        wholePageTranslateFallback: config.wholePageTranslateFallback,
    }),
};

function handleViewMode(mode: WholePageBarViewMode): void {
    setWholePageBarViewMode(mode, actionPorts);
}

function handleLanguageChange(event: Event): void {
    changeWholePageBarTargetLanguage((event.target as HTMLSelectElement).value, actionPorts);
}

function handlePrepareLanguagePack(): void {
    retryWholePageBuiltinPreparation(actionPorts);
}

function handleUseDefaultService(): void {
    triggerWholePageFallbackToDefaultService(actionPorts);
}

function handleOpenGoogleWebTranslate(): void {
    openWholePageGoogleWebTranslate(actionPorts);
}

function handleRetry(): void {
    runFullPageFailureAction(progress.value.sessionId, 'retry');
}

async function handleToggleAlwaysTranslateSite(): Promise<void> {
    const domain = currentSiteDomain.value!;
    const current = normalizeAlwaysTranslateDomains(config.alwaysTranslateDomains);
    const next = current.includes(domain)
        ? current.filter((item) => item !== domain)
        : [...current, domain];
    alwaysTranslateDomains.value = next;
    try {
        await requestConfigPatch(
            {alwaysTranslateDomains: next},
            (message) => browser.runtime.sendMessage(message) as Promise<{success?: boolean; error?: string}>,
        );
    } catch {
        alwaysTranslateDomains.value = current;
    }
}

function handleDismiss(): void {
    dismissWholePageBar();
}

function handleThemeMediaChange(event: MediaQueryListEvent): void {
    prefersDark.value = event.matches;
}

let unsubscribeBar: (() => void) | null = null;
let unsubscribeProgress: (() => void) | null = null;
let unsubscribeConfig: (() => void) | null = null;

onMounted(() => {
    prefersDark.value = darkModeMediaQuery.matches;
    darkModeMediaQuery.addEventListener('change', handleThemeMediaChange);
    unsubscribeBar = subscribeWholePageTranslateBarState((next) => {
        barState.value = next;
    });
    unsubscribeProgress = subscribeFullPageTranslationProgress((next) => {
        progress.value = next;
    });
    unsubscribeConfig = subscribeConfig((next) => {
        configuredTheme.value = next.theme;
        animationsEnabled.value = next.animations !== false;
        alwaysTranslateDomains.value = [...next.alwaysTranslateDomains];
    });
});

onBeforeUnmount(() => {
    unsubscribeBar?.();
    unsubscribeProgress?.();
    unsubscribeConfig?.();
    darkModeMediaQuery.removeEventListener('change', handleThemeMediaChange);
});
</script>

<style scoped>
.fr-whole-page-bar {
  --fr-wpb-ink: #1f1f24;
  --fr-wpb-brand: #ef4776;
  --fr-wpb-brand-strong: #d4235a;
  --fr-wpb-brand-action: #d4235a;
  --fr-wpb-brand-action-hover: #b81d4e;
  --fr-wpb-brand-hover: #b81d4e;
  --fr-wpb-on-brand: #ffffff;
  --fr-wpb-idle: #8c8c96;
  --fr-wpb-warn-bg: #b45309;
  --fr-wpb-warn-ink: #b45309;
  --fr-wpb-badge-bg: rgba(20, 20, 24, 0.06);
  --fr-wpb-badge-ink: #4b5568;
  --fr-wpb-badge-builtin-bg: rgba(239, 71, 118, 0.1);
  --fr-wpb-badge-builtin-ink: #b81d4e;
  position: fixed;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 2147483646;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: max-content;
  max-width: calc(100vw - 24px);
  padding: 5px 8px 5px 10px;
  border-radius: var(--fr-radius-full, 9999px);
  border: 1px solid rgba(20, 20, 24, 0.1);
  background: rgba(255, 255, 255, 0.88);
  -webkit-backdrop-filter: blur(16px) saturate(150%);
  backdrop-filter: blur(16px) saturate(150%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.78),
    0 12px 32px -4px rgba(15, 23, 42, 0.14),
    0 2px 6px rgba(15, 23, 42, 0.06);
  color: var(--fr-wpb-ink);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 13px;
  line-height: 1.3;
  box-sizing: border-box;
  pointer-events: auto;
}

.fr-whole-page-bar.fr-dark {
  --fr-wpb-ink: #f2f2f5;
  --fr-wpb-brand-strong: #ff7ba0;
  --fr-wpb-brand-action: #d4235a;
  --fr-wpb-brand-action-hover: #c21e51;
  --fr-wpb-brand-hover: #c21e51;
  --fr-wpb-warn-ink: #fbbf24;
  --fr-wpb-badge-bg: rgba(255, 255, 255, 0.1);
  --fr-wpb-badge-ink: #c8d0de;
  --fr-wpb-badge-builtin-bg: rgba(244, 101, 144, 0.2);
  --fr-wpb-badge-builtin-ink: #ffb3cc;
  border-color: rgba(255, 255, 255, 0.14);
  background: rgba(28, 32, 40, 0.88);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.12),
    0 14px 36px -4px rgba(0, 0, 0, 0.46),
    0 2px 8px rgba(0, 0, 0, 0.24);
  color: var(--fr-wpb-ink);
}

.fr-wpb-brand {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  font-weight: 500;
  white-space: nowrap;
}

.fr-wpb-status-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  color: inherit;
}

.fr-wpb-engine-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-wpb-badge-bg);
  color: var(--fr-wpb-badge-ink);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.3;
  white-space: nowrap;
}

.fr-wpb-engine-badge.is-builtin {
  background: var(--fr-wpb-badge-builtin-bg);
  color: var(--fr-wpb-badge-builtin-ink);
}

.fr-wpb-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: var(--fr-radius-full, 9999px);
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 700;
}

.fr-wpb-dot-ok {
  background: var(--fr-wpb-brand-action);
  color: var(--fr-wpb-on-brand);
}

.fr-wpb-dot-ok svg {
  width: 11px;
  height: 11px;
}

.fr-wpb-dot-idle {
  width: 9px;
  height: 9px;
  margin: 0 3px;
  background: var(--fr-wpb-idle);
}

.fr-wpb-dot-warn {
  background: var(--fr-wpb-warn-bg);
  color: var(--fr-wpb-on-brand);
}

.fr-wpb-spinner {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 16px;
}

.fr-wpb-spinner i {
  width: 4px;
  height: 4px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-wpb-brand);
  animation: fr-wpb-pulse 1s ease-in-out infinite;
}

.fr-wpb-spinner i:nth-child(2) {
  animation-delay: 0.16s;
}

.fr-wpb-spinner i:nth-child(3) {
  animation-delay: 0.32s;
}

.fr-static .fr-wpb-spinner i {
  animation: none;
}

@keyframes fr-wpb-pulse {
  0%, 80%, 100% {
    opacity: 0.3;
    transform: scale(0.85);
  }
  40% {
    opacity: 1;
    transform: scale(1.15);
  }
}

.fr-wpb-divider {
  width: 1px;
  height: 16px;
  background: rgba(20, 20, 24, 0.12);
  flex-shrink: 0;
}

.fr-dark .fr-wpb-divider {
  background: rgba(255, 255, 255, 0.16);
}

.fr-wpb-segmented {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: var(--fr-radius-full, 9999px);
  background: rgba(20, 20, 24, 0.055);
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.04);
  gap: 2px;
}

.fr-dark .fr-wpb-segmented {
  background: rgba(255, 255, 255, 0.08);
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.2);
}

.fr-wpb-seg-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: var(--fr-radius-full, 9999px);
  cursor: pointer;
  white-space: nowrap;
  transition:
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-wpb-seg-btn:active:not(:disabled) {
  transform: scale(0.96);
}

.fr-wpb-seg-btn:hover {
  background: rgba(20, 20, 24, 0.06);
}

.fr-dark .fr-wpb-seg-btn:hover {
  background: rgba(255, 255, 255, 0.1);
}

.fr-wpb-seg-btn.is-active {
  background: var(--fr-wpb-brand-action);
  color: var(--fr-wpb-on-brand);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 2px 8px rgba(212, 35, 90, 0.28);
}

.fr-wpb-lang-wrap {
  display: inline-flex;
  align-items: center;
}

.fr-wpb-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}

.fr-wpb-select {
  max-width: 148px;
  padding: 4px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  border: 1px solid rgba(20, 20, 24, 0.12);
  background: rgba(255, 255, 255, 0.85);
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.fr-dark .fr-wpb-select {
  border-color: rgba(255, 255, 255, 0.16);
  background: rgba(42, 42, 49, 0.95);
  color: var(--fr-wpb-ink);
}

.fr-wpb-action {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: var(--fr-radius-full, 9999px);
  border: 1px solid rgba(20, 20, 24, 0.12);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-wpb-action:active:not(:disabled) {
  transform: scale(0.96);
}

.fr-wpb-icon-btn {
  width: 28px;
  height: 28px;
  padding: 0;
  flex-shrink: 0;
}

.fr-wpb-icon-btn svg {
  width: 14px;
  height: 14px;
}

.fr-dark .fr-wpb-action {
  border-color: rgba(255, 255, 255, 0.16);
}

.fr-wpb-action:hover {
  background: rgba(20, 20, 24, 0.06);
}

.fr-dark .fr-wpb-action:hover {
  background: rgba(255, 255, 255, 0.1);
}

.fr-wpb-action svg {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
}

.fr-wpb-site-btn.is-active {
  border-color: rgba(239, 71, 118, 0.45);
  background: rgba(239, 71, 118, 0.12);
  color: var(--fr-wpb-brand-strong);
}

.fr-dark .fr-wpb-site-btn.is-active {
  color: var(--fr-wpb-brand-strong);
  background: rgba(239, 71, 118, 0.2);
}

.fr-wpb-primary-action {
  border-color: transparent;
  background: var(--fr-wpb-brand-action);
  color: var(--fr-wpb-on-brand);
}

.fr-wpb-primary-action:hover,
.fr-dark .fr-wpb-primary-action:hover {
  background: var(--fr-wpb-brand-action-hover);
}

.fr-wpb-retry {
  border-color: rgba(217, 119, 6, 0.45);
  color: var(--fr-wpb-warn-ink);
}

.fr-dark .fr-wpb-retry {
  color: var(--fr-wpb-warn-ink);
}

.fr-wpb-close {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--fr-radius-full, 9999px);
  background: transparent;
  color: inherit;
  opacity: 0.72;
  cursor: pointer;
  flex-shrink: 0;
  transition:
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-wpb-close:active:not(:disabled) {
  transform: scale(0.94);
}

.fr-wpb-close:hover {
  opacity: 1;
  background: rgba(20, 20, 24, 0.08);
}

.fr-dark .fr-wpb-close:hover {
  background: rgba(255, 255, 255, 0.12);
}

.fr-wpb-close svg {
  width: 14px;
  height: 14px;
}

.fr-wpb-seg-btn:focus-visible,
.fr-wpb-select:focus-visible,
.fr-wpb-action:focus-visible,
.fr-wpb-close:focus-visible {
  outline: 2px solid var(--fr-wpb-brand);
  outline-offset: 2px;
}

.fr-whole-page-bar-enter-active,
.fr-whole-page-bar-leave-active {
  transition:
    opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-normal, 220ms) var(--fr-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
}

.fr-whole-page-bar-enter-from,
.fr-whole-page-bar-leave-to {
  opacity: 0;
  transform: translate3d(-50%, -10px, 0) scale(0.97);
}

@media (max-width: 760px) {
  .fr-whole-page-bar {
    border-radius: 18px;
  }
  .fr-wpb-brand {
    flex-wrap: wrap;
    justify-content: center;
    max-width: 100%;
    white-space: normal;
  }
  .fr-wpb-status-text {
    white-space: normal;
    overflow-wrap: anywhere;
  }
}

@media (any-pointer: coarse) {
  .fr-wpb-seg-btn,
  .fr-wpb-action,
  .fr-wpb-select,
  .fr-wpb-close {
    min-height: 44px;
    touch-action: manipulation;
  }
  .fr-wpb-icon-btn,
  .fr-wpb-close {
    min-width: 44px;
  }
}

@media (forced-colors: active) {
  .fr-whole-page-bar {
    background: Canvas;
    border-color: CanvasText;
    color: CanvasText;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-wpb-spinner i,
  .fr-wpb-seg-btn,
  .fr-wpb-action,
  .fr-wpb-close,
  .fr-whole-page-bar-enter-active,
  .fr-whole-page-bar-leave-active {
    animation: none;
    transition: none;
  }
  .fr-wpb-seg-btn:active:not(:disabled),
  .fr-wpb-action:active:not(:disabled),
  .fr-wpb-close:active:not(:disabled) {
    transform: none;
  }
}

:root[data-reduced-motion="true"] :is(.fr-wpb-spinner i, .fr-wpb-seg-btn, .fr-wpb-action, .fr-wpb-close, .fr-whole-page-bar-enter-active, .fr-whole-page-bar-leave-active),
:host([data-reduced-motion="true"]) :is(.fr-wpb-spinner i, .fr-wpb-seg-btn, .fr-wpb-action, .fr-wpb-close, .fr-whole-page-bar-enter-active, .fr-whole-page-bar-leave-active),
:host([data-animations="false"]) :is(.fr-wpb-spinner i, .fr-wpb-seg-btn, .fr-wpb-action, .fr-wpb-close, .fr-whole-page-bar-enter-active, .fr-whole-page-bar-leave-active),
.fr-static :is(.fr-wpb-spinner i, .fr-wpb-seg-btn, .fr-wpb-action, .fr-wpb-close) {
  animation: none;
  transition: none;
}

:root[data-reduced-motion="true"] :is(.fr-wpb-seg-btn, .fr-wpb-action, .fr-wpb-close):active:not(:disabled),
:host([data-reduced-motion="true"]) :is(.fr-wpb-seg-btn, .fr-wpb-action, .fr-wpb-close):active:not(:disabled),
:host([data-animations="false"]) :is(.fr-wpb-seg-btn, .fr-wpb-action, .fr-wpb-close):active:not(:disabled),
.fr-static :is(.fr-wpb-seg-btn, .fr-wpb-action, .fr-wpb-close):active:not(:disabled) {
  transform: none;
}
</style>
