/**
 * @file integrations/obsidian/pdf.ts
 * 文件职责：在 Obsidian 内本地提取 PDF 文字并提供按页缓存与断点续翻编排，沿用 FluentRead 的行与段落重建规则。
 * 主要内容：按页提取文字并在取消/失败时销毁所属 PDF.js 任务与 worker；提供按页分组、缓存键生成、有界内存页缓存存储与逐页检查点落盘的断点续翻执行器。
 * 模块边界：不直接发送翻译请求、不写 vault；原生 PDF.js 异步调用由所属任务销毁，晚到导入不能在卸载后重新分配 worker。
 */
import type {DocumentSegment} from '../../src/features/document-translation/core/document';
import type {PdfTextItem, PdfTextStyle} from '../../src/features/document-translation/services/binaryShared';
import {
    pdfTextAtoms,
    pdfTextBlocks,
    pdfTextLines,
} from '../../src/features/document-translation/services/pdfParse';

let workerUrl: string | null = null;
let workerLifetime = 0;
const activeTasks = new Set<() => Promise<void>>();

export interface ObsidianPdfPageGroup {
    readonly pageNumber: number;
    readonly segments: DocumentSegment[];
}

export interface ObsidianPdfCacheKeyInput {
    readonly sourcePath: string;
    readonly mtime: number;
    readonly size: number;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly glossaryRevision?: string;
}

export interface ObsidianPdfPageCacheRecord {
    readonly version: 1;
    readonly cacheKey: string;
    readonly totalPages: number;
    readonly pages: Record<number, Record<number, string>>;
    readonly updatedAt: number;
}

export interface ObsidianPdfPageCacheStore {
    get(cacheKey: string): Promise<ObsidianPdfPageCacheRecord | null>;
    set(record: ObsidianPdfPageCacheRecord): Promise<void>;
    delete(cacheKey: string): Promise<void>;
}

export interface TranslatePdfPagesWithCacheProgress {
    readonly completed: number;
    readonly total: number;
    readonly pageNumber: number;
    readonly totalPages: number;
    readonly resumedFromCache: boolean;
}

export interface TranslatePdfPagesWithCacheOptions {
    readonly cacheKey: string;
    readonly store: ObsidianPdfPageCacheStore;
    readonly translatePage: (
        pageSegments: readonly DocumentSegment[],
        pageNumber: number,
        signal?: AbortSignal,
    ) => Promise<readonly string[]>;
    readonly signal?: AbortSignal;
    readonly onProgress?: (progress: TranslatePdfPagesWithCacheProgress) => void;
}

export interface TranslatePdfPagesWithCacheResult {
    readonly translations: string[];
    readonly cachedPages: number;
    readonly translatedPages: number;
    readonly totalPages: number;
}

function createAbortError(): Error {
    const error = new Error('文档翻译已取消');
    error.name = 'AbortError';
    return error;
}

function assertCurrent(lifetime: number, signal?: AbortSignal): void {
    if (lifetime !== workerLifetime || signal?.aborted) {
        throw createAbortError();
    }
}

async function ensureWorker(lifetime: number, signal?: AbortSignal): Promise<void> {
    assertCurrent(lifetime, signal);
    if (typeof window === 'undefined') return;
    const {GlobalWorkerOptions} = await import('pdfjs-dist/legacy/build/pdf.mjs');
    assertCurrent(lifetime, signal);
    if (!workerUrl) {
        const {default: source} = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?raw');
        assertCurrent(lifetime, signal);
        if (!workerUrl) workerUrl = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
    }
    GlobalWorkerOptions.workerSrc = workerUrl;
}

export function disposePdfWorker(): void {
    workerLifetime += 1;
    for (const destroy of activeTasks) void destroy().catch(() => {});
    if (workerUrl) URL.revokeObjectURL(workerUrl);
    workerUrl = null;
}

export async function extractPdfSegments(bytes: ArrayBuffer, signal?: AbortSignal): Promise<DocumentSegment[]> {
    const lifetime = workerLifetime;
    assertCurrent(lifetime, signal);
    if (new TextDecoder('latin1').decode(bytes.slice(0, 5)) !== '%PDF-') {
        throw new Error('PDF 文件签名无效，文件可能已损坏');
    }
    await ensureWorker(lifetime, signal);
    const {getDocument} = await import('pdfjs-dist/legacy/build/pdf.mjs');
    assertCurrent(lifetime, signal);
    const loadingTask = getDocument({
        data: new Uint8Array(bytes),
        disableFontFace: true,
        disableWorkerRendering: true,
        useWorkerFetch: false,
    });
    let destruction: Promise<void> | undefined;
    const destroy = () => destruction ??= Promise.resolve().then(() => loadingTask.destroy());
    const onAbort = () => {void destroy().catch(() => {});};
    activeTasks.add(destroy);
    signal?.addEventListener('abort', onAbort, {once: true});
    if (signal?.aborted) onAbort();
    const segments: DocumentSegment[] = [];
    let failed = false;
    try {
        const pdf = await loadingTask.promise;
        assertCurrent(lifetime, signal);
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
            const page = await pdf.getPage(pageNumber);
            try {
                assertCurrent(lifetime, signal);
                const viewport = page.getViewport({scale: 1});
                const text = await page.getTextContent();
                assertCurrent(lifetime, signal);
                const atoms = pdfTextAtoms(
                    text.items.filter((item): item is PdfTextItem => 'str' in item),
                    text.styles as Record<string, PdfTextStyle>,
                    viewport,
                );
                const blocks = pdfTextBlocks(pdfTextLines(atoms, viewport.width), viewport.width);
                blocks.forEach((block, index) => segments.push({
                    id: segments.length,
                    source: block.source,
                    contextLabel: index === 0 ? `第 ${pageNumber} 页` : undefined,
                    role: block.fontWeight === 700 ? 'heading' : 'paragraph',
                }));
            } finally {
                page.cleanup();
            }
        }
    } catch (error) {
        failed = true;
        assertCurrent(lifetime, signal);
        throw error;
    } finally {
        signal?.removeEventListener('abort', onAbort);
        activeTasks.delete(destroy);
        if (failed || signal?.aborted || lifetime !== workerLifetime) await destroy().catch(() => {});
        else await destroy();
    }
    assertCurrent(lifetime, signal);
    if (segments.length === 0) throw new Error('PDF 中没有可提取文字；扫描版 PDF 暂不支持');
    return segments;
}

/** 构造绑定文件快照、语言对与术语版本的按页缓存键，确保源文件或术语更新后自动失效旧检查点。 */
export function buildObsidianPdfCacheKey(input: ObsidianPdfCacheKeyInput): string {
    const revision = input.glossaryRevision?.trim() || 'none';
    return `obsidian-pdf:v1:${input.sourcePath}:${input.mtime}:${input.size}:${input.sourceLanguage}->${input.targetLanguage}:${revision}`;
}

/** 按 PDF 提取段中的页码标记分组，供逐页翻译与检查点落盘使用。 */
export function groupPdfSegmentsByPage(segments: readonly DocumentSegment[]): ObsidianPdfPageGroup[] {
    const pages = new Map<number, DocumentSegment[]>();
    let currentPage = 1;
    for (const segment of segments) {
        const page = Number(segment.contextLabel?.match(/\d+/u)?.[0] ?? 0);
        if (page) currentPage = page;
        const list = pages.get(currentPage) ?? [];
        list.push(segment);
        pages.set(currentPage, list);
    }
    return [...pages.entries()].map(([pageNumber, pageSegments]) => ({
        pageNumber,
        segments: pageSegments,
    }));
}

function cloneCacheRecord(record: ObsidianPdfPageCacheRecord): ObsidianPdfPageCacheRecord {
    const pages: Record<number, Record<number, string>> = {};
    for (const [pageKey, pageMap] of Object.entries(record.pages)) {
        pages[Number(pageKey)] = {...pageMap};
    }
    return {...record, pages};
}

/** 创建有界 LRU 内存页缓存存储，用于 Obsidian 插件会话内多页 PDF 断点续翻。 */
export function createMemoryPdfPageCacheStore(maxEntries = 32): ObsidianPdfPageCacheStore {
    const limit = Math.max(1, Math.floor(maxEntries));
    const entries = new Map<string, ObsidianPdfPageCacheRecord>();
    return {
        async get(cacheKey: string): Promise<ObsidianPdfPageCacheRecord | null> {
            const hit = entries.get(cacheKey);
            if (!hit) return null;
            entries.delete(cacheKey);
            entries.set(cacheKey, hit);
            return cloneCacheRecord(hit);
        },
        async set(record: ObsidianPdfPageCacheRecord): Promise<void> {
            entries.delete(record.cacheKey);
            entries.set(record.cacheKey, cloneCacheRecord(record));
            while (entries.size > limit) {
                entries.delete(entries.keys().next().value as string);
            }
        },
        async delete(cacheKey: string): Promise<void> {
            entries.delete(cacheKey);
        },
    };
}

/**
 * 按页执行 PDF 翻译并持久化检查点：
 * 已完整缓存的页直接复用并跳过上游请求，新翻完的每一页立刻写入 store，遇取消或中断时保留前序已完成页供下次断点续翻。
 */
export async function translatePdfSegmentsWithPageCache(
    segments: readonly DocumentSegment[],
    options: TranslatePdfPagesWithCacheOptions,
): Promise<TranslatePdfPagesWithCacheResult> {
    if (options.signal?.aborted) throw createAbortError();
    const groups = groupPdfSegmentsByPage(segments);
    const total = segments.length;
    const existing = await options.store.get(options.cacheKey);
    const cachedPagesMap: Record<number, Record<number, string>> = existing ? cloneCacheRecord(existing).pages : {};
    const byId = new Map<number, string>();
    let completed = 0;
    let cachedPages = 0;
    let translatedPages = 0;

    for (const group of groups) {
        if (options.signal?.aborted) throw createAbortError();
        const savedPage = cachedPagesMap[group.pageNumber];
        const isPageCached = Boolean(
            savedPage && group.segments.every((segment) => typeof savedPage[segment.id] === 'string'),
        );
        if (isPageCached) {
            for (const segment of group.segments) {
                byId.set(segment.id, savedPage[segment.id]);
            }
            cachedPages += 1;
            completed += group.segments.length;
            options.onProgress?.({
                completed,
                total,
                pageNumber: group.pageNumber,
                totalPages: groups.length,
                resumedFromCache: true,
            });
            continue;
        }

        const localSegments = group.segments.map((segment, index) => ({...segment, id: index}));
        const translatedPage = await options.translatePage(localSegments, group.pageNumber, options.signal);
        if (options.signal?.aborted) throw createAbortError();
        const nextPageRecord: Record<number, string> = {};
        group.segments.forEach((segment, index) => {
            const value = translatedPage[index] ?? segment.source;
            nextPageRecord[segment.id] = value;
            byId.set(segment.id, value);
        });
        cachedPagesMap[group.pageNumber] = nextPageRecord;
        await options.store.set({
            version: 1,
            cacheKey: options.cacheKey,
            totalPages: groups.length,
            pages: cachedPagesMap,
            updatedAt: Date.now(),
        });
        translatedPages += 1;
        completed += group.segments.length;
        options.onProgress?.({
            completed,
            total,
            pageNumber: group.pageNumber,
            totalPages: groups.length,
            resumedFromCache: false,
        });
    }

    const translations = segments.map((segment) => byId.get(segment.id) as string);
    return {
        translations,
        cachedPages,
        translatedPages,
        totalPages: groups.length,
    };
}
