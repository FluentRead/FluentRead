/**
 * @file src/platform/github-gist/constants.ts
 * 文件职责：定义 GitHub Gist 加密云备份后端的 API 端点、存储键、文件名、过度权限集合、消息类型与受控错误类。
 * 主要内容：声明 GitHub REST API 地址与版本头、专属 Secret Gist 密文文件名、本地凭据/状态存储键、需要告警的过度 OAuth Scope 列表以及 GitHubGistError。
 * 模块边界：只声明协议常量与错误类型，不包含令牌、用户凭据或网络请求副作用。
 */
import {CloudSyncError} from '@/src/core/config/cloudSync';

export const GITHUB_API_BASE_URL = 'https://api.github.com';
export const GITHUB_API_VERSION = '2022-11-28';
export const GITHUB_GIST_CONNECTION_KEY = 'local:githubGistConnection';
export const GITHUB_GIST_SYNC_STATE_KEY = 'local:githubGistEncryptedSyncState';
export const GITHUB_GIST_BACKUP_FILE = 'fluentread-config.encrypted.json';
export const GITHUB_GIST_DESCRIPTION = 'FluentRead Encrypted Config Backup (Secret)';
export const GITHUB_GIST_MESSAGE_TYPE = 'githubGistConfigSync';

export const GITHUB_EXCESSIVE_SCOPES = [
    'repo',
    'public_repo',
    'repo_deployment',
    'admin:org',
    'write:org',
    'delete_repo',
    'workflow',
    'admin:public_key',
    'admin:repo_hook',
    'admin:org_hook',
    'admin:gpg_key',
    'write:packages',
    'delete:packages',
    'user',
] as const;

export type GitHubGistErrorCode =
    | 'token'
    | 'gistId'
    | 'missing'
    | 'changed'
    | 'auth'
    | 'forbidden'
    | 'rateLimit'
    | 'notFound'
    | 'publicGist'
    | 'conflict'
    | 'version'
    | 'network'
    | 'timeout'
    | 'tooLarge'
    | 'invalidResponse'
    | 'http'
    | 'encryptedOnly'
    | 'verify';

export class GitHubGistError extends CloudSyncError {
    constructor(
        readonly code: GitHubGistErrorCode,
        readonly status?: number,
        readonly retryAfterSeconds?: number,
        message?: string,
    ) {
        super(message ?? `GitHub Gist ${code}`);
    }
}
