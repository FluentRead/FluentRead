/**
 * @file src/features/document-translation/ui/useDocumentTasks.ts
 * PDF 批注：当前文件的可选批注数组由同一个任务拥有，切换文件不共享批注状态，历史提交沿用文件修订。
 * 文件职责：持有文档阅读页面的任务队列和当前任务选择，为阅读、校订、翻译与导出提供同一份响应式任务状态。
 * 主要内容：定义每份文件的译文、人工确认、重译缓存策略、修订、导出和历史读取失败状态，使用 markRaw 隔离大译文数组的深层 Vue 代理开销，提供无额外数组分配的译文完成计数辅助、基于 requestAnimationFrame 与后台标签 32ms 定时回退的批次合帧调度器 createTranslationBatchScheduler、单次响应式提交整批译文的 applyDocumentTranslations/setDocumentTranslationBatch、基于批次增量 O(1) 更新的 completedCount/hasTranslation 及最近批次变更片段信号（translationBatchVersion/lastBatchSegmentIds），以可写 computed 将当前任务字段交给页面；没有打开文件时使用独立空状态，切换不复制译文或修订，清空后不保留旧任务引用。
 * 模块边界：只管理文档 feature 的页面模型，不发起网络、OCR、解析、历史保存或下载；异步提交资格和资源释放由任务运行时与页面生命周期负责，配置草稿独立管理。
 */
import {computed, markRaw, reactive, ref, shallowRef, toRaw, triggerRef, watch, type WritableComputedRef} from 'vue';
import type {ParsedDocument} from '../core/document';
import type {PdfAnnotation} from '../core/pdfAnnotations';
import type {PdfTranslatedFigureImage} from '../core/pdfFigureImages';
import type {DocumentRetainedRevision} from '../services/history';

export interface DocumentTranslationUpdate {
    id: number;
    translation: string;
}

export interface DocumentTaskState {
    document: ParsedDocument | null;
    translations: string[];
    confirmedTranslationIds: number[];
    fingerprint: string;
    state: 'ready' | 'paused' | 'failed';
    revision: number;
    downloaded: number;
    error: string;
    batchTranslation: boolean;
    /** 用户确认的重译持续跳过旧缓存，暂停、失败和切换文件时保留当前任务的选择。 */
    bypassCache: boolean;
    /** 当前 PDF 已翻译的内嵌光栅插图映射（键为 `${pageNumber}:${regionId}`），用于阅读器叠层与导出嵌入。 */
    pdfFigureImages: Record<string, PdfTranslatedFigureImage>;
}

export interface DocumentQueueItem extends DocumentTaskState {
    pdfAnnotations?: PdfAnnotation[];
    delimitedColumns?: readonly number[];
    id: number;
    name: string;
    originalFile?: File;
    historyId?: string;
    bytes?: Uint8Array;
    mimeType?: string;
    savedRevision?: number;
    /** 本次导入未能确认旧记录时禁止按同一指纹自动写回，避免覆盖已有校订。 */
    historyReadUnavailable?: boolean;
    /** 最后读取或成功写入的历史记录身份；null 表示确认没有记录。 */
    historyVersion?: string | null;
    historyConflict?: boolean;
    /** 超过单文件历史缓存阈值时跳过原文件字节落盘，仅保留轻量译文摘要。 */
    historyPayloadSkipped?: boolean;
    sourceUrl?: string;
    translatedAt?: number;
    retainedRevisions?: DocumentRetainedRevision[];
}

export function createDocumentTaskState(): DocumentTaskState {
    return {
        document: null, translations: markRaw([]), confirmedTranslationIds: [], fingerprint: '',
        state: 'ready', revision: 0, downloaded: 0, error: '', batchTranslation: true, bypassCache: false,
        pdfFigureImages: markRaw({}),
    };
}

export function markTaskAssetsRaw(item: DocumentQueueItem): DocumentQueueItem {
    item.translations = markRaw(toRaw(item.translations));
    item.pdfFigureImages = markRaw(toRaw(item.pdfFigureImages));
    if (item.document) item.document = markRaw(toRaw(item.document));
    if (item.originalFile) item.originalFile = markRaw(toRaw(item.originalFile));
    if (item.bytes) item.bytes = markRaw(toRaw(item.bytes));
    return item;
}

export interface TranslationBatchScheduler {
    schedule(): void;
    cancel(): void;
    isScheduled(): boolean;
}

/** 将同一帧内并发到达的译文片段合并为一次响应式提交；标签页隐藏或无 rAF 环境自动退回 32ms 定时器。 */
export function createTranslationBatchScheduler(
    flush: () => void,
    fallbackDelayMs = 32,
): TranslationBatchScheduler {
    let rafId: number | undefined;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
        if (rafId !== undefined) {
            globalThis.cancelAnimationFrame?.(rafId);
            rafId = undefined;
        }
        if (timerId !== undefined) {
            clearTimeout(timerId);
            timerId = undefined;
        }
    };
    const run = () => {
        cancel();
        flush();
    };
    return {
        schedule() {
            if (rafId !== undefined || timerId !== undefined) return;
            const hidden = typeof globalThis.document !== 'undefined' && globalThis.document.visibilityState === 'hidden';
            if (!hidden && typeof globalThis.requestAnimationFrame === 'function') {
                rafId = globalThis.requestAnimationFrame(run);
            }
            timerId = setTimeout(run, fallbackDelayMs);
        },
        cancel,
        isScheduled: () => rafId !== undefined || timerId !== undefined,
    };
}

/** 单趟统计有效译文数，不创建中间过滤数组；传入片段集合时仅统计目标范围。 */
export function countCompletedTranslations(
    translations: readonly string[],
    segments?: readonly {id: number}[],
): number {
    let completed = 0;
    if (segments) {
        for (let index = 0; index < segments.length; index += 1) {
            if (translations[segments[index].id]?.trim()) completed += 1;
        }
        return completed;
    }
    for (let index = 0; index < translations.length; index += 1) {
        if (translations[index]?.trim()) completed += 1;
    }
    return completed;
}

const taskMutationListeners = new WeakMap<object, () => void>();

function applyBatchInPlace(
    task: Pick<DocumentTaskState, 'translations'>,
    entries: readonly DocumentTranslationUpdate[],
    scopedSegmentIds?: ReadonlySet<number>,
): {delta: number; changed: boolean; changedIds: number[]} {
    if (!entries.length) return {delta: 0, changed: false, changedIds: []};
    const current = toRaw(task.translations);
    const frozen = Object.isFrozen(current);
    let target: string[] | undefined = frozen ? undefined : current;
    let delta = 0;
    let changed = false;
    const changedIds: number[] = [];
    for (const {id, translation} of entries) {
        const source = target ?? current;
        const previous = source[id] ?? '';
        if (previous === translation) continue;
        if (!target) target = current.slice();
        const had = previous.trim().length > 0;
        const has = translation.trim().length > 0;
        if (had !== has && (!scopedSegmentIds || scopedSegmentIds.has(id))) delta += has ? 1 : -1;
        target[id] = translation;
        changed = true;
        changedIds.push(id);
    }
    if (changed && frozen && target) task.translations = markRaw(target);
    return {delta, changed, changedIds};
}

/** 原位更新 markRaw 译文后备数组并返回已完成片段数的精确增量，避免流式译文到达时高频 slice 拷贝整表。 */
export function applyDocumentTranslations(
    task: Pick<DocumentTaskState, 'translations'>,
    entries: readonly DocumentTranslationUpdate[],
    scopedSegmentIds?: ReadonlySet<number>,
): number {
    const result = applyBatchInPlace(task, entries, scopedSegmentIds);
    if (result.changed) taskMutationListeners.get(toRaw(task))?.();
    return result.delta;
}

/** 字段引用始终指向队列中的任务，页面与任务列表不维护互相拷贝的第二份状态。 */
export function useDocumentTasks() {
    const documentQueue = ref<DocumentQueueItem[]>([]);
    const activeDocumentId = ref<number | null>(null);
    const emptyState = reactive(createDocumentTaskState());
    const activeTask = computed(() => documentQueue.value.find(item => item.id === activeDocumentId.value) ?? null);
    const currentTask = () => activeTask.value ?? emptyState;
    const translatedSegments = shallowRef<string[]>(emptyState.translations);
    const translationBatchVersion = ref(0);
    const externalMutationVersion = ref(0);
    const lastBatchSegmentIds = shallowRef<readonly number[]>([]);
    let syncingFromTask = false;
    let cachedCompleted: {task: DocumentTaskState; raw: string[]; version: number; extVersion: number; segments: readonly {id: number}[] | undefined; count: number} | null = null;
    let pendingBatch: {task: DocumentTaskState; raw: string[]; fromVersion: number; toVersion: number; extVersion: number; segments: readonly {id: number}[] | undefined; delta: number} | null = null;
    const segmentIdSetCache = new WeakMap<readonly {id: number}[], ReadonlySet<number>>();
    const notifyExternalMutation = () => {
        externalMutationVersion.value += 1;
    };

    watch(() => toRaw(currentTask()), rawTask => {
        taskMutationListeners.set(rawTask, notifyExternalMutation);
    }, {immediate: true, flush: 'sync'});

    watch(() => currentTask().translations, next => {
        if (translatedSegments.value === next) return;
        syncingFromTask = true;
        translatedSegments.value = next;
        syncingFromTask = false;
    }, {flush: 'sync'});

    watch(translatedSegments, next => {
        if (syncingFromTask) return;
        const task = currentTask();
        if (task.translations === next) return;
        task.translations = markRaw(next);
    }, {flush: 'sync'});

    function segmentIdsFor(segments: readonly {id: number}[] | undefined): ReadonlySet<number> | undefined {
        if (!segments) return undefined;
        let cached = segmentIdSetCache.get(segments);
        if (!cached) {
            cached = new Set(segments.map(segment => segment.id));
            segmentIdSetCache.set(segments, cached);
        }
        return cached;
    }

    function field<K extends keyof DocumentTaskState>(key: K, raw = false): WritableComputedRef<DocumentTaskState[K]> {
        return computed({
            get: () => currentTask()[key],
            set: value => {
                currentTask()[key] = raw && value && typeof value === 'object' ? markRaw(value) : value;
            },
        });
    }

    const parsedDocument = field('document');
    const completedCount = computed(() => {
        const version = translationBatchVersion.value;
        const extVersion = externalMutationVersion.value;
        const translations = translatedSegments.value;
        const segments = parsedDocument.value?.segments;
        const rawTask = toRaw(currentTask());
        const raw = toRaw(translations);
        if (
            pendingBatch
            && pendingBatch.task === rawTask
            && pendingBatch.raw === raw
            && pendingBatch.toVersion === version
            && pendingBatch.extVersion === extVersion
            && pendingBatch.segments === segments
            && cachedCompleted
            && cachedCompleted.task === rawTask
            && cachedCompleted.raw === raw
            && cachedCompleted.version === pendingBatch.fromVersion
            && cachedCompleted.extVersion === extVersion
            && cachedCompleted.segments === segments
        ) {
            const count = cachedCompleted.count + pendingBatch.delta;
            cachedCompleted = {task: rawTask, raw, version, extVersion, segments, count};
            pendingBatch = null;
            return count;
        }
        pendingBatch = null;
        const count = countCompletedTranslations(raw, segments);
        cachedCompleted = {task: rawTask, raw, version, extVersion, segments, count};
        return count;
    });
    const hasTranslation = computed(() => completedCount.value > 0);

    function setDocumentTranslationBatch(entries: readonly DocumentTranslationUpdate[]): number {
        const task = currentTask();
        const rawTask = toRaw(task);
        const previousRaw = toRaw(task.translations);
        const segments = task.document?.segments;
        const {delta, changed, changedIds} = applyBatchInPlace(task, entries, segmentIdsFor(segments));
        if (changed) {
            const nextRaw = toRaw(task.translations);
            const fromVersion = translationBatchVersion.value;
            const toVersion = fromVersion + 1;
            const extVersion = externalMutationVersion.value;
            if (
                pendingBatch
                && pendingBatch.task === rawTask
                && pendingBatch.raw === previousRaw
                && nextRaw === previousRaw
                && pendingBatch.toVersion === fromVersion
                && pendingBatch.extVersion === extVersion
                && pendingBatch.segments === segments
            ) {
                pendingBatch = {...pendingBatch, toVersion, delta: pendingBatch.delta + delta};
            } else {
                pendingBatch = {task: rawTask, raw: nextRaw, fromVersion, toVersion, extVersion, segments, delta};
            }
            lastBatchSegmentIds.value = changedIds;
            translationBatchVersion.value = toVersion;
            if (nextRaw !== previousRaw) {
                syncingFromTask = true;
                translatedSegments.value = nextRaw;
                syncingFromTask = false;
            } else {
                triggerRef(translatedSegments);
            }
        }
        return delta;
    }

    function clearSelection(): void {
        activeDocumentId.value = null;
        cachedCompleted = null;
        pendingBatch = null;
        lastBatchSegmentIds.value = [];
        Object.assign(emptyState, createDocumentTaskState());
    }

    function clear(): void {
        documentQueue.value = [];
        clearSelection();
    }

    return {
        documentQueue, activeDocumentId, activeTask, clearSelection, clear,
        parsedDocument, translatedSegments, completedCount, hasTranslation, setDocumentTranslationBatch,
        translationBatchVersion, lastBatchSegmentIds,
        confirmedTranslationIds: field('confirmedTranslationIds'), taskFingerprint: field('fingerprint'),
        runState: field('state'), editRevision: field('revision'), downloadedRevision: field('downloaded'),
        errorMessage: field('error'), documentBatchTranslation: field('batchTranslation'),
        bypassCache: field('bypassCache'), pdfFigureImages: field('pdfFigureImages', true),
    };
}
