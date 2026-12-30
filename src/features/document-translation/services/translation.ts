/**
 * @file src/features/document-translation/services/translation.ts
 * 字幕参考：仅为提示词 AI 的带时间轴片段构建相邻 cue 参考；按 cue 隔离复用，普通文档继续章节内去重，输出不改变片段或时间戳。
 * 文件职责：编排文档片段的批量翻译流程，在固定语言和服务快照下按数量及字符预算拆批，并向调用方持续报告确定性进度。
 * 主要内容：定义进度、逐段提交和实际请求依据回调契约，在本次文档调用中默认启用机器批量或 AI 多段槽请求而不改变全局设置，固定缓存策略并透传至批量和降级请求；已验证支持多段协议的 AI 服务遇到偶发槽格式异常时保留有界恢复，仅在无成功批次或连续多次协议异常后永久降级为逐段；批次携带部分译文遇原样回显错误时优先保留已译槽位并仅补译缺失段；在单批请求与重试总预算内尊重 Retry-After，暂时限频时由本任务冻结服务共享冷却派发闸门，自身退避与同伴尚余冷却都计入等待预算；禁用客户端叠加重试，冻结服务单次超时，绝对期限中止请求与等待并拒收迟到结果。按阅读位置变化重排待译片段并复用批次游标，空队列与未变序短路且单 Set 校验避免重复拷贝，以章节内去重避免重复原文挤占批量预算；构建有界篇章参考并区分人工确认译文，移除服务凭空加入的表情符号，报告真实等待数量。原样返回的专名与短词保留原文，复用已有译文续译，固定文件级上下文；不可恢复故障停止派发但收齐在途成功，显式取消覆盖运行时就绪等待、立即移除监听并禁止迟到提交。
 * 模块边界：该层不解析文件、不持久化配置，也不直接绑定具体 provider；上层负责冻结用户设置并注入 gateway，文档结构由 core 提供，网络和缓存语义由应用翻译客户端承担。
 */
import {serializeTranslationError, TranslationRequestError} from '@/src/services/translation/errors';
import {isOutputLengthLimitError, splitBatchForOutputLimit} from '@/src/services/translation/batchPolicy';
import {createDiscourseContext, discourseContextLimits} from '@/src/services/translation/context/discourse';
import type {DocumentSegment} from '@/src/features/document-translation/core/document';
import {
    applySegmentPriorityOrder,
    boundedBatchLimit,
    buildDocumentContext,
    buildDocumentDiscourseBlocks,
    computeRetryBackoffDelay,
    extractPartialBatchTranslations,
    isPriorityViewportBatch,
    readingViewport,
    resolveBatchProfileLimit,
    stripInventedPictographs,
    takeTranslationBatch,
} from '@/src/features/document-translation/core/translationPolicies';
import {buildSubtitleContext, isTimedSubtitleCue} from '@/src/core/translation/subtitleContext';
import {createDocumentMaterialId, type CorrectionQuery} from '@/src/core/personal-corrections/public';

export {stripInventedPictographs};

export interface DocumentTranslationProgress {
    completed: number;
    total: number;
}

export interface DocumentRequestPrepared {
    segments: readonly DocumentSegment[];
    discourseContext?: string;
}

export interface DocumentTranslationOptions {
    glossaryIds?: readonly string[] | null;
    glossaryRevision?: string;
    fileName: string;
    /** 原文件摘要或当前会话文件标识；篇章状态仅属于这次任务，不持久化。 */
    materialId?: string;
    personalCorrectionMaterialId?: string;
    pageContext?: string;
    /** 沿用现有 AI 上下文开关；默认不创建篇章状态，也不改变并发。 */
    enableAIContext?: boolean;
    serviceOverride?: string;
    modelOverride?: string;
    sourceLanguage?: string;
    targetLanguage?: string;
    /** 本次任务的缓存策略；不传时沿用翻译客户端偏好，显式重译可关闭且不改写全局配置。 */
    useCache?: boolean;
    signal?: AbortSignal;
    /** 未启用文档退避时透传客户端；启用后由文档统一重试，客户端固定为 0。 */
    maxRetries?: number;
    /** 同一文档和语言对下已完成或人工校订的译文；切换服务或模型时仍复用，仅空白位置继续翻译。 */
    initialTranslations?: readonly string[];
    /** CSV/TSV 列选择只限制本次送翻范围，片段编号和其余列已有译文照旧保留。 */
    segmentIds?: ReadonlySet<number>;
    /** 重译指定片段时保留其余片段和篇章位置，强制重新请求这些片段。 */
    retranslateIds?: ReadonlySet<number>;
    /** 当前阅读会话里经用户编辑确认的片段，历史机器译文不能冒充用户确认。 */
    confirmedTranslationIds?: readonly number[];
    /** 仅本次文档调用生效，默认开启；关闭时逐段请求，不修改网页或全局 AI 多段翻译设置。 */
    batchTranslation?: boolean;
    /** 每次领取下一批之前重排尚未翻译的片段，让阅读器把正在看的页排到前面；返回值必须恰好是传入的那些片段。 */
    prioritize?: (pending: readonly DocumentSegment[]) => readonly DocumentSegment[];
    /** 可选的不可变优先级标识；Object.is 相同时复用剩余顺序，变化时重新排列全部未领取位置（含重复原文）。不提供时仍每批调用 prioritize。 */
    priorityKey?: () => unknown;
    /** 收紧单批的片段数与字符数，译文可以更细地逐批显示；只能小于默认上限。 */
    batchLimits?: {items?: number; characters?: number};
    /** 支持批量的服务同时在途的批次数，默认 3；设为 1 即逐批顺序请求。 */
    batchConcurrency?: number;
    /**
     * 请求失败时按 2、4、8…秒（指数上限 60 秒）退避，服务指定的更长冷却优先；
     * 自身退避及共享冷却均计入 maxWaitMs，共享等待按尚余计时窗口保守计费。
     * maxDurationMs 同时限制单批首次请求、重试请求及退避的总耗时，至少保留服务原有的单次请求预算。
     * 不提供时保持“失败即停止”。sleep 仅供测试替换计时。
     */
    retryBackoff?: {maxWaitMs: number; maxDurationMs?: number; sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>};
    /** 每次退避开始前通知页面：第几次重试、要等多久、上一次失败的原因。 */
    onRetry?: (retry: {attempt: number; delayMs: number; reason: string}) => void;
    /** 正在退避等待的请求数量；并发成功不能把其他请求的等待状态提前清除。 */
    onRetryStateChange?: (state: {waiting: number}) => void;
    /** 首次不可恢复的请求故障立即通知；id 为片段标识，reason 为完整可读提示，在途成功仍可继续提交。 */
    onFailure?: (failure: {id: number; reason: string}) => void;
    /** 实际发送前提供当前批次与已序列化的篇章证据，仅供本地界面核对，不进入 provider 请求。 */
    onRequestPrepared?: (request: DocumentRequestPrepared) => void;
    onSegment?: (segment: {id: number; translation: string}) => void;
    onProgress?: (progress: DocumentTranslationProgress) => void;
}

export interface DocumentTranslationRequestOptions {
    glossaryIds?: readonly string[] | null;
    glossaryRevision?: string;
    glossaryContext?: 'document';
    signal?: AbortSignal;
    pageContext: string;
    discourseContext?: string;
    enableAIContext?: boolean;
    /** 文档本次合批开关覆盖全局偏好；逐段及协议降级不能被服务收集窗再次合批。 */
    enableNativeBatch?: boolean;
    serviceOverride?: string;
    modelOverride?: string;
    sourceLanguage?: string;
    targetLanguage?: string;
    /** 透传本次文档任务的缓存策略，包括批量协议降级后的逐段请求。 */
    useCache?: boolean;
    maxRetries?: number;
    /** 当前批次绝对预算的剩余时间，交给客户端限制后台传输。 */
    timeout?: number;
    /** SRT/VTT/ASS 相邻字幕，用来理解跨 cue 的完整句意；不改变请求内各片段边界。 */
    subtitleContext?: string;
    /** 显式使用翻译客户端已有的 AI 多段槽协议；只有具备该能力的服务批次携带此标记。 */
    aiMultiSegment?: boolean;
    /** 当前文档开启多段时才发送；后台校验入口，免费池按真实线路能力消费槽位。 */
    documentBatch?: boolean;
    /** 当前激活页批次标记 interactive，后台预取页标记 batch。 */
    priority?: 'interactive' | 'batch';
    /** 显式指定源语言时跳过冗余本地/浏览器语言预检。 */
    skipLanguageDetection?: boolean;
}

export interface DocumentBatchProfile {
    items?: number;
    characters?: number;
    concurrency?: number;
}

/**
 * 文档翻译只依赖这一组端口，不读取 WXT storage 或具体 provider。
 * 入口层负责把当前配置、批量能力和翻译客户端注入进来。
 */
export interface DocumentTranslationGateway {
    getGlossaryOptions?(): {glossaryIds?: readonly string[] | null; glossaryRevision?: string};
    waitUntilReady(): PromiseLike<unknown> | unknown;
    getDefaultService(): string;
    getDefaultModel?(service: string): string;
    /** 仅提示词型 AI 能使用本地字幕上下文。 */
    supportsSubtitleContext?(service: string, model?: string): boolean;
    /** 与客户端一致的单次预算；任务开始时冻结，文档总预算不得截短明确的服务设置。 */
    getRequestTimeout?(service: string, batch: boolean): number;
    supportsBatch(service: string): boolean;
    /** AI 多段能力由组合根按服务和固定模型判断，feature 不读取全局 enableAIMultiSegment。 */
    supportsAIMultiSegment?(service: string, model?: string): boolean;
    /** 按冻结服务和模型返回文档批处理的默认容量与并发上限；显式调用参数只能进一步收紧。 */
    getBatchProfile?(service: string, model?: string): DocumentBatchProfile;
    /** 可选门控：在阅读记忆关闭时直接跳过数千段查询对象构建与材料标识哈希。 */
    isPersonalCorrectionsEnabled?(): boolean;
    /** 在调用 provider 前批量查找个人校订；命中结果直接回填并作为用户确认证据，绝不写入公共翻译缓存。 */
    lookupPersonalCorrections?(
        queries: readonly CorrectionQuery[],
        signal?: AbortSignal,
    ): Promise<ReadonlyArray<{translation?: string} | undefined>>;
    /** 可选的批量持久缓存预检；在派发网络 worker 前一次性回收已缓存片段。 */
    bulkLookupCache?(
        origins: readonly string[],
        context: string,
        options: DocumentTranslationRequestOptions,
    ): Promise<ReadonlyArray<string | null>>;
    translateText(
        source: string,
        context: string,
        options: DocumentTranslationRequestOptions,
    ): Promise<string>;
    translateTextBatch(
        sources: string[],
        context: string,
        options: DocumentTranslationRequestOptions,
    ): Promise<string[]>;
    /** 可选的流式 AI 多段批量翻译；每完成一段即触发 onSegment，不支持时回退至 translateTextBatch。 */
    translateTextBatchStream?(
        sources: string[],
        context: string,
        options: DocumentTranslationRequestOptions,
        onSegment: (index: number, translation: string) => void,
    ): Promise<string[]>;
}

export type TranslateDocumentSegments = (
    segments: readonly DocumentSegment[],
    options: DocumentTranslationOptions,
) => Promise<string[]>;

const BATCH_ITEM_LIMIT = 16;
const BATCH_CHARACTER_LIMIT = 3_500;
const BATCH_CONCURRENCY = 3;
const AI_INVALID_FALLBACK_THRESHOLD = 3;

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        const error = new Error('文档翻译已取消');
        error.name = 'AbortError';
        throw error;
    }
}

/**
 * 专名、缩写、单位和表格里的短词译成目标语言后常与原文相同，翻译层会把“原样返回”报告为 UNTRANSLATED_RESPONSE。
 * 对整篇文档来说这不是故障：这类片段保留原文即可，不能让它中断其余几百段的翻译。
 */
function untranslatedEcho(error: unknown): boolean {
    return (error as {code?: unknown} | null)?.code === 'UNTRANSLATED_RESPONSE';
}

/**
 * 学术文献、专名混排或极少数边界段落在重试后仍可能触发 WRONG_LANGUAGE_RESPONSE；
 * 对整篇文档保留原文继续翻译其余段落，避免个别参考文献中断几百段全文。
 */
function wrongLanguageResponse(error: unknown): boolean {
    return (error as {code?: unknown} | null)?.code === 'WRONG_LANGUAGE_RESPONSE';
}

function keepOriginalOnResponseError(error: unknown): boolean {
    return untranslatedEcho(error) || wrongLanguageResponse(error);
}

/** 多段槽格式不兼容时才降级；限流、认证与传输错误继续原请求的退避或停止策略。 */
function invalidAIMultiSegment(error: unknown): boolean {
    return (error as {code?: unknown} | null)?.code === 'AI_MULTI_SEGMENT_RESPONSE_INVALID';
}

function isStreamUnsupportedError(error: unknown): boolean {
    return (error as {code?: unknown} | null)?.code === 'TRANSLATION_STREAM_UNSUPPORTED'
        || getErrorMessage(error).includes('翻译流式通道不可用');
}

function abortableSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) {resolve(); return;}
        const finish = () => {clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve();};
        const timer = setTimeout(finish, milliseconds);
        signal?.addEventListener('abort', finish, {once: true});
    });
}

/** 网关或测试 sleep 忽略取消时也及时释放任务；原 Promise 仍被观察，迟到拒绝不会成为未处理异常。 */
function waitWithAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return work;
    return new Promise((resolve, reject) => {
        const abort = () => {
            cleanup();
            const error = new Error('文档翻译已取消');
            error.name = 'AbortError';
            reject(error);
        };
        const cleanup = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, {once: true});
        work.then(value => {cleanup(); signal.aborted ? abort() : resolve(value);}, error => {cleanup(); reject(error);});
        if (signal.aborted) {cleanup(); abort();}
    });
}

interface DocumentTranslationAttempt {
    signal?: AbortSignal;
    timeout?: number;
}

function retryDeadline(options: DocumentTranslationOptions, requestTimeout?: number): number | undefined {
    const duration = options.retryBackoff?.maxDurationMs;
    return Number.isFinite(duration) && duration! > 0 ? Date.now() + Math.max(duration!, requestTimeout ?? 0) : undefined;
}

function documentTimeout(): TranslationRequestError {
    return new TranslationRequestError(serializeTranslationError({
        message: '文档翻译请求及重试已超时，请重试或更换服务', kind: 'timeout', retryable: true,
    }));
}

/** 预算包含真正的请求耗时；即使网关忽略取消，也及时结束等待并观察迟到结算。 */
async function runAttempt<T>(work: (attempt: DocumentTranslationAttempt) => Promise<T>, signal: AbortSignal | undefined, deadlineAt: number, requestTimeout?: number): Promise<T> {
    const startedAt = Date.now();
    const remaining = deadlineAt - startedAt;
    if (remaining <= 0) throw documentTimeout();
    const timeout = Math.min(remaining, requestTimeout ?? remaining);
    // 在同步注册监听器之前拒绝已取消任务，不为它建立子控制器和计时器。
    throwIfAborted(signal);
    const attemptDeadlineAt = Math.min(deadlineAt, startedAt + timeout);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, {once: true});
    let timedOut = false;
    const timer = setTimeout(() => {timedOut = true; controller.abort();}, timeout);
    let result: T;
    try {
        result = await waitWithAbort(work({signal: controller.signal, timeout}), controller.signal);
        throwIfAborted(signal);
        if (timedOut || Date.now() >= attemptDeadlineAt) {
            timedOut = true;
            controller.abort();
            throw documentTimeout();
        }
    } catch (error) {
        throwIfAborted(signal);
        throw timedOut ? documentTimeout() : error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
    return result;
}

/**
 * 限流和网络抖动多半是暂时的：隔一会儿再试往往就能继续，不必让读者反复手动点“继续翻译”。
 * 复用翻译服务的错误分类，认证、无效模型、缺少配置、暂停与取消不重试，也不消耗等待预算；协议不兼容直接交给有界回退，等待预算用完后抛出最后一次的错误。
 */
async function withRetryBackoff<T>(work: (attempt: DocumentTranslationAttempt) => Promise<T>, options: DocumentTranslationOptions, isStopped: () => boolean,
    retryStop: AbortSignal, onWaiting: (started: boolean) => void, cooldown: DocumentRetryCooldown, attempt = 1, waited = 0,
    deadlineAt = retryDeadline(options), requestTimeout?: number): Promise<T> {
    const budget = options.retryBackoff?.maxWaitMs ?? 0;
    const cooling = cooldown.wait(budget - waited, deadlineAt);
    if (cooling) {
        onWaiting(true);
        try {waited += await cooling;} finally {onWaiting(false);}
    }
    throwIfAborted(retryStop);
    try {
        return await (deadlineAt === undefined ? work({signal: options.signal}) : runAttempt(work, options.signal, deadlineAt, requestTimeout));
    } catch (error) {
        throwIfAborted(options.signal);
        if (isStopped()) throw error;
        const details = serializeTranslationError(error);
        const retryAfterMs = typeof details.retryAfterMs === 'number' && details.retryAfterMs > 0 ? details.retryAfterMs : 0;
        const temporaryCooldown = retryAfterMs > 0 && (details.code === 'FREE_TRANSLATION_TEMPORARILY_UNAVAILABLE'
            || (details.kind === 'rate-limit' && details.statusCode === 429));
        const remaining = Math.min(budget - waited, deadlineAt === undefined ? Infinity : deadlineAt - Date.now());
        const delayMs = computeRetryBackoffDelay(attempt, retryAfterMs, remaining);
        if (delayMs <= 0 || keepOriginalOnResponseError(error) || invalidAIMultiSegment(error)
            || (error instanceof TranslationRequestError && error.code === 'TRANSLATION_DISABLED')
            || retryAfterMs > remaining || (!details.retryable && !temporaryCooldown)) throw error;
        onWaiting(true);
        try {
            options.onRetry?.({attempt, delayMs, reason: getErrorMessage(error)});
            // 服务失败只取消退避等待，不取消已发出的翻译请求；后者的成功结果仍可保留。
            const sleeping = waitWithAbort(options.retryBackoff?.sleep
                ? options.retryBackoff.sleep(delayMs, options.signal)
                : abortableSleep(delayMs, retryStop), retryStop);
            await (details.kind === 'rate-limit' || retryAfterMs > 0 ? cooldown.track(sleeping, delayMs, error) : sleeping);
            waited += delayMs;
            const waitingForPeers = cooldown.wait(budget - waited, deadlineAt);
            if (waitingForPeers) waited += await waitingForPeers;
        } catch (waitingError) {
            throwIfAborted(options.signal);
            if (isStopped()) throw error;
            throw waitingError;
        } finally {onWaiting(false);}
        throwIfAborted(options.signal);
        if (isStopped()) throw error;
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw documentTimeout();
        return withRetryBackoff(work, options, isStopped, retryStop, onWaiting, cooldown, attempt + 1, waited, deadlineAt, requestTimeout);
    }
}

interface DocumentRetryCooldown {
    wait(remaining: number, deadlineAt?: number): Promise<number> | undefined;
    track(sleeping: Promise<void>, delayMs: number, reason: unknown): Promise<void>;
}

/** 只协调当前冻结服务的文档任务；各自计时结束先撤下自己的闸门，再等待其它请求，避免相互等待。 */
function createDocumentRetryCooldown(signal: AbortSignal): DocumentRetryCooldown {
    const waits = new Map<Promise<void>, {sleeping: Promise<void>; delayMs: number; startedAt: number; reason: unknown}>();
    return {
        wait: (remaining, deadlineAt) => !waits.size ? undefined : (async () => {
            let waited = 0;
            while (waits.size) {
                const now = Date.now();
                const current = [...waits.values()].map(entry => ({...entry, delayMs: Math.max(0, entry.delayMs - (now - entry.startedAt))}));
                const longest = current.reduce((left, right) => left.delayMs >= right.delayMs ? left : right);
                if (longest.delayMs > Math.min(remaining - waited, deadlineAt === undefined ? Infinity : deadlineAt - now)) throw longest.reason;
                await waitWithAbort(Promise.all(current.map(entry => entry.sleeping)), signal);
                waited += longest.delayMs;
            }
            return waited;
        })(),
        track: async (sleeping, delayMs, reason) => {
            waits.set(sleeping, {sleeping, delayMs, startedAt: Date.now(), reason});
            try {await sleeping;} finally {waits.delete(sleeping);}
        },
    };
}

export function createDocumentSegmentTranslator(
    gateway: DocumentTranslationGateway,
): TranslateDocumentSegments {
    return async (allSegments, options) => {
        throwIfAborted(options.signal);
        await waitWithAbort(Promise.resolve(gateway.waitUntilReady()), options.signal);
        throwIfAborted(options.signal);
        const glossary = gateway.getGlossaryOptions?.();
        const selectedGlossaryIds = options.glossaryIds ?? glossary?.glossaryIds;
        const glossaryOptions = {
            glossaryContext: 'document' as const,
            glossaryIds: selectedGlossaryIds ? [...selectedGlossaryIds] : selectedGlossaryIds,
            glossaryRevision: options.glossaryRevision ?? glossary?.glossaryRevision,
        };

        const segments = options.segmentIds ? allSegments.filter(({id}) => options.segmentIds!.has(id)) : allSegments;
        const translations = new Array<string>(allSegments.length).fill('');
        allSegments.forEach(({id}) => { translations[id] = options.initialTranslations?.[id] || ''; });
        if (segments.length === 0) return translations;
        const pending = segments.filter(({id}) => options.retranslateIds ? options.retranslateIds.has(id) : !translations[id].trim());
        if (options.retranslateIds) for (const {id} of pending) translations[id] = '';
        const context = options.fileName || 'FluentRead 文档';
        const pageContext = buildDocumentContext(segments, context, options.pageContext);
        // 步骤 1：一次文档任务固定语言对，不能被设置页同步更新或用户中途改选污染后续批次。
        const sourceLanguage = options.sourceLanguage;
        const targetLanguage = options.targetLanguage;
        const explicitSourceLanguage = Boolean(sourceLanguage && sourceLanguage !== 'auto');
        const skipLanguageDetectionOptions = explicitSourceLanguage ? {skipLanguageDetection: true} : {};
        const cacheOptions = options.useCache === undefined ? {} : {useCache: options.useCache};
        const service = options.serviceOverride || gateway.getDefaultService();
        const model = options.modelOverride || gateway.getDefaultModel?.(service);
        const subtitlePositions = gateway.supportsSubtitleContext?.(service, model) && segments.some(isTimedSubtitleCue)
            ? new Map(segments.map((segment, index) => [segment.id, index])) : undefined;
        const subtitleContextFor = subtitlePositions
            ? (batch: readonly DocumentSegment[]) => buildSubtitleContext(segments, batch, subtitlePositions)
            : () => undefined;
        const singleRequestTimeout = gateway.getRequestTimeout?.(service, false);
        const batchRequestTimeout = gateway.getRequestTimeout?.(service, true);
        const batchProfile = gateway.getBatchProfile?.(service, model);
        const defaultBatchItems = resolveBatchProfileLimit(batchProfile?.items, BATCH_ITEM_LIMIT);
        const defaultBatchCharacters = resolveBatchProfileLimit(batchProfile?.characters, BATCH_CHARACTER_LIMIT);
        const defaultBatchConcurrency = resolveBatchProfileLimit(batchProfile?.concurrency, BATCH_CONCURRENCY);
        const enableAIContext = options.enableAIContext === true;
        const blocks = enableAIContext ? Object.freeze(buildDocumentDiscourseBlocks(segments).map(block => Object.freeze(block))) : undefined;
        const reuseKeys = new Map<number, string>();
        const sectionKeys = new Map<number, string>();
        if (blocks) {
            for (let index = 0; index < segments.length; index += 1) {
                const segment = segments[index];
                const section = blocks[index].section;
                const subtitleKey = subtitlePositions && isTimedSubtitleCue(segment) ? String(segment.id) : '';
                sectionKeys.set(segment.id, section);
                reuseKeys.set(segment.id, `${section}\x1f${subtitleKey}\x1f${segment.source}`);
            }
        } else {
            let section = 'document';
            let chapterLabel: string | undefined;
            for (let index = 0; index < segments.length; index += 1) {
                const segment = segments[index];
                const label = segment.contextLabel;
                const pageLabel = label && /^(?:第\s*\d+\s*页|Page\s+\d+)$/iu.test(label.trim());
                const changedChapter = label && !pageLabel && label !== chapterLabel;
                if (changedChapter || segment.role === 'title' || segment.role === 'heading') section = `section:${segment.id}`;
                if (changedChapter) chapterLabel = label;
                const subtitleKey = subtitlePositions && isTimedSubtitleCue(segment) ? String(segment.id) : '';
                sectionKeys.set(segment.id, section);
                reuseKeys.set(segment.id, `${section}\x1f${subtitleKey}\x1f${segment.source}`);
            }
        }
        const sectionOf = (segment: DocumentSegment) => sectionKeys.get(segment.id)!;
        const reuseKey = ({id}: DocumentSegment) => reuseKeys.get(id)!;
        const segmentById = new Map(segments.map(segment => [segment.id, segment]));
        const discourse = enableAIContext ? createDiscourseContext() : undefined;
        const materialId = options.materialId || context;
        const languageKey = JSON.stringify([sourceLanguage, targetLanguage, service, model, glossaryOptions.glossaryRevision]);
        const prepareDiscourse = (id: number, origins: string[]) => {
            // 同一冻结材料只算一次全文版本；章节焦点移动保留有界译文，读取后文不会退化为前缀参考。
            discourse?.replace(materialId, languageKey, blocks!, String(id));
            return discourse?.prepare(String(id), origins, options.signal);
        };
        const commitDiscourse = (id: number, source: string, translation: string, isConfirmed = false) => {
            if (!discourse) return;
            if (!discourse.commitBlock(String(id), source, translation, isConfirmed)) {
                prepareDiscourse(id, [source])?.commit([translation], isConfirmed);
            }
        };
        const confirmed = new Set(options.confirmedTranslationIds);
        if (discourse) {
            // 历史可能已经译完几千段，最多回填状态本身可保存的64对；确认来源优先占用预算。
            const confirmedSegments = segments.filter(segment => confirmed.has(segment.id) && translations[segment.id].trim()).slice(-discourseContextLimits.pairs);
            const previousSegments = segments.filter(segment => !confirmed.has(segment.id) && translations[segment.id].trim());
            const machineBudget = discourseContextLimits.pairs - confirmedSegments.length;
            const seeds = [...(machineBudget ? previousSegments.slice(-machineBudget) : []), ...confirmedSegments];
            for (const segment of seeds) {
                commitDiscourse(segment.id, segment.source, translations[segment.id], confirmed.has(segment.id));
            }
        }
        const discourseBaseOptions = options.enableAIContext === undefined ? {} : {enableAIContext};
        const retryStop = new AbortController();
        const cooldown = createDocumentRetryCooldown(retryStop.signal);
        let waitingRetries = 0;
        let callbacksActive = true;
        let releaseRamp: VoidFunction | undefined;
        let releaseSectionWait: VoidFunction | undefined;
        let releaseFallbackWait: VoidFunction | undefined;
        const reportRetryWaiting = (started: boolean) => {
            if (!callbacksActive || options.signal?.aborted) return;
            waitingRetries += started ? 1 : -1;
            options.onRetryStateChange?.({waiting: waitingRetries});
        };
        const abortRetries = () => {
            retryStop.abort();
            releaseRamp?.();
            releaseSectionWait?.();
            releaseFallbackWait?.();
            if (waitingRetries > 0) {
                waitingRetries = 0;
                options.onRetryStateChange?.({waiting: 0});
            }
        };
        options.signal?.addEventListener('abort', abortRetries, {once: true});
        try {
            let completed = segments.length - pending.length;
            const reportProgress = () => {
                throwIfAborted(options.signal);
                options.onProgress?.({completed, total: segments.length});
            };
            const sources = new Map(segments.map(segment => [segment.id, segment.source]));
            // 同章节原文相同的片段只翻译一次；换章后缩写或人物名可能另有所指，不跨章强行复用。
            const twins = new Map<string, DocumentSegment[]>();
            for (const segment of pending) {
                const key = reuseKey(segment);
                const identical = twins.get(key);
                if (identical) identical.push(segment);
                else twins.set(key, [segment]);
            }
            const commit = (id: number, received: string, isConfirmed = false) => {
                throwIfAborted(options.signal);
                const source = sources.get(id)!;
                const translation = stripInventedPictographs(source, received);
                commitDiscourse(id, source, translation, isConfirmed);
                for (const {id: twin} of twins.get(reuseKey(segmentById.get(id)!))!) {
                    throwIfAborted(options.signal);
                    if (!translations[twin].trim()) completed += 1;
                    translations[twin] = translation;
                    options.onSegment?.({id: twin, translation});
                }
            };
            // 继续未完成的任务时，已有译文的原文直接复用给后面相同的片段，不再请求。
            if (!options.retranslateIds) {
                const known = new Map<string, string>();
                for (const segment of segments) if (translations[segment.id].trim() && !known.has(reuseKey(segment))) known.set(reuseKey(segment), translations[segment.id]);
                for (const segment of pending) if (!translations[segment.id].trim() && known.has(reuseKey(segment))) commit(segment.id, known.get(reuseKey(segment))!);
            }
            const collectUniquePending = (): DocumentSegment[] => {
                const unique: DocumentSegment[] = [];
                const seen = new Set<string>();
                for (const segment of pending) {
                    const key = reuseKey(segment);
                    if (translations[segment.id].trim() || seen.has(key)) continue;
                    seen.add(key);
                    unique.push(segment);
                }
                return options.prioritize && unique.length > 1 ? applySegmentPriorityOrder(unique, options.prioritize) : unique;
            };
            // 步骤 2：调用 provider 前按规范文档材料标识批量查询个人校订；命中项直接提交并注入 user_confirmed 篇章证据。
            const rawCorrectionMaterialId = 'personalCorrectionMaterialId' in options
                ? options.personalCorrectionMaterialId
                : options.materialId;
            if (!options.retranslateIds && gateway.lookupPersonalCorrections && gateway.isPersonalCorrectionsEnabled?.() !== false && rawCorrectionMaterialId && targetLanguage) {
                const canonicalMaterialId = /^material-[a-f0-9]{64}$/.test(rawCorrectionMaterialId)
                    ? rawCorrectionMaterialId
                    : createDocumentMaterialId(rawCorrectionMaterialId);
                const lookupCandidates = collectUniquePending();
                if (lookupCandidates.length > 0) {
                    const queries: CorrectionQuery[] = lookupCandidates.map(segment => ({
                        source: segment.source,
                        sourceLanguage: sourceLanguage || 'auto',
                        targetLanguage,
                        context: (segment.contextLabel || '').trim().slice(0, 512),
                        materialId: canonicalMaterialId,
                    }));
                    let matches: ReadonlyArray<{translation?: string} | undefined> = [];
                    try {
                        matches = await waitWithAbort(Promise.resolve(gateway.lookupPersonalCorrections(queries, options.signal)), options.signal);
                    } catch {
                        throwIfAborted(options.signal);
                        // 个人校订查询失败不阻断普通文档翻译。
                    }
                    throwIfAborted(options.signal);
                    lookupCandidates.forEach((segment, index) => {
                        const hit = matches[index]?.translation;
                        if (typeof hit === 'string' && hit.trim() && !translations[segment.id].trim()) {
                            commit(segment.id, hit, true);
                        }
                    });
                }
            }
            const batchTranslation = options.batchTranslation !== false;
            // AI 篇章模式保留同章连续微批与跨章有界并发，不再强制退回 batch=1/concurrency=1。
            const aiMultiSegment = batchTranslation && Boolean(gateway.supportsAIMultiSegment?.(service, model));
            const useBatchMode = batchTranslation && (gateway.supportsBatch(service) || aiMultiSegment);
            if (!options.retranslateIds && options.useCache !== false && !enableAIContext && !subtitlePositions && !aiMultiSegment && gateway.bulkLookupCache) {
                const cacheCandidates = collectUniquePending();
                if (cacheCandidates.length > 0) {
                    let cachedValues: ReadonlyArray<string | null> = [];
                    try {
                        cachedValues = await waitWithAbort(
                            Promise.resolve(gateway.bulkLookupCache(
                                cacheCandidates.map(segment => segment.source),
                                context,
                                {
                                    ...glossaryOptions,
                                    ...cacheOptions,
                                    ...discourseBaseOptions,
                                    ...skipLanguageDetectionOptions,
                                    enableNativeBatch: useBatchMode,
                                    pageContext,
                                    serviceOverride: service,
                                    modelOverride: model,
                                    sourceLanguage,
                                    targetLanguage,
                                    ...(useBatchMode ? {documentBatch: true} : {}),
                                },
                            )),
                            options.signal,
                        );
                    } catch {
                        throwIfAborted(options.signal);
                        // 批量缓存预检不可用时回退至正常翻译链路。
                    }
                    throwIfAborted(options.signal);
                    cacheCandidates.forEach((segment, index) => {
                        const hit = cachedValues[index];
                        if (typeof hit === 'string' && hit.trim() && !translations[segment.id].trim()) {
                            commit(segment.id, hit);
                        }
                    });
                }
            }
            reportProgress();

            // 先只保留每个原文的一段，再分配批量字符和数量预算；字幕重复台词和表格重复单元格不会挤成小请求。
            const queuedSources = new Set<string>();
            let queue: DocumentSegment[] = [];
            for (const segment of pending) {
                const key = reuseKey(segment);
                if (translations[segment.id].trim() || queuedSources.has(key)) continue;
                queuedSources.add(key);
                queue.push(segment);
            }
            let cursor = 0;
            let priorityInitialized = false;
            let previousPriorityKey: unknown;
            let currentPriorityKey: unknown;
            const activeSections = new Set<string>();
            let sectionWaiters: Array<() => void> = [];
            const wakeSectionWaiters = () => {
                if (!sectionWaiters.length) return;
                const waiters = sectionWaiters;
                sectionWaiters = [];
                for (const resolve of waiters) resolve();
            };
            releaseSectionWait = wakeSectionWaiters;
            const waitForSectionRelease = () => new Promise<void>(resolve => {
                sectionWaiters.push(resolve);
            });
            const refreshPriorityQueue = () => {
                const priorityKey = options.prioritize ? options.priorityKey?.() : undefined;
                currentPriorityKey = priorityKey;
                if (options.prioritize && (!priorityInitialized || !options.priorityKey || !Object.is(priorityKey, previousPriorityKey))) {
                    // 阅读位置未变时只移动游标，避免长文档每批重新扫描、校验和排序所有剩余片段。
                    // 同一原文可能同时出现在首尾页：把所有尚未认领的位置交给阅读优先级，再只发送最先选中的代表。
                    const remaining: DocumentSegment[] = [];
                    for (const source of queuedSources) {
                        const group = twins.get(source)!;
                        for (let index = 0; index < group.length; index += 1) remaining.push(group[index]);
                    }
                    const ordered = applySegmentPriorityOrder(remaining, options.prioritize);
                    if (remaining.length === queuedSources.size) {
                        queue = ordered;
                    } else {
                        const seen = new Set<string>();
                        queue = ordered.filter(segment => {
                            const key = reuseKey(segment);
                            if (seen.has(key)) return false;
                            seen.add(key);
                            return true;
                        });
                    }
                    cursor = 0;
                    previousPriorityKey = priorityKey;
                    priorityInitialized = true;
                }
            };
            const maxBatchConcurrency = boundedBatchLimit(options.batchConcurrency, defaultBatchConcurrency);
            const startupWidth = Math.min(BATCH_CONCURRENCY, maxBatchConcurrency);
            let firstClaim = aiMultiSegment && !options.retranslateIds && startupWidth > 1;
            let firstBatchTail = 0;
            const claimNextBatch = (items: number, characters: number): {batch: DocumentSegment[]; section?: string; waiting?: true} => {
                if (!queuedSources.size) return {batch: []};
                refreshPriorityQueue();
                if (!enableAIContext) {
                    // 先按正常预算领取。只拆原首批，第二个 worker 收完余段，后续批次不移位。
                    let taken = takeTranslationBatch(queue, cursor, firstBatchTail || items, characters);
                    firstBatchTail = 0;
                    if (firstClaim) {
                        firstClaim = false;
                        const viewport = readingViewport(currentPriorityKey);
                        const pages = viewport?.pages;
                        if (pages && pages.get(taken[0].id) === viewport.start) {
                            const head = takeTranslationBatch(taken, 0,
                                Math.ceil(items / startupWidth), Math.ceil(characters / startupWidth),
                                segment => pages.get(segment.id));
                            firstBatchTail = taken.length - head.length;
                            taken = head;
                        }
                    }
                    cursor += taken.length;
                    for (const segment of taken) queuedSources.delete(reuseKey(segment));
                    return {batch: taken};
                }
                let start = -1;
                for (let index = cursor; index < queue.length; index += 1) {
                    const candidate = queue[index];
                    if (!queuedSources.has(reuseKey(candidate))) continue;
                    if (!activeSections.has(sectionOf(candidate))) {
                        start = index;
                        break;
                    }
                }
                if (start < 0) return {batch: [], waiting: true};
                const section = sectionOf(queue[start]);
                const taken: DocumentSegment[] = [];
                let chars = 0;
                for (let index = start; index < queue.length && taken.length < items; index += 1) {
                    const candidate = queue[index];
                    if (sectionOf(candidate) !== section) break;
                    if (taken.length > 0 && chars + candidate.source.length > characters) break;
                    taken.push(candidate);
                    chars += candidate.source.length;
                }
                for (const segment of taken) queuedSources.delete(reuseKey(segment));
                while (cursor < queue.length && !queuedSources.has(reuseKey(queue[cursor]))) cursor += 1;
                activeSections.add(section);
                return {batch: taken, section};
            };
            const priorityOptionsFor = (batch: readonly DocumentSegment[]) => options.prioritize && options.priorityKey
                ? {priority: (isPriorityViewportBatch(batch, currentPriorityKey) ? 'interactive' : 'batch') as 'interactive' | 'batch'}
                : {};
            // 同一请求只由一层负责重试，避免客户端重试三次后文档再重复整轮等待。
            const maxRetries = options.retryBackoff ? 0 : options.maxRetries;
            let stopped = false;
            let failure: Error | undefined;
            const fallbackConcurrencyLimit = Math.max(1, Math.min(4, maxBatchConcurrency));
            let activeFallbacks = 0;
            let fallbackWaiters: Array<() => void> = [];
            const wakeFallbackWaiters = () => {
                if (!fallbackWaiters.length) return;
                const waiters = fallbackWaiters;
                fallbackWaiters = [];
                for (const resolve of waiters) resolve();
            };
            releaseFallbackWait = wakeFallbackWaiters;
            const acquireFallbackSlot = async (): Promise<boolean> => {
                while (activeFallbacks >= fallbackConcurrencyLimit && !stopped && !options.signal?.aborted) {
                    await new Promise<void>(resolve => { fallbackWaiters.push(resolve); });
                }
                if (stopped || options.signal?.aborted) return false;
                activeFallbacks += 1;
                return true;
            };
            const releaseFallbackSlot = () => {
                activeFallbacks -= 1;
                wakeFallbackWaiters();
            };
            const stopAfterFailure = (error: unknown, id: number) => {
                if (stopped) return;
                stopped = true;
                const paused = error instanceof TranslationRequestError && error.code === 'TRANSLATION_DISABLED';
                failure = paused
                    ? error : new Error(`第 ${id + 1} 段文档翻译失败：${getErrorMessage(error)}`);
                retryStop.abort();
                releaseRamp?.();
                wakeSectionWaiters();
                wakeFallbackWaiters();
                if (!paused) options.onFailure?.({id, reason: failure.message});
            };
            const finishWorkers = async (workers: Promise<void>[]) => {
                // 普通故障先收齐已发出的成功结果再交还页面；显式暂停/换文件则不等待不支持取消的网关。
                await waitWithAbort(Promise.all(workers), options.signal);
                throwIfAborted(options.signal);
                if (failure) throw failure;
            };
            const translateSegment = (segment: DocumentSegment, deadlineAt = retryDeadline(options, singleRequestTimeout)) => withRetryBackoff(async attempt => {
                const subtitleContext = subtitleContextFor([segment]);
                const discourseContext = discourse ? prepareDiscourse(segment.id, [segment.source])!.context : undefined;
                const requestOptions: DocumentTranslationRequestOptions = {
                    ...glossaryOptions,
                    ...cacheOptions,
                    ...discourseBaseOptions,
                    ...skipLanguageDetectionOptions,
                    ...priorityOptionsFor([segment]),
                    ...(discourseContext !== undefined ? {discourseContext} : {}),
                    enableNativeBatch: false,
                    ...attempt,
                    pageContext,
                    ...(subtitleContext ? {subtitleContext} : {}),
                    serviceOverride: service,
                    modelOverride: model,
                    sourceLanguage,
                    targetLanguage,
                    maxRetries,
                };
                options.onRequestPrepared?.({segments: [segment], discourseContext: requestOptions.discourseContext});
                const received = await gateway.translateText(segment.source, context, requestOptions);
                if (typeof received !== 'string' || !received.trim()) throw new Error('翻译服务返回空译文，请重试');
                return received;
            }, options, () => stopped, retryStop.signal, reportRetryWaiting, cooldown, 1, 0, deadlineAt, singleRequestTimeout);
            const runParallelFallback = async (remaining: readonly DocumentSegment[], deadlineAt: number | undefined): Promise<void> => {
                const limit = Math.min(remaining.length, fallbackConcurrencyLimit);
                let nextIndex = 0;
                const fallbackWorker = async () => {
                    while (!stopped && nextIndex < remaining.length) {
                        throwIfAborted(options.signal);
                        if (!await acquireFallbackSlot()) return;
                        try {
                            throwIfAborted(options.signal);
                            if (nextIndex >= remaining.length) return;
                            const segment = remaining[nextIndex]!;
                            nextIndex += 1;
                            let translation = segment.source;
                            try {
                                translation = await translateSegment(segment, deadlineAt);
                            } catch (single) {
                                throwIfAborted(options.signal);
                                if (!keepOriginalOnResponseError(single)) {
                                    stopAfterFailure(single, segment.id);
                                    return;
                                }
                            }
                            throwIfAborted(options.signal);
                            commit(segment.id, translation);
                            reportProgress();
                        } finally {
                            releaseFallbackSlot();
                        }
                    }
                };
                await Promise.all(Array.from({length: limit}, () => fallbackWorker()));
            };
            if (useBatchMode) {
                const effectiveDefaultItems = enableAIContext ? Math.min(defaultBatchItems, BATCH_ITEM_LIMIT) : defaultBatchItems;
                const effectiveDefaultCharacters = enableAIContext ? Math.min(defaultBatchCharacters, BATCH_CHARACTER_LIMIT) : defaultBatchCharacters;
                const itemLimit = boundedBatchLimit(options.batchLimits?.items, effectiveDefaultItems);
                const characterLimit = boundedBatchLimit(options.batchLimits?.characters, effectiveDefaultCharacters);
                let dynamicItemLimit = itemLimit;
                // 同时发出几批请求：先出结果的那一批先显示，整篇的等待时间按并发数缩短；任何一批失败后其余批次不再认领新片段。
                // 从未成功过的服务不理解多段槽协议时立即降级逐段；已验证支持多段的服务允许偶发槽异常，连续失败达上限后再永久降级。
                let singleFallback = false;
                let hadBatchSuccess = false;
                let consecutiveInvalidBatches = 0;
                const needsSlowStart = aiMultiSegment && maxBatchConcurrency > BATCH_CONCURRENCY;
                let openRampGate: (() => void) | undefined;
                const rampGate = needsSlowStart ? new Promise<void>(resolve => { openRampGate = resolve; }) : undefined;
                const unlockRamp = () => {
                    const resolve = openRampGate;
                    if (!resolve) return;
                    openRampGate = undefined;
                    resolve();
                };
                releaseRamp = unlockRamp;
                const processBatch = async (batch: DocumentSegment[], single: boolean, deadlineAt: number | undefined, allowProtectionSplit = true): Promise<void> => {
                    const requestTimeout = single ? singleRequestTimeout : batchRequestTimeout;
                    const preparedContext = discourse
                        ? prepareDiscourse(batch[0].id, batch.map(segment => segment.source))!.context
                        : undefined;
                    const streamedValues = new Map<number, string>();
                    try {
                        const result = await withRetryBackoff(async attempt => {
                            const subtitleContext = subtitleContextFor(batch);
                            const requestOptions: DocumentTranslationRequestOptions = {
                                ...glossaryOptions,
                                ...cacheOptions,
                                ...discourseBaseOptions,
                                ...skipLanguageDetectionOptions,
                                ...priorityOptionsFor(batch),
                                ...(preparedContext !== undefined ? {discourseContext: preparedContext} : {}),
                                ...(subtitleContext ? {subtitleContext} : {}),
                                enableNativeBatch: !single,
                                ...attempt,
                                pageContext,
                                serviceOverride: service,
                                modelOverride: model,
                                sourceLanguage,
                                targetLanguage,
                                maxRetries,
                            };
                            options.onRequestPrepared?.({segments: batch, discourseContext: requestOptions.discourseContext});
                            let batchResult: string[];
                            if (single) {
                                batchResult = [await gateway.translateText(batch[0].source, context, requestOptions)];
                            } else {
                                const batchPayloadOptions: DocumentTranslationRequestOptions = {
                                    ...requestOptions,
                                    documentBatch: true,
                                    ...(aiMultiSegment ? {aiMultiSegment: true} : {}),
                                };
                                const origins = batch.map(segment => segment.source);
                                if (aiMultiSegment && gateway.translateTextBatchStream) {
                                    try {
                                        batchResult = await gateway.translateTextBatchStream(
                                            origins,
                                            context,
                                            batchPayloadOptions,
                                            (index, rawTranslation) => {
                                                if (stopped || options.signal?.aborted || attempt.signal?.aborted) return;
                                                if (index < 0 || index >= batch.length || typeof rawTranslation !== 'string' || !rawTranslation.trim()) return;
                                                const segment = batch[index]!;
                                                streamedValues.set(segment.id, rawTranslation);
                                                commit(segment.id, rawTranslation);
                                                reportProgress();
                                            },
                                        );
                                    } catch (streamError) {
                                        throwIfAborted(options.signal);
                                        if (streamedValues.size === 0 && !attempt.signal?.aborted && isStreamUnsupportedError(streamError)) {
                                            batchResult = await gateway.translateTextBatch(origins, context, batchPayloadOptions);
                                        } else {
                                            throw streamError;
                                        }
                                    }
                                } else {
                                    batchResult = await gateway.translateTextBatch(origins, context, batchPayloadOptions);
                                }
                            }
                            throwIfAborted(options.signal);
                            // 按请求位置校验，Array.some 会跳过返回数组中的空洞。
                            if (batchResult.length !== batch.length || batch.some((_, index) => typeof batchResult[index] !== 'string' || !batchResult[index].trim())) {
                                throw new Error('翻译服务返回的片段不完整，请重试');
                            }
                            return batchResult;
                        }, options, () => stopped, retryStop.signal, reportRetryWaiting, cooldown, 1, 0, deadlineAt, requestTimeout);
                        if (!single) {
                            hadBatchSuccess = true;
                            consecutiveInvalidBatches = 0;
                            unlockRamp();
                        }
                        let committedAny = false;
                        result.forEach((translation, index) => {
                            const segmentId = batch[index].id;
                            if (streamedValues.get(segmentId) === translation) return;
                            commit(segmentId, translation);
                            committedAny = true;
                        });
                        if (committedAny) reportProgress();
                    } catch (error) {
                        throwIfAborted(options.signal);
                        if (single && keepOriginalOnResponseError(error)) {
                            commit(batch[0].id, batch[0].source);
                            reportProgress();
                            return;
                        }
                        if (stopped) return;
                        // 仅对 AI 多段的占位符损坏尝试一次拆批。丢弃未通过校验的结果，沿用原截止时间和保护规则。
                        const protectionSplit = aiMultiSegment && allowProtectionSplit
                            && (error as {code?: unknown} | null)?.code === 'GLOSSARY_PLACEHOLDER_INVALID';
                        if (!single && batch.length > 1 && (protectionSplit || isOutputLengthLimitError(error))) {
                            const partial = protectionSplit ? undefined : extractPartialBatchTranslations(error, batch.length);
                            const remaining = batch.filter((segment, index) => {
                                if (streamedValues.has(segment.id)) return false;
                                const preserved = partial?.[index];
                                if (preserved === undefined) return true;
                                commit(segment.id, preserved);
                                return false;
                            });
                            if (partial && remaining.length < batch.length) reportProgress();
                            if (!protectionSplit) dynamicItemLimit = Math.max(1, Math.min(dynamicItemLimit, Math.floor(batch.length / 2)));
                            if (!remaining.length) return;
                            if (remaining.length === 1) {
                                await runParallelFallback(remaining, deadlineAt);
                                return;
                            }
                            const [left, right] = splitBatchForOutputLimit(remaining, segment => segment.source.length);
                            const canSplitAgain = allowProtectionSplit && !protectionSplit;
                            await processBatch(left, false, deadlineAt, canSplitAgain);
                            if (stopped) return;
                            await processBatch(right, false, deadlineAt, canSplitAgain);
                            return;
                        }
                        if (keepOriginalOnResponseError(error) || (aiMultiSegment && invalidAIMultiSegment(error))) {
                            if (invalidAIMultiSegment(error)) {
                                consecutiveInvalidBatches += 1;
                                if (!hadBatchSuccess || consecutiveInvalidBatches >= AI_INVALID_FALLBACK_THRESHOLD) {
                                    singleFallback = true;
                                }
                            }
                            // 优先保留已译槽位，仅对缺失或原样回显的片段有界并发补译，仍原样返回则保留原文。
                            const partial = extractPartialBatchTranslations(error, batch.length);
                            const remaining = batch.filter((segment, index) => {
                                if (streamedValues.has(segment.id)) return false;
                                const preserved = partial?.[index];
                                if (preserved === undefined) return true;
                                commit(segment.id, preserved);
                                return false;
                            });
                            if (partial && remaining.length < batch.length) reportProgress();
                            if (remaining.length > 0) await runParallelFallback(remaining, deadlineAt);
                            return;
                        }
                        stopAfterFailure(error, batch[0].id);
                    }
                };
                const batchWorker = async (workerIndex: number) => {
                if (workerIndex >= BATCH_CONCURRENCY) {
                    await rampGate;
                    if (stopped || options.signal?.aborted || !queuedSources.size) return;
                }
                try {
                while (!stopped) {
                    throwIfAborted(options.signal);
                    const single = singleFallback;
                    const claimed = claimNextBatch(single ? 1 : dynamicItemLimit, characterLimit);
                    if (claimed.waiting) {
                        await waitForSectionRelease();
                        continue;
                    }
                    if (!claimed.batch.length) return;
                    try {
                        const requestTimeout = single ? singleRequestTimeout : batchRequestTimeout;
                        await processBatch(claimed.batch, single, retryDeadline(options, requestTimeout));
                    } finally {
                        if (claimed.section !== undefined) {
                            activeSections.delete(claimed.section);
                            wakeSectionWaiters();
                        }
                    }
                }
                } finally {
                    unlockRamp();
                    wakeSectionWaiters();
                }
                };
                try {
                    const workerCount = Math.min(maxBatchConcurrency, queue.length);
                    await finishWorkers(Array.from({length: workerCount}, (_, workerIndex) => batchWorker(workerIndex)));
                } finally {
                    releaseRamp = undefined;
                    releaseSectionWait = undefined;
                    unlockRamp();
                    wakeSectionWaiters();
                }
                return translations;
            }

            const workerCount = Math.min(maxBatchConcurrency, queue.length);
            const worker = async () => {
                while (!stopped) {
                    throwIfAborted(options.signal);
                    const claimed = claimNextBatch(1, Number.POSITIVE_INFINITY);
                    if (claimed.waiting) {
                        await waitForSectionRelease();
                        continue;
                    }
                    const [segment] = claimed.batch;
                    if (!segment) return;

                    try {
                        const translation = await translateSegment(segment);
                        // 其他请求失败只能停止下一次领取；当前有效译文仍提交，避免续译重复消耗。
                        throwIfAborted(options.signal);
                        commit(segment.id, translation);
                        reportProgress();
                    } catch (error) {
                        throwIfAborted(options.signal);
                        if (keepOriginalOnResponseError(error)) {commit(segment.id, segment.source); reportProgress(); continue;}
                        stopAfterFailure(error, segment.id);
                        return;
                    } finally {
                        if (claimed.section !== undefined) {
                            activeSections.delete(claimed.section);
                            wakeSectionWaiters();
                        }
                    }
                }
            };

            try {
                await finishWorkers(Array.from({length: workerCount}, () => worker()));
            } finally {
                releaseSectionWait = undefined;
                wakeSectionWaiters();
            }
            return translations;
        } finally {
            callbacksActive = false;
            releaseFallbackWait = undefined;
            options.signal?.removeEventListener('abort', abortRetries);
            discourse?.clear();
        }
    };
}
