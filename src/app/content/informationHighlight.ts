/**
 * @file src/app/content/informationHighlight.ts
 * 文件职责：装配当前页面的纯本地信息高亮控制器，处理快捷键、消息开关与页面通知。
 * 主要内容：持有激活实例与页面快照；快捷键只开关当前页面（在输入框和编辑器里打字时不接管），并通过注入的通知端口反馈开启、关闭、错误或不支持；设置中的开关决定页面挂载、配置变化和路由切换后是否自动高亮，消息仍可临时开关当前页；未激活页面始终返回关闭状态。
 * 模块边界：只通过 feature public 与纯数据 protocol 装配，不调用后台、模型或网络服务，不写配置，不接触宿主原文。
 */
import type {InformationHighlightController} from '@/src/features/information-highlight/public';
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
    updatePreferences(preferences: InformationHighlightPreferences, href?: string): void;
    routeChanged(href?: string): void;
    isSupported(): boolean;
    subscribe(listener: (state: InformationHighlightState) => void): () => void;
}
export type InformationHighlightNotice = 'on' | 'off' | 'error' | 'unsupported';
export interface InformationHighlightMessageState {
    isSiteDisabled(): boolean;
    isPageSuspended?(): boolean;
    informationHighlight?: Pick<InformationHighlightContentRuntime, 'getState' | 'setEnabled' | 'retry'> & Partial<Pick<InformationHighlightContentRuntime, 'isSupported'>>;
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
    shouldAutoEnable?(href?: string): boolean;
    readTranslationRoot?(host: Element): ShadowRoot | undefined;
    translateRange?(range: Range): void;
    canToggle?(): boolean;
    notice?(message: InformationHighlightNotice): void;
}): InformationHighlightContentRuntime {
    let controller: InformationHighlightController | undefined;
    let preference = normalizeInformationHighlightPreferences(ports.preferences);
    let mounted = false;
    let mountEpoch = 0;
    let activeIsCurrent: (() => boolean) | undefined;
    let loading: Promise<void> | undefined;
    let desiredEnabled = false;
    // 只有快捷键开启的会话才提示问题，且每次开启最多提示一次；自动高亮在后台页面保持安静。
    let announce = false;
    let lastError: string | undefined;
    const listeners = new Set<(state: InformationHighlightState) => void>();
    const idle = (): InformationHighlightState => ({enabled: false, phase: 'idle', sessionId: '0', processedParagraphs: 0,
        queuedParagraphs: 0, highlightedSpans: 0, mode: preference.mode});
    const emitState = (state: InformationHighlightState) => {
        for (const listener of [...listeners]) {
            try {listener(state);} catch { /* 界面订阅异常不阻断高亮生命周期。 */ }
        }
    };
    const resolveAutoEnabled = (href?: string) => ports.shouldAutoEnable ? ports.shouldAutoEnable(href) : preference.enabled;
    let autoEnabled = resolveAutoEnabled();
    const isSupported = () => {
        const view = ports.document.defaultView as (Window & {Highlight?: unknown; CSS?: {highlights?: unknown}}) | null;
        return Boolean(view?.Highlight && view.CSS?.highlights);
    };
    const snapshot = (): InformationHighlightState => {
        if (controller) return controller.getState();
        if (!mounted) return idle();
        if (lastError) return {...idle(), phase: 'error', errorCode: lastError};
        if (desiredEnabled) return {...idle(), enabled: true, phase: 'analyzing'};
        return idle();
    };
    const ensureLoaded = (epoch: number): void => {
        if (loading) return;
        const checkCurrent = activeIsCurrent!;
        loading = import('@/src/features/information-highlight/public').then(({installInformationHighlight}) => {
            if (!mounted || epoch !== mountEpoch) return;
            loading = undefined;
            if (!checkCurrent()) return;
            const owner = installInformationHighlight(ports.document, preference, {
                isCurrent: checkCurrent,
                readTranslationRoot: ports.readTranslationRoot,
                translateRange: ports.translateRange,
                changed(state) {
                    emitState(state);
                    if (state.phase !== 'error' && state.phase !== 'unsupported') return;
                    if (!announce) return;
                    announce = false;
                    ports.notice?.(state.phase === 'unsupported' ? 'unsupported' : 'error');
                },
            });
            controller = owner;
            if (desiredEnabled) owner.setEnabled(true);
        }, () => {
            if (!mounted || epoch !== mountEpoch) return;
            loading = undefined;
            desiredEnabled = false;
            lastError = 'INFORMATION_HIGHLIGHT_LOAD_FAILED';
            emitState(snapshot());
            if (announce) {
                announce = false;
                ports.notice?.('error');
            }
        });
    };
    const applyEnabled = (enabled: boolean): InformationHighlightState => {
        if (!mounted) return idle();
        lastError = undefined;
        if (controller) return controller.setEnabled(enabled);
        desiredEnabled = enabled;
        if (!enabled) {
            const next = idle();
            emitState(next);
            return next;
        }
        if (!isSupported()) {
            desiredEnabled = false;
            const unsupported: InformationHighlightState = {...idle(), phase: 'unsupported'};
            emitState(unsupported);
            if (announce) {
                announce = false;
                ports.notice?.('unsupported');
            }
            return unsupported;
        }
        const next = snapshot();
        emitState(next);
        ensureLoaded(mountEpoch);
        return next;
    };
    function unmount(): void {
        mountEpoch += 1;
        mounted = false;
        activeIsCurrent = undefined;
        loading = undefined;
        desiredEnabled = false;
        announce = false;
        lastError = undefined;
        controller?.dispose();
        controller = undefined;
        emitState(idle());
    }
    return {
        mount(signal, isCurrent) {
            if (signal.aborted || !isCurrent() || mounted) return;
            mountEpoch += 1;
            const epoch = mountEpoch;
            mounted = true;
            activeIsCurrent = isCurrent;
            lastError = undefined;
            autoEnabled = resolveAutoEnabled();
            if (autoEnabled) applyEnabled(true);
            // 快捷键只切换这个页面的会话，不写配置；网站停用或页面挂起时不接管按键。
            ports.document.addEventListener('keydown', event => {
                if (!event.isTrusted || event.repeat || !mounted || mountEpoch !== epoch || !isCurrent() || ports.canToggle?.() === false
                    || !preference.hotkeyEnabled || !matchesConfiguredHotkey(event, 'custom', preference.hotkey)) return;
                // 正在输入框或编辑器里打字：不带 Ctrl/Command 的组合键可能是在输入字符（macOS 的 Option 组合），不抢走。
                const target = event.composedPath()[0] as Element | undefined;
                if (!event.ctrlKey && !event.metaKey && target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])')) return;
                event.preventDefault(); event.stopPropagation();
                const enable = !snapshot().enabled;
                announce = enable;
                const state = applyEnabled(enable);
                if (state.enabled === enable && state.phase !== 'unsupported' && state.phase !== 'error') ports.notice?.(enable ? 'on' : 'off');
            }, {capture: true, signal});
            signal.addEventListener('abort', () => {if (mountEpoch === epoch) unmount();}, {once: true});
        },
        unmount,
        getState: snapshot,
        setEnabled: applyEnabled,
        retry: () => controller ? controller.retry() : applyEnabled(true),
        updatePreferences(next, href) {
            preference = normalizeInformationHighlightPreferences(next);
            const nextAutoEnabled = resolveAutoEnabled(href);
            const toggled = autoEnabled !== nextAutoEnabled;
            autoEnabled = nextAutoEnabled;
            controller?.updatePreferences(preference);
            if (toggled) applyEnabled(nextAutoEnabled);
        },
        // 路由切换结束上一页的临时会话；按新路由站点规则与全局开关决定是否自动高亮。
        routeChanged(href) {
            applyEnabled(false);
            autoEnabled = resolveAutoEnabled(href);
            if (autoEnabled) applyEnabled(true);
        },
        isSupported,
        subscribe(listener) {
            listeners.add(listener);
            return () => {listeners.delete(listener);};
        },
    };
}
/** 页面组合根只注入配置与交互端口；正文/译文只读入口与注册表定义集中在此适配器。 */
export function createPageInformationHighlightRuntime(ports: {
    document: Document;
    config: {on: boolean; uiLanguage?: string; informationHighlight: InformationHighlightPreferences};
    shouldAutoEnable?(href?: string): boolean;
    canToggle?(): boolean;
    translateRange?(range: Range): void;
    notice?(message: InformationHighlightNotice): void;
}): InformationHighlightContentRuntime & {feature: ContentFeatureDefinition} {
    const translateRange = ports.translateRange;
    const runtime = createInformationHighlightContentRuntime({document: ports.document, preferences: ports.config.informationHighlight,
        shouldAutoEnable: ports.shouldAutoEnable,
        readTranslationRoot: readVisibleTranslationRoot, canToggle: ports.canToggle,
        translateRange: translateRange && (range => {
            if (ports.canToggle?.() !== false) translateRange(range);
        }),
        notice: ports.notice ?? (message => showPageNotice(translate(`informationHighlight.notice.${message}`, normalizeUiLanguage(ports.config.uiLanguage)),
            message === 'on' || message === 'off' ? 'success' : 'error', {key: 'information-highlight'}))});
    return {...runtime, feature: {id: 'information-highlight', isEnabled: () => ports.config.on !== false,
        mount: activation => runtime.mount(activation.signal, activation.isCurrent), unmount: runtime.unmount}};
}
