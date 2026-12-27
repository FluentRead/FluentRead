/**
 * @file src/features/document-translation/services/history.ts
 * PDF 批注：高亮、下划线及备注与原文件同记录保存，恢复时校验页号、归一矩形和容量；删除或淘汰文档时一并清除。
 * 文件职责：在浏览器本地保存最近翻译过的文档及其译文，使文档翻译首页可以列出记录并一键恢复阅读。
 * 主要内容：以文件内容摘要为稳定标识（无拷贝摘要视图），在 IndexedDB v4 四表拆分结构中将轻量元数据（documents）、不可变原始字节（rawBytes）、按需更新的解析快照（parsedSnapshots）与 256 片段分块译文（translationChunks）分离存储（metadata 保存世代、序与阅读进度）：首页列表与容量淘汰只扫 documents 不反序列化大文件，rawBytes 仅首次写入一次后续进度/批注/重开零重写，parsedSnapshots 仅在解析结构变化时重写并剥离与原文件一致的 parsed.binary.bytes 与可由原 ZIP 重建的 XML 字符串，translationChunks 仅写脏块；无损自动升级 v1/v2/v3 记录（保留全部译文、OCR 快照与批注）；单文件超过 100 MiB 时跳过原文件持久化并返回 payloadSkipped 标志、保留轻量分块译文记录而不触发存储报错；字节校验采用按 32 位字宽比较的 bytesEqual，同快照恢复直接短路跳过位置扫描；解析规则变化后按原文与双向唯一的原生位置或邻文恢复未变化片段的独立校订，歧义校订独立保留，复用同文件中页号、展示尺寸与旋转一致的已识别扫描页；普通查询在数据库不可用时降级为默认值，受检读取则明确报告不可用；其他标签页需要升级或删除时让出连接，不影响打开和翻译文档。
 * 保存生命周期：提供可区分读取失败与确实没有记录的检查接口；大载荷首次写入按字节动态放宽超时预算，超时撤销后续写入资格并取消活跃写事务，只有真实事务提交后才确认保存成功；放弃的数据库打开请求迟到成功时关闭旧连接，旧连接事件不能重置已恢复连接；重译跳过缓存只接受并保存显式 true，刷新后继续当前重译不会恢复旧缓存。
 * 模块边界：只负责本地存取与已有译文匹配，不解析文档、不发起翻译、不读取配置，也不把任何内容发送到网络；页面状态、解析版本与何时保存由文档页面组合根决定。
 */
import {asArrayBufferBytes} from '@/src/shared/function/arrayBufferBytes';
import {documentSourceLocators, matchDocumentSourceLocators} from '../core/materialLocator';
import {normalizePdfAnnotations, type PdfAnnotation} from '../core/pdfAnnotations';
import {normalizeWebArticleProgress} from '../core/webArticle';
import type {DocumentSegment, ParsedDocument, PdfDocumentBlock, PdfDocumentLine, PdfDocumentPage, PdfDocumentRun} from '../core/document';

export const DOCUMENT_HISTORY_MAX_ENTRIES = 20;
export const DOCUMENT_HISTORY_MAX_BYTES = 300 * 1024 * 1024;
export const DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES = 100 * 1024 * 1024;
const DATABASE = 'FluentReadDocumentHistory';
const DATABASE_VERSION = 4;
const STORE = 'documents';
const META = 'metadata';
const LEGACY_PAYLOADS = 'payloads';
const RAW_BYTES = 'rawBytes';
const PARSED_SNAPSHOTS = 'parsedSnapshots';
const TRANSLATION_CHUNKS = 'translationChunks';
const TRANSLATION_CHUNK_SIZE = 256;
const GENERATION = 'generation';
const SEQUENCE = 'sequence';
const ARTICLE_PROGRESS_PREFIX = 'article-position:';
const EMPTY_BYTES = new Uint8Array(0);
const LARGE_PAYLOAD_TIMEOUT_THRESHOLD = 4 * 1024 * 1024;
const LARGE_PAYLOAD_MAX_TIMEOUT_MS = 30_000;

export interface DocumentHistoryLimits {
    maxEntries?: number;
    maxBytes?: number;
    maxSingleFileBytes?: number;
}

/** 按 32 位字宽快速比对二进制视图内容，优先命中引用和底层切片相等。 */
export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
    if (left === right) return true;
    const length = left.byteLength;
    if (length !== right.byteLength) return false;
    if (left.buffer === right.buffer && left.byteOffset === right.byteOffset) return true;
    let index = 0;
    if ((left.byteOffset & 3) === 0 && (right.byteOffset & 3) === 0) {
        const words = length >>> 2;
        if (words > 0) {
            const leftWords = new Uint32Array(left.buffer, left.byteOffset, words);
            const rightWords = new Uint32Array(right.buffer, right.byteOffset, words);
            for (let word = 0; word < words; word += 1) {
                if (leftWords[word] !== rightWords[word]) return false;
            }
            index = words * 4;
        }
    }
    for (; index < length; index += 1) {
        if (left[index] !== right[index]) return false;
    }
    return true;
}

export interface DocumentHistorySummary {
    id: string;
    name: string;
    format: string;
    size: number;
    sourceUrl?: string;
    /** 片段总数与已有译文的片段数，用于在首页显示进度。 */
    total: number;
    completed: number;
    /** 历史摘要从解析快照推导待识别页，避免原生段落译完时误报整份混合 PDF 完成。 */
    pendingOcrPages?: number;
    updatedAt: number;
    /** 列表读取时观察到的本地写入身份，用于安全删除。 */
    historyVersion?: string;
    /** 仅当原文件超过单文件缓存上限而跳过载荷存储时为 false；缺省表示已缓存原文件载荷。 */
    hasPayload?: boolean;
}
export interface DocumentHistoryRecord extends DocumentHistorySummary {
    /** 批注与原始文件同生命周期、同一事务保存；删除历史时一起清除。 */
    pdfAnnotations?: PdfAnnotation[];
    /** CSV/TSV 文件最后选择的源列号；缺省表示全部可译列。 */
    delimitedColumns?: readonly number[];
    bytes: Uint8Array;
    mimeType: string;
    translations: string[];
    /** 生成这些译文时的语言、服务与术语设置；恢复后据此判断设置是否已经改变。 */
    fingerprint: string;
    /** 用户确认重译后持续跳过旧译文缓存；旧记录和未开启的任务不保存该字段。 */
    bypassCache?: boolean;
    /** 解析结果的快照与产生它的解析版本：版本一致时刷新可以直接还原，不必重新解析文件。 */
    parsed?: unknown;
    parsedVersion?: number;
    /** 解析变化后无法安全套用的旧校订，只作为可复制资料保留，不计入当前译文或进度。 */
    retainedRevisions?: DocumentRetainedRevision[];
    /** 本地存储写入身份；旧记录未携带该字段。 */
    storageVersion?: string;
    /** 单调保存次序，用于淘汰排序，独立于展示时间。 */
    storageOrder?: number;
}
export interface DocumentRetainedRevision {source: string; translation: string; contextLabel?: string; kind?: 'source'; pageNumber?: number; blockNumber?: number;}
export type DocumentHistoryVersion = string | null;
export function documentHistoryVersion(record: DocumentHistoryRecord | null): DocumentHistoryVersion {
    return record ? typeof record.storageVersion === 'string' && record.storageVersion.startsWith('v:') ? record.storageVersion : 'legacy' : null;
}
export interface DocumentHistory {
    list(): Promise<DocumentHistorySummary[]>;
    listChecked(): Promise<{status: 'ok'; entries: DocumentHistorySummary[]} | {status: 'unavailable'}>;
    load(id: string): Promise<DocumentHistoryRecord | null>;
    /** 明确区分没有记录与读取不可用，供后续可能写回同一标识的导入使用。 */
    loadChecked(id: string): Promise<{status: 'ok'; record: DocumentHistoryRecord | null; version: string} | {status: 'unavailable'}>;
    save(record: DocumentHistoryRecord): Promise<boolean>;
    saveChecked(record: DocumentHistoryRecord, expected: DocumentHistoryVersion): Promise<{status: 'saved'; version: string; payloadSkipped?: boolean} | {status: 'conflict' | 'unavailable'}>;
    remove(id: string): Promise<boolean>;
    removeChecked(id: string, expected: string): Promise<{status: 'removed' | 'conflict' | 'unavailable'}>;
    loadArticleProgress(id: string): Promise<number | undefined>;
    saveArticleProgress(id: string, position: number): Promise<boolean>;
    clear(): Promise<boolean>;
}

function segmentSlot(segment: {id?: unknown}, index: number): number {
    return typeof segment.id === 'number' && Number.isInteger(segment.id) && segment.id >= 0 ? segment.id : index;
}

/**
 * 重新解析时只复用原文完全相同且位置明确的片段；重复原文不猜测出现次序，空译文也占据自己的已确认位置。
 * 没有原文快照的旧记录仅在解析版本已知且一致、片段总数一致时按索引恢复。
 */
function matchDocumentHistoryTranslations(
    record: Pick<DocumentHistoryRecord, 'parsed' | 'parsedVersion' | 'total' | 'translations'>,
    document: ParsedDocument,
    currentVersion: number,
    segmentOrigins?: readonly (number | undefined)[],
): {translations: string[]; consumed: Set<number>} {
    const consumed = new Set<number>();
    if (record.parsed === document && !segmentOrigins?.some(origin => origin !== undefined)) {
        const translations = document.segments.map((segment, index) => {
            consumed.add(index);
            const translation = record.translations[segmentSlot(segment, index)];
            return typeof translation === 'string' ? translation : '';
        });
        return {translations, consumed};
    }
    const snapshot = record.parsed && typeof record.parsed === 'object'
        ? record.parsed as {segments?: unknown} : undefined;
    const previous = Array.isArray(snapshot?.segments) ? snapshot.segments : [];
    const slots = new Map<number, string>();
    previous.forEach((segment: unknown, index: number) => {
        if (!segment || typeof segment !== 'object') return;
        const candidate = segment as {source?: unknown; id?: unknown};
        if (typeof candidate.source !== 'string') return;
        const slot = segmentSlot(candidate, index);
        slots.set(index, typeof record.translations[slot] === 'string' ? record.translations[slot] : '');
    });
    if (slots.size) {
        const origins = matchDocumentSourceLocators(documentSourceLocators(snapshot!), documentSourceLocators(document), segmentOrigins,
            Number.isInteger(currentVersion) && currentVersion >= 0 && record.parsedVersion === currentVersion);
        return {translations: origins.map(origin => {
            if (origin === undefined) return '';
            consumed.add(origin);
            // matcher 只返回已归一的旧槽索引；IndexedDB 快照是稳定的普通数据。
            return slots.get(origin)!;
        }), consumed};
    }
    const compatible = Number.isInteger(currentVersion) && currentVersion >= 0
        && record.parsedVersion === currentVersion && record.total === document.segments.length;
    const translations = document.segments.map((_segment, index) => {
        const translation = compatible ? record.translations[index] : undefined;
        return typeof translation === 'string' ? translation : '';
    });
    return {translations, consumed};
}

/** 对已存资料和本次未消费的旧校订统一校验、复制并去重，不丢弃有效原文或译文中的空白。 */
export function normalizeDocumentRetainedRevisions(values: readonly unknown[]): DocumentRetainedRevision[] {
    const retained: DocumentRetainedRevision[] = [];
    const seen = new Set<string>();
    for (const value of values) {
        if (!value || typeof value !== 'object') continue;
        const revision = value as Partial<DocumentRetainedRevision>;
        if (typeof revision.source !== 'string' || !revision.source.trim()
            || typeof revision.translation !== 'string' || revision.kind !== 'source' && !revision.translation.trim()) continue;
        const contextLabel = typeof revision.contextLabel === 'string' ? revision.contextLabel.trim() : '';
        const kind = revision.kind === 'source' ? 'source' as const : undefined;
        const located = Number.isSafeInteger(revision.pageNumber) && revision.pageNumber! > 0 && Number.isSafeInteger(revision.blockNumber) && revision.blockNumber! > 0;
        const key = JSON.stringify([revision.source, revision.translation, contextLabel, kind, located ? [revision.pageNumber, revision.blockNumber] : null]);
        if (seen.has(key)) continue;
        seen.add(key);
        retained.push({source: revision.source, translation: revision.translation, ...(contextLabel ? {contextLabel} : {}), ...(kind ? {kind} : {}),
            ...(located ? {pageNumber: revision.pageNumber, blockNumber: revision.blockNumber} : {})});
    }
    return retained;
}

/** 调用方先按文件身份选中历史记录；沿用安全匹配，并保留无法消费的独立旧校订供用户查看。 */
export function restoreDocumentHistoryRevisions(
    record: Pick<DocumentHistoryRecord, 'parsed' | 'parsedVersion' | 'total' | 'translations' | 'retainedRevisions' | 'pdfAnnotations'>,
    document: ParsedDocument,
    currentVersion: number,
    segmentOrigins?: readonly (number | undefined)[],
): {translations: string[]; retainedRevisions: DocumentRetainedRevision[]; pdfAnnotations?: PdfAnnotation[]} {
    const normalized = {...record, translations: Array.isArray(record.translations) ? record.translations : []};
    const {translations, consumed} = matchDocumentHistoryTranslations(normalized, document, currentVersion, segmentOrigins);
    const snapshot = record.parsed && typeof record.parsed === 'object' ? record.parsed as {segments?: unknown} : undefined;
    const previous = Array.isArray(snapshot?.segments) ? snapshot.segments : [];
    const unused = consumed.size === previous.length ? [] : previous.flatMap((value, index) => {
        if (consumed.has(index) || !value || typeof value !== 'object') return [];
        const segment = value as {id?: unknown; source?: unknown; contextLabel?: unknown};
        const slot = segmentSlot(segment, index);
        return [{source: segment.source, translation: normalized.translations[slot], contextLabel: segment.contextLabel}];
    });
    return {translations, retainedRevisions: normalizeDocumentRetainedRevisions([...(Array.isArray(record.retainedRevisions) ? record.retainedRevisions : []), ...unused]),
        ...(record.pdfAnnotations && document.binary?.kind === 'pdf' ? {pdfAnnotations: normalizePdfAnnotations(record.pdfAnnotations, document.binary.pages.length)} : {})};
}

export interface DocumentHistoryPdfOcrRestore {
    document: ParsedDocument;
    /** 本次恢复的 OCR 或几何迁移段所对应的旧片段数组位置；不得写入解析快照。 */
    segmentOrigins?: readonly (number | undefined)[];
}

/** 只比较不受字体 ascent/descent 修正影响的文字和几何，缺少逐字项证据时拒绝迁移。 */
function stablePdfLine(line: PdfDocumentLine): string | undefined {
    const key = (run: PdfDocumentRun) => run && typeof run.text === 'string' && run.text.trim()
        && [run.x, run.width, run.baseline, run.fontSize, run.y, run.height].every(value => typeof value === 'number' && Number.isFinite(value))
        && run.width > 0 && run.height > 0 && run.fontSize! > 0
        ? [run.text, run.x, run.width, run.baseline, run.fontSize, run.fontFamily] : undefined;
    const geometry = key(line);
    if (!geometry || !Array.isArray(line.runs) || !line.runs.length) return undefined;
    const runs = line.runs.map(key);
    return runs.every(Boolean) ? JSON.stringify([geometry, runs]) : undefined;
}

/**
 * 同一 PDF 的字体度量修正可能把相邻普通段落合法合并。只在旧块连续、全部行/run
 * 与新块逐项匹配且原文以单个空格精确相连时保留旧分段；不猜测断词、公式或表格。
 * 译文仍逐槽恢复，矩形和字形必须全部取自新解析，旧的错误 y/height 不能带回来。
 */
function restorePdfTextSplits(page: PdfDocumentPage, cached: PdfDocumentPage, oldSegments: readonly DocumentSegment[], freshSegments: readonly DocumentSegment[]): {page: PdfDocumentPage; origins: Array<number | undefined>} | undefined {
    const ordinary = (block: PdfDocumentBlock) => block?.kind === 'text' && !block.preserveSource && !block.cellBounds
        && Number.isInteger(block.segmentIndex) && block.segmentIndex >= 0 && Array.isArray(block.lines)
        && block.lines.length > 0 && block.lineCount === block.lines.length;
    const sameStyle = (old: PdfDocumentBlock, fresh: PdfDocumentBlock) => old.fontSize === fresh.fontSize
        && old.fontFamily === fresh.fontFamily && old.fontWeight === fresh.fontWeight && old.textAlign === fresh.textAlign && old.column === fresh.column;
    const signatures = new WeakMap<PdfDocumentLine, string | undefined>();
    const signature = (line: PdfDocumentLine) => {
        if (!line || typeof line !== 'object') return undefined;
        if (!signatures.has(line)) signatures.set(line, stablePdfLine(line));
        return signatures.get(line);
    };
    const starts = new Map<string, number[]>();
    cached.blocks.forEach((block, index) => {
        if (!ordinary(block)) return;
        const first = signature(block.lines![0]);
        if (first) {const indexes = starts.get(first) ?? []; indexes.push(index); starts.set(first, indexes);}
    });
    const claimed = new Set<number>();
    const origins: Array<number | undefined> = [];
    let changed = false;
    const blocks = page.blocks.flatMap(fresh => {
        const keep = () => {origins.push(undefined); return [fresh];};
        if (!ordinary(fresh) || freshSegments[fresh.segmentIndex]?.id !== fresh.segmentIndex) return keep();
        const keys = fresh.lines!.map(signature);
        if (!keys.every(Boolean) || fresh.lines!.some((line, index) => index > 0 && line.baseline! <= fresh.lines![index - 1].baseline!)) return keep();
        const matches: Array<Array<{block: PdfDocumentBlock; index: number; start: number}>> = [];
        for (const start of starts.get(keys[0]!) ?? []) {
            const parts: Array<{block: PdfDocumentBlock; index: number; start: number}> = [];
            let at = 0;
            for (let index = start; index < cached.blocks.length && at < keys.length; index += 1) {
                const block = cached.blocks[index];
                if (!ordinary(block) || claimed.has(index) || !sameStyle(block, fresh)
                    || oldSegments[block.segmentIndex]?.id !== block.segmentIndex
                    || block.lines!.length + at > keys.length
                    || block.lines!.some((line, offset) => signature(line) !== keys[at + offset])) break;
                parts.push({block, index, start: at});
                at += block.lines!.length;
            }
            if (at === keys.length && parts.length > 1 && new Set(parts.map(({block}) => block.segmentIndex)).size === parts.length
                && parts.map(({block}) => oldSegments[block.segmentIndex].source).join(' ') === freshSegments[fresh.segmentIndex].source) matches.push(parts);
        }
        if (matches.length !== 1) return keep();
        changed = true;
        return matches[0].map(({block, index, start}, part) => {
            claimed.add(index);
            origins.push(block.segmentIndex);
            const lines = fresh.lines!.slice(start, start + block.lines!.length);
            let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
            for (const line of lines) {x = Math.min(x, line.x); y = Math.min(y, line.y); right = Math.max(right, line.x + line.width); bottom = Math.max(bottom, line.y + line.height);}
            const leading = lines.slice(1).map((line, position) => line.baseline! - lines[position].baseline!).sort((a, b) => a - b);
            return {...fresh, x, y, width: right - x, height: bottom - y,
                lines, lineCount: lines.length, lineHeight: leading[Math.floor(leading.length / 2)] || lines[0].fontSize!,
                ...(fresh.readingOrder === undefined ? {} : {readingOrder: fresh.readingOrder + part / matches[0].length})};
        });
    });
    return changed ? {page: {...page, blocks}, origins} : undefined;
}

/** 同文件重解析时复用已识别扫描页，受限保留只因字体几何修正而合并的普通段落，重新编号全文。 */
export function restoreDocumentHistoryPdfOcr(
    record: Pick<DocumentHistoryRecord, 'parsed' | 'bytes'>,
    document: ParsedDocument,
): DocumentHistoryPdfOcrRestore {
    const binary = document.binary;
    if (binary?.kind !== 'pdf') return {document};
    const snapshot = record.parsed && typeof record.parsed === 'object'
        ? record.parsed as Partial<ParsedDocument> : undefined;
    const previous = snapshot?.binary;
    if (previous?.kind !== 'pdf' || !Array.isArray(previous.pages) || !Array.isArray(snapshot?.segments)) return {document};
    // 历史条目的原始字节与快照都必须属于当前文件，不能把另一份文件的识别框搬过来。
    if (!(record.bytes instanceof Uint8Array) || !(previous.bytes instanceof Uint8Array)
        || !bytesEqual(binary.bytes, record.bytes) || !bytesEqual(binary.bytes, previous.bytes)) return {document};
    const oldSegments = snapshot.segments;
    const previousPagesByNumber = new Map<number, PdfDocumentPage>();
    for (const candidate of previous.pages) {
        if (candidate && typeof candidate === 'object' && !previousPagesByNumber.has(candidate.pageNumber)) {
            previousPagesByNumber.set(candidate.pageNumber, candidate);
        }
    }
    const restored = binary.pages.map(page => {
        if (![page.width, page.height].every(value => Number.isFinite(value) && value > 0)) return undefined;
        const cached = previousPagesByNumber.get(page.pageNumber);
        if (!cached || cached.width !== page.width || cached.height !== page.height
            || (cached.sourceRotation ?? cached.rotation ?? 0) !== (page.rotation ?? page.sourceRotation ?? 0)
            || !Array.isArray(cached.blocks) || !cached.blocks.every(block => block && typeof block === 'object'
                && Number.isInteger(block.segmentIndex) && (block.segmentIndex < 0 || typeof oldSegments[block.segmentIndex]?.source === 'string'))) return undefined;
        if (page.scanned || cached.ocrRecognized) return cached.scanned === false && cached.blocks.length > 0
            ? {page: cached, origins: cached.blocks.map(block => block.segmentIndex >= 0 ? block.segmentIndex : undefined)} : undefined;
        return cached.scanned ? undefined : restorePdfTextSplits(page, cached, oldSegments, document.segments);
    });
    if (!restored.some(Boolean)) return {document};
    const segments: DocumentSegment[] = [];
    const segmentOrigins: Array<number | undefined> = [];
    const pages = binary.pages.map((page, index) => {
        const selected = restored[index]?.page ?? page;
        const segmentIndexes: number[] = [];
        const blocks = selected.blocks.map((block, blockIndex) => {
            if (block.segmentIndex < 0) return block;
            const origin = restored[index]?.origins[blockIndex];
            const source = origin === undefined ? document.segments[block.segmentIndex] : oldSegments[origin];
            const id = segments.length;
            segments.push({...source, id});
            segmentOrigins.push(origin);
            segmentIndexes.push(id);
            return {...block, segmentIndex: id};
        });
        return {...selected, blocks, segmentIndexes};
    });
    return {document: {...document, segments, binary: {...binary, pages}}, segmentOrigins};
}

/** 文件名可以重复，内容摘要不会；同一份文件再次打开时接着上次的译文继续。 */
export async function documentHistoryId(bytes: Uint8Array, subtle: Pick<SubtleCrypto, 'digest'> | undefined = globalThis.crypto?.subtle): Promise<string> {
    if (!subtle) return '';
    try {
        const digest = new Uint8Array(await subtle.digest('SHA-256', asArrayBufferBytes(bytes)));
        return Array.from(digest.slice(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
    } catch {return '';}
}

function historyOrder(record: DocumentHistoryRecord): number {
    if (record.storageOrder !== undefined && (!Number.isSafeInteger(record.storageOrder) || record.storageOrder <= 0)) throw new Error('Invalid history order');
    return record.storageOrder ?? 0;
}

function countPendingOcrPages(parsed: unknown): number {
    const binary = (parsed as Partial<ParsedDocument> | undefined)?.binary;
    return binary?.kind === 'pdf' && Array.isArray(binary.pages)
        ? binary.pages.filter(page => page?.scanned === true || page?.scanned === false && Array.isArray(page.blocks) && page.blocks.length === 0).length : 0;
}

function summary(record: StoredDocumentHistoryRecord): DocumentHistorySummary {
    const {id, name, format, size, sourceUrl, total, completed, updatedAt} = record;
    const pendingOcrPages = typeof record.pendingOcrPages === 'number' ? record.pendingOcrPages : countPendingOcrPages(record.parsed);
    return {id, name, format, size, ...(sourceUrl ? {sourceUrl} : {}), total, completed, updatedAt,
        ...(pendingOcrPages ? {pendingOcrPages} : {}),
        ...(record.hasPayload === false ? {hasPayload: false} : {})};
}

type StoredDocumentHistoryRecord = Omit<DocumentHistoryRecord, 'bytes' | 'translations'> & {
    bytes?: Uint8Array;
    translations?: string[];
    parsedBinaryShared?: boolean;
    payloadBytes?: number;
    chunkCount?: number;
    translationLength?: number;
};

interface StoredRawBytesRecord {
    id: string;
    bytes: Uint8Array;
}

interface StoredParsedSnapshotRecord {
    id: string;
    parsed?: unknown;
    parsedVersion?: number;
    parsedBinaryShared?: boolean;
    parsedXmlStripped?: boolean;
}

interface StoredTranslationChunkRecord {
    docId: string;
    chunkIndex: number;
    items: string[];
}

interface CachedHistoryEntry {
    bytes: Uint8Array;
    parsed: unknown;
    parsedVersion: number | undefined;
    version: string;
    hasPayload: boolean;
    payloadBytes: number;
    chunks: string[][];
    translationLength: number;
}

function hasIdbKeyRange(): boolean {
    return typeof IDBKeyRange === 'function';
}

function readDocChunks(
    chunksStore: IDBObjectStore,
    docId: string,
): IDBRequest<StoredTranslationChunkRecord[]> {
    if (hasIdbKeyRange()) {
        return chunksStore.getAll(IDBKeyRange.bound([docId, 0], [docId, Number.MAX_SAFE_INTEGER])) as IDBRequest<StoredTranslationChunkRecord[]>;
    }
    const synthetic = {result: [] as StoredTranslationChunkRecord[], onsuccess: null as (() => void) | null, onerror: null as (() => void) | null, error: null as DOMException | null};
    const cursorRequest = chunksStore.openCursor();
    cursorRequest.onerror = () => {
        synthetic.error = cursorRequest.error;
        synthetic.onerror?.();
    };
    cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
            synthetic.onsuccess?.();
            return;
        }
        const entry = cursor.value as StoredTranslationChunkRecord;
        if (entry?.docId === docId) synthetic.result.push(entry);
        cursor.continue();
    };
    return synthetic as unknown as IDBRequest<StoredTranslationChunkRecord[]>;
}

function deleteDocChunks(chunksStore: IDBObjectStore, docId: string, startChunk = 0): void {
    if (hasIdbKeyRange()) {
        chunksStore.delete(IDBKeyRange.bound([docId, startChunk], [docId, Number.MAX_SAFE_INTEGER]));
        return;
    }
    const cursorRequest = chunksStore.openKeyCursor();
    cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        const key = cursor.key;
        if (Array.isArray(key) && key[0] === docId && typeof key[1] === 'number' && key[1] >= startChunk) {
            chunksStore.delete(key);
        }
        cursor.continue();
    };
}

function splitTranslationsIntoChunks(translations: readonly string[]): string[][] {
    if (translations.length === 0) return [];
    const chunks: string[][] = [];
    for (let offset = 0; offset < translations.length; offset += TRANSLATION_CHUNK_SIZE) {
        chunks.push(translations.slice(offset, offset + TRANSLATION_CHUNK_SIZE));
    }
    return chunks;
}

function chunksEqual(left: readonly string[] | undefined, right: readonly string[]): boolean {
    if (!left || left.length !== right.length) return false;
    for (let index = 0; index < right.length; index += 1) {
        if (left[index] !== right[index]) return false;
    }
    return true;
}

function diffTranslationChunks(
    translations: readonly string[],
    previousChunks: readonly string[][] | null,
): {nextChunks: string[][]; dirty: Array<{chunkIndex: number; items: string[]}>; deletedIndices: number[]} {
    const nextChunks = splitTranslationsIntoChunks(translations);
    const dirty: Array<{chunkIndex: number; items: string[]}> = [];
    for (let chunkIndex = 0; chunkIndex < nextChunks.length; chunkIndex += 1) {
        const items = nextChunks[chunkIndex]!;
        if (!previousChunks || !chunksEqual(previousChunks[chunkIndex], items)) {
            dirty.push({chunkIndex, items});
        }
    }
    const deletedIndices: number[] = [];
    if (previousChunks) {
        for (let chunkIndex = nextChunks.length; chunkIndex < previousChunks.length; chunkIndex += 1) {
            deletedIndices.push(chunkIndex);
        }
    }
    return {nextChunks, dirty, deletedIndices};
}

function reassembleTranslationChunks(
    chunks: readonly StoredTranslationChunkRecord[],
    translationLength?: number,
): string[] {
    const sorted = [...chunks].sort((left, right) => left.chunkIndex - right.chunkIndex);
    const computedLength = sorted.reduce(
        (max, chunk) => Math.max(max, chunk.chunkIndex * TRANSLATION_CHUNK_SIZE + chunk.items.length),
        0,
    );
    const targetLength = Math.max(typeof translationLength === 'number' ? translationLength : 0, computedLength);
    const output = new Array<string>(targetLength).fill('');
    for (const chunk of sorted) {
        const base = chunk.chunkIndex * TRANSLATION_CHUNK_SIZE;
        for (let offset = 0; offset < chunk.items.length; offset += 1) {
            output[base + offset] = chunk.items[offset]!;
        }
    }
    return output;
}

/** 与 record.bytes 一致的解析二进制字节只在 rawBytes 存一份，写入快照时用空视图占位，不改写调用方内存对象。 */
function stripStoredParsedBinaryBytes(parsed: unknown, bytes: Uint8Array): {parsed: unknown; shared: boolean} {
    const binary = (parsed as {binary?: unknown} | null)?.binary;
    if (!binary || typeof binary !== 'object') return {parsed, shared: false};
    const binaryRecord = binary as {bytes?: unknown};
    if (!(binaryRecord.bytes instanceof Uint8Array) || !bytesEqual(binaryRecord.bytes, bytes)) {
        return {parsed, shared: false};
    }
    return {parsed: {...(parsed as Record<string, unknown>), binary: {...binaryRecord, bytes: EMPTY_BYTES}}, shared: true};
}

function isZipBackedKind(kind: string | undefined): kind is 'docx' | 'epub' | 'pptx' | 'xlsx' {
    return kind === 'docx' || kind === 'epub' || kind === 'pptx' || kind === 'xlsx';
}

type ZipIndexReader = (input: Uint8Array) => {canSplice: boolean; filePathSet: ReadonlySet<string>} | null | undefined;

/** 对于可直接从原始 ZIP bytes 重建 XML 的 Office/ePub 文档，持久化快照不再重复保存完整未压缩 XML 字符串。 */
function stripZipBackedXmlSources(
    parsed: unknown,
    bytes: Uint8Array,
    getZipIndex?: ZipIndexReader,
): {parsed: unknown; xmlStripped: boolean} {
    const binary = (parsed as Partial<ParsedDocument> | null)?.binary;
    if (!binary || (binary.kind !== 'docx' && binary.kind !== 'epub' && binary.kind !== 'pptx' && binary.kind !== 'xlsx') || !getZipIndex) {
        return {parsed, xmlStripped: false};
    }
    const index = getZipIndex(bytes);
    if (!index || !index.canSplice) return {parsed, xmlStripped: false};
    const hasAll = (paths: readonly string[]) => paths.every(path => index.filePathSet.has(path));
    const snapshot = parsed as Partial<ParsedDocument>;
    if (binary.kind === 'docx' || binary.kind === 'pptx') {
        if (!hasAll(binary.parts.map(part => part.path))) return {parsed, xmlStripped: false};
        return {
            parsed: {...snapshot, binary: {...binary, parts: binary.parts.map(part => ({...part, source: ''}))}},
            xmlStripped: true,
        };
    }
    if (binary.kind === 'epub') {
        if (!hasAll(binary.chapters.map(chapter => chapter.path))) return {parsed, xmlStripped: false};
        return {
            parsed: {...snapshot, binary: {...binary, chapters: binary.chapters.map(chapter => ({...chapter, source: ''}))}},
            xmlStripped: true,
        };
    }
    if ((binary.sharedStringsPath && !index.filePathSet.has(binary.sharedStringsPath))
        || !hasAll(binary.sheets.map(sheet => sheet.path))) {
        return {parsed, xmlStripped: false};
    }
    const {sharedStringsSource: _dropped, ...restBinary} = binary;
    return {
        parsed: {
            ...snapshot,
            binary: {
                ...restBinary,
                sheets: binary.sheets.map(sheet => ({...sheet, source: ''})),
            },
        },
        xmlStripped: true,
    };
}

async function rehydrateZipBackedXmlSources(
    record: DocumentHistoryRecord,
    signal?: AbortSignal,
): Promise<DocumentHistoryRecord> {
    const parsed = record.parsed as Partial<ParsedDocument>;
    const binary = parsed.binary as Extract<NonNullable<ParsedDocument['binary']>, {kind: 'docx' | 'epub' | 'pptx' | 'xlsx'}>;
    const label = binary.kind === 'docx' ? 'DOCX' : binary.kind === 'epub' ? 'ePub' : binary.kind === 'pptx' ? 'PPTX' : 'XLSX';
    const {openArchiveReader} = await import('./archive');
    const reader = await openArchiveReader(record.bytes, label, signal);
    const readRequiredText = async (path: string): Promise<string> => {
        const text = await reader.readText(path, signal);
        if (text === null) {
            throw new Error(`${label} 归档缺少条目：${path}`);
        }
        return text;
    };
    if (binary.kind === 'docx' || binary.kind === 'pptx') {
        const parts = await Promise.all(binary.parts.map(async part => ({
            ...part,
            source: await readRequiredText(part.path),
        })));
        return {...record, parsed: {...parsed, binary: {...binary, parts}}};
    }
    if (binary.kind === 'epub') {
        const chapters = await Promise.all(binary.chapters.map(async chapter => ({
            ...chapter,
            source: await readRequiredText(chapter.path),
        })));
        return {...record, parsed: {...parsed, binary: {...binary, chapters}}};
    }
    const sheets = await Promise.all(binary.sheets.map(async sheet => ({
        ...sheet,
        source: await readRequiredText(sheet.path),
    })));
    const sharedStringsSource = binary.sharedStringsPath
        ? await readRequiredText(binary.sharedStringsPath)
        : undefined;
    return {
        ...record,
        parsed: {
            ...parsed,
            binary: {
                ...binary,
                sheets,
                ...(sharedStringsSource !== undefined ? {sharedStringsSource} : {}),
            },
        },
    };
}

function buildParsedSnapshotRecord(
    id: string,
    rawParsed: unknown,
    bytes: Uint8Array,
    parsedVersion: number | undefined,
    getZipIndex?: ZipIndexReader,
): StoredParsedSnapshotRecord | null {
    if (rawParsed === undefined && parsedVersion === undefined) return null;
    const {parsed: strippedBinary, shared} = stripStoredParsedBinaryBytes(rawParsed, bytes);
    const {parsed, xmlStripped} = stripZipBackedXmlSources(strippedBinary, bytes, getZipIndex);
    return {
        id,
        ...(parsed !== undefined ? {parsed} : {}),
        ...(parsedVersion !== undefined ? {parsedVersion} : {}),
        ...(shared ? {parsedBinaryShared: true} : {}),
        ...(xmlStripped ? {parsedXmlStripped: true} : {}),
    };
}

async function buildParsedSnapshotRecordAsync(
    id: string,
    rawParsed: unknown,
    bytes: Uint8Array,
    parsedVersion: number | undefined,
): Promise<StoredParsedSnapshotRecord | null> {
    const kind = (rawParsed as Partial<ParsedDocument> | null)?.binary?.kind;
    if (isZipBackedKind(kind)) {
        const {getParsedZipIndex} = await import('./archive');
        return buildParsedSnapshotRecord(id, rawParsed, bytes, parsedVersion, getParsedZipIndex);
    }
    return buildParsedSnapshotRecord(id, rawParsed, bytes, parsedVersion);
}

function prepareMetaForStorage(
    record: DocumentHistoryRecord,
    storageVersion: string,
    payloadSkipped: boolean,
    chunkCount: number,
): {meta: StoredDocumentHistoryRecord; payloadBytes: number} {
    const {
        bypassCache,
        bytes,
        parsed: rawParsed,
        parsedVersion,
        translations,
        pendingOcrPages: _ignoredPendingOcr,
        hasPayload: _ignoredHasPayload,
        ...rest
    } = record;
    const {
        parsedBinaryShared: _ignoredShared,
        payloadBytes: _ignoredPayloadBytes,
        chunkCount: _ignoredChunkCount,
        translationLength: _ignoredTranslationLength,
        ...metaFields
    } = rest as StoredDocumentHistoryRecord;
    const pendingOcrPages = countPendingOcrPages(rawParsed);
    const payloadBytes = payloadSkipped ? 0 : bytes.byteLength;
    const meta: StoredDocumentHistoryRecord = {
        ...metaFields,
        ...(pendingOcrPages ? {pendingOcrPages} : {}),
        ...(bypassCache === true ? {bypassCache: true} : {}),
        ...(parsedVersion !== undefined ? {parsedVersion} : {}),
        storageVersion,
        payloadBytes,
        hasPayload: !payloadSkipped,
        chunkCount,
        translationLength: translations.length,
        retainedRevisions: normalizeDocumentRetainedRevisions(Array.isArray(record.retainedRevisions) ? record.retainedRevisions : []),
    };
    return {meta, payloadBytes};
}

function storedPayloadBytes(record: StoredDocumentHistoryRecord): number {
    if (typeof record.payloadBytes === 'number') {
        if (!Number.isSafeInteger(record.payloadBytes) || record.payloadBytes < 0) throw new Error('Invalid history payload size');
        return record.payloadBytes;
    }
    if (record.hasPayload === false) return 0;
    return record.bytes!.byteLength;
}

/** 兼容旧版内联记录与 v4 四表载荷；不把字符串、数字或其它 truthy 值当作用户确认的重译策略，并恢复共享的解析二进制视图。 */
function hydrateDocumentHistoryRecord(
    record: StoredDocumentHistoryRecord,
    rawBytes: StoredRawBytesRecord | null,
    parsedSnapshot: StoredParsedSnapshotRecord | null,
    chunks: readonly StoredTranslationChunkRecord[],
): {record: DocumentHistoryRecord; xmlStripped: boolean} {
    const {
        bypassCache,
        parsedBinaryShared: inlineShared,
        payloadBytes: _ignoredPayloadBytes,
        chunkCount: _ignoredChunkCount,
        translationLength,
        translations: inlineTranslations,
        hasPayload,
        ...snapshot
    } = record;
    const bytes = rawBytes?.bytes ?? snapshot.bytes ?? EMPTY_BYTES;
    const parsed = parsedSnapshot ? parsedSnapshot.parsed : snapshot.parsed;
    const parsedVersion = parsedSnapshot?.parsedVersion ?? snapshot.parsedVersion;
    const shared = parsedSnapshot ? parsedSnapshot.parsedBinaryShared === true : inlineShared === true;
    const xmlStripped = parsedSnapshot?.parsedXmlStripped === true;
    const translations = chunks.length > 0
        ? reassembleTranslationChunks(chunks, translationLength)
        : (Array.isArray(inlineTranslations) ? inlineTranslations : []);
    const hydrated: DocumentHistoryRecord = {
        ...snapshot,
        bytes,
        translations,
        ...(parsed !== undefined ? {parsed} : {}),
        ...(parsedVersion !== undefined ? {parsedVersion} : {}),
        ...(hasPayload === false ? {hasPayload: false} : {}),
    };
    if (shared && hydrated.parsed && typeof hydrated.parsed === 'object') {
        const parsedRecord = hydrated.parsed as {binary?: unknown};
        if (parsedRecord.binary && typeof parsedRecord.binary === 'object') {
            hydrated.parsed = {...parsedRecord, binary: {...parsedRecord.binary, bytes: hydrated.bytes}};
        }
    }
    return {
        record: bypassCache === true ? {...hydrated, bypassCache: true} : hydrated,
        xmlStripped,
    };
}

/** 将 v1/v2 内联记录或 v3 payloads 拆表记录无损迁移至 v4 四表结构（保留译文、OCR 快照与批注）。 */
function migrateLegacyDatabaseToV4(db: IDBDatabase, transaction: IDBTransaction, oldVersion: number): void {
    const rawBytesStore = transaction.objectStore(RAW_BYTES);
    const parsedStore = transaction.objectStore(PARSED_SNAPSHOTS);
    const chunkStore = transaction.objectStore(TRANSLATION_CHUNKS);
    const docsStore = transaction.objectStore(STORE);

    if (db.objectStoreNames.contains(LEGACY_PAYLOADS)) {
        const legacyCursor = transaction.objectStore(LEGACY_PAYLOADS).openCursor();
        legacyCursor.onsuccess = () => {
            const current = legacyCursor.result;
            if (!current) {
                db.deleteObjectStore(LEGACY_PAYLOADS);
                return;
            }
            const payload = current.value as {id: string; bytes?: unknown; parsed?: unknown; parsedVersion?: number; parsedBinaryShared?: boolean};
            if (payload.bytes instanceof Uint8Array) {
                rawBytesStore.put({id: payload.id, bytes: payload.bytes});
            }
            if (payload.parsed !== undefined || payload.parsedVersion !== undefined) {
                parsedStore.put({
                    id: payload.id,
                    ...(payload.parsed !== undefined ? {parsed: payload.parsed} : {}),
                    ...(payload.parsedVersion !== undefined ? {parsedVersion: payload.parsedVersion} : {}),
                    ...(payload.parsedBinaryShared === true ? {parsedBinaryShared: true} : {}),
                });
            }
            current.continue();
        };
    }

    if (oldVersion > 0 && oldVersion < DATABASE_VERSION) {
        const docCursor = docsStore.openCursor();
        docCursor.onsuccess = () => {
            const current = docCursor.result;
            if (!current) return;
            const value = current.value as StoredDocumentHistoryRecord;
            const {translations, bytes, parsed, parsedBinaryShared, ...rest} = value;
            if (Array.isArray(translations) || bytes !== undefined || parsed !== undefined || parsedBinaryShared !== undefined) {
                let chunkCount = rest.chunkCount ?? 0;
                let translationLength = rest.translationLength ?? 0;
                if (Array.isArray(translations)) {
                    const chunks = splitTranslationsIntoChunks(translations);
                    chunkCount = chunks.length;
                    translationLength = translations.length;
                    chunks.forEach((items, chunkIndex) => {
                        chunkStore.put({docId: value.id, chunkIndex, items});
                    });
                }
                let payloadBytes = rest.payloadBytes;
                if (bytes instanceof Uint8Array) {
                    if (rest.hasPayload !== false) {
                        rawBytesStore.put({id: value.id, bytes});
                        payloadBytes ??= bytes.byteLength;
                        if (parsed !== undefined) {
                            parsedStore.put(buildParsedSnapshotRecord(value.id, parsed, bytes, rest.parsedVersion)!);
                        }
                    } else {
                        payloadBytes = 0;
                    }
                } else if (parsed !== undefined && rest.hasPayload !== false) {
                    parsedStore.put({
                        id: value.id,
                        parsed,
                        ...(rest.parsedVersion !== undefined ? {parsedVersion: rest.parsedVersion} : {}),
                        ...(parsedBinaryShared === true ? {parsedBinaryShared: true} : {}),
                    });
                }
                current.update({
                    ...rest,
                    chunkCount,
                    translationLength,
                    ...(payloadBytes !== undefined ? {payloadBytes} : {}),
                } satisfies StoredDocumentHistoryRecord);
            }
            current.continue();
        };
    }
}

export function createDocumentHistory(
    factory: IDBFactory | undefined = globalThis.indexedDB,
    timeoutMs = 3000,
    limits: DocumentHistoryLimits = {},
): DocumentHistory {
    const maxEntries = limits.maxEntries ?? DOCUMENT_HISTORY_MAX_ENTRIES;
    const maxBytes = limits.maxBytes ?? DOCUMENT_HISTORY_MAX_BYTES;
    const maxSingleFileBytes = limits.maxSingleFileBytes ?? DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES;
    let opening: Promise<IDBDatabase> | undefined;
    let connection: IDBDatabase | undefined;
    let openingGeneration = 0;
    const openingOwners = new WeakMap<AbortSignal, number>();
    const cachedEntries = new Map<string, CachedHistoryEntry>();
    const releaseOpening = () => {
        openingGeneration++;
        opening = undefined;
        connection?.close();
        connection = undefined;
    };
    const open = (signal: AbortSignal) => {
        signal.throwIfAborted();
        if (opening) {openingOwners.set(signal, openingGeneration); return opening;}
        const generation = ++openingGeneration;
        openingOwners.set(signal, generation);
        return opening = new Promise<IDBDatabase>((resolve, reject) => {
            const opened = factory!.open(DATABASE, DATABASE_VERSION);
            opened.onupgradeneeded = (event) => {
                if (generation !== openingGeneration || signal.aborted) {opened.transaction!.abort(); return;}
                const db = opened.result;
                if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, {keyPath: 'id'});
                if (!db.objectStoreNames.contains(META)) {
                    const meta = db.createObjectStore(META, {keyPath: 'key'});
                    meta.put({key: GENERATION, value: `g:${globalThis.crypto.randomUUID()}`});
                    meta.put({key: SEQUENCE, value: 0});
                }
                if (!db.objectStoreNames.contains(RAW_BYTES)) db.createObjectStore(RAW_BYTES, {keyPath: 'id'});
                if (!db.objectStoreNames.contains(PARSED_SNAPSHOTS)) db.createObjectStore(PARSED_SNAPSHOTS, {keyPath: 'id'});
                if (!db.objectStoreNames.contains(TRANSLATION_CHUNKS)) db.createObjectStore(TRANSLATION_CHUNKS, {keyPath: ['docId', 'chunkIndex']});
                migrateLegacyDatabaseToV4(db, opened.transaction!, event?.oldVersion ?? 0);
            };
            opened.onsuccess = () => {
                const database = opened.result;
                if (generation !== openingGeneration) {
                    database.close();
                    reject(new Error('文档历史数据库打开请求已失效'));
                    return;
                }
                connection = database;
                // 其他标签页要升级或删除这个库时主动让出连接，下次使用再重新打开。
                database.onversionchange = () => {if (generation === openingGeneration) releaseOpening(); else database.close();};
                resolve(database);
            };
            opened.onerror = () => reject(opened.error);
            opened.onblocked = () => reject(new Error('blocked'));
        }).catch(error => {if (generation === openingGeneration) releaseOpening(); throw error;});
    };
    const readStore = async (signal: AbortSignal) => {
        const database = await open(signal);
        signal.throwIfAborted();
        return database.transaction(STORE, 'readonly').objectStore(STORE);
    };
    /** 撤销资格贯穿数据库打开等待与真实事务；请求成功还不代表事务已经提交。 */
    const writeTransaction = async (signal: AbortSignal, stores: string[], enqueue: (transaction: IDBTransaction) => void): Promise<void> => {
        const database = await open(signal);
        signal.throwIfAborted();
        const transaction = database.transaction(stores, 'readwrite');
        const settled = new Promise<void>((resolve, reject) => {
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
        });
        const abort = () => {
            try {transaction.abort();} catch { /* 已提交事务无法撤销，也不会在稍后覆盖新写入。 */ }
        };
        signal.addEventListener('abort', abort, {once: true});
        try {
            try {enqueue(transaction);} catch {abort();}
            await settled;
        } finally {signal.removeEventListener('abort', abort);}
    };
    const writeAll = (
        signal: AbortSignal,
        enqueue: (
            target: IDBObjectStore,
            meta: IDBObjectStore,
            rawBytes: IDBObjectStore,
            parsedSnapshots: IDBObjectStore,
            chunks: IDBObjectStore,
        ) => void,
    ): Promise<void> =>
        writeTransaction(signal, [STORE, META, RAW_BYTES, PARSED_SNAPSHOTS, TRANSLATION_CHUNKS], transaction => enqueue(
            transaction.objectStore(STORE),
            transaction.objectStore(META),
            transaction.objectStore(RAW_BYTES),
            transaction.objectStore(PARSED_SNAPSHOTS),
            transaction.objectStore(TRANSLATION_CHUNKS),
        ));
    const writeMeta = (signal: AbortSignal, enqueue: (target: IDBObjectStore, meta: IDBObjectStore) => void): Promise<void> =>
        writeTransaction(signal, [STORE, META], transaction => enqueue(transaction.objectStore(STORE), transaction.objectStore(META)));
    const readTransaction = async <T>(signal: AbortSignal, stores: string[], run: (transaction: IDBTransaction, fail: (error: unknown) => void) => () => T): Promise<T> => {
        const database = await open(signal);
        signal.throwIfAborted();
        return new Promise<T>((resolve, reject) => {
            const transaction = database.transaction(stores, 'readonly');
            const fail = (error: unknown) => {
                signal.removeEventListener('abort', abort);
                reject(error);
            };
            const abort = () => {
                try {transaction.abort();} catch { /* 已完成事务无需撤销。 */ }
            };
            const finish = run(transaction, fail);
            signal.addEventListener('abort', abort, {once: true});
            transaction.oncomplete = () => {
                signal.removeEventListener('abort', abort);
                try {resolve(finish());} catch (error) {reject(error);}
            };
            transaction.onabort = () => fail(transaction.error);
        });
    };
    /** 历史记录是锦上添花：任何存储错误都退化为默认值，绝不打断文档流程。 */
    const guarded = async <T>(fallback: T, work: (signal: AbortSignal) => Promise<T>, effectiveTimeoutMs = timeoutMs): Promise<T> => {
        if (!factory) return fallback;
        // 被其他标签页占用的数据库可能迟迟不响应；超过时限同样按“没有记录”处理，不能卡住打开文件。
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<T>(resolve => {timer = setTimeout(() => {
            const generation = openingOwners.get(controller.signal);
            controller.abort();
            if (generation === openingGeneration) releaseOpening();
            resolve(fallback);
        }, effectiveTimeoutMs);});
        const result = await Promise.race([work(controller.signal).catch(() => fallback), expired]);
        clearTimeout(timer);
        return result;
    };
    const payloadWriteTimeout = (payloadBytes: number) => timeoutMs >= 1000 && payloadBytes >= LARGE_PAYLOAD_TIMEOUT_THRESHOLD
        ? Math.min(LARGE_PAYLOAD_MAX_TIMEOUT_MS, timeoutMs + Math.ceil(payloadBytes / LARGE_PAYLOAD_TIMEOUT_THRESHOLD) * 1000)
        : timeoutMs;
    const all = async (signal: AbortSignal): Promise<Array<{summary: DocumentHistorySummary; bytes: number; order: number; version: DocumentHistoryVersion}>> => {
        const target = await readStore(signal);
        return new Promise((resolve, reject) => {
            const entries: Array<{summary: DocumentHistorySummary; bytes: number; order: number; version: DocumentHistoryVersion}> = [];
            let finished = false;
            target.transaction.oncomplete = () => finished ? resolve(entries.sort((left, right) => right.order - left.order || right.summary.updatedAt - left.summary.updatedAt)) : reject(new Error('Incomplete history scan'));
            target.transaction.onabort = () => reject(target.transaction.error);
            const cursor = target.openCursor();
            cursor.onerror = () => reject(cursor.error);
            cursor.onsuccess = () => {
                try {
                    signal.throwIfAborted();
                    const current = cursor.result;
                    if (!current) {finished = true; return;}
                    const value = current.value as StoredDocumentHistoryRecord;
                    entries.push({summary: summary(value), bytes: storedPayloadBytes(value), order: historyOrder(value as DocumentHistoryRecord), version: documentHistoryVersion(value as DocumentHistoryRecord)});
                    current.continue();
                } catch (error) {reject(error);}
            };
        });
    };
    // 保存、限额计算、淘汰及删除世代推进必须在同一事务完成。
    const deleteEntry = (
        target: IDBObjectStore,
        meta: IDBObjectStore,
        rawBytes: IDBObjectStore,
        parsedSnapshots: IDBObjectStore,
        chunks: IDBObjectStore,
        id: string,
    ) => {
        target.delete(id);
        rawBytes.delete(id);
        parsedSnapshots.delete(id);
        deleteDocChunks(chunks, id);
        meta.delete(ARTICLE_PROGRESS_PREFIX + id);
        cachedEntries.delete(id);
    };
    const enforceLimit = (
        target: IDBObjectStore,
        meta: IDBObjectStore,
        rawBytes: IDBObjectStore,
        parsedSnapshots: IDBObjectStore,
        chunks: IDBObjectStore,
        protectedId: string,
        signal: AbortSignal,
    ) => {
        const entries: Array<{id: string; updatedAt: number; order: number; bytes: number}> = [];
        const cursor = target.openCursor();
        cursor.onsuccess = () => {
            try {
                signal.throwIfAborted();
                const current = cursor.result;
                if (current) {
                    const value = current.value as StoredDocumentHistoryRecord;
                    entries.push({id: value.id, updatedAt: value.updatedAt, order: historyOrder(value as DocumentHistoryRecord), bytes: storedPayloadBytes(value)});
                    current.continue(); return;
                }
                entries.sort((a, b) => Number(b.id === protectedId) - Number(a.id === protectedId) || b.order - a.order || b.updatedAt - a.updatedAt);
                let bytes = 0, removed = false;
                for (const [index, entry] of entries.entries()) {
                    bytes += entry.bytes;
                    if (index >= maxEntries || bytes > maxBytes) {
                        deleteEntry(target, meta, rawBytes, parsedSnapshots, chunks, entry.id);
                        removed = true;
                    }
                }
                if (removed) meta.put({key: GENERATION, value: `g:${globalThis.crypto.randomUUID()}`});
            } catch {target.transaction.abort();}
        };
    };
    // 序列与记录写入同事务提交，不受系统时间回拨影响；旧记录保持原来的时间排序。
    const nextOrder = (target: IDBObjectStore, meta: IDBObjectStore, done: (order: number) => void) => {
        const request = meta.get(SEQUENCE);
        request.onsuccess = () => {
            try {
                const previous = request.result?.value;
                if (!Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid history sequence');
                const order = previous + 1;
                meta.put({key: SEQUENCE, value: order});
                done(order);
            } catch {target.transaction.abort();}
        };
    };
    const readVersion = (target: IDBObjectStore, meta: IDBObjectStore, id: string, done: (record: StoredDocumentHistoryRecord | null, version: string) => void) => {
        const recordRequest = target.get(id), generationRequest = meta.get(GENERATION);
        let pending = 2;
        const complete = () => {
            if (--pending) return;
            try {
                const generation = generationRequest.result?.value;
                if (typeof generation !== 'string' || !generation.startsWith('g:')) throw new Error('Invalid history generation');
                let record = (recordRequest.result as StoredDocumentHistoryRecord | undefined) ?? null;
                if (record && documentHistoryVersion(record as DocumentHistoryRecord) === 'legacy') {
                    record = {...record, storageVersion: `v:${globalThis.crypto.randomUUID()}`};
                    target.put(record);
                }
                done(record, record ? record.storageVersion! : generation);
            } catch {target.transaction.abort();}
        };
        recordRequest.onsuccess = complete;
        generationRequest.onsuccess = complete;
    };
    const cacheEntryFromRecord = (record: DocumentHistoryRecord, version: string, hasPayload: boolean, chunks: string[][]) => {
        cachedEntries.set(record.id, {
            bytes: record.bytes,
            parsed: record.parsed,
            parsedVersion: record.parsedVersion,
            version,
            hasPayload,
            payloadBytes: hasPayload ? record.bytes.byteLength : 0,
            chunks,
            translationLength: record.translations.length,
        });
    };
    const applyChunkDiff = (
        chunksStore: IDBObjectStore,
        docId: string,
        dirty: readonly {chunkIndex: number; items: string[]}[],
        deletedIndices: readonly number[],
    ) => {
        for (const chunk of dirty) {
            chunksStore.put({docId, chunkIndex: chunk.chunkIndex, items: chunk.items});
        }
        for (const chunkIndex of deletedIndices) {
            chunksStore.delete([docId, chunkIndex]);
        }
    };
    const loadChecked: DocumentHistory['loadChecked'] = id => guarded<Awaited<ReturnType<DocumentHistory['loadChecked']>>>({status: 'unavailable'}, async signal => {
        const snapshot = await readTransaction<{
            record: StoredDocumentHistoryRecord | null;
            rawBytes: StoredRawBytesRecord | null;
            parsedSnapshot: StoredParsedSnapshotRecord | null;
            chunks: StoredTranslationChunkRecord[];
            generation: string;
        }>(
            signal,
            [STORE, META, RAW_BYTES, PARSED_SNAPSHOTS, TRANSLATION_CHUNKS],
            (transaction, fail) => {
                const recordRequest = transaction.objectStore(STORE).get(id);
                const generationRequest = transaction.objectStore(META).get(GENERATION);
                const rawBytesRequest = transaction.objectStore(RAW_BYTES).get(id);
                const parsedRequest = transaction.objectStore(PARSED_SNAPSHOTS).get(id);
                const chunksRequest = readDocChunks(transaction.objectStore(TRANSLATION_CHUNKS), id);
                recordRequest.onerror = () => fail(recordRequest.error);
                generationRequest.onerror = () => fail(generationRequest.error);
                rawBytesRequest.onerror = () => fail(rawBytesRequest.error);
                parsedRequest.onerror = () => fail(parsedRequest.error);
                chunksRequest.onerror = () => fail(chunksRequest.error);
                return () => {
                    const generation = generationRequest.result?.value;
                    if (typeof generation !== 'string' || !generation.startsWith('g:')) {
                        throw new Error('Invalid history generation');
                    }
                    return {
                        record: (recordRequest.result as StoredDocumentHistoryRecord | undefined) ?? null,
                        rawBytes: (rawBytesRequest.result as StoredRawBytesRecord | undefined) ?? null,
                        parsedSnapshot: (parsedRequest.result as StoredParsedSnapshotRecord | undefined) ?? null,
                        chunks: chunksRequest.result as StoredTranslationChunkRecord[],
                        generation,
                    };
                };
            },
        );
        if (!snapshot.record || documentHistoryVersion(snapshot.record as DocumentHistoryRecord) !== 'legacy') {
            if (!snapshot.record) return {status: 'ok', record: null, version: snapshot.generation};
            const hydrated = hydrateDocumentHistoryRecord(snapshot.record, snapshot.rawBytes, snapshot.parsedSnapshot, snapshot.chunks);
            const record = hydrated.xmlStripped && hydrated.record.bytes.byteLength > 0
                ? await rehydrateZipBackedXmlSources(hydrated.record, signal)
                : hydrated.record;
            const version = snapshot.record.storageVersion!;
            if (snapshot.record.hasPayload !== false && snapshot.rawBytes !== null) {
                cacheEntryFromRecord(record, version, true, splitTranslationsIntoChunks(record.translations));
            } else if (snapshot.record.hasPayload === false) {
                cacheEntryFromRecord(record, version, false, splitTranslationsIntoChunks(record.translations));
            } else {
                cachedEntries.delete(id);
            }
            return {status: 'ok', record, version};
        }
        let result: Awaited<ReturnType<DocumentHistory['loadChecked']>> = {status: 'unavailable'};
        let loadedXmlStripped = false;
        let cacheCandidate: {record: DocumentHistoryRecord; version: string; hasPayload: boolean} | undefined;
        await writeAll(signal, (target, meta, rawBytesStore, parsedStore, chunksStore) => {
            const rawRequest = rawBytesStore.get(id);
            const parsedRequest = parsedStore.get(id);
            const chunksRequest = readDocChunks(chunksStore, id);
            let pending = 4;
            let loadedRecord: StoredDocumentHistoryRecord | null = null;
            let loadedVersion = '';
            const finish = () => {
                if (--pending) return;
                const rawBytes = (rawRequest.result as StoredRawBytesRecord | undefined) ?? null;
                const parsedSnapshot = (parsedRequest.result as StoredParsedSnapshotRecord | undefined) ?? null;
                const chunks = chunksRequest.result as StoredTranslationChunkRecord[];
                if (!loadedRecord) {
                    result = {status: 'ok', record: null, version: loadedVersion};
                    return;
                }
                const hydrated = hydrateDocumentHistoryRecord(loadedRecord, rawBytes, parsedSnapshot, chunks);
                loadedXmlStripped = hydrated.xmlStripped;
                result = {status: 'ok', record: hydrated.record, version: loadedVersion};
                if (loadedRecord.hasPayload !== false && rawBytes !== null) {
                    cacheCandidate = {record: hydrated.record, version: loadedVersion, hasPayload: true};
                }
            };
            rawRequest.onsuccess = finish;
            parsedRequest.onsuccess = finish;
            chunksRequest.onsuccess = finish;
            readVersion(target, meta, id, (record, version) => {
                loadedRecord = record;
                loadedVersion = version;
                finish();
            });
        });
        const loaded = result as Awaited<ReturnType<DocumentHistory['loadChecked']>>;
        if (loadedXmlStripped && loaded.status === 'ok' && loaded.record && loaded.record.bytes.byteLength > 0) {
            const restored = await rehydrateZipBackedXmlSources(loaded.record, signal);
            result = {...loaded, record: restored};
            if (cacheCandidate) cacheCandidate = {...cacheCandidate, record: restored};
        }
        if (cacheCandidate) {
            cacheEntryFromRecord(cacheCandidate.record, cacheCandidate.version, cacheCandidate.hasPayload, splitTranslationsIntoChunks(cacheCandidate.record.translations));
        } else {
            cachedEntries.delete(id);
        }
        return result;
    });

    const tryFastIncrementalWrite = async (
        record: DocumentHistoryRecord,
        version: string,
        payloadSkipped: boolean,
        payloadBytes: number,
        cached: CachedHistoryEntry,
        expected: DocumentHistoryVersion | null,
    ): Promise<CheckedSave | 'miss'> => {
        const needsParsedSnapshot = !payloadSkipped && (cached.parsed !== record.parsed || cached.parsedVersion !== record.parsedVersion);
        const {nextChunks, dirty, deletedIndices} = diffTranslationChunks(record.translations, cached.chunks);
        const needsChunks = dirty.length > 0 || deletedIndices.length > 0;
        const stores = [STORE, META];
        if (needsParsedSnapshot) stores.push(PARSED_SNAPSHOTS);
        if (needsChunks) stores.push(TRANSLATION_CHUNKS);
        return guarded<CheckedSave | 'miss'>(
            {status: 'unavailable'},
            async signal => {
                const {meta} = prepareMetaForStorage(record, version, payloadSkipped, nextChunks.length);
                const parsedSnapshot = needsParsedSnapshot
                    ? await buildParsedSnapshotRecordAsync(record.id, record.parsed, record.bytes, record.parsedVersion)
                    : undefined;
                let conflict = false;
                let miss = false;
                await writeTransaction(signal, stores, transaction => {
                    const target = transaction.objectStore(STORE);
                    const metaStore = transaction.objectStore(META);
                    readVersion(target, metaStore, record.id, (current, actual) => {
                        if (expected !== null && actual !== expected) {conflict = true; return;}
                        if (!current
                            || current.hasPayload !== !payloadSkipped
                            || current.payloadBytes !== payloadBytes
                            || current.storageVersion !== cached.version
                            || current.chunkCount !== cached.chunks.length) {
                            miss = true;
                            return;
                        }
                        nextOrder(target, metaStore, order => {
                            if (needsParsedSnapshot) {
                                const parsedStore = transaction.objectStore(PARSED_SNAPSHOTS);
                                if (parsedSnapshot) parsedStore.put(parsedSnapshot);
                                else parsedStore.delete(record.id);
                            }
                            if (needsChunks) {
                                applyChunkDiff(transaction.objectStore(TRANSLATION_CHUNKS), record.id, dirty, deletedIndices);
                            }
                            target.put({...meta, storageOrder: order});
                        });
                    });
                });
                if (conflict) return {status: 'conflict'};
                if (miss) return 'miss';
                cacheEntryFromRecord(record, version, !payloadSkipped, nextChunks);
                return payloadSkipped ? {status: 'saved', version, payloadSkipped: true} : {status: 'saved', version};
            },
            timeoutMs,
        );
    };

    const canReuseRawBytes = (cached: CachedHistoryEntry | undefined, record: DocumentHistoryRecord, payloadSkipped: boolean, payloadBytes: number): cached is CachedHistoryEntry =>
        Boolean(
            cached
            && cached.hasPayload === !payloadSkipped
            && (payloadSkipped || (cached.bytes === record.bytes && cached.payloadBytes === payloadBytes)),
        );

    type CheckedSave = Awaited<ReturnType<DocumentHistory['saveChecked']>>;
    const saveChecked: DocumentHistory['saveChecked'] = async (record, expected) => {
        if (!record.id) return {status: 'unavailable'};
        const payloadSkipped = record.hasPayload === false || record.bytes.byteLength > maxSingleFileBytes;
        const payloadBytes = payloadSkipped ? 0 : record.bytes.byteLength;
        const cached = cachedEntries.get(record.id);
        const version = `v:${globalThis.crypto.randomUUID()}`;
        if (canReuseRawBytes(cached, record, payloadSkipped, payloadBytes) && cached.version === expected) {
            const fastResult = await tryFastIncrementalWrite(record, version, payloadSkipped, payloadBytes, cached, expected);
            if (fastResult !== 'miss') return fastResult;
            cachedEntries.delete(record.id);
        }
        return guarded<CheckedSave>({status: 'unavailable'}, async signal => {
            const {nextChunks, dirty} = diffTranslationChunks(record.translations, null);
            const {meta} = prepareMetaForStorage(record, version, payloadSkipped, nextChunks.length);
            const parsedSnapshot = payloadSkipped ? null : await buildParsedSnapshotRecordAsync(record.id, record.parsed, record.bytes, record.parsedVersion);
            let conflict = false;
            await writeAll(signal, (target, metaStore, rawBytesStore, parsedStore, chunksStore) => readVersion(target, metaStore, record.id, (current, actual) => {
                if (actual !== expected) {conflict = true; return;}
                nextOrder(target, metaStore, order => {
                    if (payloadSkipped) {
                        rawBytesStore.delete(record.id);
                        parsedStore.delete(record.id);
                    } else {
                        rawBytesStore.put({id: record.id, bytes: record.bytes});
                        if (parsedSnapshot) parsedStore.put(parsedSnapshot);
                        else parsedStore.delete(record.id);
                    }
                    deleteDocChunks(chunksStore, record.id, nextChunks.length);
                    applyChunkDiff(chunksStore, record.id, dirty, []);
                    target.put({...meta, storageOrder: order});
                    let previousBytes: number | undefined;
                    if (current) {
                        try {previousBytes = storedPayloadBytes(current);} catch {previousBytes = undefined;}
                    }
                    if (!current || previousBytes === undefined || payloadBytes > previousBytes) {
                        enforceLimit(target, metaStore, rawBytesStore, parsedStore, chunksStore, record.id, signal);
                    }
                });
            }));
            if (conflict) return {status: 'conflict'};
            cacheEntryFromRecord(record, version, !payloadSkipped, nextChunks);
            return payloadSkipped ? {status: 'saved', version, payloadSkipped: true} : {status: 'saved', version};
        }, payloadWriteTimeout(payloadBytes));
    };

    return {
        list: () => guarded<DocumentHistorySummary[]>([], async signal => (await all(signal)).map(entry => entry.summary)),
        listChecked: () => guarded<{status: 'ok'; entries: DocumentHistorySummary[]} | {status: 'unavailable'}>({status: 'unavailable'}, async signal => ({status: 'ok', entries: (await all(signal)).map(entry => ({...entry.summary, historyVersion: entry.version!}))})),
        load: async id => {const result = await loadChecked(id); return result.status === 'ok' ? result.record : null;},
        loadChecked,
        saveChecked,
        save: async record => {
            if (!record.id) return false;
            const payloadSkipped = record.hasPayload === false || record.bytes.byteLength > maxSingleFileBytes;
            const payloadBytes = payloadSkipped ? 0 : record.bytes.byteLength;
            const cached = cachedEntries.get(record.id);
            const version = `v:${globalThis.crypto.randomUUID()}`;
            if (canReuseRawBytes(cached, record, payloadSkipped, payloadBytes)) {
                const fastResult = await tryFastIncrementalWrite(record, version, payloadSkipped, payloadBytes, cached, null);
                if (fastResult !== 'miss') return fastResult.status === 'saved';
                cachedEntries.delete(record.id);
            }
            return guarded(false, async signal => {
                const {nextChunks, dirty} = diffTranslationChunks(record.translations, null);
                const {meta} = prepareMetaForStorage(record, version, payloadSkipped, nextChunks.length);
                const parsedSnapshot = payloadSkipped ? null : await buildParsedSnapshotRecordAsync(record.id, record.parsed, record.bytes, record.parsedVersion);
                await writeAll(signal, (target, metaStore, rawBytesStore, parsedStore, chunksStore) => nextOrder(target, metaStore, order => {
                    if (payloadSkipped) {
                        rawBytesStore.delete(record.id);
                        parsedStore.delete(record.id);
                    } else {
                        rawBytesStore.put({id: record.id, bytes: record.bytes});
                        if (parsedSnapshot) parsedStore.put(parsedSnapshot);
                        else parsedStore.delete(record.id);
                    }
                    deleteDocChunks(chunksStore, record.id, nextChunks.length);
                    applyChunkDiff(chunksStore, record.id, dirty, []);
                    target.put({...meta, storageOrder: order});
                    enforceLimit(target, metaStore, rawBytesStore, parsedStore, chunksStore, record.id, signal);
                }));
                cacheEntryFromRecord(record, version, !payloadSkipped, nextChunks);
                return true;
            }, payloadWriteTimeout(payloadBytes));
        },
        removeChecked: (id, expected) => guarded<{status: 'removed' | 'conflict' | 'unavailable'}>({status: 'unavailable'}, async signal => {
            let conflict = false;
            await writeAll(signal, (target, meta, rawBytesStore, parsedStore, chunksStore) => {
                const read = target.get(id), generation = meta.get(GENERATION);
                let pending = 2;
                const complete = () => {
                    if (--pending) return;
                    try {
                        const value = generation.result?.value;
                        if (typeof value !== 'string' || !value.startsWith('g:')) throw new Error('Invalid history generation');
                        const record = (read.result as StoredDocumentHistoryRecord | undefined) ?? null;
                        if (!record || documentHistoryVersion(record as DocumentHistoryRecord) !== expected) {conflict = true; return;}
                        deleteEntry(target, meta, rawBytesStore, parsedStore, chunksStore, id);
                        meta.put({key: GENERATION, value: `g:${globalThis.crypto.randomUUID()}`});
                    } catch {target.transaction.abort();}
                };
                read.onsuccess = complete; generation.onsuccess = complete;
            });
            return {status: conflict ? 'conflict' : 'removed'};
        }),
        remove: id => guarded(false, async signal => {
            await writeAll(signal, (target, meta, rawBytesStore, parsedStore, chunksStore) => {
                deleteEntry(target, meta, rawBytesStore, parsedStore, chunksStore, id);
                meta.put({key: GENERATION, value: `g:${globalThis.crypto.randomUUID()}`});
            });
            return true;
        }),
        // 位置与文档属于同一历史生命周期，单独写入以避免滚动引发译文校订的跨标签冲突。
        loadArticleProgress: id => guarded<number | undefined>(undefined, signal => readTransaction(signal, [META], (transaction, fail) => {
            const read = transaction.objectStore(META).get(ARTICLE_PROGRESS_PREFIX + id);
            let position: number | undefined;
            read.onerror = () => fail(read.error);
            read.onsuccess = () => {position = normalizeWebArticleProgress(read.result?.value);};
            return () => position;
        })),
        saveArticleProgress: (id, position) => guarded(false, async signal => {
            if (normalizeWebArticleProgress(position) === undefined) return false;
            let saved = false;
            await writeMeta(signal, (target, meta) => {
                const read = target.getKey(id);
                read.onsuccess = () => {
                    if (read.result === undefined) return;
                    meta.put({key: ARTICLE_PROGRESS_PREFIX + id, value: position});
                    saved = true;
                };
            });
            return saved;
        }),
        clear: () => guarded(false, async signal => {
            await writeAll(signal, (target, meta, rawBytesStore, parsedStore, chunksStore) => {
                target.clear();
                rawBytesStore.clear();
                parsedStore.clear();
                chunksStore.clear();
                cachedEntries.clear();
                meta.put({key: GENERATION, value: `g:${globalThis.crypto.randomUUID()}`});
                const entries = meta.openKeyCursor();
                entries.onsuccess = () => {
                    const entry = entries.result;
                    if (!entry) return;
                    if (typeof entry.key === 'string' && entry.key.startsWith(ARTICLE_PROGRESS_PREFIX)) meta.delete(entry.key);
                    entry.continue();
                };
            });
            return true;
        }),
    };
}
