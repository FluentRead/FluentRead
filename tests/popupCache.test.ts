import {describe, expect, it, vi} from 'vitest';
import {
    POPUP_CACHE_CLEAR_MIN_FEEDBACK_MS,
    POPUP_CACHE_CLEARED_HOLD_MS,
    POPUP_CACHE_ISSUE_HOLD_MS,
    POPUP_CACHE_PENDING_HOLD_MS,
    requestTranslationCacheClear,
    resolvePopupCacheClearFinishDelayMs,
    resolvePopupCacheClearHoldMs,
    resolvePopupCacheClearPresentation,
} from '@/src/app/popup/cache';

describe('popup translation cache clear', () => {
    it('只接受后台明确确认的成功响应', async () => {
        const sendMessage = vi.fn(async () => ({success: true}));
        await expect(requestTranslationCacheClear(sendMessage)).resolves.toEqual({invalidationPending: false});
        expect(sendMessage).toHaveBeenCalledWith({type: 'clearTranslationCache'});
    });

    it('保留页面仍同步状态，只接受明确布尔标记', async () => {
        await expect(requestTranslationCacheClear(async () => ({success: true, invalidationPending: true})))
            .resolves.toEqual({invalidationPending: true});
        await expect(requestTranslationCacheClear(async () => ({success: true, invalidationPending: false})))
            .resolves.toEqual({invalidationPending: false});
        await expect(requestTranslationCacheClear(async () => ({success: true, invalidationPending: 'true'})))
            .rejects.toThrow('后台缓存清理同步状态无效');
    });

    it('转交调用者取消，并在发送前拒绝已经失活的请求', async () => {
        const controller = new AbortController(), sendMessage = vi.fn(() => new Promise<unknown>(() => {}));
        const pending = requestTranslationCacheClear(sendMessage, {signal: controller.signal});
        controller.abort(); await expect(pending).rejects.toMatchObject({name: 'AbortError'});
        await expect(requestTranslationCacheClear(sendMessage, {signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
        expect(sendMessage).toHaveBeenCalledOnce();
    });

    it('保留后台错误并拒绝空响应或发送失败', async () => {
        await expect(requestTranslationCacheClear(async () => ({success: false, error: 'IndexedDB blocked'})))
            .rejects.toThrow('IndexedDB blocked');
        await expect(requestTranslationCacheClear(async () => undefined))
            .rejects.toThrow('后台未确认缓存清理成功');
        await expect(requestTranslationCacheClear(async () => { throw new Error('worker stopped'); }))
            .rejects.toThrow('worker stopped');
        await expect(requestTranslationCacheClear(async () => ({success: false, error: 500})))
            .rejects.toThrow('后台未确认缓存清理成功');
    });

    it('映射全部六种原位清理阶段的文案键与忙碌态', () => {
        expect(resolvePopupCacheClearPresentation('idle')).toEqual({
            labelKey: 'popup.clearCache',
            detailKey: 'popup.clearCache',
            busy: false,
        });
        expect(resolvePopupCacheClearPresentation('clearing')).toEqual({
            labelKey: 'popup.clearingCache',
            detailKey: 'popup.clearingCache',
            busy: true,
        });
        expect(resolvePopupCacheClearPresentation('cleared')).toEqual({
            labelKey: 'popup.cacheClear.cleared',
            detailKey: 'settings.cache.cleared',
            busy: false,
        });
        expect(resolvePopupCacheClearPresentation('cleared-pending')).toEqual({
            labelKey: 'popup.cacheClear.cleared',
            detailKey: 'settings.cache.clearedPendingPages',
            busy: false,
        });
        expect(resolvePopupCacheClearPresentation('unconfirmed')).toEqual({
            labelKey: 'popup.cacheClear.unconfirmed',
            detailKey: 'settings.cache.clearUnconfirmed',
            busy: false,
        });
        expect(resolvePopupCacheClearPresentation('error')).toEqual({
            labelKey: 'popup.cacheClear.failed',
            detailKey: 'popup.cacheClear.failedHint',
            busy: false,
        });
    });

    it('按结果阶段返回对应停留时长', () => {
        expect(resolvePopupCacheClearHoldMs('cleared')).toBe(POPUP_CACHE_CLEARED_HOLD_MS);
        expect(resolvePopupCacheClearHoldMs('cleared-pending')).toBe(POPUP_CACHE_PENDING_HOLD_MS);
        expect(resolvePopupCacheClearHoldMs('unconfirmed')).toBe(POPUP_CACHE_ISSUE_HOLD_MS);
        expect(resolvePopupCacheClearHoldMs('error')).toBe(POPUP_CACHE_ISSUE_HOLD_MS);
    });

    it('计算最小视觉反馈延迟并在减少动效或耗时足够时归零', () => {
        expect(resolvePopupCacheClearFinishDelayMs(100, 110, true)).toBe(0);
        expect(resolvePopupCacheClearFinishDelayMs(100, 150, false)).toBe(POPUP_CACHE_CLEAR_MIN_FEEDBACK_MS - 50);
        expect(resolvePopupCacheClearFinishDelayMs(100, 100 + POPUP_CACHE_CLEAR_MIN_FEEDBACK_MS, false)).toBe(0);
        expect(resolvePopupCacheClearFinishDelayMs(100, 100 + POPUP_CACHE_CLEAR_MIN_FEEDBACK_MS + 80, false)).toBe(0);
        expect(resolvePopupCacheClearFinishDelayMs(200, 150, false)).toBe(POPUP_CACHE_CLEAR_MIN_FEEDBACK_MS);
    });
});
