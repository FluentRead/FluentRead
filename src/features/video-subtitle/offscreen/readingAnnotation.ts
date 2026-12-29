/**
 * @file src/features/video-subtitle/offscreen/readingAnnotation.ts
 * 文件职责：拥有离屏页面中的唯一读音标注 Worker 与有界请求队列。
 * 主要内容：按需启动模块 Worker，串行处理有界单条与批量请求，取消时立即结算页面等待但保留正在下载或初始化的共享词典；使用独立于重型 ONNX 模型的常驻协调器，避免轻量读音 Worker 与大模型相互驱逐；校验请求编号和回复语言，为首次下载保留有界等待，超时或 Worker 错误后回收实例以允许后续重试，默认按设备内存空闲 60–180 秒后释放词典内存。
 * 模块边界：不在离屏主线程加载词典、分词或转写，不创建离屏文档；浏览器 Worker 创建由 app composition root 注入，纯消息契约由 core 拥有。
 */
import {
  isReadingAnnotationWorkerBatchResponse,
  isReadingAnnotationWorkerResponse,
  READING_ANNOTATION_BATCH_MAX_ITEMS,
  type ReadingAnnotationBatchItemOutcome,
  type ReadingAnnotationInput,
  type VideoReadingAnnotation,
} from '@/src/core/messaging/readingAnnotation';
import {isMessageRecord} from '@/src/core/messaging/validation';
import {READING_ANNOTATION_WORKER_TIMEOUT_MS} from '@/src/core/readingAnnotation';
import {createLocalModelResidencyCoordinator, localModelIdleMs} from '@/src/shared/onnx/modelResidency';

interface Ports {createWorker(): Worker; timeoutMs?: number; idleMs?: number; playbackIdleMs?: number}
interface JobBase {
  id: number;
  signal?: AbortSignal;
  abort(): void;
  settled: boolean;
}
interface SingleJob extends JobBase {
  kind: 'single';
  input: ReadingAnnotationInput;
  resolve(value: VideoReadingAnnotation | null): void;
  reject(error: unknown): void;
}
interface BatchJob extends JobBase {
  kind: 'batch';
  items: ReadingAnnotationInput[];
  resolve(value: ReadingAnnotationBatchItemOutcome[]): void;
  reject(error: unknown): void;
}
type Job = SingleJob | BatchJob;

const READING_ANNOTATION_RESIDENCY_ID = 'reading-annotation';
const READING_ANNOTATION_PLAYBACK_IDLE_MS = 5 * 60_000;
/** 读音标注 Worker 独立常驻协调器，避免与重型 ONNX 模型（Whisper/OCR/TTS/翻译）互相驱逐或阻塞。 */
export const readingAnnotationResidency = createLocalModelResidencyCoordinator({capacity: 1});
const aborted = () => Object.assign(new Error('读音标注已取消'), {name: 'AbortError'});

export function createReadingAnnotationRuntime(ports: Ports) {
  let worker: Worker | undefined;
  let active: Job | undefined;
  let queue: Job[] = [];
  let sequence = 0;
  let disposed = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let releaseResidency: (() => void) | null = null;
  let playbackActive = false;

  const releaseActiveResidency = () => {
    const release = releaseResidency;
    releaseResidency = null;
    release?.();
  };
  const stopWorker = () => {
    if (timeout !== undefined) clearTimeout(timeout);
    if (idle !== undefined) clearTimeout(idle);
    timeout = undefined; idle = undefined;
    releaseActiveResidency();
    readingAnnotationResidency.markDisposed(READING_ANNOTATION_RESIDENCY_ID);
    if (worker) { worker.onmessage = null; worker.onerror = null; worker.onmessageerror = null; worker.terminate(); worker = undefined; }
  };
  const unregisterResidency = readingAnnotationResidency.register({
    id: READING_ANNOTATION_RESIDENCY_ID,
    evict: stopWorker,
  });
  const settle = (job: Job, value: unknown, failed = false, error?: unknown) => {
    if (job.settled) return;
    job.settled = true;
    job.signal?.removeEventListener('abort', job.abort);
    if (failed) job.reject(error);
    else if (job.kind === 'batch') job.resolve(value as ReadingAnnotationBatchItemOutcome[]);
    else job.resolve(value as VideoReadingAnnotation | null);
  };
  const resolveIdleMs = () => {
    const base = ports.idleMs ?? localModelIdleMs();
    if (!playbackActive) return base;
    return Math.max(base, ports.playbackIdleMs ?? READING_ANNOTATION_PLAYBACK_IDLE_MS);
  };
  const scheduleIdle = () => {
    if (idle !== undefined) clearTimeout(idle);
    idle = undefined;
    if (!worker || active || queue.length || disposed) return;
    idle = setTimeout(stopWorker, resolveIdleMs());
  };
  const finish = (value: unknown, failed = false, error?: unknown) => {
    const job = active;
    if (!job) return;
    active = undefined;
    if (timeout !== undefined) clearTimeout(timeout);
    timeout = undefined;
    settle(job, value, failed, error);
    pump();
  };
  const failWorker = (error: unknown) => { stopWorker(); finish(undefined, true, error); };
  const ensureWorker = () => {
    if (worker) return worker;
    const instance = ports.createWorker();
    worker = instance;
    instance.onmessage = event => {
      if (worker !== instance || !active) return;
      const value: unknown = event.data;
      if (!isMessageRecord(value) || value.id !== active.id) return;
      if (active.kind === 'batch') {
        if (!isReadingAnnotationWorkerBatchResponse(value)) { failWorker(new Error('读音标注 Worker 响应格式无效')); return; }
        if (!value.ok) { finish(undefined, true, new Error(value.error)); return; }
        if (value.results.length !== active.items.length) { failWorker(new Error('读音标注 Worker 响应格式无效')); return; }
        for (let i = 0; i < active.items.length; i += 1) {
          const outcome = value.results[i]!;
          if (outcome.ok && outcome.result && outcome.result.language !== active.items[i]!.language) {
            failWorker(new Error('读音标注 Worker 响应语言不匹配'));
            return;
          }
        }
        finish(value.results);
        return;
      }
      if (!isReadingAnnotationWorkerResponse(value)) { failWorker(new Error('读音标注 Worker 响应格式无效')); return; }
      if (!value.ok) { finish(undefined, true, new Error(value.error)); return; }
      if (value.result && value.result.language !== active.input.language) { failWorker(new Error('读音标注 Worker 响应语言不匹配')); return; }
      finish(value.result);
    };
    instance.onerror = () => { if (worker === instance) failWorker(new Error('读音标注 Worker 执行失败')); };
    instance.onmessageerror = () => { if (worker === instance) failWorker(new Error('读音标注 Worker 消息读取失败')); };
    return instance;
  };
  const pump = () => {
    if (active || disposed) return;
    const job = queue.shift();
    if (!job) {
      releaseActiveResidency();
      scheduleIdle();
      return;
    }
    active = job;
    try {
      const instance = ensureWorker();
      releaseResidency ??= readingAnnotationResidency.acquire(READING_ANNOTATION_RESIDENCY_ID, stopWorker);
      timeout = setTimeout(() => failWorker(new Error('读音标注准备超时，请重试')), ports.timeoutMs ?? READING_ANNOTATION_WORKER_TIMEOUT_MS);
      instance.postMessage(job.kind === 'batch' ? {id: job.id, items: job.items} : {id: job.id, ...job.input});
    } catch (error) { failWorker(error); }
  };
  const enqueue = <T>(signal: AbortSignal | undefined, build: (base: JobBase, resolve: (value: T) => void, reject: (error: unknown) => void) => Job): Promise<T> => {
    if (disposed || signal?.aborted) return Promise.reject(aborted());
    if (queue.length >= 16) return Promise.reject(new Error('读音标注队列已满，请稍后重试'));
    if (idle !== undefined) clearTimeout(idle);
    idle = undefined;
    return new Promise<T>((resolve, reject) => {
      const job = build({
        id: ++sequence,
        signal,
        settled: false,
        abort() {
          settle(job, undefined, true, aborted());
          queue = queue.filter(item => item !== job);
          // 在途 Worker 可能正在下载或初始化共享词典，等待其完成后再执行最新任务，避免换句反复重新下载。
          if (active !== job) pump();
        },
      }, resolve, reject);
      signal?.addEventListener('abort', job.abort, {once: true});
      queue.push(job);
      pump();
    });
  };

  return {
    annotate(input: ReadingAnnotationInput, signal?: AbortSignal): Promise<VideoReadingAnnotation | null> {
      // DTO 守卫允许信封字段；只复制正文与语言，内部 Worker 编号始终由本运行时分配。
      return enqueue(signal, (base, resolve, reject) => ({...base, kind: 'single', input: {text: input.text, language: input.language}, resolve, reject}));
    },
    annotateBatch(items: readonly ReadingAnnotationInput[], signal?: AbortSignal): Promise<ReadingAnnotationBatchItemOutcome[]> {
      if (disposed || signal?.aborted) return Promise.reject(aborted());
      if (items.length === 0) return Promise.resolve([]);
      if (items.length > READING_ANNOTATION_BATCH_MAX_ITEMS) return Promise.reject(new Error('批量读音标注数量超限'));
      const payload = items.map(item => ({text: item.text, language: item.language}));
      return enqueue(signal, (base, resolve, reject) => ({...base, kind: 'batch', items: payload, resolve, reject}));
    },
    setPlaybackActive(activePlayback: boolean): void {
      playbackActive = activePlayback;
      scheduleIdle();
    },
    dispose(): void {
      disposed = true;
      if (active) settle(active, undefined, true, aborted());
      for (const job of queue) settle(job, undefined, true, aborted());
      active = undefined; queue = [];
      stopWorker();
      unregisterResidency();
    },
  };
}
