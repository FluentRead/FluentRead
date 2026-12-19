/**
 * @file src/services/config/githubGistSync.ts
 * 文件职责：编排 GitHub Gist 连接管理（测试、保存、脱敏读取、清除）与共用加密云备份事务。
 * 主要内容：隔离管理 PAT 与 Secret Gist 绑定，支持带修订号防多页覆盖、预览页签所有权校验、首次上传后回填新建 Secret Gist 链接以及关闭页面自动取消未完成预览。
 * 模块边界：通过端口访问 GitHub Gist 平台层与加密配置存储，不直接操作浏览器全局对象，且永不向调用方回传明文 Token。
 */
import {CloudSyncError} from '@/src/core/config/cloudSync';
import {createGitHubGistAuth, githubGistAccountId, type GitHubGistSession} from '@/src/platform/github-gist/auth';
import type {createGitHubGistApi} from '@/src/platform/github-gist/api';
import {
    buildGitHubGistConnection,
    githubGistConnectionSummary,
    parseGitHubGistConnectionInput,
    sanitizeGitHubGistUrl,
    type createGitHubGistConnectionStore,
    type GitHubGistConnectionInput,
    type GitHubGistConnectionSummary,
} from '@/src/platform/github-gist/connection';
import {GitHubGistError} from '@/src/platform/github-gist/constants';
import {createRemoteConfigSync, type DriveSyncPorts, type DriveSyncState} from './remoteConfigSync';

export interface GitHubGistSyncPorts extends Omit<DriveSyncPorts<GitHubGistSession>, 'auth' | 'api' | 'requireCustomPassphrase' | 'requireCustomPassphraseForSensitive'> {
    connections: ReturnType<typeof createGitHubGistConnectionStore>;
    api: ReturnType<typeof createGitHubGistApi>;
    removeState(): Promise<void>;
}

export function createGitHubGistSync(ports: GitHubGistSyncPorts) {
    const baseAuth = createGitHubGistAuth({
        connections: ports.connections,
        verify: (connection, signal) => ports.api.test({token: connection.token, gistId: connection.gistId}, signal),
    });
    let lastConnection: {username: string; revision: string} | null = null;
    const auth = {
        ...baseAuth,
        async open(interactive = false, signal?: AbortSignal) {
            const session = await baseAuth.open(interactive, signal);
            lastConnection = {username: session.connection.username, revision: session.connection.revision};
            return session;
        },
    };

    const sync = createRemoteConfigSync({
        ...ports,
        // 关键隐私护栏：Secret Gist 链接知晓即可读取内容，强制所有同步必须启用自定义端到端加密口令。
        requireCustomPassphrase: true,
        requireCustomPassphraseForSensitive: true,
        auth,
        matchesAccountId: (storedAccountId, currentAccountId) => Boolean(
            lastConnection
            && storedAccountId === `github-gist:${lastConnection.username}:${lastConnection.revision}`
            && currentAccountId.startsWith(`github-gist:${lastConnection.username}:`),
        ),
        sessionVersion: (session) => session.connection.revision,
        resolveCommittedAccount: (session, file) => ({
            id: githubGistAccountId(session.connection.username, file.id),
            email: `@${session.connection.username} · ${file.id.slice(0, 8)}`,
        }),
        api: {
            read: (session, signal) => ports.api.read(session, signal),
            async write(session, content, previous) {
                const file = await ports.api.write(session, content, previous);
                // 若此前未绑定 Gist ID 或重建了 Secret Gist，保留原 revision 回填 Gist 链接供 UI 展示。
                const stored = await ports.connections.read();
                if (stored && stored.revision === session.connection.revision && stored.gistId !== file.id) {
                    await ports.connections.write({
                        ...stored,
                        gistId: file.id,
                        gistUrl: sanitizeGitHubGistUrl(null, stored.username, file.id),
                    });
                }
                return file;
            },
            async remove(session, previous) {
                let deletedGist = false;
                await ports.api.remove(session, previous, {onGistDeleted: () => {deletedGist = true;}});
                if (deletedGist) {
                    const stored = await ports.connections.read();
                    if (stored && stored.revision === session.connection.revision && stored.gistId === previous.id) {
                        await ports.connections.write({
                            ...stored,
                            gistId: null,
                            gistUrl: null,
                        });
                    }
                }
            },
        },
        accountChangedError: 'GitHub Gist 连接已变更，请重新生成同步预览。',
    });

    let queue: Promise<unknown> = Promise.resolve();
    const pendingPreviews = new Set<{tabId?: number; clientId?: string; cancelled: boolean}>();

    function exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const result = queue.then(operation);
        queue = result.catch(() => undefined);
        return result;
    }

    function preview<T>(tabId: number | undefined, clientId: string | undefined, operation: () => Promise<T>): Promise<T> {
        const owner = {tabId, clientId, cancelled: false};
        pendingPreviews.add(owner);
        return exclusive(() => {
            if (owner.cancelled) throw new DOMException('Preview cancelled', 'AbortError');
            return operation();
        }).finally(() => {
            pendingPreviews.delete(owner);
        });
    }

    function cancelPreviews(tabId?: number, clientId?: string) {
        for (const owner of pendingPreviews) {
            if ((tabId === undefined || owner.tabId === tabId) && (clientId === undefined || owner.clientId === clientId)) {
                owner.cancelled = true;
            }
        }
    }

    async function assertOwner(tabId?: number, clientId?: string) {
        const state = await ports.readState() as DriveSyncState | null;
        if (
            state?.prepared
            && state.prepared.expiresAt > ports.now()
            && (state.prepared.tabId !== tabId || state.prepared.clientId !== clientId)
        ) {
            throw new CloudSyncError('另一个设置页面正在确认同步，请先完成或取消该页面的预览。');
        }
    }

    return {
        status: () => exclusive(async () => {
            const status = await sync.status();
            const connection = await ports.connections.read();
            return {
                ...status,
                ...(!connection ? {available: false, reason: '请先配置 GitHub Personal Access Token。'} : {}),
            };
        }),
        getConnection: () => exclusive(async () => githubGistConnectionSummary(await ports.connections.read())),
        testConnection: (input: GitHubGistConnectionInput): Promise<GitHubGistConnectionSummary> => exclusive(async () => {
            const previous = await ports.connections.read();
            const parsed = parseGitHubGistConnectionInput(input, previous, false);
            const verified = await ports.api.test(parsed);
            return {
                username: verified.username,
                gistId: verified.gistId,
                gistUrl: verified.gistUrl,
                hasToken: true,
                ...(verified.scopeWarning ? {scopeWarning: verified.scopeWarning} : {}),
                revision: previous?.revision ?? '',
            };
        }),
        saveConnection: (input: GitHubGistConnectionInput, tabId?: number, clientId?: string): Promise<GitHubGistConnectionSummary> => exclusive(async () => {
            await assertOwner(tabId, clientId);
            const previous = await ports.connections.read();
            const parsed = parseGitHubGistConnectionInput(input, previous, true);
            const verified = await ports.api.test(parsed);
            const next = buildGitHubGistConnection(parsed.token, verified, previous);
            await sync.cancel(undefined, tabId, clientId);
            await ports.connections.write(next);
            return githubGistConnectionSummary(next)!;
        }),
        clearConnection: (revision: unknown, tabId?: number, clientId?: string): Promise<void> => exclusive(async () => {
            await assertOwner(tabId, clientId);
            const current = await ports.connections.read();
            if (revision !== (current?.revision ?? null)) {
                throw new GitHubGistError('changed', undefined, undefined, 'GitHub Gist 连接已在其他页面更新，请刷新后重试。');
            }
            await sync.cancel(undefined, tabId, clientId);
            await ports.connections.remove();
            await ports.removeState();
        }),
        prepare: (...args: Parameters<typeof sync.prepare>) => preview(args[1], args[2], () => sync.prepare(...args)),
        prepareDelete: (...args: Parameters<typeof sync.prepareDelete>) => preview(args[0], args[1], () => sync.prepareDelete(...args)),
        commitDelete: (...args: Parameters<typeof sync.commitDelete>) => exclusive(() => sync.commitDelete(...args)),
        commit: (...args: Parameters<typeof sync.commit>) => exclusive(() => sync.commit(...args)),
        rotateEnvelopePassphrase: (...args: Parameters<typeof sync.rotateEnvelopePassphrase>) => exclusive(() => sync.rotateEnvelopePassphrase(...args)),
        cancel: (...args: Parameters<typeof sync.cancel>) => {
            if (args[0] === undefined) cancelPreviews(args[1], args[2]);
            return sync.cancel(...args);
        },
        cancelTab: (tabId: number) => {
            cancelPreviews(tabId);
            sync.abortTab(tabId);
            return exclusive(() => sync.cancelTab(tabId));
        },
    };
}
