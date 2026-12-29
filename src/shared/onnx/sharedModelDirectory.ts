/**
 * @file src/shared/onnx/sharedModelDirectory.ts
 * 文件职责：为全端侧本地模型提供多命名空间跨浏览器共享目录仓与流式 SHA-256 完整性读写能力。
 * 主要内容：通过扩展本地 IndexedDB 持久化用户授权的 FileSystemDirectoryHandle，在 FluentRead/{whisper,translation,tts,ocr} 分区下执行路径安全校验、流式边写边算 SHA-256 落盘与边读边验，提供全仓分区清单统计及按命名空间清理能力。
 * 模块边界：本文件属于 shared/onnx 底层基础设施，仅依赖纯哈希库与浏览器标准存储 API，不依赖 core、features 或应用层配置，也不主动触发目录选择弹窗。
 */
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex} from '@noble/hashes/utils';

export type SharedModelNamespace = 'whisper' | 'translation' | 'tts' | 'ocr';
export const SHARED_MODEL_NAMESPACES: readonly SharedModelNamespace[] = ['whisper', 'translation', 'tts', 'ocr'] as const;

export type SharedModelPermissionState = 'granted' | 'prompt' | 'denied' | 'unavailable';
type PermissionMode = 'read' | 'readwrite';

type DirectoryPickerWindow = Window & {
  showDirectoryPicker?: (options?: {mode?: 'read' | 'readwrite'}) => Promise<FileSystemDirectoryHandle>;
};

type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  values?: () => AsyncIterable<FileSystemHandle>;
};

export interface SharedModelDirectoryStatus {
  supported: boolean;
  configured: boolean;
  read: SharedModelPermissionState;
  write: SharedModelPermissionState;
}

export interface SharedModelEntryIdentity {
  namespace: SharedModelNamespace;
  modelId: string;
  revision: string;
  file: string;
  folder: string;
  maxBytes?: number;
}

export interface SharedModelEntryMetadata {
  schema: 1;
  namespace?: SharedModelNamespace;
  modelId: string;
  revision: string;
  file: string;
  bytes: number;
  sha256: string;
  lastModified?: number;
}

export interface SharedModelNamespaceSummary {
  namespace: SharedModelNamespace;
  files: number;
  bytes: number;
  models: string[];
}

export interface SharedModelDirectoryInventory {
  totalFiles: number;
  totalBytes: number;
  namespaces: Record<SharedModelNamespace, SharedModelNamespaceSummary>;
}

export interface SharedModelMatchOptions {
  /** 显式重新执行完整流式 SHA-256 校验（默认在收据匹配且超出 1s 文件系统时间戳窗口时免重算）。 */
  verifyIntegrity?: boolean;
}

export interface SharedModelNamespaceCache {
  match(request: RequestInfo | URL, options?: SharedModelMatchOptions): Promise<Response | undefined>;
  put(request: RequestInfo | URL, response: Response): Promise<void>;
  putWithProgress(request: RequestInfo | URL, response: Response, onProgress?: (loaded: number, total?: number) => void): Promise<void>;
}

export interface SharedModelNamespaceCacheOptions {
  resolveIdentity: (request: RequestInfo | URL) => SharedModelEntryIdentity | undefined;
  permissionErrorMessage?: string;
  defaultMaxBytes?: number;
}

const DATABASE_NAME = 'fluentread-video-shared-models';
const DATABASE_VERSION = 1;
const HANDLE_STORE = 'directories';
const HANDLE_KEY = 'whisper-model-directory';
const SHARED_ROOT_FOLDER = 'FluentRead';
const METADATA_SUFFIX = '.fluentread.json';
const DEFAULT_SHARE_PERMISSION_ERROR = '共享模型目录需要重新授权，请在设置中重新选择同一文件夹';
const IDB_OPERATION_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_SHARED_MODEL_FILE_BYTES = 384 * 1024 * 1024;
const SHARED_MODEL_NAMESPACE_SET = new Set<string>(SHARED_MODEL_NAMESPACES);

function requestResult<T>(request: IDBRequest<T>, timeoutMs = IDB_OPERATION_TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('读取共享模型目录授权超时，请重试')), timeoutMs);
    const finish = (callback: () => void) => {
      clearTimeout(timer);
      callback();
    };
    request.onsuccess = () => finish(() => resolve(request.result));
    request.onerror = () => finish(() => reject(request.error || new Error('无法读取共享模型目录授权')));
  });
}

function openDirectoryDatabase(timeoutMs = IDB_OPERATION_TIMEOUT_MS): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('当前浏览器不支持保存共享目录授权'));
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error('打开共享模型目录授权超时，请重试'));
    }, timeoutMs);
    const finish = (callback: () => void) => {
      clearTimeout(timer);
      callback();
    };
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(HANDLE_STORE)) request.result.createObjectStore(HANDLE_STORE);
    };
    request.onblocked = () => finish(() => reject(new Error('共享模型目录授权数据库被占用，请重试')));
    request.onsuccess = () => {
      const database = request.result;
      if (timedOut) {
        database.close();
        return;
      }
      database.onversionchange = () => database.close();
      finish(() => resolve(database));
    };
    request.onerror = () => finish(() => reject(request.error || new Error('无法打开共享模型目录授权')));
  });
}

interface FreshWrittenReceipt {
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

const MAX_FRESH_WRITTEN_RECEIPTS = 512;
let cachedDirectoryHandle: FileSystemDirectoryHandle | undefined;
let cachedDirectoryLoaded = false;
let cachedDirectoryIndexedDb: IDBFactory | undefined;
let inFlightDirectoryRead: Promise<FileSystemDirectoryHandle | undefined> | undefined;
const freshWrittenReceipts = new Map<string, FreshWrittenReceipt>();

function receiptKeyForIdentity(identity: SharedModelEntryIdentity): string {
  return `${identity.namespace}/${identity.folder}/${identity.revision}/${identity.file}`;
}

function recordFreshWrittenReceipt(identity: SharedModelEntryIdentity, receipt: FreshWrittenReceipt): void {
  const key = receiptKeyForIdentity(identity);
  freshWrittenReceipts.delete(key);
  if (freshWrittenReceipts.size >= MAX_FRESH_WRITTEN_RECEIPTS) {
    const oldest = freshWrittenReceipts.keys().next().value;
    freshWrittenReceipts.delete(oldest!);
  }
  freshWrittenReceipts.set(key, receipt);
}

function invalidateDirectoryCache(): void {
  cachedDirectoryHandle = undefined;
  cachedDirectoryLoaded = false;
  cachedDirectoryIndexedDb = undefined;
  inFlightDirectoryRead = undefined;
}

/** 清空内存缓存的共享目录句柄与刚写入校验收据（用于测试或存储环境切换）。 */
export function resetSharedModelDirectoryCache(): void {
  invalidateDirectoryCache();
  freshWrittenReceipts.clear();
}

async function readStoredDirectory(): Promise<FileSystemDirectoryHandle | undefined> {
  const currentIdb = indexedDB;
  if (cachedDirectoryLoaded && cachedDirectoryIndexedDb === currentIdb) {
    return cachedDirectoryHandle;
  }
  if (cachedDirectoryIndexedDb !== currentIdb) {
    invalidateDirectoryCache();
  }
  if (inFlightDirectoryRead) return inFlightDirectoryRead;
  cachedDirectoryIndexedDb = currentIdb;
  const pending = (async () => {
    const database = await openDirectoryDatabase();
    try {
      let transaction: IDBTransaction;
      try {
        transaction = database.transaction(HANDLE_STORE, 'readonly');
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return undefined;
        throw error;
      }
      const value = await requestResult(transaction.objectStore(HANDLE_STORE).get(HANDLE_KEY));
      return value && typeof value === 'object' && (value as FileSystemDirectoryHandle).kind === 'directory'
        ? value as FileSystemDirectoryHandle
        : undefined;
    } finally {
      database.close();
    }
  })().then((handle) => {
    if (handle) {
      cachedDirectoryHandle = handle;
      cachedDirectoryLoaded = true;
      cachedDirectoryIndexedDb = currentIdb;
    } else {
      invalidateDirectoryCache();
    }
    return handle;
  }, (error) => {
    invalidateDirectoryCache();
    throw error;
  }).finally(() => {
    if (inFlightDirectoryRead === pending) inFlightDirectoryRead = undefined;
  });
  inFlightDirectoryRead = pending;
  return pending;
}

async function writeStoredDirectory(handle: FileSystemDirectoryHandle | undefined): Promise<void> {
  const currentIdb = typeof indexedDB === 'undefined' ? undefined : indexedDB;
  invalidateDirectoryCache();
  const database = await openDirectoryDatabase();
  try {
    const transaction = database.transaction(HANDLE_STORE, 'readwrite');
    const completed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('无法保存共享模型目录授权'));
      transaction.onabort = () => reject(transaction.error || new Error('无法保存共享模型目录授权'));
    });
    const request = (handle
      ? transaction.objectStore(HANDLE_STORE).put(handle, HANDLE_KEY)
      : transaction.objectStore(HANDLE_STORE).delete(HANDLE_KEY)) as IDBRequest<unknown>;
    await Promise.all([requestResult(request), completed]);
    cachedDirectoryHandle = handle;
    cachedDirectoryLoaded = true;
    cachedDirectoryIndexedDb = currentIdb;
  } catch (error) {
    invalidateDirectoryCache();
    throw error;
  } finally {
    database.close();
  }
}

export function supportsSharedModelDirectory(): boolean {
  return typeof indexedDB !== 'undefined'
    && typeof window !== 'undefined'
    && typeof (window as DirectoryPickerWindow).showDirectoryPicker === 'function';
}

async function queryDirectoryPermission(
  handle: FileSystemDirectoryHandle,
  mode: PermissionMode,
): Promise<SharedModelPermissionState> {
  try {
    const queryPermission = (handle as FileSystemDirectoryHandle & {
      queryPermission?: (descriptor?: {mode?: PermissionMode}) => Promise<SharedModelPermissionState>;
    }).queryPermission;
    return queryPermission ? await queryPermission.call(handle, {mode}) : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function getStoredSharedModelDirectoryHandle(): Promise<FileSystemDirectoryHandle | undefined> {
  if (typeof indexedDB === 'undefined') return undefined;
  return readStoredDirectory();
}

export async function getSharedModelDirectoryStatus(): Promise<SharedModelDirectoryStatus> {
  const supported = supportsSharedModelDirectory();
  if (!supported) return {supported, configured: false, read: 'unavailable', write: 'unavailable'};
  const handle = await readStoredDirectory();
  if (!handle) return {supported, configured: false, read: 'unavailable', write: 'unavailable'};
  const [read, write] = await Promise.all([
    queryDirectoryPermission(handle, 'read'),
    queryDirectoryPermission(handle, 'readwrite'),
  ]);
  return {supported, configured: true, read, write};
}

/** 只在设置页按钮点击时打开系统目录选择器，不在页面加载或模型下载时弹出授权。 */
export async function chooseSharedModelDirectory(): Promise<SharedModelDirectoryStatus> {
  if (!supportsSharedModelDirectory()) throw new Error('当前浏览器不支持共享模型目录');
  const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
  const handle = await picker!.call(window, {mode: 'readwrite'});
  await writeStoredDirectory(handle);
  const [read, write] = await Promise.all([
    queryDirectoryPermission(handle, 'read'),
    queryDirectoryPermission(handle, 'readwrite'),
  ]);
  return {supported: true, configured: true, read, write};
}

/** 仅忘记当前扩展实例中的授权；共享目录里的模型由用户自行管理，绝不递归删除。 */
export async function disconnectSharedModelDirectory(): Promise<void> {
  await writeStoredDirectory(undefined);
}

/** 校验共享目录子路径段，拦截空段、相对跳转与控制字符，防止越界读写。 */
export function isValidSharedModelPathSegment(segment: string): boolean {
  return segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !/[\\/\u0000-\u001f]/u.test(segment);
}

function isValidIdentity(identity: SharedModelEntryIdentity): boolean {
  if (!SHARED_MODEL_NAMESPACE_SET.has(identity.namespace)) return false;
  return isValidSharedModelPathSegment(identity.folder)
    && isValidSharedModelPathSegment(identity.revision)
    && identity.file.split('/').every(isValidSharedModelPathSegment);
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'name' in error && error.name === 'NotFoundError');
}

async function resolveEntryDirectory(
  root: FileSystemDirectoryHandle,
  identity: SharedModelEntryIdentity,
  create: boolean,
): Promise<{directory: FileSystemDirectoryHandle; name: string}> {
  let directory = root;
  const segments = [
    SHARED_ROOT_FOLDER,
    identity.namespace,
    identity.folder,
    identity.revision,
    ...identity.file.split('/').slice(0, -1),
  ];
  for (const segment of segments) {
    directory = await directory.getDirectoryHandle(segment, {create});
  }
  return {directory, name: identity.file.split('/').at(-1)!};
}

async function readMetadata(
  handle: FileSystemDirectoryHandle,
  identity: SharedModelEntryIdentity,
  maxBytes: number,
): Promise<SharedModelEntryMetadata | undefined> {
  try {
    const {directory, name} = await resolveEntryDirectory(handle, identity, false);
    const metadataHandle = await directory.getFileHandle(`${name}${METADATA_SUFFIX}`);
    const metadata = JSON.parse(await (await metadataHandle.getFile()).text()) as Partial<SharedModelEntryMetadata>;
    if (metadata.schema !== 1
      || (metadata.namespace !== undefined && metadata.namespace !== identity.namespace)
      || metadata.modelId !== identity.modelId
      || metadata.revision !== identity.revision
      || metadata.file !== identity.file
      || !Number.isSafeInteger(metadata.bytes)
      || metadata.bytes! <= 0
      || metadata.bytes! > maxBytes
      || typeof metadata.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/u.test(metadata.sha256)
      || (metadata.lastModified !== undefined && (!Number.isFinite(metadata.lastModified) || metadata.lastModified < 0))) {
      return undefined;
    }
    return metadata as SharedModelEntryMetadata;
  } catch (error) {
    if (isMissingFile(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const RECEIPT_MTIME_GRANULARITY_MS = 1_000;

function canTrustWarmReceipt(
  file: File,
  metadata: SharedModelEntryMetadata,
  identity: SharedModelEntryIdentity,
  options?: SharedModelMatchOptions,
): boolean {
  if (options?.verifyIntegrity) return false;
  const freshReceipt = freshWrittenReceipts.get(receiptKeyForIdentity(identity));
  if (freshReceipt
    && freshReceipt.size === metadata.bytes
    && freshReceipt.size === file.size
    && freshReceipt.sha256 === metadata.sha256
    && freshReceipt.mtimeMs > 0
    && file.lastModified === freshReceipt.mtimeMs) {
    return true;
  }
  if (metadata.lastModified === undefined || metadata.lastModified <= 0) return false;
  if (file.lastModified !== metadata.lastModified) return false;
  // 仿照 git racily-clean 规则：写入后 1s 内仍重做完整哈希，避免粗粒度 mtime 漏检同秒篡改。
  return Date.now() - metadata.lastModified >= RECEIPT_MTIME_GRANULARITY_MS;
}

function verifiedResponse(
  file: File,
  metadata: SharedModelEntryMetadata,
  onIntegrityFailure: () => Promise<void>,
): Response {
  const reader = file.stream().getReader();
  const hash = sha256.create();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (cancelled) return;
        if (chunk.done) {
          if (bytesToHex(hash.digest()) !== metadata.sha256) {
            await onIntegrityFailure();
            controller.error(new Error('共享模型文件校验失败，请重新下载或迁移模型'));
            return;
          }
          controller.close();
          return;
        }
        hash.update(chunk.value);
        controller.enqueue(chunk.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      await reader.cancel(reason);
    },
  });
  return new Response(body, {
    headers: {'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size)},
  });
}

async function writeText(handle: FileSystemFileHandle, value: string): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(value);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}

/** 为指定命名空间与地址映射策略创建流式校验共享缓存端口。 */
export function createSharedModelNamespaceCache(
  handle: FileSystemDirectoryHandle,
  options: SharedModelNamespaceCacheOptions,
): SharedModelNamespaceCache {
  const permissionError = options.permissionErrorMessage ?? DEFAULT_SHARE_PERMISSION_ERROR;
  const defaultMaxBytes = options.defaultMaxBytes ?? DEFAULT_MAX_SHARED_MODEL_FILE_BYTES;
  let readPermission: Promise<SharedModelPermissionState> | undefined;
  let writePermission: Promise<SharedModelPermissionState> | undefined;
  const canRead = () => readPermission ||= queryDirectoryPermission(handle, 'read');
  const canWrite = () => writePermission ||= queryDirectoryPermission(handle, 'readwrite');

  const match = async (request: RequestInfo | URL, matchOptions?: SharedModelMatchOptions): Promise<Response | undefined> => {
    const identity = options.resolveIdentity(request);
    if (!identity || !isValidIdentity(identity) || await canRead() !== 'granted') return undefined;
    const maxBytes = identity.maxBytes ?? defaultMaxBytes;
    try {
      const metadata = await readMetadata(handle, identity, maxBytes);
      if (!metadata) return undefined;
      const {directory, name} = await resolveEntryDirectory(handle, identity, false);
      const fileHandle = await directory.getFileHandle(name);
      const file = await fileHandle.getFile();
      if (!file.size || file.size !== metadata.bytes) return undefined;
      if (canTrustWarmReceipt(file, metadata, identity, matchOptions)) {
        return new Response(file.stream(), {
          headers: {'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size)},
        });
      }
      return verifiedResponse(file, metadata, async () => {
        freshWrittenReceipts.delete(receiptKeyForIdentity(identity));
        if (await canWrite() !== 'granted') return;
        await directory.removeEntry(`${name}${METADATA_SUFFIX}`).catch(() => undefined);
      });
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  };

  const putWithProgress = async (
    request: RequestInfo | URL,
    response: Response,
    onProgress?: (loaded: number, total?: number) => void,
  ): Promise<void> => {
    const identity = options.resolveIdentity(request);
    if (!identity || !isValidIdentity(identity)) throw new Error('不支持写入此共享模型文件');
    if (await canWrite() !== 'granted') throw new Error(permissionError);
    if (response.status !== 200 || !response.body || /text\/html/iu.test(response.headers.get('Content-Type') || '')) {
      throw new Error('共享模型文件响应无效，请重试下载');
    }
    const expectedLength = Number(response.headers.get('Content-Length'));
    const encoded = Boolean(response.headers.get('Content-Encoding'));
    const total = !encoded && Number.isSafeInteger(expectedLength) && expectedLength > 0 ? expectedLength : undefined;
    const maximum = identity.maxBytes ?? defaultMaxBytes;
    if (total !== undefined && total > maximum) throw new Error('共享模型文件超过大小限制');

    const {directory, name} = await resolveEntryDirectory(handle, identity, true);
    const fileHandle = await directory.getFileHandle(name, {create: true});
    const writable = await fileHandle.createWritable();
    const reader = response.body.getReader();
    const hash = sha256.create();
    let loaded = 0;
    try {
      onProgress?.(0, total);
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        loaded += chunk.value.byteLength;
        if (loaded > maximum || total !== undefined && loaded > total) throw new Error('共享模型文件超过大小限制');
        hash.update(chunk.value);
        await writable.write(chunk.value);
        onProgress?.(loaded, total);
      }
      if (!loaded || total !== undefined && loaded !== total) throw new Error('共享模型文件长度不完整，请重试');
      await writable.close();
    } catch (error) {
      await reader.cancel(error).catch(() => undefined);
      await writable.abort().catch(() => undefined);
      throw error;
    }
    const writtenFile = await fileHandle.getFile().catch(() => undefined);
    const lastModified = writtenFile && Number.isFinite(writtenFile.lastModified) && writtenFile.lastModified > 0
      ? writtenFile.lastModified
      : undefined;
    const metadata: SharedModelEntryMetadata = {
      schema: 1,
      namespace: identity.namespace,
      modelId: identity.modelId,
      revision: identity.revision,
      file: identity.file,
      bytes: loaded,
      sha256: bytesToHex(hash.digest()),
      ...(lastModified !== undefined ? {lastModified} : {}),
    };
    const metadataHandle = await directory.getFileHandle(`${name}${METADATA_SUFFIX}`, {create: true});
    await writeText(metadataHandle, JSON.stringify(metadata));
    recordFreshWrittenReceipt(identity, {
      size: loaded,
      mtimeMs: lastModified ?? -1,
      sha256: metadata.sha256,
    });
  };

  return {
    match,
    put: (request, response) => putWithProgress(request, response),
    putWithProgress,
  };
}

/** 读取已持久化的共享目录句柄并按命名空间打开缓存；未配置或不支持时返回 undefined。 */
export async function openSharedModelNamespaceCache(
  options: SharedModelNamespaceCacheOptions,
): Promise<SharedModelNamespaceCache | undefined> {
  const handle = await getStoredSharedModelDirectoryHandle();
  return handle ? createSharedModelNamespaceCache(handle, options) : undefined;
}

function createEmptyInventory(): SharedModelDirectoryInventory {
  return {
    totalFiles: 0,
    totalBytes: 0,
    namespaces: {
      whisper: {namespace: 'whisper', files: 0, bytes: 0, models: []},
      translation: {namespace: 'translation', files: 0, bytes: 0, models: []},
      tts: {namespace: 'tts', files: 0, bytes: 0, models: []},
      ocr: {namespace: 'ocr', files: 0, bytes: 0, models: []},
    },
  };
}

async function scanNamespaceDirectory(
  directory: FileSystemDirectoryHandle,
  models: Set<string>,
  counter: {files: number; bytes: number},
): Promise<void> {
  const values = (directory as IterableDirectoryHandle).values;
  if (!values) return;
  for await (const entry of values.call(directory)) {
    if (entry.kind === 'directory') {
      await scanNamespaceDirectory(entry as FileSystemDirectoryHandle, models, counter);
      continue;
    }
    if (!entry.name.endsWith(METADATA_SUFFIX)) continue;
    try {
      const file = await (entry as FileSystemFileHandle).getFile();
      const metadata = JSON.parse(await file.text()) as Partial<SharedModelEntryMetadata>;
      if (metadata.schema !== 1
        || typeof metadata.modelId !== 'string'
        || !metadata.modelId
        || !Number.isSafeInteger(metadata.bytes)
        || metadata.bytes! <= 0
        || typeof metadata.sha256 !== 'string'
        || !/^[a-f0-9]{64}$/u.test(metadata.sha256)) {
        continue;
      }
      counter.files += 1;
      counter.bytes += metadata.bytes!;
      models.add(metadata.modelId);
    } catch {
      // 损坏或无法读取的单个清单文件跳过统计，不阻塞其余分区扫描。
    }
  }
}

/** 扫描 FluentRead/{whisper,translation,tts,ocr} 各分区已校验模型文件清单与字节统计。 */
export async function inspectSharedModelDirectory(
  explicitHandle?: FileSystemDirectoryHandle,
): Promise<SharedModelDirectoryInventory> {
  const inventory = createEmptyInventory();
  const handle = explicitHandle ?? await getStoredSharedModelDirectoryHandle();
  if (!handle || await queryDirectoryPermission(handle, 'read') !== 'granted') return inventory;

  let rootDirectory: FileSystemDirectoryHandle;
  try {
    rootDirectory = await handle.getDirectoryHandle(SHARED_ROOT_FOLDER, {create: false});
  } catch (error) {
    if (isMissingFile(error)) return inventory;
    throw error;
  }

  for (const namespace of SHARED_MODEL_NAMESPACES) {
    let namespaceDirectory: FileSystemDirectoryHandle;
    try {
      namespaceDirectory = await rootDirectory.getDirectoryHandle(namespace, {create: false});
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
    const models = new Set<string>();
    const counter = {files: 0, bytes: 0};
    await scanNamespaceDirectory(namespaceDirectory, models, counter);
    inventory.namespaces[namespace] = {
      namespace,
      files: counter.files,
      bytes: counter.bytes,
      models: [...models].sort(),
    };
    inventory.totalFiles += counter.files;
    inventory.totalBytes += counter.bytes;
  }
  return inventory;
}

/** 按指定命名空间递归清理 FluentRead/<namespace> 分区；未授权写权限时拒绝操作。 */
export async function clearSharedModelNamespace(
  namespace: SharedModelNamespace,
  explicitHandle?: FileSystemDirectoryHandle,
): Promise<boolean> {
  if (!SHARED_MODEL_NAMESPACE_SET.has(namespace)) throw new Error('不支持的共享模型分区');
  const handle = explicitHandle ?? await getStoredSharedModelDirectoryHandle();
  if (!handle) return false;
  if (await queryDirectoryPermission(handle, 'readwrite') !== 'granted') {
    throw new Error(DEFAULT_SHARE_PERMISSION_ERROR);
  }
  let rootDirectory: FileSystemDirectoryHandle;
  try {
    rootDirectory = await handle.getDirectoryHandle(SHARED_ROOT_FOLDER, {create: false});
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
  try {
    await rootDirectory.removeEntry(namespace, {recursive: true});
    const prefix = `${namespace}/`;
    for (const key of freshWrittenReceipts.keys()) {
      if (key.startsWith(prefix)) freshWrittenReceipts.delete(key);
    }
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}
