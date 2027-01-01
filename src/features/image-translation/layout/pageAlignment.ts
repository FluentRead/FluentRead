/**
 * @file src/features/image-translation/layout/pageAlignment.ts
 * 文件职责：仅消费 PageLayoutIR 几何与分栏结构推导段落水平对齐（left / center / right），避免在对齐阶段重复扫描原图像素。
 * 主要内容：依次综合多行内部左右与中心边线离散度、同栏或竖向叠放邻段轴线投票、行首独立图标与正文的联合居中投影、孤立段页中对称留白，以及沿同中心轴的居中传播；冲突投票互相抵消并默认回退左对齐。
 * 模块边界：纯无状态几何计算，仅通过 import type 依赖 sceneIr 类型；不读取 pixels、不修改传入 IR 对象，也不依赖 DOM、services 或上层 app。
 */
import type {ImageBox, ImageTextAlign, LayoutParagraph, PageLayoutIR} from '../core/sceneIr';

const boxWidth = (box: ImageBox) => box.x1 - box.x0;
const boxHeight = (box: ImageBox) => box.y1 - box.y0;
const boxCenterX = (box: ImageBox) => (box.x0 + box.x1) / 2;

function overlapsX(a: ImageBox, b: ImageBox, minRatio: number): boolean {
    const minDim = Math.min(boxWidth(a), boxWidth(b));
    if (minDim <= 0) return false;
    const overlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    return overlap > 0 && overlap >= minDim * minRatio;
}

function overlapsY(a: ImageBox, b: ImageBox, minRatio: number): boolean {
    const minDim = Math.min(boxHeight(a), boxHeight(b));
    if (minDim <= 0) return false;
    const overlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    return overlap > 0 && overlap >= minDim * minRatio;
}

function isEnvelopeBlocked(
    first: LayoutParagraph,
    second: LayoutParagraph,
    byY: readonly LayoutParagraph[],
): boolean {
    const x0 = Math.min(first.bbox.x0, second.bbox.x0);
    const y0 = Math.min(first.bbox.y0, second.bbox.y0);
    const x1 = Math.max(first.bbox.x1, second.bbox.x1);
    const y1 = Math.max(first.bbox.y1, second.bbox.y1);
    for (let k = 0; k < byY.length; k += 1) {
        const other = byY[k];
        if (other.bbox.y0 >= y1) break;
        if (
            other !== first
            && other !== second
            && other.bbox.x0 < x1
            && other.bbox.x1 > x0
            && other.bbox.y1 > y0
        ) {
            return true;
        }
    }
    return false;
}

/** 结合多行内部离散度、栏轴线投票、图标联合宽度投影、页中对称及中心轴传播推导整页段落对齐。 */
export function inferPageAlignments(
    layout: Pick<PageLayoutIR, 'width' | 'height' | 'lines' | 'paragraphs' | 'columns'>,
): Map<number, ImageTextAlign> {
    const result = new Map<number, ImageTextAlign>();
    const {width, lines, paragraphs} = layout;
    if (paragraphs.length === 0) return result;

    const lineById = new Map(lines.map(line => [line.id, line]));
    const internalResolved = new Set<number>();

    // 0. 胶囊/徽标强制内部居中，行内续写强制左对齐，均不被轴线投票或居中传播覆盖。
    for (const para of paragraphs) {
        if (para.isBadgeContainer) {
            result.set(para.id, 'center');
            internalResolved.add(para.id);
        } else if (para.hasLeftInlineSibling) {
            result.set(para.id, 'left');
            internalResolved.add(para.id);
        }
    }

    // 1. 多行段落内部左右与中心边线离散度判定；等宽模糊段落留给轴线与页中规则。
    for (const para of paragraphs) {
        if (internalResolved.has(para.id) || para.sourceBoxes.length < 2) continue;
        let minL = Infinity;
        let maxL = -Infinity;
        let minR = Infinity;
        let maxR = -Infinity;
        let minC = Infinity;
        let maxC = -Infinity;
        for (const box of para.sourceBoxes) {
            const cx = boxCenterX(box);
            if (box.x0 < minL) minL = box.x0;
            if (box.x0 > maxL) maxL = box.x0;
            if (box.x1 < minR) minR = box.x1;
            if (box.x1 > maxR) maxR = box.x1;
            if (cx < minC) minC = cx;
            if (cx > maxC) maxC = cx;
        }
        const dL = maxL - minL;
        const dR = maxR - minR;
        const dC = maxC - minC;
        if (dC + 2 < dL && dC + 2 < dR) {
            result.set(para.id, 'center');
            internalResolved.add(para.id);
        } else if (dR + 2 < dL && dR + 2 < dC) {
            result.set(para.id, 'right');
            internalResolved.add(para.id);
        } else if (dL + 2 < dR && dL + 2 < dC) {
            result.set(para.id, 'left');
            internalResolved.add(para.id);
        }
    }

    // 2. 竖向叠放邻段轴线投票（兼容同栏与卡片跨行同 X 轴对齐）。
    const byY = [...paragraphs].sort((a, b) => a.bbox.y0 - b.bbox.y0);
    const axisVotes = new Map<number, ImageTextAlign | undefined>();
    const addVote = (id: number, align: ImageTextAlign) => {
        axisVotes.set(id, axisVotes.has(id) && axisVotes.get(id) !== align ? undefined : align);
    };
    for (let i = 0; i < byY.length; i += 1) {
        const first = byY[i];
        if (first.isBadgeContainer || first.hasLeftInlineSibling) continue;
        const hA = Math.max(1, first.xHeight);
        const wA = boxWidth(first.bbox);
        const maxGapA = Math.max(hA * 8, 180);
        for (let j = i + 1; j < byY.length; j += 1) {
            const second = byY[j];
            if (second.bbox.y0 - first.bbox.y1 > maxGapA) break;
            if (second.isBadgeContainer || second.hasLeftInlineSibling) continue;
            const hB = Math.max(1, second.xHeight);
            const minH = Math.min(hA, hB);
            if (Math.max(hA, hB) > minH * 3.8) continue;
            const gap = Math.max(first.bbox.y0, second.bbox.y0) - Math.min(first.bbox.y1, second.bbox.y1);
            if (gap < -minH * 0.2 || gap > Math.max(minH * 8, 180)) continue;
            if (!overlapsX(first.bbox, second.bbox, 0.5)) continue;
            const wB = boxWidth(second.bbox);
            const widthDiff = Math.abs(wA - wB);
            if (widthDiff < Math.max(10, minH * 0.5)) continue;
            const dL = Math.abs(first.bbox.x0 - second.bbox.x0);
            const dR = Math.abs(first.bbox.x1 - second.bbox.x1);
            const dC = Math.abs(boxCenterX(first.bbox) - boxCenterX(second.bbox));
            const align: ImageTextAlign | undefined =
                dC <= Math.max(4, minH * 0.25) && dL >= widthDiff * 0.35 && dR >= widthDiff * 0.35
                    ? 'center'
                    : dL <= Math.max(3, minH * 0.2) && dR >= widthDiff * 0.7
                        ? 'left'
                        : dR <= Math.max(3, minH * 0.2) && dL >= widthDiff * 0.7
                            ? 'right'
                            : undefined;
            if (!align || isEnvelopeBlocked(first, second, byY)) continue;
            addVote(first.id, align);
            addVote(second.id, align);
        }
    }
    for (const [id, vote] of axisVotes) {
        if (vote && !internalResolved.has(id)) result.set(id, vote);
    }

    // 3. 图标间隙联合投影 + 页中对称检查（无横向同伴的独立段落）。
    const pageCenter = width / 2;
    const minMargin = Math.max(12, width * 0.08);
    const centerTol = Math.max(6, width * 0.015);
    for (const para of byY) {
        if (result.get(para.id) === 'center' || internalResolved.has(para.id)) continue;
        const vote = axisVotes.get(para.id);
        if (vote === 'left' || vote === 'right') continue;
        let hasPeer = false;
        for (let k = 0; k < byY.length; k += 1) {
            const other = byY[k];
            if (other.bbox.y0 >= para.bbox.y1) break;
            if (other !== para && overlapsY(para.bbox, other.bbox, 0.35)) {
                hasPeer = true;
                break;
            }
        }
        if (hasPeer) continue;

        let spanX0 = para.bbox.x0;
        const spanX1 = para.bbox.x1;
        let usedIconSpan = false;
        if (para.lineIds.length === 1) {
            const iconBox = lineById.get(para.lineIds[0])?.iconSplitBox;
            if (iconBox) {
                spanX0 = Math.min(spanX0, iconBox.x0);
                usedIconSpan = true;
            }
        }
        const tol = usedIconSpan ? Math.max(8, width * 0.02) : centerTol;
        if (
            spanX0 >= minMargin
            && width - spanX1 >= minMargin
            && Math.abs((spanX0 + spanX1) / 2 - pageCenter) <= tol
        ) {
            result.set(para.id, 'center');
        }
    }

    // 4. 沿竖直同中心轴传播居中提示，使等宽兄弟行（如卡片第一列）继承同伴居中结论。
    const queue: LayoutParagraph[] = [];
    const queued = new Set<number>();
    for (const para of byY) {
        if (result.get(para.id) === 'center' && !para.isBadgeContainer) {
            queue.push(para);
            queued.add(para.id);
        }
    }
    for (let head = 0; head < queue.length; head += 1) {
        const anchor = queue[head];
        const cxA = boxCenterX(anchor.bbox);
        const hA = Math.max(1, anchor.xHeight);
        const maxGapA = Math.max(hA * 8, 180);
        for (let k = 0; k < byY.length; k += 1) {
            const cand = byY[k];
            if (cand.bbox.y0 - anchor.bbox.y1 > maxGapA) break;
            if (cand === anchor || queued.has(cand.id) || internalResolved.has(cand.id)) continue;
            const vote = axisVotes.get(cand.id);
            if (vote === 'left' || vote === 'right') continue;
            const minH = Math.min(hA, Math.max(1, cand.xHeight));
            const gap = Math.max(anchor.bbox.y0, cand.bbox.y0) - Math.min(anchor.bbox.y1, cand.bbox.y1);
            if (gap < -minH * 0.2 || gap > Math.max(minH * 8, 180)) continue;
            if (!overlapsX(anchor.bbox, cand.bbox, 0.5)) continue;
            if (Math.abs(cxA - boxCenterX(cand.bbox)) > Math.max(4, minH * 0.25)) continue;
            if (isEnvelopeBlocked(anchor, cand, byY)) continue;
            result.set(cand.id, 'center');
            queue.push(cand);
            queued.add(cand.id);
        }
    }

    for (const para of paragraphs) {
        if (!result.has(para.id)) result.set(para.id, 'left');
    }
    return result;
}
