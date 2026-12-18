/**
 * @file src/ui/useModalFocusTrap.ts
 * 文件职责：为自定义 aria-modal 弹窗提供统一的焦点闭环、Tab 焦点陷阱、背景 inert 隔离与关闭归还焦点原语，并附带 radiogroup/tablist 方向键索引计算。
 * 主要内容：弹窗打开时捕获先前焦点、将弹窗容器外的背景同级节点标记为 inert 并设置初始焦点；处理 Tab/Shift+Tab 焦点循环与可选 Escape 关闭；关闭或卸载时精准释放自身施加的 inert 并归还焦点。
 * 模块边界：纯 Vue 组合式原语与 DOM 焦点辅助函数，不依赖配置存储、浏览器扩展 API 或业务状态；兼容普通文档与闭合 ShadowRoot。
 */
import {nextTick, onBeforeUnmount, toRaw, watch, type Ref, type WatchSource} from 'vue';

const FOCUSABLE_SELECTOR = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    'summary',
    '[tabindex]:not([tabindex="-1"])',
].join(', ');

const NON_INERT_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'LINK', 'META']);

type FocusableElement = HTMLElement & {focus?: (options?: FocusOptions) => void};

function readActiveElement(dialog: HTMLElement): Element | null {
    const root = typeof dialog.getRootNode === 'function' ? dialog.getRootNode() : null;
    if (root && 'activeElement' in root) {
        return (root as Document | ShadowRoot).activeElement ?? null;
    }
    return typeof document !== 'undefined' ? (document.activeElement ?? null) : null;
}

function isHiddenByStyle(el: HTMLElement, checkVisibility: boolean): boolean {
    const style = el.style;
    if (style?.display === 'none') return true;
    if (checkVisibility && (style?.visibility === 'hidden' || style?.visibility === 'collapse')) return true;
    const getComputed = el.ownerDocument?.defaultView?.getComputedStyle;
    if (typeof getComputed === 'function') {
        const computed = getComputed(el);
        if (computed.display === 'none') return true;
        if (checkVisibility && (computed.visibility === 'hidden' || computed.visibility === 'collapse')) return true;
    }
    return false;
}

function isHiddenInClosedDetails(el: HTMLElement, details: HTMLElement): boolean {
    if (details.tagName !== 'DETAILS' || details.hasAttribute('open')) return false;
    const summary = Array.from(details.children).find(child => child.tagName === 'SUMMARY');
    return !summary || !summary.contains(el);
}

function isFocusableVisible(el: HTMLElement, dialog: HTMLElement): boolean {
    if (el.hasAttribute('hidden') || el.closest('[hidden], [inert]')) return false;
    const explicitlyVisible = el.style?.visibility === 'visible';
    let current: HTMLElement | null = el;
    while (current) {
        if (isHiddenByStyle(current, !explicitlyVisible) || isHiddenInClosedDetails(el, current)) return false;
        if (current === dialog) break;
        current = current.parentElement;
    }
    return true;
}

function getFocusableElements(dialog: HTMLElement): FocusableElement[] {
    if (typeof dialog.querySelectorAll !== 'function') return [];
    const items = Array.from(dialog.querySelectorAll<FocusableElement>(FOCUSABLE_SELECTOR));
    return items.filter(el => isFocusableVisible(el, dialog));
}

export function resolveRovingIndex(key: string, currentIndex: number, total: number): number | null {
    if (total <= 0) return null;
    if (key === 'ArrowRight' || key === 'ArrowDown') return (currentIndex + 1) % total;
    if (key === 'ArrowLeft' || key === 'ArrowUp') return (currentIndex - 1 + total) % total;
    if (key === 'Home') return 0;
    if (key === 'End') return total - 1;
    return null;
}

export interface ModalFocusTrapOptions {
    isOpen: WatchSource<boolean>;
    dialogRef: Ref<HTMLElement | null | undefined>;
    boundaryRef?: Ref<HTMLElement | null | undefined>;
    excludeInert?: () => readonly (Element | null | undefined)[];
    initialFocus?: () => HTMLElement | null | undefined;
    onEscape?: () => void;
    preventScroll?: boolean;
}

export function useModalFocusTrap(options: ModalFocusTrapOptions) {
    let disposed = false;
    let openRevision = 0;
    let previousFocus: FocusableElement | null = null;
    const lockedInert = new Set<HTMLElement>();

    function lockBackground(dialog: HTMLElement): void {
        releaseBackground();
        const excluded = new Set((options.excludeInert?.().filter(Boolean) ?? []).map(el => toRaw(el)));
        let current: Element | null = toRaw(options.boundaryRef?.value ?? dialog);
        while (current) {
            const parent: Node | null = current.parentNode ?? null;
            if (!parent || !('children' in parent)) break;
            for (const rawSibling of Array.from((parent as ParentNode).children)) {
                const sibling = toRaw(rawSibling);
                if (sibling === current || excluded.has(sibling) || NON_INERT_TAGS.has(sibling.tagName)) continue;
                const el = sibling as HTMLElement;
                if (typeof el.hasAttribute !== 'function' || el.hasAttribute('inert')) continue;
                el.setAttribute('inert', '');
                lockedInert.add(el);
            }
            if ((typeof document !== 'undefined' && toRaw(parent) === toRaw(document.body)) || parent.nodeType === 11) break;
            current = parent.nodeType === 1 ? toRaw(parent as Element) : null;
        }
    }

    function releaseBackground(): void {
        for (const el of lockedInert) {
            el.removeAttribute('inert');
        }
        lockedInert.clear();
    }

    function capturePreviousFocus(dialog: HTMLElement): void {
        const rawDialog = toRaw(dialog);
        const active = toRaw(readActiveElement(rawDialog)) as FocusableElement | null;
        if (active && active !== rawDialog && !rawDialog.contains?.(active) && typeof active.focus === 'function') {
            previousFocus = active;
        }
    }

    function restorePreviousFocus(): void {
        const target = previousFocus;
        previousFocus = null;
        if (target && target.isConnected !== false) {
            target.focus?.();
        }
    }

    function focusInitial(dialog: HTMLElement): void {
        const preferred = options.initialFocus?.();
        const target = preferred ?? getFocusableElements(dialog)[0] ?? dialog;
        if (options.preventScroll) target.focus?.({preventScroll: true});
        else target.focus?.();
    }

    function cleanup(): void {
        openRevision += 1;
        releaseBackground();
        restorePreviousFocus();
    }

    watch(options.isOpen, (open) => {
        if (!open) {
            cleanup();
            return;
        }
        const revision = ++openRevision;
        const activeNow = typeof document !== 'undefined' ? (document.activeElement as FocusableElement | null) : null;
        if (!previousFocus && activeNow && typeof activeNow.focus === 'function') {
            previousFocus = activeNow;
        }
        void nextTick(() => {
            if (disposed || revision !== openRevision) return;
            const dialog = options.dialogRef.value;
            if (!dialog) return;
            capturePreviousFocus(dialog);
            lockBackground(dialog);
            focusInitial(dialog);
        });
    }, {immediate: true, flush: 'post'});

    onBeforeUnmount(() => {
        disposed = true;
        cleanup();
    });

    function onKeydown(event: KeyboardEvent): void {
        if (event.key === 'Escape' && options.onEscape) {
            event.preventDefault?.();
            event.stopPropagation?.();
            options.onEscape();
            return;
        }
        if (event.key !== 'Tab') return;
        const dialog = toRaw(options.dialogRef.value);
        if (!dialog) return;
        const focusable = getFocusableElements(dialog);
        if (focusable.length === 0) {
            event.preventDefault?.();
            dialog.focus?.({preventScroll: true});
            return;
        }
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = toRaw(readActiveElement(dialog));
        if (event.shiftKey) {
            if (!active || active === first || active === dialog || !dialog.contains?.(active)) {
                event.preventDefault?.();
                last.focus?.();
            }
        } else if (!active || active === last || !dialog.contains?.(active)) {
            event.preventDefault?.();
            first.focus?.();
        }
    }

    return {onKeydown};
}
