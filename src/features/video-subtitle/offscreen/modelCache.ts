/**
 * @file src/features/video-subtitle/offscreen/modelCache.ts
 * 文件职责：维护 Transformers.js Whisper 模型文件地址、浏览器缓存与可选的共享目录缓存。
 * 主要内容：按固定版本及完整精度清单核对本地和共享模型，优先从共享目录复用，允许把本地完整模型迁移过去；网络下载前通过 hasSufficientStorage 校验存储余量，支持外部 AbortSignal 主动取消并继续流式接收、有界回退与发布真实字节进度。
 * 模块边界：只处理模型文件缓存，不创建 Worker、不初始化 ONNX session，也不参与后台 owner 生命周期。
 */
import {hasSufficientStorage} from '@/src/core/edge-ai/storageBudget';
import {createModelDownloadSessionMemory, withModelDownload, type ModelSourcePreference} from '@/src/platform/http/modelDownloads';
import {createDownloadProgressTracker, type DownloadProgress} from '@/src/core/download/progress';
import {
  getVideoLocalTranscriptionDownloadBytes,
  getVideoLocalTranscriptionModelId,
  normalizeVideoLocalTranscriptionModel,
  normalizeVideoLocalTranscriptionModels,
  VIDEO_LOCAL_TRANSCRIPTION_MODELS,
  type VideoLocalTranscriptionModel,
} from '@/src/features/video-subtitle/transcription';
import {
  VIDEO_AI_FP16_MODEL_FILES,
  VIDEO_AI_FP32_FP16_MODEL_FILES,
  VIDEO_AI_MODEL_REVISION,
  VIDEO_AI_Q4_MODEL_FILES,
  VIDEO_AI_Q8_MODEL_FILES,
  VIDEO_AI_SENSEVOICE_MODEL_FILES,
  VIDEO_AI_SENSEVOICE_MODEL_REVISION,
  VIDEO_AI_SMALL_MODEL_FILES,
  getVideoAiModelFileSets,
  type VideoAiModelFile,
} from '@/src/features/video-subtitle/modelFiles';
import {
  createSharedVideoAiModelCache,
  isSharedVideoAiDirectoryPermissionError,
  readSharedVideoAiModels,
  sharedModelFileUrl,
  type VideoAiModelCache,
  type SharedVideoAiModelCache,
} from '@/src/features/video-subtitle/sharedModelDirectory';

export {
  VIDEO_AI_FP16_MODEL_FILES,
  VIDEO_AI_FP32_FP16_MODEL_FILES,
  VIDEO_AI_MODEL_REVISION,
  VIDEO_AI_Q4_MODEL_FILES,
  VIDEO_AI_Q8_MODEL_FILES,
  VIDEO_AI_SENSEVOICE_MODEL_FILES,
  VIDEO_AI_SENSEVOICE_MODEL_REVISION,
  VIDEO_AI_SMALL_MODEL_FILES,
};

export const VIDEO_AI_MODEL_REMOTE_HOST = 'https://modelscope.cn/models/';
export const VIDEO_AI_MODEL_REMOTE_PATH_TEMPLATE = '{model}/resolve/{revision}/';
export const VIDEO_AI_SENSEVOICE_REMOTE_HOST = 'https://huggingface.co/';

const TRANSFORMERS_CACHE_NAME = 'transformers-cache';
const MODEL_FILE_DOWNLOAD_TIMEOUT_MS = 120_000;
const LOCAL_CACHE_STATE_TIMEOUT_MS = 8_000;
const LOCAL_CACHE_OPEN_TIMEOUT_MS = 10_000;
const SHARED_CACHE_STATE_TIMEOUT_MS = 4_000;
const STORAGE_ESTIMATE_TIMEOUT_MS = 3_000;

function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  const pending = operation();
  void pending.catch(() => undefined);
  let timer!: ReturnType<typeof setTimeout>;
  const raced = Promise.race([
    pending,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(timeoutMessage);
        error.name = 'TimeoutError';
        reject(error);
      }, timeoutMs);
    }),
  ]);
  const clear = () => clearTimeout(timer);
  void raced.then(clear, clear);
  return raced;
}

export function getVideoAiModelFileUrl(model: unknown, file: string): string {
  const normalized = normalizeVideoLocalTranscriptionModel(model);
  const modelId = getVideoLocalTranscriptionModelId(normalized);
  if (normalized === 'sensevoice-small') {
    return `${VIDEO_AI_SENSEVOICE_REMOTE_HOST}${modelId}/resolve/${VIDEO_AI_SENSEVOICE_MODEL_REVISION}/${file}`;
  }
  return `${VIDEO_AI_MODEL_REMOTE_HOST}${modelId}/resolve/${VIDEO_AI_MODEL_REVISION}/${file}`;
}

interface ResolvedVideoAiModelCache {
  cache: VideoAiModelCache;
  localCache: Cache;
  sharedCache?: SharedVideoAiModelCache;
}

/** Transformers.js 使用共享目录优先、扩展 CacheStorage 兜底的同一缓存接口。 */
export async function createVideoAiModelCache(): Promise<ResolvedVideoAiModelCache> {
  if (typeof caches === 'undefined') throw new Error('当前浏览器不支持本地模型缓存');
  const localCache = await withTimeout(
    () => caches.open(TRANSFORMERS_CACHE_NAME),
    LOCAL_CACHE_OPEN_TIMEOUT_MS,
    '打开本地模型缓存超时，请重试',
  );
  let sharedCache: SharedVideoAiModelCache | undefined;
  try {
    sharedCache = await withTimeout(
      () => createSharedVideoAiModelCache(),
      SHARED_CACHE_STATE_TIMEOUT_MS,
      '读取共享模型目录授权超时',
    );
  } catch (error) {
    // 共享目录 IndexedDB 阻塞、超时或受损不能阻塞本地缓存下载与识别；回退浏览器内缓存。
    console.warn('[FluentRead] 无法连接共享模型目录，已回退使用浏览器内模型缓存', error);
    sharedCache = undefined;
  }
  if (!sharedCache) return {cache: localCache, localCache};
  return {
    localCache,
    sharedCache,
    cache: {
      match: async request => {
        try {
          const shared = await sharedCache.match(request);
          if (shared) return shared;
        } catch (error) {
          if (!isSharedVideoAiDirectoryPermissionError(error)) throw error;
        }
        return localCache.match(request);
      },
      put: (request, response) => sharedCache.put(request, response),
      putWithProgress: (request, response, onProgress) => sharedCache.putWithProgress(request, response, onProgress),
    },
  };
}

/**
 * 下载登记只代表过去成功；可用状态还需同一精度清单的全部精确缓存键。
 * Tiny/Base 保留实际 Worker 支持的完整 q4 或 q8，Small 仅 FP32 encoder/q4 decoder。
 * 后台可直接读取同扩展 origin 的 Request 元数据，不读取模型响应体、
 * 不创建缺失缓存，也不删除登记或 q8 回退文件，避免与进行中的下载竞态。
 * 共享目录的 IndexedDB/文件系统异常独立隔离，不影响本机缓存状态返回。
 */
export async function readCachedVideoAiModelState(receipts: unknown): Promise<{
  models: VideoLocalTranscriptionModel[];
  localModels: VideoLocalTranscriptionModel[];
  sharedModels: VideoLocalTranscriptionModel[];
}> {
  const models = normalizeVideoLocalTranscriptionModels(receipts);
  if (typeof caches === 'undefined') {
    if (models.length) throw new Error('当前浏览器不支持本地模型缓存');
    return {models: [], localModels: [], sharedModels: []};
  }
  let localModels: VideoLocalTranscriptionModel[] = [];
  let sharedModels: VideoLocalTranscriptionModel[] = [];
  try {
    if (models.length) {
      localModels = await new Promise<VideoLocalTranscriptionModel[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          const error = new Error('读取本地模型缓存超时');
          error.name = 'TimeoutError';
          reject(error);
        }, LOCAL_CACHE_STATE_TIMEOUT_MS);
        const finish = (callback: () => void) => {
          clearTimeout(timer);
          callback();
        };
        void (async () => {
          if (!await caches.has(TRANSFORMERS_CACHE_NAME)) {
            finish(() => resolve([]));
            return;
          }
          const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
          const candidateUrls = new Set<string>();
          for (const model of models) {
            for (const files of getVideoAiModelFileSets(model)) {
              for (const file of files) candidateUrls.add(getVideoAiModelFileUrl(model, file));
            }
          }
          const urlList = [...candidateUrls];
          const matches = await Promise.all(urlList.map(url => cache.match(url)));
          const urls = new Set<string>();
          for (let index = 0; index < urlList.length; index += 1) {
            const response = matches[index];
            if (!response) continue;
            void response.body?.cancel?.().catch(() => undefined);
            urls.add(urlList[index]!);
          }
          finish(() => resolve(models.filter(model => {
            const complete = (files: readonly string[]) => files.every(file => urls.has(getVideoAiModelFileUrl(model, file)));
            return getVideoAiModelFileSets(model).some(complete);
          })));
        })().catch(error => finish(() => reject(error)));
      });
    }
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new Error(timedOut ? '无法读取模型缓存（读取超时），请重试' : '无法读取模型缓存，请重试', {cause: error});
  }
  if (typeof indexedDB !== 'undefined') {
    try {
      sharedModels = await withTimeout(
        async () => readSharedVideoAiModels(await createSharedVideoAiModelCache()),
        SHARED_CACHE_STATE_TIMEOUT_MS,
        '读取共享模型目录超时',
      );
    } catch (error) {
      console.warn('[FluentRead] 读取共享视频模型状态失败，已回退仅返回本机缓存状态', error);
      sharedModels = [];
    }
  }
  return {models: [...new Set([...localModels, ...sharedModels])], localModels, sharedModels};
}

export interface VideoAiModelDownloadOptions {
  readonly preference?: ModelSourcePreference;
  readonly customMirrorUrl?: string;
  readonly signal?: AbortSignal;
}

/**
 * 顺序下载并写入 Transformers.js 使用的同一个 Cache Storage。cache.put 会
 * 直接消费 Response，不在 JS 堆中再构造一份几十 MB 的 ONNX ArrayBuffer。
 */
export async function cacheVideoAiModelFiles(
  model: unknown,
  dtype: 'q4' | 'q8' | 'fp16' = 'q8',
  onProgress?: (progress: DownloadProgress) => void,
  options: VideoAiModelDownloadOptions = {},
): Promise<void> {
  const normalizedModel = normalizeVideoLocalTranscriptionModel(model);
  if (options.signal?.aborted) throw new DOMException('模型下载已取消', 'AbortError');
  const resolved = await createVideoAiModelCache();
  const cache = resolved.cache;

  const isSenseVoice = normalizedModel === 'sensevoice-small';
  const files = isSenseVoice
    ? VIDEO_AI_SENSEVOICE_MODEL_FILES
    : dtype === 'fp16'
      ? (normalizedModel === 'small' ? VIDEO_AI_SMALL_MODEL_FILES : VIDEO_AI_FP32_FP16_MODEL_FILES)
      : dtype === 'q8'
        ? VIDEO_AI_Q8_MODEL_FILES
        : normalizedModel === 'small'
          ? VIDEO_AI_SMALL_MODEL_FILES
          : VIDEO_AI_Q4_MODEL_FILES;
  // q8 与 fp16 没有固定预计总量，各文件报出大小后给出精确合计；q4 与 SenseVoice 使用预估总量。
  const tracker = createDownloadProgressTracker(
    files.length,
    isSenseVoice || dtype === 'q4' ? getVideoLocalTranscriptionDownloadBytes(normalizedModel) : 0,
    progress => onProgress?.(progress),
  );
  const sessionMemory = createModelDownloadSessionMemory();
  // 所有模型允许慢速持续接收，但全部来源与文件共用十分钟总准备预算。
  const controller = new AbortController();
  let externallyAborted = false;
  const onExternalAbort = () => {
    externallyAborted = true;
    controller.abort();
  };
  options.signal?.addEventListener('abort', onExternalAbort, {once: true});
  let totalTimedOut = false;
  const totalTimeout = setTimeout(() => { totalTimedOut = true; controller.abort(); }, 600_000);
  const MODEL_DOWNLOAD_CONCURRENCY = 3;
  let checkedStorageBudget = false;
  let storageBudgetPromise: Promise<void> | undefined;
  let verifiedSharedWritable = false;
  let ensureSharedWritablePromise: Promise<void> | undefined;
  let sharedDirectoryError: Error | undefined;
  let hasError = false;
  let nextIndex = 0;

  const ensureStorageBudget = async (): Promise<void> => {
    if (resolved.sharedCache || checkedStorageBudget) return;
    storageBudgetPromise ??= (async () => {
      checkedStorageBudget = true;
      const estimate = typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function'
        ? await withTimeout(
          () => navigator.storage.estimate(),
          STORAGE_ESTIMATE_TIMEOUT_MS,
          '检查浏览器存储配额超时',
        ).catch(() => undefined)
        : undefined;
      if (!hasSufficientStorage(estimate, getVideoLocalTranscriptionDownloadBytes(normalizedModel))) {
        throw new DOMException('模型存储空间不足', 'QuotaExceededError');
      }
    })();
    await storageBudgetPromise;
  };

  const ensureWritableOnce = async (): Promise<void> => {
    if (!resolved.sharedCache || verifiedSharedWritable) return;
    ensureSharedWritablePromise ??= (async () => {
      await resolved.sharedCache!.ensureWritable?.();
      verifiedSharedWritable = true;
    })();
    await ensureSharedWritablePromise;
  };

  const downloadOneFile = async (file: string): Promise<void> => {
    if (externallyAborted || options.signal?.aborted) throw new DOMException('模型下载已取消', 'AbortError');
    const url = getVideoAiModelFileUrl(model, file);
    const progress = tracker.file();
    if (resolved.sharedCache) {
      const shared = await resolved.sharedCache.match(url);
      if (shared) {
        try {
          await verifySharedModelResponse(shared);
          progress.cached(Number(shared.headers.get('Content-Length')));
          return;
        } catch {
          // 损坏文件的校验记录已失效；优先用本机副本修复，否则重新下载。
        }
      }
      await ensureWritableOnce();
      const local = await resolved.localCache.match(url);
      if (local) {
        await resolved.sharedCache.putWithProgress(url, local, progress.advance);
        progress.complete();
        return;
      }
    } else {
      const cached = await withTimeout(
        () => cache.match(url),
        LOCAL_CACHE_STATE_TIMEOUT_MS,
        '检查本地模型缓存超时',
      ).catch(() => undefined);
      if (cached) {
        const cachedBytes = Number(cached.headers.get('Content-Length'));
        void cached.body?.cancel?.().catch(() => undefined);
        progress.cached(cachedBytes);
        return;
      }
    }

    await ensureStorageBudget();

    await withModelDownload(url, async response => {
      if (!resolved.sharedCache) return cache.put(url, response);
      try {
        await resolved.sharedCache.putWithProgress(url, response, progress.advance);
      } catch (error) {
        if (isSharedVideoAiDirectoryPermissionError(error)) {
          sharedDirectoryError = error;
          // 共享目录无写权限或句柄已失效时立即终止多镜像回退，避免后续镜像超时覆盖真实错误。
          controller.abort();
        }
        throw error;
      }
    }, {
      timeoutMs: normalizedModel === 'small' || isSenseVoice ? 300_000 : MODEL_FILE_DOWNLOAD_TIMEOUT_MS,
      maxBytes: (isSenseVoice || (normalizedModel === 'small' && file === 'onnx/encoder_model.onnx') ? 384 : 256) * 1024 * 1024,
      signal: controller.signal,
      onProgress: progress.advance,
      onSourceStatus: tracker.transfer,
      preference: options.preference,
      customMirrorUrl: options.customMirrorUrl,
      sessionMemory,
    });
    progress.complete();
  };

  try {
    // 浏览器内 CacheStorage 使用有界并发 3 加速多文件下载；共享目录保留串行写入以便句柄失效/配额耗尽时首文件立即失败。
    const workerCount = resolved.sharedCache ? 1 : Math.min(MODEL_DOWNLOAD_CONCURRENCY, files.length);
    const workers = Array.from({length: workerCount}, async () => {
      while (!hasError) {
        const idx = nextIndex++;
        if (idx >= files.length) break;
        try {
          await downloadOneFile(files[idx]!);
        } catch (error) {
          if (!hasError) {
            hasError = true;
            controller.abort();
          }
          throw error;
        }
      }
    });
    await Promise.all(workers);
  } catch (error) {
    if (externallyAborted || options.signal?.aborted) throw new DOMException('模型下载已取消', 'AbortError');
    if (sharedDirectoryError) throw sharedDirectoryError;
    if (error instanceof Error && error.name === 'QuotaExceededError') throw error;
    if (isSharedVideoAiDirectoryPermissionError(error)) throw error;
    if (totalTimedOut) throw new Error('模型下载超过总等待时限', {cause: error});
    throw new Error('模型下载失败，请检查网络后重试', {cause: error});
  } finally {
    clearTimeout(totalTimeout);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

/** 将已有的完整浏览器缓存模型迁入共享目录，验证每个文件后再清除本地副本。 */
export async function moveVideoAiModelToSharedDirectory(
  model: unknown,
  onProgress?: (progress: DownloadProgress) => void,
  removeLocalModel: (model: unknown) => Promise<void> = removeVideoAiModelFiles,
): Promise<void> {
  if (!VIDEO_LOCAL_TRANSCRIPTION_MODELS.some(item => item.value === model)) throw new Error('无效的本地字幕模型');
  const normalizedModel = normalizeVideoLocalTranscriptionModel(model);
  if (typeof caches === 'undefined') throw new Error('当前浏览器不支持本地模型缓存');
  const sharedCache = await createSharedVideoAiModelCache();
  if (!sharedCache) throw new Error('请先在本地 AI 字幕设置中选择共享模型文件夹');
  const localCache = await caches.open(TRANSFORMERS_CACHE_NAME);
  const files = await findCompleteLocalModelFiles(localCache, normalizedModel);
  if (!files) throw new Error('浏览器缓存中的模型文件不完整，请先重新下载');
  await sharedCache.ensureWritable?.();
  const tracker = createDownloadProgressTracker(files.length, getVideoLocalTranscriptionDownloadBytes(normalizedModel), progress => onProgress?.(progress));
  const newlyWritten = new Set<VideoAiModelFile>();
  for (const file of files) {
    const url = getVideoAiModelFileUrl(normalizedModel, file);
    const progress = tracker.file();
    const existing = await sharedCache.match(sharedModelFileUrl(normalizedModel, file));
    if (existing) {
      try {
        await verifySharedModelResponse(existing);
        progress.cached(Number(existing.headers.get('Content-Length')));
        continue;
      } catch {
        // 目录里同长但损坏的文件不能代替浏览器中仍然可用的副本。
      }
    }
    const cached = await localCache.match(url);
    if (!cached) throw new Error('浏览器缓存中的模型文件不完整，请先重新下载');
    await sharedCache.putWithProgress(url, cached, progress.advance);
    newlyWritten.add(file);
    progress.complete();
  }
  const sharedModels = await readSharedVideoAiModels(sharedCache);
  if (!sharedModels.includes(normalizedModel)) throw new Error('共享模型文件校验失败，请重试迁移');
  for (const file of files) {
    const response = await sharedCache.match(sharedModelFileUrl(normalizedModel, file));
    if (!response) throw new Error('共享模型文件校验失败，请重试迁移');
    if (newlyWritten.has(file)) {
      // 刚写入的文件在 putWithProgress 中已流式完成 SHA-256 校验；仅确认元数据仍存在，取消响应体跳过重复整文件回读哈希。
      await response.body?.cancel?.().catch(() => undefined);
      continue;
    }
    await verifySharedModelResponse(response);
  }
  // 应用层传入既有 Worker 生命周期删除入口；活跃识别或下载会拒绝清理并保留本机副本。
  await removeLocalModel(normalizedModel);
}

/** 消费受校验的流但不聚合权重，只有 SHA-256 结算成功后才允许删掉本机副本。 */
async function verifySharedModelResponse(response: Response): Promise<void> {
  if (!response.body) throw new Error('共享模型文件校验失败，请重试迁移');
  const reader = response.body.getReader();
  try {
    while (!(await reader.read()).done) { /* 流式 SHA-256 在共享缓存 Response 中结算。 */ }
  } finally {
    reader.releaseLock();
  }
}

async function findCompleteLocalModelFiles(cache: Cache, model: VideoLocalTranscriptionModel): Promise<readonly VideoAiModelFile[] | undefined> {
  for (const files of getVideoAiModelFileSets(model)) {
    const complete = await Promise.all(files.map(async file => {
      const response = await cache.match(getVideoAiModelFileUrl(model, file));
      if (!response) return false;
      await response.body?.cancel();
      return true;
    }));
    if (complete.every(Boolean)) return files;
  }
  return undefined;
}

export function cacheVideoAiQ4ModelFiles(model: unknown, onProgress?: (progress: DownloadProgress) => void, options?: VideoAiModelDownloadOptions): Promise<void> {
  return cacheVideoAiModelFiles(model, 'q4', onProgress, options);
}

export function cacheVideoAiQ8ModelFiles(model: unknown, onProgress?: (progress: DownloadProgress) => void, options?: VideoAiModelDownloadOptions): Promise<void> {
  return cacheVideoAiModelFiles(model, 'q8', onProgress, options);
}

export function cacheVideoAiFp16ModelFiles(model: unknown, onProgress?: (progress: DownloadProgress) => void, options?: VideoAiModelDownloadOptions): Promise<void> {
  return cacheVideoAiModelFiles(model, 'fp16', onProgress, options);
}

/** 只清除指定 Whisper 模型的缓存文件，保留其他模型及字幕结果。 */
export async function removeVideoAiModelFiles(model: unknown): Promise<void> {
  if (!VIDEO_LOCAL_TRANSCRIPTION_MODELS.some(item => item.value === model)) throw new Error('无效的本地字幕模型');
  const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
  const prefix = getVideoAiModelFileUrl(model, '');
  for (const request of await cache.keys()) {
    if (request.url.startsWith(prefix)) await cache.delete(request);
  }
}
