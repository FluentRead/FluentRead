/**
 * @file src/features/document-translation/core/pdfOutlineMatch.ts
 * 文件职责：把 PDF 原生书签标题与解析出的页面文本块进行确定性匹配，并按书签与正文编号差异规范化对应的译文标题。
 * 主要内容：提供 Unicode/连字符/引号归一、章节编号前缀提取、按精确→去编号→宽松标点与标题优先的分层块匹配（支持按纵坐标消歧与导出侧歧义拒绝），以及译文标题前缀对齐。
 * 模块边界：仅包含无副作用的纯文本匹配与格式化算法，不访问 DOM、PDF.js、pdf-lib 或网络；供 PdfReader 侧栏目录与 pdfOutline 导出书签复用。
 */
import {hasDistinctTranslation} from '@/src/core/translation/result';

export interface PdfOutlinePrefix {
    prefix: string;
    numbering: string;
    rest: string;
}

export interface PdfOutlineMatchCandidate {
    segmentIndex: number;
    source: string;
    isHeading: boolean;
    y?: number;
}

export interface PdfOutlineMatchOptions {
    /** 原生书签目的地纵坐标（> 0 时用于同级多候选就近消歧）。 */
    targetY?: number;
    /** 无纵坐标且同级命中多个候选时返回 undefined，避免猜测重复标题。 */
    rejectAmbiguous?: boolean;
}

const OUTLINE_PREFIX_PATTERNS: readonly RegExp[] = [
    /^((?:chapter|section|part|appendix|unit|lesson|module)\s+(?:[IVXLC]+|\d{1,3}(?:\.\d{1,3})*|[A-Z](?:\.\d{1,3})*))(?:\s*[.:：、]\s*|\s+[-–—]\s+|\s+)(.+)$/iu,
    /^(第\s*[0-9一二三四五六七八九十百千万零〇]+\s*[章节部分篇卷回讲课条])(?:\s*[.:：、\-–—]\s*|\s+)(.+)$/u,
    /^([(（]\d{1,3}[)）])\s*(.+)$/u,
    /^(\d{1,3}(?:\.\d{1,3})*)(?:\.(?:\s+|(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]))|\)\s*|:\s+|\s*[、：]\s*|\s+[-–—]\s+|\s+|(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]))(.+)$/u,
    /^([A-Z]\.\d{1,3}(?:\.\d{1,3})*|[IVXLC]{1,6}(?=[.):])|[A-Z])(?:\.\s+|\)\s+|:\s+|\s*[、：]\s*|\s+[-–—]\s+|\s+)(.+)$/u,
];

/** 规范化书签与正文标题：处理连字、全角字符、各类破折号/引号、空白及大小写差异。 */
export function normalizePdfOutlineText(value: string): string {
    return value
        .normalize('NFKC')
        .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/gu, '-')
        .replace(/[‘’‚‛]/gu, '\'')
        .replace(/[“”„‟]/gu, '"')
        .replace(/\s+/gu, ' ')
        .trim()
        .toLocaleLowerCase();
}

/** 提取常见的章节/附录/数字编号前缀，保留非空正文部分以便与无编号书签互配。 */
export function extractPdfOutlinePrefix(value: string): PdfOutlinePrefix | undefined {
    const trimmed = value.trim();
    for (const pattern of OUTLINE_PREFIX_PATTERNS) {
        const match = pattern.exec(trimmed);
        const rest = match?.[2]?.trim();
        if (!match || !rest) continue;
        return {
            prefix: trimmed.slice(0, trimmed.length - rest.length),
            numbering: match[1].replace(/\s+/gu, ' ').trim(),
            rest,
        };
    }
    return undefined;
}

function normalizeNumbering(value: string): string {
    return normalizePdfOutlineText(value).replace(/\s+/gu, '');
}

function normalizeOutlineLoose(value: string): string {
    return normalizePdfOutlineText(value)
        .replace(/[*†‡§¶]+$/u, '')
        .replace(/[\s\-/,:;.!?()[\]'"]+$/u, '')
        .replace(/[\s\-/,:;.!?()[\]'"]+/gu, ' ')
        .trim();
}

/**
 * 在目标页候选块中匹配原生书签：按精确匹配 → 去编号匹配 → 宽松标点/连字符匹配分层，
 * 每层内优先标题块；同层多候选时可用纵坐标就近消歧或在导出场景拒绝猜测。
 */
export function matchPdfOutlineCandidate<T extends PdfOutlineMatchCandidate>(
    outlineSource: string,
    candidates: readonly T[],
    options: PdfOutlineMatchOptions = {},
): T | undefined {
    const targetExact = normalizePdfOutlineText(outlineSource);
    if (!targetExact) return undefined;
    const targetPrefix = extractPdfOutlinePrefix(outlineSource);
    const targetStripped = normalizePdfOutlineText(targetPrefix ? targetPrefix.rest : outlineSource);
    const targetLoose = normalizeOutlineLoose(targetPrefix ? targetPrefix.rest : outlineSource);

    let bestTier = Infinity;
    let bestMatches: T[] = [];
    for (const candidate of candidates) {
        const candExact = normalizePdfOutlineText(candidate.source);
        if (!candExact) continue;
        let tier = Infinity;
        if (candExact === targetExact) {
            tier = candidate.isHeading ? 1 : 2;
        } else {
            const candPrefix = extractPdfOutlinePrefix(candidate.source);
            const candStripped = normalizePdfOutlineText(candPrefix ? candPrefix.rest : candidate.source);
            if (candStripped === targetStripped) {
                tier = candidate.isHeading ? 3 : 4;
            } else if (targetLoose) {
                const candLoose = normalizeOutlineLoose(candPrefix ? candPrefix.rest : candidate.source);
                if (candLoose === targetLoose) tier = candidate.isHeading ? 5 : 6;
            }
        }
        if (tier === Infinity) continue;
        if (tier < bestTier) {
            bestTier = tier;
            bestMatches = [candidate];
        } else if (tier === bestTier) {
            bestMatches.push(candidate);
        }
    }

    if (!bestMatches.length) return undefined;
    if (bestMatches.length === 1) return bestMatches[0];
    if (options.targetY !== undefined && options.targetY > 0) {
        let closest = bestMatches[0];
        let minDistance = Math.abs((closest.y ?? 0) - options.targetY);
        for (let index = 1; index < bestMatches.length; index += 1) {
            const candidate = bestMatches[index];
            const distance = Math.abs((candidate.y ?? 0) - options.targetY);
            if (distance < minDistance) {
                minDistance = distance;
                closest = candidate;
            }
        }
        return closest;
    }
    return options.rejectAmbiguous ? undefined : bestMatches[0];
}

/**
 * 将匹配到的正文片段译文对齐到原生书签形式：先按正文原文校验确已翻译，
 * 当正文带编号而原生书签不带编号时去除对应的重复编号前缀；反之补齐书签原有编号。
 */
export function resolvePdfOutlineTranslation(
    outlineSource: string,
    segmentSource: string,
    translation: string | undefined,
): string | undefined {
    const trimmed = translation?.trim();
    if (!trimmed) return undefined;
    const compareSource = segmentSource.trim() || outlineSource.trim();
    if (!hasDistinctTranslation(compareSource, trimmed)) return undefined;
    const outlinePrefix = extractPdfOutlinePrefix(outlineSource);
    const segmentPrefix = extractPdfOutlinePrefix(segmentSource);
    let formatted = translation!;
    if (!outlinePrefix && segmentPrefix) {
        const translationPrefix = extractPdfOutlinePrefix(trimmed);
        if (translationPrefix && normalizeNumbering(translationPrefix.numbering) === normalizeNumbering(segmentPrefix.numbering)) {
            formatted = translationPrefix.rest;
        }
    } else if (outlinePrefix && !segmentPrefix && !extractPdfOutlinePrefix(trimmed)) {
        formatted = `${outlinePrefix.prefix}${trimmed}`;
    }
    return hasDistinctTranslation(outlineSource, formatted) ? formatted : undefined;
}
