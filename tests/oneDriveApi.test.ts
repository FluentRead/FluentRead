import {afterEach, describe, expect, it, vi} from 'vitest';
import {canMutateCloudFile, type CloudSyncFile, type CloudSyncSession} from '@/src/core/config/cloudSync';
import {GOOGLE_DRIVE_MAX_BYTES} from '@/src/platform/google-drive/constants';
import {DRIVE_ENCRYPTION_FORMAT} from '@/src/platform/google-drive/encryption';
import {createOneDriveApi, validateOneDriveTransferUrl} from '@/src/platform/onedrive/api';
import {OneDriveError} from '@/src/platform/onedrive/auth';
import {ONEDRIVE_CONFIG_FILE, ONEDRIVE_GRAPH} from '@/src/platform/onedrive/constants';

const session: CloudSyncSession = {
    account: {id: 'onedrive:ms-user', email: 'fixture@example.invalid'},
    request: (operation, signal) => {
        signal?.throwIfAborted();
        return operation('synthetic-access-token');
    },
};

const encrypted = JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, v: 2, data: 'ciphertext'});

function jsonResponse(value: unknown, status = 200, headers?: Record<string, string>) {
    return new Response(JSON.stringify(value), {
        status,
        headers: {'Content-Type': 'application/json', ...headers},
    });
}

function itemMeta(etag = '"{B41D1234},1"', extra: Record<string, unknown> = {}) {
    return {
        id: 'item-1',
        eTag: etag,
        lastModifiedDateTime: '2026-12-04T12:00:00Z',
        '@microsoft.graph.downloadUrl': 'https://my.microsoftpersonalcontent.com/personal/download?temp=1',
        ...extra,
    };
}

function createFixture() {
    const fetcher = vi.fn<typeof fetch>();
    return {fetcher, api: createOneDriveApi(fetcher)};
}

afterEach(() => {
    vi.useRealTimers();
});

describe('OneDrive AppFolder API', () => {
    it('validates official Microsoft transfer URLs and rejects unsafe or foreign domains', () => {
        for (const valid of [
            'https://public.dm.files.1drv.com/path/file',
            'https://1drv.com/file',
            'https://tenant.sharepoint.com/download',
            'https://onedrive.com/upload',
            'https://storage.live.com/item',
            'https://my.microsoftpersonalcontent.com/personal/blob',
        ]) {
            expect(validateOneDriveTransferUrl(valid)).toBe(valid);
        }

        for (const invalid of [
            null,
            123,
            'not-a-url',
            'http://1drv.com/insecure',
            'https://user:pass@1drv.com/file',
            'https://1drv.com:8443/file',
            'https://1drv.com/file#fragment',
            'https://evil1drv.com/file',
            'https://evil.invalid/file',
        ]) {
            expect(() => validateOneDriveTransferUrl(invalid)).toThrow(OneDriveError);
        }
    });

    it('reads encrypted content with strong quoted ETag or unquoted Graph ETag, returning null on 404', async () => {
        const f = createFixture();
        f.fetcher
            .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
            .mockResolvedValueOnce(jsonResponse({}, 404));
        expect(await f.api.read(session)).toBeNull();

        // Standard quoted strong ETag
        const g = createFixture();
        g.fetcher
            .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
            .mockResolvedValueOnce(jsonResponse(itemMeta('"{GUID},1"')))
            .mockResolvedValueOnce(new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('part1-'));
                    controller.enqueue(new TextEncoder().encode('part2'));
                    controller.close();
                },
            })))
            .mockResolvedValueOnce(jsonResponse(itemMeta('"{GUID},1"')));

        const remote = await g.api.read(session);
        expect(remote).toEqual({
            file: {
                id: 'item-1',
                etag: '"{GUID},1"',
                version: '"{GUID},1"',
                modifiedTime: '2026-12-04T12:00:00Z',
            },
            content: 'part1-part2',
        });
        expect(canMutateCloudFile(remote!.file)).toBe(true);
        // Download request must NOT carry OAuth Authorization header
        expect(g.fetcher.mock.calls[2]![1]!.headers).not.toHaveProperty('Authorization');
        expect(g.fetcher.mock.calls[2]![1]).toMatchObject({
            redirect: 'error',
            credentials: 'omit',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
        });

        // Unquoted Graph eTag is accepted via conditionalVersion: true
        const h = createFixture();
        h.fetcher
            .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
            .mockResolvedValueOnce(jsonResponse(itemMeta('graph-etag-v1')))
            .mockResolvedValueOnce(new Response(encrypted))
            .mockResolvedValueOnce(jsonResponse(itemMeta('graph-etag-v1')));
        const unquoted = await h.api.read(session);
        expect(unquoted?.file).toMatchObject({
            etag: 'graph-etag-v1',
            conditionalVersion: true,
        });
        expect(canMutateCloudFile(unquoted!.file)).toBe(true);
    });

    it('rejects invalid metadata, weak or wildcard ETags, mid-read version drift, and oversized/invalid payloads', async () => {
        // Approot 404 -> driveUnavailable, invalid approot -> invalidFile, item lookup 403 -> accessDenied
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse({}, 404));
            await expect(f.api.read(session)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.driveUnavailable',
                status: 404,
            });
            f.fetcher.mockResolvedValueOnce(jsonResponse({id: ''}));
            await expect(f.api.read(session)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidFile',
            });
            f.fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse({}, 403));
            await expect(f.api.read(session)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.accessDenied',
                status: 403,
            });
        }

        // Bad metadata or weak/wildcard/control ETag
        for (const bad of [
            null,
            {},
            {id: '1', eTag: 'W/"weak"', lastModifiedDateTime: '2026-01-01T00:00:00Z'},
            {id: '1', eTag: '*', lastModifiedDateTime: '2026-01-01T00:00:00Z'},
            {id: '1', eTag: 'bad space', lastModifiedDateTime: '2026-01-01T00:00:00Z'},
            {id: '1', eTag: '', lastModifiedDateTime: '2026-01-01T00:00:00Z'},
            {id: '1', eTag: 123, lastModifiedDateTime: '2026-01-01T00:00:00Z'},
        ]) {
            const f = createFixture();
            f.fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse(bad));
            await expect(f.api.read(session)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidFile',
            });
        }

        // Content-Length > max, null body, streaming > max
        {
            const f = createFixture();
            f.fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse(itemMeta()))
                .mockResolvedValueOnce(new Response('x', {headers: {'content-length': String(GOOGLE_DRIVE_MAX_BYTES + 1)}}));
            await expect(f.api.read(session)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.tooLarge',
            });

            f.fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse(itemMeta()))
                .mockResolvedValueOnce(new Response(null));
            await expect(f.api.read(session)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidFile',
            });

            f.fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse(itemMeta()))
                .mockResolvedValueOnce(new Response(new Uint8Array(GOOGLE_DRIVE_MAX_BYTES + 1)));
            await expect(f.api.read(session)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.tooLarge',
            });
        }

        // Version changed between before and after metadata reads
        {
            const f = createFixture();
            f.fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse(itemMeta('"v1"')))
                .mockResolvedValueOnce(new Response(encrypted))
                .mockResolvedValueOnce(jsonResponse(itemMeta('"v2"')));
            await expect(f.api.read(session)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.cloudChanged',
            });
        }
    });

    it('uses atomic simple PUT for <= 4 MiB, upload sessions for large payloads, and bypasses session.request on signed transfers', async () => {
        const previous: CloudSyncFile = {
            id: 'item-1',
            etag: '"v1"',
            version: '"v1"',
            modifiedTime: '2026-12-04T12:00:00Z',
        };

        // 1. Atomic simple PUT for small payloads (create calls approot once; update skips approot and sends If-Match)
        {
            const f = createFixture();
            f.fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse(itemMeta('"v1"'), 201));
            const created = await f.api.write(session, encrypted, null);
            expect(created.etag).toBe('"v1"');
            expect(String(f.fetcher.mock.calls[1]![0])).toContain(`/${ONEDRIVE_CONFIG_FILE}:/content?@microsoft.graph.conflictBehavior=fail`);
            expect(f.fetcher.mock.calls[1]![1]!.method).toBe('PUT');
        }
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse(itemMeta('"v2"'), 200));
            const updated = await f.api.write(session, encrypted, previous);
            expect(updated.etag).toBe('"v2"');
            expect(f.fetcher).toHaveBeenCalledOnce();
            expect(String(f.fetcher.mock.calls[0]![0])).toBe(`${ONEDRIVE_GRAPH}/me/drive/items/${encodeURIComponent(previous.id)}/content`);
            expect((f.fetcher.mock.calls[0]![1]!.headers as Record<string, string>)['If-Match']).toBe('"v1"');
        }

        // 2. Signed pre-signed transfer URL returning 401 must NOT invoke session.request (never evicts Graph token)
        {
            const f = createFixture();
            const sessionReqSpy = vi.fn();
            const trackedSession: CloudSyncSession = {
                account: session.account,
                request: (operation, signal) => {
                    sessionReqSpy(operation, signal);
                    return session.request(operation, signal);
                },
            };
            f.fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse(itemMeta('"v1"')))
                .mockResolvedValueOnce(new Response('expired signed url', {status: 401}));
            await expect(f.api.read(trackedSession)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.authorizationExpired',
                status: 401,
            });
            // Only the 2 Graph metadata calls used session.request; the signed downloadUrl bypassed it.
            expect(sessionReqSpy).toHaveBeenCalledTimes(2);
        }

        // 3. Large payloads (> simpleUploadMaxBytes) use conditional upload sessions; update skips redundant folder() lookup
        for (const prev of [null, previous]) {
            const fetcher = vi.fn<typeof fetch>();
            const largeApi = createOneDriveApi(fetcher, {simpleUploadMaxBytes: 10});
            if (!prev) fetcher.mockResolvedValueOnce(jsonResponse({id: 'approot-1'}));
            fetcher.mockResolvedValueOnce(jsonResponse({uploadUrl: 'https://fixture.up.1drv.com/upload'}));
            if (prev) fetcher.mockResolvedValueOnce(jsonResponse(itemMeta('"v1"')));
            fetcher.mockResolvedValueOnce(jsonResponse(itemMeta('"v2"'), prev ? 200 : 201));

            const written = await largeApi.write(session, encrypted, prev);
            expect(written.etag).toBe('"v2"');

            const createCall = fetcher.mock.calls.find(([url]) => String(url).includes('createUploadSession'))!;
            expect(JSON.parse(String(createCall[1]!.body)).item).toEqual({
                name: ONEDRIVE_CONFIG_FILE,
                '@microsoft.graph.conflictBehavior': prev ? 'replace' : 'fail',
            });
            expect((createCall[1]!.headers as Record<string, string>)['If-Match']).toBe(prev ? '"v1"' : undefined);

            const putCall = fetcher.mock.calls.find(([url]) => String(url) === 'https://fixture.up.1drv.com/upload')!;
            expect(putCall[1]!.headers).not.toHaveProperty('Authorization');
            expect((putCall[1]!.headers as Record<string, string>)['Content-Range'])
                .toBe(`bytes 0-${new TextEncoder().encode(encrypted).length - 1}/${new TextEncoder().encode(encrypted).length}`);
        }

        // Reject plaintext, bad JSON, oversized content, or invalid previous ETag
        for (const bad of ['bad-json', 'null', '{}', '{"format":"other"}']) {
            const f = createFixture();
            await expect(f.api.write(session, bad, null)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.encryptedOnly',
            });
            expect(f.fetcher).not.toHaveBeenCalled();
        }
        {
            const f = createFixture();
            const huge = JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, pad: 'x'.repeat(GOOGLE_DRIVE_MAX_BYTES)});
            await expect(f.api.write(session, huge, null)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.tooLarge',
            });
            await expect(f.api.write(session, encrypted, {...previous, etag: undefined})).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidFile',
            });
            await expect(f.api.write(session, encrypted, {...previous, readOnly: true})).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidFile',
            });
            expect(f.fetcher).not.toHaveBeenCalled();
        }

        // Mid-flight drift cancels upload session via DELETE
        {
            const fetcher = vi.fn<typeof fetch>();
            const largeApi = createOneDriveApi(fetcher, {simpleUploadMaxBytes: 10});
            fetcher
                .mockResolvedValueOnce(jsonResponse({uploadUrl: 'https://fixture.up.1drv.com/upload'}))
                .mockResolvedValueOnce(jsonResponse(itemMeta('"v2"')))
                .mockResolvedValueOnce(new Response(null, {status: 204}));
            await expect(largeApi.write(session, encrypted, previous)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.cloudChanged',
            });
            expect(fetcher).toHaveBeenLastCalledWith(
                'https://fixture.up.1drv.com/upload',
                expect.objectContaining({method: 'DELETE', redirect: 'error'}),
            );
        }

        // Non-200/201 upload response triggers session cleanup even if cleanup fails
        {
            const fetcher = vi.fn<typeof fetch>();
            const largeApi = createOneDriveApi(fetcher, {simpleUploadMaxBytes: 10});
            fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse({uploadUrl: 'https://fixture.up.1drv.com/upload'}))
                .mockResolvedValueOnce(jsonResponse({}, 202))
                .mockRejectedValueOnce(new Error('cleanup network error'));
            await expect(largeApi.write(session, encrypted, null)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.requestFailed',
                status: 202,
            });
        }

        // Invalid uploadUrl or null response in createUploadSession
        for (const payload of [null, {uploadUrl: 'https://evil.invalid/upload'}]) {
            const fetcher = vi.fn<typeof fetch>();
            const largeApi = createOneDriveApi(fetcher, {simpleUploadMaxBytes: 10});
            fetcher
                .mockResolvedValueOnce(jsonResponse({id: 'approot-1'}))
                .mockResolvedValueOnce(jsonResponse(payload));
            await expect(largeApi.write(session, encrypted, null)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidFile',
            });
        }
    });

    it('deletes conditionally with If-Match, handles 404 cleanly, and blocks unconditional delete', async () => {
        const previous: CloudSyncFile = {
            id: 'item/special',
            etag: '"v1"',
            version: '"v1"',
            modifiedTime: '2026-12-04T12:00:00Z',
        };

        // 204 success
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(new Response(null, {status: 204}));
            await expect(f.api.remove(session, previous)).resolves.toBeUndefined();
            expect(f.fetcher).toHaveBeenCalledWith(
                `${ONEDRIVE_GRAPH}/me/drive/items/${encodeURIComponent(previous.id)}`,
                expect.objectContaining({
                    method: 'DELETE',
                    headers: expect.objectContaining({
                        Authorization: 'Bearer synthetic-access-token',
                        'If-Match': '"v1"',
                    }),
                }),
            );
        }

        // 404 already deleted resolves cleanly
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse({}, 404));
            await expect(f.api.remove(session, previous)).resolves.toBeUndefined();
        }

        // 412 precondition failed -> cloudChanged
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse({}, 412));
            await expect(f.api.remove(session, previous)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.cloudChanged',
                status: 412,
            });
        }

        // Conditional unquoted ETag works; missing/readOnly/weak ETag rejected
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(new Response(null, {status: 204}));
            await expect(f.api.remove(session, {
                id: 'item-2',
                etag: 'graph-etag-v1',
                version: 'graph-etag-v1',
                conditionalVersion: true,
                modifiedTime: '2026-12-04T12:00:00Z',
            })).resolves.toBeUndefined();

            await expect(f.api.remove(session, {...previous, etag: undefined})).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidFile',
            });
            await expect(f.api.remove(session, {...previous, etag: 'W/"weak"'})).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidFile',
            });
        }
    });

    it('maps HTTP statuses cleanly and honors AbortSignal and timeouts', async () => {
        for (const [status, key] of [
            [401, 'authorizationExpired'],
            [403, 'accessDenied'],
            [409, 'cloudChanged'],
            [412, 'cloudChanged'],
            [429, 'rateLimit'],
            [507, 'quotaExceeded'],
            [500, 'requestFailed'],
        ] as const) {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse({secret: 'private-body'}, status));
            const error = await f.api.read(session).catch(err => err);
            expect(error).toBeInstanceOf(OneDriveError);
            expect(error.errorKey).toBe(`settings.onedrive.error.${key}`);
            expect(error.status).toBe(status);
            expect(error.message).not.toContain('private-body');
        }

        // Caller AbortSignal propagates directly
        const abort = new AbortController();
        const f = createFixture();
        f.fetcher.mockImplementationOnce((_url, init) => new Promise((_res, rej) => {
            init!.signal!.addEventListener('abort', () => rej(new Error('fetch-aborted')));
        }));
        const pending = f.api.read(session, abort.signal);
        abort.abort(new Error('caller-cancelled'));
        await expect(pending).rejects.toThrow('caller-cancelled');

        // Timeout maps to networkFailed
        vi.useFakeTimers();
        const g = createFixture();
        g.fetcher.mockImplementationOnce((_url, init) => new Promise((_res, rej) => {
            init!.signal!.addEventListener('abort', () => rej(new Error('timed-out')));
        }));
        const timedOut = expect(g.api.read(session)).rejects.toMatchObject({
            errorKey: 'settings.onedrive.error.networkFailed',
        });
        await vi.advanceTimersByTimeAsync(30_000);
        await timedOut;
    });
});
