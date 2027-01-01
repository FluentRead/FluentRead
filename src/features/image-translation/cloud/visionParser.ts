/**
 * @file src/features/image-translation/cloud/visionParser.ts
 * 文件职责：宽容提取并严格校验云端 AI 视觉模型返回的多模态区域 JSON，执行归一化框钳位、角色与对齐归一化、重复区域去重及像素坐标缩放。
 * 主要内容：提供支持剥离 Markdown 代码围栏与前后说明文字且识别字符串转义括号的 extractVisionJsonPayload；提供校验 0..1000 bbox、规范化 role/align/skipRender 与 IoU 去重的 parseVisionResponse；提供将归一化框安全映射到原图像素坐标的 scaleNormalizedBox。
 * 模块边界：本模块为纯数据解析与几何计算工具，不调用网络、不依赖 Canvas 或 DOM、不导入 app 或 area-translation，异常信息仅描述结构问题而不回显原始模型内容。
 */
import {
    VISION_REGION_ALIGNS,
    VISION_REGION_ROLES,
    VISION_WRITING_MODES,
    type VisionRegionAlign,
    type VisionRegionRole,
    type VisionWritingMode,
} from './visionPrompt';

export interface ParsedVisionRegion {
    readonly bbox: readonly [number, number, number, number];
    readonly source: string;
    readonly translation: string;
    readonly role: VisionRegionRole;
    readonly align: VisionRegionAlign;
    readonly skipRender: boolean;
    readonly writingMode?: VisionWritingMode;
}

export interface ParsedVisionResult {
    readonly regions: readonly ParsedVisionRegion[];
    readonly droppedCount: number;
}

export interface VisionParseOptions {
    readonly mode?: 'translate' | 'transcribe';
}

export interface ScaledPixelBox {
    readonly x0: number;
    readonly y0: number;
    readonly x1: number;
    readonly y1: number;
}

const VALID_ROLES = new Set<string>(VISION_REGION_ROLES);
const VALID_ALIGNS = new Set<string>(VISION_REGION_ALIGNS);
const VALID_WRITING_MODES = new Set<string>(VISION_WRITING_MODES);
const ROLE_ALIASES = new Map<string, VisionRegionRole>([
    ['title', 'heading'],
    ['header', 'heading'],
    ['paragraph', 'body'],
    ['text', 'body'],
    ['badge', 'logo'],
    ['icon', 'logo'],
    ['watermark', 'logo'],
    ['brand', 'logo'],
]);
const DEDUP_IOU_THRESHOLD = 0.85;
const CODE_FENCE_RE = /```(?:json)?\s*([\s\S]*?)```/giu;

export interface ExtractedVisionJsonPayload {
    readonly payload: string;
    readonly hasParsed: boolean;
    readonly parsed?: unknown;
}

function isRegionLikeItem(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return 'bbox' in value || 'source' in value || 'text' in value || 'anchorIndex' in value;
}

function isPreferredRegionsPayload(parsed: unknown): boolean {
    if (Array.isArray(parsed)) {
        return parsed.length > 0 && parsed.some(isRegionLikeItem);
    }
    return Boolean(parsed && typeof parsed === 'object' && Array.isArray((parsed as {regions?: unknown}).regions));
}

function findBalancedJson(input: string): ExtractedVisionJsonPayload | undefined {
    let firstFallbackArray: ExtractedVisionJsonPayload | undefined;
    let firstValidJson: ExtractedVisionJsonPayload | undefined;
    let firstInvalidBalanced: ExtractedVisionJsonPayload | undefined;
    for (let start = 0; start < input.length; start += 1) {
        const opener = input[start];
        if (opener !== '{' && opener !== '[') continue;
        const closer = opener === '{' ? '}' : ']';
        let depth = 0;
        let inString = false;
        let escaped = false;
        let hasNestedOpener = false;
        let closedAt = -1;
        for (let index = start; index < input.length; index += 1) {
            const ch = input[index];
            if (inString) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === '"') inString = false;
                continue;
            }
            if (ch === '"') {
                inString = true;
                continue;
            }
            if (index > start && (ch === '{' || ch === '[')) hasNestedOpener = true;
            if (ch === opener) depth += 1;
            else if (ch === closer) {
                depth -= 1;
                if (depth === 0) {
                    closedAt = index;
                    const slice = input.slice(start, index + 1);
                    if (opener === '[' && !/^\[\s*(?:\{|\])/u.test(slice)) {
                        if (!hasNestedOpener) start = index;
                        break;
                    }
                    try {
                        const parsed: unknown = JSON.parse(slice);
                        if (isPreferredRegionsPayload(parsed)) {
                            return {payload: slice, hasParsed: true, parsed};
                        }
                        if (Array.isArray(parsed)) {
                            firstFallbackArray ??= {payload: slice, hasParsed: true, parsed};
                        } else {
                            firstValidJson ??= {payload: slice, hasParsed: true, parsed};
                        }
                        if (!slice.includes('"regions"')) start = index;
                    } catch {
                        firstInvalidBalanced ??= {payload: slice, hasParsed: false};
                        if (!hasNestedOpener) start = index;
                    }
                    break;
                }
            }
        }
        if (closedAt < 0 && !hasNestedOpener) break;
    }
    return firstFallbackArray ?? firstValidJson ?? firstInvalidBalanced;
}

/** 从带代码围栏或前后说明文字的模型响应中提取首个完整 JSON 片段及其预解析值，避免重复 JSON.parse。 */
export function extractVisionJsonPayloadWithParsed(raw: string): ExtractedVisionJsonPayload | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    for (const match of trimmed.matchAll(CODE_FENCE_RE)) {
        const candidate = match[1].trim();
        const extracted = findBalancedJson(candidate);
        if (extracted) return extracted;
    }
    return findBalancedJson(trimmed);
}

/** 从带代码围栏或前后说明文字的模型响应中提取首个完整 JSON 片段。 */
export function extractVisionJsonPayload(raw: string): string | undefined {
    return extractVisionJsonPayloadWithParsed(raw)?.payload;
}

/** 当视觉模型返回不含 JSON 坐标的纯文本时抛出，供上层平滑降级到文字阅读面板。 */
export class VisionUnlocalizedResponseError extends Error {
    readonly rawText: string;

    constructor(rawText: string, message = 'AI 视觉响应不是有效的 JSON') {
        super(message);
        this.name = 'VisionUnlocalizedResponseError';
        this.rawText = rawText;
    }
}

const BARE_JSON_LITERAL_RE = /^(?:null|true|false|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/iu;

/** 将视觉模型未附带坐标的纯文本响应按行提取为阅读面板条目，忽略空行与裸 JSON 字面量。 */
export function extractUnlocalizedVisionLines(raw: string): string[] {
    if (typeof raw !== 'string') return [];
    const stripped = raw
        .replace(/```[\s\S]*?```/gu, block => block.replace(/^```[^\n]*\n?|\n?```$/gu, ''))
        .replace(/\r\n?/gu, '\n');
    return stripped
        .split('\n')
        .map(line => line.replace(/[ \t]+/gu, ' ').trim())
        .filter(line => line.length > 0 && !BARE_JSON_LITERAL_RE.test(line));
}

export interface UnlocalizedVisionFallbackLine {
    readonly text: string;
    readonly sourceText: '';
    readonly bbox: {readonly x0: 0; readonly y0: 0; readonly x1: 0; readonly y1: 0};
    readonly backgroundColor: 'transparent';
    readonly renderSkipped: true;
}

export interface UnlocalizedVisionFallbackPayload {
    readonly image: '';
    readonly mangaPatches?: {readonly width: 1; readonly height: 1; readonly patches: never[]};
    readonly imageUnchanged?: true;
    readonly lines: UnlocalizedVisionFallbackLine[];
    readonly ocrProvider: 'vision-llm';
    readonly renderSkipped: true;
}

/** 构造视觉模型返回无坐标纯文本时的阅读面板降级响应（保持原图不变）。 */
export function buildUnlocalizedVisionFallback(
    raw: string,
    manga: boolean,
): UnlocalizedVisionFallbackPayload | undefined {
    const unlocalizedLines = extractUnlocalizedVisionLines(raw);
    if (unlocalizedLines.length === 0) return undefined;
    const lines: UnlocalizedVisionFallbackLine[] = unlocalizedLines.map(text => ({
        text,
        sourceText: '',
        bbox: {x0: 0, y0: 0, x1: 0, y1: 0},
        backgroundColor: 'transparent',
        renderSkipped: true,
    }));
    return {
        image: '',
        ...(manga
            ? {mangaPatches: {width: 1, height: 1, patches: []}}
            : {imageUnchanged: true as const}),
        lines,
        ocrProvider: 'vision-llm',
        renderSkipped: true,
    };
}

function clampNormalizedCoord(value: number): number {
    return Math.round(Math.max(0, Math.min(1000, value)));
}

function isUnitNormalizedBbox(raw: readonly [number, number, number, number]): boolean {
    return raw.every(value => value >= 0 && value <= 1) && raw.some(value => !Number.isInteger(value));
}

function normalizeBbox(raw: unknown): [number, number, number, number] | undefined {
    if (!Array.isArray(raw) || raw.length !== 4) return undefined;
    if (!raw.every(value => typeof value === 'number' && Number.isFinite(value))) return undefined;
    const coords = raw as [number, number, number, number];
    const scaled: [number, number, number, number] = isUnitNormalizedBbox(coords)
        ? [coords[0] * 1000, coords[1] * 1000, coords[2] * 1000, coords[3] * 1000]
        : coords;
    const x0 = clampNormalizedCoord(scaled[0]);
    const y0 = clampNormalizedCoord(scaled[1]);
    const x1 = clampNormalizedCoord(scaled[2]);
    const y1 = clampNormalizedCoord(scaled[3]);
    if (x0 >= x1 || y0 >= y1) return undefined;
    return [x0, y0, x1, y1];
}

function normalizeText(value: unknown): string {
    if (typeof value !== 'string') return '';
    return value
        .replace(/\r\n?/gu, '\n')
        .split('\n')
        .map(line => line.replace(/[ \t]+/gu, ' ').trim())
        .filter(Boolean)
        .join('\n');
}

function normalizeRole(raw: unknown): VisionRegionRole {
    if (typeof raw !== 'string') return 'body';
    const key = raw.trim().toLowerCase();
    if (VALID_ROLES.has(key)) return key as VisionRegionRole;
    return ROLE_ALIASES.get(key) ?? 'body';
}

function normalizeAlign(raw: unknown): VisionRegionAlign {
    if (typeof raw !== 'string') return 'left';
    const key = raw.trim().toLowerCase();
    return VALID_ALIGNS.has(key) ? key as VisionRegionAlign : 'left';
}

function comparableText(text: string): string {
    return text.replace(/\s+/gu, ' ').trim().toLowerCase();
}

function computeIoU(
    a: readonly [number, number, number, number],
    b: readonly [number, number, number, number],
): number {
    const interX = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
    const interY = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
    const inter = interX * interY;
    if (inter <= 0) return 0;
    const areaA = (a[2] - a[0]) * (a[3] - a[1]);
    const areaB = (b[2] - b[0]) * (b[3] - b[1]);
    return inter / (areaA + areaB - inter);
}

/** 校验并去重已解码的视觉区域数组，供常规与 Hybrid-B 锚定解析路径复用，避免二次 JSON 往返。 */
export function parseVisionRegionItems(
    items: readonly unknown[],
    mode: 'translate' | 'transcribe' = 'translate',
): ParsedVisionResult {
    const regions: ParsedVisionRegion[] = [];
    const regionsByKey = new Map<string, ParsedVisionRegion[]>();
    let droppedCount = 0;

    for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            droppedCount += 1;
            continue;
        }
        const record = item as Record<string, unknown>;
        const bbox = normalizeBbox(record.bbox);
        const source = normalizeText(typeof record.source === 'string' ? record.source : record.text);
        if (!bbox || !source) {
            droppedCount += 1;
            continue;
        }
        const role = normalizeRole(record.role);
        const align = normalizeAlign(record.align);
        const skipRender = typeof record.skipRender === 'boolean' ? record.skipRender : role === 'logo';
        let translation = '';
        if (mode === 'translate') {
            const candidate = normalizeText(record.translation);
            if (candidate) {
                translation = candidate;
            } else if (skipRender) {
                translation = source;
            } else {
                droppedCount += 1;
                continue;
            }
        }
        const key = comparableText(source);
        const bucket = regionsByKey.get(key);
        const duplicated = bucket?.some(existing => computeIoU(existing.bbox, bbox) >= DEDUP_IOU_THRESHOLD) ?? false;
        if (duplicated) {
            droppedCount += 1;
            continue;
        }
        const writingMode = typeof record.writingMode === 'string' && VALID_WRITING_MODES.has(record.writingMode.trim().toLowerCase())
            ? record.writingMode.trim().toLowerCase() as VisionWritingMode
            : undefined;
        const region: ParsedVisionRegion = {
            bbox,
            source,
            translation,
            role,
            align,
            skipRender,
            ...(writingMode ? {writingMode} : {}),
        };
        regions.push(region);
        if (bucket) bucket.push(region);
        else regionsByKey.set(key, [region]);
    }

    return {regions, droppedCount};
}

/** 解析并校验视觉大模型 JSON 响应，剔除无效框与重复区域并标准化字段。 */
export function parseVisionResponse(raw: string, options: VisionParseOptions = {}): ParsedVisionResult {
    const mode = options.mode ?? 'translate';
    const extracted = extractVisionJsonPayloadWithParsed(raw);
    if (!extracted) {
        throw new VisionUnlocalizedResponseError(raw);
    }
    if (!extracted.hasParsed) {
        throw new Error('AI 视觉响应 JSON 解析失败');
    }
    const parsed = extracted.parsed;
    const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as {regions?: unknown}).regions)
            ? (parsed as {regions: unknown[]}).regions
            : undefined;
    if (!items) {
        throw new Error('AI 视觉响应缺少有效的 regions 数组');
    }
    return parseVisionRegionItems(items, mode);
}

/** 将归一化 [0..1000] bbox 安全缩放为原图像素坐标矩形并保证正宽高。 */
export function scaleNormalizedBox(
    bbox: readonly [number, number, number, number],
    width: number,
    height: number,
): ScaledPixelBox {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new RangeError('目标图片尺寸必须为正有限数');
    }
    const clampedX0 = Math.max(0, Math.min(1000, bbox[0]));
    const clampedY0 = Math.max(0, Math.min(1000, bbox[1]));
    const clampedX1 = Math.max(0, Math.min(1000, bbox[2]));
    const clampedY1 = Math.max(0, Math.min(1000, bbox[3]));
    if (clampedX0 >= clampedX1 || clampedY0 >= clampedY1) {
        throw new RangeError('归一化选区坐标必须满足 x0 < x1 且 y0 < y1');
    }
    const maxW = Math.max(1, Math.round(width));
    const maxH = Math.max(1, Math.round(height));
    let x0 = Math.min(maxW - 1, Math.round((clampedX0 / 1000) * maxW));
    let y0 = Math.min(maxH - 1, Math.round((clampedY0 / 1000) * maxH));
    let x1 = Math.min(maxW, Math.round((clampedX1 / 1000) * maxW));
    let y1 = Math.min(maxH, Math.round((clampedY1 / 1000) * maxH));
    if (x1 <= x0) x1 = Math.min(maxW, x0 + 1);
    if (y1 <= y0) y1 = Math.min(maxH, y0 + 1);
    return {x0, y0, x1, y1};
}
