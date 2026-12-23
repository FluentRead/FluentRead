/**
 * @file src/app/content/informationHighlight.ts
 * 文件职责：装配当前页面的纯本地信息高亮控制器，处理快捷键、消息开关与页面通知。
 * 主要内容：持有激活实例与页面快照；快捷键只开关当前页面（在输入框和编辑器里打字时不接管），并通过注入的通知端口反馈开启、关闭、错误或不支持；设置中的开关决定页面挂载、配置变化和路由切换后是否自动高亮，消息仍可临时开关当前页；未激活页面始终返回关闭状态。
 * 模块边界：只通过 feature public 与纯数据 protocol 装配，不调用后台、模型或网络服务，不写配置，不接触宿主原文。
 */
import {installInformationHighlight, type InformationHighlightController} from '@/src/features/information-highlight/public';
import type {InformationHighlightState} from '@/src/features/information-highlight/protocol';
import {INFORMATION_HIGHLIGHT_VISUAL_HIDDEN_KEY, normalizeInformationHighlightPreferences, type InformationHighlightPreferences} from '@/src/core/config/informationHighlight';
import {readVisibleTranslationRoot} from '@/src/features/full-page-translation/content/public';
import {matchesConfiguredHotkey} from '@/src/core/hotkey';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {showPageNotice} from '@/src/features/page-notice/public';
import type {ContentFeatureDefinition} from './featureRegistry';

type HighlightStorageChangeListener = (changes: Record<string, {newValue?: unknown}>, area: string) => void;
interface HighlightExtensionStorage {
    local: {
        get(key: string): Promise<Record<string, unknown>>;
        set(items: Record<string, unknown>): Promise<unknown>;
    };
    onChanged?: {
        addListener(listener: HighlightStorageChangeListener): void;
        removeListener(listener: HighlightStorageChangeListener): void;
    };
}
function highlightExtensionStorage(): HighlightExtensionStorage | undefined {
    const host = globalThis as {browser?: {storage?: HighlightExtensionStorage}; chrome?: {storage?: HighlightExtensionStorage}};
    const storage = host.browser?.storage ?? host.chrome?.storage;
    return storage && storage.local ? storage : undefined;
}
function persistVisualHiddenFlag(hidden: boolean): void {
    const storage = highlightExtensionStorage();
    if (!storage) return;
    try {
        void Promise.resolve(storage.local.set({[INFORMATION_HIGHLIGHT_VISUAL_HIDDEN_KEY]: hidden === true})).catch(() => {});
    } catch {}
}
export interface InformationHighlightContentRuntime {
    mount(signal: AbortSignal, isCurrent: () => boolean): void;
    unmount(): void;
    getState(): InformationHighlightState;
    setEnabled(enabled: boolean): InformationHighlightState;
    retry(): InformationHighlightState;
    updatePreferences(preferences: InformationHighlightPreferences, href?: string): void;
    routeChanged(href?: string): void;
    isSupported(): boolean;
    isVisualHidden(): boolean;
    setVisualHidden(hidden: boolean): void;
    toggleVisualHidden(): void;
    subscribe(listener: (state: InformationHighlightState) => void): () => void;
}
export type InformationHighlightNotice = 'on' | 'off' | 'hiddenOn' | 'hiddenOff' | 'error' | 'unsupported';
export interface InformationHighlightMessageState {
    isSiteDisabled(): boolean;
    isPageSuspended?(): boolean;
    informationHighlight?: Pick<InformationHighlightContentRuntime, 'getState' | 'setEnabled' | 'retry' | 'setVisualHidden'> & Partial<Pick<InformationHighlightContentRuntime, 'isSupported'>>;
}
/** undefined 表示其他功能消息；false 表示本功能参数无效，不吞掉未知协议。 */
export function handleInformationHighlightMessage(payload: Record<string, unknown>, state: InformationHighlightMessageState,
    contextDisabled: boolean, sendResponse: (response: unknown) => void): boolean | undefined {
    if (!['GET_INFORMATION_HIGHLIGHT_STATE', 'SET_INFORMATION_HIGHLIGHT_ENABLED', 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN', 'RETRY_INFORMATION_HIGHLIGHT'].includes(payload.type as string)) return undefined;
    const feature = state.informationHighlight;
    if (!feature) {sendResponse({success: false, error: 'INFORMATION_HIGHLIGHT_PAGE_UNAVAILABLE'}); return true;}
    if (payload.type === 'SET_INFORMATION_HIGHLIGHT_ENABLED' && typeof payload.enabled !== 'boolean') return false;
    if (payload.type === 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN' && typeof payload.hidden !== 'boolean') return false;
    const restricted = contextDisabled || state.isSiteDisabled() || state.isPageSuspended?.();
    if (payload.type === 'GET_INFORMATION_HIGHLIGHT_STATE') sendResponse({success: true, state: feature.getState()});
    else if (payload.type === 'SET_INFORMATION_HIGHLIGHT_VISUAL_HIDDEN') {
        const hidden = payload.hidden === true;
        if (restricted && !hidden) sendResponse({success: false, state: feature.getState(), error: 'INFORMATION_HIGHLIGHT_PAGE_DISABLED'});
        else {
            feature.setVisualHidden(hidden);
            persistVisualHiddenFlag(hidden);
            if (!hidden && payload.enable === true && !feature.getState().enabled) feature.setEnabled(true);
            sendResponse({success: true, state: feature.getState()});
        }
    }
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
    let controller: InformationHighlightController | undefined, preference = normalizeInformationHighlightPreferences(ports.preferences);
    let visualHidden = false;
    const listeners = new Set<(state: InformationHighlightState) => void>();
    const idle = (): InformationHighlightState => ({enabled: false, phase: 'idle', sessionId: '0', processedParagraphs: 0,
        queuedParagraphs: 0, highlightedSpans: 0, mode: preference.mode, hidden: visualHidden});
    const emitState = (state: InformationHighlightState) => {
        for (const listener of [...listeners]) {
            try {listener(state);} catch { /* 界面订阅异常不阻断高亮生命周期。 */ }
        }
    };
    const withHidden = (value: InformationHighlightState): InformationHighlightState => ({...value, hidden: visualHidden});
    const resolveAutoEnabled = (href?: string) => ports.shouldAutoEnable ? ports.shouldAutoEnable(href) : preference.enabled;
    const applyVisualHidden = (hidden: boolean) => {
        visualHidden = hidden === true;
        controller?.setVisualHidden(visualHidden);
        emitState(withHidden(controller?.getState() ?? idle()));
    };
    let autoEnabled = resolveAutoEnabled();
    const isSupported = () => {
        const view = ports.document.defaultView as (Window & {Highlight?: unknown; CSS?: {highlights?: unknown}}) | null;
        return Boolean(view?.Highlight && view.CSS?.highlights);
    };
    function unmount(): void {controller?.dispose(); controller = undefined; emitState(idle());}
    return {
        mount(signal, isCurrent) {
            if (signal.aborted || !isCurrent() || controller) return;
            // 只有快捷键开启的会话才提示问题，且每次开启最多提示一次；自动高亮在后台页面保持安静。
            let announce = false;
            const owner = installInformationHighlight(ports.document, preference, {isCurrent, readTranslationRoot: ports.readTranslationRoot,
                translateRange: ports.translateRange, changed(state) {
                emitState(withHidden(state));
                if (state.phase !== 'error' && state.phase !== 'unsupported') return;
                if (!announce) return;
                announce = false;
                ports.notice?.(state.phase === 'unsupported' ? 'unsupported' : 'error');
            }});
            controller = owner;
            owner.setVisualHidden(visualHidden);
            autoEnabled = resolveAutoEnabled();
            if (autoEnabled) owner.setEnabled(true);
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
            signal.addEventListener('abort', () => {owner.dispose(); if (controller === owner) {controller = undefined; emitState(idle());}}, {once: true});
        },
        unmount,
        getState: () => withHidden(controller?.getState() ?? idle()),
        setEnabled: enabled => {
            if (enabled && visualHidden) {
                applyVisualHidden(false);
                persistVisualHiddenFlag(false);
            }
            return withHidden(controller?.setEnabled(enabled) ?? idle());
        },
        retry: () => withHidden(controller?.retry() ?? idle()),
        isVisualHidden: () => visualHidden,
        setVisualHidden: applyVisualHidden,
        toggleVisualHidden: () => applyVisualHidden(!visualHidden),
        updatePreferences(next, href) {
            preference = normalizeInformationHighlightPreferences(next);
            const nextAutoEnabled = resolveAutoEnabled(href);
            const toggled = autoEnabled !== nextAutoEnabled;
            autoEnabled = nextAutoEnabled;
            controller?.updatePreferences(preference);
            if (toggled) controller?.setEnabled(nextAutoEnabled);
        },
        // 路由切换结束上一页的临时会话；按新路由站点规则与全局开关决定是否自动高亮。
        routeChanged(href) {
            controller?.setEnabled(false);
            autoEnabled = resolveAutoEnabled(href);
            if (autoEnabled) controller?.setEnabled(true);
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
    const uiLanguage = normalizeUiLanguage(ports.config.uiLanguage);
    const tr = (key: string) => translate(key, uiLanguage);
    const notice = ports.notice ?? ((message: InformationHighlightNotice) => showPageNotice(
        translate(`informationHighlight.notice.${message}`, uiLanguage),
        message === 'on' || message === 'off' || message === 'hiddenOn' || message === 'hiddenOff' ? 'success' : 'error',
        {key: 'information-highlight'}));
    const runtime = createInformationHighlightContentRuntime({document: ports.document, preferences: ports.config.informationHighlight,
        shouldAutoEnable: ports.shouldAutoEnable,
        readTranslationRoot: readVisibleTranslationRoot, canToggle: ports.canToggle,
        translateRange: translateRange && (range => {
            if (ports.canToggle?.() !== false) translateRange(range);
        }),
        notice});
    const doc = ports.document;
    const topFrame = (() => {
        try { return doc.defaultView?.top === doc.defaultView; } catch { return false; }
    })();
    let fabHost: HTMLElement | undefined, fabButton: HTMLButtonElement | undefined;
    let cleanupInteraction: (() => void) | undefined;

    function annotationsShown(): boolean {
        return runtime.getState().enabled && !runtime.isVisualHidden();
    }

    function ensureFab(): void {
        if (fabHost || !topFrame) return;
        const host = doc.createElement('div');
        host.id = 'fluent-read-highlight-visibility-toggle';
        host.setAttribute('data-fluent-read-ui', 'true');
        host.style.cssText = 'position:fixed;right:12px;bottom:120px;z-index:2147483646;';
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<style>'
            + 'button{font:600 12px/1.4 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;'
            + 'padding:5px 10px;border-radius:999px;border:1px solid #d9b6b9;background:rgba(255,255,255,.94);'
            + 'color:#a33a44;box-shadow:0 2px 8px rgba(0,0,0,.15);cursor:pointer;opacity:.78;}'
            + 'button:hover{opacity:1;}'
            + 'button.is-hidden-state{border-color:#c9c3b6;color:#5c5648;background:rgba(250,248,242,.95);}'
            + '</style><button type="button"></button>';
        const button = shadow.querySelector('button') as HTMLButtonElement;
        button.addEventListener('click', event => {
            event.preventDefault(); event.stopPropagation();
            toggleAnnotations();
        });
        doc.documentElement.appendChild(host);
        fabHost = host; fabButton = button;
    }

    function syncFab(): void {
        ensureFab();
        if (!fabHost || !fabButton) return;
        const state = runtime.getState();
        const available = topFrame && ports.config.on !== false && ports.canToggle?.() !== false
            && state.phase !== 'unsupported' && runtime.isSupported();
        fabHost.style.display = available ? '' : 'none';
        const shown = state.enabled && !runtime.isVisualHidden();
        const label = tr(shown ? 'informationHighlight.visibility.hide' : 'informationHighlight.visibility.show');
        fabButton.textContent = label;
        fabButton.title = label + ' (Alt+Shift+H)';
        fabButton.setAttribute('aria-label', label);
        fabButton.classList.toggle('is-hidden-state', !shown);
    }

    function showAnnotations(): void {
        runtime.setVisualHidden(false);
        persistVisualHiddenFlag(false);
        if (!runtime.getState().enabled) runtime.setEnabled(true);
        syncFab();
        notice('hiddenOff');
    }

    function hideAnnotations(): void {
        runtime.setVisualHidden(true);
        persistVisualHiddenFlag(true);
        syncFab();
        notice('hiddenOn');
    }

    function toggleAnnotations(): void {
        if (!runtime.isSupported()) { notice('unsupported'); return; }
        if (annotationsShown()) hideAnnotations();
        else showAnnotations();
    }

    function cleanupFab(): void {
        if (fabHost?.parentNode) fabHost.parentNode.removeChild(fabHost);
        fabHost = undefined; fabButton = undefined;
    }

    function readStoredVisualHidden(): void {
        const storage = highlightExtensionStorage();
        if (!storage) return;
        try {
            void Promise.resolve(storage.local.get(INFORMATION_HIGHLIGHT_VISUAL_HIDDEN_KEY)).then(stored => {
                if (!cleanupInteraction) return;
                if (stored && stored[INFORMATION_HIGHLIGHT_VISUAL_HIDDEN_KEY] === true) runtime.setVisualHidden(true);
                syncFab();
            }).catch(() => {});
        } catch {}
    }

    function mountInteraction(signal: AbortSignal): void {
        if (cleanupInteraction) return;
        const unsubscribe = runtime.subscribe(syncFab);
        const onStorageChanged = (changes: Record<string, {newValue?: unknown}>, area: string) => {
            if (area !== 'local') return;
            const change = changes[INFORMATION_HIGHLIGHT_VISUAL_HIDDEN_KEY];
            if (!change) return;
            runtime.setVisualHidden(change.newValue === true);
            syncFab();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (!event.isTrusted || event.repeat || event.ctrlKey || event.metaKey || !event.altKey || !event.shiftKey) return;
            if (event.code !== 'KeyH' && String(event.key).toLowerCase() !== 'h') return;
            if (ports.canToggle?.() === false) return;
            const target = event.composedPath()[0] as Element | undefined;
            if (target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])')) return;
            event.preventDefault(); event.stopPropagation();
            toggleAnnotations();
        };
        try { highlightExtensionStorage()?.onChanged?.addListener(onStorageChanged); } catch {}
        if (topFrame) doc.addEventListener('keydown', onKeyDown, {capture: true});
        const cleanup = () => {
            try { highlightExtensionStorage()?.onChanged?.removeListener(onStorageChanged); } catch {}
            if (topFrame) doc.removeEventListener('keydown', onKeyDown, {capture: true});
            unsubscribe();
            cleanupFab();
            cleanupInteraction = undefined;
        };
        signal.addEventListener('abort', cleanup, {once: true});
        cleanupInteraction = cleanup;
        readStoredVisualHidden();
        syncFab();
    }

    return {...runtime, feature: {id: 'information-highlight', isEnabled: () => ports.config.on !== false,
        mount: activation => {
            if (activation.signal.aborted) return;
            runtime.mount(activation.signal, activation.isCurrent);
            mountInteraction(activation.signal);
        },
        unmount: () => {
            runtime.unmount();
            cleanupInteraction?.();
        }}};
}
