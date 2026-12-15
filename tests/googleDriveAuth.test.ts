import {afterEach, describe, expect, it, vi} from 'vitest';
import {createDriveAuth, DriveError, type DriveAuthPorts, type DriveSessionStorage} from '@/src/platform/google-drive/auth';
import {
    GOOGLE_DRIVE_DEFAULT_CLIENT_ID,
    GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID,
    GOOGLE_DRIVE_EXTENSION_ID,
    GOOGLE_DRIVE_SCOPES,
    GOOGLE_DRIVE_WEB_AUTH_REDIRECT_PATH,
    GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY,
} from '@/src/platform/google-drive/constants';

function fixture() {
    const ports: Omit<DriveAuthPorts, 'identity'> & {
        identity?: Required<Pick<NonNullable<DriveAuthPorts['identity']>, 'getAuthToken' | 'removeCachedAuthToken' | 'clearAllCachedAuthTokens'>>;
    } = {
        userAgent: () => 'Chrome/142.0.0.0',
        userAgentData: () => ({brands: [{brand: 'Chromium'}, {brand: 'Not A;Brand'}, {brand: 'Google Chrome'}], mobile: false}),
        identity: {getAuthToken: vi.fn(async () => ({token: 'fixture-access', grantedScopes: [...GOOGLE_DRIVE_SCOPES]})), removeCachedAuthToken: vi.fn(async () => undefined), clearAllCachedAuthTokens: vi.fn(async () => undefined)},
        runtime: {id: GOOGLE_DRIVE_EXTENSION_ID, getManifest: () => ({oauth2: {client_id: GOOGLE_DRIVE_DEFAULT_CLIENT_ID, scopes: [...GOOGLE_DRIVE_SCOPES]}})},
        fetch: vi.fn(async () => new Response(JSON.stringify({user: {permissionId: 'fixture-account', emailAddress: 'tester@fixture.invalid'}}))),
    };
    return {ports, auth: createDriveAuth(ports)};
}
afterEach(() => vi.useRealTimers());
describe('Chrome Google 身份边界', () => {
    it('账号响应失败时不等未读正文取消握手，并及时释放超时计时器', async () => {
        vi.useFakeTimers();
        const f = fixture(), cancel = vi.fn(() => new Promise<void>(() => {}));
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response(new ReadableStream({cancel}), {status: 403}));
        await expect(f.auth.open()).rejects.toMatchObject({status: 403});
        expect(cancel).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('只请求一项 Drive 权限并建立账号固定会话，令牌只出现在请求头和回调内', async () => {
        const f = fixture();
        expect(f.auth.availability()).toEqual({available: true, reason: ''});
        const session = await f.auth.open(true);
        expect(session.account).toEqual({id: 'drive:fixture-account', email: 'tester@fixture.invalid'});
        expect(f.ports.identity!.getAuthToken).toHaveBeenCalledWith({interactive: true, enableGranularPermissions: true, scopes: ['https://www.googleapis.com/auth/drive.appdata']});
        expect(f.ports.fetch).toHaveBeenCalledWith('https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)', expect.objectContaining({
            headers: {Authorization: 'Bearer fixture-access'},
            signal: expect.any(AbortSignal),
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
        }));
        expect(await session.request(async token => token)).toBe('fixture-access');
        expect(JSON.stringify(session)).not.toContain('fixture-access');
        await f.auth.disconnect();
        expect(f.ports.identity!.clearAllCachedAuthTokens).toHaveBeenCalledOnce();
    });
    it('未配置、浏览器不支持、扩展 ID 错误和范围不全均不能发起认证', async () => {
        for (const userAgent of ['Firefox/140.0', 'Chrome/142.0 Edg/142.0', 'Chrome/142.0 OPR/142.0', 'Chrome/157.0 Aside/1.0', 'Chrome/157.0 Ego/0.6', 'Chrome/157.0 EgoLite/0.6', 'Chrome/157.0 Vivaldi/7.0', 'Chrome/157.0 Android', 'Chrome/157.0 Mobile']) {
            const unsupported = fixture(); unsupported.ports.userAgent = () => userAgent;
            expect(unsupported.auth.availability().available).toBe(false);
            await expect(unsupported.auth.open(true)).rejects.toThrow('WebDAV 或本地备份');
            expect(unsupported.ports.identity!.getAuthToken).not.toHaveBeenCalled();
            expect(unsupported.ports.fetch).not.toHaveBeenCalled();
        }
        const f = fixture();
        f.ports.identity = undefined;
        expect(f.auth.availability().available).toBe(false);
        await expect(f.auth.open()).rejects.toThrow('Chrome');
        await f.auth.disconnect();
        const mismatch = fixture(); mismatch.ports.runtime.id = 'fixture-wrong-id';
        expect(mismatch.auth.availability().reason).toContain('ID');
        const unconfigured = fixture(); unconfigured.ports.runtime.getManifest = () => ({});
        expect(unconfigured.auth.availability().available).toBe(false);
        const emptyClient = fixture(); emptyClient.ports.runtime.getManifest = () => ({oauth2: {client_id: ''}});
        expect(emptyClient.auth.availability().available).toBe(false);
        const missingScopes = fixture(); missingScopes.ports.runtime.getManifest = () => ({oauth2: {client_id: 'fixture-custom-client'}});
        expect(missingScopes.auth.availability().reason).toContain('范围');
        const custom = fixture(); custom.ports.runtime.id = 'fixture-custom-id'; custom.ports.runtime.getManifest = () => ({oauth2: {client_id: 'fixture-custom-client', scopes: [...GOOGLE_DRIVE_SCOPES]}});
        expect(custom.auth.availability().available).toBe(true);
    });
    it('Chrome UA 和同名 API 不足以证明原生支持；缺少网页授权能力、未知或移动端品牌不会触发授权或请求', async () => {
        const data: ReturnType<DriveAuthPorts['userAgentData']>[] = [
            undefined, {brands: [], mobile: false},
            ...['Chromium', 'Aside', 'Ego', 'Ego Lite', 'Vivaldi', 'Brave', 'Google Chrome Canary-like'].map(brand => ({brands: [{brand: 'Not A;Brand'}, {brand}], mobile: false})),
            {brands: [{brand: 'Google Chrome'}], mobile: true},
        ];
        for (const browserData of data) {
            const f = fixture();
            f.ports.userAgentData = () => browserData;
            expect(f.auth.availability()).toMatchObject({available: false, reason: expect.stringContaining('桌面版 Chrome 及 Chromium 浏览器')});
            await expect(f.auth.open(true)).rejects.toThrow('WebDAV 或本地备份');
            expect(f.ports.identity!.getAuthToken).not.toHaveBeenCalled();
            expect(f.ports.fetch).not.toHaveBeenCalled();
        }
    });
    it('Google Chrome 品牌顺序和 GREASE 名称不影响已支持的桌面授权', async () => {
        const f = fixture();
        f.ports.userAgentData = () => ({brands: [{brand: 'Google Chrome'}, {brand: 'Not(A:Brand'}, {brand: 'Chromium'}], mobile: false});
        expect((await f.auth.open(true)).account.id).toBe('drive:fixture-account');
    });
    it('拒绝取消、空 token 和未授予 Drive 范围；旧邮箱授权不能代替 Drive，兼容 Chrome 未返回 grantedScopes', async () => {
        const f = fixture();
        vi.mocked(f.ports.identity!.getAuthToken!).mockRejectedValueOnce(new Error('fixture provider private error'));
        const failure = await f.auth.open(true).catch(error => error);
        expect(failure.message).toContain('Google 授权未完成');
        expect(failure.message).toContain('弹出的 Google 页面');
        expect(failure.message).toContain('WebDAV 或本地备份');
        expect(failure.message).not.toContain('fixture provider private error');
        expect(f.auth.availability().available).toBe(true);
        for (const result of [{}, undefined, null]) {
            vi.mocked(f.ports.identity!.getAuthToken!).mockResolvedValueOnce(result as {token?: string});
            await expect(f.auth.open()).rejects.toThrow('Google 授权未完成。请在弹出的 Google 页面');
        }
        vi.mocked(f.ports.identity!.getAuthToken).mockResolvedValueOnce({token: 'fixture-access', grantedScopes: []});
        await expect(f.auth.open()).rejects.toThrow('配置数据权限');
        expect(f.ports.fetch).not.toHaveBeenCalled();
        vi.mocked(f.ports.identity!.getAuthToken).mockResolvedValueOnce({token: 'fixture-access', grantedScopes: ['https://www.googleapis.com/auth/userinfo.email']});
        await expect(f.auth.open()).rejects.toThrow('配置数据权限');
        vi.mocked(f.ports.identity!.getAuthToken).mockResolvedValueOnce({token: 'fixture-access', grantedScopes: [GOOGLE_DRIVE_SCOPES[0]]});
        expect((await f.auth.open()).account.id).toBe('drive:fixture-account');
        vi.mocked(f.ports.identity!.getAuthToken).mockResolvedValueOnce({token: 'fixture-access', grantedScopes: [GOOGLE_DRIVE_SCOPES[0], 'email']});
        expect((await f.auth.open()).account.id).toBe('drive:fixture-account');
        vi.mocked(f.ports.identity!.getAuthToken).mockResolvedValueOnce({token: 'fixture-access', grantedScopes: ['email']});
        await expect(f.auth.open()).rejects.toThrow('配置数据权限');
        vi.mocked(f.ports.identity!.getAuthToken).mockResolvedValueOnce({token: 'fixture-access'});
        expect((await f.auth.open()).account.id).toBe('drive:fixture-account');
    });
    it('Drive 不返回邮箱时仍以 permissionId 绑定账号，不追加邮箱权限且邮箱变化不触发换账号', async () => {
        const f = fixture();
        for (const user of [{permissionId: 'fixture-account'}, {permissionId: 'fixture-account', emailAddress: 1}, {permissionId: 'fixture-account', emailAddress: ''}]) {
            vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response(JSON.stringify({user})));
            expect((await f.auth.open()).account).toEqual({id: 'drive:fixture-account', email: ''});
        }
        const session = await f.auth.open();
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response(JSON.stringify({user: {permissionId: 'fixture-account', emailAddress: 'changed@fixture.invalid'}})));
        const operation = vi.fn().mockRejectedValueOnce(new DriveError('expired', 401)).mockResolvedValueOnce('ok');
        expect(await session.request(operation)).toBe('ok');
        expect(f.ports.identity!.getAuthToken).toHaveBeenLastCalledWith(expect.objectContaining({scopes: ['https://www.googleapis.com/auth/drive.appdata']}));
    });
    it('401 刷新一次且不弹授权；刷新后账号变化则拒绝继续操作', async () => {
        const f = fixture();
        const session = await f.auth.open();
        const operation = vi.fn().mockRejectedValueOnce(new DriveError('expired', 401)).mockResolvedValueOnce('ok');
        expect(await session.request(operation)).toBe('ok');
        expect(operation).toHaveBeenCalledTimes(2);
        expect(f.ports.identity!.removeCachedAuthToken).toHaveBeenCalledWith({token: 'fixture-access'});
        expect(f.ports.identity!.getAuthToken).toHaveBeenLastCalledWith(expect.objectContaining({interactive: false}));
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response(JSON.stringify({user: {permissionId: 'fixture-other', emailAddress: 'tester@fixture.invalid'}})));
        await expect(session.request(async () => {throw new DriveError('expired', 401);})).rejects.toThrow('账号已切换');
        await expect(session.request(async () => {throw new Error('ordinary failure');})).rejects.toThrow('ordinary failure');
        await expect(session.request(async () => {throw new DriveError('forbidden', 403);})).rejects.toThrow('forbidden');
    });
    it('Drive 账号信息 401 也仅刷新一次；其他失败不触发循环并拒绝缺少账号 ID 的响应', async () => {
        const f = fixture();
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response('', {status: 401}));
        expect((await f.auth.open()).account.id).toBe('drive:fixture-account');
        expect(f.ports.identity!.removeCachedAuthToken).toHaveBeenCalledOnce();
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response('', {status: 403}));
        await expect(f.auth.open()).rejects.toThrow('403');
        vi.mocked(f.ports.fetch).mockRejectedValueOnce(new Error('fixture network private error'));
        await expect(f.auth.open()).rejects.toThrow('检查网络');
        for (const data of [null, 1, {}, {id: 'obsolete-oauth-id', email: 'tester@fixture.invalid'}, {user: null}, {user: 1}, {user: {}}, {user: {permissionId: 1}}, {user: {permissionId: ''}}]) {
            vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response(JSON.stringify(data)));
            await expect(f.auth.open()).rejects.toThrow('响应无效');
        }
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response('broken'));
        await expect(f.auth.open()).rejects.toThrow('检查网络');
        // 拒绝超大 Content-Length、超大流式正文（并主动取消流）与无正文 200 响应。
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response('{}', {headers: {'content-length': '65536'}}));
        await expect(f.auth.open()).rejects.toThrow('响应无效');
        const cancelOversized = vi.fn(async () => undefined);
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(16_384));
                controller.enqueue(new Uint8Array(16_385));
            },
            cancel: cancelOversized,
        })));
        await expect(f.auth.open()).rejects.toThrow('响应无效');
        expect(cancelOversized).toHaveBeenCalledOnce();
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response(null, {status: 200}));
        await expect(f.auth.open()).rejects.toThrow('响应无效');
    });
    it('账号请求超时会中止并返回固定错误', async () => {
        const f = fixture();
        vi.useFakeTimers();
        vi.mocked(f.ports.fetch).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('timeout')))));
        const request = f.auth.open().catch(error => error);
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await request).message).toContain('检查网络');
    });
});

describe('cancellable identity ownership', () => {
    it('returns on cancellation, blocks new authorization until late token cleanup, then opens a fresh session', async () => {
        const f=fixture(); let release!: (value:{token:string})=>void;
        vi.mocked(f.ports.identity!.getAuthToken).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
        const controller=new AbortController();
        const first=f.auth.open(true, controller.signal).catch(error=>error);
        await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
        controller.abort();
        const settled=await Promise.race([first.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),100))]);
        expect(settled).toBe(true);
        await expect(f.auth.open(true)).rejects.toThrow('授权');
        expect(f.ports.identity!.getAuthToken).toHaveBeenCalledOnce();
        expect(f.ports.fetch).not.toHaveBeenCalled();
        release({token:'late-old-token'});
        await vi.waitFor(()=>expect(f.ports.identity!.removeCachedAuthToken).toHaveBeenCalledWith({token:'late-old-token'}));
        const fresh=await f.auth.open(true);
        expect(fresh.account.id).toBe('drive:fixture-account');
        expect(await fresh.request(async token=>token)).toBe('fixture-access');
    });
});

it('quarantines a cancelled identity synchronously, even before the cancelled caller resumes', async () => {
    const f=fixture();let release!: (value:{token:string})=>void;
    vi.mocked(f.ports.identity!.getAuthToken).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
    const controller=new AbortController();const first=f.auth.open(true,controller.signal).catch(error=>error);
    await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
    controller.abort();const second=f.auth.open(true).catch(error=>error);
    expect((await second).message).toContain('上次 Google 授权');
    expect(f.ports.identity!.getAuthToken).toHaveBeenCalledOnce();
    release({token:'late-same-turn'});await first;
    await vi.waitFor(()=>expect(f.ports.identity!.removeCachedAuthToken).toHaveBeenCalledWith({token:'late-same-turn'}));
});

it('keeps late-token cleanup failure closed until a successful cache cleanup', async () => {
    const f=fixture();let release!: (value:{token:string})=>void;
    vi.mocked(f.ports.identity!.getAuthToken).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
    vi.mocked(f.ports.identity!.removeCachedAuthToken).mockRejectedValueOnce(new Error('private failure'));
    const controller=new AbortController();const old=f.auth.open(true,controller.signal).catch(error=>error);
    await vi.waitFor(()=>expect(release).toBeTypeOf('function'));controller.abort();await old;release({token:'late-sensitive-token'});
    await vi.waitFor(()=>expect(f.ports.identity!.removeCachedAuthToken).toHaveBeenCalledOnce());
    await expect(f.auth.open(true)).rejects.toThrow('上次 Google 授权');
    vi.mocked(f.ports.identity!.clearAllCachedAuthTokens).mockRejectedValueOnce(new Error('cleanup failed'));
    await expect(f.auth.disconnect()).rejects.toThrow();
    await expect(f.auth.open(true)).rejects.toThrow('上次 Google 授权');
    await f.auth.disconnect();
    expect((await f.auth.open(true)).account.id).toBe('drive:fixture-account');
});

it('releases a rejected late identity without attempting token cleanup', async () => {
    const f=fixture();let reject!: (error:Error)=>void;
    vi.mocked(f.ports.identity!.getAuthToken).mockImplementationOnce(()=>new Promise((_resolve,fail)=>{reject=fail;}));
    const controller=new AbortController();const old=f.auth.open(true,controller.signal).catch(error=>error);
    await vi.waitFor(()=>expect(reject).toBeTypeOf('function'));controller.abort();await old;reject(new Error('fixture identity cancelled'));
    await vi.waitFor(async()=>expect((await f.auth.open(true)).account.id).toBe('drive:fixture-account'));
    expect(f.ports.identity!.removeCachedAuthToken).not.toHaveBeenCalled();
});

it.each([{}, undefined])('取消后迟到的空授权 %j 不阻断后续重试，提前清理缓存仍须等待原请求结束', async result => {
    const f = fixture();
    let release!: (value: {token?: string}) => void;
    vi.mocked(f.ports.identity!.getAuthToken).mockImplementationOnce(() => new Promise(resolve => {release = resolve;}));
    const controller = new AbortController();
    const old = f.auth.open(true, controller.signal).catch(error => error);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    controller.abort();
    await old;
    await f.auth.disconnect();
    await expect(f.auth.open(true)).rejects.toThrow('上次 Google 授权');
    release(result as {token?: string});
    await vi.waitFor(async () => expect((await f.auth.open(true)).account.id).toBe('drive:fixture-account'));
    expect(f.ports.identity!.removeCachedAuthToken).not.toHaveBeenCalled();
});

it.each(['account', 'request'] as const)('quarantines a cancelled %s 401 token eviction until it settles', async stage => {
    const f=fixture();const controller=new AbortController();let release!:()=>void;
    if(stage==='account') vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response('',{status:401}));
    const session=stage==='request'?await f.auth.open():undefined;
    vi.mocked(f.ports.identity!.removeCachedAuthToken).mockImplementationOnce(()=>new Promise<void>(resolve=>{release=resolve;}));
    const old=(session ? session.request(async()=>{throw new DriveError('expired',401);},controller.signal) : f.auth.open(true,controller.signal)).catch(error=>error);
    await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
    controller.abort();
    const second=f.auth.open(true).catch(error=>error);
    expect((await second).message).toContain('上次 Google 授权');
    release();expect(await old).toMatchObject({name:'AbortError'});
    await vi.waitFor(async()=>expect((await f.auth.open()).account.id).toBe('drive:fixture-account'));
});

it('cancels a suspended account lookup without allowing its late 401 to refresh the token', async () => {
    const f=fixture();const controller=new AbortController();let release!: (response:Response)=>void;
    vi.mocked(f.ports.fetch).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
    const old=f.auth.open(true,controller.signal).catch(error=>error);
    await vi.waitFor(()=>expect(release).toBeTypeOf('function'));controller.abort();
    expect(await old).toMatchObject({name:'AbortError'});
    const fresh=await f.auth.open(true);
    release(new Response('',{status:401}));await new Promise(resolve=>setTimeout(resolve,0));
    expect(f.ports.identity!.getAuthToken).toHaveBeenCalledTimes(2);
    expect(f.ports.identity!.removeCachedAuthToken).not.toHaveBeenCalled();
    expect(await fresh.request(async token=>token)).toBe('fixture-access');
});

it('keeps the authorization gate closed after a cancelled token eviction rejects', async () => {
    const f=fixture();const controller=new AbortController();const session=await f.auth.open();let reject!: (error:Error)=>void;
    vi.mocked(f.ports.identity!.removeCachedAuthToken).mockImplementationOnce(()=>new Promise((_resolve,fail)=>{reject=fail;}));
    const old=session.request(async()=>{throw new DriveError('expired',401);},controller.signal).catch(error=>error);
    await vi.waitFor(()=>expect(reject).toBeTypeOf('function'));controller.abort();
    expect(await old).toMatchObject({name:'AbortError'});reject(new Error('private eviction error'));
    await vi.waitFor(async()=>expect((await f.auth.open().catch(error=>error)).message).toContain('上次 Google 授权'));
    await f.auth.disconnect();expect((await f.auth.open()).account.id).toBe('drive:fixture-account');
});

it('waits for all independently abandoned identity requests before reopening', async () => {
    const f=fixture();const releases:Array<(value:{token:string})=>void>=[];
    vi.mocked(f.ports.identity!.getAuthToken).mockImplementation(()=>new Promise(resolve=>{releases.push(resolve);}));
    const a=new AbortController(),b=new AbortController();
    const oldA=f.auth.open(true,a.signal).catch(error=>error),oldB=f.auth.open(true,b.signal).catch(error=>error);
    await vi.waitFor(()=>expect(releases).toHaveLength(2));a.abort();b.abort();await Promise.all([oldA,oldB]);
    releases[0]({token:'late-a'});await vi.waitFor(()=>expect(f.ports.identity!.removeCachedAuthToken).toHaveBeenCalledWith({token:'late-a'}));
    await expect(f.auth.open()).rejects.toThrow('上次 Google 授权');
    releases[1]({token:'late-b'});await vi.waitFor(()=>expect(f.ports.identity!.removeCachedAuthToken).toHaveBeenCalledWith({token:'late-b'}));
    vi.mocked(f.ports.identity!.getAuthToken).mockResolvedValue({token:'fresh'});
    await vi.waitFor(async()=>expect((await f.auth.open()).account.id).toBe('drive:fixture-account'));
});

it('clears the token when cancellation falls between identity resolution and caller continuation', async () => {
    const f=fixture();const controller=new AbortController();let release!: (value:{token:string})=>void;
    vi.mocked(f.ports.identity!.getAuthToken).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
    const old=f.auth.open(true,controller.signal).catch(error=>error);
    await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
    release({token:'late-between-microtasks'});queueMicrotask(()=>controller.abort());
    expect(await old).toMatchObject({name:'AbortError'});
    await vi.waitFor(()=>expect(f.ports.identity!.removeCachedAuthToken).toHaveBeenCalledWith({token:'late-between-microtasks'}));
    expect(f.ports.fetch).not.toHaveBeenCalled();
});

it('consumes an account fetch that synchronously cancels the caller', async () => {
    const f=fixture();const controller=new AbortController();
    vi.mocked(f.ports.fetch).mockImplementationOnce(()=>{controller.abort();return Promise.reject(new Error('late network failure'));});
    await expect(f.auth.open(true,controller.signal)).rejects.toMatchObject({name:'AbortError'});
});

it('does not refresh after cancellation around a completed 401 eviction', async () => {
    for (let turns=0;turns<7;turns++) {
        const f=fixture();const controller=new AbortController();const session=await f.auth.open();let release!:()=>void;
        vi.mocked(f.ports.identity!.removeCachedAuthToken).mockImplementationOnce(()=>new Promise<void>(resolve=>{release=resolve;}));
        const operation=vi.fn().mockRejectedValueOnce(new DriveError('expired',401)).mockResolvedValue('ok');
        const old=session.request(operation,controller.signal).catch(error=>error);
        await vi.waitFor(()=>expect(release).toBeTypeOf('function'));release();
        for(let i=0;i<turns;i++) await Promise.resolve();
        controller.abort();const result=await old;
        if(result==='ok') expect(operation).toHaveBeenCalledTimes(2);
        else {expect(result).toMatchObject({name:'AbortError'});expect(operation).toHaveBeenCalledOnce();}
    }
});

function createMemorySessionStorage() {
    const store = new Map<string, unknown>();
    const storage: DriveSessionStorage = {
        get: vi.fn(async (key: string) => (store.has(key) ? {[key]: store.get(key)} : {})),
        set: vi.fn(async (items: Record<string, unknown>) => {for (const [k, v] of Object.entries(items)) store.set(k, v);}),
        remove: vi.fn(async (key: string) => {store.delete(key);}),
    };
    return {store, storage};
}

function webFixture(overrides?: {
    userAgent?: string;
    brands?: readonly {brand: string}[];
    mobile?: boolean;
    webClientId?: string;
    redirectUri?: string;
    withSessionStorage?: boolean;
    now?: () => number;
}) {
    const session = overrides?.withSessionStorage === false ? undefined : createMemorySessionStorage();
    const redirectUri = overrides?.redirectUri ?? `https://${GOOGLE_DRIVE_EXTENSION_ID}.chromiumapp.org/${GOOGLE_DRIVE_WEB_AUTH_REDIRECT_PATH}`;
    const launchWebAuthFlow = vi.fn<(details: {url: string; interactive: boolean}) => Promise<string | undefined>>(async ({url}) => {
        const parsed = new URL(url);
        const state = parsed.searchParams.get('state') ?? '';
        const target = parsed.searchParams.get('redirect_uri') ?? redirectUri;
        return `${target}#state=${encodeURIComponent(state)}&access_token=web-access-token&token_type=Bearer&expires_in=3600&scope=${encodeURIComponent(GOOGLE_DRIVE_SCOPES[0])}`;
    });
    const getRedirectURL = vi.fn((path?: string) => (overrides?.redirectUri ?? `https://${GOOGLE_DRIVE_EXTENSION_ID}.chromiumapp.org/${path ?? ''}`));
    const getAuthToken = vi.fn(async () => ({token: 'native-should-not-run', grantedScopes: [...GOOGLE_DRIVE_SCOPES]}));
    const clearAllCachedAuthTokens = vi.fn(async () => {throw new Error('unsupported native cache clear');});
    const ports: DriveAuthPorts = {
        userAgent: () => overrides?.userAgent ?? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
        userAgentData: () => ({brands: overrides?.brands ?? [{brand: 'Chromium'}, {brand: 'Not A;Brand'}], mobile: overrides?.mobile ?? false}),
        identity: {getAuthToken, clearAllCachedAuthTokens, launchWebAuthFlow, getRedirectURL},
        runtime: {id: GOOGLE_DRIVE_EXTENSION_ID, getManifest: () => ({oauth2: {client_id: GOOGLE_DRIVE_DEFAULT_CLIENT_ID, scopes: [...GOOGLE_DRIVE_SCOPES]}})},
        fetch: vi.fn(async () => new Response(JSON.stringify({user: {permissionId: 'dia-account', emailAddress: 'dia@fixture.invalid'}}))),
        ...(overrides?.webClientId !== undefined ? {webClientId: overrides.webClientId} : {}),
        ...(session ? {sessionStorage: session.storage} : {}),
        ...(overrides?.now ? {now: overrides.now} : {}),
    };
    return {ports, session, launchWebAuthFlow, getRedirectURL, getAuthToken, clearAllCachedAuthTokens, auth: createDriveAuth(ports)};
}

describe('Dia 及桌面 Chromium Web OAuth 授权通道', () => {
    it('Dia 与常见桌面 Chromium 浏览器改走 launchWebAuthFlow，共享同项目客户端且绝不调用 getAuthToken 或 clearAllCachedAuthTokens', async () => {
        const browsers = [
            {userAgent: 'Chrome/142.0.0.0', brands: [{brand: 'Chromium'}, {brand: 'Not A;Brand'}]}, // Dia
            {userAgent: 'Chrome/142.0.0.0 Edg/142.0.0.0', brands: [{brand: 'Microsoft Edge'}, {brand: 'Chromium'}]},
            {userAgent: 'Chrome/142.0.0.0 Vivaldi/7.0', brands: [{brand: 'Chromium'}]},
            {userAgent: 'Chrome/142.0.0.0 OPR/114.0', brands: [{brand: 'Opera'}, {brand: 'Chromium'}]},
            {userAgent: 'Chrome/157.0.0.0 Aside/1.0', brands: [{brand: 'Aside'}, {brand: 'Chromium'}]},
            {userAgent: 'Chrome/157.0.0.0 EgoLite/0.6', brands: [{brand: 'Ego Lite'}, {brand: 'Chromium'}]},
        ];
        for (const browser of browsers) {
            const f = webFixture(browser);
            expect(f.auth.availability()).toEqual({available: true, reason: ''});
            const session = await f.auth.open(true);
            expect(session.account).toEqual({id: 'drive:dia-account', email: 'dia@fixture.invalid'});
            expect(f.getAuthToken).not.toHaveBeenCalled();
            expect(f.launchWebAuthFlow).toHaveBeenCalledOnce();
            const launched = new URL(f.launchWebAuthFlow.mock.calls[0]![0].url);
            expect(launched.origin + launched.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
            expect(launched.searchParams.get('client_id')).toBe(GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID);
            expect(launched.searchParams.get('redirect_uri')).toBe(`https://${GOOGLE_DRIVE_EXTENSION_ID}.chromiumapp.org/${GOOGLE_DRIVE_WEB_AUTH_REDIRECT_PATH}`);
            expect(launched.searchParams.get('response_type')).toBe('token');
            expect(launched.searchParams.get('scope')).toBe(GOOGLE_DRIVE_SCOPES[0]);
            expect(launched.searchParams.get('prompt')).toBe('select_account');
            expect(launched.searchParams.get('state')).toMatch(/^[0-9a-f]{32}$/u);
            expect(f.launchWebAuthFlow.mock.calls[0]![0].interactive).toBe(true);
            expect(await session.request(async token => token)).toBe('web-access-token');
            expect(JSON.stringify(session)).not.toContain('web-access-token');
            // 同步结束后清理内存与会话令牌，绝不调用 Chrome 专有 clearAllCachedAuthTokens。
            await f.auth.disconnect();
            expect(f.clearAllCachedAuthTokens).not.toHaveBeenCalled();
            expect(f.session!.store.has(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY)).toBe(false);
        }
    });

    it('校验扩展 ID、重定向 URI、自定义 Web 客户端与缺失范围边界', () => {
        const mismatch = webFixture();
        mismatch.ports.runtime.id = 'wrong-extension-id';
        expect(mismatch.auth.availability().available).toBe(false);
        expect(mismatch.auth.availability().reason).toContain('ID');

        const customDev = webFixture({webClientId: 'custom-dev-web-client.apps.googleusercontent.com'});
        customDev.ports.runtime.id = 'custom-dev-extension-id';
        expect(customDev.auth.availability()).toEqual({available: true, reason: ''});

        const emptyWebClient = webFixture({webClientId: '   '});
        expect(emptyWebClient.auth.availability().available).toBe(false);

        const missingScopes = webFixture();
        missingScopes.ports.runtime.getManifest = () => ({oauth2: {client_id: GOOGLE_DRIVE_DEFAULT_CLIENT_ID, scopes: []}});
        expect(missingScopes.auth.availability().reason).toContain('范围');

        const badRedirect = webFixture({redirectUri: 'http://insecure.example/google-drive'});
        expect(badRedirect.auth.availability().available).toBe(false);

        const malformedRedirect = webFixture({redirectUri: 'not-a-valid-url'});
        expect(malformedRedirect.auth.availability().available).toBe(false);

        const throwingRedirect = webFixture();
        throwingRedirect.getRedirectURL.mockImplementationOnce(() => {throw new Error('redirect unavailable');});
        expect(throwingRedirect.auth.availability().available).toBe(false);

        const mobile = webFixture({mobile: true});
        expect(mobile.auth.availability().available).toBe(false);
    });

    it('后台休眠重启后 commit(open(false)) 从 browser.storage.session 复用未过期令牌，不重复弹窗；过期或损坏条目自动清除', async () => {
        let clock = 1_000_000;
        const first = webFixture({now: () => clock});
        await first.auth.open(true);
        expect(first.launchWebAuthFlow).toHaveBeenCalledOnce();
        expect(first.session!.store.has(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY)).toBe(true);

        // 模拟 MV3 Service Worker 重启后的全新 auth 实例，共享同一份 sessionStorage。
        const restarted = createDriveAuth({
            ...first.ports,
            now: () => clock + 60_000,
        });
        const resumed = await restarted.open(false);
        expect(resumed.account.id).toBe('drive:dia-account');
        expect(first.launchWebAuthFlow).toHaveBeenCalledOnce();

        // 内存缓存过期后触发静默刷新。
        clock += 4_000_000;
        const refreshed = await restarted.open(false);
        expect(refreshed.account.id).toBe('drive:dia-account');
        expect(first.launchWebAuthFlow).toHaveBeenCalledTimes(2);
        expect(first.launchWebAuthFlow.mock.calls[1]![0].interactive).toBe(false);
        expect(new URL(first.launchWebAuthFlow.mock.calls[1]![0].url).searchParams.get('prompt')).toBe('none');

        // 仅内存无 sessionStorage 时，无缓存先走静默授权，随后复用内存缓存并完成 disconnect。
        const memoryOnly = webFixture({withSessionStorage: false, now: () => clock});
        await memoryOnly.auth.open(false);
        expect(memoryOnly.launchWebAuthFlow).toHaveBeenCalledOnce();
        await memoryOnly.auth.open(false);
        expect(memoryOnly.launchWebAuthFlow).toHaveBeenCalledOnce();
        await memoryOnly.auth.disconnect();

        // 损坏与过期的 sessionStorage 条目会被忽略并清理。
        for (const broken of ['bad-string', {token: '', expiresAt: clock + 10_000}, {token: 'old', expiresAt: clock - 1}]) {
            const f = webFixture({now: () => clock});
            f.session!.store.set(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY, broken);
            await f.auth.open(false);
            expect(f.session!.storage.remove).toHaveBeenCalledWith(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY);
            expect(f.launchWebAuthFlow).toHaveBeenCalledOnce();
        }

        // sessionStorage 读取或写入抛错时安全降级为内存模式，不阻断同步。
        const flaky = webFixture({now: () => clock});
        vi.mocked(flaky.session!.storage.get).mockRejectedValueOnce(new Error('session read error'));
        vi.mocked(flaky.session!.storage.set).mockRejectedValueOnce(new Error('session write error'));
        expect((await flaky.auth.open(false)).account.id).toBe('drive:dia-account');
        expect(flaky.launchWebAuthFlow).toHaveBeenCalledOnce();
    });

    it('严格校验重定向来源、路径、state 防重放、错误响应、token 类型、Drive 范围与 expires_in 边界', async () => {
        const cases: Array<{build: (state: string, redirectUri: string) => string | undefined; expectError: string}> = [
            {build: () => undefined, expectError: 'Google 授权未完成'},
            {build: () => 'not a url', expectError: 'Google 授权未完成'},
            {build: (_state, uri) => uri, expectError: 'Google 授权未完成'},
            {build: (state) => `https://evil.example/google-drive#state=${state}&access_token=tok`, expectError: 'Google 授权未完成'},
            {build: (state) => `https://${GOOGLE_DRIVE_EXTENSION_ID}.chromiumapp.org/other#state=${state}&access_token=tok`, expectError: 'Google 授权未完成'},
            {build: (_state, uri) => `${uri}#state=wrong-state&access_token=tok`, expectError: 'Google 授权未完成'},
            {build: (state, uri) => `${uri}#state=${state}&error=access_denied`, expectError: 'Google 授权未完成'},
            {build: (state, uri) => `${uri}?error=interaction_required#state=${state}&access_token=tok`, expectError: 'Google 授权未完成'},
            {build: (state, uri) => `${uri}#state=${state}`, expectError: 'Google 授权未完成'},
            {build: (state, uri) => `${uri}#state=${state}&access_token=tok&token_type=MAC`, expectError: 'Google 授权未完成'},
            {build: (state, uri) => `${uri}#state=${state}&access_token=tok&scope=https://www.googleapis.com/auth/userinfo.email`, expectError: '配置数据权限'},
            {build: (state, uri) => `${uri}#state=${state}&access_token=tok`, expectError: '配置数据权限'},
            {build: (state, uri) => `${uri}#state=${state}&access_token=tok&scope=`, expectError: '配置数据权限'},
        ];
        for (const testCase of cases) {
            const f = webFixture();
            f.launchWebAuthFlow.mockImplementationOnce(async ({url}) => {
                const parsed = new URL(url);
                return testCase.build(parsed.searchParams.get('state')!, parsed.searchParams.get('redirect_uri')!);
            });
            await expect(f.auth.open(true)).rejects.toThrow(testCase.expectError);
        }

        // launchWebAuthFlow 抛错不泄露底层异常文本。
        const rejected = webFixture();
        rejected.launchWebAuthFlow.mockRejectedValueOnce(new Error('raw chromium popup error'));
        const err = await rejected.auth.open(true).catch(e => e);
        expect(err.message).toContain('Google 授权未完成');
        expect(err.message).not.toContain('raw chromium popup error');

        // 非法/缺失 expires_in 在 scope 齐全时仍兼容并采用默认有效期。
        const compat = webFixture({now: () => 50_000});
        compat.launchWebAuthFlow.mockImplementationOnce(async ({url}) => {
            const parsed = new URL(url);
            return `${parsed.searchParams.get('redirect_uri')}#state=${parsed.searchParams.get('state')}&access_token=compat-tok&scope=${encodeURIComponent(GOOGLE_DRIVE_SCOPES[0])}&expires_in=invalid`;
        });
        expect((await compat.auth.open(true)).account.id).toBe('drive:dia-account');
        expect(compat.session!.store.get(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY)).toEqual({token: 'compat-tok', expiresAt: 50_000 + 3_540_000});
    });

    it('Web 授权 401 时驱逐旧令牌并静默刷新一次；刷新后账号变化立即丢弃新令牌不留缓存', async () => {
        const f = webFixture();
        let tokenSeq = 0;
        f.launchWebAuthFlow.mockImplementation(async ({url}) => {
            tokenSeq++;
            const parsed = new URL(url);
            return `${parsed.searchParams.get('redirect_uri')}#state=${parsed.searchParams.get('state')}&access_token=web-token-${tokenSeq}&token_type=Bearer&expires_in=3600&scope=${encodeURIComponent(GOOGLE_DRIVE_SCOPES[0])}`;
        });
        const session = await f.auth.open(true);
        const op = vi.fn().mockRejectedValueOnce(new DriveError('expired', 401)).mockResolvedValueOnce('synced');
        expect(await session.request(op)).toBe('synced');
        expect(op).toHaveBeenNthCalledWith(1, 'web-token-1');
        expect(op).toHaveBeenNthCalledWith(2, 'web-token-2');
        expect(f.session!.storage.remove).toHaveBeenCalledWith(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY);

        // 刷新后账号变为其他账号，拒绝继续且新令牌被立即清理；清理异常不掩盖账号切换错误。
        vi.mocked(f.ports.fetch).mockResolvedValueOnce(new Response(JSON.stringify({user: {permissionId: 'other-account', emailAddress: 'other@fixture.invalid'}})));
        await expect(session.request(async () => {throw new DriveError('expired', 401);})).rejects.toThrow('账号已切换');
        expect(f.session!.store.has(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY)).toBe(false);

        // 并发 401 驱逐旧令牌时不覆盖已刷新的新令牌，且账号校验失败时清理抛错仍抛出原始错误。
        const f2 = webFixture();
        let seq2 = 0;
        f2.launchWebAuthFlow.mockImplementation(async ({url}) => {
            seq2++;
            const parsed = new URL(url);
            return `${parsed.searchParams.get('redirect_uri')}#state=${parsed.searchParams.get('state')}&access_token=concurrent-tok-${seq2}&token_type=Bearer&expires_in=3600&scope=${encodeURIComponent(GOOGLE_DRIVE_SCOPES[0])}`;
        });
        const s2 = await f2.auth.open(true);
        let releaseFirst!: () => void;
        const firstPending = s2.request(async tok => {
            if (tok === 'concurrent-tok-1') {
                await new Promise<void>(resolve => {releaseFirst = resolve;});
                throw new DriveError('expired', 401);
            }
            return tok;
        });
        await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
        expect(await s2.request(async tok => {if (tok === 'concurrent-tok-1') throw new DriveError('expired', 401); return tok;})).toBe('concurrent-tok-2');
        releaseFirst();
        expect(await firstPending).toBe('concurrent-tok-2');
        expect((f2.session!.store.get(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY) as {token: string} | undefined)?.token).toBe('concurrent-tok-2');

        vi.mocked(f2.ports.fetch).mockResolvedValueOnce(new Response(JSON.stringify({user: {permissionId: 'other-account'}})));
        vi.mocked(f2.session!.storage.remove).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('remove error'));
        await expect(s2.request(async () => {throw new DriveError('expired', 401);})).rejects.toThrow('账号已切换');

        // open() 获取 Web 令牌后账号查询失败（403 或 401 重试仍失败），不保留未核验会话令牌。
        const f3 = webFixture();
        vi.mocked(f3.ports.fetch).mockResolvedValueOnce(new Response('', {status: 403}));
        await expect(f3.auth.open(true)).rejects.toThrow('403');
        expect(f3.session!.store.has(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY)).toBe(false);

        vi.mocked(f3.ports.fetch).mockResolvedValueOnce(new Response('', {status: 401})).mockResolvedValueOnce(new Response('', {status: 403}));
        await expect(f3.auth.open(true)).rejects.toThrow('403');
        expect(f3.session!.store.has(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY)).toBe(false);
    });

    it('Web 授权取消时隔离未关闭的登录弹窗并丢弃迟到令牌；写入期间中止也会清理并恢复正常', async () => {
        const f = webFixture();
        let release!: (value: string | undefined) => void;
        let capturedUrl = '';
        f.launchWebAuthFlow.mockImplementationOnce(({url}) => {
            capturedUrl = url;
            return new Promise(resolve => {release = resolve;});
        });
        const controller = new AbortController();
        const first = f.auth.open(true, controller.signal).catch(error => error);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        controller.abort();
        expect(await first).toMatchObject({name: 'AbortError'});
        await expect(f.auth.open(true)).rejects.toThrow('上次 Google 授权');

        // 迟到的回调返回有效重定向也不写入缓存，且释放隔离锁。
        const parsed = new URL(capturedUrl);
        release(`${parsed.searchParams.get('redirect_uri')}#state=${parsed.searchParams.get('state')}&access_token=late-web-token&token_type=Bearer&expires_in=3600`);
        await vi.waitFor(async () => expect((await f.auth.open(true)).account.id).toBe('drive:dia-account'));

        // 迟到回调返回空值（undefined）也不阻断后续重试。
        const fEmpty = webFixture();
        let releaseEmpty!: (value: string | undefined) => void;
        fEmpty.launchWebAuthFlow.mockImplementationOnce(() => new Promise(resolve => {releaseEmpty = resolve;}));
        const cEmpty = new AbortController();
        const oldEmpty = fEmpty.auth.open(true, cEmpty.signal).catch(e => e);
        await vi.waitFor(() => expect(releaseEmpty).toBeTypeOf('function'));
        cEmpty.abort();
        await oldEmpty;
        releaseEmpty(undefined);
        await vi.waitFor(async () => expect((await fEmpty.auth.open(true)).account.id).toBe('drive:dia-account'));

        // 迟到回调返回空值或抛错也不阻断后续重试。
        const f2 = webFixture();
        let rejectFlow!: (error: Error) => void;
        f2.launchWebAuthFlow.mockImplementationOnce(() => new Promise((_resolve, reject) => {rejectFlow = reject;}));
        const c2 = new AbortController();
        const old2 = f2.auth.open(true, c2.signal).catch(e => e);
        await vi.waitFor(() => expect(rejectFlow).toBeTypeOf('function'));
        c2.abort();
        await old2;
        rejectFlow(new Error('popup closed'));
        await vi.waitFor(async () => expect((await f2.auth.open(true)).account.id).toBe('drive:dia-account'));

        // 写入 sessionStorage 期间恰好中止，立即清理刚写入的令牌；若清理失败则保持门禁直到 disconnect 成功。
        const f3 = webFixture();
        const c3 = new AbortController();
        vi.mocked(f3.session!.storage.set).mockImplementationOnce(async () => {c3.abort();});
        vi.mocked(f3.session!.storage.remove).mockRejectedValueOnce(new Error('remove failed'));
        await expect(f3.auth.open(true, c3.signal)).rejects.toMatchObject({name: 'AbortError'});
        await expect(f3.auth.open(true)).rejects.toThrow('上次 Google 授权');
        await f3.auth.disconnect();
        expect((await f3.auth.open(true)).account.id).toBe('drive:dia-account');
    });
});
