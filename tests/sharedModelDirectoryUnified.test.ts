/**
 * @file tests/sharedModelDirectoryUnified.test.ts
 * 文件职责：验证全端侧多命名空间共享模型仓（FluentRead/{whisper,translation,tts,ocr}）与本地翻译共享目录接入逻辑。
 * 主要内容：覆盖四分区隔离读写、路径段安全校验、旧版无 namespace 清单兼容、全仓清单统计与分区递归清理、流式取消分支，以及 local-translation artifactStore 的共享目录复用、损坏回退、只读容错与取消边界。
 * 模块边界：使用内存目录句柄与内存 CacheStorage，不访问真实本地磁盘、不发起网络请求。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {sha256} from '@noble/hashes/sha256';
import {
    SHARED_MODEL_NAMESPACES,
    chooseSharedModelDirectory,
    clearSharedModelNamespace,
    createSharedModelNamespaceCache,
    disconnectSharedModelDirectory,
    getSharedModelDirectoryStatus,
    getStoredSharedModelDirectoryHandle,
    inspectSharedModelDirectory,
    isValidSharedModelPathSegment,
    openSharedModelNamespaceCache,
    resetSharedModelDirectoryCache,
    supportsSharedModelDirectory,
    type SharedModelEntryIdentity,
    type SharedModelNamespace,
} from '@/src/shared/onnx/sharedModelDirectory';
import {
    artifactComplete,
    downloadTranslationArtifact,
    resetTranslationDownloadOriginMemory,
    translationArtifactBlob,
    type TranslationArtifact,
} from '@/src/features/local-translation/offscreen/artifactStore';

type TreeDirectoryHandle = Omit<FileSystemDirectoryHandle, 'values'> & {
    values?: () => AsyncIterable<FileSystemHandle>;
    queryPermission?: (descriptor?: {mode?: 'read' | 'readwrite'}) => Promise<'granted' | 'prompt' | 'denied'>;
};

/** 支持目录遍历（values）与递归删除（removeEntry）的内存 FileSystemDirectoryHandle + IndexedDB 夹具。 */
function createUnifiedDirectoryFixture(options: {iterable?: boolean} = {}) {
    const files = new Map<string, Uint8Array>();
    const brokenFileReads = new Set<string>();
    const dirErrors = new Map<string, unknown>();
    const removeErrors = new Map<string, unknown>();
    let stored: unknown;
    let readPerm: 'granted' | 'prompt' | 'denied' = 'granted';
    let writePerm: 'granted' | 'prompt' | 'denied' = 'granted';
    let pendingReadControl: {started: Promise<void>; markStarted: () => void; resolve: () => void} | undefined;
    let idbOpenError: Error | undefined;
    const iterable = options.iterable ?? true;

    const hasPrefix = (prefix: string): boolean => {
        if (!prefix) return true;
        for (const key of files.keys()) {
            if (key.startsWith(prefix)) return true;
        }
        return false;
    };

    const makeFileHandle = (key: string, name: string): FileSystemFileHandle => ({
        kind: 'file',
        name,
        isSameEntry: vi.fn(async () => false),
        getFile: vi.fn(async () => {
            if (brokenFileReads.has(key)) throw new Error(`cannot read ${key}`);
            const data = files.get(key) ?? new Uint8Array(0);
            const file = new File([new Uint8Array(data)], name);
            if (pendingReadControl && !name.endsWith('.fluentread.json')) {
                const control = pendingReadControl;
                let finishRead!: (value: ReadableStreamReadResult<Uint8Array>) => void;
                control.resolve = () => finishRead({done: true, value: undefined});
                Object.defineProperty(file, 'stream', {
                    value: () => ({
                        getReader: () => ({
                            read: () => {
                                control.markStarted();
                                return new Promise<ReadableStreamReadResult<Uint8Array>>(resolve => {
                                    finishRead = resolve;
                                });
                            },
                            cancel: vi.fn(async () => undefined),
                        }),
                    }),
                });
            }
            return file;
        }),
        createWritable: vi.fn(async () => {
            const chunks: Uint8Array[] = [];
            return {
                write: async (value: string | Uint8Array) => {
                    chunks.push(typeof value === 'string' ? new TextEncoder().encode(value) : value.slice());
                },
                close: async () => {
                    const total = chunks.reduce((sum, item) => sum + item.byteLength, 0);
                    const merged = new Uint8Array(total);
                    let offset = 0;
                    for (const chunk of chunks) {
                        merged.set(chunk, offset);
                        offset += chunk.byteLength;
                    }
                    files.set(key, merged);
                },
                abort: vi.fn(async () => undefined),
            } as unknown as FileSystemWritableFileStream;
        }),
    } as unknown as FileSystemFileHandle);

    const makeDirectory = (prefix = ''): FileSystemDirectoryHandle => {
        const handle: TreeDirectoryHandle = {
            kind: 'directory',
            name: prefix ? prefix.slice(0, -1).split('/').at(-1)! : 'shared-root',
            isSameEntry: vi.fn(async () => false),
            queryPermission: vi.fn(async (descriptor?: {mode?: 'read' | 'readwrite'}) => (
                descriptor?.mode === 'readwrite' ? writePerm : readPerm
            )),
            getDirectoryHandle: vi.fn(async (name: string, opts?: {create?: boolean}) => {
                const nextPrefix = `${prefix}${name}/`;
                if (dirErrors.has(nextPrefix)) throw dirErrors.get(nextPrefix);
                if (!opts?.create && !hasPrefix(nextPrefix)) {
                    throw new DOMException(`missing directory ${nextPrefix}`, 'NotFoundError');
                }
                return makeDirectory(nextPrefix);
            }),
            getFileHandle: vi.fn(async (name: string, opts?: {create?: boolean}) => {
                const key = `${prefix}${name}`;
                if (!files.has(key) && !opts?.create) {
                    throw new DOMException(`missing file ${key}`, 'NotFoundError');
                }
                return makeFileHandle(key, name);
            }),
            removeEntry: vi.fn(async (name: string, opts?: {recursive?: boolean}) => {
                const exactKey = `${prefix}${name}`;
                const dirPrefix = `${exactKey}/`;
                if (removeErrors.has(exactKey)) throw removeErrors.get(exactKey);
                if (opts?.recursive) {
                    let deleted = false;
                    for (const key of [...files.keys()]) {
                        if (key === exactKey || key.startsWith(dirPrefix)) {
                            files.delete(key);
                            deleted = true;
                        }
                    }
                    if (!deleted) throw new DOMException(`missing entry ${exactKey}`, 'NotFoundError');
                    return;
                }
                if (!files.delete(exactKey)) {
                    throw new DOMException(`missing entry ${exactKey}`, 'NotFoundError');
                }
            }),
            resolve: vi.fn(async () => null),
        } as unknown as TreeDirectoryHandle;

        if (iterable) {
            handle.values = async function* values() {
                const seenDirs = new Set<string>();
                const seenFiles = new Set<string>();
                for (const key of files.keys()) {
                    if (!key.startsWith(prefix)) continue;
                    const rest = key.slice(prefix.length);
                    const slash = rest.indexOf('/');
                    if (slash >= 0) {
                        const childDir = rest.slice(0, slash);
                        if (!seenDirs.has(childDir)) {
                            seenDirs.add(childDir);
                            yield makeDirectory(`${prefix}${childDir}/`);
                        }
                    } else if (rest && !seenFiles.has(rest)) {
                        seenFiles.add(rest);
                        yield makeFileHandle(key, rest);
                    }
                }
            };
        }
        return handle as unknown as FileSystemDirectoryHandle;
    };

    const root = makeDirectory();
    const database = {
        objectStoreNames: {contains: () => true},
        createObjectStore: vi.fn(),
        close: vi.fn(),
        transaction: vi.fn(() => {
            const tx: Record<string, any> = {};
            const req = (value: unknown) => {
                const r: Record<string, any> = {result: value};
                queueMicrotask(() => {
                    r.onsuccess?.();
                    tx.oncomplete?.();
                });
                return r;
            };
            tx.objectStore = () => ({
                get: () => req(stored),
                put: (value: unknown) => {
                    stored = value;
                    return req(undefined);
                },
                delete: () => {
                    stored = undefined;
                    return req(undefined);
                },
            });
            return tx;
        }),
    };
    const idb = {
        open: vi.fn(() => {
            const req: Record<string, any> = {result: database};
            queueMicrotask(() => {
                if (idbOpenError) {
                    req.error = idbOpenError;
                    req.onerror?.();
                } else {
                    req.onupgradeneeded?.();
                    req.onsuccess?.();
                }
            });
            return req;
        }),
    };
    const picker = vi.fn(async () => root);
    vi.stubGlobal('indexedDB', idb);
    vi.stubGlobal('window', {showDirectoryPicker: picker});

    return {
        root,
        files,
        brokenFileReads,
        dirErrors,
        removeErrors,
        picker,
        setStored: (value: unknown) => { stored = value; },
        setPermissions: (r: 'granted' | 'prompt' | 'denied', w: 'granted' | 'prompt' | 'denied') => {
            readPerm = r;
            writePerm = w;
        },
        setIdbOpenError: (error?: Error) => { idbOpenError = error; },
        enablePendingRead: () => {
            let markStarted!: () => void;
            const started = new Promise<void>(resolve => { markStarted = resolve; });
            pendingReadControl = {started, markStarted, resolve: () => undefined};
            return pendingReadControl;
        },
        disablePendingRead: () => { pendingReadControl = undefined; },
    };
}

function makeMemoryCacheStorage() {
    const entries = new Map<string, Response>();
    const cache = {
        match: vi.fn(async (key: string) => entries.get(key)?.clone()),
        put: vi.fn(async (key: string, value: Response) => {
            const body = await value.arrayBuffer();
            entries.set(key, new Response(body, {status: value.status, headers: value.headers}));
        }),
        delete: vi.fn(async (key: string) => entries.delete(key)),
        keys: vi.fn(async (key: string, options?: {ignoreSearch?: boolean}) => [...entries.keys()]
            .filter(value => options?.ignoreSearch ? value.split('?')[0] === key.split('?')[0] : value === key)
            .map(value => new Request(value))),
    };
    vi.stubGlobal('caches', {open: vi.fn(async () => cache)});
    return {entries, cache};
}

function makeArtifact(bytes: Uint8Array, path = 'onnx/model.onnx'): TranslationArtifact {
    return {
        repo: 'Xenova/opus-mt-zh-en',
        revision: 'rev-1',
        path,
        size: bytes.byteLength,
        sha256: Array.from(sha256(bytes), byte => byte.toString(16).padStart(2, '0')).join(''),
    };
}

afterEach(() => {
    resetSharedModelDirectoryCache();
    vi.unstubAllGlobals();
    resetTranslationDownloadOriginMemory();
});

describe('unified multi-namespace shared model directory', () => {
    it('validates path segments and isolates whisper, translation, tts and ocr namespaces', async () => {
        expect(SHARED_MODEL_NAMESPACES).toEqual(['whisper', 'translation', 'tts', 'ocr']);
        expect(isValidSharedModelPathSegment('model.onnx')).toBe(true);
        for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'bad\u0000name', 'line\nbreak']) {
            expect(isValidSharedModelPathSegment(bad), JSON.stringify(bad)).toBe(false);
        }

        const fixture = createUnifiedDirectoryFixture();
        expect(supportsSharedModelDirectory()).toBe(true);
        await expect(getStoredSharedModelDirectoryHandle()).resolves.toBeUndefined();
        await expect(openSharedModelNamespaceCache({resolveIdentity: () => undefined})).resolves.toBeUndefined();
        await expect(chooseSharedModelDirectory()).resolves.toEqual({
            supported: true,
            configured: true,
            read: 'granted',
            write: 'granted',
        });
        await expect(getStoredSharedModelDirectoryHandle()).resolves.toBe(fixture.root);
        await expect(getSharedModelDirectoryStatus()).resolves.toMatchObject({configured: true, read: 'granted', write: 'granted'});

        for (const namespace of SHARED_MODEL_NAMESPACES) {
            const cache = (await openSharedModelNamespaceCache({
                resolveIdentity: (request): SharedModelEntryIdentity | undefined => {
                    const key = typeof request === 'string' ? request : String(request);
                    if (key !== `https://models.test/${namespace}/weights.onnx`) return undefined;
                    return {
                        namespace,
                        modelId: `${namespace}-model`,
                        revision: 'v1',
                        folder: `${namespace}-folder`,
                        file: 'onnx/weights.onnx',
                    };
                },
            }))!;
            const payload = `payload-for-${namespace}`;
            await cache.put(
                `https://models.test/${namespace}/weights.onnx`,
                new Response(payload, {headers: {'Content-Length': String(payload.length)}}),
            );
            expect(fixture.files.has(`FluentRead/${namespace}/${namespace}-folder/v1/onnx/weights.onnx`)).toBe(true);
            expect(fixture.files.has(`FluentRead/${namespace}/${namespace}-folder/v1/onnx/weights.onnx.fluentread.json`)).toBe(true);

            const hit = await cache.match(`https://models.test/${namespace}/weights.onnx`);
            expect(await hit!.text()).toBe(payload);
        }

        await disconnectSharedModelDirectory();
        await expect(getStoredSharedModelDirectoryHandle()).resolves.toBeUndefined();
    });

    it('rejects invalid identities, respects defaultMaxBytes and handles legacy vs mismatched namespace metadata', async () => {
        const fixture = createUnifiedDirectoryFixture();
        fixture.setStored(fixture.root);

        const badIdentities: SharedModelEntryIdentity[] = [
            {namespace: 'unknown' as SharedModelNamespace, modelId: 'm', revision: 'v1', folder: 'f', file: 'a.bin'},
            {namespace: 'ocr', modelId: 'm', revision: 'v1', folder: '..', file: 'a.bin'},
            {namespace: 'ocr', modelId: 'm', revision: '.', folder: 'f', file: 'a.bin'},
            {namespace: 'ocr', modelId: 'm', revision: 'v1', folder: 'f', file: '../escape.bin'},
            {namespace: 'ocr', modelId: 'm', revision: 'v1', folder: 'f', file: 'nested//empty.bin'},
        ];
        for (const bad of badIdentities) {
            const cache = createSharedModelNamespaceCache(fixture.root, {resolveIdentity: () => bad});
            await expect(cache.match('https://models.test/bad')).resolves.toBeUndefined();
            await expect(cache.put('https://models.test/bad', new Response('ok'))).rejects.toThrow('不支持写入');
        }

        const ocrIdentity: SharedModelEntryIdentity = {
            namespace: 'ocr',
            modelId: 'ppocr-v5',
            revision: 'r1',
            folder: 'ppocr',
            file: 'det.onnx',
        };
        const smallLimitCache = createSharedModelNamespaceCache(fixture.root, {
            resolveIdentity: () => ocrIdentity,
            defaultMaxBytes: 8,
        });
        await expect(smallLimitCache.put('https://models.test/det', new Response('123456789', {
            headers: {'Content-Length': '9'},
        }))).rejects.toThrow('超过大小限制');
        await smallLimitCache.put('https://models.test/det', new Response('12345678', {
            headers: {'Content-Length': '8'},
        }));

        // 兼容旧版未写 namespace 字段的清单文件
        const metaKey = 'FluentRead/ocr/ppocr/r1/det.onnx.fluentread.json';
        const originalMeta = JSON.parse(new TextDecoder().decode(fixture.files.get(metaKey)));
        const {namespace: _removed, ...legacyMeta} = originalMeta;
        fixture.files.set(metaKey, new TextEncoder().encode(JSON.stringify(legacyMeta)));
        expect(await (await smallLimitCache.match('https://models.test/det'))!.text()).toBe('12345678');

        // namespace 不一致时必须判定未命中
        fixture.files.set(metaKey, new TextEncoder().encode(JSON.stringify({...originalMeta, namespace: 'tts'})));
        await expect(smallLimitCache.match('https://models.test/det')).resolves.toBeUndefined();

        // 流在挂起读取期间被取消后，底层迟到 resolve 必须静默忽略
        fixture.files.set(metaKey, new TextEncoder().encode(JSON.stringify(originalMeta)));
        const pending = fixture.enablePendingRead();
        const streamResp = (await smallLimitCache.match('https://models.test/det'))!;
        const reader = streamResp.body!.getReader();
        const reading = reader.read();
        await pending.started;
        await reader.cancel('aborted');
        pending.resolve();
        await reading;
        await Promise.resolve();
        fixture.disablePendingRead();

        // 非对象异常（例如字符串）在 isMissingFile 中必须按非 NotFoundError 透传
        fixture.dirErrors.set('FluentRead/', 'raw-storage-fault');
        await expect(smallLimitCache.match('https://models.test/det')).rejects.toBe('raw-storage-fault');
    });

    it('inspects multi-namespace inventory and handles missing roots, non-iterable dirs, corrupt metadata and errors', async () => {
        // 未配置句柄返回空统计
        const unconfigured = createUnifiedDirectoryFixture();
        await expect(inspectSharedModelDirectory()).resolves.toMatchObject({totalFiles: 0, totalBytes: 0});

        // 无读权限返回空统计
        unconfigured.setStored(unconfigured.root);
        resetSharedModelDirectoryCache();
        unconfigured.setPermissions('denied', 'denied');
        await expect(inspectSharedModelDirectory()).resolves.toMatchObject({totalFiles: 0, totalBytes: 0});

        // 缺少 FluentRead 根目录返回空统计
        unconfigured.setPermissions('granted', 'granted');
        await expect(inspectSharedModelDirectory()).resolves.toMatchObject({totalFiles: 0, totalBytes: 0});

        // 非 NotFoundError 根目录错误必须透传
        unconfigured.dirErrors.set('FluentRead/', new Error('root unreadable'));
        await expect(inspectSharedModelDirectory(unconfigured.root)).rejects.toThrow('root unreadable');
        unconfigured.dirErrors.delete('FluentRead/');

        // 写入多分区有效模型 + 噪声文件 + 损坏清单 + 非法字段清单
        const putEntry = async (identity: SharedModelEntryIdentity, content: string) => {
            const cache = createSharedModelNamespaceCache(unconfigured.root, {resolveIdentity: () => identity});
            await cache.put('https://models.test/x', new Response(content, {headers: {'Content-Length': String(content.length)}}));
        };
        await putEntry({namespace: 'whisper', modelId: 'whisper-tiny', revision: 'master', folder: 'whisper-tiny', file: 'config.json'}, '1234');
        await putEntry({namespace: 'translation', modelId: 'opus-zh-en', revision: 'r1', folder: 'opus', file: 'onnx/encoder.onnx'}, '123456');
        await putEntry({namespace: 'translation', modelId: 'm2m100', revision: 'r1', folder: 'm2m', file: 'config.json'}, '12');
        await putEntry({namespace: 'tts', modelId: 'kokoro-82m', revision: 'r1', folder: 'kokoro', file: 'onnx/model.onnx'}, '12345678');

        // 放置损坏/非法的 metadata 文件与不可读清单文件（均应被跳过不阻塞其余分区）
        unconfigured.files.set('FluentRead/whisper/whisper-tiny/master/corrupt.fluentread.json', new TextEncoder().encode('{bad json'));
        unconfigured.files.set('FluentRead/whisper/whisper-tiny/master/invalid.fluentread.json', new TextEncoder().encode(JSON.stringify({
            schema: 1, modelId: '', bytes: 10, sha256: 'a'.repeat(64),
        })));
        unconfigured.files.set('FluentRead/whisper/whisper-tiny/master/badsha.fluentread.json', new TextEncoder().encode(JSON.stringify({
            schema: 1, modelId: 'm', bytes: 10, sha256: 'not-hex',
        })));
        unconfigured.files.set('FluentRead/whisper/whisper-tiny/master/unreadable.fluentread.json', new TextEncoder().encode('{}'));
        unconfigured.brokenFileReads.add('FluentRead/whisper/whisper-tiny/master/unreadable.fluentread.json');

        const inventory = await inspectSharedModelDirectory();
        expect(inventory.totalFiles).toBe(4);
        expect(inventory.totalBytes).toBe(4 + 6 + 2 + 8);
        expect(inventory.namespaces.whisper).toEqual({namespace: 'whisper', files: 1, bytes: 4, models: ['whisper-tiny']});
        expect(inventory.namespaces.translation).toEqual({namespace: 'translation', files: 2, bytes: 8, models: ['m2m100', 'opus-zh-en']});
        expect(inventory.namespaces.tts).toEqual({namespace: 'tts', files: 1, bytes: 8, models: ['kokoro-82m']});
        expect(inventory.namespaces.ocr).toEqual({namespace: 'ocr', files: 0, bytes: 0, models: []});

        // 分区目录读异常（非 NotFoundError）必须透传
        unconfigured.dirErrors.set('FluentRead/ocr/', new Error('ocr dir fault'));
        await expect(inspectSharedModelDirectory(unconfigured.root)).rejects.toThrow('ocr dir fault');
        unconfigured.dirErrors.delete('FluentRead/ocr/');

        // 不支持 values() 异步迭代器的旧句柄安全跳过扫描
        const nonIterable = createUnifiedDirectoryFixture({iterable: false});
        nonIterable.files.set('FluentRead/tts/kokoro/r1/config.json', new TextEncoder().encode('{}'));
        await expect(inspectSharedModelDirectory(nonIterable.root)).resolves.toMatchObject({totalFiles: 0, totalBytes: 0});
    });

    it('clears a single namespace recursively while guarding permissions, missing entries and errors', async () => {
        const fixture = createUnifiedDirectoryFixture();
        await expect(clearSharedModelNamespace('invalid' as SharedModelNamespace)).rejects.toThrow('不支持的共享模型分区');
        await expect(clearSharedModelNamespace('tts')).resolves.toBe(false);

        fixture.setStored(fixture.root);
        resetSharedModelDirectoryCache();
        fixture.setPermissions('granted', 'denied');
        await expect(clearSharedModelNamespace('tts')).rejects.toThrow('需要重新授权');

        fixture.setPermissions('granted', 'granted');
        // FluentRead 根目录不存在返回 false
        await expect(clearSharedModelNamespace('tts')).resolves.toBe(false);

        // FluentRead 根目录读异常透传
        fixture.dirErrors.set('FluentRead/', new Error('fs io error'));
        await expect(clearSharedModelNamespace('tts', fixture.root)).rejects.toThrow('fs io error');
        fixture.dirErrors.delete('FluentRead/');

        // 写入 tts 与 ocr，仅清理 tts
        fixture.files.set('FluentRead/tts/kokoro/r1/model.onnx', new Uint8Array([1, 2]));
        fixture.files.set('FluentRead/ocr/ppocr/r1/det.onnx', new Uint8Array([3, 4]));
        await expect(clearSharedModelNamespace('whisper')).resolves.toBe(false);
        await expect(clearSharedModelNamespace('tts')).resolves.toBe(true);
        expect(fixture.files.has('FluentRead/tts/kokoro/r1/model.onnx')).toBe(false);
        expect(fixture.files.has('FluentRead/ocr/ppocr/r1/det.onnx')).toBe(true);

        // removeEntry 非 NotFoundError 必须透传
        fixture.removeErrors.set('FluentRead/ocr', new Error('busy'));
        await expect(clearSharedModelNamespace('ocr', fixture.root)).rejects.toThrow('busy');
    });
});

describe('local-translation artifactStore shared model directory integration', () => {
    it('writes back to FluentRead/translation and hydrates a second browser with zero network requests', async () => {
        const fixture = createUnifiedDirectoryFixture();
        fixture.setStored(fixture.root);
        const firstBrowser = makeMemoryCacheStorage();
        const bytes = new Uint8Array([10, 20, 30, 40, 50, 60]);
        const artifact = makeArtifact(bytes);
        const firstFetch = vi.fn(async () => new Response(bytes, {headers: {'Content-Length': String(bytes.byteLength)}}));
        vi.stubGlobal('fetch', firstFetch);

        await downloadTranslationArtifact(artifact, new AbortController().signal, () => undefined);
        expect(firstFetch).toHaveBeenCalledOnce();
        expect(await artifactComplete(artifact)).toBe(true);
        expect(fixture.files.has('FluentRead/translation/Xenova__opus-mt-zh-en/rev-1/onnx/model.onnx')).toBe(true);

        // 第二个浏览器清空本地 CacheStorage，仅共享同一个目录句柄：零网络请求完成水合
        firstBrowser.entries.clear();
        const secondFetch = vi.fn(async () => { throw new Error('must not hit network when shared dir matches'); });
        vi.stubGlobal('fetch', secondFetch);
        const progress = vi.fn();
        await downloadTranslationArtifact(artifact, new AbortController().signal, progress);
        expect(secondFetch).not.toHaveBeenCalled();
        expect(await artifactComplete(artifact)).toBe(true);
        expect(new Uint8Array(await (await translationArtifactBlob(artifact)).arrayBuffer())).toEqual(bytes);
        expect(progress).toHaveBeenCalledWith(bytes.byteLength, true);
    });

    it('falls back to network on corrupt shared bytes, read-only writeback failure, or IndexedDB failure, and honors abort', async () => {
        const fixture = createUnifiedDirectoryFixture();
        fixture.setStored(fixture.root);
        const browser = makeMemoryCacheStorage();
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const artifact = makeArtifact(bytes, 'tokenizer.json');

        // 先写入有效共享文件，再篡改文件字节制造 SHA-256 校验失败
        const fetcher = vi.fn(async () => new Response(bytes, {headers: {'Content-Length': String(bytes.byteLength)}}));
        vi.stubGlobal('fetch', fetcher);
        await downloadTranslationArtifact(artifact, new AbortController().signal, () => undefined);
        browser.entries.clear();
        fixture.files.set('FluentRead/translation/Xenova__opus-mt-zh-en/rev-1/tokenizer.json', new Uint8Array([9, 9, 9, 9]));
        resetSharedModelDirectoryCache();

        fetcher.mockClear();
        await downloadTranslationArtifact(artifact, new AbortController().signal, () => undefined);
        expect(fetcher).toHaveBeenCalledOnce();
        expect(await artifactComplete(artifact)).toBe(true);

        // 共享水合过程中收到 AbortSignal 必须抛出 AbortError 而不继续回退网络
        browser.entries.clear();
        resetSharedModelDirectoryCache();
        const abortController = new AbortController();
        const pending = fixture.enablePendingRead();
        const hydrating = downloadTranslationArtifact(artifact, abortController.signal, () => undefined);
        await pending.started;
        abortController.abort();
        pending.resolve();
        await expect(hydrating).rejects.toMatchObject({name: 'AbortError'});
        fixture.disablePendingRead();

        // 共享目录 match 抛错时 .catch(() => undefined) 兜底并回退网络
        browser.entries.clear();
        fixture.dirErrors.set('FluentRead/', new Error('shared match failed'));
        fetcher.mockClear();
        await downloadTranslationArtifact(artifact, new AbortController().signal, () => undefined);
        expect(fetcher).toHaveBeenCalledOnce();
        expect(await artifactComplete(artifact)).toBe(true);
        fixture.dirErrors.delete('FluentRead/');

        // 共享目录仅有读权限（写权限被拒）时，下载后写回失败不撤销本机完成态
        browser.entries.clear();
        fixture.files.clear();
        fixture.setPermissions('granted', 'denied');
        fetcher.mockClear();
        await downloadTranslationArtifact(artifact, new AbortController().signal, () => undefined);
        expect(fetcher).toHaveBeenCalledOnce();
        expect(await artifactComplete(artifact)).toBe(true);
        expect(fixture.files.size).toBe(0);

        // IndexedDB 打开异常时 openSharedTranslationCache 优雅回退网络
        browser.entries.clear();
        fixture.setIdbOpenError(new Error('idb locked'));
        fetcher.mockClear();
        await downloadTranslationArtifact(artifact, new AbortController().signal, () => undefined);
        expect(fetcher).toHaveBeenCalledOnce();
        expect(await artifactComplete(artifact)).toBe(true);
    });

    it('trusts matching lastModified receipt outside 1s window, re-verifies on verifyIntegrity/mtime mismatch, and tolerates missing/invalid lastModified', async () => {
        const bytes = new TextEncoder().encode('verified-shared-bytes');
        const storedFiles = new Map<string, {bytes: Uint8Array; lastModified: number}>();
        let failPostWriteGetFile = false;
        const makeDir = (prefix = ''): FileSystemDirectoryHandle => ({
            kind: 'directory',
            name: prefix || 'root',
            queryPermission: async () => 'granted',
            getDirectoryHandle: async (name: string) => makeDir(`${prefix}${name}/`),
            getFileHandle: async (name: string, options?: {create?: boolean}) => {
                const key = `${prefix}${name}`;
                if (!storedFiles.has(key) && !options?.create) throw new DOMException('missing', 'NotFoundError');
                return {
                    kind: 'file',
                    name,
                    getFile: async () => {
                        if (failPostWriteGetFile && name === 'model.onnx') throw new Error('stat unavailable');
                        const item = storedFiles.get(key) ?? {bytes: new Uint8Array(), lastModified: 0};
                        return new File([new Uint8Array(item.bytes)], name, {lastModified: item.lastModified});
                    },
                    createWritable: async () => {
                        const chunks: Uint8Array[] = [];
                        return {
                            write: async (val: string | Uint8Array) => { chunks.push(typeof val === 'string' ? new TextEncoder().encode(val) : val.slice()); },
                            close: async () => {
                                const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
                                let at = 0;
                                for (const c of chunks) { out.set(c, at); at += c.length; }
                                storedFiles.set(key, {bytes: out, lastModified: Date.now() - 5_000});
                            },
                            abort: async () => undefined,
                        };
                    },
                } as unknown as FileSystemFileHandle;
            },
            removeEntry: async (name: string) => { storedFiles.delete(`${prefix}${name}`); },
        } as unknown as FileSystemDirectoryHandle);

        const cache = createSharedModelNamespaceCache(makeDir(), {
            resolveIdentity: () => ({namespace: 'ocr', modelId: 'm', revision: 'r', file: 'model.onnx', folder: 'm'}),
        });
        await cache.put('https://example.test/model.onnx', new Response(bytes, {headers: {'Content-Length': String(bytes.byteLength)}}));
        const modelKey = 'FluentRead/ocr/m/r/model.onnx';
        const metaKey = `${modelKey}.fluentread.json`;
        const oldMtime = storedFiles.get(modelKey)!.lastModified;
        // Same-length tamper with unchanged >1s-old lastModified: warm receipt skips SHA-256 unless verifyIntegrity is requested
        storedFiles.set(modelKey, {bytes: new TextEncoder().encode('TAMPERED-shared-bytes'), lastModified: oldMtime});
        expect(await (await cache.match('https://example.test/model.onnx'))!.text()).toBe('TAMPERED-shared-bytes');
        // Manual verifyIntegrity re-hashes and rejects/removes metadata
        await expect((await cache.match('https://example.test/model.onnx', {verifyIntegrity: true}))!.text()).rejects.toThrow('校验失败');
        expect(storedFiles.has(metaKey)).toBe(false);

        // Rewrite with updated mtime mismatch triggers re-hash automatically
        await cache.put('https://example.test/model.onnx', new Response(bytes, {headers: {'Content-Length': String(bytes.byteLength)}}));
        storedFiles.set(modelKey, {bytes: new TextEncoder().encode('TAMPERED-shared-bytes'), lastModified: Date.now()});
        await expect((await cache.match('https://example.test/model.onnx'))!.text()).rejects.toThrow('校验失败');

        // Invalid negative lastModified rejects metadata cleanly
        storedFiles.set(metaKey, {bytes: new TextEncoder().encode(JSON.stringify({
            schema: 1, namespace: 'ocr', modelId: 'm', revision: 'r', file: 'model.onnx', bytes: bytes.byteLength, sha256: 'a'.repeat(64), lastModified: -1,
        })), lastModified: oldMtime});
        expect(await cache.match('https://example.test/model.onnx')).toBeUndefined();

        // getFile failure after write still writes valid metadata without lastModified
        failPostWriteGetFile = true;
        await cache.put('https://example.test/model.onnx', new Response(bytes, {headers: {'Content-Length': String(bytes.byteLength)}}));
        failPostWriteGetFile = false;
        const savedMeta = JSON.parse(new TextDecoder().decode(storedFiles.get(metaKey)!.bytes)) as {lastModified?: number};
        expect(savedMeta.lastModified).toBeUndefined();

        // Receipt with lastModified: 0 must not skip full SHA-256 verification
        storedFiles.set(metaKey, {bytes: new TextEncoder().encode(JSON.stringify({
            schema: 1, namespace: 'ocr', modelId: 'm', revision: 'r', file: 'model.onnx', bytes: bytes.byteLength, sha256: 'a'.repeat(64), lastModified: 0,
        })), lastModified: oldMtime});
        storedFiles.set(modelKey, {bytes: new TextEncoder().encode('TAMPERED-shared-bytes'), lastModified: 0});
        await expect((await cache.match('https://example.test/model.onnx'))!.text()).rejects.toThrow('校验失败');
    });

    it('memoizes IDB handle with in-flight deduplication and skips re-hash via freshly-written receipts (<1s)', async () => {
        const fixture = createUnifiedDirectoryFixture();
        fixture.setStored(fixture.root);
        const openSpy = indexedDB.open as ReturnType<typeof vi.fn>;
        openSpy.mockClear();

        // Concurrent reads share one IDB open; subsequent reads hit in-memory cache
        const [h1, h2] = await Promise.all([
            getStoredSharedModelDirectoryHandle(),
            getStoredSharedModelDirectoryHandle(),
        ]);
        const h3 = await getStoredSharedModelDirectoryHandle();
        expect(h1).toBe(fixture.root);
        expect(h2).toBe(fixture.root);
        expect(h3).toBe(fixture.root);
        expect(openSpy).toHaveBeenCalledTimes(1);

        // Write error invalidates cache so next call retries IDB
        resetSharedModelDirectoryCache();
        fixture.setIdbOpenError(new Error('idb fault'));
        await expect(getStoredSharedModelDirectoryHandle()).rejects.toThrow('idb fault');
        fixture.setIdbOpenError(undefined);
        await expect(getStoredSharedModelDirectoryHandle()).resolves.toBe(fixture.root);

        // Freshly written receipt skips re-hash for <1s reads when mtime matches, and caps at 512 entries
        const fixedMtime = Date.now();
        const stored = new Map<string, {bytes: Uint8Array; lastModified: number}>();
        const makeDir = (prefix = ''): FileSystemDirectoryHandle => ({
            kind: 'directory',
            name: prefix || 'root',
            queryPermission: async () => 'granted',
            getDirectoryHandle: async (name: string) => makeDir(`${prefix}${name}/`),
            getFileHandle: async (name: string, options?: {create?: boolean}) => {
                const key = `${prefix}${name}`;
                if (!stored.has(key) && !options?.create) throw new DOMException('missing', 'NotFoundError');
                return {
                    kind: 'file',
                    name,
                    getFile: async () => {
                        const item = stored.get(key) ?? {bytes: new Uint8Array(), lastModified: fixedMtime};
                        return new File([new Uint8Array(item.bytes)], name, {lastModified: item.lastModified});
                    },
                    createWritable: async () => {
                        const chunks: Uint8Array[] = [];
                        return {
                            write: async (val: string | Uint8Array) => { chunks.push(typeof val === 'string' ? new TextEncoder().encode(val) : val.slice()); },
                            close: async () => {
                                const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
                                let at = 0;
                                for (const c of chunks) { out.set(c, at); at += c.length; }
                                stored.set(key, {bytes: out, lastModified: fixedMtime});
                            },
                            abort: async () => undefined,
                        };
                    },
                } as unknown as FileSystemFileHandle;
            },
            removeEntry: async (name: string) => { stored.delete(`${prefix}${name}`); },
        } as unknown as FileSystemDirectoryHandle);

        const root = makeDir();
        let activeFile = 'fresh.onnx';
        const cache = createSharedModelNamespaceCache(root, {
            resolveIdentity: () => ({namespace: 'ocr', modelId: 'm', revision: 'r', file: activeFile, folder: 'm'}),
        });
        await cache.put('https://example.test/fresh.onnx', new Response('ABCD', {headers: {'Content-Length': '4'}}));
        // Overwrite with same size and exact same mtime -> fresh receipt skips re-hash
        stored.set('FluentRead/ocr/m/r/fresh.onnx', {bytes: new TextEncoder().encode('WXYZ'), lastModified: fixedMtime});
        expect(await (await cache.match('https://example.test/fresh.onnx'))!.text()).toBe('WXYZ');
        // Clear namespace invalidates fresh receipts for that namespace while leaving other namespaces intact
        activeFile = 'keep.onnx';
        const ttsCache = createSharedModelNamespaceCache(root, {
            resolveIdentity: () => ({namespace: 'tts', modelId: 't', revision: 'r', file: 'keep.onnx', folder: 't'}),
        });
        await ttsCache.put('https://example.test/keep.onnx', new Response('TTS!', {headers: {'Content-Length': '4'}}));
        await clearSharedModelNamespace('ocr', root);
        // Re-put >512 entries exercises FIFO eviction cap cleanly
        for (let i = 0; i <= 512; i++) {
            activeFile = `f${i}.bin`;
            await cache.put(`https://example.test/${activeFile}`, new Response('1', {headers: {'Content-Length': '1'}}));
        }
        // Replacing first evicted entry triggers re-hash again
        activeFile = 'f0.bin';
        stored.set('FluentRead/ocr/m/r/f0.bin', {bytes: new TextEncoder().encode('9'), lastModified: fixedMtime});
        await expect((await cache.match('https://example.test/f0.bin'))!.text()).rejects.toThrow('校验失败');
    });
});
