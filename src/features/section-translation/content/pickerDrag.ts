/**
 * @file src/features/section-translation/content/pickerDrag.ts
 * 文件职责：封装局部翻译区域选择器的指针折线划选采样、多选区祖先去重扩大与视口滚动路径失效判定算法。
 * 主要内容：导出 collectDragPathPoint、resolveSweptDragRoots、expandSweptRoots 与 isViewportChangeAffectingDrag，支持按步长插值采样划选轨迹、跳过段落间外壳并在滚动命中当前轨迹时即时清空过时采样点。
 * 模块边界：仅操作传入的划选状态与几何读取端口，不持有浮层 DOM、不注册全局事件也不调度动画帧；由 pickerController.ts 调用。
 */
import {getComposedParent} from '@/src/core/translation/public';
import {expandSectionElement, resolveSectionElement} from '../core';
import {
    containsContent,
    elementAtPoint,
    sectionGeometry as geometry,
    type SectionPickerPoint,
} from './pickerOverlay';
import type {PickerDragState} from './pickerTypes';

/** 将新的指针点追加到已激活的划选折线中，返回是否产生了有效位移点。 */
export function collectDragPathPoint(drag: PickerDragState | null, point: SectionPickerPoint): boolean {
    if (!drag || !drag.moved) return false;
    const previous = drag.points[drag.points.length - 1] ?? drag.last;
    if (point.x === previous.x && point.y === previous.y) return false;
    drag.points.push(point);
    return true;
}

/** 按同帧折线路径采样并合并经过的独立正文块，返回变化后的新选区列表（未变则返回 null）。 */
export function resolveSweptDragRoots(
    drag: PickerDragState,
    swept: readonly Element[],
): Element[] | null {
    if (!drag.moved || drag.points.length === 0) return null;
    const roots = [...swept];
    const selected = new Set(roots);
    // 同帧保留每一段折线路径，但相同命中只解析一次，整批只提交一次选区。
    // 缓存不跨帧，下一帧重新取布局与父级，避免复用宿主变更前的区域。
    const resolved = new Map<Element | null, Element | null>();
    for (const point of drag.points) {
        const distance = Math.hypot(point.x - drag.last.x, point.y - drag.last.y);
        const steps = Math.max(1, Math.min(64, Math.ceil(distance / 12)));
        for (let step = 1; step <= steps; step += 1) {
            const element = elementAtPoint({
                x: drag.last.x + (point.x - drag.last.x) * step / steps,
                y: drag.last.y + (point.y - drag.last.y) * step / steps,
            });
            let hit = resolved.get(element);
            if (hit === undefined) {
                hit = resolveSectionElement(element, geometry);
                resolved.set(element, hit);
            }
            // 段落间空隙往往命中文章外壳；保留已选的具体内容块，不因经过间隙扩大。
            if (!hit || selected.has(hit) || roots.some(root => containsContent(hit, root))) continue;
            // 若从空白起划，起点外壳仅作暂存；进入正文后用实际经过的块替换它。
            const ancestorIndex = roots.findIndex(root => containsContent(root, hit));
            if (ancestorIndex >= 0) {
                selected.delete(roots[ancestorIndex]!);
                roots.splice(ancestorIndex, 1, hit);
            } else roots.push(hit);
            selected.add(hit);
        }
        drag.last = point;
    }
    drag.points = [];
    if (roots.length === swept.length && roots.every((root, index) => root === swept[index])) return null;
    return roots;
}

/** 对多选划选区统一向上扩一级并移除被新祖先包含的子块；若无实质扩大则返回 null。 */
export function expandSweptRoots(swept: readonly Element[]): Element[] | null {
    const expanded = swept.map(root => expandSectionElement(root, geometry) ?? root);
    const expandedSet = new Set(expanded);
    const unique = [...expandedSet].filter(root => {
        if (expandedSet.size < 2) return true;
        let current = getComposedParent(root);
        for (let depth = 1; current && depth < 512; depth += 1) {
            if (current !== root && expandedSet.has(current)) return false;
            current = getComposedParent(current);
        }
        return true;
    });
    if (unique.length === swept.length) {
        const previous = new Set(swept);
        if (unique.every(root => previous.has(root))) return null;
    }
    return unique;
}

/** 判断滚动或缩放事件是否影响当前正在进行的划选轨迹。 */
export function isViewportChangeAffectingDrag(drag: PickerDragState, event: Event): boolean {
    const scroller = event.target as Element | null;
    const bounds = scroller?.nodeType === 1 ? geometry.rect(scroller) : null;
    const points = [drag.last, ...drag.points];
    return event.type === 'resize' || !bounds
        || Boolean(drag.anchor && containsContent(scroller!, drag.anchor))
        || points.some((point, index) => {
            const previous = points[Math.max(0, index - 1)]!;
            return Math.max(previous.x, point.x) >= bounds.left && Math.min(previous.x, point.x) <= bounds.left + bounds.width
                && Math.max(previous.y, point.y) >= bounds.top && Math.min(previous.y, point.y) <= bounds.top + bounds.height;
        });
}
