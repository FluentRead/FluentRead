/**
 * @file src/features/image-translation/paragraphs.ts
 * 文件职责：将普通图片的 OCR 物理行恢复成可整段翻译与回填的文本区域。
 * 主要内容：按行距、字号、对齐和遮挡关系合并连续正文，续行与扫描早停共用完整源像素间距，避免缩放还原的亚像素差异拆开相邻行；紧凑表单与表格行在相邻对齐栏存在受保护独立项、三栏及以上非换行短单元格网格、或左栏短标签配右栏非连续正文时保守否决纵向合段，防止 UI 表单与数据表串行同时保留三栏换行卡片正文；竖排以从右到左的列序复用相同的邻接与遮挡约束，保留逐列擦除框；大输入首次尝试合段时建立有界深度的遮挡索引，暂时排除当前段成员并在结束后恢复，跳过无关区域及成员子树；保留标题、列表、栏位边界、原始擦除框与字号上限，并按完整 Unicode 码点衔接两侧 CJK 续行。
 * 可选续行：只为私有同帧布局证据指定的当前真实后继延长扫描和豁免大行距，完整段成员、数字与其他物理遮挡仍须通过；缺失、失效、已使用或被过滤的目标沿用旧早停，竖排投影不继承此能力。
 * 同行拼合：仅在同帧像素证据显式提供 `permitsHorizontal` 时，横排物理片段在字号相近、词间间距合理、非纯数值/句柄/列表/栏对齐/遮挡且经像素连续核验通过后自左向右拼合，未拼合项保持原引用，竖向合段时按原片段展开检查barrier-veto。
 * 注音归属：明确附属的日文读音不重复进入正文，占用框参与相邻列的布局，正文与注音仍按原始物理框分别擦除并保留注音记录。
 * 模块边界：只处理原图坐标与识别文本，不运行 OCR、不调用翻译或 Canvas；漫画仍使用其气泡分组策略。
 */
import type {OcrLine} from '@/src/shared/image/types';
import {endsEastAsianText, startsEastAsianText} from './textBoundary';
import {attachImageRuby} from './ruby';
export interface ImageTextRegion extends OcrLine {
    sourceBoxes?: OcrLine['bbox'][];
    /** 顺时针转多少个直角可读原文，用于把横排译文放回原方向。 */
    quarterTurn?: 1 | -1;
    /** 粗检测框覆盖画面，需保留其原像素。 */
    preserveSource?: true;
    /** 不可信数值的物理保护框，不参与翻译或阅读。 */
    guardOnly?: true;
    numericUncertain?: true;
    /** 典型源行字形高度，用于限制译文字号；不是合并段落的总高度。 */
    fontSize?: number;
    textAlign?: 'left' | 'center' | 'right';
}
/** 当前源行的私有像素布局证据，可豁免大行距、在像素屏障存在时否决近距合段或显式许可水平词间拼合；不能更改方向、字号、对齐、列表或擦除框。 */
export interface ImageParagraphContinuations {
    successor(previous:ImageTextRegion):ImageTextRegion|undefined;
    permits(previous:ImageTextRegion,next:ImageTextRegion,members:readonly ImageTextRegion[],bounds:OcrLine['bbox']):boolean;
    forbids?(previous:ImageTextRegion,next:ImageTextRegion):boolean;
    permitsHorizontal?(left:ImageTextRegion,right:ImageTextRegion):boolean;
}
const height = (line: ImageTextRegion) => line.fontSize ?? line.bbox.y1 - line.bbox.y0;
const listStart = /^(?:[•●▪‣]|\d+[.)、]\s*|[-–—]\s|[A-Za-z][.)]\s)/u;
const socialHandle = /^@[A-Za-z0-9_.-]{2,}$/u;
const keyValueLine = /^[^:：]{1,40}[:：]\s*\S/u;
const numericOrSymbol = /^[\d.,%+\-/:()°]+$/u;
function union(a: OcrLine['bbox'], b: OcrLine['bbox']): OcrLine['bbox'] {
    return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
}
/** 将同一物理行的拆散源框归并为按行排序的包络副本，不修改输入数组或源框对象。 */
export function groupSourceBoxesIntoRows(boxes: readonly OcrLine['bbox'][]): OcrLine['bbox'][] {
    const sorted = boxes.map(box => ({...box})).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const rows: OcrLine['bbox'][] = [];
    for (const box of sorted) {
        const last = rows[rows.length - 1];
        if (last) {
            const hA = last.y1 - last.y0, hB = box.y1 - box.y0;
            const vOverlap = Math.min(last.y1, box.y1) - Math.max(last.y0, box.y0);
            if (vOverlap >= Math.min(hA, hB) * 0.5) {
                last.x0 = Math.min(last.x0, box.x0);
                last.y0 = Math.min(last.y0, box.y0);
                last.x1 = Math.max(last.x1, box.x1);
                last.y1 = Math.max(last.y1, box.y1);
                continue;
            }
        }
        rows.push(box);
    }
    return rows;
}
interface Metrics {
    minHeight: number;
    maxHeight: number;
    minLeft: number;
    maxLeft: number;
    minRight: number;
    maxRight: number;
    minCenter: number;
    maxCenter: number;
}
function metrics(line: ImageTextRegion): Metrics {
    const center = (line.bbox.x0 + line.bbox.x1) / 2, size = height(line);
    return { minHeight: size, maxHeight: size, minLeft: line.bbox.x0, maxLeft: line.bbox.x0,
        minRight: line.bbox.x1, maxRight: line.bbox.x1, minCenter: center, maxCenter: center };
}
function extend(current: Metrics, line: ImageTextRegion, size: number): Metrics {
    const left = line.bbox.x0, right = line.bbox.x1, center = (left + right) / 2;
    return { minHeight: Math.min(current.minHeight, size), maxHeight: Math.max(current.maxHeight, size),
        minLeft: Math.min(current.minLeft, left), maxLeft: Math.max(current.maxLeft, left),
        minRight: Math.min(current.minRight, right), maxRight: Math.max(current.maxRight, right),
        minCenter: Math.min(current.minCenter, center), maxCenter: Math.max(current.maxCenter, center) };
}
function hasSharedAlignment(state: Metrics): boolean {
    const tolerance = state.minHeight * 0.8;
    return state.maxLeft - state.minLeft <= tolerance
        || state.maxRight - state.minRight <= tolerance
        || state.maxCenter - state.minCenter <= tolerance;
}
function resolveParagraphAlignment(state: Metrics): NonNullable<ImageTextRegion['textAlign']> {
    const dL = state.maxLeft - state.minLeft;
    const dR = state.maxRight - state.minRight;
    const dC = state.maxCenter - state.minCenter;
    const tol = state.minHeight * 0.8;
    const margin = Math.max(2, state.minHeight * 0.15);
    if (dC <= tol && dC + margin <= dL && dC + margin <= dR)
        return 'center';
    if (dR <= tol && dR + margin <= dL)
        return 'right';
    if (dL <= tol)
        return 'left';
    if (dR <= tol)
        return 'right';
    return 'center';
}
/** 比较完整源像素间距；ULP 项只稳定整数格边缘，不充当额外的物理行距。
 * 修正量只取比较端点，早停采用较大行高时也不能改变同一间距的像素格。
 */
function beyondLineGap(previousEnd: number, nextStart: number, size: number): boolean {
    const roundoff = 4 * Number.EPSILON * Math.max(1, Math.abs(previousEnd), Math.abs(nextStart));
    return Math.floor(nextStart - previousEnd + roundoff) > Math.floor(size * 0.65 + roundoff);
}
function continues(previous: ImageTextRegion, state: Metrics, next: ImageTextRegion,physical:Set<ImageTextRegion>,permitGap?:()=>boolean): Metrics | undefined {
    if (next.vertical || (next.sourceBoxes&&!physical.has(next)) || listStart.test(next.text)
        || socialHandle.test(previous.text.trim()) || socialHandle.test(next.text.trim()))
        return;
    const size = height(next), small = Math.min(state.minHeight, size);
    if (Math.max(state.maxHeight, size) > small * 1.3)
        return;
    const pairSmall = Math.min(height(previous), size);
    const gap = next.bbox.y0 - previous.bbox.y1;
    // 只连接下一物理行；同一行的控件、明显段间空白和重叠识别不参与合段。
    if (gap < -pairSmall * 0.15 || (beyondLineGap(previous.bbox.y1, next.bbox.y0, pairSmall)&&!permitGap?.())
        || next.bbox.y0 - previous.bbox.y0 < pairSmall * 0.7)
        return;
    // 同行控件和不连续行先退出，不为无法合段的标签分配对齐统计对象。
    const proposed = extend(state, next, size);
    return hasSharedAlignment(proposed) ? proposed : undefined;
}
function joinLines(previous: string, next: string): string {
    if (!previous)
        return next;
    if (previous.endsWith('\u00ad'))
        return previous.slice(0, -1) + next;
    // 硬连字符可能属于复合词，保留它；只有明确的软连字符才可删除。
    if (/\p{L}-$/u.test(previous) && /^\p{L}/u.test(next))
        return previous + next;
    const cjk = endsEastAsianText(previous) && startsEastAsianText(next);
    const punctuation = /^[,.;:!?%。，、！？：；)\]}’”]/u.test(next) || /[([{‘“]$/u.test(previous);
    return previous + (cjk || punctuation ? '' : ' ') + next;
}

interface ObstructionNode {
    bbox: OcrLine['bbox'];
    count: number;
    parent?: ObstructionNode;
    left?: ObstructionNode;
    right?: ObstructionNode;
}

/** 叶子保持源框，父框只包围参与遮挡的区域；已使用的其他段和重复对象仍保留原语义。 */
function createObstructionIndex(lines: ImageTextRegion[]) {
    const leaves = new Map<ImageTextRegion, ObstructionNode[]>();
    function build(start: number, end: number): ObstructionNode {
        if (end - start === 1) {
            const region = lines[start];
            const node = {bbox: region.bbox, count: 1};
            const occurrences = leaves.get(region) ?? [];
            occurrences.push(node);
            leaves.set(region, occurrences);
            return node;
        }
        const middle = Math.floor((start + end) / 2);
        const left = build(start, middle), right = build(middle, end);
        const node = {bbox: union(left.bbox, right.bbox), count: left.count + right.count, left, right};
        left.parent = right.parent = node;
        return node;
    }
    const root = build(0, lines.length);
    function setIncluded(region: ImageTextRegion, included: boolean): void {
        for (const leaf of leaves.get(region)!) {
            if (leaf.count === Number(included)) continue;
            for (let node: ObstructionNode | undefined = leaf; node; node = node.parent) {
                node.count += included ? 1 : -1;
                if (node.left) {
                    // 暂时排除的一栏不能继续扩大父框，否则相邻栏会让查询仍遍历全部成员。
                    const a = node.left.count ? node.left.bbox : node.right!.bbox;
                    const b = node.right!.count ? node.right!.bbox : a;
                    node.bbox.x0 = Math.min(a.x0, b.x0);
                    node.bbox.y0 = Math.min(a.y0, b.y0);
                    node.bbox.x1 = Math.max(a.x1, b.x1);
                    node.bbox.y1 = Math.max(a.y1, b.y1);
                }
            }
        }
    }
    function intersects(node: ObstructionNode, box: OcrLine['bbox']): boolean {
        const b = node.bbox;
        if (!node.count || b.x0 >= box.x1 || b.x1 <= box.x0 || b.y0 >= box.y1 || b.y1 <= box.y0) return false;
        if (node.left) return intersects(node.left, box) || intersects(node.right!, box);
        // 叶子保留严格比较，非有限坐标不能因父节点剪枝失效而成为有效遮挡。
        return b.x0 < box.x1 && b.x1 > box.x0 && b.y0 < box.y1 && b.y1 > box.y0;
    }
    return {setIncluded, intersects: (box: OcrLine['bbox']) => intersects(root, box)};
}

function alignedColumn(a: ImageTextRegion, b: ImageTextRegion): boolean {
    const tol = Math.min(height(a), height(b)) * 0.8;
    const leftDiff = Math.abs(a.bbox.x0 - b.bbox.x0);
    const rightDiff = Math.abs(a.bbox.x1 - b.bbox.x1);
    const centerDiff = Math.abs(a.bbox.x0 + a.bbox.x1 - b.bbox.x0 - b.bbox.x1) / 2;
    const overlap = Math.min(a.bbox.x1, b.bbox.x1) - Math.max(a.bbox.x0, b.bbox.x0);
    return Math.min(leftDiff, rightDiff, centerDiff) <= tol
        || overlap >= Math.min(a.bbox.x1 - a.bbox.x0, b.bbox.x1 - b.bbox.x0) * 0.5;
}

function sameRowPeers(lines: ImageTextRegion[], targetIdx: number): {left: ImageTextRegion[]; right: ImageTextRegion[]} {
    const target = lines[targetIdx], targetH = height(target), left: ImageTextRegion[] = [], right: ImageTextRegion[] = [];
    const inspect = (other: ImageTextRegion) => {
        if (other.vertical || other.guardOnly) return;
        const otherH = height(other);
        const vOverlap = Math.min(other.bbox.y1, target.bbox.y1) - Math.max(other.bbox.y0, target.bbox.y0);
        if (vOverlap < Math.min(targetH, otherH) * 0.35) return;
        if (other.bbox.x1 <= target.bbox.x0) left.push(other);
        else if (other.bbox.x0 >= target.bbox.x1) right.push(other);
    };
    for (let k = targetIdx - 1; k >= 0 && target.bbox.y0 - lines[k].bbox.y0 <= targetH * 2; k--) inspect(lines[k]);
    for (let k = targetIdx + 1; k < lines.length && lines[k].bbox.y0 < target.bbox.y1; k++) inspect(lines[k]);
    left.sort((a, b) => a.bbox.x0 - b.bbox.x0);
    right.sort((a, b) => a.bbox.x0 - b.bbox.x0);
    return {left, right};
}

function hasAlignedGridColumns(rowA: ImageTextRegion[], rowB: ImageTextRegion[]): boolean {
    if (rowA.length < 3 || rowB.length < 3) return false;
    const matched = new Set<ImageTextRegion>();
    let columns = 0;
    for (const cellA of rowA) {
        const match = rowB.find(cellB => cellB !== cellA && !matched.has(cellB) && alignedColumn(cellA, cellB));
        if (match) {
            matched.add(match);
            if (++columns >= 3) return true;
        }
    }
    return false;
}

function firstWordWidth(region: ImageTextRegion): number {
    const trimmed = region.text.trim();
    const width = region.bbox.x1 - region.bbox.x0;
    const token = trimmed.split(/\s+/u)[0];
    return startsEastAsianText(trimmed)
        ? width / Array.from(trimmed).length
        : width * (token.length / Math.max(1, trimmed.length));
}

function canStitchFragment(line: ImageTextRegion, physical: Set<ImageTextRegion>): boolean {
    return !line.vertical && !line.guardOnly && !line.numericUncertain && !line.quarterTurn
        && !line.preserveSource && !line.ruby?.length && (!line.sourceBoxes || physical.has(line));
}

interface HorizontalStitchSpatialIndex {
    readonly leftPeeredByX0: readonly ImageTextRegion[];
    readonly ySorted: readonly ImageTextRegion[];
    readonly prefixMaxY1: readonly number[];
}

function buildHorizontalStitchSpatialIndex(input: ImageTextRegion[]): HorizontalStitchSpatialIndex {
    const horizontal: Array<{region: ImageTextRegion; h: number}> = [];
    for (const region of input) {
        if (!region.vertical) horizontal.push({region, h: height(region)});
    }
    horizontal.sort((a, b) => a.region.bbox.y0 - b.region.bbox.y0 || a.region.bbox.x0 - b.region.bbox.x0);
    const hasLeftPeer = new Set<ImageTextRegion>();
    const active: Array<{region: ImageTextRegion; h: number}> = [];
    for (const current of horizontal) {
        const curBox = current.region.bbox;
        let write = 0;
        for (let idx = 0; idx < active.length; idx++) {
            const prev = active[idx]!;
            const prevBox = prev.region.bbox;
            if (prevBox.y1 <= curBox.y0) continue;
            active[write++] = prev;
            const vOverlap = Math.min(prevBox.y1, curBox.y1) - Math.max(prevBox.y0, curBox.y0);
            const minOverlap = Math.min(prev.h, current.h) * 0.35;
            if (vOverlap < minOverlap) continue;
            if (prevBox.x1 <= curBox.x0) hasLeftPeer.add(current.region);
            else if (curBox.x1 <= prevBox.x0) hasLeftPeer.add(prev.region);
        }
        active.length = write;
        active.push(current);
    }
    const leftPeeredByX0 = [...hasLeftPeer].sort((a, b) => a.bbox.x0 - b.bbox.x0);
    const ySorted = [...input].sort((a, b) => a.bbox.y0 - b.bbox.y0);
    const prefixMaxY1 = new Array<number>(ySorted.length);
    let maxY1 = -Infinity;
    for (let idx = 0; idx < ySorted.length; idx++) {
        const y1 = ySorted[idx]!.bbox.y1;
        if (y1 > maxY1) maxY1 = y1;
        prefixMaxY1[idx] = maxY1;
    }
    return {leftPeeredByX0, ySorted, prefixMaxY1};
}

function hasColumnPeerToLeft(
    spatial: HorizontalStitchSpatialIndex,
    left: ImageTextRegion,
    right: ImageTextRegion,
    smallH: number,
): boolean {
    const candidates = spatial.leftPeeredByX0;
    const minX0 = right.bbox.x0 - smallH * 0.5;
    const maxX0 = right.bbox.x0 + smallH * 0.5;
    let lo = 0;
    let hi = candidates.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (candidates[mid]!.bbox.x0 < minX0) lo = mid + 1;
        else hi = mid;
    }
    for (let idx = lo; idx < candidates.length; idx++) {
        const other = candidates[idx]!;
        if (other.bbox.x0 > maxX0) break;
        if (other === left || other === right
            || (other.bbox.y1 > right.bbox.y0 && other.bbox.y0 < right.bbox.y1)) continue;
        return true;
    }
    return false;
}

function hasGapObstruction(
    spatial: HorizontalStitchSpatialIndex,
    left: ImageTextRegion,
    right: ImageTextRegion,
    gapBox: OcrLine['bbox'],
): boolean {
    const {ySorted, prefixMaxY1} = spatial;
    let lo = 0;
    let hi = ySorted.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ySorted[mid]!.bbox.y0 < gapBox.y1) lo = mid + 1;
        else hi = mid;
    }
    for (let idx = lo - 1; idx >= 0 && prefixMaxY1[idx]! > gapBox.y0; idx--) {
        const other = ySorted[idx]!;
        if (other === left || other === right) continue;
        if (other.bbox.x0 < gapBox.x1 && other.bbox.x1 > gapBox.x0
            && other.bbox.y0 < gapBox.y1 && other.bbox.y1 > gapBox.y0) {
            return true;
        }
    }
    return false;
}

function stitchSameLineFragments(
    input: ImageTextRegion[],
    physical: Set<ImageTextRegion>,
    permitsHorizontal: (left: ImageTextRegion, right: ImageTextRegion) => boolean,
): {lines: ImageTextRegion[]; physical: Set<ImageTextRegion>; originMembers: Map<ImageTextRegion, readonly ImageTextRegion[]>} {
    const originMembers = new Map<ImageTextRegion, readonly ImageTextRegion[]>();
    const localPhysical = new Set(physical);
    const lines: ImageTextRegion[] = [];
    const records: Array<{region: ImageTextRegion; x0: number; y0: number; x1: number; y1: number; h: number; midY: number}> = [];
    for (const region of input) {
        if (!canStitchFragment(region, physical)) {
            lines.push(region);
            continue;
        }
        const {x0, y0, x1, y1} = region.bbox;
        records.push({region, x0, y0, x1, y1, h: region.fontSize ?? y1 - y0, midY: (y0 + y1) / 2});
    }
    records.sort((a, b) => a.midY - b.midY || a.x0 - b.x0);
    let spatial: HorizontalStitchSpatialIndex | undefined;
    let start = 0;
    while (start < records.length) {
        let end = start + 1;
        while (end < records.length
            && records[end].midY - records[end - 1].midY <= Math.max(records[end - 1].h, records[end].h) * 0.41) {
            end++;
        }
        if (end - start === 1) {
            lines.push(records[start].region);
            start = end;
            continue;
        }
        const band = records.slice(start, end).sort((a, b) => a.x0 - b.x0 || a.y0 - b.y0);
        const used = new Set<number>();
        for (let i = 0; i < band.length; i++) {
            if (used.has(i)) continue;
            used.add(i);
            const chain = [band[i]];
            let tail = band[i];
            for (let j = i + 1; j < band.length; j++) {
                if (used.has(j)) continue;
                const right = band[j];
                if (right.x0 - tail.x1 > tail.h * 1.1) break;
                const leftText = tail.region.text.trim(), rightText = right.region.text.trim();
                if (numericOrSymbol.test(leftText) || numericOrSymbol.test(rightText)
                    || /[:：]$/u.test(leftText) || listStart.test(rightText)
                    || socialHandle.test(leftText) || socialHandle.test(rightText)) continue;
                const smallH = Math.min(tail.h, right.h), maxH = Math.max(tail.h, right.h);
                const vOverlap = Math.min(tail.y1, right.y1) - Math.max(tail.y0, right.y0);
                if (maxH > smallH * 1.45 || vOverlap < smallH * 0.65 || Math.abs(tail.midY - right.midY) > maxH * 0.28) continue;
                const gapX = right.x0 - tail.x1;
                if (gapX < -smallH * 0.15 || gapX > Math.min(maxH * 0.85, smallH * 1.1)) continue;
                if (/[.!?。！？]$/u.test(leftText) && gapX > smallH * 0.55) continue;
                spatial ??= buildHorizontalStitchSpatialIndex(input);
                if (hasColumnPeerToLeft(spatial, tail.region, right.region, smallH)) continue;
                const gapBox = {
                    x0: tail.x1,
                    y0: Math.min(tail.y0, right.y0),
                    x1: right.x0,
                    y1: Math.max(tail.y1, right.y1),
                };
                if (gapBox.x1 > gapBox.x0 && hasGapObstruction(spatial, tail.region, right.region, gapBox)) continue;
                if (!permitsHorizontal(tail.region, right.region)) continue;
                chain.push(right);
                used.add(j);
                tail = right;
            }
            if (chain.length === 1) {
                lines.push(chain[0].region);
            } else {
                let widest = chain[0];
                for (let k = 1; k < chain.length; k++) {
                    if (chain[k].x1 - chain[k].x0 > widest.x1 - widest.x0) widest = chain[k];
                }
                const members = chain.map(entry => entry.region);
                const stitched: ImageTextRegion = {
                    text: members.map(member => member.text).reduce(joinLines, ''),
                    bbox: chain.reduce((acc, entry) => union(acc, entry), chain[0].region.bbox),
                    sourceBoxes: members.flatMap(member => (member.sourceBoxes ?? [member.bbox]).map(box => ({...box}))),
                    fontSize: widest.h,
                };
                localPhysical.add(stitched);
                originMembers.set(stitched, members);
                lines.push(stitched);
            }
        }
        start = end;
    }
    return {lines, physical: localPhysical, originMembers};
}

/** 未合并区域保持原契约；合并区域只扩大排版范围，擦除仍使用逐行源框。 */
function groupHorizontalParagraphs(input: ImageTextRegion[],physical:Set<ImageTextRegion>,continuations?:ImageParagraphContinuations,allowTabularVeto=true): ImageTextRegion[] {
    const stitched = allowTabularVeto && continuations?.permitsHorizontal
        ? stitchSameLineFragments(input, physical, continuations.permitsHorizontal) : undefined;
    const activePhysical = stitched ? stitched.physical : physical;
    const originMembers = stitched?.originMembers;
    const lines = [...(stitched ? stitched.lines : input)].sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
    const forbidsPair = (previous: ImageTextRegion, next: ImageTextRegion): boolean => {
        if (!continuations?.forbids) return false;
        const prevOrigins = originMembers?.get(previous) ?? [previous];
        const nextOrigins = originMembers?.get(next) ?? [next];
        return prevOrigins.some(p => nextOrigins.some(n => continuations.forbids!(p, n)));
    };
    const lineSet=continuations?new Set(lines):undefined;
    const used = new Set<ImageTextRegion>();
    const result: ImageTextRegion[] = [];
    let obstructionIndex: ReturnType<typeof createObstructionIndex> | undefined;
    const isTabularFormRow = (
        previous: ImageTextRegion,
        prevIdx: number,
        next: ImageTextRegion,
        nextIdx: number,
        small: number,
    ): boolean => {
        const prevPeers = sameRowPeers(lines, prevIdx);
        const nextPeers = sameRowPeers(lines, nextIdx);
        const rightPrev = prevPeers.right[0], rightNext = nextPeers.right[0];
        const leftPrev = prevPeers.left[prevPeers.left.length - 1], leftNext = nextPeers.left[nextPeers.left.length - 1];
        const rightPair = rightPrev && rightNext && rightPrev !== rightNext && alignedColumn(rightPrev, rightNext)
            ? [rightPrev, rightNext] as const : undefined;
        const leftPair = leftPrev && leftNext && leftPrev !== leftNext && alignedColumn(leftPrev, leftNext)
            ? [leftPrev, leftNext] as const : undefined;
        const isolated = (region: ImageTextRegion) => Boolean(region.sourceBoxes && !activePhysical.has(region));
        if (keyValueLine.test(previous.text.trim()) && keyValueLine.test(next.text.trim())) return true;
        if (!rightPair && !leftPair) {
            if (rightPrev && /[:：]$/u.test(previous.text.trim()) && /^\d/u.test(rightPrev.text.trim())) return true;
            if (rightPrev && isolated(rightPrev)) {
                const span = rightPrev.bbox.x0 - previous.bbox.x0;
                const wraps = (previous.bbox.x1 - previous.bbox.x0) >= span * 0.55
                    || previous.bbox.x1 + firstWordWidth(next) + small * 1.5 > rightPrev.bbox.x0;
                if (!wraps) return true;
            }
            return false;
        }
        for (const [peerPrev, peerNext] of [rightPair, leftPair].filter((pair): pair is readonly [ImageTextRegion, ImageTextRegion] => Boolean(pair))) {
            if (isolated(peerPrev) || isolated(peerNext)) return true;
        }
        const rowPrev = [...prevPeers.left, previous, ...prevPeers.right];
        const rowNext = [...nextPeers.left, next, ...nextPeers.right];
        const colSpan = rightPair
            ? rightPair[0].bbox.x0 - previous.bbox.x0
            : previous.bbox.x0 - leftPair![0].bbox.x0;
        const colLimitX = previous.bbox.x0 + colSpan;
        const prevWidth = previous.bbox.x1 - previous.bbox.x0;
        const wrapsColumn = prevWidth >= colSpan * 0.55
            || previous.bbox.x1 + firstWordWidth(next) + small * 1.5 > colLimitX;
        if (!wrapsColumn && hasAlignedGridColumns(rowPrev, rowNext)) return true;
        if (!rightPair || wrapsColumn) return false;
        const [peerPrev, peerNext] = rightPair;
        const nextWidth = next.bbox.x1 - next.bbox.x0;
        if (nextWidth >= colSpan * 0.55) return false;
        // 右栏本身连续成段时保留双栏正文合并；仅当右栏不能成段时按表单行否决左栏合段。
        if (!continues(peerPrev, metrics(peerPrev), peerNext, activePhysical)) return true;
        const peerBox = union(peerPrev.bbox, peerNext.bbox);
        if (obstructionIndex) {
            obstructionIndex.setIncluded(peerPrev, false);
            obstructionIndex.setIncluded(peerNext, false);
            const peerBlocked = obstructionIndex.intersects(peerBox);
            obstructionIndex.setIncluded(peerPrev, true);
            obstructionIndex.setIncluded(peerNext, true);
            return peerBlocked;
        }
        return lines.some(other => other !== peerPrev && other !== peerNext
            && other.bbox.x0 < peerBox.x1 && other.bbox.x1 > peerBox.x0
            && other.bbox.y0 < peerBox.y1 && other.bbox.y1 > peerBox.y0);
    };
    for (let index = 0; index < lines.length; index++) {
        const first = lines[index];
        if (used.has(first))
            continue;
        used.add(first);
        const members = [first];
        const memberSet = lines.length < 64 ? new Set(members) : undefined;
        let state = metrics(first), bbox = first.bbox, prevIdx = index;
        if (!first.vertical && (!first.sourceBoxes||activePhysical.has(first))) {
            obstructionIndex?.setIncluded(first, false);
            for (let cursor = index + 1; cursor < lines.length; cursor++) {
                const next = lines[cursor], previous = members[members.length - 1];
                // 已按 y0 排序，超过当前相邻行最远行距后所有后续行都不可能连续。
                if (beyondLineGap(previous.bbox.y1, next.bbox.y0, height(previous))){
                    const successor=continuations?.successor(previous);
                    if(!successor||!lineSet!.has(successor)||used.has(successor)||next.bbox.y0>successor.bbox.y0
                        ||!continues(previous,state,successor,activePhysical,()=>true))break;
                }
                if (used.has(next))
                    continue;
                let candidateBox:OcrLine['bbox']|undefined;
                const proposed = continues(previous,state,next,activePhysical,continuations?()=>{
                    if(continuations.successor(previous)!==next)return false;
                    candidateBox=union(bbox,next.bbox);
                    return continuations.permits(previous,next,members,candidateBox);
                }:undefined);
                if (!proposed)
                    continue;
                const mergedBox=candidateBox??union(bbox,next.bbox);
                // 小图直接扫描；分散标签没有合段候选时不构建索引，避免额外分配。
                if (!obstructionIndex && lines.length >= 64) {
                    obstructionIndex = createObstructionIndex(lines);
                    for (const member of members) obstructionIndex.setIncluded(member, false);
                }
                obstructionIndex?.setIncluded(next, false);
                // 合并矩形内存在其他栏、标签或识别片段时，不跨过它回填正文。
                const obstructed = obstructionIndex ? obstructionIndex.intersects(mergedBox)
                    : lines.some(other => other !== next && !memberSet!.has(other)
                    && other.bbox.x0 < mergedBox.x1 && other.bbox.x1 > mergedBox.x0
                    && other.bbox.y0 < mergedBox.y1 && other.bbox.y1 > mergedBox.y0);
                if (obstructed || (!candidateBox && forbidsPair(previous, next))
                    || (allowTabularVeto && !candidateBox
                        && isTabularFormRow(previous, prevIdx, next, cursor, Math.min(state.minHeight, height(next))))) {
                    obstructionIndex?.setIncluded(next, true);
                    continue;
                }
                state = proposed;
                bbox = mergedBox;
                prevIdx = cursor;
                used.add(next);
                members.push(next);
                memberSet?.add(next);
            }
        }
        if (obstructionIndex) {
            for (const member of members) obstructionIndex.setIncluded(member, true);
        }
        if (members.length === 1) {
            result.push(first);
            continue;
        }
        const sizes = members.map(height).sort((a, b) => a - b);
        result.push({ text: members.map(line => line.text).reduce(joinLines, ''),
            bbox, sourceBoxes: members.flatMap(line => (line.sourceBoxes??[line.bbox]).map(box=>({...box}))),
            ...(members.some(line=>line.ruby)?{ruby:members.flatMap(line=>line.ruby??[])}:{}),
            fontSize: sizes[Math.floor(sizes.length / 2)], textAlign: resolveParagraphAlignment(state) });
    }
    return result;
}

/** 将竖列投影为从上到下的物理行：列宽成为字号，原始框仍可无损回映。 */
function projectVerticalBox(box: OcrLine['bbox']): OcrLine['bbox'] {
    return {x0: box.y0, y0: -box.x1, x1: box.y1, y1: -box.x0};
}

function restoreVerticalBox(box: OcrLine['bbox']): OcrLine['bbox'] {
    return {x0: -box.y1, y0: box.x0, x1: -box.y0, y1: box.x1};
}

/** 横排按行、东亚竖排按右到左的列整段翻译；不把另一方向或已合并区域当成续行。 */
export function groupImageParagraphs(input: ImageTextRegion[],continuations?:ImageParagraphContinuations): ImageTextRegion[] {
    const ruby=attachImageRuby(input);
    const horizontal = groupHorizontalParagraphs(ruby.lines,ruby.physical,continuations);
    if (horizontal.filter(line => line.vertical && (!line.sourceBoxes||ruby.physical.has(line))).length < 2) return horizontal;
    const originals = new Map<ImageTextRegion, ImageTextRegion>();
    const projectedPhysical=new Set<ImageTextRegion>();
    const projected = horizontal.map(line => {
        const candidate: ImageTextRegion = {...line, bbox: projectVerticalBox(line.bbox),
            ...(line.sourceBoxes?{sourceBoxes:line.sourceBoxes.map(projectVerticalBox)}:{}),
            fontSize: line.vertical ? line.fontSize ?? line.bbox.x1 - line.bbox.x0 : line.fontSize,
            // 横排和已合并区域仍是遮挡，不能跨过它们连接竖列。
            vertical: line.vertical ? undefined : true};
        originals.set(candidate, line);
        if(ruby.physical.has(line))projectedPhysical.add(candidate);
        return candidate;
    });
    return groupHorizontalParagraphs(projected,projectedPhysical,undefined,false).map(line => originals.get(line) ?? {
        ...line, bbox: restoreVerticalBox(line.bbox),
        sourceBoxes: line.sourceBoxes!.map(restoreVerticalBox), vertical: true as const, textAlign: 'center' as const,
    }).sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
}
