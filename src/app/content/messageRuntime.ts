/**
 * @file src/app/content/messageRuntime.ts
 * 文件职责：创建 content 侧 runtime 消息处理函数，把 popup/background 的设置变化和功能命令映射为当前页面上的统一功能协调或状态响应。
 * 主要内容：豁免邮箱与嵌入式子文档协议消息，处理悬浮球、划词模式与延迟、区域/图片能力、进度面板、站点禁用及缓存清理完成通知，各开关消息更新配置后统一经页面功能注册表协调（遵循站点/页面门控并捕获异常），将当前页字体查询和切换交给文档身份门禁，并把右键菜单与 Popup 的局部翻译请求转给对应 feature；结合 BrowserCapabilities 对不支持功能确定性拒绝。
 * 模块边界：本文件只做消息到 feature 生命周期的适配，右键动作与反馈委托给 contextMenuCommands，全文状态与完成查询委托给 fullPageCompletionQuery，不注册全局监听器、不执行供应商翻译，也不实现组件 UI；监听安装及配置订阅由 content/runtime 负责。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {normalizeSelectionTranslatorDelay} from '@/src/core/config/model';
import {config} from '@/src/services/config/store';
import {
    invalidateFullPageTranslationSessionCache, isCommandPaletteMounted, openCommandPalette,
    unmountAreaTranslator, unmountImageTranslator,
} from './features';
import {invalidateVideoTranslationCaches} from '@/src/features/video-subtitle/content/cacheInvalidation';
import {handleFullPageCompletionQuery} from './fullPageCompletionQuery';
import {handleContextMenuNotice, handleContextMenuTranslation, handleFavoriteServiceShortcutNotice} from './contextMenuCommands';
import {browserCapabilities, type BrowserCapabilities} from '@/src/platform/browser/capabilities';
import {rejectUnsupportedContentFeature} from './featureRegistry';
import {handleInformationHighlightMessage, type InformationHighlightMessageState} from './informationHighlight';
import {handlePageTranslationFontMessage, type PageTranslationFontMessageState} from './pageTranslationFontMessage';

export interface ContentRuntimeMessageState extends InformationHighlightMessageState, PageTranslationFontMessageState {
    updateSiteDisabled(disabled: boolean): Promise<void>;
    reconcileFeatures?(): Promise<unknown> | void;
    reconcileUserscriptPage?(): Promise<boolean>;
}
export type ContentRuntimeMessageHandler = (message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean;
/** 创建当前 document 私有的 runtime message handler，避免跨生命周期共享可变状态。 */
export function createContentRuntimeMessageHandler(ctx: ContentScriptContext, state: ContentRuntimeMessageState,
    capabilities: BrowserCapabilities = browserCapabilities): ContentRuntimeMessageHandler {
    const reconcileFeatures = (): void => {
        const reconcile = state.reconcileFeatures;
        if (!reconcile) return;
        void (async () => { await reconcile(); })().catch(error => {
            console.error('[FluentRead] 内容功能协调失败:', error);
        });
    };
    return (message, _sender, sendResponse) => {
        if (!message || typeof message !== 'object') return false;
        const payload = message as Record<string, unknown>;
        if (import.meta.env.BROWSER !== 'userscript') {
            const pageFont = handlePageTranslationFontMessage(payload, _sender, ctx, state, sendResponse);
            if (pageFont !== undefined) return pageFont;
            const notice = handleContextMenuNotice(payload, ctx, state, sendResponse);
            if (notice !== undefined) return notice;
            const handled = handleInformationHighlightMessage(payload, state, ctx.isInvalid || config.on === false, sendResponse);
            if (handled !== undefined) return handled;
        }
        if (import.meta.env.BROWSER === 'userscript' && payload.type === 'reconcileUserscriptPage') {
            if (ctx.isInvalid || state.isSiteDisabled() || state.isPageSuspended?.() || !state.reconcileUserscriptPage) {
                sendResponse({status: 'unavailable'});
                return true;
            }
            void Promise.resolve().then(() => state.reconcileUserscriptPage!()).then(success => sendResponse({status: success ? 'success' : 'failed'}))
                .catch(() => sendResponse({status: 'failed'}));
            return true;
        }
        if (payload.type === 'qqMailFrameCommand' || payload.type === 'qqMailFrameRefresh'
            || payload.type === 'neteaseMailFrameCommand' || payload.type === 'neteaseMailFrameRefresh'
            || payload.type === 'embeddedFrameCommand' || payload.type === 'embeddedFrameRefresh') return false;
        if (payload.type === 'translationCacheCleared') {
            invalidateFullPageTranslationSessionCache();
            invalidateVideoTranslationCaches();
            sendResponse({status: 'success'});
            return true;
        }
        if (payload.type === 'updateSiteExtensionDisabled') {
            if (typeof payload.isDisabled !== 'boolean') return false;
            void state.updateSiteDisabled(payload.isDisabled)
                .then(() => sendResponse({status: 'success'}))
                .catch(() => sendResponse({status: 'failed'}));
            return true;
        }
        if ((state.isSiteDisabled() || state.isPageSuspended?.()) && payload.type !== 'getFullPageTranslationState') {
            sendResponse({status: 'disabled'});
            return true;
        }
        const shortcutNotice = handleFavoriteServiceShortcutNotice(payload, _sender, ctx, sendResponse);
        if (shortcutNotice !== undefined) return shortcutNotice;
        if (payload.type === 'toggleFloatingBall') {
            config.disableFloatingBall = payload.isEnabled !== true;
            reconcileFeatures();
            sendResponse();
            return true;
        }
        if (payload.type === 'updateSelectionTranslatorMode') {
            const mode = payload.mode;
            if (mode !== 'disabled' && mode !== 'bilingual' && mode !== 'translation-only') return false;
            config.selectionTranslatorMode = mode;
            config.disableSelectionTranslator = mode === 'disabled';
            reconcileFeatures();
            sendResponse();
            return true;
        }
        if (payload.type === 'updateSelectionTranslatorSettings') {
            const {trigger, hotkey, customHotkey, delay} = payload;
            if (trigger !== 'direct' && trigger !== 'icon' && trigger !== 'dot'
                && trigger !== 'Control' && trigger !== 'Alt' && trigger !== 'Shift' && trigger !== 'custom') return false;
            if (hotkey !== undefined && hotkey !== 'none' && hotkey !== 'Control'
                && hotkey !== 'Alt' && hotkey !== 'Shift' && hotkey !== 'custom') return false;
            if (customHotkey !== undefined && typeof customHotkey !== 'string') return false;
            if (delay !== undefined && typeof delay !== 'number' && typeof delay !== 'string') return false;
            // trigger 是唯一运行时真源；hotkey 仅兼容旧消息结构。
            config.selectionTranslatorTrigger = trigger;
            config.selectionTranslatorHotkey = trigger === 'Control' || trigger === 'Alt'
                || trigger === 'Shift' || trigger === 'custom'
                ? trigger
                : 'none';
            config.customSelectionTranslatorHotkey = typeof customHotkey === 'string' ? customHotkey : '';
            if (delay !== undefined) config.selectionTranslatorDelay = normalizeSelectionTranslatorDelay(delay);
            sendResponse();
            return true;
        }
        if (payload.type === 'toggleSelectionAreaTranslator') {
            if (rejectUnsupportedContentFeature(capabilities.areaTranslation, unmountAreaTranslator,
                sendResponse, '当前浏览器暂不支持圈选翻译')) return true;
            config.selectionAreaEnabled = payload.isEnabled === true;
            reconcileFeatures();
            sendResponse();
            return true;
        }
        if (payload.type === 'toggleImageTranslator') {
            if (rejectUnsupportedContentFeature(capabilities.imageTranslation, unmountImageTranslator,
                sendResponse, '当前浏览器暂不支持图片翻译与 OCR')) return true;
            config.disableImageTranslator = payload.isEnabled !== true;
            reconcileFeatures();
            sendResponse();
            return true;
        }
        if (payload.type === 'toggleTranslationProgressPanel') {
            config.translationProgressPanelEnabled = payload.isEnabled === true;
            reconcileFeatures();
            sendResponse();
            return true;
        }
        if (payload.type === 'openCommandPalette') {
            if (import.meta.env.BROWSER === 'userscript' || ctx.isInvalid || config.on === false || !isCommandPaletteMounted()) {
                sendResponse({status: 'unavailable'});
                return true;
            }
            void Promise.resolve().then(() => openCommandPalette())
                .then(() => sendResponse({status: 'success'}))
                .catch(() => sendResponse({status: 'failed'}));
            return true;
        }
        if (payload.type === 'getFullPageTranslationState') {
            return handleFullPageCompletionQuery(payload, _sender, ctx, state, sendResponse);
        }
        const contextMenu = handleContextMenuTranslation(payload, state, capabilities, sendResponse, ctx);
        if (contextMenu !== undefined) return contextMenu;
        return false;
    };
}
