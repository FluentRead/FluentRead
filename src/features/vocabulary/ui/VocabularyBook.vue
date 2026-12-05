<!--
 * @file src/features/vocabulary/ui/VocabularyBook.vue
 * 文件职责：作为学习中心「收藏与复习」栏目的轻量协调容器，串联列表投影、主动复习、表达学习、朗读状态机与撤销/备份操作。
 * 主要内容：使用 shallowRef 持有词条数组并基于纯视图模型 vocabularyViewModel 预计算展示与统计，复用 useVocabularySpeech 管理音频与回退链路，按需异步加载复习与学习子视图；窗口重新聚焦时先核对后台 revision 再决定是否全量刷新，隐藏或忙碌期间延后普通读取并保留已接受的保存结算与生命周期代次保护。
 * 模块边界：UI 不直接访问 Dexie 或上传学习数据，不重复注册系统主题监听（由 OptionsApp 统一持有）；持久化、导出隐私选项与撤销快照归后台 repository/handler 负责。
 -->
<template>
  <div class="vocabulary-book">
    <VocabularyStudy
      v-if="studyEntry"
      :key="studyEntry.id"
      :entry="studyEntry"
      :reference="entryTranslation(studyEntry)"
      :playing="playingEntryId === studyEntry.id"
      :speech-phase="playingEntryId === studyEntry.id ? speechPhase : 'idle'"
      @updated="replaceEntry"
      @close="selectedEntryId = ''"
      @speak="speech.toggle(studyEntry)"
      @navigate="emit('navigate', $event)"
    />

    <template v-else>
      <div v-if="!reviewActive && !entries.length && betaEnabled && !selectionTranslatorEnabled" class="selection-reminder" role="note">
        <span>{{ t('learning.collection.emptyHint') }}</span>
        <button type="button" @click="emit('navigate', 'settings-selection')">前往开启</button>
      </div>

      <div v-if="loadError" class="error-state" role="alert">
        <span>{{ loadError }}</span>
        <button type="button" @click="loadEntries">{{ lc['common.retry'] }}</button>
      </div>

      <template v-else>
        <VocabularyReviewView
          v-if="reviewActive"
          :current="currentReview"
          :position="reviewPosition"
          :total="reviewTotal"
          :answer-visible="reviewAnswerVisible"
          :recall-draft="recallDraft"
          :stats="reviewStats"
          :action-busy="actionBusy"
          :playing="Boolean(currentReview && playingEntryId === currentReview.id)"
          :speech-phase="currentReview && playingEntryId === currentReview.id ? speechPhase : 'idle'"
          :display-translation="currentReview ? entryTranslation(currentReview) : ''"
          :status-label="currentReview ? statusLabel(currentReview.status) : ''"
          :good-interval-label="currentReview ? goodIntervalLabel(currentReview) : ''"
          :cloze-context="currentClozeContext"
          :latest-context-text="currentReview ? (currentReview.contexts.at(-1)?.text || '') : ''"
          :source-context="currentReview ? vocabularySourceContext(currentReview) : undefined"
          @exit="finishReview"
          @reveal="reviewAnswerVisible = true"
          @rate="rateReview"
          @update:recall-draft="recallDraft = $event"
          @speak="speech.toggle($event)"
          @study="openStudy"
        />

        <template v-else>
          <VocabularyToolbar
            ref="toolbarRef"
            :summary="summary"
            :review-count="reviewPlan.length"
            :filtered-count="filteredRows.length"
            :has-filtered-entries="filteredRows.length > 0"
            :undo-count="undoTickets.length"
            :loading="loading"
            :action-busy="actionBusy"
            :config-busy="configBusy"
            :beta-enabled="betaEnabled"
            :reencounter-enabled="reencounterEnabled"
            :reencounter-supported="reencounterSupported"
            :query="query"
            :kind-filter="kindFilter"
            :status-filter="statusFilter"
            :sort-order="sortOrder"
            :filters-active="filtersActive"
            @update:query="query = $event"
            @update:kind-filter="kindFilter = $event"
            @update:status-filter="statusFilter = $event"
            @update:sort-order="sortOrder = $event"
            @start-review="startReview"
            @reset-filters="resetFilters"
            @toggle-beta="setBetaEnabled"
            @toggle-reencounter="setReencounterEnabled"
            @import-file="importCollection"
            @export-collection="exportCollection"
            @export-anki="exportAnki"
            @export-anki-cloze="exportAnkiCloze"
            @export-obsidian="exportObsidian"
            @refresh="refreshAll"
            @clear="clearVocabulary"
          />

          <VocabularyRecentDeletions
            v-if="undoTickets.length"
            :tickets="undoTickets"
            :busy="actionBusy"
            :notice="t(isUserscriptBuild ? 'learning.collection.undoScriptNotice' : 'learning.collection.undoExtensionNotice')"
            :summary-text="undoSummaryText"
            :restore-label="t('learning.collection.restoreDeleted')"
            :restore-latest-label="lc['saved.undoRestoreLatest']"
            :discard-label="t('learning.collection.discardUndo')"
            :expand-label="lc['saved.undoExpand']"
            :collapse-label="lc['saved.undoCollapse']"
            @restore="undoRemove"
            @discard="discardUndo"
          />

          <section v-if="loading && !hasLoadedOnce && entries.length === 0" class="empty-loading">
            <span class="loading-ring" />
            <p>{{ t('learning.collection.loading') }}</p>
          </section>

          <LearningEmptyState
            v-else-if="entries.length === 0"
            icon="book"
            :title="t(betaEnabled ? 'learning.collection.emptyTitle' : 'learning.collection.offEmptyTitle')"
            :description="t(betaEnabled ? 'learning.collection.emptyHint' : 'learning.collection.enableHelp')"
          >
            <button v-if="!betaEnabled" type="button" class="empty-primary" :disabled="configBusy" @click="setBetaEnabled(true)">
              {{ t('learning.collection.enable') }}
            </button>
            <button type="button" class="empty-secondary" @click="emit('navigate', 'settings-data')">从备份恢复</button>
          </LearningEmptyState>

          <LearningEmptyState
            v-else-if="filteredRows.length === 0"
            icon="search"
            compact
            :title="lc['saved.noMatchesTitle']"
            :description="lc['saved.noMatchesHint']"
          >
            <button type="button" class="empty-primary" @click="resetFilters">{{ lc['common.resetFilters'] }}</button>
          </LearningEmptyState>

          <section v-else class="word-list" aria-label="收藏的单词与句子">
            <CollectionEntry
              v-for="row in pagedRows"
              :key="row.id"
              :entry="row.entry"
              :translation="row.displayTranslation"
              :is-sentence="row.isSentence"
              :preview="row.preview"
              :status-tone="row.statusTone"
              :source-host="row.sourceHost"
              :playing="playingEntryId === row.id"
              :speech-phase="playingEntryId === row.id ? speechPhase : 'idle'"
              :busy="actionBusy"
              :status="row.status === 'new' && row.isSentence ? lc['saved.statusNew'] : statusLabel(row.status)"
              :review="row.dueLabel"
              @study="openStudy(row.entry)"
              @speak="speech.toggle(row.entry)"
              @copy="copyEntry(row.entry, $event)"
              @mastery="row.status === 'mastered' ? relearn(row.entry) : setMastered(row.entry)"
              @remove="removeEntry(row.entry)"
              @updated="replaceEntry"
            />

            <nav v-if="pageCount > 1" class="pagination" aria-label="单词本分页">
              <button type="button" :disabled="page <= 1" @click="page -= 1">{{ lc['saved.prevPage'] }}</button>
              <span>{{ pageInfoText }}</span>
              <button type="button" :disabled="page >= pageCount" @click="page += 1">{{ lc['saved.nextPage'] }}</button>
            </nav>
          </section>
        </template>
      </template>
    </template>

    <div v-if="toastMessage" class="book-toast" role="status">
      <span>{{ toastMessage }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed, defineAsyncComponent, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import {ElMessageBox} from 'element-plus';
import {normalizeUiLanguage, translateLegacyText} from '@/src/core/i18n';
import {getLearningCenterMessage, getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {config as runtimeConfig, configReady, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {downloadTextFile as downloadFile} from '@/src/shared/dom/downloadTextFile';
import {confirmExport} from '@/src/ui/confirmExport';
import {buildEnhancedAnkiTsv, buildObsidianMarkdownBundle} from '../domain/exporters';
import {materialExport} from '../materialClient';
import LearningEmptyState from '@/src/ui/components/LearningEmptyState.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {
    advanceVocabularyReviewSession, buildAnkiTsv, createVocabularyLifecycleGuard, createVocabularyReviewSession,
    reconcileVocabularyReviewSession, VOCABULARY_BOOK_CHANGED_MESSAGE, VOCABULARY_BOOK_MESSAGE,
    vocabularyImportNeedsConfirmation, vocabularyReviewCloze, vocabularyReviewSessionProgress,
    type VocabularyBookChangedMessage, type VocabularyBookExport, type VocabularyBookRequest, type VocabularyBookResponse,
    type VocabularyEntry, type VocabularyImportResult, type VocabularyReviewResult, type VocabularyReviewSessionState,
    type VocabularyScheduledReviewRating, type VocabularyStatus, type VocabularyUndoTicket,
} from '../learningModel';
import {
    buildVocabularyReviewPlan, buildVocabularyRowViewModels, createVocabularySearchIndex, filterAndSortVocabulary,
    formatVocabularyDueDefault, normalizeVocabularyTargetLanguageKey, resolveEntryTranslation, summarizeVocabulary,
    type VocabularyDueDescriptor, type VocabularyKindFilter, type VocabularySortOrder, type VocabularyStatusFilter,
} from '../model/vocabularyViewModel';
import {vocabularySourceContext, vocabularySourceLink} from '../source';
import CollectionEntry from './CollectionEntry.vue';
import {useVocabularySpeech} from './useVocabularySpeech';
import VocabularyRecentDeletions from './VocabularyRecentDeletions.vue';
import VocabularyToolbar from './VocabularyToolbar.vue';

const VocabularyReviewView = defineAsyncComponent(() => import('./VocabularyReviewView.vue').then((m) => m.default));
const VocabularyStudy = defineAsyncComponent(() => import('./VocabularyStudy.vue').then((m) => m.default));

const props = defineProps<{isVisible?: () => boolean}>();
const emit = defineEmits<{navigate: [section: string]}>();

const keptAliveVisible = ref(true);
const documentVisible = ref(true);
const viewVisible = computed(() => (props.isVisible?.() ?? true) && keptAliveVisible.value && documentVisible.value);

const uiI18n = useUiI18n();
const {t, translateLegacy: translateControlLabel} = uiI18n;
const locale = computed(() => uiI18n.language?.value);
const lc = computed(() => getLearningCenterMessages(locale.value));

const isUserscriptBuild = import.meta.env.BROWSER === 'userscript' || browserCapabilities.browser === 'userscript';
const reencounterSupported = browserCapabilities.browser !== 'userscript';

const betaEnabled = ref(false);
const reencounterEnabled = ref(false);
const selectionTranslatorEnabled = ref(false);
const targetLanguageKey = ref('');
const configBusy = ref(false);

const entries = shallowRef<VocabularyEntry[]>([]);
const selectedEntryId = ref('');
const studyEntry = computed(() => (selectedEntryId.value ? entries.value.find((e) => e.id === selectedEntryId.value) : undefined));

const recallDraft = ref('');
const loading = ref(false);
const hasLoadedOnce = ref(false);
const actionBusy = ref(false);
const loadError = ref('');
const query = ref('');
const kindFilter = ref<VocabularyKindFilter>('all');
const statusFilter = ref<VocabularyStatusFilter>('all');
const sortOrder = ref<VocabularySortOrder>('recent');
const filtersActive = computed(() => Boolean(query.value || kindFilter.value !== 'all' || statusFilter.value !== 'all' || sortOrder.value !== 'recent'));

const page = ref(1);
const pageSize = 50;
const reviewBatchSize = 20;
const reviewQueue = shallowRef<VocabularyEntry[]>([]);
const reviewIndex = ref(0);
const reviewAnswerVisible = ref(false);
const reviewStarted = ref(false);
const reviewStats = ref({reviewed: 0, good: 0, again: 0});
const toastMessage = ref('');
const undoTickets = shallowRef<VocabularyUndoTicket[]>([]);

const toolbarRef = ref<InstanceType<typeof VocabularyToolbar> | null>(null);
const moreMenu = computed<HTMLDetailsElement | null>(() => toolbarRef.value?.moreMenu ?? null);

const currentTime = ref(Date.now());
const lifecycle = createVocabularyLifecycleGuard();

let undoReadEpoch = 0;
let undoRefreshPending = false;
let undoReadsInFlight = 0;
let toastTimer: number | null = null;
let timeRefreshTimer: number | null = null;
let loadRequestGeneration = 0;
let completedLoadGeneration = 0;
let loadLoopPromise: Promise<void> | null = null;
let configured = false;
let readEpoch = 0;
let lastFocusRevision: number | null = null;

const speech = useVocabularySpeech({
    findEntry: (id) => entries.value.find((item) => item.id === id),
    getSpeechRate: () => runtimeConfig.selectionTtsRate,
    getTtsMode: () => runtimeConfig.selectionTtsMode,
    t,
    showToast: (message, durationMs) => showToast(message, durationMs),
});
const playingEntryId = speech.playingEntryId;
const speechPhase = speech.speechPhase;

const formatDueDescriptor = (descriptor: VocabularyDueDescriptor): string =>
    descriptor.kind === 'days' ? t('learning.dueDays', {count: descriptor.value}) : formatVocabularyDueDefault(descriptor);
const entryTranslation = (entry: Pick<VocabularyEntry, 'translations'>): string =>
    resolveEntryTranslation(entry, targetLanguageKey.value);
const statusLabel = (status: VocabularyStatus): string =>
    ({new: '新词', learning: '学习中', familiar: '熟悉', mastered: '已掌握'})[status];
const goodIntervalLabel = (entry: VocabularyEntry): string =>
    ['1 天后', '1 天后', '3 天后', '7 天后', '14 天后', '30 天后'][Math.min(5, entry.masteryLevel + 1)] || '30 天后';

const summary = computed(() => summarizeVocabulary(entries.value, currentTime.value));
const reviewPlan = computed(() => buildVocabularyReviewPlan(entries.value, currentTime.value, reviewBatchSize));

const searchIndex = createVocabularySearchIndex();
watch(entries, () => { searchIndex.clear(); });
watch(query, (value) => { if (!value) searchIndex.clear(); });

const rowViewModels = computed(() => buildVocabularyRowViewModels(entries.value, currentTime.value, {
    targetLanguageKey: targetLanguageKey.value,
    formatDue: formatDueDescriptor,
}));
const sortedRows = computed(() => filterAndSortVocabulary(rowViewModels.value, {sort: sortOrder.value}));
const filteredRows = computed(() => {
    const kind = kindFilter.value;
    const status = statusFilter.value;
    const keyword = query.value.trim().toLocaleLowerCase();
    if (kind === 'all' && status === 'all' && !keyword) return sortedRows.value;
    const now = currentTime.value;
    return sortedRows.value.filter((row) => {
        if (kind === 'sentence' && !row.isSentence) return false;
        if (kind === 'expression' && row.isSentence) return false;
        if (status === 'due') {
            if (row.entry.nextReviewAt === null || row.entry.nextReviewAt > now) return false;
        } else if (status !== 'all' && row.status !== status) {
            return false;
        }
        return !keyword || searchIndex.getSearchText(row.entry).includes(keyword);
    });
});
const filteredEntries = computed(() => filteredRows.value.map((row) => row.entry));
const pageCount = computed(() => Math.max(1, Math.ceil(filteredRows.value.length / pageSize)));
const pagedRows = computed(() => filteredRows.value.slice((page.value - 1) * pageSize, page.value * pageSize));

const undoSummaryText = computed(() => getLearningCenterMessage(locale.value, 'saved.undoSummary', {count: undoTickets.value.length}));
const pageInfoText = computed(() => getLearningCenterMessage(locale.value, 'saved.pageInfo', {
    page: page.value, total: pageCount.value, count: filteredRows.value.length,
}));

const reviewActive = computed(() => reviewStarted.value);
const reviewSessionProgress = computed(() => vocabularyReviewSessionProgress(reviewSessionState()));
const currentReview = computed(() => reviewSessionProgress.value.current);
const reviewTotal = computed(() => reviewSessionProgress.value.total);
const reviewPosition = computed(() => reviewSessionProgress.value.position);
const currentClozeContext = computed(() => (currentReview.value ? vocabularyReviewCloze(currentReview.value) : ''));

watch([() => currentReview.value?.id, () => currentReview.value?.updatedAt], () => { recallDraft.value = ''; });
watch(selectedEntryId, () => speech.stop());
watch([query, statusFilter, sortOrder, kindFilter], () => { page.value = 1; });
watch(pageCount, (count) => { if (page.value > count) page.value = count; });
watch([query, statusFilter, sortOrder, kindFilter, page, reviewStarted], () => speech.stop());
watch(entries, (items) => {
    if (playingEntryId.value && !items.some((entry) => entry.id === playingEntryId.value)) speech.stop();
});

function resetFilters(): void {
    query.value = '';
    kindFilter.value = 'all';
    statusFilter.value = 'all';
    sortOrder.value = 'recent';
}

function openStudy(entry: VocabularyEntry): void {
    finishReview();
    selectedEntryId.value = entry.id;
}

function showToast(message: string, durationMs = 2600): void {
    if (!lifecycle.isActive()) return;
    toastMessage.value = message;
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = durationMs > 0 ? window.setTimeout(() => { toastMessage.value = ''; }, durationMs) : null;
}

async function requestVocabulary<T>(request: VocabularyBookRequest): Promise<T> {
    const response = await browser.runtime.sendMessage(request) as VocabularyBookResponse<T>;
    if (!response?.success) throw Object.assign(new Error(response?.error?.message || '单词本操作失败'), {code: response?.error?.code});
    return response.data;
}

function scheduleTimeRefresh(): void {
    if (timeRefreshTimer !== null) window.clearTimeout(timeRefreshTimer);
    timeRefreshTimer = null;
    if (!lifecycle.isActive() || !configured || !viewVisible.value) return;
    const timestamp = Date.now();
    currentTime.value = timestamp;
    const nearestDueAt = entries.value.reduce((nearest, entry) => (
        entry.nextReviewAt === null || entry.nextReviewAt <= timestamp ? nearest : Math.min(nearest, entry.nextReviewAt)
    ), Number.POSITIVE_INFINITY);
    const delay = Math.max(100, Math.min(60_000 - (timestamp % 60_000), nearestDueAt - timestamp));
    timeRefreshTimer = window.setTimeout(scheduleTimeRefresh, delay + 20);
}

function handleVisibilityChange(): void {
    if (!lifecycle.isActive()) return;
    documentVisible.value = document.visibilityState !== 'hidden';
    if (!documentVisible.value) speech.stop();
}

const canReadEntries = (): boolean => lifecycle.isActive() && configured && viewVisible.value && !actionBusy.value;

watch(viewVisible, (visible) => {
    readEpoch += 1;
    scheduleTimeRefresh();
    if (visible && configured) {
        void loadEntries();
        void loadUndoTickets();
    }
}, {flush: 'sync'});

watch(actionBusy, (busy) => {
    if (busy) {
        readEpoch += 1;
        undoReadEpoch += 1;
        if (undoReadsInFlight) undoRefreshPending = true;
    } else {
        void flushPendingEntries();
        if (undoRefreshPending) void loadUndoTickets();
    }
}, {flush: 'sync'});

async function loadEntries(): Promise<void> {
    if (!lifecycle.isActive()) return;
    loadRequestGeneration += 1;
    if (canReadEntries()) await flushPendingEntries();
}

function flushPendingEntries(): Promise<void> | undefined {
    if (!canReadEntries() || completedLoadGeneration >= loadRequestGeneration) return;
    if (loadLoopPromise) return loadLoopPromise;
    loadLoopPromise = runLoadEntriesLoop().finally(() => {
        loadLoopPromise = null;
        return flushPendingEntries();
    });
    return loadLoopPromise;
}

async function runLoadEntriesLoop(): Promise<void> {
    loading.value = true;
    loadError.value = '';
    try {
        while (canReadEntries() && completedLoadGeneration < loadRequestGeneration) {
            const generation = loadRequestGeneration;
            const epoch = readEpoch;
            try {
                const nextEntries = await requestVocabulary<VocabularyEntry[]>({type: VOCABULARY_BOOK_MESSAGE, action: 'list'});
                if (canReadEntries() && epoch === readEpoch && generation === loadRequestGeneration) {
                    entries.value = nextEntries;
                    hasLoadedOnce.value = true;
                    loadError.value = '';
                    reconcileActiveReviewQueue();
                }
            } catch (cause) {
                if (canReadEntries() && epoch === readEpoch && generation === loadRequestGeneration) {
                    loadError.value = cause instanceof Error ? cause.message : '无法读取本地单词本';
                }
            } finally {
                if (epoch === readEpoch) completedLoadGeneration = generation;
            }
        }
    } finally {
        if (lifecycle.isActive()) {
            loading.value = false;
            scheduleTimeRefresh();
        }
    }
}

function refreshAll(): void {
    lastFocusRevision = null;
    void loadEntries();
    void loadUndoTickets();
}

async function updateBooleanConfig(
    key: 'vocabularyBookEnabled' | 'vocabularyReencounterEnabled',
    target: Ref<boolean>,
    enabled: boolean,
    rollback: () => void,
    fallbackError: string,
    successToast?: string,
): Promise<void> {
    if (!lifecycle.isActive() || configBusy.value) return;
    configBusy.value = true;
    target.value = enabled;
    try {
        await requestConfigPatch({[key]: enabled}, browser.runtime.sendMessage.bind(browser.runtime));
        if (successToast) showToast(successToast);
    } catch (cause) {
        if (!lifecycle.isActive()) return;
        rollback();
        showToast(cause instanceof Error ? cause.message : fallbackError);
    } finally {
        if (lifecycle.isActive()) configBusy.value = false;
    }
}

const setBetaEnabled = (enabled: boolean) => updateBooleanConfig(
    'vocabularyBookEnabled', betaEnabled, enabled,
    () => { betaEnabled.value = runtimeConfig.vocabularyBookEnabled === true; },
    '设置保存失败',
    enabled ? t('learning.collection.enabled') : '收藏入口已关闭，学习数据仍保留',
);
const setReencounterEnabled = (enabled: boolean) => updateBooleanConfig(
    'vocabularyReencounterEnabled', reencounterEnabled, enabled,
    () => { reencounterEnabled.value = runtimeConfig.vocabularyReencounterEnabled === true; },
    t('reencounter.settingFailed'),
);

function replaceEntry(next: VocabularyEntry): void {
    readEpoch += 1;
    lastFocusRevision = null;
    const current = entries.value;
    const index = current.findIndex((entry) => entry.id === next.id);
    entries.value = index < 0 ? [next, ...current] : current.map((item, i) => (i === index ? next : item));
    scheduleTimeRefresh();
}

function reviewSessionState(): VocabularyReviewSessionState {
    return {queue: reviewQueue.value, completed: reviewIndex.value, answerVisible: reviewAnswerVisible.value};
}

function applyReviewSession(session: VocabularyReviewSessionState): void {
    reviewQueue.value = session.queue;
    reviewIndex.value = session.completed;
    reviewAnswerVisible.value = session.answerVisible;
}

function reconcileActiveReviewQueue(): void {
    if (!reviewActive.value || actionBusy.value) return;
    applyReviewSession(reconcileVocabularyReviewSession(reviewSessionState(), entries.value, Date.now()));
}

function startReview(): void {
    applyReviewSession(createVocabularyReviewSession(reviewPlan.value));
    reviewStats.value = {reviewed: 0, good: 0, again: 0};
    reviewStarted.value = reviewQueue.value.length > 0;
}

function finishReview(): void {
    reviewStarted.value = false;
    applyReviewSession(createVocabularyReviewSession([]));
}

async function rateReview(rating: VocabularyScheduledReviewRating): Promise<void> {
    const entry = currentReview.value;
    if (!lifecycle.isActive() || !entry || actionBusy.value || !reviewAnswerVisible.value) return;
    actionBusy.value = true;
    try {
        const result = await requestVocabulary<VocabularyReviewResult>({type: VOCABULARY_BOOK_MESSAGE, action: 'review', entryId: entry.id, rating});
        if (!lifecycle.isActive()) return;
        replaceEntry(result.entry);
        reviewStats.value.reviewed += 1;
        reviewStats.value[rating] += 1;
        applyReviewSession(advanceVocabularyReviewSession(reviewSessionState(), entry.id));
    } catch (cause) {
        showToast(cause instanceof Error ? cause.message : '复习记录保存失败');
    } finally {
        if (lifecycle.isActive()) {
            actionBusy.value = false;
            reconcileActiveReviewQueue();
        }
    }
}

async function updateEntryStatus(entry: VocabularyEntry, action: 'setMastery' | 'relearn', toast: string): Promise<void> {
    if (!lifecycle.isActive() || actionBusy.value) return;
    actionBusy.value = true;
    try {
        const result = await requestVocabulary<VocabularyReviewResult>({type: VOCABULARY_BOOK_MESSAGE, action, entryId: entry.id});
        if (!lifecycle.isActive()) return;
        replaceEntry(result.entry);
        showToast(toast);
    } catch (cause) {
        showToast(cause instanceof Error ? cause.message : '更新失败');
    } finally {
        if (lifecycle.isActive()) actionBusy.value = false;
    }
}

const setMastered = (entry: VocabularyEntry) => updateEntryStatus(entry, 'setMastery', `${entry.term} 已标记为掌握`);
const relearn = (entry: VocabularyEntry) => updateEntryStatus(entry, 'relearn', `${entry.term} 已回到学习队列`);

function isUndoTicket(value: unknown): value is VocabularyUndoTicket {
    if (!value || typeof value !== 'object') return false;
    const ticket = value as Partial<VocabularyUndoTicket>;
    return typeof ticket.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(ticket.id)
        && typeof ticket.term === 'string' && ticket.term.length > 0
        && typeof ticket.createdAt === 'number' && Number.isFinite(ticket.createdAt)
        && typeof ticket.expiresAt === 'number' && Number.isFinite(ticket.expiresAt) && ticket.expiresAt > ticket.createdAt;
}

async function loadUndoTickets(): Promise<void> {
    if (!lifecycle.isActive()) return;
    if (!viewVisible.value || actionBusy.value) {
        undoRefreshPending = true;
        undoReadEpoch += 1;
        return;
    }
    undoRefreshPending = false;
    const epoch = ++undoReadEpoch;
    undoReadsInFlight += 1;
    try {
        const tickets = await requestVocabulary<VocabularyUndoTicket[]>({type: VOCABULARY_BOOK_MESSAGE, action: 'listUndo'});
        if (!Array.isArray(tickets) || !tickets.every(isUndoTicket)) throw new Error('invalid tickets');
        if (lifecycle.isActive() && viewVisible.value && !actionBusy.value && epoch === undoReadEpoch) undoTickets.value = tickets;
    } catch {
        if (lifecycle.isActive() && epoch === undoReadEpoch) showToast(t('learning.collection.undoListFailed'));
    } finally {
        undoReadsInFlight -= 1;
        if (undoRefreshPending && lifecycle.isActive() && viewVisible.value && !actionBusy.value) void loadUndoTickets();
    }
}

async function removeEntry(entry: VocabularyEntry): Promise<void> {
    if (!lifecycle.isActive() || actionBusy.value) return;
    actionBusy.value = true;
    undoReadEpoch += 1;
    let requested = false;
    try {
        try {
            const notice = t(isUserscriptBuild ? 'learning.collection.undoScriptNotice' : 'learning.collection.undoExtensionNotice');
            await ElMessageBox.confirm(
                translateLegacyText(t('learning.collection.deleteConfirm', {term: entry.term, notice}), normalizeUiLanguage(runtimeConfig.uiLanguage)),
                translateControlLabel('删除'),
                {type: 'warning', confirmButtonText: translateControlLabel('删除'), cancelButtonText: translateControlLabel('取消')},
            );
        } catch {
            return;
        }
        if (!lifecycle.isActive()) return;
        requested = true;
        const ticket = await requestVocabulary<VocabularyUndoTicket | null>({type: VOCABULARY_BOOK_MESSAGE, action: 'removeWithUndo', entryId: entry.id});
        if (!lifecycle.isActive()) return;
        if (ticket === null) { showToast(t('learning.collection.entryMissing')); return; }
        if (!isUndoTicket(ticket)) throw new Error('invalid ticket');
        lastFocusRevision = null;
        entries.value = entries.value.filter((item) => item.id !== entry.id);
        undoTickets.value = [ticket, ...undoTickets.value.filter((item) => item.id !== ticket.id)];
        scheduleTimeRefresh();
        showToast(t('learning.collection.deletedRecoverable', {term: entry.term}));
    } catch (cause) {
        if (lifecycle.isActive()) {
            const limitExceeded = cause instanceof Error && 'code' in cause && cause.code === 'limit-exceeded';
            showToast(t(limitExceeded ? 'learning.collection.undoCapacity' : 'learning.collection.deleteUnconfirmed'));
        }
    } finally {
        if (lifecycle.isActive()) {
            actionBusy.value = false;
            if (requested) { void loadEntries(); void loadUndoTickets(); }
        }
    }
}

async function undoRemove(ticket: VocabularyUndoTicket): Promise<void> {
    if (!lifecycle.isActive() || !ticket || actionBusy.value) return;
    actionBusy.value = true;
    undoReadEpoch += 1;
    try {
        const result = await requestVocabulary<'restored' | 'previously-restored' | 'expired' | 'missing'>({
            type: VOCABULARY_BOOK_MESSAGE, action: 'restoreUndo', undoId: ticket.id,
        });
        if (!lifecycle.isActive()) return;
        if (!['restored', 'previously-restored', 'expired', 'missing'].includes(result)) throw new Error('unknown result');
        lastFocusRevision = null;
        undoTickets.value = undoTickets.value.filter((item) => item.id !== ticket.id);
        showToast(t(result === 'restored' ? 'learning.collection.deletedRestored' : result === 'previously-restored' ? 'learning.collection.restorePreviously' : 'learning.collection.restoreExpired'));
    } catch (cause) {
        if (lifecycle.isActive()) {
            const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
            showToast(t(code === 'invalid-input' ? 'learning.collection.restoreConflict' : code === 'limit-exceeded' ? 'learning.collection.restoreCapacity' : 'learning.collection.undoUnconfirmed'));
        }
    } finally {
        if (lifecycle.isActive()) { actionBusy.value = false; void loadEntries(); }
    }
}

async function discardUndo(ticket: VocabularyUndoTicket): Promise<void> {
    if (!lifecycle.isActive() || actionBusy.value) return;
    actionBusy.value = true;
    undoReadEpoch += 1;
    try {
        const discarded = await requestVocabulary<boolean>({type: VOCABULARY_BOOK_MESSAGE, action: 'discardUndo', undoId: ticket.id});
        if (!lifecycle.isActive()) return;
        if (discarded !== true) throw new Error('unknown discard result');
        lastFocusRevision = null;
        undoTickets.value = undoTickets.value.filter((item) => item.id !== ticket.id);
        showToast(t('learning.collection.undoDiscarded'));
    } catch (cause) {
        if (lifecycle.isActive()) {
            const busy = cause instanceof Error && 'code' in cause && cause.code === 'invalid-input';
            showToast(t(busy ? 'learning.collection.undoBusy' : 'learning.collection.discardUnconfirmed'));
        }
    } finally {
        if (lifecycle.isActive()) { actionBusy.value = false; void loadUndoTickets(); }
    }
}

async function exportAnki(): Promise<void> {
    if (!lifecycle.isActive() || actionBusy.value) return;
    actionBusy.value = true;
    try {
        const includePrivateContext = await confirmExport({
            title: translateControlLabel('导出到 Anki'),
            description: translateControlLabel('默认不导出收藏时的网页片段和来源。这些内容可能包含浏览隐私。'),
            option: t('settings.backup.includeContext'),
            cancel: t('common.cancel'),
        });
        if (!lifecycle.isActive() || includePrivateContext === null) return;
        await closeMoreMenuAndFocus();
        if (!lifecycle.isActive()) return;
        const data = await requestVocabulary<VocabularyBookExport>({type: VOCABULARY_BOOK_MESSAGE, action: 'exportData', options: {includePrivateContext}});
        if (!lifecycle.isActive()) return;
        const rows = data.entries.map((entry) => {
            const context = includePrivateContext ? entry.contexts.at(-1) : undefined;
            const source = vocabularySourceLink(context);
            return [
                entry.term, entryTranslation(entry), entry.note || '', context?.text || '',
                source.href || (source.timeLabel ? `${context?.pageTitle || '视频'} · ${source.timeLabel}` : ''),
                `fluentread ${entry.status}`,
            ];
        });
        const body = buildAnkiTsv(['Term', 'Meaning', 'Explanation', 'Context', 'Source', 'Tags'], rows);
        downloadFile(`fluentread-anki-${new Date().toISOString().slice(0, 10)}.tsv`, `\uFEFF${body}`, 'text/tab-separated-values;charset=utf-8');
        showToast(`已导出 ${rows.length} 个 Anki 词条`);
    } catch (cause) {
        showToast(cause instanceof Error ? cause.message : 'Anki 导出失败');
    } finally {
        if (lifecycle.isActive()) actionBusy.value = false;
    }
}

async function exportAnkiCloze(): Promise<void> {
    if (!lifecycle.isActive() || actionBusy.value) return;
    const targetCount = filteredEntries.value.length;
    if (targetCount === 0) {
        showToast(t('readingMemory.exportEmptyGuidance'));
        return;
    }
    actionBusy.value = true;
    try {
        const includePrivateContext = await confirmExport({
            title: t('readingMemory.exportAnkiCloze'),
            description: t('readingMemory.exportCountPrivacyDescription', {count: targetCount}),
            option: t('settings.backup.includeContext'),
            optionDescription: t('readingMemory.exportIncludeContextHelp'),
            cancel: t('common.cancel'),
        });
        if (!lifecycle.isActive() || includePrivateContext === null) return;
        await closeMoreMenuAndFocus();
        if (!lifecycle.isActive()) return;
        const data = await requestVocabulary<VocabularyBookExport>({
            type: VOCABULARY_BOOK_MESSAGE,
            action: 'exportData',
            options: {includePrivateContext},
        });
        if (!lifecycle.isActive()) return;
        const ids = new Set(filteredEntries.value.map((entry) => entry.id));
        const exportedEntries = data.entries as unknown as VocabularyEntry[];
        const exportedCount = exportedEntries.filter((entry) => ids.has(entry.id)).length;
        if (exportedCount === 0) {
            showToast(t('readingMemory.exportEmptyGuidance'));
            return;
        }
        const body = buildEnhancedAnkiTsv(exportedEntries, {
            mode: 'cloze',
            includePrivateContext,
            entryIds: ids,
            targetLanguage: runtimeConfig.to,
        });
        downloadFile(
            `fluentread-anki-cloze-${new Date().toISOString().slice(0, 10)}.tsv`,
            `\uFEFF${body}`,
            'text/tab-separated-values;charset=utf-8',
        );
        showToast(t('readingMemory.exportedCount', {count: exportedCount}));
    } catch (cause) {
        showToast(cause instanceof Error ? cause.message : t('readingMemory.exportFailed'));
    } finally {
        if (lifecycle.isActive()) actionBusy.value = false;
    }
}

async function exportObsidian(): Promise<void> {
    if (!lifecycle.isActive() || actionBusy.value) return;
    const targetCount = filteredEntries.value.length;
    if (targetCount === 0) {
        showToast(t('readingMemory.exportEmptyGuidance'));
        return;
    }
    actionBusy.value = true;
    try {
        const includePrivateContext = await confirmExport({
            title: t('readingMemory.exportObsidian'),
            description: t('readingMemory.exportCountPrivacyDescription', {count: targetCount}),
            option: t('settings.backup.includeContext'),
            optionDescription: t('readingMemory.exportIncludeContextHelp'),
            cancel: t('common.cancel'),
        });
        if (!lifecycle.isActive() || includePrivateContext === null) return;
        await closeMoreMenuAndFocus();
        if (!lifecycle.isActive()) return;
        const [data, materialBackup] = await Promise.all([
            requestVocabulary<VocabularyBookExport>({
                type: VOCABULARY_BOOK_MESSAGE,
                action: 'exportData',
                options: {includePrivateContext},
            }),
            includePrivateContext ? materialExport().catch(() => null) : Promise.resolve(null),
        ]);
        if (!lifecycle.isActive()) return;
        const ids = new Set(filteredEntries.value.map((entry) => entry.id));
        const bundle = buildObsidianMarkdownBundle(
            data.entries as unknown as VocabularyEntry[],
            materialBackup?.materials ?? [],
            {
                includePrivateContext,
                entryIds: ids,
                targetLanguage: runtimeConfig.to,
            },
        );
        if (bundle.count === 0) {
            showToast(t('readingMemory.exportEmptyGuidance'));
            return;
        }
        downloadFile(
            `fluentread-obsidian-${new Date().toISOString().slice(0, 10)}.md`,
            bundle.markdown,
            'text/markdown;charset=utf-8',
        );
        showToast(t('readingMemory.exportedCount', {count: bundle.count}));
    } catch (cause) {
        showToast(cause instanceof Error ? cause.message : t('readingMemory.exportFailed'));
    } finally {
        if (lifecycle.isActive()) actionBusy.value = false;
    }
}

async function copyEntry(entry: VocabularyEntry, bilingual: boolean): Promise<void> {
    if (!lifecycle.isActive()) return;
    const translated = entryTranslation(entry);
    const paired = bilingual && hasDistinctTranslation(entry.term, translated);
    try {
        await navigator.clipboard.writeText(paired ? `${entry.term}\n${translated}` : entry.term);
        if (lifecycle.isActive()) showToast(paired ? '已复制原文与译文' : '已复制原文');
    } catch {
        if (lifecycle.isActive()) showToast('复制失败，可以选中原文后复制');
    }
}

async function exportCollection(): Promise<void> {
    if (!lifecycle.isActive() || actionBusy.value) return;
    const ids = new Set(filteredEntries.value.map((entry) => entry.id));
    actionBusy.value = true;
    try {
        const data = await requestVocabulary<VocabularyBookExport>({type: VOCABULARY_BOOK_MESSAGE, action: 'exportData', options: {includePrivateContext: false}});
        if (!lifecycle.isActive()) return;
        data.entries = data.entries.filter((entry) => ids.has(entry.id));
        data.reviewLogs = data.reviewLogs.filter((log) => ids.has(log.entryId));
        downloadFile(`fluentread-collection-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2), 'application/json;charset=utf-8');
        showToast(`已导出 ${data.entries.length} 条收藏，包含译文、解释和复习记录`);
    } catch (cause) {
        if (lifecycle.isActive()) showToast(cause instanceof Error ? cause.message : '收藏导出失败');
    } finally {
        if (lifecycle.isActive()) actionBusy.value = false;
    }
}

async function importCollection(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!lifecycle.isActive() || !file || actionBusy.value) return;
    actionBusy.value = true;
    try {
        if (vocabularyImportNeedsConfirmation(file.size)) {
            try {
                await ElMessageBox.confirm('这个收藏文件较大，读取可能需要一些时间。继续导入吗？', '导入收藏', {confirmButtonText: '继续导入', cancelButtonText: '取消'});
            } catch {
                return;
            }
        }
        if (!lifecycle.isActive()) return;
        const data = JSON.parse(await file.text());
        if (!lifecycle.isActive()) return;
        const result = await requestVocabulary<VocabularyImportResult>({type: VOCABULARY_BOOK_MESSAGE, action: 'importData', data});
        if (!lifecycle.isActive()) return;
        lastFocusRevision = null;
        await loadEntries();
        showToast(`已导入：新增 ${result.inserted} 条，更新 ${result.updated} 条，跳过 ${result.skipped} 条`);
    } catch (cause) {
        if (lifecycle.isActive()) {
            showToast(cause instanceof SyntaxError ? t('learning.collection.fileReadFailed') : cause instanceof Error ? cause.message : '收藏导入失败');
        }
    } finally {
        if (lifecycle.isActive()) actionBusy.value = false;
    }
}

async function clearVocabulary(): Promise<void> {
    if (!lifecycle.isActive() || actionBusy.value || (entries.value.length === 0 && undoTickets.value.length === 0)) return;
    actionBusy.value = true;
    try {
        try {
            await ElMessageBox.confirm(
                `${t('learning.collection.clearHelp')} ${t('learning.collection.clearUndoNotice')}`,
                t('learning.collection.clearTitle'),
                {confirmButtonText: '确认清空', cancelButtonText: '取消', type: 'warning'},
            );
        } catch {
            return;
        }
        if (!lifecycle.isActive()) return;
        await closeMoreMenuAndFocus();
        if (!lifecycle.isActive()) return;
        await requestVocabulary<boolean>({type: VOCABULARY_BOOK_MESSAGE, action: 'clear'});
        if (!lifecycle.isActive()) return;
        lastFocusRevision = null;
        entries.value = [];
        undoReadEpoch += 1;
        undoTickets.value = [];
        finishReview();
        scheduleTimeRefresh();
        showToast(t('learning.collection.cleared'));
    } catch (cause) {
        const busy = cause instanceof Error && 'code' in cause && cause.code === 'invalid-input';
        showToast(busy ? t('learning.collection.undoBusy') : cause instanceof Error ? cause.message : '清空失败');
    } finally {
        if (lifecycle.isActive()) actionBusy.value = false;
    }
}

async function closeMoreMenuAndFocus(): Promise<void> {
    const details = moreMenu.value;
    if (!lifecycle.isActive() || !details) return;
    const visible = viewVisible.value;
    const epoch = readEpoch;
    details.open = false;
    await nextTick();
    if (visible && viewVisible.value && epoch === readEpoch && lifecycle.isActive() && details.isConnected && moreMenu.value === details) {
        details.querySelector<HTMLElement>('summary')?.focus();
    }
}

async function handleVocabularyFocus(): Promise<void> {
    if (!lifecycle.isActive() || !viewVisible.value || !configured) return;
    try {
        const result = await requestVocabulary<{revision: number}>({type: VOCABULARY_BOOK_MESSAGE, action: 'getRevision'});
        if (!lifecycle.isActive() || !viewVisible.value) return;
        if (typeof result?.revision === 'number') {
            if (lastFocusRevision !== null && result.revision === lastFocusRevision) return;
            lastFocusRevision = result.revision;
        }
    } catch {
        // 测试或精简环境未实现 getRevision 时回退原有焦点刷新。
    }
    void loadEntries();
    void loadUndoTickets();
}

function handleBookChanged(message: unknown): undefined {
    if (lifecycle.isActive() && (message as VocabularyBookChangedMessage)?.type === VOCABULARY_BOOK_CHANGED_MESSAGE) {
        lastFocusRevision = null;
        void loadEntries();
        void loadUndoTickets();
    }
    return undefined;
}

function handleReviewKeyboard(event: KeyboardEvent): void {
    if (!viewVisible.value || !lifecycle.isActive() || !reviewActive.value || actionBusy.value) return;
    const target = event.target as HTMLElement | null;
    if (target?.matches('input, textarea, select, button, a')) return;
    if (event.key === 'Escape') { event.preventDefault(); finishReview(); return; }
    if (event.code === 'Space' && currentReview.value && !reviewAnswerVisible.value) { event.preventDefault(); reviewAnswerVisible.value = true; return; }
    if (!reviewAnswerVisible.value) return;
    if (event.key === '1') { event.preventDefault(); void rateReview('again'); }
    if (event.key === '2') { event.preventDefault(); void rateReview('good'); }
}

onActivated(() => { keptAliveVisible.value = true; });
onDeactivated(() => { keptAliveVisible.value = false; });

let unsubscribeConfig: (() => void) | null = null;
onMounted(async () => {
    documentVisible.value = document.visibilityState !== 'hidden';
    await lifecycle.runAfterReady(configReady, async () => {
        betaEnabled.value = runtimeConfig.vocabularyBookEnabled;
        reencounterEnabled.value = runtimeConfig.vocabularyReencounterEnabled;
        selectionTranslatorEnabled.value = runtimeConfig.selectionTranslatorMode !== 'disabled' || runtimeConfig.harness?.enabled === true;
        targetLanguageKey.value = normalizeVocabularyTargetLanguageKey(runtimeConfig.to);
        unsubscribeConfig = subscribeConfig((next) => {
            betaEnabled.value = next.vocabularyBookEnabled;
            reencounterEnabled.value = next.vocabularyReencounterEnabled;
            selectionTranslatorEnabled.value = next.selectionTranslatorMode !== 'disabled' || next.harness?.enabled === true;
            targetLanguageKey.value = normalizeVocabularyTargetLanguageKey(next.to);
        });
        browser.runtime.onMessage.addListener(handleBookChanged);
        browser.runtime.onMessage.addListener(speech.handleRemoteState);
        window.addEventListener('keydown', handleReviewKeyboard);
        window.addEventListener('focus', handleVocabularyFocus);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        documentVisible.value = document.visibilityState !== 'hidden';
        configured = true;
        await loadEntries();
        await loadUndoTickets();
    });
});

onBeforeUnmount(() => {
    lifecycle.dispose();
    speech.dispose();
    unsubscribeConfig?.();
    browser.runtime.onMessage.removeListener(handleBookChanged);
    browser.runtime.onMessage.removeListener(speech.handleRemoteState);
    window.removeEventListener('keydown', handleReviewKeyboard);
    window.removeEventListener('focus', handleVocabularyFocus);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    if (timeRefreshTimer !== null) window.clearTimeout(timeRefreshTimer);
});
</script>

<style scoped>
.vocabulary-book { position: relative; display: grid; gap: var(--fr-space-3, 12px); color: var(--ink); }
.vocabulary-book button:focus-visible { outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; }
.selection-reminder {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 12px;
  border: 1px solid var(--fr-border-subtle, var(--line)); border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft); color: var(--muted); font-size: var(--fr-text-sm, 12px); line-height: 1.55;
}
.selection-reminder button { flex: none; border: 0; padding: 0; color: var(--brand-strong); background: transparent; cursor: pointer; font: inherit; font-weight: 500; }
.error-state {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--fr-danger) 32%, var(--line)); border-radius: var(--fr-radius-lg, 12px);
  color: var(--fr-danger); background: var(--fr-danger-soft); font-size: var(--fr-text-sm, 12px);
}
.error-state button { border: 0; color: inherit; background: transparent; cursor: pointer; font: inherit; font-weight: 600; }
.empty-loading {
  display: grid; min-height: 200px; place-items: center; align-content: center; gap: 10px;
  border: 1px solid var(--fr-border-subtle, var(--line)); border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface); color: var(--muted); font-size: var(--fr-text-sm, 12px);
}
.loading-ring {
  width: 24px; height: 24px; border: 2px solid color-mix(in srgb, var(--brand) 32%, var(--line));
  border-top-color: var(--brand); border-radius: 50%; animation: spin .7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
.empty-primary, .empty-secondary {
  min-height: 32px; padding: 0 13px; border-radius: var(--fr-radius-sm, 8px);
  font: inherit; font-size: var(--fr-text-sm, 12px); cursor: pointer;
}
.empty-primary { border: 0; color: var(--fr-on-brand); background: var(--fr-color-brand-action); font-weight: 600; }
.empty-primary:hover:not(:disabled) { background: var(--fr-color-brand-action-hover); }
.empty-secondary { border: 1px solid var(--line); color: var(--muted); background: var(--surface); }
.empty-secondary:hover { color: var(--ink); background: var(--surface-soft); }
.word-list { display: grid; border: 1px solid var(--fr-border-subtle, var(--line)); border-radius: var(--fr-radius-lg, 12px); background: var(--surface); }
.pagination {
  display: flex; align-items: center; justify-content: center; gap: 12px; padding: 10px 12px;
  border-top: 1px solid var(--fr-border-subtle, var(--line));
}
.pagination button {
  min-height: 30px; padding: 0 10px; border: 1px solid var(--line); border-radius: var(--fr-radius-sm, 8px);
  color: var(--ink); background: var(--surface); cursor: pointer; font: inherit; font-size: var(--fr-text-sm, 12px);
}
.pagination button:disabled { cursor: not-allowed; opacity: .5; }
.pagination span { color: var(--muted); font-size: var(--fr-text-xs, 11px); }
.book-toast {
  position: fixed; z-index: 30; right: 28px; bottom: 24px; display: flex; align-items: center; gap: 12px;
  padding: 10px 14px; border: 1px solid var(--line); border-radius: var(--fr-radius-md, 10px);
  color: var(--ink); background: var(--fr-surface-elevated, var(--surface));
  box-shadow: var(--fr-shadow-md, 0 12px 30px rgba(15, 23, 42, 0.18)); font-size: var(--fr-text-sm, 12px);
}
@media (prefers-reduced-motion: reduce) { .loading-ring { animation: none; } }
</style>
