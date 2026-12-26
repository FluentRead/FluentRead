<!--
 @file src/app/document-translation/components/DocumentActivityPill.vue
 文件职责：将原本堆叠在工具栏下的最多 15 条横幅（.taskbar-notices）收敛为单槽位状态胶囊与按需展开的活动弹层，彻底消除 ResizeObserver 风暴与正文跳动。
 主要内容：仅显示最高优先级的一条实时状态与额外条数徽章，展开弹层后按条目呈现操作按钮（取消导入、重试历史、切换服务、核对 OCR、关闭轻提示等）以及惰性计算的请求依据抽屉（仅在用户展开证据详情时才触发计算）。
 模块边界：纯展示与意图分发组件，不持有任务状态或执行网络请求。
-->
<template>
  <div v-if="items.length > 0 || hasRawEvidence" ref="wrapRef" class="fr-doc-activity-wrap" data-testid="document-task-notices">
    <button
      ref="triggerRef"
      type="button"
      class="fr-doc-activity-pill"
      :class="`is-${primaryTone}`"
      :aria-expanded="open"
      aria-haspopup="dialog"
      data-testid="document-activity-pill"
      @click="open = !open"
    >
      <span class="fr-doc-activity-dot" aria-hidden="true" />
      <span class="fr-doc-activity-text">{{ primaryText }}</span>
      <span v-if="overflowCount > 0" class="fr-doc-activity-more">+{{ overflowCount }}</span>
    </button>

    <div
      v-if="open"
        class="fr-doc-activity-popover"
        role="dialog"
        :aria-label="labels.activityLabel"
        data-testid="document-activity-popover"
        @pointerdown.stop
      >
        <header class="fr-doc-activity-head">
          <strong>{{ labels.activityLabel }}</strong>
          <button type="button" class="fr-doc-activity-close" :aria-label="labels.close" @click="close(true)">
            <UiIcon name="close" :size="12" />
          </button>
        </header>

        <div class="fr-doc-activity-list">
          <article
            v-for="item in items"
            :key="item.id"
            class="fr-doc-activity-item"
            :class="`is-${item.tone}`"
            :role="item.tone === 'error' || item.tone === 'warning' ? 'alert' : 'status'"
            :data-testid="item.testId"
          >
            <p class="fr-doc-activity-msg">{{ item.text }}</p>
            <details v-if="item.detail" class="fr-doc-activity-detail">
              <summary>{{ labels.details }}</summary>
              <pre data-i18n-ignore>{{ item.detail }}</pre>
            </details>
            <div v-if="item.actionLabel || item.dismissible" class="fr-doc-activity-actions">
              <button
                v-if="item.actionLabel"
                type="button"
                class="fr-doc-activity-action"
                :disabled="item.actionDisabled"
                @click="emit('action', item.id)"
              >
                {{ item.actionLabel }}
              </button>
              <button
                v-if="item.dismissible"
                type="button"
                class="fr-doc-activity-dismiss"
                data-testid="taskbar-toast-dismiss"
                @click="emit('dismiss', item.id)"
              >
                {{ labels.dismiss }}
              </button>
            </div>
          </article>

          <details
            v-if="hasRawEvidence"
            class="fr-doc-activity-evidence"
            data-testid="document-request-evidence"
            @toggle="onEvidenceToggle"
          >
            <summary>
              <span>{{ labels.evidenceTitle }}</span>
              <small v-if="evidence">{{ evidenceSummary }}</small>
            </summary>
            <div v-if="evidence" class="fr-doc-evidence-body">
              <p class="fr-doc-evidence-meta">{{ evidence.section }} · {{ evidence.positions.join(' · ') }}</p>
              <ul v-if="evidence.contextItems.length" class="fr-doc-evidence-list">
                <li v-for="ctx in evidence.contextItems" :key="`${ctx.kind}:${ctx.blockId}:${ctx.position}`">
                  <strong>{{ evidenceKindLabel ? evidenceKindLabel(ctx.kind) : ctx.kind }}</strong>
                  <small>{{ ctx.position || ctx.section }}</small>
                  <p data-i18n-ignore>{{ ctx.source }}</p>
                  <p v-if="ctx.translation" class="fr-doc-evidence-translation">{{ ctx.translation }}</p>
                </li>
              </ul>
              <p v-else class="fr-doc-evidence-empty">
                {{ evidence.contextEnabled ? labels.evidenceContextEmpty : labels.evidenceContextDisabled }}
              </p>
              <ul v-if="evidence.glossaryTerms.length" class="fr-doc-evidence-list">
                <li v-for="term in evidence.glossaryTerms" :key="`${term.library}:${term.source}:${term.target}`">
                  <small>{{ term.library }}</small>
                  <span>{{ term.source }} → {{ term.target }}</span>
                  <b>{{ term.occurrences }}×</b>
                </li>
              </ul>
            </div>
          </details>
        </div>
      </div>
  </div>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import type {DocumentRequestEvidenceKind, DocumentRequestEvidenceState} from '../model/documentRequestEvidence';

export interface ActivityItem {
  id: string;
  tone: 'error' | 'warning' | 'info' | 'success';
  text: string;
  detail?: string;
  testId?: string;
  actionLabel?: string;
  actionDisabled?: boolean;
  dismissible?: boolean;
}

export interface DocumentActivityLabels {
  activityLabel: string;
  empty: string;
  close: string;
  dismiss: string;
  details: string;
  evidenceTitle: string;
  evidenceContextDisabled: string;
  evidenceContextEmpty: string;
}

const props = defineProps<{
  items: readonly ActivityItem[];
  hasRawEvidence: boolean;
  evidence: DocumentRequestEvidenceState | null;
  evidenceSummary?: string;
  evidenceKindLabel?: (kind: DocumentRequestEvidenceKind) => string;
  labels: DocumentActivityLabels;
}>();

const emit = defineEmits<{
  (event: 'action', id: string): void;
  (event: 'dismiss', id: string): void;
  (event: 'evidence-open-change', open: boolean): void;
}>();

const open = ref(false);
const wrapRef = ref<HTMLElement | null>(null);
const triggerRef = ref<HTMLButtonElement | null>(null);

const primaryItem = computed(() => props.items[0] ?? null);
const primaryTone = computed(() => primaryItem.value?.tone ?? 'info');
const primaryText = computed(() => primaryItem.value?.text ?? props.labels.evidenceTitle);
const overflowCount = computed(() => Math.max(0, props.items.length - 1 + (primaryItem.value && props.hasRawEvidence ? 1 : 0)));

function close(restoreFocus = false): void {
  open.value = false;
  emit('evidence-open-change', false);
  if (restoreFocus) void nextTick(() => triggerRef.value?.focus?.());
}

function onEvidenceToggle(event: Event): void {
  emit('evidence-open-change', Boolean((event.target as HTMLDetailsElement | null)?.open));
}

function handleOutsidePointerDown(event: PointerEvent): void {
  const target = event.target as Node | null;
  if (target && wrapRef.value?.contains(target)) return;
  close(false);
}

function handleKeydownCapture(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  close(true);
}

watch(open, (isOpen) => {
  if (isOpen) {
    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleKeydownCapture, true);
  } else {
    emit('evidence-open-change', false);
    window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
    window.removeEventListener('keydown', handleKeydownCapture, true);
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
  window.removeEventListener('keydown', handleKeydownCapture, true);
});
</script>

<style scoped>
.fr-doc-activity-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
}

.fr-doc-activity-pill {
  max-width: min(320px, 42vw);
  min-height: 26px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 var(--fr-space-2);
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--fr-duration-micro) var(--fr-ease-out), border-color var(--fr-duration-micro) var(--fr-ease-out);
}

.fr-doc-activity-pill:hover {
  background: var(--fr-color-surface-hover);
  border-color: var(--fr-color-line-strong);
}

.fr-doc-activity-pill.is-error {
  border-color: color-mix(in srgb, var(--fr-danger) 35%, var(--fr-color-line));
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.fr-doc-activity-pill.is-warning {
  border-color: color-mix(in srgb, var(--fr-warning) 35%, var(--fr-color-line));
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}

.fr-doc-activity-pill.is-success {
  border-color: color-mix(in srgb, var(--fr-success) 30%, var(--fr-color-line));
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.fr-doc-activity-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: var(--fr-radius-full);
  background: currentColor;
}

.fr-doc-activity-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-doc-activity-more {
  flex-shrink: 0;
  padding: 0 5px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
  font-variant-numeric: tabular-nums;
}

.fr-doc-activity-popover {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 1120;
  width: min(360px, calc(100vw - 24px));
  max-height: min(440px, 65vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--fr-radius-lg);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-surface-elevated);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-md);
}

.fr-doc-activity-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--fr-space-2) var(--fr-space-3);
  border-bottom: 1px solid var(--fr-border-subtle);
  font-size: var(--fr-text-sm);
}

.fr-doc-activity-head strong {
  font-weight: 600;
}

.fr-doc-activity-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
}

.fr-doc-activity-list {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  padding: var(--fr-space-3);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.fr-doc-activity-empty {
  margin: 0;
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
}

.fr-doc-activity-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: var(--fr-space-2) var(--fr-space-3);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface-soft);
  font-size: var(--fr-text-xs);
  line-height: var(--fr-leading-ui);
}

.fr-doc-activity-item.is-error {
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.fr-doc-activity-item.is-warning {
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}

.fr-doc-activity-item.is-success {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.fr-doc-activity-msg {
  margin: 0;
  word-break: break-word;
}

.fr-doc-activity-detail summary,
.fr-doc-activity-evidence summary {
  cursor: pointer;
  font-weight: 500;
  display: flex;
  justify-content: space-between;
  gap: var(--fr-space-2);
}

.fr-doc-activity-detail pre {
  margin: 6px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-xs);
}

.fr-doc-activity-actions {
  display: flex;
  gap: var(--fr-space-2);
}

.fr-doc-activity-action,
.fr-doc-activity-dismiss {
  min-height: 26px;
  padding: 0 var(--fr-space-2);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-xs);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
}

.fr-doc-activity-evidence {
  padding: var(--fr-space-2) var(--fr-space-3);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface-soft);
  font-size: var(--fr-text-xs);
}

.fr-doc-evidence-body {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  margin-top: var(--fr-space-2);
}

.fr-doc-evidence-meta,
.fr-doc-evidence-empty {
  margin: 0;
  color: var(--fr-color-muted);
}

.fr-doc-evidence-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.fr-doc-evidence-list li {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 6px;
  border-top: 1px solid var(--fr-border-subtle);
}

.fr-doc-evidence-translation {
  margin: 0;
  color: var(--fr-color-muted);
}

.fr-doc-activity-pill:focus-visible,
.fr-doc-activity-close:focus-visible,
.fr-doc-activity-action:focus-visible,
.fr-doc-activity-dismiss:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}

.fr-doc-activity-popover {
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
  .fr-doc-activity-wrap * {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}

:root[data-reduced-motion="true"] .fr-doc-activity-wrap * {
  transition-duration: 0.01ms !important;
  animation-duration: 0.01ms !important;
}

@media (forced-colors: active) {
  .fr-doc-activity-pill,
  .fr-doc-activity-popover {
    border: 1px solid ButtonText;
    forced-color-adjust: auto;
  }
}

@media (any-pointer: coarse) {
  .fr-doc-activity-pill,
  .fr-doc-activity-close,
  .fr-doc-activity-action,
  .fr-doc-activity-dismiss {
    min-height: 44px;
    min-width: 44px;
  }
}
</style>
