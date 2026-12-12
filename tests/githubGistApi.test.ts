import {describe, expect, it, vi} from 'vitest';
import {createGitHubGistApi} from '@/src/platform/github-gist/api';
import {createGitHubGistSession} from '@/src/platform/github-gist/auth';
import {GITHUB_GIST_BACKUP_FILE} from '@/src/platform/github-gist/constants';
import {DRIVE_ENCRYPTION_FORMAT} from '@/src/platform/google-drive/encryption';
import type {GitHubGistConnection} from '@/src/platform/github-gist/connection';

const PAT = 'ghp_fixture0123456789abcdef0';
const GIST_ID = '0123456789abcdef0123456789abcdef';
const ENVELOPE = JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, ciphertext: 'encrypted-gist-payload'});

function makeConnection(gistId: string | null = null): GitHubGistConnection {
    return {
        token: PAT,
        username: 'octocat',
        gistId,
        gistUrl: gistId ? `https://gist.github.com/octocat/${gistId}` : null,
        revision: 'rev-1',
    };
}

function makeSession(gistId: string | null = null) {
    const conn = makeConnection(gistId);
    return createGitHubGistSession(conn, async () => conn);
}

const jsonResponse = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: {'Content-Type': 'application/json', ...headers},
    });

describe('GitHub Gist REST API 安全协议', () => {
    it('test() 验证 /user、检测过度权限告警、拒绝缺失 gist 权限及公开 Gist，并支持自动发现已有 Secret Gist', async () => {
        // 1. 经典 Token 带有过度权限（repo, workflow）且自动发现已有 Secret Gist
        const fetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({login: 'octocat'}, 200, {'x-oauth-scopes': 'gist, repo, workflow'}))
            .mockResolvedValueOnce(jsonResponse([
                null,
                {id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', public: true, files: {[GITHUB_GIST_BACKUP_FILE]: {}}},
                {id: GIST_ID, public: false, html_url: `https://gist.github.com/octocat/${GIST_ID}`, files: {[GITHUB_GIST_BACKUP_FILE]: {}}},
            ], 200));

        const api = createGitHubGistApi(fetcher);
        const verified = await api.test({token: PAT, gistId: null});
        expect(verified).toMatchObject({
            username: 'octocat',
            gistId: GIST_ID,
            gistUrl: `https://gist.github.com/octocat/${GIST_ID}`,
        });
        expect(verified.scopeWarning).toContain('repo');
        expect(verified.scopeWarning).toContain('workflow');
        // 核实安全请求选项与 GitHub API 版本头
        expect(fetcher.mock.calls[0][1]).toMatchObject({
            redirect: 'error',
            credentials: 'omit',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            headers: expect.objectContaining({
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
                Authorization: `Bearer ${PAT}`,
            }),
        });

        // 2. 经典 Token 缺少 gist 权限 -> forbidden
        const noGistFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({login: 'octocat'}, 200, {'x-oauth-scopes': 'read:user'}));
        await expect(createGitHubGistApi(noGistFetcher).test({token: PAT, gistId: null}))
            .rejects.toMatchObject({code: 'forbidden', status: 403});

        // 3. 指定 Gist ID 为公开 Gist -> 严格拒绝（publicGist）
        const publicGistFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({login: 'octocat'}, 200))
            .mockResolvedValueOnce(jsonResponse({id: GIST_ID, public: true, files: {}}, 200));
        await expect(createGitHubGistApi(publicGistFetcher).test({token: PAT, gistId: GIST_ID}))
            .rejects.toMatchObject({code: 'publicGist'});

        // 4. 指定 Gist ID 不存在 -> notFound
        const missingGistFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({login: 'octocat'}, 200))
            .mockResolvedValueOnce(new Response(null, {status: 404}));
        await expect(createGitHubGistApi(missingGistFetcher).test({token: PAT, gistId: GIST_ID}))
            .rejects.toMatchObject({code: 'notFound', status: 404});

        // 5. 指定有效 Secret Gist ID 且经典 Token 携带过度权限 -> 保留 scopeWarning
        const validSpecificFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({login: 'octocat'}, 200, {'x-oauth-scopes': 'gist, repo'}))
            .mockResolvedValueOnce(jsonResponse({id: GIST_ID, public: false, html_url: `https://gist.github.com/octocat/${GIST_ID}`, files: {}}, 200));
        expect(await createGitHubGistApi(validSpecificFetcher).test({token: PAT, gistId: GIST_ID})).toMatchObject({
            username: 'octocat',
            gistId: GIST_ID,
            gistUrl: `https://gist.github.com/octocat/${GIST_ID}`,
            scopeWarning: expect.stringContaining('repo'),
        });

        // 5b. 指定有效 Secret Gist ID 且细粒度 Token（无 scope header）
        const fineGrainedSpecificFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({login: 'octocat'}, 200))
            .mockResolvedValueOnce(jsonResponse({id: GIST_ID, public: false, html_url: `https://gist.github.com/octocat/${GIST_ID}`, files: {}}, 200));
        expect(await createGitHubGistApi(fineGrainedSpecificFetcher).test({token: PAT, gistId: GIST_ID})).toEqual({
            username: 'octocat',
            gistId: GIST_ID,
            gistUrl: `https://gist.github.com/octocat/${GIST_ID}`,
        });

        // 6. 自动发现遇到不含备份文件的其他 Secret Gist 时跳过并返回 gistId: null
        const emptyListFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({login: 'octocat'}, 200, {'x-oauth-scopes': 'gist'}))
            .mockResolvedValueOnce(jsonResponse([{id: GIST_ID, public: false, files: {'other.txt': {}}}], 200));
        expect(await createGitHubGistApi(emptyListFetcher).test({token: PAT, gistId: null})).toEqual({
            username: 'octocat',
            gistId: null,
            gistUrl: null,
        });
    });

    it('始终创建 Secret Gist（public: false），支持乐观版本更新、预检冲突拒绝以及安全删除（整 Gist 或单文件）', async () => {
        let currentGist: {
            id: string;
            public: boolean;
            updated_at: string;
            files: Record<string, {content: string}>;
            history: Array<{version: string}>;
        } | null = null;

        const fetcher = vi.fn<typeof fetch>(async (url, init) => {
            const href = String(url);
            const method = init?.method ?? 'GET';
            if (href.endsWith('/gists?per_page=100') && method === 'GET') {
                return jsonResponse(currentGist ? [currentGist] : [], 200);
            }
            if (href.endsWith('/gists') && method === 'POST') {
                const body = JSON.parse(String(init?.body));
                expect(body.public).toBe(false);
                currentGist = {
                    id: GIST_ID,
                    public: false,
                    updated_at: '2026-12-04T12:00:00Z',
                    files: body.files,
                    history: [{version: 'commit-sha-1'}],
                };
                return jsonResponse(currentGist, 201);
            }
            if (href.endsWith(`/gists/${GIST_ID}`) && method === 'GET') {
                return currentGist ? jsonResponse(currentGist, 200) : new Response(null, {status: 404});
            }
            if (href.endsWith(`/gists/${GIST_ID}`) && method === 'PATCH') {
                const body = JSON.parse(String(init?.body));
                if (!currentGist) return new Response(null, {status: 404});
                const nextFiles = {...currentGist.files};
                for (const [name, entry] of Object.entries(body.files as Record<string, {content: string} | null>)) {
                    if (entry === null) delete nextFiles[name];
                    else nextFiles[name] = entry;
                }
                currentGist = {
                    ...currentGist,
                    updated_at: '2026-12-04T12:05:00Z',
                    files: nextFiles,
                    history: [{version: 'commit-sha-2'}],
                };
                return jsonResponse(currentGist, 200);
            }
            if (href.endsWith(`/gists/${GIST_ID}`) && method === 'DELETE') {
                currentGist = null;
                return new Response(null, {status: 204});
            }
            throw new Error(`unexpected ${method} ${href}`);
        });

        const api = createGitHubGistApi(fetcher);
        const session = makeSession(null);

        expect(await api.read(session)).toBeNull();

        // 首次写入自动创建 Secret Gist
        const first = await api.write(session, ENVELOPE, null);
        expect(first).toEqual({
            id: GIST_ID,
            version: 'commit-sha-1',
            modifiedTime: '2026-12-04T12:00:00Z',
            conditionalVersion: true,
        });

        // 重复无 previous 写入检测已存在备份并报 conflict
        await expect(api.write(session, ENVELOPE, null)).rejects.toMatchObject({code: 'conflict'});

        // 自动发现读取
        const readBack = await api.read(session);
        expect(readBack?.content).toBe(ENVELOPE);
        expect(readBack?.file.version).toBe('commit-sha-1');

        // 版本不匹配阻止覆盖与删除
        await expect(api.write(session, ENVELOPE, {...first, version: 'stale-sha'})).rejects.toMatchObject({code: 'conflict'});
        await expect(api.remove(session, {...first, version: 'stale-sha'})).rejects.toMatchObject({code: 'conflict'});

        // 正常更新
        const nextEnvelope = JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, ciphertext: 'updated-ciphertext'});
        const second = await api.write(session, nextEnvelope, first);
        expect(second.version).toBe('commit-sha-2');

        // 若 Secret Gist 中还包含用户的其他文件，remove() 仅通过 PATCH 删除备份文件，不删除整个 Gist
        const stateRef = () => currentGist;
        stateRef()!.files['notes.md'] = {content: 'keep user file'};
        await api.remove(session, second);
        expect(stateRef()?.files['notes.md']).toEqual({content: 'keep user file'});
        expect(stateRef()?.files[GITHUB_GIST_BACKUP_FILE]).toBeUndefined();

        // 再次调用 remove() 在备份文件已不存在时幂等成功
        await expect(api.remove(session, second)).resolves.toBeUndefined();

        // 在已有指定 Secret Gist（不含备份文件）上首次写入使用 PATCH 而非 POST
        const boundSession = makeSession(GIST_ID);
        expect(await api.read(boundSession)).toBeNull();
        const third = await api.write(boundSession, ENVELOPE, null);
        expect(third.id).toBe(GIST_ID);

        // 指定 Secret Gist 已存在备份文件时 previous=null 触发 conflict
        await expect(api.write(boundSession, ENVELOPE, null)).rejects.toMatchObject({code: 'conflict'});

        // 当 Secret Gist 仅包含备份文件时，remove() 直接 DELETE 整个专用 Gist
        delete currentGist!.files['notes.md'];
        await api.remove(boundSession, third);
        expect(currentGist).toBeNull();

        // 目标 Gist 已不存在时 remove 幂等成功，update 报 conflict
        await expect(api.remove(boundSession, third)).resolves.toBeUndefined();
        await expect(api.write(boundSession, ENVELOPE, third)).rejects.toMatchObject({code: 'conflict'});
    });

    it('支持 truncated 大文件通过 gist.githubusercontent.com 无凭据下载，并拒绝不可信 raw_url', async () => {
        const rawUrl = 'https://gist.githubusercontent.com/octocat/0123456789abcdef0123456789abcdef/raw/abc/fluentread-config.encrypted.json';
        const fetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({
                id: GIST_ID,
                public: false,
                updated_at: '2026-12-04T13:00:00Z',
                files: {[GITHUB_GIST_BACKUP_FILE]: {truncated: true, raw_url: rawUrl}},
            }, 200))
            .mockResolvedValueOnce(new Response(ENVELOPE, {status: 200}));

        const remote = await createGitHubGistApi(fetcher).read(makeSession(GIST_ID));
        expect(remote?.content).toBe(ENVELOPE);
        // history 缺失时回退到 updated_at
        expect(remote?.file.version).toBe('2026-12-04T13:00:00Z');
        // 下载 raw_url 时不发送 Authorization 头
        expect(fetcher.mock.calls[1][0]).toBe(rawUrl);
        expect(fetcher.mock.calls[1][1]?.headers).toBeUndefined();

        // 非法 raw_url 或非信任域名被拒绝
        for (const badFile of [
            {truncated: true},
            {truncated: true, raw_url: 'not-a-url'},
            {truncated: true, raw_url: 'https://evil.invalid/raw'},
            {content: 123},
        ]) {
            const badFetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({
                id: GIST_ID,
                public: false,
                updated_at: '2026-12-04T13:00:00Z',
                files: {[GITHUB_GIST_BACKUP_FILE]: badFile},
            }, 200));
            await expect(createGitHubGistApi(badFetcher).read(makeSession(GIST_ID)))
                .rejects.toMatchObject({code: 'invalidResponse'});
        }

        // raw_url 返回非 200 状态码映射为 http 错误
        const rawFailFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({
                id: GIST_ID,
                public: false,
                updated_at: '2026-12-04T13:00:00Z',
                files: {[GITHUB_GIST_BACKUP_FILE]: {truncated: true, raw_url: rawUrl}},
            }, 200))
            .mockResolvedValueOnce(new Response(null, {status: 502}));
        await expect(createGitHubGistApi(rawFailFetcher).read(makeSession(GIST_ID)))
            .rejects.toMatchObject({code: 'http', status: 502});
    });

    it('严格拒绝写入明文、公开 Gist、缺少版本锁、大小超限、响应损坏、验证不匹配及 HTTP/限流/超时/网络/取消错误', async () => {
        const session = makeSession(GIST_ID);
        const api = createGitHubGistApi(vi.fn(), {maxBytes: 128});

        // 明文与超限密文拒绝写入
        await expect(api.write(session, 'not-json', null)).rejects.toMatchObject({code: 'encryptedOnly'});
        await expect(api.write(session, JSON.stringify({format: 'plain', ciphertext: 'a'}), null)).rejects.toMatchObject({code: 'encryptedOnly'});
        await expect(api.write(session, JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, ciphertext: 'x'.repeat(200)}), null)).rejects.toMatchObject({code: 'encryptedOnly'});

        // 无效版本锁拒绝更新与删除
        const noVersion = {id: GIST_ID, version: 'v1', modifiedTime: ''};
        await expect(api.write(session, ENVELOPE, noVersion)).rejects.toMatchObject({code: 'version'});
        await expect(api.remove(session, noVersion)).rejects.toMatchObject({code: 'version'});

        // 限流（429 retry-after / 403 x-ratelimit-remaining=0 / x-ratelimit-reset）、401、403、404、409、500 错误映射
        const httpCases: Array<[number, Record<string, string>, string]> = [
            [401, {}, 'auth'],
            [429, {'retry-after': '120'}, 'rateLimit'],
            [403, {'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 90)}, 'rateLimit'],
            [403, {'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '100'}, 'rateLimit'],
            [403, {'x-ratelimit-remaining': '0'}, 'rateLimit'],
            [403, {}, 'forbidden'],
            [404, {}, 'notFound'],
            [409, {}, 'conflict'],
            [500, {}, 'http'],
        ];
        for (const [status, headers, expectedCode] of httpCases) {
            const failFetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {status, headers}));
            await expect(createGitHubGistApi(failFetcher).test({token: PAT, gistId: null}))
                .rejects.toMatchObject({code: expectedCode, status});
        }

        // 流超限（Content-Length 与流块累加）、无 body、非法 JSON、非对象 JSON、缺 login、非数组列表、缺 version、内容超限
        const clTooLarge = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('x', {status: 200, headers: {'content-length': '99999999'}}));
        await expect(createGitHubGistApi(clTooLarge, {maxBytes: 16}).read(session)).rejects.toMatchObject({code: 'tooLarge'});

        const cancel = vi.fn(async () => undefined);
        const streamTooLarge = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(new ReadableStream({
            start(c) {c.enqueue(new Uint8Array(64)); c.close();},
            cancel,
        }), {status: 200}));
        await expect(createGitHubGistApi(streamTooLarge, {maxBytes: 16}).test({token: PAT, gistId: null})).rejects.toMatchObject({code: 'invalidResponse'});
        // 对 read 使用极小 maxBytes 触发流读取中途取消
        const streamCancel = vi.fn(async () => undefined);
        const tinyApi = createGitHubGistApi(vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(new ReadableStream({
            start(c) {c.enqueue(new Uint8Array(600 * 1024));},
            cancel: streamCancel,
        }), {status: 200})), {maxBytes: 16});
        await expect(tinyApi.read(session)).rejects.toMatchObject({code: 'tooLarge'});
        expect(streamCancel).toHaveBeenCalledOnce();

        const noBody = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {status: 200}));
        await expect(createGitHubGistApi(noBody).test({token: PAT, gistId: null})).rejects.toMatchObject({code: 'invalidResponse'});

        const badJson = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{bad', {status: 200}));
        await expect(createGitHubGistApi(badJson).test({token: PAT, gistId: null})).rejects.toMatchObject({code: 'invalidResponse'});

        const primitiveJson = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('123', {status: 200}));
        await expect(createGitHubGistApi(primitiveJson).test({token: PAT, gistId: null})).rejects.toMatchObject({code: 'invalidResponse'});

        const noLogin = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({login: ''}, 200));
        await expect(createGitHubGistApi(noLogin).test({token: PAT, gistId: null})).rejects.toMatchObject({code: 'invalidResponse'});

        const nonArrayList = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({login: 'octocat'}, 200))
            .mockResolvedValueOnce(jsonResponse({not: 'array'}, 200));
        await expect(createGitHubGistApi(nonArrayList).test({token: PAT, gistId: null})).rejects.toMatchObject({code: 'invalidResponse'});

        const invalidGistShape = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({id: ''}, 200));
        await expect(createGitHubGistApi(invalidGistShape).read(session)).rejects.toMatchObject({code: 'invalidResponse'});

        const noVersionGist = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({
            id: GIST_ID,
            public: false,
            files: {[GITHUB_GIST_BACKUP_FILE]: {content: ENVELOPE}},
        }, 200));
        await expect(createGitHubGistApi(noVersionGist).read(session)).rejects.toMatchObject({code: 'version'});

        const contentTooLarge = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({
            id: GIST_ID,
            public: false,
            updated_at: '2026-12-04T12:00:00Z',
            files: {[GITHUB_GIST_BACKUP_FILE]: {content: 'x'.repeat(200)}},
        }, 200));
        await expect(createGitHubGistApi(contentTooLarge, {maxBytes: 64}).read(session)).rejects.toMatchObject({code: 'tooLarge'});

        // 写入后内容核验不一致 -> verify
        const verifyFailFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse([], 200))
            .mockResolvedValueOnce(jsonResponse({
                id: GIST_ID,
                public: false,
                updated_at: '2026-12-04T12:00:00Z',
                files: {[GITHUB_GIST_BACKUP_FILE]: {content: 'corrupted-by-server'}},
                history: [{version: 'sha-1'}],
            }, 201));
        await expect(createGitHubGistApi(verifyFailFetcher).write(makeSession(null), ENVELOPE, null))
            .rejects.toMatchObject({code: 'verify'});

        // PATCH/POST/DELETE/list 失败状态映射
        const listFail = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {status: 500}));
        await expect(createGitHubGistApi(listFail).read(makeSession(null))).rejects.toMatchObject({code: 'http', status: 500});

        const getGistFail = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {status: 500}));
        await expect(createGitHubGistApi(getGistFail).read(session)).rejects.toMatchObject({code: 'http', status: 500});

        // Gist files 为 null、或缺少 updated_at（仅 history.version）的边界覆盖
        const nullFilesRead = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({
            id: GIST_ID, public: false, files: null, history: [{version: 'sha-only'}],
        }, 200));
        expect(await createGitHubGistApi(nullFilesRead).read(session)).toBeNull();

        const nullFilesRemove = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({
            id: GIST_ID, public: false, files: null, history: [{version: 'sha-only'}],
        }, 200));
        await expect(createGitHubGistApi(nullFilesRemove).remove(session, {
            id: GIST_ID, version: 'sha-only', modifiedTime: '', conditionalVersion: true,
        })).resolves.toBeUndefined();

        const noUpdatedAtRead = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({
            id: GIST_ID, public: false, files: {[GITHUB_GIST_BACKUP_FILE]: {content: ENVELOPE}}, history: [{version: 'sha-only'}],
        }, 200));
        expect((await createGitHubGistApi(noUpdatedAtRead).read(session))?.file.modifiedTime).toBe('');

        const noUpdatedAtWrite = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse([], 200))
            .mockResolvedValueOnce(jsonResponse({
                id: GIST_ID, public: false, files: {[GITHUB_GIST_BACKUP_FILE]: {content: ENVELOPE}}, history: [{version: 'sha-only'}],
            }, 201));
        expect((await createGitHubGistApi(noUpdatedAtWrite).write(makeSession(null), ENVELOPE, null)).modifiedTime).toBe('');

        const patchCreateFail = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({id: GIST_ID, public: false, files: {}}, 200))
            .mockResolvedValueOnce(new Response(null, {status: 500}));
        await expect(createGitHubGistApi(patchCreateFail).write(session, ENVELOPE, null)).rejects.toMatchObject({code: 'http', status: 500});

        const postCreateFail = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse([], 200))
            .mockResolvedValueOnce(new Response(null, {status: 500}));
        await expect(createGitHubGistApi(postCreateFail).write(makeSession(null), ENVELOPE, null)).rejects.toMatchObject({code: 'http', status: 500});

        const patchUpdateFail = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({id: GIST_ID, public: false, history: [{version: 'v1'}], files: {}}, 200))
            .mockResolvedValueOnce(new Response(null, {status: 500}));
        await expect(createGitHubGistApi(patchUpdateFail).write(session, ENVELOPE, {id: GIST_ID, version: 'v1', modifiedTime: '', conditionalVersion: true}))
            .rejects.toMatchObject({code: 'http', status: 500});

        const deleteFail = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({id: GIST_ID, public: false, history: [{version: 'v1'}], files: {[GITHUB_GIST_BACKUP_FILE]: {}}}, 200))
            .mockResolvedValueOnce(new Response(null, {status: 500}));
        await expect(createGitHubGistApi(deleteFail).remove(session, {id: GIST_ID, version: 'v1', modifiedTime: '', conditionalVersion: true}))
            .rejects.toMatchObject({code: 'http', status: 500});

        const patchDeleteFail = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse({id: GIST_ID, public: false, history: [{version: 'v1'}], files: {[GITHUB_GIST_BACKUP_FILE]: {}, other: {}}}, 200))
            .mockResolvedValueOnce(new Response(null, {status: 500}));
        await expect(createGitHubGistApi(patchDeleteFail).remove(session, {id: GIST_ID, version: 'v1', modifiedTime: '', conditionalVersion: true}))
            .rejects.toMatchObject({code: 'http', status: 500});

        // 网络错误、超时与调用方取消
        const networkFail = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await expect(createGitHubGistApi(networkFail).read(session)).rejects.toMatchObject({code: 'network'});

        vi.useFakeTimers();
        try {
            const timeoutFetcher = vi.fn<typeof fetch>((_u, init) => new Promise((_res, rej) => {
                init?.signal?.addEventListener('abort', () => rej(new DOMException('Timeout', 'AbortError')));
            }));
            const pending = createGitHubGistApi(timeoutFetcher, {timeoutMs: 50}).read(session);
            const caught = pending.catch(err => err);
            await vi.advanceTimersByTimeAsync(60);
            expect(await caught).toMatchObject({code: 'timeout'});
        } finally {
            vi.useRealTimers();
        }

        const callerAbort = new AbortController();
        let markFetchStarted!: () => void;
        const fetchStarted = new Promise<void>(resolve => {markFetchStarted = resolve;});
        const abortFetcher = vi.fn<typeof fetch>((_u, init) => {
            markFetchStarted();
            return new Promise((_res, rej) => {
                init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
            });
        });
        const abortPending = createGitHubGistApi(abortFetcher).read(session, callerAbort.signal);
        await fetchStarted;
        callerAbort.abort();
        await expect(abortPending).rejects.toMatchObject({name: 'AbortError'});
    });

    it('paginates Gist discovery via Link header, rejects duplicate matching Secret Gists, and marks contentGuard on read', async () => {
        const sessionNoId = makeSession(null);
        // Page 1 has unrelated gist + Link rel="next"; Page 2 has the matching Secret Gist
        const paginatedFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(JSON.stringify([
                {id: 'aaaaaaaaaaaaaaaa', public: false, files: {'other.txt': {}}},
            ]), {
                status: 200,
                headers: {
                    'content-type': 'application/json',
                    link: '<https://api.github.com/gists?per_page=100&page=1>; rel="first", <https://api.github.com/gists?per_page=100&page=2>; rel="next", <https://api.github.com/gists?per_page=100&page=2>; rel="last"',
                },
            }))
            .mockResolvedValueOnce(jsonResponse([
                {id: GIST_ID, public: false, html_url: `https://gist.github.com/octocat/${GIST_ID}`, files: {[GITHUB_GIST_BACKUP_FILE]: {}}},
            ], 200))
            .mockResolvedValueOnce(jsonResponse({
                id: GIST_ID,
                public: false,
                updated_at: '2026-12-05T00:00:00Z',
                history: [{version: 'sha-page2'}],
                files: {[GITHUB_GIST_BACKUP_FILE]: {content: ENVELOPE}},
            }, 200));
        const remote = await createGitHubGistApi(paginatedFetcher).read(sessionNoId);
        expect(remote).toMatchObject({
            file: {id: GIST_ID, version: 'sha-page2', conditionalVersion: true, contentGuard: true},
            content: ENVELOPE,
        });
        expect(String(paginatedFetcher.mock.calls[1]![0])).toBe('https://api.github.com/gists?per_page=100&page=2');

        // Duplicate matching Secret Gists across pages -> 409 conflict
        const duplicateFetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(JSON.stringify([
                {id: GIST_ID, public: false, files: {[GITHUB_GIST_BACKUP_FILE]: {}}},
            ]), {
                status: 200,
                headers: {'content-type': 'application/json', link: '<https://api.github.com/gists?per_page=100&page=2>; rel="next"'},
            }))
            .mockResolvedValueOnce(jsonResponse([
                {id: 'bbbbbbbbbbbbbbbb', public: false, files: {[GITHUB_GIST_BACKUP_FILE]: {}}},
            ], 200));
        await expect(createGitHubGistApi(duplicateFetcher).read(sessionNoId)).rejects.toMatchObject({code: 'conflict', status: 409});

        // Malformed or cross-origin Link rel="next" stops pagination safely
        for (const badLink of ['<not-a-valid-url>; rel="next"', '<https://evil.invalid/gists?page=2>; rel="next"']) {
            const badLinkFetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify([]), {
                status: 200,
                headers: {'content-type': 'application/json', link: badLink},
            }));
            expect(await createGitHubGistApi(badLinkFetcher).read(sessionNoId)).toBeNull();
            expect(badLinkFetcher).toHaveBeenCalledOnce();
        }
    });
});
