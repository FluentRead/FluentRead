<!--
 * @file src/features/video-subtitle/ui/VideoSentenceLearning.vue
 * 文件职责：为视频提供可关闭的完整句学习面板，可移出播放器并调整浮动高度。
 * 主要内容：普通 HTML 媒体增加帧节流虚拟字幕列表、点击原词的词典/翻译弹层（含失败重试）及取消归属；以双语阅读卡呈现原句、可选共享或本地读音、译文（含防抖与有界瞬态重试）和按需讲解（重讲失败保留旧讲解、内联重试及 45s 停滞看门狗）；服务与后台错误仅在错误展示边界本地化，字幕、译文与模型正文保留原值；支持 s 重播、f 跟随与面板根部空格启停并跳过滑块快捷键；短高换句只归顶自有整卡滚动区，按配置身份管理自动译文、人工草稿与准确的异步收藏状态。
 * 材料关联：完整句收藏与问答引用归于可靠视频来源与原始时间，关闭、更换句子和隐私状态禁止迟到关联。规则断句和用户主动请求的 AI 句界均沿用原字幕范围，切换共享时间的句子不重复跳转。
 * 模块边界：不创建或定位播放器，学习键只接受包含当前视频的显式逻辑播放器及面板自身，菜单让位限定已验证同视频范围；不采集音频或计算掌握状态，翻译沿用注入服务，卸载取消控制、计时器与迟到回写。
 -->
<template>
  <section ref="panel" class="fr-video-learning" :class="{'is-collapsed': !expanded}" :data-learning-collapsed="!expanded ? 'true' : undefined" :style="appearanceStyle" :data-learning-layout="appearance.layout" role="region" :aria-label="t('video.learning.title')" tabindex="-1"
    :data-learning-sentence-id="sentence?.id" :data-learning-sentence-index="index" :data-learning-pinned="pinned"
    :data-start-ms="sentence?.startMs" :data-end-ms="sentence?.endMs" @click.stop @pointerdown.stop>
    <header class="fr-video-learning-header">
      <div class="fr-video-learning-heading" data-learning-drag-handle :title="t('video.learning.drag')"><svg class="fr-video-learning-grip" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M7 5h.01M13 5h.01M7 10h.01M13 10h.01M7 15h.01M13 15h.01" /></svg><strong>{{ t('video.learning.title') }}</strong></div>
      <div class="fr-video-learning-header-actions">
        <button type="button" class="fr-video-learning-icon fr-video-learning-help-toggle" data-learning-action="help" :aria-label="t('video.learning.help')" :title="t('video.learning.help')" :aria-expanded="helpOpen" @click="helpOpen = !helpOpen">?</button>
        <button v-if="platform !== 'html' || video.tagName === 'VIDEO'" type="button" class="fr-video-learning-icon" :data-learning-action="floating ? 'dock' : 'float'" :aria-label="t(floating ? 'video.learning.dock' : 'video.learning.float')" :title="t(floating ? 'video.learning.dock' : 'video.learning.float')" :aria-pressed="floating" @click="floating = !floating"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path v-if="!floating" d="M11 4h5v5M16 4 9 11M14 11v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4"/><path v-else d="M9 4H5a1 1 0 0 0-1 1v4M4 4l7 7M11 16h4a1 1 0 0 0 1-1v-4"/></svg></button>
        <button type="button" class="fr-video-learning-icon" data-learning-action="appearance" :aria-label="t('video.learning.appearance')" :title="t('video.learning.appearance')" @click="openAppearance"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3 6h8M15 6h2M3 14h2M9 14h8M12 3v6M6 11v6" /></svg></button>
        <button type="button" class="fr-video-learning-icon" data-learning-action="collapse" :aria-label="t(expanded ? 'video.learning.collapse' : 'video.learning.expand')" :title="t(expanded ? 'video.learning.collapse' : 'video.learning.expand')" :aria-expanded="expanded" @click="expanded = !expanded"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true" :class="{'is-flipped': !expanded}"><path d="m5 12 5-5 5 5" /></svg></button>
        <button type="button" class="fr-video-learning-icon" data-learning-action="close" :aria-label="t('video.learning.close')" :title="t('video.learning.close')" @click="emit('close')"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m6 6 8 8M14 6l-8 8" /></svg></button>
      </div>
    </header>
    <button v-if="!expanded && sentence" type="button" class="fr-video-learning-peek" data-learning-peek @click="expanded = true">{{ sentence.text }}</button>
    <div ref="body" v-show="expanded" class="fr-video-learning-body">
      <template v-if="sentence">
        <div class="fr-video-learning-position"><span>{{ index + 1 }} <span class="fr-video-learning-dim">/ {{ sentences.length }}</span> · {{ timeLabel }}</span><span v-if="!sentence.complete" class="fr-video-learning-badge">{{ t('video.learning.fragment') }}</span></div>
        <p class="fr-video-learning-original" data-learning-original><template v-if="platform === 'html'"><template v-for="(part, partIndex) in wordParts" :key="partIndex"><button v-if="part.weight > 0" type="button" class="fr-video-learning-word" aria-haspopup="dialog" :aria-expanded="wordLookup?.token === part.text" @click="lookupWord(part.text)">{{ part.text }}</button><template v-else>{{ part.text }}</template></template></template><template v-else>{{ sentence.text }}</template></p>
        <div v-if="wordLookup" class="fr-video-learning-word-popup" role="dialog" :aria-label="wordLookup.word" data-learning-word-popup>
          <button type="button" class="fr-video-learning-icon" :aria-label="t('video.learning.close')" data-learning-action="close-word" @click="closeWordLookup">×</button>
          <strong>{{ wordLookup.word }}</strong><p role="status">{{ wordLookup.text || t('video.learning.wordLoading') }}</p><button v-if="wordLookup.failed" type="button" class="fr-video-learning-text-button" data-learning-action="retry-word" @click="lookupWord(wordLookup.token)">{{ t('video.retryTranslation') }}</button><p v-for="definition in wordLookup.definitions" :key="definition">{{ definition }}</p>
        </div>
        <p v-if="readingText" class="fr-video-learning-reading" :lang="`${readingLanguage}-Latn`" :aria-label="t(`video.readingAnnotation.${readingLanguage}`)" data-learning-reading>{{ readingText }}</p>
        <div v-if="semanticEnabled" class="fr-video-learning-segmentation" :aria-busy="semanticBusy">
          <span role="status">
            <template v-if="semanticBusy">{{ t('video.learning.segmenting') }}</template>
            <template v-else-if="semanticFeedback?.group === sentence.playbackGroupId">{{ t(semanticFeedback.key) }}</template>
            <template v-else-if="refinement && !refinement.restored">{{ t(refinement.originalCount === refinement.units.length ? 'video.learning.segmentationUpdated' : 'video.learning.segmentationCount', {before: refinement.originalCount, after: refinement.units.length}) }}</template>
          </span>
          <button v-if="semanticBusy" type="button" class="fr-video-learning-text-button" data-learning-action="segment-cancel" @click="semantic.stop">{{ t('video.learning.cancelSegmentation') }}</button>
          <button v-else-if="refinement" type="button" class="fr-video-learning-text-button" :data-learning-action="refinement.restored ? 'segment-redo' : 'segment-undo'" @click="semantic.toggle(sentence.playbackGroupId, refinement)">{{ t(refinement.restored ? 'video.learning.reapplySegmentation' : 'video.learning.undoSegmentation') }}</button>
          <button v-else type="button" class="fr-video-learning-text-button" data-learning-action="segment" @click="segmentCurrentGroup">{{ t('video.learning.segment') }}</button>
        </div>
        <div v-if="matchedSavedTerms.length" class="fr-video-learning-saved-terms" data-learning-saved-terms :aria-label="t('readingMemory.videoSavedTerms')">
          <span class="fr-video-learning-saved-terms-label">{{ t('readingMemory.videoSavedTerms') }}</span>
          <span v-for="item in matchedSavedTerms" :key="item.id" class="fr-video-learning-saved-term-badge" :class="{'is-due': item.due}" :data-saved-term-id="item.id" data-i18n-ignore>{{ item.term }}<small v-if="item.due"> · {{ t('readingMemory.reencounterDue') }}</small></span>
        </div>
        <div v-if="readingError" class="fr-video-learning-reading-error" role="status" data-learning-reading-error><span>{{ t('video.readingAnnotation.error') }}</span><button type="button" class="fr-video-learning-text-button" data-learning-action="retry-reading" @click="loadReadingAnnotation">{{ t('video.readingAnnotation.retry') }}</button></div>
        <div class="fr-video-learning-follow"><span :class="{'is-pinned': pinned}"><i aria-hidden="true"></i>{{ t(pinned ? 'video.learning.pinned' : 'video.learning.follow') }}</span><button v-if="pinned" type="button" class="fr-video-learning-text-button" data-learning-action="follow" @click="returnToCurrent">{{ t('video.learning.returnCurrent') }}</button></div>
        <div class="fr-video-learning-card" :aria-busy="translating && !translationEdited">
          <div class="fr-video-learning-card-heading"><span>{{ t('video.learning.translationTitle') }}</span><button type="button" class="fr-video-learning-text-button" :data-learning-action="editingTranslation ? 'done-translation' : 'edit-translation'" @click="editTranslation">{{ t(editingTranslation ? 'video.learning.done' : 'video.learning.edit') }}</button></div>
          <textarea v-if="editingTranslation" ref="translationEditor" v-model="translation" data-learning-translation :aria-label="t('video.learning.translation')" :placeholder="t('video.learning.editPlaceholder')" rows="2" maxlength="6000" @focus="pinCurrent" @input="onTranslationInput" />
          <p v-else class="fr-video-learning-translation" data-learning-translation-display :aria-busy="translating && !translationEdited" :class="{'is-loading': translating && !translation}">{{ translation || (translating ? t('video.learning.translating') : '') }}</p>
          <div v-if="translation.trim() && (canSaveVideoMemory || canPromoteCurrentTerm)" class="fr-video-learning-memory-actions">
            <button v-if="canSaveVideoMemory" type="button" class="fr-video-learning-text-button" data-learning-action="save-memory" :disabled="memoryBusy" @click="saveTranslationToMemory">{{ t('readingMemory.saveToMemory') }}</button>
            <button v-if="canPromoteCurrentTerm" type="button" class="fr-video-learning-text-button" data-learning-action="promote-glossary" :disabled="memoryBusy" @click="promoteTranslationToGlossary">{{ t('readingMemory.promoteToGlossary') }}</button>
          </div>
          <div v-if="translationError" class="fr-video-learning-inline-error" role="alert"><span>{{ translateLegacy(translationError) }}</span><button type="button" class="fr-video-learning-text-button" @click="loadTranslation()">{{ t('video.retryTranslation') }}</button></div>
        </div>
        <p v-if="splitSentence" class="fr-video-learning-mode-caption" data-learning-timing-precision>{{ t('video.learning.cueEnvelope') }}</p>
        <p v-else class="fr-video-learning-mode-caption">{{ t('video.learning.mode') }}</p>
        <div class="fr-video-learning-mode" role="group" :aria-label="t('video.learning.mode')">
          <button type="button" data-learning-action="normal" :aria-pressed="mode === 'off'" @click="normal">{{ t('video.learning.normal') }}</button>
          <button type="button" data-learning-action="loop" :aria-pressed="mode === 'loop'" @click="toggleMode('loop')">{{ t(splitSentence ? 'video.learning.loopSource' : 'video.learning.loop') }}</button>
          <button type="button" data-learning-action="pause-at-end" :aria-pressed="mode === 'pause'" @click="toggleMode('pause')">{{ t(splitSentence ? 'video.learning.pauseSource' : 'video.learning.pause') }}</button>
        </div>
        <div v-if="explanation || explaining || editingExplanation || explanationStopped" class="fr-video-learning-card fr-video-learning-explanation">
          <div class="fr-video-learning-card-heading"><span>{{ t('video.learning.explanationTitle') }}</span><span v-if="explaining" class="fr-video-learning-dim">{{ t('video.learning.explaining') }}</span><span v-else-if="explanationStopped" class="fr-video-learning-dim">{{ t('video.learning.stoppedShort') }}</span><button v-if="explaining" type="button" class="fr-video-learning-text-button" data-learning-action="stop-explanation" @click="stopExplanation">{{ t('video.learning.stop') }}</button><button v-else type="button" class="fr-video-learning-text-button" :data-learning-action="editingExplanation ? 'done-explanation' : 'edit-explanation'" @click="editExplanation">{{ t(editingExplanation ? 'video.learning.done' : 'video.learning.edit') }}</button></div>
          <textarea v-if="editingExplanation" ref="explanationEditor" v-model="explanation" data-learning-explanation :aria-label="t('video.learning.explanation')" rows="3" maxlength="2000" @focus="pinCurrent" />
          <div v-else data-learning-explanation-display :aria-busy="explaining"><ReadingAnswer v-if="explanation" :text="explanation" /><p v-else class="is-loading">{{ t(explanationStopped ? 'video.learning.stoppedShort' : 'video.learning.explaining') }}</p></div>
        </div>
        <details v-if="platform === 'html'" class="fr-video-learning-transcript" @toggle="onTranscriptToggle">
          <summary>{{ t('video.learning.transcript') }} · {{ sentences.length }}</summary>
          <div v-if="transcriptOpen" ref="transcriptList" class="fr-video-learning-transcript-scroll" :style="{height: `${Math.min(4, sentences.length) * 56}px`}" @scroll="onTranscriptScroll">
            <div :style="{height: `${sentences.length * 56}px`, position: 'relative'}">
              <button v-for="(item, offset) in visibleTranscript" :key="item.id" type="button" :style="{top: `${(transcriptStart + offset) * 56}px`}" :aria-current="index === transcriptStart + offset ? 'true' : undefined" :title="item.text" @click="chooseSentence(transcriptStart + offset, true)"><time>{{ formatTranscriptTime(item.startMs) }}</time>{{ item.text }}</button>
            </div>
          </div>
        </details>
        <details class="fr-video-learning-context" @toggle="onContextToggle"><summary>{{ t('video.learning.context') }}</summary><p v-if="sentence.previousText">{{ sentence.previousText }}</p><p class="is-current">{{ sentence.text }}</p><p v-if="sentence.nextText">{{ sentence.nextText }}</p></details>
        <p v-if="saved" role="status" class="fr-video-learning-status fr-video-learning-saved-status"><span>{{ t('video.learning.savedShort') }}</span><button type="button" class="fr-video-learning-text-button" data-learning-action="library" @click="openLibrary">{{ t('video.learning.library') }} ↗</button></p>
        <p v-if="helpOpen" class="fr-video-learning-hint" data-learning-help>{{ t('video.learning.hint') }}</p>
        <p v-if="notice" role="status" class="fr-video-learning-status">{{ notice }}</p>
        <div v-if="error" class="fr-video-learning-inline-error"><span role="alert">{{ translateLegacy(error) }}</span><button v-if="explanationFailed" type="button" class="fr-video-learning-text-button" data-learning-action="retry-explanation" @click="explain">{{ t('video.retryTranslation') }}</button></div>
      </template>
      <p v-else class="fr-video-learning-empty">{{ t('video.learning.empty') }}</p>
    </div>
    <nav v-if="sentence" v-show="expanded" class="fr-video-learning-navigation" :aria-label="replayLabel">
      <button type="button" class="fr-video-learning-icon" data-learning-action="previous" :aria-label="t('video.learning.previous')" :title="t('video.learning.previous')" :disabled="index <= 0" @click="step(-1)"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m12 5-5 5 5 5" /></svg></button>
      <button type="button" class="fr-video-learning-replay" data-learning-action="play" @click="replay"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m7 4 9 6-9 6Z" /></svg>{{ replayLabel }}</button>
      <button type="button" class="fr-video-learning-icon" data-learning-action="next" :aria-label="t('video.learning.next')" :title="t('video.learning.next')" :disabled="index >= sentences.length - 1" @click="step(1)"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m8 5 5 5-5 5" /></svg></button>
    </nav>
    <footer v-if="sentence" v-show="expanded" class="fr-video-learning-footer">
      <div class="fr-video-learning-footer-actions">
        <button type="button" class="fr-video-learning-explain" data-learning-action="explain" :disabled="explaining" @click="explain">{{ t(explanation ? 'video.learning.explanationAgain' : 'video.learning.explain') }}</button>
        <button type="button" class="fr-video-learning-save" data-learning-action="save" :data-learning-saved="saved" :disabled="saved || saving || explaining || !translation.trim() || (translating && !translationEdited)" :title="!translation.trim() ? t('video.learning.editPlaceholder') : undefined" @click="save"><svg v-if="saved" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m4 10 4 4 8-8" /></svg>{{ t(saving ? 'video.learning.saving' : saved ? 'video.learning.savedShort' : savedSnapshot ? 'video.learning.update' : 'video.learning.save') }}</button>
      </div>
    </footer>
    <div v-show="floating && expanded" class="fr-video-learning-resize-handle" data-learning-resize-handle role="slider" tabindex="0" aria-orientation="vertical" :aria-label="t('video.learning.resize')" :title="t('video.learning.resize')" aria-valuemin="180" aria-valuemax="640" aria-valuenow="640"><span aria-hidden="true" /></div>
  </section>
</template>
<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';
import browser from 'webextension-polyfill';
import {useUiI18n} from '@/src/ui/i18n';
import {config, subscribeConfig} from '@/src/services/config/store';
import {getVideoSentenceLearningAppearanceCssVars, normalizeVideoSentenceLearningAppearance} from '@/src/core/config/videoSentenceLearningAppearance';
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {getFullscreenElement} from '@/src/platform/dom/fullscreen';
import {getReadingAnnotationLanguage} from '@/src/core/readingAnnotation';
import {canonicalVideoIdentityFromUrl, createVideoMaterialId} from '@/src/core/personal-corrections/public';
import {personalCorrections} from '@/src/services/personal-corrections/public';
import {canPromoteToGlossary, promoteTermToGlossary} from '@/src/services/reading-memory/public';
import {ReadingAnswer} from '@/src/features/reading-assistant/ui/answer/public';
import {streamReading} from '@/src/features/reading-assistant/public';
import {beginMaterialCapture, completeMaterialCapture, type MaterialSelection} from '@/src/features/vocabulary/material/public';
import {
  VOCABULARY_BOOK_MESSAGE,
  createExpressionIndex,
  matchExpressions,
  normalizeLearningSourceText,
  type ReencounterEntry,
  type VocabularyBookResponse,
  type VocabularyUpsertInput,
} from '@/src/features/vocabulary/public';
import {VOCABULARY_BOOK_CHANGED_MESSAGE} from '@/src/features/vocabulary/protocol';
import type {VideoSubtitleCue} from '../content/youtubeSubtitleData';
import {buildSemanticLearningTimeline, createSemanticLearningTimeIndex} from '../content/semanticLearningTimeline';
import {useSemanticRefinement} from './useSemanticRefinement';
import {getVideoTranslationConfigFingerprint} from '../content/subtitleLogic';
import {SentencePlaybackController, type SentencePlaybackMode} from '../content/sentencePlayback';
import {mineVideoSentence, type MinedVideoSentenceCard} from '../content/videoSentenceMining';
import {playerOwnsMedia} from '../content/htmlMedia';
import {splitVideoKaraokeParts} from '../content/karaokeLogic';
import {getYoutubeSubtitleControlsScope} from '../content/youtubeControlsScope';
import {VideoReadingAnnotationSession} from '../content/readingAnnotationSession';
import {annotateVideoReading} from '../content/readingAnnotationClient';

const props = defineProps<{video: HTMLMediaElement; player?: HTMLElement; cues: VideoSubtitleCue[]; platform: 'youtube' | 'x' | 'bilibili' | 'html'; sourceUrl?: string;
  title: string; sourceLanguage: string; targetLanguage: string; translate: (text: string, signal: AbortSignal) => Promise<string>;
  readingSession?: VideoReadingAnnotationSession}>();
const emit = defineEmits<{close: []}>();
const {t, translateLegacy} = useUiI18n();
const appearance = ref(normalizeVideoSentenceLearningAppearance(config.videoSentenceLearningAppearance));
const appearanceStyle = computed(() => getVideoSentenceLearningAppearanceCssVars(appearance.value));
const helpOpen = ref(false);
const floating = ref(props.platform === 'html');
const semantic = useSemanticRefinement(props, (): string | undefined => sentence.value?.playbackGroupId, canTranslate);
const {enabled: semanticEnabled, busy: semanticBusy, feedback: semanticFeedback} = semantic;
const sentences = computed(() => buildSemanticLearningTimeline(props.cues, semantic.overrides.value));
const sentenceTimeIndex = computed(() => createSemanticLearningTimeIndex(sentences.value));
const index = ref(0);
const sentence = computed(() => sentences.value[index.value]);
const refinement = computed(() => sentence.value && semantic.overrides.value.get(sentence.value.playbackGroupId));
const wordParts = computed(() => splitVideoKaraokeParts(sentence.value?.text || ''));
const wordLookup = ref<{word: string; token: string; text: string; definitions: string[]; failed: boolean} | null>(null);
let wordAbort: AbortController | undefined;
const transcriptOpen = ref(false), transcriptScroll = ref(0), transcriptList = ref<HTMLElement>();
let transcriptScrollFrame: number | undefined;
const transcriptStart = computed(() => Math.max(0, Math.floor(transcriptScroll.value / 56) - 3));
const visibleTranscript = computed(() => sentences.value.slice(transcriptStart.value, transcriptStart.value + 14));
const formatTranscriptTime = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
function cancelTranscriptScrollFrame(): void {
  if (transcriptScrollFrame !== undefined) {
    cancelAnimationFrame(transcriptScrollFrame);
    transcriptScrollFrame = undefined;
  }
}
function onTranscriptScroll(event: Event): void {
  const target = event.target as HTMLElement | null;
  if (!target) return;
  if (typeof requestAnimationFrame !== 'function') {
    transcriptScroll.value = target.scrollTop;
    return;
  }
  if (transcriptScrollFrame !== undefined) return;
  transcriptScrollFrame = requestAnimationFrame(() => {
    transcriptScrollFrame = undefined;
    transcriptScroll.value = target.scrollTop;
  });
}
function onTranscriptToggle(event: Event): void {
  transcriptOpen.value = (event.target as HTMLDetailsElement).open;
  if (!transcriptOpen.value) { cancelTranscriptScrollFrame(); return; }
  void nextTick(() => {if (transcriptList.value) transcriptList.value.scrollTop = index.value * 56;});
}
function closeWordLookup(): void {wordAbort?.abort(); wordAbort = undefined; wordLookup.value = null;}
async function lookupWord(text: string): Promise<void> {
  const word = text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').slice(0, 64);
  if (!word) return;
  closeWordLookup(); pinned.value = true;
  const abort = new AbortController(); wordAbort = abort;
  const lookup = {word, token: text, text: '', definitions: [] as string[], failed: false}; wordLookup.value = lookup;
  const current = () => active && wordAbort === abort && !abort.signal.aborted;
  const dictionary = sendRuntimeMessage({type: 'selectionWordLookup', word, targetLanguage: props.targetLanguage, translateFields: false})
    .then(response => {if (!current()) return; const data = (response as {data?: {meanings?: {definitions: {definition: string}[]}[]}})?.data;
      wordLookup.value!.definitions = data?.meanings?.flatMap(meaning => meaning.definitions.map(item => item.definition)).slice(0, 3) || [];});
  const translated = props.translate(word, abort.signal).then(value => {if (current()) wordLookup.value!.text = value;});
  const results = await Promise.allSettled([dictionary, translated]);
  if (current() && results[1].status === 'rejected') {
    wordLookup.value!.text = t('video.learning.translationFailed');
    wordLookup.value!.failed = true;
  }
}
watch(index, () => {
  if (transcriptOpen.value && !pinned.value) void nextTick(() => {if (transcriptList.value) transcriptList.value.scrollTop = index.value * 56;});
});
const splitSentence = computed(() => sentence.value?.id !== sentence.value?.playbackGroupId);
const replayLabel = computed(() => t(splitSentence.value ? 'video.learning.replaySource' : 'video.learning.replay'));
const mode = ref<SentencePlaybackMode>('off');
const translating = ref(false); const translation = ref(''); const translationEdited = ref(false); const translationError = ref('');
const explanation = ref(''); const explaining = ref(false); const explanationFailed = ref(false); const saving = ref(false); const memoryBusy = ref(false); const notice = ref(''); const error = ref('');
const isPrivateContext = Boolean(browser.extension?.inIncognitoContext);
const extensionOn = ref(config.on === true);
const personalCorrectionsEnabled = ref(config.personalCorrectionsEnabled === true);
const reencounterEnabled = ref(config.vocabularyReencounterEnabled === true);
const savedReencounterEntries = ref<ReencounterEntry[]>([]);
const savedReencounterIndex = computed(() => createExpressionIndex(savedReencounterEntries.value));
const savedReencounterById = computed(() => new Map(savedReencounterEntries.value.map(entry => [entry.id, entry])));
const matchedSavedTerms = computed<ReencounterEntry[]>(() => {
  const text = sentence.value?.text;
  if (!text || !savedReencounterEntries.value.length) return [];
  const matches = matchExpressions(text, savedReencounterIndex.value, 16);
  const seen = new Set<string>();
  const matched: ReencounterEntry[] = [];
  for (const hit of matches) {
    if (seen.has(hit.entryId)) continue;
    seen.add(hit.entryId);
    matched.push(savedReencounterById.value.get(hit.entryId)!);
  }
  return matched;
});
const videoMaterialId = computed(() => {
  const candidate = props.sourceUrl || (typeof location !== 'undefined' ? location.href : '');
  const identity = candidate ? canonicalVideoIdentityFromUrl(candidate) : null;
  return identity ? createVideoMaterialId(identity) : null;
});
const canSaveVideoMemory = computed(() => import.meta.env.BROWSER !== 'userscript' && !isPrivateContext && Boolean(videoMaterialId.value) && extensionOn.value && personalCorrectionsEnabled.value);
const canPromoteCurrentTerm = computed(() => import.meta.env.BROWSER !== 'userscript' && !isPrivateContext && extensionOn.value && Boolean(sentence.value) && canPromoteToGlossary(sentence.value!.text, translation.value));
let savedTermsGeneration = 0;
async function loadSavedTerms(): Promise<void> {
  const generationId = ++savedTermsGeneration;
  if (import.meta.env.BROWSER === 'userscript' || isPrivateContext || !extensionOn.value || !reencounterEnabled.value) {
    savedReencounterEntries.value = [];
    return;
  }
  try {
    const response = await sendRuntimeMessage({type: VOCABULARY_BOOK_MESSAGE, action: 'reencounterList'}) as VocabularyBookResponse<ReencounterEntry[]>;
    if (!active || generationId !== savedTermsGeneration) return;
    savedReencounterEntries.value = response?.success && Array.isArray(response.data) ? response.data : [];
  } catch {
    if (active && generationId === savedTermsGeneration) savedReencounterEntries.value = [];
  }
}
const onVocabularyChanged = (message: unknown): undefined => {
  if (active && message && typeof message === 'object' && (message as {type?: unknown}).type === VOCABULARY_BOOK_CHANGED_MESSAGE) {
    void loadSavedTerms();
  }
  return undefined;
};
const vocabularyMessageEvent = import.meta.env.BROWSER === 'userscript' ? undefined : browser.runtime?.onMessage;
try { vocabularyMessageEvent?.addListener?.(onVocabularyChanged); } catch { /* 扩展上下文失效时保留面板渲染。 */ }
const stopVocabularyChanged = () => {
  try { vocabularyMessageEvent?.removeListener?.(onVocabularyChanged); } catch { /* 清理阶段忽略已撤销运行时。 */ }
};
void loadSavedTerms();
async function saveTranslationToMemory(): Promise<void> {
  const selected = sentence.value;
  const materialId = videoMaterialId.value;
  const target = translation.value.trim();
  if (!active || memoryBusy.value || !selected || !materialId || !target || !canSaveVideoMemory.value) return;
  const isCurrentSentence = () => active && sentence.value?.id === selected.id;
  memoryBusy.value = true; error.value = ''; notice.value = '';
  try {
    const state = await personalCorrections.list();
    if (!isCurrentSentence()) return;
    const activeProjectId = state.memberships.find(item => item.materialId === materialId)?.projectId;
    const project = activeProjectId ? state.projects.find(item => item.id === activeProjectId) : undefined;
    const scope = project
      ? {kind: 'project' as const, id: project.id, label: project.label}
      : {kind: 'material' as const, id: materialId, label: (props.title || t('readingMemory.memoryScopeVideo')).slice(0, 80)};
    await personalCorrections.save({
      scope,
      source: selected.text,
      translation: target,
      sourceLanguage: props.sourceLanguage || 'auto',
      targetLanguage: props.targetLanguage,
      context: '',
    });
    if (isCurrentSentence()) notice.value = t('readingMemory.savedToMemory');
  } catch (cause) {
    if (isCurrentSentence()) error.value = cause instanceof Error ? cause.message : t('readingMemory.saveMemoryFailed');
  } finally {
    if (active) memoryBusy.value = false;
  }
}
async function promoteTranslationToGlossary(): Promise<void> {
  const selected = sentence.value;
  const target = translation.value.trim();
  if (!active || memoryBusy.value || !selected || !target || !canPromoteCurrentTerm.value) return;
  const isCurrentSentence = () => active && sentence.value?.id === selected.id;
  memoryBusy.value = true; error.value = ''; notice.value = '';
  try {
    const plan = await promoteTermToGlossary({
      source: selected.text,
      target,
      sourceLanguage: props.sourceLanguage || 'auto',
      targetLanguage: props.targetLanguage,
      surface: 'video',
    });
    if (isCurrentSentence()) {
      if (plan.ok) notice.value = t(plan.action === 'unchanged' ? 'readingMemory.alreadyInGlossary' : 'readingMemory.promotedToGlossary');
      else error.value = t('readingMemory.promoteLimitExceeded');
    }
  } catch (cause) {
    if (isCurrentSentence()) error.value = cause instanceof Error ? cause.message : t('readingMemory.promoteFailed');
  } finally {
    if (active) memoryBusy.value = false;
  }
}
const EXPLANATION_STALL_TIMEOUT_MS = 45_000;
const TRANSLATION_RETRY_DELAY_MS = 1_200;
let controller: SentencePlaybackController | undefined;
let request: {cancel: () => void} | undefined;
let explanationStallTimer: ReturnType<typeof setTimeout> | undefined;
let translationAbort: AbortController | undefined;
let translationTimer: ReturnType<typeof setTimeout> | undefined;
let translationRetryTimer: ReturnType<typeof setTimeout> | undefined;
let deferredSentenceId: string | undefined;
let initialized = false;
let generation = 0; let active = true; let explanationGeneration = 0;
const pinned = ref(false); const expanded = ref(true); const editingTranslation = ref(false); const editingExplanation = ref(false); const explanationStopped = ref(false);
const translationEditor = ref<HTMLTextAreaElement>(); const explanationEditor = ref<HTMLTextAreaElement>();
const body = ref<HTMLElement>();
const panel = ref<HTMLElement>();
const readingText = ref(''); const readingLanguage = ref(''); const readingError = ref(false);
const readingEnabled = ref(browserCapabilities.extensionDom && config.videoSubtitleAppearance.readingAnnotation === true && config.on && config.videoTranslationEnabled && config.videoSubtitleVisible);
let fallbackReadingSession: VideoReadingAnnotationSession | undefined;
const getReadingSession = (): VideoReadingAnnotationSession => {
  if (props.readingSession) return props.readingSession;
  fallbackReadingSession ??= new VideoReadingAnnotationSession(annotateVideoReading);
  return fallbackReadingSession;
};
let readingGeneration = 0;
const savedSnapshot = ref('');
const snapshot = () => JSON.stringify([sentence.value?.id, translation.value.trim(), explanation.value.trim()]);
const saved = computed(() => !!savedSnapshot.value && savedSnapshot.value === snapshot());
const draftKey = () => JSON.stringify([sentence.value?.id, props.sourceLanguage, props.targetLanguage]);
type Draft = {translation: string; edited: boolean; revision: string; explanation: string; stopped: boolean; savedSnapshot: string};
const drafts = new Map<string, Draft>();
let translationRevision = getVideoTranslationConfigFingerprint(config);
const timeLabel = computed(() => {
  const format = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  return sentence.value ? `${format(sentence.value.startMs)}–${format(sentence.value.endMs)}` : '';
});
function clearExplanationStallTimer(): void {
  if (explanationStallTimer !== undefined) clearTimeout(explanationStallTimer);
  explanationStallTimer = undefined;
}
function cancelExplanation(): void { clearExplanationStallTimer(); explanationGeneration++; request?.cancel(); request = undefined; explaining.value = false; }
function cancelTranslationTimer(): void {
  if (translationTimer !== undefined) clearTimeout(translationTimer);
  translationTimer = undefined;
  if (translationRetryTimer !== undefined) clearTimeout(translationRetryTimer);
  translationRetryTimer = undefined;
}
function cancelTranslation(): void { cancelTranslationTimer(); translationAbort?.abort(); translationAbort = undefined; translating.value = false; }
async function segmentCurrentGroup(event: MouseEvent): Promise<void> {
  if (!event.isTrusted) return;
  pinned.value = true;
  await semantic.request();
}
function cancelPending(): void { semantic.cancel(); closeWordLookup(); generation++; cancelExplanation(); cancelTranslation(); }
function canTranslate(): boolean { return active && expanded.value && config.on && config.videoTranslationEnabled && config.videoSubtitleVisible; }
function isRetryableTranslationError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  const message = cause.message;
  if (/\b(?:400|401|403|invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden)\b/i.test(message)) return false;
  return /\b(?:429|500|502|503|504|timeout|timed?\s*out|network|fetch|rate\s*limit|temporar|unavailable|overloaded|econnreset)\b|超时|网络|繁忙|限流|暂不可用/i.test(message);
}
function scheduleTranslation(delay = 0): void {
  if (!canTranslate() || !sentence.value || translation.value || translationEdited.value) return;
  if (translating.value && translationAbort && !translationAbort.signal.aborted) return;
  if (!delay) { void loadTranslation(); return; }
  translating.value = true;
  translationTimer = setTimeout(() => { translationTimer = undefined; void loadTranslation(); }, delay);
}
function followPlayback(): void {
  if (pinned.value || mode.value !== 'off' || props.video.seeking) return;
  const current = sentenceTimeIndex.value.findIndexAtTime(props.video.currentTime * 1000, index.value);
  if (current >= 0 && current !== index.value) {
    if (initialized) deferredSentenceId = sentences.value[current].id;
    index.value = current;
  }
}
function onSeeking(): void { if (!controller?.getState().sentence) pinned.value = false; }
function pinCurrent(): void { pinned.value = true; }
function onTranslationInput(): void { translationEdited.value = true; pinned.value = true; translationError.value = ''; cancelTranslation(); }
function editTranslation(): void { editingTranslation.value = !editingTranslation.value; if (editingTranslation.value) { pinCurrent(); void nextTick(() => { if (active && editingTranslation.value) translationEditor.value?.focus(); }); } }
function editExplanation(): void { editingExplanation.value = !editingExplanation.value; if (editingExplanation.value) { pinCurrent(); void nextTick(() => { if (active && editingExplanation.value) explanationEditor.value?.focus(); }); } }
function onContextToggle(event: Event): void { if ((event.target as HTMLDetailsElement).open) pinCurrent(); }
function returnToCurrent(): void { controller?.stop(); pinned.value = false; editingTranslation.value = false; editingExplanation.value = false; followPlayback(); }
function stopExplanation(): void { cancelExplanation(); explanationFailed.value = false; explanationStopped.value = true; notice.value = t('video.learning.stopped'); }
function loadReadingAnnotation(): void {
  const current = ++readingGeneration;
  if (!props.readingSession) fallbackReadingSession?.cancelPending();
  readingText.value = ''; readingLanguage.value = ''; readingError.value = false;
  if (!active || !expanded.value || !readingEnabled.value || !sentence.value) return;
  const source = sentence.value.text;
  const readingLang = getReadingAnnotationLanguage(source, props.sourceLanguage || config.from || 'auto');
  if (!readingLang) return;
  const session = getReadingSession();
  const cached = session.peek(source, readingLang);
  if (cached !== undefined) {
    if (cached?.text) {
      readingText.value = cached.text;
      readingLanguage.value = cached.language.split('-')[0];
    }
    return;
  }
  void session.request(source, readingLang).then(result => {
    if (!active || current !== readingGeneration || !expanded.value || !readingEnabled.value || !result?.text) return;
    readingText.value = result.text; readingLanguage.value = result.language.split('-')[0];
  }).catch(() => {
    // 只提示仍属于当前句的失败；换句、收起和卸载导致的旧代次 AbortError 不得误报。
    if (active && current === readingGeneration && expanded.value && readingEnabled.value) readingError.value = true;
  });
}
watch([() => sentence.value?.id, () => props.sourceLanguage, expanded, readingEnabled, () => props.video, () => props.sourceUrl], (next, previous) => {
  if (previous && (next[4] !== previous[4] || next[5] !== previous[5]) && !props.readingSession) fallbackReadingSession?.clear();
  loadReadingAnnotation();
}, {immediate: true});
watch(() => props.video, (video, previous) => {
  previous?.removeEventListener('timeupdate', followPlayback); previous?.removeEventListener('seeking', onSeeking);
  (previous?.ownerDocument?.defaultView ?? previous?.ownerDocument)?.removeEventListener('keydown', onPlayerKeydown, true);
  controller?.destroy(); pinned.value = false; mode.value = 'off';
  controller = new SentencePlaybackController(video, undefined, state => { mode.value = state.mode; });
  video.addEventListener('timeupdate', followPlayback); video.addEventListener('seeking', onSeeking);
  (video.ownerDocument?.defaultView ?? video.ownerDocument)?.addEventListener('keydown', onPlayerKeydown, true);
  followPlayback();
}, {immediate: true});
watch(sentences, (next, previous) => {
  const selected = previous?.[index.value];
  const retained = selected ? next.findIndex(item => item.id === selected.id) : -1;
  if (retained >= 0) { index.value = retained; return; }
  if (selected && semantic.overrides.value.has(selected.playbackGroupId)) {
    const refined = next.findLastIndex(item => item.playbackGroupId === selected.playbackGroupId && (item.semanticStart ?? 0) <= (selected.semanticStart ?? 0));
    if (refined >= 0) {controller?.stop(); index.value = refined; return;}
  }
  controller?.stop(); pinned.value = false; index.value = 0; followPlayback();
}, {immediate: true});
watch([() => sentence.value?.id, () => props.sourceLanguage, () => props.targetLanguage], (next, previous) => {
  if (previous?.[0]) {
    drafts.set(JSON.stringify(previous), {translation: translation.value, edited: translationEdited.value, revision: translationRevision, explanation: explaining.value ? '' : explanation.value, stopped: explanationStopped.value, savedSnapshot: savedSnapshot.value});
    if (drafts.size > 100) drafts.delete(drafts.keys().next().value!);
  }
  cancelPending(); const draft = drafts.get(JSON.stringify(next));
  translationEdited.value = draft?.edited || false;
  translation.value = draft && (draft.edited || draft.revision === translationRevision) ? draft.translation : '';
  explanation.value = draft?.explanation || ''; explanationStopped.value = draft?.stopped || false; explanationFailed.value = false; savedSnapshot.value = draft?.savedSnapshot || '';
  editingTranslation.value = false; editingExplanation.value = false; error.value = ''; notice.value = ''; translationError.value = '';
  scheduleTranslation(next[0] === deferredSentenceId ? 120 : 0); deferredSentenceId = undefined;
  initialized = true;
  if (next[0] !== previous?.[0]) void nextTick(() => {
    if (!active || !body.value) return;
    body.value.scrollTop = 0;
    if (panel.value?.closest('#fluent-read-video-learning-panel[data-short-height="true"]')) panel.value.scrollTop = 0;
  });
}, {immediate: true});
watch(expanded, (open) => {
  if (!open) semantic.cancel();
  if (open) scheduleTranslation();
  else if (translationTimer !== undefined || translationRetryTimer !== undefined) { cancelTranslationTimer(); translating.value = false; }
});
async function loadTranslation(attempt = 0): Promise<void> {
  cancelTranslationTimer();
  if (!sentence.value || !canTranslate() || translationEdited.value) return;
  translationAbort?.abort(); const abort = new AbortController(); translationAbort = abort;
  const owner = generation; const source = sentence.value.text; translationError.value = ''; translating.value = true;
  try {
    const result = await props.translate(source, abort.signal);
    if (active && owner === generation && translationAbort === abort && !abort.signal.aborted && !translationEdited.value) {
      if (!result.trim()) throw new Error(t('video.learning.translationFailed'));
      translation.value = result;
    }
  } catch (cause) {
    if (active && owner === generation && translationAbort === abort && !abort.signal.aborted) {
      translationError.value = cause instanceof Error ? cause.message : t('video.learning.translationFailed');
      if (attempt === 0 && isRetryableTranslationError(cause) && canTranslate()) {
        translationRetryTimer = setTimeout(() => {
          translationRetryTimer = undefined;
          void loadTranslation(1);
        }, TRANSLATION_RETRY_DELAY_MS);
      }
    }
  } finally { if (active && owner === generation && translationAbort === abort) translating.value = false; }
}
function step(direction: number): void { chooseSentence(Math.max(0, Math.min(sentences.value.length - 1, index.value + direction))); }
function chooseSentence(next: number, forceSeek = false): void {
  const nextSentence = sentences.value[next];
  if ((!forceSeek && next === index.value) || !nextSentence) return;
  const current = sentence.value;
  const samePlayback = current?.playbackGroupId === nextSentence.playbackGroupId
    && current.startMs === nextSentence.startMs && current.endMs === nextSentence.endMs;
  deferredSentenceId = nextSentence.id;
  pinned.value = true; index.value = next; controller?.select(nextSentence, mode.value, forceSeek || !samePlayback);
}
async function replay(): Promise<void> {
  if (!sentence.value) return;
  pinned.value = true; controller?.select(sentence.value, mode.value, true);
  const owner = generation;
  try { await props.video.play(); } catch { if (active && owner === generation) { explanationFailed.value = false; error.value = t('video.learning.playFailed'); } }
}
function toggleMode(next: SentencePlaybackMode): void {
  if (!sentence.value) return;
  pinned.value = true;
  const selectedMode = mode.value === next ? 'off' : next;
  if (controller?.getState().sentence?.id === sentence.value.id) controller.setMode(selectedMode);
  else controller?.select(sentence.value, selectedMode, false);
}
function normal(): void { controller?.stop(); }
function openLibrary(): void { void sendRuntimeMessage({type: 'openOptionsPage', section: 'settings-vocabulary'}).catch(() => undefined); }
function openAppearance(): void { void sendRuntimeMessage({type: 'openOptionsPage', section: 'settings-video', target: 'video-sentence-learning-appearance'}).catch(() => undefined); }
function videoMaterial(): MaterialSelection | undefined {
  const selected = sentence.value;
  return props.sourceUrl && selected ? {source: {kind: 'video', url: props.sourceUrl, title: props.title}, locator: {kind: 'video', quote: selected.text, startMs: Math.floor(selected.startMs), endMs: Math.ceil(selected.endMs)}} : undefined;
}
function explain(): void {
  if (!sentence.value || explaining.value) return;
  if (!config.harness.enabled || !config.harness.actions.includes('usage')) {
    notice.value = t('video.learning.enableExplain');
    void sendRuntimeMessage({type: 'openOptionsPage', section: 'settings-selection'}).catch(() => undefined); return;
  }
  const previousExplanation = explanation.value;
  cancelExplanation(); const owner = generation; const explanationOwner = explanationGeneration; const owns = () => active && owner === generation && explanationOwner === explanationGeneration;
  const restoreOnFailure = (message: string) => {
    clearExplanationStallTimer();
    request = undefined;
    explaining.value = false;
    if (previousExplanation) explanation.value = previousExplanation;
    explanationFailed.value = true;
    error.value = message;
  };
  const armStallWatchdog = () => {
    clearExplanationStallTimer();
    explanationStallTimer = setTimeout(() => {
      explanationStallTimer = undefined;
      if (!owns()) return;
      explanationGeneration += 1;
      request?.cancel();
      restoreOnFailure(t('video.learning.explainFailed'));
    }, EXPLANATION_STALL_TIMEOUT_MS);
  };
  pinned.value = true; editingExplanation.value = false; explanationStopped.value = false; explanationFailed.value = false; explanation.value = ''; error.value = ''; notice.value = ''; explaining.value = true;
  const context = config.harness.contextMode === 'paragraph'
    ? [sentence.value.previousText.slice(-800), sentence.value.text, sentence.value.nextText.slice(0, 800)].filter(Boolean).join('\n') : '';
  try {
    const materialOperation = beginMaterialCapture(videoMaterial(), browser.extension?.inIncognitoContext === true);
    request = streamReading({type: 'fluentReadHarness', action: 'run', requestId: crypto.randomUUID(), intent: 'usage', studyMode: 'sentence',
      selection: {text: sentence.value.text, context, sentence: ''}, question: '简短解释这个句子的含义与一个关键表达；只依据原句和允许参考的字幕语境。'}, {
      progress(progress) {
        if (!owns()) return;
        armStallWatchdog();
        if (progress.kind === 'text') explanation.value = progress.text;
      },
      result(result) { if (!owns()) return; clearExplanationStallTimer(); request = undefined; explaining.value = false;
        if (result.success) { explanation.value = result.text; if (result.sessionId) void materialOperation.then(operation => completeMaterialCapture(operation, {kind: 'session', id: result.sessionId!, excerpt: operation?.selection.locator?.quote}, owns)); }
        else restoreOnFailure(result.error); },
      error(cause) { if (owns()) restoreOnFailure(cause.message); },
    });
    armStallWatchdog();
  } catch (cause) { restoreOnFailure(cause instanceof Error ? cause.message : t('video.learning.explainFailed')); }
}
async function mineCurrentSentence(): Promise<MinedVideoSentenceCard | null> {
  if (!sentence.value) return null;
  const selected = sentence.value;
  return mineVideoSentence({
    video: props.video,
    source: selected.text,
    translation: translation.value.trim(),
    cueStartMs: selected.startMs,
    cueEndMs: selected.endMs,
    videoTitle: props.title,
    videoUrl: props.sourceUrl,
    platform: props.platform === 'html' ? 'web' : props.platform,
    sourceLanguage: props.sourceLanguage || 'auto',
    targetLanguage: props.targetLanguage,
    previousText: selected.previousText,
    nextText: selected.nextText,
    word: wordLookup.value?.word,
    definition: wordLookup.value?.definitions[0],
  });
}
defineExpose({mineCurrentSentence});
async function save(): Promise<void> {
  if (!sentence.value || saved.value || saving.value || explaining.value) return;
  if (!translation.value.trim()) { explanationFailed.value = false; error.value = t('video.learning.editPlaceholder'); return; }
  if (!normalizeLearningSourceText(sentence.value.text) || explanation.value.length > 2000) { explanationFailed.value = false; error.value = t('video.learning.tooLong'); return; }
  const selected = sentence.value; const selectedKey = draftKey(); const selectedSnapshot = snapshot(); saving.value = true; explanationFailed.value = false; error.value = ''; pinned.value = true;
  const input: VocabularyUpsertInput = {sourceLanguage: props.sourceLanguage || 'auto', targetLanguage: props.targetLanguage,
    term: selected.text, kind: 'sentence', translation: translation.value.trim(), note: explanation.value.trim(),
    context: {text: [selected.previousText.slice(-800), selected.text, selected.nextText.slice(0, 800)].filter(Boolean).join('\n'), sourceUrl: props.sourceUrl, pageTitle: props.title,
      video: {platform: props.platform === 'html' ? 'web' : props.platform, startMs: Math.floor(selected.startMs), endMs: Math.ceil(selected.endMs)}}};
  try {
    const operation = beginMaterialCapture(videoMaterial(), browser.extension?.inIncognitoContext === true);
    const response = await sendRuntimeMessage({type: VOCABULARY_BOOK_MESSAGE, action: 'upsert', input}) as VocabularyBookResponse;
    if (!response.success) throw new Error(response.error.message);
    const id = (response.data as {id?: unknown})?.id;
    if (typeof id === 'string') await operation.then(capture => completeMaterialCapture(capture, {kind: 'vocabulary', id, excerpt: selected.text}, () => active));
    if (active) {
      const draft = drafts.get(selectedKey); if (draft) draft.savedSnapshot = selectedSnapshot;
      if (selectedKey === draftKey()) { savedSnapshot.value = selectedSnapshot; notice.value = ''; }
    }
  } catch (cause) { if (active && selectedKey === draftKey()) { explanationFailed.value = false; error.value = cause instanceof Error ? cause.message : t('video.learning.saveFailed'); } }
  finally { if (active) saving.value = false; }
}
function onPlayerKeydown(event: Event): void {
  const ownPanel = panel.value;
  const target = event.target;
  if (!ownPanel || !target || typeof (target as Node).nodeType !== 'number') return;
  if ((target as Element).closest?.('[role="slider"]')) return;
  const player = props.player && playerOwnsMedia(props.player, props.video) ? props.player : null;
  const insidePanel = ownPanel.contains(target as Node);
  if (!player && !insidePanel) return;
  const menu = player ? getYoutubeSubtitleControlsScope(player, props.video).querySelector<HTMLElement>('#fluent-read-video-subtitle-menu') : null;
  if (menu?.contains(target as Node) || (event as KeyboardEvent).key === 'Escape' && menu?.hidden === false) return;
  // 面板打开期间，焦点回到当前播放器也能继续学习；页面其他区域保留站点快捷键。
  const doc = props.video.ownerDocument;
  const fullscreenPlayer = getFullscreenElement(doc)?.contains(props.video);
  const fullscreenPageFocus = fullscreenPlayer && (target === doc.body || target === doc.documentElement);
  if (!insidePanel && !player?.contains(target as Node) && !fullscreenPageFocus) return;
  onKeydown(event as KeyboardEvent);
}
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && wordLookup.value) {event.preventDefault(); event.stopPropagation(); closeWordLookup(); return;}
  const target = event.target as HTMLElement | null;
  if (!active || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
    || target?.closest?.('textarea,input,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]')) return;
  const doc = props.video.ownerDocument;
  if (event.key === 'Escape' && doc && getFullscreenElement(doc)?.contains(props.video)) {
    if (!event.repeat) void doc.exitFullscreen?.().catch(() => undefined);
    return;
  }
  const key = event.key.toLowerCase();
  const insidePanel = Boolean(panel.value && target && panel.value.contains(target));
  const isPanelRootSpace = event.key === ' ' && target === panel.value;
  const isPanelFollow = key === 'f' && insidePanel;
  if (!['Escape', 'ArrowLeft', 'ArrowRight'].includes(event.key) && key !== 'r' && key !== 'q' && key !== 's' && !isPanelFollow && !isPanelRootSpace) return;
  // window capture 先于站点 document 监听，避免同键同时改速或跳转；长按只消费重复事件。
  event.preventDefault(); event.stopImmediatePropagation();
  if (event.repeat) return;
  if (event.key === 'Escape') emit('close');
  else if (event.key === 'ArrowLeft') step(-1);
  else if (event.key === 'ArrowRight') step(1);
  else if (key === 'r') toggleMode('loop');
  else if (key === 'q') toggleMode('pause');
  else if (key === 's') void replay();
  else if (isPanelFollow) returnToCurrent();
  else if (props.video.paused) void props.video.play().catch(() => { if (active) { explanationFailed.value = false; error.value = t('video.learning.playFailed'); } });
  else props.video.pause();
}
// subscribeConfig 会立即发送当前快照；统计计数等无关变更不能取消首句或用户循环。
const learningConfigFingerprint = () => JSON.stringify([config.on, config.videoTranslationEnabled, config.videoSubtitleVisible,
  getVideoTranslationConfigFingerprint(config), config.harness]);
let configRevision = learningConfigFingerprint();
const unsubscribe = subscribeConfig(() => {
  const nextOn = config.on === true;
  const nextReencounter = config.vocabularyReencounterEnabled === true;
  const savedTermsChanged = nextOn !== extensionOn.value || nextReencounter !== reencounterEnabled.value;
  extensionOn.value = nextOn;
  personalCorrectionsEnabled.value = config.personalCorrectionsEnabled === true;
  reencounterEnabled.value = nextReencounter;
  if (savedTermsChanged) void loadSavedTerms();
  semantic.syncConfig();
  readingEnabled.value = browserCapabilities.extensionDom && config.videoSubtitleAppearance.readingAnnotation === true && config.on && config.videoTranslationEnabled && config.videoSubtitleVisible;
  const nextAppearance = normalizeVideoSentenceLearningAppearance(config.videoSentenceLearningAppearance);
  if (JSON.stringify(nextAppearance) !== JSON.stringify(appearance.value)) appearance.value = nextAppearance;
  const next = learningConfigFingerprint(); if (next === configRevision) return;
  configRevision = next; const nextTranslationRevision = getVideoTranslationConfigFingerprint(config);
  const translationChanged = translationRevision !== nextTranslationRevision; translationRevision = nextTranslationRevision;
  const wasExplaining = explaining.value; cancelPending(); controller?.stop(); pinned.value = editingTranslation.value || editingExplanation.value;
  if (translationChanged && !translationEdited.value) translation.value = '';
  if (wasExplaining) explanationStopped.value = true;
  scheduleTranslation(); notice.value = t('video.learning.settingsChanged');
});
onBeforeUnmount(() => { active = false; savedTermsGeneration++; stopVocabularyChanged(); readingGeneration++; readingError.value = false; cancelTranscriptScrollFrame(); fallbackReadingSession?.destroy(); fallbackReadingSession = undefined; cancelPending(); controller?.destroy(); unsubscribe();
  (props.video.ownerDocument?.defaultView ?? props.video.ownerDocument)?.removeEventListener('keydown', onPlayerKeydown, true);
  props.video.removeEventListener('timeupdate', followPlayback); props.video.removeEventListener('seeking', onSeeking); });
</script>
