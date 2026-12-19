/**
 * @file src/app/popup/usePopupDrawerViewport.ts
 * 文件职责：抽离 Popup 抽屉的可见视口动态跟踪与弹窗级键盘交互（Escape 逐层收起与赞赏弹窗 Tab 焦点闭环），使 PopupApp.vue 聚焦核心业务编排。
 * 主要内容：导出 observePopupDrawerViewport 与 createPopupKeydownHandler；在抽屉开启期间同步 --fluent-read-drawer-* 变量与极矮视口标记并在高度恢复时回调聚焦修正，关闭或销毁时完整清理属性与订阅；统一处理语言下拉、赞赏浮层、服务子视图、抽屉、诊断详情和提示卡片的 Escape 优先级以及赞赏对话框内的 Tab 键盘循环。
 * 模块边界：只操作调用方传入的 DOM 容器与控制回调，不持有业务配置、不发起扩展存储或网络请求，也不直接挂载 Vue 组件。
 */
import {getVisualViewportRect, observeVisualViewport} from '@/src/platform/dom/visualViewport';

const DRAWER_VIEWPORT_PROPERTIES = ['left', 'top', 'width', 'height'] as const;
const SHORT_DRAWER_VIEWPORT_THRESHOLD_PX = 224;

export interface ObservePopupDrawerViewportOptions {
    overlay: HTMLElement;
    isCurrent: () => boolean;
    onHeightExpand: () => void;
    readViewport?: typeof getVisualViewportRect;
    subscribeViewport?: typeof observeVisualViewport;
}

/** 绑定抽屉遮罩的可见视口订阅，返回释放函数以完整还原属性与自定义 CSS 变量。 */
export function observePopupDrawerViewport(options: ObservePopupDrawerViewportOptions): () => void {
    const {
        overlay,
        isCurrent,
        onHeightExpand,
        readViewport = getVisualViewportRect,
        subscribeViewport = observeVisualViewport,
    } = options;
    let previousHeight: number | undefined;
    const update = (): void => {
        if (!isCurrent() || !overlay.isConnected) return;
        const viewport = readViewport();
        for (const property of DRAWER_VIEWPORT_PROPERTIES) {
            overlay.style.setProperty(`--fluent-read-drawer-${property}`, `${viewport[property]}px`);
        }
        overlay.setAttribute('data-fluent-read-popup-viewport', '');
        overlay.toggleAttribute('data-fluent-read-popup-short', viewport.height < SHORT_DRAWER_VIEWPORT_THRESHOLD_PX);
        if (previousHeight !== undefined && viewport.height > previousHeight) onHeightExpand();
        previousHeight = viewport.height;
    };
    update();
    const stop = subscribeViewport(update);
    return () => {
        stop();
        overlay.removeAttribute('data-fluent-read-popup-viewport');
        overlay.removeAttribute('data-fluent-read-popup-short');
        for (const property of DRAWER_VIEWPORT_PROPERTIES) {
            overlay.style.removeProperty(`--fluent-read-drawer-${property}`);
        }
    };
}

export interface PopupKeydownHandlerDeps {
    isActive: () => boolean;
    isLanguagePopperOpen: () => boolean;
    isDonationVisible: () => boolean;
    closeDonation: () => void;
    getDonationCard: () => HTMLElement | null;
    isDrawerVisible: () => boolean;
    isServicesDrawer: () => boolean;
    backToServicesOverview: () => boolean;
    closeDrawer: () => void;
    closeDiagnosticDetails: (event: KeyboardEvent) => boolean;
    closeTooltips: () => void;
    getActiveElement: () => Element | null;
}

/** 创建 Popup 统一键盘事件处理器，按浮层层级逐级处理 Escape，并为赞赏对话框维护 Tab 焦点闭环。 */
export function createPopupKeydownHandler(deps: PopupKeydownHandlerDeps): (event: KeyboardEvent) => void {
    return (event: KeyboardEvent): void => {
        if (!deps.isActive()) return;
        if (event.key === 'Escape') {
            if (deps.isLanguagePopperOpen()) {
                event.preventDefault();
                return;
            }
            if (deps.isDonationVisible()) {
                event.preventDefault();
                deps.closeDonation();
                return;
            }
            if (deps.isDrawerVisible()) {
                event.preventDefault();
                if (deps.isServicesDrawer()) {
                    if (!deps.backToServicesOverview()) deps.closeDrawer();
                } else {
                    deps.closeDrawer();
                }
                return;
            }
            if (deps.closeDiagnosticDetails(event)) return;
            deps.closeTooltips();
        }
        if (!deps.isDonationVisible() || event.key !== 'Tab') return;
        const card = deps.getDonationCard();
        const controls = card?.querySelectorAll<HTMLElement>('button, a[href]');
        if (!controls?.length) return;
        const first = controls[0];
        const last = controls[controls.length - 1];
        const active = deps.getActiveElement();
        const outside = !card!.contains(active);
        if (outside || (event.shiftKey && active === first) || (!event.shiftKey && active === last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
        }
    };
}
