/**
 * @file src/features/full-page-translation/content/wholePageTranslateState.ts
 * 文件职责：维护「极简整页翻译（Google Translate 风格）」与顶部轻量翻译条的会话状态机，协调单语替换、双语切换、还原原文、目标语言重译与手动收起。
 * 主要内容：定义 WholePageBarViewMode、WholePageTranslateBarState 与动作端口 WholePageTranslateActionPorts；实现外部进度与配置同步、独立快捷键启停切换、顶条三态视图切换（译文/双语/原文）、目标语言即时重译、当前会话收起、订阅通知与路由重置，确保与常规全文翻译互不干扰。
 * 模块边界：本模块属于内容页纯内存状态编排层，不直接创建 Shadow DOM、不注册全局键盘事件、不持久化配置存储；渲染归 WholePageTranslateBar.vue，挂载与热键归 wholePageTranslateBar.ts。
 */
import {
    WHOLE_PAGE_TRANSLATE_PROFILE_ID,
    shouldShowWholePageTranslateBar,
    type WholePageTranslateBarVisibility,
} from '@/src/core/config/wholePageTranslate';
import type {FullPageTranslationProgress} from '../progress';
import type {FrameTranslationState} from './frameSession';
import type {PageTranslationInvocation} from './runtime';

export type WholePageBarViewMode = 'single' | 'bilingual' | 'original';

export interface WholePageTranslateBarState {
    readonly visible: boolean;
    readonly modeActive: boolean;
    readonly modeSessionId: number | null;
    readonly viewMode: WholePageBarViewMode;
    readonly targetLanguage: string;
    readonly dismissedSessionId: number | null;
    readonly fullPageActive: boolean;
    readonly activeSessionId: number;
}

export interface WholePageTranslateConfigSnapshot {
    readonly on: boolean;
    readonly to: string;
    readonly wholePageTranslateBarVisibility: WholePageTranslateBarVisibility;
}

export interface WholePageTranslateActionPorts {
    readonly isFullPageActive: () => boolean;
    readonly getSessionId: () => number | undefined;
    readonly startFullPage: (invocation: PageTranslationInvocation) => number | undefined;
    readonly restoreOriginal: () => void;
    readonly switchDisplayMode: (mode: 'single' | 'bilingual') => boolean;
    readonly cancelPendingHover?: () => void;
    readonly getConfig: () => WholePageTranslateConfigSnapshot;
}

type StateListener = (state: WholePageTranslateBarState) => void;

const listeners = new Set<StateListener>();

let state: WholePageTranslateBarState = createInitialState();
let keepingBarForOriginal = false;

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
    };
}

function computeVisible(
    configSnapshot: WholePageTranslateConfigSnapshot,
    modeActive: boolean,
    fullPageActive: boolean,
    activeSessionId: number,
    dismissedSessionId: number | null,
): boolean {
    if (!configSnapshot.on) return false;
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
        && a.activeSessionId === b.activeSessionId;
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
    } else if (keepingBarForOriginal) {
        viewMode = 'original';
        modeSessionId = null;
        dismissedSessionId = null;
    } else {
        modeActive = false;
        modeSessionId = null;
        viewMode = 'original';
        dismissedSessionId = null;
        targetLanguage = configSnapshot.to;
    }

    const visible = computeVisible(
        configSnapshot,
        modeActive,
        progress.active,
        progress.sessionId,
        dismissedSessionId,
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
    });
}

/** 通过独立快捷键或命令面板一键切换极简整页翻译（单语替换 + 全页可见节点 + 视口优先）。 */
export function toggleWholePageReplaceTranslation(ports: WholePageTranslateActionPorts): boolean {
    const configSnapshot = ports.getConfig();
    if (!configSnapshot.on) return false;
    const fullPageActive = ports.isFullPageActive();
    const currentSessionId = ports.getSessionId();

    if (fullPageActive && state.modeActive && state.modeSessionId !== null && state.modeSessionId === currentSessionId) {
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
    const sessionId = ports.startFullPage({
        displayMode: 'single',
        scope: 'all',
        fullPageMode: 'viewport',
        targetLanguage,
        profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
    });
    if (sessionId === undefined) {
        commitState({
            ...createInitialState(configSnapshot.to),
            visible: false,
        });
        return false;
    }
    const visible = computeVisible(configSnapshot, true, true, sessionId, null);
    commitState({
        visible,
        modeActive: true,
        modeSessionId: sessionId,
        viewMode: 'single',
        targetLanguage,
        dismissedSessionId: null,
        fullPageActive: true,
        activeSessionId: sessionId,
    });
    return true;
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
        keepingBarForOriginal = true;
        if (fullPageActive) {
            ports.restoreOriginal();
        }
        const targetLanguage = state.targetLanguage || configSnapshot.to;
        const visible = computeVisible(configSnapshot, true, false, 0, null);
        commitState({
            visible,
            modeActive: true,
            modeSessionId: null,
            viewMode: 'original',
            targetLanguage,
            dismissedSessionId: null,
            fullPageActive: false,
            activeSessionId: 0,
        });
        return true;
    }

    keepingBarForOriginal = false;
    if (fullPageActive) {
        if (!ports.switchDisplayMode(nextMode)) return false;
        const activeSessionId = ports.getSessionId() ?? state.activeSessionId;
        const visible = computeVisible(configSnapshot, state.modeActive, true, activeSessionId, null);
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
    const sessionId = ports.startFullPage({
        displayMode: nextMode,
        scope: 'all',
        fullPageMode: 'viewport',
        targetLanguage,
        profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
    });
    if (sessionId === undefined) return false;
    const visible = computeVisible(configSnapshot, true, true, sessionId, null);
    commitState({
        visible,
        modeActive: true,
        modeSessionId: sessionId,
        viewMode: nextMode,
        targetLanguage,
        dismissedSessionId: null,
        fullPageActive: true,
        activeSessionId: sessionId,
    });
    return true;
}

/** 顶部翻译条切换目标语言；当前处于译文或双语状态时立即以新目标语言重翻当前页。 */
export function changeWholePageBarTargetLanguage(
    nextLanguage: string,
    ports: WholePageTranslateActionPorts,
): boolean {
    const configSnapshot = ports.getConfig();
    if (!configSnapshot.on) return false;
    const trimmed = nextLanguage.trim();
    if (!trimmed) return false;
    const fullPageActive = ports.isFullPageActive();
    if (trimmed === state.targetLanguage && (fullPageActive || state.viewMode === 'original')) {
        return false;
    }

    if (!fullPageActive && state.viewMode === 'original') {
        commitState({
            ...state,
            targetLanguage: trimmed,
        });
        return true;
    }

    const desiredMode: 'single' | 'bilingual' = state.viewMode === 'bilingual' ? 'bilingual' : 'single';
    ports.cancelPendingHover?.();
    keepingBarForOriginal = false;
    ports.restoreOriginal();
    const sessionId = ports.startFullPage({
        displayMode: desiredMode,
        scope: 'all',
        fullPageMode: 'viewport',
        targetLanguage: trimmed,
        profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
    });
    if (sessionId === undefined) {
        commitState({
            ...createInitialState(trimmed),
            visible: false,
        });
        return false;
    }
    const visible = computeVisible(configSnapshot, true, true, sessionId, null);
    commitState({
        visible,
        modeActive: true,
        modeSessionId: sessionId,
        viewMode: desiredMode,
        targetLanguage: trimmed,
        dismissedSessionId: null,
        fullPageActive: true,
        activeSessionId: sessionId,
    });
    return true;
}

/** 收起当前顶部翻译条，不还原已翻译正文；若处于原文态则同时退出本轮极简模式。 */
export function dismissWholePageBar(): void {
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
    keepingBarForOriginal = false;
    commitState(createInitialState(targetLanguage));
}
