/**
 * @file src/app/background/contextMenuActions.ts
 * 文件职责：执行右键菜单点击后的实际动作，把菜单语义翻译成发往对应 frame 的运行时消息或网站级配置写入。
 * 主要内容：转发划词、整页、圈选和图片四类翻译请求并回收全文翻译状态；原生在线 PDF 的划词优先在同一次点击手势内于当前标签页侧边栏展示并原地更新（不支持侧边栏时回退独立小窗），整页入口仍打开扩展阅读器；按基础域切换当前网站的扩展开关。
 * 模块边界：本文件只负责动作执行，不创建菜单、不计算标题、不缓存标签页状态；菜单结构归 core/context-menu，生命周期与状态同步归 contextMenuRuntime。
 */
import {contextMenuItemId, type ContextMenuActionId} from '@/src/core/context-menu/domain';
import {
    findBestSiteRuleMatch,
    isExtensionDisabledOnSite,
    normalizeDisabledExtensionDomains,
    normalizeSiteHostname,
} from '@/src/core/site-rules/domain';
import {config, configReady, saveConfig} from '@/src/services/config/store';
import {backgroundConfigMutations} from './configMutationQueue';
import {createPdfReaderUrl, getPdfSourceUrl} from '@/src/features/document-translation/core/pdfSource';
import {normalizeTranslationToolbarStatus, type TranslationToolbarStatus} from '@/src/features/full-page-translation/toolbarStatus';
import type {FullPageStateResponse} from './tabTranslationQuery';
import type {ContextMenuFailureReason} from '@/src/core/context-menu/feedback';
import {canOpenNativePdfSidepanel, openNativePdfSelection} from './nativePdfSelection';

export interface ContextMenuClickInfo {
    readonly menuItemId?: unknown;
    readonly srcUrl?: string;
    readonly frameId?: number;
    readonly frameUrl?: string;
    readonly pageUrl?: string;
    readonly selectionText?: string;
}

export interface ContextMenuClickTab {
    readonly id?: number;
    readonly url?: string;
    readonly pendingUrl?: string;
    readonly title?: string;
}

/** 点击结果：翻译类动作回传新的全文翻译与进度状态，网站开关回传该网站之后的禁用状态。 */
export interface ContextMenuActionResult {
    readonly handled: boolean;
    readonly isTranslated?: boolean;
    readonly toolbarStatus?: TranslationToolbarStatus;
    readonly isSiteDisabled?: boolean;
    readonly reason?: ContextMenuFailureReason;
}

function targetFrameId(info: ContextMenuClickInfo): number {
    return Number.isInteger(info.frameId) && info.frameId! >= 0 ? info.frameId! : 0;
}

async function sendToFrame(tabId: number, info: ContextMenuClickInfo, message: Record<string, unknown>): Promise<unknown> {
    return browser.tabs.sendMessage(tabId, message, {frameId: targetFrameId(info)});
}

/**
 * 切换当前网站的扩展开关，并回传切换之后的禁用状态。
 *
 * 与弹窗一致，只写入基础域名单；必须经后台配置队列 saveConfig 持久化并广播，
 * 直接改写内存 config 既不会落盘也不会通知内容脚本，Service Worker 重启后即丢失。
 */
export async function toggleSiteExtensionDisabled(info: ContextMenuClickInfo, tab: ContextMenuClickTab): Promise<ContextMenuActionResult> {
    const url = info.pageUrl || tab.url || '';
    const host = normalizeSiteHostname(url);
    if (!host) return {handled: false};
    return backgroundConfigMutations.run(async () => {
        await configReady;
        // 在队列内读取最新名单，避免与并发保存交叉时回写旧值。
        const domains = normalizeDisabledExtensionDomains(config.disabledExtensionDomains);
        const matched = findBestSiteRuleMatch(url, domains);
        const disabled = matched !== null;
        const disabledExtensionDomains = disabled
            ? domains.filter((item) => item !== matched.pattern)
            : [...domains, host];
        await saveConfig({...config, disabledExtensionDomains}, {recordHistory: true});
        return {handled: true, isSiteDisabled: !disabled, isTranslated: disabled ? undefined : false};
    });
}

const NATIVE_PDF_SELECTION_MENU_ID = contextMenuItemId('selection', 'translateSelection');

function isNativePdfSelectionDisabled(pdfSource: string): boolean {
    return config.on === false || config.disableSelectionTranslator === true || config.selectionTranslatorMode === 'disabled'
        || isExtensionDisabledOnSite(pdfSource, config.disabledExtensionDomains);
}

/** 在原生菜单点击的同步用户手势内直接打开当前标签页侧边栏，避免等待异步初始化丢失浏览器激活。 */
export function handleNativePdfSelectionMenuClick(info: ContextMenuClickInfo, tab: ContextMenuClickTab | undefined): boolean {
    const tabId = tab?.id;
    if (info.menuItemId !== NATIVE_PDF_SELECTION_MENU_ID || typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0) return false;
    if (!canOpenNativePdfSidepanel()) return false;
    const pdfSource = [info.frameUrl, info.pageUrl, tab?.url].map(url => getPdfSourceUrl(url || '')).find(url => url !== null);
    if (!pdfSource || isNativePdfSelectionDisabled(pdfSource)) return false;
    const text = typeof info.selectionText === 'string' ? info.selectionText : '';
    if (!text.trim()) return false;
    void openNativePdfSelection({text, sourceUrl: pdfSource, title: tab?.title || ''}, tabId)
        .catch(error => console.error('[FluentRead] 原生 PDF 划词侧边栏打开失败', error));
    return true;
}

/** 执行一次菜单动作；isTranslated 表示页面在动作之后的全文翻译状态，未知时返回 undefined。 */
export async function runContextMenuAction(
    action: ContextMenuActionId,
    tabId: number,
    info: ContextMenuClickInfo,
    tab: ContextMenuClickTab,
    wasTranslated: boolean,
): Promise<ContextMenuActionResult> {
    if (action === 'toggleSite') return toggleSiteExtensionDisabled(info, tab);
    // 自有扩展文档页没有 content script；使用带目标页 ID 的运行时消息，仅该阅读页响应。
    if (action === 'translateSelection' && tab.url && tab.url.split(/[?#]/u)[0] === browser.runtime?.getURL?.('/document.html')) {
        const response = await browser.runtime.sendMessage({type: 'documentSelectionTranslate', tabId}) as {status?: unknown} | undefined;
        return {handled: response?.status === 'success'};
    }
    // 原生 PDF 内部选区不向网页脚本暴露；右键菜单提供的文本经一次性票据交给独立结果页。
    // 整页动作只查看顶层 URL；划词动作允许来自嵌入 PDF 的 frame，不能把普通宿主页误当 PDF。
    const pdfCandidates = action === 'translateSelection' ? [info.frameUrl, info.pageUrl, tab.url]
        : action === 'translatePage' ? [info.pageUrl, tab.url] : [];
    const pdfSource = pdfCandidates.map(url => getPdfSourceUrl(url || '')).find(url => url !== null);
    if (pdfSource) {
        if (action === 'translateSelection') {
            if (isNativePdfSelectionDisabled(pdfSource)) return {handled: false, reason: 'disabled'};
            const handled = await openNativePdfSelection({text: info.selectionText || '', sourceUrl: pdfSource, title: tab.title || ''}, tabId);
            return handled ? {handled: true} : {handled: false, reason: 'selectionUnavailable'};
        }
        await browser.tabs.create({url: createPdfReaderUrl(browser.runtime.getURL('/document.html'), pdfSource)});
        return {handled: true};
    }
    if (action === 'translateImage') {
        const response = await sendToFrame(tabId, info, {type: 'contextMenuTranslateImage', srcUrl: info.srcUrl}) as FullPageStateResponse | undefined;
        return response?.status === 'success' ? {handled: true}
            : {handled: false, reason: response?.status === 'disabled' ? 'disabled' : 'imageUnavailable'};
    }
    if (action === 'translateSelection' || action === 'translateArea') {
        const response = await sendToFrame(tabId, info, {
            type: 'contextMenuTranslate',
            action: action === 'translateSelection' ? 'selection' : 'area',
            ...(action === 'translateSelection' && typeof info.selectionText === 'string' ? {selectionText: info.selectionText} : {}),
        }) as FullPageStateResponse | undefined;
        return response?.status === 'success' ? {handled: true} : {
            handled: false,
            reason: response?.status === 'disabled' ? 'disabled'
                : action === 'translateSelection' ? 'selectionUnavailable' : 'areaUnavailable',
        };
    }
    // 整页翻译始终作用于顶层文档，不能落到用户右键所在的子 frame。
    const response = await browser.tabs.sendMessage(tabId, {
        type: 'contextMenuTranslate',
        action: wasTranslated ? 'restore' : 'fullPage',
    }, {frameId: 0}) as FullPageStateResponse | undefined;
    if (response?.status !== 'success') return {handled: false};
    const isTranslated = typeof response.isTranslated === 'boolean' ? response.isTranslated : !wasTranslated;
    return {
        handled: true,
        isTranslated,
        ...(response.toolbarStatus !== undefined
            ? {toolbarStatus: normalizeTranslationToolbarStatus(response.toolbarStatus)}
            : {}),
    };
}
