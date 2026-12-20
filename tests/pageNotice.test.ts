import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {parseHTML} from 'linkedom';

import {
    sendErrorMessage,
    showPageNotice,
    dismissPageNotice,
    showFavoriteServiceNotice,
    notifySameLanguageSkipped,
    dismissSameLanguageNotice,
    resetSameLanguageNoticeCooldowns,
} from '@/src/features/page-notice/public';
import {config} from '@/src/services/config/store';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';

// 本文件只验证通知的外观与生命周期；配置权威水合由 config 专项覆盖，不在无扩展存储的 DOM 夹具中启动。
vi.mock('@/src/services/config/store', async () => {
    const {Config} = await import('@/src/core/config/model');
    return {config: new Config()};
});

const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
const originalBrowser = (globalThis as typeof globalThis & {browser?: unknown}).browser;

const sendMessage = vi.fn(async () => ({success: true}));
const noticeCss = readFileSync(new URL('../src/features/page-notice/content/notice.css', import.meta.url), 'utf8');
const originalTheme = config.theme;

function noticeEvent(node: Element, type: string, properties: Record<string, unknown> = {}): Event {
    const event = new window.Event(type, {bubbles: true, cancelable: true});
    Object.assign(event, properties);
    node.dispatchEvent(event);
    return event;
}

describe('page error notice', () => {
    it('updates private service names inside a closed detail root only and isolates private notices from public keys', () => {
        registerAllUiLanguageBundles();
        const previousLanguage = config.uiLanguage;
        const attach = vi.spyOn(window.HTMLElement.prototype, 'attachShadow');
        const {signal} = new AbortController();
        try {
            const publicNotice = showPageNotice('Public notice', 'success', {key: 'default-service-shortcut'});
            const notice = showFavoriteServiceNotice(['Private provider label'], 0, false, signal);
            expect(notice).not.toBe(publicNotice);
            const detail = notice.querySelector('.notice-detail')!;
            expect(attach.mock.calls.map(([init]) => init.mode)).toEqual(['open', 'closed']);
            expect(detail.shadowRoot).toBeNull();
            expect(notice.textContent).not.toContain('Private provider label');
            const closed = attach.mock.results[1]!.value as ShadowRoot;
            expect(closed.firstElementChild!.textContent).toBe('✓ Private provider label');
            expect(showFavoriteServiceNotice(['Private provider label', 'Another provider'], 1, false, signal)).toBe(notice);
            expect(closed.firstElementChild!.textContent).toBe('· Private provider label\n✓ Another provider');
            expect(showFavoriteServiceNotice([], -1, false, signal)).toBe(notice);
            expect(closed.firstElementChild!.textContent).toContain('收藏可用的服务');
            expect(showFavoriteServiceNotice([], -1, true, signal)).toBe(notice);
            expect(closed.firstElementChild!.textContent).toContain('无法切换默认翻译服务');
            config.uiLanguage = 'zh-TW';
            expect(showFavoriteServiceNotice([], -1, false, signal)).toBe(notice);
            expect(closed.firstElementChild!.textContent).toContain('請在翻譯服務設定中收藏可用的服務。');
            expect(showFavoriteServiceNotice([], -1, true, signal)).toBe(notice);
            expect(closed.firstElementChild!.textContent).toContain('無法切換預設翻譯服務，請重試。');
        } finally {
            config.uiLanguage = previousLanguage;
            attach.mockRestore();
        }
    });
    it('removes a hovered favorite-service notice when its content context ends', () => {
        const controller = new AbortController();
        const notice = showFavoriteServiceNotice(['Microsoft'], 0, false, controller.signal);
        noticeEvent(notice, 'mouseenter');
        expect(notice.isConnected).toBe(true);
        controller.abort();
        expect(notice.isConnected).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });
    it('凭据错误转为普通通知时保留用户在正文的焦点，不把焦点移到关闭按钮', () => {
        const notice = showPageNotice('DeepSeek 需要 API Key，当前尚未配置', 'error', {key: 'operation'});
        const close = notice.querySelector<HTMLButtonElement>('.notice-close')!, focus = vi.spyOn(close, 'focus');
        Object.defineProperty(document, 'activeElement', {value: document.body, configurable: true});
        showPageNotice('操作已恢复', 'success', {key: 'operation'});
        expect(notice.querySelector('.notice-action')).toBeNull(); expect(focus).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(document.body);
    });
    it('成功开始后按功能 key 清理旧提示，保留其他通知且空 key 或不存在的 key 无副作用', async () => {
        const retry = showPageNotice('选区失效', 'error', {key: 'context-menu'});
        const unrelated = showPageNotice('独立反馈', 'success', {key: 'copy'});
        const anonymous = showPageNotice('无所属反馈', 'error');await Promise.resolve();
        dismissPageNotice('');dismissPageNotice('missing');expect(vi.getTimerCount()).toBe(3);
        noticeEvent(retry, 'mouseenter');expect(vi.getTimerCount()).toBe(2);
        dismissPageNotice('context-menu');dismissPageNotice('context-menu');
        expect(retry.classList.contains('is-leaving')).toBe(true);expect(vi.getTimerCount()).toBe(3);
        await vi.advanceTimersByTimeAsync(180);expect(retry.isConnected).toBe(false);
        expect(unrelated.isConnected).toBe(true);expect(anonymous.isConnected).toBe(true);expect(vi.getTimerCount()).toBe(2);
        noticeEvent(retry, 'mouseleave');expect(vi.getTimerCount()).toBe(2);
    });
    it('未显示任何通知时撤销 key 不创建宿主或任务', () => {
        dismissPageNotice('context-menu');expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();expect(vi.getTimerCount()).toBe(0);
    });
    it('悬停暂停自动关闭，离开后按剩余时间恢复且保持一个计时器', async () => {
        const notice = showPageNotice('正在阅读详情', 'error');await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1000);
        noticeEvent(notice, 'mouseenter');noticeEvent(notice, 'mouseenter');
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(30_000);expect(notice.isConnected).toBe(true);
        noticeEvent(notice, 'mouseleave');noticeEvent(notice, 'mouseleave');
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(2499);expect(notice.classList.contains('is-leaving')).toBe(false);
        await vi.advanceTimersByTimeAsync(1);expect(notice.classList.contains('is-leaving')).toBe(true);
        await vi.advanceTimersByTimeAsync(180);expect(notice.isConnected).toBe(false);expect(vi.getTimerCount()).toBe(0);
    });
    it('到期前悬停离开仍有最少阅读余量，关闭动画中的交互不能重新计时', async () => {
        const notice = showPageNotice('详情', 'error');await Promise.resolve();
        await vi.advanceTimersByTimeAsync(3400);noticeEvent(notice, 'mouseenter');noticeEvent(notice, 'mouseleave');
        await vi.advanceTimersByTimeAsync(1499);expect(notice.classList.contains('is-leaving')).toBe(false);
        await vi.advanceTimersByTimeAsync(1);noticeEvent(notice, 'mouseenter');noticeEvent(notice, 'mouseleave');
        expect(vi.getTimerCount()).toBe(1);await vi.advanceTimersByTimeAsync(180);expect(notice.isConnected).toBe(false);
    });
    it('键盘焦点和悬停独立暂停，在通知内部移动焦点不恢复倒计时', async () => {
        const notice = showPageNotice('DeepSeek 需要 API Key，当前尚未配置', 'error');await Promise.resolve();
        const action = notice.querySelector('.notice-action')!, close = notice.querySelector('.notice-close')!;
        noticeEvent(action, 'focusin', {relatedTarget: null});noticeEvent(notice, 'mouseenter');
        noticeEvent(action, 'focusout', {relatedTarget: close});noticeEvent(close, 'focusin', {relatedTarget: action});
        noticeEvent(notice, 'mouseleave');expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(20_000);expect(notice.isConnected).toBe(true);
        noticeEvent(close, 'focusout', {relatedTarget: null});expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(6500 + 180);expect(notice.isConnected).toBe(false);
    });
    it('停留期间同 key 只更新当前通知，保持可见且从最新阅读时长恢复', async () => {
        const notice = showPageNotice('第一条详情', 'error', {key: 'context-menu', durationMs: 6000});
        noticeEvent(notice, 'mouseenter');await Promise.resolve();
        expect(notice.classList.contains('is-visible')).toBe(true);expect(vi.getTimerCount()).toBe(0);
        for (let index = 0; index < 100; index++) expect(showPageNotice(`新详情 ${index}`, 'error', {key: 'context-menu', durationMs: 6000})).toBe(notice);
        await vi.advanceTimersByTimeAsync(20_000);expect(notice.textContent).toContain('新详情 99');expect(vi.getTimerCount()).toBe(0);
        noticeEvent(notice, 'mouseleave');expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(5999);expect(notice.classList.contains('is-leaving')).toBe(false);
        await vi.advanceTimersByTimeAsync(181);expect(notice.isConnected).toBe(false);
    });
    it('暂停时关闭按钮仍清理通知，abort 即时清理任务和交互监听', async () => {
        const closed = showPageNotice('可关闭', 'success');noticeEvent(closed, 'mouseenter');
        closed.querySelector<HTMLButtonElement>('.notice-close')!.click();expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(180);expect(closed.isConnected).toBe(false);
        const controller = new AbortController();const aborted = showPageNotice('可取消', 'error', {signal: controller.signal});
        noticeEvent(aborted, 'focusin', {relatedTarget: null});
        const removeListener = vi.spyOn(aborted, 'removeEventListener');controller.abort();
        expect(aborted.isConnected).toBe(false);expect(vi.getTimerCount()).toBe(0);expect(removeListener).toHaveBeenCalledTimes(5);
        noticeEvent(aborted, 'mouseleave');noticeEvent(aborted, 'focusout', {relatedTarget: null});
        expect(vi.getTimerCount()).toBe(0);
    });
    it.each(['hover', 'focus'] as const)('关闭动画期间 %s 离开后，同 key 再次反馈正常恢复倒计时', async interaction => {
        const previous = document.createElement('button');document.body.appendChild(previous);
        Object.defineProperty(document, 'activeElement', {value: previous, configurable: true});
        const notice = showPageNotice('第一次反馈', 'error', {key: 'revive'});await Promise.resolve();
        const close = notice.querySelector<HTMLButtonElement>('.notice-close')!;
        if (interaction === 'hover') noticeEvent(notice, 'mouseenter');
        else {
            noticeEvent(close, 'focusin', {relatedTarget: previous});
            Object.defineProperty(document, 'activeElement', {value: close, configurable: true});
            vi.spyOn(previous, 'focus').mockImplementation(() => {
                Object.defineProperty(document, 'activeElement', {value: previous, configurable: true});
                noticeEvent(close, 'focusout', {relatedTarget: previous});
            });
        }
        close.click();
        if (interaction === 'hover') noticeEvent(notice, 'mouseleave');
        expect(vi.getTimerCount()).toBe(1);
        expect(showPageNotice('再次反馈', 'error', {key: 'revive'})).toBe(notice);
        expect(vi.getTimerCount()).toBe(1);await vi.advanceTimersByTimeAsync(3500 + 180);
        expect(notice.isConnected).toBe(false);expect(vi.getTimerCount()).toBe(0);
    });
    it('abort 恢复页面焦点时同步 focusout 不会给已释放通知重建计时器', async () => {
        const previous = document.createElement('button');document.body.appendChild(previous);
        Object.defineProperty(document, 'activeElement', {value: previous, configurable: true});
        const controller = new AbortController();
        const notice = showPageNotice('功能结束', 'error', {signal: controller.signal});await Promise.resolve();
        const close = notice.querySelector('.notice-close')!;
        noticeEvent(close, 'focusin', {relatedTarget: previous});
        Object.defineProperty(document, 'activeElement', {value: close, configurable: true});
        vi.spyOn(previous, 'focus').mockImplementation(() => {
            Object.defineProperty(document, 'activeElement', {value: previous, configurable: true});
            noticeEvent(close, 'focusout', {relatedTarget: previous});
        });
        controller.abort();expect(notice.isConnected).toBe(false);expect(vi.getTimerCount()).toBe(0);
    });
    it('已释放通知的迟到交互回调不能恢复计时器', () => {
        const add = vi.spyOn(window.HTMLElement.prototype, 'addEventListener');
        try {
            const controller = new AbortController();showPageNotice('旧通知', 'error', {signal: controller.signal});
            const leave = add.mock.calls.find(([type]) => type === 'mouseleave')![1] as EventListener;
            controller.abort();leave(new window.Event('mouseleave'));
            expect(vi.getTimerCount()).toBe(0);
        } finally {add.mockRestore();}
    });
    it('只处理通知内部 Escape，关闭时返回进入前页面焦点且不抢焦点', async () => {
        const original = document.createElement('button');document.body.appendChild(original);
        const previousFocus = vi.spyOn(original, 'focus');
        Object.defineProperty(document, 'activeElement', {value: original, configurable: true});
        const notice = showPageNotice('键盘可关闭', 'error');await Promise.resolve();
        expect(previousFocus).not.toHaveBeenCalled();
        const close = notice.querySelector('.notice-close')!;
        noticeEvent(close, 'focusin', {relatedTarget: original});
        Object.defineProperty(document, 'activeElement', {value: close, configurable: true});
        const ordinary = noticeEvent(close, 'keydown', {key: 'Enter'});expect(ordinary.defaultPrevented).toBe(false);
        const pageEscape = noticeEvent(original, 'keydown', {key: 'Escape'});expect(pageEscape.defaultPrevented).toBe(false);
        expect(notice.isConnected).toBe(true);
        const escape = noticeEvent(close, 'keydown', {key: 'Escape'});expect(escape.defaultPrevented).toBe(true);
        expect(previousFocus).toHaveBeenCalledWith({preventScroll: true});
        Object.defineProperty(document, 'activeElement', {value: original, configurable: true});
        await vi.advanceTimersByTimeAsync(180);expect(notice.isConnected).toBe(false);
    });
    it.each(['missing', 'disconnected', 'foreign-document', 'not-focusable'] as const)('关闭时不尝试返回无效的 %s 焦点目标', async reason => {
        const original = document.createElement('button');document.body.appendChild(original);
        const focus = vi.spyOn(original, 'focus');
        Object.defineProperty(document, 'activeElement', {value: reason === 'missing' ? null : original, configurable: true});
        const notice = showPageNotice('焦点来源失效', 'error');const close = notice.querySelector<HTMLButtonElement>('.notice-close')!;
        Object.defineProperty(document, 'activeElement', {value: close, configurable: true});
        if (reason === 'disconnected') original.remove();
        if (reason === 'foreign-document') Object.defineProperty(original, 'ownerDocument', {value: parseHTML('<html/>').document});
        if (reason === 'not-focusable') Object.defineProperty(original, 'focus', {value: undefined});
        close.click();expect(focus).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(180);expect(notice.isConnected).toBe(false);
    });
    it.each([
        [6000, 6000], [1, 1000], [60_000, 30_000], [0, 3500], [-1, 3500], [NaN, 3500], [Infinity, 3500], ['6000', 3500],
    ])('阅读时长 %s 有界且最终会关闭', async (duration, expected) => {
        const notice = showPageNotice('有界时长', 'error', {durationMs: duration as number});await Promise.resolve();
        await vi.advanceTimersByTimeAsync(Number(expected) - 1);expect(notice.classList.contains('is-leaving')).toBe(false);
        await vi.advanceTimersByTimeAsync(181);expect(notice.isConnected).toBe(false);expect(vi.getTimerCount()).toBe(0);
    });
    it.each(['light', 'dark', 'auto', 'invalid'])('通知仅依扩展设置更新 %s 主题，同 key 重用也更新 host', theme => {
        config.theme = theme;const notice = showPageNotice('主题', 'error', {key: 'theme'});
        const host = document.getElementById('fluent-read-page-notice-host')!;
        expect(host.getAttribute('data-fr-theme')).toBe(theme === 'invalid' ? 'auto' : theme);
        config.theme = 'dark';expect(showPageNotice('主题更新', 'error', {key: 'theme'})).toBe(notice);
        expect(host.getAttribute('data-fr-theme')).toBe('dark');
    });
    it('已显示且文案相同的通知不重写角色、关闭标签或内容', async () => {
        const notice = showPageNotice('DeepSeek 需要 API Key，当前尚未配置', 'error', {key: 'credential'});await Promise.resolve();
        const attribute = vi.spyOn(notice, 'setAttribute');const close = vi.spyOn(notice.querySelector('.notice-close')!, 'setAttribute');
        const action = notice.querySelector('.notice-action');
        for (let i = 0; i < 100; i++) expect(showPageNotice('DeepSeek 需要 API Key，当前尚未配置', 'error', {key: 'credential'})).toBe(notice);
        expect(attribute).not.toHaveBeenCalled();expect(close).not.toHaveBeenCalled();expect(notice.querySelector('.notice-action')).toBe(action);
        expect(vi.getTimerCount()).toBe(1);
    });
    it('错误节流仍在一个时间窗显示首条，下一时间窗可以继续提示', () => {
        vi.setSystemTime(1000);sendErrorMessage('第一条');sendErrorMessage('窗口内另一条');
        const stack = document.getElementById('fluent-read-page-notice-host')!.shadowRoot!;
        expect(stack.querySelectorAll('.page-notice')).toHaveLength(1);expect(stack.querySelector('.notice-detail')?.textContent).toContain('第一条');
        vi.setSystemTime(2000);sendErrorMessage('第二条');expect(stack.querySelectorAll('.page-notice')).toHaveLength(2);
    });
    it('脱离旧 signal 或已释放条目的迟到 abort 回调不会移除新反馈', () => {
        const old = new AbortController();const add = vi.spyOn(old.signal, 'addEventListener');
        const first = showPageNotice('旧提示', 'success', {key: 'copy', signal: old.signal});
        const callback = add.mock.calls[0][1] as EventListener;
        showPageNotice('新提示', 'success', {key: 'copy'});callback(new Event('abort'));
        expect(first.isConnected).toBe(true);
        const current = new AbortController();const addCurrent = vi.spyOn(current.signal, 'addEventListener');
        showPageNotice('当前提示', 'success', {key: 'copy', signal: current.signal});current.abort();
        (addCurrent.mock.calls[0][1] as EventListener)(new Event('abort'));expect(first.isConnected).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });
    it('已结束的功能不会挂载通知、宿主或计时器', () => {
        const controller = new AbortController();controller.abort();
        expect(showPageNotice('过期复制', 'success', {signal: controller.signal}).isConnected).toBe(false);
        expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();expect(vi.getTimerCount()).toBe(0);
    });
    it('关闭动画期间再次反馈复用节点并撤销旧移除，不重复进入或过早关闭', async () => {
        const notice = showPageNotice('复制一', 'success', {key: 'copy'});await Promise.resolve();
        notice.querySelector<HTMLButtonElement>('.notice-close')!.click();
        notice.querySelector<HTMLButtonElement>('.notice-close')!.click();expect(vi.getTimerCount()).toBe(1);
        const revived = showPageNotice('复制二', 'success', {key: 'copy'});await Promise.resolve();
        expect(revived).toBe(notice);expect(notice.classList.contains('is-leaving')).toBe(false);
        await vi.advanceTimersByTimeAsync(180);expect(notice.isConnected).toBe(true);
        await vi.advanceTimersByTimeAsync(3500);expect(notice.isConnected).toBe(false);
        notice.querySelector<HTMLButtonElement>('.notice-close')!.click();expect(vi.getTimerCount()).toBe(0);
    });
    it('同组普通反馈和凭据提示互换时更新角色与 CTA，旧按钮失效', async () => {
        const notice = showPageNotice('已复制', 'success', {key: 'copy'});await Promise.resolve();
        showPageNotice('DeepSeek 需要 API Key，当前尚未配置', 'error', {key: 'copy'});
        const action = notice.querySelector<HTMLButtonElement>('.notice-action')!;
        showPageNotice('DeepSeek 需要 API Key，当前尚未配置', 'error', {key: 'copy'});
        expect(notice.querySelector('.notice-action')).toBe(action);expect(notice.getAttribute('role')).toBe('alert');
        const focus = vi.spyOn(notice.querySelector<HTMLButtonElement>('.notice-close')!, 'focus');
        Object.defineProperty(document, 'activeElement', {value: action, configurable: true});
        showPageNotice('已复制', 'success', {key: 'copy'});action.click();
        expect(notice.querySelector('.notice-action')).toBeNull();expect(sendMessage).not.toHaveBeenCalled();
        expect(focus).toHaveBeenCalledWith({preventScroll: true});expect(notice.getAttribute('role')).toBe('status');
    });
    it('队列满时保留用户正在操作的提示，移除未聚焦的最旧通知', () => {
        const first = showPageNotice('正在处理', 'error');const second = showPageNotice('未聚焦旧提示', 'error');
        const third = showPageNotice('第三条', 'success');
        Object.defineProperty(document, 'activeElement', {value: first.querySelector('.notice-close'), configurable: true});
        const fourth = showPageNotice('第四条', 'error');
        expect(first.isConnected).toBe(true);expect(second.isConnected).toBe(false);
        expect(third.isConnected).toBe(true);expect(fourth.isConnected).toBe(true);expect(vi.getTimerCount()).toBe(3);
    });
    it('宿主在首次绘制前移除通知时，已派发的绘制帧不会显示断开的节点', () => {
        let reveal!: FrameRequestCallback;
        window.requestAnimationFrame = callback => {reveal = callback; return 1;};
        window.cancelAnimationFrame = vi.fn();
        const notice = showPageNotice('尚未显示', 'success'); notice.remove(); reveal(0);
        expect(notice.classList.contains('is-visible')).toBe(false);
    });
    it('宿主移走条目或内部堆栈后重建会取消旧帧与信号处理器，保留非通知节点', () => {
        const frames = new Map<number, FrameRequestCallback>();let nextFrame = 0;
        window.requestAnimationFrame = fn => {frames.set(++nextFrame, fn);return nextFrame;};
        window.cancelAnimationFrame = id => {frames.delete(id);};
        const controller = new AbortController();const old = showPageNotice('旧条目', 'error', {signal: controller.signal});
        const removeAbort = vi.spyOn(controller.signal, 'removeEventListener');
        const unrelated = document.createElement('p');document.body.appendChild(unrelated);unrelated.appendChild(old);
        const current = showPageNotice('新条目', 'error');
        expect(old.isConnected).toBe(false);expect(unrelated.isConnected).toBe(true);expect(removeAbort).toHaveBeenCalledOnce();
        current.parentElement!.remove();showPageNotice('重建堆栈', 'error');expect(frames.size).toBe(1);expect(vi.getTimerCount()).toBe(1);
    });
    it('同文案不同类型或不同功能保留独立反馈，同 key 更新采用当前语言', async () => {
        registerAllUiLanguageBundles();const previous = config.uiLanguage;
        try {
            const first = showPageNotice('完成', 'success');const error = showPageNotice('完成', 'error');
            const keyed = showPageNotice('完成', 'success', {key: 'copy'});
            expect(first).not.toBe(error);expect(keyed).not.toBe(first);
            config.uiLanguage = 'en-US';showPageNotice('完成', 'success', {key: 'copy'});
            expect(keyed.querySelector('.notice-title')?.textContent).toBe('Done');
        } finally {config.uiLanguage = previous;}
    });
    it('同步发送错误也能隔离；脱离通知的凭据按钮不再发送', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            sendMessage.mockImplementationOnce(() => {throw new Error('invalid runtime');});
            const notice = showPageNotice('需要 API Key，请先配置', 'error');
            const action = notice.querySelector<HTMLButtonElement>('.notice-action')!;action.click();
            expect(error).toHaveBeenCalledWith('[FluentRead] 打开设置页失败', expect.any(Error));
            action.remove();action.click();expect(sendMessage).toHaveBeenCalledOnce();
        } finally {error.mockRestore();}
    });
    it.each([undefined, {}, {runtime: {}}, {runtime: {getURL: () => ''}}, {runtime: {getURL: () => 3}}])('不可用图标端口仍显示品牌与原文 %j', runtime => {
        Object.defineProperty(globalThis, 'browser', {value: runtime, configurable: true});
        const notice = showPageNotice('服务 需要 其他字段，当前尚未配置', 'error');
        expect(notice.querySelector('.notice-mark-fallback')?.textContent).toBe('流');
        expect(notice.querySelector('.notice-detail')?.textContent).toBe('服务 需要 其他字段，当前尚未配置');
        expect(notice.querySelector('.notice-action')).toBeNull();
    });
    it('连续复制只更新同一条通知，并保持一个待进入回调与一个关闭计时器', async () => {
        const frames = new Map<number, FrameRequestCallback>();
        let nextFrame = 0;
        const request = vi.fn((callback: FrameRequestCallback) => {frames.set(++nextFrame, callback); return nextFrame;});
        window.requestAnimationFrame = request;
        window.cancelAnimationFrame = (id) => {frames.delete(id);};
        const first = showPageNotice('已复制第一段', 'success', {key: 'paragraph-copy'});
        for (let index = 0; index < 500; index++) showPageNotice(`已复制第 ${index} 段`, 'success', {key: 'paragraph-copy'});
        const stack = document.getElementById('fluent-read-page-notice-host')!.shadowRoot!;
        expect(stack.querySelectorAll('.page-notice')).toHaveLength(1);
        expect(stack.querySelector('.page-notice') === first).toBe(true);
        expect(first.textContent).toContain('已复制第 499 段');
        expect(request).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);
        expect(first.getAttribute('role')).toBe('status');
    });

    it('独立通知突发时最多保留三条最新反馈，替换即清理旧回调和定时器', () => {
        const frames = new Map<number, FrameRequestCallback>();let nextFrame = 0;
        window.requestAnimationFrame = callback => {frames.set(++nextFrame, callback); return nextFrame;};
        window.cancelAnimationFrame = id => {frames.delete(id);};
        for (let index = 0; index < 500; index++) showPageNotice(`错误 ${index}`, 'error');
        const stack = document.getElementById('fluent-read-page-notice-host')!.shadowRoot!;
        expect([...stack.querySelectorAll('.notice-detail')].map(node => node.textContent)).toEqual(['错误 497', '错误 498', '错误 499']);
        expect(frames.size).toBe(3);expect(vi.getTimerCount()).toBe(3);
    });

    it('相同文案和类型自动复用，重置停留时长而非过早移除', async () => {
        const first = showPageNotice('同一错误', 'error');
        await vi.advanceTimersByTimeAsync(3000);
        const second = showPageNotice('同一错误', 'error');
        expect(second === first).toBe(true);
        await vi.advanceTimersByTimeAsync(600);expect(first.isConnected).toBe(true);
        await vi.advanceTimersByTimeAsync(3080);expect(first.isConnected).toBe(false);
    });

    it('复制功能停止立即清理它的通知，保留独立错误；旧 signal 不清理新实例', () => {
        const old = new AbortController(), current = new AbortController();
        const first = showPageNotice('已复制', 'success', {key: 'paragraph-copy', signal: old.signal});
        const next = showPageNotice('新实例已复制', 'success', {key: 'paragraph-copy', signal: current.signal});
        const error = showPageNotice('独立错误', 'error');
        old.abort();expect(next === first).toBe(true);expect(next.isConnected).toBe(true);
        current.abort();expect(next.isConnected).toBe(false);expect(error.isConnected).toBe(true);
    });

    it('宿主已拆掉通知 host 后重建时，不保留旧计时器或处理器', () => {
        const old = showPageNotice('旧错误', 'error');
        document.getElementById('fluent-read-page-notice-host')!.remove();
        showPageNotice('新错误', 'error');
        expect(vi.getTimerCount()).toBe(1);
        expect(old.isConnected).toBe(false);
    });

    beforeEach(() => {
        vi.useFakeTimers();
        config.theme = originalTheme;
        sendMessage.mockClear();
        const {document, window} = parseHTML(`
            <html>
                <body>
                    <p>Translation target</p>
                    <div style="height: 6000px">Long page spacer</div>
                </body>
            </html>
        `);
        Object.defineProperty(globalThis, 'document', {value: document, configurable: true});
        Object.defineProperty(globalThis, 'window', {value: window, configurable: true});
        // linkedom 的 window 代理共享全局属性，逐例重置可控 RAF 端口。
        window.requestAnimationFrame = undefined as unknown as typeof window.requestAnimationFrame;
        window.cancelAnimationFrame = vi.fn();
        Object.defineProperty(globalThis, 'browser', {
            value: {
                runtime: {
                    getURL: (path: string) => `chrome-extension://fixture${path}`,
                    sendMessage,
                },
            },
            configurable: true,
        });
    });

    afterEach(() => {
        document.getElementById('fluent-read-page-notice-host')?.shadowRoot?.querySelectorAll<HTMLButtonElement>('.notice-close').forEach(close => close.click());
        vi.runAllTimers();
        vi.useRealTimers();
        config.theme = originalTheme;
        Object.defineProperty(globalThis, 'document', {value: originalDocument, configurable: true});
        Object.defineProperty(globalThis, 'window', {value: originalWindow, configurable: true});
        Object.defineProperty(globalThis, 'browser', {value: originalBrowser, configurable: true});
    });

    it('keeps error details fixed to the viewport on a long page', async () => {
        const notice = showPageNotice('Failed to fetch', 'error');
        await Promise.resolve();

        const host = document.getElementById('fluent-read-page-notice-host')!;
        expect(host.parentElement).toBe(document.documentElement);
        expect(host.hasAttribute('data-fluent-read-ui')).toBe(true);
        expect(host.getAttribute('translate')).toBe('no');
        expect(host.style.getPropertyValue('position')).toBe('fixed');
        expect(host.style.getPropertyValue('z-index')).toBe('2147483647');
        expect(host.style.getPropertyValue('pointer-events')).toBe('none');

        const shadow = host.shadowRoot!;
        expect(shadow.querySelector('.notice-stack')).not.toBeNull();
        expect(noticeCss).toMatch(/\.notice-stack\s*\{[^}]*position:\s*fixed/s);
        expect(noticeCss).toMatch(/:host\s*\{[^}]*all:\s*initial\s*!important/s);
        expect(noticeCss).toMatch(/:host\s*\{[^}]*color-scheme:\s*light\s*!important/s);
        expect(noticeCss).toMatch(/:host\s*\{[^}]*font-family:[^;]*!important/s);
        expect(noticeCss).toMatch(/:host\(\[data-fr-theme="dark"\]\)\s*\{[^}]*color-scheme:\s*dark\s*!important/s);
        expect(noticeCss).toMatch(/:host\(\[data-fr-theme="auto"\]\)\s*\{[^}]*color-scheme:\s*dark\s*!important/s);
        expect(notice.getAttribute('role')).toBe('alert');
        expect(notice.textContent).toContain('Failed to fetch');
        expect(notice.classList.contains('is-visible')).toBe(true);
    });

    it('扩展上下文失效时仍显示错误详情，并使用本地品牌占位', async () => {
        Object.defineProperty(globalThis, 'browser', {
            value: {
                runtime: {
                    getURL: () => {
                        throw new Error('Extension context invalidated.');
                    },
                    sendMessage,
                },
            },
            configurable: true,
        });

        expect(() => showPageNotice('扩展已更新，请刷新当前页面后重试。', 'error')).not.toThrow();
        await Promise.resolve();

        const shadow = document.getElementById('fluent-read-page-notice-host')!.shadowRoot!;
        expect(shadow.querySelector('.notice-detail')?.textContent).toContain('请刷新当前页面');
        expect(shadow.querySelector('.notice-mark-fallback')?.textContent).toBe('流');
    });

    it('keeps credential guidance interactive inside the isolated notice', async () => {
        showPageNotice('DeepSeek 需要 API Key（访问令牌），当前尚未配置', 'error');
        await Promise.resolve();

        const host = document.getElementById('fluent-read-page-notice-host')!;
        const shadow = host.shadowRoot!;
        const action = shadow.querySelector<HTMLButtonElement>('.notice-action')!;
        expect(shadow.querySelector('.notice-detail')?.textContent).toContain('为 DeepSeek 填写 API Key');

        action.click();
        expect(sendMessage).toHaveBeenCalledWith({type: 'openOptionsPage'});
    });

    it('隔离设置页打开失败，不产生未处理拒绝', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        sendMessage.mockRejectedValueOnce(new Error('runtime disconnected'));
        showPageNotice('DeepSeek 需要 API Key，当前尚未配置', 'error');
        await Promise.resolve();

        const action = document.getElementById('fluent-read-page-notice-host')!
            .shadowRoot!.querySelector<HTMLButtonElement>('.notice-action')!;
        action.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(consoleError).toHaveBeenCalledWith('[FluentRead] 打开设置页失败', expect.any(Error));
        consoleError.mockRestore();
    });

    it.each([
        ['有道翻译 需要 App Key 和 App Secret，当前尚未完整配置；请先在设置中填写，再开始翻译。', 'App Key 和 App Secret'],
        ['腾讯翻译 需要 SecretId 和 SecretKey，当前尚未完整配置；请先在设置中填写，再开始翻译。', 'SecretId 和 SecretKey'],
    ])('offers settings for every supported missing credential type', async (message, credentialLabel) => {
        showPageNotice(message, 'error');
        await Promise.resolve();

        const shadow = document.getElementById('fluent-read-page-notice-host')!.shadowRoot!;
        expect(shadow.querySelector('.notice-detail')?.textContent).toContain(credentialLabel);
        const action = shadow.querySelector<HTMLButtonElement>('.notice-action')!;
        action.click();
        expect(sendMessage).toHaveBeenCalledWith({type: 'openOptionsPage'});
    });

    it.each([
        ['ja-JP' as const, 'あと一歩です：DeepSeek の API キー（アクセストークン） を入力すると翻訳を始められます。', '画像翻訳に失敗しました：オフスクリーンドキュメントの準備がタイムアウトしました'],
        ['fr-FR' as const, 'Plus qu’une étape : ajoutez App Key et App Secret pour le service de traduction actuel afin de commencer à traduire.', 'Échec de la traduction de l’image : La préparation du document hors écran a expiré'],
    ])('localizes missing credential guidance and runtime feedback in %s', async (language, detail, imageFailure) => {
        registerAllUiLanguageBundles();
        const previousLanguage = config.uiLanguage;
        config.uiLanguage = language;
        try {
            showPageNotice(language === 'ja-JP'
                ? 'DeepSeek 需要 API Key（访问令牌），当前尚未配置；请先在设置中填写，再开始翻译。'
                : '当前翻译服务还没有配置 App Key 和 App Secret', 'error');
            showPageNotice('图片翻译失败：Offscreen 文档准备超时', 'error');
            await Promise.resolve();

            const shadow = document.getElementById('fluent-read-page-notice-host')!.shadowRoot!;
            const details = [...shadow.querySelectorAll('.notice-detail')].map((node) => node.textContent);
            expect(details[0]).toBe(detail);
            expect(details[1]).toBe(imageFailure);
            expect(shadow.querySelector<HTMLImageElement>('img.notice-mark')?.alt).toBe('FluentRead');
            expect(shadow.querySelector('img.notice-mark')?.getAttribute('aria-hidden')).toBe('true');
        } finally {
            config.uiLanguage = previousLanguage;
        }
    });

    it('keeps invalid credential diagnostics instead of treating them as missing setup', async () => {
        const message = '当前翻译服务的 API Key 无效、已过期或没有模型访问权限（HTTP 401）。';
        showPageNotice(message, 'error');
        await Promise.resolve();

        const shadow = document.getElementById('fluent-read-page-notice-host')!.shadowRoot!;
        expect(shadow.querySelector('.notice-detail')?.textContent).toBe(message);
        expect(shadow.querySelector('.notice-action')).toBeNull();
    });

    it('keeps the settings action for a legacy generic missing-key error', async () => {
        showPageNotice('当前翻译服务还没有配置 API Key，请前往设置页面填写后再试。', 'error');
        await Promise.resolve();

        const shadow = document.getElementById('fluent-read-page-notice-host')!.shadowRoot!;
        expect(shadow.querySelector('.notice-detail')?.textContent).toContain('API Key');
        expect(shadow.querySelector('.notice-action')).not.toBeNull();
    });

    it('removes the isolated host after the last notice is closed', async () => {
        showPageNotice('Provider unavailable', 'error');
        await Promise.resolve();

        const host = document.getElementById('fluent-read-page-notice-host')!;
        host.shadowRoot!.querySelector<HTMLButtonElement>('.notice-close')!.click();
        await vi.advanceTimersByTimeAsync(180);

        expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
    });

    it('全屏与 Popover 顶层适配：支持 Popover 时挂载顶层、已打开时不重复置顶、响应全屏变更、捕获异常并在清空后释放监听', async () => {
        let popoverOpen = false;
        const showPopover = vi.fn(() => {popoverOpen = true;});
        const hidePopover = vi.fn(() => {popoverOpen = false;});
        const origMatches = window.HTMLElement.prototype.matches;
        let matchesBehavior: 'state' | 'throw' | 'missing' = 'state';
        const stubMatches = function (this: HTMLElement, selector: string): boolean {
            if (selector === ':popover-open') {
                if (matchesBehavior === 'throw') throw new SyntaxError('unsupported selector');
                return popoverOpen;
            }
            return origMatches.call(this, selector);
        };
        Object.defineProperty(window.HTMLElement.prototype, 'showPopover', {value: showPopover, configurable: true, writable: true});
        Object.defineProperty(window.HTMLElement.prototype, 'hidePopover', {value: hidePopover, configurable: true, writable: true});
        Object.defineProperty(window.HTMLElement.prototype, 'matches', {value: stubMatches, configurable: true, writable: true});
        try {
            const first = showPageNotice('切换为双语', 'success', {key: 'mode'});
            await Promise.resolve();
            const host = document.getElementById('fluent-read-page-notice-host')!;
            expect(host.getAttribute('popover')).toBe('manual');
            expect(host.style.getPropertyValue('right')).toBe('auto');
            expect(host.style.getPropertyValue('bottom')).toBe('auto');
            expect(host.style.getPropertyValue('background')).toBe('transparent');
            expect(showPopover).toHaveBeenCalledTimes(1);
            expect(hidePopover).toHaveBeenCalledTimes(1);

            // 非全屏复用宿主且已 :popover-open 时不重复 hidePopover + showPopover
            showPageNotice('切换为原文', 'success', {key: 'mode'});
            expect(showPopover).toHaveBeenCalledTimes(1);
            expect(hidePopover).toHaveBeenCalledTimes(1);

            // 宿主被移动回 body 时自动迁回 documentElement；全屏复用但仍为 :popover-open 时不打断焦点/不重复置顶
            document.body.appendChild(host);
            const player = document.createElement('div');
            document.body.appendChild(player);
            Object.defineProperty(document, 'fullscreenElement', {value: player, configurable: true});
            showPageNotice('全屏切换', 'success', {key: 'mode'});
            expect(host.parentElement).toBe(document.documentElement);
            expect(showPopover).toHaveBeenCalledTimes(1);
            expect(hidePopover).toHaveBeenCalledTimes(1);

            // 若尚未 :popover-open（或 matches 抛错/缺失），复用时自动重新置顶
            popoverOpen = false;
            showPageNotice('重新置顶 1', 'success', {key: 'mode'});
            expect(showPopover).toHaveBeenCalledTimes(2);

            matchesBehavior = 'throw';
            showPageNotice('重新置顶 2', 'success', {key: 'mode'});
            expect(showPopover).toHaveBeenCalledTimes(3);

            Object.defineProperty(window.HTMLElement.prototype, 'matches', {value: undefined, configurable: true, writable: true});
            showPageNotice('重新置顶 3', 'success', {key: 'mode'});
            expect(showPopover).toHaveBeenCalledTimes(4);
            Object.defineProperty(window.HTMLElement.prototype, 'matches', {value: stubMatches, configurable: true, writable: true});
            matchesBehavior = 'state';

            // fullscreenchange / webkitfullscreenchange 即使已 :popover-open 也强制重新置顶
            document.dispatchEvent(new window.Event('fullscreenchange'));
            document.dispatchEvent(new window.Event('webkitfullscreenchange'));
            expect(showPopover).toHaveBeenCalledTimes(6);

            // 全屏状态下按 Escape 关闭通知但不阻断浏览器退出全屏
            const escapeEvent = noticeEvent(first, 'keydown', {key: 'Escape'});
            expect(escapeEvent.defaultPrevented).toBe(false);
            expect(first.classList.contains('is-leaving')).toBe(true);

            // hidePopover/showPopover 异常时静默兜底
            hidePopover.mockImplementationOnce(() => {throw new Error('not open');});
            showPopover.mockImplementationOnce(() => {throw new Error('blocked');});
            document.dispatchEvent(new window.Event('fullscreenchange'));

            // 清空最后一条通知时调用 hidePopover（并捕获异常）且移除全屏监听
            hidePopover.mockImplementationOnce(() => {throw new Error('already closed');});
            await vi.advanceTimersByTimeAsync(180);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            const callsAfterClose = showPopover.mock.calls.length;
            document.dispatchEvent(new window.Event('fullscreenchange'));
            expect(showPopover).toHaveBeenCalledTimes(callsAfterClose);

            // 仅存在 showPopover 而无 hidePopover 时也能安全置顶并释放
            Object.defineProperty(window.HTMLElement.prototype, 'hidePopover', {value: undefined, configurable: true, writable: true});
            Object.defineProperty(document, 'fullscreenElement', {value: null, configurable: true});
            const second = showPageNotice('仅有 showPopover', 'success');
            second.querySelector<HTMLButtonElement>('.notice-close')!.click();
            await vi.advanceTimersByTimeAsync(180);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
        } finally {
            delete (window.HTMLElement.prototype as {showPopover?: unknown}).showPopover;
            delete (window.HTMLElement.prototype as {hidePopover?: unknown}).hidePopover;
            Object.defineProperty(window.HTMLElement.prototype, 'matches', {value: origMatches, configurable: true, writable: true});
        }
    });

    it('无 Popover API 时回退至非替换全屏容器迁移，替换元素全屏保留 documentElement，成功通知跳过凭据检测', async () => {
        const notice = showPageNotice('DeepSeek 需要 API Key，当前尚未配置', 'success');
        await Promise.resolve();
        expect(notice.getAttribute('role')).toBe('status');
        expect(notice.querySelector('.notice-action')).toBeNull();

        const host = document.getElementById('fluent-read-page-notice-host')!;
        expect(host.hasAttribute('popover')).toBe(false);
        expect(host.parentElement).toBe(document.documentElement);

        const fsContainer = document.createElement('div');
        const fsVideo = document.createElement('video');
        const fsAudio = document.createElement('audio');
        const fsIframe = document.createElement('iframe');
        const fsCanvas = document.createElement('canvas');
        const fsImg = document.createElement('img');
        document.body.append(fsContainer, fsVideo, fsAudio, fsIframe, fsCanvas, fsImg);

        Object.defineProperty(document, 'fullscreenElement', {value: fsContainer, configurable: true});
        document.dispatchEvent(new window.Event('fullscreenchange'));
        expect(host.parentElement).toBe(fsContainer);

        // 同一全屏容器再次触发不重复迁移
        document.dispatchEvent(new window.Event('fullscreenchange'));
        expect(host.parentElement).toBe(fsContainer);

        // 替换元素（video/audio/iframe/canvas/img 等，含 Safari webkitFullscreenElement）迁回 documentElement
        Object.defineProperty(document, 'fullscreenElement', {value: null, configurable: true});
        for (const replaced of [fsVideo, fsAudio, fsIframe, fsCanvas, fsImg]) {
            Object.defineProperty(document, 'fullscreenElement', {value: fsContainer, configurable: true});
            document.dispatchEvent(new window.Event('fullscreenchange'));
            expect(host.parentElement).toBe(fsContainer);

            Object.defineProperty(document, 'fullscreenElement', {value: null, configurable: true});
            Object.defineProperty(document, 'webkitFullscreenElement', {value: replaced, configurable: true});
            document.dispatchEvent(new window.Event('webkitfullscreenchange'));
            expect(host.parentElement).toBe(document.documentElement);
        }
    });

    it('支持 constructable CSSStyleSheet 时复用同文档共享样式表，能力缺失或抛错时安全回退为 style 节点', async () => {
        const view = document.defaultView as unknown as {
            CSSStyleSheet?: new () => {replaceSync?: (css: string) => void};
        };
        const origSheet = view.CSSStyleSheet;
        const origAttachShadow = window.Element.prototype.attachShadow;
        let constructed = 0;
        let adoptedMode: 'ok' | 'non-array' | 'throw' = 'ok';
        const shadows: Array<{adoptedStyleSheets?: unknown; childNodes: NodeListOf<ChildNode>}> = [];

        const installShadowStub = () => {
            window.Element.prototype.attachShadow = function attachShadow(init: ShadowRootInit) {
                const shadow = origAttachShadow.call(this, init) as ShadowRoot & {adoptedStyleSheets?: unknown};
                if (adoptedMode === 'ok') {
                    Object.defineProperty(shadow, 'adoptedStyleSheets', {value: [], writable: true, configurable: true});
                } else if (adoptedMode === 'non-array') {
                    Object.defineProperty(shadow, 'adoptedStyleSheets', {value: null, writable: true, configurable: true});
                } else {
                    Object.defineProperty(shadow, 'adoptedStyleSheets', {
                        get() { throw new Error('readonly adoptedStyleSheets'); },
                        configurable: true,
                    });
                }
                shadows.push(shadow);
                return shadow;
            };
        };

        try {
            installShadowStub();
            // 1. 正常共享 CSSStyleSheet：重建宿主后复用同一实例，不重复构造也不插入 <style>
            class FakeSheet {
                css = '';
                constructor() { constructed += 1; }
                replaceSync(css: string) { this.css = css; }
            }
            Object.defineProperty(view, 'CSSStyleSheet', {value: FakeSheet, configurable: true, writable: true});
            const n1 = showPageNotice('共享样式 1', 'success');
            n1.querySelector<HTMLButtonElement>('.notice-close')!.click();
            await vi.advanceTimersByTimeAsync(180);
            const n2 = showPageNotice('共享样式 2', 'success');
            expect(constructed).toBe(1);
            expect((shadows[0]?.adoptedStyleSheets as unknown[]).length).toBe(1);
            expect((shadows[1]?.adoptedStyleSheets as unknown[])[0]).toBe((shadows[0]?.adoptedStyleSheets as unknown[])[0]);
            expect(document.getElementById('fluent-read-page-notice-host')?.shadowRoot?.querySelector('style')).toBeNull();
            n2.querySelector<HTMLButtonElement>('.notice-close')!.click();
            await vi.advanceTimersByTimeAsync(180);

            // 2. adoptedStyleSheets 非数组或抛错时降级回 <style>
            adoptedMode = 'non-array';
            const n3 = showPageNotice('非数组降级', 'success');
            expect(document.getElementById('fluent-read-page-notice-host')?.shadowRoot?.querySelector('style')).not.toBeNull();
            n3.querySelector<HTMLButtonElement>('.notice-close')!.click();
            await vi.advanceTimersByTimeAsync(180);

            adoptedMode = 'throw';
            const n4 = showPageNotice('抛错降级', 'success');
            expect(document.getElementById('fluent-read-page-notice-host')?.shadowRoot?.querySelector('style')).not.toBeNull();
            n4.querySelector<HTMLButtonElement>('.notice-close')!.click();
            await vi.advanceTimersByTimeAsync(180);

            // 3. 新文档缺少 replaceSync 或 replaceSync 抛错时降级回 <style>
            adoptedMode = 'ok';
            const prevDocument = globalThis.document;
            const prevWindow = globalThis.window;
            try {
                const {document: docNoReplace, window: winNoReplace} = parseHTML('<html><body></body></html>');
                Object.defineProperty(docNoReplace.defaultView, 'CSSStyleSheet', {
                    value: class NoReplace {},
                    configurable: true,
                });
                Object.defineProperty(globalThis, 'document', {value: docNoReplace, configurable: true});
                Object.defineProperty(globalThis, 'window', {value: winNoReplace, configurable: true});
                const n5 = showPageNotice('无 replaceSync', 'success');
                expect(docNoReplace.getElementById('fluent-read-page-notice-host')?.shadowRoot?.querySelector('style')).not.toBeNull();
                n5.querySelector<HTMLButtonElement>('.notice-close')!.click();
                await vi.advanceTimersByTimeAsync(180);

                const {document: docThrow, window: winThrow} = parseHTML('<html><body></body></html>');
                Object.defineProperty(docThrow.defaultView, 'CSSStyleSheet', {
                    value: class ThrowReplace { replaceSync() { throw new Error('csp blocked'); } },
                    configurable: true,
                });
                Object.defineProperty(globalThis, 'document', {value: docThrow, configurable: true});
                Object.defineProperty(globalThis, 'window', {value: winThrow, configurable: true});
                const n6 = showPageNotice('replaceSync 抛错', 'success');
                expect(docThrow.getElementById('fluent-read-page-notice-host')?.shadowRoot?.querySelector('style')).not.toBeNull();
                n6.querySelector<HTMLButtonElement>('.notice-close')!.click();
                await vi.advanceTimersByTimeAsync(180);
            } finally {
                Object.defineProperty(globalThis, 'document', {value: prevDocument, configurable: true});
                Object.defineProperty(globalThis, 'window', {value: prevWindow, configurable: true});
            }
        } finally {
            window.Element.prototype.attachShadow = origAttachShadow;
            if (origSheet) Object.defineProperty(view, 'CSSStyleSheet', {value: origSheet, configurable: true, writable: true});
            else delete view.CSSStyleSheet;
        }
    });

    it('支持 warning 提示与可原地更新、自动关闭且防重复点击的自定义操作按钮', async () => {
        const firstClick = vi.fn();
        const secondClick = vi.fn();
        const notice = showPageNotice('当前页面已是英语，已跳过全文翻译', 'warning', {
            key: 'custom-action-test',
            action: {label: '改为简体中文并翻译', onClick: firstClick},
        });
        expect(notice.classList.contains('page-notice-warning')).toBe(true);
        expect(notice.getAttribute('role')).toBe('alert');
        const button = notice.querySelector<HTMLButtonElement>('.notice-action')!;
        expect(button).not.toBeNull();
        expect(button.textContent).toBe('改为简体中文并翻译');

        // 同 key 原地更新替换文案与回调，避免旧闭包残留
        const updated = showPageNotice('已更新为切换目标语言提示', 'warning', {
            key: 'custom-action-test',
            action: {label: '切换目标语言', onClick: secondClick},
        });
        expect(updated).toBe(notice);
        expect(button.textContent).toBe('切换目标语言');

        // 点击后只执行新回调一次，立即关闭且屏蔽动画期间重复点击
        button.click();
        button.click();
        expect(firstClick).not.toHaveBeenCalled();
        expect(secondClick).toHaveBeenCalledTimes(1);
        expect(notice.classList.contains('is-leaving')).toBe(true);
        await vi.advanceTimersByTimeAsync(180);
        expect(notice.isConnected).toBe(false);

        // 同步抛错与异步拒绝均由 page-notice 捕获隔离
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const syncThrowNotice = showPageNotice('同步失败测试', 'warning', {
                action: {label: '同步动作', onClick: () => { throw new Error('sync boom'); }},
            });
            syncThrowNotice.querySelector<HTMLButtonElement>('.notice-action')!.click();
            expect(errorSpy).toHaveBeenCalledWith('[FluentRead] 页面通知操作执行失败', expect.any(Error));
            await vi.advanceTimersByTimeAsync(180);

            const asyncRejectNotice = showPageNotice('异步失败测试', 'warning', {
                action: {label: '异步动作', onClick: async () => { throw new Error('async boom'); }},
            });
            asyncRejectNotice.querySelector<HTMLButtonElement>('.notice-action')!.click();
            await Promise.resolve();
            await Promise.resolve();
            expect(errorSpy).toHaveBeenCalledWith('[FluentRead] 页面通知操作执行失败', expect.any(Error));
            await vi.advanceTimersByTimeAsync(180);
        } finally {
            errorSpy.mockRestore();
        }

        // 无 key 时不同 action.label 不合并；移除 action 时卸载按钮并归还焦点
        const a1 = showPageNotice('同文案不同动作', 'warning', {action: {label: '动作 A', onClick: vi.fn()}});
        const a2 = showPageNotice('同文案不同动作', 'warning', {action: {label: '动作 B', onClick: vi.fn()}});
        expect(a2).not.toBe(a1);
        const a2Dup = showPageNotice('同文案不同动作', 'warning', {action: {label: '动作 B', onClick: vi.fn()}});
        expect(a2Dup).toBe(a2);
        dismissPageNotice('');
        a1.querySelector<HTMLButtonElement>('.notice-close')!.click();
        a2.querySelector<HTMLButtonElement>('.notice-close')!.click();
        await vi.advanceTimersByTimeAsync(180);

        // 移除 action 时若原焦点在 action 上，将焦点归还到 close 按钮
        const keyed = showPageNotice('带按钮提示', 'warning', {
            key: 'drop-action',
            action: {label: '立即处理', onClick: vi.fn()},
        });
        const actionBtn = keyed.querySelector<HTMLButtonElement>('.notice-action')!;
        const closeBtn = keyed.querySelector<HTMLButtonElement>('.notice-close')!;
        const focusSpy = vi.spyOn(closeBtn, 'focus');
        Object.defineProperty(document, 'activeElement', {value: actionBtn, configurable: true});
        showPageNotice('无按钮警告', 'warning', {key: 'drop-action'});
        expect(keyed.querySelector('.notice-action')).toBeNull();
        expect(focusSpy).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(3500 + 180);
        expect(keyed.isConnected).toBe(false);
    });

    it('notifySameLanguageSkipped 覆盖三大场景、推荐语言切换、设置回退、防刷屏冷却与撤销', async () => {
        registerAllUiLanguageBundles();
        resetSameLanguageNoticeCooldowns();
        const previousLanguage = config.uiLanguage;
        config.uiLanguage = 'zh-CN';
        try {
            // 1. 已中止 signal 直接返回 false，不写入冷却也不创建宿主
            const aborted = new AbortController();
            aborted.abort();
            expect(notifySameLanguageSkipped({
                scene: 'full-page',
                reason: 'same-target',
                targetLanguage: 'en',
                signal: aborted.signal,
            })).toBe(false);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 2. full-page + same-target + zh-CN 界面下目标语言为 en -> 推荐切换为简体中文并触发回调
            const onSwitch = vi.fn();
            const onOpenSettings = vi.fn();
            expect(notifySameLanguageSkipped({
                scene: 'full-page',
                reason: 'same-target',
                targetLanguage: 'en',
                onSwitchTargetLanguage: onSwitch,
                onOpenSettings,
            })).toBe(true);
            const host = document.getElementById('fluent-read-page-notice-host')!;
            const notices = () => Array.from(host.shadowRoot!.querySelectorAll<HTMLElement>('.page-notice'));
            expect(notices()).toHaveLength(1);
            expect(notices()[0]!.classList.contains('page-notice-warning')).toBe(true);
            expect(notices()[0]!.classList.contains('page-notice-compact')).toBe(true);
            expect(notices()[0]!.querySelector('.notice-detail')!.textContent).toContain('英语');
            const switchBtn = notices()[0]!.querySelector<HTMLButtonElement>('.notice-action')!;
            expect(switchBtn.textContent).toContain('简体中文');
            switchBtn.click();
            expect(onSwitch).toHaveBeenCalledWith('zh-Hans');
            expect(onOpenSettings).not.toHaveBeenCalled();

            // 3. 同一场景冷却期内返回 false；其他场景不受影响；bypassCooldown 可强制弹出
            expect(notifySameLanguageSkipped({
                scene: 'full-page',
                reason: 'same-target',
                targetLanguage: 'en',
            })).toBe(false);
            expect(notifySameLanguageSkipped({
                scene: 'hover',
                reason: 'same-target',
                targetLanguage: 'en',
                uiLanguage: 'en-US',
                onSwitchTargetLanguage: onSwitch,
                onOpenSettings,
            })).toBe(true);
            // en-US 界面且目标语言已是 en -> 统一解析器不会切回 en，而是给出简体中文作为备选目标
            const hoverNotice = notices().find(node => node.querySelector('.notice-detail')!.textContent!.includes('English'))!;
            expect(hoverNotice.querySelector('.notice-detail')!.textContent).toContain('English');
            const hoverSwitchBtn = hoverNotice.querySelector<HTMLButtonElement>('.notice-action')!;
            expect(hoverSwitchBtn.textContent).toContain('Simplified Chinese');
            hoverSwitchBtn.click();
            expect(onSwitch).toHaveBeenLastCalledWith('zh-Hans');
            expect(onOpenSettings).not.toHaveBeenCalled();

            // 配置的第二目标语言优先于界面推荐目标语言
            (config as unknown as {secondTargetLanguage?: string}).secondTargetLanguage = 'ja';
            expect(notifySameLanguageSkipped({
                scene: 'hover',
                reason: 'same-target',
                targetLanguage: 'en',
                uiLanguage: 'en-US',
                bypassCooldown: true,
                onSwitchTargetLanguage: onSwitch,
            })).toBe(true);
            const secondTargetNotice = notices().find(node => node.querySelector('.notice-action')?.textContent?.includes('Japanese'))!;
            secondTargetNotice.querySelector<HTMLButtonElement>('.notice-action')!.click();
            expect(onSwitch).toHaveBeenLastCalledWith('ja');
            delete (config as unknown as {secondTargetLanguage?: string}).secondTargetLanguage;

            // 未注入切换回调时回退到设置入口
            expect(notifySameLanguageSkipped({
                scene: 'hover',
                reason: 'same-target',
                targetLanguage: 'en',
                uiLanguage: 'en-US',
                bypassCooldown: true,
                onOpenSettings,
            })).toBe(true);
            const settingsNotice = notices().find(node => node.querySelector('.notice-action')?.textContent === 'Switch language')!;
            settingsNotice.querySelector<HTMLButtonElement>('.notice-action')!.click();
            expect(onOpenSettings).toHaveBeenCalledTimes(1);

            // 4. image 场景 + excluded-language（hover 与 full-page/image）+ 无回调时无按钮 + cooldownMs: 0 + bypassCooldown
            expect(notifySameLanguageSkipped({
                scene: 'image',
                reason: 'same-target',
                targetLanguage: 'en',
                cooldownMs: 0,
            })).toBe(true);
            const imageNotice = notices().find(node => node.querySelector('.notice-detail')!.textContent!.includes('图片'))!;
            expect(imageNotice.querySelector('.notice-action')).toBeNull();

            expect(notifySameLanguageSkipped({
                scene: 'hover',
                reason: 'excluded-language',
                targetLanguage: 'zh-Hans',
                bypassCooldown: true,
                onSwitchTargetLanguage: onSwitch,
                onOpenSettings,
            })).toBe(true);
            const excludedHoverNotice = notices().find(node => node.querySelector('.notice-detail')!.textContent!.includes('排除'))!;
            expect(excludedHoverNotice.querySelector('.notice-action')!.textContent).toBe('切换语言');

            expect(notifySameLanguageSkipped({
                scene: 'full-page',
                reason: 'excluded-language',
                targetLanguage: 'zh-Hans',
                bypassCooldown: true,
            })).toBe(true);

            // 5. dismissSameLanguageNotice 与冷却到期/resetSameLanguageNoticeCooldowns
            dismissSameLanguageNotice('full-page');
            dismissSameLanguageNotice('hover');
            dismissSameLanguageNotice('image');
            await vi.advanceTimersByTimeAsync(180);

            resetSameLanguageNoticeCooldowns();
            expect(notifySameLanguageSkipped({
                scene: 'full-page',
                reason: 'same-target',
                targetLanguage: 'en',
                durationMs: 2000,
            })).toBe(true);
            await vi.advanceTimersByTimeAsync(11_999);
            expect(notifySameLanguageSkipped({
                scene: 'full-page',
                reason: 'same-target',
                targetLanguage: 'en',
            })).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            expect(notifySameLanguageSkipped({
                scene: 'full-page',
                reason: 'same-target',
                targetLanguage: 'en',
            })).toBe(true);
            dismissSameLanguageNotice('full-page');
            await vi.advanceTimersByTimeAsync(180);

            // 6. compact 样式类按需开启并在原地更新时可切换关闭
            const compactNode = showPageNotice('紧凑轻提示', 'warning', {key: 'compact-toggle', compact: true});
            expect(compactNode.classList.contains('page-notice-compact')).toBe(true);
            showPageNotice('标准提示', 'warning', {key: 'compact-toggle', compact: false});
            expect(compactNode.classList.contains('page-notice-compact')).toBe(false);
            dismissPageNotice('compact-toggle');
            await vi.advanceTimersByTimeAsync(180);
        } finally {
            config.uiLanguage = previousLanguage;
            resetSameLanguageNoticeCooldowns();
        }
    });

    it('异步语言包到达重绘时保留自定义操作按钮与回调', async () => {
        vi.resetModules();
        let bundleLoaded = false;
        let finishLoad!: (loaded: boolean) => void;
        vi.doMock('@/src/core/i18n', async () => {
            const actual = await vi.importActual<typeof import('@/src/core/i18n')>('@/src/core/i18n');
            return {
                ...actual,
                hasUiLanguageBundle: () => bundleLoaded,
            };
        });
        vi.doMock('@/src/platform/i18n/uiLanguageBundles', () => ({
            ensureUiLanguageBundle: () => new Promise<boolean>((resolve) => {
                finishLoad = (loaded) => {
                    bundleLoaded = loaded;
                    resolve(loaded);
                };
            }),
        }));
        try {
            const {config: isolatedConfig} = await import('@/src/services/config/store');
            const {showPageNotice: showIsolatedNotice} = await import('@/src/features/page-notice/public');
            isolatedConfig.uiLanguage = 'ja-JP';
            const onAction = vi.fn();
            const notice = showIsolatedNotice('异步重绘保留按钮', 'warning', {
                key: 'async-bundle-action',
                action: {label: '切换语言', onClick: onAction},
            });
            expect(notice.querySelector('.notice-action')?.textContent).toBe('切换语言');
            finishLoad(true);
            await Promise.resolve();
            await Promise.resolve();
            const repaintedButton = notice.querySelector<HTMLButtonElement>('.notice-action')!;
            expect(repaintedButton).not.toBeNull();
            expect(repaintedButton.textContent).toBe('切换语言');
            repaintedButton.click();
            expect(onAction).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(180);

            // 语言包加载返回 false 时不重绘也不抛错
            bundleLoaded = false;
            const failedBundleNotice = showIsolatedNotice('语言包加载失败场景', 'warning', {
                key: 'async-bundle-false',
            });
            finishLoad(false);
            await Promise.resolve();
            expect(failedBundleNotice.isConnected).toBe(true);
            failedBundleNotice.querySelector<HTMLButtonElement>('.notice-close')!.click();
            await vi.advanceTimersByTimeAsync(180);
        } finally {
            vi.doUnmock('@/src/core/i18n');
            vi.doUnmock('@/src/platform/i18n/uiLanguageBundles');
            vi.resetModules();
        }
    });
});
