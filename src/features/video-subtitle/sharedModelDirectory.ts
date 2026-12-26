/**
 * @file src/features/video-subtitle/sharedModelDirectory.ts
 * 文件职责：让用户可选的本地目录承载跨浏览器共享的 Whisper 权重，并向设置页与离屏缓存暴露视频专用门面。
 * 主要内容：委托 shared/onnx/sharedModelDirectory 管理目录授权句柄与 FluentRead/whisper 分区读写，保留 Whisper 固定版本白名单、文件大小上限与完整精度清单巡检逻辑。
 * 模块边界：只负责 Whisper 模型地址映射与视频字幕兼容出口；底层 IndexedDB、目录权限与流式 SHA-256 校验统一由 shared/onnx/sharedModelDirectory 承载。
 */
import {
  chooseSharedModelDirectory,
  createSharedModelNamespaceCache,
  DEFAULT_MAX_SHARED_MODEL_FILE_BYTES,
  disconnectSharedModelDirectory,
  getSharedModelDirectoryStatus,
  getStoredSharedModelDirectoryHandle,
  supportsSharedModelDirectory,
  type SharedModelDirectoryStatus,
  type SharedModelEntryIdentity,
} from '@/src/shared/onnx/sharedModelDirectory';
import {getVideoLocalTranscriptionModelId, type VideoLocalTranscriptionModel} from './transcription';
import {
  getVideoAiModelFileSets,
  VIDEO_AI_FP16_MODEL_FILES,
  VIDEO_AI_MODEL_REVISION,
  VIDEO_AI_Q4_MODEL_FILES,
  VIDEO_AI_Q8_MODEL_FILES,
  VIDEO_AI_SENSEVOICE_MODEL_FILES,
  VIDEO_AI_SENSEVOICE_MODEL_REVISION,
  VIDEO_AI_SMALL_MODEL_FILES,
  type VideoAiModelFile,
} from './modelFiles';

export type SharedVideoAiDirectoryStatus = SharedModelDirectoryStatus;

export interface VideoAiModelCache {
  match(request: RequestInfo | URL): Promise<Response | undefined>;
  put(request: RequestInfo | URL, response: Response): Promise<void>;
  putWithProgress?(request: RequestInfo | URL, response: Response, onProgress: (loaded: number, total?: number) => void): Promise<void>;
}

export interface SharedVideoAiModelCache extends VideoAiModelCache {
  putWithProgress(request: RequestInfo | URL, response: Response, onProgress: (loaded: number, total?: number) => void): Promise<void>;
  ensureWritable?(): Promise<void>;
}

export const SHARED_VIDEO_AI_DIRECTORY_PERMISSION_ERROR = '共享模型目录需要重新授权，请在本地 AI 字幕设置中重新选择同一文件夹';
const SHARE_PERMISSION_ERROR = SHARED_VIDEO_AI_DIRECTORY_PERMISSION_ERROR;
const DEFAULT_WHISPER_FILE_MAX_BYTES = 256 * 1024 * 1024;
const ALLOWED_FILES = new Set<string>([
  ...VIDEO_AI_Q4_MODEL_FILES,
  ...VIDEO_AI_Q8_MODEL_FILES,
  ...VIDEO_AI_FP16_MODEL_FILES,
  ...VIDEO_AI_SMALL_MODEL_FILES,
]);
const ALLOWED_SENSEVOICE_FILES = new Set<string>(VIDEO_AI_SENSEVOICE_MODEL_FILES);

export const supportsSharedVideoAiDirectory = supportsSharedModelDirectory;
export const getSharedVideoAiDirectoryStatus = getSharedModelDirectoryStatus;

/** 只在设置页按钮点击时打开系统目录选择器，不在页面加载或模型下载时弹出授权。 */
export const chooseSharedVideoAiDirectory = chooseSharedModelDirectory;

/** 仅忘记当前扩展实例中的授权；共享目录里的模型由用户自行管理，绝不递归删除。 */
export const disconnectSharedVideoAiDirectory = disconnectSharedModelDirectory;

function requestUrl(request: RequestInfo | URL): string {
  if (typeof request === 'string') return request;
  if (request instanceof URL) return request.toString();
  return request.url;
}

function parseModelFileIdentity(request: RequestInfo | URL): SharedModelEntryIdentity | undefined {
  let url: URL;
  try {
    url = new URL(requestUrl(request));
  } catch {
    return undefined;
  }
  if (url.search || url.hash || url.username || url.password) return undefined;
  if (url.origin === 'https://huggingface.co') {
    const match = url.pathname.match(/^\/csukuangfj\/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17\/resolve\/([^/]+)\/(.+)$/u);
    if (!match) return undefined;
    let revision: string;
    let file: string;
    try {
      revision = decodeURIComponent(match[1]!);
      file = decodeURIComponent(match[2]!);
    } catch {
      return undefined;
    }
    if (revision !== VIDEO_AI_SENSEVOICE_MODEL_REVISION || !ALLOWED_SENSEVOICE_FILES.has(file)) return undefined;
    return {
      namespace: 'whisper',
      modelId: getVideoLocalTranscriptionModelId('sensevoice-small'),
      revision,
      file: file as VideoAiModelFile,
      folder: 'sensevoice-small',
      maxBytes: DEFAULT_MAX_SHARED_MODEL_FILE_BYTES,
    };
  }
  if (url.origin !== 'https://modelscope.cn') return undefined;
  const match = url.pathname.match(/^\/models\/onnx-community\/whisper-(tiny|base|small)\/resolve\/([^/]+)\/(.+)$/u);
  if (!match) return undefined;
  const model = match[1] as VideoLocalTranscriptionModel;
  let revision: string;
  let file: string;
  try {
    revision = decodeURIComponent(match[2]!);
    file = decodeURIComponent(match[3]!);
  } catch {
    return undefined;
  }
  // 固定清单只有受控的文件名；其他路径（包括点段与额外子目录）一律拒绝。
  if (revision !== VIDEO_AI_MODEL_REVISION || !ALLOWED_FILES.has(file)) return undefined;
  const modelId = getVideoLocalTranscriptionModelId(model);
  return {
    namespace: 'whisper',
    modelId,
    revision,
    file: file as VideoAiModelFile,
    folder: `whisper-${model}`,
    maxBytes: (file === 'onnx/encoder_model.onnx' || file === 'onnx/decoder_model_merged_fp16.onnx')
      ? DEFAULT_MAX_SHARED_MODEL_FILE_BYTES
      : DEFAULT_WHISPER_FILE_MAX_BYTES,
  };
}

function isStaleDirectoryHandleError(error: unknown, includeNotFound: boolean): boolean {
  if (!error || typeof error !== 'object' || !('name' in error)) return false;
  const name = String((error as {name?: unknown}).name);
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'InvalidStateError') return true;
  return includeNotFound && name === 'NotFoundError';
}

export function isSharedVideoAiDirectoryPermissionError(error: unknown): error is Error {
  return error instanceof Error && error.message.includes('共享模型目录需要重新授权');
}

async function hasDirectoryWritePermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    const queryPermission = (handle as FileSystemDirectoryHandle & {
      queryPermission?: (descriptor?: {mode?: 'read' | 'readwrite'}) => Promise<string>;
    }).queryPermission;
    return typeof queryPermission === 'function' && await queryPermission.call(handle, {mode: 'readwrite'}) === 'granted';
  } catch {
    return false;
  }
}

/** 返回每个扩展实例独立的授权句柄；没有配置共享目录时返回 undefined。 */
export async function createSharedVideoAiModelCache(): Promise<SharedVideoAiModelCache | undefined> {
  const handle = await getStoredSharedModelDirectoryHandle();
  if (!handle) return undefined;
  const cache = createSharedModelNamespaceCache(handle, {
    resolveIdentity: parseModelFileIdentity,
    permissionErrorMessage: SHARE_PERMISSION_ERROR,
  });
  const ensureWritable = async (): Promise<void> => {
    if (!await hasDirectoryWritePermission(handle)) {
      throw new Error(SHARE_PERMISSION_ERROR);
    }
  };
  const rethrowWriteError = (error: unknown): never => {
    if (isStaleDirectoryHandleError(error, true)) {
      throw new Error(SHARE_PERMISSION_ERROR, {cause: error});
    }
    throw error;
  };
  return {
    ensureWritable,
    async match(request) {
      try {
        return await cache.match(request);
      } catch (error) {
        if (isStaleDirectoryHandleError(error, false)) {
          throw new Error(SHARE_PERMISSION_ERROR, {cause: error});
        }
        throw error;
      }
    },
    async put(request, response) {
      try {
        await cache.put(request, response);
      } catch (error) {
        rethrowWriteError(error);
      }
    },
    async putWithProgress(request, response, onProgress) {
      try {
        await cache.putWithProgress(request, response, onProgress);
      } catch (error) {
        rethrowWriteError(error);
      }
    },
  };
}

/** 精确检查模型档位、固定仓库 revision、完整文件清单和写入时保存的字节完整性记录。 */
export async function readSharedVideoAiModels(cache: VideoAiModelCache | undefined): Promise<VideoLocalTranscriptionModel[]> {
  if (!cache) return [];
  const available: VideoLocalTranscriptionModel[] = [];
  for (const model of ['tiny', 'base', 'small', 'sensevoice-small'] as const) {
    for (const files of getVideoAiModelFileSets(model)) {
      const complete = await Promise.all(files.map(async file => {
        const response = await cache.match(sharedModelFileUrl(model, file));
        if (!response) return false;
        await response.body?.cancel();
        return true;
      }));
      if (complete.every(Boolean)) {
        available.push(model);
        break;
      }
    }
  }
  return available;
}

export function sharedModelFileUrl(model: VideoLocalTranscriptionModel, file: string): string {
  if (model === 'sensevoice-small') {
    return `https://huggingface.co/${getVideoLocalTranscriptionModelId(model)}/resolve/${VIDEO_AI_SENSEVOICE_MODEL_REVISION}/${file}`;
  }
  return `https://modelscope.cn/models/${getVideoLocalTranscriptionModelId(model)}/resolve/${VIDEO_AI_MODEL_REVISION}/${file}`;
}
