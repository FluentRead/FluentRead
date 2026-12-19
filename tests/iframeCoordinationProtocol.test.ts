/**
 * @file tests/iframeCoordinationProtocol.test.ts
 * 文件职责：验证通用 opt-in 同标签页 iframe 协调协议、子 frame 资格过滤（精选白名单 + 排除沙箱/广告/支付/装饰 frame）与后台消息中继。
 * 主要内容：覆盖 resolveEmbeddedFrameEligibility 全部分支、iframeBridge.ts 顶层权威端与子 frame 订阅端状态同步/广播/代次守卫/卸载清理，以及 embeddedFrameHandlers.ts 后台转发校验。
 * 模块边界：纯单元测试，不启动浏览器或修改 manifest。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    IFRAME_COORDINATION_BROADCAST,
    IFRAME_COORDINATION_STATE_QUERY,
    MIN_ELIGIBLE_FRAME_DIMENSIONS,
    resolveEmbeddedFrameEligibility,
} from '@/src/features/full-page-translation/embeddedFrames';
import {
    createIframeCoordinationProtocol,
    isIframeCoordinationState,
    isIframeCoordinationStateQuery,
    parseIframeCoordinationBroadcast,
    type IframeCoordinationBroadcastMessage,
    type IframeCoordinationState,
} from '@/src/features/full-page-translation/content/iframeBridge';
import {createIframeCoordinationBackgroundHandlers} from '@/src/features/full-page-translation/background/embeddedFrameHandlers';

const topArticle = 'https://docs.example.com/guide/intro';
const cleanSubframe = 'https://embed.example.com/article-viewer';
const omgTop = 'https://www.omgubuntu.co.uk/2026/09/era-rust-calendar-gnome-beta';
const omgFrame = `https://disqus.com/embed/comments/?f=omgubuntu&t_u=${encodeURIComponent(omgTop)}`;

describe('resolveEmbeddedFrameEligibility', () => {
    it('accepts curated allowlisted pairs regardless of optIn flag', () => {
        expect(resolveEmbeddedFrameEligibility({
            topUrl: omgTop,
            frameUrl: omgFrame,
            optIn: false,
        })).toEqual({eligible: true, mode: 'curated'});
    });

    it('accepts clean opt-in subframes with valid HTTPS URLs, non-opaque sandbox, and readable dimensions', () => {
        expect(resolveEmbeddedFrameEligibility({
            topUrl: topArticle,
            frameUrl: cleanSubframe,
            optIn: true,
            frameOrigin: 'https://embed.example.com',
            sandboxTokens: 'allow-scripts allow-same-origin',
            dimensions: {
                width: MIN_ELIGIBLE_FRAME_DIMENSIONS.width,
                height: MIN_ELIGIBLE_FRAME_DIMENSIONS.height,
            },
        })).toEqual({eligible: true, mode: 'opt-in'});

        expect(resolveEmbeddedFrameEligibility({
            topUrl: topArticle,
            frameUrl: cleanSubframe,
            optIn: true,
            sandboxTokens: ['allow-same-origin', 'allow-popups'],
        })).toEqual({eligible: true, mode: 'opt-in'});
    });

    it('rejects opaque origins, sandboxed opaque frames, invalid URLs, ads, payments, tiny decorative frames, and non-opted-in frames', () => {
        expect(resolveEmbeddedFrameEligibility({
            topUrl: topArticle,
            frameUrl: cleanSubframe,
            optIn: true,
            frameOrigin: 'null',
        })).toEqual({eligible: false, reason: 'opaque-origin'});

        expect(resolveEmbeddedFrameEligibility({
            topUrl: topArticle,
            frameUrl: cleanSubframe,
            optIn: true,
            sandboxTokens: 'allow-scripts',
        })).toEqual({eligible: false, reason: 'sandboxed-opaque'});

        expect(resolveEmbeddedFrameEligibility({
            topUrl: topArticle,
            frameUrl: cleanSubframe,
            optIn: true,
            sandboxTokens: ['allow-forms'],
        })).toEqual({eligible: false, reason: 'sandboxed-opaque'});

        expect(resolveEmbeddedFrameEligibility({
            topUrl: topArticle,
            frameUrl: 'about:blank',
            optIn: true,
        })).toEqual({eligible: false, reason: 'invalid-url'});

        expect(resolveEmbeddedFrameEligibility({
            topUrl: 'http://docs.example.com/',
            frameUrl: cleanSubframe,
            optIn: true,
        })).toEqual({eligible: false, reason: 'invalid-url'});

        // 广告 frame：域名后缀、主机前缀、广告路径与名称元数据。
        for (const input of [
            {topUrl: topArticle, frameUrl: 'https://googleads.g.doubleclick.net/slot', optIn: true},
            {topUrl: topArticle, frameUrl: 'https://doubleclick.net/slot', optIn: true},
            {topUrl: topArticle, frameUrl: 'https://ads.vendor.example/banner', optIn: true},
            {topUrl: topArticle, frameUrl: 'https://cdn.example.com/pagead/render', optIn: true},
            {topUrl: topArticle, frameUrl: cleanSubframe, optIn: true, frameName: 'google_ads_iframe_0'},
            {topUrl: topArticle, frameUrl: cleanSubframe, optIn: true, frameTitle: 'Sponsored Advertisement'},
        ]) {
            expect(resolveEmbeddedFrameEligibility(input)).toEqual({eligible: false, reason: 'ad-frame'});
        }

        // 支付与人机校验 frame：受保护域名后缀及标题元数据。
        for (const input of [
            {topUrl: topArticle, frameUrl: 'https://js.stripe.com/v3/elements-inner-card', optIn: true},
            {topUrl: topArticle, frameUrl: 'https://challenges.cloudflare.com/turnstile', optIn: true},
            {topUrl: topArticle, frameUrl: cleanSubframe, optIn: true, frameTitle: 'Secure credit card checkout'},
        ]) {
            expect(resolveEmbeddedFrameEligibility(input)).toEqual({eligible: false, reason: 'payment-frame'});
        }

        // 微小装饰、隐藏或非法尺寸 frame。
        for (const input of [
            {topUrl: topArticle, frameUrl: cleanSubframe, optIn: true, ariaHidden: true},
            {topUrl: topArticle, frameUrl: cleanSubframe, optIn: true, dimensions: {width: 1, height: 1}},
            {topUrl: topArticle, frameUrl: cleanSubframe, optIn: true, dimensions: {width: 400, height: 20}},
            {topUrl: topArticle, frameUrl: cleanSubframe, optIn: true, dimensions: {width: Number.NaN, height: 200}},
            {topUrl: topArticle, frameUrl: cleanSubframe, optIn: true, dimensions: {width: 200, height: Number.POSITIVE_INFINITY}},
        ]) {
            expect(resolveEmbeddedFrameEligibility(input)).toEqual({eligible: false, reason: 'tiny-decorative'});
        }

        // 未启用 optIn 且不在精选白名单时返回 not-opted-in。
        expect(resolveEmbeddedFrameEligibility({
            topUrl: topArticle,
            frameUrl: cleanSubframe,
            optIn: false,
        })).toEqual({eligible: false, reason: 'not-opted-in'});
    });
});

describe('iframeBridge same-tab coordination protocol', () => {
    it('validates coordination state, state query, and broadcast messages strictly', () => {
        const validState: IframeCoordinationState = {
            active: true,
            targetLanguage: 'zh-Hans',
            displayMode: 'bilingual',
            service: 'google',
            generation: 2,
        };
        expect(isIframeCoordinationState(validState)).toBe(true);
        expect(isIframeCoordinationState({...validState, displayMode: 'single', generation: 0})).toBe(true);
        for (const bad of [
            null,
            'bad',
            [],
            {...validState, active: 'yes'},
            {...validState, targetLanguage: ''},
            {...validState, displayMode: 'overlay'},
            {...validState, service: ''},
            {...validState, generation: -1},
            {...validState, generation: 1.5},
        ]) {
            expect(isIframeCoordinationState(bad)).toBe(false);
        }

        expect(isIframeCoordinationStateQuery({type: IFRAME_COORDINATION_STATE_QUERY})).toBe(true);
        expect(isIframeCoordinationStateQuery(null)).toBe(false);
        expect(isIframeCoordinationStateQuery([])).toBe(false);
        expect(isIframeCoordinationStateQuery({type: 'other'})).toBe(false);
        expect(isIframeCoordinationStateQuery({type: IFRAME_COORDINATION_STATE_QUERY, extra: 1})).toBe(false);

        const validBroadcast: IframeCoordinationBroadcastMessage = {
            type: IFRAME_COORDINATION_BROADCAST,
            kind: 'translate',
            state: validState,
        };
        expect(parseIframeCoordinationBroadcast(validBroadcast)).toEqual(validBroadcast);
        for (const bad of [
            null,
            'bad',
            [],
            {type: 'wrong', kind: 'translate', state: validState},
            {type: IFRAME_COORDINATION_BROADCAST, kind: 'unknown', state: validState},
            {type: IFRAME_COORDINATION_BROADCAST, kind: 'restore', state: {...validState, generation: -1}},
        ]) {
            expect(parseIframeCoordinationBroadcast(bad)).toBeNull();
        }
    });

    it('coordinates top-frame authority state queries and broadcasts (translate/restore/configChange) to eligible subframes', async () => {
        let queryHandler: ((msg: unknown) => unknown) | null = null;
        const broadcastListeners = new Set<(msg: unknown) => void>();
        const broadcastSpy = vi.fn(async (msg: IframeCoordinationBroadcastMessage) => {
            for (const listener of broadcastListeners) listener(msg);
        });

        const top = createIframeCoordinationProtocol({
            role: 'top',
            initialState: {
                active: false,
                targetLanguage: 'zh-Hans',
                displayMode: 'bilingual',
                service: 'google',
            },
            transport: {
                broadcastState: broadcastSpy,
                onQuery(listener) {
                    queryHandler = listener;
                    return () => { queryHandler = null; };
                },
            },
        });

        const sub = createIframeCoordinationProtocol({
            role: 'subframe',
            eligibility: {topUrl: topArticle, frameUrl: cleanSubframe, optIn: true},
            transport: {
                async queryTopFrameState() {
                    return queryHandler?.({type: IFRAME_COORDINATION_STATE_QUERY});
                },
                onBroadcast(listener) {
                    broadcastListeners.add(listener);
                    return () => { broadcastListeners.delete(listener); };
                },
            },
        });

        expect(sub.getEligibility()).toEqual({eligible: true, mode: 'opt-in'});
        expect(sub.getState()).toBeNull();

        const topEvents: Array<[IframeCoordinationState, string]> = [];
        const subEvents: Array<[IframeCoordinationState, string]> = [];
        const unsubTop = top.subscribe((s, k) => topEvents.push([s, k]));
        const unsubSub = sub.subscribe((s, k) => subEvents.push([s, k]));

        // 未知查询消息被顶层忽略。
        expect((queryHandler as ((msg: unknown) => unknown) | null)?.({type: 'unrelated'})).toBeUndefined();

        // 子 frame 主动查询顶层初始状态。
        const initial = await sub.queryState();
        expect(initial).toEqual({
            active: false,
            targetLanguage: 'zh-Hans',
            displayMode: 'bilingual',
            service: 'google',
            generation: 0,
        });
        expect(sub.getState()).toEqual(initial);
        expect(subEvents.at(-1)?.[1]).toBe('sync');

        // 顶层发布 translate -> configChange -> restore，子 frame 按序同步。
        const s1 = top.publish('translate', {targetLanguage: 'ja', service: 'deepl'});
        expect(s1).toEqual({
            active: true,
            targetLanguage: 'ja',
            displayMode: 'bilingual',
            service: 'deepl',
            generation: 1,
        });
        expect(sub.getState()).toEqual(s1);
        expect(subEvents.at(-1)?.[1]).toBe('translate');

        const s2 = top.publish('configChange', {displayMode: 'single'});
        expect(s2).toEqual({
            active: true,
            targetLanguage: 'ja',
            displayMode: 'single',
            service: 'deepl',
            generation: 2,
        });
        expect(sub.getState()).toEqual(s2);
        expect(subEvents.at(-1)?.[1]).toBe('configChange');

        const s3 = top.publish('restore');
        expect(s3.active).toBe(false);
        expect(s3.generation).toBe(3);
        expect(sub.getState()).toEqual(s3);
        expect(subEvents.at(-1)?.[1]).toBe('restore');
        expect(top.getState()).toEqual(s3);
        expect(topEvents.map(([, k]) => k)).toEqual(['translate', 'configChange', 'restore']);

        // 过期 generation 广播与非法广播消息不会回退子 frame 状态。
        for (const listener of broadcastListeners) {
            listener({type: 'invalid'});
            listener({
                type: IFRAME_COORDINATION_BROADCAST,
                kind: 'translate',
                state: {...s1, generation: 1},
            });
        }
        expect(sub.getState()?.generation).toBe(3);

        // 卸载后不再响应查询、广播或重复发布，且 dispose 幂等。
        unsubTop();
        unsubSub();
        top.dispose();
        top.dispose();
        top.subscribe(() => undefined)();
        expect(top.publish('translate').generation).toBe(3);

        sub.dispose();
        sub.dispose();
        sub.subscribe(() => undefined)();
        expect(await sub.queryState()).toBeNull();
    });

    it('isolates ineligible subframes, transport rejections, stale queries, and post-dispose broadcasts', async () => {
        const queryMock = vi.fn(async () => ({
            active: true,
            targetLanguage: 'zh-Hans',
            displayMode: 'bilingual',
            service: 'google',
            generation: 1,
        }));
        const onBroadcastMock = vi.fn(() => () => undefined);

        const ineligible = createIframeCoordinationProtocol({
            role: 'subframe',
            eligibility: {
                topUrl: topArticle,
                frameUrl: 'https://js.stripe.com/v3/card',
                optIn: true,
            },
            transport: {
                queryTopFrameState: queryMock,
                onBroadcast: onBroadcastMock,
            },
        });
        expect(ineligible.getEligibility()).toEqual({eligible: false, reason: 'payment-frame'});
        expect(onBroadcastMock).not.toHaveBeenCalled();
        expect(await ineligible.queryState()).toBeNull();
        expect(queryMock).not.toHaveBeenCalled();
        ineligible.subscribe(() => undefined)();
        ineligible.dispose();

        // 顶层广播失败不会产生未捕获异常，保留已有状态。
        let capturedQuery: ((msg: unknown) => unknown) | null = null;
        const failingTop = createIframeCoordinationProtocol({
            role: 'top',
            initialState: {
                active: false,
                targetLanguage: 'en',
                displayMode: 'single',
                service: 'bing',
                generation: 5,
            },
            transport: {
                broadcastState: async () => { throw new Error('no-receiver'); },
                onQuery(listener) {
                    capturedQuery = listener;
                    return () => undefined;
                },
            },
        });
        expect(failingTop.publish('configChange', {active: true}).generation).toBe(6);
        failingTop.dispose();
        expect((capturedQuery as ((msg: unknown) => unknown) | null)?.({type: IFRAME_COORDINATION_STATE_QUERY})).toBeUndefined();

        // 子 frame 面对传输异常、非法响应、过期响应与 dispose 后滞留广播均安全降级。
        let capturedBroadcast: ((msg: unknown) => void) | null = null;
        const responses: Array<() => Promise<unknown>> = [
            async () => { throw new Error('tab-closed'); },
            async () => ({bad: true}),
            async () => ({
                active: true,
                targetLanguage: 'zh-Hans',
                displayMode: 'bilingual',
                service: 'google',
                generation: 4,
            }),
            async () => ({
                active: false,
                targetLanguage: 'zh-Hans',
                displayMode: 'bilingual',
                service: 'google',
                generation: 2,
            }),
        ];
        const resilientSub = createIframeCoordinationProtocol({
            role: 'subframe',
            eligibility: {topUrl: omgTop, frameUrl: omgFrame, optIn: false},
            transport: {
                queryTopFrameState: () => responses.shift()!(),
                onBroadcast(listener) {
                    capturedBroadcast = listener;
                    return () => undefined;
                },
            },
        });

        expect(await resilientSub.queryState()).toBeNull();
        expect(await resilientSub.queryState()).toBeNull();
        expect((await resilientSub.queryState())?.generation).toBe(4);
        // 过期查询不会覆盖 generation=4。
        expect((await resilientSub.queryState())?.generation).toBe(4);

        resilientSub.dispose();
        (capturedBroadcast as ((msg: unknown) => void) | null)?.({
            type: IFRAME_COORDINATION_BROADCAST,
            kind: 'restore',
            state: {
                active: false,
                targetLanguage: 'zh-Hans',
                displayMode: 'bilingual',
                service: 'google',
                generation: 5,
            },
        });
        expect(resilientSub.getState()?.generation).toBe(4);

        // 查询在途期间 dispose 时丢弃迟到响应。
        let resolveLate!: (value: unknown) => void;
        const inFlightSub = createIframeCoordinationProtocol({
            role: 'subframe',
            eligibility: {topUrl: omgTop, frameUrl: omgFrame},
            transport: {
                queryTopFrameState: () => new Promise(resolve => { resolveLate = resolve; }),
                onBroadcast: () => () => undefined,
            },
        });
        const pendingQuery = inFlightSub.queryState();
        inFlightSub.dispose();
        resolveLate({
            active: true,
            targetLanguage: 'zh-Hans',
            displayMode: 'bilingual',
            service: 'google',
            generation: 9,
        });
        expect(await pendingQuery).toBeNull();
    });
});

describe('createIframeCoordinationBackgroundHandlers', () => {
    it('relays curated and opt-in subframe queries to frameId 0 and broadcasts authorized top-frame updates', async () => {
        const stateSnapshot: IframeCoordinationState = {
            active: true,
            targetLanguage: 'zh-Hans',
            displayMode: 'bilingual',
            service: 'google',
            generation: 1,
        };
        const broadcastMsg: IframeCoordinationBroadcastMessage = {
            type: IFRAME_COORDINATION_BROADCAST,
            kind: 'translate',
            state: stateSnapshot,
        };
        const sendTabMessage = vi.fn(async () => stateSnapshot);
        const optInTabs = new Set<number>([10]);
        const [queryHandler, broadcastHandler] = createIframeCoordinationBackgroundHandlers({
            sendTabMessage,
            isOptInEnabled: (tabId) => optInTabs.has(tabId),
        });

        // 1. 启用 opt-in 的标签页：合法子 frame 查询转发至 frameId: 0。
        const optInSubContext = {sender: {frameId: 3, url: cleanSubframe, tab: {id: 10, url: topArticle}}};
        await expect(queryHandler.handle({type: IFRAME_COORDINATION_STATE_QUERY}, optInSubContext))
            .resolves.toEqual(stateSnapshot);
        expect(sendTabMessage).toHaveBeenLastCalledWith(10, {type: IFRAME_COORDINATION_STATE_QUERY}, {frameId: 0});

        // 2. 启用 opt-in 的标签页：顶层广播转发至整个标签页。
        const optInTopContext = {sender: {frameId: 0, url: topArticle, tab: {id: 10, url: topArticle}}};
        await expect(broadcastHandler.handle(broadcastMsg, optInTopContext))
            .resolves.toEqual({success: true});
        expect(sendTabMessage).toHaveBeenLastCalledWith(10, broadcastMsg);

        // 3. 未启用 opt-in 的标签页：拒绝通用子 frame 与非精选顶层，但仍放行精选白名单。
        const nonOptInSub = {sender: {frameId: 3, url: cleanSubframe, tab: {id: 20, url: topArticle}}};
        const nonOptInTop = {sender: {frameId: 0, url: topArticle, tab: {id: 20, url: topArticle}}};
        await expect(queryHandler.handle({type: IFRAME_COORDINATION_STATE_QUERY}, nonOptInSub))
            .resolves.toEqual({success: false});
        await expect(broadcastHandler.handle(broadcastMsg, nonOptInTop))
            .resolves.toEqual({success: false});

        const curatedSub = {sender: {frameId: 2, url: omgFrame, tab: {id: 20, url: omgTop}}};
        const curatedTop = {sender: {frameId: 0, url: omgTop, tab: {id: 20, url: omgTop}}};
        await expect(queryHandler.handle({type: IFRAME_COORDINATION_STATE_QUERY}, curatedSub))
            .resolves.toEqual(stateSnapshot);
        await expect(broadcastHandler.handle(broadcastMsg, curatedTop))
            .resolves.toEqual({success: true});

        // 4. 广告子 frame、非法 sender、非法消息、以及发送失败时均安全处理。
        const adSub = {sender: {frameId: 4, url: 'https://googleads.g.doubleclick.net/pagead', tab: {id: 10, url: topArticle}}};
        await expect(queryHandler.handle({type: IFRAME_COORDINATION_STATE_QUERY}, adSub))
            .resolves.toEqual({success: false});
        await expect(queryHandler.handle({type: IFRAME_COORDINATION_STATE_QUERY}, optInTopContext))
            .resolves.toEqual({success: false});
        await expect(queryHandler.handle({type: IFRAME_COORDINATION_STATE_QUERY, extra: 1} as never, optInSubContext))
            .resolves.toEqual({success: false});

        sendTabMessage.mockRejectedValueOnce(new Error('top-frame-missing'));
        await expect(queryHandler.handle({type: IFRAME_COORDINATION_STATE_QUERY}, optInSubContext))
            .resolves.toEqual({success: false});

        await expect(broadcastHandler.handle(broadcastMsg, optInSubContext))
            .resolves.toEqual({success: false});
        await expect(broadcastHandler.handle({type: IFRAME_COORDINATION_BROADCAST} as never, optInTopContext))
            .resolves.toEqual({success: false});

        sendTabMessage.mockRejectedValueOnce(new Error('no-subframes'));
        await expect(broadcastHandler.handle(broadcastMsg, optInTopContext))
            .resolves.toEqual({success: true});

        // 未传入 isOptInEnabled 时默认仅允许精选白名单。
        const [defaultQuery, defaultBroadcast] = createIframeCoordinationBackgroundHandlers({sendTabMessage});
        await expect(defaultQuery.handle({type: IFRAME_COORDINATION_STATE_QUERY}, optInSubContext))
            .resolves.toEqual({success: false});
        await expect(defaultBroadcast.handle(broadcastMsg, optInTopContext))
            .resolves.toEqual({success: false});
    });
});
