/**
 * @file src/app/content/contextMenuCommands.ts
 * 文件职责：将右键菜单命令转给对应翻译功能，并通过现有页面通知解释未启动操作的原因。
 * 主要内容：严格校验失败原因与选区文本，绑定通知的文档生命周期，回收图片、选区、圈选及全文翻译的实际启动状态；全文回执带文档实例标识、当前工具栏结果和脱敏诊断，成功后撤销同组过期提示。
 * 模块边界：只适配生产消息和 feature 公共入口，不执行供应商请求、不读写菜单；停用与页面挂起门禁由消息组合根统一执行。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {config} from '@/src/services/config/store';
import {isContextMenuFailureReason} from '@/src/core/context-menu/feedback';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {dismissPageNotice, showFavoriteServiceNotice, showPageNotice} from '@/src/features/page-notice/public';
import type {BrowserCapabilities} from '@/src/platform/browser/capabilities';
import {autoTranslateEnglishPage, isFullPageTranslationActive, mountSelectionTranslator, restoreOriginalContent,
    getTranslationToolbarStatus, getFullPageTranslationDiagnostic, getFullPageTranslationDocumentToken,
    startAreaTranslationFromContextMenu, startSectionTranslationPicker, translateSelectionFromContextMenu, toggleContextMenuImage} from './features';
import {respondToAreaContextMenu} from './areaContextMenuResponse';

type Respond = (response?: unknown) => void;
interface PageState {isSiteDisabled(): boolean; isPageSuspended?(): boolean;}

/** 反馈允许在停用站点显示，以便解释操作为什么不可用。 */
export function handleContextMenuNotice(payload: Record<string, unknown>, ctx: ContentScriptContext,
    state: PageState, sendResponse: Respond): boolean | undefined {
    if (payload.type === 'contextMenuNotice') {
        if (!isContextMenuFailureReason(payload.reason)) return false;
        if (ctx.isInvalid || state.isPageSuspended?.()) {
            sendResponse({status: 'failed'});
            return true;
        }
        showPageNotice(translate(`contextMenu.notice.${payload.reason}`, normalizeUiLanguage(config.uiLanguage)),
            'error', {key: 'context-menu', signal: ctx.signal, durationMs: 6000});
        sendResponse({status: 'success'});
        return true;
    }
    return undefined;
}

/** 仅接受同扩展后台发送的常用翻译服务快捷键反馈，并在当前文档卸载时自动清理。 */
export function handleFavoriteServiceShortcutNotice(payload: Record<string, unknown>, sender: unknown,
    ctx: ContentScriptContext, sendResponse: Respond): boolean | undefined {
    if (import.meta.env.BROWSER === 'userscript' || payload.type !== 'defaultServiceShortcutNotice') return undefined;
    const senderId = (sender as {id?: unknown} | undefined)?.id;
    if (ctx.isInvalid || !config.on || !browser.runtime.id || senderId !== browser.runtime.id) return false;
    const {choices, selectedIndex, failed} = payload;
    if (!Array.isArray(choices) || choices.length > 100
        || !choices.every(choice => typeof choice === 'string' && choice.length > 0 && choice.length <= 128)
        || typeof selectedIndex !== 'number' || !Number.isInteger(selectedIndex)
        || (choices.length > 0 ? selectedIndex < 0 || selectedIndex >= choices.length : selectedIndex !== -1)) return false;
    showFavoriteServiceNotice(choices, selectedIndex, failed === true, ctx.signal);
    sendResponse({status: 'success'});
    return true;
}

/** undefined 表示不是本模块可识别的命令，组合根继续分发。 */
export function handleContextMenuTranslation(payload: Record<string, unknown>, state: PageState,
    capabilities: BrowserCapabilities, sendResponse: Respond, ctx?: ContentScriptContext): boolean | undefined {
    const respond = import.meta.env.BROWSER === 'userscript' ? sendResponse
        : (response: {status: string; action?: string; isTranslated?: boolean;
            documentToken?: string; toolbarStatus?: ReturnType<typeof getTranslationToolbarStatus>; diagnostic?: ReturnType<typeof getFullPageTranslationDiagnostic>}): void => {
            if (response.status === 'success') dismissPageNotice('context-menu');
            sendResponse(response);
        };
    if (payload.type === 'contextMenuTranslateImage') {
        if (!capabilities.imageTranslation) {
            respond({status: 'disabled'});
            return true;
        }
        const toggled = toggleContextMenuImage(payload.srcUrl);
        if (toggled && typeof (toggled as PromiseLike<boolean>).then === 'function') {
            void Promise.resolve(toggled).then(
                (ok) => respond({status: ok ? 'success' : 'failed'}),
                () => respond({status: 'failed'}),
            );
            return true;
        }
        respond({status: toggled ? 'success' : 'failed'});
        return true;
    }
    if (payload.type === 'contextMenuTranslate') {
        if (config.on === false || state.isSiteDisabled()) {
            respond({status: 'disabled'});
            return true;
        }
        if (payload.action === 'selection' || payload.action === 'section') {
            if (payload.action === 'section') {
                respond({status: startSectionTranslationPicker() ? 'success' : 'failed'});
                return true;
            }
            const selectionText = typeof payload.selectionText === 'string' ? payload.selectionText : undefined;
            if (translateSelectionFromContextMenu(selectionText)) {
                respond({status: 'success'});
                return true;
            }
            if (config.disableSelectionTranslator === true || config.selectionTranslatorMode === 'disabled') {
                respond({status: 'failed'});
                return true;
            }
            const mounted = mountSelectionTranslator(ctx);
            if (mounted && typeof (mounted as PromiseLike<unknown>).then === 'function') {
                void Promise.resolve(mounted).then(
                    () => respond({status: translateSelectionFromContextMenu(selectionText) ? 'success' : 'failed'}),
                    () => respond({status: 'failed'}),
                );
                return true;
            }
            respond({status: translateSelectionFromContextMenu(selectionText) ? 'success' : 'failed'});
            return true;
        }
        if (payload.action === 'area') {
            respondToAreaContextMenu(capabilities.areaTranslation, startAreaTranslationFromContextMenu, respond);
            return true;
        }
        if (payload.action === 'fullPage' || payload.action === 'restore') {
            const restoring = payload.action === 'restore';
            const finish = () => {
                const isTranslated = isFullPageTranslationActive();
                const changed = isTranslated !== restoring;
                const diagnostic = getFullPageTranslationDiagnostic();
                respond({status: changed ? 'success' : 'failed',
                    action: changed ? (restoring ? 'restored' : 'translated') : 'unchanged', isTranslated,
                    documentToken: getFullPageTranslationDocumentToken(),
                    toolbarStatus: getTranslationToolbarStatus(), ...(diagnostic ? {diagnostic} : {})});
            };
            const started = restoring ? (restoreOriginalContent(), undefined) : autoTranslateEnglishPage();
            if (started && typeof started === 'object' && typeof (started as PromiseLike<unknown>).then === 'function') {
                void Promise.resolve(started).then(finish, finish);
            } else {
                finish();
            }
            return true;
        }
    }
    return undefined;
}
