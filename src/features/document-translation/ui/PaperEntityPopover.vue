<!--
 @file src/features/document-translation/ui/PaperEntityPopover.vue
 文件职责：渲染学术论文文献引用、缩写展开与数学符号定义的就地悬浮卡，以及跳转出处后的克制返回位置提示胶囊。
 主要内容：遵循 PRODUCT.md 与 DESIGN.md 语义 Token 分层展示实体类型徽章、来源页码、定义/文献正文与底部轻操作栏（定位到出处、高亮全文同符号、复制引用）；支持视口边缘防遮挡定位、移入卡片保活、固定/取消固定与 Esc 键盘关闭，并在存在阅读返回栈时提供一键或 Alt+← 返回原阅读行入口。
 模块边界：纯受控展示与交互组件，不自行构建索引、不操作浏览器存储或 PDF.js，定位跳转、全文高亮与剪贴板写入均通过 props 与 emit 交由外层阅读器协调。
-->
<template>
  <div v-if="returnTarget" class="fr-paper-return-pill" role="status" data-fluentread-pdf-decoration data-fr-paper-return-pill>
    <button type="button" class="fr-paper-return-trigger" data-testid="paper-return-jump" @click="emit('return-back')">
      <svg class="fr-paper-return-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
        <path d="M6.5 4L2.5 8L6.5 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
        <path d="M3 8H10.5A3 3 0 0 1 13.5 11V12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span>{{ returnTarget.pageNumber > 0 ? t('paperIndex.returnPill.label', {page: returnTarget.pageNumber}) : t('paperIndex.returnPill.section') }}</span>
      <kbd>{{ t('paperIndex.returnPill.shortcut') }}</kbd>
    </button>
    <span class="fr-paper-return-divider" aria-hidden="true" />
    <button type="button" class="fr-paper-return-dismiss" data-testid="paper-return-dismiss" :aria-label="t('paperIndex.returnPill.dismiss')" :title="t('paperIndex.returnPill.dismiss')" @click="emit('dismiss-return')">
      <svg class="fr-paper-icon-svg" viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
        <path d="M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
      </svg>
    </button>
  </div>

  <section
    v-if="entity && position"
    ref="cardEl"
    class="fr-paper-popover"
    :data-placement="position.placement"
    :data-entity-kind="entity.kind"
    :style="{left: `${position.left}px`, top: `${position.top}px`}"
    role="dialog"
    :aria-label="t('paperIndex.popover.dialogLabel')"
    tabindex="-1"
    data-fluentread-pdf-decoration
    data-fr-paper-popover
    @pointerenter="emit('pointer-enter')"
    @pointerleave="emit('pointer-leave')"
    @keydown.esc.stop.prevent="emit('close')"
  >
    <header class="fr-paper-popover-header">
      <div class="fr-paper-popover-title-group">
        <span class="fr-paper-kind-badge" :class="`is-${entity.kind}`">{{ kindLabel }}</span>
        <span class="fr-paper-entity-label" :class="{'is-math': entity.kind === 'symbol'}" :title="symbolLatexTitle" data-i18n-ignore>{{ entityLabel }}</span>
        <span v-if="sourcePageNumber !== undefined" class="fr-paper-page-meta" :class="{'is-later': resolvedDefinition?.definedLater}">
          {{ resolvedDefinition?.definedLater ? t('paperIndex.meta.definedLater', {page: sourcePageNumber}) : t('paperIndex.meta.page', {page: sourcePageNumber}) }}
        </span>
      </div>
      <div class="fr-paper-header-controls">
        <button
          type="button"
          class="fr-paper-icon-btn"
          data-testid="paper-popover-pin"
          :aria-pressed="pinned"
          :aria-label="pinned ? t('paperIndex.action.unpin') : t('paperIndex.action.pin')"
          :title="pinned ? t('paperIndex.action.unpin') : t('paperIndex.action.pin')"
          @click="emit('toggle-pin')"
        >
          <svg class="fr-paper-icon-svg" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
            <path
              d="M9.5 2.2L13.8 6.5L12.8 7.5L11.9 7.1L9.4 9.6L9.8 11.6L8.7 12.7L3.3 7.3L4.4 6.2L6.4 6.6L8.9 4.1L8.5 3.2Z"
              :fill="pinned ? 'currentColor' : 'none'"
              stroke="currentColor"
              stroke-width="1.3"
              stroke-linejoin="round"
            />
            <path d="M6 10L2.5 13.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" />
          </svg>
        </button>
        <button
          type="button"
          class="fr-paper-icon-btn"
          data-testid="paper-popover-close"
          :aria-label="t('paperIndex.action.close')"
          :title="t('paperIndex.action.close')"
          @click="emit('close')"
        >
          <svg class="fr-paper-icon-svg" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
            <path d="M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          </svg>
        </button>
      </div>
    </header>

    <div class="fr-paper-popover-body">
      <template v-if="entity.kind === 'citation'">
        <p v-if="entity.title" class="fr-paper-citation-title" data-i18n-ignore>{{ entity.title }}</p>
        <p v-if="citationMeta" class="fr-paper-citation-meta" data-i18n-ignore>{{ citationMeta }}</p>
        <p class="fr-paper-definition-quote" data-i18n-ignore>{{ entity.rawReference }}</p>
      </template>

      <template v-else-if="entity.kind === 'acronym'">
        <p class="fr-paper-expansion" data-i18n-ignore>{{ entity.expansion }}</p>
        <p v-if="resolvedDefinition?.primary.sentence" class="fr-paper-definition-quote" data-i18n-ignore>{{ resolvedDefinition.primary.sentence }}</p>
        <p v-if="resolvedDefinition?.primary.translatedSentence" class="fr-paper-translation-box" data-i18n-ignore>{{ resolvedDefinition.primary.translatedSentence }}</p>
        <div class="fr-paper-sub-row">
          <span>{{ resolvedDefinition?.primary.confidence === 'explicit' ? t('paperIndex.meta.explicit') : t('paperIndex.meta.heuristic') }}</span>
          <span v-if="entity.occurrences.length > 0">· {{ t('paperIndex.meta.occurrences', {count: entity.occurrences.length}) }}</span>
        </div>
      </template>

      <template v-else>
        <p v-if="resolvedDefinition?.primary.expansion" class="fr-paper-expansion" data-i18n-ignore>{{ resolvedDefinition.primary.expansion }}</p>
        <p v-if="resolvedDefinition?.primary.sentence" class="fr-paper-definition-quote" data-i18n-ignore>{{ resolvedDefinition.primary.sentence }}</p>
        <p v-if="resolvedDefinition?.primary.translatedSentence" class="fr-paper-translation-box" data-i18n-ignore>{{ resolvedDefinition.primary.translatedSentence }}</p>
        <div v-if="entity.parts.length > 1" class="fr-paper-sub-row">
          <span>{{ t('paperIndex.section.subSymbols') }}</span>
          <span v-for="part in entity.parts" :key="part" class="fr-paper-chip" data-i18n-ignore>{{ part }}</span>
        </div>
        <div v-if="resolvedDefinition && resolvedDefinition.otherDefinitions.length > 0" class="fr-paper-sub-row">
          <span>{{ t('paperIndex.section.otherDefinitions') }}</span>
          <button
            v-for="(candidate, index) in resolvedDefinition.otherDefinitions.slice(0, 4)"
            :key="index"
            type="button"
            class="fr-paper-alt-def-btn"
            @click="emit('jump-anchor', candidate.anchor)"
          >
            {{ candidate.anchor.pageNumber ? t('paperIndex.meta.page', {page: candidate.anchor.pageNumber}) : `#${index + 1}` }}
          </button>
        </div>
        <div class="fr-paper-sub-row">
          <span>{{ resolvedDefinition?.primary.confidence === 'explicit' ? t('paperIndex.meta.explicit') : t('paperIndex.meta.heuristic') }}</span>
          <span v-if="entity.occurrences.length > 0">· {{ t('paperIndex.meta.occurrences', {count: entity.occurrences.length}) }}</span>
        </div>
      </template>
    </div>

    <footer class="fr-paper-popover-footer">
      <button
        v-if="sourceAnchor"
        type="button"
        class="fr-paper-action-btn is-primary"
        data-testid="paper-popover-jump"
        @click="emit('jump-anchor', sourceAnchor)"
      >
        {{ t('paperIndex.action.jumpSource') }}
      </button>
      <button
        v-if="entity.kind !== 'citation'"
        type="button"
        class="fr-paper-action-btn"
        data-testid="paper-popover-highlight"
        :aria-pressed="highlightActive"
        :disabled="!highlightSupported"
        :title="highlightSupported ? undefined : t('paperIndex.highlight.unsupported')"
        @click="emit('toggle-highlight', entity)"
      >
        <span>{{ highlightActive ? t('paperIndex.action.clearHighlight') : t('paperIndex.action.highlightAll') }}</span>
        <span v-if="highlightActive && highlightCount > 0" class="fr-paper-count-pill">({{ highlightCount }})</span>
      </button>
      <button
        type="button"
        class="fr-paper-action-btn"
        data-testid="paper-popover-copy"
        @click="handleCopy"
      >
        {{ copied ? t('paperIndex.action.copied') : t('paperIndex.action.copyCitation') }}
      </button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, ref, watch} from 'vue';
import {
  formatEntityCopyText,
  formatPaperSymbolDisplay,
  resolveNearestDefinition,
  type PaperAnchor,
  type PaperEntityEntry,
  type PaperReadingPosition,
} from '@/src/core/paper-index/public';
import {useUiI18n} from '@/src/ui/i18n';
import type {PopoverPositionResult} from './paperPopoverPosition';

const props = withDefaults(defineProps<{
  entity?: PaperEntityEntry;
  currentOrderKey?: number;
  position?: PopoverPositionResult;
  pinned?: boolean;
  highlightSupported?: boolean;
  highlightActive?: boolean;
  highlightCount?: number;
  returnTarget?: PaperReadingPosition;
}>(), {
  currentOrderKey: 0,
  pinned: false,
  highlightSupported: true,
  highlightActive: false,
  highlightCount: 0,
});

const emit = defineEmits<{
  close: [];
  'toggle-pin': [];
  'pointer-enter': [];
  'pointer-leave': [];
  'jump-anchor': [anchor: PaperAnchor];
  'toggle-highlight': [entity: PaperEntityEntry];
  copy: [text: string];
  'return-back': [];
  'dismiss-return': [];
}>();

const {t} = useUiI18n();
const cardEl = ref<HTMLElement>();
const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | undefined;

const resolvedDefinition = computed(() => {
  const entry = props.entity;
  if (!entry || entry.kind === 'citation') return undefined;
  return resolveNearestDefinition(entry.definitions, props.currentOrderKey);
});

const kindLabel = computed(() => {
  const kind = props.entity!.kind;
  if (kind === 'citation') return t('paperIndex.kind.citation');
  if (kind === 'acronym') return t('paperIndex.kind.acronym');
  return t('paperIndex.kind.symbol');
});

const entityLabel = computed(() => {
  const entry = props.entity!;
  if (entry.kind === 'citation') return entry.citeKey;
  if (entry.kind === 'acronym') return entry.acronym;
  return formatPaperSymbolDisplay(entry.displayText, entry.displayLatex);
});

const symbolLatexTitle = computed(() => {
  const entry = props.entity!;
  return entry.kind === 'symbol' ? entry.displayLatex : undefined;
});

const citationMeta = computed(() => {
  const entry = props.entity as Extract<PaperEntityEntry, {kind: 'citation'}>;
  return [entry.authors, entry.year].filter(Boolean).join(' · ');
});

const sourceAnchor = computed<PaperAnchor | undefined>(() => {
  const entry = props.entity!;
  if (entry.kind === 'citation') return entry.targetAnchor;
  return resolvedDefinition.value?.primary.anchor;
});

const sourcePageNumber = computed(() => sourceAnchor.value?.pageNumber);

function clearCopyFeedback(): void {
  clearTimeout(copyTimer);
  copyTimer = undefined;
  copied.value = false;
}

function handleCopy(): void {
  const entry = props.entity!;
  const text = formatEntityCopyText(entry, resolvedDefinition.value?.primary);
  emit('copy', text);
  copied.value = true;
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copied.value = false;
    copyTimer = undefined;
  }, 1600);
}

function focusCard(): void {
  cardEl.value?.focus();
}

watch(() => props.entity?.id, clearCopyFeedback);
onBeforeUnmount(clearCopyFeedback);
defineExpose({focusCard});
</script>

<style scoped src="./paper-entity-popover.css"></style>
