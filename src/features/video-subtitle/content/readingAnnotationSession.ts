/**
 * @file src/features/video-subtitle/content/readingAnnotationSession.ts
 * 文件职责：管理单个视频字幕挂载的读音标注请求、当前句优先级、批量预取与有界内存缓存。
 * 主要内容：同文同语言合并请求，当前句到达时中止过期当前句与在途预取；注入 batchAnnotate 时将同轮预取合并为单次批量调用并保持条目级错误隔离；缓存采用默认 1,000 条 / 256,000 字符双上限的 LRU，关闭、切媒体和销毁后拒绝迟到结果。
 * 模块边界：只调用注入的本地异步标注引擎，不读取配置、DOM、网络、播放器或翻译服务；可见句子的 DOM 提交资格仍由调用方的媒体及句子代次控制。
 */

import {type ReadingAnnotationBatchItemOutcome, type ReadingAnnotationInput, type VideoReadingAnnotation} from '@/src/core/messaging/readingAnnotation';
export type {VideoReadingAnnotation} from '@/src/core/messaging/readingAnnotation';

export type VideoReadingAnnotator = (text: string, language: string, signal: AbortSignal) => Promise<VideoReadingAnnotation | null>;
export type VideoReadingBatchAnnotator = (items: readonly ReadingAnnotationInput[], signal: AbortSignal) => Promise<ReadingAnnotationBatchItemOutcome[]>;

interface SessionOptions {
  maxEntries?: number;
  maxCharacters?: number;
  batchAnnotate?: VideoReadingBatchAnnotator;
}

interface CacheEntry { value: VideoReadingAnnotation | null; characters: number }
interface ReadingJob {
  key: string;
  text: string;
  language: string;
  prefetch: boolean;
  promise: Promise<VideoReadingAnnotation | null>;
  resolve(value: VideoReadingAnnotation | null): void;
  reject(error: unknown): void;
  settled: boolean;
}

export const DEFAULT_READING_CACHE_MAX_ENTRIES = 1_000;
export const DEFAULT_READING_CACHE_MAX_CHARACTERS = 256_000;
const MAX_INPUT_CHARACTERS = 3_000;
const MAX_QUEUED_PREFETCHES = 4;
const normalizeText = (text: string) => text.replace(/[\s\u3000]+/g, ' ').trim();
const normalizeLanguage = (language: string) => language.trim().toLowerCase().replace(/_/g, '-');
const makeKey = (text: string, language: string) => JSON.stringify([language, text]);
const positiveLimit = (value: number | undefined, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
const aborted = () => Object.assign(new Error('读音标注已切换或关闭'), {name: 'AbortError'});

/** 一个挂载只保留一个执行中的单条或批量任务；调用 cancelPending 可关闭，clear 可切换媒体，destroy 为永久释放。 */
export class VideoReadingAnnotationSession {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly jobs = new Map<string, ReadingJob>();
  private queue: ReadingJob[] = [];
  private activeJobs: ReadingJob[] = [];
  private activeController: AbortController | undefined;
  private batchDispatchScheduled = false;
  private characters = 0;
  private disposed = false;
  private visibleRevision = 0;
  private readonly maxEntries: number;
  private readonly maxCharacters: number;
  private readonly batchAnnotate?: VideoReadingBatchAnnotator;

  constructor(private readonly annotate: VideoReadingAnnotator, options: SessionOptions = {}) {
    this.maxEntries = positiveLimit(options.maxEntries, DEFAULT_READING_CACHE_MAX_ENTRIES);
    this.maxCharacters = positiveLimit(options.maxCharacters, DEFAULT_READING_CACHE_MAX_CHARACTERS);
    this.batchAnnotate = options.batchAnnotate;
  }

  get revision(): number { return this.visibleRevision; }

  /** null 表示引擎确认此句无需/不能标注；undefined 表示尚无缓存。读取命中同时刷新 LRU。 */
  peek(text: string, language: string): VideoReadingAnnotation | null | undefined {
    const key = makeKey(normalizeText(text), normalizeLanguage(language));
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  request(text: string, language: string, prefetch = false): Promise<VideoReadingAnnotation | null> {
    if (this.disposed) return Promise.reject(aborted());
    const source = normalizeText(text), sourceLanguage = normalizeLanguage(language);
    if (!source || !sourceLanguage || source.length > MAX_INPUT_CHARACTERS) return Promise.resolve(null);
    const key = makeKey(source, sourceLanguage);

    // 当前句即使命中缓存，也要释放仍在执行的旧句，避免无用分词继续占用引擎。
    if (!prefetch) {
      for (const job of [...this.jobs.values()]) {
        if (job.key !== key && (!job.prefetch || this.activeJobs.includes(job))) this.cancel(job);
      }
    }
    const cached = this.peek(source, sourceLanguage);
    if (cached !== undefined) { this.pump(); return Promise.resolve(cached); }
    const existing = this.jobs.get(key);
    if (existing) {
      if (!prefetch && existing.prefetch) {
        existing.prefetch = false;
        if (!this.activeJobs.includes(existing)) this.queue = [existing, ...this.queue.filter(job => job !== existing)];
      }
      this.pump();
      return existing.promise;
    }

    let resolve!: ReadingJob['resolve'], reject!: ReadingJob['reject'];
    const promise = new Promise<VideoReadingAnnotation | null>((fulfill, fail) => { resolve = fulfill; reject = fail; });
    const job: ReadingJob = {key, text: source, language: sourceLanguage, prefetch, promise, resolve, reject, settled: false};
    this.jobs.set(key, job);
    if (prefetch) this.queue.push(job);
    else this.queue.unshift(job);
    const queuedPrefetches = this.queue.filter(item => item.prefetch);
    while (queuedPrefetches.length > MAX_QUEUED_PREFETCHES) this.cancel(queuedPrefetches.shift()!);
    this.pump();
    return promise;
  }

  /** 丢弃离开近期播放窗口的预取；当前句的工作资格不受预取窗口变化影响。 */
  retainPrefetches(sources: readonly {text: string; language: string}[]): void {
    const retained = new Set(sources.map(source => makeKey(normalizeText(source.text), normalizeLanguage(source.language))));
    for (const job of [...this.jobs.values()]) if (job.prefetch && !retained.has(job.key)) this.cancel(job);
    this.pump();
  }

  cancelPending(): void {
    for (const job of [...this.jobs.values()]) this.cancel(job);
    this.queue = [];
  }

  clear(): void {
    this.cancelPending();
    if (this.cache.size) this.visibleRevision += 1;
    this.cache.clear();
    this.characters = 0;
  }

  destroy(): void { this.disposed = true; this.clear(); }

  private cancel(job: ReadingJob): void {
    job.settled = true;
    this.jobs.delete(job.key);
    this.queue = this.queue.filter(item => item !== job);
    const wasActive = this.activeJobs.includes(job);
    if (wasActive) {
      this.activeJobs = this.activeJobs.filter(item => item !== job);
      if (this.activeJobs.length === 0) {
        this.activeController?.abort();
        this.activeController = undefined;
      }
    }
    job.reject(aborted());
  }

  private pump(): void {
    if (this.disposed || this.activeJobs.length > 0 || this.queue.length === 0) return;
    if (this.batchAnnotate && this.queue[0]!.prefetch) {
      if (this.batchDispatchScheduled) return;
      this.batchDispatchScheduled = true;
      void Promise.resolve().then(() => {
        this.batchDispatchScheduled = false;
        if (this.disposed || this.activeJobs.length > 0 || this.queue.length === 0) return;
        // 任何非预取当前句入队或提升都会同步调用 pump() 并立即抢占执行，微任务到达时队列仅含预取任务。
        const batch = this.queue;
        this.queue = [];
        if (batch.length === 1) this.dispatchSingle(batch[0]!);
        else this.dispatchBatch(batch);
      });
      return;
    }
    this.dispatchSingle(this.queue.shift()!);
  }

  private dispatchSingle(job: ReadingJob): void {
    const controller = new AbortController();
    this.activeJobs = [job];
    this.activeController = controller;
    // 先让同一轮的当前句选择完成；已取消的预取不再进入昂贵引擎。
    void Promise.resolve().then(() => job.settled ? null : this.annotate(job.text, job.language, controller.signal))
      .then(value => this.finish(job, value), error => this.finish(job, null, true, error));
  }

  private dispatchBatch(jobs: ReadingJob[]): void {
    const controller = new AbortController();
    this.activeJobs = [...jobs];
    this.activeController = controller;
    const payload = jobs.map(job => ({text: job.text, language: job.language}));
    void Promise.resolve().then(() => this.batchAnnotate!(payload, controller.signal))
      .then(outcomes => {
        if (!Array.isArray(outcomes) || outcomes.length !== jobs.length) {
          const mismatch = new Error('批量读音标注返回数量不匹配');
          for (const job of jobs) this.finish(job, null, true, mismatch);
          return;
        }
        for (let i = 0; i < jobs.length; i += 1) {
          const job = jobs[i]!;
          const outcome = outcomes[i]!;
          if (outcome.ok) this.finish(job, outcome.result);
          else this.finish(job, null, true, new Error(outcome.error || '读音暂不可用'));
        }
      }, error => {
        for (const job of jobs) this.finish(job, null, true, error);
      });
  }

  private finish(job: ReadingJob, value: VideoReadingAnnotation | null, failed = false, error?: unknown): void {
    if (job.settled) return;
    job.settled = true;
    this.jobs.delete(job.key);
    this.activeJobs = this.activeJobs.filter(item => item !== job);
    if (failed) job.reject(error);
    else {
      const result = value ? Object.freeze({...value}) : null;
      const characters = job.key.length + (result?.text.length || 0);
      if (characters <= this.maxCharacters) {
        this.cache.set(job.key, {value: result, characters});
        this.characters += characters;
        this.visibleRevision += 1;
        while (this.cache.size > this.maxEntries || this.characters > this.maxCharacters) {
          const oldest = this.cache.keys().next().value!;
          this.characters -= this.cache.get(oldest)!.characters;
          this.cache.delete(oldest);
        }
      }
      job.resolve(result);
    }
    if (this.activeJobs.length === 0) {
      this.activeController = undefined;
      this.pump();
    }
  }
}
