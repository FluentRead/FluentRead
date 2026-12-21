#!/usr/bin/env node

/** 从已验证的 Firefox MV2 产物生成独立 Thunderbird MailExtension，并支持对目录与 XPI 产物执行严格校验。 */
import {cp, mkdir, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import JSZip from 'jszip';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const thunderbirdId = '{a3fb7e32-c9a3-4211-90e0-197710bae017}';
const THUNDERBIRD_MIN_VERSION = '140.0';
const DETERMINISTIC_ZIP_DATE = new Date('1980-01-01T00:00:00.000Z');
const PRUNED_BROWSER_FILES = ['sidepanel.html', 'offscreen.html'];
const REQUIRED_RUNTIME_ASSETS = [
    'content-scripts/content.js',
    'content-scripts/chunks/content.esm.js',
    'icon/16.png',
    'icon/32.png',
    'popup.html',
    'options.html',
];
const REMOVED_PERMISSIONS = new Set(['contextMenus', 'declarativeNetRequestWithHostAccess', 'identity']);

function filterWebAccessibleResources(resources, prunedSet) {
    if (!Array.isArray(resources)) return undefined;
    const filtered = [];
    for (const entry of resources) {
        if (typeof entry === 'string') {
            if (!prunedSet.has(entry)) filtered.push(entry);
        } else if (entry && typeof entry === 'object' && Array.isArray(entry.resources)) {
            const nextResources = entry.resources.filter(item => !prunedSet.has(item));
            if (nextResources.length > 0) filtered.push({...entry, resources: nextResources});
        } else {
            filtered.push(entry);
        }
    }
    return filtered;
}

export function createThunderbirdManifest(firefox) {
    if (firefox.manifest_version !== 2 || !firefox.background?.scripts?.length) {
        throw new Error('Thunderbird 安装包需要 Firefox MV2 后台脚本产物');
    }
    if (!firefox.browser_specific_settings?.gecko?.id) {
        throw new Error('Firefox 产物缺少 Gecko 元数据');
    }
    const browserSpecific = {...firefox.browser_specific_settings};
    // Thunderbird 不继承 Firefox Android 的 Gecko 声明字段。
    delete browserSpecific.gecko_android;
    const gecko = {
        ...browserSpecific.gecko,
        id: thunderbirdId,
        // 与 WXT 的 firefox140 构建目标和 Thunderbird 140 ESR 对齐，确保现代 MailExtension API 与 ES 语法兼容。
        strict_min_version: THUNDERBIRD_MIN_VERSION,
    };
    // Firefox AMO 的数据收集分类不是 Thunderbird MailExtension manifest 字段。
    delete gecko.data_collection_permissions;
    const {
        content_scripts: _webContentScripts,
        sidebar_action: _browserSidebarAction,
        optional_permissions: _browserOptionalPermissions,
        commands,
        web_accessible_resources: rawWebAccessibleResources,
        ...shared
    } = firefox;
    // 独立网页翻译窗口与网页常用服务轮换只对浏览器开放，保留邮件版可用的命令。
    const {
        'open-translation-window': _browserWindowShortcut,
        'cycle-favorite-translation-services': _favoriteServiceShortcut,
        ...mailCommands
    } = commands || {};
    const prunedSet = new Set(PRUNED_BROWSER_FILES);
    const webAccessibleResources = filterWebAccessibleResources(rawWebAccessibleResources, prunedSet);
    const basePermissions = Array.isArray(firefox.permissions)
        ? firefox.permissions.filter(permission => !REMOVED_PERMISSIONS.has(permission))
        : [];
    return {
        ...shared,
        ...(webAccessibleResources !== undefined ? {web_accessible_resources: webAccessibleResources} : {}),
        ...(Object.keys(mailCommands).length ? {commands: mailCommands} : {}),
        name: `${firefox.name} (Thunderbird)`,
        description: 'Bilingual email translation for Thunderbird powered by FluentRead / 在 Thunderbird 邮件正文中使用 FluentRead 双语翻译。',
        // 邮件工具栏沿用扩展名称，网页功能提示只用于浏览器。
        ...(firefox.browser_action && {browser_action: {...firefox.browser_action, default_title: firefox.name}}),
        // Thunderbird 不使用 Firefox 的 contextMenus / DNR 权限；邮件正文操作与 3-pane 切换需要 messagesModify 与 messagesRead。
        permissions: [...new Set([...basePermissions, 'messagesModify', 'messagesRead'])],
        browser_specific_settings: {gecko},
        message_display_action: {
            default_title: '翻译 / 恢复当前邮件',
            default_label: 'FluentRead',
            default_icon: {'16': 'icon/16.png', '32': 'icon/32.png'},
        },
    };
}

async function listFiles(directory, relative = '') {
    const files = [];
    for (const entry of await readdir(path.join(directory, relative), {withFileTypes: true})) {
        const next = path.posix.join(relative, entry.name);
        if (entry.isDirectory()) files.push(...await listFiles(directory, next));
        else if (entry.isFile()) files.push(next);
        else throw new Error(`不支持打包非普通文件: ${next}`);
    }
    return files.sort();
}

async function assertNonEmptyFile(directory, relativePath, label = relativePath) {
    const target = path.join(directory, relativePath);
    let info;
    try {
        info = await stat(target);
    } catch {
        throw new Error(`Thunderbird 产物缺少必需文件: ${label}`);
    }
    if (!info.isFile() || info.size <= 0) {
        throw new Error(`Thunderbird 产物文件无效或为空: ${label}`);
    }
}

function assertSafeZipEntryPath(entryPath) {
    if (
        !entryPath
        || entryPath.startsWith('/')
        || entryPath.includes('\\')
        || entryPath.split('/').some(segment => segment === '' || segment === '.' || segment === '..')
    ) {
        throw new Error(`XPI 包含不安全路径: ${entryPath}`);
    }
}

function collectWebAccessibleResourceStrings(resources) {
    if (!Array.isArray(resources)) return [];
    const values = [];
    for (const entry of resources) {
        if (typeof entry === 'string') values.push(entry);
        else if (entry && typeof entry === 'object' && Array.isArray(entry.resources)) {
            for (const item of entry.resources) {
                if (typeof item === 'string') values.push(item);
            }
        }
    }
    return values;
}

export async function verifyThunderbirdOutput(options = {}) {
    const outputDir = options.outputDir ? path.resolve(options.outputDir) : path.join(root, '.output');
    const thunderbirdDir = options.thunderbirdDir
        ? path.resolve(options.thunderbirdDir)
        : path.join(outputDir, 'thunderbird-mv2');

    const manifestPath = path.join(thunderbirdDir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (manifest.manifest_version !== 2) {
        throw new Error(`Thunderbird 清单必须为 MV2，实际为 ${manifest.manifest_version}`);
    }
    const gecko = manifest.browser_specific_settings?.gecko;
    if (gecko?.id !== thunderbirdId) {
        throw new Error(`Thunderbird Gecko ID 不匹配: ${gecko?.id ?? 'missing'}`);
    }
    if (gecko?.strict_min_version !== THUNDERBIRD_MIN_VERSION) {
        throw new Error(`Thunderbird strict_min_version 必须为 ${THUNDERBIRD_MIN_VERSION}，实际为 ${gecko?.strict_min_version ?? 'missing'}`);
    }
    if (gecko?.data_collection_permissions !== undefined) {
        throw new Error('Thunderbird 清单不得包含 Firefox data_collection_permissions');
    }
    if (manifest.content_scripts !== undefined) {
        throw new Error('Thunderbird 清单不得包含浏览器 content_scripts');
    }
    if (manifest.sidebar_action !== undefined) {
        throw new Error('Thunderbird 清单不得包含浏览器 sidebar_action');
    }
    if (manifest.optional_permissions !== undefined) {
        throw new Error('Thunderbird 清单不得包含浏览器 optional_permissions');
    }
    if (manifest.commands?.['open-translation-window'] !== undefined) {
        throw new Error('Thunderbird 清单不得包含浏览器 open-translation-window 命令');
    }
    if (manifest.commands?.['cycle-favorite-translation-services'] !== undefined) {
        throw new Error('Thunderbird 清单不得包含浏览器 cycle-favorite-translation-services 命令');
    }
    if (!Array.isArray(manifest.permissions)) {
        throw new Error('Thunderbird 清单缺少 permissions 数组');
    }
    for (const forbidden of REMOVED_PERMISSIONS) {
        if (manifest.permissions.includes(forbidden)) {
            throw new Error(`Thunderbird 清单不得包含浏览器权限: ${forbidden}`);
        }
    }
    for (const required of ['messagesModify', 'messagesRead']) {
        if (!manifest.permissions.includes(required)) {
            throw new Error(`Thunderbird 清单缺少必需权限: ${required}`);
        }
    }
    const action = manifest.message_display_action;
    if (!action || typeof action !== 'object' || !action.default_title || !action.default_label || !action.default_icon) {
        throw new Error('Thunderbird 清单缺少有效的 message_display_action 声明');
    }
    const iconEntries = Object.entries(action.default_icon);
    if (iconEntries.length === 0) {
        throw new Error('Thunderbird message_display_action.default_icon 不能为空');
    }
    for (const [size, iconPath] of iconEntries) {
        if (typeof iconPath !== 'string' || !iconPath) {
            throw new Error(`Thunderbird message_display_action 图标路径无效 (${size})`);
        }
        await assertNonEmptyFile(thunderbirdDir, iconPath, `message_display_action.default_icon[${size}]=${iconPath}`);
    }
    if (!Array.isArray(manifest.background?.scripts) || manifest.background.scripts.length === 0) {
        throw new Error('Thunderbird 清单缺少 background.scripts');
    }
    for (const scriptPath of manifest.background.scripts) {
        await assertNonEmptyFile(thunderbirdDir, scriptPath, `background.scripts:${scriptPath}`);
    }
    for (const asset of REQUIRED_RUNTIME_ASSETS) {
        await assertNonEmptyFile(thunderbirdDir, asset);
    }
    await assertContentUiStyles(thunderbirdDir);

    const dirFiles = await listFiles(thunderbirdDir);
    const dirFileSet = new Set(dirFiles);
    const warStrings = new Set(collectWebAccessibleResourceStrings(manifest.web_accessible_resources));
    for (const pruned of PRUNED_BROWSER_FILES) {
        if (dirFileSet.has(pruned)) {
            throw new Error(`Thunderbird 产物应裁剪浏览器专用文件: ${pruned}`);
        }
        if (warStrings.has(pruned)) {
            throw new Error(`Thunderbird web_accessible_resources 不得引用已裁剪文件: ${pruned}`);
        }
    }

    const archivePath = options.archivePath
        ? path.resolve(options.archivePath)
        : path.join(outputDir, `fluent-read-${manifest.version}-thunderbird.xpi`);
    const archiveBytes = await readFile(archivePath);
    const zip = await JSZip.loadAsync(archiveBytes, {checkCRC32: true});
    const zipFiles = [];
    for (const [entryPath, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue;
        assertSafeZipEntryPath(entryPath);
        zipFiles.push(entryPath);
    }
    zipFiles.sort();

    if (zipFiles.length !== dirFiles.length || zipFiles.some((file, index) => file !== dirFiles[index])) {
        throw new Error('Thunderbird XPI 文件列表与解包目录不一致');
    }
    for (const file of dirFiles) {
        const [dirContent, zipContent] = await Promise.all([
            readFile(path.join(thunderbirdDir, file)),
            zip.files[file].async('nodebuffer'),
        ]);
        if (Buffer.compare(dirContent, zipContent) !== 0) {
            throw new Error(`Thunderbird XPI 内容与目录不一致: ${file}`);
        }
    }

    return {
        directory: thunderbirdDir,
        archive: archivePath,
        version: manifest.version,
        fileCount: dirFiles.length,
    };
}

async function assertContentUiStyles(directory) {
    const loaderSource = await readFile(path.join(directory, 'content-scripts/content.js'), 'utf8');
    if (loaderSource.includes('loadCss:()=>Promise.resolve("")')) {
        const chunkDir = path.join(directory, 'content-scripts/chunks');
        const chunkFiles = (await readdir(chunkDir)).filter(name => name.endsWith('.js'));
        for (const name of chunkFiles) {
            const source = await readFile(path.join(chunkDir, name), 'utf8');
            if (source.includes('globalThis.__FLUENTREAD_LAZY_CSS__??=new Map()')) return;
        }
        throw new Error('Thunderbird 缺少懒加载 Shadow UI CSS 注册分块');
    }
    await assertNonEmptyFile(directory, 'content-scripts/content.css');
}

export async function packageThunderbirdExtension(options = {}) {
    const outputDir = options.outputDir ? path.resolve(options.outputDir) : path.join(root, '.output');
    const firefoxDir = options.firefoxDir ? path.resolve(options.firefoxDir) : path.join(outputDir, 'firefox-mv2');
    const thunderbirdDir = options.thunderbirdDir
        ? path.resolve(options.thunderbirdDir)
        : path.join(outputDir, 'thunderbird-mv2');
    const sourceManifest = JSON.parse(await readFile(path.join(firefoxDir, 'manifest.json'), 'utf8'));
    const manifest = createThunderbirdManifest(sourceManifest);
    for (const asset of REQUIRED_RUNTIME_ASSETS) {
        await assertNonEmptyFile(firefoxDir, asset);
    }
    await assertContentUiStyles(firefoxDir);

    await rm(thunderbirdDir, {recursive: true, force: true});
    await mkdir(path.dirname(thunderbirdDir), {recursive: true});
    await cp(firefoxDir, thunderbirdDir, {recursive: true});
    for (const pruned of PRUNED_BROWSER_FILES) {
        await rm(path.join(thunderbirdDir, pruned), {force: true});
    }
    await writeFile(path.join(thunderbirdDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

    const archivePath = options.archivePath
        ? path.resolve(options.archivePath)
        : path.join(outputDir, `fluent-read-${manifest.version}-thunderbird.xpi`);
    const archive = new JSZip();
    for (const file of await listFiles(thunderbirdDir)) {
        archive.file(file, await readFile(path.join(thunderbirdDir, file)), {
            date: DETERMINISTIC_ZIP_DATE,
            unixPermissions: 0o100644,
            createFolders: false,
        });
    }
    await pipeline(
        archive.generateNodeStream({
            type: 'nodebuffer',
            streamFiles: true,
            platform: 'UNIX',
            compression: 'DEFLATE',
            compressionOptions: {level: 9},
        }),
        createWriteStream(archivePath),
    );
    return {directory: thunderbirdDir, archive: archivePath, version: manifest.version};
}

async function main() {
    if (process.argv.includes('--verify')) {
        const result = await verifyThunderbirdOutput();
        console.log(JSON.stringify(result));
        return;
    }
    const result = await packageThunderbirdExtension();
    console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(`[thunderbird-package] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
