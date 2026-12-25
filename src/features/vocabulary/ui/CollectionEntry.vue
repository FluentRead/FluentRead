<!--
 * @file src/features/vocabulary/ui/CollectionEntry.vue
 * 文件职责：以高信噪比紧凑卡片展示单条收藏的原文、译文、状态色标、来源域名与行内图标操作栏。
 * 主要内容：消费预计算的视图模型字段，行首集中朗读、复制、掌握切换、进入学习页与更多菜单图标按钮；更多菜单与收藏出处详情采用按需挂载和按需计算，避免首屏渲染阶段为全部卡片构造表达匹配索引或隐藏 DOM 树。
 * 模块边界：不访问存储、不发起朗读或模型请求，所有数据与朗读动作交由父级 VocabularyBook 协调；解释编辑复用 SavedExplanation。
 -->
<template>
  <article ref="root" class="word-row" :class="{'sentence-entry': sentence}">
    <header class="entry-heading">
      <div class="entry-title-group">
        <h3>
          <button
            type="button"
            class="entry-open"
            :title="sentence ? t('learning.collection.listenLearn') : t('learning.collection.learnUsage')"
            @click="emit('study')"
            data-i18n-ignore
          >
            {{ entry.term }}
          </button>
        </h3>
        <span v-if="entry.phonetic && !sentence" class="entry-phonetic" data-i18n-ignore>
          {{ entry.phonetic }}
        </span>
      </div>

      <div class="entry-actions">
        <IconActionButton
          class="entry-icon"
          :class="{playing}"
          :icon="playing ? 'volume-mute' : 'volume'"
          :label="playing ? lc['saved.stopSpeak'] : lc['saved.speak']"
          :variant="playing ? 'active' : 'subtle'"
          :pressed="playing"
          :loading="playing && speechPhase === 'requesting'"
          size="sm"
          @click="emit('speak')"
        />
        <span v-if="playing" class="entry-speech-status" role="status">
          {{ speechPhase === 'requesting' ? t('learning.collection.speechRequesting') : t('learning.collection.speechPlaying') }}
        </span>

        <IconActionButton
          icon="copy"
          :label="visibleTranslation ? lc['common.copyBilingual'] : lc['common.copyTerm']"
          size="sm"
          @click="emit('copy', visibleTranslation)"
        />

        <IconActionButton
          :icon="entry.status === 'mastered' ? 'rotate-ccw' : 'check-circle'"
          :label="entry.status === 'mastered' ? lc['saved.relearn'] : lc['saved.markMastered']"
          :variant="entry.status === 'mastered' ? 'active' : 'subtle'"
          :disabled="busy"
          size="sm"
          @click="emit('mastery')"
        />

        <IconActionButton
          class="entry-study"
          icon="sparkles"
          :label="sentence ? lc['saved.studySentence'] : lc['saved.studyExpression']"
          variant="brand"
          size="sm"
          @click="emit('study')"
        />

        <details
          ref="menu"
          class="entry-more"
          name="fluentread-collection-popover"
          @toggle="onMenuToggle"
          @keydown.esc.stop.prevent="closeMenu"
        >
          <summary
            :aria-label="lc['common.moreActions']"
            :title="lc['common.moreActions']"
            @click.prevent="toggleMenu"
          >
            <UiIcon name="more-horizontal" :size="15" />
          </summary>
          <div v-if="menuOpen" class="entry-menu">
            <button v-if="visibleTranslation" type="button" @click="closeMenu(); emit('copy', false)">
              <UiIcon name="copy" :size="14" />
              <span>{{ lc['common.copyTerm'] }}</span>
            </button>
            <button type="button" @click="editNote">
              <UiIcon name="pen" :size="14" />
              <span>{{ entry.note ? lc['saved.editNote'] : lc['saved.addNote'] }}</span>
            </button>
            <details ref="infoDetails" class="entry-info" @toggle="onInfoToggle">
              <summary @click.prevent="toggleInfo">
                <UiIcon name="info" :size="14" />
                <span>{{ lc['saved.viewSource'] }}</span>
              </summary>
              <div v-if="infoOpen" class="entry-info-body">
                <p>
                  {{ status }} · {{ review }}<br />
                  {{ entry.encounterCount }} 次收藏记录
                  <span v-if="entry.partOfSpeech"> · {{ entry.partOfSpeech }}</span>
                  <span v-if="entry.phonetic"> · {{ entry.phonetic }}</span>
                </p>
                <p v-if="lazyStudyContext?.text" data-i18n-ignore>{{ lazyStudyContext.text }}</p>
                <VocabularySource :context="lazySourceContext" />
              </div>
            </details>
            <button type="button" class="danger" :disabled="busy" @click="actRemove">
              <UiIcon name="trash" :size="14" />
              <span>{{ lc['common.delete'] }}</span>
            </button>
          </div>
        </details>
      </div>
    </header>

    <p v-if="visibleTranslation" class="entry-translation" data-i18n-ignore>
      {{ displayPreview }}
    </p>

    <p v-if="entry.note && !editing" class="entry-note" data-i18n-ignore>
      {{ entry.note }}
    </p>
    <SavedExplanation v-if="editing" :entry="entry" initial-editing @updated="updated" @cancel="editing = false" />

    <footer class="entry-meta">
      <span class="entry-kind">
        <UiIcon :name="sentence ? 'bookmark' : 'book'" :size="11" />
        <span>{{ sentence ? lc['saved.kindSentence'] : lc['saved.kindWord'] }}</span>
      </span>
      <span class="status-badge" :class="`is-${resolvedStatusTone}`">{{ status }}</span>
      <span v-if="entry.status !== 'mastered' && review" class="entry-due">{{ review }}</span>
      <span v-if="resolvedSourceHost" class="entry-source-chip" :title="resolvedSourceTitle">
        <UiIcon name="globe" :size="11" />
        <span data-i18n-ignore>{{ resolvedSourceHost }}</span>
      </span>
    </footer>
  </article>
</template>

<script setup lang="ts">
import {computed, nextTick, ref} from 'vue';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter';
import IconActionButton from '@/src/ui/components/IconActionButton.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {
    isVocabularySentence,
    vocabularyReferencePreview,
    vocabularyStudyContext,
    type VocabularyEntry,
} from '../learningModel';
import type {VocabularyStatusTone} from '../model/vocabularyViewModel';
import {vocabularySourceContext} from '../source';
import SavedExplanation from './SavedExplanation.vue';
import VocabularySource from './VocabularySource.vue';

const props = withDefaults(defineProps<{
    entry: VocabularyEntry;
    translation: string;
    playing: boolean;
    speechPhase: 'idle' | 'requesting' | 'playing';
    busy: boolean;
    status: string;
    review: string;
    isSentence?: boolean;
    preview?: string;
    statusTone?: VocabularyStatusTone;
    sourceHost?: string;
}>(), {
    isSentence: undefined,
});

const emit = defineEmits<{
    study: [];
    speak: [];
    copy: [bilingual: boolean];
    mastery: [];
    remove: [];
    updated: [entry: VocabularyEntry];
}>();

const uiI18n = useUiI18n();
const {t} = uiI18n;
const lc = computed(() => getLearningCenterMessages(uiI18n.language?.value));

const sentence = computed(() => props.isSentence ?? isVocabularySentence(props.entry));
const visibleTranslation = computed(() => hasDistinctTranslation(props.entry.term, props.translation));
const displayPreview = computed(() => {
    if (props.preview !== undefined) return props.preview;
    return sentence.value ? props.translation : vocabularyReferencePreview(props.translation);
});
const resolvedStatusTone = computed<VocabularyStatusTone>(() => {
    if (props.statusTone) return props.statusTone;
    if (props.entry.status === 'mastered') return 'mastered';
    if (props.entry.status === 'new') return 'new';
    return 'learning';
});
const resolvedSourceHost = computed(() => props.sourceHost ?? '');
const resolvedSourceTitle = computed(() => {
    const latest = props.entry.contexts[props.entry.contexts.length - 1];
    return latest?.pageTitle || latest?.sourceUrl || resolvedSourceHost.value;
});

const root = ref<HTMLElement>();
const menu = ref<HTMLDetailsElement>();
const infoDetails = ref<HTMLDetailsElement>();
const menuOpen = ref(false);
const infoOpen = ref(false);
const editing = ref(false);

// 仅在用户主动展开“收藏信息与出处”时才构造表达索引与来源对象，列表首屏零额外正则计算。
const lazyStudyContext = computed(() => (infoOpen.value ? vocabularyStudyContext(props.entry) : undefined));
const lazySourceContext = computed(() => (infoOpen.value ? vocabularySourceContext(props.entry) : undefined));

function toggleMenu(): void {
    const next = !menuOpen.value;
    menuOpen.value = next;
    if (!next) infoOpen.value = false;
    if (menu.value) menu.value.open = next;
}

function onMenuToggle(): void {
    const isOpen = Boolean(menu.value?.open);
    menuOpen.value = isOpen;
    if (!isOpen) infoOpen.value = false;
}

function toggleInfo(): void {
    const next = !infoOpen.value;
    infoOpen.value = next;
    if (infoDetails.value) infoDetails.value.open = next;
}

function onInfoToggle(): void {
    infoOpen.value = Boolean(infoDetails.value?.open);
}

function closeMenu(): void {
    menuOpen.value = false;
    infoOpen.value = false;
    if (menu.value) {
        menu.value.open = false;
        menu.value.querySelector<HTMLElement>('summary')?.focus();
    }
}

function actRemove(): void {
    closeMenu();
    emit('remove');
}

async function editNote(): Promise<void> {
    closeMenu();
    editing.value = true;
    await nextTick();
    root.value?.querySelector('textarea')?.focus();
}

function updated(entry: VocabularyEntry): void {
    editing.value = false;
    emit('updated', entry);
}
</script>

<style scoped>
.word-row {
  min-width: 0;
  padding: 13px 16px;
  border-bottom: 1px solid var(--fr-border-subtle, var(--line));
  transition: background-color 120ms ease;
}

.word-row:last-of-type {
  border-bottom: 0;
}

.word-row:hover {
  background: color-mix(in srgb, var(--surface-soft) 55%, transparent);
}

.entry-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.entry-title-group {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  flex: 1;
  min-width: 0;
  gap: 6px 8px;
}

.entry-heading h3 {
  min-width: 0;
  margin: 0;
  font-size: 16px;
  line-height: 1.45;
  font-weight: 600;
}

.sentence-entry .entry-heading h3 {
  font-size: 14px;
  font-weight: 600;
}

.entry-open {
  display: inline;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--ink);
  font: inherit;
  text-align: left;
  overflow-wrap: anywhere;
  cursor: pointer;
}

.entry-open:hover {
  color: var(--brand-strong);
}

.entry-phonetic {
  color: var(--muted);
  font-family: Georgia, serif;
  font-size: var(--fr-text-sm, 12px);
}

.entry-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 2px;
}

.entry-speech-status {
  margin-inline: 2px 4px;
  color: var(--brand-strong);
  font-size: var(--fr-text-xs, 11px);
  white-space: nowrap;
}

.entry-translation {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  margin: 4px 0 0;
  font-size: var(--fr-text-base, 13px);
  line-height: 1.55;
  color: var(--ink);
  overflow-wrap: anywhere;
}

.entry-note {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  margin: 5px 0 0;
  padding-left: 8px;
  border-left: 2px solid var(--fr-border-subtle, var(--line));
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
  color: var(--muted);
  overflow-wrap: anywhere;
}

.entry-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  margin-top: 8px;
  font-size: var(--fr-text-xs, 11px);
  color: var(--muted);
}

.entry-kind,
.status-badge,
.entry-source-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: var(--fr-radius-pill, 999px);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.6;
}

.entry-kind {
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
}

.status-badge {
  font-weight: 500;
}

.status-badge.is-new {
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
}

.status-badge.is-learning {
  background: var(--fr-info-soft);
  color: var(--fr-info);
}

.status-badge.is-due {
  background: var(--brand-soft);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
}

.status-badge.is-mastered {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.entry-due {
  color: var(--muted);
}

.entry-source-chip {
  max-width: 220px;
  background: transparent;
  padding-inline: 2px;
  color: var(--muted);
}

.entry-source-chip > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.entry-more {
  position: relative;
}

.word-row .entry-heading .entry-actions .entry-more > summary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: 28px;
  height: 28px;
  min-height: 28px;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  list-style: none;
}

.entry-more > summary::-webkit-details-marker {
  display: none;
}

.word-row .entry-heading .entry-actions .entry-more > summary::after,
.word-row .entry-heading .entry-actions .entry-more .entry-info > summary::after {
  display: none;
  content: none;
}

.entry-more > summary:hover,
.entry-more[open] > summary {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
}

.entry-menu {
  position: absolute;
  z-index: 12;
  top: calc(100% + 5px);
  right: 0;
  display: grid;
  gap: 2px;
  width: 214px;
  max-width: calc(100vw - 48px);
  padding: 5px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-surface-elevated, var(--surface));
  box-shadow: var(--fr-shadow-md, 0 10px 28px rgba(15, 23, 42, 0.14));
}

.entry-menu > button,
.word-row .entry-heading .entry-actions .entry-more .entry-info > summary {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 32px;
  padding: 6px 9px;
  margin: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  text-align: left;
  cursor: pointer;
  list-style: none;
  box-sizing: border-box;
}

.entry-menu > button:hover:not(:disabled),
.entry-info > summary:hover {
  background: var(--surface-soft);
}

.entry-menu .danger {
  margin-top: 3px;
  border-top: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: 0 0 6px 6px;
  color: var(--fr-danger);
}

.entry-menu .danger:hover:not(:disabled) {
  background: var(--fr-danger-soft);
}

.entry-info-body {
  padding: 4px 9px 8px;
}

.entry-info-body p,
.entry-info-body a {
  display: block;
  margin: 0 0 6px;
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.55;
  color: var(--muted);
  overflow-wrap: anywhere;
}

.entry-info-body p {
  max-height: 140px;
  overflow: auto;
  white-space: pre-wrap;
}

.entry-info-body a {
  color: var(--brand-strong);
}

button:focus-visible,
summary:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

@media (max-width: 560px) {
  .word-row {
    padding: 12px;
  }

  .entry-heading {
    gap: 8px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .word-row { transition: none; }
}
</style>
