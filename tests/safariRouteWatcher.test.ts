/**
 * @file tests/safariRouteWatcher.test.ts
 * 文件职责：验证 Safari MV2 隔离世界 SPA 路由观察器的 Navigation API、历史事件、点击合并兜底与生命周期清理。
 * 主要内容：覆盖已中止信号跳过、navigation.currententrychange、popstate、hashchange、点击后合并检测、重复事件去重及中止时取消待执行定时器。
 * 模块边界：不启动真实浏览器或修改全局 history，仅通过受控 EventTarget 模拟隔离世界窗口与文档对象。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {installSafariRouteWatcher, type SafariRouteWatcherWindow} from '@/src/app/content/safariRouteWatcher';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

function createFixture(withNavigation = true) {
    const location = {href: 'https://example.com/start'};
    const navigation = withNavigation ? new EventTarget() : undefined;
    const win = Object.assign(new EventTarget(), {location, navigation}) as SafariRouteWatcherWindow & {
        location: {href: string};
        navigation?: EventTarget;
    };
    const doc = new EventTarget();
    const events: Event[] = [];
    doc.addEventListener('fluentread-route-change', event => events.push(event));
    return {win, doc, location, navigation, events};
}

describe('Safari 隔离世界 SPA 路由观察器', () => {
    it('已中止信号不注册监听器也不派发事件', () => {
        const {win, doc, location, navigation, events} = createFixture(true);
        const controller = new AbortController();
        controller.abort();
        installSafariRouteWatcher(win, doc as unknown as Document, controller.signal);
        location.href = 'https://example.com/next';
        navigation!.dispatchEvent(new Event('currententrychange'));
        win.dispatchEvent(new Event('popstate'));
        expect(events).toHaveLength(0);
    });

    it('响应 Navigation API currententrychange、popstate 与 hashchange，并在地址未变时不重复派发', () => {
        const {win, doc, location, navigation, events} = createFixture(true);
        const controller = new AbortController();
        installSafariRouteWatcher(win, doc as unknown as Document, controller.signal);

        navigation!.dispatchEvent(new Event('currententrychange'));
        expect(events).toHaveLength(0);

        location.href = 'https://example.com/nav-api';
        navigation!.dispatchEvent(new Event('currententrychange'));
        expect(events).toHaveLength(1);
        navigation!.dispatchEvent(new Event('currententrychange'));
        expect(events).toHaveLength(1);

        location.href = 'https://example.com/pop';
        win.dispatchEvent(new Event('popstate'));
        expect(events).toHaveLength(2);

        location.href = 'https://example.com/pop#section';
        win.dispatchEvent(new Event('hashchange'));
        expect(events).toHaveLength(3);

        // 外部派发的路由事件同步当前地址，避免同一路径再次触发重复事件。
        location.href = 'https://example.com/external';
        doc.dispatchEvent(new Event('fluentread-route-change'));
        expect(events).toHaveLength(4);
        win.dispatchEvent(new Event('popstate'));
        expect(events).toHaveLength(4);

        controller.abort();
        location.href = 'https://example.com/after-abort';
        navigation!.dispatchEvent(new Event('currententrychange'));
        expect(events).toHaveLength(4);
    });

    it('缺少 Navigation API 时通过点击合并检查感知 pushState 跳转，并在中止时取消待执行检查', () => {
        vi.useFakeTimers();
        const {win, doc, location, events} = createFixture(false);
        const controller = new AbortController();
        installSafariRouteWatcher(win, doc as unknown as Document, controller.signal);

        doc.dispatchEvent(new Event('click'));
        doc.dispatchEvent(new Event('click'));
        location.href = 'https://example.com/spa-page';
        vi.advanceTimersByTime(0);
        expect(events).toHaveLength(1);

        doc.dispatchEvent(new Event('click'));
        location.href = 'https://example.com/aborted-before-tick';
        controller.abort();
        vi.advanceTimersByTime(10);
        expect(events).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
    });
});
