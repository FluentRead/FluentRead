#!/usr/bin/env node
/**
 * @file integrations/zotero/package.mjs
 * 文件职责：组装自包含的 Zotero XPI，校验入口、脚本、图标、兼容性补丁、本地 PDF.js 资源与归档一致性。
 * 主要内容：保留独立 worker、CMap 与标准字体，注入 Zotero 7 PDF.js worker 兼容垫片，确定性打包并核验 XPI CRC32 与逐字节一致性。
 * 模块边界：只读仓库与依赖，所有写入限制在本集成的 dist 目录，不安装插件或修改 Zotero 文献库。
 */
import {cp, mkdir, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname, join, posix, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Script} from 'node:vm';
import {createRequire} from 'node:module';
import JSZip from 'jszip';
import {PDFJS_DECODER_FILES} from '../../scripts/testing/pdfjs-assets.mjs';

const integrationDir = dirname(fileURLToPath(import.meta.url));
const repositoryDir = resolve(integrationDir, '../..');
const outputDir = join(integrationDir, 'dist/plugin');
const archivePath = join(integrationDir, 'dist/fluentread-zotero.xpi');
const DETERMINISTIC_ZIP_DATE = new Date('1980-01-01T00:00:00.000Z');

export const ZOTERO7_WORKER_POLYFILL_MARKER = '/* fluentread-zotero7-compat */';
export const ZOTERO7_WORKER_POLYFILL = [
    ZOTERO7_WORKER_POLYFILL_MARKER,
    'if (typeof Promise === "function" && typeof Promise.withResolvers !== "function") {',
    '  Promise.withResolvers = function withResolvers() {',
    '    let resolve, reject;',
    '    const promise = new this((res, rej) => { resolve = res; reject = rej; });',
    '    return { promise, resolve, reject };',
    '  };',
    '}',
    'if (typeof AbortSignal === "function" && typeof AbortController === "function" && typeof AbortSignal.any !== "function") {',
    '  AbortSignal.any = function any(signals) {',
    '    const controller = new AbortController();',
    '    const list = Array.from(signals || []);',
    '    for (const signal of list) {',
    '      if (signal && signal.aborted) {',
    '        controller.abort(signal.reason);',
    '        return controller.signal;',
    '      }',
    '    }',
    '    const cleanups = [];',
    '    const detach = () => {',
    '      for (const cleanup of cleanups) { try { cleanup(); } catch {} }',
    '      cleanups.length = 0;',
    '    };',
    '    for (const signal of list) {',
    '      if (signal && typeof signal.addEventListener === "function") {',
    '        const onAbort = () => {',
    '          detach();',
    '          if (!controller.signal.aborted) controller.abort(signal.reason);',
    '        };',
    '        signal.addEventListener("abort", onAbort, { once: true });',
    '        cleanups.push(() => signal.removeEventListener("abort", onAbort));',
    '      }',
    '    }',
    '    return controller.signal;',
    '  };',
    '}',
    '',
].join('\n');

export const REQUIRED_ZOTERO_FILES = [
    'manifest.json', 'bootstrap.js',
    'content/native.js', 'content/runner.js', 'content/workspace.js', 'content/preferences.js',
    'content/runner.html', 'content/workspace.html', 'content/workspace.css',
    'content/preferences.xhtml', 'content/preferences.html', 'content/preferences.css',
    'content/icons/16.png', 'content/icons/32.png', 'content/icons/48.png', 'content/icons/64.png', 'content/icons/128.png',
    'content/icons/fluentread-16.svg', 'content/icons/fluentread-20.svg',
    'locale/zh-CN/fluentread.ftl', 'locale/en-US/fluentread.ftl',
    'content/pdfjs/pdf.worker.min.mjs',
    'content/pdfjs/cmaps/UniGB-UCS2-H.bcmap', 'content/pdfjs/standard_fonts/LiberationSans-Regular.ttf',
    ...PDFJS_DECODER_FILES.map(file => `content/pdfjs/wasm/${file}`),
    'LICENSE', 'THIRD-PARTY-NOTICES.md',
];

const REQUIRED_BOOTSTRAP_HOOKS = [
    'startup', 'shutdown', 'onMainWindowLoad', 'onMainWindowUnload', 'install', 'uninstall',
];

export function patchPdfWorkerForZotero7(source) {
    if (source.includes(ZOTERO7_WORKER_POLYFILL_MARKER)) return source;
    return `${ZOTERO7_WORKER_POLYFILL}${source}`;
}

export async function listFiles(directory, relative = '') {
    const result = [];
    for (const entry of await readdir(join(directory, relative), {withFileTypes: true})) {
        const file = posix.join(relative, entry.name);
        if (entry.isDirectory()) result.push(...await listFiles(directory, file));
        else if (entry.isFile()) result.push(file);
        else throw new Error(`Zotero 安装包不允许符号链接或特殊文件：${file}`);
    }
    return result.sort();
}

async function copyFile(source, target) {
    await mkdir(dirname(target), {recursive: true});
    await cp(source, target);
}

async function copyDependencyLicenses(noticesDir) {
    const seen = new Set();
    async function visit(name, resolver) {
        let metadata;
        try { metadata = resolver.resolve(`${name}/package.json`); }
        catch {
            // 某些包通过 exports 隐藏 package.json，但随包发布的授权仍须保留。
            for (const candidate of resolver.resolve.paths(name) ?? []) {
                const path = join(candidate, name, 'package.json');
                try {await stat(path); metadata = path; break;} catch { /* 继续 Node 的模块查找路径。 */ }
            }
            if (!metadata) throw new Error(`Zotero 打包无法解析依赖授权元数据：${name}`);
        }
        if (seen.has(metadata)) return;
        seen.add(metadata);
        const directory = dirname(metadata);
        const pkg = JSON.parse(await readFile(metadata, 'utf8'));
        const entries = await readdir(directory);
        for (const file of entries.filter(file => /^(?:licen[cs]e|notice|copyright)(?:[.-]|$)/iu.test(file))) {
            if ((await stat(join(directory, file))).isFile()) {
                await copyFile(join(directory, file), join(noticesDir, `${pkg.name.replaceAll('/', '-')}-${pkg.version}-${file}`));
            }
        }
        const dependencyResolver = createRequire(metadata);
        for (const dependency of Object.keys(pkg.dependencies ?? {})) await visit(dependency, dependencyResolver);
    }
    const rootResolver = createRequire(import.meta.url);
    for (const name of ['vue', 'pdf-lib', '@pdf-lib/fontkit', 'jszip', 'saxes', '@noble/hashes', 'bidi-js']) await visit(name, rootResolver);
}

async function assemble() {
    await mkdir(outputDir, {recursive: true});
    for (const stale of ['licenses', 'content/pdfjs', 'content/icons', 'locale']) {
        await rm(join(outputDir, stale), {recursive: true, force: true});
    }
    const manifest = JSON.parse(await readFile(join(integrationDir, 'manifest.json'), 'utf8'));
    await writeFile(join(outputDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    for (const file of ['bootstrap.js', 'runner.html', 'workspace.html', 'workspace.css', 'preferences.xhtml', 'preferences.html', 'preferences.css']) {
        await copyFile(join(integrationDir, file), join(outputDir, file === 'bootstrap.js' ? file : `content/${file}`));
    }
    // 为 workspace.html、runner.html、preferences.html 与 preferences.xhtml 注入基于内容摘要的查询串，彻底杜绝 Zotero 同版本重装命中旧 CSS/JS/HTML 缓存。
    const [wsCss, wsJs, runnerJs, prefCss, prefJs] = await Promise.all([
        readFile(join(outputDir, 'content/workspace.css')),
        readFile(join(outputDir, 'content/workspace.js')),
        readFile(join(outputDir, 'content/runner.js')),
        readFile(join(outputDir, 'content/preferences.css')),
        readFile(join(outputDir, 'content/preferences.js')),
    ]);
    const cssHash = createHash('sha256').update(wsCss).digest('hex').slice(0, 8);
    const jsHash = createHash('sha256').update(wsJs).digest('hex').slice(0, 8);
    const runnerHash = createHash('sha256').update(runnerJs).digest('hex').slice(0, 8);
    const prefCssHash = createHash('sha256').update(prefCss).digest('hex').slice(0, 8);
    const prefJsHash = createHash('sha256').update(prefJs).digest('hex').slice(0, 8);
    const wsHtml = (await readFile(join(outputDir, 'content/workspace.html'), 'utf8'))
        .replace('chrome://fluentread/content/workspace.css', `chrome://fluentread/content/workspace.css?v=${cssHash}`)
        .replace('chrome://fluentread/content/workspace.js', `chrome://fluentread/content/workspace.js?v=${jsHash}`);
    await writeFile(join(outputDir, 'content/workspace.html'), wsHtml, 'utf8');
    const rHtml = (await readFile(join(outputDir, 'content/runner.html'), 'utf8'))
        .replace('chrome://fluentread/content/runner.js', `chrome://fluentread/content/runner.js?v=${runnerHash}`);
    await writeFile(join(outputDir, 'content/runner.html'), rHtml, 'utf8');
    const prefHtml = (await readFile(join(outputDir, 'content/preferences.html'), 'utf8'))
        .replace(/((?:chrome:\/\/fluentread\/content\/)?preferences\.css)(?!\?v=)/gu, `$1?v=${prefCssHash}`)
        .replace(/((?:chrome:\/\/fluentread\/content\/)?preferences\.js)(?!\?v=)/gu, `$1?v=${prefJsHash}`);
    await writeFile(join(outputDir, 'content/preferences.html'), prefHtml, 'utf8');
    const prefHtmlHash = createHash('sha256').update(prefHtml).digest('hex').slice(0, 8);
    const prefXhtml = (await readFile(join(outputDir, 'content/preferences.xhtml'), 'utf8'))
        .replace(/((?:chrome:\/\/fluentread\/content\/)?preferences\.html)(?!\?v=)/gu, `$1?v=${prefHtmlHash}`);
    await writeFile(join(outputDir, 'content/preferences.xhtml'), prefXhtml, 'utf8');
    for (const icon of ['16.png', '32.png', '48.png', '64.png', '128.png']) {
        await copyFile(join(repositoryDir, 'public/icon', icon), join(outputDir, 'content/icons', icon));
    }
    for (const svgIcon of ['fluentread-16.svg', 'fluentread-20.svg']) {
        await copyFile(join(integrationDir, 'icons', svgIcon), join(outputDir, 'content/icons', svgIcon));
    }
    for (const loc of ['zh-CN', 'en-US']) {
        await copyFile(join(integrationDir, 'locale', loc, 'fluentread.ftl'), join(outputDir, 'locale', loc, 'fluentread.ftl'));
    }
    await copyFile(join(repositoryDir, 'LICENSE'), join(outputDir, 'LICENSE'));
    const pdfDir = join(repositoryDir, 'node_modules/pdfjs-dist');
    const workerSource = await readFile(join(pdfDir, 'legacy/build/pdf.worker.min.mjs'), 'utf8');
    await mkdir(join(outputDir, 'content/pdfjs'), {recursive: true});
    await writeFile(join(outputDir, 'content/pdfjs/pdf.worker.min.mjs'), patchPdfWorkerForZotero7(workerSource), 'utf8');
    for (const resource of ['cmaps', 'standard_fonts']) {
        await cp(join(pdfDir, resource), join(outputDir, 'content/pdfjs', resource), {recursive: true});
    }
    for (const file of PDFJS_DECODER_FILES) {
        await copyFile(join(pdfDir, 'wasm', file), join(outputDir, 'content/pdfjs/wasm', file));
    }
    await copyFile(join(pdfDir, 'LICENSE'), join(outputDir, 'content/pdfjs/LICENSE'));
    const noticesDir = join(outputDir, 'licenses');
    await mkdir(noticesDir, {recursive: true});
    await copyDependencyLicenses(noticesDir);
    const fontNotices = join(repositoryDir, 'public/third-party-notices');
    for (const file of (await readdir(fontNotices)).filter(file => file.startsWith('pdf-reading-font-') || file === 'pdf-fallback-bidi-NOTICE.txt')) {
        await copyFile(join(fontNotices, file), join(noticesDir, file));
    }
    await writeFile(join(outputDir, 'THIRD-PARTY-NOTICES.md'), [
        '# FluentRead for Zotero', '',
        'FluentRead for Zotero is independently implemented under GPL-3.0. Source: https://github.com/FluentRead/FluentRead', '',
        'Bundled dependencies retain their licenses in licenses/ and content/pdfjs/LICENSE.',
        '- Vue: MIT, https://github.com/vuejs/core',
        '- PDF.js: Apache-2.0, https://github.com/mozilla/pdf.js; CMap, standard-font and image-decoder licenses accompany those files.',
        '- bidi-js 1.1.0: MIT, https://github.com/lojjic/bidi-js; the unchanged PDF.js bidi kernel is statically extracted at build time.',
        '- pdf-lib and fontkit: MIT, https://github.com/Hopding/pdf-lib and https://github.com/Hopding/fontkit',
        '- JSZip: MIT or GPL-3.0, https://github.com/Stuk/jszip',
        '- pako: MIT and Zlib, https://github.com/nodeca/pako',
        '- saxes: ISC, https://github.com/lddubeau/saxes',
        '- tslib: 0BSD, https://github.com/microsoft/tslib', '',
        '- @noble/hashes: MIT, https://github.com/paulmillr/noble-hashes', '',
        'Optional PDF export fonts are fetched separately only when needed; their source and integrity information are in the FluentRead source.', '',
    ].join('\n'));
}

export async function packageZoteroArchive(pluginDir = outputDir, xpiPath = archivePath) {
    const archive = new JSZip();
    for (const file of await listFiles(pluginDir)) {
        archive.file(file, await readFile(join(pluginDir, file)), {
            date: DETERMINISTIC_ZIP_DATE,
            unixPermissions: 0o100644,
            createFolders: false,
        });
    }
    const bytes = await archive.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: {level: 9},
        platform: 'UNIX',
    });
    await mkdir(dirname(xpiPath), {recursive: true});
    await writeFile(xpiPath, bytes);
    return bytes;
}

function assertSafeRelativeEntry(entryPath, label = 'XPI 条目') {
    if (!entryPath || entryPath.includes('\\') || entryPath.startsWith('/') || entryPath.split('/').includes('..')) {
        throw new Error(`非法的${label}路径：${entryPath}`);
    }
}

async function verifyZoteroArchive({pluginDir = outputDir, xpiPath = archivePath} = {}) {
    const xpiBytes = await readFile(xpiPath);
    if (!xpiBytes.byteLength) throw new Error(`Zotero XPI 归档为空：${xpiPath}`);
    const zip = await JSZip.loadAsync(xpiBytes, {checkCRC32: true});
    const archiveEntries = [];
    for (const [entryName, entry] of Object.entries(zip.files)) {
        assertSafeRelativeEntry(entryName);
        if (!entry.dir) archiveEntries.push(entryName);
    }
    archiveEntries.sort();
    const diskEntries = await listFiles(pluginDir);
    if (archiveEntries.length !== diskEntries.length || archiveEntries.some((name, index) => name !== diskEntries[index])) {
        throw new Error('Zotero XPI 归档文件清单与 dist/plugin 不一致');
    }
    await Promise.all(diskEntries.map(async file => {
        const zipEntry = zip.file(file);
        if (!zipEntry) throw new Error(`Zotero XPI 归档缺少文件：${file}`);
        const [zipData, diskData] = await Promise.all([
            zipEntry.async('nodebuffer'),
            readFile(join(pluginDir, file)),
        ]);
        if (Buffer.compare(zipData, diskData) !== 0) {
            throw new Error(`Zotero XPI 归档文件内容与 dist/plugin 不一致：${file}`);
        }
    }));
}

export async function verifyZoteroPackage({pluginDir = outputDir, xpiPath = archivePath, checkArchive = true} = {}) {
    for (const file of REQUIRED_ZOTERO_FILES) {
        let info;
        try {info = await stat(join(pluginDir, file));}
        catch {throw new Error(`Zotero 安装包缺少有效资源：${file}`);}
        if (!info.isFile() || info.size === 0) throw new Error(`Zotero 安装包缺少有效资源：${file}`);
    }
    const manifest = JSON.parse(await readFile(join(pluginDir, 'manifest.json'), 'utf8'));
    if (manifest.manifest_version !== 2) throw new Error('Zotero manifest_version 必须为 2');
    const zoteroApp = manifest.applications?.zotero;
    if (!zoteroApp?.id || !manifest.version) throw new Error('Zotero manifest 缺少应用 ID 或版本');
    if (!zoteroApp.strict_min_version || !zoteroApp.strict_max_version) {
        throw new Error('Zotero manifest 缺少 strict_min_version 或 strict_max_version');
    }
    const updateURL = new URL(zoteroApp.update_url ?? '');
    if (updateURL.protocol !== 'https:') throw new Error('Zotero manifest 缺少 HTTPS 更新清单地址');
    const iconEntries = manifest.icons && typeof manifest.icons === 'object' ? Object.values(manifest.icons) : [];
    if (!iconEntries.length) throw new Error('Zotero manifest 缺少 icons 声明');
    for (const iconPath of iconEntries) {
        if (typeof iconPath !== 'string') throw new Error('Zotero manifest 包含无效的图标路径');
        assertSafeRelativeEntry(iconPath, '图标');
        let info;
        try {info = await stat(join(pluginDir, iconPath));}
        catch {throw new Error(`Zotero manifest 引用的图标不存在：${iconPath}`);}
        if (!info.isFile() || info.size === 0) throw new Error(`Zotero manifest 引用的图标为空：${iconPath}`);
    }
    for (const file of ['bootstrap.js', 'content/native.js', 'content/runner.js', 'content/workspace.js', 'content/preferences.js']) {
        const source = await readFile(join(pluginDir, file), 'utf8');
        new Script(source, {filename: file});
        if (/\bprocess\.env\.NODE_ENV\b/u.test(source)) throw new Error(`浏览器产物残留未替换的 Node 环境变量：${file}`);
        if (/data:(?:application|text)\/javascript;base64,[A-Za-z0-9+/=]{100000}/u.test(source)) throw new Error(`不允许内联大体积 worker：${file}`);
    }
    const bootstrapSource = await readFile(join(pluginDir, 'bootstrap.js'), 'utf8');
    for (const hook of REQUIRED_BOOTSTRAP_HOOKS) {
        if (!new RegExp(`\\bfunction\\s+${hook}\\s*\\(`, 'u').test(bootstrapSource)) {
            throw new Error(`bootstrap.js 缺少生命周期函数：${hook}`);
        }
    }
    const runnerHtml = await readFile(join(pluginDir, 'content/runner.html'), 'utf8');
    if (!runnerHtml.includes('runner.js')) throw new Error('后台 runner 页面缺少 runner.js');
    if (!/<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/iu.test(runnerHtml)) {
        throw new Error('后台 runner 页面缺少 Content-Security-Policy meta 声明');
    }
    const verifyStrictHtmlCsp = (html, pageLabel) => {
        const cspMetaMatch = html.match(/<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/iu);
        if (!cspMetaMatch) {
            throw new Error(`${pageLabel}缺少 Content-Security-Policy meta 声明`);
        }
        const cspContentMatch = cspMetaMatch[0].match(/\bcontent=(?:"([^"]*)"|'([^']*)')/iu);
        const cspContent = (cspContentMatch?.[1] ?? cspContentMatch?.[2] ?? '').trim();
        if (!cspContent) {
            throw new Error(`${pageLabel} Content-Security-Policy 缺少 content 属性`);
        }
        const cspDirectives = new Map();
        for (const directive of cspContent.split(';')) {
            const tokens = directive.trim().split(/\s+/u).filter(Boolean);
            if (tokens.length) cspDirectives.set(tokens[0].toLowerCase(), tokens.slice(1));
        }
        const connectSrc = cspDirectives.get('connect-src') ?? [];
        if (!connectSrc.includes("'self'")) {
            throw new Error(`${pageLabel} Content-Security-Policy 必须包含 connect-src 'self' 以允许加载本地资源`);
        }
        const fontSrc = cspDirectives.get('font-src') ?? [];
        if (!fontSrc.includes('data:')) {
            throw new Error(`${pageLabel} Content-Security-Policy 必须包含允许 data: 的 font-src`);
        }
    };
    const workspace = await readFile(join(pluginDir, 'content/workspace.html'), 'utf8');
    if (!workspace.includes('workspace.js')) throw new Error('工作台页面缺少 workspace.js');
    if (!workspace.includes('workspace.css')) throw new Error('工作台页面缺少 workspace.css');
    verifyStrictHtmlCsp(workspace, '工作台页面');
    const preferencesHtml = await readFile(join(pluginDir, 'content/preferences.html'), 'utf8');
    if (!preferencesHtml.includes('preferences.js')) throw new Error('偏好设置页面缺少 preferences.js');
    if (!preferencesHtml.includes('preferences.css')) throw new Error('偏好设置页面缺少 preferences.css');
    verifyStrictHtmlCsp(preferencesHtml, '偏好设置页面');
    const preferencesXhtml = await readFile(join(pluginDir, 'content/preferences.xhtml'), 'utf8');
    if (!preferencesXhtml.includes('<html:iframe') || !preferencesXhtml.includes('preferences.html')) {
        throw new Error('偏好设置 XUL 包装页必须通过 <html:iframe> 加载 preferences.html');
    }
    const worker = await readFile(join(pluginDir, 'content/pdfjs/pdf.worker.min.mjs'), 'utf8');
    if (!worker.includes(ZOTERO7_WORKER_POLYFILL_MARKER) || !worker.includes('Promise.withResolvers')) {
        throw new Error('PDF.js worker 缺少 Zotero 7 Promise.withResolvers 兼容垫片');
    }
    const licenseFiles = await listFiles(join(pluginDir, 'licenses')).catch(() => []);
    if (!licenseFiles.length) throw new Error('Zotero 安装包缺少第三方授权文件目录 licenses/');

    if (checkArchive) {
        await verifyZoteroArchive({pluginDir, xpiPath});
    }
    return manifest;
}

async function main() {
    const verifyOnly = process.argv.includes('--verify');
    if (!verifyOnly) await assemble();
    if (verifyOnly) {
        const manifest = await verifyZoteroPackage({pluginDir: outputDir, xpiPath: archivePath, checkArchive: true});
        console.log(JSON.stringify({verified: true, directory: outputDir, archive: archivePath, version: manifest.version}));
        return;
    }
    const manifest = await verifyZoteroPackage({pluginDir: outputDir, xpiPath: archivePath, checkArchive: false});
    const bytes = await packageZoteroArchive(outputDir, archivePath);
    await verifyZoteroArchive({pluginDir: outputDir, xpiPath: archivePath});
    console.log(JSON.stringify({
        archive: archivePath, bytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'), version: manifest.version,
    }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        console.error(`[zotero-package] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
