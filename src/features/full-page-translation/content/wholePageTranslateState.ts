/**
 * @file src/features/full-page-translation/content/wholePageTranslateState.ts
 * 文件职责：维护「极简整页翻译（Google Translate 风格）」与顶部轻量翻译条的会话状态机，协调浏览器内置翻译准备与回退、单语替换、双语切换、还原原文、目标语言重译、Google 网页代理打开与手动收起。
 * 主要内容：定义 WholePageBarViewMode、WholePageActiveEngine、WholePageBuiltinStatus、WholePageTranslateBarState 与动作端口 WholePageTranslateActionPorts，并再导出 BrowserBuiltinPrepareResult；实现带单调请求令牌防竞态的浏览器内置翻译准备与回退编排、外部进度与配置同步、独立快捷键启停切换、顶条三态视图切换、目标语言重译、手动回退默认服务、重试语言包准备、Google 网页代理跳转、收起、订阅通知与路由重置。
 * 模块边界：本模块属于内容页纯内存状态编排层，不直接创建 Shadow DOM、不注册全局键盘事件、不持久化配置存储；渲染归 WholePageTranslateBar.vue，挂载与热键归 wholePageTranslateBar.ts，浏览器 Translator API 探测与下载归 browserBuiltinTranslate.ts。
 */
import {services} from '@/src/core/config/catalog/services';
import {
    WHOLE_PAGE_TRANSLATE_PROFILE_ID,
    buildGoogleWebTranslateUrl,
    normalizeWholePageTranslateEngine,
    normalizeWholePageTranslateFallback,
    shouldShowWholePageTranslateBar,
    type WholePageTranslateBarVisibility,
    type WholePageTranslateEngine,
    type WholePageTranslateFallback,
} from '@/src/core/config/wholePageTranslate';
import type {FullPageTranslationProgress} from '../progress';
import type {BrowserBuiltinPrepareResult} from './browserBuiltinTranslate';
import type {FrameTranslationState} from './frameSession';
import type {PageTranslationInvocation} from './runtime';

export type {BrowserBuiltinPrepareResult} from './browserBuiltinTranslate';
export type WholePageBarViewMode = 'single' | 'bilingual' | 'original';
export type WholePageActiveEngine = 'browser-builtin' | 'default-service';
export type WholePageBuiltinStatus =
    | 'idle'
    | 'downloading'
    | 'ready'
    | 'unsupported-browser'
    | 'unsupported-language'
    | 'preparation-failed';

export interface WholePageTranslateBarState {
    readonly visible: boolean;
    readonly modeActive: boolean;
    readonly modeSessionId: number | null;
    readonly viewMode: WholePageBarViewMode;
    readonly targetLanguage: string;
    readonly dismissedSessionId: number | null;
    readonly fullPageActive: boolean;
    readonly activeSessionId: number;
    readonly activeEngine: WholePageActiveEngine;
    readonly builtinStatus: WholePageBuiltinStatus;
    readonly downloadPercent: number | null;
}

export interface WholePageTranslateConfigSnapshot {
    readonly on: boolean;
    readonly to: string;
    readonly wholePageTranslateBarVisibility: WholePageTranslateBarVisibility;
    readonly wholePageTranslateEngine?: WholePageTranslateEngine;
    readonly wholePageTranslateFallback?: WholePageTranslateFallback;
}

export interface WholePageTranslateActionPorts {
    readonly isFullPageActive: () => boolean;
    readonly getSessionId: () => number | undefined;
    readonly startFullPage: (invocation: PageTranslationInvocation) => number | undefined;
    readonly restoreOriginal: () => void;
    readonly switchDisplayMode: (mode: 'single' | 'bilingual') => boolean;
    readonly cancelPendingHover?: () => void;
    readonly getConfig: () => WholePageTranslateConfigSnapshot;
    readonly prepareBrowserBuiltin?: (
        targetLanguage: string,
        onProgress?: (percent: number) => void,
    ) => Promise<BrowserBuiltinPrepareResult>;
    readonly openExternalUrl?: (url: string) => void;
    readonly getCurrentPageUrl?: () => string;
}

type StateListener = (state: WholePageTranslateBarState) => void;

const listeners = new Set<StateListener>();

let state: WholePageTranslateBarState = createInitialState();
let keepingBarForOriginal = false;
let requestToken = 0;

function createInitialState(targetLanguage = 'zh-Hans'): WholePageTranslateBarState {
    return {
        visible: false,
        modeActive: false,
        modeSessionId: null,
        viewMode: 'original',
        targetLanguage,
        dismissedSessionId: null,
        fullPageActive: false,
        activeSessionId: 0,
        activeEngine: 'browser-builtin',
        builtinStatus: 'idle',
        downloadPercent: null,
    };
}

function isBuiltinPromptOrDownloading(status: WholePageBuiltinStatus): boolean {
    return status !== 'idle' && status !== 'ready';
}

function computeVisible(
    configSnapshot: WholePageTranslateConfigSnapshot,
    modeActive: boolean,
    fullPageActive: boolean,
    activeSessionId: number,
    dismissedSessionId: number | null,
    builtinStatus: WholePageBuiltinStatus,
): boolean {
    if (!configSnapshot.on) return false;
    if (isBuiltinPromptOrDownloading(builtinStatus) && modeActive) {
        return true;
    }
    if (!shouldShowWholePageTranslateBar(configSnapshot.wholePageTranslateBarVisibility, modeActive, fullPageActive)) {
        return false;
    }
    if (fullPageActive && dismissedSessionId !== null && dismissedSessionId === activeSessionId) {
        return false;
    }
    return true;
}

function isSameState(a: WholePageTranslateBarState, b: WholePageTranslateBarState): boolean {
    return a.visible === b.visible
        && a.modeActive === b.modeActive
        && a.modeSessionId === b.modeSessionId
        && a.viewMode === b.viewMode
        && a.targetLanguage === b.targetLanguage
        && a.dismissedSessionId === b.dismissedSessionId
        && a.fullPageActive === b.fullPageActive
        && a.activeSessionId === b.activeSessionId
        && a.activeEngine === b.activeEngine
        && a.builtinStatus === b.builtinStatus
        && a.downloadPercent === b.downloadPercent;
}

function startFullPageSession(
    ports: WholePageTranslateActionPorts,
    displayMode: 'single' | 'bilingual',
    targetLanguage: string,
    engine: WholePageActiveEngine,
    builtinStatus: WholePageBuiltinStatus,
    configSnapshot: WholePageTranslateConfigSnapshot,
): boolean {
    const sessionId = ports.startFullPage({
        displayMode,
        scope: 'all',
        fullPageMode: 'viewport',
        targetLanguage,
        ...(engine === 'browser-builtin' ? {service: services.chromeTranslator} : {}),
        profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
    });
    if (sessionId === undefined) {
        commitState({
            ...createInitialState(targetLanguage),
            activeEngine: engine,
            visible: false,
        });
        return false;
    }
    const visible = computeVisible(configSnapshot, true, true, sessionId, null, builtinStatus);
    commitState({
        visible,
        modeActive: true,
        modeSessionId: sessionId,
        viewMode: displayMode,
        targetLanguage,
        dismissedSessionId: null,
        fullPageActive: true,
        activeSessionId: sessionId,
        activeEngine: engine,
        builtinStatus,
        downloadPercent: null,
    });
    return true;
}

function startWholePageWithEngine(
    ports: WholePageTranslateActionPorts,
    displayMode: 'single' | 'bilingual',
    targetLanguage: string,
    configSnapshot: WholePageTranslateConfigSnapshot,
    forceEngine?: WholePageActiveEngine,
): boolean {
    const token = ++requestToken;
    const desiredEngine = forceEngine ?? normalizeWholePageTranslateEngine(configSnapshot.wholePageTranslateEngine);
    const prepare = desiredEngine === 'browser-builtin' ? ports.prepareBrowserBuiltin : undefined;

    if (typeof prepare !== 'function') {
        return startFullPageSession(ports, displayMode, targetLanguage, 'default-service', 'idle', configSnapshot);
    }

    const onProgress = (percent: number): void => {
        if (token !== requestToken) return;
        const latestConfig = ports.getConfig();
        if (!latestConfig.on) return;
        const clamped = Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
        commitState({
            visible: true,
            modeActive: true,
            modeSessionId: null,
            viewMode: 'original',
            targetLanguage,
            dismissedSessionId: null,
            fullPageActive: false,
            activeSessionId: 0,
            activeEngine: 'browser-builtin',
            builtinStatus: 'downloading',
            downloadPercent: clamped,
        });
    };

    const settlePreparation = (result: BrowserBuiltinPrepareResult): void => {
        if (token !== requestToken) return;
        const latestConfig = ports.getConfig();
        if (!latestConfig.on) return;

        if (result.status === 'ready') {
            if (ports.isFullPageActive()) {
                ports.restoreOriginal();
            }
            startFullPageSession(ports, displayMode, targetLanguage, 'browser-builtin', 'ready', latestConfig);
            return;
        }

        const fallback = normalizeWholePageTranslateFallback(latestConfig.wholePageTranslateFallback);
        if (fallback === 'default-service') {
            if (ports.isFullPageActive()) {
                ports.restoreOriginal();
            }
            startFullPageSession(ports, displayMode, targetLanguage, 'default-service', 'idle', latestConfig);
            return;
        }

        commitState({
            visible: true,
            modeActive: true,
            modeSessionId: null,
            viewMode: 'original',
            targetLanguage,
            dismissedSessionId: null,
            fullPageActive: false,
            activeSessionId: 0,
            activeEngine: 'browser-builtin',
            builtinStatus: result.status,
            downloadPercent: null,
        });
    };

    let preparationPromise: Promise<BrowserBuiltinPrepareResult>;
    try {
        preparationPromise = Promise.resolve(prepare(targetLanguage, onProgress));
    } catch {
        settlePreparation({status: 'preparation-failed'});
        return true;
    }

    void preparationPromise.then(settlePreparation, () => {
        settlePreparation({status: 'preparation-failed'});
    });
    return true;
}

function commitState(next: WholePageTranslateBarState): WholePageTranslateBarState {
    if (isSameState(state, next)) return state;
    state = next;
    const snapshot = {...state};
    for (const listener of [...listeners]) {
        try {
            listener(snapshot);
        } catch (error) {
            console.error('[FluentRead] 极简整页翻译条状态订阅者执行失败', error);
        }
    }
    return state;
}

/** 读取当前极简整页翻译条状态快照。 */
export function getWholePageTranslateBarState(): WholePageTranslateBarState {
    return {...state};
}

/** 订阅极简整页翻译条状态变化；返回取消订阅函数。 */
export function subscribeWholePageTranslateBarState(listener: StateListener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** 结合全文翻译进度、会话快照与当前配置同步顶条可见性与视图状态。 */
export function syncWholePageBarState(
    progress: Pick<FullPageTranslationProgress, 'active' | 'sessionId'>,
    frameState: Pick<FrameTranslationState, 'sessionId' | 'translationConfig'>,
    configSnapshot: WholePageTranslateConfigSnapshot,
): WholePageTranslateBarState {
    let modeActive = state.modeActive;
    let modeSessionId = state.modeSessionId;
    let viewMode = state.viewMode;
    let targetLanguage = state.targetLanguage || configSnapshot.to;
    let dismissedSessionId = state.dismissedSessionId;
    let activeEngine = state.activeEngine;
    let builtinStatus = state.builtinStatus;
    let downloadPercent = state.downloadPercent;

    if (progress.active) {
        keepingBarForOriginal = false;
        const isWholePageSession = frameState.translationConfig?.profileId === WHOLE_PAGE_TRANSLATE_PROFILE_ID;
        if (isWholePageSession) {
            modeActive = true;
            modeSessionId = progress.sessionId;
        } else if (modeSessionId !== null && modeSessionId !== progress.sessionId) {
            modeActive = false;
            modeSessionId = null;
        }
        viewMode = frameState.translationConfig?.displayMode === 'single' ? 'single' : 'bilingual';
        targetLanguage = frameState.translationConfig?.targetLanguage || configSnapshot.to;
        if (dismissedSessionId !== null && dismissedSessionId !== progress.sessionId) {
            dismissedSessionId = null;
        }
        const sessionService = frameState.translationConfig?.service;
        if (sessionService === services.chromeTranslator) {
            activeEngine = 'browser-builtin';
            builtinStatus = 'ready';
        } else if (sessionService !== undefined) {
            activeEngine = 'default-service';
            builtinStatus = 'idle';
        } else if (!isWholePageSession) {
            activeEngine = 'default-service';
            builtinStatus = 'idle';
        }
        downloadPercent = null;
    } else if (modeActive && isBuiltinPromptOrDownloading(state.builtinStatus)) {
        viewMode = 'original';
        modeSessionId = null;
        dismissedSessionId = null;
    } else if (keepingBarForOriginal) {
        viewMode = 'original';
        modeSessionId = null;
        dismissedSessionId = null;
        builtinStatus = 'idle';
        downloadPercent = null;
    } else {
        modeActive = false;
        modeSessionId = null;
        viewMode = 'original';
        dismissedSessionId = null;
        targetLanguage = configSnapshot.to;
        activeEngine = normalizeWholePageTranslateEngine(configSnapshot.wholePageTranslateEngine);
        builtinStatus = 'idle';
        downloadPercent = null;
    }

    const visible = computeVisible(
        configSnapshot,
        modeActive,
        progress.active,
        progress.sessionId,
        dismissedSessionId,
        builtinStatus,
    );
    return commitState({
        visible,
        modeActive,
        modeSessionId,
        viewMode,
        targetLanguage,
        dismissedSessionId,
        fullPageActive: progress.active,
        activeSessionId: progress.sessionId,
        activeEngine,
        builtinStatus,
        downloadPercent,
    });
}

/** 通过独立快捷键或命令面板一键切换极简整页翻译（单语替换 + 全页可见节点 + 视口优先）。 */
export function toggleWholePageReplaceTranslation(ports: WholePageTranslateActionPorts): boolean {
    const configSnapshot = ports.getConfig();
    if (!configSnapshot.on) return false;
    const fullPageActive = ports.isFullPageActive();
    const currentSessionId = ports.getSessionId();

    if (fullPageActive && state.modeActive && state.modeSessionId !== null && state.modeSessionId === currentSessionId) {
        requestToken += 1;
        keepingBarForOriginal = false;
        ports.restoreOriginal();
        commitState({
            ...createInitialState(configSnapshot.to),
            visible: false,
        });
        return false;
    }

    ports.cancelPendingHover?.();
    keepingBarForOriginal = false;
    if (fullPageActive) {
        ports.restoreOriginal();
    }
    const targetLanguage = state.modeActive && state.targetLanguage ? state.targetLanguage : configSnapshot.to;
    return startWholePageWithEngine(ports, 'single', targetLanguage, configSnapshot);
}

/** 顶部翻译条切换「译文 / 双语 / 原文」三态视图。 */
export function setWholePageBarViewMode(
    nextMode: WholePageBarViewMode,
    ports: WholePageTranslateActionPorts,
): boolean {
    const configSnapshot = ports.getConfig();
    if (!configSnapshot.on) return false;
    const fullPageActive = ports.isFullPageActive();

    if (nextMode === 'original') {
        requestToken += 1;
        keepingBarForOriginal = true;
        if (fullPageActive) {
            ports.restoreOriginal();
        }
        const targetLanguage = state.targetLanguage || configSnapshot.to;
        const visible = computeVisible(configSnapshot, true, false, 0, null, 'idle');
        commitState({
            visible,
            modeActive: true,
            modeSessionId: null,
            viewMode: 'original',
            targetLanguage,
            dismissedSessionId: null,
            fullPageActive: false,
            activeSessionId: 0,
            activeEngine: state.activeEngine,
            builtinStatus: 'idle',
            downloadPercent: null,
        });
        return true;
    }

    keepingBarForOriginal = false;
    if (fullPageActive) {
        requestToken += 1;
        if (!ports.switchDisplayMode(nextMode)) return false;
        const activeSessionId = ports.getSessionId() ?? state.activeSessionId;
        const visible = computeVisible(configSnapshot, state.modeActive, true, activeSessionId, null, state.builtinStatus);
        commitState({
            ...state,
            visible,
            viewMode: nextMode,
            dismissedSessionId: null,
            fullPageActive: true,
            activeSessionId,
        });
        return true;
    }

    ports.cancelPendingHover?.();
    const targetLanguage = state.targetLanguage || configSnapshot.to;
    return startWholePageWithEngine(ports, nextMode, targetLanguage, configSnapshot);
}

/** 顶部翻译条切换目标语言；当前处于译文、双语或内置翻译提示状态时立即以新目标语言重翻或重新准备。 */
export function changeWholePageBarTargetLanguage(
    nextLanguage: string,
    ports: WholePageTranslateActionPorts,
): boolean {
    const configSnapshot = ports.getConfig();
    if (!configSnapshot.on) return false;
    const trimmed = nextLanguage.trim();
    if (!trimmed) return false;
    const fullPageActive = ports.isFullPageActive();
    const pendingOrBlocked = state.modeActive && isBuiltinPromptOrDownloading(state.builtinStatus);
    if (trimmed === state.targetLanguage && (fullPageActive || (state.viewMode === 'original' && !pendingOrBlocked))) {
        return false;
    }

    if (!fullPageActive && state.viewMode === 'original' && !pendingOrBlocked) {
        requestToken += 1;
        commitState({
            ...state,
            targetLanguage: trimmed,
        });
        return true;
    }

    const desiredMode: 'single' | 'bilingual' = state.viewMode === 'bilingual' ? 'bilingual' : 'single';
    ports.cancelPendingHover?.();
    keepingBarForOriginal = false;
    if (fullPageActive || state.viewMode !== 'original') {
        ports.restoreOriginal();
    }
    return startWholePageWithEngine(ports, desiredMode, trimmed, configSnapshot);
}

/** 在顶部条中手动改用扩展默认翻译服务执行整页替换翻译。 */
export function triggerWholePageFallbackToDefaultService(ports: WholePageTranslateActionPorts): boolean {
    const configSnapshot = ports.getConfig();
    if (!configSnapshot.on) return false;
    ports.cancelPendingHover?.();
    keepingBarForOriginal = false;
    if (ports.isFullPageActive()) {
        ports.restoreOriginal();
    }
    const targetLanguage = state.modeActive && state.targetLanguage ? state.targetLanguage : configSnapshot.to;
    const desiredMode: 'single' | 'bilingual' = state.viewMode === 'bilingual' ? 'bilingual' : 'single';
    return startWholePageWithEngine(ports, desiredMode, targetLanguage, configSnapshot, 'default-service');
}

/** 在顶部条点击「准备语言包」后，以用户手势重新尝试浏览器内置翻译准备与启动。 */
export function retryWholePageBuiltinPreparation(ports: WholePageTranslateActionPorts): boolean {
    const configSnapshot = ports.getConfig();
    if (!configSnapshot.on) return false;
    ports.cancelPendingHover?.();
    keepingBarForOriginal = false;
    if (ports.isFullPageActive()) {
        ports.restoreOriginal();
    }
    const targetLanguage = state.modeActive && state.targetLanguage ? state.targetLanguage : configSnapshot.to;
    const desiredMode: 'single' | 'bilingual' = state.viewMode === 'bilingual' ? 'bilingual' : 'single';
    return startWholePageWithEngine(ports, desiredMode, targetLanguage, configSnapshot, 'browser-builtin');
}

/** 使用 Google Translate 网页代理在新标签页打开当前网页（跨浏览器兜底入口）。 */
export function openWholePageGoogleWebTranslate(
    ports: Pick<WholePageTranslateActionPorts, 'getCurrentPageUrl' | 'openExternalUrl' | 'getConfig'>,
): boolean {
    const configSnapshot = ports.getConfig();
    if (!configSnapshot.on) return false;
    const pageUrl = ports.getCurrentPageUrl
        ? ports.getCurrentPageUrl()
        : (typeof window !== 'undefined' ? window.location.href : '');
    const targetLanguage = state.modeActive && state.targetLanguage ? state.targetLanguage : configSnapshot.to;
    const proxyUrl = buildGoogleWebTranslateUrl(pageUrl, targetLanguage);
    if (!proxyUrl) return false;
    if (ports.openExternalUrl) {
        ports.openExternalUrl(proxyUrl);
        return true;
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(proxyUrl, '_blank', 'noopener,noreferrer');
        return true;
    }
    return false;
}

/** 收起当前顶部翻译条，不还原已翻译正文；若处于原文或准备提示态则同时取消在途准备并退出本轮极简模式。 */
export function dismissWholePageBar(): void {
    requestToken += 1;
    keepingBarForOriginal = false;
    if (state.fullPageActive) {
        commitState({
            ...state,
            visible: false,
            dismissedSessionId: state.activeSessionId,
        });
        return;
    }
    commitState({
        ...createInitialState(state.targetLanguage),
        visible: false,
    });
}

/** 重置页面级极简整页翻译状态（用于路由变化、页面销毁或测试隔离）。 */
export function resetWholePageBarState(targetLanguage = 'zh-Hans'): void {
    requestToken += 1;
    keepingBarForOriginal = false;
    commitState(createInitialState(targetLanguage));
}
