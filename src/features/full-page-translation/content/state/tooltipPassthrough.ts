/**
 * @file src/features/full-page-translation/content/state/tooltipPassthrough.ts
 * 文件职责：管理非交互式 tooltip 根节点的鼠标穿透属性引用计数，确保翻译激活期间不遮挡指针交互并在恢复或丢弃后无损还原。
 * 主要内容：提供 collectTranslationTooltips、isNonInteractiveTooltip、attachTooltipPassthrough 与 detachTooltipPassthrough，通过 WeakMap 追踪每个 tooltip 与活跃 owner 的多对多关系。
 * 模块边界：仅操作 data-fr-tooltip-passthrough 属性与自身 WeakMap 引用表，不读取全局配置也不依赖翻译状态机或布局观察器。
 */
import {isTranslationTooltip} from '@/src/core/translation/dom';

const TOOLTIP_INTERACTIVE_SELF_SELECTOR = '[tabindex], [contenteditable]:not([contenteditable="false"])';
const TOOLTIP_INTERACTIVE_DESCENDANT_SELECTOR = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]:not([contenteditable="false"]), [role="button"], [role="link"], [role="dialog"]';
const tooltipPassthroughOwners = new WeakMap<Element, Set<HTMLElement>>();
const nodePassthroughTooltips = new WeakMap<HTMLElement, Set<Element>>();

/** 旧版 WebView 的 DOM 选择器不支持 :has；复用候选层的 tooltip 判定并收集需穿透鼠标的纯说明 tooltip 根节点。 */
export function collectTranslationTooltips(node: HTMLElement): Element[] {
    const selector = '[role="tooltip"], .tooltip';
    const tooltips: Element[] = [];
    let ancestor = node.closest?.(selector) ?? null;
    while (ancestor) {
        if (isTranslationTooltip(ancestor)) tooltips.push(ancestor);
        ancestor = ancestor.parentElement?.closest(selector) ?? null;
    }
    if (node.childElementCount > 0) {
        for (const descendant of node.querySelectorAll?.(selector) ?? []) {
            if (isTranslationTooltip(descendant) && !tooltips.includes(descendant)) tooltips.push(descendant);
        }
    }
    return tooltips;
}

export function isNonInteractiveTooltip(tooltip: Element): boolean {
    if (tooltip.matches?.(TOOLTIP_INTERACTIVE_SELF_SELECTOR)) return false;
    return !tooltip.querySelector?.(TOOLTIP_INTERACTIVE_DESCENDANT_SELECTOR);
}

export function attachTooltipPassthrough(node: HTMLElement, tooltips: readonly Element[]): void {
    detachTooltipPassthrough(node);
    let attached: Set<Element> | undefined;
    for (const tooltip of tooltips) {
        if (!isNonInteractiveTooltip(tooltip)) continue;
        let owners = tooltipPassthroughOwners.get(tooltip);
        if (!owners) {
            owners = new Set();
            tooltipPassthroughOwners.set(tooltip, owners);
        }
        owners.add(node);
        tooltip.setAttribute('data-fr-tooltip-passthrough', 'true');
        (attached ??= new Set()).add(tooltip);
    }
    if (attached) nodePassthroughTooltips.set(node, attached);
}

export function detachTooltipPassthrough(node: HTMLElement): void {
    const tooltips = nodePassthroughTooltips.get(node);
    if (!tooltips) return;
    nodePassthroughTooltips.delete(node);
    for (const tooltip of tooltips) {
        const owners = tooltipPassthroughOwners.get(tooltip);
        if (!owners) continue;
        owners.delete(node);
        if (owners.size === 0) {
            tooltipPassthroughOwners.delete(tooltip);
            tooltip.removeAttribute('data-fr-tooltip-passthrough');
        }
    }
}
