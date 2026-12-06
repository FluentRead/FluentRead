<!--
 * @file src/features/full-page-translation/ui/WholePageTranslateBar.vue
 * 文件职责：以 Google Translate 风格的顶部轻量悬浮条呈现当前网页整页翻译状态，并提供译文/双语/原文一键切换、目标语言重译、失败重试、始终翻译当前网站与收起控制。
 * 主要内容：订阅 wholePageTranslateState、全文翻译进度与配置变更，在隔离 Shadow DOM 内按 FluentRead 澄明克制的亮暗双轨视觉系统渲染顶部胶囊条，遵循界面动画与减弱动态效果偏好，并在窄屏下自动换行避免按钮裁切或横向溢出。
 * 模块边界：本组件只负责界面呈现与交互委托，不直接维护 DOM 翻译状态或注册全局热键；状态机归 content/wholePageTranslateState.ts，站点规则写回归 config store 的 requestConfigPatch，Shadow DOM 生命周期归 content/wholePageTranslateBar.ts。
 -->
<template>
  <Transition name="fr-whole-page-bar">
    <aside
      v-if="barState.visible"
      class="fr-whole-page-bar"
      :class="{
        'fr-dark': isDark,
        'fr-static': !animationsEnabled,
        'fr-translating': isTranslating,
        'fr-failed': hasFailures,
        'fr-original': barState.viewMode === 'original',
      }"
      role="region"
      :aria-label="t('wholePageTranslate.bar.ariaLabel')"
      data-testid="whole-page-translate-bar"
      :data-view-mode="barState.viewMode"
      :data-target-language="barState.targetLanguage"
      :data-session-id="barState.activeSessionId"
    >
      <div class="fr-wpb-brand" role="status" aria-live="polite" aria-atomic="true">
        <span v-if="hasFailures && !isTranslating" class="fr-wpb-dot fr-wpb-dot-warn" aria-hidden="true">!</span>
        <span v-else-if="isTranslating" class="fr-wpb-spinner" aria-hidden="true">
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
        <span class="fr-wpb-status-text">{{ statusText }}</span>
      </div>

      <div class="fr-wpb-divider" aria-hidden="true" />

      <div class="fr-wpb-segmented" role="group" :aria-label="t('wholePageTranslate.bar.ariaLabel')">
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
        v-if="canRetry"
        type="button"
        class="fr-wpb-action fr-wpb-retry"
        data-testid="whole-page-bar-retry"
        @click="handleRetry"
      >
        {{ t('wholePageTranslate.bar.retryFailed') }}
      </button>

      <button
        v-if="currentSiteDomain"
        type="button"
        class="fr-wpb-action fr-wpb-site-btn"
        :class="{ 'is-active': isAlwaysTranslateSite }"
        :aria-pressed="isAlwaysTranslateSite"
        :title="isAlwaysTranslateSite ? t('wholePageTranslate.bar.alwaysTranslateSiteActive') : t('wholePageTranslate.bar.alwaysTranslateSite')"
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
        <span>{{ isAlwaysTranslateSite ? t('wholePageTranslate.bar.alwaysTranslateSiteActive') : t('wholePageTranslate.bar.alwaysTranslateSite') }}</span>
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
import {translationLanguageOptions} from '@/src/core/language/catalog';
import {getSiteBaseDomain, normalizeAlwaysTranslateDomains} from '@/src/core/site-rules/domain';
import {config, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {useUiI18n} from '@/src/ui/i18n';
import {
    getFullPageTranslationProgress,
    runFullPageFailureAction,
    subscribeFullPageTranslationProgress,
} from '../progress';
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
    setWholePageBarViewMode,
    subscribeWholePageTranslateBarState,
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
const isTranslating = computed(() => (
    progress.value.active && (progress.value.running > 0 || progress.value.queued > 0)
));
const failedCount = computed(() => (progress.value.active ? (progress.value.failed ?? 0) : 0));
const hasFailures = computed(() => failedCount.value > 0);
const canRetry = computed(() => (
    progress.value.active && hasFailures.value && (progress.value.retryable ?? 0) > 0
));
const currentSiteDomain = computed(() => getSiteBaseDomain(window.location.href));
const isAlwaysTranslateSite = computed(() => (
    Boolean(currentSiteDomain.value && alwaysTranslateDomains.value.includes(currentSiteDomain.value))
));

const statusText = computed(() => {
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
    getConfig: () => ({
        on: config.on !== false,
        to: config.to,
        wholePageTranslateBarVisibility: config.wholePageTranslateBarVisibility,
    }),
};

function handleViewMode(mode: WholePageBarViewMode): void {
    setWholePageBarViewMode(mode, actionPorts);
}

function handleLanguageChange(event: Event): void {
    changeWholePageBarTargetLanguage((event.target as HTMLSelectElement).value, actionPorts);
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
  --fr-wpb-on-brand: #ffffff;
  --fr-wpb-idle: #8c8c96;
  --fr-wpb-warn-bg: #d97706;
  --fr-wpb-warn-ink: #b45309;
  position: fixed;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 2147483646;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
  max-width: calc(100vw - 24px);
  padding: 6px 10px 6px 12px;
  border-radius: 999px;
  border: 1px solid rgba(20, 20, 24, 0.1);
  background: rgba(255, 255, 255, 0.94);
  backdrop-filter: blur(14px) saturate(1.25);
  -webkit-backdrop-filter: blur(14px) saturate(1.25);
  box-shadow: 0 8px 28px rgba(24, 24, 30, 0.12), 0 1px 3px rgba(24, 24, 30, 0.06);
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
  --fr-wpb-warn-ink: #fbbf24;
  border-color: rgba(255, 255, 255, 0.14);
  background: rgba(28, 28, 33, 0.94);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.42), 0 1px 3px rgba(0, 0, 0, 0.24);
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
  font-size: 12.5px;
  color: inherit;
}

.fr-wpb-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 700;
}

.fr-wpb-dot-ok {
  background: var(--fr-wpb-brand);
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
  border-radius: 999px;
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
  border-radius: 999px;
  background: rgba(20, 20, 24, 0.06);
  gap: 2px;
}

.fr-dark .fr-wpb-segmented {
  background: rgba(255, 255, 255, 0.09);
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
  border-radius: 999px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.16s ease, color 0.16s ease;
}

.fr-wpb-seg-btn:hover {
  background: rgba(20, 20, 24, 0.06);
}

.fr-dark .fr-wpb-seg-btn:hover {
  background: rgba(255, 255, 255, 0.1);
}

.fr-wpb-seg-btn.is-active {
  background: var(--fr-wpb-brand);
  color: var(--fr-wpb-on-brand);
  box-shadow: 0 2px 8px rgba(239, 71, 118, 0.28);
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
  border-radius: 999px;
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
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid rgba(20, 20, 24, 0.12);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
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
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  opacity: 0.72;
  cursor: pointer;
  transition: background-color 0.16s ease, opacity 0.16s ease;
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
  transition: opacity 0.18s ease, transform 0.18s ease;
}

.fr-whole-page-bar-enter-from,
.fr-whole-page-bar-leave-to {
  opacity: 0;
  transform: translate(-50%, -10px);
}

@media (prefers-reduced-motion: reduce) {
  .fr-wpb-spinner i,
  .fr-whole-page-bar-enter-active,
  .fr-whole-page-bar-leave-active {
    animation: none;
    transition: none;
  }
}
</style>
