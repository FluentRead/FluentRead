import {afterEach, describe, expect, it, vi} from 'vitest';
import {canMutateCloudFile, type CloudSyncFile, type CloudSyncSession} from '@/src/core/config/cloudSync';
import {GOOGLE_DRIVE_MAX_BYTES} from '@/src/platform/google-drive/constants';
import {DRIVE_ENCRYPTION_FORMAT} from '@/src/platform/google-drive/encryption';
import {createDropboxApi} from '@/src/platform/dropbox/api';
import {DropboxError} from '@/src/platform/dropbox/auth';
import {DROPBOX_API_BASE, DROPBOX_CONFIG_PATH, DROPBOX_CONTENT_BASE} from '@/src/platform/dropbox/constants';

const session: CloudSyncSession = {
    account: {id: 'dropbox:dbid:AAA111', email: 'db@example.invalid'},
    request: (operation, signal) => {
        signal?.throwIfAborted();
        return operation('synthetic-dropbox-token');
    },
};

const encrypted = JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, v: 2, data: 'ciphertext'});
const fileMeta = {
    id: 'id:dropbox-file-1',
    rev: '015f43c2a1b2c3d',
    server_modified: '2026-12-04T12:00:00Z',
    size: encrypted.length,
};

function downloadResponse(body: BodyInit | null = encrypted, meta: unknown = fileMeta, extraHeaders: Record<string, string> = {}) {
    return new Response(body, {
        status: 200,
        headers: {
            'Dropbox-API-Result': JSON.stringify(meta),
            ...extraHeaders,
        },
    });
}

afterEach(() => {
    vi.useRealTimers();
});

describe('Dropbox App Folder API', () => {
    it('reads file with conditionalVersion: true and treats explicit path/not_found as null', async () => {
        const fetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(JSON.stringify({error: {'.tag': 'path', path: {'.tag': 'not_found'}}}), {status: 409}))
            .mockResolvedValueOnce(downloadResponse(new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('chunk-1-'));
                    controller.enqueue(new TextEncoder().encode('chunk-2'));
                    controller.close();
                },
            })));
        const api = createDropboxApi(fetcher);

        expect(await api.read(session)).toBeNull();

        const remote = await api.read(session);
        expect(remote).toEqual({
            file: {
                id: fileMeta.id,
                version: fileMeta.rev,
                modifiedTime: fileMeta.server_modified,
                conditionalVersion: true,
            },
            content: 'chunk-1-chunk-2',
        });
        expect(canMutateCloudFile(remote!.file)).toBe(true);
        expect(fetcher.mock.calls[1]![0]).toBe(`${DROPBOX_CONTENT_BASE}/files/download`);
        expect(JSON.parse((fetcher.mock.calls[1]![1]!.headers as Record<string, string>)['Dropbox-API-Arg'])).toEqual({
            path: DROPBOX_CONFIG_PATH,
        });
        expect(fetcher.mock.calls[1]![1]).toMatchObject({
            method: 'POST',
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
        });

        // Non-not_found 409 errors fail with file error
        for (const payload of [
            {error: {'.tag': 'path', path: {'.tag': 'not_file'}}},
            {error: {'.tag': 'other'}},
            null,
        ]) {
            const badApi = createDropboxApi(vi.fn(async () => new Response(JSON.stringify(payload), {status: 409})));
            await expect(badApi.read(session)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.file',
                status: 409,
            });
        }
    });

    it('rejects malformed metadata, invalid headers, null bodies, and oversized streams', async () => {
        for (const badMeta of [
            null,
            {},
            {...fileMeta, '.tag': 'folder'},
            {...fileMeta, id: ''},
            {...fileMeta, rev: ''},
            {...fileMeta, rev: 123},
            {...fileMeta, rev: 'bad space'},
            {...fileMeta, server_modified: 123},
            {...fileMeta, size: -1},
            {...fileMeta, size: '10'},
        ]) {
            const api = createDropboxApi(vi.fn(async () => downloadResponse('x', badMeta)));
            await expect(api.read(session)).rejects.toMatchObject({errorKey: 'settings.dropbox.error.file'});
        }

        // Size > max in metadata, content-length, or streamed chunks
        await expect(createDropboxApi(vi.fn(async () => downloadResponse('x', {...fileMeta, size: GOOGLE_DRIVE_MAX_BYTES + 1}))).read(session))
            .rejects.toMatchObject({errorKey: 'settings.dropbox.error.size'});
        await expect(createDropboxApi(vi.fn(async () => downloadResponse('x', fileMeta, {'content-length': String(GOOGLE_DRIVE_MAX_BYTES + 1)}))).read(session))
            .rejects.toMatchObject({errorKey: 'settings.dropbox.error.size'});
        await expect(createDropboxApi(vi.fn(async () => downloadResponse(new Uint8Array(GOOGLE_DRIVE_MAX_BYTES + 1)))).read(session))
            .rejects.toMatchObject({errorKey: 'settings.dropbox.error.size'});

        // Explicit .tag: 'file' succeeds; null body & broken header fail
        expect((await createDropboxApi(vi.fn(async () => downloadResponse('ok', {...fileMeta, '.tag': 'file'}))).read(session))?.content).toBe('ok');
        await expect(createDropboxApi(vi.fn(async () => downloadResponse(null))).read(session))
            .rejects.toMatchObject({errorKey: 'settings.dropbox.error.file'});
        await expect(createDropboxApi(vi.fn(async () => new Response('x', {headers: {'Dropbox-API-Result': '{broken'}}))).read(session))
            .rejects.toMatchObject({errorKey: 'settings.dropbox.error.file'});
        await expect(createDropboxApi(vi.fn(async () => new Response('x'))).read(session))
            .rejects.toMatchObject({errorKey: 'settings.dropbox.error.file'});
    });

    it('writes with add/update modes, strict_conflict, no autorename, and encrypted-only validation', async () => {
        const fetcher = vi.fn<typeof fetch>(async () => Response.json(fileMeta));
        const api = createDropboxApi(fetcher);
        const previous: CloudSyncFile = {
            id: fileMeta.id,
            version: fileMeta.rev,
            modifiedTime: fileMeta.server_modified,
            conditionalVersion: true,
        };

        const created = await api.write(session, encrypted, null);
        const updated = await api.write(session, encrypted, previous);
        expect(created.conditionalVersion).toBe(true);
        expect(updated.conditionalVersion).toBe(true);

        const args = fetcher.mock.calls.map(call => JSON.parse((call[1]!.headers as Record<string, string>)['Dropbox-API-Arg']));
        expect(args[0]).toEqual({
            path: DROPBOX_CONFIG_PATH,
            mode: {'.tag': 'add'},
            autorename: false,
            strict_conflict: true,
            mute: true,
        });
        expect(args[1]).toEqual({
            path: DROPBOX_CONFIG_PATH,
            mode: {'.tag': 'update', update: fileMeta.rev},
            autorename: false,
            strict_conflict: true,
            mute: true,
        });

        // Reject plaintext, bad JSON, oversized payloads, invalid previous version
        for (const bad of [
            'bad-json',
            'null',
            '{}',
            '{"format":"other"}',
            JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, pad: 'x'.repeat(GOOGLE_DRIVE_MAX_BYTES)}),
        ]) {
            await expect(api.write(session, bad, null)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.encrypted',
            });
        }
        await expect(api.write(session, encrypted, {...previous, conditionalVersion: undefined})).rejects.toMatchObject({
            errorKey: 'settings.dropbox.error.file',
        });
        await expect(api.write(session, encrypted, {...previous, readOnly: true})).rejects.toMatchObject({
            errorKey: 'settings.dropbox.error.file',
        });

        // 409 -> conflict
        await expect(createDropboxApi(vi.fn(async () => new Response('conflict', {status: 409}))).write(session, encrypted, previous))
            .rejects.toMatchObject({errorKey: 'settings.dropbox.error.conflict', status: 409});
    });

    it('deletes safely via files/delete_v2 with parent_rev, handles not_found and conflict cleanly', async () => {
        const previous: CloudSyncFile = {
            id: fileMeta.id,
            version: fileMeta.rev,
            modifiedTime: fileMeta.server_modified,
            conditionalVersion: true,
        };

        // 200 OK deletion
        const fetcher = vi.fn<typeof fetch>(async () => Response.json({metadata: fileMeta}));
        const api = createDropboxApi(fetcher);
        await expect(api.remove(session, previous)).resolves.toBeUndefined();
        expect(fetcher).toHaveBeenCalledWith(
            `${DROPBOX_API_BASE}/files/delete_v2`,
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({
                    Authorization: 'Bearer synthetic-dropbox-token',
                    'Content-Type': 'application/json',
                }),
                body: JSON.stringify({path: DROPBOX_CONFIG_PATH, parent_rev: fileMeta.rev}),
            }),
        );

        // 409 path_lookup/not_found resolves cleanly
        const notFoundApi = createDropboxApi(vi.fn(async () => new Response(
            JSON.stringify({error: {'.tag': 'path_lookup', path_lookup: {'.tag': 'not_found'}}}),
            {status: 409},
        )));
        await expect(notFoundApi.remove(session, previous)).resolves.toBeUndefined();

        // 409 path_write/conflict rejects with conflict
        const conflictApi = createDropboxApi(vi.fn(async () => new Response(
            JSON.stringify({error: {'.tag': 'path_write', path_write: {'.tag': 'conflict'}}}),
            {status: 409},
        )));
        await expect(conflictApi.remove(session, previous)).rejects.toMatchObject({
            errorKey: 'settings.dropbox.error.conflict',
            status: 409,
        });

        // Missing conditionalVersion or readOnly blocks unconditional delete
        await expect(api.remove(session, {...previous, conditionalVersion: undefined})).rejects.toMatchObject({
            errorKey: 'settings.dropbox.error.file',
        });
        await expect(api.remove(session, {...previous, readOnly: true})).rejects.toMatchObject({
            errorKey: 'settings.dropbox.error.file',
        });
    });

    it('maps HTTP statuses cleanly without leaking private bodies and honors AbortSignal and timeouts', async () => {
        for (const [status, key] of [
            [401, 'expired'],
            [403, 'permission'],
            [429, 'rateLimit'],
            [500, 'request'],
        ] as const) {
            const api = createDropboxApi(vi.fn(async () => new Response('private-secret-body', {status})));
            const err = await api.read(session).catch(e => e);
            expect(err).toBeInstanceOf(DropboxError);
            expect(err.errorKey).toBe(`settings.dropbox.error.${key}`);
            expect(err.status).toBe(status);
            expect(err.message).not.toContain('private-secret-body');
        }

        // Caller AbortSignal propagates directly
        const abort = new AbortController();
        const api = createDropboxApi(vi.fn((_url, init) => new Promise<Response>((_res, rej) => {
            init!.signal!.addEventListener('abort', () => rej(new Error('fetch-aborted')));
        })));
        const pending = api.read(session, abort.signal);
        abort.abort(new Error('caller-cancelled'));
        await expect(pending).rejects.toThrow('caller-cancelled');

        // Timeout maps to network
        vi.useFakeTimers();
        const timeoutApi = createDropboxApi(vi.fn((_url, init) => new Promise<Response>((_res, rej) => {
            init!.signal!.addEventListener('abort', () => rej(new Error('timeout')));
        })));
        const timedOut = expect(timeoutApi.read(session)).rejects.toMatchObject({
            errorKey: 'settings.dropbox.error.network',
        });
        await vi.advanceTimersByTimeAsync(30_000);
        await timedOut;
    });
});
