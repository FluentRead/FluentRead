<!--
 * @file src/features/video-subtitle/local-media/LocalMediaTranscriptionPanel.vue
 * 文件职责：提供本地音视频导入、离线 AI 语音转写、双语字幕同步预览、逐句循环精听与多格式字幕导出工作台。
 * 主要内容：支持拖拽或选择受限格式的本地音视频文件，复用 Whisper 或本机 Qwen3 ASR 协议离线识别并批量翻译，在原生播放器上叠加双语/单语字幕，结合句子时间轴实现逐句跳转、单句循环、句末暂停及 SRT/WebVTT/Markdown 导出。
 * 模块边界：不修改全局配置或网页播放器，所有临时对象 URL、取消信号与后台推理流在更换文件、重置或卸载时立即释放。
 -->
<template>
  <section ref="panelRoot" class="fr-local-media-studio" data-local-media-studio aria-labelledby="fr-local-media-title">
    <header class="fr-local-media-header">
      <div>
        <h3 id="fr-local-media-title">{{ t('video.localMedia.title') }}</h3>
        <p class="fr-local-media-subtitle">{{ t('video.localMedia.description') }}</p>
      </div>
      <div v-if="selectedFile" class="fr-local-media-file-meta">
        <span class="fr-local-media-file-name" data-local-media-filename>{{ selectedFile.name }}</span>
        <span class="fr-local-media-file-size">{{ formatMediaBytes(selectedFile.size) }}</span>
        <button type="button" class="fr-local-media-btn" data-local-media-action="clear" @click="clearFile">
          {{ t('video.localMedia.clearFile') }}
        </button>
      </div>
    </header>

    <p v-if="!extensionDomSupported" class="fr-local-media-warning" role="status">
      {{ t('video.localMedia.unsupportedBrowser') }}
    </p>

    <div
      v-if="!selectedFile"
      class="fr-local-media-dropzone fr-pattern-dots"
      :class="{'is-dragging': dragging, 'is-reject': dropState === 'drag-reject'}"
      :data-drop-state="dropState"
      data-local-media-dropzone
      @dragenter.prevent="onDragEnter"
      @dragover.prevent="onDragOver"
      @dragleave.prevent="onDragLeave"
      @drop.prevent="onDrop"
    >
      <FrBorderBeam :active="dropState === 'drag-accept'" radius="var(--fr-radius-md, 10px)" />
      <input
        ref="fileInput"
        type="file"
        class="fr-local-media-file-input"
        data-local-media-input
        :accept="LOCAL_MEDIA_ACCEPT_ATTRIBUTE"
        :disabled="!canOperate"
        :aria-label="t('video.localMedia.chooseFile')"
        @change="onFileInputChange"
      />
      <p class="fr-local-media-drop-title">{{ dropState === 'drag-reject' ? t('uiCraft.dropzone.dragReject') : t('video.localMedia.dropHint') }}</p>
      <p class="fr-local-media-drop-formats">{{ t('video.localMedia.formatsHint') }}</p>
      <button
        type="button"
        class="fr-local-media-btn is-primary"
        data-local-media-action="pick"
        :disabled="!canOperate"
        @click="openFilePicker"
      >
        {{ t('video.localMedia.chooseFile') }}
      </button>
    </div>

    <div v-if="selectedFile" class="fr-local-media-workspace">
      <div class="fr-local-media-toolbar">
        <button
          v-if="!busy"
          type="button"
          class="fr-local-media-btn is-primary"
          data-local-media-action="transcribe"
          :disabled="!canOperate"
          @click="startTranscription"
        >
          {{ snapshot.cues.length ? t('video.localMedia.retranscribe') : t('video.localMedia.startTranscribe') }}
        </button>
        <button
          v-else
          type="button"
          class="fr-local-media-btn is-danger"
          data-local-media-action="cancel"
          @click="cancelWork"
        >
          {{ t('video.localMedia.cancel') }}
        </button>

        <button
          v-if="!busy && snapshot.cues.length && snapshot.translatedCount < snapshot.totalCues"
          type="button"
          class="fr-local-media-btn"
          data-local-media-action="translate-pending"
          :disabled="!canOperate"
          @click="retryPendingTranslations"
        >
          {{ translatePendingLabel }}
        </button>

        <div class="fr-local-media-inline-field">
          <span>{{ t('video.localMedia.displayMode') }}</span>
          <div
            ref="displayModeGroup"
            class="fr-local-media-segmented"
            role="radiogroup"
            data-local-media-display-mode
            data-testid="local-media-display-mode"
            :aria-label="t('video.localMedia.displayMode')"
          >
            <button
              v-for="(option, index) in displayModeOptions"
              :key="option.value"
              type="button"
              role="radio"
              class="fr-local-media-segment-btn"
              :class="{'is-active': displayMode === option.value}"
              :data-local-media-mode="option.value"
              :aria-checked="displayMode === option.value"
              :tabindex="displayMode === option.value ? 0 : -1"
              @click="setDisplayMode(option.value)"
              @keydown="onDisplayModeKeydown($event, index)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>
      </div>

      <div v-if="busy || snapshot.phase === 'ready'" class="fr-local-media-status-bar" role="status" data-local-media-status>
        <span>{{ statusText }}</span>
        <progress v-if="busy" class="fr-local-media-progress" :value="Math.round(snapshot.progress * 100)" max="100" />
      </div>

      <div class="fr-local-media-player-stage" :data-media-kind="mediaKind">
        <video
          v-if="mediaKind === 'video'"
          ref="mediaElement"
          class="fr-local-media-video"
          data-local-media-player
          controls
          playsinline
          :src="objectUrl"
          @timeupdate="onTimeUpdate"
          @ended="onMediaEnded"
          @play="onMediaPlay"
        />
        <audio
          v-else
          ref="mediaElement"
          class="fr-local-media-audio"
          data-local-media-player
          controls
          :src="objectUrl"
          @timeupdate="onTimeUpdate"
          @ended="onMediaEnded"
          @play="onMediaPlay"
        />
        <div
          v-if="displayMode !== 'off' && activeCue && (displayMode !== 'translation-only' || Boolean(activeCueTranslation))"
          class="fr-local-media-overlay"
          data-local-media-overlay
        >
          <template v-for="line in overlayOrder" :key="line">
            <p v-if="line === 'original' && displayMode !== 'translation-only'" class="fr-local-media-overlay-source" data-local-media-cue-source>
              {{ activeCue.text }}
            </p>
            <p v-if="line === 'translation' && displayMode !== 'original-only' && activeCueTranslation" class="fr-local-media-overlay-translation" data-local-media-cue-translation>
              {{ activeCueTranslation }}
            </p>
          </template>
        </div>
      </div>

      <div v-if="sentences.length" class="fr-local-media-learning" data-local-media-learning>
        <div class="fr-local-media-learning-bar">
          <strong>{{ t('video.localMedia.sentenceLearning') }}</strong>
          <div class="fr-local-media-learning-controls">
            <button type="button" class="fr-local-media-btn" data-local-media-action="prev-sentence" :disabled="activeSentenceIndex <= 0" @click="stepSentence(-1)">
              {{ t('video.learning.previous') }}
            </button>
            <button type="button" class="fr-local-media-btn" data-local-media-action="replay-sentence" @click="replayActiveSentence">
              {{ t('video.learning.replay') }}
            </button>
            <button type="button" class="fr-local-media-btn" data-local-media-action="next-sentence" :disabled="activeSentenceIndex >= sentences.length - 1" @click="stepSentence(1)">
              {{ t('video.learning.next') }}
            </button>
            <button type="button" class="fr-local-media-btn" :class="{'is-active': playbackAssist === 'loop'}" data-local-media-action="toggle-loop" :aria-pressed="playbackAssist === 'loop'" @click="togglePlaybackAssist('loop')">
              {{ t('video.learning.loop') }}
            </button>
            <button type="button" class="fr-local-media-btn" :class="{'is-active': playbackAssist === 'pause'}" data-local-media-action="toggle-pause" :aria-pressed="playbackAssist === 'pause'" @click="togglePlaybackAssist('pause')">
              {{ t('video.learning.pause') }}
            </button>
          </div>
        </div>

        <ol
          class="fr-local-media-sentence-list"
          data-local-media-sentences
          :style="sentenceListStyle"
          @scroll.passive="onSentenceListScroll"
        >
          <li
            v-for="item in visibleSentenceRows"
            :key="item.sentence.id"
            class="fr-local-media-sentence-item"
            :class="{'is-current': item.index === activeSentenceIndex}"
          >
            <button
              type="button"
              class="fr-local-media-sentence-btn"
              :data-sentence-index="item.index"
              :aria-current="item.index === activeSentenceIndex ? 'true' : undefined"
              @click="selectSentence(item.index)"
            >
              <time class="fr-local-media-time">{{ formatMediaTimestamp(item.sentence.startMs) }}</time>
              <span v-if="displayMode === 'off'" class="fr-local-media-sentence-hidden" data-local-media-sentence-hidden>
                {{ t('video.localMedia.hiddenListeningHint') }}
              </span>
              <span v-else class="fr-local-media-sentence-texts">
                <span class="fr-local-media-sentence-source">{{ item.sentence.text }}</span>
                <span v-if="displayMode !== 'original-only' && item.translation" class="fr-local-media-sentence-translation">{{ item.translation }}</span>
              </span>
            </button>
          </li>
        </ol>

        <div class="fr-local-media-export-bar" data-local-media-export>
          <label class="fr-local-media-inline-field">
            <span>{{ t('video.localMedia.exportMode') }}</span>
            <select :value="exportMode" data-local-media-export-mode :aria-label="t('video.localMedia.exportMode')" @change="onExportModeChange">
              <option value="bilingual">{{ t('video.localMedia.modeBilingual') }}</option>
              <option value="original">{{ t('video.localMedia.modeOriginal') }}</option>
              <option value="translated">{{ t('video.localMedia.modeTranslated') }}</option>
            </select>
          </label>
          <label class="fr-local-media-inline-field">
            <span>{{ t('video.exportFormat') }}</span>
            <select :value="exportFormat" data-local-media-export-format :aria-label="t('video.exportFormat')" @change="onExportFormatChange">
              <option value="srt">SRT</option>
              <option value="vtt">WebVTT</option>
              <option value="md">Markdown</option>
            </select>
          </label>
          <button
            type="button"
            class="fr-local-media-btn"
            data-local-media-action="export"
            :disabled="!canExport"
            @click="exportSubtitles"
          >
            {{ t('video.localMedia.exportAction') }}
          </button>
        </div>
      </div>
    </div>

    <p v-if="errorMessage" class="fr-local-media-error" role="alert" data-local-media-error>{{ errorMessage }}</p>
  </section>
</template>

<script setup lang="ts">
import {computed, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch} from 'vue';
import type {Config, VideoSubtitleDisplayMode} from '@/src/core/config/model';
import type {VideoSubtitleShortcutMenuMode} from '@/src/core/config/videoSubtitleShortcut';
import {useUiI18n} from '@/src/ui/i18n';
import FrBorderBeam from '@/src/ui/components/FrBorderBeam.vue';
import {createDropzoneController, type DropzoneState} from '@/src/ui/fileDropzone';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {translateVideoText, translateVideoTextBatch} from '@/src/services/translation/client';
import {downloadTextFile} from '@/src/shared/dom/downloadTextFile';
import {handleVideoSubtitleModeShortcutKeydown} from '../content/modeShortcut';
import {buildVideoSentenceTimeline, createVideoSentenceTimeIndex} from '../content/sentenceTimeline';
import type {SubtitleExportFormat} from '../content/subtitleExport';
import {normalizeVideoSubtitleDisplayMode} from '../content/ui';
import {
    LOCAL_MEDIA_ACCEPT_ATTRIBUTE,
    formatMediaBytes,
    formatMediaTimestamp,
    validateLocalMediaForStreaming,
    type LocalMediaKind,
} from './mediaValidation';
import type {LocalMediaDecodePorts} from './audioDecoder';
import {
    LocalMediaTranscriptionSession,
    buildLocalMediaExport,
    type LocalMediaCue,
    type LocalMediaExportMode,
    type LocalMediaSessionSnapshot,
} from './transcriptionService';

const props = withDefaults(defineProps<{
    config: Config;
    active?: boolean;
    sendMessage?: (message: unknown) => Promise<unknown>;
    translateText?: (text: string, signal: AbortSignal, sourceLanguage?: string) => Promise<string>;
    translateTextBatch?: (texts: string[], signal: AbortSignal, sourceLanguage?: string) => Promise<string[]>;
    downloadFile?: (filename: string, content: string, mime: string) => void;
    decodePorts?: LocalMediaDecodePorts;
}>(), {
    active: true,
});

const {t} = useUiI18n();
const extensionDomSupported = computed(() => browserCapabilities.extensionDom);
const canOperate = computed(() => props.active && props.config.videoTranslationEnabled && extensionDomSupported.value);

const panelRoot = ref<HTMLElement | null>(null);
const displayModeGroup = ref<HTMLElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const mediaElement = ref<HTMLMediaElement | null>(null);
const dropzone = createDropzoneController({
    accept: LOCAL_MEDIA_ACCEPT_ATTRIBUTE,
    multiple: false,
});
const dropState = ref<DropzoneState>(dropzone.getState());
const dragging = computed(() => dropState.value === 'drag-accept');
const selectedFile = shallowRef<File | null>(null);
const baseName = ref('local-media');
const mediaKind = ref<LocalMediaKind>('video');
const objectUrl = ref('');
const validationError = ref('');
const currentTimeMs = ref(0);
const activeSentenceIndex = ref(0);
const playbackAssist = ref<'off' | 'loop' | 'pause'>('off');
const pausedAtEnd = ref(false);
const lastVisibleDisplayMode = ref<VideoSubtitleDisplayMode>(
    normalizeVideoSubtitleDisplayMode(props.config.videoSubtitleDisplayMode),
);
const displayMode = ref<VideoSubtitleShortcutMenuMode>(
    props.config.videoSubtitleVisible === false ? 'off' : lastVisibleDisplayMode.value,
);
const keepAliveActive = ref(true);
const exportMode = ref<LocalMediaExportMode>('bilingual');
const exportFormat = ref<SubtitleExportFormat>('srt');

const displayModeOptions = computed<readonly {value: VideoSubtitleShortcutMenuMode; label: string}[]>(() => [
    {value: 'bilingual', label: t('video.localMedia.modeBilingual')},
    {value: 'translation-only', label: t('video.localMedia.modeTranslated')},
    {value: 'original-only', label: t('video.localMedia.modeOriginal')},
    {value: 'off', label: t('video.localMedia.modeOff')},
]);

const overlayOrder = computed(() => (
    props.config.videoSubtitleAppearance?.bilingualOrder === 'translation-first'
        ? ['translation', 'original'] as const
        : ['original', 'translation'] as const
));

const snapshot = shallowRef<LocalMediaSessionSnapshot>({
    phase: 'idle',
    progress: 0,
    windowIndex: 0,
    windowCount: 0,
    translatedCount: 0,
    failedTranslationCount: 0,
    totalCues: 0,
    durationMs: 0,
    cues: [],
    error: '',
});
const timelineVersion = ref(0);

const session = new LocalMediaTranscriptionSession({
    send: message => (props.sendMessage ?? sendRuntimeMessage)(message),
    translate: (text, signal, sourceLanguage) => (props.translateText ?? translateVideoText)(text, signal, sourceLanguage),
    translateBatch: props.translateTextBatch
        ? (texts, signal, sourceLanguage) => props.translateTextBatch!(texts, signal, sourceLanguage)
        : props.translateText
            ? undefined
            : (texts, signal, sourceLanguage) => translateVideoTextBatch(texts, signal, sourceLanguage),
    getModel: () => props.config.videoLocalModel,
    getSourceLanguage: () => props.config.videoSourceLanguage || 'auto',
    getTargetLanguage: () => props.config.to,
    getProvider: () => props.config.videoTranscriptionProvider,
    getNativeBaseUrl: () => props.config.videoNativeAsrBaseUrl,
    getTranslationService: () => props.config.videoService || props.config.service,
    decode: props.decodePorts,
    onUpdate: next => {
        snapshot.value = next;
        timelineVersion.value += 1;
    },
});

const busy = computed(() => ['checking', 'decoding', 'transcribing', 'translating'].includes(snapshot.value.phase));
const errorMessage = computed(() => validationError.value || snapshot.value.error);
const translatePendingLabel = computed(() => (
    snapshot.value.translatedCount === 0 && snapshot.value.failedTranslationCount === 0
        ? t('video.localMedia.translateNow')
        : t('video.localMedia.retryTranslations')
));
const shortcutListening = computed(() => (
    keepAliveActive.value
    && canOperate.value
    && Boolean(selectedFile.value)
    && props.config.videoSubtitleModeHotkeyEnabled === true
));

const statusText = computed(() => {
    const state = snapshot.value;
    if (state.phase === 'checking') return t('video.localMedia.phaseChecking');
    if (state.phase === 'decoding') return t('video.localMedia.phaseDecoding');
    if (state.phase === 'transcribing') {
        return t('video.localMedia.phaseTranscribing', {
            current: state.windowIndex,
            total: Math.max(1, state.windowCount),
        });
    }
    if (state.phase === 'translating') {
        return t('video.localMedia.phaseTranslating', {
            current: state.translatedCount + state.failedTranslationCount,
            total: Math.max(1, state.totalCues),
        });
    }
    return t('video.localMedia.phaseReady', {count: state.totalCues});
});

const VIRTUAL_ITEM_HEIGHT_PX = 56;
const VIRTUAL_VIEWPORT_HEIGHT_PX = 240;
const VIRTUAL_OVERSCAN = 6;
const VIRTUALIZE_THRESHOLD = 40;

function findCueAtTime(cues: readonly LocalMediaCue[], timeMs: number): LocalMediaCue | null {
    let low = 0;
    let high = cues.length - 1;
    let candidate = -1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (cues[mid].startMs <= timeMs) {
            candidate = mid;
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    if (candidate < 0) return null;
    const cue = cues[candidate];
    return timeMs < cue.startMs + cue.durationMs ? cue : null;
}

function cueTimelineKey(cues: readonly LocalMediaCue[]): string {
    return cues.map(cue => `${cue.startMs}\u001e${cue.durationMs}\u001e${cue.text}`).join('\u001f');
}

const activeCue = computed(() => {
    void timelineVersion.value;
    return findCueAtTime(snapshot.value.cues, currentTimeMs.value);
});

const activeCueTranslation = computed(() => {
    const cue = activeCue.value;
    if (!cue?.translation) return '';
    return displayMode.value === 'bilingual' && cue.translation === cue.text ? '' : cue.translation;
});

let lastTimelineKey = '';
const sentences = shallowRef<ReturnType<typeof buildVideoSentenceTimeline>>([]);
const sentenceIndex = shallowRef(createVideoSentenceTimeIndex([]));

watch([snapshot, timelineVersion], ([nextSnapshot]) => {
    const nextCues = nextSnapshot.cues;
    const nextKey = cueTimelineKey(nextCues);
    if (nextKey === lastTimelineKey) return;
    lastTimelineKey = nextKey;
    const nextSentences = buildVideoSentenceTimeline(nextCues);
    sentences.value = nextSentences;
    sentenceIndex.value = createVideoSentenceTimeIndex(nextSentences);
    if (activeSentenceIndex.value >= nextSentences.length) activeSentenceIndex.value = 0;
}, {flush: 'sync'});

const scrollTop = ref(0);
let scrollFrameId: number | null = null;

function cancelScrollFrame(): void {
    if (scrollFrameId !== null) {
        cancelAnimationFrame(scrollFrameId);
        scrollFrameId = null;
    }
}

function onSentenceListScroll(event: Event): void {
    const target = event.currentTarget as HTMLElement;
    if (scrollFrameId !== null) return;
    scrollFrameId = requestAnimationFrame(() => {
        scrollFrameId = null;
        scrollTop.value = target.scrollTop;
    });
}

const virtualWindow = computed(() => {
    const total = sentences.value.length;
    if (total <= VIRTUALIZE_THRESHOLD) {
        return {start: 0, end: total, topPaddingPx: 0, bottomPaddingPx: 0};
    }
    const visibleCount = Math.ceil(VIRTUAL_VIEWPORT_HEIGHT_PX / VIRTUAL_ITEM_HEIGHT_PX) + VIRTUAL_OVERSCAN * 2;
    const start = Math.max(0, Math.min(total - visibleCount, Math.floor(scrollTop.value / VIRTUAL_ITEM_HEIGHT_PX) - VIRTUAL_OVERSCAN));
    const end = Math.min(total, start + visibleCount);
    return {
        start,
        end,
        topPaddingPx: start * VIRTUAL_ITEM_HEIGHT_PX,
        bottomPaddingPx: (total - end) * VIRTUAL_ITEM_HEIGHT_PX,
    };
});

const sentenceListStyle = computed(() => (
    virtualWindow.value.topPaddingPx > 0 || virtualWindow.value.bottomPaddingPx > 0
        ? `padding-top:${virtualWindow.value.topPaddingPx}px;padding-bottom:${virtualWindow.value.bottomPaddingPx}px`
        : undefined
));

const visibleSentenceRows = computed(() => {
    void timelineVersion.value;
    const list = sentences.value;
    const cues = snapshot.value.cues;
    const {start, end} = virtualWindow.value;
    const rows: Array<{index: number; sentence: typeof list[number]; translation: string}> = [];
    for (let index = start; index < end; index += 1) {
        const sentence = list[index];
        const translatedParts: string[] = [];
        for (const cueIndex of sentence.cueIndices) {
            const translated = cues[cueIndex].translation?.trim();
            if (translated) translatedParts.push(translated);
        }
        rows.push({
            index,
            sentence,
            translation: translatedParts.join(' '),
        });
    }
    return rows;
});

const canExport = computed(() => {
    if (busy.value || snapshot.value.cues.length === 0) return false;
    if (exportMode.value === 'translated') return snapshot.value.translatedCount > 0;
    return true;
});

function revokeCurrentUrl(): void {
    if (objectUrl.value) {
        URL.revokeObjectURL(objectUrl.value);
        objectUrl.value = '';
    }
}

function openFilePicker(): void {
    fileInput.value?.click();
}

function loadFile(file: File): void {
    validationError.value = '';
    const check = validateLocalMediaForStreaming(file);
    if (!check.ok) {
        validationError.value = check.code === 'empty'
            ? t('video.localMedia.errorEmpty')
            : t('video.localMedia.errorUnsupported');
        return;
    }
    session.reset({clearCheckpoint: false});
    revokeCurrentUrl();
    selectedFile.value = file;
    baseName.value = check.baseName;
    mediaKind.value = check.kind;
    objectUrl.value = URL.createObjectURL(file);
    currentTimeMs.value = 0;
    activeSentenceIndex.value = 0;
    scrollTop.value = 0;
    cancelScrollFrame();
    playbackAssist.value = 'off';
    pausedAtEnd.value = false;
}

function onFileInputChange(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) loadFile(file);
}

function onDragEnter(event: DragEvent): void {
    if (!canOperate.value) return;
    const next = dropzone.handleDragEnter(event);
    dropState.value = event.dataTransfer ? next : 'drag-accept';
}

function onDragOver(event: DragEvent): void {
    if (!canOperate.value) return;
    const next = dropzone.handleDragOver(event);
    dropState.value = event.dataTransfer ? next : 'drag-accept';
}

function onDragLeave(event: DragEvent): void {
    const currentTarget = event.currentTarget as HTMLElement | null;
    const relatedTarget = event.relatedTarget as Node | null;
    const stayedInside = Boolean(
        currentTarget && relatedTarget && typeof currentTarget.contains === 'function' && currentTarget.contains(relatedTarget),
    );
    const next = dropzone.handleDragLeave();
    if (stayedInside) return;
    dropState.value = next;
}

function onDrop(event: DragEvent): void {
    dropzone.reset();
    dropState.value = dropzone.getState();
    if (!canOperate.value) return;
    const file = event.dataTransfer?.files?.[0];
    if (file) loadFile(file);
}

function clearFile(): void {
    session.reset();
    revokeCurrentUrl();
    selectedFile.value = null;
    validationError.value = '';
    currentTimeMs.value = 0;
    activeSentenceIndex.value = 0;
    scrollTop.value = 0;
    cancelScrollFrame();
    playbackAssist.value = 'off';
    pausedAtEnd.value = false;
}

function setDisplayMode(nextMode: VideoSubtitleShortcutMenuMode): void {
    const previousMode = displayMode.value;
    displayMode.value = nextMode;
    if (nextMode !== 'off') lastVisibleDisplayMode.value = nextMode;
    if (
        (previousMode === 'original-only' || previousMode === 'off')
        && (nextMode === 'bilingual' || nextMode === 'translation-only')
        && canOperate.value
        && !busy.value
        && snapshot.value.cues.length > 0
        && snapshot.value.translatedCount + snapshot.value.failedTranslationCount < snapshot.value.totalCues
    ) {
        void session.translatePending();
    }
}

function onDisplayModeKeydown(event: KeyboardEvent, index: number): void {
    const options = displayModeOptions.value;
    let nextIndex: number;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        nextIndex = (index + 1) % options.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        nextIndex = (index - 1 + options.length) % options.length;
    } else if (event.key === 'Home') {
        nextIndex = 0;
    } else if (event.key === 'End') {
        nextIndex = options.length - 1;
    } else {
        return;
    }
    event.preventDefault();
    const nextOption = options[nextIndex];
    setDisplayMode(nextOption.value);
    displayModeGroup.value!.querySelector<HTMLButtonElement>(`[data-local-media-mode="${nextOption.value}"]`)!.focus();
}

function isShortcutContextActive(): boolean {
    const root = panelRoot.value!;
    if (!root.isConnected || root.closest('details:not([open])')) return false;
    return !document.querySelector('[aria-modal="true"]');
}

function onShortcutKeydown(event: KeyboardEvent): void {
    handleVideoSubtitleModeShortcutKeydown(event, {
        document,
        config: {
            videoSubtitleModeHotkeyEnabled: props.config.videoSubtitleModeHotkeyEnabled,
            videoSubtitleModeHotkey: props.config.videoSubtitleModeHotkey,
            customVideoSubtitleModeHotkey: props.config.customVideoSubtitleModeHotkey,
            videoSubtitleModeHotkeyAction: props.config.videoSubtitleModeHotkeyAction,
            videoSubtitleDisplayMode: lastVisibleDisplayMode.value,
        },
        isActive: () => isShortcutContextActive(),
        isVisible: () => displayMode.value !== 'off',
        applyMode: mode => setDisplayMode(mode),
    });
}

let shortcutListenerAttached = false;
function syncShortcutListener(listening: boolean): void {
    if (listening === shortcutListenerAttached) return;
    shortcutListenerAttached = listening;
    if (listening) window.addEventListener('keydown', onShortcutKeydown, true);
    else window.removeEventListener('keydown', onShortcutKeydown, true);
}

function onExportModeChange(event: Event): void {
    exportMode.value = (event.target as HTMLSelectElement).value as LocalMediaExportMode;
}

function onExportFormatChange(event: Event): void {
    exportFormat.value = (event.target as HTMLSelectElement).value as SubtitleExportFormat;
}

function suspendActiveWork(): void {
    mediaElement.value?.pause?.();
    if (busy.value) session.cancel();
}

function startTranscription(): void {
    if (!canOperate.value) return;
    validationError.value = '';
    activeSentenceIndex.value = 0;
    playbackAssist.value = 'off';
    pausedAtEnd.value = false;
    void session.transcribe(selectedFile.value!, () => displayMode.value !== 'original-only' && displayMode.value !== 'off');
}

function cancelWork(): void {
    session.cancel();
}

function retryPendingTranslations(): void {
    if (!canOperate.value) return;
    void session.translatePending();
}

function seekToSentence(index: number): void {
    const target = sentences.value[index];
    const media = mediaElement.value!;
    pausedAtEnd.value = false;
    media.currentTime = target.startMs / 1000;
    currentTimeMs.value = target.startMs;
    void media.play?.().catch(() => undefined);
}

function selectSentence(index: number): void {
    if (index < 0 || index >= sentences.value.length) return;
    activeSentenceIndex.value = index;
    seekToSentence(index);
}

function stepSentence(delta: number): void {
    selectSentence(activeSentenceIndex.value + delta);
}

function replayActiveSentence(): void {
    selectSentence(activeSentenceIndex.value);
}

function togglePlaybackAssist(mode: 'loop' | 'pause'): void {
    playbackAssist.value = playbackAssist.value === mode ? 'off' : mode;
    pausedAtEnd.value = false;
}

function onMediaPlay(): void {
    if (pausedAtEnd.value) {
        pausedAtEnd.value = false;
        playbackAssist.value = 'off';
    }
}

function onMediaEnded(event: Event): void {
    const media = event.currentTarget as HTMLMediaElement;
    const current = sentences.value[activeSentenceIndex.value];
    if (!current) return;
    if (playbackAssist.value === 'loop') {
        pausedAtEnd.value = false;
        media.currentTime = current.startMs / 1000;
        currentTimeMs.value = current.startMs;
        void media.play?.().catch(() => undefined);
    } else if (playbackAssist.value === 'pause') {
        pausedAtEnd.value = true;
    }
}

function onTimeUpdate(event: Event): void {
    const media = event.currentTarget as HTMLMediaElement;
    const ms = Math.max(0, media.currentTime * 1000);
    currentTimeMs.value = ms;

    const current = sentences.value[activeSentenceIndex.value];
    if (current && playbackAssist.value !== 'off' && !pausedAtEnd.value && ms >= current.endMs) {
        if (playbackAssist.value === 'loop') {
            media.currentTime = current.startMs / 1000;
            currentTimeMs.value = current.startMs;
            void media.play?.().catch(() => undefined);
            return;
        }
        pausedAtEnd.value = true;
        media.pause?.();
        return;
    }

    if (playbackAssist.value === 'off') {
        const matchedIndex = sentenceIndex.value.findIndexAtTime(ms);
        if (matchedIndex >= 0) activeSentenceIndex.value = matchedIndex;
    }
}

function exportSubtitles(): void {
    if (!canExport.value) return;
    const output = buildLocalMediaExport(baseName.value, snapshot.value.cues, exportMode.value, exportFormat.value);
    (props.downloadFile ?? downloadTextFile)(output.filename, output.text, output.mime);
}

watch(canOperate, allowed => {
    if (!allowed) suspendActiveWork();
});

watch(shortcutListening, listening => {
    syncShortcutListener(listening);
}, {immediate: true, flush: 'sync'});

onActivated(() => {
    keepAliveActive.value = true;
});

onDeactivated(() => {
    keepAliveActive.value = false;
    suspendActiveWork();
});

onBeforeUnmount(() => {
    cancelScrollFrame();
    syncShortcutListener(false);
    session.destroy();
    revokeCurrentUrl();
});
</script>

<style scoped>
.fr-local-media-studio {
  margin-top: var(--fr-space-4, 16px);
  padding: var(--fr-space-4, 16px);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3, 12px);
}
.fr-local-media-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.fr-local-media-header h3 {
  margin: 0;
  color: var(--fr-color-ink);
  font-size: var(--fr-text-lg, 15px);
  font-weight: 600;
}
.fr-local-media-subtitle {
  margin: 4px 0 0;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
}
.fr-local-media-file-meta {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2, 8px);
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
}
.fr-local-media-file-name {
  color: var(--fr-color-ink);
  font-weight: 600;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fr-local-media-file-size {
  font-variant-numeric: tabular-nums;
}
.fr-local-media-dropzone {
  position: relative;
  border: 1.5px dashed var(--fr-color-line-strong);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-color-surface);
  padding: var(--fr-space-5, 20px);
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--fr-space-2, 8px);
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.fr-local-media-dropzone.is-dragging {
  border-color: var(--fr-color-brand);
  background: var(--fr-color-brand-soft);
}
.fr-local-media-dropzone.is-reject {
  border-color: var(--fr-danger);
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}
.fr-local-media-file-input {
  display: none;
}
.fr-local-media-drop-title {
  margin: 0;
  color: var(--fr-color-ink);
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
}
.fr-local-media-drop-formats {
  margin: 0;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
}
.fr-local-media-workspace {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3, 12px);
}
.fr-local-media-toolbar,
.fr-local-media-learning-bar,
.fr-local-media-learning-controls,
.fr-local-media-export-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--fr-space-2, 8px);
}
.fr-local-media-learning-bar {
  justify-content: space-between;
}
.fr-local-media-inline-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
}
.fr-local-media-inline-field select {
  padding: 5px 8px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
}
.fr-local-media-segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--fr-radius-sm, 8px);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
}
.fr-local-media-segment-btn {
  padding: 4px 8px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: var(--fr-color-muted);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.fr-local-media-segment-btn:hover {
  color: var(--fr-color-ink);
  background: var(--fr-color-surface-hover);
}
.fr-local-media-segment-btn.is-active {
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
}
.fr-local-media-btn {
  padding: 6px 12px;
  border-radius: var(--fr-radius-sm, 8px);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.fr-local-media-btn:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong);
  background: var(--fr-color-surface-hover);
}
.fr-local-media-btn:active:not(:disabled) {
  transform: scale(0.985);
}
.fr-local-media-btn.is-primary {
  background: var(--fr-color-brand-action);
  border-color: var(--fr-color-brand-action);
  color: var(--fr-on-brand);
  font-weight: 600;
}
.fr-local-media-btn.is-primary:hover:not(:disabled) {
  background: var(--fr-color-brand-action-hover);
  border-color: var(--fr-color-brand-action-hover);
}
.fr-local-media-btn.is-danger {
  background: var(--fr-danger-soft);
  border-color: color-mix(in srgb, var(--fr-danger) 38%, var(--fr-color-line));
  color: var(--fr-danger);
  font-weight: 600;
}
.fr-local-media-btn.is-active {
  border-color: var(--fr-color-brand);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
}
.fr-local-media-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.fr-local-media-btn:focus-visible,
.fr-local-media-segment-btn:focus-visible,
.fr-local-media-sentence-btn:focus-visible,
.fr-local-media-inline-field select:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color);
  outline-offset: 2px;
}
.fr-local-media-status-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
}
.fr-local-media-progress {
  width: 180px;
  height: 8px;
  accent-color: var(--fr-color-brand);
}
.fr-local-media-player-stage {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2, 8px);
}
.fr-local-media-video,
.fr-local-media-audio {
  width: 100%;
  border-radius: var(--fr-radius-sm, 8px);
  background: rgb(20, 23, 28);
}
.fr-local-media-audio {
  background: transparent;
}
.fr-local-media-overlay {
  padding: 10px 14px;
  border-radius: var(--fr-radius-sm, 8px);
  background: rgba(20, 23, 28, 0.88);
  color: var(--fr-on-brand);
  text-align: center;
}
.fr-local-media-overlay-source {
  margin: 0;
  font-size: var(--fr-text-md, 14px);
}
.fr-local-media-overlay-translation {
  margin: 4px 0 0;
  font-size: var(--fr-text-md, 14px);
  color: var(--fluent-read-video-subtitle-translation-color, rgb(255, 228, 92));
}
.fr-local-media-sentence-list {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  max-height: 240px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fr-local-media-sentence-item {
  content-visibility: auto;
  contain-intrinsic-size: auto 48px;
}
.fr-local-media-sentence-item.is-current .fr-local-media-sentence-btn {
  border-color: var(--fr-color-brand);
  background: var(--fr-color-brand-soft);
}
.fr-local-media-sentence-btn {
  width: 100%;
  text-align: left;
  padding: 8px 10px;
  border-radius: var(--fr-radius-sm, 8px);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  display: flex;
  gap: 10px;
  align-items: flex-start;
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.fr-local-media-sentence-btn:hover {
  border-color: var(--fr-color-line-strong);
  background: var(--fr-color-surface-hover);
}
.fr-local-media-time {
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs, 11px);
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
}
.fr-local-media-sentence-texts {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: var(--fr-text-base, 13px);
}
.fr-local-media-sentence-translation {
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
}
.fr-local-media-sentence-hidden {
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm, 12px);
  font-style: italic;
}
.fr-local-media-warning,
.fr-local-media-error {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  color: var(--fr-danger);
}
@media (prefers-reduced-motion: reduce) {
  .fr-local-media-dropzone,
  .fr-local-media-segment-btn,
  .fr-local-media-btn,
  .fr-local-media-sentence-btn {
    transition: none;
  }
}
:root[data-reduced-motion="true"] :is(.fr-local-media-dropzone, .fr-local-media-segment-btn, .fr-local-media-btn, .fr-local-media-sentence-btn) {
  transition: none;
}
</style>
