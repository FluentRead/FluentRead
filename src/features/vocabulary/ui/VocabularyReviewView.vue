<!--
 * @file src/features/vocabulary/ui/VocabularyReviewView.vue
 * 文件职责：承载学习中心收藏的主动回忆复习卡片流程，按需懒加载以减小默认列表首屏打包体积。
 * 主要内容：展示复习进度、挖空原句或词条提示、回忆草稿输入、答案核对、朗读与出处链接，以及「忘了 / 记得」间隔评分与完成总结界面，完全使用共享设计令牌并保证字号不小于 11px。
 * 模块边界：不直接读写 IndexedDB 或发起复习消息，复习队列状态、键盘监听与朗读控制均由父组件 VocabularyBook 统一协调。
 -->
<template>
  <section class="review-shell" aria-live="polite">
    <header class="review-header">
      <div>
        <span class="eyebrow">主动回忆</span>
        <strong>{{ position }} / {{ total }}</strong>
      </div>
      <button type="button" :disabled="actionBusy" @click="emit('exit')">
        {{ lc['saved.reviewExit'] }}
      </button>
    </header>

    <div v-if="current" class="review-card">
      <span class="status-pill" :class="`status-${current.status}`">
        {{ current.status === 'new' ? lc['saved.statusNew'] : statusLabel }}
      </span>

      <div v-if="!answerVisible" class="review-prompt">
        <p v-if="clozeContext" class="cloze-context" data-i18n-ignore>{{ clozeContext }}</p>
        <h3 v-else data-i18n-ignore>{{ current.term }}</h3>
        <small>{{ clozeContext ? '回忆空缺处的表达和含义' : '回忆它的含义，并想想可以怎样使用' }}</small>
      </div>

      <textarea
        v-if="!answerVisible"
        :value="recallDraft"
        class="recall-draft"
        rows="2"
        maxlength="400"
        aria-label="我的回忆"
        placeholder="试着写下答案或一个用法，再核对…"
        @input="emit('update:recallDraft', ($event.target as HTMLTextAreaElement).value)"
        @keydown.stop
      />
      <button
        v-if="!answerVisible"
        class="reveal-button"
        type="button"
        @click="emit('reveal')"
      >
        {{ lc['saved.reviewReveal'] }} <kbd>Space</kbd>
      </button>

      <div v-else class="review-answer">
        <div class="answer-heading">
          <h3 data-i18n-ignore>{{ current.term }}</h3>
          <IconActionButton
            class="vocabulary-speak"
            :icon="playing ? 'volume-mute' : 'volume'"
            :label="playing ? lc['saved.stopSpeak'] : lc['saved.speak']"
            :variant="playing ? 'active' : 'brand'"
            :pressed="playing"
            :loading="playing && speechPhase === 'requesting'"
            @click="emit('speak', current)"
          />
          <span v-if="current.phonetic" class="answer-phonetic">{{ current.phonetic }}</span>
        </div>

        <p v-if="recallDraft" class="recall-attempt">
          你的回忆：<span data-i18n-ignore>{{ recallDraft }}</span>
        </p>

        <span
          v-if="!displayTranslation || distinctTranslation"
          class="answer-reference-label"
        >
          收藏时的参考内容
        </span>
        <ReadingAnswer v-if="distinctTranslation" :text="displayTranslation" />
        <p v-else-if="!displayTranslation" class="answer-translation">
          尚未保存参考内容。可以先进入学习页理解这个表达，再回来复习。
        </p>

        <button type="button" class="study-entry-button" @click="emit('study', current)">
          <UiIcon name="sparkles" :size="14" />
          <span>{{ sentenceEntry ? lc['saved.studySentence'] : lc['saved.studyExpression'] }}</span>
        </button>

        <p v-if="latestContextText && latestContextText !== current.term" class="answer-context" data-i18n-ignore>
          {{ latestContextText }}
        </p>
        <VocabularySource :context="sourceContext" />

        <div class="review-actions">
          <button type="button" class="again" :disabled="actionBusy" @click="emit('rate', 'again')">
            <kbd>1</kbd>
            <strong>{{ lc['saved.reviewAgain'] }}</strong>
            <small>约 10 分钟后</small>
          </button>
          <button type="button" class="good" :disabled="actionBusy" @click="emit('rate', 'good')">
            <kbd>2</kbd>
            <strong>{{ lc['saved.reviewGood'] }}</strong>
            <small>{{ goodIntervalLabel }}</small>
          </button>
        </div>
      </div>
    </div>

    <div v-else class="review-complete">
      <span class="review-complete-icon" aria-hidden="true">
        <UiIcon name="check-circle" :size="28" />
      </span>
      <h3>本轮复习完成</h3>
      <p>复习 {{ stats.reviewed }} 个 · 记得 {{ stats.good }} 个 · 忘了 {{ stats.again }} 个</p>
      <button type="button" @click="emit('exit')">{{ lc['saved.studyBack'] }}</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {ReadingAnswer} from '@/src/features/reading-assistant/ui/answer/public';
import IconActionButton from '@/src/ui/components/IconActionButton.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter';
import {
    isVocabularySentence,
    type VocabularyContext,
    type VocabularyEntry,
    type VocabularyScheduledReviewRating,
} from '../learningModel';
import VocabularySource from './VocabularySource.vue';

const props = defineProps<{
    current: VocabularyEntry | null;
    position: number;
    total: number;
    answerVisible: boolean;
    recallDraft: string;
    stats: {reviewed: number; good: number; again: number};
    actionBusy: boolean;
    playing: boolean;
    speechPhase: 'idle' | 'requesting' | 'playing';
    displayTranslation: string;
    statusLabel: string;
    goodIntervalLabel: string;
    clozeContext: string;
    latestContextText: string;
    sourceContext: VocabularyContext | undefined;
}>();

const emit = defineEmits<{
    exit: [];
    reveal: [];
    rate: [rating: VocabularyScheduledReviewRating];
    'update:recallDraft': [value: string];
    speak: [entry: VocabularyEntry];
    study: [entry: VocabularyEntry];
}>();

const uiI18n = useUiI18n();
const lc = computed(() => getLearningCenterMessages(uiI18n.language?.value));
const sentenceEntry = computed(() => (props.current ? isVocabularySentence(props.current) : false));
const distinctTranslation = computed(() => (props.current
    ? hasDistinctTranslation(props.current.term, props.displayTranslation)
    : false));
</script>

<style scoped>
.review-shell {
  padding: 0;
  background: transparent;
}

.review-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.review-header > div {
  display: flex;
  align-items: baseline;
  gap: 9px;
}

.eyebrow {
  display: block;
  color: var(--brand-strong);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  letter-spacing: .08em;
}

.review-header strong {
  font-size: var(--fr-text-sm, 12px);
  color: var(--ink);
}

.review-header button {
  border: 0;
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
}

.review-header button:hover:not(:disabled) {
  color: var(--brand-strong);
}

.review-card {
  position: relative;
  display: grid;
  min-height: 340px;
  margin-top: 12px;
  padding: 24px;
  border: 1px solid var(--fr-color-brand-border, color-mix(in srgb, var(--brand) 30%, var(--line)));
  border-radius: var(--fr-radius-lg, 14px);
  background: var(--surface);
  place-items: center;
  align-content: center;
  text-align: center;
}

.status-pill {
  position: absolute;
  top: 16px;
  left: 16px;
  display: inline-flex;
  padding: 3px 9px;
  border-radius: var(--fr-radius-pill, 999px);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  color: var(--fr-neutral-badge-ink, var(--muted));
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
}

.review-prompt {
  min-width: 0;
  max-width: 620px;
}

.review-prompt h3 {
  margin: 0;
  overflow-wrap: anywhere;
  color: var(--ink);
  font-size: 30px;
  line-height: 1.3;
}

.review-prompt small {
  display: block;
  margin-top: 10px;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.cloze-context {
  margin: 22px 0 0;
  overflow-wrap: anywhere;
  color: var(--ink);
  font-family: Georgia, serif;
  font-size: 20px;
  line-height: 1.65;
}

.recall-draft {
  display: block;
  width: min(100%, 560px);
  box-sizing: border-box;
  padding: 11px 12px;
  margin: 16px 0 0;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  color: var(--ink);
  background: var(--surface-soft);
  font: inherit;
  font-size: var(--fr-text-base, 13px);
  resize: vertical;
}

.reveal-button {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  margin-top: 20px;
  padding: 0 18px;
  border: 0;
  border-radius: var(--fr-radius-md, 10px);
  color: var(--fr-on-brand);
  background: var(--fr-color-brand-action);
  cursor: pointer;
  font: inherit;
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
}

.reveal-button:hover:not(:disabled) {
  background: var(--fr-color-brand-action-hover);
}

.reveal-button kbd {
  padding: 2px 6px;
  border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
  border-radius: 5px;
  background: color-mix(in srgb, currentColor 14%, transparent);
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
}

.review-answer {
  width: min(100%, 620px);
  min-width: 0;
  margin-top: 18px;
}

.answer-heading {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 10px;
}

.answer-heading h3 {
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  color: var(--ink);
  font-size: 26px;
}

.answer-phonetic {
  color: var(--muted);
  font-family: Georgia, serif;
  font-size: var(--fr-text-md, 14px);
}

.recall-attempt {
  border-left: 2px solid var(--brand);
  padding-left: 12px;
  text-align: left;
  white-space: pre-wrap;
  font-size: var(--fr-text-base, 13px);
}

.answer-reference-label {
  display: block;
  margin-top: 10px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
}

.answer-translation {
  margin: 10px 0 0;
  overflow-wrap: anywhere;
  color: var(--brand-strong);
  font-size: 16px;
  font-weight: 600;
  white-space: pre-wrap;
}

.study-entry-button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  margin-top: 12px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  color: var(--brand-strong);
  background: var(--surface-soft);
  cursor: pointer;
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
}

.study-entry-button:hover {
  border-color: var(--brand);
  background: var(--brand-soft);
}

.answer-context {
  margin: 14px 0 0;
  padding: 10px 12px;
  overflow-wrap: anywhere;
  border-radius: var(--fr-radius-md, 10px);
  color: var(--muted);
  background: var(--surface-soft);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.6;
  text-align: left;
}

.review-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-top: 20px;
}

.review-actions button {
  display: grid;
  min-height: 58px;
  grid-template-columns: 28px 1fr;
  grid-template-rows: auto auto;
  align-items: center;
  column-gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface);
  color: var(--ink);
  text-align: left;
  cursor: pointer;
  font: inherit;
}

.review-actions kbd {
  grid-row: 1 / 3;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface-soft);
  color: var(--muted);
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
}

.review-actions strong {
  font-size: var(--fr-text-base, 13px);
}

.review-actions small {
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
}

.review-actions .again:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--fr-danger) 40%, var(--line));
  background: var(--fr-danger-soft);
}

.review-actions .good:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--fr-success) 40%, var(--line));
  background: var(--fr-success-soft);
}

.review-complete {
  display: grid;
  min-height: 300px;
  place-items: center;
  align-content: center;
  gap: 10px;
}

.review-complete-icon {
  display: inline-grid;
  width: 52px;
  height: 52px;
  place-items: center;
  border-radius: 50%;
  color: var(--fr-success);
  background: var(--fr-success-soft);
}

.review-complete h3,
.review-complete p {
  margin: 0;
}

.review-complete p {
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.review-complete button {
  min-height: 36px;
  margin-top: 8px;
  padding: 0 16px;
  border: 0;
  border-radius: var(--fr-radius-md, 10px);
  color: var(--fr-on-brand);
  background: var(--fr-color-brand-action);
  cursor: pointer;
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
}

.review-complete button:hover:not(:disabled) {
  background: var(--fr-color-brand-action-hover);
}

.review-shell button:focus-visible,
.review-shell textarea:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

.review-shell button:disabled {
  cursor: not-allowed;
  opacity: .55;
}

@media (max-width: 560px) {
  .review-card {
    padding: 18px 14px;
  }

  .review-actions {
    grid-template-columns: 1fr;
  }
}
</style>
