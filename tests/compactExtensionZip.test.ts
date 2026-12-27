import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {deflateRawSync} from 'node:zlib';
import {runInNewContext} from 'node:vm';
import JSZip from 'jszip';
import {
    compactExtensionZip,
    MIN_COMPACT_ENTRY_BYTES,
    parseStandardZip,
    readStandardZipEntry,
    verifyExtensionZipPreservation,
    verifyStandardZipCrc32,
} from '@/scripts/wasm/compact-extension-zip';
import {finalizeAndVerifyExtensionZip, finalizeExtensionZip, isFastZipEnabled} from '@/scripts/testing/wxt-asset-helpers';

interface WorkerDouble {
    emit(name: string, value: unknown): void;
    listenerCount(name: string): number;
    postMessage: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
}
const control = vi.hoisted(() => ({
    instances: [] as WorkerDouble[],
    tasks: [] as Buffer[],
    start: undefined as ((worker: WorkerDouble, data: Buffer, id: number) => void) | undefined,
    constructError: undefined as Error | undefined,
    terminateError: undefined as Error | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => ({...await importOriginal<typeof import('node:fs/promises')>()}));
vi.mock('node:worker_threads', async () => {
    const {EventEmitter} = await import('node:events');
    return {Worker: class extends EventEmitter {
        terminate = vi.fn(async () => {if (control.terminateError) throw control.terminateError; return 0;});
        postMessage = vi.fn((payload: {id: number; data: Buffer}) => {
            control.tasks.push(payload.data);
            queueMicrotask(() => control.start?.(this, payload.data, payload.id));
        });
        constructor(_file: string) {
            super();
            if (control.constructError) throw control.constructError;
            control.instances.push(this);
        }
    }};
});

const names = ['fluent-read-ai/ort-wasm-simd-threaded.jspi.wasm', 'fluent-read-ai/wllama.wasm'];
const root = process.cwd(), date = new Date('2001-02-03T04:05:06Z');
const source = (index: number) => Buffer.from((`WASM fixture ${index}: reusable lossless byte sequence.\0`).repeat(2000));
let directory: string, zipPath: string, cache: string;
beforeEach(async () => {
    directory = await fs.mkdtemp(resolve(tmpdir(), 'fluentread-zip-test-'));
    zipPath = resolve(directory, 'extension.zip'); cache = resolve(directory, 'cache');
    control.instances.length = 0; control.tasks.length = 0; control.constructError = undefined; control.terminateError = undefined;
    control.start = (worker, data, id) => worker.emit('message', {id, bytes: deflateRawSync(data, {level: 9})});
});
afterEach(async () => {vi.restoreAllMocks(); await fs.rm(directory, {recursive: true, force: true});});

async function fixture(options: {store?: boolean; first?: Buffer; extra?: boolean; fileComment?: string; zipComment?: string; level?: number; streaming?: boolean} = {}) {
    const zip = new JSZip();
    names.forEach((name, index) => zip.file(name, index === 0 && options.first ? options.first : source(index), {
        createFolders: false, date, comment: options.fileComment ?? 'Preserve this entry comment',
        unixPermissions: 0o100640, compression: options.store ? 'STORE' : 'DEFLATE',
    }));
    for (const name of ['a.txt', 'b.txt', ...(options.extra ? ['extra.txt'] : [])]) {
        zip.file(name, `License and unchanged content: ${name}`.repeat(10), {date, comment: 'metadata', createFolders: false, compression: 'DEFLATE'});
    }
    const bytes = await zip.generateAsync({type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE',
        compressionOptions: {level: options.level ?? 1}, comment: options.zipComment ?? 'Preserve the archive comment', streamFiles: options.streaming});
    await fs.writeFile(zipPath, bytes, {mode: 0o640});
    return bytes;
}
function positions(bytes: Buffer) {
    const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const entries = [];
    for (let offset = bytes.readUInt32LE(end + 16); offset < end;) {
        const nameLength = bytes.readUInt16LE(offset + 28), local = bytes.readUInt32LE(offset + 42);
        const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
        entries.push({central: offset, local, next, name: bytes.subarray(offset + 46, offset + 46 + nameLength).toString(),
            data: local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)});
        offset = next;
    }
    return {end, entries, first: entries[0]!};
}
async function compact(options: {workerTimeoutMs?: number; concurrency?: number} = {}) {
    return compactExtensionZip(zipPath, root, {cacheDirectory: cache, ...options});
}
function released() {
    for (const worker of control.instances) {
        expect(worker.terminate).toHaveBeenCalledOnce();
        for (const event of ['message', 'error', 'exit']) expect(worker.listenerCount(event)).toBe(0);
    }
}

describe('扩展 ZIP 无损 WASM 压缩', () => {
    it('默认选项将带版本和参数的缓存留在隔离项目的 .wxt 中', async () => {
        await fixture(); const packageDirectory = resolve(directory, 'node_modules/@gfx/zopfli');
        await fs.mkdir(packageDirectory, {recursive: true}); await fs.writeFile(resolve(packageDirectory, 'package.json'), JSON.stringify({version: '1.0.15'}));
        await expect(compactExtensionZip(zipPath, directory)).resolves.toMatchObject({savedBytes: expect.any(Number)});
        expect(await fs.readdir(resolve(directory, '.wxt/zip-wasm-deflate/sha256-zopfli-1.0.15-deflate-tiered-i5-i1-cap2m-ns64k'))).toHaveLength(2);
        released();
    });
    it('重压固定 WASM 与小 DEFLATE 条目，所有文件与元数据不变，并复用校验缓存', async () => {
        const original = await fixture({level: 9});
        const result = await compact(), output = await fs.readFile(zipPath);
        expect(result.savedBytes).toBeGreaterThanOrEqual(0); expect(output.length).toBe(result.afterBytes);
        expect(result.entries).toHaveLength(2); expect(result.entries.every(entry => !entry.cacheHit)).toBe(true);
        expect(control.instances).toHaveLength(2); expect(control.tasks).toHaveLength(2); released();
        const before = await JSZip.loadAsync(original, {checkCRC32: true}), after = await JSZip.loadAsync(output, {checkCRC32: true});
        expect(Object.keys(after.files)).toEqual(Object.keys(before.files));
        for (const name of Object.keys(before.files)) {
            const a = before.files[name]!, b = after.files[name]!;
            expect([b.name, b.dir, b.date, b.comment, b.unixPermissions, b.dosPermissions]).toEqual(
                [a.name, a.dir, a.date, a.comment, a.unixPermissions, a.dosPermissions]);
            expect(await b.async('nodebuffer')).toEqual(await a.async('nodebuffer'));
            if (!names.includes(name)) {
                const old = positions(original).entries.find(entry => entry.name === name)!;
                const next = positions(output).entries.find(entry => entry.name === name)!;
                const oldSize = original.readUInt32LE(old.central + 20), nextSize = output.readUInt32LE(next.central + 20);
                expect(output.subarray(next.local, next.data + nextSize)).toEqual(original.subarray(old.local, old.data + oldSize));
            }
        }
        expect((await fs.stat(zipPath)).mode & 0o777).toBe(0o640);
        await fs.writeFile(zipPath, original);
        const cached = await compact();
        expect(cached.entries.every(entry => entry.cacheHit)).toBe(true); expect(control.instances).toHaveLength(2);
        expect(await fs.readFile(zipPath)).toEqual(output);
    });
    it('压缩结果更大时保留原始 ZIP 字节，不因为重打包而变大', async () => {
        const original = await fixture({level: 9});
        control.start = (worker, data, id) => worker.emit('message', {id, bytes: deflateRawSync(data, {level: 0})});
        expect((await compact()).savedBytes).toBe(0);
        expect(await fs.readFile(zipPath)).toEqual(original); released();
    });
    it('只有一个条目获益时保留另外两个 WASM 的原压缩数据', async () => {
        const original = await fixture();
        const firstSource = source(0);
        control.start = (worker, data, id) => worker.emit('message', {id, bytes: deflateRawSync(data, {level: data.equals(firstSource) ? 9 : 0})});
        const result = await compact(); expect(result.entries.filter(entry => entry.afterBytes < entry.beforeBytes)).toHaveLength(1);
        const output = await fs.readFile(zipPath);
        for (const name of names.slice(1)) {
            const a = positions(original).entries.find(entry => entry.name === name)!, b = positions(output).entries.find(entry => entry.name === name)!;
            expect(output.subarray(b.data, b.data + output.readUInt32LE(b.central + 20))).toEqual(
                original.subarray(a.data, a.data + original.readUInt32LE(a.central + 20)));
        }
    });
    it.each(['short', 'checksum', 'different-source'] as const)('缓存损坏明确失败并保留原包（%s）', async mode => {
        const original = await fixture(), first = await compact(); await fs.writeFile(zipPath, original);
        const file = resolve(cache, `${first.entries[0]!.sha256}.deflate-cache`);
        let damaged: Buffer = Buffer.from('broken');
        if (mode === 'checksum') {damaged = await fs.readFile(file); damaged[32] = damaged[32]! ^ 1;}
        if (mode === 'different-source') {const compressed = deflateRawSync(Buffer.from('different bytes')); damaged = Buffer.concat([createHash('sha256').update(compressed).digest(), compressed]);}
        await fs.writeFile(file, damaged);
        await expect(compact()).rejects.toThrow(mode === 'different-source' ? '解压字节' : '缓存校验');
        expect(await fs.readFile(zipPath)).toEqual(original); expect(control.instances).toHaveLength(2);
    });
    it.each(['invalid-stream', 'different-source'] as const)('worker 的错误压缩结果不能进入缓存或 ZIP（%s）', async mode => {
        const original = await fixture(); control.start = (worker, _data, id) => worker.emit('message', {id, bytes: mode === 'invalid-stream' ? Buffer.from('invalid') : deflateRawSync(Buffer.from('different'))});
        await expect(compact()).rejects.toThrow(); expect(await fs.readFile(zipPath)).toEqual(original); released();
        await expect(fs.readdir(cache)).rejects.toMatchObject({code: 'ENOENT'});
    });
    it.each(['error', 'undefined', 'exit', 'invalid', 'timeout', 'construct', 'terminate-success', 'terminate-failure'] as const)(
        'worker 失败完整释放并保留原包（%s）', async mode => {
            const original = await fixture(), failure = Error('worker failure');
            if (mode === 'construct') control.constructError = failure;
            if (mode.startsWith('terminate')) control.terminateError = failure;
            control.start = (worker, data, id) => {
                if (mode === 'error' || mode === 'terminate-failure') worker.emit('error', failure);
                if (mode === 'undefined') worker.emit('error', undefined);
                if (mode === 'exit') worker.emit('exit', 0);
                if (mode === 'invalid') worker.emit('message', {id, bytes: 'invalid'});
                if (mode === 'terminate-success') worker.emit('message', {id, bytes: deflateRawSync(data)});
            };
            const result = compact({workerTimeoutMs: 5});
            if (mode === 'undefined') await expect(result).rejects.toBeUndefined();
            else if (mode.startsWith('terminate')) await expect(result).rejects.toBeInstanceOf(AggregateError);
            else if (mode === 'error' || mode === 'construct') await expect(result).rejects.toBe(failure);
            else await expect(result).rejects.toThrow();
            expect(await fs.readFile(zipPath)).toEqual(original); released();
        });
    it('worker 完成后到达的重复消息、error、exit 不改变已选结果或留下监听', async () => {
        await fixture(); control.start = (worker, data, id) => {
            worker.emit('message', {id, bytes: deflateRawSync(data)}); worker.emit('error', Error('late')); worker.emit('exit', 1); worker.emit('message', null);
        };
        await expect(compact()).resolves.toMatchObject({savedBytes: expect.any(Number)}); released();
    });
    it.each(['cache-read', 'cache-mkdir', 'cache-rename', 'zip-write', 'zip-rename', 'cleanup', 'changed', 'temp-collision'] as const)(
        '文件系统失败或源包变化不能覆盖原文件（%s）', async mode => {
            const original = await fixture(), failure = Error('filesystem failure');
            const nativeRename = fs.rename, nativeWrite = fs.writeFile, nativeRemove = fs.rm, nativeOpen = fs.open;
            if (mode === 'cache-read') await fs.writeFile(cache, 'not a directory');
            if (mode === 'cache-mkdir') vi.spyOn(fs, 'mkdir').mockRejectedValue(failure);
            if (mode === 'cache-rename' || mode === 'zip-rename' || mode === 'cleanup') vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
                if ((mode === 'cache-rename' && String(to).endsWith('.deflate-cache')) || (mode !== 'cache-rename' && to === zipPath)) throw failure;
                await nativeRename(from, to);
            });
            if (mode === 'zip-write' || mode === 'temp-collision') vi.spyOn(fs, 'open').mockImplementation(async (file, flags, permissions) => {
                if (mode === 'temp-collision') await nativeWrite(file, 'unrelated temporary file');
                const handle = await nativeOpen(file, flags, permissions);
                if (String(file).startsWith(zipPath + '.')) vi.spyOn(handle, 'writeFile').mockImplementation(async () => {await nativeWrite(file, 'partial'); throw failure;});
                return handle;
            });
            if (mode === 'cleanup') vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
                if (String(file).startsWith(zipPath + '.')) throw Error('cleanup failure');
                await nativeRemove(file, options);
            });
            if (mode === 'changed') control.start = (worker, data, id) => {void nativeWrite(zipPath, 'replacement').then(() => worker.emit('message', {id, bytes: deflateRawSync(data)}));};
            await expect(compact()).rejects.toThrow();
            expect(await fs.readFile(zipPath)).toEqual(mode === 'changed' ? Buffer.from('replacement') : original); released();
            if (mode !== 'cleanup') expect((await fs.readdir(directory)).filter(name => name.endsWith('.tmp'))).toEqual([]);
            if (mode === 'temp-collision') expect(await fs.readFile(resolve(cache, (await fs.readdir(cache)).find(name => name.endsWith('.tmp'))!), 'utf8')).toBe('unrelated temporary file');
        });
    it('固定 WASM 必须使用 DEFLATE', async () => {const original = await fixture({store: true}); await expect(compact()).rejects.toThrow('不是 DEFLATE'); expect(await fs.readFile(zipPath)).toEqual(original);});
    it('对 JSZip 实际生成且 CRC 正常的数据描述符 ZIP 在变更前受控拒绝', async () => {
        const original = await fixture({streaming: true});
        await expect(JSZip.loadAsync(original, {checkCRC32: true})).resolves.toBeInstanceOf(JSZip);
        expect(original.readUInt16LE(positions(original).first.central + 8) & 8).toBe(8);
        await expect(compact()).rejects.toThrow('数据描述符');
        expect(await fs.readFile(zipPath)).toEqual(original); expect(control.instances).toHaveLength(0);
    });
    it('拒绝不匹配的压缩器版本', async () => {
        const original = await fixture(), native = fs.readFile;
        vi.spyOn(fs, 'readFile').mockImplementation((async (file, options) => String(file).endsWith('/@gfx/zopfli/package.json') || String(file).endsWith('/zopfli/package.json')
            ? JSON.stringify({version: 'other'}) : native(file, options)) as typeof fs.readFile);
        // pnpm 包路径最后仍以 @gfx/zopfli/package.json 结尾。
        await expect(compact()).rejects.toThrow('版本'); expect(await fs.readFile(zipPath)).toEqual(original);
    });
    it('worker 脚本复用单一实例处理多条消息，按分级参数调用 raw DEFLATE（<64KiB 关闭 blocksplitting）', async () => {
        const script = await fs.readFile(resolve(root, 'scripts/wasm/zip-deflate-worker.cjs'), 'utf8');
        const bytes = Uint8Array.from([1, 2, 3]), postMessage = vi.fn();
        const deflateAsync = vi.fn<(data: Uint8Array, options: {numiterations: number; blocksplitting: boolean}) => Promise<Uint8Array<ArrayBufferLike>>>(async () => bytes);
        let onMessage: ((msg: unknown) => void) | undefined;
        const parentPort = {postMessage, on: (_event: string, handler: (msg: unknown) => void) => {onMessage = handler;}};
        runInNewContext(script, {Error, require: (name: string) => name === 'node:worker_threads'
            ? {parentPort} : {deflateAsync}}, {filename: resolve(root, 'scripts/wasm/zip-deflate-worker.cjs')});
        expect(onMessage).toBeTypeOf('function');

        const smallBytes = Uint8Array.from([7]);
        onMessage!({id: 1, data: smallBytes});
        await Promise.resolve();
        expect(deflateAsync).toHaveBeenCalledWith(smallBytes, {numiterations: 1, blocksplitting: false});
        expect(postMessage).toHaveBeenCalledWith({id: 1, bytes}, [bytes.buffer]);

        const mediumBytes = new Uint8Array(64 * 1024);
        onMessage!({id: 2, data: mediumBytes});
        await Promise.resolve();
        expect(deflateAsync).toHaveBeenCalledWith(mediumBytes, {numiterations: 5, blocksplitting: true});
        expect(postMessage).toHaveBeenCalledWith({id: 2, bytes}, [bytes.buffer]);

        const hugeWasmBytes = new Uint8Array(2 * 1024 * 1024);
        onMessage!({id: 3, data: hugeWasmBytes});
        await Promise.resolve();
        expect(deflateAsync).toHaveBeenCalledWith(hugeWasmBytes, {numiterations: 1, blocksplitting: true});
        expect(postMessage).toHaveBeenCalledWith({id: 3, bytes}, [bytes.buffer]);

        // Subarray view must NOT transfer its shared backing ArrayBuffer.
        const poolView = new Uint8Array(new ArrayBuffer(8), 2, 4);
        deflateAsync.mockResolvedValueOnce(poolView);
        onMessage!({id: 10, data: smallBytes});
        await Promise.resolve();
        await Promise.resolve();
        expect(postMessage).toHaveBeenLastCalledWith({id: 10, bytes: poolView});

        // Empty view and SharedArrayBuffer-backed view must NOT use transfer list.
        const emptyView = new Uint8Array(0);
        deflateAsync.mockResolvedValueOnce(emptyView);
        onMessage!({id: 11, data: smallBytes});
        await Promise.resolve();
        await Promise.resolve();
        expect(postMessage).toHaveBeenLastCalledWith({id: 11, bytes: emptyView});

        if (typeof SharedArrayBuffer !== 'undefined') {
            const sharedView = new Uint8Array(new SharedArrayBuffer(4));
            deflateAsync.mockResolvedValueOnce(sharedView);
            onMessage!({id: 12, data: smallBytes});
            await Promise.resolve();
            await Promise.resolve();
            expect(postMessage).toHaveBeenLastCalledWith({id: 12, bytes: sharedView});
        }

        onMessage!({id: 4, data: 'invalid'});
        expect(postMessage).toHaveBeenCalledWith({id: 4, error: expect.stringContaining('无效任务')});

        deflateAsync.mockRejectedValueOnce(new Error('zopfli failed'));
        onMessage!({id: 5, data: smallBytes});
        await Promise.resolve();
        await Promise.resolve();
        expect(postMessage).toHaveBeenCalledWith({id: 5, error: 'zopfli failed'});

        deflateAsync.mockRejectedValueOnce('raw zopfli failure');
        onMessage!({id: 6, data: smallBytes});
        await Promise.resolve();
        await Promise.resolve();
        expect(postMessage).toHaveBeenCalledWith({id: 6, error: 'raw zopfli failure'});
    });
    it('支持 Firefox/Safari 的 asyncify ONNX WASM 并拒绝同时包含两个 ONNX 变体的包', async () => {
        const asyncifyZip = new JSZip();
        const asyncifyNames = [
            'fluent-read-ai/ort-wasm-simd-threaded.asyncify.wasm',
            'fluent-read-ai/wllama.wasm',
        ];
        asyncifyNames.forEach((name, index) => asyncifyZip.file(name, source(index), {date, createFolders: false, compression: 'DEFLATE'}));
        asyncifyZip.file('a.txt', 'unchanged', {date, createFolders: false, compression: 'DEFLATE'});
        await fs.writeFile(zipPath, await asyncifyZip.generateAsync({type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 1}}));
        const result = await compact();
        expect(result.entries.map(e => e.name)).toEqual(asyncifyNames);
        expect(result.savedBytes).toBeGreaterThan(0);

        // 同时包含 .jspi.wasm 和 .asyncify.wasm 必须被拒绝。
        asyncifyZip.file('fluent-read-ai/ort-wasm-simd-threaded.jspi.wasm', source(9), {date, createFolders: false, compression: 'DEFLATE'});
        await fs.writeFile(zipPath, await asyncifyZip.generateAsync({type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 1}}));
        await expect(compact()).rejects.toThrow('同时包含多个 ONNX WASM 条目');
    });
    it('扩展重压覆盖所有 >= 1 KiB 的 DEFLATE 条目，跳过小条目与 STORE 条目，并按摘要去重与限流并发', async () => {
        const zip = new JSZip();
        names.forEach((name, index) => zip.file(name, source(index), {date, createFolders: false, compression: 'DEFLATE'}));
        const largeScript = Buffer.from(('export const payload = "fluentread-large-script-chunk";\n').repeat(2200));
        const largeJson = Buffer.from(JSON.stringify({items: Array.from({length: 5000}, (_, i) => `message-${i}-reusable`)}));
        const largeStored = Buffer.alloc(MIN_COMPACT_ENTRY_BYTES + 1024, 0x41);
        expect(largeScript.length).toBeGreaterThanOrEqual(MIN_COMPACT_ENTRY_BYTES);
        expect(largeJson.length).toBeGreaterThanOrEqual(MIN_COMPACT_ENTRY_BYTES);

        zip.file('content.js', largeScript, {date, createFolders: false, compression: 'DEFLATE'});
        zip.file('duplicate-content.js', largeScript, {date, createFolders: false, compression: 'DEFLATE'});
        zip.file('i18n/en-US.json', largeJson, {date, createFolders: false, compression: 'DEFLATE'});
        zip.file('stored-large.bin', largeStored, {date, createFolders: false, compression: 'STORE'});
        zip.file('small.txt', 'tiny-unchanged'.repeat(50), {date, createFolders: false, compression: 'DEFLATE'});
        const original = await zip.generateAsync({type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE', compressionOptions: {level: 1}});
        await fs.writeFile(zipPath, original);

        let active = 0;
        let peak = 0;
        const dispatchedSizes: number[] = [];
        control.start = (worker, data, id) => {
            active += 1;
            peak = Math.max(peak, active);
            dispatchedSizes.push(data.length);
            setTimeout(() => {
                active -= 1;
                worker.emit('message', {id, bytes: deflateRawSync(data, {level: 9})});
            }, 5);
        };

        const result = await compact({concurrency: 2});
        const output = await fs.readFile(zipPath);
        expect(peak).toBe(2);
        expect(result.entries.map(e => e.name)).toEqual([
            ...names,
            'content.js',
            'duplicate-content.js',
            'i18n/en-US.json',
        ]);
        // 持久化 worker 池仅启动 concurrency=2 个 worker 复用处理 4 条去重任务（duplicate-content.js 复用同摘要结果）。
        expect(control.instances).toHaveLength(2);
        expect(control.tasks).toHaveLength(4);
        // LPT 调度优先派发体积/权重最大的条目。
        expect(dispatchedSizes[0]!).toBeGreaterThanOrEqual(dispatchedSizes[dispatchedSizes.length - 1]!);
        expect(result.entries.find(e => e.name === 'duplicate-content.js')?.cacheHit).toBe(true);
        expect(result.savedBytes).toBeGreaterThan(0);
        released();

        await expect(verifyExtensionZipPreservation(original, output)).resolves.toBeUndefined();

        // 非目标的 STORE 大文件本地记录保持逐字节不变；< 1 KiB 的小 DEFLATE 文件走原生 L9 无损重压且内容逐字节一致。
        {
            const old = positions(original).entries.find(entry => entry.name === 'stored-large.bin')!;
            const next = positions(output).entries.find(entry => entry.name === 'stored-large.bin')!;
            const oldSize = original.readUInt32LE(old.central + 20);
            const nextSize = output.readUInt32LE(next.central + 20);
            expect(output.subarray(next.local, next.data + nextSize)).toEqual(original.subarray(old.local, old.data + oldSize));
        }
        {
            const afterSmall = await (await JSZip.loadAsync(output, {checkCRC32: true})).file('small.txt')!.async('string');
            expect(afterSmall).toBe('tiny-unchanged'.repeat(50));
        }

        // 第二次重压全量命中磁盘缓存，不再启动任何新 worker。
        await fs.writeFile(zipPath, original);
        const cached = await compact({concurrency: 2});
        expect(cached.entries.every(entry => entry.cacheHit)).toBe(true);
        expect(control.instances).toHaveLength(2);
        expect(await fs.readFile(zipPath)).toEqual(output);
    });
    it('支持复用 finalizeAndVerifyExtensionZip 返回的 preVerified 上下文跳过重复全量解压', async () => {
        const zip = new JSZip();
        zip.file('manifest.json', JSON.stringify({name: 'FluentRead', key: 'MIIBIjANBgkqh'}), {date, createFolders: false, compression: 'DEFLATE'});
        names.forEach((name, index) => zip.file(name, source(index), {date, createFolders: false, compression: 'DEFLATE'}));
        const original = await zip.generateAsync({type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE', compressionOptions: {level: 1}});
        await fs.writeFile(zipPath, original);

        const preVerified = await finalizeAndVerifyExtensionZip('chrome', zipPath);
        expect(preVerified).toBeDefined();
        expect(preVerified!.decodedEntries.size).toBe(3);

        const result = await compactExtensionZip(zipPath, root, {cacheDirectory: cache, preVerified});
        expect(result.savedBytes).toBeGreaterThan(0);
        await expect(verifyExtensionZipPreservation(original, await fs.readFile(zipPath))).resolves.toBeUndefined();
    });
    it('LPT 调度覆盖超大/中型/小型条目并按默认并发处理超大 WASM，且正确处理 worker 消息异常分支', async () => {
        const zip = new JSZip();
        const hugeWasm = Buffer.alloc(2 * 1024 * 1024 + 64, 0x42);
        const mediumWasm = source(1);
        const smallEntry = Buffer.from('small-compressible-entry-'.repeat(120));
        expect(smallEntry.length).toBeGreaterThanOrEqual(MIN_COMPACT_ENTRY_BYTES);
        expect(smallEntry.length).toBeLessThan(64 * 1024);

        zip.file(names[0]!, hugeWasm, {date, createFolders: false, compression: 'DEFLATE'});
        zip.file(names[1]!, mediumWasm, {date, createFolders: false, compression: 'DEFLATE'});
        zip.file('small-target.js', smallEntry, {date, createFolders: false, compression: 'DEFLATE'});
        const original = await zip.generateAsync({type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE', compressionOptions: {level: 1}});
        await fs.writeFile(zipPath, original);

        control.start = (worker, data, id) => {
            // 先发送不匹配 taskId 的无关消息，验证会被安全忽略后再接收正确响应。
            worker.emit('message', {id: id + 999, bytes: Buffer.from([1])});
            worker.emit('message', {id, bytes: deflateRawSync(data, {level: 9})});
        };
        const result = await compact();
        expect(result.entries.map(entry => entry.name)).toEqual([...names, 'small-target.js']);
        released();

        await fs.writeFile(zipPath, original);
        const emptyCache = resolve(directory, 'cache-error-branches');
        control.start = (worker, _data, id) => worker.emit('message', {id, error: 'worker zopfli error'});
        await expect(compactExtensionZip(zipPath, root, {cacheDirectory: emptyCache})).rejects.toThrow('worker zopfli error');
        released();

        control.start = (worker, _data, id) => worker.emit('message', {id, error: ''});
        await expect(compactExtensionZip(zipPath, root, {cacheDirectory: emptyCache})).rejects.toThrow('无效数据');
        released();

        control.start = (worker) => worker.emit('message', null);
        await expect(compactExtensionZip(zipPath, root, {cacheDirectory: emptyCache})).rejects.toThrow('无效数据');
        released();
    });
    it.each(['mismatch-mid', 'truncated', 'extended'] as const)(
        '流式 ZIP 校验准确检测多块匹配、字节篡改、截断与追加（%s）', async mode => {
            // 使用 > 1 MiB 不可压随机结构（stored 大块）确保 fileEqualsBuffer 跨越多个 1 MiB 分块。
            const bigPayload = Buffer.alloc(1_500_000);
            for (let i = 0; i < bigPayload.length; i += 1) bigPayload[i] = (i * 73 + (i >>> 8) * 17) & 0xff;
            const zip = new JSZip();
            names.forEach((name, index) => zip.file(name, source(index), {date, createFolders: false, compression: 'DEFLATE'}));
            zip.file('big.bin', bigPayload, {date, createFolders: false, compression: 'STORE'});
            const original = await zip.generateAsync({type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE', compressionOptions: {level: 1}});
            await fs.writeFile(zipPath, original);

            const nativeWrite = fs.writeFile;
            control.start = (worker, data, id) => {
                const mutated = Buffer.from(original);
                if (mode === 'mismatch-mid') {
                    const offset = Math.min(1_100_000, mutated.length - 1);
                    mutated[offset] = mutated[offset]! ^ 1;
                    void nativeWrite(zipPath, mutated).then(() => worker.emit('message', {id, bytes: deflateRawSync(data, {level: 9})}));
                } else if (mode === 'truncated') {
                    void nativeWrite(zipPath, mutated.subarray(0, mutated.length - 3)).then(() => worker.emit('message', {id, bytes: deflateRawSync(data, {level: 9})}));
                } else {
                    void nativeWrite(zipPath, Buffer.concat([mutated, Buffer.from([0x01, 0x02])])).then(() => worker.emit('message', {id, bytes: deflateRawSync(data, {level: 9})}));
                }
            };
            await expect(compact()).rejects.toThrow('压缩期间 ZIP 已被其他任务改写');
            released();
        });
    it('并发缓存校验保持 miss 顺序确定性，并安全处理分片短写与零字节写入异常', async () => {
        const zip = new JSZip();
        names.forEach((name, index) => zip.file(name, source(index), {date, createFolders: false, compression: 'DEFLATE'}));
        zip.file('chunk-a.js', Buffer.from(('alpha-content-').repeat(300)), {date, createFolders: false, compression: 'DEFLATE'});
        zip.file('chunk-b.js', Buffer.from(('beta-content-').repeat(300)), {date, createFolders: false, compression: 'DEFLATE'});
        const original = await zip.generateAsync({type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE', compressionOptions: {level: 1}});
        await fs.writeFile(zipPath, original);

        // 模拟缓存文件 handle.write 短写分片，验证无需 Buffer.concat 也能完整落盘。
        const nativeOpen = fs.open;
        let shortWriteCalls = 0;
        const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (file, flags, permissions) => {
            const handle = await nativeOpen(file, flags, permissions);
            if (String(file).includes('.deflate-cache.')) {
                const nativeHandleWrite = handle.write.bind(handle) as unknown as (
                    buffer: Uint8Array,
                    offset?: number | null,
                    length?: number | null,
                    position?: number | null,
                ) => Promise<{bytesWritten: number; buffer: Uint8Array}>;
                vi.spyOn(handle, 'write').mockImplementation((async (buffer: Uint8Array, offset = 0, length = 0) => {
                    shortWriteCalls += 1;
                    const step = Math.min(length, 16);
                    return nativeHandleWrite(buffer, offset, step);
                }) as unknown as typeof handle.write);
            }
            return handle;
        });

        const first = await compact({concurrency: 2});
        expect(shortWriteCalls).toBeGreaterThan(first.entries.length);
        openSpy.mockRestore();

        // 删除中间一条缓存，验证并发读校验后仍按确定性顺序重压并命中其余缓存。
        await fs.writeFile(zipPath, original);
        await fs.rm(resolve(cache, `${first.entries[1]!.sha256}.deflate-cache`));
        control.tasks.length = 0;
        const second = await compact({concurrency: 2});
        expect(second.entries.filter(entry => !entry.cacheHit).map(entry => entry.name)).toEqual([first.entries[1]!.name]);
        expect(control.tasks).toHaveLength(1);

        // handle.write 返回 0 字节时必须显式抛错并清理临时文件。
        await fs.writeFile(zipPath, original);
        await fs.rm(resolve(cache, `${first.entries[0]!.sha256}.deflate-cache`));
        vi.spyOn(fs, 'open').mockImplementation(async (file, flags, permissions) => {
            const handle = await nativeOpen(file, flags, permissions);
            if (String(file).includes('.deflate-cache.')) {
                vi.spyOn(handle, 'write').mockImplementation((async () => ({bytesWritten: 0, buffer: Buffer.alloc(0)})) as unknown as typeof handle.write);
            }
            return handle;
        });
        await expect(compact({concurrency: 1})).rejects.toThrow('未推进字节偏移');
        expect((await fs.readdir(cache)).filter(name => name.endsWith('.tmp'))).toEqual([]);
    });
    it('流式校验支持无变化重压且多缓存条目损坏时拒绝并保留原包', async () => {
        const original = await fixture({level: 9});
        control.start = (worker, data, id) => worker.emit('message', {id, bytes: deflateRawSync(data, {level: 0})});
        await expect(compact()).resolves.toMatchObject({savedBytes: 0});
        expect(await fs.readFile(zipPath)).toEqual(original);

        const entries = await fs.readdir(cache);
        const target = entries.find(name => name.endsWith('.deflate-cache'))!;
        const targetPath = resolve(cache, target);
        const data = await fs.readFile(targetPath);
        data[32] = data[32]! ^ 1;
        await fs.writeFile(targetPath, data);
        await expect(compact()).rejects.toThrow('缓存校验');
        expect(await fs.readFile(zipPath)).toEqual(original);
    });
    it('流式 ZIP 校验在读取途中发生并发截断（bytesRead=0）时立即拒绝', async () => {
        await fixture({level: 9});
        control.start = (worker, data, id) => worker.emit('message', {id, bytes: deflateRawSync(data, {level: 0})});
        const nativeOpen = fs.open;
        vi.spyOn(fs, 'open').mockImplementation(async (file, flags, permissions) => {
            const handle = await nativeOpen(file, flags, permissions);
            if (file === zipPath && flags === 'r') {
                vi.spyOn(handle, 'read').mockImplementation((async (buffer: Uint8Array) => ({bytesRead: 0, buffer})) as unknown as typeof handle.read);
            }
            return handle;
        });
        await expect(compact()).rejects.toThrow('压缩期间 ZIP 已被其他任务改写');
    });
});

type Mutator = (bytes: Buffer, p: ReturnType<typeof positions>) => void;
const corruptions: Array<[string, string, Mutator]> = [
    ['EOCD comment', 'EOCD', (b, p) => b.writeUInt16LE(0xffff, p.end + 20)],
    ['disk', '多盘', (b, p) => b.writeUInt16LE(1, p.end + 4)],
    ['central disk', '多盘', (b, p) => b.writeUInt16LE(1, p.end + 6)],
    ['disk count', '多盘', (b, p) => b.writeUInt16LE(1, p.end + 8)],
    ['ZIP64 count', 'ZIP64', (b, p) => {b.writeUInt16LE(0xffff, p.end + 8); b.writeUInt16LE(0xffff, p.end + 10);}],
    ['ZIP64 central size', 'ZIP64', (b, p) => b.writeUInt32LE(0xffffffff, p.end + 12)],
    ['ZIP64 central offset', 'ZIP64', (b, p) => b.writeUInt32LE(0xffffffff, p.end + 16)],
    ['central bounds', '目录位置', (b, p) => b.writeUInt32LE(1, p.end + 12)],
    ['central count overflow', '目录记录', (b, p) => {const count = b.readUInt16LE(p.end + 10) + 1; b.writeUInt16LE(count, p.end + 8); b.writeUInt16LE(count, p.end + 10);}],
    ['central signature', '目录签名', (b, p) => b.writeUInt32LE(0, p.first.central)],
    ['central field length', '可变字段', (b, p) => b.writeUInt16LE(0xffff, p.first.central + 28)],
    ['encrypted', '加密', (b, p) => b.writeUInt16LE(1, p.first.central + 8)],
    ['entry disk', '多盘条目', (b, p) => b.writeUInt16LE(1, p.first.central + 34)],
    ...[20, 24, 42].map(offset => [`ZIP64 entry ${offset}`, 'ZIP64', (b: Buffer, p: ReturnType<typeof positions>) => b.writeUInt32LE(0xffffffff, p.first.central + offset)] as [string, string, Mutator]),
    ['filename encoding', '文件名编码', (b, p) => {b[p.first.central + 46] = 255;}],
    ['duplicate name', '重复', (b, p) => {const a = p.entries.find(e => e.name === 'a.txt')!, z = p.entries.find(e => e.name === 'b.txt')!; b.copy(b, z.central + 46, a.central + 46, a.central + 51);}],
    ['extra header', '附加字段不完整', (b, p) => b.writeUInt16LE(1, p.first.central + 30)],
    ['extra size', '附加字段长度', (b, p) => {b.writeUInt16LE(4, p.first.central + 30); const x = p.first.central + 46 + b.readUInt16LE(p.first.central + 28); b.writeUInt16LE(2, x); b.writeUInt16LE(8, x + 2);}],
    ['ZIP64 extra', 'ZIP64', (b, p) => {b.writeUInt16LE(4, p.first.central + 30); const x = p.first.central + 46 + b.readUInt16LE(p.first.central + 28); b.writeUInt16LE(1, x); b.writeUInt16LE(0, x + 2);}],
    ['local bounds', '本地记录位置', (b, p) => b.writeUInt32LE(p.end, p.first.central + 42)],
    ['local signature', '本地记录签名', (b, p) => b.writeUInt32LE(0, p.first.local)],
    ['local data bounds', '本地数据', (b, p) => b.writeUInt16LE(0xffff, p.first.local + 26)],
    ...[6, 8, 14, 18, 22].map(offset => [`local mismatch ${offset}`, '本地记录与目录', (b: Buffer, p: ReturnType<typeof positions>) => {b[p.first.local + offset] = b[p.first.local + offset]! ^ 1;}] as [string, string, Mutator]),
    ['local name', '本地文件名', (b, p) => {b[p.first.local + 30] = 65;}],
    ['local extra', '附加字段不完整', (b, p) => b.writeUInt16LE(1, p.first.local + 28)],
    ['entry overlap', '重叠', (b, p) => {const size = b.readUInt32LE(p.first.central + 20) + 1; b.writeUInt32LE(size, p.first.central + 20); b.writeUInt32LE(size, p.first.local + 18);}],
    ['central count underflow', '数量', (b, p) => {const count = b.readUInt16LE(p.end + 10) - 1; b.writeUInt16LE(count, p.end + 8); b.writeUInt16LE(count, p.end + 10);}],
    ['missing target', '缺少固定 WASM', (b, p) => {b[p.first.central + 46] = 65; b[p.first.local + 30] = 65;}],
];
describe('ZIP 结构边界', () => {
    it.each(corruptions)('拒绝 %s，任何失败不修改原包', async (_name, reason, mutate) => {
        const original = await fixture(); mutate(original, positions(original)); await fs.writeFile(zipPath, original);
        await expect(compact()).rejects.toThrow(reason); expect(await fs.readFile(zipPath)).toEqual(original); expect(control.instances).toHaveLength(0);
    });
    it('截断的文件没有可用 EOCD', async () => {await fs.writeFile(zipPath, Buffer.from('PK')); await expect(compact()).rejects.toThrow('EOCD');});
});

/** 插入不属于文件内容的前缀/对齐字节，按标准目录偏移重定位夹具。 */
function insertArchiveBytes(bytes: Buffer, at: number, extra: Buffer): Buffer {
    const p = positions(bytes), output = Buffer.concat([bytes.subarray(0, at), extra, bytes.subarray(at)]);
    for (const entry of p.entries) output.writeUInt32LE(entry.local + (entry.local >= at ? extra.length : 0), entry.central + extra.length + 42);
    output.writeUInt32LE(bytes.readUInt32LE(p.end + 16) + extra.length, p.end + extra.length + 16);
    return output;
}

describe('完整 ZIP 保留契约', () => {
    it.each(['count', 'central', 'local', 'end', 'prefix', 'suffix', 'non-target-stream'] as const)(
        '独立校验拒绝元数据或非目标字节变化（%s）', async kind => {
            let original = await fixture(), output: Buffer, reason: string;
            if (kind === 'count') {output = await fixture({extra: true}); reason = '条目数量';}
            else if (kind === 'central') {output = await fixture({fileComment: 'preserve this entry comment'}); reason = 'ZIP 元数据';}
            else if (kind === 'local') {output = Buffer.from(original); output[positions(output).first.local + 10] ^= 1; reason = '本地元数据';}
            else if (kind === 'end') {output = await fixture({zipComment: 'preserve the archive comment'}); reason = 'EOCD 元数据';}
            else if (kind === 'prefix') {
                original = insertArchiveBytes(original, 0, Buffer.from('PREFIX')); output = Buffer.from(original); output[0] ^= 1; reason = '前缀';
            } else if (kind === 'suffix') {
                const p = positions(original); output = insertArchiveBytes(original, p.first.data + original.readUInt32LE(p.first.central + 20), Buffer.from('PADDING')); reason = '尾部字节';
            } else {
                const storeZip = new JSZip();
                names.forEach((name, index) => storeZip.file(name, source(index), {date, createFolders: false, compression: 'DEFLATE'}));
                storeZip.file('stored.txt', 'immutable-store-bytes', {date, createFolders: false, compression: 'STORE'});
                original = await storeZip.generateAsync({type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE', compressionOptions: {level: 1}});
                output = Buffer.from(original);
                const s = positions(output).entries.find(entry => entry.name === 'stored.txt')!;
                output[s.data] = output[s.data]! ^ 1;
                reason = '非目标条目字节';
            }
            await expect(verifyExtensionZipPreservation(original, output)).rejects.toThrow(reason);
        });
    it('重压保留标准 ZIP 的前缀及目标文件之后的对齐字节', async () => {
        let original = await fixture(); original = insertArchiveBytes(original, 0, Buffer.from('PREFIX'));
        const p = positions(original); original = insertArchiveBytes(original, p.first.data + original.readUInt32LE(p.first.central + 20), Buffer.from('PADDING'));
        await fs.writeFile(zipPath, original); await compact();
        await expect(verifyExtensionZipPreservation(original, await fs.readFile(zipPath))).resolves.toBeUndefined();
    });
    it('CRC32 相同仍逐字节拒绝不同的 WASM 内容', async () => {
        const crc32 = (bytes: Buffer) => {
            let crc = -1;
            for (const byte of bytes) {crc ^= byte; for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);}
            return (crc ^ -1) >>> 0;
        };
        const first = Buffer.alloc(8), different = Buffer.alloc(8); different[0] = 1;
        const base = crc32(different), basis = new Map<number, {value: number; mask: number}>();
        for (let column = 0; column < 32; column += 1) {
            const trial = Buffer.from(different); trial[4 + Math.floor(column / 8)]! ^= 1 << (column % 8);
            let value = (crc32(trial) ^ base) >>> 0, mask = (1 << column) >>> 0;
            for (let bit = 31; bit >= 0; bit -= 1) if (value & (1 << bit)) {
                const previous = basis.get(bit);
                if (!previous) {basis.set(bit, {value, mask}); break;}
                value = (value ^ previous.value) >>> 0; mask = (mask ^ previous.mask) >>> 0;
            }
        }
        let needed = (crc32(first) ^ base) >>> 0, mask = 0;
        for (let bit = 31; bit >= 0; bit -= 1) if (needed & (1 << bit)) {const entry = basis.get(bit)!; needed = (needed ^ entry.value) >>> 0; mask = (mask ^ entry.mask) >>> 0;}
        expect(needed).toBe(0);
        for (let bit = 0; bit < 32; bit += 1) if (mask & (1 << bit)) different[4 + Math.floor(bit / 8)]! ^= 1 << (bit % 8);
        expect(different).not.toEqual(first); expect(crc32(different)).toBe(crc32(first));
        const original = await fixture({first}), output = await fixture({first: different});
        await expect(verifyExtensionZipPreservation(original, output)).rejects.toThrow('解压内容');
    });
    it('原生 CRC32 校验拒绝损坏的非目标条目且不启动 worker 或改写原包', async () => {
        const original = await fixture();
        const broken = Buffer.from(original);
        const nonTarget = positions(broken).entries.find(entry => entry.name === 'a.txt')!;
        broken[nonTarget.data] = broken[nonTarget.data]! ^ 0xff;
        await fs.writeFile(zipPath, broken);
        await expect(compact()).rejects.toThrow('CRC32');
        expect(await fs.readFile(zipPath)).toEqual(broken);
        expect(control.instances).toHaveLength(0);
        await expect(verifyExtensionZipPreservation(broken, broken)).rejects.toThrow('CRC32');
    });
});

describe('原生标准 ZIP 解析与快速打包辅助', () => {
    it('parseStandardZip 与 verifyStandardZipCrc32 校验 STORE、DEFLATE 与空条目并拒绝损坏与未知方法', async () => {
        const zip = new JSZip();
        zip.file('stored.txt', 'hello-store', {compression: 'STORE', date, createFolders: false});
        zip.file('deflated.txt', 'hello-deflate-'.repeat(50), {compression: 'DEFLATE', date, createFolders: false});
        zip.file('empty.txt', '', {compression: 'STORE', date, createFolders: false});
        const bytes = await zip.generateAsync({type: 'nodebuffer'});

        const layout = verifyStandardZipCrc32(bytes);
        expect(layout.entries.map(e => e.name)).toEqual(['stored.txt', 'deflated.txt', 'empty.txt']);
        expect(readStandardZipEntry(bytes, layout.entries[0]!).toString('utf8')).toBe('hello-store');
        expect(readStandardZipEntry(bytes, layout.entries[1]!).toString('utf8')).toBe('hello-deflate-'.repeat(50));
        expect(readStandardZipEntry(bytes, layout.entries[2]!).length).toBe(0);

        const badStore = Buffer.from(bytes);
        badStore[layout.entries[0]!.dataOffset] = badStore[layout.entries[0]!.dataOffset]! ^ 1;
        expect(() => verifyStandardZipCrc32(badStore)).toThrow('CRC32');

        const badDeflate = Buffer.from(bytes);
        badDeflate[layout.entries[1]!.dataOffset] = badDeflate[layout.entries[1]!.dataOffset]! ^ 0xff;
        expect(() => verifyStandardZipCrc32(badDeflate)).toThrow('CRC32');

        // 解压流合法但声明的原始长度偏大时拒绝
        const wrongOrigSize = Buffer.from(bytes);
        const deflatedPos = positions(wrongOrigSize).entries[1]!;
        const inflatedLen = layout.entries[1]!.originalSize + 10;
        wrongOrigSize.writeUInt32LE(inflatedLen, deflatedPos.central + 24);
        wrongOrigSize.writeUInt32LE(inflatedLen, deflatedPos.local + 22);
        expect(() => verifyStandardZipCrc32(wrongOrigSize)).toThrow('解压长度');

        // 空 ZIP（0 个条目）可被 parseStandardZip 正常解析
        const emptyZipBytes = await new JSZip().generateAsync({type: 'nodebuffer'});
        const emptyLayout = verifyStandardZipCrc32(emptyZipBytes);
        expect(emptyLayout.entries).toEqual([]);
        expect(emptyLayout.localStart).toBe(emptyLayout.centralOffset);

        const badMethod = Buffer.from(bytes);
        const p = positions(badMethod).first;
        badMethod.writeUInt16LE(12, p.central + 10);
        badMethod.writeUInt16LE(12, p.local + 8);
        const parsedBadMethod = parseStandardZip(badMethod);
        expect(() => readStandardZipEntry(badMethod, parsedBadMethod.entries[0]!)).toThrow('不支持的压缩方法');
    });

    it('finalizeExtensionZip 原生校验 DEFLATE 损坏并在数据描述符 ZIP 时回退 JSZip', async () => {
        const buildChromeZip = async (options: {streaming?: boolean; deflate?: boolean}) => {
            const zip = new JSZip();
            zip.file('manifest.json', JSON.stringify({name: 'FluentRead', key: 'MIIBIjANBgkqh'}), {
                compression: options.deflate ? 'DEFLATE' : 'STORE',
            });
            zip.file('background.js', 'console.log("fluent-read");'.repeat(20), {
                compression: options.deflate ? 'DEFLATE' : 'STORE',
            });
            return zip.generateAsync({type: 'nodebuffer', streamFiles: options.streaming});
        };

        const deflateBytes = await buildChromeZip({deflate: true});
        const deflatePath = resolve(directory, 'chrome-deflate.zip');
        await fs.writeFile(deflatePath, deflateBytes);
        await expect(finalizeExtensionZip('chrome', deflatePath)).resolves.toBeUndefined();

        const brokenDeflate = Buffer.from(deflateBytes);
        const bg = positions(brokenDeflate).entries.find(entry => entry.name === 'background.js')!;
        brokenDeflate[bg.data] = brokenDeflate[bg.data]! ^ 0xff;
        await fs.writeFile(deflatePath, brokenDeflate);
        await expect(finalizeExtensionZip('chrome', deflatePath)).rejects.toThrow('CRC32');

        const streamingBytes = await buildChromeZip({streaming: true, deflate: true});
        const streamingPath = resolve(directory, 'chrome-streaming.zip');
        await fs.writeFile(streamingPath, streamingBytes);
        await expect(finalizeExtensionZip('chrome', streamingPath)).resolves.toBeUndefined();

        // 本地记录与目录 CRC32 不一致属于结构损坏，必须直接拒绝而不能借 JSZip 回退放行。
        const brokenLocalCrc = Buffer.from(deflateBytes);
        const bgEntry = positions(brokenLocalCrc).entries.find(entry => entry.name === 'background.js')!;
        brokenLocalCrc[bgEntry.local + 14] = brokenLocalCrc[bgEntry.local + 14]! ^ 1;
        await fs.writeFile(deflatePath, brokenLocalCrc);
        await expect(finalizeExtensionZip('chrome', deflatePath)).rejects.toThrow('本地记录与目录不一致');
    });

    it('isFastZipEnabled 仅在非 CI 且 FLUENTREAD_ZIP_FAST=1 时开启快速打包', () => {
        expect(isFastZipEnabled({})).toBe(false);
        expect(isFastZipEnabled({FLUENTREAD_ZIP_FAST: ''})).toBe(false);
        expect(isFastZipEnabled({FLUENTREAD_ZIP_FAST: '0'})).toBe(false);
        expect(isFastZipEnabled({FLUENTREAD_ZIP_FAST: 'true'})).toBe(false);
        expect(isFastZipEnabled({FLUENTREAD_ZIP_FAST: '1'})).toBe(true);
        expect(isFastZipEnabled({FLUENTREAD_ZIP_FAST: '1', CI: 'true'})).toBe(false);
        expect(isFastZipEnabled({FLUENTREAD_ZIP_FAST: '1', CI: '1'})).toBe(false);
        expect(isFastZipEnabled({FLUENTREAD_ZIP_FAST: '1', CI: 'false'})).toBe(true);
        expect(isFastZipEnabled({FLUENTREAD_ZIP_FAST: '1', CI: '0'})).toBe(true);
        expect(isFastZipEnabled({CI: 'true', GITHUB_EVENT_NAME: 'pull_request'})).toBe(true);
        expect(isFastZipEnabled({CI: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/42/merge'})).toBe(true);
        expect(isFastZipEnabled({CI: 'true', GITHUB_EVENT_NAME: 'pull_request', FLUENTREAD_ZIP_FAST: '0'})).toBe(false);
        expect(isFastZipEnabled({CI: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/tags/v1.0.0'})).toBe(false);
        expect(isFastZipEnabled({CI: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.0.0'})).toBe(false);
        expect(isFastZipEnabled({CI: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch'})).toBe(false);
    });
});
