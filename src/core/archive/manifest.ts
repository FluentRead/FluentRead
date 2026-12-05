/**
 * @file src/core/archive/manifest.ts
 * 文件职责：定义双语精读单文件离线快照的元数据清单（Manifest v1）契约、URL 脱敏规则与防脚本闭合逃逸的 JSON 编解码器。
 * 主要内容：声明版本常量 BILINGUAL_ARCHIVE_MANIFEST_VERSION、非可执行 MIME 类型、单资源/总归档体积硬预算以及段落与批注记录模型；在序列化嵌入 `<script type="application/vnd.fluentread.archive+json">` 时强制转义 `<`、`>`、`\u2028`、`\u2029`，彻底阻断 `</script>` 或 `<!--` 闭合逃逸注入，并提供严格 schema 校验的解析器。
 * 模块边界：本文件属于 core 纯算法层，不访问 DOM、浏览器扩展 API、持久存储或网络，所有编码与校验均为无副作用纯函数。
 */

export const BILINGUAL_ARCHIVE_MANIFEST_VERSION = 1 as const;
export const BILINGUAL_ARCHIVE_MANIFEST_MIME = 'application/vnd.fluentread.archive+json' as const;
export const BILINGUAL_ARCHIVE_MANIFEST_ID = 'fluentread-archive-manifest' as const;

export type ArchiveViewMode = 'bilingual' | 'source' | 'translated';
export type ArchiveSourceKind = 'web-page' | 'arxiv-html' | 'pdf-reflow' | 'epub-chapter' | 'markdown' | 'document';
export type ArchiveSkipReason =
    | 'invalid-url'
    | 'blocked-scheme'
    | 'ssrf-blocked'
    | 'credentials-in-url'
    | 'redirect-blocked'
    | 'unsupported-content-type'
    | 'asset-too-large'
    | 'budget-exceeded'
    | 'timeout'
    | 'network-error';

export interface ArchiveHighlightItem {
    readonly id: string;
    readonly kind: 'annotation' | 'vocabulary' | 'information' | 'paper-entity';
    readonly quote: string;
    readonly translation?: string;
    readonly note?: string;
    readonly color?: string;
    readonly locator?: {
        readonly page?: number;
        readonly cfi?: string;
        readonly cssAnchorHint?: string;
    };
}

export interface ArchiveSegmentRecord {
    readonly id: number;
    readonly source: string;
    readonly translation?: string;
    readonly role?: 'heading' | 'paragraph' | 'quote' | 'list-item';
    readonly headingLevel?: number;
    readonly cfi?: string;
    readonly pageNumber?: number;
}

export interface ArchiveSkippedAssetRecord {
    readonly url: string;
    readonly reason: ArchiveSkipReason;
}

export interface BilingualArchiveStats {
    readonly inlinedAssets: number;
    readonly skippedAssets: number;
    readonly totalBytes: number;
    readonly truncated: boolean;
}

export interface BilingualArchiveManifestV1 {
    readonly schemaVersion: 1;
    readonly generator: 'FluentRead';
    readonly generatorVersion: string;
    readonly capturedAt: string;
    readonly sourceUrl?: string;
    readonly title: string;
    readonly sourceKind: ArchiveSourceKind;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly defaultView: ArchiveViewMode;
    readonly includeAppendix: boolean;
    readonly segments: readonly ArchiveSegmentRecord[];
    readonly highlights: readonly ArchiveHighlightItem[];
    readonly personalCorrectionCount: number;
    readonly skippedAssetList: readonly ArchiveSkippedAssetRecord[];
    readonly stats: BilingualArchiveStats;
}

export interface BilingualArchiveBudget {
    readonly maxSingleAssetBytes: number;
    readonly maxTotalArchiveBytes: number;
    readonly maxFetchConcurrency: number;
    readonly fetchTimeoutMs: number;
}

export const DEFAULT_BILINGUAL_ARCHIVE_BUDGET: BilingualArchiveBudget = Object.freeze({
    maxSingleAssetBytes: 2 * 1024 * 1024,
    maxTotalArchiveBytes: 15 * 1024 * 1024,
    maxFetchConcurrency: 4,
    fetchTimeoutMs: 10_000,
});

const SENSITIVE_QUERY_KEYS = new Set([
    'token',
    'access_token',
    'refresh_token',
    'id_token',
    'auth',
    'authorization',
    'key',
    'api_key',
    'apikey',
    'sig',
    'signature',
    'session',
    'session_id',
    'sid',
    'secret',
    'password',
    'pwd',
]);

/** 清洗归档记录中的来源 URL：仅保留 http/https、移除用户凭据与敏感查询参数。 */
export function sanitizeArchiveSourceUrl(rawUrl: unknown): string | undefined {
    if (typeof rawUrl !== 'string') return undefined;
    const trimmed = rawUrl.trim();
    if (!trimmed) return undefined;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
        parsed.username = '';
        parsed.password = '';
        for (const key of Array.from(parsed.searchParams.keys())) {
            if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
                parsed.searchParams.delete(key);
            }
        }
        return parsed.toString();
    } catch {
        return undefined;
    }
}

const SCRIPT_SAFE_ESCAPE_RE = /[<>]|\u2028|\u2029/gu;

/**
 * 将归档清单序列化为可安全嵌入 `<script type="application/vnd.fluentread.archive+json">` 的 JSON 字符串。
 * 强制转义 `<`、`>`、`\u2028` 与 `\u2029`，彻底杜绝 `</script>` 或 HTML 注释逃逸攻击。
 */
export function serializeArchiveManifestJson(manifest: BilingualArchiveManifestV1): string {
    return JSON.stringify(manifest).replace(SCRIPT_SAFE_ESCAPE_RE, (char) => {
        if (char === '<') return '\\u003c';
        if (char === '>') return '\\u003e';
        if (char === '\u2028') return '\\u2028';
        return '\\u2029';
    });
}

const VALID_VIEW_MODES = new Set<ArchiveViewMode>(['bilingual', 'source', 'translated']);
const VALID_SOURCE_KINDS = new Set<ArchiveSourceKind>(['web-page', 'arxiv-html', 'pdf-reflow', 'epub-chapter', 'markdown', 'document']);
const VALID_HIGHLIGHT_KINDS = new Set<ArchiveHighlightItem['kind']>(['annotation', 'vocabulary', 'information', 'paper-entity']);
const VALID_SEGMENT_ROLES = new Set<NonNullable<ArchiveSegmentRecord['role']>>(['heading', 'paragraph', 'quote', 'list-item']);
const VALID_SKIP_REASONS = new Set<ArchiveSkipReason>([
    'invalid-url',
    'blocked-scheme',
    'ssrf-blocked',
    'credentials-in-url',
    'redirect-blocked',
    'unsupported-content-type',
    'asset-too-large',
    'budget-exceeded',
    'timeout',
    'network-error',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSegmentRecord(value: unknown): ArchiveSegmentRecord | null {
    if (!isRecord(value)) return null;
    if (typeof value.id !== 'number' || !Number.isSafeInteger(value.id) || value.id < 0) return null;
    if (typeof value.source !== 'string') return null;
    if (value.translation !== undefined && typeof value.translation !== 'string') return null;
    if (value.role !== undefined && (typeof value.role !== 'string' || !VALID_SEGMENT_ROLES.has(value.role as NonNullable<ArchiveSegmentRecord['role']>))) return null;
    if (value.headingLevel !== undefined && (typeof value.headingLevel !== 'number' || !Number.isSafeInteger(value.headingLevel) || value.headingLevel < 1 || value.headingLevel > 6)) return null;
    if (value.cfi !== undefined && typeof value.cfi !== 'string') return null;
    if (value.pageNumber !== undefined && (typeof value.pageNumber !== 'number' || !Number.isSafeInteger(value.pageNumber) || value.pageNumber < 1)) return null;
    return {
        id: value.id,
        source: value.source,
        ...(value.translation !== undefined ? {translation: value.translation} : {}),
        ...(value.role !== undefined ? {role: value.role as ArchiveSegmentRecord['role']} : {}),
        ...(value.headingLevel !== undefined ? {headingLevel: value.headingLevel} : {}),
        ...(value.cfi !== undefined ? {cfi: value.cfi} : {}),
        ...(value.pageNumber !== undefined ? {pageNumber: value.pageNumber} : {}),
    };
}

function parseHighlightItem(value: unknown): ArchiveHighlightItem | null {
    if (!isRecord(value)) return null;
    if (typeof value.id !== 'string' || !value.id.trim()) return null;
    if (typeof value.kind !== 'string' || !VALID_HIGHLIGHT_KINDS.has(value.kind as ArchiveHighlightItem['kind'])) return null;
    if (typeof value.quote !== 'string') return null;
    if (value.translation !== undefined && typeof value.translation !== 'string') return null;
    if (value.note !== undefined && typeof value.note !== 'string') return null;
    if (value.color !== undefined && typeof value.color !== 'string') return null;
    let locator: ArchiveHighlightItem['locator'];
    if (value.locator !== undefined) {
        if (!isRecord(value.locator)) return null;
        if (value.locator.page !== undefined && (typeof value.locator.page !== 'number' || !Number.isSafeInteger(value.locator.page) || value.locator.page < 1)) return null;
        if (value.locator.cfi !== undefined && typeof value.locator.cfi !== 'string') return null;
        if (value.locator.cssAnchorHint !== undefined && typeof value.locator.cssAnchorHint !== 'string') return null;
        locator = {
            ...(value.locator.page !== undefined ? {page: value.locator.page} : {}),
            ...(value.locator.cfi !== undefined ? {cfi: value.locator.cfi} : {}),
            ...(value.locator.cssAnchorHint !== undefined ? {cssAnchorHint: value.locator.cssAnchorHint} : {}),
        };
    }
    return {
        id: value.id,
        kind: value.kind as ArchiveHighlightItem['kind'],
        quote: value.quote,
        ...(value.translation !== undefined ? {translation: value.translation} : {}),
        ...(value.note !== undefined ? {note: value.note} : {}),
        ...(value.color !== undefined ? {color: value.color} : {}),
        ...(locator ? {locator} : {}),
    };
}

function parseSkippedAsset(value: unknown): ArchiveSkippedAssetRecord | null {
    if (!isRecord(value)) return null;
    if (typeof value.url !== 'string' || typeof value.reason !== 'string') return null;
    if (!VALID_SKIP_REASONS.has(value.reason as ArchiveSkipReason)) return null;
    return {url: value.url, reason: value.reason as ArchiveSkipReason};
}

/** 严格解析并校验双语归档清单 JSON；版本不匹配或字段非法时返回 null。 */
export function parseArchiveManifestJson(rawJson: string): BilingualArchiveManifestV1 | null {
    if (typeof rawJson !== 'string' || !rawJson.trim()) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawJson);
    } catch {
        return null;
    }
    if (!isRecord(parsed)) return null;
    if (parsed.schemaVersion !== BILINGUAL_ARCHIVE_MANIFEST_VERSION) return null;
    if (parsed.generator !== 'FluentRead') return null;
    if (typeof parsed.generatorVersion !== 'string' || !parsed.generatorVersion.trim()) return null;
    if (typeof parsed.capturedAt !== 'string' || !parsed.capturedAt.trim()) return null;
    if (typeof parsed.title !== 'string') return null;
    if (typeof parsed.sourceKind !== 'string' || !VALID_SOURCE_KINDS.has(parsed.sourceKind as ArchiveSourceKind)) return null;
    if (typeof parsed.sourceLanguage !== 'string' || typeof parsed.targetLanguage !== 'string') return null;
    if (typeof parsed.defaultView !== 'string' || !VALID_VIEW_MODES.has(parsed.defaultView as ArchiveViewMode)) return null;
    if (typeof parsed.includeAppendix !== 'boolean') return null;
    if (typeof parsed.personalCorrectionCount !== 'number' || !Number.isSafeInteger(parsed.personalCorrectionCount) || parsed.personalCorrectionCount < 0) return null;
    if (!Array.isArray(parsed.segments) || !Array.isArray(parsed.highlights) || !Array.isArray(parsed.skippedAssetList)) return null;
    if (!isRecord(parsed.stats)) return null;
    const {inlinedAssets, skippedAssets, totalBytes, truncated} = parsed.stats;
    if (![inlinedAssets, skippedAssets, totalBytes].every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) || typeof truncated !== 'boolean') {
        return null;
    }

    const segments: ArchiveSegmentRecord[] = [];
    for (const item of parsed.segments) {
        const segment = parseSegmentRecord(item);
        if (!segment) return null;
        segments.push(segment);
    }
    const highlights: ArchiveHighlightItem[] = [];
    for (const item of parsed.highlights) {
        const highlight = parseHighlightItem(item);
        if (!highlight) return null;
        highlights.push(highlight);
    }
    const skippedAssetList: ArchiveSkippedAssetRecord[] = [];
    for (const item of parsed.skippedAssetList) {
        const skipped = parseSkippedAsset(item);
        if (!skipped) return null;
        skippedAssetList.push(skipped);
    }

    const sourceUrl = parsed.sourceUrl === undefined ? undefined : sanitizeArchiveSourceUrl(parsed.sourceUrl);
    if (parsed.sourceUrl !== undefined && sourceUrl === undefined) return null;

    return {
        schemaVersion: 1,
        generator: 'FluentRead',
        generatorVersion: parsed.generatorVersion,
        capturedAt: parsed.capturedAt,
        ...(sourceUrl !== undefined ? {sourceUrl} : {}),
        title: parsed.title,
        sourceKind: parsed.sourceKind as ArchiveSourceKind,
        sourceLanguage: parsed.sourceLanguage,
        targetLanguage: parsed.targetLanguage,
        defaultView: parsed.defaultView as ArchiveViewMode,
        includeAppendix: parsed.includeAppendix,
        segments,
        highlights,
        personalCorrectionCount: parsed.personalCorrectionCount,
        skippedAssetList,
        stats: {
            inlinedAssets: inlinedAssets as number,
            skippedAssets: skippedAssets as number,
            totalBytes: totalBytes as number,
            truncated,
        },
    };
}
