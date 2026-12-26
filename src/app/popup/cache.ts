/**
 * @file src/app/popup/cache.ts
 * 文件职责：为 Popup 的缓存清理按钮提供协议适配器及原位反馈状态的纯展示与节拍计算函数。
 * 主要内容：定义 clearTranslationCache 请求结构，复用可取消的有界消息等待，验证 response.success 和页面失效同步状态；失败时优先使用后台返回的 error 字符串，否则抛出统一的缓存清理失败错误。取消和超时只结束当前调用者等待，不取消后台清理。同时导出清理阶段文案映射、结果停留时长与最小视觉反馈延迟计算。
 * 模块边界：本文件不访问任何缓存介质、不更新 Popup 通知状态，也不安装消息监听；实际清理由 background handler 与 translation cache 服务执行。
 */
import {sendTranslationCacheRequest, type CacheRequestOptions, type TranslationCacheClearResult} from '@/src/services/translation/cacheRequest';

export interface TranslationCacheClearRequest {
    type: 'clearTranslationCache';
}

export type PopupCacheClearPhase = 'idle' | 'clearing' | 'cleared' | 'cleared-pending' | 'unconfirmed' | 'error';
export type PopupCacheClearOutcomePhase = Exclude<PopupCacheClearPhase, 'idle' | 'clearing'>;

export const POPUP_CACHE_CLEAR_MIN_FEEDBACK_MS = 320;
export const POPUP_CACHE_CLEARED_HOLD_MS = 2_200;
export const POPUP_CACHE_PENDING_HOLD_MS = 3_000;
export const POPUP_CACHE_ISSUE_HOLD_MS = 4_000;

export interface PopupCacheClearPresentation {
    readonly labelKey: string;
    readonly detailKey: string;
    readonly busy: boolean;
}

const POPUP_CACHE_CLEAR_PRESENTATIONS: Readonly<Record<PopupCacheClearPhase, PopupCacheClearPresentation>> = {
    idle: {labelKey: 'popup.clearCache', detailKey: 'popup.clearCache', busy: false},
    clearing: {labelKey: 'popup.clearingCache', detailKey: 'popup.clearingCache', busy: true},
    cleared: {labelKey: 'popup.cacheClear.cleared', detailKey: 'settings.cache.cleared', busy: false},
    'cleared-pending': {labelKey: 'popup.cacheClear.cleared', detailKey: 'settings.cache.clearedPendingPages', busy: false},
    unconfirmed: {labelKey: 'popup.cacheClear.unconfirmed', detailKey: 'settings.cache.clearUnconfirmed', busy: false},
    error: {labelKey: 'popup.cacheClear.failed', detailKey: 'popup.cacheClear.failedHint', busy: false},
};

export function resolvePopupCacheClearPresentation(phase: PopupCacheClearPhase): PopupCacheClearPresentation {
    return POPUP_CACHE_CLEAR_PRESENTATIONS[phase];
}

export function resolvePopupCacheClearHoldMs(phase: PopupCacheClearOutcomePhase): number {
    if (phase === 'cleared') return POPUP_CACHE_CLEARED_HOLD_MS;
    if (phase === 'cleared-pending') return POPUP_CACHE_PENDING_HOLD_MS;
    return POPUP_CACHE_ISSUE_HOLD_MS;
}

export function resolvePopupCacheClearFinishDelayMs(
    startedAt: number,
    now: number,
    reducedMotion: boolean,
): number {
    if (reducedMotion) return 0;
    const elapsed = Math.max(0, now - startedAt);
    return elapsed < POPUP_CACHE_CLEAR_MIN_FEEDBACK_MS ? POPUP_CACHE_CLEAR_MIN_FEEDBACK_MS - elapsed : 0;
}

/** Popup 直接请求后台清库，并且只把后台明确确认的成功当作成功。 */
export async function requestTranslationCacheClear(
    sendMessage: (message: TranslationCacheClearRequest) => Promise<unknown>,
    options: CacheRequestOptions = {},
): Promise<TranslationCacheClearResult> {
    const response = await sendTranslationCacheRequest(sendMessage, 'clearTranslationCache', options);
    if (response && typeof response === 'object' && (response as {success?: unknown}).success === true) {
        const {invalidationPending} = response as {invalidationPending?: unknown};
        if (invalidationPending !== undefined && typeof invalidationPending !== 'boolean') throw new Error('后台缓存清理同步状态无效');
        return {invalidationPending: invalidationPending === true};
    }

    const error = response && typeof response === 'object'
        && typeof (response as {error?: unknown}).error === 'string'
        ? (response as {error: string}).error
        : '后台未确认缓存清理成功';
    throw new Error(error);
}
