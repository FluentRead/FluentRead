import {describe, expect, it, vi} from 'vitest';
import {
    buildGitHubGistConnection,
    createGitHubGistConnectionStore,
    githubGistConnectionSummary,
    inspectGitHubOAuthScopes,
    normalizeGitHubGistId,
    normalizeGitHubToken,
    parseGitHubGistConnectionInput,
    sanitizeGitHubGistUrl,
    type GitHubGistConnection,
} from '@/src/platform/github-gist/connection';
import {createGitHubGistAuth, createGitHubGistSession} from '@/src/platform/github-gist/auth';
import {GITHUB_GIST_CONNECTION_KEY, GitHubGistError} from '@/src/platform/github-gist/constants';

const CLASSIC_PAT = 'ghp_fixture0123456789abcdef0';
const FINE_GRAINED_PAT = 'github_pat_11AAAAAA0_abcdefghijklmnopQRSTUV1234567890';
const VALID_GIST_ID = '0123456789abcdef0123456789abcdef';

describe('GitHub Gist 连接校验、隔离存储与会话', () => {
    it('校验经典 ghp_ 与细粒度 github_pat_ Token，并支持更新 Gist ID 时沿用旧 Token', () => {
        expect(normalizeGitHubToken(`  ${CLASSIC_PAT}  `)).toBe(CLASSIC_PAT);
        expect(normalizeGitHubToken(FINE_GRAINED_PAT)).toBe(FINE_GRAINED_PAT);

        const prev: GitHubGistConnection = {
            token: CLASSIC_PAT,
            username: 'octocat',
            gistId: null,
            gistUrl: null,
            revision: 'rev-1',
        };
        expect(normalizeGitHubToken('', prev)).toBe(CLASSIC_PAT);

        for (const bad of [undefined, null, 123, '', 'ghp_short', 'gho_123456789012345678901234567890', 'plain-token']) {
            expect(() => normalizeGitHubToken(bad)).toThrow(GitHubGistError);
        }
    });

    it('校验并规范化可选 Gist ID 与安全 Gist URL', () => {
        expect(normalizeGitHubGistId(undefined)).toBeNull();
        expect(normalizeGitHubGistId(null)).toBeNull();
        expect(normalizeGitHubGistId('   ')).toBeNull();
        expect(normalizeGitHubGistId(VALID_GIST_ID.toUpperCase())).toBe(VALID_GIST_ID);

        for (const bad of [123, 'short', 'zzzzzzzzzzzzzzzz', 'https://gist.github.com/a/b']) {
            expect(() => normalizeGitHubGistId(bad)).toThrow(GitHubGistError);
        }

        expect(sanitizeGitHubGistUrl('https://gist.github.com/octocat/' + VALID_GIST_ID, 'octocat', VALID_GIST_ID))
            .toBe(`https://gist.github.com/octocat/${VALID_GIST_ID}`);
        expect(sanitizeGitHubGistUrl('javascript:alert(1)', 'octocat', VALID_GIST_ID))
            .toBe(`https://gist.github.com/octocat/${VALID_GIST_ID}`);
        expect(sanitizeGitHubGistUrl('not a url', 'octocat', VALID_GIST_ID))
            .toBe(`https://gist.github.com/octocat/${VALID_GIST_ID}`);
        expect(sanitizeGitHubGistUrl('https://evil.invalid/x', 'octocat', VALID_GIST_ID))
            .toBe(`https://gist.github.com/octocat/${VALID_GIST_ID}`);
        expect(sanitizeGitHubGistUrl('https://gist.github.com/octocat/x', 'octocat', null)).toBeNull();
    });

    it('审查经典 Token 的 X-OAuth-Scopes 响应头，识别最小权限、缺失 gist 与过度权限警告', () => {
        expect(inspectGitHubOAuthScopes(null)).toEqual({hasGistScope: true});
        expect(inspectGitHubOAuthScopes('gist')).toEqual({hasGistScope: true});
        expect(inspectGitHubOAuthScopes('read:user')).toEqual({hasGistScope: false});
        expect(inspectGitHubOAuthScopes('')).toEqual({hasGistScope: false});

        const excessive = inspectGitHubOAuthScopes('gist, repo, workflow, admin:org, repo');
        expect(excessive.hasGistScope).toBe(true);
        expect(excessive.scopeWarning).toContain('repo');
        expect(excessive.scopeWarning).toContain('workflow');
        expect(excessive.scopeWarning).toContain('admin:org');
    });

    it('按修订号解析输入、构建连接并在未变化时保留原修订号，脱敏摘要永不回显 Token', () => {
        expect(() => parseGitHubGistConnectionInput(null as never, null)).toThrow(GitHubGistError);
        expect(() => parseGitHubGistConnectionInput({token: CLASSIC_PAT, revision: 'wrong'}, null)).toThrow(GitHubGistError);

        const parsed = parseGitHubGistConnectionInput({token: CLASSIC_PAT, gistId: '', revision: null}, null);
        expect(parsed).toEqual({token: CLASSIC_PAT, gistId: null});

        expect(() => buildGitHubGistConnection(CLASSIC_PAT, {username: 'bad user!', gistId: null, gistUrl: null}, null))
            .toThrow(GitHubGistError);

        const first = buildGitHubGistConnection(CLASSIC_PAT, {
            username: 'octocat',
            gistId: VALID_GIST_ID,
            gistUrl: `https://gist.github.com/octocat/${VALID_GIST_ID}`,
            scopeWarning: 'warn',
        }, null);
        const same = buildGitHubGistConnection(CLASSIC_PAT, {
            username: 'octocat',
            gistId: VALID_GIST_ID,
            gistUrl: `https://gist.github.com/octocat/${VALID_GIST_ID}`,
            scopeWarning: 'warn',
        }, first);
        expect(same.revision).toBe(first.revision);

        // 省略 gistId 时保留旧值
        const keptGist = parseGitHubGistConnectionInput({token: '', revision: first.revision}, first);
        expect(keptGist).toEqual({token: CLASSIC_PAT, gistId: VALID_GIST_ID});

        const summary = githubGistConnectionSummary(first)!;
        expect(summary).toMatchObject({
            username: 'octocat',
            gistId: VALID_GIST_ID,
            hasToken: true,
            scopeWarning: 'warn',
            revision: first.revision,
        });
        expect(JSON.stringify(summary)).not.toContain(CLASSIC_PAT);
        expect(githubGistConnectionSummary(null)).toBeNull();
    });

    it('连接仓库隔离存储在 local:githubGistConnection 并拒绝损坏记录，Auth 会话校验连接修订号与取消信号', async () => {
        const records = new Map<string, unknown>();
        const store = createGitHubGistConnectionStore({
            getItem: async <T>(key: string) => (records.get(key) ?? null) as T | null,
            setItem: async (key, value) => {records.set(key, value);},
            removeItem: async key => {records.delete(key);},
        });

        expect(await store.read()).toBeNull();
        const saved = buildGitHubGistConnection(CLASSIC_PAT, {
            username: 'octocat',
            gistId: null,
            gistUrl: null,
        }, null);
        await store.write(saved);
        expect(records.has(GITHUB_GIST_CONNECTION_KEY)).toBe(true);
        expect(await store.read()).toEqual(saved);

        // 写入含 scopeWarning 的连接并读回
        const withWarning = {...saved, scopeWarning: 'extra scopes'};
        await store.write(withWarning);
        expect((await store.read())?.scopeWarning).toBe('extra scopes');

        // 损坏记录阻止降级读取
        records.set(GITHUB_GIST_CONNECTION_KEY, {revision: '', username: 'octocat', token: CLASSIC_PAT});
        await expect(store.read()).rejects.toMatchObject({code: 'token'});

        await store.remove();
        expect(await store.read()).toBeNull();

        // Auth 与 Session 测试
        const verify = vi.fn(async () => undefined);
        const auth = createGitHubGistAuth({connections: store, verify});
        expect(auth.availability()).toEqual({available: true, reason: ''});
        await expect(auth.open()).rejects.toMatchObject({code: 'missing'});

        await store.write(saved);
        const session = await auth.open(true);
        expect(verify).toHaveBeenCalledOnce();
        expect(session.account.email).toBe('@octocat');
        expect(await session.request(async header => header)).toBe(`Bearer ${CLASSIC_PAT}`);

        const withGistSession = createGitHubGistSession({...saved, gistId: VALID_GIST_ID}, () => store.read());
        expect(withGistSession.account.email).toBe(`@octocat · ${VALID_GIST_ID.slice(0, 8)}`);

        // 连接变更后旧会话被拒绝
        await store.write({...saved, revision: 'rev-new'});
        await expect(session.request(async () => 'ok')).rejects.toMatchObject({code: 'changed'});

        const controller = new AbortController();
        controller.abort();
        await expect(auth.open(false, controller.signal)).rejects.toThrow();
        await expect(session.request(async () => 'ok', controller.signal)).rejects.toThrow();
        await expect(auth.disconnect()).resolves.toBeUndefined();
        expect(new GitHubGistError('token').message).toBe('GitHub Gist token');
    });
});
