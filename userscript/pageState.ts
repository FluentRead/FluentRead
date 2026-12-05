/**
 * @file userscript/pageState.ts
 * 文件职责：在同页 userscript 沙箱内向快捷面板和设置页提供只读页面状态查询与悬浮球恢复句柄。
 * 主要内容：保存当前页面的同步状态读取器与恢复回调，避免面板挂载时向消息总线发送额外探测消息。
 * 模块边界：仅在单页 userscript 运行时内共享回调引用，页面销毁时由 main.ts 重置为空。
 */

export interface UserscriptPageStateSnapshot {
    domain: string | null;
    uiLanguage?: string;
    paused: boolean;
    siteDisabled: boolean;
    alwaysTranslateSite: boolean;
    floatingBallDisabledOnSite: boolean;
    floatingBallHiddenForPage: boolean;
    floatingBallDisabledGlobally: boolean;
    fullPageActive: boolean;
}

export interface UserscriptPageStateBridge {
    readPageState(): UserscriptPageStateSnapshot;
    restoreFloatingBall(includeConfigPatch?: boolean): Promise<void>;
    subscribeUiLanguage?: (listener: () => void) => () => void;
}

let activeBridge: UserscriptPageStateBridge | null = null;

export function setUserscriptPageStateBridge(bridge: UserscriptPageStateBridge | null): void {
    activeBridge = bridge;
}

export function getUserscriptPageStateBridge(): UserscriptPageStateBridge | null {
    return activeBridge;
}
