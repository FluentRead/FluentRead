<!--
 * @file src/features/settings/ui/EdgeAiResourceHub.vue
 * 文件职责：在高级设置中提供统一端侧 AI 资源中心界面，以任务优先的信息层级呈现本地模型管理、紧凑运行环境与存储概览以及下载源配置。
 * 主要内容：通过受信任后台消息读写 EdgeResourceHubSnapshot，提供初始加载骨架与失败内联重试、传输中静默轮询与脏草稿保护、面板切换 3 秒防抖缓存；顶部双栏概览区展示通俗硬件就绪结论（硬件详情与重新探测收拢于折叠区）与按本地已用占比渲染的堆叠存储条及带 Escape 与 8 秒自动复位的两步确认空闲模型清理；主工作区直出四大端侧引擎（本地翻译、图像识别、Kokoro TTS、Whisper ASR）模型清单与下载/暂停/取消/移除操作（主动取消时抑制误报错误横幅）；次级下载源卡片收拢于清单下方，提供紧凑策略切换、延迟状态徽章与默认折叠的自定义 HTTPS 镜像输入。
 * 模块边界：本组件属于设置 UI 展示与交互层，仅消费 tokens.css 语义变量与 edgeAi 模块化多语言文案，通过 browser.runtime.sendMessage 与后台 handler 通信，不直接访问 CacheStorage、IndexedDB、Worker 或离屏文档；在 userscript 构建中被完全排除。
 -->
<template>
  <SettingsGroup
    id="edge-ai-resource-hub"
    data-testid="edge-ai-resource-hub"
    :title="t('edgeAi.title')"
    :description="t('edgeAi.description')"
  >
    <template #heading-extra>
      <el-button
        size="small"
        data-testid="edge-hub-refresh"
        :disabled="busy"
        :loading="loading"
        @click="loadSnapshot(false)"
      >
        {{ t('edgeAi.refresh') }}
      </el-button>
    </template>
    <div class="edge-hub">
      <div v-if="errorKey" class="edge-hub-feedback is-error" role="alert" data-testid="edge-hub-error">
        <span>{{ t(errorKey) }}</span>
        <el-button
          v-if="errorKey === 'edgeAi.error.loadFailed'"
          size="small"
          data-testid="edge-hub-retry"
          :disabled="busy"
          @click="loadSnapshot(false)"
        >
          {{ t('edgeAi.retry') }}
        </el-button>
      </div>
      <p v-if="statusText" class="edge-hub-feedback is-status" role="status" data-testid="edge-hub-status">
        {{ statusText }}
      </p>

      <div v-if="loading && !snapshot" class="edge-skeleton" role="status" aria-busy="true" data-testid="edge-hub-skeleton">
        <span class="edge-skeleton-line is-wide" />
        <span class="edge-skeleton-line" />
        <span class="edge-skeleton-line is-short" />
      </div>

      <!-- 顶部紧凑概览条：运行环境就绪度 + 本地存储 -->
      <div v-if="snapshot" class="edge-overview-strip">
        <section class="edge-card edge-overview-card" data-testid="edge-hardware-card" :aria-label="t('edgeAi.hardware.title')">
          <header class="edge-card-header">
            <div class="edge-hw-verdict">
              <span class="edge-status-dot" :class="`is-${hardwareReadiness.level}`" aria-hidden="true" />
              <h4 data-testid="edge-hardware-verdict">{{ hardwareReadiness.label }}</h4>
            </div>
            <span class="edge-eyebrow-pill">{{ t('edgeAi.hardware.title') }}</span>
          </header>

          <p class="edge-hw-facts" data-testid="edge-hardware-facts">
            {{ hardwareSummaryFacts.join(' · ') }}
          </p>

          <details class="edge-disclosure edge-hw-details" data-testid="edge-hw-details">
            <summary class="edge-disclosure-summary">
              <span>{{ t('edgeAi.hardware.details') }}</span>
              <span class="edge-disclosure-chevron" aria-hidden="true" />
            </summary>
            <div class="edge-hw-details-body">
              <div class="edge-hardware-grid">
                <div
                  v-for="badge in hardwareBadges"
                  :key="badge.id"
                  class="edge-hw-chip"
                  :class="badge.ready ? 'is-ready' : 'is-off'"
                  :data-hw-badge="badge.id"
                >
                  <span class="edge-hw-label">{{ badge.label }}</span>
                  <strong class="edge-hw-value">{{ badge.value }}</strong>
                </div>
              </div>
              <div class="edge-hw-details-footer">
                <el-button
                  size="small"
                  data-testid="edge-hardware-refresh"
                  :disabled="busy"
                  @click="loadSnapshot(true)"
                >
                  {{ t('edgeAi.hardware.refresh') }}
                </el-button>
              </div>
            </div>
          </details>
        </section>

        <section class="edge-card edge-overview-card" data-testid="edge-storage-card">
          <header class="edge-card-header">
            <h4>{{ t('edgeAi.storage.title') }}</h4>
            <div class="edge-clear-controls" @keydown.escape="resetClearConfirm">
              <template v-if="confirmingClear">
                <el-button
                  size="small"
                  type="danger"
                  data-testid="edge-clear-confirm"
                  :disabled="busy"
                  :loading="clearing"
                  @click="confirmClearIdle"
                >
                  {{ t('edgeAi.storage.clearConfirm') }}
                </el-button>
                <el-button
                  size="small"
                  data-testid="edge-clear-cancel"
                  :disabled="busy"
                  @click="resetClearConfirm"
                >
                  {{ t('edgeAi.storage.clearCancel') }}
                </el-button>
              </template>
              <el-button
                v-else
                size="small"
                data-testid="edge-clear-idle"
                :title="t('edgeAi.storage.clearHint')"
                :disabled="busy || idleRemovableCount === 0"
                @click="startClearConfirm"
              >
                {{ t('edgeAi.storage.clearIdle') }}
              </el-button>
            </div>
          </header>

          <p class="edge-storage-summary" data-testid="edge-storage-summary">
            {{ storageSummaryText }}
          </p>

          <div class="edge-quota-bar" role="img" :aria-label="storageSummaryText" data-testid="edge-quota-bar">
            <span
              v-for="segment in storageSegments"
              :key="segment.engine"
              class="edge-quota-segment"
              :data-engine-segment="segment.engine"
              :style="{ width: `${segment.percent}%` }"
              :title="`${t(`edgeAi.engine.${segment.engine}`)}: ${formatBytes(segment.bytes)}`"
            />
          </div>

          <div v-if="storageSegments.length > 0" class="edge-quota-legend">
            <span v-for="segment in storageSegments" :key="segment.engine" class="edge-legend-item">
              <i class="edge-legend-dot" :data-engine-dot="segment.engine" aria-hidden="true" />
              <span>{{ t(`edgeAi.engine.${segment.engine}`) }}</span>
              <strong>{{ formatBytes(segment.bytes) }}</strong>
            </span>
          </div>
          <p v-else class="edge-muted-note" data-testid="edge-storage-empty">
            {{ t('edgeAi.storage.empty') }}
          </p>

          <p v-if="confirmingClear" class="edge-muted-note" data-testid="edge-clear-hint">
            {{ t('edgeAi.storage.clearHint') }}
          </p>
        </section>
      </div>

      <!-- 主工作区：统一端侧引擎与模型清单 -->
      <section v-if="snapshot" class="edge-card edge-inventory-card" data-testid="edge-inventory-card">
        <header class="edge-card-header">
          <h4>{{ t('edgeAi.inventory.title') }}</h4>
          <span v-if="snapshot.items.length > 0" class="edge-count-pill" data-testid="edge-inventory-count">
            {{ t('edgeAi.inventory.readyCount', {ready: readyModelCount, total: snapshot.items.length}) }}
          </span>
        </header>

        <p v-if="snapshot.items.length === 0" class="edge-muted-note" data-testid="edge-inventory-empty">
          {{ t('edgeAi.inventory.empty') }}
        </p>

        <div v-else class="edge-inventory-groups">
          <div v-for="group in groupedInventory" :key="group.engine" class="edge-engine-group" :data-engine-group="group.engine">
            <div class="edge-engine-header">
              <h5 class="edge-engine-title">
                <i class="edge-legend-dot" :data-engine-dot="group.engine" aria-hidden="true" />
                <span>{{ t(`edgeAi.engine.${group.engine}`) }}</span>
              </h5>
              <span class="edge-engine-count">
                {{ t('edgeAi.inventory.readyCount', {ready: group.readyCount, total: group.items.length}) }}
              </span>
            </div>
            <ul class="edge-model-list">
              <li v-for="item in group.items" :key="item.id" class="edge-model-row" :data-model-row="item.id">
                <div class="edge-model-meta">
                  <div class="edge-model-heading">
                    <strong>{{ item.label }}</strong>
                    <span class="edge-phase-pill" :data-phase="effectivePhase(item)">{{ t(`edgeAi.phase.${effectivePhase(item)}`) }}</span>
                  </div>
                  <div class="edge-model-stats">
                    <span>{{ formatModelSize(item) }}</span>
                    <span v-if="isItemTransferring(item)">{{ progressPercent(item) }}%</span>
                    <span v-if="item.bytesPerSecond">{{ formatBytes(item.bytesPerSecond) }}/s</span>
                  </div>
                  <div
                    v-if="isItemTransferring(item)"
                    class="edge-progress-track"
                    role="progressbar"
                    aria-valuemin="0"
                    aria-valuemax="100"
                    :aria-valuenow="progressPercent(item)"
                    :aria-label="item.label"
                  >
                    <div class="edge-progress-fill" :style="{ width: `${progressPercent(item)}%` }" />
                  </div>
                </div>

                <div class="edge-model-actions">
                  <el-button
                    v-if="canPrepareItem(item)"
                    size="small"
                    type="primary"
                    :data-action="`prepare:${item.id}`"
                    :disabled="busy || isItemBusy(item)"
                    @click="triggerAction(item, 'prepare')"
                  >
                    {{ t('edgeAi.action.prepare') }}
                  </el-button>
                  <el-button
                    v-if="item.canPause && isItemTransferring(item)"
                    size="small"
                    :data-action="`pause:${item.id}`"
                    :disabled="!actionContext.active.value || isItemBusy(item)"
                    @click="triggerAction(item, 'pause')"
                  >
                    {{ t('edgeAi.action.pause') }}
                  </el-button>
                  <el-button
                    v-if="item.canCancel && isItemTransferring(item)"
                    size="small"
                    :data-action="`cancel:${item.id}`"
                    :disabled="!actionContext.active.value || isItemBusy(item)"
                    @click="triggerAction(item, 'cancel')"
                  >
                    {{ t('edgeAi.action.cancel') }}
                  </el-button>
                  <el-button
                    v-if="item.canRemove && (item.downloaded || item.downloadedBytes > 0) && !isItemTransferring(item)"
                    size="small"
                    :data-action="`remove:${item.id}`"
                    :disabled="busy || isItemBusy(item) || item.phase === 'removing'"
                    @click="triggerAction(item, 'remove')"
                  >
                    {{ t('edgeAi.action.remove') }}
                  </el-button>
                </div>
              </li>
            </ul>
          </div>
        </div>
      </section>

      <!-- 次级设置：下载源与镜像测速 -->
      <section v-if="snapshot" class="edge-card edge-mirror-card" data-testid="edge-mirror-card">
        <header class="edge-card-header">
          <h4>{{ t('edgeAi.mirror.title') }}</h4>
          <el-button
            size="small"
            data-testid="edge-mirror-probe"
            :disabled="busy || !customMirrorValid"
            :loading="probing"
            @click="runMirrorProbe"
          >
            {{ probing ? t('edgeAi.mirror.probing') : t('edgeAi.mirror.probe') }}
          </el-button>
        </header>

        <div class="edge-mirror-bar">
          <div class="edge-mirror-segmented">
            <SegmentedControl
              compact
              :model-value="preferenceDraft"
              :options="mirrorPreferenceOptions"
              :label="t('edgeAi.mirror.preference')"
              :disabled="busy"
              @update:model-value="onPreferenceInput($event as EdgeMirrorSourcePreference)"
            />
          </div>

          <div class="edge-mirror-badges" data-testid="edge-mirror-badges">
            <div
              v-for="mirror in displayedMirrors"
              :key="mirror.origin"
              class="edge-mirror-pill"
              :class="{ 'is-reachable': mirror.reachable, 'is-unreachable': mirror.probed && !mirror.reachable }"
              :data-mirror-id="mirror.id"
            >
              <span class="edge-mirror-host">{{ mirror.host }}</span>
              <strong class="edge-mirror-latency">{{ mirror.badgeText }}</strong>
            </div>
          </div>
        </div>

        <details
          class="edge-disclosure edge-custom-mirror-disclosure"
          data-testid="edge-custom-mirror-disclosure"
          :open="customMirrorExpanded"
          @toggle="onCustomMirrorToggle"
        >
          <summary class="edge-disclosure-summary">
            <span>{{ t('edgeAi.mirror.customSummary') }}</span>
            <span class="edge-disclosure-chevron" aria-hidden="true" />
          </summary>
          <div class="edge-custom-mirror-body">
            <label class="edge-custom-mirror">
              <span>{{ t('edgeAi.mirror.customLabel') }}</span>
              <input
                :value="customMirrorDraft"
                type="url"
                class="edge-text-input"
                data-testid="edge-custom-mirror-input"
                placeholder="https://mirror.example.com"
                :disabled="busy"
                :aria-invalid="!customMirrorValid ? 'true' : undefined"
                :aria-describedby="!customMirrorValid ? 'edge-custom-mirror-error' : undefined"
                @input="onCustomMirrorInput(($event.target as HTMLInputElement).value)"
              >
            </label>
            <p v-if="!customMirrorValid" id="edge-custom-mirror-error" class="edge-inline-error" role="alert" data-testid="edge-custom-mirror-error">
              {{ t('edgeAi.mirror.customInvalid') }}
            </p>
          </div>
        </details>
      </section>
    </div>
  </SettingsGroup>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, ref, watch} from 'vue';
import browser from 'webextension-polyfill';
import {EDGE_MIRROR_ORIGINS, normalizeCustomMirrorUrl} from '@/src/core/edge-ai/mirrorPolicy';
import {
  EDGE_AI_CLEAR_ALL_MESSAGE,
  EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
  EDGE_AI_HUB_SNAPSHOT_MESSAGE,
  EDGE_AI_PROBE_MIRRORS_MESSAGE,
  EDGE_ENGINE_IDS,
  type EdgeDownloadAction,
  type EdgeEngineId,
  type EdgeMirrorId,
  type EdgeMirrorSourcePreference,
  type EdgeModelInventoryItem,
  type EdgeModelPhase,
  type EdgeResourceHubSnapshot,
} from '@/src/core/edge-ai/types';
import {useSettingsActionContext} from '@/src/features/settings/model/useSettingsActionContext';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {useUiI18n} from '@/src/ui/i18n';
import SegmentedControl from './components/SegmentedControl.vue';
import SettingsGroup from './components/SettingsGroup.vue';

const POLL_INTERVAL_MS = 1200;
const TAB_REFRESH_STALE_MS = 3000;
const CLEAR_CONFIRM_TIMEOUT_MS = 8000;

const props = withDefaults(defineProps<{active?: boolean}>(), {active: true});
const {t} = useUiI18n();

const snapshot = ref<EdgeResourceHubSnapshot | null>(null);
const loading = ref(false);
const probing = ref(false);
const clearing = ref(false);
const preparingIds = ref<Set<string>>(new Set());
const busyItemIds = ref<Set<string>>(new Set());
const confirmingClear = ref(false);
const customMirrorExpanded = ref(false);
const errorKey = ref('');
const statusText = ref('');
const preferenceDraft = ref<EdgeMirrorSourcePreference>('auto');
const customMirrorDraft = ref('');
const stoppingActions = new Map<string, 'cancel' | 'pause'>();
const prepareSeq = new Map<string, number>();
let preferenceDirty = false;
let customMirrorDirty = false;
let lastSnapshotAt = 0;
let snapshotEpoch = 0;
let pollInFlight = false;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let clearConfirmTimer: ReturnType<typeof setTimeout> | null = null;

const actionContext = useSettingsActionContext(() => props.active !== false, () => []);
const busy = computed(() => loading.value || probing.value || clearing.value || !actionContext.active.value);

const customMirrorValid = computed(() => {
  const trimmed = customMirrorDraft.value.trim();
  return !trimmed || normalizeCustomMirrorUrl(trimmed) !== undefined;
});

const mirrorPreferenceOptions = computed(() => [
  {value: 'auto', label: t('edgeAi.mirror.auto')},
  {value: 'mirror', label: t('edgeAi.mirror.mirror')},
  {value: 'official', label: t('edgeAi.mirror.official')},
]);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

const hardwareReadiness = computed(() => {
  const hw = snapshot.value!.hardware;
  if (hw.webgpu) return {level: 'gpu' as const, label: t('edgeAi.hardware.statusGpu')};
  if (hw.wasmSimd) return {level: 'cpu' as const, label: t('edgeAi.hardware.statusCpu')};
  return {level: 'basic' as const, label: t('edgeAi.hardware.statusBasic')};
});

const hardwareSummaryFacts = computed(() => {
  const hw = snapshot.value!.hardware;
  const facts: string[] = [
    hw.webgpu ? 'WebGPU' : (hw.wasmSimd ? 'WASM SIMD' : 'WASM'),
  ];
  if (hw.deviceMemoryGb !== null) {
    facts.push(t('edgeAi.hardware.memoryFact', {gb: hw.deviceMemoryGb}));
  }
  if (browserCapabilities.browser !== 'safari' && hw.browserTranslationApi) {
    facts.push(t('edgeAi.hardware.builtinReady'));
  }
  return facts;
});

const hardwareBadges = computed(() => {
  const hw = snapshot.value!.hardware;
  const statusLabel = (ready: boolean) => t(ready ? 'edgeAi.hardware.supported' : 'edgeAi.hardware.unsupported');
  const badges = [
    {id: 'webgpu', label: 'WebGPU', value: statusLabel(hw.webgpu), ready: hw.webgpu},
    {id: 'webgpu-f16', label: 'WebGPU FP16', value: statusLabel(hw.webgpuF16), ready: hw.webgpuF16},
    {id: 'wasm-simd', label: 'WASM SIMD', value: statusLabel(hw.wasmSimd), ready: hw.wasmSimd},
    {id: 'wasm-jspi', label: 'WASM JSPI', value: statusLabel(hw.wasmJspi), ready: hw.wasmJspi},
    {id: 'wasm-memory64', label: 'Memory64', value: statusLabel(hw.wasmMemory64), ready: hw.wasmMemory64},
    {
      id: 'threads',
      label: t('edgeAi.hardware.threads'),
      value: t('edgeAi.hardware.threadsValue', {recommended: hw.recommendedThreads, total: hw.hardwareConcurrency}),
      ready: hw.recommendedThreads > 1,
    },
    {
      id: 'memory',
      label: t('edgeAi.hardware.memory'),
      value: hw.deviceMemoryGb === null ? t('edgeAi.hardware.unknownMemory') : `${hw.deviceMemoryGb} GB`,
      ready: hw.deviceMemoryGb !== null && hw.deviceMemoryGb >= 8,
    },
  ];
  if (browserCapabilities.browser !== 'safari') {
    badges.push({
      id: 'chrome-builtin',
      label: t('edgeAi.hardware.chromeBuiltin'),
      value: statusLabel(hw.browserTranslationApi),
      ready: hw.browserTranslationApi,
    });
  }
  return badges;
});

const displayedMirrors = computed(() => {
  const probed = snapshot.value!.mirrors;
  const byOrigin = new Map(probed.map(item => [item.origin, item]));
  const origins: Array<{id: EdgeMirrorId; origin: string}> = [
    {id: 'huggingface', origin: EDGE_MIRROR_ORIGINS.huggingface},
    {id: 'hf-mirror', origin: EDGE_MIRROR_ORIGINS['hf-mirror']},
    {id: 'modelscope', origin: EDGE_MIRROR_ORIGINS.modelscope},
  ];
  const custom = normalizeCustomMirrorUrl(customMirrorDraft.value);
  if (custom && !origins.some(item => item.origin === custom)) {
    origins.push({id: 'custom', origin: custom});
  }
  return origins.map(entry => {
    const result = byOrigin.get(entry.origin);
    const host = new URL(entry.origin).host;
    if (!result) {
      return {...entry, host, probed: false, reachable: false, badgeText: t('edgeAi.mirror.unprobed')};
    }
    return {
      ...entry,
      host,
      probed: true,
      reachable: result.reachable,
      badgeText: result.reachable && result.latencyMs !== null
        ? `${result.latencyMs} ms`
        : t('edgeAi.mirror.unreachable'),
    };
  });
});

const storageSummaryText = computed(() => {
  const storage = snapshot.value!.storage;
  if (storage.availableBytes !== null) {
    return t('edgeAi.storage.summary', {
      used: formatBytes(storage.edgeUsedBytes),
      available: formatBytes(storage.availableBytes),
    });
  }
  return t('edgeAi.storage.summaryNoQuota', {used: formatBytes(storage.edgeUsedBytes)});
});

const storageSegments = computed(() => {
  const storage = snapshot.value!.storage;
  const engineTotal = EDGE_ENGINE_IDS.reduce((sum, engine) => sum + Math.max(0, storage.byEngine[engine]), 0);
  if (engineTotal <= 0) return [];
  return EDGE_ENGINE_IDS
    .map(engine => {
      const bytes = Math.max(0, storage.byEngine[engine]);
      return {
        engine,
        bytes,
        percent: Math.min(100, (bytes / engineTotal) * 100),
      };
    })
    .filter(segment => segment.bytes > 0);
});

const groupedInventory = computed(() => {
  const items = snapshot.value!.items;
  return EDGE_ENGINE_IDS
    .map((engine: EdgeEngineId) => {
      const groupItems = items.filter(item => item.engine === engine);
      return {
        engine,
        items: groupItems,
        readyCount: groupItems.filter(item => item.downloaded).length,
      };
    })
    .filter(group => group.items.length > 0);
});

const readyModelCount = computed(() => snapshot.value!.items.filter(item => item.downloaded).length);

function isTransferPhase(phase: EdgeModelPhase): boolean {
  return phase === 'queued' || phase === 'downloading' || phase === 'verifying';
}

function isItemTransferring(item: EdgeModelInventoryItem): boolean {
  return isTransferPhase(item.phase) || preparingIds.value.has(item.id);
}

const hasActiveTransfers = computed(() => Boolean(snapshot.value?.items.some(isItemTransferring)));

const idleRemovableCount = computed(() => snapshot.value?.items.filter(
  item => item.canRemove && (item.downloaded || item.downloadedBytes > 0) && !isItemTransferring(item) && item.phase !== 'removing',
).length ?? 0);

function effectivePhase(item: EdgeModelInventoryItem): EdgeModelPhase {
  return preparingIds.value.has(item.id) && !isTransferPhase(item.phase) ? 'downloading' : item.phase;
}

function isItemBusy(item: EdgeModelInventoryItem): boolean {
  return busyItemIds.value.has(item.id);
}

function canPrepareItem(item: EdgeModelInventoryItem): boolean {
  return item.engine !== 'local-ocr' && !item.downloaded && !isItemTransferring(item) && item.phase !== 'removing';
}

function formatModelSize(item: EdgeModelInventoryItem): string {
  if (isItemTransferring(item) || (item.downloadedBytes > 0 && item.downloadedBytes !== item.totalBytes)) {
    return `${formatBytes(item.downloadedBytes)} / ${formatBytes(item.totalBytes)}`;
  }
  return formatBytes(item.totalBytes);
}

function updateItemSet(target: {value: Set<string>}, id: string, active: boolean): void {
  const next = new Set(target.value);
  if (active) next.add(id);
  else next.delete(id);
  target.value = next;
}

function progressPercent(item: EdgeModelInventoryItem): number {
  if (!item.totalBytes || item.totalBytes <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((item.downloadedBytes / item.totalBytes) * 100)));
}

function onPreferenceInput(value: EdgeMirrorSourcePreference): void {
  preferenceDirty = true;
  preferenceDraft.value = value;
}

function onCustomMirrorInput(value: string): void {
  customMirrorDirty = true;
  customMirrorDraft.value = value;
  if (value.trim()) customMirrorExpanded.value = true;
}

function onCustomMirrorToggle(event: Event): void {
  customMirrorExpanded.value = (event.target as HTMLDetailsElement).open;
}

function stopPolling(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function stopClearConfirmTimer(): void {
  if (clearConfirmTimer !== null) {
    clearTimeout(clearConfirmTimer);
    clearConfirmTimer = null;
  }
}

function resetClearConfirm(): void {
  if (clearing.value) return;
  stopClearConfirmTimer();
  confirmingClear.value = false;
}

function startClearConfirm(): void {
  confirmingClear.value = true;
  stopClearConfirmTimer();
  clearConfirmTimer = setTimeout(resetClearConfirm, CLEAR_CONFIRM_TIMEOUT_MS);
}

function applySnapshot(next: EdgeResourceHubSnapshot, syncDrafts: boolean): void {
  snapshot.value = next;
  lastSnapshotAt = Date.now();
  if (syncDrafts || !preferenceDirty) {
    preferenceDraft.value = next.preference;
    preferenceDirty = false;
  }
  if (syncDrafts || !customMirrorDirty) {
    customMirrorDraft.value = next.customMirrorUrl;
    customMirrorDirty = false;
    if (next.customMirrorUrl.trim()) customMirrorExpanded.value = true;
  }
}

function schedulePolling(): void {
  stopPolling();
  if (!actionContext.active.value || !hasActiveTransfers.value || pollInFlight) return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void pollSnapshot();
  }, POLL_INTERVAL_MS);
}

async function pollSnapshot(): Promise<void> {
  const owns = actionContext.capture();
  const epoch = snapshotEpoch;
  pollInFlight = true;
  try {
    const response = await browser.runtime.sendMessage({
      type: EDGE_AI_HUB_SNAPSHOT_MESSAGE,
      forceHardwareRefresh: false,
    }) as {success?: boolean; snapshot?: EdgeResourceHubSnapshot};
    if (!owns() || epoch !== snapshotEpoch) return;
    if (response?.success && response.snapshot) {
      applySnapshot(response.snapshot, false);
    }
  } catch {
    // 静默轮询异常不弹出错误横幅，保留当前快照并等待下一次轮询。
  } finally {
    pollInFlight = false;
    schedulePolling();
  }
}

async function runHubRequest<TResponse extends {success?: boolean; snapshot?: EdgeResourceHubSnapshot}>(options: {
  setBusy: (active: boolean) => void;
  payload: Record<string, unknown>;
  errorMessageKey: string;
  clearStatus?: boolean;
  syncDrafts?: boolean;
  isCurrent?: () => boolean;
  onSuccess?: (response: TResponse) => void;
  onError?: () => boolean;
  onFinally?: () => void;
}): Promise<void> {
  const ownsContext = actionContext.capture();
  const owns = () => ownsContext() && (options.isCurrent ? options.isCurrent() : true);
  snapshotEpoch += 1;
  options.setBusy(true);
  errorKey.value = '';
  if (options.clearStatus) statusText.value = '';
  try {
    const response = await browser.runtime.sendMessage(options.payload) as TResponse;
    if (!owns()) return;
    if (!response?.success || !response.snapshot) {
      if (!options.onError?.()) errorKey.value = options.errorMessageKey;
      return;
    }
    options.onSuccess?.(response);
    applySnapshot(response.snapshot, options.syncDrafts === true);
  } catch {
    if (owns() && !options.onError?.()) errorKey.value = options.errorMessageKey;
  } finally {
    if (owns()) {
      options.onFinally?.();
      options.setBusy(false);
    }
  }
}

async function loadSnapshot(forceHardwareRefresh: boolean): Promise<void> {
  await runHubRequest({
    setBusy: (active) => { loading.value = active; },
    payload: {type: EDGE_AI_HUB_SNAPSHOT_MESSAGE, forceHardwareRefresh},
    errorMessageKey: 'edgeAi.error.loadFailed',
  });
}

async function runMirrorProbe(): Promise<void> {
  await runHubRequest({
    setBusy: (active) => { probing.value = active; },
    payload: {
      type: EDGE_AI_PROBE_MIRRORS_MESSAGE,
      preference: preferenceDraft.value,
      customMirrorUrl: normalizeCustomMirrorUrl(customMirrorDraft.value) ?? '',
    },
    errorMessageKey: 'edgeAi.error.probeFailed',
    clearStatus: true,
    syncDrafts: true,
  });
}

async function triggerAction(item: EdgeModelInventoryItem, action: EdgeDownloadAction): Promise<void> {
  const isPrepare = action === 'prepare';
  const tracker = isPrepare ? preparingIds : busyItemIds;
  let seq = 0;
  if (isPrepare) {
    seq = (prepareSeq.get(item.id) ?? 0) + 1;
    prepareSeq.set(item.id, seq);
    stoppingActions.delete(item.id);
  } else if (action === 'cancel' || action === 'pause') {
    stoppingActions.set(item.id, action);
  }
  await runHubRequest({
    setBusy: (active) => { updateItemSet(tracker, item.id, active); },
    isCurrent: isPrepare ? () => prepareSeq.get(item.id) === seq : undefined,
    payload: {
      type: EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
      engine: item.engine,
      modelId: item.modelId,
      action,
      ...(isPrepare ? {
        preference: preferenceDraft.value,
        customMirrorUrl: normalizeCustomMirrorUrl(customMirrorDraft.value) ?? '',
      } : {}),
    },
    errorMessageKey: 'edgeAi.error.actionFailed',
    clearStatus: true,
    onSuccess: () => {
      if (isPrepare) {
        preferenceDirty = false;
        if (customMirrorValid.value) customMirrorDirty = false;
      } else if (action === 'cancel' || action === 'pause') {
        updateItemSet(preparingIds, item.id, false);
        if (action === 'cancel') statusText.value = t('edgeAi.status.cancelled');
      }
    },
    onError: () => {
      if (isPrepare) {
        const stoppedBy = stoppingActions.get(item.id);
        if (stoppedBy) {
          if (stoppedBy === 'cancel') statusText.value = t('edgeAi.status.cancelled');
          return true;
        }
      } else if (action === 'cancel' || action === 'pause') {
        stoppingActions.delete(item.id);
      }
      return false;
    },
    onFinally: () => {
      if (isPrepare) stoppingActions.delete(item.id);
    },
  });
}

async function confirmClearIdle(): Promise<void> {
  stopClearConfirmTimer();
  await runHubRequest<{success?: boolean; removed?: string[]; skipped?: string[]; snapshot?: EdgeResourceHubSnapshot}>({
    setBusy: (active) => { clearing.value = active; },
    payload: {type: EDGE_AI_CLEAR_ALL_MESSAGE},
    errorMessageKey: 'edgeAi.error.actionFailed',
    clearStatus: true,
    onSuccess: (response) => {
      confirmingClear.value = false;
      statusText.value = t('edgeAi.storage.clearDone', {
        removed: response.removed?.length ?? 0,
        skipped: response.skipped?.length ?? 0,
      });
    },
  });
}

watch([actionContext.active, hasActiveTransfers], () => {
  schedulePolling();
}, {flush: 'post'});

watch(actionContext.active, (active) => {
  if (active) {
    const isFresh = Boolean(snapshot.value) && !hasActiveTransfers.value && (Date.now() - lastSnapshotAt) < TAB_REFRESH_STALE_MS;
    if (!isFresh) void loadSnapshot(false);
    return;
  }
  snapshotEpoch += 1;
  stopPolling();
  stoppingActions.clear();
  prepareSeq.clear();
  loading.value = false;
  probing.value = false;
  clearing.value = false;
  resetClearConfirm();
  preparingIds.value = new Set();
  busyItemIds.value = new Set();
}, {flush: 'sync'});

onMounted(() => {
  if (actionContext.active.value) void loadSnapshot(false);
});

onBeforeUnmount(() => {
  stopPolling();
  stopClearConfirmTimer();
});
</script>

<style scoped>
.edge-hub {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-4);
  padding: var(--fr-space-4) var(--fr-card-padding-inline, var(--fr-space-5));
}
.edge-skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  padding: var(--fr-space-4);
  background: var(--fr-color-surface-soft);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
}
.edge-skeleton-line {
  display: block;
  height: 12px;
  width: 72%;
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-line);
  animation: edge-skeleton-pulse 1.4s var(--fr-ease-in-out) infinite;
}
.edge-skeleton-line.is-wide {
  width: 92%;
}
.edge-skeleton-line.is-short {
  width: 48%;
}
@keyframes edge-skeleton-pulse {
  0%, 100% {
    opacity: 0.55;
  }
  50% {
    opacity: 1;
  }
}
.edge-overview-strip {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--fr-space-3);
  align-items: start;
}
.edge-card {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
  padding: var(--fr-space-4);
  background: var(--fr-color-surface-soft);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  min-width: 0;
}
.edge-overview-card {
  gap: var(--fr-space-2);
  padding: var(--fr-space-3) var(--fr-space-4);
}
.edge-inventory-card {
  background: var(--fr-color-surface);
  border-color: var(--fr-color-line);
}
.edge-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  flex-wrap: wrap;
}
.edge-card-header h4 {
  margin: 0;
  font-size: var(--fr-text-md);
  font-weight: 600;
  color: var(--fr-color-ink);
}
.edge-hw-verdict {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-2);
  min-width: 0;
}
.edge-status-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--fr-radius-full);
  flex: none;
  background: var(--fr-color-muted);
}
.edge-status-dot.is-gpu {
  background: var(--fr-success-indicator);
  box-shadow: var(--fr-success-indicator-ring);
}
.edge-status-dot.is-cpu {
  background: var(--fr-info);
}
.edge-eyebrow-pill,
.edge-count-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px var(--fr-space-2);
  border-radius: var(--fr-radius-full);
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.edge-hw-facts {
  margin: 0;
  font-size: var(--fr-text-sm);
  color: var(--fr-color-muted);
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}
.edge-disclosure {
  border-top: 1px solid var(--fr-border-subtle);
  padding-top: var(--fr-space-2);
}
.edge-disclosure-summary {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-1);
  list-style: none;
  min-height: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  font-size: var(--fr-text-xs);
  font-weight: 500;
  line-height: 1.4;
  color: var(--fr-color-muted);
  border-radius: var(--fr-radius-xs);
  padding: 2px var(--fr-space-1);
  margin: 0 0 0 calc(var(--fr-space-1) * -1);
  user-select: none;
  transition: color var(--fr-duration-instant) var(--fr-ease-out);
}
.edge-disclosure-summary::-webkit-details-marker {
  display: none;
}
.edge-disclosure-summary::marker {
  content: '';
}
.edge-disclosure-summary::after {
  content: none;
  display: none;
}
.edge-disclosure-summary:hover {
  color: var(--fr-color-ink);
  background: transparent;
}
.edge-disclosure[open] > .edge-disclosure-summary {
  margin-bottom: 0;
}
.edge-disclosure-summary:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}
.edge-disclosure-chevron {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg);
  transition: transform var(--fr-duration-instant) var(--fr-ease-out);
}
.edge-disclosure[open] > .edge-disclosure-summary .edge-disclosure-chevron {
  transform: rotate(45deg);
}
.edge-hw-details-body {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  padding-top: var(--fr-space-2);
}
.edge-hardware-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--fr-space-2);
}
.edge-hw-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  padding: var(--fr-space-1) var(--fr-space-2);
  background: var(--fr-color-surface);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
  min-width: 0;
}
.edge-hw-chip.is-ready {
  border-color: var(--fr-color-line);
  background: var(--fr-success-soft);
}
.edge-hw-label {
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.edge-hw-value {
  font-size: var(--fr-text-xs);
  font-weight: 600;
  color: var(--fr-color-ink);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.edge-hw-chip.is-ready .edge-hw-value {
  color: var(--fr-success);
}
.edge-hw-details-footer {
  display: flex;
  justify-content: flex-end;
}
.edge-storage-summary {
  margin: 0;
  font-size: var(--fr-text-sm);
  color: var(--fr-color-ink);
  font-variant-numeric: tabular-nums;
  line-height: 1.5;
}
.edge-quota-bar {
  display: flex;
  gap: 2px;
  height: 8px;
  border-radius: var(--fr-radius-full);
  overflow: hidden;
  background: var(--fr-color-line);
}
.edge-quota-segment {
  height: 100%;
  min-width: 4px;
  transition: width var(--fr-duration-fast) var(--fr-ease-out);
}
.edge-quota-segment[data-engine-segment="local-translation"],
.edge-legend-dot[data-engine-dot="local-translation"] {
  background: var(--fr-color-brand);
}
.edge-quota-segment[data-engine-segment="local-ocr"],
.edge-legend-dot[data-engine-dot="local-ocr"] {
  background: var(--fr-info);
}
.edge-quota-segment[data-engine-segment="local-tts"],
.edge-legend-dot[data-engine-dot="local-tts"] {
  background: var(--fr-success);
}
.edge-quota-segment[data-engine-segment="local-asr"],
.edge-legend-dot[data-engine-dot="local-asr"] {
  background: var(--fr-warning);
}
.edge-quota-legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-1) var(--fr-space-3);
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
}
.edge-legend-item {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-1);
}
.edge-legend-item strong {
  color: var(--fr-color-ink);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.edge-legend-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--fr-radius-full);
  display: inline-block;
  flex: none;
}
.edge-clear-controls {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-action-gap);
}
.edge-clear-controls :deep(.el-button + .el-button),
.edge-model-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}
.edge-inventory-groups {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-4);
}
.edge-engine-group {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
}
.edge-engine-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
}
.edge-engine-title {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-2);
  margin: 0;
  font-size: var(--fr-text-sm);
  font-weight: 600;
  color: var(--fr-color-ink);
}
.edge-engine-count {
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
}
.edge-model-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
}
.edge-model-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3);
  padding: var(--fr-space-3);
  background: var(--fr-color-surface-soft);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
  flex-wrap: wrap;
  transition: border-color var(--fr-duration-instant) var(--fr-ease-out);
}
.edge-model-row:hover {
  border-color: var(--fr-color-line-strong);
}
.edge-model-meta {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
  min-width: 0;
  flex: 1 1 220px;
}
.edge-model-heading {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2);
  flex-wrap: wrap;
}
.edge-model-heading strong {
  font-size: var(--fr-text-base);
  font-weight: 600;
  color: var(--fr-color-ink);
}
.edge-phase-pill {
  padding: 2px var(--fr-space-2);
  border-radius: var(--fr-radius-full);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
}
.edge-phase-pill[data-phase="ready"] {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}
.edge-phase-pill[data-phase="downloading"],
.edge-phase-pill[data-phase="verifying"],
.edge-phase-pill[data-phase="queued"] {
  background: var(--fr-info-soft);
  color: var(--fr-info);
}
.edge-phase-pill[data-phase="paused"] {
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}
.edge-phase-pill[data-phase="error"] {
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}
.edge-model-stats {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  font-family: var(--fr-font-mono);
  font-variant-numeric: tabular-nums;
}
.edge-progress-track {
  height: 6px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-line);
  overflow: hidden;
  margin-top: 2px;
}
.edge-progress-fill {
  height: 100%;
  background: var(--fr-color-brand);
  transition: width var(--fr-duration-fast) var(--fr-ease-out);
}
.edge-model-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-action-gap);
}
.edge-mirror-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3);
  flex-wrap: wrap;
}
.edge-mirror-segmented {
  flex: 0 1 320px;
  min-width: 220px;
}
.edge-mirror-badges {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}
.edge-mirror-pill {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-2);
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: var(--fr-space-1) var(--fr-space-2);
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-surface);
  border: 1px solid var(--fr-color-line);
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
}
.edge-mirror-pill.is-reachable {
  background: var(--fr-success-soft);
  border-color: var(--fr-color-line);
  color: var(--fr-success);
}
.edge-mirror-pill.is-unreachable {
  background: var(--fr-danger-soft);
  border-color: var(--fr-color-line);
  color: var(--fr-danger);
}
.edge-mirror-host {
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-xs);
}
.edge-mirror-latency {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.edge-custom-mirror-body {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  padding-top: var(--fr-space-2);
}
.edge-custom-mirror {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
  font-size: var(--fr-text-sm);
  color: var(--fr-color-muted);
}
.edge-text-input {
  height: var(--fr-control-min-height);
  padding: 0 var(--fr-space-3);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  border: 1px solid var(--fr-color-line-strong);
  border-radius: var(--fr-control-radius);
  font-size: var(--fr-text-base);
  font-family: var(--fr-font-mono);
}
.edge-text-input:focus {
  outline: 2px solid transparent;
  border-color: var(--fr-color-brand);
  box-shadow: var(--fr-focus-ring);
}
.edge-text-input:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}
.edge-muted-note {
  margin: 0;
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  line-height: 1.5;
}
.edge-inline-error,
.edge-hub-feedback.is-error {
  margin: 0;
  font-size: var(--fr-text-sm);
  color: var(--fr-danger);
}
.edge-hub-feedback.is-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}
.edge-hub-feedback.is-status {
  margin: 0;
  font-size: var(--fr-text-sm);
  color: var(--fr-success);
}
@media (max-width: 760px) {
  .edge-overview-strip {
    grid-template-columns: minmax(0, 1fr);
  }
  .edge-mirror-segmented {
    flex: 1 1 100%;
    min-width: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .edge-quota-segment,
  .edge-progress-fill,
  .edge-disclosure-summary,
  .edge-disclosure-chevron,
  .edge-model-row {
    transition: none;
  }
  .edge-skeleton-line {
    animation: none;
  }
}
</style>
