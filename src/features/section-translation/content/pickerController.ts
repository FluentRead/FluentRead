/**
 * @file src/features/section-translation/content/pickerController.ts
 * 文件职责：管理局部翻译区域选择器会话的核心状态机、悬停稳定窗、多框高亮渲染、DOM/Resize 观察器以及区域扩缩与记忆规则确认生命周期。
 * 主要内容：导出 SectionPickerController；组合 pickerOverlay、pickerShadowObserver 与 pickerDrag，封装目标解析、异步盘点、锁定/扩缩/重选、记忆保存回调与退场销毁，确保每个方法职责单一且易于维护。
 * 模块边界：拥有浮层 UI 与观察器运行态，不直接注册 window/document 全局事件监听（由 picker.ts 绑定并在入口做 isTrusted 校验），也不发起实际翻译请求。
 */
import {
    expandSectionElement,
    isSectionPickerUi,
    resolveSectionElement,
    type SectionLabelSummary,
    type SectionRect,
} from '../core';
import {
    cancelFrame,
    containsContent,
    containsPoint,
    createPickerOverlay,
    elementAtPoint,
    hasVisibleBox,
    RECT_KEYS,
    scheduleFrame,
    sectionGeometry as geometry,
    type SectionPickerPoint,
} from './pickerOverlay';
import {
    drawPickerHighlights,
    hidePickerOverlay,
    renderPickerControls,
    renderPickerLabel,
} from './pickerRender';
import {createPickerShadowScanner, TARGET_OBSERVATION} from './pickerShadowObserver';
import {
    collectDragPathPoint,
    expandSweptRoots,
    isViewportChangeAffectingDrag,
    resolveSweptDragRoots,
} from './pickerDrag';
import {
    CONFIRM_ANIMATION_MS,
    INSPECT_DELAY_MS,
    POINTER_TOLERANCE,
    TARGET_SETTLE_MS,
    TOPMOST_NOTICE_MS,
    type PickerDragState,
    type PickerSession,
    type SectionPickerOptions,
    type SectionRememberChoice,
} from './pickerTypes';

export class SectionPickerController implements PickerSession {
    readonly options: SectionPickerOptions;
    readonly controller = new AbortController();
    readonly signal: AbortSignal;
    readonly overlay: ReturnType<typeof createPickerOverlay>;
    private readonly previousFocus: HTMLElement | null;
    private readonly onDisposed: () => void;
    private readonly shadowScanner: ReturnType<typeof createPickerShadowScanner>;
    private readonly mutationObserver: MutationObserver | null;
    private readonly resizeObserver: ResizeObserver | null;
    private releasePointerSelection!: () => void;

    pointer: SectionPickerPoint | null;
    target: Element | null = null;
    locked = false;
    /** 划选只保存实际经过的独立区域，不把它们的公共祖先当成隐式选区。 */
    swept: Element[] = [];
    sweepExpansion: Element[][] = [];
    drag: PickerDragState | null = null;
    suppressDragClick = false;
    private readonly extraBoxes: HTMLElement[] = [];
    private pendingTarget: Element | null = null;
    private settleTimer: ReturnType<typeof setTimeout> | undefined;
    private settleRevision = 0;
    /** 当前范围链：首项是鼠标下的基础区域，之后每项是一次方向键扩大的结果。 */
    expansion: Element[] = [];
    private targetChanged = false;
    targetDirty: boolean;
    /** 滚动或缩放触发的绘制要立即贴合内容，不能沿用换选区域时的过渡动画。 */
    snapNextRender = false;
    private frame = 0;
    private rendering = false;
    private renderedTarget: Element | null = null;
    private renderedRect: SectionRect | null = null;
    private inspectTimer: ReturnType<typeof setTimeout> | undefined;
    private topmostTimer: ReturnType<typeof setTimeout> | undefined;
    private disposed = false;
    remembering = false;
    private rememberRevision = 0;
    private readonly summaries = new WeakMap<Element, SectionLabelSummary>();

    constructor(options: SectionPickerOptions, onDisposed: () => void) {
        this.options = options;
        this.onDisposed = onDisposed;
        this.signal = this.controller.signal;
        this.previousFocus = document.activeElement as HTMLElement | null;
        // Step 1: 创建封闭 Shadow Root 浮层；网页脚本无法读取或改写其中的界面。
        this.overlay = createPickerOverlay(options.text);
        this.pointer = options.initialPoint ?? null;
        this.targetDirty = this.pointer !== null;
        this.shadowScanner = createPickerShadowScanner({
            getMutationObserver: () => this.mutationObserver,
            isActive: () => !this.disposed && this.locked && Boolean(this.target?.isConnected),
            getSelectedRoots: () => this.selectedRoots(),
            onShadowRootDiscovered: () => this.scheduleInspect(true),
        });
        this.mutationObserver = typeof MutationObserver === 'function'
            ? new MutationObserver((records) => this.handleMutations(records))
            : null;
        this.resizeObserver = typeof ResizeObserver === 'function'
            ? new ResizeObserver(() => this.handleResize())
            : null;
        this.observeTarget();
        this.updateControls();
    }

    setReleasePointerSelection(release: () => void): void {
        this.releasePointerSelection = release;
    }

    /** 事件落在本浮层或 FluentRead 其他界面（通知、悬浮球等）上时交还给它们自己处理。 */
    isExtensionUiEvent(event: Event): boolean {
        return typeof event.composedPath === 'function'
            && event.composedPath().some((node) => node === this.overlay.host
                || ((node as Node).nodeType === 1 && isSectionPickerUi(node as Element)));
    }

    selectedRoots(): Element[] {
        return this.swept.length ? this.swept : this.target ? [this.target] : [];
    }

    private selection(): Element | readonly Element[] {
        const roots = this.selectedRoots();
        return roots.length === 1 ? roots[0] : roots;
    }

    setSwept(roots: Element[]): void {
        this.swept = roots;
        if (this.target) this.summaries.delete(this.target);
        if (roots[0]) this.summaries.delete(roots[0]);
        this.setTarget(roots[0] ?? null);
        for (const root of roots.slice(1)) this.resizeObserver?.observe(root);
    }

    updateControls(): void {
        const current = this.target?.isConnected ? this.target : null;
        renderPickerControls({
            overlay: this.overlay,
            options: this.options,
            target: current,
            summary: current ? this.summaries.get(current) : undefined,
            drag: this.drag,
            locked: this.locked,
            remembering: this.remembering,
            swept: this.swept,
            sweepExpansionLength: this.sweepExpansion.length,
            expansionLength: this.expansion.length,
            selectedCount: this.selectedRoots().length,
        });
    }

    private updateLabel(current: Element): void {
        this.updateControls();
        renderPickerLabel(
            this.overlay,
            this.extraBoxes,
            this.options,
            current,
            this.summaries.get(current),
            this.swept.length,
            Boolean(this.drag?.moved),
        );
    }

    scheduleInspect(refresh = false): void {
        // 动态计数等连续更新只合并到已经安排的盘点，不不断延后完成时间。
        if (refresh && this.inspectTimer !== undefined) return;
        if (this.inspectTimer !== undefined) clearTimeout(this.inspectTimer);
        this.inspectTimer = undefined;
        const current = this.target;
        if (!current) {
            this.updateControls();
            return;
        }
        this.updateLabel(current);
        // 划选过程中只显示范围与块数；松手后再统一盘点，避免连续改选反复遍历正文和闪换动作标签。
        if (this.drag?.moved) return;
        if (this.summaries.has(current) && !refresh) return;
        // 快速划过时只盘点停下来的区域，避免每经过一个元素就遍历一次子树。
        this.inspectTimer = setTimeout(() => {
            this.inspectTimer = undefined;
            if (this.disposed || this.target !== current || !current.isConnected) return;
            this.summaries.set(current, this.options.inspect(this.selection()));
            // “已是最大范围”提示仍在显示时先保留提示，计时结束后再显示盘点结果。
            if (this.topmostTimer === undefined) this.updateLabel(current);
            this.scheduleRender();
        }, INSPECT_DELAY_MS);
    }

    setTarget(next: Element | null): void {
        this.shadowScanner.cancel();
        this.resizeObserver?.disconnect();
        this.mutationObserver?.disconnect();
        this.rememberRevision += 1;
        this.remembering = false;
        this.overlay.rememberStatus.textContent = '';
        this.target = next;
        if (next) this.resizeObserver?.observe(next);
        this.observeTarget();
        this.targetChanged = true;
        if (this.topmostTimer !== undefined) clearTimeout(this.topmostTimer);
        this.topmostTimer = undefined;
        this.scheduleInspect();
        // 缓存只负责即时反馈，重新回到旧区域也要刷新，避免旧的 empty 摘要禁用确认。
        if (next && this.summaries.has(next)) this.scheduleInspect(true);
        this.scheduleRender();
    }

    cancelSettling(): void {
        this.settleRevision += 1;
        if (this.settleTimer !== undefined) clearTimeout(this.settleTimer);
        this.settleTimer = undefined;
        this.pendingTarget = null;
    }

    commitBase(base: Element | null): void {
        this.cancelSettling();
        this.swept = [];
        this.sweepExpansion = [];
        this.expansion = base ? [base] : [];
        this.setTarget(base);
    }

    refreshTarget(immediate = false): void {
        this.targetDirty = false;
        if (this.locked || this.drag?.moved || !this.pointer) return;
        const hit = elementAtPoint(this.pointer);
        // 操作条上的悬停不改变选区，鼠标可以平稳移向范围按钮。
        if (hit === this.overlay.host || (hit && isSectionPickerUi(hit))) {
            this.cancelSettling();
            return;
        }
        const expanded = this.expansion.length > 1 ? this.expansion[this.expansion.length - 1] : null;
        if (expanded?.isConnected && containsPoint(geometry.rect(expanded), this.pointer)) {
            this.cancelSettling();
            return;
        }
        const base = resolveSectionElement(hit, geometry);
        if (base === this.target) {
            this.cancelSettling();
            return;
        }
        if (!immediate && this.target?.isConnected) {
            const rect = geometry.rect(this.target);
            if ((!base || !containsContent(this.target, base)) && containsPoint(rect, this.pointer, POINTER_TOLERANCE)) {
                this.cancelSettling();
                return;
            }
            // 只在同一新区域持续停留后换选；快速穿过嵌套容器或段落间隙时保留旧框。
            if (this.settleTimer !== undefined && this.pendingTarget === base) return;
            this.cancelSettling();
            this.pendingTarget = base;
            const revision = this.settleRevision;
            this.settleTimer = setTimeout(() => {
                if (this.disposed || this.locked || revision !== this.settleRevision) return;
                this.settleTimer = undefined;
                // 指针可能已离开，但对应绘制帧尚未到达；旧稳定窗不能先闪出过时区域。
                const latestHit = this.pointer && elementAtPoint(this.pointer);
                if (latestHit === this.overlay.host || (latestHit && isSectionPickerUi(latestHit))
                    || resolveSectionElement(latestHit, geometry) !== base) {
                    this.cancelSettling();
                    this.targetDirty = true;
                    this.scheduleRender();
                    return;
                }
                this.commitBase(base?.isConnected ? base : null);
            }, TARGET_SETTLE_MS);
            return;
        }
        this.commitBase(base);
    }

    scheduleRender(): void {
        // 绘制过程中切换区域会就地完成本帧，不再额外排队一帧。
        if (this.disposed || this.frame || this.rendering) return;
        this.frame = scheduleFrame(() => this.render());
    }

    private render(): void {
        this.frame = 0;
        if (this.disposed) return;
        this.rendering = true;
        try {
            this.draw();
        } finally {
            this.rendering = false;
        }
    }

    private draw(): void {
        this.flushDrag();
        // 校验与绘制共用本帧几何，跨帧仍实测，保留滚动、字体与宿主动画的正确位置。
        const rects = new Map<Element, SectionRect>();
        const rectFor = (element: Element): SectionRect => {
            let rect = rects.get(element);
            if (!rect) { rect = geometry.rect(element); rects.set(element, rect); }
            return rect;
        };
        if (this.swept.some(root => !root.isConnected || !hasVisibleBox(root, rectFor(root)))) {
            this.drag = null;
            this.locked = false;
            this.commitBase(null);
            this.targetDirty = true;
        }
        let rect = this.target?.isConnected ? rectFor(this.target) : null;
        if (this.target && (!rect || !hasVisibleBox(this.target, rect))) {
            // 网页替换或隐藏了内容：丢弃失效区域，不能保留 6px 空框或确认不可见内容。
            this.locked = false;
            this.commitBase(null);
            this.targetDirty = true;
        }
        if (this.targetDirty) this.refreshTarget(this.snapNextRender);
        if (!this.target) {
            this.renderedTarget = null;
            this.renderedRect = null;
            hidePickerOverlay(this.overlay, this.extraBoxes);
            this.updateControls();
            return;
        }
        rect = rectFor(this.target);
        this.renderedTarget = this.target;
        this.renderedRect = rect;
        drawPickerHighlights(
            this.overlay,
            this.extraBoxes,
            this.target,
            rect,
            this.swept,
            rectFor,
            this.targetChanged,
            this.snapNextRender,
        );
        this.targetChanged = false;
        this.snapNextRender = false;
    }

    private showTopmostNotice(): void {
        this.overlay.labelAction.textContent = this.options.text('sectionTranslation.label.topmost');
        this.scheduleRender();
        if (this.topmostTimer !== undefined) clearTimeout(this.topmostTimer);
        this.topmostTimer = setTimeout(() => {
            this.topmostTimer = undefined;
            this.updateLabel(this.target!);
            this.scheduleRender();
        }, TOPMOST_NOTICE_MS);
    }

    expand(): void {
        if (this.remembering || !this.target?.isConnected) return;
        this.cancelSettling();
        if (this.swept.length > 0) {
            const unique = expandSweptRoots(this.swept);
            if (!unique) { this.showTopmostNotice(); return; }
            this.sweepExpansion.push(this.swept);
            this.setSwept(unique);
            return;
        }
        const next = expandSectionElement(this.target, geometry);
        if (!next) { this.showTopmostNotice(); return; }
        this.expansion.push(next);
        this.setTarget(next);
    }

    shrink(): void {
        if (this.remembering) return;
        if (this.sweepExpansion.length) { this.setSwept(this.sweepExpansion.pop()!); return; }
        if (this.expansion.length <= 1) return;
        this.cancelSettling();
        this.expansion.pop();
        this.setTarget(this.expansion[this.expansion.length - 1]!);
    }

    lockSelection(): void {
        if (!this.target?.isConnected) return;
        this.cancelSettling();
        if (!this.locked) {
            this.locked = true;
            this.observeTarget();
        }
        // 明确选中后把键盘留在选择器，避免被此前仍聚焦的网页输入框接管 Enter。
        this.overlay.bar.focus?.({preventScroll: true});
        this.summaries.delete(this.target);
        this.scheduleInspect();
        this.scheduleRender();
    }

    resetSelection(): void {
        this.locked = false;
        this.drag = null;
        this.swept = [];
        this.sweepExpansion = [];
        this.cancelSettling();
        this.expansion = [];
        this.setTarget(null);
        this.updateControls();
        this.scheduleRender();
    }

    pick(element: Element): void {
        if (this.drag || this.remembering) return;
        if (this.selectedRoots().some(root => !root.isConnected || !hasVisibleBox(root, geometry.rect(root)))) {
            this.locked = false;
            this.commitBase(null);
            return;
        }
        // 确认时重新盘点，避免页面动态更新后仍执行过时的恢复或翻译提示。
        const picked = this.selection();
        const summary = this.options.inspect(picked);
        this.summaries.set(element, summary);
        this.updateLabel(element);
        if (summary.action === 'empty' || summary.action === 'settled') return;
        const {rememberCheckbox, rememberScope, rememberMode, rememberStatus} = this.overlay;
        if (summary.action === 'translate' && rememberCheckbox.checked && this.options.rememberScopes && this.options.onRemember) {
            const revision = ++this.rememberRevision;
            const roots = this.selectedRoots();
            const choice: SectionRememberChoice = {
                site: this.options.rememberScopes[rememberScope.value === 'site' ? 'site' : 'path'],
                mode: rememberMode.value === 'auto' ? 'auto' : 'remind',
            };
            this.remembering = true;
            rememberStatus.textContent = this.options.text('sectionTranslation.rules.saving');
            this.updateControls();
            const current = (): boolean => !this.disposed && revision === this.rememberRevision && this.locked
                && roots.every(root => root.isConnected && this.selectedRoots().includes(root));
            const failRemember = () => {
                if (!current()) return;
                this.remembering = false;
                rememberStatus.textContent = this.options.text('sectionTranslation.rules.saveFailed');
                this.updateControls();
            };
            void Promise.resolve().then(() => current() ? this.options.onRemember!(picked, choice) : false).then(saved => {
                if (!current()) return;
                if (saved) { this.dispose(true); this.options.onPick(picked); }
                else failRemember();
            }).catch(failRemember);
            return;
        }
        this.dispose(true);
        this.options.onPick(picked);
    }

    collectDrag(point: SectionPickerPoint): void {
        if (collectDragPathPoint(this.drag, point)) this.scheduleRender();
    }

    flushDrag(): void {
        if (!this.drag) return;
        const nextRoots = resolveSweptDragRoots(this.drag, this.swept);
        if (nextRoots) this.setSwept(nextRoots);
    }

    finishDrag(active: PickerDragState): void {
        this.flushDrag();
        const moved = active.moved;
        this.drag = null;
        if (moved) {
            this.suppressDragClick = true;
            this.lockSelection();
            this.updateControls();
        }
    }

    handleViewportChange(event: Event): void {
        // 仅撤销受影响的旧视口路径；无关侧栏滚动不能丢掉同帧已划过的正文。
        if (this.drag && this.pointer && isViewportChangeAffectingDrag(this.drag, event)) {
            this.drag.points = [];
            this.drag.last = this.pointer;
        }
        this.targetDirty = true;
        this.snapNextRender = true;
        this.scheduleRender();
    }

    private observeTarget(): void {
        this.mutationObserver?.observe(document.documentElement, TARGET_OBSERVATION);
        // 文档观察不会穿透 ShadowRoot，额外监听目标所在树，覆盖同尺寸内容替换与祖先移除。
        for (const selected of this.selectedRoots()) {
            const root = selected.getRootNode();
            if (root.nodeType === 11) this.mutationObserver?.observe(root, TARGET_OBSERVATION);
        }
        // 锁定后才发现范围内的开放 ShadowRoot；大范围分帧完成，不阻塞一次点击。
        if (this.locked && this.target) {
            this.selectedRoots().forEach(this.shadowScanner.enqueue);
            this.shadowScanner.scan();
        }
    }

    private handleMutations(records: MutationRecord[]): void {
        if (this.disposed) return;
        // 高亮渲染会改宿主属性；自有节点不可反过来触发下一次渲染或区域盘点。
        const contentRecords = records.filter(record => !containsContent(this.overlay.host, record.target));
        if (contentRecords.length === 0) return;
        // 区域外插入横幅也会移动锁定内容，因此任何文档结构变化都重新贴合高亮。
        this.targetDirty = !this.locked;
        this.snapNextRender = true;
        this.scheduleRender();
        if (!this.target) return;
        if (this.selectedRoots().some(root => !root.isConnected)) {
            this.drag = null;
            this.locked = false;
            this.commitBase(null);
            this.targetDirty = true;
            this.scheduleRender();
        } else if (contentRecords.some(record => this.selectedRoots().some(root => containsContent(root, record.target)
            || (record.type === 'attributes' && record.target.nodeType === 1 && containsContent(record.target as Element, root))))) {
            if (this.locked) {
                // 不重新扫描锁定范围；只发现已插入子树中的新宿主和嵌套开放根。
                for (const record of contentRecords) {
                    if (record.type !== 'childList' || !this.selectedRoots().some(root => containsContent(root, record.target))) continue;
                    for (const added of record.addedNodes) this.shadowScanner.enqueue(added);
                }
                if (!this.shadowScanner.isScheduled()) this.shadowScanner.scan();
            }
            // 保留上一份可执行摘要直到新盘点完成；确认仍会同步复核，动态正文不会让按钮一直禁用。
            this.scheduleInspect(true);
            this.scheduleRender();
        }
    }

    private handleResize(): void {
        if (this.disposed) return;
        // observe 后的初始通知不代表网页刚发生布局变化，不能因此跳过正在等待的 hover 稳定窗。
        if (this.swept.length <= 1 && this.target?.isConnected && this.target === this.renderedTarget && this.renderedRect) {
            const currentRect = geometry.rect(this.target);
            if (RECT_KEYS.every(key => currentRect[key] === this.renderedRect![key])) return;
        }
        this.targetDirty = !this.locked;
        this.snapNextRender = true;
        this.scheduleRender();
    }

    dispose = (confirmed: boolean): void => {
        if (this.disposed) return;
        this.disposed = true;
        this.releasePointerSelection();
        this.drag = null;
        // 重复退出由 disposed 拒绝；仍可退出的私有会话就是唯一活动实例。
        this.onDisposed();
        this.controller.abort();
        if (this.overlay.shadow.activeElement && this.previousFocus?.isConnected) {
            this.previousFocus.focus?.({preventScroll: true});
        }
        this.mutationObserver?.disconnect();
        this.resizeObserver?.disconnect();
        this.shadowScanner.cancel();
        this.cancelSettling();
        if (this.frame) cancelFrame(this.frame);
        if (this.inspectTimer !== undefined) clearTimeout(this.inspectTimer);
        if (this.topmostTimer !== undefined) clearTimeout(this.topmostTimer);
        const {host, bar, label, box} = this.overlay;
        if (!confirmed || !box.classList.contains('is-visible')) {
            host.remove();
            return;
        }
        // 确认后保留高亮框做一次短暂收束，让用户看清选中的范围；此时已不再拦截网页事件。
        bar.classList.add('is-hidden');
        label.classList.remove('is-visible');
        box.classList.remove('is-following');
        box.classList.add('is-confirmed');
        this.extraBoxes.forEach(extra => extra.classList.add('is-confirmed'));
        setTimeout(() => host.remove(), CONFIRM_ANIMATION_MS);
    };
}
