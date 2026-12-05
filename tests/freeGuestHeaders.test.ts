/**
 * @file tests/freeGuestHeaders.test.ts
 * 文件职责：验证通用免费访客 DNR 临时会话头传输（有道 webtranslate 与 Mirai Translate）的校验、串行安装、清理与取消语义。
 * 主要内容：覆盖请求头剥离、非法目标/方法/令牌/冲突拒绝、DNR 缺失或安装/清理失败、无信号与预取消/排队取消以及普通请求直通。
 * 模块边界：仅使用内存 mock 测试传输边界，不发起真实网络请求或读取真实浏览器 Cookie。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    createFreeGuestFetch,
    FREE_GUEST_RULE_ID,
    hasAnyRawHeader,
    isFreeGuestUnavailableError,
    MIRAI_GUEST_HEADER,
    readFreeGuestRequest,
    YOUDAO_GUEST_HEADER,
} from '@/src/platform/http/freeGuestHeaders';

const YOUDAO_URL = 'https://dict.youdao.com/webtranslate';
const MIRAI_URL = 'https://trial.miraitranslate.com/trial/api/translate.php';

function createRulesApi() {
    return {updateSessionRules: vi.fn<(...args: [unknown]) => Promise<void>>(async () => undefined)};
}

describe('freeGuestHeaders DNR transport', () => {
    it('passes ordinary requests through untouched without touching DNR rules', async () => {
        const api = createRulesApi();
        const fetcher = vi.fn(async () => new Response('ok'));
        const wrapped = createFreeGuestFetch(api, 'ext-domain', fetcher);
        const response = await wrapped('https://example.com/api', {method: 'GET'});
        expect(await response.text()).toBe('ok');
        expect(fetcher).toHaveBeenCalledOnce();
        expect(api.updateSessionRules).toHaveBeenCalledTimes(1); // initial cleanup only
    });

    it('reads valid Youdao and Mirai guest requests and strips internal/sensitive headers', () => {
        const youdaoHeaders = new Headers({
            [YOUDAO_GUEST_HEADER]: '-12345@10.108.162.139',
            Cookie: 'personal=1',
            Authorization: 'Bearer secret',
            'Content-Type': 'application/x-www-form-urlencoded',
        });
        const youdao = readFreeGuestRequest(YOUDAO_URL, 'post', youdaoHeaders);
        expect(youdao?.cookie).toBe('OUTFOX_SEARCH_USER_ID=-12345@10.108.162.139');
        expect(youdao?.origin).toBe('https://fanyi.youdao.com');
        expect(youdao?.referer).toBe('https://fanyi.youdao.com/');
        expect(youdao?.headers.has(YOUDAO_GUEST_HEADER)).toBe(false);
        expect(youdao?.headers.has('Cookie')).toBe(false);
        expect(youdao?.headers.has('Authorization')).toBe(false);
        expect(youdao?.headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');

        const mirai = readFreeGuestRequest(MIRAI_URL, 'POST', new Headers({[MIRAI_GUEST_HEADER]: 'sess_abc-123'}));
        expect(mirai?.cookie).toBe('translate_session=sess_abc-123');
        expect(mirai?.origin).toBe('https://miraitranslate.com');
        expect(mirai?.referer).toBe('https://miraitranslate.com/trial/');
    });

    it('rejects conflicting headers, wrong origin/path/method, credentials in URL, hash, long URL, and invalid tokens', () => {
        expect(() => readFreeGuestRequest(YOUDAO_URL, 'POST', new Headers({
            [YOUDAO_GUEST_HEADER]: 'abc',
            [MIRAI_GUEST_HEADER]: 'def',
        }))).toThrow('冲突');
        const badCases: [string, string, Record<string, string>][] = [
            ['https://evil.example/webtranslate', 'POST', {[YOUDAO_GUEST_HEADER]: 'abc'}],
            ['https://dict.youdao.com/other', 'POST', {[YOUDAO_GUEST_HEADER]: 'abc'}],
            ['https://user:pass@dict.youdao.com/webtranslate', 'POST', {[YOUDAO_GUEST_HEADER]: 'abc'}],
            ['https://dict.youdao.com/webtranslate#frag', 'POST', {[YOUDAO_GUEST_HEADER]: 'abc'}],
            [`${YOUDAO_URL}?q=${'a'.repeat(1500)}`, 'POST', {[YOUDAO_GUEST_HEADER]: 'abc'}],
            [YOUDAO_URL, 'GET', {[YOUDAO_GUEST_HEADER]: 'abc'}],
            [YOUDAO_URL, 'POST', {[YOUDAO_GUEST_HEADER]: 'bad token with space'}],
            [MIRAI_URL, 'POST', {[MIRAI_GUEST_HEADER]: 'bad;cookie=inject'}],
        ];
        for (const [url, method, headers] of badCases) {
            let caught: unknown;
            try { readFreeGuestRequest(url, method, new Headers(headers)); }
            catch (error) { caught = error; }
            expect(isFreeGuestUnavailableError(caught)).toBe(true);
        }
        expect(isFreeGuestUnavailableError(null)).toBe(false);
        expect(isFreeGuestUnavailableError(new Error('other'))).toBe(false);
    });

    it('installs and cleans up scoped DNR session rule for Request and URL inputs, and handles missing DNR API', async () => {
        const api = createRulesApi();
        const fetcher = vi.fn<typeof fetch>(async () => new Response('translated'));
        const wrapped = createFreeGuestFetch(api, 'ext-domain', fetcher);

        // Using Request object input without init
        const req = new Request(YOUDAO_URL, {method: 'POST', headers: {[YOUDAO_GUEST_HEADER]: 'guest-1'}, body: 'i=hi'});
        const res = await wrapped(req);
        expect(await res.text()).toBe('translated');
        expect(api.updateSessionRules).toHaveBeenCalledTimes(3);
        expect(api.updateSessionRules.mock.calls[1][0]).toMatchObject({
            removeRuleIds: [FREE_GUEST_RULE_ID],
            addRules: [{
                id: FREE_GUEST_RULE_ID,
                action: {
                    type: 'modifyHeaders',
                    requestHeaders: [
                        {header: 'Cookie', operation: 'set', value: 'OUTFOX_SEARCH_USER_ID=guest-1'},
                        {header: 'Origin', operation: 'set', value: 'https://fanyi.youdao.com'},
                        {header: 'Referer', operation: 'set', value: 'https://fanyi.youdao.com/'},
                    ],
                },
            }],
        });
        expect(api.updateSessionRules.mock.calls[2][0]).toEqual({removeRuleIds: [FREE_GUEST_RULE_ID], addRules: []});
        const forwardedInit = fetcher.mock.calls[0][1] as RequestInit;
        expect(forwardedInit.credentials).toBe('omit');
        expect(forwardedInit.redirect).toBe('error');
        expect(forwardedInit.referrerPolicy).toBe('no-referrer');
        expect(new Headers(forwardedInit.headers).has(YOUDAO_GUEST_HEADER)).toBe(false);

        // Invalid guest request rejects cleanly through wrapped fetch
        await expect(wrapped('https://evil.example/webtranslate', {method: 'POST', headers: {[YOUDAO_GUEST_HEADER]: 'guest-1'}}))
            .rejects.toMatchObject({freeGuestUnavailable: true});

        // Missing DNR API rejects with freeGuestUnavailable
        const noDnr = createFreeGuestFetch(undefined, 'ext-domain', fetcher);
        await expect(noDnr(MIRAI_URL, {method: 'POST', headers: {[MIRAI_GUEST_HEADER]: 'sess1'}}))
            .rejects.toMatchObject({freeGuestUnavailable: true});
    });

    it('handles initial cleanup rejection, rule install failure, cleanup failure with unread body cancel, and queued aborts', async () => {
        const cancel = vi.fn(async () => undefined);
        const stream = new ReadableStream<Uint8Array>({start() {}, cancel});
        const api = {
            updateSessionRules: vi.fn()
                .mockRejectedValueOnce(new Error('startup cleanup failed'))
                .mockRejectedValueOnce(new Error('install failed'))
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new Error('cleanup failed')),
        };
        const fetcher = vi.fn(async () => new Response(stream));
        const wrapped = createFreeGuestFetch(api, 'ext-domain', fetcher);

        // Install failure prevents fetch from running
        await expect(wrapped(MIRAI_URL, {method: 'POST', headers: {[MIRAI_GUEST_HEADER]: 'sess1'}}))
            .rejects.toMatchObject({freeGuestUnavailable: true});
        expect(fetcher).not.toHaveBeenCalled();

        // Cleanup failure cancels unread response body and rejects
        await expect(wrapped(MIRAI_URL, {method: 'POST', headers: {[MIRAI_GUEST_HEADER]: 'sess1'}}))
            .rejects.toMatchObject({freeGuestUnavailable: true});
        expect(cancel).toHaveBeenCalledOnce();

        // Fetcher throws before response exists AND cleanup fails
        const failApi = {
            updateSessionRules: vi.fn()
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new Error('cleanup after fetch error')),
        };
        const failFetch = createFreeGuestFetch(failApi, 'ext-domain', vi.fn(async () => { throw new Error('network error'); }));
        await expect(failFetch(MIRAI_URL, {method: 'POST', headers: {[MIRAI_GUEST_HEADER]: 'sess1'}}))
            .rejects.toMatchObject({freeGuestUnavailable: true});

        // Queued request aborted before starting rejects immediately without touching fetcher
        let releaseFirst!: () => void;
        const slowApi = createRulesApi();
        const slowFetcher = vi.fn(() => new Promise<Response>(resolve => {
            releaseFirst = () => resolve(new Response('first'));
        }));
        const queued = createFreeGuestFetch(slowApi, 'ext-domain', slowFetcher);
        const firstController = new AbortController();
        const secondController = new AbortController();
        const thirdController = new AbortController();
        thirdController.abort(new Error('pre-aborted'));

        const firstPromise = queued(YOUDAO_URL, {method: 'POST', headers: {[YOUDAO_GUEST_HEADER]: 'g1'}, signal: firstController.signal});
        const secondPromise = queued(YOUDAO_URL, {method: 'POST', headers: {[YOUDAO_GUEST_HEADER]: 'g2'}, signal: secondController.signal});
        const thirdPromise = queued(YOUDAO_URL, {method: 'POST', headers: {[YOUDAO_GUEST_HEADER]: 'g3'}, signal: thirdController.signal});

        secondController.abort(new Error('cancelled while queued'));
        await expect(secondPromise).rejects.toThrow('cancelled while queued');
        await expect(thirdPromise).rejects.toThrow('pre-aborted');

        // Abort after first already started still resolves cleanly when first finishes
        firstController.abort(new Error('late abort'));
        releaseFirst();
        await expect(firstPromise).resolves.toBeInstanceOf(Response);
        expect(slowFetcher).toHaveBeenCalledTimes(1);
    });

    it('fast-checks raw HeadersInit shapes in hasAnyRawHeader without constructing Headers', async () => {
        const names = new Set([YOUDAO_GUEST_HEADER.toLowerCase(), MIRAI_GUEST_HEADER.toLowerCase()]);
        expect(hasAnyRawHeader(undefined, names)).toBe(false);
        expect(hasAnyRawHeader(new Headers({'Content-Type': 'text/plain'}), names)).toBe(false);
        expect(hasAnyRawHeader(new Headers({[YOUDAO_GUEST_HEADER]: 'g1'}), names)).toBe(true);
        expect(hasAnyRawHeader([['Content-Type', 'text/plain']], names)).toBe(false);
        expect(hasAnyRawHeader([[MIRAI_GUEST_HEADER.toUpperCase(), 'm1']], names)).toBe(true);
        expect(hasAnyRawHeader({'Content-Type': 'application/json'}, names)).toBe(false);
        expect(hasAnyRawHeader({[YOUDAO_GUEST_HEADER]: 'g1'}, names)).toBe(true);
        expect(readFreeGuestRequest(YOUDAO_URL, 'POST', new Headers())).toBeUndefined();
        const wrapped = createFreeGuestFetch(createRulesApi(), 'ext-domain', vi.fn(async () => new Response('ok')));
        await expect(wrapped(YOUDAO_URL, {headers: {[YOUDAO_GUEST_HEADER]: 'guest-1'}}))
            .rejects.toMatchObject({freeGuestUnavailable: true});
    });
});
