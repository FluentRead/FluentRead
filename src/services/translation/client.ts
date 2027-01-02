/**
 * @file src/services/translation/client.ts
 * 字幕参考：单条与批量请求冻结并限制字幕文档的相邻 cue 字符串，资格与缓存由后台统一判断。
 * 文件职责：作为页面与后台翻译 broker 之间的客户端代理，统一管理单条、批量和视频字幕翻译的队列、取消、重试、超时、上下文与统计。
 * 主要内容：在等待前冻结调用选项和配置，先按语言证据预检，再统一排队发送单条、批量或字幕请求；按原始入场预算做有界重试（其中本地模型默认 120 秒、浏览器内置单条默认 300 秒、AI 沿用配置秒数加 1 秒收尾），退避时释放客户端并发槽；取消和超时时通知后台停止请求。
 * 模块边界：客户端不实现供应商协议、不直接读写翻译缓存，也不修改全文 DOM；单条、批量与字幕调用的信号贯穿本地排队和已启动传输，等待取消不占用活动传输租约；内部槽请求保留空响应供调用方严格解析和逐槽回退，本模块属于跨 feature 的请求编排服务；后台 runtime/broker 负责 provider 与缓存，各 feature 负责展示和会话状态。
 * 术语表修订号：逐条请求复用模块级 memoizer，避免重复序列化与哈希。
 */
/**
 * 翻译API代理模块
 * 整合翻译队列管理，作为翻译函数和后台翻译服务之间的中间层
 */

import browser from 'webextension-polyfill';
import {isAbortError} from '@/src/shared/function/abort';
import {shouldSkipTranslationForTarget} from '@/src/core/language/detect';
import {resolveConfiguredModel, services, servicesType} from '@/src/core/config/catalog';
import {getFeatureModelById} from '@/src/core/config/featureServices';
import {hasCompositeTranslationAIContext} from '@/src/core/config/compositeTranslation';
import {isTranslationServiceDisabled, TRANSLATION_SERVICE_DISABLED_MESSAGE} from '@/src/core/config/serviceAvailability';
import {resolveModelThinkingPreference, resolveVideoModelThinkingPreference, type ModelThinkingPreference} from '@/src/core/config/modelThinking';
import {isNativeTranslationBatchEnabled} from '@/src/core/config/nativeBatch';
import {normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';
import {createGlossaryRevisionMemoizer} from '@/src/core/glossary';
import {SUBTITLE_CONTEXT_LIMIT} from '@/src/core/translation/subtitleContext';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {isTrustedCredentialStorageContext} from '@/src/platform/storage/credentialContext';
import {config, requestConfigCountIncrement} from '@/src/services/config/store';
import {createConfigCountPersistenceQueue} from '@/src/services/config/count';
import {
  normalizeTranslationBackoffBaseMs,
  normalizeTranslationBackoffMaxMs,
  normalizeTranslationMaxRetries,
} from '@/src/core/config/scheduling';
import {getTranslationLanguages} from '@/src/services/translation/languages';
import {shouldSkipTranslationWithEvidence} from '@/src/services/translation/languagePreflight';
import {getPageTranslationContext} from '@/src/services/translation/context';
import {
  enqueueTranslation,
  getDefaultTranslationQueueSession,
  clearTranslationQueue,
  TranslationQueueCancelledError,
  type TranslationQueueLease,
  type TranslationQueueSession,
} from '@/src/services/translation/queue';
import {
  createTranslationAbortError as createAbortError,
  isRetryableTranslationError,
  TRANSLATION_ERROR_MARKER,
  TranslationRequestError,
  unwrapTranslationResponse,
} from '@/src/services/translation/errors';
import {
    TRANSLATION_CANCEL_MESSAGE_TYPE,
    TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE,
    TRANSLATION_STREAM_PORT_NAME,
    type TranslationRequestMessage,
    type TranslationRequestPriority,
    type TranslationRuntimeRequestMessage,
    type TranslationGlossaryContext,
    type TranslationStreamPortEvent,
} from '@/src/services/translation/types';
import {sha256Hex} from '@/src/shared/function/sha256';

/** 字幕等逐条请求复用术语表修订号，避免每次调用都完整序列化并哈希术语库。 */
const readGlossaryRevision = createGlossaryRevisionMemoizer();

// 调试相关
const isDev = process.env.NODE_ENV === 'development';
const VIDEO_COUNT_SAVE_INTERVAL = 10_000;
const TRANSLATION_COUNT_SAVE_INTERVAL = 5_000;
const COUNT_SAVE_RETRY_INTERVAL = 1_000;
const COUNT_SAVE_MAX_AUTOMATIC_RETRIES = 3;
const DEFAULT_TRANSLATION_TIMEOUT_MS = 45_000;
const DEFAULT_LOCAL_TRANSLATION_TIMEOUT_MS = 120_000;
const DEFAULT_CHROME_TRANSLATION_TIMEOUT_MS = 300_000;
const TRANSLATION_RESPONSE_GRACE_MS = 1_000;
let translationRequestSequence = 0;
const translationRequestNonce = (() => {
  try {
    const random = new Uint32Array(4);
    globalThis.crypto.getRandomValues(random);
    return Array.from(random, value => value.toString(36)).join('-');
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
})();

const PAGE_CONTEXT_ID_CACHE_LIMIT = 16;
/** 超过该长度的页面上下文采用会话级 pageContextId 随首单顺带登记，后续请求仅发 16 字节 ID。 */
const PAGE_CONTEXT_ID_MIN_CHARS = 256;
const fallbackPageContextIds = new Map<string, string>();
const pageContextIdsByDocument = new WeakMap<object, Map<string, string>>();

function getDocumentPageContextIds(): Map<string, string> {
  const doc = typeof document === 'object' && document !== null ? document : null;
  if (!doc) return fallbackPageContextIds;
  let map = pageContextIdsByDocument.get(doc);
  if (!map) {
    map = new Map<string, string>();
    pageContextIdsByDocument.set(doc, map);
  }
  return map;
}

function buildPageContextWireFields(
  pageContext: string | undefined,
): {pageContext?: string; pageContextId?: string; newlyRegisteredId?: string} {
  if (!pageContext) return {pageContext};
  if (import.meta.env.BROWSER === 'userscript' || pageContext.length < PAGE_CONTEXT_ID_MIN_CHARS) {
    return {pageContext};
  }
  const existing = getDocumentPageContextIds().get(pageContext);
  if (existing) return {pageContextId: existing};
  const pageContextId = sha256Hex(pageContext).slice(0, 16);
  // 首单随请求携带 pageContext + pageContextId（0 额外 IPC 往返）；成功后记入本地表，后续仅发 pageContextId。
  return {pageContext, pageContextId, newlyRegisteredId: pageContextId};
}

function markPageContextRegistered(pageContext: string | undefined, pageContextId: string | undefined): void {
  if (!pageContext || !pageContextId) return;
  const cache = getDocumentPageContextIds();
  cache.delete(pageContext);
  cache.set(pageContext, pageContextId);
  if (cache.size > PAGE_CONTEXT_ID_CACHE_LIMIT) {
    cache.delete(cache.keys().next().value!);
  }
}

function isUnknownPageContextError(error: unknown): boolean {
  return error instanceof TranslationRequestError && error.code === TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE;
}

function isStreamDisconnectedError(error: unknown): boolean {
  return error instanceof TranslationRequestError && error.code === 'TRANSLATION_STREAM_DISCONNECTED';
}

function createStreamDisconnectedError(): TranslationRequestError {
  return new TranslationRequestError({
    marker: TRANSLATION_ERROR_MARKER,
    message: '流式翻译通道已断开',
    kind: 'network',
    retryable: true,
    code: 'TRANSLATION_STREAM_DISCONNECTED',
  });
}

function invokeSegmentSafely(
  onSegment: (index: number, text: string) => void,
  index: number,
  text: string,
): void {
  try {
    onSegment(index, text);
  } catch (error) {
    console.warn('[FluentRead] 流式翻译分段回调异常:', error);
  }
}

function invokeDeltaSafely(
  onDelta: (delta: string, accumulated: string) => void,
  delta: string,
  accumulated: string,
): void {
  try {
    onDelta(delta, accumulated);
  } catch (error) {
    console.warn('[FluentRead] 流式翻译增量回调异常:', error);
  }
}

interface ActiveStreamPortRequest {
  onSegment?: (index: number, text: string) => void;
  onDelta?: (delta: string, accumulated: string) => void;
  accumulated: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

interface StreamPortLike {
  postMessage(message: unknown): void;
  onMessage: {addListener(listener: (event: unknown) => void): void};
  onDisconnect: {addListener(listener: () => void): void};
}

let sharedStreamPort: StreamPortLike | null = null;
const activeStreamRequests = new Map<string, ActiveStreamPortRequest>();

function getOrCreateTranslationStreamPort(): StreamPortLike | null {
  if (import.meta.env.BROWSER === 'userscript') return null;
  if (sharedStreamPort) return sharedStreamPort;
  const connect = (browser.runtime as {connect?: (info: {name: string}) => StreamPortLike} | undefined)?.connect;
  if (typeof connect !== 'function') return null;
  const port = connect.call(browser.runtime, {name: TRANSLATION_STREAM_PORT_NAME});
  sharedStreamPort = port;
  port.onMessage.addListener((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const event = raw as Partial<TranslationStreamPortEvent>;
    if (typeof event.requestId !== 'string') return;
    const entry = activeStreamRequests.get(event.requestId);
    if (!entry) return;
    if (event.type === 'segment' && typeof event.index === 'number' && typeof event.text === 'string') {
      if (entry.onSegment) invokeSegmentSafely(entry.onSegment, event.index, event.text);
      return;
    }
    if (event.type === 'delta' && typeof event.delta === 'string') {
      if (entry.onDelta) {
        const nextAccumulated = event.reset === true ? event.delta : entry.accumulated + event.delta;
        entry.accumulated = nextAccumulated;
        if (event.delta || event.reset === true) {
          invokeDeltaSafely(entry.onDelta, event.delta, nextAccumulated);
        }
      }
      return;
    }
    if (event.type === 'done') {
      activeStreamRequests.delete(event.requestId);
      entry.resolve(event.result);
      return;
    }
    if (event.type === 'error') {
      activeStreamRequests.delete(event.requestId);
      try {
        unwrapTranslationResponse(event.error);
        entry.reject(new Error('流式翻译返回异常'));
      } catch (unwrapped) {
        entry.reject(unwrapped);
      }
    }
  });
  port.onDisconnect.addListener(() => {
    sharedStreamPort = null;
    const pending = [...activeStreamRequests.values()];
    activeStreamRequests.clear();
    for (const entry of pending) {
      entry.reject(createStreamDisconnectedError());
    }
  });
  return port;
}

async function sendMessageWithPageContextRecovery<T>(
  message: TranslationRequestMessage,
  rawPageContext: string | undefined,
  newlyRegisteredId: string | undefined,
  timeout: number,
  options: TranslateOptions,
  retryPolicy: TranslationRetryPolicy,
  parse: (response: unknown) => T,
  cancellable: boolean,
): Promise<T> {
  try {
    const result = await requestWithRetry(message, timeout, options, retryPolicy, parse, cancellable);
    markPageContextRegistered(rawPageContext, newlyRegisteredId);
    return result;
  } catch (error) {
    if (!rawPageContext || !message.pageContextId || message.pageContext || !isUnknownPageContextError(error)) {
      throw error;
    }
    // Service Worker 重启淘汰内存表后随原请求附带 pageContext + pageContextId 单次重发并重新登记。
    getDocumentPageContextIds().delete(rawPageContext);
    const refreshedId = sha256Hex(rawPageContext).slice(0, 16);
    const nextMessage: TranslationRequestMessage = {
      ...message,
      pageContext: rawPageContext,
      pageContextId: refreshedId,
    };
    const recovered = await requestWithRetry(nextMessage, timeout, options, retryPolicy, parse, cancellable);
    markPageContextRegistered(rawPageContext, refreshedId);
    return recovered;
  }
}

/** 测试或会话清理时重置已注册的 pageContextId 缓存。 */
export function resetRegisteredPageContextIdsForTesting(): void {
  getDocumentPageContextIds().clear();
}

function createTranslationClientRequestId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) return `translation-${randomUuid}`;
  translationRequestSequence += 1;
  return `translation-${translationRequestNonce}-${translationRequestSequence}`;
}

function getBaseTranslationTimeout(service: string, batch = false): number {
  if (service === services.chromeTranslator) return batch ? DEFAULT_TRANSLATION_TIMEOUT_MS : DEFAULT_CHROME_TRANSLATION_TIMEOUT_MS;
  if (service === services.localTranslation) return DEFAULT_LOCAL_TRANSLATION_TIMEOUT_MS;
  return servicesType.isAI(service)
    ? normalizeAiRequestTimeoutMs(config.aiRequestTimeoutMs) + TRANSLATION_RESPONSE_GRACE_MS
    : DEFAULT_TRANSLATION_TIMEOUT_MS;
}

/** 设置秒数属于后台 AI 预算；页面额外等待一秒收取后台超时结果。批量 Chrome 沿用 45 秒，单条允许模型准备；本地模型使用 120 秒推理预算；开启智能分级路由时同时覆盖快速档与深度档服务超时；显式 timeout 保留既有总等待语义。 */
export function getTranslationTimeout(service: string, explicitTimeout?: number, batch = false): number {
  if (explicitTimeout !== undefined) return explicitTimeout;
  let timeout = getBaseTranslationTimeout(service, batch);
  const smartRouting = config.smartRouting;
  if (smartRouting?.enabled && smartRouting.mode !== 'thinking-only') {
    if (smartRouting.fastService) timeout = Math.max(timeout, getBaseTranslationTimeout(smartRouting.fastService, batch));
    if (smartRouting.deepService) timeout = Math.max(timeout, getBaseTranslationTimeout(smartRouting.deepService, batch));
  }
  return timeout;
}

function assertTranslationServiceEnabled(service: string): void {
  if (!isTranslationServiceDisabled(config.disabledTranslationServices, service)) return;
  throw new TranslationRequestError({
    marker: TRANSLATION_ERROR_MARKER,
    message: TRANSLATION_SERVICE_DISABLED_MESSAGE,
    kind: 'bad-request',
    retryable: false,
    code: 'TRANSLATION_SERVICE_DISABLED',
  });
}

function persistCountIncrement(delta: number, operationId: string): Promise<number> {
  return requestConfigCountIncrement(
    delta,
    browser.runtime.sendMessage.bind(browser.runtime),
    operationId,
  );
}

const translationCountPersistence = createConfigCountPersistenceQueue({
  delayMs: TRANSLATION_COUNT_SAVE_INTERVAL,
  retryDelayMs: COUNT_SAVE_RETRY_INTERVAL,
  maxAutomaticRetries: COUNT_SAVE_MAX_AUTOMATIC_RETRIES,
  persist: persistCountIncrement,
  onError: (error) => console.error('[FluentRead] 保存翻译计数失败:', error),
});
const videoCountPersistence = createConfigCountPersistenceQueue({
  delayMs: VIDEO_COUNT_SAVE_INTERVAL,
  retryDelayMs: COUNT_SAVE_RETRY_INTERVAL,
  maxAutomaticRetries: COUNT_SAVE_MAX_AUTOMATIC_RETRIES,
  persist: persistCountIncrement,
  onError: (error) => console.error('[FluentRead] 保存视频翻译计数失败:', error),
});

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

function shouldRetryTranslationRequest(
  error: unknown,
  aiSdkService: boolean,
  explicitRetryPolicy: boolean,
): boolean {
  if (!isRetryableTranslationError(error)) return false;
  if (!aiSdkService || explicitRetryPolicy) return true;

  // AI SDK 已自行穷尽 HTTP 429/5xx 重试；其浏览器 fetch 路径不会重试被拒绝的
  // Promise，因此只在该传输边界增加少量外层兜底。runtime 消息失败采用相同策略。
  return !(error instanceof TranslationRequestError) || error.kind === 'network';
}

interface TranslationRetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  explicitRetryPolicy: boolean;
}

function normalizeExplicitRetryDelay(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function getTranslationRetryPolicy(options: TranslateOptions, service: string): TranslationRetryPolicy {
  const configuredMaxRetries = normalizeTranslationMaxRetries(config.translationMaxRetries);
  const maxRetries = options.maxRetries !== undefined
    ? normalizeTranslationMaxRetries(options.maxRetries)
    : configuredMaxRetries;
  const baseDelayMs = options.retryDelay !== undefined
    ? normalizeExplicitRetryDelay(options.retryDelay, 1000)
    : normalizeTranslationBackoffBaseMs(config.translationBackoffBaseMs);
  const configuredMaxDelayMs = normalizeTranslationBackoffMaxMs(config.translationBackoffMaxMs);
  const maxDelayMs = options.retryMaxDelay !== undefined
    ? Math.max(baseDelayMs, normalizeExplicitRetryDelay(options.retryMaxDelay, baseDelayMs))
    : Math.max(baseDelayMs, configuredMaxDelayMs);

  // AI SDK 已在 provider 内部处理 HTTP 429/5xx；不显式覆盖 maxRetries 时仍沿用
  // 其外围只对浏览器网络失败做额外兜底的判定，调用方显式传值才会改变该边界。
  return {
    // 免费聚合和谷歌已在一个总预算内换线，不能再按全局重试次数重跑候选池。
    maxRetries: service === services.freeTranslation || service === services.google ? 0 : maxRetries,
    baseDelayMs,
    maxDelayMs,
    explicitRetryPolicy: options.maxRetries !== undefined,
  };
}

function getTranslationRetryDelay(
  error: unknown,
  retryCount: number,
  policy: TranslationRetryPolicy,
): number {
  const exponentialDelay = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * (2 ** Math.min(retryCount, 30)),
  );
  const retryAfterMs = error instanceof TranslationRequestError
    && typeof error.retryAfterMs === 'number'
    && Number.isFinite(error.retryAfterMs)
    && error.retryAfterMs >= 0
    ? error.retryAfterMs
    : 0;
  // 服务端 Retry-After 是明确的节流信号，不能被本地上限缩短。
  return Math.max(exponentialDelay, retryAfterMs);
}

async function requestWithRetry<T>(
  message: TranslationRequestMessage,
  timeout: number,
  options: TranslateOptions,
  policy: TranslationRetryPolicy,
  parse: (response: unknown) => T,
  cancellable: boolean,
): Promise<T> {
  const service = message.serviceOverride!;
  const {signal, queueSession = getDefaultTranslationQueueSession(), priority} = options;
  const aiSdkService = servicesType.isAiSdk(service);
  let deadlineAt: number | undefined;
  let retry: Parameters<typeof enqueueTranslation>[3];
  for (let retryCount = 0; ; retryCount += 1) {
    try {
      return await enqueueTranslation(async lease => {
        const now = Date.now();
        deadlineAt ??= now + timeout;
        const remaining = deadlineAt - now;
        if (retry && now >= retry.deadlineAt) throw retry.error;
        return parse(await waitForRequest({
          ...message,
          requestTimeoutMs: Math.max(1_000, remaining - TRANSLATION_RESPONSE_GRACE_MS),
        }, remaining, signal, lease, cancellable));
      }, queueSession, signal, retry, priority);
    } catch (error) {
      if (isAbortError(error) || error instanceof TranslationQueueCancelledError
        || retryCount >= policy.maxRetries || deadlineAt === undefined
        || !shouldRetryTranslationRequest(error, aiSdkService, policy.explicitRetryPolicy)) throw error;
      const delayMs = getTranslationRetryDelay(error, retryCount, policy);
      // 至少保留后台最短的 1 秒预算和回包余量，避免把原始限流错误等成笼统超时。
      const latestStart = deadlineAt - TRANSLATION_RESPONSE_GRACE_MS - 1_000;
      if (delayMs >= latestStart - Date.now()) throw error;
      retry = {delayMs, deadlineAt: latestStart, error};
    }
  }
}

function waitForRequest<T>(
  message: TranslationRequestMessage,
  timeout: number,
  signal?: AbortSignal,
  lease?: TranslationQueueLease,
  cancellable = false,
): Promise<T> {
  throwIfAborted(signal);
  const clientRequestId = cancellable ? createTranslationClientRequestId() : undefined;
  const requestMessage = clientRequestId
    ? {...message, clientRequestId} satisfies TranslationRuntimeRequestMessage
    : message;
  const request: PromiseLike<T> = browser.runtime.sendMessage(requestMessage) as PromiseLike<T>;
  let cancellationNotified = false;
  const notifyCancellation = () => {
    if (cancellationNotified || !clientRequestId) return;
    cancellationNotified = true;
    try {
      void Promise.resolve(browser.runtime.sendMessage({
        type: TRANSLATION_CANCEL_MESSAGE_TYPE,
        clientRequestId,
      })).catch(() => undefined);
    } catch {
      // 页面卸载时 runtime.sendMessage 可能同步抛错；取消通知仅尽力而为。
    }
  };
  const transportSettlement = new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
    };
    const timer = setTimeout(() => finish(() => {
      notifyCancellation();
      reject(new Error('翻译请求超时'));
    }), timeout);
    Promise.resolve(request).then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });

  // 调用方可立即停止等待；队列槽位仍持有到原 runtime 传输回应。
  // typed cancel 会让后台 broker 尽快中止并促使该传输收口。
  lease?.holdUntil(transportSettlement);
  if (!signal) return transportSettlement;

  return new Promise<T>((resolve, reject) => {
    let callerSettled = false;
    const finishCaller = (callback: () => void) => {
      if (callerSettled) return;
      callerSettled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finishCaller(() => {
      notifyCancellation();
      reject(createAbortError());
    });
    signal.addEventListener('abort', onAbort, {once: true});
    if (signal.aborted) {
      onAbort();
      return;
    }
    transportSettlement.then(
      (value) => finishCaller(() => resolve(value)),
      (error) => finishCaller(() => reject(error)),
    );
  });
}

function scheduleTranslationCountSave(): void {
  translationCountPersistence.record();
}

function flushTranslationCountSave(): void {
  void translationCountPersistence.flush();
}

function scheduleVideoCountSave(): void {
  videoCountPersistence.record();
}

function flushVideoCountSave(): void {
  void videoCountPersistence.flush();
}

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('pagehide', () => {
    flushTranslationCountSave();
    flushVideoCountSave();
  });
}

/** 在任何语言预检、上下文或排队等待前，冻结单条和数组共用的请求字段。 */
function captureTextRequest(options: TranslateOptions, batch = false) {
  const glossary = captureTranslationGlossaryOptions(options);
  const service = options.serviceOverride || config.service;
  assertTranslationServiceEnabled(service);
  const model = resolveConfiguredModel(
    options.modelOverride || config.model[service],
    options.modelOverride || config.customModel[service],
  );
  const allowSmartRouting = !options.serviceOverride && config.smartRouting?.enabled === true;
  return {
    timeout: getTranslationTimeout(service, options.timeout, batch),
    retryPolicy: getTranslationRetryPolicy(options, service),
    excludedLanguages: Object.freeze([...(options.excludedLanguages ?? [])]),
    fields: {
      ...glossary,
      ...getTranslationLanguages(options),
      serviceOverride: service,
      modelOverride: model,
      thinkingOverride: options.thinkingOverride ?? resolveModelThinkingPreference(config.modelThinking, service, model),
      ...(allowSmartRouting ? {allowSmartRouting: true} : {}),
      enableNativeBatch: options.enableNativeBatch ?? isNativeTranslationBatchEnabled(service, config.nativeBatchTranslationEnabled),
      useCache: options.useCache === undefined ? config.useCache : options.useCache,
      ...(options.discourseContext ? {discourseContext: options.discourseContext.slice(0, 2400)} : {}),
      ...(options.subtitleContext ? {subtitleContext: options.subtitleContext.slice(0, SUBTITLE_CONTEXT_LIMIT)} : {}),
      ...(options.enableAIContext !== undefined ? {enableAIContext: options.enableAIContext} : {}),
      ...(options.maxRetries !== undefined ? {maxRetries: normalizeTranslationMaxRetries(options.maxRetries)} : {}),
    },
  };
}

async function shouldSkipSingleTranslation(
  origin: string,
  targetLanguage: string,
  excludedLanguages: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  if (shouldSkipTranslationForTarget(origin, targetLanguage, excludedLanguages)) return true;
  const skipped = await shouldSkipTranslationWithEvidence(origin, targetLanguage, excludedLanguages, signal);
  throwIfAborted(signal);
  return skipped;
}

/**
 * 翻译API的统一入口
 * 所有翻译请求都应该通过此函数发送，以便集中管理队列和重试逻辑
 *
 * @param origin 原始文本
 * @param context 上下文信息，通常是页面标题
 * @param options 翻译选项
 * @returns 翻译结果的Promise
 */
export async function translateText(origin: string, context: string = document.title, options: TranslateOptions = {}): Promise<string> {
  options = {...options};
  const {signal, skipLanguageDetection = false} = options;
  const {fields, timeout, retryPolicy, excludedLanguages} = captureTextRequest(options);
  const {serviceOverride: selectedService, modelOverride: selectedModel, targetLanguage} = fields;
  throwIfAborted(signal);
  if (!origin || !/\S/u.test(origin)) return origin || '';

  // 本地已确认的文本直接保留；补充检测在上下文提取、队列和凭据检查之前完成。
  if (!skipLanguageDetection && await shouldSkipSingleTranslation(origin, targetLanguage, excludedLanguages, signal)) {
    return origin;
  }
  assertTranslationCredentials(selectedService, selectedModel);

  const pageContext = await resolvePageContext(
    options.pageContext,
    selectedService,
    selectedModel,
    options.enableAIContext,
    signal,
  );
  throwIfAborted(signal);
  const {newlyRegisteredId, ...pageContextWire} = buildPageContextWireFields(pageContext);

  const priority: TranslationRequestPriority = options.priority ?? 'interactive';
  const result = await sendMessageWithPageContextRecovery({
    ...fields,
    priority,
    context,
    ...pageContextWire,
    origin,
    ...(options.validateTranslationSlots === true ? {validateTranslationSlots: true} : {}),
    ...(options.validateInlineCodeTranslation === true ? {validateInlineCodeTranslation: true} : {}),
    ...((selectedService === services.chromeTranslator || selectedService === services.localTranslation)
      && fields.sourceLanguage === 'auto'
      && options.sourceLanguageDetectionText?.trim()
      ? {sourceLanguageDetectionText: options.sourceLanguageDetectionText}
      : {}),
  }, pageContext, newlyRegisteredId, timeout, {...options, priority}, retryPolicy, response => {
    const text = unwrapTranslationResponse<string>(response);
    // 槽包保留真实响应，由调用方解析并回退。
    return !text && options.validateTranslationSlots !== true && options.validateInlineCodeTranslation !== true
      ? origin : text;
  }, Boolean(signal) || selectedService === services.chromeTranslator || selectedService === services.localTranslation);
  // 只统计已成功完成的调用；同一富文本回退产生的短请求仍由延迟队列合并落盘。
  scheduleTranslationCountSave();
  return result;
}

/**
 * 批量翻译纯文本片段。用于仅译文模式保留原始 DOM 结构，避免机器翻译接口修改标签和属性。
 */
export async function translateTextBatch(
  origins: string[],
  context: string = document.title,
  options: TranslateOptions = {},
): Promise<string[]> {
  if (origins.length === 0) return [];
  origins = [...origins];
  options = {...options};
  const {signal, skipLanguageDetection = false} = options;
  const {fields, timeout, retryPolicy, excludedLanguages} = captureTextRequest(options, true);
  const {serviceOverride: selectedService, modelOverride: selectedModel, targetLanguage} = fields;
  throwIfAborted(signal);
  // 与单条请求共用证据；快照固定目标语言，重试不重算索引，也不会把已跳过的槽重新提交。
  let pendingIndexes = origins.flatMap((origin, index) =>
    skipLanguageDetection || !shouldSkipTranslationForTarget(origin, targetLanguage, excludedLanguages) ? [index] : []);
  if (!skipLanguageDetection && pendingIndexes.length > 0) {
    // 同一批次中的重复文本只需执行一次语言预检，避免重复触发本地统计或浏览器检测。
    const evidenceByText = new Map<string, Promise<boolean>>();
    const skipped = await Promise.all(pendingIndexes.map(index => {
      const origin = origins[index]!;
      let check = evidenceByText.get(origin);
      if (!check) {
        check = shouldSkipTranslationWithEvidence(origin, targetLanguage, excludedLanguages, signal);
        evidenceByText.set(origin, check);
      }
      return check;
    }));
    throwIfAborted(signal);
    pendingIndexes = pendingIndexes.filter((_index, resultIndex) => !skipped[resultIndex]);
  }
  if (pendingIndexes.length === 0) return [...origins];
  assertTranslationCredentials(selectedService, selectedModel);
  const pendingOrigins = pendingIndexes.map(index => origins[index]!);
  const pageContext = await resolvePageContext(
    options.pageContext,
    selectedService,
    selectedModel,
    options.enableAIContext,
    signal,
  );
  throwIfAborted(signal);
  const {newlyRegisteredId, ...pageContextWire} = buildPageContextWireFields(pageContext);
  const priority: TranslationRequestPriority = options.priority ?? 'batch';

  const result = await sendMessageWithPageContextRecovery({
    ...fields,
    priority,
    context,
    ...pageContextWire,
    origin: pendingOrigins,
    ...(import.meta.env.BROWSER !== 'userscript' && options.documentBatch === true ? {documentBatch: true} : {}),
    ...(options.aiMultiSegment === true ? {aiMultiSegment: true} : {}),
  }, pageContext, newlyRegisteredId, timeout, {...options, priority}, retryPolicy, response => {
    const result = unwrapTranslationResponse<string[]>(response);

    if (!Array.isArray(result)
      || result.length !== pendingOrigins.length
      || Array.from({length: pendingOrigins.length}, (_, index) => result[index])
        .some(item => typeof item !== 'string')) {
      throw new Error('批量翻译返回格式异常');
    }

    const translated = [...origins];
    pendingIndexes.forEach((originalIndex, resultIndex) => { translated[originalIndex] = result[resultIndex]!; });
    return translated;
  }, Boolean(signal) || selectedService === services.chromeTranslator || selectedService === services.localTranslation);
  scheduleTranslationCountSave();
  return result;
}

function sendPortTranslationRequest<T>(
  payload: TranslationRequestMessage,
  timeout: number,
  signal: AbortSignal | undefined,
  lease: TranslationQueueLease,
  handlers: {
    onSegment?: (index: number, text: string) => void;
    onDelta?: (delta: string, accumulated: string) => void;
    parseResult: (value: unknown) => T;
  },
): Promise<T> {
  throwIfAborted(signal);
  const activePort = getOrCreateTranslationStreamPort();
  if (!activePort) {
    return Promise.reject(new Error('翻译流式通道不可用'));
  }
  const requestId = createTranslationClientRequestId();
  const settlement = new Promise<T>((resolve, reject) => {
    const finish = (cb: () => void) => {
      clearTimeout(timer);
      activeStreamRequests.delete(requestId);
      signal?.removeEventListener('abort', onAbort);
      cb();
    };
    const onAbort = () => finish(() => {
      try { activePort.postMessage({type: 'cancel', requestId}); } catch { /* 通道已关闭。 */ }
      reject(createAbortError());
    });
    const timer = setTimeout(() => finish(() => {
      try { activePort.postMessage({type: 'cancel', requestId}); } catch { /* 通道已关闭。 */ }
      reject(new Error('翻译请求超时'));
    }), timeout);
    signal?.addEventListener('abort', onAbort, {once: true});
    activeStreamRequests.set(requestId, {
      onSegment: handlers.onSegment,
      onDelta: handlers.onDelta,
      accumulated: '',
      resolve: (value) => finish(() => {
        try {
          resolve(handlers.parseResult(value));
        } catch (error) {
          reject(error);
        }
      }),
      reject: (error) => finish(() => reject(error)),
    });
    try {
      activePort.postMessage({type: 'translate', requestId, message: payload});
    } catch (error) {
      finish(() => reject(error));
    }
  });
  lease.holdUntil(settlement);
  return settlement;
}

async function runStreamingPortWithRecovery<T>(params: {
  basePayload: TranslationRequestMessage;
  pageContext: string | undefined;
  newlyRegisteredId: string | undefined;
  timeout: number;
  signal: AbortSignal | undefined;
  queueSession: TranslationQueueSession;
  priority: TranslationRequestPriority;
  sendOverPort: (payload: TranslationRequestMessage, budgetMs: number, lease: TranslationQueueLease) => Promise<T>;
  fallbackInLease: (
    lease: TranslationQueueLease,
    payload: TranslationRequestMessage,
    remainingBudget: number,
  ) => Promise<T>;
}): Promise<T> {
  const {basePayload, pageContext, newlyRegisteredId, timeout, signal, queueSession, priority, sendOverPort, fallbackInLease} = params;
  const startedAt = Date.now();
  const runAttempt = (payload: TranslationRequestMessage, budgetMs: number) => enqueueTranslation(
    async lease => {
      try {
        return await sendOverPort(payload, budgetMs, lease);
      } catch (error) {
        if (isStreamDisconnectedError(error)) {
          const remainingBudget = timeout - (Date.now() - startedAt);
          if (signal?.aborted || remainingBudget <= TRANSLATION_RESPONSE_GRACE_MS + 1_000) {
            throw error;
          }
          return await fallbackInLease(lease, payload, remainingBudget);
        }
        throw error;
      }
    },
    queueSession,
    signal,
    undefined,
    priority,
  );
  try {
    const result = await runAttempt(basePayload, timeout);
    markPageContextRegistered(pageContext, newlyRegisteredId);
    return result;
  } catch (error) {
    if (!pageContext || !basePayload.pageContextId || basePayload.pageContext || !isUnknownPageContextError(error)) {
      throw error;
    }
    // Service Worker 重启淘汰内存表后随流式请求附带 pageContext + pageContextId 单次重发并重新登记，扣除已耗预算。
    const remainingBudget = timeout - (Date.now() - startedAt);
    if (signal?.aborted || remainingBudget <= TRANSLATION_RESPONSE_GRACE_MS + 1_000) {
      throw error;
    }
    getDocumentPageContextIds().delete(pageContext);
    const refreshedId = sha256Hex(pageContext).slice(0, 16);
    const recoveryPayload: TranslationRequestMessage = {
      ...basePayload,
      pageContext,
      pageContextId: refreshedId,
      requestTimeoutMs: Math.max(1_000, remainingBudget - TRANSLATION_RESPONSE_GRACE_MS),
    };
    const recovered = await runAttempt(recoveryPayload, remainingBudget);
    markPageContextRegistered(pageContext, refreshedId);
    return recovered;
  }
}

/**
 * 经持久 chrome.runtime.Port 发起单条 AI 文本增量流式翻译：收到译文 token 增量即触发 onDelta；
 * 不支持流式、非 AI 服务或协议校验场景自动透明降级到 translateText。
 */
export async function translateTextStreaming(
  origin: string,
  context: string = document.title,
  options: TranslateOptions = {},
  onDelta?: (delta: string, accumulated: string) => void,
): Promise<string> {
  if (!onDelta || !origin || !/\S/u.test(origin)
    || options.validateTranslationSlots === true
    || options.validateInlineCodeTranslation === true) {
    return translateText(origin, context, options);
  }
  const opts = {...options};
  const selectedService = opts.serviceOverride || config.service;
  if (!servicesType.isAI(selectedService) || !getOrCreateTranslationStreamPort()) {
    return translateText(origin, context, opts);
  }
  const {signal, skipLanguageDetection = false, queueSession = getDefaultTranslationQueueSession()} = opts;
  const {fields, timeout, excludedLanguages} = captureTextRequest(opts);
  const {modelOverride: selectedModel, targetLanguage} = fields;
  const priority: TranslationRequestPriority = opts.priority ?? 'interactive';
  throwIfAborted(signal);

  if (!skipLanguageDetection && await shouldSkipSingleTranslation(origin, targetLanguage, excludedLanguages, signal)) {
    return origin;
  }
  assertTranslationCredentials(selectedService, selectedModel);
  const pageContext = await resolvePageContext(
    opts.pageContext,
    selectedService,
    selectedModel,
    opts.enableAIContext,
    signal,
  );
  throwIfAborted(signal);
  const {newlyRegisteredId, ...pageContextWire} = buildPageContextWireFields(pageContext);
  const basePayload: TranslationRequestMessage = {
    ...fields,
    priority,
    context,
    ...pageContextWire,
    origin,
    requestTimeoutMs: Math.max(1_000, timeout - TRANSLATION_RESPONSE_GRACE_MS),
  };

  const streamResult = await runStreamingPortWithRecovery({
    basePayload,
    pageContext,
    newlyRegisteredId,
    timeout,
    signal,
    queueSession,
    priority,
    sendOverPort: (payload, budgetMs, lease) => sendPortTranslationRequest(
      payload,
      budgetMs,
      signal,
      lease,
      {
        onDelta,
        parseResult: (value) => {
          if (typeof value !== 'string') throw new Error('单条翻译返回格式异常');
          return value || origin;
        },
      },
    ),
    fallbackInLease: async (lease, payload, remainingBudget) => {
      const response = await waitForRequest({
        ...payload,
        requestTimeoutMs: Math.max(1_000, remainingBudget - TRANSLATION_RESPONSE_GRACE_MS),
      }, remainingBudget, signal, lease, Boolean(signal));
      const text = unwrapTranslationResponse<string>(response);
      return text || origin;
    },
  });
  scheduleTranslationCountSave();
  return streamResult;
}

/**
 * 经持久 chrome.runtime.Port 发起流式 AI 多段批量翻译：每完成一段即触发 onSegment，
 * Port 不可用时自动透明降级到 translateTextBatch。
 */
export async function translateTextBatchStreaming(
  origins: string[],
  context: string = document.title,
  options: TranslateOptions = {},
  onSegment?: (index: number, translation: string) => void,
): Promise<string[]> {
  if (!onSegment || origins.length === 0) {
    return translateTextBatch(origins, context, options);
  }
  if (!getOrCreateTranslationStreamPort()) {
    return translateTextBatch(origins, context, options);
  }
  const copiedOrigins = [...origins];
  const opts = {...options};
  const {signal, skipLanguageDetection = false, queueSession = getDefaultTranslationQueueSession()} = opts;
  const {fields, timeout, excludedLanguages} = captureTextRequest(opts, true);
  const {serviceOverride: selectedService, modelOverride: selectedModel, targetLanguage} = fields;
  const priority: TranslationRequestPriority = opts.priority ?? 'batch';
  throwIfAborted(signal);

  let pendingIndexes = copiedOrigins.flatMap((origin, index) => (
    skipLanguageDetection || !shouldSkipTranslationForTarget(origin, targetLanguage, excludedLanguages) ? [index] : []
  ));
  if (!skipLanguageDetection && pendingIndexes.length > 0) {
    const evidenceByText = new Map<string, Promise<boolean>>();
    const skipped = await Promise.all(pendingIndexes.map(index => {
      const origin = copiedOrigins[index]!;
      let check = evidenceByText.get(origin);
      if (!check) {
        check = shouldSkipTranslationWithEvidence(origin, targetLanguage, excludedLanguages, signal);
        evidenceByText.set(origin, check);
      }
      return check;
    }));
    throwIfAborted(signal);
    pendingIndexes = pendingIndexes.filter((_index, resultIndex) => !skipped[resultIndex]);
  }
  if (pendingIndexes.length === 0) {
    copiedOrigins.forEach((text, index) => invokeSegmentSafely(onSegment, index, text));
    return copiedOrigins;
  }
  assertTranslationCredentials(selectedService, selectedModel);
  const pendingOrigins = pendingIndexes.map(index => copiedOrigins[index]!);
  const pageContext = await resolvePageContext(
    opts.pageContext,
    selectedService,
    selectedModel,
    opts.enableAIContext,
    signal,
  );
  throwIfAborted(signal);
  const {newlyRegisteredId, ...pageContextWire} = buildPageContextWireFields(pageContext);
  const basePayload: TranslationRequestMessage = {
    ...fields,
    priority,
    context,
    ...pageContextWire,
    origin: pendingOrigins,
    ...(import.meta.env.BROWSER !== 'userscript' && opts.documentBatch === true ? {documentBatch: true} : {}),
    aiMultiSegment: true,
    requestTimeoutMs: Math.max(1_000, timeout - TRANSLATION_RESPONSE_GRACE_MS),
  };
  const emittedIndexes = new Set<number>();
  const trackedOnSegment = (index: number, translation: string) => {
    emittedIndexes.add(index);
    invokeSegmentSafely(onSegment, index, translation);
  };
  const streamResult = await runStreamingPortWithRecovery({
    basePayload,
    pageContext,
    newlyRegisteredId,
    timeout,
    signal,
    queueSession,
    priority,
    sendOverPort: (payload, budgetMs, lease) => sendPortTranslationRequest(
      payload,
      budgetMs,
      signal,
      lease,
      {
        onSegment: (subsetIndex, text) => {
          const originalIndex = pendingIndexes[subsetIndex];
          if (originalIndex !== undefined) trackedOnSegment(originalIndex, text);
        },
        parseResult: (value) => {
          if (!Array.isArray(value) || value.length !== pendingIndexes.length
            || value.some(item => typeof item !== 'string')) {
            throw new Error('批量翻译返回格式异常');
          }
          const translated = [...copiedOrigins];
          pendingIndexes.forEach((originalIndex, resultIndex) => { translated[originalIndex] = value[resultIndex]!; });
          return translated;
        },
      },
    ),
    fallbackInLease: async (lease, payload, remainingBudget) => {
      const response = await waitForRequest({
        ...payload,
        requestTimeoutMs: Math.max(1_000, remainingBudget - TRANSLATION_RESPONSE_GRACE_MS),
      }, remainingBudget, signal, lease, Boolean(signal));
      const batchResult = unwrapTranslationResponse<string[]>(response);
      if (!Array.isArray(batchResult)
        || batchResult.length !== pendingOrigins.length
        || Array.from({length: pendingOrigins.length}, (_, index) => batchResult[index])
          .some(item => typeof item !== 'string')) {
        throw new Error('批量翻译返回格式异常');
      }
      const merged = [...copiedOrigins];
      pendingIndexes.forEach((originalIndex, resultIndex) => {
        merged[originalIndex] = batchResult[resultIndex]!;
      });
      merged.forEach((text, index) => {
        if (!emittedIndexes.has(index)) invokeSegmentSafely(onSegment, index, text);
      });
      return merged;
    },
  });
  scheduleTranslationCountSave();
  return streamResult;
}

export interface VideoTranslateContextOptions {
  subtitleContext?: string;
  discourseContext?: string;
  prefetch?: boolean;
}

async function prepareVideoTranslationRequest(
  signal: AbortSignal | undefined,
  sourceLanguage: string | undefined,
  contextOptions: VideoTranslateContextOptions | undefined,
  batch: boolean,
) {
  const glossary = captureTranslationGlossaryOptions({
    glossaryContext: 'video',
    glossaryIds: config.videoGlossaryIds,
  });

  const service = config.videoService || config.service;
  assertTranslationServiceEnabled(service);
  const timeout = servicesType.isAI(service)
    || service === services.localTranslation
    || service === services.chromeTranslator
    ? getTranslationTimeout(service, undefined, batch)
    : 20_000;
  const enableNativeBatch = isNativeTranslationBatchEnabled(service, config.nativeBatchTranslationEnabled);
  const model = getFeatureModelById(config, 'video', service);
  const thinking = resolveVideoModelThinkingPreference(config.modelThinking, config.videoThinkingEffort, service, model);
  const languages = getTranslationLanguages({sourceLanguage});
  const useCache = config.useCache;
  const pageContext = await resolvePageContext(undefined, service, model, undefined, signal);
  throwIfAborted(signal);
  const {newlyRegisteredId, ...pageContextWire} = buildPageContextWireFields(pageContext);
  const retryPolicy = getTranslationRetryPolicy({}, service);
  const subtitleContext = contextOptions?.subtitleContext?.trim().slice(0, SUBTITLE_CONTEXT_LIMIT);
  const discourseContext = contextOptions?.discourseContext?.trim().slice(0, 2400);
  return {
    service,
    enableNativeBatch,
    pageContext,
    newlyRegisteredId,
    timeout,
    retryPolicy,
    baseMessage: {
      ...glossary,
      context: `视频字幕：${typeof document === 'undefined' ? '' : document.title}`,
      ...pageContextWire,
      enableNativeBatch,
      useCache,
      serviceOverride: service,
      modelOverride: model,
      thinkingOverride: thinking,
      sourceLanguage: languages.sourceLanguage,
      targetLanguage: languages.targetLanguage,
      ...(subtitleContext ? {subtitleContext} : {}),
      ...(discourseContext ? {discourseContext} : {}),
    },
  };
}

/**
 * 翻译视频字幕。视频字幕可继承网页默认或独立选择服务，通过 background
 * 统一请求、缓存和错误边界；只发送字幕纯文本及可选有界相邻字幕/篇章参考，允许 X 原语言独立于网页设置。
 */
export async function translateVideoText(
  origin: string,
  signal?: AbortSignal,
  sourceLanguage?: string,
  contextOptions?: VideoTranslateContextOptions,
): Promise<string> {
  if (signal?.aborted) throw createAbortError();
  if (!origin || !/\S/u.test(origin)) return origin || '';
  const {baseMessage, pageContext, newlyRegisteredId, timeout, retryPolicy} =
    await prepareVideoTranslationRequest(signal, sourceLanguage, contextOptions, false);
  const priority: TranslationRequestPriority = contextOptions?.prefetch ? 'batch' : 'interactive';
  const result = await sendMessageWithPageContextRecovery({
    ...baseMessage,
    priority,
    origin,
  }, pageContext, newlyRegisteredId, timeout, {signal, priority}, retryPolicy, unwrapTranslationResponse<string>, true);
  // 视频字幕是高频短文本；成功后才记账，并合并为低频写入。
  scheduleVideoCountSave();
  return result;
}

/**
 * 批量翻译视频字幕。默认走 batch 优先级，非原生合批 AI 服务启用 aiMultiSegment；
 * 响应长度或元素类型不匹配时抛错，交由调用方回退至逐句请求。
 */
export async function translateVideoTextBatch(
  origins: readonly string[],
  signal?: AbortSignal,
  sourceLanguage?: string,
  contextOptions?: VideoTranslateContextOptions,
): Promise<string[]> {
  if (signal?.aborted) throw createAbortError();
  if (origins.length === 0) return [];
  const copied = [...origins];
  const pendingIndexes = copied.flatMap((text, index) => (/\S/u.test(text) ? [index] : []));
  if (pendingIndexes.length === 0) return copied;
  if (pendingIndexes.length === 1) {
    const onlyIndex = pendingIndexes[0]!;
    copied[onlyIndex] = await translateVideoText(copied[onlyIndex]!, signal, sourceLanguage, contextOptions);
    return copied;
  }
  const pendingOrigins = pendingIndexes.map(index => copied[index]!);
  const {service, enableNativeBatch, baseMessage, pageContext, newlyRegisteredId, timeout, retryPolicy} =
    await prepareVideoTranslationRequest(signal, sourceLanguage, contextOptions, true);
  const priority: TranslationRequestPriority = contextOptions?.prefetch === false ? 'interactive' : 'batch';
  const aiMultiSegment = servicesType.isAI(service) && !enableNativeBatch;
  const result = await sendMessageWithPageContextRecovery({
    ...baseMessage,
    priority,
    origin: pendingOrigins,
    ...(aiMultiSegment ? {aiMultiSegment: true} : {}),
  }, pageContext, newlyRegisteredId, timeout, {signal, priority}, retryPolicy, response => {
    const translatedBatch = unwrapTranslationResponse<string[]>(response);
    if (!Array.isArray(translatedBatch)
      || translatedBatch.length !== pendingOrigins.length
      || Array.from({length: pendingOrigins.length}, (_, index) => translatedBatch[index])
        .some(item => typeof item !== 'string')) {
      throw new Error('批量翻译返回格式异常');
    }
    const merged = [...copied];
    pendingIndexes.forEach((originalIndex, resultIndex) => { merged[originalIndex] = translatedBatch[resultIndex]!; });
    return merged;
  }, true);
  scheduleVideoCountSave();
  return result;
}

/**
 * 当用户离开页面或主动取消翻译时，清空翻译队列
 */
export function cancelAllTranslations() {
  if (isDev) {
    console.log('[翻译API] 取消所有等待中的翻译任务');
  }
  clearTranslationQueue();
  getDocumentPageContextIds().clear();
  flushTranslationCountSave();
  flushVideoCountSave();
}

/**
 * 翻译参数接口
 */
export interface TranslateOptions {
  priority?: TranslationRequestPriority;
  glossaryIds?: readonly string[] | null;
  glossaryRevision?: string;
  glossaryContext?: TranslationGlossaryContext;
  /** 最大重试次数 */
  maxRetries?: number;
  /** 重试退避初始间隔(毫秒) */
  retryDelay?: number;
  /** 重试间隔上限(毫秒)；未提供时读取任务调度设置。 */
  retryMaxDelay?: number;
  /** 超时时间(毫秒) */
  timeout?: number;
  /** 是否使用缓存 */
  useCache?: boolean;
  /** 仅对当前请求使用的翻译服务，不改变网页翻译默认服务。 */
  serviceOverride?: string;
  /** 仅对当前请求使用的源语言，不改变通用设置。 */
  sourceLanguage?: string;
  /** 仅对当前请求使用的目标语言，不改变通用设置。 */
  targetLanguage?: string;
  /** 仅对显式传入的本次文本预检生效，不自动套用网页排除配置或发送到 provider。 */
  excludedLanguages?: readonly string[];
  /** 发送给 LLM 的网页参考上下文；未提供时按当前页面自动提取。 */
  pageContext?: string;
  /** 当前单篇材料的有界证据，仅在允许 AI 上下文时交给现有 provider。 */
  discourseContext?: string;
  /** SRT/VTT/ASS 相邻 cue 原文；只用于文档字幕翻译，不改变输出时间轴。 */
  subtitleContext?: string;
  /** 当前请求是否允许 AI 网页上下文；全文翻译用它固定会话启动时策略。 */
  enableAIContext?: boolean;
  /** 本次请求冻结的原生合批设置；全文会话不重新读取后续配置变更。 */
  enableNativeBatch?: boolean;
  /** 内部结构化数据包含有 ASCII 哨兵标记，不应影响源语言检测。 */
  skipLanguageDetection?: boolean;
  /** 仅本地翻译 auto 模式使用：不含结构哨兵的段落语言检测样本。 */
  sourceLanguageDetectionText?: string;
  /** 仅全文翻译内部使用：要求 broker 将多个 AI 段落合并为一次上游请求。 */
  aiMultiSegment?: boolean;
  /** 只由开启多段的文档数组请求使用；普通网页和单条请求不携带。 */
  documentBatch?: boolean;
  /** 仅全文内部的单条槽协议；保留供应商的 string 请求形状，在后台逐槽校验。 */
  validateTranslationSlots?: boolean;
  /** 行内代码的单条标记协议，后台验证后才能缓存。 */
  validateInlineCodeTranslation?: boolean;
  /** DOM 尝试恢复后，取消重试等待并忽略迟到的 runtime 响应。 */
  signal?: AbortSignal;
  /** 一次 DOM 尝试取消时，用于拒绝尚未开始任务的队列作用域。 */
  queueSession?: TranslationQueueSession;
  /** 为文档等独立入口覆盖当前请求的实际模型，不改写网页翻译配置。 */
  modelOverride?: string;
  /** 为会话冻结当前模型的 Thinking 偏好（布尔或档位），不改写持久配置。 */
  thinkingOverride?: ModelThinkingPreference;
}

/** 在任何上下文提取、队列等待和重试前固定术语版本与入口选择。 */
function captureTranslationGlossaryOptions(options: TranslateOptions) {
  return {
    glossaryRevision: options.glossaryRevision ?? readGlossaryRevision(config.glossaryLibraries, config.glossaryEnabled),
    glossaryIds: options.glossaryIds ? Object.freeze([...options.glossaryIds]) : options.glossaryIds,
    ...(options.glossaryContext ? {glossaryContext: options.glossaryContext} : {}),
  };
}

function assertTranslationCredentials(service: string, modelOverride?: string): void {
  // content script 按设计只接收公开配置，因此无法检查 API 凭据。后台请求边界加载
  // 后台加载专用持久凭据后执行权威校验。仅扩展页面按设计能够读取凭据，可保留本地快速失败。
  if (!isTrustedCredentialStorageContext()) return;

  const credentialConfig = modelOverride
    ? {
      ...config,
      model: {...config.model, [service]: modelOverride},
      customModel: {...config.customModel, [service]: modelOverride},
    }
    : config;
  const message = getMissingCredentialMessage(service, credentialConfig);
  if (message) throw new Error(message);
}

async function resolvePageContext(
  suppliedContext: string | undefined,
  serviceOverride: string,
  modelOverride?: string,
  enableAIContextOverride?: boolean,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const service = serviceOverride;
  const selectedModel = resolveConfiguredModel(modelOverride || config.model[service], modelOverride || config.customModel[service]);
  if (!(enableAIContextOverride ?? config.enableAIContext)
    || !(servicesType.isUseAIContext(service, selectedModel) || hasCompositeTranslationAIContext(config, service))) return undefined;
  const supplied = suppliedContext?.trim().slice(0, 4000);
  if (supplied) return supplied;
  throwIfAborted(signal);
  const context = getPageTranslationContext();
  if (!signal) return await context || undefined;

  // 只取消本调用的等待；共享提取继续供其他调用使用，并消费迟到的成功或失败。
  return new Promise<string | undefined>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(createAbortError()));
    signal.addEventListener('abort', onAbort, {once: true});
    void context.then(
      (value) => finish(() => resolve(value || undefined)),
      (error) => finish(() => reject(error)),
    );
    if (signal.aborted) onAbort();
  });
}
