<!--
 * @file src/features/full-page-translation/ui/TranslationProgressPanel.vue
 * 文件职责：以半透明工作面板和低存在感状态勾选展示全文翻译进度，并允许用户临时收起，同时跟随扩展主题与系统深浅色偏好。
 * 主要内容：组件订阅实时进度和配置更新，通过展示控制器延迟短任务的展开并等待连续空闲后收起；失败时保留完成/失败摘要和局部重试入口；按可视视口与安全区保持工作面板和触摸操作在软键盘上方，后台恢复后重新定位并在卸载时释放视口监听；弹窗等待时保留静态提示，仅剩离屏候选且悬浮球关闭或被站点名单隐藏时退化为淡勾选。
 * 模块边界：组件通过会话限定端口请求失败重试或定位，不直接发出翻译请求，也不保存业务进度；数据只来自 progress.ts，是否创建 Shadow UI 由 content/progressPanel.ts 决定，样式局限于组件作用域。
 -->
<template>
  <Transition name="fr-progress-panel">
    <aside
      v-if="isVisible"
      class="fr-translation-progress fr-shadow-tokens"
      :style="viewportStyle"
      :class="{ 'fr-dark': isDark, 'fr-dark-theme': isDark, 'fr-static': !animationsEnabled, 'fr-modal-waiting': isModalWaiting, 'fr-compact': isCompact, 'fr-failed': hasFailures, 'fr-failure-only': isFailureOnly, 'fr-idle': progress.running === 0 && progress.queued === 0 }"
      :data-theme="isDark ? 'dark' : 'light'"
      :data-failure-only="isFailureOnly ? 'true' : undefined"
      :data-session-id="progress.sessionId"
      :data-running="progress.running"
      :data-remaining="progress.remaining"
      :data-queued="progress.queued"
      :data-offscreen="progress.offscreen"
      :data-deferred="progress.deferred"
      :data-modal-phase="progress.modalPhase"
      :data-completed="progress.completed ?? 0"
      :data-failed="progress.failed ?? 0"
      :data-retryable="progress.retryable ?? 0"
      :data-failure-reason="progress.failureReason || undefined"
      :data-fallback-service="progress.fallbackService?.id || undefined"
    >
      <FrBorderBeam :active="progress.running > 0 && !isCompact && animationsEnabled" radius="inherit" :duration-ms="3200" />
      <span
        v-if="isCompact"
        class="fr-progress-compact-check"
        role="status"
        aria-live="polite"
        :aria-label="compactStatusLabel"
      >
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="9" />
          <path d="m5.8 10.2 2.5 2.5 5.8-6" />
        </svg>
      </span>

      <template v-else>
        <span v-if="hasFailures && progress.running === 0" class="fr-progress-warning" aria-hidden="true">!</span>
        <span v-else class="fr-progress-indicator" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>

        <span
          class="fr-progress-copy"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          :aria-label="statusLabel"
        >
          <strong>{{ panelTitle }}</strong>
          <span v-if="showLiveProgressCounts" class="fr-progress-counts">
            <span>{{ t('fullPage.progress.running') }} <b>{{ progress.running }}</b></span>
            <span>{{ t('fullPage.progress.remaining') }} <b>{{ progress.remaining }}</b></span>
          </span>
          <span class="fr-progress-counts" v-if="(progress.completed ?? 0) > 0 || hasFailures">
            <span>{{ t('fullPage.progress.completed') }} <b>{{ progress.completed ?? 0 }}</b></span>
            <span>{{ t('fullPage.progress.failed') }} <b>{{ progress.failed ?? 0 }}</b></span>
          </span>
          <small v-if="isModalWaiting">
            {{ t('fullPage.progress.modalWaiting') }}
          </small>
          <small v-else-if="failureReasonText" class="fr-progress-failure-reason">
            {{ failureReasonText }}
          </small>
          <small v-else-if="progress.offscreen > 0">
            {{ t('fullPage.progress.offscreenHint', {count: progress.offscreen}) }}
          </small>
        </span>

        <div v-if="hasFailures" class="fr-progress-actions">
          <button type="button" class="fr-progress-action" :disabled="!canRecover" @click="runFailureAction('retry')">{{ t('fullPage.progress.retryFailed') }}</button>
          <button type="button" class="fr-progress-action" :disabled="!canRecover" @click="runFailureAction('locate')">{{ t('fullPage.progress.locateFailed') }}</button>
          <button
            v-if="fallbackService"
            type="button"
            class="fr-progress-action fr-progress-action-fallback"
            data-action="retry-fallback"
            :disabled="!canRecover"
            :title="fallbackActionTitle"
            :aria-label="fallbackActionTitle"
            @click="runFailureAction('retry-fallback')"
          >{{ t('readingUx.progress.retryWithFallback') }}</button>
        </div>

        <button type="button" class="fr-progress-dismiss" :aria-label="t('fullPage.progress.hide')" :title="t('fullPage.progress.hideTitle')" @click="dismiss">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="m4 4 8 8m0-8-8 8" />
          </svg>
        </button>
      </template>
    </aside>
  </Transition>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  getFullPageTranslationProgress,
  runFullPageFailureAction,
  type FullPageFailureAction,
  type FullPageFailureReason,
  subscribeFullPageTranslationProgress,
} from '@/src/features/full-page-translation/progress';
import {config} from '@/src/services/config/store';
import {isFloatingBallDisabledOnSite} from '@/src/core/site-rules/domain';
import {useUiI18n} from '@/src/ui/i18n';
import {useThemeMode} from '@/src/ui/useThemeMode';
import FrBorderBeam from '@/src/ui/components/FrBorderBeam.vue';
import {createProgressPanelVisibility, type ProgressPanelDisplayMode} from './progressPanelVisibility';
import {getSafeVisualViewportRect, observeVisualViewport} from '@/src/platform/dom/visualViewport';

const progress = ref(getFullPageTranslationProgress());
const dismissedSessionId = ref<number | null>(null);
const animationsEnabled = ref(config.animations !== false);
const progressPanelEnabled = ref(config.translationProgressPanelEnabled === true);
function isFloatingBallEnabled(source: typeof config): boolean {
  return source.disableFloatingBall !== true
    && !isFloatingBallDisabledOnSite(window.location.href, source.floatingBallDisabledDomains);
}
const floatingBallEnabled = ref(isFloatingBallEnabled(config));
const {isDarkTheme: isDark} = useThemeMode({
  onConfigChange: (nextConfig) => {
    animationsEnabled.value = nextConfig.animations !== false;
    progressPanelEnabled.value = nextConfig.translationProgressPanelEnabled === true;
    floatingBallEnabled.value = isFloatingBallEnabled(nextConfig);
  },
});
const {t} = useUiI18n();

let unsubscribeProgress: (() => void) | null = null;
let unsubscribeViewport: (() => void) | null = null;
const viewport = ref(getSafeVisualViewportRect());
const viewportStyle = computed(() => {
  const bounds = viewport.value;
  const gap = bounds.width <= 420 ? 10 : 16;
  return {
    right: `${Math.max(0, window.innerWidth - bounds.right) + gap}px`,
    bottom: `${Math.max(0, window.innerHeight - bounds.bottom) + gap}px`,
    maxWidth: `${Math.max(1, bounds.width - gap * 2)}px`,
    maxHeight: `${Math.max(1, bounds.height - gap * 2)}px`,
  };
});

const displayMode = ref<ProgressPanelDisplayMode>('hidden');
const visibility = createProgressPanelVisibility((mode) => { displayMode.value = mode; });
watch([progress, floatingBallEnabled, dismissedSessionId, progressPanelEnabled], () => {
  visibility.update(
    progress.value,
    floatingBallEnabled.value,
    progress.value.sessionId === dismissedSessionId.value,
    !progressPanelEnabled.value,
  );
}, {immediate: true, flush: 'sync'});
const FAILURE_REASON_KEYS: Record<FullPageFailureReason, string> = {
  'rate-limit': 'readingUx.progress.reason.rateLimit',
  timeout: 'readingUx.progress.reason.timeout',
  auth: 'readingUx.progress.reason.auth',
  network: 'readingUx.progress.reason.network',
  'service-unavailable': 'readingUx.progress.reason.serviceUnavailable',
  unknown: 'readingUx.progress.reason.unknown',
};

const isModalWaiting = computed(() => progress.value.modalPhase === 'waiting');
const hasFailures = computed(() => (progress.value.failed ?? 0) > 0);
const isFailureOnly = computed(() => !progressPanelEnabled.value && hasFailures.value);
const showLiveProgressCounts = computed(() => {
  const {running, remaining} = progress.value;
  return !isFailureOnly.value || running > 0 || remaining > 0;
});
const canRecover = computed(() => (progress.value.retryable ?? progress.value.failed ?? 0) > 0);
const failureReasonText = computed(() => hasFailures.value && progress.value.failureReason
  ? t(FAILURE_REASON_KEYS[progress.value.failureReason])
  : '');
const fallbackService = computed(() => hasFailures.value ? progress.value.fallbackService : undefined);
const fallbackActionTitle = computed(() => fallbackService.value
  ? t('readingUx.progress.retryWithFallbackTitle', {service: fallbackService.value.label})
  : '');
const panelTitle = computed(() => hasFailures.value && progress.value.running === 0 && progress.value.queued === 0
  ? t('fullPage.progress.failuresTitle')
  : progress.value.modalPhase === 'translating'
  ? t('fullPage.progress.modalTranslating')
  : t('fullPage.progress.title'));
const isCompact = computed(() => displayMode.value === 'compact');
const isVisible = computed(() => displayMode.value !== 'hidden');

const compactStatusLabel = computed(() => progress.value.offscreen > 0
  ? t('fullPage.progress.compactOffscreen', {count: progress.value.offscreen})
  : t('fullPage.progress.compactActive'));

const statusLabel = computed(() => {
  const base = t('fullPage.progress.aria', {
    running: progress.value.running,
    remaining: progress.value.remaining,
    offscreen: progress.value.offscreen,
  });
  if (!hasFailures.value) return base;
  const summary = t('fullPage.progress.summaryAria', {
    completed: progress.value.completed ?? 0,
    failed: progress.value.failed ?? 0,
  });
  return failureReasonText.value ? `${base} · ${summary} · ${failureReasonText.value}` : `${base} · ${summary}`;
});

function runFailureAction(action: FullPageFailureAction): void {
  if (canRecover.value) runFullPageFailureAction(progress.value.sessionId, action);
}

function dismiss(): void {
  dismissedSessionId.value = progress.value.sessionId;
}

function handleRouteChange(): void {
  dismissedSessionId.value = null;
}

onMounted(() => {
  unsubscribeViewport = observeVisualViewport(() => {viewport.value = getSafeVisualViewportRect();});
  unsubscribeProgress = subscribeFullPageTranslationProgress((nextProgress) => {
    progress.value = nextProgress;
  });
  if (typeof document !== 'undefined') document.addEventListener('fluentread-route-change', handleRouteChange);
});

onBeforeUnmount(() => {
  if (typeof document !== 'undefined') document.removeEventListener('fluentread-route-change', handleRouteChange);
  unsubscribeViewport?.();
  unsubscribeViewport = null;
  visibility.dispose();
  unsubscribeProgress?.();
  unsubscribeProgress = null;
});
</script>

<style scoped>
.fr-translation-progress {
  box-sizing: border-box;
  position: fixed;
  right: max(16px, env(safe-area-inset-right));
  bottom: max(16px, env(safe-area-inset-bottom));
  z-index: 2147483645;
  display: grid;
  overflow: auto;
  overscroll-behavior: contain;
  grid-template-columns: 22px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
  width: min(244px, calc(100vw - 32px));
  padding: 8px 8px 8px 10px;
  border: 1px solid rgba(22, 27, 38, 0.12);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.88);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.78),
    0 12px 28px -4px rgba(15, 23, 42, 0.12),
    0 2px 6px rgba(15, 23, 42, 0.05);
  color: var(--fr-color-ink);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 12px;
  line-height: 1.4;
  pointer-events: auto;
  -webkit-backdrop-filter: blur(16px) saturate(150%);
  backdrop-filter: blur(16px) saturate(150%);
}

.fr-progress-indicator {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  width: 22px;
  height: 22px;
  color: var(--fr-color-brand);
}

.fr-translation-progress.fr-compact {
  display: grid;
  width: 28px;
  height: 28px;
  padding: 0;
  grid-template-columns: 1fr;
  gap: 0;
  place-items: center;
  border-color: rgba(21, 128, 61, 0.22);
  border-radius: 50%;
  background: rgba(240, 253, 244, 0.88);
  box-shadow: 0 2px 8px rgba(17, 24, 39, 0.08);
  pointer-events: none;
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}

.fr-progress-compact-check,
.fr-progress-compact-check svg {
  display: block;
  width: 16px;
  height: 16px;
}

.fr-progress-compact-check circle {
  fill: var(--fr-success);
}

.fr-progress-compact-check path {
  fill: none;
  stroke: var(--fr-on-brand);
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.8;
}

.fr-progress-indicator i {
  display: block;
  width: 3px;
  height: 8px;
  border-radius: var(--fr-radius-full, 9999px);
  background: currentColor;
  animation: fr-progress-pulse 0.72s ease-in-out infinite alternate;
}

.fr-progress-indicator i:nth-child(2) {
  height: 14px;
  animation-delay: 0.16s;
}

.fr-progress-indicator i:nth-child(3) {
  height: 11px;
  animation-delay: 0.32s;
}

.fr-progress-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
  overflow-wrap: anywhere;
}

.fr-progress-copy strong {
  color: var(--fr-color-ink);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.fr-progress-counts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 8px;
  color: var(--fr-color-muted);
}

.fr-progress-counts b {
  color: var(--fr-color-brand-strong);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.fr-progress-copy small {
  color: var(--fr-color-muted);
  font-size: 11px;
}

.fr-progress-copy small.fr-progress-failure-reason {
  color: var(--fr-warning-text, rgb(146, 64, 14));
}

.fr-progress-dismiss {
  display: grid;
  grid-area: 1 / 3;
  place-items: center;
  align-self: start;
  width: 28px;
  height: 28px;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-progress-dismiss:active {
  transform: scale(0.94);
}

.fr-progress-dismiss:hover {
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
}

.fr-progress-dismiss:focus-visible {
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  outline: 2px solid var(--fr-color-brand-strong);
  outline-offset: -2px;
}

.fr-progress-dismiss svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-width: 1.6;
}

.fr-progress-warning { display: grid; place-items: center; width: 22px; height: 22px; border-radius: 6px; background: var(--fr-warning-soft); color: var(--fr-warning); font-size: 14px; font-weight: 700; }
.fr-progress-actions { display: grid; grid-area: 2 / 1 / auto / -1; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.fr-progress-action { min-height: 32px; border: 1px solid var(--fr-color-line-strong); border-radius: var(--fr-radius-full, 9999px); padding: 4px 10px; background: var(--fr-color-surface); color: var(--fr-color-ink); cursor: pointer; font: inherit; font-weight: 500; overflow-wrap: anywhere; transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)); }
.fr-progress-action:active:not(:disabled) { transform: scale(0.96); }
.fr-progress-action:first-child { border-color: transparent; background: var(--fr-color-brand-soft); color: var(--fr-color-brand-strong); font-weight: 600; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25); }
.fr-progress-action-fallback { grid-column: 1 / -1; border-color: rgba(212, 35, 90, 0.24); background: rgba(255, 240, 245, 0.72); color: var(--fr-accent-strong, rgb(159, 18, 57)); font-weight: 600; }
.fr-progress-action:disabled { opacity: .45; cursor: default; }
.fr-progress-action:focus-visible { outline: 2px solid var(--fr-color-brand-strong); outline-offset: 2px; }
.fr-idle .fr-progress-indicator i { animation: none; }

.fr-translation-progress.fr-failure-only {
  border-color: color-mix(in srgb, var(--fr-warning) 30%, var(--fr-color-line));
}

.fr-dark {
  border-color: var(--fr-color-line);
  background: rgba(23, 27, 36, 0.86);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.11),
    0 14px 32px -4px rgba(0, 0, 0, 0.44),
    0 2px 8px rgba(0, 0, 0, 0.22);
  color: var(--fr-color-ink);
}

.fr-dark.fr-failure-only {
  border-color: color-mix(in srgb, var(--fr-warning) 34%, var(--fr-color-line));
}

.fr-dark.fr-compact {
  border-color: rgba(74, 222, 128, 0.24);
  background: rgba(20, 45, 30, 0.85);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
}

.fr-dark .fr-progress-indicator {
  color: var(--fr-color-brand-strong);
}

.fr-dark .fr-progress-copy strong {
  color: var(--fr-color-ink);
}

.fr-dark .fr-progress-counts {
  color: var(--fr-color-muted);
}

.fr-dark .fr-progress-counts b {
  color: var(--fr-color-brand-strong);
}

.fr-dark .fr-progress-warning { background: var(--fr-warning-soft); color: var(--fr-warning); }
.fr-dark .fr-progress-copy small.fr-progress-failure-reason { color: var(--fr-warning-text-dark, rgb(252, 211, 77)); }
.fr-dark .fr-progress-action { border-color: var(--fr-color-line); background: var(--fr-color-surface-soft); color: var(--fr-color-ink); }
.fr-dark .fr-progress-action:first-child { border-color: transparent; background: var(--fr-color-brand-soft); color: var(--fr-color-brand-strong); }
.fr-dark .fr-progress-action-fallback { border-color: rgba(255, 127, 163, 0.28); background: rgba(239, 71, 118, 0.14); color: var(--fr-accent-soft-dark, rgb(255, 154, 183)); }

.fr-dark .fr-progress-copy small,
.fr-dark .fr-progress-dismiss {
  color: var(--fr-color-muted);
}

.fr-dark .fr-progress-dismiss:hover,
.fr-dark .fr-progress-dismiss:focus-visible {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
}

.fr-progress-panel-enter-active,
.fr-progress-panel-leave-active {
  transition: opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), transform var(--fr-duration-normal, 220ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-progress-panel-enter-from,
.fr-progress-panel-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.98);
}

.fr-static .fr-progress-indicator i {
  animation: none;
}

.fr-modal-waiting .fr-progress-indicator i {
  animation: none;
  opacity: 0.58;
}

.fr-modal-waiting .fr-progress-indicator {
  color: var(--fr-color-muted);
}

.fr-static.fr-progress-panel-enter-active,
.fr-static.fr-progress-panel-leave-active {
  transition: none;
}

@keyframes fr-progress-pulse {
  from { transform: scaleY(0.5); opacity: 0.5; }
  to { transform: scaleY(1); opacity: 1; }
}

@media (max-width: 420px) {
  .fr-translation-progress {
    right: max(10px, env(safe-area-inset-right));
    bottom: max(10px, env(safe-area-inset-bottom));
    width: min(240px, calc(100vw - 20px));
  }
}

@media (any-pointer: coarse), (max-width: 420px) {
  .fr-progress-dismiss { width: 44px; height: 44px; touch-action: manipulation; }
  .fr-progress-action { min-width: 44px; min-height: 44px; touch-action: manipulation; }
}

@media (forced-colors: active) {
  .fr-translation-progress {
    background: Canvas;
    border-color: CanvasText;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-translation-progress,
  .fr-progress-dismiss,
  .fr-progress-action,
  .fr-progress-indicator i {
    animation: none;
    transition: none;
  }
}

:root[data-reduced-motion="true"] :is(
  .fr-translation-progress,
  .fr-progress-dismiss,
  .fr-progress-action,
  .fr-progress-indicator i
),
:host([data-reduced-motion="true"]) :is(
  .fr-translation-progress,
  .fr-progress-dismiss,
  .fr-progress-action,
  .fr-progress-indicator i
),
:host([data-animations="false"]) :is(
  .fr-translation-progress,
  .fr-progress-dismiss,
  .fr-progress-action,
  .fr-progress-indicator i
),
.fr-static :is(
  .fr-progress-dismiss,
  .fr-progress-action,
  .fr-progress-indicator i
) {
  animation: none;
  transition: none;
}

:root[data-reduced-motion="true"] :is(.fr-progress-dismiss, .fr-progress-action):active,
:host([data-reduced-motion="true"]) :is(.fr-progress-dismiss, .fr-progress-action):active,
:host([data-animations="false"]) :is(.fr-progress-dismiss, .fr-progress-action):active,
.fr-static :is(.fr-progress-dismiss, .fr-progress-action):active {
  transform: none;
}
</style>
