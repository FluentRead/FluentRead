/**
 * @file src/features/document-translation/core/pdfPageClassifier.ts
 * 文件职责：提供可插拔的 PDF 页面内容分类器，区分原生文本页、纯扫描页、图文混合页、损坏 ToUnicode 乱码页与空白页，并生成待 OCR 区域清单。
 * 主要内容：实现字形编码健康度评估（检测 PUA/替换符/控制字符/CID 占位符）、扫描线图像并集面积计算、混合页内嵌大图候选发现，以及按优先级组合的静态规则注册表。
 * 模块边界：无浏览器或 PDF.js 依赖的纯分类算法，供 pdfParse 与测试消费；不执行光栅化、OCR 推理或页面修改。
 */
import type {PdfOcrRegionCandidate, PdfPageClassification} from './document';
import type {PdfGraphicsShape, PdfLayoutAtom, PdfLayoutBlock} from './pdfLayoutGeometry';

export interface PdfClippedBox {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

export interface PdfTextHealthReport {
    totalChars: number;
    garbledChars: number;
    garbledRatio: number;
    isGarbled: boolean;
}

export interface PdfPageClassificationInput {
    atoms: readonly PdfLayoutAtom[];
    blocks: readonly PdfLayoutBlock[];
    graphics: readonly PdfGraphicsShape[];
    width: number;
    height: number;
}

export interface PdfPageClassificationContext extends PdfPageClassificationInput {
    pageArea: number;
    images: readonly PdfClippedBox[];
    imageUnionArea: number;
    imageCoverageRatio: number;
    textHealth: PdfTextHealthReport;
}

export interface PdfPageClassificationResult {
    classification: PdfPageClassification;
    /** 与既有扫描页契约兼容：纯扫描页与损坏字形乱码页均为 true，混合页保持 false 以保留原生正文。 */
    scanned: boolean;
    ocrRegions: PdfOcrRegionCandidate[];
}

export interface PdfPageClassificationRule {
    readonly id: string;
    evaluate(context: PdfPageClassificationContext): PdfPageClassificationResult | undefined;
}

const GARBLED_CHAR_PATTERN = /[\uE000-\uF8FF\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const CID_PLACEHOLDER_PATTERN = /\(cid:\d+\)/giu;
const PAGE_NUMBER_PATTERN = /^(?:\d{1,4}|(?:page\s+)?\d{1,4}\s*(?:\/|of)\s*\d{1,4})$/iu;
const CAPTION_GUARD_PATTERN = /^(?:(?:fig(?:ure)?\.?|table|chart|plate|diagram|photo(?:graph)?|image)\s*(?:\d|[ivx]+\b|[:.])|[图表圖図]\s*[\d一二三四五六七八九十])/iu;
const NATIVE_BODY_KINDS: ReadonlySet<PdfLayoutBlock['kind']> = new Set(['caption', 'metadata', 'formula', 'table']);

/** 评估提取文本的 Unicode 映射健康度：识别缺失 ToUnicode CMap 导致的 PUA、控制码、替换符与 CID 占位符乱码。 */
export function assessPdfTextHealth(atoms: readonly Pick<PdfLayoutAtom, 'text'>[]): PdfTextHealthReport {
    let totalChars = 0;
    let garbledChars = 0;
    for (const atom of atoms) {
        const compact = atom.text.replace(/\s+/gu, '');
        if (!compact) continue;
        totalChars += Array.from(compact).length;
        const cidMatches = compact.match(CID_PLACEHOLDER_PATTERN);
        if (cidMatches) {
            for (const match of cidMatches) garbledChars += match.length;
        }
        const withoutCid = cidMatches ? compact.replace(CID_PLACEHOLDER_PATTERN, '') : compact;
        const badMatches = withoutCid.match(GARBLED_CHAR_PATTERN);
        if (badMatches) garbledChars += badMatches.length;
    }
    const garbledRatio = totalChars > 0 ? Math.min(1, garbledChars / totalChars) : 0;
    return {
        totalChars,
        garbledChars,
        garbledRatio,
        isGarbled: totalChars >= 8 && garbledRatio >= 0.35,
    };
}

/** 扫描线配合线段树精确计算页面图像区域的并集面积，避免重叠图像或分块扫描件重复累加。 */
export function computePdfImageUnionArea(images: readonly PdfClippedBox[]): number {
    if (!images.length) return 0;
    if (images.length === 1) return (images[0].right - images[0].left) * (images[0].bottom - images[0].top);
    const ys = [...new Set(images.flatMap(image => [image.top, image.bottom]))].sort((a, b) => a - b);
    const positions = new Map(ys.map((y, index) => [y, index]));
    const events = images.flatMap(image => [
        {x: image.left, from: positions.get(image.top)!, to: positions.get(image.bottom)!, delta: 1},
        {x: image.right, from: positions.get(image.top)!, to: positions.get(image.bottom)!, delta: -1},
    ]).sort((a, b) => a.x - b.x);
    const counts = new Int32Array(ys.length * 4);
    const lengths = new Float64Array(ys.length * 4);
    const update = (node: number, left: number, right: number, from: number, to: number, delta: number): void => {
        if (from <= left && right <= to) {
            counts[node] += delta;
        } else {
            const middle = (left + right) >>> 1;
            if (from < middle) update(node * 2, left, middle, from, to, delta);
            if (to > middle) update(node * 2 + 1, middle, right, from, to, delta);
        }
        lengths[node] = counts[node] > 0
            ? ys[right] - ys[left]
            : right - left > 1
                ? lengths[node * 2] + lengths[node * 2 + 1]
                : 0;
    };
    let area = 0;
    let previous = events[0].x;
    for (const event of events) {
        area += (event.x - previous) * lengths[1];
        update(1, 0, ys.length - 1, event.from, event.to, event.delta);
        previous = event.x;
    }
    return area;
}

function clippedImages(graphics: readonly PdfGraphicsShape[], width: number, height: number): PdfClippedBox[] {
    return graphics
        .filter(shape => shape.kind === 'image')
        .map(shape => ({
            left: Math.max(0, shape.x),
            right: Math.min(width, shape.x + shape.width),
            top: Math.max(0, shape.y),
            bottom: Math.min(height, shape.y + shape.height),
        }))
        .filter(image => image.right > image.left && image.bottom > image.top);
}

function boxesOverlap(a: PdfClippedBox, b: PdfClippedBox, padding = 0): boolean {
    return a.left <= b.right + padding && a.right + padding >= b.left
        && a.top <= b.bottom + padding && a.bottom + padding >= b.top;
}

function atomOverlapsBox(atom: PdfLayoutAtom, box: PdfClippedBox): boolean {
    return atom.x < box.right && atom.x + atom.width > box.left
        && atom.y < box.bottom && atom.y + atom.height > box.top;
}

/** 从混合页中合并相接大图并筛选不含密集原生正文的待 OCR 图像区域。 */
export function findHybridOcrRegions(context: PdfPageClassificationContext): PdfOcrRegionCandidate[] {
    if (!context.images.length || context.pageArea <= 0) return [];
    const merged: PdfClippedBox[] = [];
    for (const image of context.images) {
        let current = {...image};
        let changed = true;
        while (changed) {
            changed = false;
            for (let index = merged.length - 1; index >= 0; index -= 1) {
                if (boxesOverlap(current, merged[index], 2)) {
                    const other = merged[index];
                    current = {
                        left: Math.min(current.left, other.left),
                        top: Math.min(current.top, other.top),
                        right: Math.max(current.right, other.right),
                        bottom: Math.max(current.bottom, other.bottom),
                    };
                    merged.splice(index, 1);
                    changed = true;
                }
            }
        }
        merged.push(current);
    }
    const candidates: PdfOcrRegionCandidate[] = [];
    for (const box of merged) {
        const boxWidth = box.right - box.left;
        const boxHeight = box.bottom - box.top;
        const area = boxWidth * boxHeight;
        if (boxWidth < 96 || boxHeight < 72 || area < context.pageArea * 0.06 || area >= context.pageArea * 0.94) continue;
        const insideAtoms = context.atoms.filter(atom => atomOverlapsBox(atom, box));
        const insideChars = insideAtoms.reduce((sum, atom) => sum + atom.text.replace(/\s+/gu, '').length, 0);
        if (insideChars > 40) continue;
        candidates.push({
            id: `hybrid-image-${candidates.length + 1}`,
            x: box.left,
            y: box.top,
            width: boxWidth,
            height: boxHeight,
            reason: 'embedded-image',
        });
    }
    return candidates;
}

/** 规则 1：ToUnicode 损坏或乱码字形页优先标记为需整页 OCR 回退。 */
export const garbledTextClassificationRule: PdfPageClassificationRule = {
    id: 'garbled-text',
    evaluate(context) {
        if (!context.textHealth.isGarbled) return undefined;
        return {
            classification: 'garbled-text',
            scanned: true,
            ocrRegions: [{
                id: 'page-garbled',
                x: 0,
                y: 0,
                width: context.width,
                height: context.height,
                reason: 'garbled-glyphs',
            }],
        };
    },
};

/** 规则 2：整页或分块扫描页识别（容许边缘页码与少量独立页眉/页脚，保护原生图表与正文）。 */
export const scannedPageClassificationRule: PdfPageClassificationRule = {
    id: 'scanned',
    evaluate(context) {
        if (context.imageCoverageRatio < 0.5) return undefined;
        const {atoms, blocks, images, height} = context;
        const onlyPageNumbers = blocks.length > 0 && blocks.every(block =>
            block.kind === 'footer' && block.y > height * 0.92 && PAGE_NUMBER_PATTERN.test(block.source.trim()));
        if (atoms.length && !onlyPageNumbers) {
            if (!blocks.length || blocks.reduce((length, block) => length + block.source.length, 0) > 160
                || blocks.some(block => NATIVE_BODY_KINDS.has(block.kind) || CAPTION_GUARD_PATTERN.test(block.source.trim()))) {
                return undefined;
            }
            let headerLines = 0;
            let footerLines = 0;
            for (const block of blocks) {
                if (block.y + block.height <= height * 0.15) headerLines += block.lineCount;
                else if (block.y >= height * 0.85) footerLines += block.lineCount;
                else return undefined;
            }
            if (headerLines > 2 || footerLines > 2 || atoms.some(atom =>
                !(atom.y + atom.height <= height * 0.15 || atom.y >= height * 0.85)
                || images.some(image => atomOverlapsBox(atom, image)))) {
                return undefined;
            }
        }
        return {
            classification: 'scanned',
            scanned: true,
            ocrRegions: [{
                id: 'page-full',
                x: 0,
                y: 0,
                width: context.width,
                height: context.height,
                reason: 'full-page',
            }],
        };
    },
};

/** 规则 3：既有原生正文又有显著内嵌无文字大图时标记为混合页，保留原生文本并输出待 OCR 区域。 */
export const hybridPageClassificationRule: PdfPageClassificationRule = {
    id: 'hybrid',
    evaluate(context) {
        if (!context.blocks.length) return undefined;
        const ocrRegions = findHybridOcrRegions(context);
        if (!ocrRegions.length) return undefined;
        return {
            classification: 'hybrid',
            scanned: false,
            ocrRegions,
        };
    },
};

/** 规则 4：无文字且无可见图形的空白页。 */
export const blankPageClassificationRule: PdfPageClassificationRule = {
    id: 'blank',
    evaluate(context) {
        if (context.atoms.length > 0 || context.blocks.length > 0 || context.images.length > 0) return undefined;
        const hasVisiblePath = context.graphics.some(shape => shape.width >= 6 && shape.height >= 6);
        if (hasVisiblePath) return undefined;
        return {
            classification: 'blank',
            scanned: false,
            ocrRegions: [],
        };
    },
};

export const DEFAULT_PDF_PAGE_CLASSIFICATION_RULES: readonly PdfPageClassificationRule[] = Object.freeze([
    garbledTextClassificationRule,
    scannedPageClassificationRule,
    hybridPageClassificationRule,
    blankPageClassificationRule,
]);

/** 按静态注册顺序执行页面分类规则；未命中特殊规则时归类为 native。 */
export function createPdfPageClassifier(rules: readonly PdfPageClassificationRule[] = DEFAULT_PDF_PAGE_CLASSIFICATION_RULES) {
    return (input: PdfPageClassificationInput): PdfPageClassificationResult => {
        const pageArea = Math.max(0, input.width * input.height);
        const images = clippedImages(input.graphics, input.width, input.height);
        const imageUnionArea = computePdfImageUnionArea(images);
        const context: PdfPageClassificationContext = {
            ...input,
            pageArea,
            images,
            imageUnionArea,
            imageCoverageRatio: pageArea > 0 ? imageUnionArea / pageArea : 0,
            textHealth: assessPdfTextHealth(input.atoms),
        };
        for (const rule of rules) {
            const matched = rule.evaluate(context);
            if (matched) return matched;
        }
        return {classification: 'native', scanned: false, ocrRegions: []};
    };
}

export const classifyPdfPage = createPdfPageClassifier();
