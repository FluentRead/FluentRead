/**
 * @file src/platform/onedrive/api.ts
 * 文件职责：在 Microsoft OneDrive 应用文件夹中读取、条件上传与条件删除唯一的加密配置文件。
 * 主要内容：限定 Graph API 与微软官方签名传输域名、支持 AbortSignal 中断与流式大小上限、释放未读响应体、强 ETag/条件版本校验、使用上传会话进行冲突保护并在失败时取消临时会话，以及带 If-Match 头的安全删除。
 * 模块边界：不接收明文配置；临时签名下载和上传地址不附加 OAuth 令牌，也不持久化。
 */
import {
    isConditionalCloudVersion,
    strongCloudEtag,
    type CloudSyncFile,
    type CloudSyncRemote,
    type CloudSyncSession,
} from '@/src/core/config/cloudSync';
import {cancelResponseReader, cancelUnreadResponseBody, createRuntimeAbortContext} from '@/src/platform/http/runtime';
import {GOOGLE_DRIVE_MAX_BYTES} from '@/src/platform/google-drive/constants';
import {DRIVE_ENCRYPTION_FORMAT} from '@/src/platform/google-drive/encryption';
import {OneDriveError} from './auth';
import {ONEDRIVE_CONFIG_FILE, ONEDRIVE_GRAPH, ONEDRIVE_TRANSFER_DOMAINS} from './constants';

const FIELDS = 'id,eTag,lastModifiedDateTime,@microsoft.graph.downloadUrl';
export const ONEDRIVE_SIMPLE_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

export interface OneDriveApiOptions {
    simpleUploadMaxBytes?: number;
}

function parseOneDriveEtag(raw: unknown): {etag: string; conditionalVersion?: true} {
    if (typeof raw !== 'string' || !raw || raw === '*' || /^W\//iu.test(raw)) {
        throw new OneDriveError('invalidFile');
    }
    const strong = strongCloudEtag(raw);
    if (strong) return {etag: strong};
    if (isConditionalCloudVersion(raw)) return {etag: raw, conditionalVersion: true};
    throw new OneDriveError('invalidFile');
}

function hasValidOneDriveEtag(file: CloudSyncFile): file is CloudSyncFile & {etag: string} {
    if (file.readOnly || typeof file.etag !== 'string' || !file.etag || file.etag === '*' || /^W\//iu.test(file.etag)) {
        return false;
    }
    return Boolean(strongCloudEtag(file.etag) || (file.conditionalVersion === true && isConditionalCloudVersion(file.etag)));
}

function metadata(value: unknown): CloudSyncFile {
    if (
        !value
        || typeof value !== 'object'
        || !('id' in value)
        || typeof value.id !== 'string'
        || !value.id
        || !('eTag' in value)
        || !('lastModifiedDateTime' in value)
        || typeof value.lastModifiedDateTime !== 'string'
    ) {
        throw new OneDriveError('invalidFile');
    }
    const parsedEtag = parseOneDriveEtag(value.eTag);
    return {
        id: value.id,
        etag: parsedEtag.etag,
        version: parsedEtag.etag,
        modifiedTime: value.lastModifiedDateTime,
        ...(parsedEtag.conditionalVersion ? {conditionalVersion: true as const} : {}),
    };
}

export function validateOneDriveTransferUrl(value: unknown): string {
    if (typeof value !== 'string') throw new OneDriveError('invalidFile');
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new OneDriveError('invalidFile');
    }
    const host = url.hostname.toLowerCase();
    const allowed = ONEDRIVE_TRANSFER_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`));
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || !allowed) {
        throw new OneDriveError('invalidFile');
    }
    return url.href;
}

export function createOneDriveApi(fetcher: typeof fetch, apiOptions: OneDriveApiOptions = {}) {
    const simpleUploadMaxBytes = apiOptions.simpleUploadMaxBytes ?? ONEDRIVE_SIMPLE_UPLOAD_MAX_BYTES;
    async function request<T>(
        session: CloudSyncSession,
        url: string,
        init: RequestInit,
        consume: (response: Response) => Promise<T>,
        options: {signed?: boolean; allowMissing?: boolean} = {},
    ): Promise<T> {
        const callerSignal = init.signal ?? undefined;
        callerSignal?.throwIfAborted();
        const execute = async (token?: string): Promise<T> => {
            callerSignal?.throwIfAborted();
            const context = createRuntimeAbortContext(options.signed ? 60_000 : 30_000, callerSignal);
            let response: Response | undefined;
            try {
                response = await fetcher(url, {
                    ...init,
                    headers: {
                        ...init.headers,
                        ...(token ? {Authorization: `Bearer ${token}`} : {}),
                    },
                    redirect: 'error',
                    credentials: 'omit',
                    cache: 'no-store',
                    referrerPolicy: 'no-referrer',
                    signal: context.signal,
                });
                if (!response.ok && !(options.allowMissing && response.status === 404)) {
                    if (response.status === 401) throw new OneDriveError('authorizationExpired', 401);
                    if (response.status === 403) throw new OneDriveError('accessDenied', 403);
                    if (response.status === 404) throw new OneDriveError('notFound', 404);
                    if (response.status === 409 || response.status === 412) throw new OneDriveError('cloudChanged', response.status);
                    if (response.status === 429) throw new OneDriveError('rateLimit', 429);
                    if (response.status === 507) throw new OneDriveError('quotaExceeded', 507);
                    throw new OneDriveError('requestFailed', response.status);
                }
                return await consume(response);
            } catch (error) {
                if (callerSignal?.aborted) throw callerSignal.reason;
                if (error instanceof OneDriveError) throw error;
                throw new OneDriveError('networkFailed');
            } finally {
                if (response) cancelUnreadResponseBody(response);
                context.cleanup();
            }
        };
        // 预签名传输地址不附带 OAuth 令牌，也不应经由 session.request 触发 401 令牌吊销与重登。
        if (options.signed) return execute();
        return session.request(token => execute(token), callerSignal);
    }

    const json = (session: CloudSyncSession, path: string, init: RequestInit = {}) =>
        request<unknown>(session, `${ONEDRIVE_GRAPH}${path}`, init, response => response.json());

    async function folder(session: CloudSyncSession, signal?: AbortSignal): Promise<string> {
        let value: unknown;
        try {
            value = await json(session, '/me/drive/special/approot?$select=id', {signal});
        } catch (error) {
            if (error instanceof OneDriveError && error.status === 404) throw new OneDriveError('driveUnavailable', 404);
            throw error;
        }
        if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !value.id) {
            throw new OneDriveError('invalidFile');
        }
        return value.id;
    }

    async function read(session: CloudSyncSession, signal?: AbortSignal): Promise<CloudSyncRemote | null> {
        const root = await folder(session, signal);
        let value: unknown;
        try {
            value = await json(session, `/me/drive/items/${encodeURIComponent(root)}:/${ONEDRIVE_CONFIG_FILE}?$select=${FIELDS}`, {signal});
        } catch (error) {
            if (error instanceof OneDriveError && error.status === 404) return null;
            throw error;
        }
        const before = metadata(value);
        const download = validateOneDriveTransferUrl((value as Record<string, unknown>)['@microsoft.graph.downloadUrl']);
        const content = await request(session, download, {signal}, async response => {
            if (Number(response.headers.get('content-length')) > GOOGLE_DRIVE_MAX_BYTES) {
                throw new OneDriveError('tooLarge');
            }
            const reader = response.body?.getReader();
            if (!reader) throw new OneDriveError('invalidFile');
            const chunks: Uint8Array[] = [];
            let length = 0;
            let finished = false;
            try {
                while (true) {
                    const chunk = await reader.read();
                    if (chunk.done) {
                        finished = true;
                        break;
                    }
                    length += chunk.value.byteLength;
                    if (length > GOOGLE_DRIVE_MAX_BYTES) throw new OneDriveError('tooLarge');
                    chunks.push(chunk.value);
                }
            } finally {
                if (finished) reader.releaseLock();
                else cancelResponseReader(reader);
            }
            const bytes = new Uint8Array(length);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
            return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
        }, {signed: true});
        const after = metadata(await json(session, `/me/drive/items/${encodeURIComponent(before.id)}?$select=${FIELDS}`, {signal}));
        if (after.id !== before.id || after.version !== before.version) {
            throw new OneDriveError('cloudChanged');
        }
        return {file: after, content};
    }

    async function write(session: CloudSyncSession, content: string, previous: CloudSyncFile | null): Promise<CloudSyncFile> {
        let envelope: unknown;
        try {
            envelope = JSON.parse(content);
        } catch {
            throw new OneDriveError('encryptedOnly');
        }
        const bytes = new TextEncoder().encode(content);
        if (!envelope || typeof envelope !== 'object' || !('format' in envelope) || envelope.format !== DRIVE_ENCRYPTION_FORMAT) {
            throw new OneDriveError('encryptedOnly');
        }
        if (bytes.length > GOOGLE_DRIVE_MAX_BYTES) throw new OneDriveError('tooLarge');
        if (previous && !hasValidOneDriveEtag(previous)) throw new OneDriveError('invalidFile');
        if (bytes.length <= simpleUploadMaxBytes) {
            if (previous) {
                return await request(
                    session,
                    `${ONEDRIVE_GRAPH}/me/drive/items/${encodeURIComponent(previous.id)}/content`,
                    {
                        method: 'PUT',
                        headers: {
                            'Content-Type': 'application/json; charset=utf-8',
                            'If-Match': previous.etag,
                        },
                        body: bytes,
                    },
                    async response => metadata(await response.json()),
                );
            }
            const root = await folder(session);
            return await request(
                session,
                `${ONEDRIVE_GRAPH}/me/drive/items/${encodeURIComponent(root)}:/${ONEDRIVE_CONFIG_FILE}:/content?@microsoft.graph.conflictBehavior=fail`,
                {
                    method: 'PUT',
                    headers: {'Content-Type': 'application/json; charset=utf-8'},
                    body: bytes,
                },
                async response => metadata(await response.json()),
            );
        }
        const path = previous
            ? `/me/drive/items/${encodeURIComponent(previous.id)}/createUploadSession`
            : `/me/drive/items/${encodeURIComponent(await folder(session))}:/${ONEDRIVE_CONFIG_FILE}:/createUploadSession`;
        const created = await json(session, path, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(previous ? {'If-Match': previous.etag!} : {}),
            },
            body: JSON.stringify({
                item: {
                    name: ONEDRIVE_CONFIG_FILE,
                    '@microsoft.graph.conflictBehavior': previous ? 'replace' : 'fail',
                },
            }),
        });
        const upload = validateOneDriveTransferUrl(
            created && typeof created === 'object' && 'uploadUrl' in created ? created.uploadUrl : undefined,
        );
        try {
            // 预览后和创建会话后各检查一次版本；首次创建由服务端拒绝同名覆盖。
            if (previous) {
                const current = metadata(await json(session, `/me/drive/items/${encodeURIComponent(previous.id)}?$select=${FIELDS}`));
                if (current.id !== previous.id || current.etag !== previous.etag) {
                    throw new OneDriveError('cloudChanged');
                }
            }
            return await request(session, upload, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`,
                },
                body: bytes,
            }, async response => {
                if (response.status !== 200 && response.status !== 201) throw new OneDriveError('requestFailed', response.status);
                return metadata(await response.json());
            }, {signed: true});
        } catch (error) {
            // 失败时取消临时上传会话；删除会话不会删除既有配置文件。
            const cancelContext = createRuntimeAbortContext(10_000);
            try {
                const cancelResponse = await fetcher(upload, {
                    method: 'DELETE',
                    redirect: 'error',
                    credentials: 'omit',
                    cache: 'no-store',
                    referrerPolicy: 'no-referrer',
                    signal: cancelContext.signal,
                });
                cancelUnreadResponseBody(cancelResponse);
            } catch {
                // 原错误优先。
            } finally {
                cancelContext.cleanup();
            }
            throw error;
        }
    }

    async function remove(session: CloudSyncSession, previous: CloudSyncFile): Promise<void> {
        if (!hasValidOneDriveEtag(previous)) throw new OneDriveError('invalidFile');
        await request(
            session,
            `${ONEDRIVE_GRAPH}/me/drive/items/${encodeURIComponent(previous.id)}`,
            {
                method: 'DELETE',
                headers: {'If-Match': previous.etag},
            },
            async () => undefined,
            {allowMissing: true},
        );
    }

    return {read, write, remove};
}
