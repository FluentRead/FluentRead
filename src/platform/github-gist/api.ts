/**
 * @file src/platform/github-gist/api.ts
 * 文件职责：通过 GitHub REST API 安全读写与条件删除 Secret Gist 中的 FluentRead 加密配置信封。
 * 主要内容：测试 Token 身份并审查过度权限 Scope；强制只创建与写入私密 Gist（public === false），发现公开 Gist 一律拒绝读写；
 * 支持指定 Gist ID 或自动发现已有 FluentRead Secret Gist，采用 history[0].version 乐观锁防并发覆盖，执行响应流大小限制、AbortSignal 取消与速率限制错误映射。
 * 模块边界：只消费后台 GitHubGistSession 与密文信封，不读取业务配置，不持久化令牌，也不包含 UI 逻辑。
 */
import {cancelResponseReader, cancelUnreadResponseBody, createRuntimeAbortContext} from '@/src/platform/http/runtime';
import {canMutateCloudFile, isConditionalCloudVersion, type CloudSyncFile, type CloudSyncRemote} from '@/src/core/config/cloudSync';
import {GOOGLE_DRIVE_MAX_BYTES} from '@/src/platform/google-drive/constants';
import {DRIVE_ENCRYPTION_FORMAT} from '@/src/platform/google-drive/encryption';
import {
    GITHUB_API_BASE_URL,
    GITHUB_API_VERSION,
    GITHUB_GIST_BACKUP_FILE,
    GITHUB_GIST_DESCRIPTION,
    GitHubGistError,
} from './constants';
import {
    inspectGitHubOAuthScopes,
    sanitizeGitHubGistUrl,
    type GitHubGistVerifiedInfo,
} from './connection';
import {createGitHubGistSession, type GitHubGistSession} from './auth';

export interface GitHubGistApiOptions {
    timeoutMs?: number;
    maxBytes?: number;
    apiBaseUrl?: string;
}

interface GitHubUserPayload {
    login?: unknown;
}

interface GitHubGistFilePayload {
    content?: unknown;
    truncated?: unknown;
    raw_url?: unknown;
}

interface GitHubGistHistoryPayload {
    version?: unknown;
}

interface GitHubGistPayload {
    id?: unknown;
    public?: unknown;
    html_url?: unknown;
    updated_at?: unknown;
    files?: Record<string, GitHubGistFilePayload | null> | null;
    history?: GitHubGistHistoryPayload[] | null;
}

const METADATA_LIMIT = 512 * 1024;
const RAW_GIST_HOST = 'gist.githubusercontent.com';
const MAX_GIST_DISCOVERY_PAGES = 10;

function parseNextGistPagePath(linkHeader: string | null, baseUrl: string): string | null {
    if (!linkHeader) return null;
    const expectedBase = new URL(baseUrl);
    const expectedPath = `${expectedBase.pathname.replace(/\/+$/u, '')}/gists`;
    for (const part of linkHeader.split(',')) {
        const match = /^<([^>]+)>;\s*rel="next"$/u.exec(part.trim());
        if (!match) continue;
        try {
            const parsed = new URL(match[1]!);
            if (parsed.origin === expectedBase.origin && parsed.pathname === expectedPath) {
                return `/gists${parsed.search}`;
            }
        } catch {
            return null;
        }
    }
    return null;
}

function parseRetryAfter(response: Response): number | undefined {
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter && /^\d+$/u.test(retryAfter.trim())) {
        return Number(retryAfter.trim());
    }
    const resetHeader = response.headers.get('x-ratelimit-reset');
    if (resetHeader && /^\d+$/u.test(resetHeader.trim())) {
        const delta = Math.ceil(Number(resetHeader.trim()) - Date.now() / 1000);
        return delta > 0 ? delta : 60;
    }
    return undefined;
}

function mapHttpFailure(response: Response): GitHubGistError {
    const status = response.status;
    if (status === 401) {
        return new GitHubGistError('auth', status, undefined, 'GitHub Token 无效或已过期，请重新生成并更新。');
    }
    if (status === 429) {
        return new GitHubGistError('rateLimit', status, parseRetryAfter(response), 'GitHub API 请求过于频繁，请稍后再试。');
    }
    if (status === 403) {
        const remaining = response.headers.get('x-ratelimit-remaining');
        if (remaining === '0' || response.headers.get('retry-after')) {
            return new GitHubGistError('rateLimit', status, parseRetryAfter(response), '已触发 GitHub API 速率限制，请稍后重试。');
        }
        return new GitHubGistError('forbidden', status, undefined, 'GitHub Token 缺少访问 Gist 所需的权限。');
    }
    if (status === 404) {
        return new GitHubGistError('notFound', status, undefined, '未找到对应的 Secret Gist，请确认 Gist ID 或 Token 权限。');
    }
    if (status === 409 || status === 412 || status === 422) {
        return new GitHubGistError('conflict', status, undefined, 'GitHub Gist 版本冲突或请求被拒绝，请重新预览后再操作。');
    }
    return new GitHubGistError('http', status, undefined, `GitHub API 返回异常状态（HTTP ${status}）。`);
}

function assertEncryptedEnvelope(content: string, maxBytes: number): void {
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        throw new GitHubGistError('encryptedOnly', undefined, undefined, 'GitHub Gist 只允许写入加密配置信封。');
    }
    if (
        !parsed
        || typeof parsed !== 'object'
        || !('format' in parsed)
        || parsed.format !== DRIVE_ENCRYPTION_FORMAT
        || !('ciphertext' in parsed)
        || typeof parsed.ciphertext !== 'string'
        || !parsed.ciphertext
        || new TextEncoder().encode(content).byteLength > maxBytes
    ) {
        throw new GitHubGistError('encryptedOnly', undefined, undefined, 'GitHub Gist 只允许写入合规大小的加密配置信封。');
    }
}

function assertSecretGist(gist: GitHubGistPayload): asserts gist is GitHubGistPayload & {id: string; public: false} {
    if (!gist || typeof gist !== 'object' || typeof gist.id !== 'string' || !gist.id) {
        throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub 返回的 Gist 结构无效。');
    }
    // 关键隐私护栏：严禁读写任何公开 Gist（public !== false）。
    if (gist.public !== false) {
        throw new GitHubGistError('publicGist', undefined, undefined, '出于安全保护，FluentRead 拒绝读写公开 Gist；请使用 Secret Gist。');
    }
}

function extractGistVersion(gist: GitHubGistPayload): string {
    const commitSha = Array.isArray(gist.history) ? gist.history[0]?.version : undefined;
    if (typeof commitSha === 'string' && isConditionalCloudVersion(commitSha)) {
        return commitSha;
    }
    if (typeof gist.updated_at === 'string' && isConditionalCloudVersion(gist.updated_at)) {
        return gist.updated_at;
    }
    throw new GitHubGistError('version', undefined, undefined, 'GitHub Gist 缺少可用的版本标识。');
}

function parseJsonObject<T>(text: string): T {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub API 返回了无法解析的 JSON。');
    }
    if (!parsed || typeof parsed !== 'object') {
        throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub API 返回结构无效。');
    }
    return parsed as T;
}

export function createGitHubGistApi(fetcher: typeof fetch, options: GitHubGistApiOptions = {}) {
    const maxBytes = options.maxBytes ?? GOOGLE_DRIVE_MAX_BYTES;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const baseUrl = (options.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/u, '');

    async function consumeText(response: Response, limit: number): Promise<string> {
        const declared = Number(response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > limit) {
            throw new GitHubGistError('tooLarge', undefined, undefined, 'GitHub Gist 响应超出安全大小上限。');
        }
        const reader = response.body?.getReader();
        if (!reader) {
            throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub API 响应正文缺失。');
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        let finished = false;
        try {
            while (true) {
                const part = await reader.read();
                if (part.done) {
                    finished = true;
                    break;
                }
                size += part.value.byteLength;
                if (size > limit) {
                    throw new GitHubGistError('tooLarge', undefined, undefined, 'GitHub Gist 响应超出安全大小上限。');
                }
                chunks.push(part.value);
            }
        } finally {
            if (finished) reader.releaseLock();
            else cancelResponseReader(reader);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    }

    async function rawRequest<T>(
        url: string,
        init: RequestInit,
        consume: (response: Response) => Promise<T>,
    ): Promise<T> {
        init.signal?.throwIfAborted();
        const context = createRuntimeAbortContext(timeoutMs, init.signal ?? undefined);
        return (async () => {
            let response: Response | undefined;
            let requestError: GitHubGistError | undefined;
            try {
                response = await fetcher(url, {
                    ...init,
                    signal: context.signal,
                    redirect: 'error',
                    credentials: 'omit',
                    cache: 'no-store',
                    referrerPolicy: 'no-referrer',
                });
                return await consume(response);
            } catch (error) {
                if (error instanceof DOMException && error.name === 'AbortError' && init.signal?.aborted) {
                    throw error;
                }
                requestError = error instanceof GitHubGistError
                    ? error
                    : new GitHubGistError(
                        context.signal.aborted ? 'timeout' : 'network',
                        undefined,
                        undefined,
                        context.signal.aborted ? 'GitHub API 请求超时，请稍后重试。' : '无法连接到 GitHub API，请检查网络。',
                    );
            } finally {
                if (response) cancelUnreadResponseBody(response);
            }
            throw requestError;
        })().finally(context.cleanup);
    }

    async function apiRequest<T>(
        session: GitHubGistSession,
        path: string,
        init: RequestInit,
        consume: (response: Response) => Promise<T>,
    ): Promise<T> {
        init.signal?.throwIfAborted();
        return session.request(async authorization => {
            const headers: Record<string, string> = {
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': GITHUB_API_VERSION,
                Authorization: authorization,
                ...(init.headers as Record<string, string> | undefined),
            };
            return rawRequest(`${baseUrl}${path}`, {...init, headers}, consume);
        }, init.signal ?? undefined);
    }

    async function fetchGistById(session: GitHubGistSession, gistId: string, signal?: AbortSignal): Promise<(GitHubGistPayload & {id: string; public: false}) | null> {
        return apiRequest(session, `/gists/${encodeURIComponent(gistId)}`, {method: 'GET', signal}, async response => {
            if (response.status === 404) return null;
            if (response.status !== 200) throw mapHttpFailure(response);
            const gist = parseJsonObject<GitHubGistPayload>(await consumeText(response, maxBytes + METADATA_LIMIT));
            assertSecretGist(gist);
            return gist;
        });
    }

    async function discoverFluentReadSecretGist(session: GitHubGistSession, signal?: AbortSignal): Promise<GitHubGistPayload | null> {
        let nextPath: string | null = '/gists?per_page=100';
        const matches: GitHubGistPayload[] = [];
        for (let page = 0; page < MAX_GIST_DISCOVERY_PAGES && nextPath; page++) {
            const currentPath: string = nextPath;
            nextPath = await apiRequest(session, currentPath, {method: 'GET', signal}, async (response): Promise<string | null> => {
                if (response.status !== 200) throw mapHttpFailure(response);
                const list = parseJsonObject<unknown>(await consumeText(response, METADATA_LIMIT * 4));
                if (!Array.isArray(list)) {
                    throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub Gist 列表结构无效。');
                }
                for (const entry of list) {
                    if (!entry || typeof entry !== 'object') continue;
                    const gist = entry as GitHubGistPayload;
                    if (gist.public !== false || typeof gist.id !== 'string' || !gist.id) continue;
                    if (gist.files && typeof gist.files === 'object' && Object.prototype.hasOwnProperty.call(gist.files, GITHUB_GIST_BACKUP_FILE)) {
                        matches.push(gist);
                        if (matches.length > 1) {
                            throw new GitHubGistError('conflict', 409, undefined, '发现多个包含 FluentRead 备份的 Secret Gist，请手动指定要使用的 Gist ID 或清理重复 Gist。');
                        }
                    }
                }
                return parseNextGistPagePath(response.headers.get('link'), baseUrl);
            });
        }
        return matches[0] ?? null;
    }

    async function readBackupFileContent(gist: GitHubGistPayload, signal?: AbortSignal): Promise<string | null> {
        const file = gist.files && typeof gist.files === 'object' ? gist.files[GITHUB_GIST_BACKUP_FILE] : undefined;
        if (!file || typeof file !== 'object') return null;
        if (file.truncated === true) {
            if (typeof file.raw_url !== 'string') {
                throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub Gist 大文件缺少安全下载地址。');
            }
            let parsedRawUrl: URL;
            try {
                parsedRawUrl = new URL(file.raw_url);
            } catch {
                throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub Gist 原始文件地址无效。');
            }
            if (parsedRawUrl.protocol !== 'https:' || parsedRawUrl.hostname !== RAW_GIST_HOST) {
                throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub Gist 原始文件来源不受信任。');
            }
            // 不向 gist.githubusercontent.com 发送 PAT，仅下载不可猜测路径的原始密文。
            return rawRequest(parsedRawUrl.href, {method: 'GET', signal}, async response => {
                if (response.status !== 200) throw mapHttpFailure(response);
                return consumeText(response, maxBytes);
            });
        }
        if (typeof file.content !== 'string') {
            throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub Gist 备份文件内容无效。');
        }
        if (new TextEncoder().encode(file.content).byteLength > maxBytes) {
            throw new GitHubGistError('tooLarge', undefined, undefined, 'GitHub Gist 备份文件超出安全大小上限。');
        }
        return file.content;
    }

    async function test(input: {token: string; gistId: string | null}, signal?: AbortSignal): Promise<GitHubGistVerifiedInfo> {
        const tempConnection = {
            token: input.token,
            username: 'pending',
            gistId: input.gistId,
            gistUrl: null,
            revision: 'test',
        };
        const session = createGitHubGistSession(tempConnection, async () => tempConnection);
        const userInfo = await apiRequest(session, '/user', {method: 'GET', signal}, async response => {
            if (response.status !== 200) throw mapHttpFailure(response);
            const scopeAudit = inspectGitHubOAuthScopes(response.headers.get('x-oauth-scopes'));
            if (!scopeAudit.hasGistScope) {
                throw new GitHubGistError('forbidden', 403, undefined, '该 GitHub Token 缺少 gist 权限，请勾选 gist 权限后重试。');
            }
            const payload = parseJsonObject<GitHubUserPayload>(await consumeText(response, METADATA_LIMIT));
            if (typeof payload.login !== 'string' || !payload.login.trim()) {
                throw new GitHubGistError('invalidResponse', undefined, undefined, 'GitHub 用户响应缺少用户名。');
            }
            return {
                username: payload.login.trim(),
                scopeWarning: scopeAudit.scopeWarning,
            };
        });

        if (input.gistId) {
            const gist = await fetchGistById(session, input.gistId, signal);
            if (!gist) {
                throw new GitHubGistError('notFound', 404, undefined, '未找到指定的 Secret Gist，请检查 Gist ID。');
            }
            return {
                username: userInfo.username,
                gistId: gist.id,
                gistUrl: sanitizeGitHubGistUrl(gist.html_url, userInfo.username, gist.id),
                ...(userInfo.scopeWarning ? {scopeWarning: userInfo.scopeWarning} : {}),
            };
        }

        const discovered = await discoverFluentReadSecretGist(session, signal);
        const gistId = typeof discovered?.id === 'string' ? discovered.id : null;
        return {
            username: userInfo.username,
            gistId,
            gistUrl: sanitizeGitHubGistUrl(discovered?.html_url, userInfo.username, gistId),
            ...(userInfo.scopeWarning ? {scopeWarning: userInfo.scopeWarning} : {}),
        };
    }

    async function read(session: GitHubGistSession, signal?: AbortSignal): Promise<CloudSyncRemote | null> {
        let gist: GitHubGistPayload | null = null;
        if (session.connection.gistId) {
            gist = await fetchGistById(session, session.connection.gistId, signal);
        } else {
            const discovered = await discoverFluentReadSecretGist(session, signal);
            if (discovered && typeof discovered.id === 'string') {
                gist = await fetchGistById(session, discovered.id, signal);
            }
        }
        if (!gist) return null;
        assertSecretGist(gist);
        const content = await readBackupFileContent(gist, signal);
        if (content === null) return null;
        const version = extractGistVersion(gist);
        const modifiedTime = typeof gist.updated_at === 'string' ? gist.updated_at : '';
        return {
            file: {
                id: gist.id,
                version,
                modifiedTime,
                conditionalVersion: true,
                contentGuard: true,
            },
            content,
        };
    }

    async function write(session: GitHubGistSession, content: string, previous: CloudSyncFile | null): Promise<CloudSyncFile> {
        assertEncryptedEnvelope(content, maxBytes);
        let updated: GitHubGistPayload;

        if (!previous) {
            const existing = session.connection.gistId
                ? await fetchGistById(session, session.connection.gistId)
                : null;
            if (existing) {
                assertSecretGist(existing);
                if (existing.files && Object.prototype.hasOwnProperty.call(existing.files, GITHUB_GIST_BACKUP_FILE)) {
                    throw new GitHubGistError('conflict', 409, undefined, 'Secret Gist 中已存在云端备份，请重新预览后再保存。');
                }
                updated = await apiRequest(session, `/gists/${encodeURIComponent(existing.id)}`, {
                    method: 'PATCH',
                    headers: {'Content-Type': 'application/json; charset=utf-8'},
                    body: JSON.stringify({
                        files: {[GITHUB_GIST_BACKUP_FILE]: {content}},
                    }),
                }, async response => {
                    if (response.status !== 200) throw mapHttpFailure(response);
                    return parseJsonObject<GitHubGistPayload>(await consumeText(response, maxBytes + METADATA_LIMIT));
                });
            } else {
                const discovered = await discoverFluentReadSecretGist(session);
                if (discovered) {
                    throw new GitHubGistError('conflict', 409, undefined, '账号下已存在 FluentRead Secret Gist 备份，请重新预览后再保存。');
                }
                // 关键隐私护栏：始终显式创建 Secret Gist（public: false）。
                updated = await apiRequest(session, '/gists', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json; charset=utf-8'},
                    body: JSON.stringify({
                        description: GITHUB_GIST_DESCRIPTION,
                        public: false,
                        files: {[GITHUB_GIST_BACKUP_FILE]: {content}},
                    }),
                }, async response => {
                    if (response.status !== 201) throw mapHttpFailure(response);
                    return parseJsonObject<GitHubGistPayload>(await consumeText(response, maxBytes + METADATA_LIMIT));
                });
            }
        } else {
            if (!canMutateCloudFile(previous)) {
                throw new GitHubGistError('version', undefined, undefined, 'GitHub Gist 备份缺少有效的版本锁，已阻止覆盖。');
            }
            const current = await fetchGistById(session, previous.id);
            if (!current) {
                throw new GitHubGistError('conflict', 409, undefined, '目标 Secret Gist 已被删除或不可访问，请重新预览。');
            }
            assertSecretGist(current);
            if (extractGistVersion(current) !== previous.version) {
                throw new GitHubGistError('conflict', 409, undefined, 'GitHub Gist 备份已由其他设备更新，请重新预览后再保存。');
            }
            updated = await apiRequest(session, `/gists/${encodeURIComponent(previous.id)}`, {
                method: 'PATCH',
                headers: {'Content-Type': 'application/json; charset=utf-8'},
                body: JSON.stringify({
                    files: {[GITHUB_GIST_BACKUP_FILE]: {content}},
                }),
            }, async response => {
                if (response.status !== 200) throw mapHttpFailure(response);
                return parseJsonObject<GitHubGistPayload>(await consumeText(response, maxBytes + METADATA_LIMIT));
            });
        }

        assertSecretGist(updated);
        const verifiedContent = await readBackupFileContent(updated);
        if (verifiedContent !== content) {
            throw new GitHubGistError('verify', undefined, undefined, 'GitHub Gist 写入后内容核验不一致，请重新预览确认。');
        }
        const version = extractGistVersion(updated);
        const modifiedTime = typeof updated.updated_at === 'string' ? updated.updated_at : '';
        return {
            id: updated.id,
            version,
            modifiedTime,
            conditionalVersion: true,
        };
    }

    async function remove(session: GitHubGistSession, previous: CloudSyncFile, hooks?: {onGistDeleted?: () => void}): Promise<void> {
        if (!canMutateCloudFile(previous)) {
            throw new GitHubGistError('version', undefined, undefined, 'GitHub Gist 备份缺少有效的版本锁，已阻止删除。');
        }
        const current = await fetchGistById(session, previous.id);
        if (!current) {
            hooks?.onGistDeleted?.();
            return;
        }
        assertSecretGist(current);
        if (extractGistVersion(current) !== previous.version) {
            throw new GitHubGistError('conflict', 409, undefined, 'GitHub Gist 备份已变化，请重新检查后再删除。');
        }
        const files = current.files && typeof current.files === 'object' ? current.files : {};
        const fileNames = Object.keys(files);
        if (!fileNames.includes(GITHUB_GIST_BACKUP_FILE)) return;

        if (fileNames.length === 1) {
            await apiRequest(session, `/gists/${encodeURIComponent(previous.id)}`, {method: 'DELETE'}, async response => {
                if (![204, 404].includes(response.status)) throw mapHttpFailure(response);
            });
            hooks?.onGistDeleted?.();
            return;
        }
        await apiRequest(session, `/gists/${encodeURIComponent(previous.id)}`, {
            method: 'PATCH',
            headers: {'Content-Type': 'application/json; charset=utf-8'},
            body: JSON.stringify({
                files: {[GITHUB_GIST_BACKUP_FILE]: null},
            }),
        }, async response => {
            if (![200, 404].includes(response.status)) throw mapHttpFailure(response);
        });
    }

    return {test, read, write, remove};
}
