/**
 * @file src/features/image-translation/ocr/documentOcrPostProcess.ts
 * 文件职责：为扫描版 PDF 与文档表格区域提供专用的 PaddleOCR 结果后处理，避免漫画/普通网页图的噪声过滤规则误删文档数字、单字变量、跨语种术语和列表符号。
 * 主要内容：根据 `auto`（整页文档）与 `sparse`（表格单元/稀疏小块）布局保留低置信数字、单字符标识符、英文文档中的中文以及日文文档中的短拉丁缩写；基于字框高度与文字脚本估计稳定的行基线（baseline）和字高（fontSize）；对低置信读数、疑似数字冲突与稀疏单元格低分项标记 `documentReview: true` 而非静默丢弃；输出按阅读顺序排列且已去重的物理行，供扫描 PDF 版面分析直接消费。
 * 模块边界：无 DOM、无网络、无模型推理依赖的纯数据算法；不执行段落合并或翻译，也不修改输入页面对象。
 */
import type {OcrLine} from '@/src/shared/image/types';
import {numericInformation, numericProtection} from '../core/mangaNumeric';
import {normalizeMangaSourceText, type MangaOcrItem} from '../core/mangaRegions';
import {normalizeTechnicalTokenWhitespace} from '../core/technicalTokens';

export type DocumentOcrLayout = 'auto' | 'sparse';

export interface DocumentOcrPostProcessOptions {
    readonly language: string;
    readonly width: number;
    readonly height: number;
    readonly layout?: DocumentOcrLayout;
}

const MIN_AUTO_CONFIDENCE = 0.35;
const MIN_SPARSE_CONFIDENCE = 0.25;
const REVIEW_TEXT_CONFIDENCE = 0.65;
const REVIEW_NUMERIC_CONFIDENCE = 0.85;
const CJK_SCRIPT_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const HAS_MEANINGFUL_TOKEN = /[\p{L}\p{N}•●▪‣°%‰±×÷=<>≤≥≠≈∞∑∏∫√µμΩ]/u;

function boxIntersectionOverSmaller(a: OcrLine['bbox'], b: OcrLine['bbox']): number {
    const interW = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
    const interH = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
    if (interW <= 0 || interH <= 0) return 0;
    const areaA = (a.x1 - a.x0) * (a.y1 - a.y0);
    const areaB = (b.x1 - b.x0) * (b.y1 - b.y0);
    return (interW * interH) / Math.min(areaA, areaB);
}

/** 结合脚本特征估计行基线与有效字高，供 pdfLayoutAnalysis 稳定断行与分段。 */
export function estimateDocumentLineMetrics(
    text: string,
    bbox: OcrLine['bbox'],
    vertical: boolean,
): {baseline: number; fontSize: number} {
    const width = bbox.x1 - bbox.x0;
    const height = bbox.y1 - bbox.y0;
    if (vertical) {
        return {
            baseline: bbox.x0 + width * 0.5,
            fontSize: width * 0.88,
        };
    }
    const cjkMatches = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu);
    const isCjkDominant = cjkMatches !== null && cjkMatches.length * 2 >= text.replace(/\s+/gu, '').length;
    const hasDescender = /[gjpqy]/u.test(text);
    const baselineRatio = isCjkDominant ? 0.86 : hasDescender ? 0.76 : 0.82;
    const fontScale = isCjkDominant ? 0.88 : hasDescender ? 0.82 : 0.86;
    return {
        baseline: bbox.y0 + height * baselineRatio,
        fontSize: Math.max(1, height * fontScale),
    };
}

/** 清理扫描文档 OCR 文本：保留数字、科学计数与标点，统一列表项目符号前导格式，并消除 CJK 字符之间被误插的空格。 */
export function normalizeDocumentOcrText(raw: string, language: string): string {
    const collapsed = raw.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
    if (!collapsed) return '';
    if (numericInformation(collapsed)) return collapsed;
    // 统一项目符号前缀（●/▪/‣/◦/○ -> • + 单空格），与扫描 PDF 列表解析保持一致且不丢弃符号。
    const bulletNormalized = collapsed.replace(/^([•●▪‣◦○])\s*(.+)$/u, '• $2');
    return normalizeTechnicalTokenWhitespace(normalizeMangaSourceText(bulletNormalized, language));
}

/**
 * 将 PaddleOCR 原始识别项转换为保留文档保真度的 `OcrLine[]`。
 * - 不套用漫画过滤：保留 <0.90 数字、单字变量/编号、英文文档中的中文、日文文档中的短拉丁缩写。
 * - 标记 `baseline`、`fontSize` 及需要人工核对的低分/冲突项 `documentReview: true`。
 */
export function collectDocumentOcrLines(
    items: readonly MangaOcrItem[],
    options: DocumentOcrPostProcessOptions,
): OcrLine[] {
    const {language, width, height, layout = 'auto'} = options;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || !items.length) {
        return [];
    }
    const minConfidence = layout === 'sparse' ? MIN_SPARSE_CONFIDENCE : MIN_AUTO_CONFIDENCE;
    const english = /^en(?:-|$)/iu.test(language);

    interface ScoredDocumentLine {
        line: OcrLine;
        confidence: number;
    }

    const candidates: ScoredDocumentLine[] = [];
    for (const item of items) {
        const box = item.box;
        if (!box || ![box.x, box.y, box.width, box.height, item.confidence].every(Number.isFinite)
            || box.width <= 0 || box.height <= 0 || item.confidence < 0 || item.confidence > 1) {
            continue;
        }
        const text = normalizeDocumentOcrText(item.text, language);
        if (!text) continue;
        const isNumeric = numericProtection(text);
        if (!isNumeric && !HAS_MEANINGFUL_TOKEN.test(text)) {
            if (layout !== 'sparse') continue;
        }
        if (item.confidence < minConfidence) {
            if (!isNumeric) continue;
        }
        const bbox: OcrLine['bbox'] = {
            x0: Math.max(0, box.x),
            y0: Math.max(0, box.y),
            x1: Math.min(width, box.x + box.width),
            y1: Math.min(height, box.y + box.height),
        };
        if (bbox.x1 <= bbox.x0 || bbox.y1 <= bbox.y0) continue;

        const compactLen = text.replace(/\s+/gu, '').length;
        const tallVertical = (bbox.y1 - bbox.y0) > (bbox.x1 - bbox.x0) * 1.8 && compactLen >= 3;
        const vertical = !item.quarterTurn && !english && tallVertical && CJK_SCRIPT_PATTERN.test(text);
        const verticalMetrics = vertical || (tallVertical && (Boolean(item.quarterTurn) || (bbox.y1 - bbox.y0) > (bbox.x1 - bbox.x0) * 2.2));
        const metrics = estimateDocumentLineMetrics(text, bbox, verticalMetrics);
        const needsReview = (isNumeric && item.confidence < REVIEW_NUMERIC_CONFIDENCE)
            || (!isNumeric && item.confidence < REVIEW_TEXT_CONFIDENCE);

        const line: OcrLine = {
            text,
            bbox,
            baseline: metrics.baseline,
            fontSize: metrics.fontSize,
            ...(vertical ? {vertical: true as const} : {}),
            ...(needsReview ? {documentReview: true as const} : {}),
        };
        candidates.push({line, confidence: item.confidence});
    }

    // 优先保留高置信完整项，去除同一位置的重叠重复检测；冲突读数标记复核。
    candidates.sort((a, b) => b.confidence - a.confidence
        || ((b.line.bbox.x1 - b.line.bbox.x0) * (b.line.bbox.y1 - b.line.bbox.y0))
        - ((a.line.bbox.x1 - a.line.bbox.x0) * (a.line.bbox.y1 - a.line.bbox.y0)));

    const kept: ScoredDocumentLine[] = [];
    for (const candidate of candidates) {
        const duplicate = kept.find(existing =>
            Boolean(existing.line.vertical) === Boolean(candidate.line.vertical)
            && boxIntersectionOverSmaller(existing.line.bbox, candidate.line.bbox) >= 0.72,
        );
        if (!duplicate) {
            kept.push(candidate);
            continue;
        }
        if (duplicate.line.text.replace(/\s+/gu, '') !== candidate.line.text.replace(/\s+/gu, '')) {
            duplicate.line.documentReview = true;
        }
    }

    return kept
        .map(entry => entry.line)
        .sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
}
