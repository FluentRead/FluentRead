<!--
 * @file src/features/vocabulary/ui/MaterialReferenceCard.vue
 * 文件职责：在材料详情面板中按语义视觉层次渲染单条关联学习内容，区分收藏原文、阅读问答、全局学习笔记与材料自有笔记。
 * 主要内容：根据引用类型应用不同徽章图标、柔色底板与左侧色条；阅读问答轮次默认折叠仅展示问题预览，展开后复用 ReadingAnswer 渲染回答；原记录缺失或过期时以柔和信息图标和提示文案替代冗长警告句；材料笔记提供悬停/聚焦图标按钮触发编辑与删除。
 * 模块边界：专注单条材料引用展示与局部动作上报，不发起后台批量查询或直接持久化笔记；所有解析数据与写操作均由父工作区统一协调。
 -->
<template>
  <article class="fr-material-reference" :class="`is-${reference.kind}`">
    <header class="fr-material-ref-head">
      <span class="fr-material-ref-badge" :class="`is-${reference.kind}`">
        <UiIcon :name="kindIcon" :size="12" />
        <span>{{ kindLabel }}</span>
      </span>
      <component
        :is="tooltipComponent"
        v-if="resolved?.missing"
        :content="missingTip"
        :persistent="false"
        :show-after="250"
        placement="top"
        :teleported="teleported"
      >
        <span
          ref="missingBadge"
          class="fr-material-ref-missing"
          tabindex="0"
          role="note"
          :aria-label="missingTip"
          :title="useFloatingTooltip ? undefined : missingTip"
        >
          <UiIcon name="info" :size="13" />
        </span>
      </component>
      <div v-if="reference.kind === 'note'" class="fr-material-ref-actions">
        <IconActionButton
          v-if="!archived"
          icon="pen"
          size="sm"
          :icon-size="13"
          :label="editLabel"
          :disabled="busy"
          @click="emit('editNote', reference)"
        />
        <IconActionButton
          icon="trash"
          size="sm"
          :icon-size="13"
          variant="danger"
          :label="deleteLabel"
          :disabled="busy"
          @click="emit('removeNote', reference)"
        />
      </div>
    </header>

    <template v-if="resolved?.entry">
      <h3 class="fr-material-ref-term" data-i18n-ignore>{{ resolved.entry.term }}</h3>
      <p v-if="entryTranslation" class="fr-material-translation" data-i18n-ignore>{{ entryTranslation }}</p>
      <p v-if="resolved.entry.note" class="fr-material-entry-note" data-i18n-ignore>{{ resolved.entry.note }}</p>
    </template>

    <template v-else-if="resolved?.session">
      <blockquote class="fr-material-session-quote" data-i18n-ignore>{{ resolved.session.text }}</blockquote>
      <div v-if="resolved.session.turns.length" class="fr-material-turns">
        <details v-for="turn in resolved.session.turns" :key="turn.id" class="fr-material-turn">
          <summary class="fr-material-turn-summary">
            <span class="fr-material-turn-q" :data-i18n-ignore="turn.question ? '' : undefined">
              {{ turn.question || fallbackQuestionLabel }}
            </span>
          </summary>
          <div class="fr-material-turn-body">
            <ReadingAnswer v-if="turn.answer" :text="turn.answer" />
            <p v-else class="fr-material-turn-empty">{{ emptyAnswerLabel }}</p>
          </div>
        </details>
      </div>
    </template>

    <template v-else>
      <p v-if="reference.excerpt" class="fr-material-excerpt" data-i18n-ignore>{{ reference.excerpt }}</p>
      <p v-if="reference.note" class="fr-material-note" data-i18n-ignore>{{ reference.note }}</p>
      <p v-if="resolved?.memory" class="fr-material-note" data-i18n-ignore>{{ resolved.memory }}</p>
    </template>
  </article>
</template>

<script setup lang="ts">
import {computed, onMounted, ref, type FunctionalComponent} from 'vue';
import {ElTooltip} from 'element-plus';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import IconActionButton from '@/src/ui/components/IconActionButton.vue';
import {ReadingAnswer} from '@/src/features/reading-assistant/ui/answer/public';
import type {HarnessSession} from '@/src/services/harness/sessionTypes';
import type {VocabularyEntry} from '../learningModel';
import type {MaterialReference} from '../materialProtocol';

export interface MaterialResolvedReference {
  entry?: VocabularyEntry;
  session?: HarnessSession;
  memory?: string;
  missing?: boolean;
}

const PassThrough: FunctionalComponent = (_props, {slots}) => slots.default?.();

const props = withDefaults(defineProps<{
  reference: MaterialReference;
  resolved?: MaterialResolvedReference;
  archived?: boolean;
  busy?: boolean;
  kindLabel: string;
  missingTip: string;
  editLabel: string;
  deleteLabel: string;
  fallbackQuestionLabel?: string;
  emptyAnswerLabel?: string;
}>(), {
  archived: false,
  busy: false,
  fallbackQuestionLabel: '阅读讲解',
  emptyAnswerLabel: '这次问答没有保存回答。',
});

const emit = defineEmits<{
  editNote: [reference: MaterialReference];
  removeNote: [reference: MaterialReference];
}>();

const useFloatingTooltip = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';
const tooltipComponent = useFloatingTooltip ? ElTooltip : PassThrough;
const missingBadge = ref<HTMLElement | null>(null);
const teleported = ref(false);

onMounted(() => {
  const root = missingBadge.value?.getRootNode() as {host?: unknown} | undefined;
  teleported.value = useFloatingTooltip && !root?.host;
});

const kindIcon = computed(() => {
  if (props.reference.kind === 'vocabulary') return 'bookmark';
  if (props.reference.kind === 'session') return 'sparkles';
  if (props.reference.kind === 'memory') return 'layers';
  return 'pen';
});

const entryTranslation = computed(() => {
  const entry = props.resolved?.entry;
  if (!entry) return '';
  return Object.values(entry.translations)[0]?.text || '';
});
</script>

<style scoped>
.fr-material-reference {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-inline-start: 3px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface);
  overflow-wrap: anywhere;
}

.fr-material-reference.is-vocabulary {
  border-inline-start-color: var(--brand);
}

.fr-material-reference.is-session {
  border-inline-start-color: var(--fr-info);
}

.fr-material-reference.is-memory {
  border-inline-start-color: var(--fr-success);
}

.fr-material-reference.is-note {
  border-inline-start-color: var(--fr-color-line-strong, var(--line));
  background: var(--surface-soft);
}

.fr-material-ref-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.fr-material-ref-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  line-height: 1.4;
}

.fr-material-ref-badge.is-vocabulary {
  background: var(--brand-soft);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
}

.fr-material-ref-badge.is-session {
  background: var(--fr-info-soft);
  color: var(--fr-info);
}

.fr-material-ref-badge.is-memory {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.fr-material-ref-badge.is-note {
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
}

.fr-material-ref-missing {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: var(--fr-radius-full, 9999px);
  color: var(--muted);
  cursor: help;
}

.fr-material-ref-missing:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.fr-material-ref-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-inline-start: auto;
}

.fr-material-ref-term {
  margin: 0;
  color: var(--ink);
  font-size: var(--fr-text-lg, 15px);
  font-weight: 600;
  line-height: 1.45;
}

.fr-material-translation {
  margin: 0;
  color: var(--muted);
  font-size: var(--fr-text-base, 13px);
  line-height: 1.6;
  white-space: pre-wrap;
}

.fr-material-entry-note,
.fr-material-excerpt,
.fr-material-note {
  margin: 0;
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  line-height: 1.65;
  white-space: pre-wrap;
}

.fr-material-excerpt {
  color: var(--muted);
  font-style: italic;
}

.fr-material-session-quote {
  margin: 0;
  padding: 6px 10px;
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--surface-soft);
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  line-height: 1.6;
}

.fr-material-turns {
  display: grid;
  gap: 6px;
}

.fr-material-turn {
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
}

.fr-material-turn-summary {
  padding: 7px 10px;
  cursor: pointer;
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  line-height: 1.5;
  list-style-position: inside;
}

.fr-material-turn-summary:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
  border-radius: var(--fr-radius-sm, 8px);
}

.fr-material-turn-body {
  padding: 2px 10px 10px;
  border-top: 1px solid var(--fr-border-subtle, var(--line));
}

.fr-material-turn-empty {
  margin: 8px 0 0;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}
</style>
