import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import JSZip from 'jszip';
import {afterEach, describe, expect, it} from 'vitest';
import {
    packageZoteroArchive,
    patchPdfWorkerForZotero7,
    REQUIRED_ZOTERO_FILES,
    verifyZoteroPackage,
    ZOTERO7_WORKER_POLYFILL_MARKER,
} from '../integrations/zotero/package.mjs';

const testDir = dirname(fileURLToPath(import.meta.url));
const zoteroDir = resolve(testDir, '../integrations/zotero');
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'fluentread-zotero-pkg-'));
    tempDirs.push(dir);
    return dir;
}

async function writeText(root: string, rel: string, content: string): Promise<void> {
    const target = join(root, rel);
    await mkdir(dirname(target), {recursive: true});
    await writeFile(target, content, 'utf8');
}

async function createValidFixture() {
    const root = await makeTempDir();
    const pluginDir = join(root, 'plugin');
    const xpiPath = join(root, 'fluentread-zotero.xpi');
    const manifestSource = await readFile(join(zoteroDir, 'manifest.json'), 'utf8');
    const bootstrapSource = await readFile(join(zoteroDir, 'bootstrap.js'), 'utf8');
    const runnerHtmlSource = await readFile(join(zoteroDir, 'runner.html'), 'utf8');
    const workspaceHtmlSource = await readFile(join(zoteroDir, 'workspace.html'), 'utf8');
    const preferencesXhtmlSource = await readFile(join(zoteroDir, 'preferences.xhtml'), 'utf8');
    const preferencesHtmlSource = await readFile(join(zoteroDir, 'preferences.html'), 'utf8');

    for (const file of REQUIRED_ZOTERO_FILES) {
        await writeText(pluginDir, file, 'placeholder-content');
    }
    await writeText(pluginDir, 'manifest.json', manifestSource);
    await writeText(pluginDir, 'bootstrap.js', bootstrapSource);
    await writeText(pluginDir, 'content/native.js', 'var FluentReadZotero = {startup(){}, shutdown(){}};');
    await writeText(pluginDir, 'content/runner.js', 'var FluentReadZoteroRunner = {};');
    await writeText(pluginDir, 'content/workspace.js', 'var FluentReadZoteroWorkspace = {};');
    await writeText(pluginDir, 'content/preferences.js', 'var FluentReadZoteroPreferences = {};');
    await writeText(pluginDir, 'content/runner.html', runnerHtmlSource);
    await writeText(pluginDir, 'content/workspace.html', workspaceHtmlSource);
    await writeText(pluginDir, 'content/preferences.xhtml', preferencesXhtmlSource);
    await writeText(pluginDir, 'content/preferences.html', preferencesHtmlSource);
    await writeText(pluginDir, 'content/pdfjs/pdf.worker.min.mjs', patchPdfWorkerForZotero7('export const worker = true;\n'));
    await writeText(pluginDir, 'licenses/vue-MIT.txt', 'MIT License');

    await packageZoteroArchive(pluginDir, xpiPath);
    return {root, pluginDir, xpiPath};
}

afterEach(async () => {
    while (tempDirs.length) {
        const dir = tempDirs.pop()!;
        await rm(dir, {recursive: true, force: true});
    }
});

describe('Zotero packaging and verification', () => {
    it('patches pdf.worker.min.mjs idempotently with working Promise.withResolvers and AbortSignal.any polyfills', async () => {
        const original = 'export const ok = 1;\n';
        const patched = patchPdfWorkerForZotero7(original);
        expect(patched).toContain(ZOTERO7_WORKER_POLYFILL_MARKER);
        expect(patched).toContain('Promise.withResolvers');
        expect(patched).toContain('AbortSignal.any');
        expect(patchPdfWorkerForZotero7(patched)).toBe(patched);

        // Execute polyfill snippet in an isolated VM context without Promise.withResolvers or AbortSignal.any.
        const polyfillOnly = patched.slice(0, patched.indexOf(original));
        const FakePromise = class extends Promise<any> {};
        Object.defineProperty(FakePromise, 'withResolvers', {value: undefined, writable: true, configurable: true});
        const FakeAbortSignal = function () {} as any;
        const sandbox: any = {
            Promise: FakePromise,
            AbortSignal: FakeAbortSignal,
            AbortController,
        };
        vm.runInNewContext(polyfillOnly, sandbox);
        expect(typeof sandbox.Promise.withResolvers).toBe('function');
        const {promise, resolve: resolvePromise} = sandbox.Promise.withResolvers();
        expect(promise).toBeInstanceOf(FakePromise);
        resolvePromise('zotero7-ok');
        expect(await promise).toBe('zotero7-ok');

        expect(typeof sandbox.AbortSignal.any).toBe('function');
        const events: string[] = [];
        const c1 = new AbortController();
        const c2 = new AbortController();
        const origRemove = c1.signal.removeEventListener.bind(c1.signal);
        c1.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
            events.push('detach-c1');
            return origRemove(...args);
        }) as AbortSignal['removeEventListener'];
        const combined = sandbox.AbortSignal.any([c1.signal, c2.signal]);
        combined.addEventListener('abort', () => events.push('combined-abort'));
        expect(combined.aborted).toBe(false);
        c2.abort('stop-now');
        expect(combined.aborted).toBe(true);
        expect(combined.reason).toBe('stop-now');
        expect(events).toEqual(['detach-c1', 'combined-abort']);

        // Without AbortController, polyfill does not install a broken AbortSignal.any.
        const noControllerSignal = function () {} as any;
        const noControllerSandbox: any = {Promise: FakePromise, AbortSignal: noControllerSignal};
        vm.runInNewContext(polyfillOnly, noControllerSandbox);
        expect(noControllerSandbox.AbortSignal.any).toBeUndefined();
    });

    it('produces deterministic XPI archives and verifies a valid plugin + archive cleanly', async () => {
        const {pluginDir, xpiPath, root} = await createValidFixture();
        const manifest = await verifyZoteroPackage({pluginDir, xpiPath, checkArchive: true});
        expect(manifest.manifest_version).toBe(2);
        expect(manifest.applications.zotero.id).toBe('fluentread@fluentread.app');
        expect(manifest.applications.zotero.strict_max_version).toBe('10.*');
        expect(manifest.homepage_url).toBe('https://github.com/FluentRead/FluentRead');
        expect(manifest.applications.zotero.update_url).toBe('https://raw.githubusercontent.com/FluentRead/FluentRead/main/integrations/zotero/updates.json');

        // Re-packaging the identical directory must yield byte-for-byte deterministic XPI output.
        const secondPath = join(root, 'second.xpi');
        const firstBytes = await readFile(xpiPath);
        const secondBytes = await packageZoteroArchive(pluginDir, secondPath);
        expect(Buffer.compare(firstBytes, secondBytes)).toBe(0);
    });

    it('rejects missing required files, invalid manifest fields, missing icons, and missing bootstrap hooks', async () => {
        const {pluginDir, xpiPath} = await createValidFixture();
        const manifestPath = join(pluginDir, 'manifest.json');
        const baseManifest = JSON.parse(await readFile(manifestPath, 'utf8'));

        await writeFile(manifestPath, JSON.stringify({...baseManifest, manifest_version: 3}));
        await expect(verifyZoteroPackage({pluginDir, xpiPath, checkArchive: false})).rejects.toThrow('manifest_version');

        await writeFile(manifestPath, JSON.stringify({
            ...baseManifest,
            applications: {zotero: {...baseManifest.applications.zotero, update_url: 'http://insecure.example/updates.json'}},
        }));
        await expect(verifyZoteroPackage({pluginDir, xpiPath, checkArchive: false})).rejects.toThrow('HTTPS');

        await writeFile(manifestPath, JSON.stringify({...baseManifest, icons: {'48': 'content/icons/missing.png'}}));
        await expect(verifyZoteroPackage({pluginDir, xpiPath, checkArchive: false})).rejects.toThrow('图标不存在');

        await writeFile(manifestPath, JSON.stringify(baseManifest));
        await writeText(pluginDir, 'bootstrap.js', 'function startup(){} function shutdown(){}');
        await expect(verifyZoteroPackage({pluginDir, xpiPath, checkArchive: false})).rejects.toThrow('生命周期函数');
    });

    it('rejects missing or incomplete CSP in workspace.html, unpatched pdf.worker.min.mjs, and empty licenses/', async () => {
        const {pluginDir, xpiPath} = await createValidFixture();
        await writeText(pluginDir, 'content/workspace.html', '<link href="workspace.css"><script src="workspace.js"></script>');
        await expect(verifyZoteroPackage({pluginDir, xpiPath, checkArchive: false})).rejects.toThrow('Content-Security-Policy');

        // Missing connect-src 'self' (blocks PDF.js chrome:// CMap/WASM/font fetches).
        await writeText(pluginDir, 'content/workspace.html', [
            '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; font-src \'self\' data: blob:; connect-src https:;">',
            '<link href="workspace.css"><script src="workspace.js"></script>',
        ].join('\n'));
        await expect(verifyZoteroPackage({pluginDir, xpiPath, checkArchive: false})).rejects.toThrow("connect-src 'self'");

        // Missing font-src directive altogether.
        await writeText(pluginDir, 'content/workspace.html', [
            '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'self\' https:;">',
            '<link href="workspace.css"><script src="workspace.js"></script>',
        ].join('\n'));
        await expect(verifyZoteroPackage({pluginDir, xpiPath, checkArchive: false})).rejects.toThrow('font-src');

        // font-src present but missing data:.
        await writeText(pluginDir, 'content/workspace.html', [
            '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; font-src \'self\' blob:; connect-src \'self\' https:;">',
            '<link href="workspace.css"><script src="workspace.js"></script>',
        ].join('\n'));
        await expect(verifyZoteroPackage({pluginDir, xpiPath, checkArchive: false})).rejects.toThrow('font-src');

        const {pluginDir: pluginDir2, xpiPath: xpiPath2} = await createValidFixture();
        await writeText(pluginDir2, 'content/pdfjs/pdf.worker.min.mjs', 'export const unpatched = true;');
        await expect(verifyZoteroPackage({pluginDir: pluginDir2, xpiPath: xpiPath2, checkArchive: false})).rejects.toThrow('Promise.withResolvers');

        const {pluginDir: pluginDir3, xpiPath: xpiPath3} = await createValidFixture();
        await rm(join(pluginDir3, 'licenses/vue-MIT.txt'));
        await expect(verifyZoteroPackage({pluginDir: pluginDir3, xpiPath: xpiPath3, checkArchive: false})).rejects.toThrow('licenses/');

        // preferences.html must also carry strict CSP and preferences.xhtml must embed it via <html:iframe>.
        const {pluginDir: pluginDir4, xpiPath: xpiPath4} = await createValidFixture();
        await writeText(pluginDir4, 'content/preferences.html', '<link href="preferences.css"><script src="preferences.js"></script>');
        await expect(verifyZoteroPackage({pluginDir: pluginDir4, xpiPath: xpiPath4, checkArchive: false})).rejects.toThrow('Content-Security-Policy');

        const {pluginDir: pluginDir5, xpiPath: xpiPath5} = await createValidFixture();
        await writeText(pluginDir5, 'content/preferences.xhtml', '<vbox xmlns="http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul"></vbox>');
        await expect(verifyZoteroPackage({pluginDir: pluginDir5, xpiPath: xpiPath5, checkArchive: false})).rejects.toThrow('<html:iframe>');
    });

    it('rejects tampered XPI archives with parity mismatches, extra entries, path traversal, or CRC32 corruption', async () => {
        const {pluginDir, xpiPath} = await createValidFixture();

        // 1. Byte mismatch between dist/plugin and XPI.
        await writeText(pluginDir, 'content/workspace.css', '/* modified after packaging */');
        await expect(verifyZoteroPackage({pluginDir, xpiPath, checkArchive: true})).rejects.toThrow('文件内容与 dist/plugin 不一致');

        // 2. Extra file in XPI archive.
        const {pluginDir: p2, xpiPath: x2} = await createValidFixture();
        const zip2 = await JSZip.loadAsync(await readFile(x2));
        zip2.file('content/unexpected.txt', 'extra');
        await writeFile(x2, await zip2.generateAsync({type: 'nodebuffer', compression: 'DEFLATE'}));
        await expect(verifyZoteroPackage({pluginDir: p2, xpiPath: x2, checkArchive: true})).rejects.toThrow('文件清单与 dist/plugin 不一致');

        // 3. Path traversal entry inside XPI archive.
        const {pluginDir: p3, xpiPath: x3} = await createValidFixture();
        const zip3 = await JSZip.loadAsync(await readFile(x3));
        zip3.file('../escape.txt', 'bad');
        await writeFile(x3, await zip3.generateAsync({type: 'nodebuffer', compression: 'DEFLATE'}));
        await expect(verifyZoteroPackage({pluginDir: p3, xpiPath: x3, checkArchive: true})).rejects.toThrow('非法的XPI 条目路径');

        // 4. CRC32 corruption inside XPI archive (Central Directory CRC32 at PK\x01\x02 + 16).
        const {pluginDir: p4, xpiPath: x4} = await createValidFixture();
        const raw = Buffer.from(await readFile(x4));
        const cdOffset = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
        expect(cdOffset).toBeGreaterThan(0);
        raw[cdOffset + 16] ^= 0xff;
        await writeFile(x4, raw);
        await expect(verifyZoteroPackage({pluginDir: p4, xpiPath: x4, checkArchive: true})).rejects.toThrow(/corrupted|crc/iu);
    });
});
