#!/usr/bin/env node
// 收集已经构建的发布出口并记录版本；不构建、不签名，也不调用外部发布服务。
import assert from 'node:assert/strict';
import {lstat, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import JSZip from 'jszip';
import {VERSION_PATTERN} from './manifest.mjs';

export const RELEASE_TARGETS = Object.freeze([
    'chrome', 'edge', 'firefox', 'thunderbird', 'zotero', 'obsidian',
    'userscript', 'safari',
]);
export const SUPPORTED_RELEASE_TARGETS = Object.freeze([...RELEASE_TARGETS]);
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const archiveDate = new Date('1980-01-01T00:00:00.000Z');

function version(value, label) {
    assert(typeof value === 'string' && VERSION_PATTERN.test(value),
        `${label} must be a valid version safe for an asset filename`);
    return value;
}

async function jsonFile(path) {
    return JSON.parse(await readFile(path, 'utf8'));
}

async function nonemptyFile(path) {
    const info = await lstat(path);
    assert(info.isFile() && info.size > 0, `Required release input must be a nonempty regular file: ${path}`);
    return readFile(path);
}

async function directoryFiles(directory, prefix = '') {
    if (!prefix) assert((await lstat(directory)).isDirectory(), `Release input must be a regular directory: ${directory}`);
    const files = [];
    for (const name of (await readdir(join(directory, prefix))).sort()) {
        const entry = join(prefix, name);
        const info = await lstat(join(directory, entry));
        assert(!info.isSymbolicLink(), `Release input must not contain a symbolic link: ${join(directory, entry)}`);
        if (info.isDirectory()) files.push(...await directoryFiles(directory, entry));
        else {
            assert(info.isFile(), `Release input must be a regular file: ${join(directory, entry)}`);
            files.push(entry.split(sep).join('/'));
        }
    }
    if (!prefix) assert(files.length > 0, `Release input directory is empty: ${directory}`);
    return files;
}

function assertOutputOutside(directory, outDir, target) {
    const outputRelative = relative(directory, outDir);
    assert(outputRelative.startsWith(`..${sep}`) || outputRelative === '..',
        `Release output directory must be outside the ${target} build directory`);
}

async function zipDirectory(directory, files) {
    const archive = new JSZip();
    for (const name of [...files].sort()) {
        archive.file(name, await readFile(join(directory, name)), {
            date: archiveDate, createFolders: false, unixPermissions: 0o100644,
        });
    }
    return archiveBytes(archive);
}

function archiveBytes(archive) {
    return archive.generateAsync({type: 'nodebuffer', compression: 'DEFLATE',
        compressionOptions: {level: 9}, platform: 'UNIX'});
}

const NORMALIZED_DOS_TIME = 0;
const NORMALIZED_DOS_DATE = 0x0021; // 1980-01-01

export function isNormalizedZipArchive(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 22) return false;
    let endOffset = -1;
    for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset -= 1) {
        if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) {
            endOffset = offset;
            break;
        }
    }
    if (endOffset < 0) return false;
    if (bytes.readUInt16LE(endOffset + 4) !== 0 || bytes.readUInt16LE(endOffset + 6) !== 0) return false;
    if (bytes.readUInt16LE(endOffset + 20) !== 0) return false; // archive comment must be empty
    const count = bytes.readUInt16LE(endOffset + 10);
    const centralSize = bytes.readUInt32LE(endOffset + 12);
    const centralOffset = bytes.readUInt32LE(endOffset + 16);
    if (bytes.readUInt16LE(endOffset + 8) !== count || count === 0 || count === 0xffff) return false;
    if (centralSize === 0xffffffff || centralOffset === 0xffffffff || centralOffset + centralSize !== endOffset) return false;
    let cursor = centralOffset;
    let previousName = null;
    for (let index = 0; index < count; index += 1) {
        if (cursor + 46 > endOffset || bytes.readUInt32LE(cursor) !== 0x02014b50) return false;
        const versionMadeBy = bytes.readUInt16LE(cursor + 4);
        const flags = bytes.readUInt16LE(cursor + 8);
        const method = bytes.readUInt16LE(cursor + 10);
        const modTime = bytes.readUInt16LE(cursor + 12);
        const modDate = bytes.readUInt16LE(cursor + 14);
        const nameLength = bytes.readUInt16LE(cursor + 28);
        const extraLength = bytes.readUInt16LE(cursor + 30);
        const commentLength = bytes.readUInt16LE(cursor + 32);
        const diskNumber = bytes.readUInt16LE(cursor + 34);
        const externalAttributes = bytes.readUInt32LE(cursor + 38);
        const nextCursor = cursor + 46 + nameLength + extraLength + commentLength;
        if (nextCursor > endOffset || diskNumber !== 0) return false;
        if ((flags & 0x41) !== 0 || commentLength !== 0) return false;
        if ((versionMadeBy >> 8) !== 3 || method !== 8) return false;
        if (modTime !== NORMALIZED_DOS_TIME || modDate !== NORMALIZED_DOS_DATE) return false;
        if ((externalAttributes >>> 16) !== 0o100644) return false;
        const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
        if (!name || name.endsWith('/')) return false;
        if (previousName !== null && !(previousName < name)) return false;
        previousName = name;
        cursor = nextCursor;
    }
    return cursor === endOffset;
}

async function normalizeArchive(archive, originalBytes) {
    if (originalBytes && isNormalizedZipArchive(originalBytes)) return originalBytes;
    const normalized = new JSZip();
    const entries = Object.values(archive.files).filter(entry => !entry.dir)
        .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
        normalized.file(entry.name, await entry.async('nodebuffer'), {
            date: archiveDate, createFolders: false, unixPermissions: 0o100644,
        });
    }
    return archiveBytes(normalized);
}

async function openArchive(bytes, label) {
    const archive = await JSZip.loadAsync(bytes, {checkCRC32: true});
    const files = Object.values(archive.files).filter(entry => !entry.dir);
    assert(files.length > 0, `Release archive is empty: ${label}`);
    for (const entry of files) {
        const name = entry.unsafeOriginalName ?? entry.name;
        assert(!name.startsWith('/') && !name.includes('\\')
            && !name.split('/').includes('..') && !/^[A-Za-z]:/u.test(name),
        `Release archive contains an unsafe path: ${label}: ${name}`);
        assert(((entry.unixPermissions ?? 0) & 0o170000) !== 0o120000,
            `Release archive contains a symbolic link: ${label}: ${name}`);
    }
    return archive;
}

async function archiveFile(archive, name, label) {
    const entry = archive.file(name);
    assert(entry, `Release archive is missing ${name}: ${label}`);
    const bytes = await entry.async('nodebuffer');
    assert(bytes.length > 0, `Release archive contains empty ${name}: ${label}`);
    return bytes;
}

const THUNDERBIRD_GECKO_ID = '{a3fb7e32-c9a3-4211-90e0-197710bae017}';
const THUNDERBIRD_REQUIRED_FILES = [
    'content-scripts/content.js',
    'content-scripts/chunks/content.esm.js',
];
const ZOTERO_REQUIRED_FILES = [
    'bootstrap.js',
    'content/native.js',
    'content/workspace.js',
    'content/workspace.html',
    'content/workspace.css',
    'content/pdfjs/pdf.worker.min.mjs',
    'LICENSE',
    'THIRD-PARTY-NOTICES.md',
];

async function verifyExtensionArchive(bytes, expectedVersion, manifestVersion, label) {
    const archive = await openArchive(bytes, label);
    const manifest = JSON.parse((await archiveFile(archive, 'manifest.json', label)).toString());
    assert.equal(manifest.version, expectedVersion, `${label} manifest version does not match the product version`);
    assert.equal(manifest.manifest_version, manifestVersion, `${label} manifest format is incorrect`);
    const entrypoints = [manifest.background?.service_worker, manifest.background?.page,
        ...manifest.background?.scripts ?? [],
        ...(manifest.content_scripts ?? []).flatMap(entry => [...entry.js ?? [], ...entry.css ?? []]),
    ].filter(Boolean);
    assert(entrypoints.length > 0, `${label} manifest has no background or content entrypoint`);
    for (const entrypoint of entrypoints) await archiveFile(archive, entrypoint, label);
    if (label === 'thunderbird') {
        assert.equal(manifest.browser_specific_settings?.gecko?.id, THUNDERBIRD_GECKO_ID,
            'thunderbird manifest gecko ID does not match the Thunderbird MailExtension ID');
        assert.equal(manifest.browser_specific_settings?.gecko?.strict_min_version, '140.0',
            'thunderbird manifest must pin gecko.strict_min_version to 140.0');
        assert(!manifest.browser_specific_settings?.gecko?.data_collection_permissions,
            'thunderbird manifest must not include Firefox data_collection_permissions');
        assert(!manifest.content_scripts, 'thunderbird manifest must not declare web content_scripts');
        assert(!manifest.sidebar_action, 'thunderbird manifest must not include unsupported sidebar_action');
        assert(!manifest.optional_permissions, 'thunderbird manifest must not inherit Firefox optional_permissions');
        assert(!manifest.commands?.['open-translation-window'],
            'thunderbird manifest must not declare browser-only open-translation-window command');
        const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
        assert(permissions.includes('messagesModify'), 'thunderbird manifest must request messagesModify permission');
        assert(permissions.includes('messagesRead'), 'thunderbird manifest must request messagesRead permission');
        assert(!permissions.includes('contextMenus'), 'thunderbird manifest must not request browser contextMenus permission');
        assert(!permissions.includes('declarativeNetRequestWithHostAccess'),
            'thunderbird manifest must not request unsupported declarativeNetRequestWithHostAccess permission');
        assert(manifest.message_display_action && typeof manifest.message_display_action === 'object',
            'thunderbird manifest must declare message_display_action');
        const icons = manifest.message_display_action.default_icon;
        const iconPaths = typeof icons === 'string' ? [icons] : Object.values(icons ?? {});
        assert(iconPaths.length > 0, 'thunderbird message_display_action must declare icons');
        for (const iconPath of iconPaths) await archiveFile(archive, iconPath, label);
        for (const required of THUNDERBIRD_REQUIRED_FILES) await archiveFile(archive, required, label);
        const contentLoader = (await archiveFile(archive, 'content-scripts/content.js', label)).toString('utf8');
        if (contentLoader.includes('loadCss:()=>Promise.resolve("")')) {
            const chunkNames = Object.keys(archive.files).filter(name => /^content-scripts\/chunks\/[^/]+\.js$/u.test(name));
            let hasLazyCss = false;
            for (const name of chunkNames) {
                const source = (await archive.file(name).async('nodebuffer')).toString('utf8');
                if (source.includes('globalThis.__FLUENTREAD_LAZY_CSS__??=new Map()')) { hasLazyCss = true; break; }
            }
            assert(hasLazyCss, `Release archive is missing lazy Shadow UI CSS registrations: ${label}`);
        } else {
            await archiveFile(archive, 'content-scripts/content.css', label);
        }
    }
    return archive;
}

function asset(target, fileName, componentVersion, kind, bytes) {
    return {target, fileName, version: componentVersion, kind, signed: false, bytes};
}

async function collectTarget(root, target, productVersion, userscriptVersion, outDir) {
    const prefix = `fluent-read-${productVersion}`;
    if (['chrome', 'edge', 'firefox', 'thunderbird'].includes(target)) {
        const extension = target === 'thunderbird' ? 'xpi' : 'zip';
        const fileName = `${prefix}-${target}.${extension}`;
        const bytes = await nonemptyFile(join(root, '.output', fileName));
        const archive = await verifyExtensionArchive(bytes, productVersion, ['chrome', 'edge'].includes(target) ? 3 : 2, target);
        const assets = [asset(target, fileName, productVersion, 'browser-extension', await normalizeArchive(archive, bytes))];
        if (target === 'firefox') {
            const sourceName = `${prefix}-sources.zip`;
            const sourceBytes = await nonemptyFile(join(root, '.output', sourceName));
            const sourceArchive = await openArchive(sourceBytes, sourceName);
            const sourcePackage = JSON.parse((await archiveFile(sourceArchive, 'package.json', sourceName)).toString());
            assert.equal(sourcePackage.version, productVersion, 'Firefox source package version does not match the product version');
            for (const input of ['.nvmrc', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'scripts/patches/ppu-paddle-ocr@6.6.0.patch', 'wxt.config.ts']) {
                await archiveFile(sourceArchive, input, sourceName);
            }
            assets.push(asset(target, sourceName, productVersion, 'browser-extension-source', await normalizeArchive(sourceArchive, sourceBytes)));
        }
        return assets;
    }

    if (target === 'zotero') {
        const sourceManifest = await jsonFile(join(root, 'integrations/zotero/manifest.json'));
        const componentVersion = version(sourceManifest.version, 'Zotero version');
        const bytes = await nonemptyFile(join(root, 'integrations/zotero/dist/fluentread-zotero.xpi'));
        const archive = await openArchive(bytes, 'Zotero');
        const builtManifest = JSON.parse((await archiveFile(archive, 'manifest.json', 'Zotero')).toString());
        assert.equal(builtManifest.manifest_version, 2, 'Zotero build manifest_version must be 2');
        assert.equal(builtManifest.version, componentVersion, 'Zotero build version does not match its source manifest');
        assert(sourceManifest.applications?.zotero?.id, 'Zotero source manifest must identify the plugin');
        assert.equal(builtManifest.applications?.zotero?.id, sourceManifest.applications.zotero.id,
            'Zotero build plugin ID does not match its source manifest');
        assert(builtManifest.applications?.zotero?.strict_min_version, 'Zotero build manifest must declare strict_min_version');
        assert(builtManifest.applications?.zotero?.strict_max_version, 'Zotero build manifest must declare strict_max_version');
        let updateProtocol = '';
        try { updateProtocol = new URL(builtManifest.applications?.zotero?.update_url ?? '').protocol; } catch { /* handled by assertion below */ }
        assert.equal(updateProtocol, 'https:', 'Zotero build manifest must declare an HTTPS update_url');
        for (const required of ZOTERO_REQUIRED_FILES) await archiveFile(archive, required, 'Zotero');
        return [asset(target, `${prefix}-zotero.xpi`, componentVersion, 'zotero-plugin', await normalizeArchive(archive, bytes))];
    }

    if (target.startsWith('userscript')) {
        const directory = join(root, '.output', target);
        assertOutputOutside(directory, outDir, target);
        const files = await directoryFiles(directory);
        const script = await nonemptyFile(join(directory, 'fluent-read.user.js'));
        const source = script.toString('utf8');
        assert(source.startsWith('// ==UserScript==') && source.includes('// ==/UserScript=='),
            `${target} is missing its userscript metadata header`);
        const headerEnd = source.indexOf('// ==/UserScript==') + '// ==/UserScript=='.length;
        const expectedMeta = `${source.slice(0, headerEnd)}\n`;
        const matches = [...source.slice(0, headerEnd).matchAll(/^\/\/\s*@version\s+([^\r\n]+)$/gmu)];
        assert(matches.length === 1 && matches[0][1].trim() === userscriptVersion,
            `${target} metadata version does not match userscriptVersion`);
        assert(source.slice(headerEnd).trim(), `${target} has no script body`);
        const scriptPrefix = `fluent-read-${userscriptVersion}-${target}`;
        const assets = [
            asset(target, `${scriptPrefix}.user.js`, userscriptVersion, 'userscript', script),
            asset(target, 'fluent-read.user.js', userscriptVersion, 'userscript-latest', script),
        ];
        if (files.includes('fluent-read.meta.js')) {
            const meta = await nonemptyFile(join(directory, 'fluent-read.meta.js'));
            assert.equal(meta.toString('utf8'), expectedMeta,
                `${target} fluent-read.meta.js does not match fluent-read.user.js metadata header`);
            assets.push(asset(target, 'fluent-read.meta.js', userscriptVersion, 'userscript-meta', meta));
        } else {
            assets.push(asset(target, 'fluent-read.meta.js', userscriptVersion, 'userscript-meta', Buffer.from(expectedMeta, 'utf8')));
        }
        const resources = files.filter(name => name !== 'fluent-read.user.js' && name !== 'fluent-read.meta.js');
        if (resources.length) {
            assets.push(asset(target, `${scriptPrefix}-resources.zip`, userscriptVersion,
                'userscript-resources', await zipDirectory(directory, resources)));
        }
        return assets;
    }

    const directory = target === 'obsidian'
        ? join(root, 'integrations/obsidian/dist') : join(root, '.output/safari-mv2');
    assertOutputOutside(directory, outDir, target);
    const files = await directoryFiles(directory);
    let componentVersion = productVersion;
    if (target === 'obsidian') {
        const sourceManifest = await jsonFile(join(root, 'integrations/obsidian/manifest.json'));
        const builtManifest = await jsonFile(join(directory, 'manifest.json'));
        componentVersion = version(sourceManifest.version, 'Obsidian version');
        assert.equal(builtManifest.version, componentVersion, 'Obsidian build version does not match its source manifest');
        assert(sourceManifest.id, 'Obsidian source manifest must identify the plugin');
        assert.equal(builtManifest.id, sourceManifest.id, 'Obsidian build plugin ID does not match its source manifest');
        await nonemptyFile(join(directory, 'main.js'));
    }
    const bytes = await zipDirectory(directory, files);
    if (target === 'safari') await verifyExtensionArchive(bytes, productVersion, 2, 'Safari');
    return [asset(target, target === 'safari' ? `${prefix}-safari-webextension-unsigned.zip` : `${prefix}-obsidian.zip`,
        componentVersion, target === 'safari' ? 'safari-webextension-source' : 'obsidian-plugin', bytes)];
}

export async function bundleRelease({root = repositoryRoot, targets = RELEASE_TARGETS,
    outDir = 'reports/release/assets'} = {}) {
    assert(Array.isArray(targets) && targets.length > 0, 'Select at least one release target');
    assert(new Set(targets).size === targets.length, 'Release targets must not contain duplicates');
    for (const target of targets) assert(SUPPORTED_RELEASE_TARGETS.includes(target), `Unsupported release target: ${target}`);
    root = resolve(root);
    outDir = resolve(root, outDir);
    const fragmentsDir = join(dirname(outDir), 'fragments');
    const packageJson = await jsonFile(join(root, 'package.json'));
    const productVersion = version(packageJson.version, 'Product version');
    const userscriptVersion = version(packageJson.userscriptVersion, 'userscriptVersion');
    const assets = [];
    for (const target of targets) {
        const collected = await collectTarget(root, target, productVersion, userscriptVersion, outDir);
        await mkdir(outDir, {recursive: true});
        await mkdir(fragmentsDir, {recursive: true});
        const metadata = [];
        for (const {bytes, ...entry} of collected) {
            const path = join(outDir, entry.fileName);
            await writeFile(path, bytes);
            metadata.push(entry);
            assets.push({...entry, path});
        }
        await writeFile(join(fragmentsDir, `${target}.json`),
            `${JSON.stringify({productVersion, userscriptVersion, assets: metadata}, null, 2)}\n`);
    }
    return {productVersion, userscriptVersion, assets};
}

export function parseBundleArgs(argv) {
    const targets = [];
    let all = false;
    let outDir = 'reports/release/assets';
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        if (argument === '--all') {
            assert(!all, '--all may only be specified once');
            all = true;
        } else if (argument === '--target' || argument === '--out-dir') {
            const value = argv[++index];
            assert(value && !value.startsWith('--'), `${argument} requires a value`);
            if (argument === '--target') targets.push(value);
            else outDir = value;
        } else throw new Error(`Unknown release bundle argument: ${argument}`);
    }
    assert(!(all && targets.length), 'Use --all or --target, not both');
    assert(all || targets.length, 'Usage: bundle.mjs --all | --target TARGET [--target TARGET] [--out-dir DIRECTORY]');
    for (const target of targets) assert(SUPPORTED_RELEASE_TARGETS.includes(target), `Unsupported release target: ${target}`);
    assert(new Set(targets).size === targets.length, 'Release targets must not contain duplicates');
    return {targets: all ? [...RELEASE_TARGETS] : targets, outDir};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const result = await bundleRelease(parseBundleArgs(process.argv.slice(2)));
        console.log(JSON.stringify(result, null, 2));
    } catch (error) {
        console.error(`[release-bundle] ${error.message}`);
        process.exitCode = 1;
    }
}
