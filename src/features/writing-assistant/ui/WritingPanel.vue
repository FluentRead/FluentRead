<!--
 * @file src/features/writing-assistant/ui/WritingPanel.vue
 * 文件职责：以紧凑命令栏形式承载页内 AI 写作体验，支持按需起草、选区定向改写、单会话快捷精修、流式预览、按需对照译文与多种安全写回方式。
 * 主要内容：打开后仅在浮层完成定位后聚焦输入框，绝不自动消耗额度；头部清晰区分状态型上下文审阅标签（仅存在上下文或展开时显示，支持一键清空）与下拉式输出语言选择器，按上下文、选区与草稿状态展示一键快捷动作与单会话精修标签（起草前快捷动作保留输入框已写指令，成稿后精修标签仅调单会话语气/篇幅而不修改全局持久化偏好或消耗待发指令）；草稿预览与插入操作收束于同一卡片容器内并展示快捷键提示，支持 ⌘/Ctrl+Enter 快速插入、真正复现当版请求的重新生成、流式 rAF 节流与双行骨架占位、分层 Escape、Tab 焦点循环、IME 防误触、结构化错误码识别、外部意外取消时保留提示并提供一键重试、复制 1.5s 状态反馈、选区优先主写回以及写回失败时一键复制兜底。
 * 模块边界：不直接读写宿主页面 DOM 或触发页面提交，编辑器快照与异步写回由宿主传入；后台负责模型请求与凭据校验，ReadingAnswer 仅经公开出口引入。
 -->
<template>
  <WritingPopover :active="active" :anchor="anchor" :width="520" @positioned="onPopoverPositioned">
    <section
      v-show="active"
      ref="panel"
      class="writing-panel"
      :class="{'is-dark': isDarkTheme, 'fr-dark-theme': isDarkTheme}"
      role="dialog"
      :aria-label="t('inputWriting.writing.panelTitle')"
      tabindex="-1"
      @keydown="handlePanelKeydown"
    >
      <header class="writing-header">
        <div class="writing-header-brand">
          <img :src="icon" alt="" class="writing-mark" />
          <h2 class="writing-brand">{{ t('inputWriting.writing.panelTitle') }}</h2>
          <span v-if="supported && serviceLabel" class="writing-provider" :title="displayModel">{{ serviceLabel }}</span>
        </div>

        <div class="writing-header-actions">
          <button
            v-if="(context.trim() || contextOpen) && readiness.ready"
            type="button"
            class="writing-context-pill"
            :class="{'is-active': contextOpen}"
            :aria-pressed="contextOpen"
            @click="toggleContext"
          >
            <span class="writing-context-dot" aria-hidden="true" />
            <span>{{ contextOpen ? t('inputWriting.writing.panelContextHide') : t('inputWriting.writing.panelContextReady') }}</span>
          </button>

          <div v-if="readiness.ready" ref="langWrap" class="writing-dropdown-wrap" @focusout="closeLangOnBlur">
            <button
              ref="langTrigger"
              type="button"
              class="writing-pill-btn writing-lang-pill"
              :disabled="busy"
              :aria-label="t('inputWriting.writing.outputLanguage')"
              aria-haspopup="listbox"
              :aria-expanded="languagePickerOpen"
              @click="toggleLanguagePicker"
            >
              <span>{{ outputLanguageLabel }}</span>
              <ArrowDown class="writing-caret" />
            </button>
            <WritingLanguagePicker
              v-if="languagePickerOpen"
              :model-value="sessionLanguage"
              :target-label="targetLabel"
              :disabled="busy"
              @select="selectSessionLanguage"
              @cancel="closeLanguagePicker(true)"
            />
          </div>

          <span v-if="readiness.ready" class="writing-header-divider" aria-hidden="true" />

          <div ref="moreWrap" class="writing-dropdown-wrap" @focusout="closeMoreOnBlur">
            <button
              ref="moreTrigger"
              type="button"
              class="writing-icon-btn writing-more-trigger"
              :aria-label="t('inputWriting.writing.openSettings')"
              aria-haspopup="menu"
              :aria-expanded="headerMenuOpen"
              @click="toggleHeaderMenu"
            >
              <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="currentColor">
                <circle cx="8" cy="3" r="1.4" />
                <circle cx="8" cy="8" r="1.4" />
                <circle cx="8" cy="13" r="1.4" />
              </svg>
            </button>
            <div v-if="headerMenuOpen" class="writing-menu" role="menu" @keydown="handleHeaderMenuKeydown">
              <button
                v-if="canHideOnSite !== false"
                type="button"
                role="menuitem"
                @click="handleHideOnSite"
              >
                {{ t('inputWriting.writing.hideOnSite') }}
              </button>
              <button type="button" role="menuitem" @click="handleOpenSettingsFromMenu">
                {{ t('inputWriting.writing.openSettings') }}
              </button>
            </div>
          </div>

          <button
            type="button"
            class="writing-icon-btn"
            :aria-label="t('inputWriting.writing.close')"
            @click="handleCloseClick"
          >
            <Close />
          </button>
        </div>
      </header>

      <div v-if="showSetupCard" class="writing-setup">
        <p class="writing-setup-msg">{{ translateLegacy(readiness.message || error) }}</p>
        <div class="writing-setup-actions">
          <button ref="setupPrimaryBtn" type="button" class="writing-btn primary" @click="openSettings">
            <Setting class="writing-btn-icon" />
            <span>{{ t('inputWriting.writing.configureService') }}</span>
          </button>
          <button
            v-if="errorCode === 'credential' && lastAttempt"
            type="button"
            class="writing-btn"
            @click="retry"
          >
            {{ t('inputWriting.input.tooltipRetry') }}
          </button>
        </div>
      </div>

      <template v-else>
        <div v-if="contextOpen" class="writing-context-drawer">
          <div class="writing-context-head">
            <span class="writing-context-title">
              {{ t('inputWriting.writing.contextDrawerTitle') }}
              <span v-if="context.trim()" class="writing-context-count">{{ context.trim().length }}</span>
            </span>
            <button
              v-if="context.trim()"
              type="button"
              class="writing-context-clear"
              @click="clearContext"
            >
              {{ t('inputWriting.writing.contextClear') }}
            </button>
          </div>
          <textarea
            v-model="context"
            class="writing-context-editor"
            rows="4"
            maxlength="12000"
            :aria-label="t('inputWriting.writing.panelContextReady')"
          />
        </div>

        <p v-if="truncated" class="writing-banner" role="status">
          {{ t('inputWriting.writing.panelDraftTruncated') }}
        </p>
        <p v-else-if="hasSelection && !hasDraft && !busy && readiness.ready" class="writing-selection-hint" role="status">
          {{ t('inputWriting.writing.selectionReady') }}
        </p>

        <div v-if="hasDraft || busy" class="writing-stage">
          <div class="writing-stage-bar">
            <div v-if="versions.length > 0" class="writing-versions">
              <button
                v-if="versions.length > 1"
                type="button"
                class="writing-icon-btn sm"
                :disabled="busy || versionIndex === 0"
                :aria-label="translateLegacy('上一版')"
                @click="switchVersion(-1)"
              >
                <ArrowLeft />
              </button>
              <span class="writing-version-label">{{ versionSummary }}</span>
              <button
                v-if="versions.length > 1"
                type="button"
                class="writing-icon-btn sm"
                :disabled="busy || versionIndex === versions.length - 1"
                :aria-label="translateLegacy('下一版')"
                @click="switchVersion(1)"
              >
                <ArrowRight />
              </button>
            </div>
            <span v-else-if="busy" class="writing-streaming-label" role="status">{{ t('inputWriting.writing.streaming') }}</span>

            <div class="writing-stage-tools">
              <button
                v-if="hasDraft && !busy && !sameFallbackReference"
                type="button"
                class="writing-pill-btn writing-ref-toggle"
                :class="{'is-active': showReferenceTranslation}"
                :aria-pressed="showReferenceTranslation"
                @click="toggleReference"
              >
                {{ t('inputWriting.writing.toggleReference') }}
              </button>
              <button
                v-if="hasDraft && !busy"
                type="button"
                class="writing-icon-btn sm"
                :class="{'is-active': editing}"
                :aria-pressed="editing"
                :aria-label="editing ? t('inputWriting.writing.preview') : t('inputWriting.writing.edit')"
                :title="editing ? t('inputWriting.writing.preview') : t('inputWriting.writing.edit')"
                @click="editing = !editing"
              >
                <Check v-if="editing" />
                <EditPen v-else />
              </button>
              <button
                v-if="hasDraft && !busy"
                type="button"
                class="writing-icon-btn sm"
                :disabled="!result.trim()"
                :aria-label="copied ? t('inputWriting.writing.copied') : t('inputWriting.writing.copy')"
                :title="copied ? t('inputWriting.writing.copied') : t('inputWriting.writing.copy')"
                @click="copy()"
              >
                <Check v-if="copied" class="is-success" />
                <CopyDocument v-else />
              </button>
              <button
                v-if="hasDraft && !busy"
                type="button"
                class="writing-icon-btn sm"
                :disabled="!readiness.ready || !canStart"
                :aria-label="t('inputWriting.writing.regenerate')"
                :title="t('inputWriting.writing.regenerate')"
                @click="regenerate()"
              >
                <RefreshRight />
              </button>
            </div>
          </div>

          <textarea
            v-if="editing && !busy"
            v-model="visibleText"
            class="writing-output-editor"
            spellcheck="true"
            maxlength="12000"
            :aria-label="t('inputWriting.writing.edit')"
          />
          <div
            v-else
            ref="previewEl"
            class="writing-preview"
            role="region"
            :aria-label="t('inputWriting.writing.preview')"
            :aria-busy="busy"
            @scroll="handlePreviewScroll"
          >
            <ReadingAnswer v-if="visibleText" :text="visibleText" :compact="false" />
            <div v-else class="writing-skeleton" aria-hidden="true">
              <span />
              <span />
            </div>

            <section
              v-if="!busy && showReferenceTranslation && result"
              class="writing-translation"
              data-writing-reference
              :aria-label="t('writing.referenceHeading', {language: referenceLanguageLabel})"
              :aria-busy="referenceState.status === 'loading'"
            >
              <h4>{{ t('writing.referenceHeading', {language: referenceLanguageLabel}) }}</h4>
              <ReadingAnswer v-if="referenceState.text" :text="referenceState.text" :compact="true" />
              <p v-if="referenceState.status === 'loading'" role="status">{{ t('writing.referenceLoading') }}</p>
              <p v-else-if="referenceState.status === 'error'" role="alert">
                {{ t('writing.referenceError') }}
                <button type="button" class="writing-link-btn" @click="referenceController.retry()">
                  {{ t('writing.referenceRetry') }}
                </button>
              </p>
              <p v-else-if="referenceState.status === 'too-long'">{{ t('writing.referenceTooLong') }}</p>
            </section>
          </div>

          <div class="writing-footer-bar">
            <p v-if="hasDraft && !busy && !applyDraft" class="writing-copy-hint">
              {{ t('inputWriting.writing.copyHintRichEditor') }}
            </p>
            <span v-else-if="hasDraft && !busy && currentVersion?.incomplete" class="writing-copy-hint">
              {{ t('inputWriting.writing.stoppedKept') }}
            </span>
            <span v-else-if="hasDraft && !busy" class="writing-shortcut-hint">
              {{ t('inputWriting.writing.insertShortcutHint', {shortcut: insertShortcutLabel}) }}
            </span>
            <span v-else class="writing-footer-spacer" />

            <button v-if="busy" type="button" class="writing-btn" @click="stop">
              <VideoPause class="writing-btn-icon" />
              <span>{{ t('inputWriting.writing.stop') }}</span>
            </button>

            <div v-else-if="hasDraft" ref="insertWrap" class="writing-insert-group" @focusout="closeInsertOnBlur">
              <button
                type="button"
                class="writing-btn primary"
                :disabled="!result.trim() || applying"
                @click="applyDraft ? apply(primaryInsertMode) : copy()"
              >
                {{ primaryInsertLabel }}
              </button>
              <button
                v-if="applyDraft || canUseBilingual"
                ref="insertToggleBtn"
                type="button"
                class="writing-btn primary writing-insert-toggle"
                :disabled="!result.trim() || applying"
                :aria-label="t('inputWriting.writing.insertAppend')"
                aria-haspopup="menu"
                :aria-expanded="insertOptionsOpen"
                @click="toggleInsertOptions"
                @keydown.down.stop.prevent="toggleInsertOptions(true)"
              >
                <ArrowDown />
              </button>
              <div v-if="insertOptionsOpen" class="writing-menu writing-insert-menu" role="menu" @keydown="handleInsertKeydown">
                <button v-if="applyDraft && !richMediaProtected" type="button" role="menuitem" @click="apply('replace')">
                  {{ draft.trim() ? t('inputWriting.writing.insertReplace') : t('inputWriting.writing.insertDraft') }}
                </button>
                <button v-if="applyDraft" type="button" role="menuitem" @click="apply('append')">
                  {{ t('inputWriting.writing.insertAppend') }}
                </button>
                <button v-if="applyDraft && hasSelection && !richMediaProtected" type="button" role="menuitem" @click="apply('replace-selection')">
                  {{ t('inputWriting.writing.insertSelection') }}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  :disabled="!canUseBilingual"
                  :title="!canUseBilingual ? t('inputWriting.writing.insertBilingualHint') : undefined"
                  @click="applyDraft ? apply(richMediaProtected ? 'append' : 'replace', true) : copy(true)"
                >
                  {{ t('inputWriting.writing.insertBilingual') }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <div v-if="!busy && !editing && readiness.ready" class="writing-chips" role="group">
          <button
            v-for="chip in activeChips"
            :key="chip.id"
            type="button"
            class="writing-chip"
            :class="{'is-active': Boolean(chip.tone && sessionTone === chip.tone)}"
            :data-chip-id="chip.id"
            @click="runChip(chip)"
          >
            {{ chip.label }}
          </button>
        </div>

        <form class="writing-composer" @submit.prevent="submitComposer">
          <textarea
            ref="instructionInput"
            v-model="instruction"
            class="writing-composer-input"
            :disabled="busy"
            rows="1"
            maxlength="2000"
            autocomplete="off"
            data-1p-ignore="true"
            data-lpignore="true"
            :aria-label="t('inputWriting.writing.panelPlaceholder')"
            :placeholder="hasDraft ? t('inputWriting.writing.panelRefinePlaceholder') : t('inputWriting.writing.panelPlaceholder')"
            @input="resizeComposer"
            @keydown="handleComposerKeydown"
          />
          <button
            type="submit"
            class="writing-send-btn"
            :disabled="busy || !readiness.ready || !instruction.trim()"
            :aria-label="t('inputWriting.writing.send')"
            :title="t('inputWriting.writing.send')"
          >
            <Promotion />
          </button>
        </form>

        <p v-if="!readiness.ready" class="writing-error" role="status">
          <span>{{ translateLegacy(readiness.message) }}</span>
          <button type="button" class="writing-link-btn" @click="openSettings">{{ t('inputWriting.writing.openSettings') }}</button>
        </p>
        <p v-else-if="error || externalError" class="writing-error" role="alert">
          <span>{{ translateLegacy(error || externalError || '') }}</span>
          <button v-if="applyFailed && result.trim()" type="button" class="writing-link-btn" @click="copy(lastFailedBilingual)">{{ t('inputWriting.writing.copy') }}</button>
          <button v-else-if="isSettingsError" type="button" class="writing-link-btn" @click="openSettings">{{ t('inputWriting.writing.openSettings') }}</button>
          <button v-else-if="error && lastAttempt" type="button" class="writing-link-btn" :disabled="busy" @click="retry">{{ t('inputWriting.input.tooltipRetry') }}</button>
        </p>
        <p v-else-if="notice" class="writing-notice" role="status">
          <span>{{ notice }}</span>
          <button v-if="noticeRetryable && lastAttempt" type="button" class="writing-link-btn" :disabled="busy" @click="retry">{{ t('inputWriting.input.tooltipRetry') }}</button>
        </p>
      </template>
    </section>
  </WritingPopover>
</template>
<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue';
import browser from 'webextension-polyfill';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Check,
  Close,
  CopyDocument,
  EditPen,
  Promotion,
  RefreshRight,
  Setting,
  VideoPause,
} from '@element-plus/icons-vue';
import {ReadingAnswer} from '@/src/features/reading-assistant/ui/answer/public';
import {writingPlainText} from '../markdown';
import {buildWritingReferenceRequest, createWritingReference, type WritingReferenceState} from '../reference';
import {useUiI18n} from '@/src/ui/i18n';
import WritingLanguagePicker from './WritingLanguagePicker.vue';
import WritingPopover from './WritingPopover.vue';
import {config as initialConfig, subscribeConfig} from '@/src/services/config/store';
import {options} from '@/src/core/config/catalog';
import {resolveModelThinkingPreference} from '@/src/core/config/modelThinking';
import {resolveWritingReadiness} from '@/src/core/config/writingReadiness';
import {getTranslationServiceUnavailableMessage} from '@/src/services/translation/capabilities';
import {
  WRITING_LANGUAGES,
  resolveWritingLanguage,
  resolveWritingReferenceLanguage,
  type WritingIntent,
  type WritingLength,
  type WritingSiteId,
  type WritingTone,
} from '@/src/core/config/writing';
import type {WritingApplyMode} from '../editors';
import type {WritingErrorCode, WritingRequest} from '../types';
import {streamWriting} from '../client';

const props = withDefaults(defineProps<{
  active: boolean;
  anchor?: HTMLElement;
  initialDraft?: string;
  initialContext?: string;
  initialIntent?: WritingIntent;
  sessionKey?: number;
  plainTextOutput?: boolean;
  site?: WritingSiteId;
  hasSelection?: boolean;
  richMediaProtected?: boolean;
  truncated?: boolean;
  dark?: boolean;
  canHideOnSite?: boolean;
  externalError?: string;
  precheckHints?: readonly string[];
  applyDraft?: (text: string, mode?: WritingApplyMode) => string | undefined | Promise<string | undefined>;
}>(), {
  dark: undefined,
  canHideOnSite: true,
});

const emit = defineEmits<{close: []; hideOnSite: []; busyChange: [busy: boolean]}>();

const {t, translateLegacy, language: uiLanguage} = useUiI18n();
const config = shallowRef(initialConfig);
const unsubscribeConfig = subscribeConfig(value => {
  config.value = value;
  if (errorCode.value === 'credential') {
    error.value = '';
    errorCode.value = null;
  }
});
onBeforeUnmount(unsubscribeConfig);

const prefersDark = ref(false);
let themeMedia: MediaQueryList | undefined;
function handleThemeChange(event: MediaQueryListEvent) {
  prefersDark.value = event.matches;
}
onMounted(() => {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    themeMedia = window.matchMedia('(prefers-color-scheme: dark)');
    prefersDark.value = Boolean(themeMedia.matches);
    themeMedia.addEventListener?.('change', handleThemeChange);
  }
});
onBeforeUnmount(() => {
  themeMedia?.removeEventListener?.('change', handleThemeChange);
});

const isDarkTheme = computed(() => props.dark ?? (config.value.theme === 'dark' || (config.value.theme === 'auto' && prefersDark.value)));

const icon = browser.runtime.getURL('/icon/128.png');
const panel = ref<HTMLElement>();
const instructionInput = ref<HTMLTextAreaElement>();
const previewEl = ref<HTMLElement>();
const setupPrimaryBtn = ref<HTMLButtonElement>();
const langWrap = ref<HTMLElement>();
const langTrigger = ref<HTMLButtonElement>();
const moreWrap = ref<HTMLElement>();
const moreTrigger = ref<HTMLButtonElement>();
const insertWrap = ref<HTMLElement>();
const insertToggleBtn = ref<HTMLButtonElement>();

const draft = ref('');
const context = ref('');
const instruction = ref('');
const intent = ref<WritingIntent>('reply');

// 单会话临时偏好：绝不写回全局持久化设置
const sessionLanguage = ref(config.value.writing.language);
const sessionTone = ref<WritingTone>(config.value.writing.tone);
const referenceOverride = ref<boolean | null>(null);

const languagePickerOpen = ref(false);
const headerMenuOpen = ref(false);
const insertOptionsOpen = ref(false);
const contextOpen = ref(false);
const editing = ref(false);
const copied = ref(false);
const applying = ref(false);
const applyFailed = ref(false);
const lastFailedBilingual = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | undefined;

const busy = ref(false);
watch(busy, value => {
  emit('busyChange', value);
});
const result = ref('');
const pending = ref('');
const error = ref('');
const errorCode = ref<WritingErrorCode | null>(null);
const notice = ref('');
const noticeRetryable = ref(false);

interface DraftVersion {
  text: string;
  service: string;
  model: string;
  language: string;
  label: string;
  incomplete: boolean;
  sourceRequest?: WritingRequest;
}
const versions = ref<DraftVersion[]>([]);
const versionIndex = ref(0);
let currentSession: number | undefined | null = null;
const hasDraft = computed(() => versions.value.length > 0);
const currentVersion = computed(() => versions.value[versionIndex.value]);
const isMacPlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
const insertShortcutLabel = isMacPlatform ? '⌘↵' : 'Ctrl+↵';

const requestedLanguage = ref('');
const resultLanguage = ref('');
const actualModel = ref('');
const requestedService = ref('');
const resultService = ref('');
const resultModel = ref('');
let pendingVersionLabel = '';
let pendingSourceRequest: WritingRequest | undefined;

const readiness = computed(() => resolveWritingReadiness(
  config.value,
  false,
  getTranslationServiceUnavailableMessage(config.value.writing.service || config.value.service),
));
const service = computed(() => readiness.value.service);
const supported = computed(() => readiness.value.supported);
const configuredModel = computed(() => readiness.value.model);
const isSettingsError = computed(() => errorCode.value === 'service'
  || errorCode.value === 'unavailable'
  || errorCode.value === 'model'
  || errorCode.value === 'credential');
const showSetupCard = computed(() => (!readiness.value.ready || errorCode.value === 'credential') && !hasDraft.value);

const showingPending = computed(() => busy.value && Boolean(pending.value || !result.value));
const displayService = computed(() => showingPending.value ? requestedService.value || service.value : resultService.value || service.value);
const serviceLabel = computed(() => {
  const builtin = options.services.find(item => item.value === displayService.value);
  if (builtin) return translateLegacy(builtin.label);
  return config.value.customOpenAIProviders.find(item => item.id === displayService.value)?.name
    || displayService.value;
});
const displayModel = computed(() => showingPending.value ? actualModel.value || configuredModel.value : resultModel.value || configuredModel.value);

const languageLabel = (value: string) => translateLegacy((WRITING_LANGUAGES.find(item => item.value === value)?.label || value).split(' / ')[0]);
const targetLabel = computed(() => languageLabel(resolveWritingLanguage('target', config.value.to)));
const displayedOutputLanguage = computed(() => showingPending.value
  ? requestedLanguage.value || resolveWritingLanguage(sessionLanguage.value, config.value.to)
  : resultLanguage.value || resolveWritingLanguage(sessionLanguage.value, config.value.to));
const outputLanguageLabel = computed(() => languageLabel(displayedOutputLanguage.value));

const configuredReferenceLanguage = computed(() => resolveWritingReferenceLanguage(config.value.writing.referenceLanguage, uiLanguage.value));
const fallbackReferenceLanguage = computed(() => resolveWritingReferenceLanguage('ui', uiLanguage.value));
const isReferenceOn = computed(() => referenceOverride.value ?? Boolean(configuredReferenceLanguage.value));
const targetReferenceLanguage = computed(() => isReferenceOn.value
  ? (configuredReferenceLanguage.value || fallbackReferenceLanguage.value)
  : '');
const sameReferenceLanguage = computed(() => Boolean(targetReferenceLanguage.value && targetReferenceLanguage.value === displayedOutputLanguage.value));
const sameFallbackReference = computed(() => {
  const candidate = configuredReferenceLanguage.value || fallbackReferenceLanguage.value;
  return Boolean(candidate && candidate === displayedOutputLanguage.value);
});
const showReferenceTranslation = computed(() => Boolean(targetReferenceLanguage.value && !sameReferenceLanguage.value));
const referenceLanguageLabel = computed(() => targetReferenceLanguage.value ? languageLabel(targetReferenceLanguage.value) : '');

const visibleText = computed({
  get: () => busy.value && pending.value ? pending.value : result.value,
  set: value => {
    if (!busy.value) result.value = value;
  },
});

const versionSummary = computed(() => {
  if (!versions.value.length) return '';
  const base = `${versionIndex.value + 1}/${versions.value.length}`;
  const label = currentVersion.value?.label;
  return label ? `${base} · ${label}` : base;
});

const primaryInsertMode = computed<WritingApplyMode>(() => props.richMediaProtected
  ? 'append'
  : props.hasSelection
    ? 'replace-selection'
    : 'replace');

const primaryInsertLabel = computed(() => {
  if (!props.applyDraft) return copied.value ? t('inputWriting.writing.copied') : t('inputWriting.writing.copyToPaste');
  if (props.richMediaProtected) return t('inputWriting.writing.insertAppend');
  if (props.hasSelection) return t('inputWriting.writing.insertSelection');
  return draft.value.trim() ? t('inputWriting.writing.insertReplace') : t('inputWriting.writing.insertDraft');
});

const canStart = computed(() => Boolean(result.value.trim() || draft.value.trim() || context.value.trim() || instruction.value.trim()));

interface ActionChip {
  id: string;
  label: string;
  intent: WritingIntent;
  tone?: WritingTone;
  length?: WritingLength;
}

const activeChips = computed<ActionChip[]>(() => {
  if (!hasDraft.value) {
    const chips: ActionChip[] = [];
    if (context.value.trim()) {
      chips.push({id: 'reply', label: t('inputWriting.writing.actionReply'), intent: 'reply'});
      if (!draft.value.trim()) {
        chips.push(
          {id: 'reply-short', label: t('inputWriting.writing.actionReplyShort'), intent: 'reply', length: 'short'},
          {id: 'reply-formal', label: t('inputWriting.writing.actionReplyFormal'), intent: 'reply', tone: 'professional'},
        );
      }
    } else {
      chips.push({id: 'draft', label: t('inputWriting.writing.actionDraft'), intent: 'draft'});
    }
    if (draft.value.trim()) {
      chips.push(
        {id: 'polish', label: t('inputWriting.writing.actionPolish'), intent: 'polish'},
        {id: 'continue', label: t('inputWriting.writing.actionContinue'), intent: 'continue'},
        {id: 'translate', label: t('inputWriting.writing.actionTranslate'), intent: 'translate'},
      );
    }
    return chips;
  }
  return [
    {id: 'shorten', label: t('inputWriting.writing.actionShorten'), intent: 'shorten', length: 'short'},
    {id: 'expand', label: t('inputWriting.writing.actionExpand'), intent: 'expand', length: 'detailed'},
    {id: 'formal', label: t('inputWriting.writing.actionFormal'), intent: 'polish', tone: 'professional'},
    {id: 'friendly', label: t('inputWriting.writing.actionFriendly'), intent: 'polish', tone: 'friendly'},
    {id: 'continue', label: t('inputWriting.writing.actionContinue'), intent: 'continue'},
  ];
});

const referenceState = shallowRef<WritingReferenceState>({status: 'idle', text: ''});
const canUseBilingual = computed(() => !busy.value
  && !editing.value
  && showReferenceTranslation.value
  && referenceState.value.status === 'success'
  && Boolean(referenceState.value.text.trim()));

const referenceOwner = ref(0);
const referenceOwnerKey = () => JSON.stringify([
  service.value,
  configuredModel.value,
  config.value.proxy,
  config.value.token,
  config.value.customOpenAIProviders,
  resolveModelThinkingPreference(config.value.modelThinking, service.value, configuredModel.value),
]);
let observedReferenceOwnerKey = referenceOwnerKey();
watch(referenceOwnerKey, value => {
  observedReferenceOwnerKey = value;
  referenceOwner.value++;
});

const referenceSnapshot = () => ({
  session: props.sessionKey ?? 0,
  source: result.value,
  sourceLanguage: resultLanguage.value,
  language: targetReferenceLanguage.value,
  owner: referenceOwner.value,
  active: props.active
    && !busy.value
    && !currentVersion.value?.incomplete
    && !editing.value
    && showReferenceTranslation.value
    && config.value.on
    && config.value.writing.enabled
    && readiness.value.ready,
});

const referenceController = createWritingReference({
  changed: state => { referenceState.value = state; },
  canRecover: snapshot => referenceOwnerKey() === observedReferenceOwnerKey && JSON.stringify(referenceSnapshot()) === JSON.stringify(snapshot),
  stream: (source, target, handlers) => streamWriting({
    ...buildWritingReferenceRequest(`writing-reference-${crypto.randomUUID()}`, source, target),
    site: props.site,
  }, handlers),
});

watch(
  () => [
    props.active,
    props.sessionKey,
    result.value,
    resultLanguage.value,
    targetReferenceLanguage.value,
    showReferenceTranslation.value,
    referenceOwner.value,
    busy.value,
    editing.value,
    config.value.on,
    config.value.writing.enabled,
    readiness.value.ready,
    currentVersion.value?.incomplete,
  ],
  () => {
    referenceController.update(referenceSnapshot());
  },
  {immediate: true},
);

let generation = 0;
let cancel: (() => void) | undefined;
let disposed = false;
let pendingFrame = 0;
let bufferedPending = '';
let userScrolledAway = false;
const lastAttempt = shallowRef<{request: WritingRequest; clearInstruction: boolean; previousResult: string; label: string}>();

function clearPendingStreamFrame() {
  if (pendingFrame) {
    cancelAnimationFrame(pendingFrame);
    pendingFrame = 0;
  }
}

function clearCopyState() {
  clearTimeout(copyTimer);
  copyTimer = undefined;
  if (copied.value) {
    copied.value = false;
    if (notice.value === t('inputWriting.writing.copied')) notice.value = '';
  }
}

function capturePanelAction() {
  const owner = generation;
  const ownerSession = props.sessionKey;
  return () => !disposed && props.active && owner === generation && ownerSession === props.sessionKey;
}

function handlePreviewScroll() {
  const el = previewEl.value;
  if (!el) return;
  userScrolledAway = el.scrollHeight - el.scrollTop - el.clientHeight > 32;
}

function scrollPreviewToBottom() {
  void nextTick(() => {
    const el = previewEl.value;
    if (!el || userScrolledAway) return;
    el.scrollTop = el.scrollHeight;
  });
}

function resizeComposer() {
  const el = instructionInput.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight || 22, 96)}px`;
}

function focusInitialTarget() {
  if (disposed || !props.active || headerMenuOpen.value || languagePickerOpen.value || insertOptionsOpen.value) return;
  if (showSetupCard.value) {
    setupPrimaryBtn.value?.focus({preventScroll: true});
    return;
  }
  if (instructionInput.value && !instructionInput.value.disabled) {
    instructionInput.value.focus({preventScroll: true});
    return;
  }
  panel.value?.focus({preventScroll: true});
}

function onPopoverPositioned() {
  void nextTick(focusInitialTarget);
}

function stop() {
  generation++;
  clearPendingStreamFrame();
  cancel?.();
  cancel = undefined;
  if (busy.value) {
    const partial = (pending.value || bufferedPending).trim();
    if (partial) {
      saveVersion(partial, requestedService.value, actualModel.value, pendingVersionLabel, true, pendingSourceRequest);
    }
    notice.value = t('inputWriting.writing.stoppedKept');
    noticeRetryable.value = false;
  }
  pendingSourceRequest = undefined;
  bufferedPending = '';
  pending.value = '';
  busy.value = false;
}

function saveVersion(text: string, svc: string, model: string, label = '', incomplete = false, sourceRequest?: WritingRequest) {
  if (versions.value.length) versions.value[versionIndex.value].text = result.value;
  const last = versions.value.at(-1);
  if (
    last?.text !== text
    || last.service !== svc
    || last.model !== model
    || last.language !== requestedLanguage.value
    || last.incomplete !== incomplete
  ) {
    versions.value.push({text, service: svc, model, language: requestedLanguage.value, label, incomplete, sourceRequest});
  }
  if (versions.value.length > 5) versions.value.shift();
  versionIndex.value = versions.value.length - 1;
  result.value = text;
  resultService.value = svc;
  resultModel.value = model;
  resultLanguage.value = requestedLanguage.value;
}

function switchVersion(delta: number) {
  versions.value[versionIndex.value].text = result.value;
  versionIndex.value += delta;
  const version = versions.value[versionIndex.value];
  result.value = version.text;
  resultService.value = version.service;
  resultModel.value = version.model;
  resultLanguage.value = version.language;
  error.value = '';
  errorCode.value = null;
  applyFailed.value = false;
  lastFailedBilingual.value = false;
  notice.value = '';
  noticeRetryable.value = false;
}

function toggleLanguagePicker() {
  headerMenuOpen.value = false;
  insertOptionsOpen.value = false;
  languagePickerOpen.value = !languagePickerOpen.value;
}

function closeLanguagePicker(restoreFocus = false) {
  languagePickerOpen.value = false;
  if (restoreFocus) langTrigger.value?.focus({preventScroll: true});
}

function closeLangOnBlur(event: FocusEvent) {
  if (!langWrap.value?.contains(event.relatedTarget as Node | null)) languagePickerOpen.value = false;
}

function selectSessionLanguage(value: string) {
  const prevResolved = resolveWritingLanguage(sessionLanguage.value, config.value.to);
  const nextResolved = resolveWritingLanguage(value, config.value.to);
  sessionLanguage.value = value;
  closeLanguagePicker(true);
  if (result.value.trim() && (resultLanguage.value || prevResolved) !== nextResolved) {
    generate({overrideIntent: 'translate', preferenceOnly: true, label: t('inputWriting.writing.actionTranslate')});
  }
}

function toggleContext() {
  contextOpen.value = !contextOpen.value;
}

function clearContext() {
  context.value = '';
  contextOpen.value = false;
}

function toggleReference() {
  referenceOverride.value = !isReferenceOn.value;
}

async function toggleHeaderMenu() {
  languagePickerOpen.value = false;
  insertOptionsOpen.value = false;
  headerMenuOpen.value = !headerMenuOpen.value;
  if (!headerMenuOpen.value) return;
  await nextTick();
  moreWrap.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({preventScroll: true});
}

function openHeaderMenu() {
  languagePickerOpen.value = false;
  insertOptionsOpen.value = false;
  headerMenuOpen.value = true;
  void nextTick(() => moreWrap.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({preventScroll: true}));
}

function closeMoreOnBlur(event: FocusEvent) {
  if (!moreWrap.value?.contains(event.relatedTarget as Node | null)) headerMenuOpen.value = false;
}

function navigateMenu(container: HTMLElement | undefined, event: KeyboardEvent, closeFn: () => void) {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeFn();
    return;
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  event.stopPropagation();
  if (!container) return;
  const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
  if (!items.length) return;
  const active = (container.getRootNode() as Document | ShadowRoot).activeElement;
  const index = items.indexOf(active as HTMLButtonElement);
  items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus({preventScroll: true});
}

function handleHeaderMenuKeydown(event: KeyboardEvent) {
  navigateMenu(moreWrap.value, event, () => {
    headerMenuOpen.value = false;
    moreTrigger.value?.focus({preventScroll: true});
  });
}

function handleCloseClick() {
  stop();
  emit('close');
}

function handleHideOnSite() {
  headerMenuOpen.value = false;
  emit('hideOnSite');
}

function handleOpenSettingsFromMenu() {
  headerMenuOpen.value = false;
  void openSettings();
}

async function toggleInsertOptions(open?: boolean | Event) {
  languagePickerOpen.value = false;
  headerMenuOpen.value = false;
  insertOptionsOpen.value = open === true ? true : !insertOptionsOpen.value;
  if (!insertOptionsOpen.value) return;
  await nextTick();
  insertWrap.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({preventScroll: true});
}

function closeInsertOnBlur(event: FocusEvent) {
  if (!insertWrap.value?.contains(event.relatedTarget as Node | null)) insertOptionsOpen.value = false;
}

function handleInsertKeydown(event: KeyboardEvent) {
  navigateMenu(insertWrap.value, event, () => {
    insertOptionsOpen.value = false;
    insertToggleBtn.value?.focus({preventScroll: true});
  });
}

function handleComposerKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitComposer();
  }
}

function handlePanelKeydown(event: KeyboardEvent) {
  event.stopPropagation();
  if (event.isComposing || event.keyCode === 229) return;
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && hasDraft.value && !busy.value && result.value.trim() && !instruction.value.trim()) {
    event.preventDefault();
    if (props.applyDraft) void apply(primaryInsertMode.value);
    else void copy();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    if (languagePickerOpen.value) {
      closeLanguagePicker(true);
      return;
    }
    if (headerMenuOpen.value) {
      headerMenuOpen.value = false;
      moreTrigger.value?.focus({preventScroll: true});
      return;
    }
    if (insertOptionsOpen.value) {
      insertOptionsOpen.value = false;
      insertToggleBtn.value?.focus({preventScroll: true});
      return;
    }
    if (contextOpen.value) {
      contextOpen.value = false;
      return;
    }
    if (editing.value) {
      editing.value = false;
      return;
    }
    if (busy.value) {
      stop();
      return;
    }
    emit('close');
    return;
  }

  if (event.key === 'Tab' && panel.value) {
    const focusables = [...panel.value.querySelectorAll<HTMLElement>(
      'button:not(:disabled):not([tabindex="-1"]), textarea:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"]):not(:disabled)',
    )].filter(el => el.offsetParent !== null || el.getClientRects?.().length > 0 || el === instructionInput.value);
    if (!focusables.length) {
      event.preventDefault();
      panel.value.focus({preventScroll: true});
      return;
    }
    const root = panel.value.getRootNode() as Document | ShadowRoot;
    const activeEl = root.activeElement as HTMLElement | null;
    const currentIdx = activeEl ? focusables.indexOf(activeEl) : -1;
    if (event.shiftKey) {
      if (currentIdx <= 0) {
        event.preventDefault();
        focusables[focusables.length - 1].focus({preventScroll: true});
      }
    } else if (currentIdx === focusables.length - 1 || currentIdx === -1) {
      event.preventDefault();
      focusables[0].focus({preventScroll: true});
    }
  }
}

function submitComposer() {
  if (!instruction.value.trim()) return;
  generate({label: ''});
}

function runChip(chip: ActionChip) {
  const hasInstruction = Boolean(instruction.value.trim());
  if (chip.id === 'draft' && !hasDraft.value && !context.value.trim() && !hasInstruction && !draft.value.trim()) {
    instructionInput.value?.focus({preventScroll: true});
    return;
  }
  if (chip.tone) sessionTone.value = chip.tone;
  generate({
    overrideIntent: chip.intent,
    toneOverride: chip.tone,
    lengthOverride: chip.length,
    preferenceOnly: hasDraft.value || !hasInstruction || chip.intent === 'translate',
    label: chip.label,
  });
}

function canRunWriting(): boolean {
  return !busy.value && props.active && config.value.on && config.value.writing.enabled && readiness.value.ready;
}

function regenerate() {
  const version = currentVersion.value;
  if (version && !version.incomplete && !instruction.value.trim() && version.sourceRequest) {
    if (!canRunWriting()) return;
    run(
      {
        ...version.sourceRequest,
        context: context.value,
        language: resolveWritingLanguage(sessionLanguage.value, config.value.to),
      },
      false,
      t('inputWriting.writing.regenerate'),
    );
    return;
  }
  generate({label: t('inputWriting.writing.regenerate')});
}

function generate(optionsArg: {
  preferenceOnly?: boolean;
  overrideIntent?: WritingIntent;
  toneOverride?: WritingTone;
  lengthOverride?: WritingLength;
  label?: string;
} = {}) {
  if (!canRunWriting()) return;
  const question = optionsArg.preferenceOnly ? '' : instruction.value;
  const hasExisting = Boolean(result.value.trim());
  const source = hasExisting ? result.value : draft.value;
  if (!source.trim() && !context.value.trim() && !question.trim() && !optionsArg.overrideIntent) return;

  const action = optionsArg.overrideIntent ?? (hasExisting ? 'polish' : intent.value);
  const effectiveTone = optionsArg.toneOverride ?? sessionTone.value;
  const effectiveLength = optionsArg.lengthOverride ?? config.value.writing.length;
  const request: WritingRequest = {
    type: 'fluentReadWriting',
    action: 'run',
    requestId: '',
    purpose: 'main',
    intent: action,
    instruction: question,
    draft: source.slice(0, 12000),
    context: context.value,
    language: resolveWritingLanguage(sessionLanguage.value, config.value.to),
    tone: effectiveTone,
    length: effectiveLength,
    customPrompt: config.value.writing.customPrompt || undefined,
    site: props.site,
    ...(props.precheckHints?.length ? {precheckHints: props.precheckHints} : {}),
  };
  run(request, !optionsArg.preferenceOnly, optionsArg.label ?? '');
}

function retry() {
  const attempt = lastAttempt.value;
  if (!attempt || !canRunWriting()) return;
  run(
    {
      ...attempt.request,
      draft: result.value !== attempt.previousResult ? result.value.slice(0, 12000) : attempt.request.draft,
    },
    attempt.clearInstruction,
    attempt.label,
  );
}

function run(request: WritingRequest, clearInstruction: boolean, label: string) {
  stop();
  error.value = '';
  errorCode.value = null;
  applyFailed.value = false;
  lastFailedBilingual.value = false;
  notice.value = '';
  noticeRetryable.value = false;
  pending.value = '';
  bufferedPending = '';
  editing.value = false;
  languagePickerOpen.value = false;
  headerMenuOpen.value = false;
  insertOptionsOpen.value = false;
  userScrolledAway = false;
  busy.value = true;
  pendingVersionLabel = label;

  const owner = ++generation;
  const snapshot: WritingRequest = {...request, requestId: `writing-${crypto.randomUUID()}`};
  pendingSourceRequest = snapshot;
  lastAttempt.value = {request: snapshot, clearInstruction, previousResult: result.value, label};
  requestedLanguage.value = snapshot.language;
  requestedService.value = service.value;
  actualModel.value = configuredModel.value;

  try {
    const abort = streamWriting(snapshot, {
      progress(value) {
        if (owner !== generation || !busy.value) return;
        if (value.kind === 'text') {
          bufferedPending = value.text;
          if (!pendingFrame) {
            pendingFrame = requestAnimationFrame(() => {
              pendingFrame = 0;
              if (owner !== generation || !busy.value) return;
              pending.value = bufferedPending;
              scrollPreviewToBottom();
            });
          }
        } else {
          requestedService.value = value.service;
          actualModel.value = value.model;
        }
      },
      result(value) {
        if (owner !== generation || !busy.value) return;
        clearPendingStreamFrame();
        const partial = (pending.value || bufferedPending).trim();
        busy.value = false;
        cancel = undefined;
        pending.value = '';
        bufferedPending = '';
        pendingSourceRequest = undefined;

        if (!value.success && !result.value.trim() && partial) {
          saveVersion(partial, requestedService.value, actualModel.value, label, true, snapshot);
        }
        if (value.success && value.text.trim()) {
          saveVersion(value.text, value.service, value.model, label, false, snapshot);
          if (clearInstruction && instruction.value === snapshot.instruction) {
            instruction.value = '';
            void nextTick(resizeComposer);
          }
          lastAttempt.value = undefined;
        } else {
          if (lastAttempt.value) lastAttempt.value.previousResult = result.value;
          if (!value.success && value.cancelled) {
            notice.value = value.error || t('inputWriting.writing.stoppedKept');
            noticeRetryable.value = true;
          } else {
            error.value = value.success ? t('inputWriting.input.errorGeneric') : value.error;
            errorCode.value = value.success ? 'unknown' : (value.errorCode ?? 'unknown');
          }
        }
      },
    });
    if (owner === generation && busy.value) cancel = abort;
    else abort();
  } catch {
    clearPendingStreamFrame();
    busy.value = false;
    pending.value = '';
    bufferedPending = '';
    error.value = t('inputWriting.input.errorGeneric');
    errorCode.value = 'unavailable';
  }
}

function replyText(bilingual = false): string {
  if (!result.value.trim() || (bilingual && !canUseBilingual.value)) return '';
  const text = bilingual ? `${result.value.trim()}\n\n${referenceState.value.text.trim()}` : result.value;
  return props.plainTextOutput ? writingPlainText(text) : text;
}

function fallbackExecCopy(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('data-fluent-read-ui', 'writing-copy-helper');
    textarea.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
    document.body.appendChild(textarea);
    try {
      textarea.focus?.({preventScroll: true});
      textarea.select?.();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      return Boolean(ok);
    } finally {
      textarea.remove();
    }
  } catch {
    return false;
  }
}

async function copy(bilingual = false) {
  insertOptionsOpen.value = false;
  const text = replyText(bilingual);
  const current = capturePanelAction();
  if (!text || !current()) return;
  let success = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      success = true;
    } else {
      success = fallbackExecCopy(text);
    }
  } catch {
    success = fallbackExecCopy(text);
  }
  if (!current() || replyText(bilingual) !== text) return;
  if (success) {
    copied.value = true;
    applyFailed.value = false;
    lastFailedBilingual.value = false;
    error.value = '';
    errorCode.value = null;
    const copiedNotice = t('inputWriting.writing.copied');
    notice.value = copiedNotice;
    noticeRetryable.value = false;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.value = false;
      if (notice.value === copiedNotice) notice.value = '';
      copyTimer = undefined;
    }, 1500);
  } else {
    error.value = t('inputWriting.input.tooltipCopyFailed');
    errorCode.value = 'unknown';
  }
}

async function apply(mode: WritingApplyMode = 'replace', bilingual = false) {
  insertOptionsOpen.value = false;
  if (applying.value) return;
  const text = replyText(bilingual);
  const current = capturePanelAction();
  if (!text || !current()) return;
  applying.value = true;
  applyFailed.value = false;
  lastFailedBilingual.value = false;
  try {
    const failure = await props.applyDraft?.(text, mode);
    if (!current()) return;
    if (failure) {
      error.value = failure;
      errorCode.value = 'unknown';
      applyFailed.value = true;
      lastFailedBilingual.value = bilingual;
    }
  } finally {
    applying.value = false;
  }
}

async function openSettings() {
  const current = capturePanelAction();
  if (!current()) return;
  try {
    await browser.runtime.sendMessage({
      type: 'openOptionsPage',
      section: 'settings-writing',
      target: 'writing-assistant-settings',
    });
  } catch {
    if (current()) {
      error.value = t('inputWriting.writing.configureService');
      errorCode.value = 'unavailable';
    }
  }
}

watch(
  () => [props.active, props.sessionKey] as const,
  () => {
    insertOptionsOpen.value = false;
    languagePickerOpen.value = false;
    headerMenuOpen.value = false;
    clearCopyState();
    if (currentSession !== props.sessionKey) {
      stop();
      currentSession = props.sessionKey;
      draft.value = props.initialDraft ?? '';
      context.value = props.initialContext ?? '';
      intent.value = props.initialIntent ?? 'reply';
      instruction.value = '';
      result.value = '';
      resultService.value = '';
      resultModel.value = '';
      resultLanguage.value = '';
      requestedLanguage.value = '';
      actualModel.value = '';
      requestedService.value = '';
      error.value = '';
      errorCode.value = null;
      applyFailed.value = false;
      lastFailedBilingual.value = false;
      notice.value = '';
      noticeRetryable.value = false;
      contextOpen.value = false;
      editing.value = false;
      versions.value = [];
      versionIndex.value = 0;
      lastAttempt.value = undefined;
      sessionLanguage.value = config.value.writing.language;
      sessionTone.value = config.value.writing.tone;
      referenceOverride.value = null;
      void nextTick(resizeComposer);
    } else if (props.active && busy.value && bufferedPending && pending.value !== bufferedPending) {
      pending.value = bufferedPending;
      scrollPreviewToBottom();
    }
  },
  {immediate: true},
);

watch(
  () => readiness.value.ready,
  ready => {
    if (ready && isSettingsError.value) {
      error.value = '';
      errorCode.value = null;
    }
  },
);

watch(
  () => JSON.stringify([config.value.on, config.value.writing.enabled, service.value, configuredModel.value]),
  stop,
);

onBeforeUnmount(() => {
  disposed = true;
  clearCopyState();
  clearPendingStreamFrame();
  referenceController.dispose();
  stop();
});

defineExpose({openHeaderMenu, stop, isBusy: () => busy.value});
</script>
<style scoped>
.writing-panel {
  --w-bg: #ffffff;
  --w-soft: #f6f7fa;
  --w-stage-bg: #fafbfd;
  --w-hover: #eef1f6;
  --w-ink: #1f2937;
  --w-muted: #5b6577;
  --w-line: #e4e8f0;
  --w-brand: #d93867;
  --w-brand-hover: #c42d5a;
  --w-brand-accent: #d93867;
  --w-brand-soft: #fdf0f4;
  --w-context-bg: #eef8f2;
  --w-context-hover: #e2f3e9;
  --w-context-ink: #17663e;
  --w-context-dot: #1f9d5a;
  --w-danger: #c43d32;
  --w-success: #1a7f4b;
  --w-popover-bg: #ffffff;
  --w-popover-border: var(--w-line);
  --w-popover-shadow: 0 10px 28px rgba(15, 23, 42, 0.16);
  --el-border-color-lighter: var(--w-line);
  --el-fill-color-lighter: var(--w-soft);
  --el-fill-color-light: var(--w-hover);
  --el-text-color-regular: var(--w-ink);
  --el-color-primary: var(--w-brand);
  container-type: inline-size;
  position: relative;
  width: 100%;
  height: auto;
  max-height: min(490px, 68dvh);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  background: var(--w-bg);
  color: var(--w-ink);
  border: 1px solid var(--w-line);
  border-radius: 14px;
  box-shadow: 0 12px 36px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06);
  font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  text-align: left;
  color-scheme: light;
  overflow: visible;
  outline: none;
}
.writing-panel.is-dark {
  --w-bg: #1c1f26;
  --w-soft: #252933;
  --w-stage-bg: #222630;
  --w-hover: #2f3442;
  --w-ink: #eef1f7;
  --w-muted: #9da6b8;
  --w-line: #343947;
  --w-brand: #d93867;
  --w-brand-hover: #e54776;
  --w-brand-accent: #f67da2;
  --w-brand-soft: #3a222d;
  --w-context-bg: #1b2f26;
  --w-context-hover: #213a2e;
  --w-context-ink: #72d6a0;
  --w-context-dot: #3cc67d;
  --w-danger: #f28379;
  --w-success: #4cc38a;
  --w-popover-bg: #252933;
  --w-popover-border: #43495a;
  --w-popover-shadow: 0 14px 36px rgba(0, 0, 0, 0.52);
  color-scheme: dark;
  box-shadow: 0 16px 42px rgba(0, 0, 0, 0.5);
}
.writing-panel.is-dark :deep(.fr-reading-markdown) {
  --fr-answer-soft: var(--w-soft);
  --fr-answer-code: var(--w-hover);
  --fr-answer-border: var(--w-line);
  --fr-answer-accent: var(--w-brand-accent);
  --fr-answer-quote: var(--w-muted);
}
.writing-panel :deep(*) {
  box-sizing: border-box;
}
.writing-panel :deep(button),
.writing-panel :deep(textarea),
.writing-panel :deep(input) {
  font: inherit;
  color: inherit;
}
.writing-panel :deep(button) {
  cursor: pointer;
}
.writing-panel :deep(:is(button, input, textarea):not(.writing-composer-input):not(.writing-context-editor):not(.writing-output-editor):not(.writing-lang-search):focus-visible) {
  outline: 2px solid var(--w-brand-accent);
  outline-offset: 2px;
}
.writing-panel :deep(:disabled) {
  opacity: 0.48;
  cursor: default;
}

.writing-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
  padding: 9px 12px;
  border-bottom: 1px solid var(--w-line);
}
.writing-header-brand {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.writing-mark {
  width: 18px;
  height: 18px;
  object-fit: contain;
  flex-shrink: 0;
}
.writing-brand {
  margin: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 13px;
  font-weight: 650;
  line-height: 1.3;
  white-space: nowrap;
}
.writing-provider {
  max-width: 92px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--w-soft);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--w-muted);
  flex-shrink: 0;
}
@container (max-width: 450px) {
  .writing-provider {
    display: none;
  }
}
.writing-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  min-width: 0;
  flex-shrink: 0;
}
.writing-header-divider {
  width: 1px;
  height: 14px;
  background: var(--w-line);
  flex-shrink: 0;
}
.writing-dropdown-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
}

.writing-context-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  min-width: 0;
  max-width: 132px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: var(--w-context-bg);
  color: var(--w-context-ink);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.writing-context-pill > span:last-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.writing-context-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--w-context-dot);
  flex-shrink: 0;
}
.writing-context-pill:hover {
  background: var(--w-context-hover);
}
.writing-context-pill.is-active {
  background: var(--w-brand-soft);
  border-color: var(--w-brand-accent);
  color: var(--w-brand-accent);
}
.writing-context-pill.is-active .writing-context-dot {
  background: var(--w-brand-accent);
}

.writing-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  min-width: 0;
  padding: 0 9px;
  border: 1px solid var(--w-line);
  border-radius: 7px;
  background: var(--w-bg);
  color: var(--w-ink);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  max-width: 140px;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.writing-pill-btn > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.writing-pill-btn:hover:not(:disabled) {
  background: var(--w-soft);
  border-color: var(--w-brand-accent);
}
.writing-pill-btn.is-active {
  background: var(--w-brand-soft);
  border-color: var(--w-brand-accent);
  color: var(--w-brand-accent);
}
.writing-caret {
  width: 11px;
  height: 11px;
  color: var(--w-muted);
  flex-shrink: 0;
  transition: transform 0.14s ease;
}
.writing-pill-btn[aria-expanded='true'] .writing-caret {
  transform: rotate(180deg);
}

.writing-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--w-muted);
  flex-shrink: 0;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.writing-icon-btn.sm {
  width: 24px;
  height: 24px;
}
.writing-icon-btn svg {
  width: 15px;
  height: 15px;
}
.writing-icon-btn:hover:not(:disabled) {
  background: var(--w-hover);
  color: var(--w-ink);
}
.writing-icon-btn.is-active {
  background: var(--w-brand-soft);
  color: var(--w-brand-accent);
}
.writing-icon-btn .is-success {
  color: var(--w-success);
}

.writing-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 25;
  min-width: 168px;
  padding: 4px;
  background: var(--w-popover-bg);
  border: 1px solid var(--w-popover-border);
  border-radius: 10px;
  box-shadow: var(--w-popover-shadow);
}
.writing-menu button {
  display: block;
  width: 100%;
  border: 0;
  border-radius: 6px;
  background: transparent;
  padding: 7px 10px;
  text-align: left;
  font-size: 12.5px;
  color: var(--w-ink);
  white-space: nowrap;
}
.writing-menu button:hover:not(:disabled) {
  background: var(--w-hover);
}

.writing-setup {
  padding: 14px 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.writing-setup-msg {
  margin: 0;
  font-size: 13px;
  color: var(--w-muted);
  line-height: 1.55;
}
.writing-setup-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.writing-context-drawer {
  margin: 8px 12px 0;
  padding: 8px 10px;
  border: 1px solid var(--w-line);
  border-radius: 9px;
  background: var(--w-soft);
  flex-shrink: 0;
}
.writing-context-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.writing-context-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--w-muted);
}
.writing-context-count {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--w-hover);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.writing-context-clear {
  border: 0;
  padding: 2px 6px;
  border-radius: 5px;
  background: transparent;
  color: var(--w-muted);
  font-size: 11.5px;
  line-height: 1.2;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.writing-context-clear:hover {
  background: var(--w-hover);
  color: var(--w-danger);
}
.writing-context-editor {
  display: block;
  width: 100%;
  resize: vertical;
  max-height: min(116px, 20dvh);
  scrollbar-width: thin;
  padding: 7px 9px;
  border: 1px solid var(--w-line);
  border-radius: 7px;
  background: var(--w-bg);
  color: var(--w-ink);
  font-size: 12px;
  line-height: 1.55;
  outline: none;
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}
.writing-context-editor:focus-visible {
  border-color: var(--w-brand-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--w-brand-accent) 18%, transparent);
  outline: none;
}

.writing-banner,
.writing-selection-hint {
  margin: 8px 12px 0;
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.45;
  flex-shrink: 0;
}
.writing-banner {
  background: var(--w-soft);
  border: 1px solid var(--w-line);
  color: var(--w-muted);
}
.writing-selection-hint {
  background: var(--w-brand-soft);
  border: 1px solid color-mix(in srgb, var(--w-brand-accent) 26%, transparent);
  color: var(--w-brand-accent);
}

.writing-stage {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  margin: 10px 12px 0;
  border: 1px solid var(--w-line);
  border-radius: 10px;
  background: var(--w-stage-bg);
  overflow: visible;
}
.writing-stage-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
  padding: 6px 8px 6px 10px;
  border-bottom: 1px solid var(--w-line);
}
.writing-versions {
  display: flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
}
.writing-version-label,
.writing-streaming-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--w-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.writing-streaming-label::before {
  content: '';
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--w-brand-accent);
  flex-shrink: 0;
  animation: writing-pulse 1.2s ease-in-out infinite;
}
.writing-stage-tools {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}
.writing-ref-toggle {
  height: 24px;
  padding: 0 8px;
  font-size: 11.5px;
}

.writing-preview,
.writing-output-editor {
  display: block;
  width: 100%;
  flex: 1 1 auto;
  min-height: 72px;
  max-height: 215px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.writing-output-editor {
  resize: none;
  border: 0;
  border-radius: 0;
  background: var(--w-bg);
  outline: none;
}
.writing-output-editor:focus-visible {
  box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--w-brand-accent) 45%, transparent);
  outline: none;
}
.writing-preview :deep(.fr-reading-markdown) {
  font-size: 13px;
  line-height: 1.65;
}
.writing-skeleton {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 0;
}
.writing-skeleton span {
  display: block;
  height: 12px;
  border-radius: 6px;
  background: linear-gradient(90deg, var(--w-soft) 25%, var(--w-hover) 50%, var(--w-soft) 75%);
  background-size: 200% 100%;
  animation: writing-shimmer 1.4s ease-in-out infinite;
}
.writing-skeleton span:first-child {
  width: 88%;
}
.writing-skeleton span:last-child {
  width: 62%;
}

.writing-translation {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--w-bg);
  border: 1px solid var(--w-line);
}
.writing-translation h4 {
  margin: 0 0 4px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--w-muted);
}
.writing-translation > p {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--w-muted);
}

.writing-footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 8px 7px 12px;
  border-top: 1px solid var(--w-line);
  background: var(--w-bg);
  border-radius: 0 0 9px 9px;
  flex-shrink: 0;
}
.writing-copy-hint,
.writing-shortcut-hint {
  margin: 0;
  font-size: 11.5px;
  color: var(--w-muted);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.writing-footer-spacer {
  flex: 1;
}

.writing-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 9px 12px 0;
  flex-shrink: 0;
}
.writing-chip {
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--w-line);
  border-radius: 999px;
  background: var(--w-bg);
  color: var(--w-ink);
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  transition: border-color 0.12s ease, background-color 0.12s ease, color 0.12s ease;
}
.writing-chip:hover,
.writing-chip.is-active {
  border-color: var(--w-brand-accent);
  background: var(--w-brand-soft);
  color: var(--w-brand-accent);
}
.writing-chip.is-active {
  font-weight: 600;
}

.writing-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 29px;
  padding: 0 12px;
  border: 1px solid var(--w-line);
  border-radius: 7px;
  background: var(--w-soft);
  color: var(--w-ink);
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}
.writing-btn:hover:not(:disabled) {
  background: var(--w-hover);
}
.writing-btn.primary {
  background: var(--w-brand);
  border-color: var(--w-brand);
  color: #ffffff;
  font-weight: 600;
}
.writing-btn.primary:hover:not(:disabled) {
  background: var(--w-brand-hover);
  border-color: var(--w-brand-hover);
}
.writing-btn-icon {
  width: 14px;
  height: 14px;
}

.writing-insert-group {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
}
.writing-insert-group > .writing-btn:first-child:not(:last-child) {
  border-radius: 7px 0 0 7px;
  border-right: 0;
}
.writing-insert-group > .writing-btn:focus-visible {
  position: relative;
  z-index: 1;
}
.writing-btn.primary.writing-insert-toggle {
  width: 26px;
  padding: 0;
  border-radius: 0 7px 7px 0;
  border-left: 1px solid rgba(255, 255, 255, 0.32);
}
.writing-btn.primary.writing-insert-toggle:hover:not(:disabled) {
  border-left-color: rgba(255, 255, 255, 0.32);
}
.writing-insert-toggle svg {
  width: 12px;
  height: 12px;
}
.writing-insert-menu {
  top: auto;
  bottom: calc(100% + 6px);
}

.writing-composer {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  margin: 8px 12px 10px;
  padding: 7px 8px 7px 11px;
  border: 1px solid var(--w-line);
  border-radius: 10px;
  background: var(--w-soft);
  flex-shrink: 0;
  transition: border-color 0.12s ease, box-shadow 0.12s ease, background-color 0.12s ease;
}
.writing-composer:focus-within {
  background: var(--w-bg);
  border-color: var(--w-brand-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--w-brand-accent) 16%, transparent);
}
.writing-composer textarea {
  flex: 1;
  min-width: 0;
  min-height: 22px;
  max-height: 96px;
  scrollbar-width: thin;
  resize: none;
  border: 0;
  padding: 2px 0;
  background: transparent;
  color: var(--w-ink);
  font-size: 13px;
  line-height: 1.45;
  outline: none;
  overflow-y: auto;
}
.writing-composer textarea::placeholder {
  color: var(--w-muted);
}
.writing-send-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: var(--w-brand);
  color: #ffffff;
  flex-shrink: 0;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.writing-send-btn:hover:not(:disabled) {
  background: var(--w-brand-hover);
}
.writing-send-btn:disabled {
  opacity: 1;
  background: var(--w-hover);
  color: var(--w-muted);
}
.writing-send-btn svg {
  width: 15px;
  height: 15px;
}

.writing-error,
.writing-notice {
  margin: 0 12px 10px;
  font-size: 12px;
  line-height: 1.45;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  flex-shrink: 0;
}
.writing-error {
  color: var(--w-danger);
}
.writing-notice {
  color: var(--w-muted);
}
.writing-link-btn {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--w-brand-accent);
  font-size: 12px;
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 2px;
}

@keyframes writing-pulse {
  0%, 100% {
    opacity: 0.4;
    transform: scale(0.85);
  }
  50% {
    opacity: 1;
    transform: scale(1);
  }
}
@keyframes writing-shimmer {
  0% {
    background-position: 100% 0;
  }
  100% {
    background-position: -100% 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .writing-streaming-label::before,
  .writing-skeleton span {
    animation: none;
  }
  .writing-context-pill,
  .writing-context-clear,
  .writing-pill-btn,
  .writing-caret,
  .writing-icon-btn,
  .writing-context-editor,
  .writing-output-editor,
  .writing-chip,
  .writing-btn,
  .writing-composer,
  .writing-send-btn {
    transition: none;
  }
}
</style>
