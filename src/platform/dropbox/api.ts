/**
 * @file src/platform/dropbox/api.ts
 * 文件职责：在 Dropbox 应用文件夹的固定路径读取、条件写入与条件删除加密配置。
 * 主要内容：下载内容与 rev 版本来自同一响应并声明 conditionalVersion 锁；以 rev 更新、以 add 首次创建、以 files/delete_v2 + parent_rev 安全删除；支持 AbortSignal 中断、流式大小上限与未读响应体清理。
 * 模块边界：不执行 OAuth 或读取本机配置；不反射供应商私密响应，只接受加密信封。
 */
import {
    isConditionalCloudVersion,
    type CloudSyncFile,
    type CloudSyncRemote,
    type CloudSyncSession,
} from '@/src/core/config/cloudSync';
import {cancelResponseReader, cancelUnreadResponseBody, createRuntimeAbortContext} from '@/src/platform/http/runtime';
import {GOOGLE_DRIVE_MAX_BYTES} from '@/src/platform/google-drive/constants';
import {DRIVE_ENCRYPTION_FORMAT} from '@/src/platform/google-drive/encryption';
import {DropboxError} from './auth';
import {DROPBOX_API_BASE, DROPBOX_CONFIG_PATH, DROPBOX_CONTENT_BASE} from './constants';

function metadata(value: unknown): CloudSyncFile {
    const data = value as {'.tag'?: unknown; id?: unknown; rev?: unknown; server_modified?: unknown; size?: unknown} | null;
    if (
        !data
        || (data['.tag'] !== undefined && data['.tag'] !== 'file')
        || typeof data.id !== 'string'
        || !data.id
        || !isConditionalCloudVersion(typeof data.rev === 'string' ? data.rev : undefined)
        || typeof data.server_modified !== 'string'
        || typeof data.size !== 'number'
        || !Number.isFinite(data.size)
        || data.size < 0
    ) {
        throw new DropboxError('file');
    }
    if (data.size > GOOGLE_DRIVE_MAX_BYTES) throw new DropboxError('size');
    return {
        id: data.id,
        version: data.rev as string,
        modifiedTime: data.server_modified,
        conditionalVersion: true,
    };
}

function hasValidDropboxVersion(file: CloudSyncFile): boolean {
    return !file.readOnly && file.conditionalVersion === true && isConditionalCloudVersion(file.version);
}

export function createDropboxApi(fetcher: typeof fetch) {
    async function request<T>(
        session: CloudSyncSession,
        url: string,
        init: RequestInit,
        consume: (response: Response) => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        signal?.throwIfAborted();
        return session.request(async token => {
            signal?.throwIfAborted();
            const context = createRuntimeAbortContext(30_000, signal);
            let response: Response | undefined;
            try {
                response = await fetcher(url, {
                    ...init,
                    method: 'POST',
                    headers: {...init.headers, Authorization: `Bearer ${token}`},
                    credentials: 'omit',
                    cache: 'no-store',
                    redirect: 'error',
                    referrerPolicy: 'no-referrer',
                    signal: context.signal,
                });
                if (!response.ok && response.status !== 409) {
                    if (response.status === 401) throw new DropboxError('expired', 401);
                    if (response.status === 403) throw new DropboxError('permission', 403);
                    if (response.status === 429) throw new DropboxError('rateLimit', 429);
                    throw new DropboxError('request', response.status);
                }
                return await consume(response);
            } catch (error) {
                if (signal?.aborted) throw signal.reason;
                if (error instanceof DropboxError) throw error;
                throw new DropboxError('network');
            } finally {
                if (response) cancelUnreadResponseBody(response);
                context.cleanup();
            }
        }, signal);
    }

    async function read(session: CloudSyncSession, signal?: AbortSignal): Promise<CloudSyncRemote | null> {
        return request(
            session,
            `${DROPBOX_CONTENT_BASE}/files/download`,
            {headers: {'Dropbox-API-Arg': JSON.stringify({path: DROPBOX_CONFIG_PATH})}},
            async response => {
                if (response.status === 409) {
                    const result = await response.json() as {error?: {'.tag'?: unknown; path?: {'.tag'?: unknown}}} | null;
                    if (result?.error?.['.tag'] === 'path' && result.error.path?.['.tag'] === 'not_found') return null;
                    throw new DropboxError('file', 409);
                }
                let parsedMeta: unknown;
                try {
                    parsedMeta = JSON.parse(response.headers.get('Dropbox-API-Result') || 'null');
                } catch {
                    throw new DropboxError('file');
                }
                const file = metadata(parsedMeta);
                if (Number(response.headers.get('content-length')) > GOOGLE_DRIVE_MAX_BYTES) {
                    throw new DropboxError('size');
                }
                const reader = response.body?.getReader();
                if (!reader) throw new DropboxError('file');
                const chunks: Uint8Array[] = [];
                let size = 0;
                let finished = false;
                try {
                    while (true) {
                        const chunk = await reader.read();
                        if (chunk.done) {
                            finished = true;
                            break;
                        }
                        size += chunk.value.byteLength;
                        if (size > GOOGLE_DRIVE_MAX_BYTES) throw new DropboxError('size');
                        chunks.push(chunk.value);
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
                return {file, content: new TextDecoder('utf-8', {fatal: true}).decode(bytes)};
            },
            signal,
        );
    }

    async function write(session: CloudSyncSession, content: string, previous: CloudSyncFile | null): Promise<CloudSyncFile> {
        let envelope: {format?: unknown} | null;
        try {
            envelope = JSON.parse(content);
        } catch {
            throw new DropboxError('encrypted');
        }
        if (
            !envelope
            || typeof envelope !== 'object'
            || envelope.format !== DRIVE_ENCRYPTION_FORMAT
            || new TextEncoder().encode(content).byteLength > GOOGLE_DRIVE_MAX_BYTES
        ) {
            throw new DropboxError('encrypted');
        }
        if (previous && !hasValidDropboxVersion(previous)) throw new DropboxError('file');
        return request(
            session,
            `${DROPBOX_CONTENT_BASE}/files/upload`,
            {
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'Dropbox-API-Arg': JSON.stringify({
                        path: DROPBOX_CONFIG_PATH,
                        mode: previous ? {'.tag': 'update', update: previous.version} : {'.tag': 'add'},
                        autorename: false,
                        strict_conflict: true,
                        mute: true,
                    }),
                },
                body: content,
            },
            async response => {
                if (response.status === 409) throw new DropboxError('conflict', 409);
                return metadata(await response.json());
            },
        );
    }

    async function remove(session: CloudSyncSession, previous: CloudSyncFile): Promise<void> {
        if (!hasValidDropboxVersion(previous)) throw new DropboxError('file');
        await request(
            session,
            `${DROPBOX_API_BASE}/files/delete_v2`,
            {
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({
                    path: DROPBOX_CONFIG_PATH,
                    parent_rev: previous.version,
                }),
            },
            async response => {
                if (response.status === 409) {
                    const result = await response.json() as {
                        error?: {'.tag'?: unknown; path_lookup?: {'.tag'?: unknown}};
                    } | null;
                    if (result?.error?.['.tag'] === 'path_lookup' && result.error.path_lookup?.['.tag'] === 'not_found') {
                        return;
                    }
                    throw new DropboxError('conflict', 409);
                }
            },
        );
    }

    return {read, write, remove};
}
