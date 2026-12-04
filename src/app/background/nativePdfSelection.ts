/**
 * @file src/app/background/nativePdfSelection.ts
 * 文件职责：为原生 PDF 右键结果侧边栏与兜底独立窗口/标签页装配浏览器端口，并向唯一后台路由提供票据兑换处理器。
 * 主要内容：首次显式菜单动作或兑换时才创建内存单例，优先在支持原生侧边栏的浏览器中同手势打开当前标签页侧边栏并推送原地更新；不支持或失败时回退独立小窗口（移动端无 windows.create 时回退普通标签页），超长选区不携带原文进入地址、磁盘或日志。
 * 模块边界：只装配侧边栏、窗口或标签页与身份，不安装新监听器、不读取配置存储、不下载 PDF、不执行翻译；输入和票据生命周期由 selection-translation feature 管理。
 */
import {createNativePdfSelectionBridge, NATIVE_PDF_SELECTION_MAX_PENDING, type NativePdfSelectionInput, type NativePdfSelectionSender, type NativePdfSidepanelOpenOptions} from '@/src/features/selection-translation/background/nativePdfSelection';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';

type ChromiumSidepanel = {
    setOptions?: (options: {tabId?: number; path?: string; enabled?: boolean}) => Promise<void>;
    open?: (options: {tabId: number}) => Promise<void>;
};
type FirefoxSidebarAction = {
    setPanel?: (details: {tabId?: number; panel: string | null}) => Promise<void>;
    open?: () => Promise<void>;
};

let bridge: ReturnType<typeof createNativePdfSelectionBridge> | undefined;
let unfinishedWindows = 0;

function getChromiumSidepanel(): ChromiumSidepanel | undefined {
    const panel = (globalThis as typeof globalThis & {chrome?: {sidePanel?: ChromiumSidepanel}}).chrome?.sidePanel;
    return typeof panel?.setOptions === 'function' && typeof panel.open === 'function' ? panel : undefined;
}
function getFirefoxSidebarAction(): FirefoxSidebarAction | undefined {
    const api = (globalThis as typeof globalThis & {browser?: {sidebarAction?: FirefoxSidebarAction}}).browser?.sidebarAction;
    return typeof api?.setPanel === 'function' && typeof api.open === 'function' ? api : undefined;
}
export function canOpenNativePdfSidepanel(): boolean {
    return Boolean(getChromiumSidepanel() || getFirefoxSidebarAction());
}
async function openSidepanelHost(options: NativePdfSidepanelOpenOptions): Promise<void> {
    const chromium = getChromiumSidepanel();
    if (chromium) {
        // Chromium 按顺序处理这些请求；在同一次右键点击内同步提交 setOptions 和 open，保留用户激活。
        await Promise.all([
            chromium.setOptions!({tabId: options.tabId, path: options.path, enabled: true}),
            chromium.open!({tabId: options.tabId}),
        ]);
        return;
    }
    const firefox = getFirefoxSidebarAction()!;
    await Promise.all([
        firefox.setPanel!({tabId: options.tabId, panel: options.url}),
        firefox.open!(),
    ]);
}
function notifySidepanelHost(target: {tabId: number; token: string}): void {
    const sendMessage = (globalThis as typeof globalThis & {browser?: {runtime?: {sendMessage?: (message: unknown) => Promise<unknown>}}}).browser?.runtime?.sendMessage;
    if (typeof sendMessage !== 'function') return;
    void Promise.resolve(sendMessage({type: 'nativePdfSelectionUpdated', tabId: target.tabId, token: target.token})).catch(() => undefined);
}
async function openSelectionWindow(url: string) {
    if (unfinishedWindows >= NATIVE_PDF_SELECTION_MAX_PENDING) throw new Error('PDF selection window capacity');
    unfinishedWindows += 1;
    try {
        if (typeof browser.windows?.create === 'function') {
            return await browser.windows.create({url, type: 'popup', width: 520, height: 680});
        }
        const tab = await browser.tabs.create({url});
        return {id: tab.windowId, tabs: [tab]};
    }
    finally {unfinishedWindows -= 1;}
}
function getBridge() {
    if (bridge) return bridge;
    bridge = createNativePdfSelectionBridge({
        extensionId: browser.runtime.id,
        resultUrl: browser.runtime.getURL('/selection.html'),
        // 独立记录两个截止点；任一到期即失效，兼顾时间回拨和休眠。
        now: () => performance.now(),
        wallNow: Date.now,
        randomToken: () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
        openWindow: options => openSelectionWindow(options.url),
        openSidepanel: openSidepanelHost,
        notifySidepanel: notifySidepanelHost,
    });
    return bridge;
}
async function openNativePdfSelectionPopup(input: NativePdfSelectionInput): Promise<boolean> {
    if (typeof input.text === 'string' && input.text.trim().length > 4096) {
        try {await openSelectionWindow(`${browser.runtime.getURL('/selection.html')}#error=too-long`); return true;}
        catch {return false;}
    }
    return getBridge().open(input);
}

export async function openNativePdfSelection(input: NativePdfSelectionInput, tabId?: number): Promise<boolean> {
    if (typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId >= 0 && canOpenNativePdfSidepanel()) {
        if (await getBridge().openSidepanel({...input, tabId})) return true;
    }
    return openNativePdfSelectionPopup(input);
}

export function createNativePdfSelectionHandler<Context>(): BackgroundMessageHandler<Context> {
    return {type: 'claimNativePdfSelection', handle(message, context) {
        const request = message as {token?: unknown; tabId?: unknown};
        const sender = (context as {sender?: NativePdfSelectionSender} | undefined)?.sender;
        return request.token !== undefined
            ? getBridge().claim(request.token, sender)
            : getBridge().claim({tabId: request.tabId}, sender);
    }};
}
