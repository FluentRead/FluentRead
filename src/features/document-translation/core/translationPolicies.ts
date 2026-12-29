/**
 * @file src/features/document-translation/core/translationPolicies.ts
 * 文件职责：抽离文档分段翻译中的纯拆批、优先级重排校验、部分译文提取、退避延迟计算、表情符号清洗及篇章块构造策略。
 * 主要内容：导出 boundedBatchLimit、resolveBatchProfileLimit、takeTranslationBatch、applySegmentPriorityOrder、stripInventedPictographs、buildDocumentContext、buildDocumentDiscourseBlocks、extractPartialBatchTranslations 与 computeRetryBackoffDelay，使文档翻译编排器保持轻量且各策略可独立 100% 单测。
 * 模块边界：无浏览器、网络、定时器或服务层依赖的纯算法模块，供 services/translation 复用，不发起翻译或持有会话状态。
 */
import type {DocumentSegment} from './document';

export interface DocumentDiscourseBlockSpec {
    id: string;
    section: string;
    source: string;
    position: string;
}

const PICTOGRAPH = /\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu;

/** 解析服务默认批处理参数；未提供或非正数/非有限值时回退到保守默认。 */
export function resolveBatchProfileLimit(value: number | undefined, fallback: number): number {
    return Number.isFinite(value) && value! >= 1 ? Math.floor(value!) : fallback;
}

/** 将调用方传入的批次数量/字符上限收敛到 [1, fallback] 的正整数范围。 */
export function boundedBatchLimit(value: number | undefined, fallback: number): number {
    return Number.isFinite(value) && value! >= 1 ? Math.min(fallback, Math.floor(value!)) : fallback;
}

/** 从队首取出一批：至少一个片段，其后在数量、字符预算与可选同章约束内尽量多取。 */
export function takeTranslationBatch(
    queue: readonly DocumentSegment[],
    start: number,
    itemLimit: number,
    characterLimit: number,
    getSection?: (segment: DocumentSegment) => string | number | undefined,
): DocumentSegment[] {
    let end = start;
    let characters = 0;
    const section = getSection ? getSection(queue[start]!) : undefined;
    while (end < queue.length && (end === start || (
        end - start < itemLimit
        && characters + queue[end].source.length <= characterLimit
        && (!getSection || getSection(queue[end]) === section)
    ))) {
        characters += queue[end].source.length;
        end += 1;
    }
    return queue.slice(start, end);
}

/** 复用阅读器的零基页码映射。没有页码的滚动、章节等锚点只保留位置。 */
export function readingViewport(priorityKey: unknown) {
    const key = priorityKey as {pages?: {map?: unknown}; start?: unknown} | undefined;
    if (typeof key?.start !== 'number' || !Number.isFinite(key.start)) return;
    const pages = key.pages?.map;
    return {start: key.start, pages: pages instanceof Map ? pages as ReadonlyMap<number, number> : undefined};
}

/** 判断当前批次是否命中阅读器当前激活页/视口范围，以赋予交互优先级。 */
export function isPriorityViewportBatch(
    batch: readonly DocumentSegment[],
    priorityKeyValue: unknown,
): boolean {
    const viewport = readingViewport(priorityKeyValue);
    if (!viewport) return false;
    const {start, pages} = viewport;
    if (pages) return batch.some(segment => pages.get(segment.id) === start);
    return batch.some(segment => segment.id >= start && segment.id < start + 16);
}

/** 重排结果只有在与待译片段一一对应时才采用，调用方的失误不能丢失或重复片段。 */
export function applySegmentPriorityOrder(
    queue: DocumentSegment[],
    prioritize: (pending: readonly DocumentSegment[]) => readonly DocumentSegment[],
): DocumentSegment[] {
    const ordered = prioritize(queue);
    if (!ordered || ordered.length !== queue.length) return queue;
    if (ordered === queue) return queue;
    const known = new Set(queue);
    const result = new Array<DocumentSegment>(queue.length);
    for (let index = 0; index < ordered.length; index += 1) {
        const segment = ordered[index];
        if (!known.delete(segment)) return queue;
        result[index] = segment;
    }
    return result;
}

/** 批次异常若携带与本批等长的部分有效译文，则保留已译槽位，只重试未译或异常槽位。 */
export function extractPartialBatchTranslations(
    error: unknown,
    expectedLength: number,
): ReadonlyArray<string | undefined> | undefined {
    const partial = (error as {partialTranslations?: unknown} | null)?.partialTranslations;
    if (!Array.isArray(partial) || partial.length !== expectedLength) return undefined;
    return partial.map(value => typeof value === 'string' && value.trim() ? value : undefined);
}

/**
 * 翻译服务偶尔会把公式残片或乱码“译”成表情符号。原文没有的图形符号不属于译文，提交前移除；
 * 原文本身带有的符号（如 ©、™ 或作者写下的表情）原样保留，清理后为空时保留服务返回的内容。
 */
export function stripInventedPictographs(source: string, translation: string): string {
    const cleaned = translation.replace(PICTOGRAPH, match => source.includes(match) ? match : '');
    return cleaned.trim() ? cleaned : translation;
}

/** 构造固定文件级上下文摘要（最多 4000 字符），供翻译请求理解文档主题与术语。 */
export function buildDocumentContext(
    segments: readonly DocumentSegment[],
    fileName: string,
    supplied?: string,
): string {
    if (supplied?.trim()) return supplied.trim().slice(0, 4_000);
    const preview = segments
        .slice(0, 24)
        .map(segment => segment.source)
        .join('\n')
        .trim();
    return `Document: ${fileName}\n${preview}`.slice(0, 4_000);
}

/** 原生章节标签变化与显式标题形成局部作用域，以起始片段位置隔离；页码只提供位置，不猜测人物或缩写含义。 */
export function buildDocumentDiscourseBlocks(segments: readonly DocumentSegment[]): DocumentDiscourseBlockSpec[] {
    let section = 'document';
    let chapterLabel: string | undefined;
    return segments.map(segment => {
        const label = segment.contextLabel;
        // 页码只有位置语义：翻到下一页不能让同一人物突然丢掉前文；重复的章节标签也不重复切章。
        const pageLabel = label && /^(?:第\s*\d+\s*页|Page\s+\d+)$/iu.test(label.trim());
        const changedChapter = label && !pageLabel && label !== chapterLabel;
        if (changedChapter || segment.role === 'title' || segment.role === 'heading') section = `section:${segment.id}`;
        if (label && !pageLabel) chapterLabel = label;
        return {
            id: String(segment.id),
            section,
            source: segment.source,
            position: [segment.contextLabel, segment.pathLabel, segment.timeStart, `段落 ${segment.id + 1}`].filter(Boolean).join(' · '),
        };
    });
}

/** 计算指数退避与 Retry-After 约束下的实际等待毫秒数（上限 60 秒，受剩余预算限制）。 */
export function computeRetryBackoffDelay(attempt: number, retryAfterMs: number, remainingMs: number): number {
    const exponential = Math.min(60_000, 2_000 * 2 ** (attempt - 1));
    return Math.min(Math.max(exponential, retryAfterMs), remainingMs);
}
