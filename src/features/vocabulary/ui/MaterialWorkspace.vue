<!--
 * @file src/features/vocabulary/ui/MaterialWorkspace.vue
 * 文件职责：协调学习中心阅读材料栏目的主从列表布局、分页会话生命周期、批量引用解析、跨材料草稿保留与懒加载备份入口。
 * 主要内容：使用 LearningToolbar、UiSelect、LearningEmptyState 与 IconActionButton 统一工具栏和空态视觉；通过 shallowRef 持有材料列表、详情与引用解析映射以减少深层代理开销；以 getBatch 与 getHarnessSessionsBatch 消除详情页 N+1 IPC 扇出并保留旧模拟回退；在 KeepAlive 隐藏期间无变更时保留当前分页会话避免重复全库扫描，同时维护焦点与已接受写入归属；通过 defineAsyncComponent 懒加载 MaterialBackupDialog 隔离全部备份与 OPFS 模块。
 * 模块边界：仅通过本地材料与学习客户端读写，不静态导入任何备份/恢复/OPFS 实现，不访问数据库或翻译供应商；子视图展示委托给 MaterialListItem、MaterialDetailPane、MaterialReferenceCard 与 MaterialBackupDialog。
 -->
<template>
  <section
    class="fr-materials"
    :aria-label="lc['tabs.materials']"
    :aria-busy="loading || queryPending || busy || pageLoading || topicLoading"
  >
    <LearningToolbar class="fr-material-toolbar" :label="lc['tabs.materials']">
      <template v-if="totalMaterials" #search>
        <label class="fr-material-search">
          <UiIcon name="search" :size="15" />
          <input
            v-model="query"
            type="search"
            aria-label="搜索阅读材料"
            :placeholder="lc['materials.searchPlaceholder']"
          />
        </label>
      </template>

      <template v-if="totalMaterials && (totalTopics > 100 || totalTopics || topic || topicNext !== null)" #filters>
        <input
          v-if="totalTopics > 100"
          v-model="topicSearch"
          class="fr-material-topic-search"
          type="search"
          :disabled="loading || busy"
          aria-label="查找主题"
          placeholder="查找主题"
        />
        <UiSelect
          v-if="totalMaterials && (totalTopics || topic)"
          v-model="topic"
          class="fr-material-topic-select"
          :disabled="loading || busy"
          :aria-label="lc['materials.topicFilterLabel']"
          :placeholder="lc['materials.allTopics']"
          :wrap-label="false"
        >
          <ElOption value="" :label="lc['materials.allTopics']" />
          <ElOption v-if="topic && !topics.includes(topic)" :value="topic" :label="topic" />
          <ElOption v-for="item in topics" :key="item" :value="item" :label="item" />
        </UiSelect>
        <button
          v-if="topicNext !== null"
          type="button"
          class="fr-material-more-topics"
          :disabled="topicLoading || busy"
          @click="showMoreTopics"
        >更多主题</button>
      </template>

      <template #actions>
        <IconActionButton
          icon="refresh"
          :label="lc['common.refresh']"
          :disabled="loading || busy"
          :loading="loading"
          @click="reload()"
        />
        <details class="fr-material-menu" @keydown.esc.stop.prevent="closeMenu">
          <summary aria-label="材料管理" :title="lc['materials.manageTip']">
            <UiIcon name="sliders" :size="15" />
          </summary>
          <div class="fr-material-menu-panel" @click="closeMenu">
            <button type="button" :disabled="loading || busy" @click="reload()">刷新材料</button>
            <button type="button" :disabled="busy" @click="toggleArchive">
              {{ archived ? lc['materials.backActive'] : lc['materials.viewArchived'] }}
            </button>
            <button type="button" :disabled="busy" @click="openBackupDialog('backup')">
              {{ lc['materials.backupAction'] }}
            </button>
            <button
              type="button"
              :disabled="busy || !totalMaterials"
              data-testid="export-zotero-csl"
              @click="exportZotero('csl-json')"
            >{{ t('readingMemory.exportZoteroCsl') }}</button>
            <button
              type="button"
              :disabled="busy || !totalMaterials"
              data-testid="export-zotero-bibtex"
              @click="exportZotero('bibtex')"
            >{{ t('readingMemory.exportZoteroBibtex') }}</button>
            <button
              type="button"
              :disabled="busy || !totalMaterials"
              data-testid="export-zotero-notes"
              @click="exportZotero('markdown-notes')"
            >{{ t('readingMemory.exportZoteroNotes') }}</button>
            <button
              type="button"
              :disabled="busy || !totalMaterials"
              data-testid="export-materials-obsidian"
              @click="exportMaterialsObsidian"
            >{{ t('readingMemory.exportObsidian') }}</button>
            <button type="button" class="is-danger" :disabled="busy" @click="openBackupDialog('clear')">
              {{ lc['materials.clearAll'] }}
            </button>
          </div>
        </details>
      </template>
    </LearningToolbar>

    <MaterialBackupDialog
      v-if="shouldMountBackup"
      ref="backupDialogRef"
      :open="backupDialogOpen"
      :open-nonce="backupDialogNonce"
      :initial-section="backupDialogSection"
      :busy="busy"
      :view-visible="viewVisible"
      :messages="lc"
      :shared="sharedBackupBridge"
      :begin-exclusive="beginBackupExclusive"
      :end-exclusive="endBackupExclusive"
      :set-error="setBackupError"
      :set-feedback="setBackupFeedback"
      :refresh-after-import="refreshAfterBackupImport"
      :after-clear="handleAfterClear"
      :is-active="isWorkspaceActive"
      @close="backupDialogOpen = false"
      @activity-change="backupHasActiveBanner = $event"
    />

    <p v-if="error" class="fr-material-banner is-error" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="fr-material-banner-btn" :disabled="busy" @click="reload()">
        {{ lc['common.retry'] }}
      </button>
    </p>
    <p v-if="feedback" class="fr-material-banner" role="status">{{ feedback }}</p>
    <p v-if="archived" class="fr-material-banner is-info">
      已移除的材料仍保留原句与笔记，恢复后可继续阅读。原有收藏与问答不受影响。
    </p>

    <div v-if="(loading || queryPending) && !materials.length" class="fr-material-loading" role="status">
      正在读取材料…
    </div>

    <LearningEmptyState
      v-else-if="!totalMaterials && !error"
      icon="book"
      :title="archived ? lc['materials.archivedEmptyTitle'] : lc['materials.emptyTitle']"
      :description="archived ? lc['materials.archivedEmptyHint'] : lc['materials.emptyHint']"
    >
      <button
        type="button"
        class="fr-material-empty-cta"
        @click="archived ? toggleArchive() : emit('openTab', 'saved')"
      >
        {{ archived ? lc['materials.backActive'] : '查看我的收藏' }}
      </button>
    </LearningEmptyState>

    <LearningEmptyState
      v-else-if="!materials.length && !loading && !error"
      icon="search"
      compact
      :title="lc['materials.noMatchesTitle']"
      :description="lc['materials.noMatchesHint']"
    >
      <button type="button" class="fr-material-empty-cta" @click="query = ''; topic = ''">
        {{ lc['common.resetFilters'] }}
      </button>
    </LearningEmptyState>

    <div v-else class="fr-material-layout" :class="{'has-selection': Boolean(selected)}">
      <nav ref="materialListElement" class="fr-material-list" aria-label="材料列表">
        <MaterialListItem
          v-for="item in materials"
          :key="item.id"
          :item="item"
          :selected="selectedId === item.id"
          :compact="Boolean(selected)"
          :disabled="loading || busy"
          :date-label="formatDate(item.lastReadAt)"
          :kind-label="kindLabel(item.kind)"
          :item-count-label="itemCountLabel(item.referenceCount)"
          :local-file-label="lc['materials.localFile']"
          :source-missing-label="lc['materials.sourceMissing']"
          @select="select"
        />
        <button
          v-if="materialNext !== null"
          type="button"
          class="fr-material-more-btn"
          :disabled="pageLoading || busy"
          @click="showMoreMaterials"
        >显示更多材料（{{ materials.length }} / {{ matchedMaterials }}）</button>
      </nav>

      <p v-if="selectedId && !selected && detailLoading" class="fr-material-banner" role="status">
        正在读取材料详情…
      </p>
      <p v-if="selectedId && !selected && detailError" class="fr-material-banner is-error" role="alert">
        <span>{{ detailError }}</span>
        <button type="button" class="fr-material-banner-btn" @click="readDetail(0)">
          {{ lc['common.retry'] }}
        </button>
      </p>

      <MaterialDetailPane
        v-if="selected"
        ref="detailPaneRef"
        :material="selected"
        :resolved="resolved"
        :resume="resume"
        :archived="archived"
        :busy="busy"
        :editing="editing"
        :draft="draft"
        :topics="topics"
        :note="note"
        :editing-note-id="editingNoteId"
        :detail-loading="detailLoading"
        :detail-error="detailError"
        :reference-next="referenceNext"
        :messages="lc"
        @back-to-list="backToList"
        @start-edit="startEdit"
        @cancel-edit="cancelEdit"
        @save-edit="saveEdit"
        @update-draft-field="updateDraftField"
        @archive="archiveSelected"
        @restore="restoreSelected"
        @edit-note="editNote"
        @remove-note="removeNote"
        @update-note="note = $event"
        @cancel-edit-note="cancelEditNote"
        @save-note="saveNote"
        @retry-detail="retryDetail"
        @show-more-references="showMoreReferences"
      />
    </div>
  </section>
</template>

<script lang="ts">
import {ref as sharedRef} from 'vue';
// Blob URL 与跨卸载提醒属于当前文档；组件切换不能丢失用户尚未确认的下载或清理警告。
const sharedFallbackDownloadUrl = sharedRef('');
const sharedFallbackDownloadPending = sharedRef(false);
const sharedFallbackDownloadUncertain = sharedRef(false);
const sharedFallbackReleasing = sharedRef(false);
let sharedFallbackFile: Blob | undefined;
let sharedFallbackName = '';
let sharedFallbackRelease: (() => Promise<void>) | undefined;
const sharedLateBackupWarnings = sharedRef<string[]>([]);
const sharedLateBackupStatuses = sharedRef<string[]>([]);
</script>

<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  shallowRef,
  triggerRef,
  watch,
} from 'vue';
import browser from 'webextension-polyfill';
import {ElOption} from 'element-plus';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import UiSelect from '@/src/ui/components/UiSelect.vue';
import LearningToolbar from '@/src/ui/components/LearningToolbar.vue';
import LearningEmptyState from '@/src/ui/components/LearningEmptyState.vue';
import IconActionButton from '@/src/ui/components/IconActionButton.vue';
import {confirmExport} from '@/src/ui/confirmExport';
import {downloadTextFile} from '@/src/shared/dom/downloadTextFile';
import {useUiI18n} from '@/src/ui/i18n';
import {useRenderDateFormatter} from '@/src/ui/dateFormat';
import {getLearningCenterMessage, getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter';
import * as readingAssistant from '@/src/features/reading-assistant/public';
import type {VocabularyBookExport, VocabularyEntry} from '../learningModel';
import {VOCABULARY_BATCH_MAX_IDS, VOCABULARY_BOOK_MESSAGE, type VocabularyBookResponse} from '../protocol';
import {buildObsidianMarkdownBundle, buildZoteroExport, type ZoteroExportFormat} from '../domain/exporters';
import {MATERIAL_CHANGED_MESSAGE, type MaterialPatch, type MaterialReference} from '../materialProtocol';
import {
  workspaceMaterialCapture,
  workspaceMaterialUpdate,
  workspaceMaterialArchive,
  workspaceMaterialRestore,
  workspaceMaterialRemoveReference,
  materialExport,
  materialGeneration,
} from '../materialClient';
import {
  MaterialPageClientError,
  requestMaterialPage,
  requestMaterialDetail,
  requestMaterialTopics,
} from '../materialPageClient';
import type {MaterialSummary} from '../materialSummary';
import type {MaterialDetailMetadata} from '../materialDetailPage';
import {formatMaterialTopics, parseMaterialTopics} from '../materialTopicsInput';
import {materialResumeLink} from '../materialSource';
import MaterialListItem from './MaterialListItem.vue';
import MaterialDetailPane from './MaterialDetailPane.vue';
import type {MaterialResolvedReference} from './MaterialReferenceCard.vue';
import type {MaterialBackupSharedBridge} from './MaterialBackupDialog.vue';

const MaterialBackupDialog = defineAsyncComponent(() => import('./MaterialBackupDialog.vue'));

const emit = defineEmits<{
  openTab: [tab: string];
}>();

const props = defineProps<{isVisible?: () => boolean}>();

const {language, t} = useUiI18n();
const lc = computed(() => getLearningCenterMessages(language.value));
const formatDate = useRenderDateFormatter({month: 'numeric', day: 'numeric'});

const keptAliveVisible = ref(true);
const viewVisible = computed(() => (props.isVisible?.() ?? true) && keptAliveVisible.value);

const materials = shallowRef<MaterialSummary[]>([]);
const selectedId = ref('');
const query = ref('');
const topic = ref('');
const archived = ref(false);
const totalMaterials = ref(0);
const matchedMaterials = ref(0);
const materialNext = ref<number | null>(null);
const pageLoading = ref(false);
const queryPending = ref(false);

const topics = shallowRef<string[]>([]);
const topicSearch = ref('');
const totalTopics = ref(0);
const topicNext = ref<number | null>(null);
const topicLoading = ref(false);

const detail = shallowRef<(MaterialDetailMetadata & {references: MaterialReference[]})>();
const referenceNext = ref<number | null>(null);
const referenceTotal = ref(0);
const resolved = shallowRef<Record<string, MaterialResolvedReference>>({});

const loading = ref(false);
const busy = ref(false);
const error = ref('');
const feedback = ref('');
const editing = ref(false);
const note = ref('');
const editingNoteId = ref('');
const draft = ref({title: '', topics: '', url: ''});
const detailLoading = ref(false);
const detailError = ref('');
const detailPageFailedOffset = ref<number>();

const materialListElement = ref<HTMLElement | null>(null);
const detailPaneRef = ref<InstanceType<typeof MaterialDetailPane> | null>(null);
const backupDialogRef = ref<InstanceType<typeof MaterialBackupDialog> | null>(null);
const backupDialogOpen = ref(false);
const backupDialogNonce = ref(0);
const backupDialogSection = ref<'backup' | 'clear'>('backup');
const backupHasActiveBanner = ref(false);

const shouldMountBackup = computed(() => (
  backupDialogOpen.value
  || backupHasActiveBanner.value
  || sharedFallbackDownloadPending.value
  || sharedLateBackupWarnings.value.length > 0
  || sharedLateBackupStatuses.value.length > 0
));

const sharedBackupBridge: MaterialBackupSharedBridge = {
  fallbackDownloadUrl: sharedFallbackDownloadUrl,
  fallbackDownloadPending: sharedFallbackDownloadPending,
  fallbackDownloadUncertain: sharedFallbackDownloadUncertain,
  fallbackReleasing: sharedFallbackReleasing,
  lateBackupWarnings: sharedLateBackupWarnings,
  lateBackupStatuses: sharedLateBackupStatuses,
  getFallbackFile: () => ({file: sharedFallbackFile, name: sharedFallbackName, release: sharedFallbackRelease}),
  setFallbackFile: (file, name, release) => {
    sharedFallbackFile = file;
    sharedFallbackName = name;
    sharedFallbackRelease = release;
  },
};

type MaterialSession = {capability: string; revision: number; total: number; matched: number};
let currentSession: MaterialSession | undefined;
let listController: AbortController | undefined;
let detailController: AbortController | undefined;
let topicController: AbortController | undefined;
let queryTimer: ReturnType<typeof setTimeout> | undefined;
let topicTimer: ReturnType<typeof setTimeout> | undefined;
let changes = 0;
let materialVisibleTarget = 30;
let referenceVisibleTarget = 24;
let pendingTopicSearch = false;
let active = true;
let generation = 0;
let detailGeneration = 0;
let visibilityEpoch = 0;
let pendingRefresh = false;
let pendingReferences = false;

const noteDrafts = new Map<string, {text: string; editingId: string}>();
const materialDrafts = new Map<string, {title: string; topics: string; url: string}>();

const selected = computed(() => (detail.value?.id === selectedId.value ? detail.value : undefined));
const visibleReferences = computed(() => selected.value?.references || []);
const resume = computed(() => (
  selected.value
    ? materialResumeLink(selected.value, browser.runtime.getURL('document.html'))
    : {} as {href?: string; label?: string; recovery?: string}
));

function kindLabel(kind: string): string {
  if (kind === 'video') return lc.value['materials.kindVideo'];
  if (kind === 'document') return lc.value['materials.kindDocument'];
  return lc.value['materials.kindArticle'];
}

function itemCountLabel(count: number): string {
  return getLearningCenterMessage(language.value, 'materials.itemCount', {count});
}

function referenceKey(reference: MaterialReference): string {
  return `${reference.kind}:${reference.id}`;
}

function openBackupDialog(section: 'backup' | 'clear' = 'backup'): void {
  if (busy.value) return;
  backupDialogSection.value = section;
  backupDialogNonce.value++;
  backupDialogOpen.value = true;
}

function closeMenu(event: Event): void {
  const target = event.target as HTMLElement;
  if (target.closest('button') || ('key' in event && (event as KeyboardEvent).key === 'Escape')) {
    const menu = target.closest('details');
    if (menu) {
      menu.open = false;
      menu.querySelector('summary')?.focus();
    }
  }
}

function focusGuard(): () => boolean {
  const visible = viewVisible.value;
  const epoch = visibilityEpoch;
  return () => active && visible && viewVisible.value && epoch === visibilityEpoch;
}

function flushVisibleReads(): void {
  if (!active || !viewVisible.value || busy.value || loading.value || queryTimer !== undefined) return;
  if (pendingRefresh) void reload(true);
  else if (pendingTopicSearch && !topicLoading.value && topicTimer === undefined) {
    pendingTopicSearch = false;
    void loadTopics(true).catch(topicFailure);
  } else if (pendingReferences && !detailLoading.value) void loadReferences();
}

function isWorkspaceActive(): boolean {
  return active;
}

function beginBackupExclusive(): {ticket: number; isCurrent: () => boolean} | null {
  if (busy.value) return null;
  if (loading.value) pendingRefresh = true;
  listController?.abort();
  detailController?.abort();
  topicController?.abort();
  busy.value = true;
  loading.value = false;
  error.value = '';
  feedback.value = '';
  const ticket = ++generation;
  return {ticket, isCurrent: () => active && ticket === generation};
}

function endBackupExclusive(ticket: number): void {
  if (active && ticket === generation) {
    busy.value = false;
    flushVisibleReads();
  }
}

function setBackupError(message: string): void {
  error.value = message;
}

function setBackupFeedback(message: string): void {
  feedback.value = message;
}

async function refreshAfterBackupImport(ticket: number, signal?: AbortSignal): Promise<boolean> {
  resetSelection();
  listController?.abort();
  const refresh = new AbortController();
  listController = refresh;
  const abort = () => refresh.abort();
  signal?.addEventListener('abort', abort, {once: true});
  if (signal?.aborted) abort();
  try {
    return await loadPagedListWithRetry(ticket, visibilityEpoch, refresh.signal);
  } finally {
    signal?.removeEventListener('abort', abort);
    if (listController === refresh) listController = undefined;
  }
}

function handleAfterClear(): void {
  materials.value = [];
  totalMaterials.value = 0;
  matchedMaterials.value = 0;
  materialNext.value = null;
  resetSelection();
  noteDrafts.clear();
  materialDrafts.clear();
  pendingRefresh = true;
}

function backToList(): void {
  const id = selectedId.value;
  const ownsFocus = focusGuard();
  resetSelection();
  void nextTick(() => {
    if (ownsFocus() && !selectedId.value) {
      Array.from(materialListElement.value?.querySelectorAll<HTMLButtonElement>('[data-material-id]') || [])
        .find(button => button.dataset.materialId === id)?.focus();
    }
  });
}

function resetSelection(): void {
  if (selectedId.value) {
    if (note.value) noteDrafts.set(selectedId.value, {text: note.value, editingId: editingNoteId.value});
    else noteDrafts.delete(selectedId.value);
    if (editing.value) materialDrafts.set(selectedId.value, {...draft.value});
    else materialDrafts.delete(selectedId.value);
  }
  selectedId.value = '';
  detailController?.abort();
  detailController = undefined;
  detail.value = undefined;
  referenceNext.value = null;
  referenceTotal.value = 0;
  referenceVisibleTarget = 24;
  editing.value = false;
  note.value = '';
  editingNoteId.value = '';
  detailGeneration++;
  pendingReferences = false;
  detailLoading.value = false;
  resolved.value = {};
  detailError.value = '';
  detailPageFailedOffset.value = undefined;
}

async function closeSession(capability: string, signal?: AbortSignal): Promise<void> {
  try {
    await requestMaterialPage({v: 1, type: 'start', operation: 'close', capability}, {signal, idleTimeoutMs: 10_000});
  } catch {
    /* 断开后后台会在会话到期时释放资源。 */
  }
}

/** 后台最终确认与下一次请求之间可能短暂占用会话；只有限次重试读取。 */
async function pageRead<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (failure) {
      if (!(failure instanceof MaterialPageClientError) || failure.code !== 'busy' || attempt >= 2 || signal?.aborted) {
        throw failure;
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', abort);
          resolve();
        }, 50);
        const abort = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          reject(new DOMException('材料读取已取消。', 'AbortError'));
        };
        signal?.addEventListener('abort', abort, {once: true});
        if (signal?.aborted) abort();
      });
    }
  }
}

async function loadPagedList(ticket: number, epoch: number, signal: AbortSignal): Promise<boolean> {
  const old = currentSession;
  currentSession = undefined;
  detailController?.abort();
  topicController?.abort();
  if (old) await closeSession(old.capability, signal);
  if (signal.aborted) throw new DOMException('材料读取已取消。', 'AbortError');
  const observed = changes;
  const page = await requestMaterialPage(
    {v: 1, type: 'start', operation: 'open', options: {archived: archived.value, topic: topic.value, search: query.value}},
    {signal},
  );
  if (!page?.capability) throw Error('材料列表读取失败，请重试。');
  if (!active || ticket !== generation || !viewVisible.value || epoch !== visibilityEpoch || signal.aborted) {
    if (active) pendingRefresh = true;
    void closeSession(page.capability);
    return false;
  }
  currentSession = {capability: page.capability, revision: page.revision, total: page.total, matched: page.matched};
  materials.value = page.items;
  totalMaterials.value = page.total;
  matchedMaterials.value = page.matched;
  materialNext.value = page.nextOffset;
  while (materialNext.value !== null && materials.value.length < materialVisibleTarget) {
    const session: MaterialSession = currentSession;
    const offset = materialNext.value;
    const next = await pageRead(
      () => requestMaterialPage({v: 1, type: 'start', operation: 'page', capability: session.capability, offset}, {signal}),
      signal,
    );
    if (!next || next.revision !== session.revision || next.total !== session.total || next.matched !== session.matched) {
      throw Error('材料列表已变化，请刷新。');
    }
    if (!active || ticket !== generation || !viewVisible.value || epoch !== visibilityEpoch || signal.aborted || currentSession !== session) {
      return false;
    }
    materials.value.push(...next.items);
    triggerRef(materials);
    materialNext.value = next.nextOffset;
  }
  topics.value = [];
  totalTopics.value = 0;
  topicNext.value = null;
  await loadTopics(true, signal);
  if (selectedId.value) {
    let loaded = await readDetail(0, signal, false);
    while (loaded && referenceNext.value !== null && selected.value && selected.value.references.length < referenceVisibleTarget) {
      loaded = await readDetail(referenceNext.value, signal, false);
    }
    if (loaded && selected.value) void loadReferences();
  }
  if (!active || ticket !== generation || !viewVisible.value || epoch !== visibilityEpoch || signal.aborted) {
    if (active) pendingRefresh = true;
    return false;
  }
  if (changes === observed) pendingRefresh = false;
  return true;
}

async function loadPagedListWithRetry(ticket: number, epoch: number, signal: AbortSignal): Promise<boolean> {
  try {
    return await loadPagedList(ticket, epoch, signal);
  } catch (failure) {
    if (!(failure instanceof MaterialPageClientError) || failure.code !== 'stale-operation' || signal.aborted) {
      throw failure;
    }
    return loadPagedList(ticket, epoch, signal);
  }
}

async function reload(preserveError = false): Promise<void> {
  if (!active) return;
  if (!viewVisible.value || busy.value) {
    pendingRefresh = true;
    return;
  }
  pendingRefresh = false;
  const ticket = ++generation;
  const epoch = visibilityEpoch;
  if (queryTimer !== undefined) {
    clearTimeout(queryTimer);
    queryTimer = undefined;
  }
  queryPending.value = false;
  listController?.abort();
  const controller = new AbortController();
  listController = controller;
  loading.value = true;
  // 广播和恢复触发的补读不能抹去刚完成操作的失败；用户显式刷新才清理旧错误。
  if (!preserveError) error.value = '';
  try {
    await loadPagedListWithRetry(ticket, epoch, controller.signal);
  } catch (failure) {
    if (
      active
      && ticket === generation
      && !controller.signal.aborted
      && viewVisible.value
      && epoch === visibilityEpoch
      && (!preserveError || !error.value)
    ) {
      error.value = failure instanceof Error ? failure.message : '材料读取失败，请重试。';
    }
  } finally {
    if (listController === controller) listController = undefined;
    if (active && ticket === generation) {
      loading.value = false;
      flushVisibleReads();
    }
  }
}

function toggleArchive(): void {
  if (busy.value) return;
  archived.value = !archived.value;
  materials.value = [];
  totalMaterials.value = 0;
  resetSelection();
  query.value = '';
  topic.value = '';
  topicSearch.value = '';
  feedback.value = '';
  void reload();
}

async function showMoreMaterials(): Promise<void> {
  const session = currentSession;
  const offset = materialNext.value;
  if (!session || offset === null || pageLoading.value || loading.value || busy.value) return;
  const controller = new AbortController();
  const ticket = generation;
  const epoch = visibilityEpoch;
  listController?.abort();
  listController = controller;
  pageLoading.value = true;
  try {
    const page = await pageRead(
      () => requestMaterialPage({v: 1, type: 'start', operation: 'page', capability: session.capability, offset}, {signal: controller.signal}),
      controller.signal,
    );
    if (!page || page.revision !== session.revision || page.total !== session.total || page.matched !== session.matched) {
      throw Error('材料列表已变化，请刷新。');
    }
    if (active && ticket === generation && viewVisible.value && epoch === visibilityEpoch && currentSession === session) {
      materials.value.push(...page.items);
      triggerRef(materials);
      materialNext.value = page.nextOffset;
      materialVisibleTarget = materials.value.length;
    }
  } catch (failure) {
    if (active && ticket === generation && !controller.signal.aborted) {
      error.value = failure instanceof Error ? failure.message : '材料读取失败，请重试。';
      if (failure instanceof MaterialPageClientError && failure.code === 'stale-operation') pendingRefresh = true;
    }
  } finally {
    if (listController === controller) listController = undefined;
    pageLoading.value = false;
    flushVisibleReads();
  }
}

async function loadTopics(reset: boolean, signal?: AbortSignal): Promise<void> {
  const session = currentSession;
  if (!session) return;
  const offset = reset ? 0 : topicNext.value;
  if (offset === null) return;
  topicController?.abort();
  const controller = new AbortController();
  topicController = controller;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, {once: true});
  if (signal?.aborted) abort();
  const term = topicSearch.value;
  const ticket = generation;
  topicLoading.value = true;
  try {
    const page = await pageRead(
      () => requestMaterialTopics(
        {v: 1, type: 'start', operation: 'topics', capability: session.capability, offset, search: term},
        session.revision,
        {signal: controller.signal},
      ),
      controller.signal,
    );
    if (active && ticket === generation && currentSession === session && topicSearch.value === term && !controller.signal.aborted) {
      topics.value = reset ? page.topics : [...topics.value, ...page.topics];
      totalTopics.value = page.total;
      topicNext.value = page.nextOffset;
      pendingTopicSearch = false;
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    if (topicController === controller) {
      topicController = undefined;
      topicLoading.value = false;
    }
  }
}

function topicFailure(failure: unknown): void {
  if (!active || !viewVisible.value || (failure instanceof Error && failure.name === 'AbortError')) return;
  error.value = failure instanceof Error ? failure.message : '主题读取失败，请重试。';
  if (failure instanceof MaterialPageClientError && failure.code === 'stale-operation') {
    pendingRefresh = true;
    flushVisibleReads();
  }
}

function showMoreTopics(): void {
  void loadTopics(false).catch(topicFailure);
}

async function select(id: string): Promise<void> {
  if (busy.value || loading.value || selectedId.value === id) return;
  const ownsFocus = focusGuard();
  resetSelection();
  selectedId.value = id;
  feedback.value = '';
  const pendingNote = noteDrafts.get(id);
  if (pendingNote) {
    note.value = pendingNote.text;
    editingNoteId.value = pendingNote.editingId;
  }
  const pendingMaterial = materialDrafts.get(id);
  if (pendingMaterial) {
    draft.value = {...pendingMaterial};
    editing.value = true;
  }
  await readDetail(0);
  await nextTick();
  if (ownsFocus() && selectedId.value === id) detailPaneRef.value?.focusHeading();
}

async function readDetail(offset: number, signal?: AbortSignal, resolveReferences = true): Promise<boolean> {
  const session = currentSession;
  const id = selectedId.value;
  if (!session || !id) return false;
  detailController?.abort();
  const controller = new AbortController();
  detailController = controller;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, {once: true});
  if (signal?.aborted) abort();
  const ticket = ++detailGeneration;
  const epoch = visibilityEpoch;
  detailLoading.value = true;
  detailError.value = '';
  detailPageFailedOffset.value = undefined;
  try {
    const page = await pageRead(
      () => requestMaterialDetail(
        {v: 1, type: 'start', operation: 'detail', capability: session.capability, id, offset},
        session.revision,
        {signal: controller.signal},
      ),
      controller.signal,
    );
    if (!active || ticket !== detailGeneration || selectedId.value !== id || !viewVisible.value || epoch !== visibilityEpoch || currentSession !== session) {
      return false;
    }
    if ((page.metadata.archivedAt !== null) !== archived.value) {
      resetSelection();
      return false;
    }
    if (offset !== 0 && (!detail.value || detail.value.id !== id || page.total !== referenceTotal.value)) {
      throw Error('材料详情已变化，请刷新。');
    }
    detail.value = {
      ...page.metadata,
      references: offset === 0 ? page.references : [...detail.value!.references, ...page.references],
    };
    referenceTotal.value = page.total;
    referenceNext.value = page.nextOffset;
    if (offset === 0) resolved.value = {};
    detailLoading.value = false;
    if (resolveReferences) void loadReferences();
    return true;
  } catch (failure) {
    if (active && ticket === detailGeneration && !controller.signal.aborted && viewVisible.value && epoch === visibilityEpoch) {
      if (failure instanceof MaterialPageClientError && failure.code === 'not-found') {
        error.value = failure.message;
        resetSelection();
        return false;
      }
      detailError.value = failure instanceof Error ? failure.message : '材料详情读取失败，请重试。';
      detailPageFailedOffset.value = offset;
      if (failure instanceof MaterialPageClientError && failure.code === 'stale-operation') {
        if (loading.value) throw failure;
        pendingRefresh = true;
      }
    }
    return false;
  } finally {
    signal?.removeEventListener('abort', abort);
    if (detailController === controller) detailController = undefined;
    if (active && ticket === detailGeneration) {
      detailLoading.value = false;
      flushVisibleReads();
    }
  }
}

async function resolveVocabularyChunk(ids: string[]): Promise<{
  entries: Record<string, MaterialResolvedReference>;
  failed: boolean;
}> {
  const entries: Record<string, MaterialResolvedReference> = {};
  const response = await browser.runtime.sendMessage({
    type: VOCABULARY_BOOK_MESSAGE,
    action: 'getBatch',
    ids,
  }) as VocabularyBookResponse<{entries?: Record<string, VocabularyEntry>} | VocabularyEntry | null | undefined>;

  if (response?.success === true) {
    const data = response.data;
    if (data && typeof data === 'object' && 'entries' in data && data.entries && typeof data.entries === 'object') {
      for (const id of ids) {
        const entry = data.entries[id];
        entries[`vocabulary:${id}`] = entry ? {entry} : {missing: true};
      }
      return {entries, failed: false};
    }
    if (ids.length === 1) {
      const legacyEntry = data && typeof data === 'object' && 'term' in data ? (data as VocabularyEntry) : undefined;
      entries[`vocabulary:${ids[0]}`] = legacyEntry ? {entry: legacyEntry} : {missing: true};
      return {entries, failed: false};
    }
  } else if (response?.success === false && response.error?.code !== 'invalid-input') {
    return {entries, failed: true};
  }

  let failed = false;
  const legacyResults = await Promise.allSettled(ids.map(async id => {
    const result = await browser.runtime.sendMessage({
      type: VOCABULARY_BOOK_MESSAGE,
      action: 'get',
      entryId: id,
    }) as VocabularyBookResponse<VocabularyEntry | undefined>;
    if (!result?.success) throw new Error('读取收藏失败');
    return [`vocabulary:${id}`, result.data ? {entry: result.data} : {missing: true}] as const;
  }));
  for (const result of legacyResults) {
    if (result.status === 'fulfilled') entries[result.value[0]] = result.value[1];
    else failed = true;
  }
  return {entries, failed};
}

async function resolveSessionReferences(ids: string[]): Promise<{
  entries: Record<string, MaterialResolvedReference>;
  failed: boolean;
}> {
  const entries: Record<string, MaterialResolvedReference> = {};
  let failed = false;
  const batchReader = 'getHarnessSessionsBatch' in readingAssistant && typeof readingAssistant.getHarnessSessionsBatch === 'function'
    ? readingAssistant.getHarnessSessionsBatch
    : undefined;
  if (batchReader) {
    for (let index = 0; index < ids.length; index += 100) {
      const chunk = ids.slice(index, index + 100);
      try {
        const batch = await batchReader(chunk);
        for (const id of chunk) {
          const session = batch[id];
          entries[`session:${id}`] = session ? {session} : {missing: true};
        }
      } catch {
        failed = true;
      }
    }
    return {entries, failed};
  }
  const legacyResults = await Promise.allSettled(ids.map(async id => {
    const session = await readingAssistant.getHarnessSession(id);
    return [`session:${id}`, session ? {session} : {missing: true}] as const;
  }));
  for (const result of legacyResults) {
    if (result.status === 'fulfilled') entries[result.value[0]] = result.value[1];
    else failed = true;
  }
  return {entries, failed};
}

async function loadReferences(): Promise<void> {
  if (!active) return;
  if (!viewVisible.value || busy.value) {
    pendingReferences = Boolean(selected.value);
    return;
  }
  const item = selected.value;
  pendingReferences = false;
  if (!item) return;
  const ticket = ++detailGeneration;
  const epoch = visibilityEpoch;
  detailLoading.value = true;
  detailError.value = '';
  try {
    const references = visibleReferences.value.filter(reference => !Object.hasOwn(resolved.value, referenceKey(reference)));
    const memoryRefs = references.filter(reference => reference.kind === 'memory');
    const memories = memoryRefs.length ? await readingAssistant.listLearningMemories() : [];
    if (!active || ticket !== detailGeneration || selectedId.value !== item.id) return;
    if (!viewVisible.value || epoch !== visibilityEpoch) {
      pendingReferences = true;
      return;
    }

    const nextEntries: Record<string, MaterialResolvedReference> = {};
    let hadFailure = false;

    for (const reference of references) {
      if (reference.kind === 'note') nextEntries[referenceKey(reference)] = {};
    }
    if (memoryRefs.length) {
      const memoryMap = new Map(memories.map(value => [value.id, value.content]));
      for (const reference of memoryRefs) {
        const content = memoryMap.get(reference.id);
        nextEntries[referenceKey(reference)] = content !== undefined ? {memory: content} : {missing: true};
      }
    }

    const vocabIds = [...new Set(references.filter(reference => reference.kind === 'vocabulary').map(reference => reference.id))];
    const sessionIds = [...new Set(references.filter(reference => reference.kind === 'session').map(reference => reference.id))];

    const tasks: Array<Promise<{entries: Record<string, MaterialResolvedReference>; failed: boolean}>> = [];
    for (let index = 0; index < vocabIds.length; index += VOCABULARY_BATCH_MAX_IDS) {
      tasks.push(resolveVocabularyChunk(vocabIds.slice(index, index + VOCABULARY_BATCH_MAX_IDS)));
    }
    if (sessionIds.length) {
      tasks.push(resolveSessionReferences(sessionIds));
    }

    const taskResults = await Promise.allSettled(tasks);
    for (const taskResult of taskResults) {
      if (taskResult.status === 'fulfilled') {
        Object.assign(nextEntries, taskResult.value.entries);
        if (taskResult.value.failed) hadFailure = true;
      } else {
        hadFailure = true;
      }
    }

    if (active && ticket === detailGeneration && selectedId.value === item.id && viewVisible.value && epoch === visibilityEpoch) {
      resolved.value = {...resolved.value, ...nextEntries};
      if (hadFailure) detailError.value = '部分学习内容读取失败，原句仍保留。请重试。';
    }
  } catch {
    if (active && ticket === detailGeneration && viewVisible.value && epoch === visibilityEpoch) {
      detailError.value = '部分学习内容读取失败，原句仍保留。请重试。';
    }
  } finally {
    if (active && ticket === detailGeneration) {
      detailLoading.value = false;
      flushVisibleReads();
    }
  }
}

function retryDetail(): void {
  if (detailPageFailedOffset.value !== undefined) void readDetail(detailPageFailedOffset.value);
  else void loadReferences();
}

async function showMoreReferences(): Promise<void> {
  if (referenceNext.value !== null && !detailLoading.value) {
    const loaded = await readDetail(referenceNext.value);
    if (loaded && selected.value) referenceVisibleTarget = selected.value.references.length;
  }
}

async function mutate(operation: () => Promise<{id: string} | void>, done: () => void): Promise<void> {
  if (busy.value) return;
  if (loading.value) pendingRefresh = true;
  listController?.abort();
  detailController?.abort();
  topicController?.abort();
  busy.value = true;
  loading.value = false;
  error.value = '';
  feedback.value = '';
  const ticket = ++generation;
  try {
    await operation();
    if (active && ticket === generation) {
      done();
      pendingRefresh = true;
    }
  } catch (failure) {
    if (active && ticket === generation) {
      error.value = failure instanceof Error ? failure.message : '操作未完成，请重试。';
      pendingRefresh = true;
    }
  } finally {
    if (active && ticket === generation) {
      busy.value = false;
      flushVisibleReads();
    }
  }
}

function updateDraftField(field: 'title' | 'topics' | 'url', value: string): void {
  draft.value[field] = value;
}

function startEdit(): void {
  const item = selected.value;
  if (!item) return;
  const ownsFocus = focusGuard();
  draft.value = {title: item.title, topics: formatMaterialTopics(item.topics), url: item.source.url || ''};
  editing.value = true;
  void nextTick(() => {
    if (ownsFocus() && selectedId.value === item.id) detailPaneRef.value?.focusTitleInput();
  });
}

function cancelEdit(): void {
  if (busy.value) return;
  const id = selectedId.value;
  const ownsFocus = focusGuard();
  editing.value = false;
  void nextTick(() => {
    if (ownsFocus() && selectedId.value === id) detailPaneRef.value?.focusOrganizeButton();
  });
}

async function saveEdit(): Promise<void> {
  const item = selected.value;
  if (!item) return;
  const ownsFocus = focusGuard();
  const submitted = {...draft.value};
  const matchesSubmitted = (value: typeof submitted | undefined) => (
    value?.title === submitted.title && value.topics === submitted.topics && value.url === submitted.url
  );
  const patch: MaterialPatch = {};
  if (submitted.title !== item.title) patch.title = submitted.title;
  if (submitted.topics !== formatMaterialTopics(item.topics)) {
    try {
      patch.topics = parseMaterialTopics(submitted.topics);
    } catch (failure) {
      error.value = failure instanceof Error ? failure.message : '主题格式无效。';
      return;
    }
  }
  if (item.kind !== 'document' && submitted.url !== (item.source.url || '')) {
    patch.source = {...item.source, url: submitted.url};
  }
  if (!Object.keys(patch).length) {
    cancelEdit();
    feedback.value = '材料没有需要保存的更改。';
    return;
  }
  await mutate(() => workspaceMaterialUpdate(item.id, patch), () => {
    // 返回列表或归档响应可能刚缓存了提交中的草稿；仅清理这一份，不覆盖后续输入。
    if (matchesSubmitted(materialDrafts.get(item.id))) materialDrafts.delete(item.id);
    if (selectedId.value === item.id && matchesSubmitted(draft.value)) {
      editing.value = false;
      void nextTick(() => {
        if (ownsFocus() && selectedId.value === item.id && !editing.value) {
          detailPaneRef.value?.focusOrganizeButton();
        }
      });
    }
    feedback.value = '材料已整理。';
  });
}

async function archiveSelected(): Promise<void> {
  const item = selected.value;
  if (!item) return;
  await mutate(() => workspaceMaterialArchive(item.id), () => {
    materials.value = materials.value.filter(value => value.id !== item.id);
    resetSelection();
    feedback.value = '已移除材料，可在材料管理中恢复。原有收藏与问答仍保留。';
  });
}

async function restoreSelected(): Promise<void> {
  const item = selected.value;
  if (!item) return;
  await mutate(() => workspaceMaterialRestore(item.id), () => {
    materials.value = materials.value.filter(value => value.id !== item.id);
    resetSelection();
    feedback.value = '材料已恢复，返回阅读材料即可继续。';
  });
}

function editNote(reference: MaterialReference): void {
  const id = selectedId.value;
  if (!id || archived.value) return;
  const ownsFocus = focusGuard();
  editingNoteId.value = reference.id;
  note.value = reference.note || '';
  void nextTick(() => {
    if (ownsFocus() && selectedId.value === id && editingNoteId.value === reference.id) {
      detailPaneRef.value?.focusNoteInput();
    }
  });
}

function cancelEditNote(): void {
  editingNoteId.value = '';
  note.value = '';
}

async function exportZotero(format: ZoteroExportFormat): Promise<void> {
  if (busy.value) return;
  const titleKey = format === 'csl-json'
    ? 'readingMemory.exportZoteroCsl'
    : format === 'bibtex'
      ? 'readingMemory.exportZoteroBibtex'
      : 'readingMemory.exportZoteroNotes';
  busy.value = true;
  const ticket = ++generation;
  error.value = '';
  feedback.value = '';
  try {
    const includePrivateContext = await confirmExport({
      title: t(titleKey),
      description: t('readingMemory.exportCountPrivacyDescription', {count: totalMaterials.value}),
      option: t('settings.backup.includeContext'),
      optionDescription: t('readingMemory.exportIncludeContextHelp'),
      cancel: t('common.cancel'),
    });
    if (!active || ticket !== generation || includePrivateContext === null) return;
    const [materialBackup, vocabResponse] = await Promise.all([
      materialExport(),
      browser.runtime.sendMessage({
        type: VOCABULARY_BOOK_MESSAGE,
        action: 'exportData',
        options: {includePrivateContext},
      }) as Promise<VocabularyBookResponse<VocabularyBookExport>>,
    ]);
    if (!active || ticket !== generation) return;
    const vocabEntries = vocabResponse?.success && Array.isArray(vocabResponse.data?.entries)
      ? vocabResponse.data.entries as unknown as VocabularyEntry[]
      : [];
    const output = buildZoteroExport(materialBackup.materials, vocabEntries, format, {includePrivateContext});
    const date = new Date().toISOString().slice(0, 10);
    const ext = format === 'csl-json' ? 'json' : format === 'bibtex' ? 'bib' : 'md';
    const mime = format === 'csl-json'
      ? 'application/json;charset=utf-8'
      : format === 'bibtex'
        ? 'application/x-bibtex;charset=utf-8'
        : 'text/markdown;charset=utf-8';
    downloadTextFile(`fluentread-zotero-${date}.${ext}`, output, mime);
    feedback.value = t('readingMemory.exportedCount', {count: materialBackup.materials.length});
  } catch (failure) {
    if (active && ticket === generation) {
      error.value = failure instanceof Error ? failure.message : t('readingMemory.exportFailed');
    }
  } finally {
    if (active && ticket === generation) {
      busy.value = false;
      flushVisibleReads();
    }
  }
}

async function exportMaterialsObsidian(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  const ticket = ++generation;
  error.value = '';
  feedback.value = '';
  try {
    const includePrivateContext = await confirmExport({
      title: t('readingMemory.exportObsidian'),
      description: t('readingMemory.exportPrivacyDescription'),
      option: t('settings.backup.includeContext'),
      optionDescription: t('readingMemory.exportIncludeContextHelp'),
      cancel: t('common.cancel'),
    });
    if (!active || ticket !== generation || includePrivateContext === null) return;
    const [materialBackup, vocabResponse] = await Promise.all([
      materialExport(),
      browser.runtime.sendMessage({
        type: VOCABULARY_BOOK_MESSAGE,
        action: 'exportData',
        options: {includePrivateContext},
      }) as Promise<VocabularyBookResponse<VocabularyBookExport>>,
    ]);
    if (!active || ticket !== generation) return;
    const vocabEntries = vocabResponse?.success && Array.isArray(vocabResponse.data?.entries)
      ? vocabResponse.data.entries as unknown as VocabularyEntry[]
      : [];
    const bundle = buildObsidianMarkdownBundle(vocabEntries, materialBackup.materials, {includePrivateContext});
    if (bundle.count === 0) {
      feedback.value = t('readingMemory.exportEmptyGuidance');
      return;
    }
    downloadTextFile(`fluentread-obsidian-${new Date().toISOString().slice(0, 10)}.md`, bundle.markdown, 'text/markdown;charset=utf-8');
    feedback.value = t('readingMemory.exportedCount', {count: bundle.count});
  } catch (failure) {
    if (active && ticket === generation) {
      error.value = failure instanceof Error ? failure.message : t('readingMemory.exportFailed');
    }
  } finally {
    if (active && ticket === generation) {
      busy.value = false;
      flushVisibleReads();
    }
  }
}

async function saveNote(): Promise<void> {
  const item = selected.value;
  const content = note.value.trim();
  const capturedAt = Date.now();
  if (!item || !content) return;
  const submitted = {text: note.value, editingId: editingNoteId.value};
  const matchesSubmitted = (value: typeof submitted | undefined) => (
    value?.text === submitted.text && value.editingId === submitted.editingId
  );
  const reference = {
    kind: 'note' as const,
    id: submitted.editingId || crypto.randomUUID(),
    note: content,
    createdAt: capturedAt,
  };
  const referenceMode = submitted.editingId ? 'update-existing' as const : undefined;
  await mutate(async () => {
    const storageGeneration = await materialGeneration();
    if (!active) return;
    return workspaceMaterialCapture({
      source: item.source,
      reference,
      capturedAt,
      generation: storageGeneration,
      ...(referenceMode ? {referenceMode} : {}),
    });
  }, () => {
    if (matchesSubmitted(noteDrafts.get(item.id))) noteDrafts.delete(item.id);
    if (selectedId.value === item.id && matchesSubmitted({text: note.value, editingId: editingNoteId.value})) {
      note.value = '';
      editingNoteId.value = '';
    }
    feedback.value = '笔记已保存。';
  });
}

async function removeNote(reference: MaterialReference): Promise<void> {
  const item = selected.value;
  if (!item) return;
  await mutate(() => workspaceMaterialRemoveReference(item.id, reference.kind, reference.id), () => {
    if (editingNoteId.value === reference.id) {
      editingNoteId.value = '';
      note.value = '';
    }
    feedback.value = '笔记已删除。';
  });
}

const onChanged = (message: unknown): undefined => {
  if (active && typeof message === 'object' && message !== null && (message as {type?: string}).type === MATERIAL_CHANGED_MESSAGE) {
    changes++;
    pendingRefresh = true;
    if (!viewVisible.value && currentSession) {
      const stale = currentSession;
      currentSession = undefined;
      void closeSession(stale.capability);
    }
    flushVisibleReads();
  }
  return undefined;
};

watch(viewVisible, visible => {
  if (!active) return;
  if (visible) {
    flushVisibleReads();
    return;
  }
  visibilityEpoch++;
  if (!backupHasActiveBanner.value && !busy.value) {
    backupDialogOpen.value = false;
  }
  if (listController || loading.value) {
    pendingRefresh = true;
    listController?.abort();
    const session = currentSession;
    currentSession = undefined;
    if (session) void closeSession(session.capability);
  }
  detailController?.abort();
  topicController?.abort();
  loading.value = false;
  if (detailLoading.value) pendingReferences = Boolean(selected.value);
  detailGeneration++;
  detailLoading.value = false;
}, {flush: 'sync'});

watch([query, topic], () => {
  if (!active) return;
  listController?.abort();
  pendingRefresh = true;
  materialVisibleTarget = 30;
  queryPending.value = true;
  materials.value = [];
  materialNext.value = null;
  if (queryTimer !== undefined) clearTimeout(queryTimer);
  queryTimer = setTimeout(() => {
    queryTimer = undefined;
    queryPending.value = false;
    void reload(true);
  }, 150);
}, {flush: 'sync'});

watch(topicSearch, () => {
  topicController?.abort();
  pendingTopicSearch = true;
  if (topicTimer !== undefined) clearTimeout(topicTimer);
  topicTimer = setTimeout(() => {
    topicTimer = undefined;
    flushVisibleReads();
  }, 150);
}, {flush: 'sync'});

onActivated(() => {
  keptAliveVisible.value = true;
});

onDeactivated(() => {
  keptAliveVisible.value = false;
});

onMounted(() => {
  void reload();
  browser.runtime.onMessage.addListener(onChanged);
});

onBeforeUnmount(() => {
  active = false;
  generation++;
  detailGeneration++;
  listController?.abort();
  detailController?.abort();
  topicController?.abort();
  if (queryTimer !== undefined) clearTimeout(queryTimer);
  if (topicTimer !== undefined) clearTimeout(topicTimer);
  const session = currentSession;
  currentSession = undefined;
  if (session) void closeSession(session.capability);
  browser.runtime.onMessage.removeListener(onChanged);
});

defineExpose({backupDialogRef});
</script>

<style scoped>
.fr-materials {
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  line-height: 1.65;
  min-width: 0;
}

.fr-material-toolbar {
  margin-bottom: var(--fr-space-4, 16px);
}

.fr-material-search {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--muted);
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-material-search:focus-within {
  border-color: var(--brand-strong);
  box-shadow: var(--fr-focus-ring);
}

.fr-material-search input {
  width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-base, 13px);
}

.fr-material-topic-search {
  width: 140px;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
}

.fr-material-topic-select {
  width: 156px;
  min-width: 112px;
}

.fr-material-more-topics {
  min-height: 34px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  cursor: pointer;
}

.fr-material-menu {
  position: relative;
}

.fr-material-menu > summary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-sm, 8px);
  background: transparent;
  color: var(--muted);
  list-style: none;
  cursor: pointer;
  transition:
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-material-menu > summary:hover,
.fr-material-menu[open] > summary {
  color: var(--ink);
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.fr-material-menu > summary::-webkit-details-marker {
  display: none;
}

.fr-material-menu > summary::after {
  display: none;
  content: none;
}

.fr-material-menu > summary:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.fr-material-menu-panel {
  position: absolute;
  right: 0;
  top: 36px;
  z-index: 20;
  display: grid;
  gap: 2px;
  min-width: 220px;
  width: max-content;
  max-width: min(300px, calc(100vw - 32px));
  padding: 6px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-surface-elevated, var(--surface));
  box-shadow: var(--fr-shadow-md);
}

.fr-material-menu-panel button {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  text-align: left;
  cursor: pointer;
}

.fr-material-menu-panel button:hover:not(:disabled) {
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.fr-material-menu-panel button.is-danger {
  color: var(--fr-danger);
}

.fr-material-menu-panel button.is-danger:hover:not(:disabled) {
  background: var(--fr-danger-soft);
}

.fr-material-menu-panel button:disabled {
  opacity: .5;
  cursor: not-allowed;
}

.fr-material-banner {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0 0 var(--fr-space-3, 12px);
  padding: 9px 12px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.fr-material-banner.is-error {
  border-color: color-mix(in srgb, var(--fr-danger) 30%, var(--line));
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.fr-material-banner.is-info {
  border-color: color-mix(in srgb, var(--fr-info) 25%, var(--line));
  background: var(--fr-info-soft);
  color: var(--fr-info);
}

.fr-material-banner-btn,
.fr-material-empty-cta,
.fr-material-more-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 30px;
  padding: 5px 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.fr-material-banner-btn:hover:not(:disabled),
.fr-material-empty-cta:hover:not(:disabled),
.fr-material-more-btn:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.fr-material-loading {
  padding: var(--fr-space-8, 32px) var(--fr-space-4, 16px);
  text-align: center;
  color: var(--muted);
  font-size: var(--fr-text-base, 13px);
}

.fr-material-layout {
  display: grid;
  min-width: 0;
  gap: var(--fr-space-5, 20px);
}

.fr-material-layout.has-selection {
  grid-template-columns: minmax(220px, 30%) minmax(0, 1fr);
}

.fr-material-list {
  display: grid;
  align-content: start;
  gap: 8px;
  min-width: 0;
}

.fr-material-layout.has-selection .fr-material-list {
  padding-inline-end: 14px;
  border-inline-end: 1px solid var(--fr-border-subtle, var(--line));
}

.fr-material-more-btn {
  width: 100%;
  margin-top: 4px;
}

@media (max-width: 850px) {
  .fr-material-layout.has-selection {
    grid-template-columns: 1fr;
  }

  .fr-material-layout.has-selection .fr-material-list {
    display: none;
  }
}

@media (max-width: 640px) {
  .fr-material-topic-select {
    width: 100%;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-material-menu > summary {
    transition: none;
  }
}
</style>
