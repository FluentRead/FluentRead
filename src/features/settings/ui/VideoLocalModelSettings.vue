<!--
 * @file src/features/settings/ui/VideoLocalModelSettings.vue
 * 文件职责：提供本地视频字幕识别方式、Whisper 模型下载与跨浏览器共享、本机 Qwen 服务地址和字幕缓存管理。
 * 主要内容：紧凑卡片选择模型并显示缓存来源，支持授权共享目录、下载到共享位置、迁移已有文件和清除本机副本；下载来源始终自动处理且不展示供应方信息，失败可重试，返回标签页时合并并发的 visibilitychange 与 focus 刷新避免重复 IPC，旧视图迟到回包不会覆盖新状态。
 * 模块边界：沿用设置草稿及显式保存，不在加载/切换时探测本机服务；通过视频 feature 公共配置和后台消息获取浏览器模型状态，不直接执行识别或操作网页播放器；下载进度只读取后台转存的变化事件。
 -->
<template>
  <section class="video-model-management" aria-labelledby="video-model-management-title">
    <div class="video-model-download-heading">
      <div>
        <div class="video-model-title"><h3 id="video-model-management-title">{{ translateLegacy('识别模型') }}</h3><FieldHelp :content="t('video.modelDeviceHint')" :label="translateLegacy('本地字幕模型使用说明')" /></div>
        <p v-if="config.videoTranscriptionProvider !== 'native-qwen'" class="video-model-status" role="status">{{ !modelStateLoaded ? '正在读取模型状态…' : downloaded.includes(config.videoLocalModel) ? '当前模型已下载，可直接生成' : t('video.modelChoiceHint') }}</p>
      </div>
    </div>
    <p v-if="!browserCapabilities.extensionDom" class="capability-warning" role="status">当前浏览器不支持本地 AI 字幕，无法下载或运行本地模型</p>
    <fieldset class="video-asr-provider" :disabled="!active || !config.videoTranslationEnabled || !browserCapabilities.extensionDom">
      <legend>识别方式</legend>
      <div class="video-asr-provider-options">
        <label :class="{ selected: config.videoTranscriptionProvider === 'browser' }"><input :checked="config.videoTranscriptionProvider === 'browser'" :onChange="providerControls.chooseBrowser" type="radio" name="video-asr-provider" value="browser" /> <span>浏览器内 Whisper</span></label>
        <label :class="{ selected: config.videoTranscriptionProvider === 'native-qwen' }"><input :checked="config.videoTranscriptionProvider === 'native-qwen'" :onChange="providerControls.chooseNative" type="radio" name="video-asr-provider" value="native-qwen" /> <span>本机 Qwen3 ASR</span></label>
      </div>
      <div v-if="config.videoTranscriptionProvider === 'native-qwen'" class="video-native-asr-settings">
        <label>本机服务地址 <input :value="config.videoNativeAsrBaseUrl" :onInput="providerControls.inputEndpoint" type="url" maxlength="512" placeholder="http://127.0.0.1:8000" /></label>
        <p>使用本机已启动的 vLLM 接口（仅限 127.0.0.1 / [::1]，模型固定为 Qwen/Qwen3-ASR-1.7B）；开始识别时才发送音频，不自动回退 Whisper。</p>
      </div>
    </fieldset>
    <div v-if="config.videoTranscriptionProvider !== 'native-qwen'" class="video-model-list" role="radiogroup" aria-label="本地 AI 字幕模型">
      <article v-for="item in modelCards" :key="item.value" class="video-model-card" :class="{ selected: item.value === config.videoLocalModel, disabled: !active || !config.videoTranslationEnabled || !browserCapabilities.extensionDom }" :onClick="item.choose">
        <label class="video-model-choice">
          <input v-model="item.selection.value" type="radio" name="video-local-model" :value="item.value" :aria-label="item.label" :disabled="!active || !config.videoTranslationEnabled || !browserCapabilities.extensionDom" />
          <span class="video-model-card-heading">
            <strong>{{ item.label }}</strong>
            <span v-if="item.value === recommendedModel" class="video-model-recommended">推荐</span>
          </span>
        </label>
        <p class="video-model-description">{{ item.description }}</p>
        <p class="video-model-size">{{ t('modelCache.downloadSize', {size: item.downloadSizeMb}) }}<template v-if="item.license"> · {{ item.license }}</template></p>
        <div class="video-model-card-footer">
          <div v-if="isDownloading(item.value)" class="video-model-progress">
            <DownloadProgress :progress="progress[item.value]" :label="isMigrating(item.value) ? t('video.sharedModel.moving') : t('video.aiDownloadingModel')" :data-video-model-progress="item.value" />
          </div>
          <span v-else class="video-model-availability" :class="{'is-ready': downloaded.includes(item.value)}" role="status">
            <Check v-if="downloaded.includes(item.value)" aria-hidden="true" />
            {{ !modelStateLoaded ? '读取中…' : sharedModels.includes(item.value) ? t('video.sharedModel.available') : downloaded.includes(item.value) ? '可离线使用' : '尚未下载' }}
          </span>
          <button v-if="downloaded.includes(item.value) && sharedModels.includes(item.value) && localModels.includes(item.value)" type="button" class="video-model-download-button video-model-remove" :disabled="!active || removing.includes(item.value)" :aria-label="t('video.sharedModel.removeLocalCopy')" :title="t('video.sharedModel.removeLocalCopy')" @click.stop="item.remove()"><component :is="removing.includes(item.value) ? Loading : Delete" :class="{'is-loading': removing.includes(item.value)}" aria-hidden="true" /></button>
          <button v-else-if="downloaded.includes(item.value) && localModels.includes(item.value) && sharedDirectory.configured && sharedDirectory.write === 'granted'" type="button" class="video-model-download-button" :disabled="!active || isMigrating(item.value) || sharedDirectoryBusy" :aria-label="t('video.sharedModel.moveToShared')" :title="t('video.sharedModel.moveToShared')" @click.stop="item.move()">
            <component :is="isMigrating(item.value) ? Loading : Download" :class="{'is-loading': isMigrating(item.value)}" aria-hidden="true" />
            {{ isMigrating(item.value) ? t('video.sharedModel.moving') : t('video.sharedModel.moveToShared') }}
          </button>
          <button v-else-if="downloaded.includes(item.value) && localModels.includes(item.value) && !sharedModels.includes(item.value)" type="button" class="video-model-download-button video-model-remove" :disabled="!active || removing.includes(item.value)" :aria-label="t('modelCache.removeNamed', {name: translateLegacy(item.label)})" :title="t('modelCache.removeNamed', {name: translateLegacy(item.label)})" @click.stop="item.remove()"><component :is="removing.includes(item.value) ? Loading : Delete" :class="{'is-loading': removing.includes(item.value)}" aria-hidden="true" /></button>
          <button v-else-if="!downloaded.includes(item.value)" type="button" class="video-model-download-button primary" :aria-label="t('video.modelDownloadAria', {model: translateLegacy(item.label)})" :disabled="!active || !modelStateLoaded || isDownloading(item.value) || !config.videoTranslationEnabled || !browserCapabilities.extensionDom || (sharedDirectory.configured && sharedDirectory.write !== 'granted')" @click.stop="item.download()">
            <component :is="isDownloading(item.value) ? Loading : Download" :class="{ 'is-loading': isDownloading(item.value) }" aria-hidden="true" />
            {{ isDownloading(item.value) ? '下载中…' : failedDownloads.includes(item.value) ? t('video.downloadRetry') : sharedDirectory.configured ? t('video.sharedModel.downloadToShared') : '下载模型' }}
          </button>
          <button v-if="isDownloading(item.value) && !isMigrating(item.value)" type="button" class="video-model-download-button" :data-video-model-cancel="item.value" :disabled="!active || cancelling.includes(item.value)" @click.stop="item.cancel()">
            {{ cancelling.includes(item.value) ? t('video.sharedModel.cancelling') : translateLegacy('取消') }}
          </button>
        </div>
      </article>
    </div>
    <div v-if="downloadError || modelReadError" class="video-model-error-row">
      <p class="video-model-error" role="alert">{{ downloadError || modelReadError }}</p>
      <button v-if="modelReadError && !downloadError" type="button" class="video-model-download-button" data-video-model-retry-state :disabled="!active || refreshingModelState" :onClick="retryModelStateAction">
        {{ refreshingModelState ? translateLegacy('读取中…') : translateLegacy('重试') }}
      </button>
    </div>
  </section>
  <section class="video-ai-shared-model-panel" data-video-ai-shared-models aria-labelledby="video-ai-shared-model-title">
    <div class="video-ai-shared-model-copy">
      <div class="video-ai-cache-heading">
        <h3 id="video-ai-shared-model-title">{{ t('video.sharedModel.title') }}</h3>
        <span v-if="sharedDirectory.supported" class="video-ai-cache-status" role="status">{{ sharedDirectoryLabel }}</span>
        <FieldHelp :content="t('video.sharedModel.helpContent')" :label="t('video.sharedModel.helpLabel')" />
      </div>
      <p v-if="!sharedDirectory.supported" class="video-ai-cache-status">{{ t('video.sharedModel.unsupportedNotice') }}</p>
      <p v-if="sharedDirectoryError" class="video-model-error" role="alert">{{ sharedDirectoryError }}</p>
    </div>
    <div v-if="sharedDirectory.supported" class="video-ai-shared-model-actions">
      <button type="button" class="video-model-download-button" :disabled="!active || sharedActionsBusy" :onClick="sharedDirectoryActions.choose">
        {{ sharedDirectory.configured ? t('video.sharedModel.reauthorizeOrChange') : t('video.sharedModel.chooseFolder') }}
      </button>
      <button v-if="sharedDirectory.configured" type="button" class="video-model-download-button" :disabled="!active || sharedActionsBusy" :onClick="sharedDirectoryActions.disconnect">
        {{ t('video.sharedModel.disconnect') }}
      </button>
    </div>
  </section>
  <section class="video-ai-cache-panel" data-video-ai-cache aria-labelledby="video-ai-cache-title">
    <div class="video-ai-cache-copy">
      <div class="video-ai-cache-heading">
        <h3 id="video-ai-cache-title">已识别视频缓存</h3>
        <span class="video-ai-cache-status" role="status">{{ cacheStats ? t('video.cacheCount', {count: cacheStats.entries}) : cacheError ? '读取失败' : '读取中…' }}</span>
        <FieldHelp :content="translateLegacy('最多保留 32 个视频、7 天；只保存字幕文字和时间，不保存音频')" :label="translateLegacy('视频字幕缓存说明')" />
      </div>
      <p v-if="cacheError" class="video-model-error" role="alert">{{ cacheError }}</p>
    </div>
    <button type="button" class="video-model-download-button video-ai-cache-clear" :disabled="!active || clearingCache || !cacheStats || cacheStats.entries === 0" :onClick="cacheActions.clear">
      <Delete aria-hidden="true" />{{ clearingCache ? '清除中…' : '清除缓存' }}
    </button>
  </section>
</template>

<script lang="ts" setup>
import {useUiI18n} from '@/src/ui/i18n';
import {computed, onMounted, onUnmounted, ref, watch} from 'vue';
import {useSettingsActionContext} from '../model/useSettingsActionContext';
import browser from 'webextension-polyfill';
import {Check, Delete, Download, Loading} from '@element-plus/icons-vue';
import {
  VIDEO_LOCAL_TRANSCRIPTION_MODELS,
  VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY,
  VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE,
  VIDEO_AI_SUBTITLE_CACHE_CLEAR_MESSAGE,
  VIDEO_AI_SUBTITLE_CACHE_STATS_MESSAGE,
  normalizeVideoLocalTranscriptionModels,
  VIDEO_LOCAL_TRANSCRIPTION_RECOMMENDED_MODEL,
  type VideoLocalTranscriptionModel,
} from '@/src/features/video-subtitle/domain/public';
import type {Config} from '@/src/core/config/model';
import {
  downloadProgressKey,
  normalizeDownloadProgress,
  videoModelDownloadId,
  type DownloadProgress as DownloadProgressValue,
} from '@/src/core/download/progress';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {watchDownloadProgress} from '@/src/platform/storage/downloadProgress';
import DownloadProgress from '@/src/ui/components/DownloadProgress.vue';
import FieldHelp from './components/FieldHelp.vue';
import {
  chooseSharedVideoAiDirectory,
  disconnectSharedVideoAiDirectory,
  getSharedVideoAiDirectoryStatus,
  supportsSharedVideoAiDirectory,
  type SharedVideoAiDirectoryStatus,
} from '@/src/features/video-subtitle/model-sharing/public';

const {t, translateLegacy} = useUiI18n();
const props = withDefaults(defineProps<{config: Config; active?: boolean; context?: unknown}>(), {active: true});
// 设置页会整体替换草稿；始终读取最新 prop，避免卡片继续编辑旧配置。
const config = computed(() => props.config);
// 同一草稿内切换识别方式也更换操作身份，旧控件和异步回包不能跨方式复活。
const {active, capture, revision} = useSettingsActionContext(() => props.active, () => [props.config, props.context, props.config.videoTranscriptionProvider]);
const providerControls = computed(() => {
  const current = capture(), target = props.config;
  const editable = () => current() && target.videoTranslationEnabled && browserCapabilities.extensionDom;
  const choose = (value: 'browser' | 'native-qwen') => {if (editable()) target.videoTranscriptionProvider = value;};
  // 直接绑定本次渲染的闭包，不用在触发时重新读取最新 computed 的 v-model 包装器。
  return {
    chooseBrowser: () => choose('browser'),
    chooseNative: () => choose('native-qwen'),
    inputEndpoint: (event: Event) => {
      if (editable() && target.videoTranscriptionProvider === 'native-qwen') target.videoNativeAsrBaseUrl = (event.target as HTMLInputElement).value;
    },
  };
});
const modelOptions = VIDEO_LOCAL_TRANSCRIPTION_MODELS;
const modelCopy: Record<VideoLocalTranscriptionModel, [string, string]> = {
  tiny: ['video.modelTinyName', 'video.modelTinyHint'],
  base: ['video.modelBaseName', 'video.modelBaseHint'],
  small: ['video.modelSmallName', 'video.modelSmallHint'],
  'sensevoice-small': ['video.modelSenseVoiceName', 'video.modelSenseVoiceHint'],
};
const modelCards = computed(() => {
  const current = capture(), target = props.config;
  return modelOptions.map(item => ({
    ...item,
    label: t(modelCopy[item.value][0]),
    description: t(modelCopy[item.value][1]),
    license: item.value === 'sensevoice-small' ? t('video.modelSenseVoiceLicense') : '',
    selection: computed({get: () => target.videoLocalModel, set: (value: VideoLocalTranscriptionModel) => selectModel(value, current, target)}),
    choose: () => selectModel(item.value, current, target),
    download: () => {
      selectModel(item.value, current, target);
      return download(item.value, current);
    },
    cancel: () => cancelDownload(item.value, current),
    remove: () => removeModel(item.value, current),
    move: () => moveToShared(item.value, current),
  }));
});
const cacheActions = computed(() => {
  const current = capture();
  return {clear: () => clearVideoAiCache(current)};
});
// 与播放器内的首次下载确认使用同一推荐，避免两处给出不同建议。
const recommendedModel = VIDEO_LOCAL_TRANSCRIPTION_RECOMMENDED_MODEL;
const downloaded = ref<VideoLocalTranscriptionModel[]>([]);
const localModels = ref<VideoLocalTranscriptionModel[]>([]);
const sharedModels = ref<VideoLocalTranscriptionModel[]>([]);
const modelStateLoaded = ref(false);
// 本页发起的请求与播放器里发起、仍在进行的下载都算“下载中”；后者只能从实时进度事件得知。
const downloading = ref<VideoLocalTranscriptionModel[]>([]);
const cancelling = ref<VideoLocalTranscriptionModel[]>([]);
const observedDownloads = ref<VideoLocalTranscriptionModel[]>([]);
const progress = ref<Partial<Record<VideoLocalTranscriptionModel, DownloadProgressValue>>>({});
const downloadError = ref('');
const failedDownloads = ref<VideoLocalTranscriptionModel[]>([]);
const migrating = ref<VideoLocalTranscriptionModel[]>([]);
const refreshingModelState = ref(false);
const MODEL_STATE_READ_TIMEOUT_MS = 12_000;
const CACHE_STATS_READ_TIMEOUT_MS = 10_000;
const MODEL_DOWNLOAD_TIMEOUT_MS = 645_000;
const SHARE_PERMISSION_ERROR = '共享模型目录需要重新授权，请在本地 AI 字幕设置中重新选择同一文件夹';
const sharedDirectory = ref<SharedVideoAiDirectoryStatus>({supported: supportsSharedVideoAiDirectory(), configured: false, read: 'unavailable', write: 'unavailable'});
const sharedDirectoryError = ref('');
const sharedDirectoryBusy = ref(false);
const sharedActionsBusy = computed(() => sharedDirectoryBusy.value || migrating.value.length > 0
  || downloading.value.length > 0 || observedDownloads.value.length > 0 || pendingDownloads.value.size > 0);
const sharedDirectoryActions = computed(() => {
  const current = capture();
  return {choose: () => chooseSharedDirectory(current), disconnect: () => disconnectSharedDirectory(current)};
});
let stopObserving: (() => void) | undefined;
const modelReadError = ref('');
const removing = ref<VideoLocalTranscriptionModel[]>([]);
const cacheStats = ref<{entries: number; bytes: number; maxEntries: number; ttlMs: number} | null>(null);
const cacheError = ref('');
const clearingCache = ref(false);
const mounted = ref(false);
// 记录已交给后台、尚未回包的各模型下载；视图停用不会取消这些任务。
const pendingDownloads = ref(new Set<VideoLocalTranscriptionModel>());
let modelGeneration = 0;
let cacheGeneration = 0;
let directoryGeneration = 0;

function selectModel(model: VideoLocalTranscriptionModel, current: () => boolean, target: Config): void {
  if (!current() || target.videoTranscriptionProvider === 'native-qwen' || !target.videoTranslationEnabled || !browserCapabilities.extensionDom) return;
  target.videoLocalModel = model;
}

function isDownloading(model: VideoLocalTranscriptionModel): boolean {
  return migrating.value.includes(model) || !downloaded.value.includes(model) && (downloading.value.includes(model) || observedDownloads.value.includes(model) || pendingDownloads.value.has(model));
}

function isMigrating(model: VideoLocalTranscriptionModel): boolean {
  return migrating.value.includes(model);
}

const sharedDirectoryLabel = computed(() => {
  if (!sharedDirectory.value.supported) return t('video.sharedModel.statusUnsupported');
  if (!sharedDirectory.value.configured) return t('video.sharedModel.statusUnconfigured');
  if (sharedDirectory.value.write === 'granted') return t('video.sharedModel.statusAuthorized');
  return t('video.sharedModel.statusNeedsReauth');
});

async function refreshSharedDirectory(): Promise<void> {
  if (sharedDirectoryBusy.value) return;
  const current = capture(), request = ++directoryGeneration;
  try {
    const status = await getSharedVideoAiDirectoryStatus();
    if (current() && request === directoryGeneration) {sharedDirectory.value = status; sharedDirectoryError.value = '';}
  }
  catch (error) {
    if (!current() || request !== directoryGeneration) return;
    sharedDirectory.value = {supported: supportsSharedVideoAiDirectory(), configured: false, read: 'unavailable', write: 'unavailable'};
    sharedDirectoryError.value = error instanceof Error ? translateLegacy(error.message) : translateLegacy('无法读取共享模型目录状态，请重试');
  }
}

function handleDownloadProgress(id: string, next: DownloadProgressValue | undefined): void {
  const model = modelOptions.find(item => videoModelDownloadId(item.value) === id)!.value;
  progress.value = {...progress.value, [model]: next};
  if (next) {
    if (!observedDownloads.value.includes(model)) observedDownloads.value = [...observedDownloads.value, model];
    return;
  }
  // 结束事件不说明成败；不是本页发起的下载需要重新读取已下载列表。
  const external = observedDownloads.value.includes(model) && !downloading.value.includes(model) && !migrating.value.includes(model);
  observedDownloads.value = observedDownloads.value.filter(item => item !== model);
  if (external) void refresh();
}

const retryModelStateAction = computed(() => {
  const current = capture();
  return () => {
    if (!current()) return;
    modelReadError.value = '';
    void refresh(true);
  };
});

const activeTimers = new Set<ReturnType<typeof setTimeout>>();

function clearActiveTimers(): void {
  for (const timer of activeTimers) clearTimeout(timer);
  activeTimers.clear();
}

function sendWithTimeout<T>(message: Record<string, unknown>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  let pending: Promise<T>;
  try {
    pending = browser.runtime.sendMessage(message) as Promise<T>;
  } catch (error) {
    return Promise.reject(error);
  }
  void pending.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const raced = Promise.race([
    pending,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (timer !== undefined) activeTimers.delete(timer);
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      activeTimers.add(timer);
    }),
  ]);
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      activeTimers.delete(timer);
    }
  };
  void raced.then(clear, clear);
  return raced;
}

function formatModelReadError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (/超时|timeout/iu.test(raw)) return '无法读取模型缓存（读取超时），请重试';
  if (raw.includes('不支持本地模型缓存')) return '当前浏览器不支持本地模型缓存';
  if (/无法读取模型缓存/u.test(raw) && !/https?:\/\/|huggingface|hf-mirror|modelscope/iu.test(raw)) return raw;
  return '无法读取模型缓存，请重试';
}

function formatModelDownloadError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (raw === SHARE_PERMISSION_ERROR) return translateLegacy(SHARE_PERMISSION_ERROR);
  if (/模型存储空间不足|QuotaExceeded/iu.test(raw)) return translateLegacy('模型存储空间不足，请清理缓存后重试');
  if (/模型下载超过总等待时限/u.test(raw)) return translateLegacy('模型下载超时，请检查网络后重试');
  if (/模型下载已取消/u.test(raw)) return translateLegacy('模型下载已取消');
  if (/正在清除模型/u.test(raw)) return translateLegacy('正在清除模型，请稍后重试');
  if (/无法创建 Offscreen 文档|Offscreen/iu.test(raw)) return translateLegacy('本地模型运行时启动失败，请重试');
  if (/当前浏览器不支持/u.test(raw)) return translateLegacy(raw);
  return translateLegacy('模型下载失败，请检查网络后重试');
}

async function refresh(force = false): Promise<void> {
  const current = capture();
  if (!current() || props.config.videoTranscriptionProvider === 'native-qwen' || !force && (downloading.value.length || migrating.value.length || removing.value.length)) return;
  const request = ++modelGeneration;
  refreshingModelState.value = true;
  let timedOut = false;
  const timer = setTimeout(() => {
    activeTimers.delete(timer);
    timedOut = true;
    if (current() && request === modelGeneration) {
      modelReadError.value = '无法读取模型缓存（读取超时），请重试';
      refreshingModelState.value = false;
      modelStateLoaded.value = true;
    }
  }, MODEL_STATE_READ_TIMEOUT_MS);
  activeTimers.add(timer);
  try {
    const response = await browser.runtime.sendMessage({type: VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE}) as {success?: boolean; models?: unknown; localModels?: unknown; sharedModels?: unknown; error?: string} | undefined;
    if (timedOut || !current() || request !== modelGeneration) return;
    if (response?.success !== true || !Array.isArray(response.models)) {
      throw new Error(typeof response?.error === 'string' && response.error.trim() ? response.error : '无法读取模型缓存，请重试');
    }
    downloaded.value = normalizeVideoLocalTranscriptionModels(response.models);
    sharedModels.value = normalizeVideoLocalTranscriptionModels(response.sharedModels);
    localModels.value = Array.isArray(response.localModels)
      ? normalizeVideoLocalTranscriptionModels(response.localModels)
      : downloaded.value.filter(model => !sharedModels.value.includes(model));
    modelReadError.value = '';
  } catch (error) {
    if (!timedOut && current() && request === modelGeneration) {
      modelReadError.value = formatModelReadError(error);
    }
  } finally {
    clearTimeout(timer);
    activeTimers.delete(timer);
    if (!timedOut && current() && request === modelGeneration) {
      refreshingModelState.value = false;
      modelStateLoaded.value = true;
    }
  }
}

let activeDownloadsGeneration = 0;

/** 仅当本地存储存在进度键时才向后台复核离屏活动下载，避免把上次崩溃残留的旧键误判为下载中。 */
async function syncActiveDownloads(): Promise<void> {
  const current = capture();
  if (!current() || props.config.videoTranscriptionProvider === 'native-qwen' || !browserCapabilities.extensionDom) return;
  const getLocal = (browser.storage?.local as {get?: (keys: string[]) => Promise<Record<string, unknown>>} | undefined)?.get;
  if (typeof getLocal !== 'function') return;
  const request = ++activeDownloadsGeneration;
  try {
    const keys = modelOptions.map(item => downloadProgressKey(videoModelDownloadId(item.value)));
    const stored = await getLocal.call(browser.storage.local, keys);
    if (!current() || request !== activeDownloadsGeneration) return;
    const hasProgressKey = keys.some(key => stored && stored[key] !== undefined);
    if (!hasProgressKey) return;
    const response = await sendWithTimeout<{
      success?: boolean;
      downloads?: Array<{model?: unknown; progress?: unknown}>;
    } | undefined>(
      {type: 'fluentReadGetActiveLocalVideoModelDownloads'},
      3_000,
      'active-download-sync-timeout',
    );
    if (!current() || request !== activeDownloadsGeneration) return;
    if (response?.success !== true || !Array.isArray(response.downloads)) return;
    const nextObserved = new Set(observedDownloads.value);
    const nextProgress = {...progress.value};
    for (const entry of response.downloads) {
      const model = modelOptions.find(item => item.value === entry?.model)?.value;
      if (!model || downloaded.value.includes(model)) continue;
      nextObserved.add(model);
      const parsed = normalizeDownloadProgress(entry.progress)
        ?? normalizeDownloadProgress(stored[downloadProgressKey(videoModelDownloadId(model))]);
      if (parsed) nextProgress[model] = parsed;
    }
    observedDownloads.value = [...nextObserved];
    progress.value = nextProgress;
  } catch {
    // 复核失败不影响后续实时 storage.onChanged 事件与手动下载。
  }
}

async function cancelDownload(model: VideoLocalTranscriptionModel, current = capture()): Promise<void> {
  if (!current() || !isDownloading(model) || isMigrating(model) || cancelling.value.includes(model)) return;
  cancelling.value = [...cancelling.value, model];
  try {
    await sendWithTimeout(
      {type: 'fluentReadCancelLocalVideoModelPrepare', model},
      5_000,
      '取消下载超时',
    ).catch(() => undefined);
  } finally {
    if (current()) {
      cancelling.value = cancelling.value.filter(item => item !== model);
    }
  }
}

async function download(model: VideoLocalTranscriptionModel, current = capture()): Promise<void> {
  if (!current() || props.config.videoTranscriptionProvider === 'native-qwen') return;
  if (!browserCapabilities.extensionDom) {
    downloadError.value = '当前浏览器不支持本地 AI 字幕';
    return;
  }
  if (pendingDownloads.value.has(model) || downloaded.value.includes(model) || isDownloading(model)) return;
  modelGeneration++;
  downloadError.value = '';
  failedDownloads.value = failedDownloads.value.filter(item => item !== model);
  progress.value = {...progress.value, [model]: undefined};
  downloading.value = [...downloading.value, model];
  pendingDownloads.value.add(model);
  try {
    const response = await sendWithTimeout<{success?: boolean; models?: unknown; error?: string} | undefined>(
      {type: 'fluentReadPrepareLocalVideoModel', model, preference: 'auto'},
      MODEL_DOWNLOAD_TIMEOUT_MS,
      '模型下载超过总等待时限',
    );
    if (!current()) return;
    if (!response?.success) throw new Error(response?.error || '模型下载失败');
  } catch (error) {
    if (current()) {
      failedDownloads.value = [...failedDownloads.value, model];
      downloadError.value = formatModelDownloadError(error);
    }
  } finally {
    pendingDownloads.value.delete(model);
    if (current()) {
      downloading.value = downloading.value.filter(item => item !== model);
      cancelling.value = cancelling.value.filter(item => item !== model);
      observedDownloads.value = observedDownloads.value.filter(item => item !== model);
    }
    // 命令结算后新视图独立重读权威状态，不移交旧回包或错误。
    if (active.value) await refresh();
  }
}

async function moveToShared(model: VideoLocalTranscriptionModel, current = capture()): Promise<void> {
  if (!current() || !localModels.value.includes(model) || !sharedDirectory.value.configured
    || sharedDirectory.value.write !== 'granted' || migrating.value.includes(model)) return;
  downloadError.value = '';
  migrating.value = [...migrating.value, model];
  progress.value = {...progress.value, [model]: undefined};
  try {
    const response = await browser.runtime.sendMessage({type: 'fluentReadMoveLocalVideoModelToShared', model}) as {success?: boolean; error?: string} | undefined;
    if (!current()) return;
    if (!response?.success) throw new Error(response?.error || '模型迁移失败，请重试');
  } catch (error) {
    if (current()) downloadError.value = error instanceof Error ? translateLegacy(error.message) : translateLegacy('模型迁移失败，请重试');
  } finally {
    if (current()) {
      migrating.value = migrating.value.filter(item => item !== model);
      await refresh();
    }
  }
}

async function chooseSharedDirectory(current = capture()): Promise<void> {
  if (!current() || sharedActionsBusy.value) return;
  directoryGeneration++;
  sharedDirectoryBusy.value = true;
  sharedDirectoryError.value = '';
  downloadError.value = '';
  try {
    const status = await chooseSharedVideoAiDirectory();
    if (current()) {sharedDirectory.value = status; await refresh(true);}
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    if (current()) sharedDirectoryError.value = error instanceof Error
      ? translateLegacy(error.message)
      : translateLegacy('无法打开共享模型目录，请重试');
  } finally {
    if (current()) sharedDirectoryBusy.value = false;
  }
}

async function disconnectSharedDirectory(current = capture()): Promise<void> {
  if (!current() || sharedActionsBusy.value || !sharedDirectory.value.configured) return;
  directoryGeneration++;
  sharedDirectoryBusy.value = true;
  sharedDirectoryError.value = '';
  try {
    await disconnectSharedVideoAiDirectory();
    const status = await getSharedVideoAiDirectoryStatus();
    if (current()) {sharedDirectory.value = status; await refresh(true);}
  } catch (error) {
    if (current()) sharedDirectoryError.value = error instanceof Error
      ? translateLegacy(error.message)
      : translateLegacy('无法断开共享模型目录，请重试');
  } finally {
    if (current()) sharedDirectoryBusy.value = false;
  }
}

async function removeModel(model: VideoLocalTranscriptionModel, current = capture()): Promise<void> {
  if (!current() || props.config.videoTranscriptionProvider === 'native-qwen' || removing.value.includes(model)) return;
  modelGeneration++;
  removing.value.push(model);
  downloadError.value = '';
  failedDownloads.value = failedDownloads.value.filter(item => item !== model);
  try {
    const response = await browser.runtime.sendMessage({type: 'fluentReadRemoveLocalVideoModel', model}) as {success?: boolean; error?: string; models?: unknown} | undefined;
    if (!current()) return;
    if (!response?.success) throw new Error(response?.error || t('modelCache.removeFailed'));
  } catch (error) { if (current()) downloadError.value = error instanceof Error ? translateLegacy(error.message) : t('modelCache.removeFailed'); }
  finally {
    if (current()) {
      removing.value = removing.value.filter(item => item !== model);
      await refresh();
    }
  }
}

async function refreshCacheStats(): Promise<void> {
  const current = capture();
  const request = ++cacheGeneration;
  try {
    const response = await sendWithTimeout<{success?: boolean; stats?: typeof cacheStats.value} | undefined>(
      {type: VIDEO_AI_SUBTITLE_CACHE_STATS_MESSAGE},
      CACHE_STATS_READ_TIMEOUT_MS,
      '无法读取已识别字幕缓存，请重试',
    );
    if (!current() || request !== cacheGeneration) return;
    if (!response?.success || !response.stats) throw new Error('无法读取已识别字幕缓存，请重试');
    cacheStats.value = response.stats;
    cacheError.value = '';
  } catch (error) {
    if (current() && request === cacheGeneration) cacheError.value = error instanceof Error ? error.message : '无法读取已识别字幕缓存，请重试';
  }
}

async function clearVideoAiCache(current = capture()): Promise<void> {
  if (!current() || clearingCache.value) return;
  cacheGeneration++;
  clearingCache.value = true;
  cacheError.value = '';
  try {
    const response = await browser.runtime.sendMessage({type: VIDEO_AI_SUBTITLE_CACHE_CLEAR_MESSAGE}) as {success?: boolean; error?: string} | undefined;
    if (!current()) return;
    if (!response?.success) throw new Error(response?.error || '清除已识别字幕失败');
    await refreshCacheStats();
  } catch (error) {
    if (current()) cacheError.value = error instanceof Error ? error.message : '清除已识别字幕失败，请重试';
  } finally {
    if (current()) clearingCache.value = false;
  }
}

watch(() => [mounted.value, revision.value], () => {
  stopObserving?.();
  stopObserving = undefined;
  clearActiveTimers();
  modelGeneration++;
  cacheGeneration++;
  directoryGeneration++;
  activeDownloadsGeneration++;
  sharedDirectoryBusy.value = false;
  downloading.value = [];
  cancelling.value = [];
  removing.value = [];
  observedDownloads.value = [];
  progress.value = {};
  downloadError.value = '';
  failedDownloads.value = [];
  migrating.value = [];
  modelReadError.value = '';
  refreshingModelState.value = false;
  modelStateLoaded.value = false;
  clearingCache.value = false;
  cacheError.value = '';
  if (!mounted.value || !active.value) return;
  const current = capture();
  const handleStorageChange = (changes: Record<string, browser.Storage.StorageChange>, areaName: string) => {
    if (current() && areaName === 'local' && changes[VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY]) void refresh();
  };
  // 回到设置时重新核对模型文件与字幕统计；Cache Storage 丢失文件不会触发 storage.onChanged。
  // 合并同一次切回标签页同时触发的 visibilitychange 与 focus，避免双倍 IPC 轮询。
  let lastVisibleRefreshAt = -Infinity;
  let lastVisibleRefreshType = '';
  const refreshVisibleCacheStats = (event?: Event) => {
    if (!current() || clearingCache.value || document.visibilityState === 'hidden') return;
    const now = Date.now();
    const type = event?.type || '';
    if (type && lastVisibleRefreshType && type !== lastVisibleRefreshType && now - lastVisibleRefreshAt < 300) return;
    lastVisibleRefreshAt = now;
    lastVisibleRefreshType = type;
    void refresh();
    void syncActiveDownloads();
    void refreshSharedDirectory();
    void refreshCacheStats();
  };
  browser.storage.onChanged.addListener(handleStorageChange);
  const stopProgress = watchDownloadProgress(modelOptions.map(item => videoModelDownloadId(item.value)), (id, next) => {
    if (current()) handleDownloadProgress(id, next);
  });
  document.addEventListener('visibilitychange', refreshVisibleCacheStats);
  window.addEventListener('focus', refreshVisibleCacheStats);
  stopObserving = () => {
    browser.storage.onChanged.removeListener(handleStorageChange);
    stopProgress();
    document.removeEventListener('visibilitychange', refreshVisibleCacheStats);
    window.removeEventListener('focus', refreshVisibleCacheStats);
  };
  void refresh(true);
  void syncActiveDownloads();
  void refreshSharedDirectory();
  void refreshCacheStats();
}, {flush: 'sync'});
onMounted(() => {mounted.value = true;});
onUnmounted(() => {
  mounted.value = false;
  stopObserving?.();
  stopObserving = undefined;
  clearActiveTimers();
});
</script>

<style scoped>
.video-model-management { display: grid; gap: 16px; padding: 20px; border-top: 1px solid var(--line); }
.video-model-download-heading, .video-model-title, .video-model-card-heading, .video-model-card-footer, .video-ai-cache-heading { display: flex; align-items: center; gap: 8px; min-width: 0; }
.video-model-download-heading, .video-model-card-footer { justify-content: space-between; }
h3 { margin: 0; color: var(--ink); font-size: 13px; font-weight: 550; line-height: 1.5; }
.video-model-title { gap: 2px; }
.video-model-status { margin: 4px 0 0; color: var(--muted); font-size: 12px; line-height: 1.55; }
svg { width: 15px; height: 15px; flex: none; }
.video-model-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 12px; }
.video-model-card { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); transition: border-color 150ms ease, background 150ms ease; }
.video-model-card:not(.disabled) { cursor: pointer; }
.video-asr-provider { display: grid; gap: 10px; min-width: 0; margin: 0; padding: 0; border: 0; font-size: 12px; }
.video-asr-provider > legend { padding: 0; margin-bottom: 6px; color: var(--ink); font-size: 12px; font-weight: 600; }
.video-asr-provider-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.video-asr-provider-options > label { display: flex; align-items: center; gap: 8px; padding: 9px 12px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); color: var(--ink); cursor: pointer; font-weight: 550; }
.video-asr-provider-options > label.selected { border-color: var(--brand); color: var(--brand-strong); background: var(--brand-soft); }
.video-asr-provider-options input { accent-color: var(--brand); margin: 0; }
.video-native-asr-settings { display: grid; gap: 8px; overflow-wrap: anywhere; }
.video-native-asr-settings label { display: grid; gap: 6px; }
.video-native-asr-settings input { width: 100%; min-width: 0; box-sizing: border-box; padding: 8px; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; }
.video-native-asr-settings p { margin: 0; color: var(--muted); line-height: 1.6; }
.video-model-card:not(.disabled):hover { border-color: var(--brand); }
.video-model-card.selected { border-color: var(--brand); background: color-mix(in srgb, var(--brand-soft) 24%, var(--surface)); }
.video-model-card:focus-within { outline: 2px solid var(--brand); outline-offset: 3px; }
.video-model-choice { display: flex; align-items: center; gap: 9px; min-width: 0; cursor: inherit; }
.video-model-choice input { width: 16px; height: 16px; flex: none; margin: 0; accent-color: var(--brand); cursor: inherit; }
.video-model-choice input:focus-visible { outline: none; }
.video-model-card-heading { flex-wrap: wrap; gap: 8px; }
.video-model-card-heading strong { color: var(--ink); font-size: 13px; font-weight: 600; line-height: 1.5; overflow-wrap: anywhere; }
.video-model-recommended { padding: 2px 6px; border-radius: 5px; color: var(--brand-strong); background: var(--brand-soft); font-size: 11px; line-height: 1.5; white-space: nowrap; }
.video-model-description { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.55; }
.video-model-size { margin: 0; color: var(--muted); font-size: 11px; line-height: 1.5; }
.video-model-card-footer { flex-wrap: wrap; gap: 10px; margin-top: auto; padding-top: 4px; }
.video-model-availability { display: inline-flex; align-items: center; gap: 5px; color: var(--muted); font-size: 11px; line-height: 1.5; }
.video-model-availability.is-ready { color: var(--el-color-success); }
.video-model-progress { flex: 1 1 140px; min-width: 0; }
.video-model-download-button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; flex: none; min-height: 32px; padding: 6px 10px; border: 1px solid var(--line); border-radius: 7px; color: var(--ink); background: var(--surface); font: inherit; font-size: 12px; font-weight: 550; cursor: pointer; transition: background 150ms ease, border-color 150ms ease; }
.video-model-download-button:hover:not(:disabled) { color: var(--brand-strong); border-color: var(--brand); background: var(--brand-soft); }
.video-model-download-button.primary { border-color: var(--brand); color: var(--brand-strong); background: var(--brand-soft); }
.video-model-download-button:focus-visible { outline: 2px solid var(--brand); outline-offset: 3px; }
.video-model-download-button:disabled { color: var(--muted); border-color: var(--line); background: var(--surface-soft); opacity: .65; cursor: default; }
.video-model-remove { width: 32px; padding: 0; border-color: transparent; color: var(--muted); background: transparent; }
.video-model-error-row { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.video-model-error, .capability-warning { margin: 0; color: var(--el-color-danger); font-size: 12px; line-height: 1.55; }
.video-ai-cache-panel { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px 20px; padding: 16px 20px; border-top: 1px solid var(--line); }
.video-ai-shared-model-panel { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px 20px; padding: 16px 20px; border-top: 1px solid var(--line); }
.video-ai-shared-model-copy { display: grid; gap: 6px; min-width: 0; flex: 1 1 240px; }
.video-ai-shared-model-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.video-ai-shared-model-copy p { margin: 0; }
.video-ai-cache-copy { display: grid; gap: 6px; min-width: 0; flex: 1 1 200px; }
.video-ai-cache-heading { flex-wrap: wrap; gap: 6px; }
.video-ai-cache-status { color: var(--muted); font-size: 11px; line-height: 1.5; }
.is-loading { animation: video-model-spin 1s linear infinite; }
@keyframes video-model-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .is-loading { animation: none; } .video-model-card, .video-model-download-button { transition: none; } }
@media (max-width: 700px) { .video-model-management { padding: 16px 12px; } .video-ai-cache-panel, .video-ai-shared-model-panel { padding: 14px 12px; } }
@media (max-width: 480px) { .video-model-card { padding: 14px; } }
</style>
