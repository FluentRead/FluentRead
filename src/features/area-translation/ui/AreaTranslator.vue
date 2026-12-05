<!--
 * @file src/features/area-translation/ui/AreaTranslator.vue
 * 文件职责：提供独立圈选阅读工具，按配置的快捷键（默认 Shift+Z）进入选区模式，松开鼠标后以统一澄明阅读浮卡展示可拖动、可核对、可复制的译文与按需展开的原文、原图和说明。
 * 主要内容：选区遮罩支持实时尺寸标签、主题自适应浮标提示及右键/Esc 取消；结果卡片统一单行拖拽顶栏、图标化操作与底部服务信息/按需切换栏（识别原文、选区原图、识别说明），复制采用图标态反馈避免布局跳动；失败态按语言包、截图、无文字、服务配置和普通失败展示单一主操作与同行次级图标按钮，原始错误默认收起；自动定位在下方空间不足时向上翻转并限高，防止挤压或遮挡；尚未确认的圈选与文字/局部选择共享指针会话互斥；由可信快捷键或右键命令按需挂载，所有页面监听、计时器、异步状态与临时截图在关闭或卸载时清理。
 * 模块边界：组件只调用圈选客户端和共享展示组件，不执行 OCR 或网络请求；截图权限归后台，像素只在封闭 Shadow UI 展示，不读写本地存储。
 -->
<template>
  <div v-ui-i18n v-show="phase !== 'idle'" class="fr-area-translator-root" :class="{'fr-area-dark': isDarkTheme}" @pointerdown.stop>
    <div v-if="isSelecting" class="fr-area-selecting" aria-label="拖拽选择翻译区域">
      <div class="fr-area-hint" role="status" data-i18n-ignore>
        <UiIcon name="scan" :size="14" class="fr-area-hint-icon" />
        <span>{{ hintParts.before }}<kbd v-if="hintParts.key" class="fr-area-kbd">{{ hintParts.key }}</kbd>{{ hintParts.after }}</span>
      </div>
      <div v-if="selectionRect" class="fr-area-selection" :style="areaStyle(selectionRect)" aria-hidden="true">
        <span v-if="selectionRect.width >= 76 && selectionRect.height >= 32" class="fr-area-size-chip" data-i18n-ignore>{{ Math.round(selectionRect.width) }} × {{ Math.round(selectionRect.height) }}</span>
      </div>
    </div>
    <section
      v-else-if="activeRect && !capturePending"
      ref="panelElement"
      class="fr-area-panel"
      :class="{'fr-area-panel--animated': animationsEnabled, 'fr-area-error': phase === 'error'}"
      :data-placement="panelLayout?.placement"
      :style="panelLayout?.style"
      role="dialog"
      :aria-label="translateLegacy('圈选翻译结果')"
      @wheel.stop
    >
      <header class="fr-area-toolbar" @pointerdown="beginPanelDrag" @lostpointercapture="stopPanelDrag">
        <div class="fr-area-brand">
          <span class="fr-area-brand-badge" aria-hidden="true"><UiIcon name="scan" :size="13" /></span>
          <strong class="fr-area-title">圈选翻译</strong>
          <span v-if="result" class="fr-area-mode-chip" :title="modeChipTitle" data-i18n-ignore>{{ t(result.recognitionMethod === 'vision' ? 'area.result.vision' : 'area.result.ocr') }}<template v-if="result.mode === 'ai'"> + AI</template></span>
        </div>
        <div class="fr-area-toolbar-actions">
          <template v-if="phase === 'translated'">
            <button class="fr-area-icon-btn" type="button" data-i18n-ignore :title="translateLegacy('重新圈选')" :aria-label="translateLegacy('重新圈选')" @click="beginSelection"><UiIcon name="scan" :size="15" /><span class="fr-sr-only">{{ translateLegacy('重新圈选') }}</span></button>
            <button class="fr-area-icon-btn" type="button" data-i18n-ignore :title="translateLegacy('重新翻译')" :aria-label="translateLegacy('重新翻译')" @click="retryTranslation"><UiIcon name="refresh" :size="15" /><span class="fr-sr-only">{{ translateLegacy('重新翻译') }}</span></button>
            <button class="fr-area-icon-btn" type="button" data-i18n-ignore :title="translateLegacy('圈选设置')" :aria-label="translateLegacy('圈选设置')" @click="openSettings"><UiIcon name="sliders" :size="15" /><span class="fr-sr-only">{{ translateLegacy('圈选设置') }}</span></button>
            <span class="fr-area-toolbar-divider" aria-hidden="true" />
          </template>
          <button class="fr-area-icon-btn fr-area-close-btn" type="button" data-i18n-ignore :aria-label="translateLegacy('关闭圈选翻译结果')" :title="translateLegacy('关闭')" @click="clearResult"><UiIcon name="close" :size="15" /></button>
        </div>
      </header>

      <div v-if="phase === 'loading'" class="fr-area-loading" role="status" aria-live="polite">
        <div class="fr-area-loading-row">
          <span class="fr-area-spinner" :class="{'fr-area-static': !animationsEnabled}" aria-hidden="true" />
          <span class="fr-area-loading-text">{{ preparingLanguages ? '下载中…' : progressStage === 'translating' ? '正在翻译选区文字…' : progressStage === 'preparing' || progressStage === 'initializing' ? '首次准备中…' : '正在识别选区文字…' }}</span>
          <button class="fr-area-ghost-btn" type="button" @click="clearResult">取消</button>
        </div>
        <DownloadProgress v-if="preparingLanguages" class="fr-area-download" detail="percent" :progress="languagePercent === undefined ? undefined : {loaded: languagePercent, total: 100}" :label="translateLegacy('下载中…')" />
      </div>

      <div v-else-if="phase === 'error'" class="fr-area-error-body">
        <div class="fr-area-error-header">
          <span class="fr-area-error-badge" aria-hidden="true"><UiIcon name="alert-circle" :size="17" /></span>
          <div class="fr-area-error-copy" role="alert" data-i18n-ignore>
            <h3>{{ t(`area.error.${errorRecovery}.title`) }}</h3>
            <p>{{ t(`area.error.${errorRecovery}.hint`) }}</p>
          </div>
        </div>
        <div class="fr-area-recovery-actions">
          <button class="fr-area-primary" type="button" :data-recovery="errorRecovery" @click="recoverTranslation"><UiIcon :name="primaryRecoveryIcon" :size="14" /><span data-i18n-ignore>{{ primaryRecoveryLabel }}</span></button>
          <div class="fr-area-recovery-secondary">
            <button v-if="errorRecovery !== 'empty'" class="fr-area-secondary-icon" type="button" title="重新圈选" aria-label="重新圈选" @click="beginSelection"><UiIcon name="scan" :size="15" /><span class="fr-sr-only">重新圈选</span></button>
            <button v-if="errorRecovery === 'empty' || errorRecovery === 'settings' || errorRecovery === 'languages'" class="fr-area-secondary-icon" type="button" title="重试" aria-label="重试" @click="retryTranslation"><UiIcon name="refresh" :size="15" /><span class="fr-sr-only">重试</span></button>
            <button v-if="errorRecovery !== 'settings'" class="fr-area-secondary-icon" type="button" title="圈选设置" aria-label="圈选设置" @click="openSettings"><UiIcon name="sliders" :size="15" /><span class="fr-sr-only">圈选设置</span></button>
          </div>
        </div>
        <details class="fr-area-error-details">
          <summary><UiIcon name="chevron-down" :size="13" class="fr-area-details-chevron" /><span data-i18n-ignore>{{ t('area.error.details') }}</span></summary>
          <p data-i18n-ignore>{{ errorMessage }}</p>
        </details>
      </div>

      <template v-else-if="result">
        <div class="fr-area-content">
          <section v-if="hasDistinctResult" class="fr-area-hero">
            <p data-i18n-ignore class="fr-area-translation" dir="auto">{{ result.translatedText }}</p>
            <button
              class="fr-area-copy-btn"
              :class="{'is-copied': copiedKind === 'translation'}"
              data-copy-kind="translation"
              data-i18n-ignore
              type="button"
              :title="copiedKind === 'translation' ? translateLegacy('已复制') : translateLegacy('复制译文')"
              :aria-label="copiedKind === 'translation' ? translateLegacy('已复制') : translateLegacy('复制译文')"
              @click="copyText(result.translatedText, 'translation')"
            ><UiIcon :name="copiedKind === 'translation' ? 'check' : 'copy'" :size="14" /><span class="fr-sr-only">{{ copiedKind === 'translation' ? translateLegacy('已复制') : translateLegacy('复制译文') }}</span></button>
          </section>

          <section v-if="showSource" class="fr-area-subcard fr-area-source-card">
            <div class="fr-area-subcard-head">
              <span class="fr-area-subcard-label">识别原文</span>
              <button
                class="fr-area-copy-btn fr-area-copy-btn--sm"
                :class="{'is-copied': copiedKind === 'source'}"
                data-copy-kind="source"
                data-i18n-ignore
                type="button"
                :title="copiedKind === 'source' ? translateLegacy('已复制') : translateLegacy('复制原文')"
                :aria-label="copiedKind === 'source' ? translateLegacy('已复制') : translateLegacy('复制原文')"
                @click="copyText(result.sourceText, 'source')"
              ><UiIcon :name="copiedKind === 'source' ? 'check' : 'copy'" :size="13" /><span class="fr-sr-only">{{ copiedKind === 'source' ? translateLegacy('已复制') : translateLegacy('复制原文') }}</span></button>
            </div>
            <p data-i18n-ignore class="fr-area-source-text" dir="auto">{{ result.sourceText }}</p>
            <div v-if="result.correctedText && result.correctedText !== result.sourceText" class="fr-area-corrected">
              <div class="fr-area-corrected-head">
                <span class="fr-area-subcard-label">AI 校对文</span>
                <span class="fr-area-corrected-hint">AI 根据文字上下文校对，请与识别原文核对。</span>
              </div>
              <p data-i18n-ignore class="fr-area-source-text" dir="auto">{{ result.correctedText }}</p>
            </div>
          </section>

          <section v-if="showImage" class="fr-area-subcard fr-area-image-card">
            <div class="fr-area-subcard-head">
              <span class="fr-area-subcard-label">选区原图</span>
            </div>
            <div class="fr-area-image-frame">
              <img :src="result.image" alt="选区原图" draggable="false" />
            </div>
          </section>

          <section v-if="showNote" class="fr-area-subcard fr-area-note-card">
            <p v-if="result.recognitionFallback" class="fr-area-note fr-area-note--warn" role="note" data-i18n-ignore>{{ t(result.recognitionFallback === 'unknown' ? 'area.result.fallbackUnknown' : 'area.result.fallbackUnsupported') }}</p>
            <p v-if="result.recognitionMethod === 'vision'" class="fr-area-note" role="note" data-i18n-ignore>{{ t('area.result.visionNote') }}</p>
            <p v-else class="fr-area-note" role="note">{{ result.mode === 'ai' ? 'AI 仅处理识别文字，无法找回图片中的漏字；请核对名称和数字。' : '本地识别可能遗漏模糊、手写或复杂排版的文字，翻译质量也会受影响。' }}</p>
          </section>
        </div>

        <footer class="fr-area-footer">
          <div class="fr-area-provider" :title="providerFullLabel" data-i18n-ignore>
            <ServiceIcon :service="result.service" :label="providerDisplayName" size="small" />
            <span class="fr-area-provider-text">{{ providerFullLabel }}</span>
          </div>
          <div class="fr-area-toggles" role="group" data-i18n-ignore :aria-label="translateLegacy('圈选翻译结果')">
            <button
              class="fr-area-toggle-btn"
              type="button"
              data-area-toggle="source"
              data-i18n-ignore
              :disabled="!hasDistinctResult"
              :aria-pressed="showSource"
              :title="translateLegacy('识别原文')"
              :aria-label="translateLegacy('识别原文')"
              @click="toggleSource"
            ><UiIcon name="file-text" :size="14" /><span class="fr-sr-only">{{ translateLegacy('识别原文') }}</span></button>
            <button
              class="fr-area-toggle-btn"
              type="button"
              data-area-toggle="image"
              data-i18n-ignore
              :aria-pressed="showImage"
              :title="translateLegacy('查看选区原图')"
              :aria-label="translateLegacy('查看选区原图')"
              @click="showImage = !showImage"
            ><UiIcon name="image" :size="14" /><span class="fr-sr-only">{{ translateLegacy('选区原图') }}</span></button>
            <button
              class="fr-area-toggle-btn"
              :class="{'has-dot': Boolean(result.recognitionFallback)}"
              type="button"
              data-area-toggle="note"
              data-i18n-ignore
              :aria-pressed="showNote"
              :title="noteSummaryTitle"
              :aria-label="noteSummaryTitle"
              @click="showNote = !showNote"
            ><UiIcon name="info" :size="14" /><span v-if="result.recognitionFallback" class="fr-area-note-dot" aria-hidden="true" /><span class="fr-sr-only">{{ noteSummaryTitle }}</span></button>
          </div>
        </footer>
      </template>

      <p v-if="feedback" class="fr-area-feedback" role="status" aria-live="polite">{{ feedback }}</p>
    </section>
  </div>
</template>

<script setup lang="ts">
import {claimPointerSelectionSession} from '@/src/shared/dom/pointerSelectionSession';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import browser from 'webextension-polyfill';
import { config, subscribeConfig } from '@/src/services/config/store';
import { isCustomOpenAIProviderId } from '@/src/core/config/customOpenAI';
import { useUiI18n } from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue';
import {serializeTranslationError} from '@/src/services/translation/errors';
import { captureVisibleAreaInExtension, translateCapturedAreaInExtension, type AreaTranslationResult } from '@/src/features/area-translation/services/client';
import { isUsableAreaRect, normalizeAreaRect, type AreaPoint, type AreaRect, type AreaTranslationSelection } from '@/src/features/area-translation/core';
import {prepareImageOcrLanguages} from '@/src/features/image-translation/public';
import DownloadProgress from '@/src/ui/components/DownloadProgress.vue';
import type { ImageTranslationStage } from '@/src/features/image-translation/protocol';

const PANEL_MARGIN = 12;
const PANEL_GAP = 10;
const PANEL_MAX_WIDTH = 440;
const PANEL_MAX_HEIGHT = 520;
const PANEL_PREFER_BELOW = 280;
const PANEL_MIN_SIDE_SPACE = 200;
const PANEL_MIN_DRAG_HEIGHT = 200;
const COPY_FEEDBACK_MS = 2200;

const {t, translateLegacy} = useUiI18n();
type AreaPhase = 'idle' | 'selecting' | 'loading' | 'translated' | 'error';
type AreaPlacement = 'below' | 'above' | 'clamped';
const phase = ref<AreaPhase>('idle');
const selectionRect = ref<AreaRect | null>(null);
const activeRect = ref<AreaRect | null>(null);
const panelElement = ref<HTMLElement | null>(null);
const panelPosition = ref<AreaPoint | null>(null);
const viewport = ref({width: window.innerWidth, height: window.innerHeight});
let panelDrag: {pointerId: number; x: number; y: number; left: number; top: number; handle: HTMLElement} | null = null;

const showSource = ref(false);
const showImage = ref(false);
const showNote = ref(false);
const copiedKind = ref<'translation' | 'source' | null>(null);
let copyTimer: ReturnType<typeof setTimeout> | undefined;
let suppressNextContextmenu = false;

function stopPanelDrag(): void {
  const drag = panelDrag;
  panelDrag = null;
  if (drag?.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId);
}
function beginPanelDrag(event: PointerEvent): void {
  if (!event.isTrusted || event.button !== 0 || panelDrag || !panelElement.value
    || (event.target as Element).closest('button, a, input, select, textarea')) return;
  const handle = event.currentTarget as HTMLElement;
  const rect = panelElement.value.getBoundingClientRect();
  event.preventDefault();
  event.stopPropagation();
  handle.setPointerCapture(event.pointerId);
  panelDrag = {pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, handle};
}

const result = ref<AreaTranslationResult | null>(null);
const errorMessage = ref('');
const needsLanguages = ref(false);
const errorRecovery = computed(() => {
  const message = errorMessage.value;
  if (needsLanguages.value) return 'languages';
  if (!capturedImage) return 'capture';
  if (/^(没有识别到(?:圈选区域|图片)文字|未识别到文字|视觉圈选识别未返回有效文字)$/u.test(message)) return 'empty';
  const kind = serializeTranslationError(message).kind;
  return kind === 'authentication' || kind === 'bad-request' ? 'settings' : 'retry';
});
const primaryRecoveryIcon = computed(() => {
  if (errorRecovery.value === 'languages') return 'download';
  if (errorRecovery.value === 'empty') return 'scan';
  if (errorRecovery.value === 'settings') return 'sliders';
  return 'refresh';
});
const primaryRecoveryLabel = computed(() => translateLegacy(
  errorRecovery.value === 'languages' ? '下载语言包并重试'
    : errorRecovery.value === 'empty' ? '重新圈选'
      : errorRecovery.value === 'settings' ? '圈选设置'
        : '重试',
));
const hasDistinctResult = computed(() => Boolean(
  result.value && hasDistinctTranslation(result.value.correctedText || result.value.sourceText, result.value.translatedText),
));
function toggleSource(): void {
  if (hasDistinctResult.value) showSource.value = !showSource.value;
}
const providerDisplayName = computed(() => {
  if (!result.value) return '';
  return isCustomOpenAIProviderId(result.value.service) ? result.value.serviceName : translateLegacy(result.value.serviceName);
});
const providerFullLabel = computed(() => {
  if (!result.value) return '';
  return result.value.model ? `${providerDisplayName.value} · ${result.value.model}` : providerDisplayName.value;
});
const modeChipTitle = computed(() => {
  if (!result.value) return '';
  const base = t(result.value.recognitionMethod === 'vision' ? 'area.result.vision' : 'area.result.ocr');
  return result.value.mode === 'ai' ? `${base} · ${t('area.result.enhanced')}` : base;
});
const noteSummaryTitle = computed(() => {
  const current = result.value;
  if (!current) return '';
  const parts: string[] = [];
  if (current.recognitionFallback) {
    parts.push(t(current.recognitionFallback === 'unknown' ? 'area.result.fallbackUnknown' : 'area.result.fallbackUnsupported'));
  }
  parts.push(
    current.recognitionMethod === 'vision'
      ? t('area.result.visionNote')
      : translateLegacy(
          current.mode === 'ai'
            ? 'AI 仅处理识别文字，无法找回图片中的漏字；请核对名称和数字。'
            : '本地识别可能遗漏模糊、手写或复杂排版的文字，翻译质量也会受影响。',
        ),
  );
  return parts.join(' ');
});
const hintParts = computed(() => {
  const text = translateLegacy('拖拽选择区域 · 松开鼠标翻译 · Esc 取消');
  const match = /(?:Esc|Échap)/u.exec(text);
  if (!match) return {before: text, key: '', after: ''};
  return {before: text.slice(0, match.index), key: match[0], after: text.slice(match.index + match[0].length)};
});

const preparingLanguages = ref(false);
// 缺失语言包合并后的下载百分比；收到首个进度前为空，卡片显示不确定进度条。
const languagePercent = ref<number>();
let requestedSourceLanguage = config.from;
const feedback = ref('');
const isDarkTheme = ref(false);
const animationsEnabled = ref(config.animations !== false);
const capturePending = ref(false);
const progressStage = ref<ImageTranslationStage>('recognizing');
const isSelecting = computed(() => phase.value === 'selecting');
let startPoint: AreaPoint | null = null;
let activePointerId: number | null = null;
let releasePointerSession: (() => void) | undefined;
let translationRequestId = 0;
let translationAbortController: AbortController | null = null;
let systemThemeMedia: MediaQueryList | null = null;
// 截图仅供本次选区重试使用，永不写入存储。成功后换成裁剪原图，释放整屏像素字符串。
let capturedImage = '';
let capturedSelection: AreaTranslationSelection | null = null;
let feedbackTimer: ReturnType<typeof setTimeout> | undefined;

function areaStyle(rect: AreaRect): Record<string, string> {
  return {left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`};
}
function computePanelLayout(rect: AreaRect): {placement: AreaPlacement; style: Record<string, string>} {
  const vw = viewport.value.width;
  const vh = viewport.value.height;
  const width = Math.min(PANEL_MAX_WIDTH, Math.max(1, vw - PANEL_MARGIN * 2));
  const maxLeft = Math.max(PANEL_MARGIN, vw - width - PANEL_MARGIN);
  const left = Math.max(PANEL_MARGIN, Math.min(panelPosition.value?.x ?? rect.left, maxLeft));

  if (panelPosition.value) {
    const minVisible = Math.min(PANEL_MIN_DRAG_HEIGHT, Math.max(1, vh - PANEL_MARGIN * 2));
    const maxTop = Math.max(PANEL_MARGIN, vh - minVisible - PANEL_MARGIN);
    const top = Math.max(PANEL_MARGIN, Math.min(panelPosition.value.y, maxTop));
    const maxHeight = Math.min(PANEL_MAX_HEIGHT, Math.max(1, vh - top - PANEL_MARGIN));
    return {
      placement: 'clamped',
      style: {left: `${left}px`, top: `${top}px`, bottom: '', width: `${width}px`, maxHeight: `${maxHeight}px`},
    };
  }

  const belowTop = Math.max(PANEL_MARGIN, rect.top + rect.height + PANEL_GAP);
  const spaceBelow = vh - belowTop - PANEL_MARGIN;
  const aboveBottom = Math.max(PANEL_MARGIN, vh - (rect.top - PANEL_GAP));
  const spaceAbove = vh - aboveBottom - PANEL_MARGIN;

  if (spaceBelow >= PANEL_PREFER_BELOW || (spaceBelow >= spaceAbove && spaceBelow >= PANEL_MIN_SIDE_SPACE)) {
    const maxHeight = Math.min(PANEL_MAX_HEIGHT, Math.max(1, spaceBelow));
    return {
      placement: 'below',
      style: {left: `${left}px`, top: `${belowTop}px`, bottom: '', width: `${width}px`, maxHeight: `${maxHeight}px`},
    };
  }
  if (spaceAbove > spaceBelow && spaceAbove >= PANEL_MIN_SIDE_SPACE) {
    const maxHeight = Math.min(PANEL_MAX_HEIGHT, Math.max(1, spaceAbove));
    return {
      placement: 'above',
      style: {left: `${left}px`, top: '', bottom: `${aboveBottom}px`, width: `${width}px`, maxHeight: `${maxHeight}px`},
    };
  }
  const preferredHeight = Math.min(360, Math.max(1, vh - PANEL_MARGIN * 2));
  const top = Math.max(PANEL_MARGIN, Math.min(rect.top, vh - preferredHeight - PANEL_MARGIN));
  const maxHeight = Math.min(PANEL_MAX_HEIGHT, Math.max(1, vh - top - PANEL_MARGIN));
  return {
    placement: 'clamped',
    style: {left: `${left}px`, top: `${top}px`, bottom: '', width: `${width}px`, maxHeight: `${maxHeight}px`},
  };
}
const panelLayout = computed(() => (activeRect.value ? computePanelLayout(activeRect.value) : null));
function updateTheme(): void {
  isDarkTheme.value = config.theme === 'dark' || (config.theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
}
function isInsideExtensionUi(target: EventTarget | null): boolean {
  const host = document.getElementById('fluent-read-area-translator-container');
  return Boolean(host && target instanceof Node && host.contains(target));
}
function isEnabled(): boolean { return config.on !== false && config.selectionAreaEnabled === true; }
function resetCopyFeedback(): void {
  clearTimeout(copyTimer);
  copyTimer = undefined;
  copiedKind.value = null;
}
function clearResult(): void {
  suppressNextContextmenu = false;
  releasePointerSession?.();
  releasePointerSession = undefined;
  stopPanelDrag();
  panelPosition.value = null;
  translationRequestId += 1;
  translationAbortController?.abort();
  translationAbortController = null;
  capturePending.value = false;
  startPoint = null;
  activePointerId = null;
  phase.value = 'idle';
  selectionRect.value = null;
  activeRect.value = null;
  result.value = null;
  errorMessage.value = '';
  needsLanguages.value = false;
  preparingLanguages.value = false;
  showSource.value = false;
  showImage.value = false;
  showNote.value = false;
  capturedImage = '';
  capturedSelection = null;
  resetCopyFeedback();
  clearTimeout(feedbackTimer);
  feedbackTimer = undefined;
  feedback.value = '';
}
function beginSelection(): boolean {
  clearResult();
  if (!isEnabled()) return false;
  viewport.value = {width: window.innerWidth, height: window.innerHeight};
  phase.value = 'selecting';
  releasePointerSession = claimPointerSelectionSession(clearResult);
  return true;
}
function handleKeydown(event: KeyboardEvent): void {
  if (!event.isTrusted) return;
  if (event.key === 'Escape' && phase.value !== 'idle') {
    event.preventDefault();
    clearResult();
  }
}
defineExpose({beginSelection});
function pointFromEvent(event: PointerEvent): AreaPoint {
  return {x: Math.min(window.innerWidth, Math.max(0, event.clientX)), y: Math.min(window.innerHeight, Math.max(0, event.clientY))};
}
function handlePointerdown(event: PointerEvent): void {
  if (!event.isTrusted) return;
  if (isSelecting.value && event.button === 2) {
    event.preventDefault();
    event.stopPropagation();
    clearResult();
    suppressNextContextmenu = true;
    return;
  }
  suppressNextContextmenu = false;
  if (!isSelecting.value || activePointerId !== null || event.button !== 0 || !isEnabled()) return;
  event.preventDefault();
  event.stopPropagation();
  activePointerId = event.pointerId;
  startPoint = pointFromEvent(event);
  selectionRect.value = {left: startPoint.x, top: startPoint.y, width: 0, height: 0};
}
function handleContextmenu(event: MouseEvent): void {
  if (!event.isTrusted) return;
  if (isSelecting.value) {
    event.preventDefault();
    event.stopPropagation();
    clearResult();
    return;
  }
  if (suppressNextContextmenu) {
    suppressNextContextmenu = false;
    event.preventDefault();
    event.stopPropagation();
  }
}
function handlePointermove(event: PointerEvent): void {
  if (!event.isTrusted) return;
  if (panelDrag?.pointerId === event.pointerId) {
    event.preventDefault();
    event.stopPropagation();
    const measured = panelElement.value?.getBoundingClientRect();
    const width = measured?.width || Math.min(PANEL_MAX_WIDTH, Math.max(1, viewport.value.width - PANEL_MARGIN * 2));
    const height = measured?.height || PANEL_MIN_DRAG_HEIGHT;
    const maxLeft = Math.max(PANEL_MARGIN, viewport.value.width - width - PANEL_MARGIN);
    const keepVisible = Math.min(Math.max(height, PANEL_MIN_DRAG_HEIGHT), Math.max(1, viewport.value.height - PANEL_MARGIN * 2));
    const maxTop = Math.max(PANEL_MARGIN, viewport.value.height - keepVisible - PANEL_MARGIN);
    panelPosition.value = {
      x: Math.max(PANEL_MARGIN, Math.min(panelDrag.left + event.clientX - panelDrag.x, maxLeft)),
      y: Math.max(PANEL_MARGIN, Math.min(panelDrag.top + event.clientY - panelDrag.y, maxTop)),
    };
    return;
  }
  if (!isSelecting.value || !startPoint || activePointerId !== event.pointerId) return;
  event.preventDefault();
  event.stopPropagation();
  selectionRect.value = normalizeAreaRect(startPoint, pointFromEvent(event), {width: window.innerWidth, height: window.innerHeight});
}
function handlePointerup(event: PointerEvent): void {
  if (!event.isTrusted) return;
  if (panelDrag?.pointerId === event.pointerId) {
    event.preventDefault();
    event.stopPropagation();
    stopPanelDrag();
    return;
  }
  if (!isSelecting.value || !startPoint || activePointerId !== event.pointerId) return;
  event.preventDefault();
  event.stopPropagation();
  const rect = normalizeAreaRect(startPoint, pointFromEvent(event), {width: window.innerWidth, height: window.innerHeight});
  clearResult();
  if (!isUsableAreaRect(rect)) return;
  activeRect.value = rect;
  phase.value = 'loading';
  capturePending.value = true;
  void requestTranslation(rect);
}
function handlePointercancel(event: PointerEvent): void {
  if (!event.isTrusted) return;
  if (panelDrag?.pointerId === event.pointerId) stopPanelDrag();
  if (isSelecting.value && event.pointerId === activePointerId) clearResult();
}
function handleWindowBlur(): void { stopPanelDrag(); if (isSelecting.value) clearResult(); }
async function requestTranslation(rect: AreaRect, prepareLanguages = false): Promise<void> {
  translationAbortController?.abort();
  const controller = new AbortController();
  translationAbortController = controller;
  const requestId = ++translationRequestId;
  errorMessage.value = '';
  progressStage.value = 'recognizing';
  result.value = null;
  resetCopyFeedback();
  clearTimeout(feedbackTimer);
  feedbackTimer = undefined;
  feedback.value = '';
  preparingLanguages.value = prepareLanguages;
  if (!prepareLanguages) requestedSourceLanguage = config.from;
  const sourceLanguage = requestedSourceLanguage;
  // ref 会代理选区对象，不能将原始对象与代理比较；代次和取消信号才是请求所有权。
  const stale = () => controller.signal.aborted || requestId !== translationRequestId || document.visibilityState === 'hidden';
  try {
    if (prepareLanguages) {
      languagePercent.value = undefined;
      await prepareImageOcrLanguages(sourceLanguage, controller.signal, (percent) => { if (!stale()) languagePercent.value = percent; });
      if (stale()) return;
      preparingLanguages.value = false;
      needsLanguages.value = false;
    }
    if (!capturedImage || !capturedSelection) {
      const selection = {...rect, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight};
      // 等待 Vue 和浏览器完成选区层的隐藏，避免边框和提示文字被截图识别。
      await nextTick();
      await new Promise<void>(resolve => {
        let frame: number;
        const finish = () => {
          cancelAnimationFrame(frame);
          controller.signal.removeEventListener('abort', finish);
          resolve();
        };
        controller.signal.addEventListener('abort', finish, {once: true});
        frame = requestAnimationFrame(() => { frame = requestAnimationFrame(finish); });
        if (controller.signal.aborted) finish();
      });
      if (stale()) return;
      const screenshot = await captureVisibleAreaInExtension();
      if (stale()) return;
      capturedImage = screenshot;
      capturedSelection = selection;
    }
    capturePending.value = false;
    const translated = await translateCapturedAreaInExtension(capturedImage, capturedSelection, sourceLanguage, document.title, {
      signal: controller.signal,
      timeoutMs: 180_000,
      onProgress: stage => { if (!stale()) progressStage.value = stage; },
    });
    if (stale()) return;
    result.value = translated;
    showSource.value = !hasDistinctTranslation(translated.correctedText || translated.sourceText, translated.translatedText);
    showImage.value = false;
    showNote.value = false;
    // 将重试输入替换为同一选区原图；归一化选区维度避免再次截取/编码整屏。
    capturedImage = translated.image;
    capturedSelection = {left: 0, top: 0, width: rect.width, height: rect.height, viewportWidth: rect.width, viewportHeight: rect.height};
    phase.value = 'translated';
  } catch (error) {
    if (stale()) return;
    capturePending.value = false;
    errorMessage.value = error instanceof Error ? error.message : String(error);
    needsLanguages.value = preparingLanguages.value || /^图片文字识别需要先下载.+语言包/u.test(errorMessage.value) || /^请先下载语言包$/u.test(errorMessage.value);
    phase.value = 'error';
  } finally {
    if (translationAbortController === controller) {
      translationAbortController = null;
      preparingLanguages.value = false;
    }
  }
}
function downloadLanguagesAndRetry(): void {
  if (!activeRect.value || phase.value !== 'error') return;
  phase.value = 'loading';
  void requestTranslation(activeRect.value, true);
}
function recoverTranslation(): void {
  if (errorRecovery.value === 'languages') downloadLanguagesAndRetry();
  else if (errorRecovery.value === 'empty') beginSelection();
  else if (errorRecovery.value === 'settings') void openSettings();
  else retryTranslation();
}
function retryTranslation(): void {
  if (!activeRect.value) return;
  phase.value = 'loading';
  capturePending.value = !capturedImage;
  void requestTranslation(activeRect.value);
}
function showFeedback(message: string): void {
  clearTimeout(feedbackTimer);
  feedback.value = message;
  feedbackTimer = setTimeout(() => {
    feedback.value = '';
    feedbackTimer = undefined;
  }, 2500);
}
async function copyText(text: string, kind: 'translation' | 'source' = 'translation'): Promise<void> {
  const requestId = translationRequestId;
  try {
    await navigator.clipboard.writeText(text);
    if (requestId !== translationRequestId) return;
    clearTimeout(copyTimer);
    copiedKind.value = kind;
    copyTimer = setTimeout(() => {
      copiedKind.value = null;
      copyTimer = undefined;
    }, COPY_FEEDBACK_MS);
  } catch {
    if (requestId === translationRequestId) showFeedback('复制失败，请选中文字后手动复制');
  }
}
async function openSettings(): Promise<void> {
  const requestId = translationRequestId;
  try {
    const response = await browser.runtime.sendMessage({type: 'openOptionsPage', section: 'settings-area-translation'}) as {success?: boolean} | undefined;
    if (response?.success === false) throw new Error('打开设置失败');
  } catch {
    if (requestId === translationRequestId) showFeedback('无法打开设置，请从扩展菜单打开圈选设置');
  }
}
function handleViewportChange(event: Event): void {
  if (phase.value === 'idle') return;
  // 卡片自己的滚动不触发重排；截图前的页面滚动/缩放会使旧选区坐标失效。
  if (isInsideExtensionUi(event.target)) return;
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (viewport.value.width !== width || viewport.value.height !== height) {
    viewport.value = {width, height};
  }
  // 选区模式还没有截图，页面自身的动画或懒加载滚动不能把用户刚打开的选区关掉；
  // 只重置进行中的拖拽，避免起点停留在已经滚走的位置。
  if (isSelecting.value) {
    if (startPoint) {
      startPoint = null;
      activePointerId = null;
      selectionRect.value = null;
    }
    return;
  }
  // 截图之后结果是独立阅读内容；滚动页面不再丢弃文字，缩放只重新约束面板位置。
  if (capturePending.value) clearResult();
}
function handleVisibilityChange(): void {
  // captureVisibleTab 截取窗口的活动标签页，切走后不得将新标签页的内容作为本次选区处理。
  if (document.visibilityState === 'hidden') clearResult();
}
// config 是共享普通对象；使用配置仓库订阅接收跨页面变更，不能用 Vue watch 观察它。
const stopConfigWatch = subscribeConfig(() => {
  updateTheme();
  animationsEnabled.value = config.animations !== false;
  if (!isEnabled()) clearResult();
});
onMounted(() => {
  updateTheme();
  systemThemeMedia = window.matchMedia('(prefers-color-scheme: dark)');
  systemThemeMedia.addEventListener('change', updateTheme);
  document.addEventListener('keydown', handleKeydown, true);
  document.addEventListener('pointerdown', handlePointerdown, true);
  document.addEventListener('pointermove', handlePointermove, true);
  document.addEventListener('pointerup', handlePointerup, true);
  document.addEventListener('pointercancel', handlePointercancel, true);
  document.addEventListener('contextmenu', handleContextmenu, true);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('scroll', handleViewportChange, true);
  window.addEventListener('resize', handleViewportChange);
  window.addEventListener('blur', handleWindowBlur);
});
onBeforeUnmount(() => {
  systemThemeMedia?.removeEventListener('change', updateTheme);
  document.removeEventListener('keydown', handleKeydown, true);
  document.removeEventListener('pointerdown', handlePointerdown, true);
  document.removeEventListener('pointermove', handlePointermove, true);
  document.removeEventListener('pointerup', handlePointerup, true);
  document.removeEventListener('pointercancel', handlePointercancel, true);
  document.removeEventListener('contextmenu', handleContextmenu, true);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  window.removeEventListener('scroll', handleViewportChange, true);
  window.removeEventListener('resize', handleViewportChange);
  window.removeEventListener('blur', handleWindowBlur);
  stopConfigWatch();
  clearResult();
});
</script>

<style scoped>
.fr-area-translator-root,
.fr-area-translator-root * {
  box-sizing: border-box;
}

.fr-area-translator-root {
  --fr-color-brand: #ef4776;
  --fr-color-brand-strong: #d4235a;
  --fr-color-brand-soft: #fff0f5;
  --fr-color-surface: #ffffff;
  --fr-color-surface-soft: #f7f8fb;
  --fr-color-surface-hover: #eff1f6;
  --fr-color-ink: #172033;
  --fr-color-muted: #5d6678;
  --fr-color-line: #e7eaf1;
  --fr-color-line-strong: #d2d7e2;
  --fr-radius-xs: 6px;
  --fr-radius-sm: 8px;
  --fr-radius-md: 10px;
  --fr-radius-lg: 12px;
  --fr-radius-full: 9999px;
  --fr-text-xs: 11px;
  --fr-text-sm: 12px;
  --fr-text-base: 13px;
  --fr-text-md: 14px;
  --fr-ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  --fr-duration-instant: 120ms;
  --fr-duration-fast: 160ms;
  --fr-duration-normal: 220ms;
  --fr-area-bg: var(--fr-color-surface);
  --fr-area-toolbar: var(--fr-color-surface-soft);
  --fr-area-hover: var(--fr-color-surface-hover);
  --fr-area-line: var(--fr-color-line);
  --fr-area-line-strong: var(--fr-color-line-strong);
  --fr-area-ink: var(--fr-color-ink);
  --fr-area-source-ink: color-mix(in srgb, var(--fr-color-ink) 78%, var(--fr-color-muted));
  --fr-area-muted: var(--fr-color-muted);
  --fr-area-brand: var(--fr-color-brand);
  --fr-area-brand-strong: var(--fr-color-brand-strong);
  --fr-area-brand-soft: var(--fr-color-brand-soft);
  --fr-area-brand-border: rgba(239, 71, 118, .24);
  --fr-area-brand-gradient: linear-gradient(135deg, #f45686, #e53268);
  --fr-area-brand-gradient-hover: linear-gradient(135deg, #eb4677, #d6265c);
  --fr-area-on-brand: #ffffff;
  --fr-area-brand-shadow: 0 4px 12px rgba(233, 50, 103, .20);
  --fr-area-danger: #b42348;
  --fr-area-danger-soft: #fff0f3;
  --fr-area-warning: #8f5f16;
  --fr-area-shadow: 0 18px 44px rgba(22, 27, 38, .16), 0 2px 8px rgba(22, 27, 38, .06);
  --fr-area-hint-shadow: 0 8px 24px rgba(22, 27, 38, .10), 0 1px 3px rgba(22, 27, 38, .05);
  --fr-area-backdrop: rgba(15, 23, 42, .12);
  --fr-area-ease: var(--fr-ease-out);
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  width: 100vw;
  height: 100vh;
  pointer-events: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
  color: var(--fr-area-ink);
  font-size: var(--fr-text-base);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

.fr-area-dark {
  --fr-color-brand: #f46590;
  --fr-color-brand-strong: #ff85ab;
  --fr-color-brand-soft: rgba(244, 101, 144, .16);
  --fr-color-surface: #1c2028;
  --fr-color-surface-soft: #232833;
  --fr-color-surface-hover: #2b313e;
  --fr-color-ink: #f1f3f7;
  --fr-color-muted: #a5aebf;
  --fr-color-line: #2f3542;
  --fr-color-line-strong: #434b5c;
  --fr-area-brand-border: rgba(244, 101, 144, .34);
  --fr-area-brand-gradient: linear-gradient(135deg, #f35484, #df2e63);
  --fr-area-brand-gradient-hover: linear-gradient(135deg, #f66591, #e83b6e);
  --fr-area-brand-shadow: 0 4px 14px rgba(239, 71, 118, .24);
  --fr-area-danger: #f5a3b8;
  --fr-area-danger-soft: #3b2029;
  --fr-area-warning: #ebca84;
  --fr-area-shadow: 0 22px 52px rgba(0, 0, 0, .48), 0 4px 12px rgba(0, 0, 0, .24);
  --fr-area-hint-shadow: 0 10px 30px rgba(0, 0, 0, .34), 0 2px 6px rgba(0, 0, 0, .18);
  --fr-area-backdrop: rgba(0, 0, 0, .24);
}

.fr-sr-only {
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

.fr-area-selecting {
  position: fixed;
  inset: 0;
  pointer-events: auto;
  cursor: crosshair;
  background: var(--fr-area-backdrop);
  touch-action: none;
}

.fr-area-hint {
  position: fixed;
  top: max(18px, env(safe-area-inset-top));
  left: 50%;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: calc(100vw - 24px);
  padding: 7px 14px;
  border: 1px solid var(--fr-area-line);
  border-radius: 9999px;
  background: var(--fr-area-bg);
  color: var(--fr-area-ink);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
  box-shadow: var(--fr-area-hint-shadow);
  pointer-events: none;
}

.fr-area-hint-icon {
  color: var(--fr-area-brand);
  flex: none;
}

.fr-area-kbd {
  display: inline-block;
  margin: 0 2px;
  padding: 1px 5px;
  border: 1px solid var(--fr-area-line-strong);
  border-radius: var(--fr-radius-xs);
  background: var(--fr-area-toolbar);
  color: var(--fr-area-ink);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: var(--fr-text-xs);
  font-weight: 600;
  line-height: 1.3;
  vertical-align: baseline;
}

.fr-area-selection {
  position: fixed;
  border: 2px solid var(--fr-area-brand);
  border-radius: var(--fr-radius-xs);
  background: rgba(239, 71, 118, .08);
  box-shadow: 0 0 0 1px rgba(255, 255, 255, .75);
  pointer-events: none;
}

.fr-area-size-chip {
  position: absolute;
  right: 6px;
  bottom: 6px;
  padding: 2px 6px;
  border-radius: var(--fr-radius-xs);
  background: rgba(23, 32, 51, .84);
  color: var(--fr-area-on-brand);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 1.3;
  white-space: nowrap;
  pointer-events: none;
}

.fr-area-panel {
  position: fixed;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--fr-area-line);
  border-radius: 12px;
  background: var(--fr-area-bg);
  color: var(--fr-area-ink);
  box-shadow: var(--fr-area-shadow);
  pointer-events: auto;
  -webkit-user-select: none;
  user-select: none;
}

.fr-area-panel--animated {
  animation: fr-area-fade 120ms var(--fr-area-ease) both;
}

@keyframes fr-area-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

.fr-area-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  padding: 6px 8px 6px 10px;
  border-bottom: 1px solid var(--fr-area-line);
  background: var(--fr-area-toolbar);
  cursor: grab;
  touch-action: none;
  flex-shrink: 0;
}

.fr-area-toolbar:active {
  cursor: grabbing;
}

.fr-area-brand {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}

.fr-area-brand-badge {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--fr-area-brand-soft);
  color: var(--fr-area-brand);
  flex: none;
}

.fr-area-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--fr-area-ink);
  white-space: nowrap;
}

.fr-area-mode-chip {
  padding: 2px 7px;
  border-radius: 9999px;
  border: 1px solid var(--fr-area-line);
  background: var(--fr-area-bg);
  color: var(--fr-area-muted);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fr-area-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-inline-start: auto;
  flex: none;
}

.fr-area-toolbar-divider {
  width: 1px;
  height: 14px;
  margin: 0 3px;
  background: var(--fr-area-line);
  flex: none;
}

.fr-area-translator-root button {
  font: inherit;
  color: inherit;
  cursor: pointer;
}

.fr-area-translator-root button:focus-visible,
.fr-area-translator-root summary:focus-visible {
  outline: 2px solid var(--fr-area-brand-strong);
  outline-offset: -2px;
}

.fr-area-icon-btn,
.fr-area-copy-btn,
.fr-area-toggle-btn {
  position: relative;
  display: grid;
  place-items: center;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-sm);
  background: transparent;
  color: var(--fr-area-muted);
  transition: background-color var(--fr-duration-instant) var(--fr-area-ease), color var(--fr-duration-instant) var(--fr-area-ease), box-shadow var(--fr-duration-instant) var(--fr-area-ease), transform var(--fr-duration-instant) var(--fr-area-ease);
}

.fr-area-icon-btn {
  width: 28px;
  height: 28px;
}

.fr-area-icon-btn:hover,
.fr-area-copy-btn:hover,
.fr-area-toggle-btn:not(:disabled):hover {
  background: var(--fr-area-hover);
  color: var(--fr-area-ink);
}

.fr-area-icon-btn:active,
.fr-area-copy-btn:active,
.fr-area-toggle-btn:not(:disabled):active {
  transform: scale(.985);
}

.fr-area-toggle-btn:disabled {
  cursor: default;
  opacity: .72;
}

.fr-area-loading {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px 14px;
}

.fr-area-loading-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.fr-area-loading-text {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--fr-area-ink);
}

.fr-area-ghost-btn {
  flex: none;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--fr-area-line);
  border-radius: var(--fr-radius-sm);
  background: transparent;
  color: var(--fr-area-muted);
  font-size: var(--fr-text-sm);
  font-weight: 500;
  transition: background-color var(--fr-duration-instant) var(--fr-area-ease), color var(--fr-duration-instant) var(--fr-area-ease), border-color var(--fr-duration-instant) var(--fr-area-ease);
}

.fr-area-ghost-btn:hover {
  background: var(--fr-area-hover);
  border-color: var(--fr-area-line-strong);
  color: var(--fr-area-ink);
}

.fr-area-download {
  width: 100%;
  --download-progress-track: var(--fr-area-line);
  --download-progress-fill: var(--fr-area-brand);
  --download-progress-text: var(--fr-area-muted);
}

.fr-area-spinner {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: 2px solid var(--fr-area-line-strong);
  border-top-color: var(--fr-area-brand);
  border-radius: 50%;
  animation: fr-area-spin .7s linear infinite;
}

@keyframes fr-area-spin {
  to { transform: rotate(360deg); }
}

.fr-area-static {
  animation: none;
}

.fr-area-content {
  display: flex;
  flex-direction: column;
  gap: 12px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 14px 14px 14px 16px;
}

.fr-area-hero {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.fr-area-translation {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: var(--fr-text-md);
  line-height: 1.68;
  color: var(--fr-area-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  -webkit-user-select: text;
  user-select: text;
}

.fr-area-copy-btn {
  width: 26px;
  height: 26px;
  margin-top: 1px;
}

.fr-area-copy-btn--sm {
  width: 24px;
  height: 24px;
  margin-top: 0;
}

.fr-area-copy-btn.is-copied {
  background: var(--fr-area-brand-soft);
  color: var(--fr-area-brand-strong);
  box-shadow: inset 0 0 0 1px var(--fr-area-brand-border);
}

.fr-area-subcard {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--fr-area-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-area-toolbar);
}

.fr-area-subcard-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.fr-area-subcard-label {
  font-size: var(--fr-text-sm);
  font-weight: 600;
  color: var(--fr-area-muted);
}

.fr-area-source-text {
  margin: 0;
  font-size: var(--fr-text-base);
  line-height: 1.62;
  color: var(--fr-area-source-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  -webkit-user-select: text;
  user-select: text;
}

.fr-area-corrected {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--fr-area-line);
}

.fr-area-corrected-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 8px;
}

.fr-area-corrected-hint {
  font-size: var(--fr-text-xs);
  color: var(--fr-area-muted);
}

.fr-area-image-frame {
  display: flex;
  justify-content: center;
  padding: 6px;
  border-radius: var(--fr-radius-sm);
  background: var(--fr-area-bg);
  border: 1px solid var(--fr-area-line);
}

.fr-area-image-frame img {
  display: block;
  max-width: 100%;
  max-height: 220px;
  width: auto;
  height: auto;
  border-radius: var(--fr-radius-xs);
  object-fit: contain;
}

.fr-area-note-card {
  gap: 6px;
}

.fr-area-note {
  margin: 0;
  font-size: var(--fr-text-sm);
  line-height: 1.58;
  color: var(--fr-area-muted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.fr-area-note--warn {
  color: var(--fr-area-brand-strong);
}

.fr-area-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 34px;
  padding: 4px 8px 4px 12px;
  border-top: 1px solid var(--fr-area-line);
  background: var(--fr-area-toolbar);
  flex-shrink: 0;
}

.fr-area-provider {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.fr-area-provider :deep(.service-brand-icon--small) {
  width: 18px;
  height: 18px;
  border-radius: var(--fr-radius-xs);
}

.fr-area-provider-text {
  font-size: var(--fr-text-sm);
  color: var(--fr-area-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fr-area-toggles {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

.fr-area-toggle-btn {
  width: 26px;
  height: 26px;
}

.fr-area-toggle-btn[aria-pressed="true"] {
  background: var(--fr-area-brand-soft);
  color: var(--fr-area-brand-strong);
  box-shadow: inset 0 0 0 1px var(--fr-area-brand-border);
}

.fr-area-note-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--fr-area-warning);
  pointer-events: none;
}

.fr-area-error-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex: 1 1 auto;
  min-height: 0;
  padding: 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
  color: var(--fr-area-ink);
}

.fr-area-error-header {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.fr-area-error-badge {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: var(--fr-radius-md);
  background: var(--fr-area-danger-soft);
  color: var(--fr-area-danger);
  flex: none;
}

.fr-area-error-copy {
  flex: 1;
  min-width: 0;
}

.fr-area-error-copy h3 {
  margin: 0;
  font-size: var(--fr-text-md);
  font-weight: 600;
  line-height: 1.45;
  color: var(--fr-area-ink);
}

.fr-area-error-copy p {
  margin: 4px 0 0;
  font-size: var(--fr-text-base);
  line-height: 1.55;
  color: var(--fr-area-muted);
}

.fr-area-recovery-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.fr-area-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--fr-radius-sm);
  background: var(--fr-area-brand-gradient);
  color: var(--fr-area-on-brand);
  font-size: var(--fr-text-base);
  font-weight: 600;
  box-shadow: var(--fr-area-brand-shadow);
  transition: background var(--fr-duration-fast) var(--fr-area-ease), transform var(--fr-duration-instant) var(--fr-area-ease);
}

.fr-area-primary:hover {
  background: var(--fr-area-brand-gradient-hover);
}

.fr-area-primary:active {
  transform: scale(.985);
}

.fr-area-recovery-secondary {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-inline-start: auto;
}

.fr-area-secondary-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--fr-area-line);
  border-radius: var(--fr-radius-sm);
  background: transparent;
  color: var(--fr-area-muted);
  transition: background-color var(--fr-duration-instant) var(--fr-area-ease), color var(--fr-duration-instant) var(--fr-area-ease), border-color var(--fr-duration-instant) var(--fr-area-ease), transform var(--fr-duration-instant) var(--fr-area-ease);
}

.fr-area-secondary-icon:hover {
  background: var(--fr-area-hover);
  border-color: var(--fr-area-line-strong);
  color: var(--fr-area-ink);
}

.fr-area-secondary-icon:active {
  transform: scale(.985);
}

.fr-area-error-details {
  padding-top: 10px;
  border-top: 1px solid var(--fr-area-line);
  color: var(--fr-area-muted);
  font-size: var(--fr-text-sm);
}

.fr-area-error-details > summary {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  list-style: none;
  cursor: pointer;
  color: var(--fr-area-muted);
  transition: color var(--fr-duration-instant) var(--fr-area-ease);
}

.fr-area-error-details > summary::-webkit-details-marker {
  display: none;
}

.fr-area-error-details > summary:hover {
  color: var(--fr-area-ink);
}

.fr-area-details-chevron {
  transition: transform var(--fr-duration-fast) var(--fr-area-ease);
}

.fr-area-error-details[open] > summary .fr-area-details-chevron {
  transform: rotate(180deg);
}

.fr-area-error-details > p {
  margin: 8px 0 0;
  padding: 8px 10px;
  max-height: 112px;
  overflow-y: auto;
  overscroll-behavior: contain;
  border-radius: var(--fr-radius-sm);
  background: var(--fr-area-toolbar);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: var(--fr-text-xs);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  -webkit-user-select: text;
  user-select: text;
}

.fr-area-feedback {
  margin: 0;
  padding: 7px 14px;
  border-top: 1px solid var(--fr-area-line);
  background: var(--fr-area-danger-soft);
  color: var(--fr-area-danger);
  font-size: 12px;
  line-height: 1.45;
  flex-shrink: 0;
}

@media (max-width: 600px) {
  .fr-area-hint {
    white-space: normal;
    text-align: center;
    border-radius: var(--fr-radius-lg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-area-spinner,
  .fr-area-panel--animated {
    animation: none;
  }
  .fr-area-icon-btn,
  .fr-area-copy-btn,
  .fr-area-toggle-btn,
  .fr-area-ghost-btn,
  .fr-area-primary,
  .fr-area-secondary-icon,
  .fr-area-error-details > summary,
  .fr-area-details-chevron {
    transition: none;
  }
  .fr-area-icon-btn:active,
  .fr-area-copy-btn:active,
  .fr-area-toggle-btn:not(:disabled):active,
  .fr-area-primary:active,
  .fr-area-secondary-icon:active {
    transform: none;
  }
}
</style>
