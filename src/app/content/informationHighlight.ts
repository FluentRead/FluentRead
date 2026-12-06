/**
 * @file src/app/content/informationHighlight.ts
 * 文件职责：装配当前页面的纯本地信息高亮控制器，处理快捷键、消息开关与页面通知。
 * 主要内容：持有激活实例与页面快照；快捷键只开关当前页面（在输入框和编辑器里打字时不接管），并通过注入的通知端口反馈开启、关闭、错误或不支持；设置中的开关决定页面挂载、配置变化和路由切换后是否自动高亮，消息仍可临时开关当前页；未激活页面始终返回关闭状态。
 * 模块边界：只通过 feature public 与纯数据 protocol 装配，不调用后台、模型或网络服务，不写配置，不接触宿主原文。
 */
import {installInformationHighlight, type InformationHighlightController} from '@/src/features/information-highlight/public';
import type {InformationHighlightState} from '@/src/features/information-highlight/protocol';
import {normalizeInformationHighlightPreferences, type InformationHighlightPreferences} from '@/src/core/config/informationHighlight';
import {readVisibleTranslationRoot} from '@/src/features/full-page-translation/content/public';
import {matchesConfiguredHotkey} from '@/src/core/hotkey';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {showPageNotice} from '@/src/features/page-notice/public';
import type {ContentFeatureDefinition} from './featureRegistry';
export interface InformationHighlightContentRuntime {
    mount(signal: AbortSignal, isCurrent: () => boolean): void;
    unmount(): void;
    getState(): InformationHighlightState;
    setEnabled(enabled: boolean): InformationHighlightState;
    retry(): InformationHighlightState;
    updatePreferences(preferences: InformationHighlightPreferences): void;
    routeChanged(): void;
}
export type InformationHighlightNotice = 'on' | 'off' | 'error' | 'unsupported';
export interface InformationHighlightMessageState {
    isSiteDisabled(): boolean;
    isPageSuspended?(): boolean;
    informationHighlight?: Pick<InformationHighlightContentRuntime, 'getState' | 'setEnabled' | 'retry'>;
}
/** undefined 表示其他功能消息；false 表示本功能参数无效，不吞掉未知协议。 */
export function handleInformationHighlightMessage(payload: Record<string, unknown>, state: InformationHighlightMessageState,
    contextDisabled: boolean, sendResponse: (response: unknown) => void): boolean | undefined {
    if (!['GET_INFORMATION_HIGHLIGHT_STATE', 'SET_INFORMATION_HIGHLIGHT_ENABLED', 'RETRY_INFORMATION_HIGHLIGHT'].includes(payload.type as string)) return undefined;
    const feature = state.informationHighlight;
    if (!feature) {sendResponse({success: false, error: 'INFORMATION_HIGHLIGHT_PAGE_UNAVAILABLE'}); return true;}
    if (payload.type === 'SET_INFORMATION_HIGHLIGHT_ENABLED' && typeof payload.enabled !== 'boolean') return false;
    const restricted = contextDisabled || state.isSiteDisabled() || state.isPageSuspended?.();
    if (payload.type === 'GET_INFORMATION_HIGHLIGHT_STATE') sendResponse({success: true, state: feature.getState()});
    else if (restricted && payload.enabled !== false) sendResponse({success: false, state: feature.getState(), error: 'INFORMATION_HIGHLIGHT_PAGE_DISABLED'});
    else sendResponse({success: true, state: payload.type === 'RETRY_INFORMATION_HIGHLIGHT' ? feature.retry() : feature.setEnabled(payload.enabled === true)});
    return true;
}
export function createInformationHighlightContentRuntime(ports: {
    document: Document;
    preferences: InformationHighlightPreferences;
    readTranslationRoot?(host: Element): ShadowRoot | undefined;
    translateRange?(range: Range): void;
    canToggle?(): boolean;
    notice?(message: InformationHighlightNotice): void;
}): InformationHighlightContentRuntime {
    let controller: InformationHighlightController | undefined, preference = normalizeInformationHighlightPreferences(ports.preferences);
    const idle = (): InformationHighlightState => ({enabled: false, phase: 'idle', sessionId: '0', processedParagraphs: 0,
        queuedParagraphs: 0, highlightedSpans: 0, mode: preference.mode});
    function unmount(): void {controller?.dispose(); controller = undefined;}
    return {
        mount(signal, isCurrent) {
            if (signal.aborted || !isCurrent() || controller) return;
            // 只有快捷键开启的会话才提示问题，且每次开启最多提示一次；自动高亮在后台页面保持安静。
            let announce = false;
            const owner = installInformationHighlight(ports.document, preference, {isCurrent, readTranslationRoot: ports.readTranslationRoot,
                translateRange: ports.translateRange, changed(state) {
                if (state.phase !== 'error' && state.phase !== 'unsupported') return;
                if (!announce) return;
                announce = false;
                ports.notice?.(state.phase === 'unsupported' ? 'unsupported' : 'error');
            }});
            controller = owner;
            if (preference.enabled) owner.setEnabled(true);
            // 快捷键只切换这个页面的会话，不写配置；网站停用或页面挂起时不接管按键。
            ports.document.addEventListener('keydown', event => {
                if (!event.isTrusted || event.repeat || controller !== owner || !isCurrent() || ports.canToggle?.() === false
                    || !preference.hotkeyEnabled || !matchesConfiguredHotkey(event, 'custom', preference.hotkey)) return;
                // 正在输入框或编辑器里打字：不带 Ctrl/Command 的组合键可能是在输入字符（macOS 的 Option 组合），不抢走。
                const target = event.composedPath()[0] as Element | undefined;
                if (!event.ctrlKey && !event.metaKey && target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])')) return;
                event.preventDefault(); event.stopPropagation();
                const enable = !owner.getState().enabled;
                announce = enable;
                const state = owner.setEnabled(enable);
                if (state.enabled === enable && state.phase !== 'unsupported') ports.notice?.(enable ? 'on' : 'off');
            }, {capture: true, signal});
            signal.addEventListener('abort', () => {owner.dispose(); if (controller === owner) controller = undefined;}, {once: true});
        },
        unmount,
        getState: () => controller?.getState() ?? idle(),
        setEnabled: enabled => controller?.setEnabled(enabled) ?? idle(),
        retry: () => controller?.retry() ?? idle(),
        updatePreferences(next) {
            const toggled = preference.enabled !== (next?.enabled === true);
            preference = normalizeInformationHighlightPreferences(next); controller?.updatePreferences(preference);
            if (toggled) controller?.setEnabled(preference.enabled);
        },
        // 路由切换结束上一页的临时会话；保存为开启时在新正文上继续。
        routeChanged() {controller?.setEnabled(false); if (preference.enabled) controller?.setEnabled(true);},
    };
}
/** 页面组合根只注入配置与交互端口；正文/译文只读入口与注册表定义集中在此适配器。 */
export function createPageInformationHighlightRuntime(ports: {
    document: Document;
    config: {on: boolean; uiLanguage?: string; informationHighlight: InformationHighlightPreferences};
    canToggle?(): boolean;
    translateRange?(range: Range): void;
    notice?(message: InformationHighlightNotice): void;
}): InformationHighlightContentRuntime & {feature: ContentFeatureDefinition} {
    const translateRange = ports.translateRange;
    const runtime = createInformationHighlightContentRuntime({document: ports.document, preferences: ports.config.informationHighlight,
        readTranslationRoot: readVisibleTranslationRoot, canToggle: ports.canToggle,
        translateRange: translateRange && (range => {
            if (ports.canToggle?.() !== false) translateRange(range);
        }),
        notice: ports.notice ?? (message => showPageNotice(translate(`informationHighlight.notice.${message}`, normalizeUiLanguage(ports.config.uiLanguage)),
            message === 'on' || message === 'off' ? 'success' : 'error', {key: 'information-highlight'}))});
    return {...runtime, feature: {id: 'information-highlight', isEnabled: () => ports.config.on !== false,
        mount: activation => runtime.mount(activation.signal, activation.isCurrent), unmount: runtime.unmount}};
}
