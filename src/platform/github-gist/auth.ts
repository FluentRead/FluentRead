/**
 * @file src/platform/github-gist/auth.ts
 * 文件职责：为 GitHub Gist 同步构造带连接修订校验的后台鉴权会话。
 * 主要内容：将隔离保存的 PAT 包装为 CloudSyncSession，在每次请求前校验取消信号与本机连接修订号，防止切换 Token 或断开后旧会话继续访问云端。
 * 模块边界：不直接发起 HTTP 请求，不持久化连接，也不向前端暴露 Bearer Token。
 */
import type {CloudSyncSession} from '@/src/core/config/cloudSync';
import {GitHubGistError} from './constants';
import type {createGitHubGistConnectionStore, GitHubGistConnection} from './connection';

export interface GitHubGistSession extends CloudSyncSession {
    connection: GitHubGistConnection;
}

export function githubGistAccountId(username: string, gistId: string | null): string {
    return `github-gist:${username}:${gistId ?? 'default'}`;
}

export function createGitHubGistSession(
    connection: GitHubGistConnection,
    current: () => Promise<GitHubGistConnection | null>,
): GitHubGistSession {
    const authorization = `Bearer ${connection.token}`;
    const email = connection.gistId
        ? `@${connection.username} · ${connection.gistId.slice(0, 8)}`
        : `@${connection.username}`;
    return {
        connection,
        account: {
            id: githubGistAccountId(connection.username, connection.gistId),
            email,
        },
        async request(operation, signal) {
            signal?.throwIfAborted();
            if ((await current())?.revision !== connection.revision) {
                throw new GitHubGistError('changed', undefined, undefined, 'GitHub Gist 连接已变更，请重新预览后再操作。');
            }
            signal?.throwIfAborted();
            return operation(authorization);
        },
    };
}

export interface GitHubGistAuthPorts {
    connections: ReturnType<typeof createGitHubGistConnectionStore>;
    verify(connection: GitHubGistConnection, signal?: AbortSignal): Promise<unknown>;
}

export function createGitHubGistAuth(ports: GitHubGistAuthPorts) {
    function availability() {
        return {available: true, reason: ''};
    }

    async function open(interactive = false, signal?: AbortSignal): Promise<GitHubGistSession> {
        signal?.throwIfAborted();
        const connection = await ports.connections.read();
        signal?.throwIfAborted();
        if (!connection) {
            throw new GitHubGistError('missing', undefined, undefined, '请先配置 GitHub Personal Access Token。');
        }
        if (interactive) {
            await ports.verify(connection, signal);
        }
        signal?.throwIfAborted();
        return createGitHubGistSession(connection, ports.connections.read);
    }

    async function disconnect(): Promise<void> {}

    return {availability, open, disconnect};
}
