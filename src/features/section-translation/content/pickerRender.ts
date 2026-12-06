/**
 * @file src/features/section-translation/content/pickerRender.ts
 * 文件职责：负责局部翻译区域选择器浮层控制条状态同步、动作标签文案与色调切换以及多选高亮框的同帧几何测量与定位绘制。
 * 主要内容：导出 renderPickerControls、renderPickerLabel 与 drawPickerOverlay；把与 DOM 样式/布局读写直接相关的渲染逻辑从 SectionPickerController 中分离，保持读后写的无抖动绘制顺序。
 * 模块边界：仅操作传入的 overlay 节点集合与只读选择器状态，不持有计时器、观察器或事件监听；由 pickerController.ts 调用。
 */
import {
    describeSectionScope,
    expandSectionElement,
    resolveSectionLabel,
    type SectionLabelSummary,
    type SectionRect,
} from '../core';
import {
    createOverlayElement,
    positionBox,
    positionLabel,
    sectionGeometry as geometry,
    setText,
    toggleClass,
    type createPickerOverlay,
} from './pickerOverlay';
import type {PickerDragState, SectionPickerOptions} from './pickerTypes';

export type PickerOverlayHandles = ReturnType<typeof createPickerOverlay>;

export interface PickerControlRenderState {
    overlay: PickerOverlayHandles;
    options: SectionPickerOptions;
    target: Element | null;
    summary: SectionLabelSummary | undefined;
    drag: PickerDragState | null;
    locked: boolean;
    remembering: boolean;
    swept: readonly Element[];
    sweepExpansionLength: number;
    expansionLength: number;
    selectedCount: number;
}

export function applyPickerTone(
    overlay: PickerOverlayHandles,
    extraBoxes: readonly HTMLElement[],
    tone: 'translate' | 'restore' | 'muted',
): void {
    for (const element of [overlay.box, overlay.label, ...extraBoxes]) {
        element.classList.toggle('tone-restore', tone === 'restore');
        element.classList.toggle('tone-muted', tone === 'muted');
    }
}

export function renderPickerControls(state: PickerControlRenderState): void {
    const {
        overlay, options, target, summary, drag, locked, remembering,
        swept, sweepExpansionLength, expansionLength, selectedCount,
    } = state;
    const {
        host, heading, instruction, larger, smaller, reselect, confirm,
        remember, rememberCheckbox, rememberFields, rememberScope, rememberMode, rememberAddress, rememberStatus,
    } = overlay;
    const current = target?.isConnected ? target : null;
    host.setAttribute('data-selection-state', drag?.moved ? 'dragging' : locked && current ? 'locked' : 'preview');
    host.setAttribute('data-selection-count', String(selectedCount));
    const selectionLabel = summary ? resolveSectionLabel(summary) : undefined;
    setText(instruction, locked ? selectionLabel ? options.text(selectionLabel.key, selectionLabel.params)
        : options.text('sectionTranslation.label.inspecting')
        : options.text(drag?.moved ? 'sectionTranslation.picker.dragging' : 'sectionTranslation.picker.preview'));
    heading.classList.toggle('is-locked', locked && Boolean(current));
    larger.disabled = remembering || !current || (swept.length > 1
        ? !swept.some(root => expandSectionElement(root, geometry))
        : !expandSectionElement(current, geometry));
    smaller.disabled = remembering || !current || (swept.length > 0 ? sweepExpansionLength === 0 : expansionLength <= 1);
    reselect.disabled = remembering || !locked;
    confirm.disabled = remembering || !locked || !summary || (summary.action !== 'translate' && summary.action !== 'restore');
    const canRemember = Boolean(options.rememberScopes && options.onRemember && locked && summary?.action === 'translate');
    remember.hidden = !canRemember;
    rememberFields.hidden = !rememberCheckbox.checked;
    rememberAddress.hidden = !rememberCheckbox.checked;
    rememberScope.parentElement!.hidden = options.rememberScopes?.path === options.rememberScopes?.site;
    rememberCheckbox.disabled = rememberScope.disabled = rememberMode.disabled = remembering;
    rememberStatus.classList.toggle('is-progress', remembering);
    const address = options.rememberScopes?.[rememberScope.value === 'site' ? 'site' : 'path'] ?? '';
    setText(rememberAddress, address);
    rememberScope.title = address;
    setText(confirm, options.text(remembering ? 'sectionTranslation.rules.saving' : summary?.action === 'restore'
        ? 'sectionTranslation.picker.restore' : canRemember && rememberCheckbox.checked
            ? 'sectionTranslation.rules.confirm' : 'sectionTranslation.picker.confirm'));
    confirm.classList.toggle('tone-restore', summary?.action === 'restore');
}

export function renderPickerLabel(
    overlay: PickerOverlayHandles,
    extraBoxes: readonly HTMLElement[],
    options: SectionPickerOptions,
    current: Element,
    summary: SectionLabelSummary | undefined,
    sweptLength: number,
    dragMoved: boolean,
): void {
    setText(overlay.labelMeta, sweptLength > 1
        ? options.text('sectionTranslation.scope.selected', {count: sweptLength})
        : options.text(describeSectionScope(current)));
    if (!summary) {
        applyPickerTone(overlay, extraBoxes, 'translate');
        setText(overlay.labelAction, options.text(dragMoved ? 'sectionTranslation.picker.dragging' : 'sectionTranslation.label.inspecting'));
        return;
    }
    const resolved = resolveSectionLabel(summary);
    setText(overlay.labelAction, options.text(resolved.key, resolved.params));
    applyPickerTone(overlay, extraBoxes, resolved.tone);
}

export function hidePickerOverlay(
    overlay: PickerOverlayHandles,
    extraBoxes: readonly HTMLElement[],
): void {
    toggleClass(overlay.box, 'is-visible', false);
    toggleClass(overlay.label, 'is-visible', false);
    extraBoxes.forEach(element => toggleClass(element, 'is-visible', false));
}

export function drawPickerHighlights(
    overlay: PickerOverlayHandles,
    extraBoxes: HTMLElement[],
    target: Element,
    rect: SectionRect,
    swept: readonly Element[],
    rectFor: (element: Element) => SectionRect,
    targetChanged: boolean,
    snapNextRender: boolean,
): void {
    const {box, label, shadow} = overlay;
    const others = swept.filter(root => root !== target);
    while (extraBoxes.length < others.length) {
        const extra = createOverlayElement('div', 'fr-section-box');
        shadow.insertBefore(extra, label);
        extraBoxes.push(extra);
    }
    // 标签由 display:none 首次显示时先允许测量；其后全部读在边框写入之前，
    // 多选也不会在写完一个框后再测量下一个区域或标签而触发多次同步布局。
    toggleClass(label, 'is-visible', true);
    const otherRects = others.map(rectFor);
    const labelWidth = label.offsetWidth || 0;
    const labelHeight = label.offsetHeight || 0;
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = window.innerHeight;
    // 只为换选区域过渡颜色；位置和尺寸始终立即贴合真实盒子。
    if (targetChanged || snapNextRender) {
        toggleClass(box, 'is-following', targetChanged && !snapNextRender && box.classList.contains('is-visible'));
    }
    positionBox(box, rect);
    toggleClass(box, 'is-visible', true);
    extraBoxes.forEach((extra, index) => {
        const bounds = otherRects[index];
        toggleClass(extra, 'is-visible', Boolean(bounds));
        if (!bounds) return;
        toggleClass(extra, 'tone-restore', box.classList.contains('tone-restore'));
        toggleClass(extra, 'tone-muted', box.classList.contains('tone-muted'));
        positionBox(extra, bounds);
    });
    positionLabel(label, rect, labelWidth, labelHeight, viewportWidth, viewportHeight);
}
