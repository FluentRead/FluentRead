/**
 * @file src/features/full-page-translation/content/batchQueue.ts
 * 文件职责：管理全文翻译的跨候选原生数组与 AI 多段合批队列、DOM 相邻排序、协议熔断与逐槽独立降级回退。
 * 主要内容：按会话维护原生微任务合批与 AI 定时收集窗口队列，约束段数/字符上限与相邻节点归属，确保部分取消不影响同批活跃任务并在协议异常后自动熔断回退。
 * 模块边界：仅编排跨候选合批调度与结果分发，单候选执行委托 slotExecution，快照与缓存管理委托 requestCache。
 */
import {discourseScope, mergeDiscourseContexts} from '@/src/services/translation/context/discourse';
import {normalizeAiMultiSegmentMaxCharacters, normalizeAiMultiSegmentMaxSegments} from '@/src/core/config/aiMultiSegment';
import {translateTextBatch, translateTextBatchStreaming} from '@/src/services/translation/client';
import {supportsNativeTranslationBatch} from '@/src/services/translation/capabilities';
import {validateNativeBatchResults} from '@/src/core/translation/nativeBatch';
import {hasTranslationContent} from '@/src/core/translation/result';
import {
    cancelTranslationQueueSession,
    createTranslationQueueSession,
    type TranslationQueueSession,
} from '@/src/services/translation/queue';
import type {FullPageTranslationConfigSnapshot} from './translationConfigSnapshot';
import {getPageSourceTitle} from './pageTitleSource';
import {
    createAbortError,
    createSnapshotTranslateOptions,
    getAIMultiSegmentLimits,
    isAbortError,
    throwIfAborted,
    type FullPageTranslationSessionCache,
} from './requestCache';
import {translateSlotsIndividually, translateTextSlotsDirectly} from './slotExecution';

const NATIVE_BATCH_ADAPTIVE_SLOT_CAPS = [8, 16, 32] as const;
const NATIVE_BATCH_MAX_CHARACTERS = 4_000;
export const AI_PROGRESSIVE_INITIAL_WAVE_CAPS = [2, 2, 2, 2] as const;
const AI_BATCH_COLLECTION_MS = 32;
const NON_TEXT_SEPARATOR_TAGS = new Set([
    'HR', 'BR', 'IMG', 'PICTURE', 'SVG', 'SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'LINK', 'META',
]);
const MAX_SKIPPABLE_SIBLINGS = 8;

function isSkippableReadingSeparator(element: Element): boolean {
    const tag = element.tagName.toUpperCase();
    if (NON_TEXT_SEPARATOR_TAGS.has(tag)) return true;
    if (/^H[1-6]$/u.test(tag)) return false;
    return !(element.textContent?.trim());
}

/** 同阅读容器内允许跨非文本视觉分隔（hr/img/空包装）合批，但遇到标题或任何有正文文本的兄弟节点立即断开。 */
function areAdjacentReadingSiblings(previous: Element, next: Element): boolean {
    if (previous.parentElement !== next.parentElement) return false;
    let cursor = previous.nextElementSibling;
    let skipped = 0;
    while (cursor && cursor !== next) {
        if (++skipped > MAX_SKIPPABLE_SIBLINGS || !isSkippableReadingSeparator(cursor)) return false;
        cursor = cursor.nextElementSibling;
    }
    return cursor === next;
}

interface TranslationBatchTask {
    batchKey: string;
    aiCircuitKey: string;
    context: string;
    discourseContext?: string;
    owner?: Element;
    listItem?: Element;
    origins: readonly string[];
    snapshot: FullPageTranslationConfigSnapshot;
    signal?: AbortSignal;
    queueSession?: TranslationQueueSession;
    settled: boolean;
    inPending: boolean;
    resolve: (translations: string[]) => void;
    reject: (error: unknown) => void;
    removeAbortListener: () => void;
    abortSharedBatch?: () => void;
}

/** 卡片标题各有自己的包装层。仅让同一列表的短标题共享请求，正文仍按直接相邻规则处理。 */
function shortListItem(task: TranslationBatchTask): Element | undefined {
    const {owner, origins} = task;
    if (!owner || task.snapshot.enableAIContext || task.discourseContext
        || origins.length !== 1 || origins[0]!.length > 180) return;
    const heading = owner.matches('h1,h2,h3,h4,h5,h6,[role="heading"]');
    if (!heading && !owner.matches('a[href]')) return;
    const item = owner.closest('article,li,tr,[role="listitem"]');
    if (!item?.parentNode || (!heading && item.tagName === 'ARTICLE')) return;
    return item;
}

function canShareReadingBatch(previous: TranslationBatchTask, next: TranslationBatchTask): boolean {
    if (!previous.owner || !next.owner) return !previous.owner && !next.owner;
    const a = previous.listItem, b = next.listItem;
    if (!a || !b || a === b) return areAdjacentReadingSiblings(previous.owner, next.owner);
    if (a.parentNode !== b.parentNode || a.tagName !== b.tagName || previous.owner.tagName !== next.owner.tagName) return false;
    // 新闻表格中标题行之间常有作者、时间等元数据行。只合并同列的链接。
    if (a.tagName === 'TR') {
        const cell = previous.owner.closest('td');
        return !!cell && cell.cellIndex === next.owner.closest('td')?.cellIndex;
    }
    return areAdjacentReadingSiblings(a, b);
}

interface TranslationBatchQueue {
    pending: TranslationBatchTask[];
    activePendingCount: number;
    flushScheduled: boolean;
    flushTimer?: ReturnType<typeof setTimeout>;
    disabledAIKeys: Set<string>;
    nativeBatchWave: number;
    aiBatchWave: number;
}

const translationBatchQueues = new WeakMap<FullPageTranslationSessionCache, TranslationBatchQueue>();
const nativeTranslationBatchQueues = new WeakMap<FullPageTranslationSessionCache, TranslationBatchQueue>();
const aiBatchOwnerIds = new WeakMap<Element, number>();
let nextAIBatchOwnerId = 0;

export function getAIBatchOwnerIdentity(owner?: Element): number | undefined {
    if (!owner) return undefined;
    let id = aiBatchOwnerIds.get(owner);
    if (id === undefined) {
        id = ++nextAIBatchOwnerId;
        aiBatchOwnerIds.set(owner, id);
    }
    return id;
}

function resolveTranslationBatchTask(task: TranslationBatchTask, translations: string[]): void {
    if (task.settled) return;
    task.settled = true;
    task.removeAbortListener();
    task.resolve(translations);
}

function rejectTranslationBatchTask(task: TranslationBatchTask, error: unknown): void {
    if (task.settled) return;
    task.settled = true;
    task.removeAbortListener();
    task.reject(error);
}

function shouldFallbackAITranslationBatch(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const candidate = error as {kind?: unknown; code?: unknown};
    return candidate.kind === 'response'
        && (candidate.code === 'AI_MULTI_SEGMENT_RESPONSE_INVALID'
            || candidate.code === 'TRANSLATION_SLOT_RESPONSE_INVALID');
}

const batchSnapshotKeyCache = new WeakMap<FullPageTranslationConfigSnapshot, string>();

function createTranslationBatchSnapshotKey(snapshot: FullPageTranslationConfigSnapshot): string {
    const cached = batchSnapshotKeyCache.get(snapshot);
    if (cached !== undefined) return cached;
    const key = JSON.stringify({
        glossaryRevision: snapshot.glossaryRevision,
        glossaryIds: snapshot.glossaryIds,
        service: snapshot.service,
        compositeConnectionFingerprint: snapshot.compositeConnectionFingerprint,
        ...(snapshot.promptFingerprint ? {promptFingerprint: snapshot.promptFingerprint} : {}),
        model: snapshot.model,
        thinking: snapshot.thinking,
        from: snapshot.sourceLanguage,
        to: snapshot.targetLanguage,
        excludedLanguages: snapshot.excludedLanguages,
        useCache: snapshot.useCache,
        enableAIContext: snapshot.enableAIContext,
        aiMultiSegmentLimits: getAIMultiSegmentLimits(snapshot),
        enableNativeBatch: snapshot.enableNativeBatch !== false,
    });
    batchSnapshotKeyCache.set(snapshot, key);
    return key;
}

function createBatchScopeKey(snapshot: FullPageTranslationConfigSnapshot, session: FullPageTranslationSessionCache): string {
    return JSON.stringify([createTranslationBatchSnapshotKey(snapshot), getPageSourceTitle(),
        document.location?.href ?? document.URL ?? '', session.pageContextGeneration ?? 0]);
}

function createAIBatchCircuitKey(snapshot: FullPageTranslationConfigSnapshot): string {
    // 正文变动需要隔离分组和缓存，却不能让同会话、同配置重新试用已经失败的协议。
    return JSON.stringify([createTranslationBatchSnapshotKey(snapshot), getPageSourceTitle(),
        document.location?.href ?? document.URL ?? '']);
}

function createInvalidAIResponse(): Error {
    return Object.assign(new Error('批量翻译返回结构异常'), {
        kind: 'response',
        code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
    });
}

function getNativeBatchSlotCap(wave: number): number {
    return NATIVE_BATCH_ADAPTIVE_SLOT_CAPS[Math.min(wave, NATIVE_BATCH_ADAPTIVE_SLOT_CAPS.length - 1)]!;
}

/** 视口优先渐进式 AI 合批：前 4 批用 [2,2,2,2] 极速出字，稳态切回用户配置上限（默认 6-8 段）。 */
export function getAIBatchSlotCap(configuredMax: number, wave: number, progressive: boolean): number {
    if (!progressive || wave >= AI_PROGRESSIVE_INITIAL_WAVE_CAPS.length) return configuredMax;
    return Math.min(configuredMax, AI_PROGRESSIVE_INITIAL_WAVE_CAPS[wave]!);
}

function takeTranslationBatch(
    pending: readonly TranslationBatchTask[],
    startIndex: number,
    native: boolean,
    nativeMaxSlots: number = NATIVE_BATCH_ADAPTIVE_SLOT_CAPS[0],
    aiBatchWave = 0,
): {batch: TranslationBatchTask[]; nextIndex: number} {
    const batch: TranslationBatchTask[] = [];
    let characters = 0;
    let textSlots = 0;
    let snapshotKey = '';
    let index = startIndex;
    while (index < pending.length) {
        const next = pending[index]!;
        if (next.settled || next.signal?.aborted) {
            index += 1;
            continue;
        }
        const nextSnapshotKey = next.batchKey;
        if (batch.length > 0 && nextSnapshotKey !== snapshotKey) break;
        const previous = batch.at(-1);
        if (previous && !native && !canShareReadingBatch(previous, next)) break;
        const nextCharacters = next.origins.reduce((total, origin) => total + (origin?.length ?? 0), 0);
        const nextTextSlots = next.origins.length;
        const configuredAISlots = normalizeAiMultiSegmentMaxSegments(next.snapshot.aiMultiSegmentMaxSegments);
        const aiProgressive = Boolean((next.snapshot as {aiProgressiveStreaming?: boolean}).aiProgressiveStreaming);
        // 首批短标题先出两条，不让首屏等整张列表生成完。
        const aiCap = getAIBatchSlotCap(configuredAISlots, aiBatchWave, aiProgressive);
        const maxTextSlots = native ? nativeMaxSlots : next.listItem ? Math.min(aiCap, aiBatchWave === 0 ? 2 : 4) : aiCap;
        const maxCharacters = native ? NATIVE_BATCH_MAX_CHARACTERS
            : normalizeAiMultiSegmentMaxCharacters(next.snapshot.aiMultiSegmentMaxCharacters);
        if (batch.length > 0 && (
            textSlots + nextTextSlots > maxTextSlots
            || characters + nextCharacters > maxCharacters
        )) break;
        index += 1;
        batch.push(next);
        snapshotKey = nextSnapshotKey;
        textSlots += nextTextSlots;
        characters += nextCharacters;
    }
    return {batch, nextIndex: index};
}

async function fallbackTranslationBatchTasks(tasks: readonly TranslationBatchTask[]): Promise<void> {
    const activeTasks = tasks.filter((task) => !task.settled && !task.signal?.aborted);
    // 逐槽请求相互独立，保留每个候选自己的取消与结果交付时序。
    await Promise.all(activeTasks.map(async task => {
        try {
            const translations = await translateSlotsIndividually(
                task.origins, task.snapshot, task.signal, task.queueSession, task.context, task.discourseContext,
            );
            resolveTranslationBatchTask(task, translations);
        } catch (error) {
            rejectTranslationBatchTask(task, error);
        }
    }));
}

async function executeTranslationBatch(tasks: TranslationBatchTask[], queue: TranslationBatchQueue): Promise<void> {
    const activeTasks = tasks.filter((task) => !task.settled && !task.signal?.aborted);
    if (activeTasks.length === 0) return;
    const native = supportsNativeTranslationBatch(activeTasks[0]!.snapshot.service);
    if (!native && queue.disabledAIKeys.has(activeTasks[0]!.aiCircuitKey)) {
        await fallbackTranslationBatchTasks(activeTasks);
        return;
    }
    if (activeTasks.length === 1) {
        const task = activeTasks[0]!;
        try {
            resolveTranslationBatchTask(task, await translateTextSlotsDirectly(
                task.origins,
                task.snapshot,
                task.signal,
                task.queueSession,
                undefined,
                () => queue.disabledAIKeys.add(task.aiCircuitKey),
                task.context,
                task.discourseContext,
            ));
        } catch (error) {
            if (!native && shouldFallbackAITranslationBatch(error)) {
                queue.disabledAIKeys.add(task.aiCircuitKey);
                await fallbackTranslationBatchTasks([task]);
                return;
            }
            rejectTranslationBatchTask(task, error);
        }
        return;
    }

    const snapshot = activeTasks[0]!.snapshot;
    const controller = new AbortController();
    const sharedQueueSession = createTranslationQueueSession();
    const abortSharedBatchIfUnused = () => {
        if (activeTasks.some((task) => !task.settled && !task.signal?.aborted)) return;
        if (!controller.signal.aborted) controller.abort();
        cancelTranslationQueueSession(sharedQueueSession, createAbortError());
    };
    activeTasks.forEach((task) => {
        task.abortSharedBatch = abortSharedBatchIfUnused;
    });

    const origins = activeTasks.flatMap((task) => [...task.origins]);
    const aiProgressive = !native && Boolean((snapshot as {aiProgressiveStreaming?: boolean}).aiProgressiveStreaming);
    try {
        let response: string[];
        if (aiProgressive && typeof translateTextBatchStreaming === 'function') {
            const taskRanges: Array<{task: TranslationBatchTask; start: number; end: number; received: Array<string | undefined>; remaining: number}> = [];
            let rangeOffset = 0;
            for (const task of activeTasks) {
                const len = task.origins.length;
                taskRanges.push({
                    task,
                    start: rangeOffset,
                    end: rangeOffset + len,
                    received: new Array<string | undefined>(len),
                    remaining: len,
                });
                rangeOffset += len;
            }
            response = await translateTextBatchStreaming(
                origins,
                activeTasks[0]!.context,
                createSnapshotTranslateOptions(snapshot, {
                    discourseContext: mergeDiscourseContexts(activeTasks.map(task => task.discourseContext ?? '')) || undefined,
                    aiMultiSegment: true,
                    signal: controller.signal,
                    queueSession: sharedQueueSession,
                }),
                (segmentIndex, translatedText) => {
                    if (!hasTranslationContent(translatedText)) return;
                    for (const range of taskRanges) {
                        if (segmentIndex < range.start || segmentIndex >= range.end) continue;
                        const localIdx = segmentIndex - range.start;
                        if (range.received[localIdx] === undefined) {
                            range.received[localIdx] = translatedText;
                            range.remaining -= 1;
                            if (range.remaining === 0) {
                                resolveTranslationBatchTask(range.task, range.received as string[]);
                            }
                        }
                        break;
                    }
                },
            );
        } else {
            response = await translateTextBatch(
                origins,
                activeTasks[0]!.context,
                createSnapshotTranslateOptions(snapshot, {
                    discourseContext: mergeDiscourseContexts(activeTasks.map(task => task.discourseContext ?? '')) || undefined,
                    ...(native ? {} : {aiMultiSegment: true}),
                    signal: controller.signal,
                    queueSession: sharedQueueSession,
                }),
            );
        }
        const translations = native
            ? validateNativeBatchResults(origins, response, '批量翻译返回结构异常')
            : Array.isArray(response) ? Array.from(response) : [];
        if (translations.length !== origins.length
            || translations.some((translation, index) => typeof translation !== 'string'
                || (hasTranslationContent(origins[index] ?? '') && !hasTranslationContent(translation)))) {
            throw createInvalidAIResponse();
        }
        let offset = 0;
        activeTasks.forEach((task) => {
            const nextOffset = offset + task.origins.length;
            resolveTranslationBatchTask(task, translations.slice(offset, nextOffset));
            offset = nextOffset;
        });
    } catch (error) {
        if (!native && shouldFallbackAITranslationBatch(error)) {
            queue.disabledAIKeys.add(activeTasks[0]!.aiCircuitKey);
            await fallbackTranslationBatchTasks(activeTasks);
        } else if (!isAbortError(error) || activeTasks.some((task) => !task.settled)) {
            activeTasks.forEach((task) => rejectTranslationBatchTask(task, error));
        }
    } finally {
        activeTasks.forEach((task) => {
            task.abortSharedBatch = undefined;
        });
    }
}

/** 异步预检可能乱序完成；同配置、章节与父节点内恢复阅读顺序后再检查直接相邻。 */
function orderAITranslationBatchTasks(tasks: readonly TranslationBatchTask[]): TranslationBatchTask[] {
    const scopes = new Map<string, Map<Node | undefined, TranslationBatchTask[]>>();
    for (const task of tasks) {
        if (task.settled || task.signal?.aborted) continue;
        let parents = scopes.get(task.batchKey);
        if (!parents) scopes.set(task.batchKey, parents = new Map());
        task.listItem = shortListItem(task);
        const parent = task.listItem?.parentNode ?? task.owner?.parentNode ?? task.owner;
        let siblings = parents.get(parent);
        if (!siblings) parents.set(parent, siblings = []);
        siblings.push(task);
    }
    return [...scopes.values()].flatMap(parents => [...parents.values()].flatMap(siblings => {
        // 同父列表项以卡片顺序比较；无 DOM owner 的显式调用保持提交顺序。
        if (siblings[0]!.owner) siblings.sort((left, right) => {
            const position = (left.listItem ?? left.owner!).compareDocumentPosition(right.listItem ?? right.owner!);
            return position & 4 ? -1 : position & 2 ? 1 : 0;
        });
        return siblings;
    }));
}

function flushTranslationBatchQueue(queue: TranslationBatchQueue, native: boolean): void {
    queue.flushScheduled = false;
    queue.flushTimer = undefined;
    const rawPending = queue.pending;
    queue.pending = [];
    queue.activePendingCount = 0;
    for (let i = 0; i < rawPending.length; i += 1) {
        rawPending[i]!.inPending = false;
    }
    const pending = native ? rawPending : orderAITranslationBatchTasks(rawPending);
    let index = 0;
    while (index < pending.length) {
        const nativeMaxSlots = native ? getNativeBatchSlotCap(queue.nativeBatchWave) : 0;
        const {batch, nextIndex} = takeTranslationBatch(pending, index, native, nativeMaxSlots, queue.aiBatchWave);
        index = nextIndex;
        if (batch.length === 0) continue;
        if (native) queue.nativeBatchWave += 1;
        // 单独发送的置顶标题不应消耗后面列表的首批名额。
        else if (batch.length > 1) queue.aiBatchWave += 1;
        void executeTranslationBatch(batch, queue);
    }
}

export function enqueueTranslationBatchTask(
    origins: readonly string[],
    snapshot: FullPageTranslationConfigSnapshot,
    signal: AbortSignal | undefined,
    queueSession: TranslationQueueSession | undefined,
    session: FullPageTranslationSessionCache,
    owner?: Element,
    discourseContext?: string,
): Promise<string[]> {
    throwIfAborted(signal);
    const native = supportsNativeTranslationBatch(snapshot.service);
    const queues = native ? nativeTranslationBatchQueues : translationBatchQueues;
    let queue = queues.get(session);
    if (!queue) {
        queue = {pending: [], activePendingCount: 0, flushScheduled: false, disabledAIKeys: new Set(), nativeBatchWave: 0, aiBatchWave: 0};
        queues.set(session, queue);
    }

    // 同配置的协议已熔断时无需再凑批；逐槽请求仍使用本次快照与取消作用域。
    if (!native && queue.disabledAIKeys.has(createAIBatchCircuitKey(snapshot))) {
        return translateSlotsIndividually(origins, snapshot, signal, queueSession, getPageSourceTitle(), discourseContext);
    }

    return new Promise<string[]>((resolve, reject) => {
        const task: TranslationBatchTask = {
            batchKey: JSON.stringify([createBatchScopeKey(snapshot, session), discourseScope(discourseContext)]),
            aiCircuitKey: createAIBatchCircuitKey(snapshot),
            context: getPageSourceTitle(),
            discourseContext,
            owner,
            origins,
            snapshot,
            signal,
            queueSession,
            settled: false,
            inPending: true,
            resolve,
            reject,
            removeAbortListener: () => undefined,
        };
        const onAbort = () => {
            if (task.inPending) {
                task.inPending = false;
                queue!.activePendingCount -= 1;
            }
            rejectTranslationBatchTask(task, createAbortError());
            task.abortSharedBatch?.();
            if (queue!.flushTimer !== undefined && queue!.activePendingCount === 0) {
                clearTimeout(queue!.flushTimer);
                queue!.flushTimer = undefined;
                queue!.flushScheduled = false;
                queue!.pending = [];
            }
        };
        if (signal) {
            signal.addEventListener('abort', onAbort, {once: true});
            task.removeAbortListener = () => signal.removeEventListener('abort', onAbort);
        }
        queue!.pending.push(task);
        queue!.activePendingCount += 1;
        if (!queue!.flushScheduled) {
            queue!.flushScheduled = true;
            if (native) {
                // 微任务冲刷把同一同步分片/调度轮次的原生候选零延迟打成自适应 [8, 16, 32] 批次。
                const schedule = globalThis.queueMicrotask
                    ?? ((callback: VoidFunction) => void Promise.resolve().then(callback));
                schedule(() => flushTranslationBatchQueue(queue!, true));
            } else {
                // 富文本校订查询、语言预检及全文 8ms 分片会跨微任务/浏览器任务完成。
                // 从首个候选开始固定计时，后续入队不续期，孤立段落也能及时发出。
                queue!.flushTimer = setTimeout(() => flushTranslationBatchQueue(queue!, false), AI_BATCH_COLLECTION_MS);
            }
        }
    });
}
