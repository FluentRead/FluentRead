/**
 * @file src/ui/components/stats/useStatsBackgroundInert.ts
 * 文件职责：为统计清除确认弹窗提供统一的设置页背景 inert 锁定与安全释放能力，避免多个弹窗或失活面板误解除既有背景锁定。
 * 主要内容：记录由当前实例亲手施加的 inert 目标节点，只在原节点未处于 inert 状态时设置属性，在关闭弹窗、面板失活或组件卸载时精准恢复。
 * 模块边界：仅操作 .settings-app 容器的 inert 属性，不持有弹窗打开状态或业务消息逻辑；支持传入 ShadowRoot 查询根以兼容油猴环境。
 */

export function createStatsBackgroundInertController(getQueryRoot?: () => ParentNode | null | undefined) {
    let inertTarget: HTMLElement | null = null;

    return {
        lock(): void {
            if (inertTarget) return;
            const root = getQueryRoot?.() || document;
            const settingsApp = root.querySelector<HTMLElement>('.settings-app');
            if (!settingsApp || settingsApp.hasAttribute('inert')) return;
            inertTarget = settingsApp;
            settingsApp.setAttribute('inert', '');
        },
        release(): void {
            inertTarget?.removeAttribute('inert');
            inertTarget = null;
        },
    };
}
