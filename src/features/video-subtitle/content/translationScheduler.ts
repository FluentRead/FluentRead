/**
 * @file src/features/video-subtitle/content/translationScheduler.ts
 * 文件职责：限制视频字幕的翻译并发，避免预取字幕挤占当前播放句子的处理机会。
 * 主要内容：按原文合并等待者、提升当前句优先级、限制预取占用并透传 prefetch 标志；支持将 2-8 条等待中的预取字幕合并为单次批量请求（失败/数量不匹配/空译文自动回退单句重试）；维护 O(1) 等待当前句计数以在两路已满且无当前句待启动或三路全满时跳过队列整理；支持 retainPrefetches 与 abortPrefetchesNotIn 抢占，且不在底层结算前提前归还并发名额。
 * 模块边界：只调度注入的翻译函数，不读取配置、播放器或浏览器消息；调用方管理译文缓存与时间轴。
 */
export interface VideoTranslationSchedulerOptions {
    translateBatch?: (sources: string[], signal: AbortSignal, prefetch: boolean) => Promise<string[]>;
    minBatchSize?: number;
    maxBatchSize?: number;
}

const DEFAULT_MIN_BATCH_SIZE = 2;
const DEFAULT_MAX_BATCH_SIZE = 8;

interface ActiveBatch {
    readonly jobs: TranslationJob[];
    readonly controller: AbortController;
}

interface TranslationJob {
    source: string;
    priority: number;
    started: boolean;
    noBatch: boolean;
    batch: ActiveBatch | null;
    controller: AbortController;
    promise: Promise<string>;
    resolve(value: string): void;
    reject(error: unknown): void;
}

function createSchedulerAbortError(message: string): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

export class VideoTranslationScheduler {
    private readonly jobs = new Map<string, TranslationJob>();
    private readonly translateBatch?: VideoTranslationSchedulerOptions['translateBatch'];
    private readonly minBatchSize: number;
    private readonly maxBatchSize: number;
    private active = 0;
    private waitingCurrentCount = 0;
    private batchPumpScheduled = false;

    constructor(
        private readonly translate: (source: string, signal: AbortSignal, prefetch?: boolean) => Promise<string>,
        options: VideoTranslationSchedulerOptions = {},
    ) {
        this.translateBatch = options.translateBatch;
        const minSize = Math.max(2, Math.min(8, Math.floor(options.minBatchSize ?? DEFAULT_MIN_BATCH_SIZE)));
        this.minBatchSize = minSize;
        this.maxBatchSize = Math.max(minSize, Math.min(8, Math.floor(options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE)));
    }

    request(source: string, prefetch = false): Promise<string> {
        const existing = this.jobs.get(source);
        if (existing && !existing.controller.signal.aborted) {
            if (!prefetch && existing.priority !== 0) {
                existing.priority = 0;
                if (!existing.started) this.waitingCurrentCount += 1;
            }
            this.pump();
            return existing.promise;
        }
        let resolve!: TranslationJob['resolve'];
        let reject!: TranslationJob['reject'];
        const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
        const priority = prefetch ? 1 : 0;
        const job: TranslationJob = {
            source, priority, started: false, noBatch: false, batch: null,
            controller: new AbortController(), promise, resolve, reject,
        };
        if (priority === 0) this.waitingCurrentCount += 1;
        this.jobs.set(source, job);
        this.pump();
        return promise;
    }

    clear(): void {
        const error = createSchedulerAbortError('视频字幕轨道已切换');
        this.waitingCurrentCount = 0;
        for (const job of this.jobs.values()) {
            job.controller.abort();
            job.batch?.controller.abort();
            job.reject(error);
        }
        this.jobs.clear();
    }

    /** 跳转后移除尚未启动的旧预取，保留当前请求和正在进行的翻译。 */
    retainPrefetches(sources: ReadonlySet<string>): string[] {
        const removed: string[] = [];
        for (const [source, job] of this.jobs) {
            if (job.started || job.priority === 0 || sources.has(source)) continue;
            const error = createSchedulerAbortError('字幕已离开预翻译窗口');
            job.controller.abort();
            job.reject(error);
            this.jobs.delete(source);
            removed.push(source);
        }
        return removed;
    }

    /** 跳转抢占：立即移除未启动旧预取，并向在途旧预取发送 abort 信号以尽快释放底层请求；返回所有已中止的键。 */
    abortPrefetchesNotIn(sources: ReadonlySet<string>): string[] {
        const aborted: string[] = [];
        for (const [source, job] of this.jobs) {
            if (job.priority === 0 || sources.has(source)) continue;
            job.controller.abort();
            aborted.push(source);
            if (!job.started) {
                const error = createSchedulerAbortError('字幕已离开预翻译窗口');
                job.reject(error);
                this.jobs.delete(source);
            } else if (job.batch && job.batch.jobs.every(member => member.controller.signal.aborted)) {
                job.batch.controller.abort();
            }
        }
        return aborted;
    }

    private removeIfCurrent(job: TranslationJob): void {
        if (this.jobs.get(job.source) === job) this.jobs.delete(job.source);
    }

    private startSingleJob(job: TranslationJob): void {
        job.started = true;
        if (job.priority === 0) this.waitingCurrentCount -= 1;
        this.active += 1;
        void Promise.resolve().then(() => {
            if (job.controller.signal.aborted) throw createSchedulerAbortError('字幕翻译已取消');
            return this.translate(job.source, job.controller.signal, job.priority === 1);
        }).then(job.resolve, (error) => {
            job.reject(job.controller.signal.aborted ? createSchedulerAbortError('字幕翻译已取消') : error);
        }).finally(() => {
            this.active -= 1;
            this.removeIfCurrent(job);
            this.pump();
        });
    }

    private requeueForSingleFallback(job: TranslationJob): void {
        if (job.controller.signal.aborted) {
            job.reject(createSchedulerAbortError('字幕翻译已取消'));
            this.removeIfCurrent(job);
            return;
        }
        job.noBatch = true;
        job.batch = null;
        job.started = false;
        if (job.priority === 0) this.waitingCurrentCount += 1;
    }

    private startBatchJobs(batchJobs: TranslationJob[]): void {
        const batch: ActiveBatch = {jobs: batchJobs, controller: new AbortController()};
        for (const job of batchJobs) {
            job.started = true;
            job.batch = batch;
        }
        this.active += 1;
        void Promise.resolve().then(() => {
            if (batch.controller.signal.aborted) throw createSchedulerAbortError('字幕翻译已取消');
            return this.translateBatch!(batchJobs.map(job => job.source), batch.controller.signal, true);
        }).then((results) => {
            if (!Array.isArray(results) || results.length !== batchJobs.length) {
                throw new Error('批量视频字幕翻译返回数量不匹配');
            }
            for (let index = 0; index < batchJobs.length; index += 1) {
                const job = batchJobs[index]!;
                if (job.controller.signal.aborted) {
                    job.reject(createSchedulerAbortError('字幕翻译已取消'));
                    this.removeIfCurrent(job);
                    continue;
                }
                const value = results[index];
                if (typeof value !== 'string' || !value.trim()) {
                    this.requeueForSingleFallback(job);
                    continue;
                }
                job.resolve(value);
                this.removeIfCurrent(job);
            }
        }).catch(() => {
            for (const job of batchJobs) {
                if (batch.controller.signal.aborted) {
                    job.reject(createSchedulerAbortError('字幕翻译已取消'));
                    this.removeIfCurrent(job);
                } else {
                    this.requeueForSingleFallback(job);
                }
            }
        }).finally(() => {
            this.active -= 1;
            this.pump();
        });
    }

    private flushPrefetchBatch(): void {
        if (this.active >= 2) return;
        const candidates = [...this.jobs.values()]
            .filter(job => !job.started && job.priority === 1 && !job.noBatch && !job.controller.signal.aborted);
        if (candidates.length === 0) return;
        if (candidates.length < this.minBatchSize) {
            for (const job of candidates) {
                if (this.active >= 2) break;
                this.startSingleJob(job);
            }
            return;
        }
        const batchJobs = candidates.slice(0, this.maxBatchSize);
        this.startBatchJobs(batchJobs);
        if (this.active < 2 && candidates.length > batchJobs.length) {
            this.scheduleBatchPump();
        }
    }

    private scheduleBatchPump(): void {
        if (this.batchPumpScheduled) return;
        this.batchPumpScheduled = true;
        void Promise.resolve().then(() => {
            this.batchPumpScheduled = false;
            this.flushPrefetchBatch();
        });
    }

    private pump(): void {
        if (this.active >= 3) return;
        if (this.active >= 2 && this.waitingCurrentCount === 0) return;
        const waiting = [...this.jobs.values()].filter(job => !job.started)
            .sort((a, b) => a.priority - b.priority);
        let hasBatchCandidate = false;
        for (const job of waiting) {
            // 预取最多占两路，第三路留给当前字幕；总在途任务也严格限制为三路。
            if (this.active >= (job.priority === 0 ? 3 : 2)) break;
            if (job.priority === 1 && this.translateBatch && !job.noBatch) {
                hasBatchCandidate = true;
                continue;
            }
            this.startSingleJob(job);
        }
        if (hasBatchCandidate && this.active < 2) {
            this.scheduleBatchPump();
        }
    }
}
