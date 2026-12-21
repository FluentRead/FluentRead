/**
 * @file src/features/full-page-translation/content/renderingContainment.ts
 * 文件职责：为长页面上可独立排版的自有双语译文保留精确初始高度，并授权浏览器跳过屏外内容的布局与绘制。
 * 主要内容：支持单个与批量两阶段/三阶段读写分离（统一读入文档长度/计算样式/初始几何 -> 批量写入 containment -> 统一复核几何并回滚异常项），先检查工件所有权、页面长度、浏览器支持及普通水平块排版，再从计算样式取得内容高度；复杂富排版、溢出、格式化上下文变化和不可读布局保留原渲染。
 * 模块边界：只同步设置或撤销译文 wrapper 自身的两个 containment 属性和专属标记，不修改原文、宿主样式或 DOM，不创建监听器、观察器和延迟任务；调用方须在保存可信工件快照前完成写入。
 */

import {getCachedComputedStyle} from '@/src/core/translation/dom';

const CONTAINED_ATTRIBUTE = 'data-fr-rendering-contained';
const COMPLEX_CONTENT_SELECTOR = [
    'math', 'mjx-container', '[class*="MathJax"]', '[class*="katex"]', '.mwe-math-element', '.ltx_Math',
    'img', 'svg', 'ruby', 'sub', 'sup', 'div', 'table', 'iframe', 'canvas', 'video',
].join(',');
const PAINT_DECORATIONS = ['filter', 'backdrop-filter', 'transform', 'perspective', 'text-shadow', 'box-shadow'];
const containmentSupportByFunction = new WeakMap<typeof CSS.supports, boolean>();

function isOwnedBilingualWrapper(content: HTMLElement): boolean {
    return content.classList.contains('fluent-read-bilingual-content') &&
        content.getAttribute('data-fr-translation-owned') === 'true';
}

function supportsRenderingContainment(view: Window): boolean {
    const css = (view as Window & {CSS?: typeof CSS}).CSS;
    const supports = css?.supports;
    if (typeof supports !== 'function') return false;
    const cached = containmentSupportByFunction.get(supports);
    if (cached !== undefined) return cached;
    const supported = Boolean(
        css!.supports('content-visibility', 'auto')
        && css!.supports('contain-intrinsic-block-size', 'auto 1px'),
    );
    containmentSupportByFunction.set(supports, supported);
    return supported;
}

function pixels(value: string): number {
    return /^(?:\d+(?:\.\d+)?|\.\d+)px$/u.test(value) ? Number.parseFloat(value) : Number.NaN;
}

function geometry(content: HTMLElement): number[] {
    const rect = content.getBoundingClientRect();
    return [rect.x, rect.y, rect.width, rect.height];
}

interface ContainmentCandidate {
    index: number;
    content: HTMLElement;
    contentHeight: number;
    before: number[];
}

function isLongDocument(document: Document, view: Window, cache: WeakMap<Document, boolean>): boolean {
    const cached = cache.get(document);
    if (cached !== undefined) return cached;
    // 短页面不为每个译文读取计算样式；阈值只读取所在文档的默认滚动面，同批内只测一次。
    const scrollingElement = document.scrollingElement ?? document.documentElement;
    const viewportHeight = view.innerHeight;
    const documentHeight = scrollingElement?.scrollHeight;
    const longPage = Number.isFinite(viewportHeight) && viewportHeight > 0 &&
        Number.isFinite(documentHeight) && documentHeight! >= viewportHeight * 4;
    cache.set(document, longPage);
    return longPage;
}

function measureContainmentCandidate(
    content: HTMLElement,
    longPageCache: WeakMap<Document, boolean>,
): {contentHeight: number; before: number[]} | null {
    if (!isOwnedBilingualWrapper(content) || !content.isConnected ||
        content.getAttribute(CONTAINED_ATTRIBUTE) === 'true') return null;

    const document = content.ownerDocument;
    const view = document.defaultView;
    if (!view || !supportsRenderingContainment(view)) return null;
    if (!isLongDocument(document, view, longPageCache)) return null;
    if (content.childElementCount > 0 && content.querySelector(COMPLEX_CONTENT_SELECTOR)) return null;

    const style = getCachedComputedStyle(content);
    if (!style || style.display !== 'block' || style.writingMode !== 'horizontal-tb' || style.position !== 'static') return null;
    if (PAINT_DECORATIONS.some((property) => {
        const value = style.getPropertyValue(property);
        return value !== '' && value !== 'none';
    })) return null;
    const visibility = style.getPropertyValue('content-visibility');
    const containment = style.getPropertyValue('contain');
    if ((visibility !== '' && visibility !== 'visible') || (containment !== '' && containment !== 'none')) return null;

    const {clientWidth, clientHeight, scrollWidth, scrollHeight} = content;
    if (![clientWidth, clientHeight, scrollWidth, scrollHeight].every(Number.isFinite) ||
        clientWidth <= 0 || clientHeight <= 0 || scrollWidth > clientWidth || scrollHeight > clientHeight) return null;

    // block-size 是布局像素，避免 getBoundingClientRect 把宿主缩放误算成内容高度。
    let contentHeight = pixels(style.blockSize);
    if (style.boxSizing === 'border-box') {
        contentHeight -= pixels(style.paddingTop) + pixels(style.paddingBottom) +
            pixels(style.borderTopWidth) + pixels(style.borderBottomWidth);
    } else if (style.boxSizing !== 'content-box') return null;
    if (!Number.isFinite(contentHeight) || contentHeight <= 0) return null;

    // auto 会建立独立格式化上下文。宿主浮动等关系只要改变当前盒子，就保守撤销。
    const before = geometry(content);
    if (!before.every(Number.isFinite)) return null;
    return {contentHeight, before};
}

function classifyGeometryChange(before: readonly number[], content: HTMLElement): 'match' | 'y-only' | 'changed' {
    try {
        const after = geometry(content);
        if (!after.every(Number.isFinite)) return 'changed';
        if (Math.abs(after[0]! - before[0]!) > 0.5 ||
            Math.abs(after[2]! - before[2]!) > 0.5 ||
            Math.abs(after[3]! - before[3]!) > 0.5) return 'changed';
        return Math.abs(after[1]! - before[1]!) > 0.5 ? 'y-only' : 'match';
    } catch {
        return 'changed';
    }
}

/** 批量读写分离启用屏外渲染隔离：统一读入初始几何 -> 批量写入样式 -> 有界批量复核与回滚，避免 O(B²) 连锁重排。 */
export function enableBilingualRenderingContainmentBatch(contents: readonly HTMLElement[]): boolean[] {
    const results = new Array<boolean>(contents.length).fill(false);
    const longPageCache = new WeakMap<Document, boolean>();
    const candidates: ContainmentCandidate[] = [];

    for (let index = 0; index < contents.length; index += 1) {
        const content = contents[index]!;
        try {
            const measured = measureContainmentCandidate(content, longPageCache);
            if (measured) candidates.push({index, content, ...measured});
        } catch {
            // 分离视图、受限样式或正在重建的宿主布局不能阻断译文提交。
        }
    }

    for (const candidate of candidates) {
        candidate.content.style.setProperty('contain-intrinsic-block-size', `auto ${candidate.contentHeight}px`);
        candidate.content.style.setProperty('content-visibility', 'auto');
        candidate.content.setAttribute(CONTAINED_ATTRIBUTE, 'true');
    }

    const verifyPass = (items: readonly ContainmentCandidate[]): {yOnly: ContainmentCandidate[]; directRollback: ContainmentCandidate[]} => {
        const yOnly: ContainmentCandidate[] = [];
        const directRollback: ContainmentCandidate[] = [];
        for (const candidate of items) {
            const status = classifyGeometryChange(candidate.before, candidate.content);
            if (status === 'match') results[candidate.index] = true;
            else if (status === 'y-only') yOnly.push(candidate);
            else directRollback.push(candidate);
        }
        return {yOnly, directRollback};
    };

    let {yOnly, directRollback} = verifyPass(candidates);
    if (directRollback.length > 0) {
        for (const candidate of directRollback) disableBilingualRenderingContainment(candidate.content);
        if (yOnly.length > 0) {
            const retry = verifyPass(yOnly);
            for (const candidate of retry.directRollback) disableBilingualRenderingContainment(candidate.content);
            yOnly = retry.yOnly;
        }
    }
    if (yOnly.length > 0) {
        // 仅剩纵向位移项时，先回滚最上方一项并做一次批量复核；若仍存在连锁位移则整批回滚，确保 O(B) 上界。
        let topIndex = 0;
        for (let i = 1; i < yOnly.length; i += 1) {
            if (yOnly[i]!.before[1]! < yOnly[topIndex]!.before[1]!) topIndex = i;
        }
        const [topCandidate] = yOnly.splice(topIndex, 1);
        disableBilingualRenderingContainment(topCandidate!.content);
        if (yOnly.length > 0) {
            const retry = verifyPass(yOnly);
            for (const candidate of retry.directRollback) disableBilingualRenderingContainment(candidate.content);
            for (const candidate of retry.yOnly) disableBilingualRenderingContainment(candidate.content);
        }
    }
    return results;
}

/** 新 wrapper 只启用一次；已启用的元素不能再以其旧屏外占位尺寸充当真实高度。 */
export function enableBilingualRenderingContainment(content: HTMLElement): boolean {
    return enableBilingualRenderingContainmentBatch([content])[0]!;
}

/** 只撤销有本模块标记的自有 wrapper，保留字体与所有其它内联样式及原有节点。 */
export function disableBilingualRenderingContainment(content: HTMLElement): boolean {
    if (!isOwnedBilingualWrapper(content) || content.getAttribute(CONTAINED_ATTRIBUTE) !== 'true') return false;
    content.style.removeProperty('content-visibility');
    content.style.removeProperty('contain-intrinsic-block-size');
    content.removeAttribute(CONTAINED_ATTRIBUTE);
    if (!content.getAttribute('style')?.trim()) content.removeAttribute('style');
    return true;
}
