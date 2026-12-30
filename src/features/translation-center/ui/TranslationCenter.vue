<!--
 * @file src/features/translation-center/ui/TranslationCenter.vue
 * 文件职责：提供以原文输入和多服务译文对照为核心的紧凑翻译工作台，保证长文本与多服务卡片完整展示并流畅滚动。
 * 主要内容：设置页与原生侧边栏共用输入、服务选择、会话状态与配置补丁持久化；界面去除了冗余说明和重复底部工具条，将布局切换、复制、单卡重译、配置和移除等高频操作 icon 化并收拢到紧凑工具栏与卡片吸顶头部；结果列表显式采用 max-content 行高并移除卡片裁切，修复长译文和多服务截断问题；支持文本变更后打断过期在途任务并立即重译，保留侧栏 Enter 快捷翻译和 userscript 裁剪契约。
 * 模块边界：不实现 provider 协议、不保存原文和译文、不更改网页默认服务；纯顺序、筛选与状态计算委托给 model/workspace 与 model/comparison，设置导航交给外层，卸载时释放页面监听器和请求。
 -->
<template>
  <section class="translation-center" :class="{'is-sidebar': surface === 'sidebar'}" :aria-label="translateLegacy('翻译中心')">
    <div v-if="saveState === 'error'" class="translation-center-intro" role="alert">
      <button class="text-button" type="button" @click="retrySave">{{ ct('saveError') }}</button>
    </div>
    <p v-if="hiddenUnavailableServices.length" class="translation-capability-warning" role="status">
      {{ translateLegacy('部分对比服务在当前环境不可用。') }}
    </p>
    <div class="translation-center-layout">
      <section class="translation-input-panel" :aria-label="ct('input')">
        <h3 v-if="surface !== 'sidebar'" id="translation-input-title" class="sr-only">{{ ct('input') }}</h3>
        <div class="translation-center-toolbar">
          <div class="language-picker-group">
            <UiSelectLite
              id="translation-center-source"
              :model-value="sourceLanguage"
              :options="sourceSelectOptions"
              :aria-label="ct('source')"
              :title="languageLabel(sourceLanguage)"
              :wrap-label="false"
              :show-search-icon="false"
              :search-placeholder="t('select.search')"
              :no-match-text="t('select.noMatch')"
              :no-data-text="t('select.noData')"
              filterable
              ignore-i18n
              @visible-change="sourceMenuOpen = $event"
              @update:model-value="handleSourceLanguageChange"
            >
              <template #label>
                <span data-i18n-ignore>{{ sourceMenuOpen ? t('select.search') : languageLabel(sourceLanguage).split(' / ')[0] }}</span>
              </template>
            </UiSelectLite>
          </div>
          <button
            class="language-swap-button icon-button"
            type="button"
            :aria-label="ct('swap')"
            :title="ct(sourceLanguage === 'auto' ? 'swapAuto' : 'swap')"
            :disabled="sourceLanguage === 'auto'"
            @click="swapLanguages"
          >
            <UiIcon name="swap" :size="16" />
          </button>
          <div class="language-picker-group">
            <UiSelectLite
              id="translation-center-target"
              :model-value="targetLanguage"
              :options="targetSelectOptions"
              :aria-label="ct('target')"
              :title="languageLabel(targetLanguage)"
              :wrap-label="false"
              :show-search-icon="false"
              :search-placeholder="t('select.search')"
              :no-match-text="t('select.noMatch')"
              :no-data-text="t('select.noData')"
              filterable
              ignore-i18n
              @visible-change="targetMenuOpen = $event"
              @update:model-value="handleTargetLanguageChange"
            >
              <template #label>
                <span data-i18n-ignore>{{ targetMenuOpen ? t('select.search') : languageLabel(targetLanguage).split(' / ')[0] }}</span>
              </template>
            </UiSelectLite>
          </div>
          <button
            v-if="surface !== 'sidebar' && sourceText"
            class="input-clear-button icon-button"
            type="button"
            :aria-label="ct('clear')"
            :title="ct('clear')"
            @click="clearSource"
          >
            <UiIcon name="close" :size="15" />
          </button>
        </div>

        <div class="translation-editor">
          <textarea
            ref="sourceEditor"
            v-model="sourceText" data-i18n-ignore
            :maxlength="editorMaxLength"
            :placeholder="ct('placeholder')"
            :aria-label="ct('input')"
            :aria-describedby="surface === 'sidebar' ? 'sidebar-input-help' : 'translation-input-help'"
            :title="surface === 'sidebar' ? t('sidepanel.keyboardHint') : undefined"
            @keydown="handleEditorKeydown"
            @paste="handleEditorPaste"
          />
          <button
            v-if="surface === 'sidebar' && sourceText"
            class="sidebar-clear-button icon-button"
            type="button"
            :aria-label="ct('clear')"
            :title="ct('clear')"
            @click="clearSource"
          >
            <UiIcon name="close" :size="16" />
          </button>
          <button
            v-if="!sourceText && surface !== 'sidebar'"
            class="example-button"
            type="button"
            @click="useExample"
          >
            <UiIcon name="pen" :size="14" />{{ ct('example') }}
          </button>
        </div>

        <p v-if="!translationEnabled" class="input-notice translation-paused" role="status">
          {{ t('popup.heroDisabled') }} ·
          <button v-if="surface === 'sidebar'" class="text-button" type="button" @click="emit('configure-general')">
            {{ translateLegacy('通用设置') }}
          </button>
          <a v-else href="#settings-general">{{ translateLegacy('通用设置') }}</a>
        </p>
        <p v-if="sameLanguage" class="input-notice" role="status">{{ ct('sameLanguage') }}</p>
        <p v-if="!readyCards.length && surface !== 'sidebar'" class="input-notice" role="status">{{ ct('noReady') }}</p>
        <p v-if="pasteNotice && surface !== 'sidebar'" class="input-notice is-warning" role="status">{{ pasteNotice }}</p>
        <p v-if="overLimitReadyCount && surface !== 'sidebar'" class="input-notice is-warning" role="status">
          {{ ct('overLimitMixed', {count: overLimitReadyCount, limit: MAX_COMPARISON_TEXT_LENGTH.toLocaleString()}) }}
        </p>
        <p v-if="showLongTextHint && surface !== 'sidebar'" class="input-notice" role="status">{{ ct('longTextHint') }}</p>

        <div class="translation-input-footer">
          <div v-if="surface !== 'sidebar'" class="translation-input-meta">
            <span
              class="char-count"
              :class="{'is-near-limit': sourceText.length >= nearLimitThreshold}"
              :title="limitTooltip"
            >
              {{ sourceText.length.toLocaleString() }} / {{ editorMaxLength.toLocaleString() }}
            </span>
            <span v-if="isRunning" class="run-progress" role="status">
              {{ ct('progress', {done: settledCount, total: requestedCount}) }}
            </span>
            <span class="hint-icon" :title="ct('privacy')" :aria-label="ct('privacy')">
              <UiIcon name="info" :size="14" />
            </span>
            <span id="translation-input-help" class="sr-only">{{ ct('privacy') }}</span>
          </div>
          <div class="translation-input-actions">
            <button v-if="isRunning" class="translate-stop-button" type="button" @click="session.stop()">
              <UiIcon name="close" :size="15" />{{ ct('stop') }}
            </button>
            <button
              v-else
              class="translate-primary-button fr-shimmer-cta"
              type="button"
              :disabled="!canTranslate"
              @click="runTranslation"
            >
              <UiIcon name="translate" :size="16" />{{ ct(state.run ? 'again' : 'start') }}
              <kbd v-if="surface !== 'sidebar'">{{ shortcutLabel }}</kbd>
            </button>
          </div>
          <p v-if="surface === 'sidebar'" id="sidebar-input-help" class="sidebar-keyboard-hint">
            {{ t('sidepanel.keyboardHint') }}
          </p>
        </div>
      </section>

      <section class="translation-results-panel" :aria-label="ct('results')">
        <div class="translation-panel-heading results-heading">
          <div v-if="surface !== 'sidebar'" class="results-title-group">
            <h3 id="translation-results-title">{{ ct('results') }}</h3>
            <span class="result-count">{{ cards.length }}</span>
            <span class="hint-icon" :title="ct('selectionHint')" :aria-label="ct('selectionHint')">
              <UiIcon name="info" :size="14" />
            </span>
            <span v-if="saveState === 'saved'" class="save-status" role="status">{{ ct('saved') }}</span>
          </div>
          <button
            v-if="surface === 'sidebar' && cards.length === 1 && cards[0].status === 'success'"
            class="text-button sidebar-copy-button"
            type="button"
            @click="copyResult(cards[0])"
          >
            {{ ct(copiedService === cards[0].service ? 'copied' : 'copy') }}
          </button>

          <div class="results-toolbar-right">
            <div v-if="surface !== 'sidebar'" class="results-controls">
              <div class="results-layout-control" role="group" :aria-label="ct('layout')">
                <button
                  type="button"
                  :aria-pressed="resultLayout === 'list'"
                  :aria-label="ct('list')"
                  :title="ct('list')"
                  @click="setLayout('list')"
                >
                  <UiIcon name="card" :size="15" />
                </button>
                <button
                  type="button"
                  :aria-pressed="resultLayout === 'grid'"
                  :aria-label="ct('grid')"
                  :title="ct('grid')"
                  @click="setLayout('grid')"
                >
                  <UiIcon name="layout" :size="15" />
                </button>
              </div>
              <button
                v-if="incompleteCards.length"
                class="retry-incomplete-button icon-pill-button"
                type="button"
                :aria-label="ct('retryIncomplete')"
                :title="ct('retryIncomplete')"
                :disabled="!canTranslate"
                @click="retryIncomplete"
              >
                <UiIcon name="refresh" :size="14" />
                <span>{{ incompleteCards.length }}</span>
              </button>
              <button
                class="copy-all-button icon-button"
                :class="{'is-copied': copiedService === 'all'}"
                type="button"
                :aria-label="ct(copiedService === 'all' ? 'copied' : 'copyAll')"
                :title="ct(copiedService === 'all' ? 'copied' : 'copyAll')"
                :disabled="!successfulCards.length"
                @click="copyAllResults"
              >
                <FrMorphIcon name="copy" :active="copiedService === 'all'" :size="15" />
              </button>
            </div>

            <div ref="servicePicker" class="translation-center-service-picker">
              <button
                ref="servicePickerTrigger"
                class="add-service-button"
                type="button"
                :aria-label="ct('manage')"
                :title="ct('manage')"
                :aria-expanded="servicePickerOpen"
                aria-controls="translation-service-picker"
                aria-haspopup="dialog"
                @click="toggleServicePicker"
              >
                <UiIcon :name="surface === 'sidebar' ? 'sliders' : 'plus'" :size="15" />
                <span class="service-picker-label" data-i18n-ignore>
                  {{ surface === 'sidebar' && cards.length === 1 ? serviceLabel(cards[0].service) : ct('manage') }}
                </span>
                <span v-if="surface === 'sidebar' && cards.length > 1" class="service-picker-count">{{ cards.length }}</span>
                <UiIcon v-if="surface === 'sidebar'" name="chevron-down" :size="13" />
              </button>

              <Transition name="fr-popover-fade">
                <div
                  v-if="servicePickerOpen"
                  id="translation-service-picker"
                  class="service-picker-popover"
                  role="dialog"
                  :aria-label="ct('manageTitle')"
                  @keydown.esc.stop.prevent="closePicker(true)"
                >
                  <header class="service-picker-header">
                    <div>
                      <strong>{{ ct('manageTitle') }}</strong>
                    </div>
                    <button
                      class="service-picker-close icon-button"
                      type="button"
                      :aria-label="ct('close')"
                      @click="closePicker(true)"
                    >
                      <UiIcon name="close" :size="16" />
                    </button>
                  </header>
                  <label class="service-picker-search">
                    <UiIcon name="search" :size="16" />
                    <input
                      ref="serviceSearch"
                      v-model.trim="serviceSearchQuery"
                      type="search"
                      :placeholder="ct('search')"
                      :aria-label="ct('search')"
                    />
                  </label>
                  <div class="service-picker-groups">
                    <section v-for="group in filteredServiceGroups" :key="group.key" class="service-picker-group">
                      <div class="service-picker-group-heading">
                        <strong>{{ group.label }}</strong>
                        <span v-if="surface !== 'sidebar'">{{ group.items.length }}</span>
                      </div>
                      <div v-for="item in group.items" :key="item.value" class="service-picker-row">
                        <button
                          type="button"
                          class="service-picker-option"
                          :aria-pressed="selectedServiceValues.has(item.value)"
                          :disabled="selectedServiceValues.has(item.value) && cards.length <= 1"
                          @click="toggleService(item.value)"
                        >
                          <ServiceIcon :service="item.value" :label="item.label" size="small" />
                          <span class="service-picker-option-copy">
                            <strong data-i18n-ignore>{{ item.label }}</strong>
                            <small data-i18n-ignore>{{ item.model || serviceCategory(item.value) }}</small>
                          </span>
                          <UiIcon :name="selectedServiceValues.has(item.value) ? 'check' : 'plus'" :size="16" />
                        </button>
                        <button
                          v-if="item.warning"
                          class="picker-configure text-button"
                          type="button"
                          :aria-label="ct('configureNamed', {service: item.label})"
                          @click="configureService(item.value)"
                        >
                          {{ ct('needsConfig') }}<UiIcon name="external" :size="12" />
                        </button>
                      </div>
                    </section>
                    <p v-if="!filteredServiceGroups.length" class="picker-empty">{{ ct('noMatch') }}</p>
                  </div>
                  <footer v-if="surface !== 'sidebar'" class="service-picker-footer">
                    {{ ct('selected', {count: cards.length}) }}
                  </footer>
                </div>
              </Transition>
            </div>
          </div>
        </div>

        <div v-if="staleCount" class="results-stale-notice" role="status">
          <span class="results-stale-copy">
            <UiIcon name="info" :size="14" />
            <span>{{ ct(surface === 'sidebar' ? 'stale' : 'staleHint') }}</span>
          </span>
          <button
            v-if="surface !== 'sidebar' && canTranslate && !isRunning"
            class="text-button stale-refresh-all"
            type="button"
            @click="runTranslation"
          >
            <UiIcon name="refresh" :size="13" />{{ ct('again') }}
          </button>
        </div>

        <div class="translation-result-list" :class="{'is-grid': surface !== 'sidebar' && resultLayout === 'grid', 'is-empty-pattern fr-pattern-dots': allCardsIdle}">
          <article
            v-for="{card, warning, stale, overLimit, limit, status, label, model} in visibleCardViews"
            :key="card.service"
            class="translation-result-card"
            :data-service="card.service"
            :data-status="card.status"
            :data-stale="stale"
            :class="{
              'is-dragging': draggingService === card.service,
              'is-drag-over': dragOverService === card.service,
              'is-stale': stale,
            }"
          >
            <header v-if="surface !== 'sidebar' || cards.length > 1" class="translation-result-card-header">
              <div class="translation-result-service-name">
                <button
                  v-if="surface !== 'sidebar'"
                  class="drag-handle icon-button"
                  type="button"
                  :aria-label="ct('reorder', {service: label})"
                  :title="ct('reorderHint')"
                  @pointerdown.prevent.stop="startPointerDrag(card.service, $event)"
                  @keydown.alt.arrow-up.prevent="moveCard(card.service, -1)"
                  @keydown.alt.arrow-down.prevent="moveCard(card.service, 1)"
                >
                  <UiIcon name="grip" :size="14" />
                </button>
                <ServiceIcon
                  v-if="surface !== 'sidebar'"
                  :service="card.service"
                  :label="label"
                  size="small"
                />
                <div class="service-identity">
                  <strong data-i18n-ignore :title="label">{{ label }}</strong>
                  <small v-if="model" data-i18n-ignore :title="model">{{ model }}</small>
                </div>
              </div>

              <div class="translation-result-card-actions">
                <span
                  v-if="surface !== 'sidebar' && card.status === 'success' && !stale"
                  class="result-meta"
                  :title="cardMetaTitle(card)"
                >
                  {{ formatLatency(card.duration) }}
                </span>
                <span
                  v-else-if="surface !== 'sidebar' && status !== 'ready'"
                  class="result-state"
                  :class="status"
                  :title="card.input ? cardMetaTitle(card) : undefined"
                >
                  {{ ct(status) }}
                </span>

                <button
                  v-if="card.status === 'success'"
                  class="card-copy-button icon-button"
                  :class="{'is-copied': copiedService === card.service}"
                  type="button"
                  :aria-label="ct(copiedService === card.service ? 'copied' : 'copy')"
                  :title="ct(copiedService === card.service ? 'copied' : 'copy')"
                  @click="copyResult(card)"
                >
                  <FrMorphIcon name="copy" :active="copiedService === card.service" :size="14" />
                </button>
                <button
                  v-if="surface !== 'sidebar' && card.status === 'success' && !warning"
                  class="card-refresh-button icon-button"
                  type="button"
                  :aria-label="ct('refresh')"
                  :title="ct('refresh')"
                  :disabled="!canTranslate || overLimit"
                  @click="retryService(card.service)"
                >
                  <UiIcon name="refresh" :size="14" />
                </button>
                <button
                  v-if="surface !== 'sidebar'"
                  class="card-configure-button icon-button card-secondary-action"
                  type="button"
                  :aria-label="ct('configureNamed', {service: label})"
                  :title="ct('configureNamed', {service: label})"
                  @click="configureService(card.service)"
                >
                  <UiIcon name="sliders" :size="14" />
                </button>
                <button
                  class="remove-service-button icon-button card-secondary-action"
                  type="button"
                  :aria-label="ct('remove', {service: label})"
                  :title="ct('remove', {service: label})"
                  :disabled="cards.length <= 1"
                  @click="removeService(card.service)"
                >
                  <UiIcon name="close" :size="14" />
                </button>
              </div>
            </header>

            <div v-if="card.status === 'loading'" class="translation-result-placeholder loading-placeholder" role="status">
              <span class="loading-status-copy">
                <span class="loading-bars" aria-hidden="true"><i /><i /><i /></span>
                {{ ct('loading') }}
              </span>
              <button
                v-if="surface !== 'sidebar' || cards.length > 1"
                class="text-button"
                type="button"
                @click="session.stopService(card.service)"
              >
                {{ ct('stop') }}
              </button>
            </div>

            <div v-else-if="card.status === 'success'" class="translation-result-content">
              <p data-i18n-ignore>{{ card.result }}</p>
              <div v-if="surface !== 'sidebar' && stale && card.input" class="stale-snapshot-meta">
                <span>{{ cardMetaTitle(card) }}</span>
                <span v-if="overLimit" class="over-limit-inline">{{ ct('overLimitCard', {limit: limit.toLocaleString()}) }}</span>
              </div>
            </div>

            <div v-else-if="warning" class="translation-result-placeholder needs-configuration">
              <p>{{ translateLegacy(warning) }}</p>
              <button class="text-button" type="button" @click="configureService(card.service)">
                {{ ct('configure') }}<UiIcon name="external" :size="12" />
              </button>
            </div>

            <div v-else-if="overLimit" class="translation-result-placeholder over-limit-placeholder">
              <p>{{ ct('overLimitCard', {limit: limit.toLocaleString()}) }}</p>
            </div>

            <div v-else-if="card.status === 'error'" class="translation-result-error">
              <p data-i18n-ignore>{{ card.error === 'empty-result' ? ct('emptyResult') : card.error || ct('requestError') }}</p>
              <button class="text-button" type="button" :disabled="!canTranslate" @click="retryService(card.service)">
                {{ ct('retry') }}
              </button>
            </div>

            <div v-else class="translation-result-placeholder">
              <p>{{ ct(card.status === 'cancelled' ? 'cancelledHint' : 'wait') }}</p>
              <button
                v-if="canTranslate || card.status === 'cancelled'"
                class="text-button"
                type="button"
                :disabled="!canTranslate"
                @click="retryService(card.service)"
              >
                {{ ct('translateOne') }}
              </button>
            </div>
          </article>
        </div>

        <p
          v-if="surface !== 'sidebar' || feedback === ct('copyError')"
          class="translation-center-feedback"
          :class="{'sr-only': feedback && feedback !== ct('copyError')}"
          role="status"
          aria-live="polite"
        >
          {{ feedback }}
        </p>
      </section>
    </div>
  </section>
</template>

<script setup lang="ts">
import {computed, nextTick, onMounted, onUnmounted, reactive, ref, watch} from 'vue';
import browser from 'webextension-polyfill';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import FrMorphIcon from '@/src/ui/components/FrMorphIcon.vue';
import UiSelectLite from '@/src/ui/components/UiSelectLite.vue';
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {filterAvailableTranslationServices, isTranslationServiceAvailable} from '@/src/services/translation/capabilities';
import {filterEnabledTranslationServices} from '@/src/core/config/serviceAvailability';
import {getMultilingualTargetLanguageLabel, models, options, resolveConfiguredModel, servicesType} from '@/src/core/config/catalog';
import {MAX_AI_REQUEST_TIMEOUT_MS, normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {getCustomOpenAIProvider, getCustomOpenAIProviderModels, isConfiguredCustomOpenAIProvider, type CustomOpenAIProvider, withCustomOpenAIServiceOptions} from '@/src/core/config/customOpenAI';
import {getCompositeTranslationConfigFingerprint, isCompositeTranslationProviderId, withCompositeTranslationServiceOptions} from '@/src/core/config/compositeTranslation';
import {getTranslationPromptConfigFingerprint} from '@/src/core/config/promptFingerprint';
import {config, configReady, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {unwrapWrappedParagraphs} from '@/src/core/translation/wrappedParagraphs';
import {translateText} from '@/src/services/translation/client';
import {TranslationRequestError} from '@/src/services/translation/errors';
import {
  createComparisonSession,
  isComparisonStale,
  LONG_COMPARISON_HINT_LENGTH,
  MAX_AI_COMPARISON_TEXT_LENGTH,
  MAX_COMPARISON_TEXT_LENGTH,
  type ComparisonCard,
  type ComparisonState,
} from '../model/comparison';
import {
  filterAndGroupServices,
  formatCopyAllPayload,
  formatLatency,
  moveServiceByOffset,
  reorderServiceList,
  resolveCardStatus,
  resolveComparisonRequestTimeoutMs,
  resolveComparisonServiceLimit,
  resolveEditorTextLimit,
  resolveInitialServices,
  resolveNearLimitThreshold,
  sameServiceOrder,
} from '../model/workspace';

const props = withDefaults(defineProps<{surface?: 'settings' | 'sidebar'}>(), {surface: 'settings'});
const emit = defineEmits<{(event: 'configure-service', service: string): void; (event: 'configure-general'): void}>();
const {language, translateLegacy, t} = useUiI18n();
const ct = (key: string, params?: Record<string, string | number>) => t('translationCenter.' + key, params);

const sourceText = ref('');
const pasteNotice = ref('');
const sourceLanguage = ref('auto');
const targetLanguage = ref('zh-Hans');
const sourceMenuOpen = ref(false);
const targetMenuOpen = ref(false);
const resultLayout = ref<'list' | 'grid'>('list');
const sourceEditor = ref<HTMLTextAreaElement | null>(null);
const state = reactive<ComparisonState>({cards: [], run: 0});
const cards = computed(() => state.cards);
const serviceTextLimit = (service: string) => resolveComparisonServiceLimit(service, servicesType.isAI);
const trimmedSourceLength = computed(() => sourceText.value.trim().length);
const isOverLimit = (service: string) => trimmedSourceLength.value > serviceTextLimit(service);
const visibleCards = computed(() =>
  props.surface === 'sidebar'
    ? cards.value.filter(card => card.status !== 'idle' || credentialWarning(card.service) || isOverLimit(card.service))
    : cards.value,
);
const servicePickerOpen = ref(false);
const serviceSearchQuery = ref('');
const servicePicker = ref<HTMLElement | null>(null);
const servicePickerTrigger = ref<HTMLButtonElement | null>(null);
const serviceSearch = ref<HTMLInputElement | null>(null);
const copiedService = ref('');
const feedback = ref('');
const saveState = ref<'idle' | 'saved' | 'error'>('idle');
const draggingService = ref('');
const dragOverService = ref('');
const customOpenAIProviders = ref<CustomOpenAIProvider[]>([]);
// 全局配置不是 Vue proxy；订阅版本驱动模型及凭据状态更新。
const configRevision = ref(0);
const configHydrated = ref(false);
const translationEnabled = ref(false);

let disposed = false;
let unsubscribeConfig: (() => void) | undefined;
let unsubscribeSidebar: (() => void) | undefined;
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saveSequence = 0;
const failedSave = new Set<TranslationCenterConfigField>();
const pendingSave = new Map<TranslationCenterConfigField, number>();
let pointerDrag: {service: string; pointerId: number; previousUserSelect: string} | null = null;

type TranslationCenterConfigField = 'services' | 'source' | 'target' | 'layout';
type TranslationCenterConfigPatch = {
  translationCenterServices?: string[];
  translationCenterSourceLanguage?: string;
  translationCenterTargetLanguage?: string;
  translationCenterLayout?: 'list' | 'grid';
};

const serviceOptions = computed(() => {
  void configRevision.value;
  return filterEnabledTranslationServices(
    filterAvailableTranslationServices(withCompositeTranslationServiceOptions(withCustomOpenAIServiceOptions(
      options.services, customOpenAIProviders.value, config.customScriptProviders,
    ), config.compositeTranslationProviders)).map(item => ({...item, label: translateLegacy(item.label)})),
    config.disabledTranslationServices,
  );
});
const hiddenUnavailableServices = computed(() => {
  void configRevision.value;
  return config.translationCenterServices.filter(service => !isTranslationServiceAvailable(service));
});
const sourceLanguageOptions = computed(() => options.from);
const targetLanguageOptions = computed(() => options.to);
const sourceSelectOptions = computed(() =>
  sourceMenuOpen.value
    ? sourceLanguageOptions.value.map(item => ({value: item.value, label: languageLabel(item.value)}))
    : [],
);
const targetSelectOptions = computed(() =>
  targetMenuOpen.value
    ? targetLanguageOptions.value.map(item => ({
        value: item.value,
        label: getMultilingualTargetLanguageLabel(item.value, item.label, language.value),
      }))
    : [],
);
const selectedServiceValues = computed(() => new Set(cards.value.map(card => card.service)));
const editorMaxLength = computed(() => resolveEditorTextLimit(cards.value.map(card => serviceTextLimit(card.service))));
const nearLimitThreshold = computed(() => resolveNearLimitThreshold(editorMaxLength.value));
const limitTooltip = computed(() => ct('limitHint', {
  machine: MAX_COMPARISON_TEXT_LENGTH.toLocaleString(),
  ai: MAX_AI_COMPARISON_TEXT_LENGTH.toLocaleString(),
}));
watch(editorMaxLength, (next, prev) => {
  if (next > prev) pasteNotice.value = '';
});
const sameLanguage = computed(() => sourceLanguage.value === targetLanguage.value);
const isRunning = computed(() => cards.value.some(card => card.status === 'loading'));
const readyCards = computed(() => cards.value.filter(card => !credentialWarning(card.service)));
const eligibleCards = computed(() => readyCards.value.filter(card => !isOverLimit(card.service)));
const overLimitReadyCount = computed(() => readyCards.value.filter(card => isOverLimit(card.service)).length);
const showLongTextHint = computed(() =>
  trimmedSourceLength.value > LONG_COMPARISON_HINT_LENGTH
  && eligibleCards.value.some(card => servicesType.isAI(card.service)),
);
const canTranslate = computed(() =>
  configHydrated.value
  && translationEnabled.value
  && !!sourceText.value.trim()
  && eligibleCards.value.length > 0
  && !sameLanguage.value,
);
const successfulCards = computed(() => cards.value.filter(card => card.status === 'success' && !isStale(card)));
const allCardsIdle = computed(() => visibleCards.value.every(card => card.status === 'idle'));
const staleCount = computed(() => cards.value.filter(card => card.input && isStale(card)).length);
const incompleteCards = computed(() => readyCards.value.filter(card =>
  !isOverLimit(card.service) && (card.status === 'error' || card.status === 'cancelled'),
));
const currentTaskCards = computed(() => cards.value.filter(card => card.status === 'loading' || (card.input && !isStale(card))));
const requestedCount = computed(() => currentTaskCards.value.length);
const settledCount = computed(() => currentTaskCards.value.filter(card => card.status !== 'loading').length);
const shortcutLabel = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ ↵' : 'Ctrl ↵';

const session = createComparisonSession(state, async (service, input, signal) => {
  try {
    const timeout = resolveComparisonRequestTimeoutMs(
      input.text.length,
      servicesType.isAI(service),
      normalizeAiRequestTimeoutMs(config.aiRequestTimeoutMs),
      MAX_AI_REQUEST_TIMEOUT_MS,
    );
    return await translateText(unwrapWrappedParagraphs(input.text), 'FluentRead 翻译中心', {
      maxRetries: 0,
      useCache: false,
      serviceOverride: service,
      sourceLanguage: input.sourceLanguage,
      targetLanguage: input.targetLanguage,
      modelOverride: input.model || undefined,
      ...(timeout !== undefined ? {timeout} : {}),
      signal,
    });
  } catch (error) {
    // 后台暂停响应可能先于配置订阅到达，仍须停止全部未完成项。
    if (error instanceof TranslationRequestError && error.code === 'TRANSLATION_DISABLED') {
      translationEnabled.value = false;
      session.stop();
    }
    throw error;
  }
});

function serviceModel(service: string): string {
  void configRevision.value;
  return servicesType.isAI(service) || isConfiguredCustomOpenAIProvider(customOpenAIProviders.value, service)
    ? resolveConfiguredModel(config.model[service], config.customModel[service])
    : '';
}

function credentialWarning(service: string): string | null {
  void configRevision.value;
  const provider = getCustomOpenAIProvider(customOpenAIProviders.value, service);
  if (provider && !provider.endpoint.trim()) return ct('endpointMissing');
  if ((servicesType.isAI(service) || provider) && !serviceModel(service)) return ct('modelMissing');
  return getMissingCredentialMessage(service, config);
}

function serviceCategory(service: string): string {
  return isCompositeTranslationProviderId(service)
    ? t('settings.services.composite.badge')
    : ct(servicesType.isCloudVendor(service) ? 'cloud' : servicesType.isMachine(service) ? 'machine' : 'ai');
}

const serviceLabelMap = computed(() => new Map(serviceOptions.value.map(item => [item.value, item.label])));
function serviceLabel(service: string): string {
  return serviceLabelMap.value.get(service) || service;
}

// 旧译文始终标识发起请求时的模型，避免连接配置变化后归属被新模型覆盖。
function cardModel(card: ComparisonCard): string {
  return card.input ? card.input.model : serviceModel(card.service);
}

const languageLabelMap = computed(() => new Map<string, string>([
  ['auto', translateLegacy('自动检测')],
  ...targetLanguageOptions.value.map(item => [item.value, getMultilingualTargetLanguageLabel(item.value, item.label, language.value)] as const),
]));
function languageLabel(value: string): string {
  return languageLabelMap.value.get(value) ?? getMultilingualTargetLanguageLabel(value, value, language.value);
}

function cardMetaTitle(card: ComparisonCard): string {
  const input = card.input!;
  const direction = `${languageLabel(input.sourceLanguage)} → ${languageLabel(input.targetLanguage)}`;
  const modelPart = input.model ? ` · ${input.model}` : '';
  return `${direction}${modelPart} · ${card.duration.toLocaleString()} ms`;
}

function currentInput(service: string) {
  return {
    text: sourceText.value.trim(),
    sourceLanguage: sourceLanguage.value,
    targetLanguage: targetLanguage.value,
    model: serviceModel(service),
    connectionFingerprint: getCompositeTranslationConfigFingerprint(config, service)
      ?? getTranslationPromptConfigFingerprint(config, service),
  };
}

function isStale(card: ComparisonCard): boolean {
  return isComparisonStale(card, currentInput(card.service));
}

function cardStatus(
  card: ComparisonCard,
  stale = isStale(card),
  warning = credentialWarning(card.service),
  overLimit = isOverLimit(card.service),
): string {
  return resolveCardStatus(card, stale, !!warning, overLimit);
}

const visibleCardViews = computed(() => visibleCards.value.map(card => {
  const warning = credentialWarning(card.service);
  const stale = isStale(card);
  const limit = serviceTextLimit(card.service);
  const overLimit = trimmedSourceLength.value > limit;
  return {
    card,
    warning,
    stale,
    overLimit,
    limit,
    status: cardStatus(card, stale, warning, overLimit),
    label: serviceLabel(card.service),
    model: cardModel(card),
  };
}));

const filteredServiceGroups = computed(() => filterAndGroupServices(
  serviceOptions.value,
  serviceSearchQuery.value,
  service => {
    const modelOptions = getCustomOpenAIProviderModels(customOpenAIProviders.value, service);
    const searchable = modelOptions.length
      ? modelOptions
      : [...(models.get(service) || []), ...(config.customModels[service] || [])];
    return [...searchable, serviceModel(service)];
  },
  service => !!credentialWarning(service),
  {ready: ct('configuredGroup'), configure: ct('configureGroup')},
).map(group => ({
  ...group,
  items: group.items.map(item => ({
    ...item,
    model: serviceModel(item.value),
    warning: group.key === 'configure',
  })),
})));

function getCurrentServiceOrder(): string[] {
  return cards.value.map(card => card.service);
}

function persistTranslationCenterConfig(...fields: TranslationCenterConfigField[]): void {
  if (!configHydrated.value || disposed) return;
  const requestedFields = new Set([...failedSave, ...fields]);
  const patch: TranslationCenterConfigPatch = {};
  if (requestedFields.has('services')) {
    const available = getCurrentServiceOrder();
    const stored = config.translationCenterServices;
    const translationCenterServices = stored.flatMap(service => {
      if (!isTranslationServiceAvailable(service)) return [service];
      const replacement = available.shift();
      return replacement ? [replacement] : [];
    }).concat(available);
    if (!sameServiceOrder(translationCenterServices, stored)) patch.translationCenterServices = translationCenterServices;
  }
  if (requestedFields.has('source') && sourceLanguage.value !== config.translationCenterSourceLanguage) {
    patch.translationCenterSourceLanguage = sourceLanguage.value;
  }
  if (requestedFields.has('target') && targetLanguage.value !== config.translationCenterTargetLanguage) {
    patch.translationCenterTargetLanguage = targetLanguage.value;
  }
  if (requestedFields.has('layout') && resultLayout.value !== config.translationCenterLayout) {
    patch.translationCenterLayout = resultLayout.value;
  }
  if (Object.keys(patch).length === 0) {
    requestedFields.forEach(field => failedSave.delete(field));
    if (!failedSave.size && !pendingSave.size) saveState.value = 'idle';
    return;
  }
  const sequence = ++saveSequence;
  requestedFields.forEach(field => pendingSave.set(field, sequence));
  const settleSave = (success: boolean) => {
    if (disposed) return;
    requestedFields.forEach(field => {
      if (pendingSave.get(field) !== sequence) return;
      pendingSave.delete(field);
      if (success) failedSave.delete(field); else failedSave.add(field);
    });
    if (saveTimer) clearTimeout(saveTimer);
    if (failedSave.size) saveState.value = 'error';
    else if (pendingSave.size) saveState.value = 'idle';
    else {
      saveState.value = 'saved';
      saveTimer = setTimeout(() => {saveState.value = 'idle';}, 1800);
    }
  };
  void requestConfigPatch(patch, browser.runtime.sendMessage.bind(browser.runtime)).then(() => {
    settleSave(true);
  }).catch(() => {
    settleSave(false);
  });
}

function retrySave() {
  persistTranslationCenterConfig(...failedSave);
}

function hydrateTranslationCenterConfig(nextConfig = config): void {
  translationEnabled.value = nextConfig.on;
  if (!translationEnabled.value) session.stop();
  customOpenAIProviders.value = nextConfig.customOpenAIProviders.map(provider => ({...provider, models: [...provider.models]}));
  configRevision.value++;
  const available = new Set(serviceOptions.value.map(item => item.value));
  const nextOrder = resolveInitialServices(
    nextConfig.service,
    available,
    service => !!credentialWarning(service),
    nextConfig.translationCenterServices,
  );
  if (!draggingService.value && !pendingSave.has('services') && !failedSave.has('services') && !sameServiceOrder(getCurrentServiceOrder(), nextOrder)) {
    session.syncServices(nextOrder);
  }
  const storedSource = nextConfig.translationCenterSourceLanguage || nextConfig.from || 'auto';
  const storedTarget = nextConfig.translationCenterTargetLanguage || nextConfig.to || 'zh-Hans';
  if (!pendingSave.has('source') && !failedSave.has('source')) {
    sourceLanguage.value = sourceLanguageOptions.value.some(item => item.value === storedSource) ? storedSource : 'auto';
  }
  if (!pendingSave.has('target') && !failedSave.has('target')) {
    targetLanguage.value = targetLanguageOptions.value.some(item => item.value === storedTarget) ? storedTarget : 'zh-Hans';
  }
  if (!pendingSave.has('layout') && !failedSave.has('layout')) {
    resultLayout.value = nextConfig.translationCenterLayout;
  }
}

function addService(service: string): void {
  if (!selectedServiceValues.value.has(service)) {
    session.syncServices([...getCurrentServiceOrder(), service]);
    persistTranslationCenterConfig('services');
  }
}

function removeService(service: string): void {
  if (cards.value.length > 1) {
    session.syncServices(getCurrentServiceOrder().filter(item => item !== service));
    persistTranslationCenterConfig('services');
  }
}

function toggleService(service: string): void {
  if (selectedServiceValues.value.has(service)) removeService(service); else addService(service);
}

function configureService(service: string): void {
  closePicker(false);
  emit('configure-service', service);
}

function handleSourceLanguageChange(value: string): void {
  sourceLanguage.value = value;
  persistTranslationCenterConfig('source');
}

function handleTargetLanguageChange(value: string): void {
  targetLanguage.value = value;
  persistTranslationCenterConfig('target');
}

function swapLanguages(): void {
  if (sourceLanguage.value !== 'auto') {
    [sourceLanguage.value, targetLanguage.value] = [targetLanguage.value, sourceLanguage.value];
    persistTranslationCenterConfig('source', 'target');
  }
}

function setLayout(layout: 'list' | 'grid'): void {
  resultLayout.value = layout;
  persistTranslationCenterConfig('layout');
}

function useExample(): void {
  sourceText.value = 'Good design makes complex things feel simple.';
  sourceEditor.value?.focus();
}

function handleEditorPaste(event: ClipboardEvent): void {
  const pasted = event.clipboardData?.getData('text');
  if (!pasted) return;
  const target = sourceEditor.value;
  const start = target?.selectionStart ?? sourceText.value.length;
  const end = target?.selectionEnd ?? start;
  const normalized = pasted.replace(/\r\n?/g, '\n');
  const nextLength = sourceText.value.length - (end - start) + normalized.length;
  if (nextLength > editorMaxLength.value) {
    pasteNotice.value = editorMaxLength.value < MAX_AI_COMPARISON_TEXT_LENGTH
      ? ct('pasteTruncatedAiHint', {
        limit: editorMaxLength.value.toLocaleString(),
        aiLimit: MAX_AI_COMPARISON_TEXT_LENGTH.toLocaleString(),
      })
      : ct('pasteTruncated', {limit: editorMaxLength.value.toLocaleString()});
  } else {
    pasteNotice.value = '';
  }
}

function clearSource(): void {
  session.stop();
  sourceText.value = '';
  pasteNotice.value = '';
  feedback.value = '';
  sourceEditor.value?.focus();
}

function runTranslation(): void {
  if (!canTranslate.value) return;
  if (isRunning.value) {
    const loadingCards = cards.value.filter(card => card.status === 'loading');
    // 输入或语言已变更时，快捷键可直接中止过期在途任务并发起新翻译；输入未变则防重复触发。
    if (!loadingCards.every(card => isStale(card))) return;
    session.stop();
  }
  void session.run(eligibleCards.value.map(card => card.service), currentInput, serviceTextLimit);
}

function retryService(service: string): void {
  if (canTranslate.value && !credentialWarning(service) && !isOverLimit(service)) {
    void session.run([service], currentInput, serviceTextLimit);
  }
}

function retryIncomplete(): void {
  if (canTranslate.value) {
    void session.run(incompleteCards.value.map(card => card.service), currentInput, serviceTextLimit);
  }
}

function handleEditorKeydown(event: KeyboardEvent): void {
  if (props.surface !== 'sidebar') {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      runTranslation();
    }
    return;
  }
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  if (!event.ctrlKey && !event.metaKey && (event.shiftKey || event.altKey)) return;
  event.preventDefault();
  if (!event.repeat) runTranslation();
}

async function toggleServicePicker(): Promise<void> {
  if (servicePickerOpen.value) {
    closePicker(true);
    return;
  }
  servicePickerOpen.value = true;
  await nextTick();
  serviceSearch.value?.focus();
}

function closePicker(restoreFocus: boolean): void {
  servicePickerOpen.value = false;
  serviceSearchQuery.value = '';
  if (restoreFocus) servicePickerTrigger.value?.focus();
}

function closeServicePicker(event: Event): void {
  if (!servicePicker.value?.contains(event.target as Node)) closePicker(false);
}

function closePickerOnFocus(event: FocusEvent): void {
  if (servicePickerOpen.value && !servicePicker.value?.contains(event.target as Node)) closePicker(false);
}

function reorderCards(fromService: string, targetService: string): void {
  const nextOrder = reorderServiceList(getCurrentServiceOrder(), fromService, targetService);
  if (!nextOrder) return;
  session.syncServices(nextOrder);
  persistTranslationCenterConfig('services');
}

function moveCard(service: string, offset: number): void {
  const nextOrder = moveServiceByOffset(getCurrentServiceOrder(), service, offset);
  if (!nextOrder) return;
  session.syncServices(nextOrder);
  persistTranslationCenterConfig('services');
}

function startPointerDrag(service: string, event: PointerEvent): void {
  if (event.button !== 0) return;
  endCardDrag();
  pointerDrag = {service, pointerId: event.pointerId, previousUserSelect: document.body.style.userSelect};
  draggingService.value = service;
  document.body.style.userSelect = 'none';
  document.addEventListener('pointermove', handlePointerMove);
  document.addEventListener('pointerup', finishPointerDrag);
  document.addEventListener('pointercancel', finishPointerDrag);
  window.addEventListener('blur', endCardDrag);
}

function handlePointerMove(event: PointerEvent): void {
  if (!pointerDrag || event.pointerId !== pointerDrag.pointerId) return;
  const service = document.elementFromPoint(event.clientX, event.clientY)
    ?.closest<HTMLElement>('.translation-result-card')?.dataset.service;
  dragOverService.value = service && service !== pointerDrag.service ? service : '';
}

function finishPointerDrag(event: PointerEvent): void {
  if (!pointerDrag || event.pointerId !== pointerDrag.pointerId) return;
  if (event.type !== 'pointercancel' && dragOverService.value) {
    reorderCards(pointerDrag.service, dragOverService.value);
  }
  endCardDrag();
}

function endCardDrag(): void {
  const wasDragging = !!pointerDrag;
  if (pointerDrag) document.body.style.userSelect = pointerDrag.previousUserSelect;
  pointerDrag = null;
  document.removeEventListener('pointermove', handlePointerMove);
  document.removeEventListener('pointerup', finishPointerDrag);
  document.removeEventListener('pointercancel', finishPointerDrag);
  window.removeEventListener('blur', endCardDrag);
  draggingService.value = '';
  dragOverService.value = '';
  if (wasDragging && configHydrated.value && !disposed) hydrateTranslationCenterConfig();
}

async function copyText(text: string, key: string): Promise<void> {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    if (disposed) return;
    copiedService.value = key;
    feedback.value = ct('copied');
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copiedService.value = '';
      feedback.value = '';
    }, 1800);
  } catch {
    if (!disposed) feedback.value = ct('copyError');
  }
}

function copyResult(card: ComparisonCard): void {
  void copyText(card.result, card.service);
}

function copyAllResults(): void {
  void copyText(formatCopyAllPayload(successfulCards.value, serviceLabel), 'all');
}

onMounted(async () => {
  await configReady;
  if (disposed) return;
  hydrateTranslationCenterConfig();
  configHydrated.value = true;
  unsubscribeConfig = subscribeConfig(nextConfig => {
    if (configHydrated.value && !disposed) hydrateTranslationCenterConfig(nextConfig);
  });
  document.addEventListener('pointerdown', closeServicePicker);
  document.addEventListener('focusin', closePickerOnFocus);
  if (props.surface === 'sidebar') {
    // 缓存的原生面板可能在 close 事件投递前冻结；hidden 是取消上游的最后可执行时机，输入和已完成结果不因此清除。
    const stopHiddenSidebar = () => {
      if (document.visibilityState === 'hidden') session.stop();
    };
    document.addEventListener('visibilitychange', stopHiddenSidebar);
    unsubscribeSidebar = () => document.removeEventListener('visibilitychange', stopHiddenSidebar);
  }
});

onUnmounted(() => {
  disposed = true;
  session.dispose();
  endCardDrag();
  unsubscribeConfig?.();
  unsubscribeSidebar?.();
  document.removeEventListener('pointerdown', closeServicePicker);
  document.removeEventListener('focusin', closePickerOnFocus);
  if (copiedTimer) clearTimeout(copiedTimer);
  if (saveTimer) clearTimeout(saveTimer);
});
</script>

<style scoped>
.translation-center {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  min-height: 0;
  height: 100%;
  padding: 12px 16px;
  color: var(--ink);
  background: var(--surface-soft);
  overflow: hidden;
}
.translation-center * { box-sizing: border-box; }
.sr-only {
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
.translation-paused a { color: var(--brand-strong); text-underline-offset: 3px; }
.translation-center-intro {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  flex: none;
  padding: 6px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
}
.save-status {
  white-space: nowrap;
  color: var(--muted);
  font-size: 11px;
}
.translation-capability-warning,
.input-notice {
  margin: 0;
  padding: 7px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  color: var(--muted);
  background: var(--surface-soft);
  font-size: 12px;
  line-height: 1.5;
}
.input-notice.is-warning {
  color: var(--fr-warning);
  background: var(--fr-warning-soft);
  border-color: color-mix(in srgb, var(--fr-warning) 28%, var(--line));
}
.translation-center-layout {
  display: grid;
  grid-template-columns: minmax(280px, .78fr) minmax(0, 1.42fr);
  gap: 12px;
  min-height: 0;
  flex: 1;
}
.translation-input-panel,
.translation-results-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
}
.translation-input-panel {
  padding: 12px 14px;
  gap: 10px;
}
.translation-results-panel {
  padding: 12px 12px 8px;
  gap: 8px;
}
.translation-panel-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex: none;
}
.translation-panel-heading h3 {
  margin: 0;
  font-size: var(--fr-text-md, 14px);
  line-height: 1.4;
  font-weight: 600;
  white-space: nowrap;
}
.translation-center-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.language-picker-group {
  display: flex;
  min-width: 0;
  flex: 1;
}
.icon-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  flex: none;
  padding: 0;
  color: var(--muted);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 7px;
  cursor: pointer;
  transition: color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}
.icon-button:hover:not(:disabled) {
  color: var(--ink);
  background: var(--surface-soft);
  border-color: var(--line);
}
.icon-button.is-copied {
  color: var(--brand-strong);
}
.icon-pill-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: 7px;
  color: var(--brand-strong);
  background: var(--surface);
  cursor: pointer;
  font-size: 11px;
  font-weight: 600;
}
.icon-pill-button:hover:not(:disabled) {
  border-color: var(--brand);
  background: var(--surface-soft);
}
.hint-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  color: var(--muted);
  cursor: help;
}
.hint-icon:hover {
  color: var(--ink);
  background: var(--surface-soft);
}
.translation-editor {
  position: relative;
  display: flex;
  min-height: 200px;
  flex: 1;
}
.translation-editor textarea {
  width: 100%;
  height: 100%;
  min-height: 200px;
  padding: 12px 14px 44px;
  color: var(--ink);
  background: var(--surface-soft);
  border: 1px solid var(--line);
  border-radius: 10px;
  resize: none;
  font: inherit;
  font-size: 14px;
  line-height: 1.78;
}
.translation-editor textarea::placeholder {
  color: var(--muted);
  opacity: .85;
}
.example-button {
  position: absolute;
  bottom: 10px;
  left: 10px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border: 1px solid var(--line);
  border-radius: 7px;
  color: var(--ink);
  background: var(--surface);
  cursor: pointer;
  font-size: 12px;
}
.example-button:hover {
  border-color: var(--brand);
  color: var(--brand-strong);
}
.translation-input-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex: none;
}
.translation-input-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 11px;
  color: var(--muted);
}
.char-count {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.char-count.is-near-limit {
  color: var(--fr-danger);
  font-weight: 600;
}
.run-progress {
  white-space: nowrap;
  color: var(--brand-strong);
  font-weight: 500;
}
.translation-input-actions {
  display: flex;
  align-items: center;
  flex: none;
}
.translate-primary-button,
.translate-stop-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 34px;
  padding: 7px 14px;
  border: 1px solid transparent;
  border-radius: 8px;
  color: var(--skin-action-text, var(--fr-on-brand));
  background: var(--brand-strong);
  cursor: pointer;
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
  white-space: nowrap;
}
.translate-primary-button:hover:not(:disabled) {
  background: var(--brand-strong);
}
.translate-stop-button {
  color: var(--ink);
  background: var(--surface-soft);
  border-color: var(--line);
}
.translate-primary-button kbd {
  font: inherit;
  font-size: 11px;
  opacity: .85;
}
.results-heading {
  align-items: center;
  padding: 0 2px;
}
.results-title-group {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.result-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 600;
  color: var(--muted);
  background: var(--surface-soft);
}
.results-toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.results-controls {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.results-layout-control {
  display: flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--surface-soft);
}
.results-layout-control button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  color: var(--muted);
  background: transparent;
  cursor: pointer;
}
.results-layout-control button[aria-pressed="true"] {
  color: var(--ink);
  background: var(--surface);
  box-shadow: 0 1px 2px rgb(0 0 0 / .06);
}
.add-service-button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 30px;
  padding: 4px 10px;
  white-space: nowrap;
  border: 1px solid var(--line);
  border-radius: 8px;
  color: var(--ink);
  background: var(--surface);
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
}
.add-service-button:hover {
  border-color: var(--brand);
  color: var(--brand-strong);
}
.text-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 3px 0;
  border: 0;
  color: var(--brand-strong);
  background: transparent;
  cursor: pointer;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.4;
}
.text-button:hover:not(:disabled) {
  text-decoration: underline;
}
.results-stale-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex: none;
  margin: 0 2px;
  padding: 6px 10px;
  color: var(--muted);
  background: var(--surface-soft);
  border-radius: 8px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
}
.results-stale-copy {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.stale-refresh-all {
  flex: none;
  white-space: nowrap;
  font-weight: 600;
}
/* 显式 max-content 行高 + 移除卡片 overflow: hidden，彻底避免定高 Grid 压缩长译文卡片。 */
.translation-result-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-auto-rows: max-content;
  align-content: start;
  gap: 10px;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-gutter: stable;
  padding: 0 2px 10px;
  flex: 1;
}
.translation-result-list.is-empty-pattern {
  border-radius: var(--fr-radius-md, 10px);
}
.translation-result-list.is-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.translation-result-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: max-content;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  transition: border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease);
}
.translation-result-card.is-dragging { opacity: .55; }
.translation-result-card.is-drag-over {
  border-color: var(--brand);
  box-shadow: 0 0 0 2px var(--brand-soft);
}
.translation-result-card.is-stale .translation-result-content p {
  opacity: .76;
}
.translation-result-card-header {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 36px;
  padding: 5px 8px 5px 5px;
  border-radius: 9px 9px 0 0;
  background: var(--surface);
  box-shadow: 0 -1px 0 var(--surface);
}
.translation-result-card[data-status="success"] .translation-result-card-header {
  border-bottom: 1px solid var(--line);
}
.translation-result-service-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.service-identity {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.service-identity strong {
  font-size: 13px;
  font-weight: 600;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.service-identity small {
  flex: 0 6 auto;
  min-width: 0;
  max-width: 112px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--surface-soft);
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.translation-result-card-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.translation-result-card-actions .icon-button {
  width: 28px;
  height: 28px;
  border-radius: 6px;
}
.card-secondary-action {
  opacity: .72;
}
.translation-result-card:hover .card-secondary-action,
.translation-result-card:focus-within .card-secondary-action {
  opacity: 1;
}
.result-meta {
  padding: 0 4px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.result-state {
  padding: 1px 6px;
  border-radius: 5px;
  color: var(--muted);
  background: var(--surface-soft);
  font-size: var(--fr-text-xs, 11px);
  white-space: nowrap;
}
.result-state.loading { color: var(--brand-strong); }
.result-state.overLimit { color: var(--fr-warning); }
.result-state.error { color: var(--fr-danger); }
.drag-handle {
  width: 28px;
  height: 28px;
  cursor: grab;
  touch-action: none;
  opacity: .72;
}
.translation-result-card:hover .drag-handle,
.translation-result-card:focus-within .drag-handle {
  opacity: 1;
}
.translation-result-placeholder {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  min-height: 52px;
  padding: 10px 14px 12px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.6;
}
.translation-result-placeholder p { margin: 0; }
.loading-status-copy {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.needs-configuration {
  margin: 0 10px 10px;
  padding: 8px 12px;
  min-height: 44px;
  border-radius: 8px;
  background: var(--surface-soft);
}
.over-limit-placeholder {
  margin: 0 10px 10px;
  padding: 8px 12px;
  min-height: 44px;
  border-radius: 8px;
  color: var(--fr-warning);
  background: var(--fr-warning-soft);
}
.loading-bars {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.loading-bars i {
  width: 3px;
  height: 11px;
  border-radius: 2px;
  background: var(--brand);
  animation: comparison-pulse 1s ease-in-out infinite alternate;
}
.loading-bars i:nth-child(2) { animation-delay: .2s; }
.loading-bars i:nth-child(3) { animation-delay: .4s; }
.translation-result-content {
  padding: 11px 14px 13px;
}
.translation-result-content p {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 14px;
  line-height: 1.78;
}
.stale-snapshot-meta {
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--line);
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.4;
}
.over-limit-inline {
  display: block;
  margin-top: 2px;
  color: var(--fr-warning);
}
.translation-result-error {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px 12px;
  font-size: 12px;
  line-height: 1.6;
}
.translation-result-error p {
  margin: 0;
  overflow-wrap: anywhere;
  color: var(--fr-danger);
}
.translation-result-error .text-button { flex: none; white-space: nowrap; }
.translation-center-feedback {
  flex: none;
  margin: 0 2px;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.4;
}
.translation-center-feedback:empty { display: none; }
.translation-center-service-picker {
  position: relative;
  flex: none;
}
.service-picker-popover {
  position: absolute;
  z-index: 30;
  top: calc(100% + 6px);
  right: 0;
  display: flex;
  flex-direction: column;
  width: 356px;
  max-width: calc(100vw - 48px);
  max-height: min(560px, calc(100vh - 180px));
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  color: var(--ink);
  background: var(--surface);
  box-shadow: 0 12px 36px rgb(20 30 50 / .12);
}
.service-picker-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  flex: none;
}
.service-picker-header strong { font-size: var(--fr-text-md, 14px); }
.service-picker-header p {
  margin: 4px 0 10px;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
}
.service-picker-search {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  height: 44px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  color: var(--muted);
  background: var(--surface-soft);
}
.service-picker-search input {
  min-width: 0;
  width: 100%;
  color: var(--ink);
  background: transparent;
  border: 0;
  outline: none;
  font-size: 12px;
}
.service-picker-search:focus-within { border-color: var(--brand); }
.service-picker-groups {
  overflow-y: auto;
  min-height: 0;
  padding-top: 10px;
  overscroll-behavior: contain;
}
.service-picker-group + .service-picker-group { margin-top: 12px; }
.service-picker-group-heading {
  display: flex;
  justify-content: space-between;
  padding: 0 4px 6px;
  color: var(--muted);
  font-size: 11px;
}
.service-picker-row {
  position: relative;
  display: flex;
  align-items: center;
  border-radius: 7px;
}
.service-picker-row:hover { background: var(--surface-soft); }
.service-picker-option {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
  min-width: 0;
  min-height: 46px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 7px;
  text-align: left;
  color: var(--ink);
  background: transparent;
  cursor: pointer;
}
.service-picker-option[aria-pressed="true"] { color: var(--brand-strong); }
.service-picker-option-copy { min-width: 0; flex: 1; }
.service-picker-option-copy strong { display: block; font-size: 12px; }
.service-picker-option-copy small {
  display: block;
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
}
.picker-configure {
  padding: 6px;
  white-space: nowrap;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
}
.service-picker-footer {
  flex: none;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: 11px;
}
.picker-empty { color: var(--muted); font-size: 12px; }
.translation-center button:disabled { opacity: .45; cursor: not-allowed; }
.translation-center button:focus-visible,
.translation-editor textarea:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}
:global(:root.dark .translation-center .translate-primary-button) {
  color: var(--skin-action-text, var(--fr-on-brand));
  background: var(--fr-color-brand-action, var(--brand-strong));
}
.fr-popover-fade-enter-active,
.fr-popover-fade-leave-active {
  transition: opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.fr-popover-fade-leave-active {
  pointer-events: none;
}
.fr-popover-fade-enter-from,
.fr-popover-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px) scale(0.98);
}
@keyframes comparison-pulse {
  from { opacity: .35; transform: scaleY(.55); }
  to { opacity: 1; transform: scaleY(1); }
}
@media (any-pointer: coarse) {
  .card-secondary-action,
  .drag-handle {
    opacity: 1;
  }
  .icon-button,
  .translation-result-card-actions .icon-button,
  .drag-handle {
    width: 40px;
    height: 40px;
  }
  .results-layout-control button {
    width: 36px;
    height: 36px;
  }
  .icon-pill-button,
  .add-service-button {
    min-height: 40px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .loading-bars i { animation: none; }
  .translation-result-card,
  .icon-button,
  .fr-popover-fade-enter-active,
  .fr-popover-fade-leave-active { transition: none; }
}
:root[data-reduced-motion="true"] .loading-bars i { animation: none; }
:root[data-reduced-motion="true"] :is(.translation-result-card, .icon-button, .fr-popover-fade-enter-active, .fr-popover-fade-leave-active) { transition: none; }
@media (max-width: 1200px) {
  .translation-center { padding: 12px; }
  .translation-center-layout { grid-template-columns: minmax(250px, .82fr) minmax(0, 1.18fr); gap: 10px; }
  .translation-input-panel { padding: 10px 12px; }
  .translation-result-list.is-empty-pattern {
  border-radius: var(--fr-radius-md, 10px);
}
.translation-result-list.is-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 900px) {
  .translation-center { overflow-y: auto; }
  .translation-center-layout { display: flex; flex-direction: column; flex: none; }
  .translation-input-panel { min-height: 310px; }
  .translation-editor,
  .translation-editor textarea { min-height: 168px; }
  .translation-results-panel { min-height: 260px; }
  .translation-result-list { overflow: visible; flex: none; }
  .translation-result-card-header { position: static; }
  .translation-result-list.is-empty-pattern {
  border-radius: var(--fr-radius-md, 10px);
}
.translation-result-list.is-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 600px) {
  .translation-center { padding: 10px; gap: 8px; }
  .translation-input-panel,
  .translation-results-panel { padding: 10px; border-radius: 10px; }
  .translation-result-list.is-empty-pattern {
  border-radius: var(--fr-radius-md, 10px);
}
.translation-result-list.is-grid { grid-template-columns: minmax(0, 1fr); }
  .results-heading { flex-wrap: wrap; gap: 6px; }
  .results-heading h3 { font-size: var(--fr-text-md, 14px); }
  .service-picker-popover { width: 320px; max-width: calc(100vw - 40px); max-height: 460px; }
  .service-identity small { max-width: 100px; }
  .translation-result-content { padding: 10px 12px 12px; }
}
</style>
