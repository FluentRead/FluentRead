<!--
 @file src/features/document-translation/ui/ReadAlongBar.vue
 文件职责：呈现文档与电子书阅读器底部的低干扰听读同步（Read-Along）悬浮控制条，统一承载播放控制、轨道切换、倍速调节、句级实时进度与智能跟随滚动交互。
 主要内容：提供上一句、播放/暂停/继续、下一句与停止操作，支持「原文 / 译文 / 原译交替」三轨切换与 0.75x–2.0x 倍速调节，以 tabular-nums 展示当前句序号、真实引擎徽标与句内进度条；当用户手动滚动脱离朗读位置时克制展示「回到朗读位置」胶囊，绝不抢占滚动；内置 Space / ArrowLeft / ArrowRight / Esc 键盘快捷键、完整 ARIA 语义、prefers-reduced-motion 支持与纯语义 Design Token 样式。
 模块边界：纯展示与交互控制组件，通过 props 接收不可变状态快照并以语义事件通知父级控制器，不直接访问 AudioContext、Worker、iframe DOM 或浏览器扩展消息端口。
-->
<template>
  <aside
    class="read-along-bar"
    role="region"
    :aria-label="t('readAlong.title')"
    data-testid="read-along-bar"
  >
    <div class="read-along-main">
      <div class="read-along-transport" role="group" :aria-label="t('readAlong.title')">
        <button
          type="button"
          class="read-along-icon-btn"
          :disabled="!hasItems || state.activeIndex <= 0"
          :aria-label="t('readAlong.prevSentence')"
          :title="t('readAlong.prevSentence')"
          data-testid="read-along-prev"
          @click="$emit('prev')"
        >
          <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M5 4.5v11M14.5 5.2 7.8 10l6.7 4.8V5.2Z" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>

        <button
          type="button"
          class="read-along-primary-btn"
          :disabled="!hasItems"
          :aria-label="primaryActionLabel"
          :title="primaryActionLabel"
          data-testid="read-along-toggle"
          @click="handleTogglePlay"
        >
          <svg v-if="isPlaying" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <rect x="5.5" y="4.5" width="3.2" height="11" rx="1" fill="currentColor" />
            <rect x="11.3" y="4.5" width="3.2" height="11" rx="1" fill="currentColor" />
          </svg>
          <svg v-else viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M6.5 4.8 15.2 10l-8.7 5.2V4.8Z" fill="currentColor" />
          </svg>
          <span>{{ primaryActionLabel }}</span>
        </button>

        <button
          type="button"
          class="read-along-icon-btn"
          :disabled="!hasItems || state.activeIndex >= state.totalCount - 1"
          :aria-label="t('readAlong.nextSentence')"
          :title="t('readAlong.nextSentence')"
          data-testid="read-along-next"
          @click="$emit('next')"
        >
          <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M15 4.5v11M5.5 5.2 12.2 10l-6.7 4.8V5.2Z" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>

        <button
          v-if="isActiveSession"
          type="button"
          class="read-along-icon-btn"
          :aria-label="t('readAlong.stop')"
          :title="t('readAlong.stop')"
          data-testid="read-along-stop"
          @click="$emit('stop')"
        >
          <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <rect x="5.5" y="5.5" width="9" height="9" rx="1.6" fill="currentColor" />
          </svg>
        </button>
      </div>

      <div class="read-along-info">
        <div class="read-along-meta">
          <span class="read-along-status" role="status" aria-live="polite" :class="`is-${state.phase}`">
            {{ statusLabel }}
          </span>
          <span v-if="hasItems" class="read-along-counter" data-testid="read-along-counter">
            {{ t('readAlong.progressLabel', {current: displayCurrent, total: state.totalCount}) }}
          </span>
          <span v-if="backendLabel" class="read-along-backend">
            {{ backendLabel }}
          </span>
        </div>
        <p v-if="state.errorMessage" class="read-along-error" role="alert" data-i18n-ignore>
          {{ state.errorMessage }}
        </p>
        <p v-else-if="activeSentencePreview" class="read-along-preview" data-i18n-ignore :title="activeSentencePreview">
          {{ activeSentencePreview }}
        </p>
        <p v-else-if="!hasItems" class="read-along-preview is-muted">
          {{ t('readAlong.empty') }}
        </p>
        <p v-else class="read-along-preview is-muted" :title="t('readAlong.shortcutsHint')">
          {{ t('readAlong.shortcutsHint') }}
        </p>
        <div
          v-if="hasItems"
          class="read-along-progress-track"
          role="progressbar"
          :aria-label="t('readAlong.title')"
          :aria-valuenow="overallPercent"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <i class="read-along-progress-fill" :style="{transform: `scaleX(${overallPercent / 100})`}" />
        </div>
      </div>

      <div class="read-along-controls">
        <div class="read-along-segmented" role="group" :aria-label="t('readAlong.trackLabel')">
          <button
            v-for="option in trackOptions"
            :key="option.value"
            type="button"
            class="read-along-seg-btn"
            :class="{selected: state.track === option.value}"
            :aria-pressed="state.track === option.value"
            :disabled="option.requiresTranslation && !hasTranslation"
            :data-testid="`read-along-track-${option.value}`"
            @click="$emit('update:track', option.value)"
          >
            {{ option.label }}
          </button>
        </div>

        <label class="read-along-rate-control">
          <span class="visually-hidden">{{ t('readAlong.rateLabel') }}</span>
          <select
            class="read-along-rate-select"
            :aria-label="t('readAlong.rateLabel')"
            :value="state.rate"
            data-testid="read-along-rate"
            @change="handleRateChange"
          >
            <option v-for="rate in READ_ALONG_RATES" :key="rate" :value="rate">
              {{ rate }}x
            </option>
          </select>
        </label>

        <button
          type="button"
          class="read-along-follow-btn"
          :class="{active: state.followViewport, paused: userScrollPaused}"
          :aria-pressed="state.followViewport"
          :aria-label="t('readAlong.followLabel')"
          :title="t('readAlong.followLabel')"
          data-testid="read-along-follow"
          @click="$emit('toggle-follow')"
        >
          {{ userScrollPaused ? t('readAlong.followPaused') : t('readAlong.followOn') }}
        </button>

        <button
          v-if="userScrollPaused && isActiveSession"
          type="button"
          class="read-along-return-btn"
          data-testid="read-along-return"
          @click="$emit('return-to-active')"
        >
          {{ t('readAlong.returnToReading') }}
        </button>

        <button
          type="button"
          class="read-along-icon-btn read-along-close-btn"
          :aria-label="t('readAlong.close')"
          :title="t('readAlong.close')"
          data-testid="read-along-close"
          @click="$emit('close')"
        >
          <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M5.5 5.5 14.5 14.5M14.5 5.5 5.5 14.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
          </svg>
        </button>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import {computed, onMounted, onUnmounted} from 'vue';
import {useUiI18n} from '@/src/ui/i18n';
import {
    READ_ALONG_RATES,
    type ReadAlongStateSnapshot,
    type ReadAlongTrack,
} from '../core/readAlong';

const props = defineProps<{
    state: ReadAlongStateSnapshot;
    hasTranslation: boolean;
    userScrollPaused: boolean;
}>();

const emit = defineEmits<{
    play: [];
    pause: [];
    resume: [];
    stop: [];
    prev: [];
    next: [];
    'update:track': [track: ReadAlongTrack];
    'update:rate': [rate: number];
    'toggle-follow': [];
    'return-to-active': [];
    close: [];
}>();

const {t} = useUiI18n();

const hasItems = computed(() => props.state.totalCount > 0);
const isPlaying = computed(() => props.state.phase === 'playing' || props.state.phase === 'buffering' || props.state.phase === 'preparing');
const isActiveSession = computed(() => props.state.phase !== 'idle');

const primaryActionLabel = computed(() => {
    if (isPlaying.value) return t('readAlong.pause');
    if (props.state.phase === 'paused') return t('readAlong.resume');
    return t('readAlong.play');
});

const statusLabel = computed(() => {
    switch (props.state.phase) {
        case 'preparing': return t('readAlong.status.preparing');
        case 'buffering': return t('readAlong.status.buffering');
        case 'playing': return t('readAlong.status.playing');
        case 'paused': return t('readAlong.status.paused');
        case 'error': return t('readAlong.status.error');
        default: return t('readAlong.status.idle');
    }
});

const backendLabel = computed(() => {
    if (props.state.backendLabel === 'kokoro-webgpu') return t('readAlong.backend.kokoroWebgpu');
    if (props.state.backendLabel === 'kokoro-wasm') return t('readAlong.backend.kokoroWasm');
    if (props.state.backendLabel === 'web-speech') return t('readAlong.backend.webSpeech');
    return '';
});

const displayCurrent = computed(() =>
    Math.min(props.state.totalCount, Math.max(1, props.state.activeIndex + 1)));

const overallPercent = computed(() => {
    const base = Math.max(0, props.state.activeIndex);
    const intra = props.state.progress?.fraction ?? 0;
    return Math.min(100, Math.max(0, Math.round(((base + intra) / Math.max(1, props.state.totalCount)) * 100)));
});

const NON_READABLE_FRAGMENT_RE = /^[\d\s.,;:!?。，；：！？()[\]{}<>«»"'“”‘’·•—–\-/\\]+$/u;

const activeSentencePreview = computed(() => {
    const raw = props.state.activeUtterance?.text?.replace(/\s+/gu, ' ').trim() ?? '';
    if (!raw || NON_READABLE_FRAGMENT_RE.test(raw)) return '';
    return raw;
});

const trackOptions = computed<Array<{value: ReadAlongTrack; label: string; requiresTranslation: boolean}>>(() => [
    {value: 'source', label: t('readAlong.track.source'), requiresTranslation: false},
    {value: 'translated', label: t('readAlong.track.translated'), requiresTranslation: true},
    {value: 'bilingual-alternating', label: t('readAlong.track.bilingual'), requiresTranslation: true},
]);

function handleTogglePlay(): void {
    if (!hasItems.value) return;
    if (isPlaying.value) {
        emit('pause');
    } else if (props.state.phase === 'paused') {
        emit('resume');
    } else {
        emit('play');
    }
}

function handleRateChange(event: Event): void {
    emit('update:rate', Number((event.target as HTMLSelectElement).value));
}

function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (isEditableTarget(event.target)) return;
    if (event.key === ' ') {
        event.preventDefault();
        handleTogglePlay();
    } else if (event.key === 'ArrowLeft') {
        if (hasItems.value && props.state.activeIndex > 0) {
            event.preventDefault();
            emit('prev');
        }
    } else if (event.key === 'ArrowRight') {
        if (hasItems.value && props.state.activeIndex < props.state.totalCount - 1) {
            event.preventDefault();
            emit('next');
        }
    } else if (event.key === 'Escape' && isActiveSession.value) {
        event.preventDefault();
        emit('stop');
    }
}

onMounted(() => {
    window.addEventListener('keydown', handleKeydown);
});

onUnmounted(() => {
    window.removeEventListener('keydown', handleKeydown);
});
</script>

<style scoped>
.read-along-bar {
  position: relative;
  z-index: 24;
  margin: 0 auto;
  width: min(1040px, 100%);
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-lg, 12px);
  background: color-mix(in srgb, var(--fr-color-surface, var(--surface)) 96%, var(--fr-color-canvas, var(--surface-soft)));
  backdrop-filter: blur(10px);
  color: var(--fr-color-ink, var(--ink));
  box-shadow: var(--fr-shadow-md);
  padding: var(--fr-space-2, 8px) var(--fr-space-3, 12px);
  font-size: var(--fr-text-base, 13px);
}

.read-along-main {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--fr-space-3, 12px);
  min-height: 44px;
}

.read-along-transport {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 6px;
}

.read-along-primary-btn {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  min-height: 32px;
  padding: 0 var(--fr-space-3, 12px);
  border: 1px solid transparent;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-brand-action-gradient, var(--fr-color-brand-action, var(--brand)));
  color: var(--fr-on-brand, var(--fr-color-surface));
  box-shadow: var(--fr-shadow-brand-action, none);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out),
    opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out);
}

.read-along-primary-btn:hover:not(:disabled) {
  background: var(--fr-color-brand-action-gradient-hover, var(--fr-color-brand-action-hover, var(--brand-strong)));
}

.read-along-primary-btn:active:not(:disabled),
.read-along-icon-btn:active:not(:disabled),
.read-along-seg-btn:active:not(:disabled),
.read-along-follow-btn:active:not(:disabled),
.read-along-return-btn:active:not(:disabled) {
  transform: scale(0.985);
}

.read-along-primary-btn svg,
.read-along-icon-btn svg {
  width: 15px;
  height: 15px;
  flex-shrink: 0;
}

.read-along-icon-btn {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-ink, var(--ink));
  cursor: pointer;
  transition: background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out),
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out);
}

.read-along-icon-btn:hover:not(:disabled) {
  background: var(--fr-color-surface-hover, var(--surface-soft));
  border-color: var(--fr-color-line-strong, var(--line));
  color: var(--fr-color-brand-strong, var(--brand-strong));
}

.read-along-primary-btn:disabled,
.read-along-icon-btn:disabled,
.read-along-seg-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.read-along-info {
  flex: 1 1 200px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
}

.read-along-meta {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--fr-space-2, 8px);
  min-width: 0;
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.3;
  color: var(--fr-color-muted, var(--muted));
}

.read-along-status {
  flex-shrink: 0;
  white-space: nowrap;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  color: var(--fr-color-ink, var(--ink));
}

.read-along-status.is-playing {
  color: var(--fr-color-brand-strong, var(--brand-strong));
}

.read-along-counter {
  flex-shrink: 0;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.read-along-backend {
  flex-shrink: 0;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  border: 1px solid var(--fr-color-line, var(--line));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
}

.read-along-preview {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.35;
  color: var(--fr-color-ink, var(--ink));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.read-along-preview.is-muted {
  color: var(--fr-color-muted, var(--muted));
}

.read-along-error {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.35;
  color: var(--fr-danger, var(--fr-color-brand-strong, var(--brand-strong)));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.read-along-progress-track {
  height: 3px;
  width: 100%;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-line, var(--line));
  overflow: hidden;
}

.read-along-progress-fill {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  background: var(--fr-color-brand, var(--brand));
  transform-origin: left center;
  transition: transform var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out);
}

.read-along-controls {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 6px;
}

.read-along-segmented {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  height: 32px;
  padding: 2px;
  gap: 2px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
}

.read-along-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 9px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out);
}

.read-along-seg-btn:hover:not(:disabled):not(.selected) {
  color: var(--fr-color-ink, var(--ink));
}

.read-along-seg-btn.selected {
  background: var(--fr-color-surface, var(--surface));
  color: var(--fr-color-brand-strong, var(--brand-strong));
  font-weight: 500;
  box-shadow: var(--fr-shadow-thumb, var(--fr-shadow-xs));
}

.read-along-rate-control {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
}

.read-along-rate-select {
  height: 32px;
  min-height: 32px;
  padding: 0 var(--fr-space-2, 8px);
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-ink, var(--ink));
  font-size: var(--fr-text-sm, 12px);
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out),
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out);
}

.read-along-rate-select:hover {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.read-along-follow-btn,
.read-along-return-btn {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  height: 32px;
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out),
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease-out);
}

.read-along-follow-btn:hover:not(.active) {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface-hover, var(--surface-soft));
  color: var(--fr-color-ink, var(--ink));
}

.read-along-follow-btn.active {
  border-color: var(--fr-color-brand-border, var(--line));
  background: var(--fr-color-brand-soft, var(--brand-soft));
  color: var(--fr-color-brand-strong, var(--brand-strong));
  font-weight: 500;
}

.read-along-return-btn {
  border-color: var(--fr-color-brand-border, var(--line));
  background: var(--fr-color-brand-soft, var(--brand-soft));
  color: var(--fr-color-brand-strong, var(--brand-strong));
  font-weight: 500;
}

.read-along-bar button:focus-visible,
.read-along-bar select:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

@media (max-width: 900px) {
  .read-along-main {
    flex-wrap: wrap;
    gap: var(--fr-space-2, 8px);
  }

  .read-along-info {
    order: -1;
    flex: 1 1 100%;
  }

  .read-along-controls {
    margin-left: auto;
    flex-wrap: wrap;
  }
}

@media (max-width: 600px) {
  .read-along-backend {
    display: none;
  }

  .read-along-controls {
    margin-left: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .read-along-bar *,
  .read-along-progress-fill {
    transition: none !important;
    animation: none !important;
  }
}

:global(:root[data-reduced-motion="true"]) .read-along-bar *,
:global(:root[data-reduced-motion="true"]) .read-along-progress-fill {
  transition: none !important;
  animation: none !important;
}

@media (forced-colors: active) {
  .read-along-bar {
    border: 1px solid CanvasText;
  }

  .read-along-bar button,
  .read-along-rate-select {
    border: 1px solid ButtonText;
    forced-color-adjust: auto;
  }

  .read-along-bar button:focus-visible,
  .read-along-rate-select:focus-visible {
    outline: 2px solid Highlight;
  }
}

@media (any-pointer: coarse) {
  .read-along-primary-btn,
  .read-along-icon-btn,
  .read-along-follow-btn,
  .read-along-return-btn,
  .read-along-rate-select {
    min-height: 44px;
    min-width: 44px;
  }

  .read-along-segmented {
    height: auto;
  }

  .read-along-seg-btn {
    min-height: 40px;
  }

  .read-along-rate-select {
    font-size: 16px;
  }
}
</style>
