<!--
 * @file src/features/writing-assistant/ui/WritingPrecheckCard.vue
 * 文件职责：在网页输入框附近渲染贴合 FluentRead 原生划词卡语言的本地写作预检就地修正浮卡，实现本地毫秒级预检与 AI 深度润色的两段式交互衔接。
 * 主要内容：消费 shadow-tokens.css 语义变量（零硬编码十六进制色值，自动适配亮暗色与 10 套传统色皮肤），基于 computePrecheckCardPosition（含清晰呼吸间隙）实现视口防遮挡定位；采用与原生划词卡一致的浅底标题栏 + 线性 SVG 导航/关闭/星辉图标 + 亮暗双轨高对比主按钮；完整支持 Escape / Enter / ArrowLeft / ArrowRight / Alt+ArrowUp / Alt+ArrowDown 键盘导航与 prefers-reduced-motion。
 * 模块边界：纯受控展示与交互组件，不直接修改宿主 DOM、不持有定时器或发起网络请求，所有替换、忽略与 AI 润色升级均通过事件回调通知宿主。
 -->
<template>
  <section
    v-if="visible && activeIssue"
    class="fr-precheck-card fr-shadow-tokens"
    :class="{'fr-dark-theme': dark}"
    :data-theme="dark ? 'dark' : 'light'"
    :data-severity="activeIssue.severity"
    role="dialog"
    aria-modal="false"
    :aria-label="t('writingPrecheck.title')"
    tabindex="-1"
    data-testid="writing-precheck-card"
    :style="cardStyle"
    @keydown="handleKeydown"
  >
    <header class="fr-precheck-header">
      <div class="fr-precheck-badges">
        <span class="fr-precheck-dot" :class="`is-${activeIssue.severity}`" aria-hidden="true" />
        <span class="fr-precheck-category" data-testid="precheck-category">
          {{ t(`writingPrecheck.category.${activeIssue.category}`) }}
        </span>
        <span class="fr-precheck-severity" :class="`is-${activeIssue.severity}`">
          {{ t(`writingPrecheck.severity.${activeIssue.severity}`) }}
        </span>
        <span class="fr-precheck-latency" data-testid="precheck-latency">
          {{ t('writingPrecheck.latency', {ms: Math.max(0, Math.round(elapsedMs))}) }}
        </span>
      </div>

      <div class="fr-precheck-nav">
        <template v-if="issues.length > 1">
          <button
            type="button"
            class="fr-precheck-icon-btn"
            data-testid="precheck-prev"
            :disabled="activeIndex <= 0"
            :aria-label="t('writingPrecheck.action.previous')"
            :title="t('writingPrecheck.action.previous')"
            @click="emit('navigate', activeIndex - 1)"
          >
            <svg
              class="fr-precheck-icon"
              viewBox="0 0 24 24"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <span class="fr-precheck-counter" data-testid="precheck-counter">
            {{ t('writingPrecheck.counter', {current: activeIndex + 1, total: issues.length}) }}
          </span>
          <button
            type="button"
            class="fr-precheck-icon-btn"
            data-testid="precheck-next"
            :disabled="activeIndex >= issues.length - 1"
            :aria-label="t('writingPrecheck.action.next')"
            :title="t('writingPrecheck.action.next')"
            @click="emit('navigate', activeIndex + 1)"
          >
            <svg
              class="fr-precheck-icon"
              viewBox="0 0 24 24"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
        </template>
        <button
          type="button"
          class="fr-precheck-icon-btn"
          data-testid="precheck-close"
          :aria-label="t('writingPrecheck.action.close')"
          :title="t('writingPrecheck.action.close')"
          @click="emit('close')"
        >
          <svg
            class="fr-precheck-icon"
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>
    </header>

    <div class="fr-precheck-body">
      <p class="fr-precheck-message" data-testid="precheck-message">
        {{ activeIssue.message }}
      </p>

      <div v-if="activeIssue.suggestions.length > 0" class="fr-precheck-suggestions">
        <button
          v-for="(suggestion, idx) in activeIssue.suggestions"
          :key="`${activeIssue.id}-${idx}`"
          type="button"
          class="fr-precheck-accept-btn"
          :class="{'is-primary': idx === 0}"
          :data-testid="idx === 0 ? 'precheck-accept-primary' : `precheck-accept-${idx}`"
          @click="emit('accept', activeIssue, suggestion.replacement)"
        >
          <span class="fr-precheck-accept-label">{{ t('writingPrecheck.action.accept') }}</span>
          <strong class="fr-precheck-accept-value">{{ suggestion.label }}</strong>
        </button>
      </div>
      <p v-else class="fr-precheck-empty" data-testid="precheck-no-suggestions">
        {{ t('writingPrecheck.noSuggestions') }}
      </p>
    </div>

    <footer class="fr-precheck-footer">
      <div class="fr-precheck-secondary">
        <button
          type="button"
          class="fr-precheck-ghost-btn"
          data-testid="precheck-ignore-once"
          @click="emit('ignoreOnce', activeIssue)"
        >
          {{ t('writingPrecheck.action.ignoreOnce') }}
        </button>
        <button
          type="button"
          class="fr-precheck-ghost-btn"
          data-testid="precheck-ignore-word"
          @click="emit('ignoreWord', activeIssue.matchedText)"
        >
          {{ t('writingPrecheck.action.ignoreWord') }}
        </button>
      </div>

      <button
        type="button"
        class="fr-precheck-ai-btn"
        data-testid="precheck-ai-polish"
        @click="emit('aiPolish', activeIssue)"
      >
        <svg
          class="fr-precheck-icon"
          viewBox="0 0 24 24"
          width="13"
          height="13"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m12 3-1.9 5.1L5 10l5.1 1.9L12 17l1.9-5.1L19 10l-5.1-1.9L12 3Z" />
          <path d="M5 3v4" />
          <path d="M3 5h4" />
        </svg>
        <span>{{ t('writingPrecheck.action.aiPolish') }}</span>
      </button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import type {WritingPrecheckIssue} from '@/src/core/writing-precheck';
import {useUiI18n} from '@/src/ui/i18n';
import {computePrecheckCardPosition, type PrecheckRect, type PrecheckViewport} from '../precheck/controller';

const props = withDefaults(defineProps<{
  visible: boolean;
  issues: readonly WritingPrecheckIssue[];
  activeIndex?: number;
  anchorRect?: PrecheckRect | null;
  viewport?: PrecheckViewport | null;
  elapsedMs?: number;
  dark?: boolean;
}>(), {
  activeIndex: 0,
  anchorRect: null,
  viewport: null,
  elapsedMs: 0,
  dark: false,
});

const emit = defineEmits<{
  accept: [issue: WritingPrecheckIssue, replacement: string];
  ignoreOnce: [issue: WritingPrecheckIssue];
  ignoreWord: [word: string];
  aiPolish: [issue: WritingPrecheckIssue];
  navigate: [nextIndex: number];
  close: [];
}>();

const {t} = useUiI18n();

const activeIndex = computed(() => {
  if (props.issues.length === 0) return -1;
  return Math.max(0, Math.min(props.activeIndex, props.issues.length - 1));
});

const activeIssue = computed<WritingPrecheckIssue | undefined>(() => (
  activeIndex.value >= 0 ? props.issues[activeIndex.value] : undefined
));

const cardStyle = computed((): Record<string, string> => {
  if (!props.anchorRect) return {};
  const viewport: PrecheckViewport = props.viewport ?? {
    offsetLeft: 0,
    offsetTop: 0,
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  };
  const placement = computePrecheckCardPosition(props.anchorRect, {width: 348, height: 168}, viewport);
  return {
    left: `${placement.left}px`,
    top: `${placement.top}px`,
  };
});

function handleKeydown(event: KeyboardEvent): void {
  const issue = activeIssue.value!;
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('close');
    return;
  }
  const isPrev = event.key === 'ArrowLeft' || (event.altKey && event.key === 'ArrowUp');
  if (isPrev && activeIndex.value > 0) {
    event.preventDefault();
    emit('navigate', activeIndex.value - 1);
    return;
  }
  const isNext = event.key === 'ArrowRight' || (event.altKey && event.key === 'ArrowDown');
  if (isNext && activeIndex.value < props.issues.length - 1) {
    event.preventDefault();
    emit('navigate', activeIndex.value + 1);
    return;
  }
  if (event.key === 'Enter' && issue.suggestions.length > 0 && event.target === event.currentTarget) {
    event.preventDefault();
    emit('accept', issue, issue.suggestions[0]!.replacement);
  }
}
</script>

<style scoped>
@import '@/src/ui/styles/shadow-tokens.css';

.fr-precheck-card {
  position: fixed;
  z-index: 2147483645;
  width: min(348px, calc(100vw - 24px));
  box-sizing: border-box;
  overflow: hidden;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-lg);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-md);
  font-family: var(--fr-font-sans);
  font-size: var(--fr-text-base);
  line-height: 1.5;
  transition: opacity var(--fr-duration-fast) var(--fr-ease-out);
}

.fr-precheck-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  min-height: 38px;
  padding: var(--fr-space-2) var(--fr-space-3);
  border-bottom: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface-soft);
}

.fr-precheck-badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.fr-precheck-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--fr-radius-full);
  flex-shrink: 0;
}

.fr-precheck-dot.is-error {
  background: var(--fr-danger);
}

.fr-precheck-dot.is-style {
  background: var(--fr-info);
}

.fr-precheck-category {
  font-size: var(--fr-text-base);
  font-weight: 600;
  line-height: 1.35;
  color: var(--fr-color-ink);
  white-space: nowrap;
}

.fr-precheck-severity {
  padding: 2px 7px;
  border-radius: var(--fr-radius-full);
  font-size: var(--fr-text-xs);
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}

.fr-precheck-severity.is-error {
  color: var(--fr-danger);
  background: var(--fr-danger-soft);
}

.fr-precheck-severity.is-style {
  color: var(--fr-info);
  background: var(--fr-info-soft);
}

.fr-precheck-latency {
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.fr-precheck-nav {
  display: flex;
  align-items: center;
  gap: var(--fr-space-1);
  flex-shrink: 0;
}

.fr-precheck-counter {
  padding: 0 2px;
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.fr-precheck-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant) var(--fr-ease-out),
    color var(--fr-duration-instant) var(--fr-ease-out);
}

.fr-precheck-icon-btn:hover:not(:disabled) {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
}

.fr-precheck-icon-btn:disabled {
  opacity: 0.38;
  cursor: not-allowed;
}

.fr-precheck-icon {
  display: block;
  flex-shrink: 0;
}

.fr-precheck-icon-btn:focus-visible,
.fr-precheck-accept-btn:focus-visible,
.fr-precheck-ghost-btn:focus-visible,
.fr-precheck-ai-btn:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}

.fr-precheck-body {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
  padding: var(--fr-space-3);
}

.fr-precheck-message {
  margin: 0;
  font-size: var(--fr-text-base);
  line-height: 1.5;
  color: var(--fr-color-ink);
  overflow-wrap: break-word;
}

.fr-precheck-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}

.fr-precheck-accept-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 var(--fr-space-3);
  border: 1px solid var(--fr-color-line-strong);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm);
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant) var(--fr-ease-out),
    border-color var(--fr-duration-instant) var(--fr-ease-out),
    transform var(--fr-duration-instant) var(--fr-ease-out);
}

.fr-precheck-accept-btn.is-primary {
  border-color: var(--fr-color-brand-action);
  background: var(--fr-color-brand-action-gradient);
  color: var(--fr-color-on-brand, white);
  box-shadow: var(--fr-shadow-brand-action);
}

.fr-precheck-accept-btn.is-primary:hover {
  border-color: var(--fr-color-brand-action-hover);
  background: var(--fr-color-brand-action-gradient-hover);
  box-shadow: var(--fr-shadow-brand-action-hover);
}

.fr-precheck-accept-btn:not(.is-primary):hover {
  border-color: var(--fr-color-brand-border);
  background: var(--fr-color-surface-hover);
}

.fr-precheck-accept-btn:active {
  transform: scale(0.985);
}

.fr-precheck-accept-label {
  font-weight: 500;
}

.fr-precheck-accept-value {
  font-weight: 600;
}

.fr-precheck-empty {
  margin: 0;
  font-size: var(--fr-text-sm);
  line-height: 1.5;
  color: var(--fr-color-muted);
}

.fr-precheck-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
  padding: var(--fr-space-2) var(--fr-space-3);
  border-top: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
}

.fr-precheck-secondary {
  display: flex;
  align-items: center;
  gap: var(--fr-space-1);
}

.fr-precheck-ghost-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 28px;
  padding: 0 var(--fr-space-2);
  border: 1px solid transparent;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm);
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant) var(--fr-ease-out),
    color var(--fr-duration-instant) var(--fr-ease-out);
}

.fr-precheck-ghost-btn:hover {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
}

.fr-precheck-ai-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid var(--fr-color-brand-border);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
  font-size: var(--fr-text-sm);
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant) var(--fr-ease-out),
    border-color var(--fr-duration-instant) var(--fr-ease-out),
    transform var(--fr-duration-instant) var(--fr-ease-out);
}

.fr-precheck-ai-btn:hover {
  background: color-mix(in srgb, var(--fr-color-brand) 16%, var(--fr-color-surface));
}

.fr-precheck-ai-btn:active {
  transform: scale(0.985);
}

@media (prefers-reduced-motion: reduce) {
  .fr-precheck-card,
  .fr-precheck-icon-btn,
  .fr-precheck-accept-btn,
  .fr-precheck-ghost-btn,
  .fr-precheck-ai-btn {
    transition: none;
  }

  .fr-precheck-accept-btn:active,
  .fr-precheck-ai-btn:active {
    transform: none;
  }
}
:root[data-reduced-motion="true"] :is(.fr-precheck-card, .fr-precheck-icon-btn, .fr-precheck-accept-btn, .fr-precheck-ghost-btn, .fr-precheck-ai-btn),
:host([data-reduced-motion="true"]) :is(.fr-precheck-card, .fr-precheck-icon-btn, .fr-precheck-accept-btn, .fr-precheck-ghost-btn, .fr-precheck-ai-btn) {
  transition: none;
}
:root[data-reduced-motion="true"] :is(.fr-precheck-accept-btn, .fr-precheck-ai-btn):active,
:host([data-reduced-motion="true"]) :is(.fr-precheck-accept-btn, .fr-precheck-ai-btn):active {
  transform: none;
}
</style>
