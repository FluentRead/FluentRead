<!--
 * @file src/features/vocabulary/ui/MaterialBackupDialog.vue
 * 文件职责：按需懒加载的材料备份、恢复、OPFS 临时文件管理与清空确认工作弹窗，将低频运维逻辑从阅读材料主包中完全拆离。
 * 主要内容：封装流式材料备份导出（File System Access、Firefox 可选权限与 OPFS 临时存储、Blob 降级下载与释放确认）、超限分片/单条大小二次确认、大备份分片恢复与未确认回执查询/丢弃、临时文件列表取回/删除及清空全部材料确认；弹窗关闭后仅在存在进行中或待处理提醒时输出单条紧凑活动横幅，失活时自动清除待确认状态。
 * 模块边界：仅由 MaterialWorkspace 通过 defineAsyncComponent 按需挂载，独占所有材料备份/恢复/OPFS 模块静态导入；列表互斥锁、反馈文本与主列表刷新均通过父级协调回调完成。
 -->
<template>
  <div class="fr-material-backup-root">
    <div v-if="!open && hasActiveBanner" class="fr-material-active-alerts">
      <p v-if="backupWarning" class="fr-material-alert is-danger" role="alert">{{ backupWarning }}</p>
      <p v-if="largeRestoreRunning" class="fr-material-alert" role="status">
        <span>正在读取并恢复材料备份…</span>
        <span>请保持此页面打开，以便中断后查询结果。</span>
        <button type="button" class="fr-material-alert-btn" @click="cancelLargeRestore">取消恢复</button>
      </p>
      <p v-if="exportRunning" class="fr-material-alert" role="status">
        <span>正在导出材料备份…</span>
        <span v-if="exportKeepOpen">下载完成前请保持此页面打开。</span>
        <span v-if="exportBuffered">正在为下载准备备份。较大备份需要临时存储，请确保有足够空间。</span>
        <button type="button" class="fr-material-alert-btn" @click="exportController?.abort()">取消导出</button>
      </p>
      <section v-if="exportCapacityPrompt" class="fr-material-capacity-box" aria-label="确认保存超出恢复上限的备份">
        <strong>备份超过当前恢复上限</strong>
        <p v-if="exportCapacityPrompt.recordTooLarge">备份中有材料超过 128 MiB，当前版本无法恢复该材料。</p>
        <p v-if="exportCapacityPrompt.tooManyFrames">备份超过 20,000 个恢复分片，当前版本无法完整恢复。</p>
        <p>仍可保存以备后续处理；恢复还受设备可用空间限制。</p>
        <div class="fr-material-dialog-actions">
          <button type="button" class="fr-material-dialog-primary" @click="answerExportCapacity(true)">仍然保存备份</button>
          <button type="button" class="fr-material-dialog-btn" @click="answerExportCapacity(false)">取消导出</button>
        </div>
      </section>
      <p v-if="fallbackDownloadPending" class="fr-material-alert" role="status">
        <span>{{ fallbackDownloadUncertain ? '无法确认下载是否开始，请检查浏览器下载。' : '下载已发起，关闭页面可能中断下载。' }} 请先确认浏览器下载完成，再释放临时数据。</span>
        <button v-if="fallbackDownloadUncertain" type="button" class="fr-material-alert-btn" :disabled="fallbackReleasing" @click="retryFallbackDownload">重新下载</button>
        <button type="button" class="fr-material-alert-btn" :disabled="fallbackReleasing" @click="releaseFallbackDownload">下载已完成，释放临时数据</button>
      </p>
      <p v-if="lateBackupWarning" class="fr-material-alert is-danger" role="alert">
        <span>{{ lateBackupWarning }}</span>
        <button type="button" class="fr-material-alert-btn" @click="clearLateBackupWarning">知道了</button>
      </p>
      <p v-if="lateBackupStatus" class="fr-material-alert" role="status">
        <span>{{ lateBackupStatus }}</span>
        <button type="button" class="fr-material-alert-btn" aria-label="关闭保存结果提示" @click="clearLateBackupStatus">知道了</button>
      </p>
      <p v-if="pendingImport && !largeRestoreRunning" class="fr-material-alert" role="status">
        <span>上次恢复结果或暂存状态尚待确认。关闭此页面后将无法继续查询本次结果。</span>
        <button type="button" class="fr-material-alert-btn" :disabled="busy" @click="checkPendingImport">检查恢复结果</button>
        <button type="button" class="fr-material-alert-btn" :disabled="busy" @click="endPendingImport">结束未完成恢复</button>
        <button v-if="canForgetPending" type="button" class="fr-material-alert-btn" :disabled="busy" @click="forgetPendingImport">不再查询</button>
      </p>
    </div>

    <div
      v-if="open"
      class="fr-material-dialog-backdrop"
      @click="onBackdropClick"
    >
      <section
        ref="dialogElement"
        class="fr-material-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="messages['materials.backupDialogTitle']"
        tabindex="-1"
        @keydown.esc.stop.prevent="requestClose"
      >
        <header class="fr-material-dialog-head">
          <h3>{{ messages['materials.backupDialogTitle'] }}</h3>
          <IconActionButton
            icon="close"
            size="sm"
            :label="messages['common.close']"
            :disabled="busy"
            @click="requestClose"
          />
        </header>

        <div class="fr-material-dialog-body">
          <div class="fr-material-dialog-cards">
            <div class="fr-material-dialog-card">
              <div class="fr-material-dialog-card-info">
                <strong>{{ messages['materials.exportBackup'] }}</strong>
                <p>{{ messages['materials.exportBackupDesc'] }}</p>
              </div>
              <button
                type="button"
                class="fr-material-dialog-btn"
                :disabled="busy || fallbackDownloadPending"
                @click="exportMaterials"
              >
                <UiIcon name="download" :size="14" />
                <span>{{ messages['materials.exportBackup'] }}</span>
              </button>
            </div>

            <div class="fr-material-dialog-card">
              <div class="fr-material-dialog-card-info">
                <strong>{{ messages['materials.importBackup'] }}</strong>
                <p>{{ messages['materials.importBackupDesc'] }}</p>
              </div>
              <button
                type="button"
                class="fr-material-dialog-btn"
                :disabled="busy || !!pendingImport"
                @click="importInput?.click()"
              >
                <UiIcon name="upload" :size="14" />
                <span>{{ messages['materials.importBackup'] }}</span>
              </button>
            </div>

            <div v-if="canShowTemporaryBackups" class="fr-material-dialog-card">
              <div class="fr-material-dialog-card-info">
                <strong>{{ messages['materials.tempFiles'] }}</strong>
                <p>{{ messages['materials.tempFilesDesc'] }}</p>
              </div>
              <button
                type="button"
                class="fr-material-dialog-btn"
                :disabled="busy"
                @click="openTemporaryBackups"
              >
                <UiIcon name="folder" :size="14" />
                <span>查看材料备份临时文件</span>
              </button>
            </div>
          </div>

          <p v-if="backupWarning" class="fr-material-alert is-danger" role="alert">{{ backupWarning }}</p>
          <p v-if="largeRestoreRunning" class="fr-material-alert" role="status">
            <span>正在读取并恢复材料备份…</span>
            <span>请保持此页面打开，以便中断后查询结果。</span>
            <button type="button" class="fr-material-alert-btn" @click="cancelLargeRestore">取消恢复</button>
          </p>
          <p v-if="exportRunning" class="fr-material-alert" role="status">
            <span>正在导出材料备份…</span>
            <span v-if="exportKeepOpen">下载完成前请保持此页面打开。</span>
            <span v-if="exportBuffered">正在为下载准备备份。较大备份需要临时存储，请确保有足够空间。</span>
            <button type="button" class="fr-material-alert-btn" @click="exportController?.abort()">取消导出</button>
          </p>

          <section v-if="exportCapacityPrompt" class="fr-material-capacity-box" aria-label="确认保存超出恢复上限的备份">
            <strong>备份超过当前恢复上限</strong>
            <p v-if="exportCapacityPrompt.recordTooLarge">备份中有材料超过 128 MiB，当前版本无法恢复该材料。</p>
            <p v-if="exportCapacityPrompt.tooManyFrames">备份超过 20,000 个恢复分片，当前版本无法完整恢复。</p>
            <p>仍可保存以备后续处理；恢复还受设备可用空间限制。</p>
            <div class="fr-material-dialog-actions">
              <button type="button" class="fr-material-dialog-primary" @click="answerExportCapacity(true)">仍然保存备份</button>
              <button type="button" class="fr-material-dialog-btn" @click="answerExportCapacity(false)">取消导出</button>
            </div>
          </section>

          <p v-if="fallbackDownloadPending" class="fr-material-alert" role="status">
            <span>{{ fallbackDownloadUncertain ? '无法确认下载是否开始，请检查浏览器下载。' : '下载已发起，关闭页面可能中断下载。' }} 请先确认浏览器下载完成，再释放临时数据。</span>
            <button v-if="fallbackDownloadUncertain" type="button" class="fr-material-alert-btn" :disabled="fallbackReleasing" @click="retryFallbackDownload">重新下载</button>
            <button type="button" class="fr-material-alert-btn" :disabled="fallbackReleasing" @click="releaseFallbackDownload">下载已完成，释放临时数据</button>
          </p>

          <p v-if="lateBackupWarning" class="fr-material-alert is-danger" role="alert">
            <span>{{ lateBackupWarning }}</span>
            <button type="button" class="fr-material-alert-btn" @click="clearLateBackupWarning">知道了</button>
          </p>

          <p v-if="lateBackupStatus" class="fr-material-alert" role="status">
            <span>{{ lateBackupStatus }}</span>
            <button type="button" class="fr-material-alert-btn" aria-label="关闭保存结果提示" @click="clearLateBackupStatus">知道了</button>
          </p>

          <p v-if="pendingImport && !largeRestoreRunning" class="fr-material-alert" role="status">
            <span>上次恢复结果或暂存状态尚待确认。关闭此页面后将无法继续查询本次结果。</span>
            <button type="button" class="fr-material-alert-btn" :disabled="busy" @click="checkPendingImport">检查恢复结果</button>
            <button type="button" class="fr-material-alert-btn" :disabled="busy" @click="endPendingImport">结束未完成恢复</button>
            <button v-if="canForgetPending" type="button" class="fr-material-alert-btn" :disabled="busy" @click="forgetPendingImport">不再查询</button>
          </p>

          <section v-if="showTemporaryBackups" class="fr-material-temp-panel" aria-label="材料备份临时文件">
            <strong>材料备份临时文件</strong>
            <p class="fr-material-temp-hint">可取回表示备份传输已完成且文件大小一致；请下载后检查备份。</p>
            <p v-if="temporaryLoading" role="status">正在读取临时文件…</p>
            <p v-if="temporaryError" class="fr-material-temp-error" role="alert">{{ temporaryError }}</p>
            <p v-if="temporaryFailed">部分临时文件无法读取，请重试。</p>
            <p v-if="temporaryTruncated">只显示前 200 个临时文件，请处理后重新查看。</p>
            <p v-if="!temporaryLoading && !temporaryError && !temporaryItems.length && !temporaryFailed">没有材料备份临时文件。</p>
            <div v-for="item in temporaryItems" :key="item.name" class="fr-material-temp-item">
              <div class="fr-material-temp-row">
                <span data-i18n-ignore>{{ new Date(item.createdAt).toLocaleString() }} · {{ item.bytes.toLocaleString() }} B</span>
                <span class="fr-material-temp-status">{{ item.ready ? '可取回' : '未完成' }}</span>
                <button v-if="item.ready" type="button" class="fr-material-alert-btn" :disabled="busy" @click="recoverTemporaryBackup(item)">取回备份</button>
                <button type="button" class="fr-material-alert-btn" :disabled="busy" @click="temporaryDelete = item.name">删除临时文件</button>
              </div>
              <div v-if="temporaryDelete === item.name" class="fr-material-temp-confirm">
                <p>删除可能中断尚在运行的下载。确定删除这份临时文件？</p>
                <div class="fr-material-dialog-actions">
                  <button type="button" class="fr-material-dialog-danger" :disabled="busy" @click="removeTemporaryBackup(item)">确认删除临时文件</button>
                  <button type="button" class="fr-material-dialog-btn" :disabled="busy" @click="temporaryDelete = ''">取消</button>
                </div>
              </div>
            </div>
            <div class="fr-material-dialog-actions">
              <button type="button" class="fr-material-dialog-btn" :disabled="temporaryLoading || busy" @click="openTemporaryBackups">刷新临时文件</button>
              <button type="button" class="fr-material-dialog-btn" :disabled="busy" @click="closeTemporaryBackups">关闭</button>
            </div>
          </section>

          <section class="fr-material-danger-zone" aria-label="确认清空全部材料">
            <div v-if="!confirmClear" class="fr-material-danger-row">
              <div>
                <strong>{{ messages['materials.clearAll'] }}</strong>
                <p>{{ messages['materials.clearAllDesc'] }}</p>
              </div>
              <button type="button" class="fr-material-dialog-danger-outline" :disabled="busy" @click="confirmClear = true">
                {{ messages['materials.clearAll'] }}
              </button>
            </div>
            <div v-else class="fr-material-danger-confirm">
              <strong>清空全部材料？</strong>
              <p>材料主题、阅读位置和材料中的个人笔记将永久删除。原有收藏、阅读问答和学习笔记仍保留。可以先导出材料备份。</p>
              <div class="fr-material-dialog-actions">
                <button type="button" class="fr-material-dialog-danger" :disabled="busy" @click="clearMaterials">确认清空</button>
                <button type="button" class="fr-material-dialog-btn" :disabled="busy" @click="confirmClear = false">取消</button>
              </div>
            </div>
          </section>
        </div>
      </section>
    </div>

    <input
      ref="importInput"
      type="file"
      accept=".json,application/json"
      hidden
      aria-label="恢复材料备份"
      @change="importMaterials"
    />
  </div>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import IconActionButton from '@/src/ui/components/IconActionButton.vue';
import type {LearningCenterCatalog} from '@/src/core/i18n/messages/learningCenter';
import type {MaterialImportResult} from '../materialProtocol';
import {
  MATERIAL_INLINE_BACKUP_MAX_BYTES,
  MATERIAL_IMPORT_MAX_FRAMES,
  MATERIAL_IMPORT_MAX_RECORD_BYTES,
} from '../materialProtocol';
import {materialClear, materialImport, materialGeneration} from '../materialClient';
import {
  chooseMaterialBackupTarget,
  saveMaterialBackup,
  waitForMaterialBackupTarget,
  type MaterialBackupSavePlatform,
} from '../materialBackupSave';
import {
  beginFirefoxMaterialBackup,
  beginFirefoxRecoveredMaterialBackup,
  createMaterialBackupFallbackTarget,
  supportsMaterialBackupTemporaryFiles,
  listMaterialBackupLeftoversInBrowser,
  removeMaterialBackupLeftoverInBrowser,
  prepareFirefoxMaterialBackupContext,
  type MaterialBackupLeftover,
} from '../materialBackupBrowserSave';
import {startMaterialBackupExport} from '../materialBackupExportClient';
import {MATERIAL_BACKUP_EXPORT_PORT_NAME} from '../materialBackupExportProtocol';
import type {MaterialReadPort} from '../materialReadTransport';
import {
  restoreLargeMaterialBackup,
  queryMaterialBackup,
  acknowledgeMaterialBackup,
  discardMaterialBackup,
} from '../materialBackupRestore';
import type {Capability} from '../materialImportStage';

export interface MaterialBackupSharedBridge {
  fallbackDownloadUrl: Ref<string>;
  fallbackDownloadPending: Ref<boolean>;
  fallbackDownloadUncertain: Ref<boolean>;
  fallbackReleasing: Ref<boolean>;
  lateBackupWarnings: Ref<string[]>;
  lateBackupStatuses: Ref<string[]>;
  getFallbackFile: () => {file?: Blob; name: string; release?: () => Promise<void>};
  setFallbackFile: (file: Blob | undefined, name: string, release?: () => Promise<void>) => void;
}

const props = defineProps<{
  open: boolean;
  openNonce?: number;
  initialSection?: 'backup' | 'clear';
  busy: boolean;
  viewVisible: boolean;
  messages: LearningCenterCatalog;
  shared: MaterialBackupSharedBridge;
  beginExclusive: () => {ticket: number; isCurrent: () => boolean} | null;
  endExclusive: (ticket: number) => void;
  setError: (message: string) => void;
  setFeedback: (message: string) => void;
  refreshAfterImport: (ticket: number, signal?: AbortSignal) => Promise<boolean>;
  afterClear: () => void;
  isActive: () => boolean;
}>();

const emit = defineEmits<{
  close: [];
  activityChange: [active: boolean];
}>();

const dialogElement = ref<HTMLElement | null>(null);
const importInput = ref<HTMLInputElement | null>(null);
const confirmClear = ref(props.initialSection === 'clear');
const backupWarning = ref('');
const pendingImport = ref<Capability>();
const largeRestoreRunning = ref(false);
const canForgetPending = ref(false);
const exportRunning = ref(false);
const exportKeepOpen = ref(false);
const exportBuffered = ref(false);
const exportCapacityPrompt = ref<{recordTooLarge: boolean; tooManyFrames: boolean} | null>(null);

let backupController: AbortController | undefined;
const exportController = shallowRef<AbortController | undefined>();
let exportCapacityAnswer: ((proceed: boolean) => void) | undefined;
let temporaryGeneration = 0;

const fallbackDownloadUrl = props.shared.fallbackDownloadUrl;
const fallbackDownloadPending = props.shared.fallbackDownloadPending;
const fallbackDownloadUncertain = props.shared.fallbackDownloadUncertain;
const fallbackReleasing = props.shared.fallbackReleasing;
const lateBackupWarning = computed(() => props.shared.lateBackupWarnings.value[0] ?? '');
const lateBackupStatus = computed(() => props.shared.lateBackupStatuses.value[0] ?? '');

const isFirefox = import.meta.env.BROWSER === 'firefox';
const canShowTemporaryBackups = isFirefox || supportsMaterialBackupTemporaryFiles();
const showTemporaryBackups = ref(false);
const temporaryLoading = ref(false);
const temporaryItems = ref<MaterialBackupLeftover[]>([]);
const temporaryError = ref('');
const temporaryDelete = ref('');
const temporaryTruncated = ref(false);
const temporaryFailed = ref(0);

const hasActiveBanner = computed(() => Boolean(
  backupWarning.value
  || largeRestoreRunning.value
  || exportRunning.value
  || exportCapacityPrompt.value
  || fallbackDownloadPending.value
  || lateBackupWarning.value
  || lateBackupStatus.value
  || pendingImport.value,
));

watch(hasActiveBanner, value => emit('activityChange', value), {immediate: true});

let listeningKeydown = false;

function handleWindowKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !props.open || !props.viewVisible) return;
  event.preventDefault();
  event.stopPropagation();
  requestClose();
}

function syncKeydownListener(activeDialog: boolean): void {
  if (typeof window === 'undefined') return;
  if (activeDialog && !listeningKeydown) {
    window.addEventListener('keydown', handleWindowKeydown);
    listeningKeydown = true;
  } else if (!activeDialog && listeningKeydown) {
    window.removeEventListener('keydown', handleWindowKeydown);
    listeningKeydown = false;
  }
}

watch([() => props.open, () => props.viewVisible], ([open, visible]) => {
  syncKeydownListener(Boolean(open && visible));
}, {immediate: true, flush: 'sync'});

watch([() => props.open, () => props.openNonce, () => props.initialSection], ([open, , section]) => {
  if (open) {
    confirmClear.value = section === 'clear';
    void nextTick(() => {
      if (props.open && props.viewVisible) dialogElement.value?.focus();
    });
  } else {
    confirmClear.value = false;
    temporaryDelete.value = '';
  }
}, {immediate: true});

watch(() => props.viewVisible, visible => {
  if (!visible) {
    confirmClear.value = false;
    temporaryDelete.value = '';
  }
}, {flush: 'sync'});

function requestClose(): void {
  if (props.busy) return;
  confirmClear.value = false;
  temporaryDelete.value = '';
  emit('close');
}

function onBackdropClick(event: MouseEvent): void {
  if (event.target === event.currentTarget) requestClose();
}

function recordBackupWarning(message: string): void {
  props.shared.lateBackupWarnings.value.push(message);
}

function clearLateBackupWarning(): void {
  props.shared.lateBackupWarnings.value.shift();
}

function recordBackupStatus(message: string): void {
  props.shared.lateBackupStatuses.value.push(message);
}

function clearLateBackupStatus(): void {
  props.shared.lateBackupStatuses.value.shift();
}

function reportLateBackupCleanup(kind: 'opfs' | 'picker' | 'buffered'): void {
  recordBackupWarning(
    kind === 'opfs'
      ? '取消后无法清理材料备份临时文件。确认没有下载进行后，重载当前页面以释放占用，再在临时文件列表处理。'
      : kind === 'picker'
        ? '取消后无法清理已选择的文件，请检查保存位置是否留有不完整文件。'
        : '取消后无法清理下载缓存，请检查浏览器下载。',
  );
}

function isBackupError(failure: unknown, name: string): boolean {
  try {
    return failure instanceof Error && failure.name === name;
  } catch {
    return false;
  }
}

function backupFailureMessage(
  failure: unknown,
  cancelledMessage: string,
  fallback: string,
  temporaryTarget = false,
): string {
  try {
    if (!(failure instanceof Error)) return fallback;
    const name = failure.name;
    if (name === 'AbortError') return cancelledMessage;
    if (name === 'QuotaExceededError') {
      return '临时存储空间不足，请释放设备空间，或使用支持直接保存文件的浏览器重试。原材料未更改。';
    }
    if (name === 'MaterialBackupOpfsCleanupError') {
      return '备份已下载，但临时文件未清理。确认没有下载进行后重载当前页面以释放占用，再在临时文件列表处理。';
    }
    if (name === 'MaterialBackupSaveCleanupError') {
      return temporaryTarget
        ? '备份未完成，临时文件清理失败。确认没有下载进行后重载当前页面以释放占用，再在临时文件列表处理。'
        : '材料备份未完成，清理失败，请检查保存位置是否存在不完整文件';
    }
    const message = failure.message;
    if ([
      '无法确认材料备份下载状态，临时文件已保留，请检查浏览器下载',
      '无法确认材料备份下载是否已开始，临时文件已保留，请检查浏览器下载',
    ].includes(message)) {
      return '无法确认备份下载状态。请先检查浏览器下载，确认没有下载进行后重载当前页面以释放占用，再在临时文件列表处理。';
    }
    return message;
  } catch {
    return fallback;
  }
}

function retainUnmountedBackupFailure(failure: unknown, kind: 'opfs' | 'picker' | 'buffered'): void {
  try {
    if (!(failure instanceof Error)) return;
    const name = failure.name;
    if (name === 'AbortError') return;
    if (kind === 'opfs' && ['MaterialBackupSaveCleanupError', 'MaterialBackupOpfsCleanupError', 'MaterialBackupInitializationCleanupError'].includes(name)) {
      recordBackupWarning(backupFailureMessage(failure, '已取消导出。', '导出失败，请重试。', true));
    } else if (kind === 'picker' && name === 'MaterialBackupSaveCleanupError') {
      recordBackupWarning('备份未完成且无法清理已选择的文件，请检查保存位置是否留有不完整文件。');
    } else if ([
      '无法确认材料备份下载状态，临时文件已保留，请检查浏览器下载',
      '无法确认材料备份下载是否已开始，临时文件已保留，请检查浏览器下载',
    ].includes(failure.message) && kind === 'opfs') {
      recordBackupWarning(backupFailureMessage(failure, '已取消导出。', '导出失败，请重试。', true));
    }
  } catch {
    recordBackupWarning('导出失败，请重试。');
  }
}

async function openTemporaryBackups(): Promise<void> {
  const ticket = ++temporaryGeneration;
  showTemporaryBackups.value = true;
  temporaryLoading.value = true;
  temporaryError.value = '';
  temporaryDelete.value = '';
  temporaryItems.value = [];
  temporaryFailed.value = 0;
  temporaryTruncated.value = false;
  try {
    const result = await listMaterialBackupLeftoversInBrowser();
    if (!props.isActive() || ticket !== temporaryGeneration) return;
    temporaryItems.value = result.items;
    temporaryTruncated.value = result.truncated;
    temporaryFailed.value = result.failed;
  } catch (failure) {
    if (props.isActive() && ticket === temporaryGeneration) {
      temporaryError.value = failure instanceof Error ? failure.message : '临时文件读取失败，请重试。';
    }
  } finally {
    if (props.isActive() && ticket === temporaryGeneration) temporaryLoading.value = false;
  }
}

function closeTemporaryBackups(): void {
  temporaryGeneration++;
  showTemporaryBackups.value = false;
  temporaryLoading.value = false;
  temporaryDelete.value = '';
}

async function removeTemporaryBackup(item: MaterialBackupLeftover): Promise<void> {
  if (props.busy || temporaryDelete.value !== item.name) return;
  const lease = props.beginExclusive();
  if (!lease) return;
  temporaryError.value = '';
  try {
    await removeMaterialBackupLeftoverInBrowser(item.name);
    if (props.isActive()) {
      temporaryItems.value = temporaryItems.value.filter(value => value.name !== item.name);
      temporaryDelete.value = '';
    }
  } catch (failure) {
    if (props.isActive()) {
      temporaryError.value = failure instanceof Error ? failure.message : '临时文件删除失败，请重试。';
    }
  } finally {
    props.endExclusive(lease.ticket);
  }
}

async function recoverTemporaryBackup(item: MaterialBackupLeftover): Promise<void> {
  if (props.busy || !item.ready) return;
  const lease = props.beginExclusive();
  if (!lease) return;
  temporaryError.value = '';
  const controller = new AbortController();
  exportController.value = controller;
  exportRunning.value = true;
  exportKeepOpen.value = true;
  const filename = `fluentread-materials-recovered-${new Date().toISOString().slice(0, 10)}.json`;
  try {
    // Firefox 的权限请求必须在用户点击的同步调用栈里启动。
    const fallback = () => createMaterialBackupFallbackTarget(
      filename,
      (file, release, signal) => handoffFallbackFile(filename, file, signal, release).then(() => {}),
      item.name,
    );
    const pending = beginFirefoxRecoveredMaterialBackup(item.name, filename).then(
      choice => choice.status === 'ready' ? choice.target : fallback(),
    );
    const target = await waitForMaterialBackupTarget(pending, controller.signal, () => reportLateBackupCleanup('opfs'));
    const result = await saveMaterialBackup(target, async () => {}, {signal: controller.signal});
    const message = result.state === 'saved'
      ? '备份下载完成，临时文件仍保留；确认后可删除。'
      : '已发起备份下载，临时文件仍保留；请确认下载完成后再处理。';
    if (lease.isCurrent()) props.setFeedback(message);
    else {
      recordBackupStatus(
        result.state === 'saved'
          ? '此前开始的临时备份下载已完成，临时文件仍保留；确认后可删除。'
          : '此前开始的临时备份下载已发起，临时文件仍保留；请确认下载完成后再处理。',
      );
    }
  } catch (failure) {
    if (isBackupError(failure, 'MaterialBackupContextError')) void prepareFirefoxMaterialBackupContext();
    if (lease.isCurrent()) {
      temporaryError.value = backupFailureMessage(failure, '已取消取回备份。', '取回备份失败，请重试。', true);
    } else if (isBackupError(failure, 'AbortError')) {
      recordBackupStatus('此前开始的临时备份取回已取消。');
    } else {
      retainUnmountedBackupFailure(failure, 'opfs');
    }
  } finally {
    if (exportController.value === controller) exportController.value = undefined;
    exportRunning.value = false;
    exportKeepOpen.value = false;
    props.endExclusive(lease.ticket);
  }
}

async function releaseFallbackDownload(): Promise<boolean> {
  if (!fallbackDownloadPending.value) return true;
  if (fallbackReleasing.value) return false;
  fallbackReleasing.value = true;
  let released = false;
  try {
    await props.shared.getFallbackFile().release?.();
    if (fallbackDownloadUrl.value) URL.revokeObjectURL(fallbackDownloadUrl.value);
    fallbackDownloadUrl.value = '';
    fallbackDownloadPending.value = false;
    fallbackDownloadUncertain.value = false;
    props.shared.setFallbackFile(undefined, '', undefined);
    released = true;
  } catch (failure) {
    backupWarning.value = backupFailureMessage(failure, '已取消清理。', '临时文件清理失败，请重试。', true);
  } finally {
    fallbackReleasing.value = false;
  }
  return released;
}

function startFallbackDownload(): void {
  const held = props.shared.getFallbackFile();
  fallbackDownloadUrl.value ||= URL.createObjectURL(held.file!);
  const anchor = document.createElement('a');
  anchor.href = fallbackDownloadUrl.value;
  anchor.download = held.name;
  anchor.click();
  fallbackDownloadUncertain.value = false;
}

function retryFallbackDownload(): void {
  if (!fallbackDownloadPending.value) return;
  try {
    startFallbackDownload();
  } catch {
    fallbackDownloadUncertain.value = true;
    backupWarning.value = '无法确认下载是否开始，请检查浏览器下载后重试或释放临时数据。';
  }
}

async function handoffFallbackFile(
  filename: string,
  file: Blob,
  signal: AbortSignal,
  release?: () => Promise<void>,
): Promise<'initiated'> {
  if (fallbackDownloadPending.value) {
    await release?.();
    throw new Error('请先确认上一份备份下载完成。');
  }
  props.shared.setFallbackFile(file, filename, release);
  fallbackDownloadPending.value = true;
  fallbackDownloadUncertain.value = true;
  try {
    if (signal.aborted) throw new DOMException('材料导出已取消', 'AbortError');
    startFallbackDownload();
    return 'initiated';
  } catch (failure) {
    // URL 尚未生成时可证明没有发起下载；其余情况保留文件与释放入口。
    if (!fallbackDownloadUrl.value) await releaseFallbackDownload();
    throw failure;
  }
}

function answerExportCapacity(proceed: boolean): void {
  exportCapacityAnswer?.(proceed);
}

function confirmExportCapacity(statistics: {maxRecordBytes: number; frames: number}, signal: AbortSignal): Promise<void> {
  const recordTooLarge = statistics.maxRecordBytes > MATERIAL_IMPORT_MAX_RECORD_BYTES;
  const tooManyFrames = statistics.frames > MATERIAL_IMPORT_MAX_FRAMES;
  if (!recordTooLarge && !tooManyFrames) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (proceed: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      exportCapacityAnswer = undefined;
      exportCapacityPrompt.value = null;
      if (proceed) resolve();
      else reject(new DOMException('材料导出已取消', 'AbortError'));
    };
    const abort = () => finish(false);
    exportCapacityAnswer = finish;
    exportCapacityPrompt.value = {recordTooLarge, tooManyFrames};
    signal.addEventListener('abort', abort, {once: true});
    if (signal.aborted) abort();
  });
}

async function exportMaterials(): Promise<void> {
  if (props.busy || fallbackDownloadPending.value) return;
  const lease = props.beginExclusive();
  if (!lease) return;
  backupWarning.value = '';
  const controller = new AbortController();
  exportController.value = controller;
  exportRunning.value = true;
  exportKeepOpen.value = false;
  exportBuffered.value = false;
  const name = `fluentread-materials-${new Date().toISOString().slice(0, 10)}.json`;
  const picker = (window as Window & {showSaveFilePicker?: MaterialBackupSavePlatform['pick']}).showSaveFilePicker;
  // 文件选择器和 Firefox 可选权限必须在首次 await 前由用户手势启动。
  const firefoxChoice = picker ? undefined : beginFirefoxMaterialBackup(name);
  let selectedDisk = false;
  const fallback = () => chooseMaterialBackupTarget(name, {
    ...(picker ? {pick: picker.bind(window)} : {}),
    async downloadBuffered(filename, parts, signal) {
      return handoffFallbackFile(filename, new Blob(parts.map(part => part as Uint8Array<ArrayBuffer>), {type: 'application/json'}), signal);
    },
    spill: filename => {
      selectedDisk = true;
      exportKeepOpen.value = true;
      return createMaterialBackupFallbackTarget(
        filename,
        (file, release, signal) => handoffFallbackFile(filename, file, signal, release).then(() => {}),
      );
    },
  });
  let selectedFirefox = false;
  let selectedBuffered = false;
  const targetPromise = firefoxChoice
    ? firefoxChoice.catch(failure => {
      if (isBackupError(failure, 'MaterialBackupContextError')) {
        void prepareFirefoxMaterialBackupContext();
        throw failure;
      }
      if (isBackupError(failure, 'MaterialBackupInitializationCleanupError')) {
        recordBackupWarning('创建备份时未能清理新建的空临时文件，请在临时文件列表检查。');
      }
      return {status: 'unavailable' as const};
    }).then(choice => {
      if (choice.status === 'ready') {
        selectedFirefox = true;
        return choice.target;
      }
      selectedBuffered = true;
      return fallback();
    })
    : fallback();
  try {
    const target = await waitForMaterialBackupTarget(
      targetPromise,
      controller.signal,
      () => reportLateBackupCleanup(selectedFirefox || selectedDisk ? 'opfs' : picker ? 'picker' : 'buffered'),
    );
    exportKeepOpen.value = selectedFirefox;
    exportBuffered.value = selectedBuffered;
    const result = await saveMaterialBackup(target, async (consume, signal) => {
      const port = browser.runtime.connect({name: MATERIAL_BACKUP_EXPORT_PORT_NAME}) as unknown as MaterialReadPort;
      const readController = new AbortController();
      const cancelRead = () => readController.abort();
      signal.addEventListener('abort', cancelRead, {once: true});
      if (signal.aborted) cancelRead();
      let receiving: Promise<import('../materialBackupExportProtocol').MaterialBackupExportStatistics> | undefined;
      try {
        const receiver = startMaterialBackupExport(port, consume, {signal: readController.signal});
        receiving = receiver.result;
        void receiving.catch(() => {});
        try {
          port.postMessage({v: 1, type: 'start', operation: 'export'});
        } catch (error) {
          receiver.assertOpen();
          throw error;
        }
        const statistics = await receiving;
        await confirmExportCapacity(statistics, signal);
      } catch (failure) {
        cancelRead();
        try {
          port.disconnect();
        } catch {
          /* 端口可能已关闭。 */
        }
        if (receiving) await receiving.catch(() => {});
        throw failure;
      } finally {
        signal.removeEventListener('abort', cancelRead);
      }
    }, {signal: controller.signal});
    const message = result.state === 'saved'
      ? '材料备份已保存，包含来源、原句与个人笔记，请妥善保管。'
      : '已发起材料备份下载，包含来源、原句与个人笔记，请检查浏览器下载。';
    if (!lease.isCurrent()) {
      // Blob 地址已有同文档提示，无需重复提示同一次下载发起。
      if (!(selectedBuffered && result.state === 'initiated' && fallbackDownloadUrl.value)) {
        recordBackupStatus(
          result.state === 'saved'
            ? '此前开始的材料备份已保存，包含来源、原句与个人笔记，请妥善保管。'
            : '此前开始的材料备份下载已发起，包含来源、原句与个人笔记，请检查浏览器下载。',
        );
      }
      if (result.bytes > MATERIAL_INLINE_BACKUP_MAX_BYTES) {
        recordBackupStatus('此前开始的备份较大，恢复受设备空间、单份材料 128 MiB 和总计 20,000 个 128 KiB 分片的限制。请保留现有材料并妥善保存备份文件。');
      }
      return;
    }
    props.setFeedback(message);
    if (result.bytes > MATERIAL_INLINE_BACKUP_MAX_BYTES) {
      backupWarning.value = '备份较大，恢复受设备空间、单份材料 128 MiB 和总计 20,000 个 128 KiB 分片的限制。请保留现有材料并妥善保存备份文件。';
    }
  } catch (failure) {
    if (lease.isCurrent()) {
      props.setError(backupFailureMessage(failure, '已取消导出。', '导出失败，请重试。', selectedFirefox || selectedDisk));
    } else if (isBackupError(failure, 'AbortError')) {
      recordBackupStatus('此前开始的材料备份导出已取消。');
    } else {
      retainUnmountedBackupFailure(failure, selectedFirefox || selectedDisk ? 'opfs' : picker ? 'picker' : 'buffered');
    }
  } finally {
    if (exportController.value === controller) exportController.value = undefined;
    exportRunning.value = false;
    exportKeepOpen.value = false;
    exportBuffered.value = false;
    props.endExclusive(lease.ticket);
  }
}

function importFeedback(result: MaterialImportResult): string {
  return result.inserted + result.updated === 0
    ? `没有恢复材料，跳过 ${result.skipped} 条无效、冲突或较旧的记录。`
    : `已恢复 ${result.inserted + result.updated} 份材料（新增 ${result.inserted} · 更新 ${result.updated} · 跳过 ${result.skipped}）。`;
}

function backupErrorMessage(failure: unknown): string {
  if (failure instanceof SyntaxError) return '备份文件无法读取，请选择有效的材料 JSON 备份。';
  if (failure instanceof Error && failure.name === 'MaterialBackupCapacityError') {
    if (failure.message === '材料记录超过恢复大小限制') return '材料记录超过恢复大小限制，请保留原材料和备份文件。';
    if (failure.message === '备份文件嵌套层级超过恢复限制') return '备份文件嵌套层级超过恢复限制，请保留原材料和备份文件。';
    if (failure.message === '备份版本字段超过恢复大小限制') return '备份版本字段超过恢复大小限制，请保留原材料和备份文件。';
    return '材料备份超出当前恢复容量，请保留原材料和备份文件。';
  }
  return failure instanceof Error && failure.name === 'TimeoutError' ? '恢复请求超时，请重试。' : '恢复失败，请检查材料备份文件。';
}

/** 只停止等待，不能声称底层只读消息已经终止。 */
function backupRead<T>(start: () => Promise<T>, signal: AbortSignal | undefined, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const finish = (error?: Error, value?: T) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value!);
    };
    const abort = () => finish(Object.assign(new Error('已取消恢复。'), {name: 'AbortError'}));
    const timer = setTimeout(() => finish(new Error(timeoutMessage)), 30_000);
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) {
      abort();
      return;
    }
    Promise.resolve().then(() => {
      if (signal?.aborted) throw Object.assign(new Error('已取消恢复。'), {name: 'AbortError'});
      return start();
    }).then(
      value => finish(undefined, value),
      failure => finish(failure instanceof Error ? failure : new Error('材料状态读取失败。')),
    );
  });
}

function backupGeneration(signal: AbortSignal): Promise<number> {
  return backupRead(materialGeneration, signal, '材料状态读取超时，请重试。');
}

async function refreshImported(capability: Capability, lease: {ticket: number; isCurrent: () => boolean}, signal?: AbortSignal): Promise<void> {
  const refreshed = await props.refreshAfterImport(lease.ticket, signal);
  if (!refreshed || !lease.isCurrent()) return;
  await nextTick();
  if (!lease.isCurrent()) return;
  // 结果已展示并刷新；确认失败只保留后台回执直至过期，不改变提交结果。
  pendingImport.value = undefined;
  canForgetPending.value = false;
  void acknowledgeMaterialBackup(capability).catch(() => undefined);
}

async function importMaterials(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || props.busy || pendingImport.value) return;
  const lease = props.beginExclusive();
  if (!lease) return;
  const capturedAt = Date.now();
  const controller = file.size > MATERIAL_INLINE_BACKUP_MAX_BYTES ? new AbortController() : undefined;
  let committed = false;
  if (controller) {
    backupController = controller;
    largeRestoreRunning.value = true;
  }
  try {
    const storageGeneration = await (controller ? backupGeneration(controller.signal) : materialGeneration());
    if (!lease.isCurrent()) return;
    if (controller) {
      const outcome = await restoreLargeMaterialBackup(file, {generation: storageGeneration, capturedAt}, {
        signal: controller.signal,
        onCapability: value => {
          if (lease.isCurrent()) {
            pendingImport.value = value;
            canForgetPending.value = false;
          } else {
            controller.abort();
          }
        },
      });
      if (!lease.isCurrent()) return;
      if (outcome.kind === 'committed') {
        committed = true;
        props.setFeedback(importFeedback(outcome.result));
        await refreshImported(outcome.capability, lease, controller.signal);
      } else if (outcome.kind === 'unknown') {
        props.setError('无法确认材料是否已恢复，请先检查恢复结果。');
      } else {
        if (!outcome.cleanupPending) pendingImport.value = undefined;
        props.setError(outcome.kind === 'cancelled' ? '已取消恢复。' : backupErrorMessage(outcome.error));
      }
      return;
    }
    const text = await file.text();
    if (!lease.isCurrent()) return;
    const result = await materialImport(JSON.parse(text), {generation: storageGeneration, capturedAt});
    if (!lease.isCurrent()) return;
    committed = true;
    props.setFeedback(importFeedback(result));
    await props.refreshAfterImport(lease.ticket);
  } catch (failure) {
    if (lease.isCurrent()) {
      props.setError(
        committed
          ? '材料已恢复，但列表尚未刷新。可检查恢复结果后重试。'
          : failure instanceof SyntaxError
            ? '备份文件无法读取，请选择有效的材料 JSON 备份。'
            : failure instanceof Error
              ? failure.message
              : '恢复失败，请检查材料备份文件。',
      );
    }
  } finally {
    if (backupController === controller) backupController = undefined;
    if (controller) largeRestoreRunning.value = false;
    props.endExclusive(lease.ticket);
  }
}

function cancelLargeRestore(): void {
  backupController?.abort();
}

async function resolvePendingImport(discard: boolean): Promise<void> {
  const cap = pendingImport.value;
  if (!cap || props.busy) return;
  const lease = props.beginExclusive();
  if (!lease) return;
  let committed = false;
  try {
    const state = discard ? await discardMaterialBackup(cap) : await queryMaterialBackup(cap);
    if (!lease.isCurrent()) return;
    if (state.state === 'committed') {
      committed = true;
      props.setFeedback(importFeedback(state.result));
      await refreshImported(cap, lease);
    } else if (state.state === 'discarded') {
      pendingImport.value = undefined;
      canForgetPending.value = false;
      props.setFeedback('未完成的恢复已结束。');
    } else {
      props.setError('恢复尚未完成。可继续检查，或结束未完成的恢复。');
    }
  } catch {
    if (lease.isCurrent()) {
      if (discard && !committed) canForgetPending.value = true;
      props.setError(
        committed
          ? '材料已恢复，但列表尚未刷新。可检查恢复结果后重试。'
          : '暂时无法确认恢复状态，请检查材料列表后重试。',
      );
    }
  } finally {
    props.endExclusive(lease.ticket);
  }
}

function checkPendingImport(): Promise<void> {
  return resolvePendingImport(false);
}

function endPendingImport(): Promise<void> {
  return resolvePendingImport(true);
}

function forgetPendingImport(): void {
  if (props.busy) return;
  pendingImport.value = undefined;
  canForgetPending.value = false;
  props.setError('');
  props.setFeedback('恢复结果尚未确认，暂存可能仍在本机。请先检查材料列表，再决定是否重新恢复。');
}

async function clearMaterials(): Promise<void> {
  if (props.busy) return;
  const lease = props.beginExclusive();
  if (!lease) return;
  try {
    await materialClear();
    if (lease.isCurrent()) {
      props.afterClear();
      confirmClear.value = false;
      props.setFeedback('全部材料已清空。');
      emit('close');
    }
  } catch (failure) {
    if (lease.isCurrent()) {
      props.setError(failure instanceof Error ? failure.message : '操作未完成，请重试。');
    }
  } finally {
    props.endExclusive(lease.ticket);
  }
}

onMounted(() => {
  void prepareFirefoxMaterialBackupContext();
  if (props.open && props.viewVisible) {
    void nextTick(() => {
      if (props.open && props.viewVisible) dialogElement.value?.focus();
    });
  }
});

onBeforeUnmount(() => {
  syncKeydownListener(false);
  temporaryGeneration++;
  backupController?.abort();
  exportController.value?.abort();
});

defineExpose({
  exportMaterials,
  importMaterials,
  openTemporaryBackups,
  closeTemporaryBackups,
  recoverTemporaryBackup,
  removeTemporaryBackup,
  releaseFallbackDownload,
  retryFallbackDownload,
  handoffFallbackFile,
  clearMaterials,
  answerExportCapacity,
  cancelLargeRestore,
  checkPendingImport,
  endPendingImport,
  forgetPendingImport,
  clearLateBackupWarning,
  clearLateBackupStatus,
  exportController,
  backupWarning,
  exportRunning,
  exportKeepOpen,
  exportBuffered,
  exportCapacityPrompt,
  largeRestoreRunning,
  pendingImport,
  canForgetPending,
  showTemporaryBackups,
  temporaryItems,
  temporaryDelete,
  temporaryError,
  confirmClear,
  fallbackDownloadUrl,
  fallbackDownloadPending,
  fallbackDownloadUncertain,
  lateBackupWarning,
  lateBackupStatus,
  hasActiveBanner,
});
</script>

<style scoped>
.fr-material-backup-root {
  min-width: 0;
}

.fr-material-active-alerts {
  display: grid;
  gap: 8px;
  margin-bottom: var(--fr-space-3, 12px);
}

.fr-material-alert {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
  padding: 9px 12px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
}

.fr-material-alert.is-danger {
  border-color: color-mix(in srgb, var(--fr-danger) 30%, var(--line));
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.fr-material-alert-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 26px;
  padding: 2px 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  cursor: pointer;
}

.fr-material-alert-btn:disabled {
  opacity: .55;
  cursor: wait;
}

.fr-material-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--fr-space-4, 16px);
  background: rgba(15, 20, 30, .48);
}

.fr-material-dialog {
  display: grid;
  gap: var(--fr-space-4, 16px);
  width: min(560px, 100%);
  max-height: min(84vh, 720px);
  overflow: auto;
  padding: var(--fr-space-5, 20px);
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--fr-surface-elevated, var(--surface));
  color: var(--ink);
  box-shadow: var(--fr-shadow-lg);
}

.fr-material-dialog:focus {
  outline: 0;
}

.fr-material-dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.fr-material-dialog-head h3 {
  margin: 0;
  color: var(--ink);
  font-size: var(--fr-text-lg, 15px);
  font-weight: 600;
}

.fr-material-dialog-body {
  display: grid;
  gap: 12px;
}

.fr-material-dialog-cards {
  display: grid;
  gap: 10px;
}

.fr-material-dialog-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
}

.fr-material-dialog-card-info {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.fr-material-dialog-card-info strong,
.fr-material-danger-zone strong,
.fr-material-capacity-box strong,
.fr-material-temp-panel strong {
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
}

.fr-material-dialog-card-info p,
.fr-material-danger-zone p,
.fr-material-capacity-box p,
.fr-material-temp-hint,
.fr-material-temp-confirm p {
  margin: 0;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.55;
}

.fr-material-dialog-btn,
.fr-material-dialog-primary,
.fr-material-dialog-danger,
.fr-material-dialog-danger-outline {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  gap: 6px;
  min-height: 32px;
  padding: 6px 12px;
  border-radius: var(--fr-radius-sm, 8px);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.fr-material-dialog-btn {
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--ink);
}

.fr-material-dialog-primary {
  border: 0;
  background: var(--fr-color-brand-action-gradient, var(--brand));
  color: var(--fr-on-brand);
  font-weight: 600;
}

.fr-material-dialog-danger {
  border: 0;
  background: var(--fr-danger);
  color: var(--fr-on-brand);
  font-weight: 600;
}

.fr-material-dialog-danger-outline {
  border: 1px solid color-mix(in srgb, var(--fr-danger) 40%, var(--line));
  background: var(--surface);
  color: var(--fr-danger);
}

.fr-material-dialog-btn:disabled,
.fr-material-dialog-primary:disabled,
.fr-material-dialog-danger:disabled,
.fr-material-dialog-danger-outline:disabled {
  opacity: .55;
  cursor: wait;
}

.fr-material-dialog-btn:focus-visible,
.fr-material-dialog-primary:focus-visible,
.fr-material-dialog-danger:focus-visible,
.fr-material-dialog-danger-outline:focus-visible,
.fr-material-alert-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.fr-material-capacity-box,
.fr-material-temp-panel {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--fr-color-brand-border, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
}

.fr-material-temp-error {
  margin: 0;
  color: var(--fr-danger);
  font-size: var(--fr-text-sm, 12px);
}

.fr-material-temp-item {
  display: grid;
  gap: 8px;
  padding: 10px 0;
  border-top: 1px solid var(--fr-border-subtle, var(--line));
}

.fr-material-temp-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: var(--fr-text-xs, 11px);
  color: var(--ink);
}

.fr-material-temp-status {
  padding: 2px 7px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-neutral-badge-bg, var(--surface));
  color: var(--fr-neutral-badge-ink, var(--muted));
}

.fr-material-temp-confirm {
  display: grid;
  gap: 8px;
  padding: 10px;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-danger-soft);
}

.fr-material-danger-zone {
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--fr-danger) 28%, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: color-mix(in srgb, var(--fr-danger-soft) 55%, var(--surface));
}

.fr-material-danger-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.fr-material-danger-confirm {
  display: grid;
  gap: 8px;
}

.fr-material-dialog-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

@media (max-width: 520px) {
  .fr-material-dialog-card,
  .fr-material-danger-row {
    flex-direction: column;
    align-items: flex-start;
  }
}
</style>
