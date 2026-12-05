/**
 * @file src/app/background/runtime.ts
 * 文件职责：作为扩展后台应用的顶层启动函数，按故障隔离与消息优先顺序组装消息监听、请求头规则、标签页状态、右键菜单、角标和后台维护任务。
 * 主要内容：创建共享 TabTranslationStateStore，使用 safeInstall 隔离各子系统启动异常；优先注册后台消息 runtime，随后安装请求头网络规则、仅在 Firefox/Thunderbird 构建中装配的 Thunderbird 邮件脚本、菜单、工具栏点击、角标及后台维护任务。
 * 模块边界：本文件只负责后台生命周期启动与故障隔离，不实现消息分派、菜单规则、配置历史或缓存算法；WXT entrypoint 仅调用 startBackgroundApp，各子系统由相邻模块实现。
 */
import {installBackgroundMaintenance} from './maintenanceRuntime';
import {installRequestHeaderRuntime} from './requestHeaderRuntime';
import {installBackgroundContextMenus} from './contextMenuRuntime';
import {installBackgroundBadge} from './badgeRuntime';
import {installToolbarActionRuntime} from './toolbarActionRuntime';
import {installBackgroundMessageRuntime} from './messageRuntime';
import {TabTranslationStateStore} from './tabTranslationState';
import {installThunderbirdMessageRuntime, type ThunderbirdMessageApi} from './thunderbirdMessageRuntime';
const tabTranslationStates = new TabTranslationStateStore();
function safeInstall<T>(name: string, fn: () => T): T | undefined {
    try { return fn(); } catch (error) { console.error(`[FluentRead] 后台子系统 ${name} 启动失败:`, error); return undefined; }
}
/** 启动一次 MV2 background page 或 MV3 service worker 实例。 */
export function startBackgroundApp(): void {
    let contextMenus: ReturnType<typeof installBackgroundContextMenus> | undefined, badge: ReturnType<typeof installBackgroundBadge> | undefined, thunderbird: ReturnType<typeof installThunderbirdMessageRuntime> | undefined;
    const syncUi = (tabId: number) => { if (contextMenus?.isSupported) void contextMenus.update(tabId); if (badge?.isSupported) void badge.update(tabId); if (thunderbird?.isSupported) void thunderbird.update(tabId); };
    safeInstall('message', () => installBackgroundMessageRuntime({tabTranslationStates, onFullPageStateChanged: syncUi}));
    safeInstall('requestHeader', installRequestHeaderRuntime);
    thunderbird = (import.meta.env.BROWSER === 'safari' || import.meta.env.BROWSER === 'chrome' || import.meta.env.BROWSER === 'edge')
        ? undefined : safeInstall('thunderbird', () => installThunderbirdMessageRuntime(browser as unknown as ThunderbirdMessageApi, {tabTranslationStates, onStateChanged: syncUi}));
    contextMenus = safeInstall('contextMenus', () => installBackgroundContextMenus(tabTranslationStates));
    safeInstall('toolbarAction', () => installToolbarActionRuntime(tabTranslationStates));
    badge = safeInstall('badge', () => installBackgroundBadge(tabTranslationStates));
    safeInstall('maintenance', installBackgroundMaintenance);
}
