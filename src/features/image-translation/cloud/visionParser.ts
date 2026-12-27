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

function findBalancedJson(input: string): string | undefined {
    let firstValidJson: string | undefined;
    let firstInvalidBalanced: string | undefined;
    for (let start = 0; start < input.length; start += 1) {
        const opener = input[start];
        if (opener !== '{' && opener !== '[') continue;
        const closer = opener === '{' ? '}' : ']';
        let depth = 0;
        let inString = false;
        let escaped = false;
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
            if (ch === opener) depth += 1;
            else if (ch === closer) {
                depth -= 1;
                if (depth === 0) {
                    const slice = input.slice(start, index + 1);
                    if (opener === '[' && !/^\[\s*(?:\{|\])/u.test(slice)) break;
                    try {
                        const parsed: unknown = JSON.parse(slice);
                        if (Array.isArray(parsed) || (parsed && typeof parsed === 'object' && Array.isArray((parsed as {regions?: unknown}).regions))) {
                            return slice;
                        }
                        firstValidJson ??= slice;
                    } catch {
                        firstInvalidBalanced ??= slice;
                    }
                    break;
                }
            }
        }
    }
    return firstValidJson ?? firstInvalidBalanced;
}

/** 从带代码围栏或前后说明文字的模型响应中提取首个完整 JSON 片段。 */
export function extractVisionJsonPayload(raw: string): string | undefined {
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

function clampNormalizedCoord(value: number): number {
    return Math.round(Math.max(0, Math.min(1000, value)));
}

function normalizeBbox(raw: unknown): [number, number, number, number] | undefined {
    if (!Array.isArray(raw) || raw.length !== 4) return undefined;
    if (!raw.every(value => typeof value === 'number' && Number.isFinite(value))) return undefined;
    const x0 = clampNormalizedCoord(raw[0]);
    const y0 = clampNormalizedCoord(raw[1]);
    const x1 = clampNormalizedCoord(raw[2]);
    const y1 = clampNormalizedCoord(raw[3]);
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

/** 解析并校验视觉大模型 JSON 响应，剔除无效框与重复区域并标准化字段。 */
export function parseVisionResponse(raw: string, options: VisionParseOptions = {}): ParsedVisionResult {
    const mode = options.mode ?? 'translate';
    const payload = extractVisionJsonPayload(raw);
    if (!payload) {
        throw new Error('AI 视觉响应不是有效的 JSON');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(payload);
    } catch {
        throw new Error('AI 视觉响应 JSON 解析失败');
    }
    const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as {regions?: unknown}).regions)
            ? (parsed as {regions: unknown[]}).regions
            : undefined;
    if (!items) {
        throw new Error('AI 视觉响应缺少有效的 regions 数组');
    }

    const regions: ParsedVisionRegion[] = [];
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
        const duplicated = regions.some(existing => (
            comparableText(existing.source) === key
            && computeIoU(existing.bbox, bbox) >= DEDUP_IOU_THRESHOLD
        ));
        if (duplicated) {
            droppedCount += 1;
            continue;
        }
        const writingMode = typeof record.writingMode === 'string' && VALID_WRITING_MODES.has(record.writingMode.trim().toLowerCase())
            ? record.writingMode.trim().toLowerCase() as VisionWritingMode
            : undefined;
        regions.push({
            bbox,
            source,
            translation,
            role,
            align,
            skipRender,
            ...(writingMode ? {writingMode} : {}),
        });
    }

    return {regions, droppedCount};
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
