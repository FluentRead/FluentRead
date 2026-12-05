/**
 * @file src/platform/github-gist/connection.ts
 * 文件职责：校验、规范化并安全存储 GitHub Gist 个人访问令牌（PAT）与脱敏连接摘要。
 * 主要内容：严格校验经典（ghp_）与细粒度（github_pat_）PAT 格式及可选 Gist ID，检测经典 Token 的过度权限范围，
 * 将令牌隔离存放在后台加密配置仓库的独立键（local:githubGistConnection）中，且对外摘要永不回显令牌明文。
 * 模块边界：不发起网络请求、不导出完整配置快照；连接凭据与业务配置彻底隔离，不会进入任何云端备份。
 */
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import {
    GITHUB_EXCESSIVE_SCOPES,
    GITHUB_GIST_CONNECTION_KEY,
    GitHubGistError,
} from './constants';

export interface GitHubGistConnection {
    token: string;
    username: string;
    gistId: string | null;
    gistUrl: string | null;
    scopeWarning?: string;
    revision: string;
}

export interface GitHubGistConnectionSummary {
    username: string;
    gistId: string | null;
    gistUrl: string | null;
    hasToken: boolean;
    scopeWarning?: string;
    revision: string;
}

export interface GitHubGistConnectionInput {
    token?: unknown;
    gistId?: unknown;
    revision?: unknown;
}

export interface GitHubGistVerifiedInfo {
    username: string;
    gistId: string | null;
    gistUrl: string | null;
    scopeWarning?: string;
}

const CLASSIC_PAT_PATTERN = /^ghp_[A-Za-z0-9]{20,255}$/u;
const FINE_GRAINED_PAT_PATTERN = /^github_pat_[A-Za-z0-9_]{20,255}$/u;
const GIST_ID_PATTERN = /^[a-f0-9]{16,64}$/iu;
const USERNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;
const EXCESSIVE_SCOPE_SET = new Set<string>(GITHUB_EXCESSIVE_SCOPES);

export function normalizeGitHubToken(value: unknown, previous?: GitHubGistConnection | null): string {
    if (value === '' && previous?.token) {
        return previous.token;
    }
    if (typeof value !== 'string') {
        throw new GitHubGistError('token', undefined, undefined, '请输入有效的 GitHub Personal Access Token（ghp_ 或 github_pat_ 开头）。');
    }
    const trimmed = value.trim();
    if (!CLASSIC_PAT_PATTERN.test(trimmed) && !FINE_GRAINED_PAT_PATTERN.test(trimmed)) {
        throw new GitHubGistError('token', undefined, undefined, 'GitHub Token 格式无效，仅支持经典 Token（ghp_）或细粒度 Token（github_pat_）。');
    }
    return trimmed;
}

export function normalizeGitHubGistId(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') {
        throw new GitHubGistError('gistId', undefined, undefined, 'Gist ID 格式无效，请填写 16 至 64 位十六进制 ID 或留空自动创建。');
    }
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!GIST_ID_PATTERN.test(trimmed)) {
        throw new GitHubGistError('gistId', undefined, undefined, 'Gist ID 格式无效，请填写 16 至 64 位十六进制 ID 或留空自动创建。');
    }
    return trimmed.toLowerCase();
}

export function sanitizeGitHubGistUrl(url: unknown, username: string, gistId: string | null): string | null {
    if (!gistId) return null;
    if (typeof url === 'string' && url.length <= 512) {
        try {
            const parsed = new URL(url);
            if (parsed.protocol === 'https:' && parsed.hostname === 'gist.github.com' && !parsed.search && !parsed.hash) {
                return parsed.href;
            }
        } catch {
            // 回退到安全拼接地址。
        }
    }
    return `https://gist.github.com/${encodeURIComponent(username)}/${encodeURIComponent(gistId)}`;
}

/** 分析经典 Token 的 X-OAuth-Scopes 响应头，识别缺失 gist 权限与过度授权风险。 */
export function inspectGitHubOAuthScopes(scopeHeader: string | null): {hasGistScope: boolean; scopeWarning?: string} {
    if (scopeHeader === null) {
        // 细粒度 PAT 不返回 X-OAuth-Scopes，跳过经典 Scope 检查。
        return {hasGistScope: true};
    }
    const scopes = scopeHeader
        .split(',')
        .map(item => item.trim().toLowerCase())
        .filter(Boolean);
    const hasGistScope = scopes.includes('gist');
    const excessive = scopes.filter(scope => EXCESSIVE_SCOPE_SET.has(scope));
    if (excessive.length === 0) {
        return {hasGistScope};
    }
    const uniqueExcessive = [...new Set(excessive)];
    return {
        hasGistScope,
        scopeWarning: `当前 Token 包含超出备份所需的额外权限（${uniqueExcessive.join(', ')}），建议更换为仅勾选 gist 权限的最小 Token。`,
    };
}

export function parseGitHubGistConnectionInput(
    input: GitHubGistConnectionInput,
    previous: GitHubGistConnection | null,
    requireRevisionMatch = true,
): {token: string; gistId: string | null} {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new GitHubGistError('token', undefined, undefined, 'GitHub Gist 连接参数无效。');
    }
    if (requireRevisionMatch && input.revision !== (previous?.revision ?? null)) {
        throw new GitHubGistError('changed', undefined, undefined, 'GitHub Gist 连接已在其他页面更新，请刷新后重试。');
    }
    const token = normalizeGitHubToken(input.token, previous);
    const gistId = input.gistId === undefined && previous
        ? previous.gistId
        : normalizeGitHubGistId(input.gistId);
    return {token, gistId};
}

export function buildGitHubGistConnection(
    token: string,
    verified: GitHubGistVerifiedInfo,
    previous: GitHubGistConnection | null,
): GitHubGistConnection {
    const username = verified.username.trim();
    if (!USERNAME_PATTERN.test(username)) {
        throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub 账号信息无效。');
    }
    const gistId = normalizeGitHubGistId(verified.gistId);
    const gistUrl = sanitizeGitHubGistUrl(verified.gistUrl, username, gistId);
    const unchanged = previous !== null
        && previous.token === token
        && previous.username === username
        && previous.gistId === gistId
        && previous.gistUrl === gistUrl
        && previous.scopeWarning === verified.scopeWarning;
    return {
        token,
        username,
        gistId,
        gistUrl,
        ...(verified.scopeWarning ? {scopeWarning: verified.scopeWarning} : {}),
        revision: unchanged ? previous.revision : crypto.randomUUID(),
    };
}

export function githubGistConnectionSummary(value: GitHubGistConnection | null): GitHubGistConnectionSummary | null {
    if (!value) return null;
    return {
        username: value.username,
        gistId: value.gistId,
        gistUrl: value.gistUrl,
        hasToken: Boolean(value.token),
        ...(value.scopeWarning ? {scopeWarning: value.scopeWarning} : {}),
        revision: value.revision,
    };
}

export function createGitHubGistConnectionStore(
    storage: Pick<ConfigStoragePort, 'getItem' | 'setItem' | 'removeItem'>,
) {
    return {
        async read(): Promise<GitHubGistConnection | null> {
            const value = await storage.getItem<GitHubGistConnection>(GITHUB_GIST_CONNECTION_KEY);
            if (!value) return null;
            if (
                typeof value !== 'object'
                || Array.isArray(value)
                || typeof value.revision !== 'string'
                || !value.revision
                || typeof value.username !== 'string'
                || !USERNAME_PATTERN.test(value.username)
            ) {
                throw new GitHubGistError('token', undefined, undefined, '本地保存的 GitHub Gist 连接信息已损坏，请重新配置。');
            }
            const token = normalizeGitHubToken(value.token);
            const gistId = normalizeGitHubGistId(value.gistId);
            const gistUrl = sanitizeGitHubGistUrl(value.gistUrl, value.username, gistId);
            return {
                token,
                username: value.username,
                gistId,
                gistUrl,
                ...(typeof value.scopeWarning === 'string' && value.scopeWarning ? {scopeWarning: value.scopeWarning} : {}),
                revision: value.revision,
            };
        },
        write: (value: GitHubGistConnection) => storage.setItem(GITHUB_GIST_CONNECTION_KEY, value),
        remove: () => storage.removeItem(GITHUB_GIST_CONNECTION_KEY),
    };
}
