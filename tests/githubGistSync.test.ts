import {beforeEach, describe, expect, it, vi} from 'vitest';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {toDriveSyncConfig} from '@/src/core/config/driveSync';
import {GOOGLE_DRIVE_APPLICATION_PASSPHRASE} from '@/src/platform/google-drive/constants';
import {createGitHubGistConnectionStore} from '@/src/platform/github-gist/connection';
import type {createGitHubGistApi} from '@/src/platform/github-gist/api';
import {GITHUB_GIST_MESSAGE_TYPE, GitHubGistError} from '@/src/platform/github-gist/constants';
import {createGitHubGistSync, type GitHubGistSyncPorts} from '@/src/services/config/githubGistSync';
import {createCloudPassphraseStore} from '@/src/services/config/cloudPassphraseStore';
import {cloudAutoSyncAlarmName, cloudAutoSyncStateKey, createCloudAutoSync} from '@/src/services/config/cloudAutoSync';
import {createGitHubGistSyncHandler, createGitHubGistSyncRuntime} from '@/src/app/background/githubGistSyncRuntime';
import {githubGistSyncClient} from '@/src/services/config/githubGistSyncClient';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import type {ConfigMutationCoordinator} from '@/src/app/background/handlers/configPersistence';
import type {CloudSyncRemote} from '@/src/core/config/cloudSync';

const {
    mockBrowser,
    mockPrepareHydratedConfigForExport,
    mockSaveConfig,
    mockPrepareConfigForImport,
    mockConfigStorage,
} = vi.hoisted(() => {
    const records = new Map<string, unknown>();
    return {
        mockBrowser: {
            runtime: {
                id: 'ext-id',
                getURL: vi.fn((p: string) => `chrome-extension://ext-id/${p}`),
                sendMessage: vi.fn(),
            },
            storage: {
                session: undefined as unknown,
            },
            alarms: {
                onAlarm: {addListener: vi.fn()},
                get: vi.fn(async () => undefined),
                create: vi.fn(async () => undefined),
                clear: vi.fn(async () => true),
            },
            tabs: {
                onRemoved: {addListener: vi.fn()},
                onUpdated: {addListener: vi.fn()},
            },
        },
        mockPrepareHydratedConfigForExport: vi.fn(async () => ({from: 'auto', to: 'zh-Hans'})),
        mockSaveConfig: vi.fn(async () => undefined),
        mockPrepareConfigForImport: vi.fn((value: Record<string, unknown>) => ({...value, uiLanguageSetupCompleted: false})),
        mockConfigStorage: {
            getItem: vi.fn(async <T>(key: string) => (records.get(key) ?? null) as T | null),
            setItem: vi.fn(async (key: string, value: unknown) => {records.set(key, value);}),
            removeItem: vi.fn(async (key: string) => {records.delete(key);}),
            records,
        },
    };
});

vi.mock('webextension-polyfill', () => ({default: mockBrowser}));
(globalThis as unknown as {browser: typeof mockBrowser}).browser = mockBrowser;

vi.mock('@/src/services/config/store', () => ({
    config: {uiLanguageSetupCompleted: true},
    configReady: Promise.resolve(),
    prepareHydratedConfigForExport: mockPrepareHydratedConfigForExport,
    saveConfig: mockSaveConfig,
}));
vi.mock('@/src/core/config/transfer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/core/config/transfer')>();
    return {
        ...actual,
        prepareConfigForImport: mockPrepareConfigForImport,
    };
});
vi.mock('@/src/platform/storage/configStorageRuntime', () => ({
    configStorage: mockConfigStorage,
}));
vi.mock('@/src/platform/storage/personalCorrectionRepository', () => ({
    PersonalCorrectionRepository: class {
        listAll = vi.fn(async () => []);
        importMerged = vi.fn(async () => undefined);
    },
}));
vi.mock('@/src/features/vocabulary/repository', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/features/vocabulary/repository')>();
    return {
        ...actual,
        vocabularyBook: {
            listAll: vi.fn(async () => []),
            importEntries: vi.fn(async () => undefined),
        },
    };
});
vi.mock('@/src/features/vocabulary/materialRepository', () => ({
    MaterialRepository: class {
        listAll = vi.fn(async () => []);
        importMaterials = vi.fn(async () => undefined);
    },
}));

const PAT = 'ghp_fixture0123456789abcdef0';
const GIST_ID = '0123456789abcdef0123456789abcdef';
const CUSTOM_KEY = 'Strong-Gist-Passphrase-2026!';
const CUSTOM_OPTS = {keyMode: 'custom' as const};
const makeConfig = (patch: Record<string, unknown> = {}) =>
    toDriveSyncConfig(normalizeConfig({...new Config(), videoServiceDefaultMigrated: true, ...patch}));

function createFixture() {
    const records = new Map<string, unknown>();
    const connections = createGitHubGistConnectionStore({
        getItem: async <T>(key: string) => (records.get(key) ?? null) as T | null,
        setItem: async (key, value) => {records.set(key, value);},
        removeItem: async key => {records.delete(key);},
    });
    let local = makeConfig({to: 'en'});
    let state: unknown = null;
    let remote: CloudSyncRemote | null = null;
    let clock = 1_700_000_000_000;

    const api: ReturnType<typeof createGitHubGistApi> = {
        test: vi.fn(async ({gistId}) => ({
            username: 'octocat',
            gistId,
            gistUrl: gistId ? `https://gist.github.com/octocat/${gistId}` : null,
            scopeWarning: 'warn-repo',
        })),
        read: vi.fn(async () => remote),
        write: vi.fn(async (_session, content) => {
            remote = {
                file: {id: GIST_ID, version: crypto.randomUUID(), modifiedTime: '2026-12-04T12:00:00Z', conditionalVersion: true},
                content,
            };
            return remote.file;
        }),
        remove: vi.fn(async (_session, _previous, hooks) => {
            remote = null;
            hooks?.onGistDeleted?.();
        }),
    };

    const ports: GitHubGistSyncPorts = {
        connections,
        api,
        snapshot: vi.fn(async () => structuredClone(local)),
        apply: vi.fn(async value => {local = structuredClone(value);}),
        readState: vi.fn(async () => state),
        writeState: vi.fn(async next => {state = next;}),
        removeState: vi.fn(async () => {state = null;}),
        now: () => clock,
    };

    return {
        service: createGitHubGistSync(ports),
        ports,
        api,
        connections,
        get state() {return state;},
        set state(v) {state = v;},
        get remote() {return remote;},
        set remote(v) {remote = v;},
        get clock() {return clock;},
        set clock(v) {clock = v;},
    };
}

describe('GitHub Gist 同步服务、客户端与后台运行时', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockConfigStorage.records.clear();
    });

    it('管理连接测试/保存/脱敏读取/清除，首次上传自动回填新建 Secret Gist 链接，并强制预览页签互斥与取消', async () => {
        const f = createFixture();
        expect(await f.service.status()).toMatchObject({available: false, account: null});
        expect(await f.service.getConnection()).toBeNull();

        // 只读测试不持久化连接
        const tested = await f.service.testConnection({token: PAT, gistId: null, revision: null});
        expect(tested).toMatchObject({username: 'octocat', hasToken: true, scopeWarning: 'warn-repo', revision: ''});
        expect(JSON.stringify(tested)).not.toContain(PAT);
        expect(await f.service.getConnection()).toBeNull();

        // 保存连接后 status 变为可用
        const saved = await f.service.saveConnection({token: PAT, gistId: null, revision: null}, 5, 'page-1');
        expect(saved).toMatchObject({username: 'octocat', gistId: null, hasToken: true});
        expect(await f.service.status()).toMatchObject({available: true});

        // 再次只读测试不携带 warning 的情形
        vi.mocked(f.api.test).mockResolvedValueOnce({username: 'octocat', gistId: GIST_ID, gistUrl: `https://gist.github.com/octocat/${GIST_ID}`});
        const testedAgain = await f.service.testConnection({token: '', gistId: GIST_ID});
        expect(testedAgain.scopeWarning).toBeUndefined();
        expect(testedAgain.revision).toBe(saved.revision);

        // 强制端到端加密：未启用自定义口令时拒绝 prepare 与 commit
        await expect(f.service.prepare(GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 5, 'page-1', false))
            .rejects.toMatchObject({code: 'passphrase-required'});

        // 首次上传：创建新 Secret Gist 后自动回填 gistId & gistUrl（不改变 revision）
        const preview = await f.service.prepare(CUSTOM_KEY, 5, 'page-1', false, CUSTOM_OPTS);
        // 预览期间另一页签或同页签不同客户端均不能修改或清除连接；同一页签取消指定预览 ID 可正常操作
        await expect(f.service.saveConnection({token: PAT, gistId: null, revision: saved.revision}, 6, 'page-2'))
            .rejects.toThrow('另一个设置页面');
        await expect(f.service.saveConnection({token: PAT, gistId: null, revision: saved.revision}, 5, 'page-other'))
            .rejects.toThrow('另一个设置页面');
        await expect(f.service.clearConnection(saved.revision, 6, 'page-2'))
            .rejects.toThrow('另一个设置页面');
        await f.service.cancel(preview.id, 5, 'page-1');
        const preview2 = await f.service.prepare(CUSTOM_KEY, 5, 'page-1', false, CUSTOM_OPTS);

        await f.service.commit(preview2.id, CUSTOM_KEY, 'upload', {}, 5, 'page-1', CUSTOM_OPTS);
        const updatedSummary = await f.service.getConnection();
        expect(updatedSummary).toMatchObject({
            gistId: GIST_ID,
            gistUrl: `https://gist.github.com/octocat/${GIST_ID}`,
            revision: saved.revision,
        });

        // 轮换 PAT（相同用户名 + Gist ID）保留三方合并基线；旧版 github-gist:<user>:<rev> 基线升级兼容
        const rotatedPat = `ghp_${'b'.repeat(36)}`;
        const rotatedSummary = await f.service.saveConnection({token: rotatedPat, gistId: GIST_ID, revision: saved.revision}, 5, 'page-1');
        expect(rotatedSummary.revision).not.toBe(saved.revision);
        const afterRotate = await f.service.prepare(CUSTOM_KEY, 5, 'page-1', false, CUSTOM_OPTS);
        expect(afterRotate.hasBaseline).toBe(true);
        await f.service.cancel(afterRotate.id, 5, 'page-1');

        f.state = {...(f.state as Record<string, unknown>), accountId: `github-gist:octocat:${rotatedSummary.revision}`};
        const afterUpgrade = await f.service.prepare(CUSTOM_KEY, 5, 'page-1', false, CUSTOM_OPTS);
        expect(afterUpgrade.hasBaseline).toBe(true);
        await f.service.cancel(afterUpgrade.id, 5, 'page-1');

        // 删除预览与提交删除：删除整 Gist 后自动清空本地 gistId / gistUrl，后续同步不会 404 卡死
        const delPreview = await f.service.prepareDelete(5, 'page-1');
        expect(delPreview).toMatchObject({hasRemote: true, canDelete: true});
        await f.service.commitDelete(delPreview.id, 5, 'page-1');
        expect(f.remote).toBeNull();
        expect(await f.service.getConnection()).toMatchObject({gistId: null, gistUrl: null, revision: rotatedSummary.revision});

        // 删除后立即可重新同步并创建新 Gist
        const resyncPreview = await f.service.prepare(CUSTOM_KEY, 5, 'page-1', false, CUSTOM_OPTS);
        expect(resyncPreview.hasRemote).toBe(false);
        await f.service.commit(resyncPreview.id, CUSTOM_KEY, 'upload', {}, 5, 'page-1', CUSTOM_OPTS);
        expect(await f.service.getConnection()).toMatchObject({gistId: GIST_ID});

        // 多文件 Gist 仅删备份文件时（未触发 onGistDeleted）保留本地 gistId
        vi.mocked(f.api.remove).mockImplementationOnce(async () => {f.remote = null;});
        const delMulti = await f.service.prepareDelete(5, 'page-1');
        await f.service.commitDelete(delMulti.id, 5, 'page-1');
        expect(await f.service.getConnection()).toMatchObject({gistId: GIST_ID});

        // 未绑定 gistId 时删除自动发现的 Gist：onGistDeleted 触发但不重复写连接
        const latestRevBeforeUnbound = (await f.service.getConnection())!.revision;
        await f.service.saveConnection({token: rotatedPat, gistId: null, revision: latestRevBeforeUnbound}, 5, 'page-1');
        f.remote = {
            file: {id: GIST_ID, version: 'sha-unbound', modifiedTime: '2026-12-04T12:00:00Z', conditionalVersion: true},
            content: 'cipher',
        };
        const delUnbound = await f.service.prepareDelete(5, 'page-1');
        await f.service.commitDelete(delUnbound.id, 5, 'page-1');
        expect(f.remote).toBeNull();
        expect(await f.service.getConnection()).toMatchObject({gistId: null, gistUrl: null});

        // 排队中的预览可被 cancel / cancelTab 取消
        let releaseGate!: () => void;
        let markEntered!: () => void;
        const entered = new Promise<void>(resolve => {markEntered = resolve;});
        vi.mocked(f.api.read).mockImplementationOnce(() => new Promise(resolve => {
            releaseGate = () => resolve(null);
            markEntered();
        }));
        const firstQueued = f.service.prepare(CUSTOM_KEY, 5, 'page-1', false, CUSTOM_OPTS);
        const secondQueued = f.service.prepare(CUSTOM_KEY, 5, 'page-1', false, CUSTOM_OPTS);
        const thirdQueued = f.service.prepare(CUSTOM_KEY, 8, 'page-8', false, CUSTOM_OPTS);
        const secondResult = secondQueued.catch(err => err);
        const thirdResult = thirdQueued.catch(err => err);
        await entered;
        await f.service.cancel(undefined, 5, 'page-1');
        await f.service.cancelTab(8);
        releaseGate();
        await firstQueued.catch(() => undefined);
        expect(await secondResult).toMatchObject({name: 'AbortError'});
        expect(await thirdResult).toMatchObject({name: 'AbortError'});

        // 清除连接：修订号不匹配拒绝，匹配时清除连接与同步状态
        const latestRev = (await f.service.getConnection())!.revision;
        await expect(f.service.clearConnection('wrong-rev', 5, 'page-1')).rejects.toMatchObject({code: 'changed'});
        await f.service.clearConnection(latestRev, 5, 'page-1');
        expect(await f.service.getConnection()).toBeNull();
        expect(f.ports.removeState).toHaveBeenCalled();

        // 已清空时再次用 null 修订号清除幂等成功
        await expect(f.service.clearConnection(null, 5, 'page-1')).resolves.toBeUndefined();
    });

    it('后台消息处理器校验可信来源、连接动作、联动清空自动同步与口令，并映射 GitHubGistError', async () => {
        const f = createFixture();
        const storagePort = mockConfigStorage as unknown as Pick<ConfigStoragePort, 'getItem' | 'setItem' | 'removeItem'>;
        const passphrases = createCloudPassphraseStore({
            provider: 'github-gist',
            deviceStorage: storagePort,
        });
        const autoSync = createCloudAutoSync({
            storage: storagePort,
            alarmName: cloudAutoSyncAlarmName('github-gist'),
            stateKey: cloudAutoSyncStateKey('github-gist'),
            isAvailable: async () => Boolean(await f.service.getConnection()),
            resolvePassphrase: () => passphrases.resolveForSync(),
            prepare: (p, inc, opts) => f.service.prepare(p, undefined, 'auto', inc, opts),
            commit: (id, p, dir, choices, opts) => f.service.commit(id, p, dir, choices, undefined, 'auto', opts),
            cancel: id => f.service.cancel(id, undefined, 'auto'),
            isOnline: () => true,
            now: () => f.clock,
        });

        const denied = createGitHubGistSyncHandler(f.service, () => false);
        expect(await denied.handle({type: GITHUB_GIST_MESSAGE_TYPE, clientId: 'c1', action: 'getConnection'}, {})).toMatchObject({
            success: false,
            errorKey: 'settings.githubGist.error.trusted',
        });

        const handler = createGitHubGistSyncHandler(f.service, () => true, {passphrases, autoSync});
        // 无效 connection 参数拒绝
        for (const bad of [undefined, null, [], 'str']) {
            expect(await handler.handle({type: GITHUB_GIST_MESSAGE_TYPE, clientId: 'c1', action: 'testConnection', connection: bad}, {})).toMatchObject({
                success: false,
                errorKey: 'settings.githubGist.error.action',
            });
        }

        // 测试、保存并读取连接
        expect(await handler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'testConnection',
            connection: {token: PAT, gistId: null, revision: null},
        }, {})).toMatchObject({success: true, data: {username: 'octocat'}});

        const savedRes = await handler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'saveConnection',
            connection: {token: PAT, gistId: null, revision: null},
        }, {sender: {tab: {id: 3}}}) as {success: true; data: {revision: string}};
        expect(savedRes.success).toBe(true);
        expect(await handler.handle({type: GITHUB_GIST_MESSAGE_TYPE, clientId: 'c1', action: 'getConnection'}, {})).toMatchObject({
            success: true,
            data: {username: 'octocat', hasToken: true},
        });

        // 启用自动同步与自定义口令后，commitDelete 与 saveConnection 重置自动同步阻塞状态，清除连接联动关闭自动同步并清空口令
        await autoSync.configure({enabled: true, intervalMinutes: 60});
        const delPrepRes = await handler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'prepareDelete',
        }, {sender: {tab: {id: 3}}}) as {success: true; data: {id: string}};
        expect(await handler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'commitDelete',
            id: delPrepRes.data.id,
        }, {sender: {tab: {id: 3}}})).toMatchObject({success: true});
        expect((await autoSync.status()).state).toBe('idle');
        await passphrases.configure({mode: 'custom', passphrase: 'Strong-Gist-Passphrase-2026!', rememberScope: 'device'});
        expect(await handler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'clearConnection',
            revision: savedRes.data.revision,
        }, {sender: {tab: {id: 3}}})).toMatchObject({success: true});
        expect((await autoSync.status()).enabled).toBe(false);
        expect((await passphrases.status()).hasStoredPassphrase).toBe(false);

        // 无 extras 的 handler 也支持 saveConnection / clearConnection，并正确映射 GitHubGistError（含 retryAfter）与未知错误
        const bareHandler = createGitHubGistSyncHandler(f.service, () => true);
        const bareSaved = await bareHandler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'saveConnection',
            connection: {token: PAT, gistId: null, revision: null},
        }, {}) as {success: true; data: {revision: string}};
        expect(bareSaved.success).toBe(true);
        expect(await bareHandler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'clearConnection',
            revision: bareSaved.data.revision,
        }, {})).toMatchObject({success: true});

        vi.mocked(f.api.test)
            .mockRejectedValueOnce(new GitHubGistError('rateLimit', 429, 90, 'rate limited'))
            .mockRejectedValueOnce(new GitHubGistError('publicGist', undefined, undefined, 'public refused'))
            .mockRejectedValueOnce(new Error('unexpected failure'));
        expect(await bareHandler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'testConnection',
            connection: {token: PAT},
        }, {})).toMatchObject({
            success: false,
            errorKey: 'settings.githubGist.error.rateLimit',
            errorParams: {status: 429, retryAfter: 90},
        });
        expect(await bareHandler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'testConnection',
            connection: {token: PAT},
        }, {})).toMatchObject({
            success: false,
            errorKey: 'settings.githubGist.error.publicGist',
            errorParams: {status: 0},
        });
        expect(await bareHandler.handle({
            type: GITHUB_GIST_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'testConnection',
            connection: {token: PAT},
        }, {})).toMatchObject({success: false});
    });

    it('客户端代理连接与自动同步动作，后台运行时完整装配 fetch、事件监听、配置导入与自动同步', async () => {
        mockBrowser.runtime.sendMessage.mockResolvedValue({success: true, data: null});
        await githubGistSyncClient.getConnection();
        await githubGistSyncClient.testConnection({token: PAT});
        await githubGistSyncClient.saveConnection({token: PAT, revision: null});
        await githubGistSyncClient.clearConnection(null);
        await githubGistSyncClient.autoSyncStatus();
        await githubGistSyncClient.configureAutoSync({enabled: true, intervalMinutes: 30});
        await githubGistSyncClient.runAutoSyncNow();
        expect(mockBrowser.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: GITHUB_GIST_MESSAGE_TYPE,
            action: 'runAutoSyncNow',
        }));

        // 装配真实后台运行时
        let remoteGist: {id: string; public: boolean; updated_at: string; files: Record<string, {content: string}>; history: Array<{version: string}>} | null = null;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            const href = String(url);
            const method = init?.method ?? 'GET';
            if (href.endsWith('/user')) {
                return new Response(JSON.stringify({login: 'octocat'}), {status: 200, headers: {'x-oauth-scopes': 'gist'}});
            }
            if (href.endsWith('/gists?per_page=100')) {
                return new Response(JSON.stringify(remoteGist ? [remoteGist] : []), {status: 200});
            }
            if (href.endsWith('/gists') && method === 'POST') {
                const body = JSON.parse(String(init?.body));
                remoteGist = {
                    id: GIST_ID,
                    public: false,
                    updated_at: '2026-12-04T12:00:00Z',
                    files: body.files,
                    history: [{version: 'sha-rt-1'}],
                };
                return new Response(JSON.stringify(remoteGist), {status: 201});
            }
            if (href.endsWith(`/gists/${GIST_ID}`) && method === 'GET') {
                return remoteGist ? new Response(JSON.stringify(remoteGist), {status: 200}) : new Response(null, {status: 404});
            }
            if (href.endsWith(`/gists/${GIST_ID}`) && method === 'PATCH') {
                const body = JSON.parse(String(init?.body));
                remoteGist = {
                    ...remoteGist!,
                    updated_at: '2026-12-04T12:05:00Z',
                    files: body.files,
                    history: [{version: 'sha-rt-2'}],
                };
                return new Response(JSON.stringify(remoteGist), {status: 200});
            }
            throw new Error(`unexpected ${method} ${href}`);
        });

        const removedListeners: Array<(tabId: number) => void> = [];
        const updatedListeners: Array<(tabId: number, change: {status?: string}) => void> = [];
        mockBrowser.tabs.onRemoved.addListener.mockImplementation((fn: (tabId: number) => void) => removedListeners.push(fn));
        mockBrowser.tabs.onUpdated.addListener.mockImplementation((fn: (tabId: number, change: {status?: string}) => void) => updatedListeners.push(fn));

        try {
            const mutations: ConfigMutationCoordinator = {run: async <T>(op: () => Promise<T>) => op()};
            const runtimeHandler = createGitHubGistSyncRuntime(mutations);
            const trustedSender = {id: 'ext-id', url: 'chrome-extension://ext-id/options.html', tab: {id: 4}};

            // 保存连接
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'saveConnection',
                connection: {token: PAT, gistId: null, revision: null},
            }, {sender: trustedSender})).toMatchObject({success: true});

            // 未设置自定义密钥时拒绝同步与自动同步
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'prepare',
                includeSensitive: false,
            }, {sender: trustedSender})).toMatchObject({success: false, errorKey: 'settings.cloud.e2ee.passphraseRequired'});
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'runAutoSyncNow',
            }, {sender: trustedSender})).toMatchObject({success: true, data: {state: 'passphrase-locked'}});

            // 配置个人端到端加密口令后，预览与上传正常使用 v3 custom 加密
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'configurePassphrase',
                passphraseConfig: {mode: 'custom', rememberScope: 'device', passphrase: CUSTOM_KEY},
            }, {sender: trustedSender})).toMatchObject({success: true});

            // 预览并上传
            const prep = await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'prepare',
                includeSensitive: false,
                options: CUSTOM_OPTS,
            }, {sender: trustedSender}) as {success: true; data: {id: string}};
            expect(prep.success).toBe(true);
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'commit',
                id: prep.data.id,
                direction: 'upload',
                choices: {},
                options: CUSTOM_OPTS,
            }, {sender: trustedSender})).toMatchObject({success: true});

            // 修改本地配置再触发下载以覆盖 apply() 失败与成功分支
            mockPrepareHydratedConfigForExport.mockResolvedValue({from: 'en', to: 'ja'});
            const prepDownFail = await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'prepare',
                includeSensitive: false,
                options: CUSTOM_OPTS,
            }, {sender: trustedSender}) as {success: true; data: {id: string}};
            mockPrepareConfigForImport.mockReturnValueOnce(null as never);
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'commit',
                id: prepDownFail.data.id,
                direction: 'download',
                choices: {},
                options: CUSTOM_OPTS,
            }, {sender: trustedSender})).toMatchObject({success: false});

            const prepDownOk = await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'prepare',
                includeSensitive: false,
                options: CUSTOM_OPTS,
            }, {sender: trustedSender}) as {success: true; data: {id: string}};
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'commit',
                id: prepDownOk.data.id,
                direction: 'download',
                choices: {},
                options: CUSTOM_OPTS,
            }, {sender: trustedSender})).toMatchObject({success: true});
            expect(mockSaveConfig).toHaveBeenCalled();

            // 自动同步 runAutoSyncNow（含无基线冲突时触发 autoSync.cancel 回调）
            mockPrepareHydratedConfigForExport.mockResolvedValue({from: 'fr', to: 'de'});
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'runAutoSyncNow',
            }, {sender: trustedSender})).toMatchObject({success: true});
            mockConfigStorage.records.delete('local:githubGistEncryptedSyncState');
            mockPrepareHydratedConfigForExport.mockResolvedValue({from: 'es', to: 'ko'});
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'runAutoSyncNow',
            }, {sender: trustedSender})).toMatchObject({success: true, data: {state: 'conflict'}});

            // 触发页签关闭和刷新监听（包括存储报错时的 ignoreAsyncError 分支），再取消并清除连接
            const pendingTabPreview = await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'prepare',
                includeSensitive: false,
                options: CUSTOM_OPTS,
            }, {sender: trustedSender});
            expect(pendingTabPreview).toMatchObject({success: true});
            const callsBeforeTabCancel = mockConfigStorage.getItem.mock.calls.length;
            mockConfigStorage.getItem
                .mockRejectedValueOnce(new Error('storage busy'))
                .mockRejectedValueOnce(new Error('storage busy'));
            removedListeners[0]?.(4);
            updatedListeners[0]?.(4, {status: 'complete'});
            updatedListeners[0]?.(4, {status: 'loading'});
            await vi.waitFor(() => expect(mockConfigStorage.getItem.mock.calls.length).toBeGreaterThanOrEqual(callsBeforeTabCancel + 2));

            // 清除连接走 removeState
            const connRes = await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'getConnection',
            }, {sender: trustedSender}) as {success: true; data: {revision: string}};
            expect(await runtimeHandler.handle({
                type: GITHUB_GIST_MESSAGE_TYPE,
                clientId: 'rt-1',
                action: 'clearConnection',
                revision: connRes.data.revision,
            }, {sender: trustedSender})).toMatchObject({success: true});
        } finally {
            fetchSpy.mockRestore();
        }
    });
});
