<!--
 * @file src/features/vocabulary/ui/VocabularyStudy.vue
 * 文件职责：围绕单条收藏的句子或表达提供听读、独立解释保存、按需 AI 讲解与造句反馈。
 * 主要内容：使用纯结构比较函数监听词条内容变更以替代 JSON.stringify 开销；采用统一设计令牌与单行底部状态提示栏收纳模型与原文范围说明；保持解释编辑和无关配置通知不打断当前阅读，相关设置变动与卸载立即取消旧请求。
 * 模块边界：不挑选随机词、不自动请求模型或改变掌握度；不访问数据库和服务密钥，问答沿用后台会话保存与模型配置。
 -->
<template>
  <section class="word-study" aria-label="表达学习">
    <header class="study-header">
      <button type="button" class="study-back" @click="emit('close')">
        <UiIcon name="arrow-left" :size="15" />
        <span>{{ lc['saved.studyBack'] }}</span>
      </button>
      <span class="study-flow-hint">
        {{ sentenceEntry ? '听原句 · 看译文 · 留下解释' : '理解原句 → 学会用法 → 自己表达' }}
      </span>
    </header>

    <div class="study-source">
      <div class="study-title">
        <h3 data-i18n-ignore>{{ entry.term }}</h3>
        <IconActionButton
          :icon="isSpeechActive ? 'volume-mute' : 'volume'"
          :label="speakButtonLabel"
          :variant="isSpeechActive ? 'active' : 'brand'"
          :pressed="isSpeechActive"
          :loading="isSpeechRequesting"
          @click="emit('speak')"
        />
      </div>
      <p v-if="sentenceEntry && reference" class="sentence-translation" data-i18n-ignore>{{ reference }}</p>
      <SavedExplanation :entry="entry" @updated="emit('updated', $event)" />
      <template v-if="context">
        <h4>你收藏时的原句</h4>
        <blockquote data-i18n-ignore>{{ context.text }}</blockquote>
      </template>
      <p v-else-if="!sentenceEntry" class="study-hint">
        这条收藏没有可用的原句。可以先了解常见用法；下次连同原句收藏，更容易判断具体含义。
      </p>
      <VocabularySource :context="sourceContext" />
      <details v-if="reference && !sentenceEntry" class="study-reference">
        <summary>收藏时的参考内容</summary>
        <ReadingAnswer :text="reference" />
      </details>
    </div>

    <div class="study-workspace">
      <section class="study-step">
        <h4>{{ sentenceEntry ? '理解这个句子' : '1 · 读懂与会用' }}</h4>
        <p class="study-hint">
          {{ sentenceEntry ? '用几句话解释句意，以及一个值得留意的表达或句式' : '围绕这个表达，理解含义、常用搭配和一个可迁移的例句。' }}
        </p>
        <button type="button" class="study-primary" :disabled="busy" @click="run('understand')">
          {{ explanation ? '重新讲解' : sentenceEntry ? '生成简短解释' : '理解这个表达' }}
        </button>
        <ReadingAnswer v-if="explanation" :text="explanation" />
        <button
          v-if="completedExplanation"
          type="button"
          class="study-save-note"
          :disabled="savingExplanation || busy"
          @click="saveExplanation"
        >
          {{ savingExplanation ? lc['common.saving'] : '保存这段解释' }}
        </button>
      </section>

      <section v-if="!sentenceEntry" class="study-step">
        <h4>2 · 用自己的话说一句</h4>
        <p class="study-hint">
          <span data-i18n-ignore>{{ t('learning.writeSentenceHint', {term: entry.term}) }}</span>
        </p>
        <form @submit.prevent="run('use')">
          <textarea
            v-model="draft"
            maxlength="300"
            rows="3"
            aria-label="我的造句"
            placeholder="写下你自己的句子…"
            :disabled="busy"
            @keydown.stop
          />
          <button type="submit" class="study-primary" :disabled="busy || !draft.trim()">
            看看用得是否自然
          </button>
        </form>
        <div v-if="feedback" class="study-feedback">
          <p class="submitted-sentence">你的句子：<span data-i18n-ignore>{{ submittedDraft }}</span></p>
          <ReadingAnswer :text="feedback" />
        </div>
      </section>
    </div>

    <p v-if="busy" class="study-status" role="status">
      {{ mode === 'use' ? '正在检查你的表达…' : '正在结合语境讲解…' }}
      <button type="button" @click="stop">停止</button>
    </p>
    <p v-if="error" class="study-error" role="alert">
      {{ error }}
      <button type="button" @click="run(mode)">{{ lc['common.retry'] }}</button>
    </p>
    <p v-if="notice" class="study-notice" role="status">{{ notice }}</p>

    <footer class="study-footer-bar">
      <div class="study-footer-meta">
        <span v-if="model" class="study-model-chip">{{ model }}</span>
        <span class="study-scope-summary">{{ footerScopeSummary }}</span>
        <IconActionButton
          icon="info"
          size="sm"
          :icon-size="14"
          :label="lc['saved.studyScopeTip']"
          :tooltip="footerScopeTooltip"
        />
      </div>
      <button type="button" class="study-settings-link" @click="emit('navigate', 'settings-selection')">
        {{ enabled ? '服务与原文范围' : '启用 AI 讲解' }}
      </button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, ref, watch} from 'vue';
import browser from 'webextension-polyfill';
import {getHarnessRequestConfigKey} from '@/src/core/config/harness';
import {getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter';
import {streamReading} from '@/src/features/reading-assistant/public';
import {ReadingAnswer} from '@/src/features/reading-assistant/ui/answer/public';
import {config, subscribeConfig} from '@/src/services/config/store';
import IconActionButton from '@/src/ui/components/IconActionButton.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {
    isVocabularySentence,
    VOCABULARY_BOOK_MESSAGE,
    vocabularyStudyContext,
    type VocabularyBookResponse,
    type VocabularyEntry,
} from '../learningModel';
import {hasVocabularyEntryContentChanged} from '../model/vocabularyViewModel';
import {vocabularySourceContext} from '../source';
import SavedExplanation from './SavedExplanation.vue';
import VocabularySource from './VocabularySource.vue';

const props = withDefaults(
    defineProps<{entry: VocabularyEntry; reference: string; playing?: boolean; speechPhase?: 'idle' | 'requesting' | 'playing'}>(),
    {playing: false, speechPhase: 'idle'},
);
const emit = defineEmits<{close: []; speak: []; navigate: [section: string]; updated: [entry: VocabularyEntry]}>();

const uiI18n = useUiI18n();
const {t} = uiI18n;
const lc = computed(() => getLearningCenterMessages(uiI18n.language?.value));

const isSpeechRequesting = computed(() => props.speechPhase === 'requesting');
const isSpeechActive = computed(() => props.playing || props.speechPhase !== 'idle');
const speakButtonLabel = computed(() => (isSpeechRequesting.value
    ? '正在合成…'
    : isSpeechActive.value
        ? lc.value['saved.stopSpeak']
        : lc.value['saved.speak']));
const sentenceEntry = computed(() => isVocabularySentence(props.entry));
const context = computed(() => vocabularyStudyContext(props.entry));
const sourceContext = computed(() => vocabularySourceContext(props.entry));

const enabled = ref(config.on && config.harness.enabled);
const contextAllowed = ref(config.harness.contextMode === 'paragraph');
const explanation = ref('');
const completedExplanation = ref(false);
const savingExplanation = ref(false);
const feedback = ref('');
const draft = ref('');
const submittedDraft = ref('');
const busy = ref(false);
const error = ref('');
const notice = ref('');
const model = ref('');
const mode = ref<'understand' | 'use'>('understand');

const footerScopeSummary = computed(() => {
    if (!enabled.value) return lc.value['saved.studyFooterDisabled'];
    return contextAllowed.value ? lc.value['saved.studyFooterWithContext'] : lc.value['saved.studyFooterTermOnly'];
});
const footerScopeTooltip = computed(() => {
    if (!enabled.value) return lc.value['saved.studyTooltipDisabled'];
    return contextAllowed.value
        ? lc.value['saved.studyTooltipWithContext']
        : lc.value['saved.studyTooltipTermOnly'];
});

let generation = 0;
let pending: {cancel: () => void} | undefined;
let active = true;

function stop(): void {
    generation += 1;
    pending?.cancel();
    pending = undefined;
    if (busy.value) notice.value = '已停止，当前内容尚未完成。';
    busy.value = false;
}

function reset(): void {
    stop();
    explanation.value = '';
    completedExplanation.value = false;
    feedback.value = '';
    draft.value = '';
    submittedDraft.value = '';
    error.value = '';
    notice.value = '';
    model.value = '';
}

async function saveExplanation(): Promise<void> {
    if (!completedExplanation.value || busy.value || savingExplanation.value) return;
    const owner = generation;
    savingExplanation.value = true;
    try {
        const response = await browser.runtime.sendMessage({
            type: VOCABULARY_BOOK_MESSAGE,
            action: 'updateNote',
            entryId: props.entry.id,
            note: explanation.value,
        }) as VocabularyBookResponse<VocabularyEntry>;
        if (!response.success) throw new Error(response.error.message);
        if (active && generation === owner) {
            emit('updated', response.data);
            notice.value = '解释已保存，下次打开仍可查看';
            completedExplanation.value = false;
        }
    } catch (cause) {
        if (active && generation === owner) notice.value = cause instanceof Error ? cause.message : '解释保存失败，请重试';
    } finally {
        if (active) savingExplanation.value = false;
    }
}

function run(nextMode: 'understand' | 'use'): void {
    if (busy.value || (nextMode === 'use' && !draft.value.trim())) return;
    if (!enabled.value) {
        emit('navigate', 'settings-selection');
        return;
    }
    stop();
    mode.value = nextMode;
    const owner = generation;
    const owns = () => active && owner === generation;
    error.value = '';
    notice.value = '';
    busy.value = true;
    completedExplanation.value = false;
    if (nextMode === 'understand') explanation.value = '';
    else {
        feedback.value = '';
        submittedDraft.value = draft.value.trim();
    }
    const setAnswer = (text: string) => {
        if (nextMode === 'understand') explanation.value = text;
        else feedback.value = text;
    };
    try {
        pending = streamReading({
            type: 'fluentReadHarness',
            action: 'run',
            requestId: crypto.randomUUID(),
            intent: nextMode === 'use' ? 'practice' : 'usage',
            selection: {text: props.entry.term, context: contextAllowed.value ? context.value?.text || '' : '', sentence: ''},
            studyMode: nextMode === 'understand' && sentenceEntry.value ? 'sentence' : nextMode,
            question: nextMode === 'understand'
                ? (sentenceEntry.value ? '简短解释这个句子的含义与一个关键表达' : '理解这个表达的含义与用法')
                : submittedDraft.value,
        }, {
            progress(progress) {
                if (!owns()) return;
                if (progress.kind === 'text') setAnswer(progress.text);
                if (progress.kind === 'model') model.value = progress.model;
                if (progress.kind === 'session' && progress.warning) notice.value = progress.warning;
            },
            result(response) {
                if (!owns()) return;
                busy.value = false;
                pending = undefined;
                if (response.success) {
                    setAnswer(response.text);
                    completedExplanation.value = nextMode === 'understand' && Boolean(response.text.trim());
                    model.value = response.model;
                    notice.value = response.persistenceWarning || '';
                } else {
                    error.value = response.error;
                }
            },
            error(failure) {
                if (owns()) {
                    busy.value = false;
                    pending = undefined;
                    error.value = failure.message;
                }
            },
        });
    } catch (failure) {
        if (owns()) {
            busy.value = false;
            error.value = failure instanceof Error ? failure.message : '讲解暂时不可用，请重试。';
        }
    }
}

watch(() => props.entry, (next, previous) => {
    if (previous && hasVocabularyEntryContentChanged(previous, next)) reset();
});

// 只比较讲解输入；计数和界面更新不打断当前回答，相关设置变化后仍等待下一次明确操作。
let revision = getHarnessRequestConfigKey(config);
const unsubscribe = subscribeConfig((next) => {
    enabled.value = next.on && next.harness.enabled;
    contextAllowed.value = next.harness.contextMode === 'paragraph';
    const nextRevision = getHarnessRequestConfigKey(next);
    if (revision !== nextRevision) {
        stop();
        notice.value = '设置已更新，下次讲解会使用新的设置。';
        revision = nextRevision;
    }
});

onBeforeUnmount(() => {
    active = false;
    stop();
    unsubscribe();
});
</script>

<style scoped>
.word-study {
  color: var(--ink);
  display: grid;
  gap: 14px;
}

.study-header,
.study-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.study-back {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 11px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.study-back:hover {
  color: var(--brand-strong);
  border-color: var(--fr-color-brand-border, var(--brand));
  background: var(--brand-soft);
}

.study-flow-hint,
.study-hint {
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.7;
}

.word-study button:disabled {
  opacity: .5;
  cursor: not-allowed;
}

.study-source,
.study-step {
  background: var(--surface);
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-lg, 14px);
  padding: 18px 20px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.study-title h3 {
  font-size: 22px;
  line-height: 1.35;
  margin: 0;
  overflow-wrap: anywhere;
}

.word-study h4 {
  margin: 16px 0 8px;
  font-size: var(--fr-text-md, 14px);
}

.study-step h4 {
  margin-top: 0;
}

.word-study blockquote {
  margin: 10px 0;
  padding: 10px 14px;
  background: var(--surface-soft);
  border-left: 3px solid var(--brand);
  border-radius: 6px;
  line-height: 1.75;
  white-space: pre-wrap;
}

.word-study a {
  color: var(--brand-strong);
  font-size: var(--fr-text-sm, 12px);
}

.study-reference {
  margin-top: 14px;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.study-reference summary {
  cursor: pointer;
  margin-bottom: 10px;
}

.study-workspace {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.study-step:only-child {
  grid-column: 1 / -1;
}

.sentence-translation {
  margin: 8px 0 0;
  line-height: 1.75;
  white-space: pre-wrap;
  color: var(--muted);
  font-size: var(--fr-text-md, 14px);
}

.study-step :deep(.fr-reading-markdown) {
  margin-top: 14px;
}

.word-study textarea {
  box-sizing: border-box;
  width: 100%;
  min-height: 100px;
  resize: vertical;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-base, 13px);
  line-height: 1.6;
  margin: 0 0 10px;
}

.study-primary {
  display: inline-flex;
  align-items: center;
  min-height: 34px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--brand);
  color: var(--fr-on-brand);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  cursor: pointer;
}

.study-primary:hover:not(:disabled) {
  background: var(--brand-strong);
}

.study-save-note {
  margin-top: 12px;
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--brand-strong);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  cursor: pointer;
}

.study-status,
.study-error,
.study-notice {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
  font-size: var(--fr-text-sm, 12px);
}

.study-error {
  color: var(--fr-danger);
  background: var(--fr-danger-soft);
}

.study-status button,
.study-error button {
  padding: 3px 9px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface);
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.study-feedback {
  margin-top: 14px;
}

.submitted-sentence {
  border-left: 2px solid var(--line);
  padding-left: 10px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.6;
}

.study-footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
  font-size: var(--fr-text-xs, 11px);
  color: var(--muted);
}

.study-footer-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.study-model-chip {
  padding: 1px 7px;
  border-radius: var(--fr-radius-pill, 999px);
  background: var(--fr-neutral-badge-bg, var(--surface));
  color: var(--ink);
  font-weight: 500;
}

.study-settings-link {
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--brand-strong);
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  cursor: pointer;
}

.word-study button:focus-visible,
.word-study textarea:focus-visible,
.study-reference summary:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

@media (max-width: 760px) {
  .study-workspace {
    grid-template-columns: 1fr;
  }

  .study-header {
    align-items: flex-start;
    flex-direction: column;
  }

  .study-source,
  .study-step {
    padding: 15px;
  }
}
</style>
