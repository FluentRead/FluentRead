/**
 * @file userscript/overlayGuard.ts
 * 文件职责：在页内设置浮层打开期间临时隐藏悬浮球宿主，避免两个最高层级 Shadow UI 重叠遮挡交互。
 * 主要内容：监听宿主文档中的悬浮球容器并写入 data-fluent-read-ui-suspended="true"，关闭或失败回滚时恢复原属性。
 * 模块边界：只维护悬浮球挂起属性和 MutationObserver，不挂载或卸载悬浮球实例。
 */

export interface FloatingBallOverlayGuard {
    hide(): void;
    restore(): void;
}

const FLOATING_BALL_HOST_SELECTOR = '#fluent-read-floating-ball-container[data-fluent-read-userscript-host="fluent-read-floating-ball-ui"]';

export function createFloatingBallOverlayGuard(): FloatingBallOverlayGuard {
    let hiddenBallHost: HTMLElement | null = null;
    let previousBallSuspendedAttribute: string | null = null;
    let ballObserver: MutationObserver | null = null;

    const restoreHiddenBallHost = (): void => {
        if (hiddenBallHost && hiddenBallHost.getAttribute('data-fluent-read-ui-suspended') === 'true') {
            if (previousBallSuspendedAttribute !== null) {
                hiddenBallHost.setAttribute('data-fluent-read-ui-suspended', previousBallSuspendedAttribute);
            } else {
                hiddenBallHost.removeAttribute('data-fluent-read-ui-suspended');
            }
        }
        hiddenBallHost = null;
        previousBallSuspendedAttribute = null;
    };

    return {
        hide(): void {
            if (typeof document === 'undefined' || typeof document.querySelector !== 'function' || ballObserver) return;
            const sync = () => {
                const nextHost = document.querySelector<HTMLElement>(FLOATING_BALL_HOST_SELECTOR);
                if (nextHost === hiddenBallHost) return;
                restoreHiddenBallHost();
                if (!nextHost) return;
                hiddenBallHost = nextHost;
                previousBallSuspendedAttribute = nextHost.getAttribute('data-fluent-read-ui-suspended');
                nextHost.setAttribute('data-fluent-read-ui-suspended', 'true');
            };
            if (typeof MutationObserver !== 'undefined' && document.documentElement) {
                ballObserver = new MutationObserver(sync);
                ballObserver.observe(document.documentElement, {childList: true});
            }
            sync();
        },
        restore(): void {
            ballObserver?.disconnect();
            ballObserver = null;
            restoreHiddenBallHost();
        },
    };
}
