/**
 * @file src/features/bilingual-archive/services/documentArchive.ts
 * 文件职责：在文档翻译工作台与 Clean-Room 双语 HTML 归档器之间提供无损导出快照与回导解析适配。
 * 主要内容：将已解析的 `ParsedDocument`、当前译文数组、PDF/EPUB 定位信息与用户批注组装为标准 `BuildBilingualArchiveInput` 生成零脚本单文件 `.html`；在导入 `.html` 文件时检测并解析内嵌的 `application/vnd.fluentread.archive+json` 清单，重构可直接继续阅读、校订与续译的 `ParsedDocument` 与译文映射。
 * 模块边界：仅协调 `src/core/archive/` 与 `document-translation` 公共类型契约，不直接操作浏览器下载 DOM 或 IndexedDB 历史存储。
 */

import {
    buildBilingualArchiveHtml,
    parseBilingualArchiveHtml,
    type BilingualArchiveLabels,
    type BuildBilingualArchiveResult,
} from '@/src/core/archive/bilingualHtmlArchiver';
import type {
    ArchiveHighlightItem,
    ArchiveSegmentRecord,
    ArchiveSkippedAssetRecord,
    ArchiveSourceKind,
    ArchiveViewMode,
    BilingualArchiveManifestV1,
} from '@/src/core/archive/manifest';
import {buildEpubCfiFromSpineSegment} from '@/src/core/epub/cfi';
import type {DocumentFormat, ParsedDocument, PdfAnnotation} from '@/src/features/document-translation/public';

export interface ExportDocumentBilingualArchiveInput {
    readonly document: ParsedDocument;
    readonly translations: readonly string[];
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly generatorVersion: string;
    readonly sourceUrl?: string;
    readonly defaultView?: ArchiveViewMode;
    readonly annotations?: readonly PdfAnnotation[];
    readonly personalCorrectionCount?: number;
    readonly inlinedAssets?: number;
    readonly skippedAssets?: readonly ArchiveSkippedAssetRecord[];
    readonly truncated?: boolean;
    readonly labels?: Partial<BilingualArchiveLabels>;
    readonly capturedAt?: string;
}

export interface RestoredBilingualArchiveDocument {
    readonly manifest: BilingualArchiveManifestV1;
    readonly document: ParsedDocument;
    readonly translations: string[];
    readonly highlights: readonly ArchiveHighlightItem[];
}

function mapFormatToSourceKind(format: DocumentFormat): ArchiveSourceKind {
    if (format === 'pdf') return 'pdf-reflow';
    if (format === 'epub') return 'epub-chapter';
    if (format === 'markdown') return 'markdown';
    if (format === 'html') return 'web-page';
    return 'document';
}

function mapRoleToArchiveRole(role: string | undefined): ArchiveSegmentRecord['role'] {
    if (role === 'heading' || role === 'title') return 'heading';
    if (role === 'note') return 'quote';
    if (role === 'list-item') return 'list-item';
    return 'paragraph';
}

/** 将当前文档、译文与批注打包为零脚本双语单文件 HTML 离线快照。 */
export function exportDocumentBilingualArchive(input: ExportDocumentBilingualArchiveInput): BuildBilingualArchiveResult {
    const pageBySegment = new Map<number, number>();
    if (input.document.binary?.kind === 'pdf') {
        for (const page of input.document.binary.pages) {
            for (const segmentIndex of page.segmentIndexes) {
                pageBySegment.set(segmentIndex, page.pageNumber);
            }
        }
    }

    const cfiBySegment = new Map<number, string>();
    if (input.document.binary?.kind === 'epub') {
        input.document.binary.chapters.forEach((chapter, chapterIndex) => {
            for (let offset = 0; offset < chapter.segmentCount; offset += 1) {
                cfiBySegment.set(
                    chapter.segmentOffset + offset,
                    buildEpubCfiFromSpineSegment(chapterIndex, offset),
                );
            }
        });
    }

    const segments: ArchiveSegmentRecord[] = input.document.segments.map((segment) => {
        const translation = input.translations[segment.id];
        const pageNumber = pageBySegment.get(segment.id);
        const cfi = cfiBySegment.get(segment.id);
        return {
            id: segment.id,
            source: segment.source,
            ...(translation ? {translation} : {}),
            role: mapRoleToArchiveRole(segment.role),
            ...(segment.role === 'title' ? {headingLevel: 1} : {}),
            ...(pageNumber !== undefined ? {pageNumber} : {}),
            ...(cfi !== undefined ? {cfi} : {}),
        };
    });

    const highlights: ArchiveHighlightItem[] = (input.annotations ?? []).map((annotation) => ({
        id: annotation.id,
        kind: 'annotation',
        quote: annotation.quote,
        ...(annotation.note ? {note: annotation.note} : {}),
        ...(annotation.color ? {color: annotation.color} : {}),
        locator: {page: annotation.page},
    }));

    return buildBilingualArchiveHtml({
        title: input.document.fileName,
        sourceUrl: input.sourceUrl,
        sourceKind: mapFormatToSourceKind(input.document.format),
        sourceLanguage: input.sourceLanguage,
        targetLanguage: input.targetLanguage,
        generatorVersion: input.generatorVersion,
        capturedAt: input.capturedAt,
        defaultView: input.defaultView ?? 'bilingual',
        includeAppendix: highlights.length > 0,
        segments,
        highlights,
        personalCorrectionCount: input.personalCorrectionCount ?? 0,
        inlinedAssets: input.inlinedAssets ?? 0,
        skippedAssets: input.skippedAssets ?? [],
        truncated: input.truncated ?? false,
        labels: input.labels,
    });
}

/** 识别并无损恢复 FluentRead 双语单文件 HTML 归档为文档工作台模型与译文数组。 */
export function restoreDocumentFromBilingualArchive(html: string, fallbackFileName = 'restored-archive.html'): RestoredBilingualArchiveDocument | null {
    const parsed = parseBilingualArchiveHtml(html);
    if (!parsed || parsed.segments.length === 0) return null;

    const segments = parsed.segments.map((record, index) => ({
        id: index,
        source: record.source,
        role: record.role === 'quote' ? ('note' as const) : record.role,
    }));
    const parts = segments.flatMap((segment, index) => [
        ...(index > 0 ? [{kind: 'literal' as const, value: '\n\n'}] : []),
        {kind: 'segment' as const, segmentIndex: segment.id, source: segment.source, prefix: '', suffix: ''},
    ]);
    const translations = parsed.segments.map(record => record.translation ?? '');
    const fileName = parsed.manifest.title.trim() || fallbackFileName;
    const document: ParsedDocument = {
        fileName,
        format: 'txt',
        label: 'HTML 双语归档',
        segments,
        parts,
    };

    return {
        manifest: parsed.manifest,
        document,
        translations,
        highlights: parsed.highlights,
    };
}
