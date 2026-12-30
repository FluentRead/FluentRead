/**
 * @file src/features/image-translation/layout/articleLayout.ts
 * 文件职责：基于 PageLayoutIR 几何与字形度量执行纯无 DOM 文章版面语义分析，识别主阅读列、正文基线节奏与段落语义角色。
 * 主要内容：识别 dominant xHeight 正文簇并判定 isArticle（含左对齐、背景一致性、最小正文长度与栏宽门限）；输出 columnLeftX/columnRightX、bodyXHeight 与 bodyBaselinePitch；并为 badge、inline-continuation、metadata、title、heading 与 body 标注 semanticRole。
 * 模块边界：仅通过 import type 依赖 sceneIr，无 DOM/像素扫描/网络/配置副作用，不修改输入 PageLayoutIR 对象。
 */
import type {
    ArticleLayoutProfile,
    ImageParagraphSemanticRole,
    ImageRgb,
    LayoutParagraph,
    PageLayoutIR,
} from '../core/sceneIr';

const HANDLE_OR_SUBREDDIT_RE = /^(?:r\/|u\/|@)\S/iu;
const RELATIVE_TIME_SEP_RE = /[•·|]\s*\d+\s*(?:[smhdwy]|(?:min|hr|day|wk|mo|yr)s?)\s*ago\b/iu;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

function maxChannelDiff(a: ImageRgb, b: ImageRgb): number {
    const dr = Math.abs(a[0] - b[0]);
    const dg = Math.abs(a[1] - b[1]);
    const db = Math.abs(a[2] - b[2]);
    return Math.max(dr, dg, db);
}

function median(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[sorted.length >> 1];
}

function percentile90(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.9))];
}

function isMetadataPattern(text: string): boolean {
    const trimmed = text.trim();
    return HANDLE_OR_SUBREDDIT_RE.test(trimmed) || RELATIVE_TIME_SEP_RE.test(trimmed);
}

function countCompactChars(text: string): number {
    return text.replace(/\s+/gu, '').length;
}

function countCjkChars(text: string): number {
    const matches = text.match(CJK_CHAR_RE);
    return matches ? matches.length : 0;
}

function pickDominantXHeightCluster(candidates: readonly LayoutParagraph[]): LayoutParagraph[] {
    let bestCluster: LayoutParagraph[] = [];
    let bestScore = -1;
    for (const seed of candidates) {
        const ref = Math.max(1, seed.xHeight);
        const cluster = candidates.filter(other => {
            const h = Math.max(1, other.xHeight);
            return Math.max(ref, h) / Math.min(ref, h) <= 1.25;
        });
        let chars = 0;
        let regularCount = 0;
        for (const para of cluster) {
            chars += countCompactChars(para.text);
            if (para.fontWeight < 600) regularCount += 1;
        }
        // 偏向常规字重且字符量最大的正文簇，避免短粗体标题抢占正文簇。
        const score = chars + regularCount * 20;
        if (score > bestScore) {
            bestScore = score;
            bestCluster = cluster;
        }
    }
    return bestCluster;
}

function hasConsistentBackground(paragraphs: readonly LayoutParagraph[]): boolean {
    let refBg = paragraphs[0].primaryBg;
    let bestMatches = 0;
    for (const seed of paragraphs) {
        const matches = paragraphs.filter(other => maxChannelDiff(other.primaryBg, seed.primaryBg) <= 24).length;
        if (matches > bestMatches) {
            bestMatches = matches;
            refBg = seed.primaryBg;
        }
    }
    const matching = paragraphs.filter(other => maxChannelDiff(other.primaryBg, refBg) <= 24).length;
    return matching * 4 >= paragraphs.length * 3;
}

function pickDominantColumnId(paragraphs: readonly LayoutParagraph[]): number {
    const charByCol = new Map<number, number>();
    for (const para of paragraphs) {
        charByCol.set(para.columnId, (charByCol.get(para.columnId) ?? 0) + countCompactChars(para.text));
    }
    let bestCol = paragraphs[0].columnId;
    let bestChars = -1;
    for (const [colId, chars] of charByCol) {
        if (chars > bestChars) {
            bestChars = chars;
            bestCol = colId;
        }
    }
    return bestCol;
}

/** 分析整页文章版面结构并为每个段落标注语义角色，返回附加 articleLayout 的新 PageLayoutIR。 */
export function analyzeArticleLayout(layout: PageLayoutIR): PageLayoutIR {
    const {paragraphs, width} = layout;
    if (paragraphs.length === 0) {
        return {
            ...layout,
            articleLayout: {
                isArticle: false,
                dominantColumnId: -1,
                columnLeftX: 0,
                columnRightX: 0,
                bodyParagraphIds: [],
                bodyXHeight: 0,
                bodyBaselinePitch: 0,
            },
        };
    }

    const proseCandidates = paragraphs.filter(para =>
        !para.isBadgeContainer
        && !para.hasLeftInlineSibling
        && para.align === 'left'
        && !para.preserveSource
        && !isMetadataPattern(para.text),
    );

    const cluster = pickDominantXHeightCluster(proseCandidates);
    const bodyXHeight = cluster.length > 0 ? median(cluster.map(p => p.xHeight)) : 0;
    const bodyCapHeight = cluster.length > 0 ? median(cluster.map(p => p.capHeight)) : 0;
    const leftEdgeTol = Math.max(bodyXHeight * 2.5, width * 0.06);
    const rawMedianLeftX = cluster.length > 0 ? median(cluster.map(p => p.bbox.x0)) : 0;
    const alignedCluster = cluster.filter(p => Math.abs(p.bbox.x0 - rawMedianLeftX) <= leftEdgeTol);
    const bodyPool = alignedCluster.filter(p => p.fontWeight < 600);
    const bodyCandidates = bodyPool.length >= 2 ? bodyPool : alignedCluster;

    const columnLeftX = bodyCandidates.length > 0 ? median(bodyCandidates.map(p => p.bbox.x0)) : 0;
    const columnRightX = bodyCandidates.length > 0 ? percentile90(bodyCandidates.map(p => p.bbox.x1)) : 0;
    const pitches = bodyCandidates
        .filter(p => p.sourceBoxes.length >= 2 && p.baselinePitch > 0)
        .map(p => p.baselinePitch);
    const bodyBaselinePitch = pitches.length > 0 ? median(pitches) : 0;
    const dominantColumnId = bodyCandidates.length > 0
        ? pickDominantColumnId(bodyCandidates)
        : pickDominantColumnId(paragraphs);

    const multiLineCount = bodyCandidates.filter(p => p.sourceBoxes.length >= 2).length;
    const totalChars = bodyCandidates.reduce((sum, p) => sum + countCompactChars(p.text), 0);
    const cjkChars = bodyCandidates.reduce((sum, p) => sum + countCjkChars(p.text), 0);
    const isArticle = bodyCandidates.length > 0
        && (multiLineCount >= 2 || bodyCandidates.length >= 3)
        && (totalChars >= 80 || cjkChars >= 20)
        && (columnRightX - columnLeftX) >= width * 0.4
        && hasConsistentBackground(bodyCandidates);

    const bodyIdSet = new Set(isArticle ? bodyCandidates.map(p => p.id) : []);
    const firstBodyY = bodyCandidates.length > 0
        ? Math.min(...bodyCandidates.map(p => p.bbox.y0))
        : Infinity;

    const titleCandidateYs: number[] = [];
    if (bodyXHeight > 0) {
        for (const para of paragraphs) {
            if (para.isBadgeContainer || para.hasLeftInlineSibling || para.preserveSource || isMetadataPattern(para.text)) continue;
            const isLarge = para.xHeight >= bodyXHeight * 1.25
                || (bodyCapHeight > 0 && para.capHeight >= bodyCapHeight * 1.25);
            if (isLarge && para.fontWeight >= 600 && para.bbox.y0 <= firstBodyY) {
                titleCandidateYs.push(para.bbox.y0);
            }
        }
    }
    const headerBoundaryY = titleCandidateYs.length > 0 ? Math.min(...titleCandidateYs) : firstBodyY;

    const annotatedParagraphs: LayoutParagraph[] = paragraphs.map(para => {
        let semanticRole: ImageParagraphSemanticRole | undefined;
        if (para.isBadgeContainer) {
            semanticRole = 'badge';
        } else if (para.hasLeftInlineSibling) {
            semanticRole = 'inline-continuation';
        } else if (para.preserveSource) {
            semanticRole = undefined;
        } else if (isMetadataPattern(para.text)) {
            semanticRole = 'metadata';
        } else if (bodyXHeight > 0) {
            const isLarge = para.xHeight >= bodyXHeight * 1.25
                || (bodyCapHeight > 0 && para.capHeight >= bodyCapHeight * 1.25);
            const isBold = para.fontWeight >= 600;
            const nearColumnLeft = para.bbox.x0 <= columnLeftX + leftEdgeTol;
            if (isLarge && isBold && para.bbox.y0 <= firstBodyY) {
                semanticRole = 'title';
            } else if (
                (isBold && para.sourceBoxes.length <= 2 && nearColumnLeft && !bodyIdSet.has(para.id))
                || (para.sourceBoxes.length === 1 && para.xHeight >= bodyXHeight * 1.35)
            ) {
                semanticRole = 'heading';
            } else if (
                para.bbox.y1 <= headerBoundaryY
                && para.sourceBoxes.length === 1
                && para.text.trim().length <= 48
                && para.xHeight <= bodyXHeight * 1.15
                && !isBold
            ) {
                semanticRole = 'metadata';
            } else if (
                bodyIdSet.has(para.id)
                || (
                    isArticle
                    && !isBold
                    && para.align === 'left'
                    && nearColumnLeft
                    && para.sourceBoxes.length >= 2
                    && para.xHeight <= bodyXHeight * 1.4
                )
            ) {
                semanticRole = 'body';
            }
        }
        return semanticRole ? {...para, semanticRole} : para;
    });

    const articleLayout: ArticleLayoutProfile = {
        isArticle,
        dominantColumnId,
        columnLeftX,
        columnRightX,
        bodyParagraphIds: isArticle ? bodyCandidates.map(p => p.id) : [],
        bodyXHeight,
        bodyBaselinePitch,
    };

    return {
        ...layout,
        paragraphs: annotatedParagraphs,
        articleLayout,
    };
}
