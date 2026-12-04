#!/usr/bin/env node
/**
 * @file scripts/safari/xcode-project.mjs
 * 跨平台（Linux/macOS）Safari Web Extension 与 Xcode 工程纯校验和确定性修补工具。
 * 提供清单校验、构建哈希、deployment target、bundle identifier、营销/构建版本号、
 * App Store 元数据（LSApplicationCategoryType / ITSAppUsesNonExemptEncryption）、高清容器图标同步、
 * Apple PrivacyInfo.xcprivacy 隐私清单注册、macOS/iOS 权限文件（entitlements）审计修补及整工程静态审计。
 * 不调用 xcrun/xcodebuild，不执行真实签名、公证或 App Store 上传。
 */
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {lstat, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const freeProviderOrigins = JSON.parse(readFileSync(new URL('../../src/core/config/freeProviderOrigins.json', import.meta.url), 'utf8'));
const optionalProviderOrigins = Object.values(freeProviderOrigins).flat();
export const BUNDLE_IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*){2,}$/u;
export const MARKETING_VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
export const BUILD_NUMBER_PATTERN = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,2}$/u;
export const DEFAULT_MACOS_APP_CATEGORY = 'public.app-category.productivity';
export const MACOS_APP_CATEGORY_PATTERN = /^public\.app-category\.[a-z0-9-]+$/u;
export const SAFARI_DEPLOYMENT_MINIMUMS = Object.freeze({
    IPHONEOS_DEPLOYMENT_TARGET: 26,
    MACOSX_DEPLOYMENT_TARGET: 14,
});
export const DANGEROUS_ENTITLEMENTS = Object.freeze([
    'com.apple.security.cs.allow-jit',
    'com.apple.security.cs.allow-unsigned-executable-memory',
    'com.apple.security.cs.disable-library-validation',
    'com.apple.security.cs.disable-executable-page-protection',
    'com.apple.security.network.server',
    'com.apple.security.automation.apple-events',
]);
export const DANGEROUS_ENTITLEMENT_PREFIXES = Object.freeze([
    'com.apple.security.temporary-exception.',
]);

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

/** 检查最终清单而非源配置，避免 WXT 的 MV 转换或入口配置造成静默漂移。 */
export function verifySafariManifest(manifest) {
    assert(manifest.manifest_version === 2, 'Safari 包装需要 build:safari 生成的 MV2 产物');
    assert(manifest.background?.persistent === false, 'iOS Safari 后台必须为非持久模式');
    assert(manifest.background?.page === 'safari-background.html'
        && Object.keys(manifest.background).every(key => key === 'persistent' || key === 'page'),
    'Safari 产物必须使用独立显式 UTF-8 后台页，不能使用自动 scripts 或 service_worker');
    assert(manifest.browser_specific_settings?.safari?.strict_min_version === '26.0', 'Safari 最低版本必须为 26.0');
    assert(!Object.hasOwn(manifest, 'minimum_chrome_version'), 'Safari 清单不能包含 Chromium minimum_chrome_version');
    assert(!manifest.browser_specific_settings?.gecko && !manifest.oauth2 && !manifest.key, 'Safari 清单不能包含 Firefox/Chrome 身份字段');
    const permissions = manifest.permissions ?? [];
    for (const permission of ['storage', 'alarms', 'declarativeNetRequestWithHostAccess', '<all_urls>']) {
        assert(permissions.includes(permission), `Safari 产物缺少权限 ${permission}`);
    }
    for (const permission of ['offscreen', 'identity']) {
        assert(!permissions.includes(permission), `Safari 产物包含不支持的权限 ${permission}`);
    }
    assert(manifest.optional_host_permissions === undefined, 'Safari MV2 不能使用 optional_host_permissions，必须声明精确 optional_permissions');
    const optional = manifest.optional_permissions;
    assert(Array.isArray(optional) && optional.length === optionalProviderOrigins.length
        && new Set(optional).size === optionalProviderOrigins.length
        && optional.every(permission => optionalProviderOrigins.includes(permission)),
    'Safari optional_permissions 必须与免费服务目录的精确域集合一致，不能缺少、重复或扩大授权范围');
    assert(manifest.content_scripts?.length > 0, 'Safari 产物缺少网页内容脚本');
    const warResources = (manifest.web_accessible_resources ?? []).flatMap(rule =>
        typeof rule === 'string' ? [rule] : Array.isArray(rule?.resources) ? rule.resources : []);
    assert(warResources.includes('content-scripts/chunks/*.js'), 'Safari 清单必须在 web_accessible_resources 中公开 content-scripts/chunks/*.js');
    assert(manifest.browser_action?.default_popup, 'Safari 产物缺少扩展菜单入口');
    return manifest;
}

async function artifactPath(directory, relative) {
    assert(typeof relative === 'string' && relative.split('/').every(segment =>
        /^[A-Za-z0-9_.-]+$/u.test(segment) && segment !== '.' && segment !== '..'),
    `产物引用必须是包内相对路径：${relative}`);
    const absolute = path.resolve(directory, relative);
    assert(absolute.startsWith(`${directory}${path.sep}`), `产物引用越界：${relative}`);
    let cursor = directory;
    const segments = relative.split('/');
    for (const [index, segment] of segments.entries()) {
        cursor = path.join(cursor, segment);
        const info = await lstat(cursor);
        assert(index === segments.length - 1 ? info.isFile() : info.isDirectory(), `产物引用不能包含符号链接或特殊文件：${relative}`);
    }
    return absolute;
}

async function hashBuild(directory) {
    const hash = createHash('sha256');
    let artifactCount = 0;
    const visit = async (relative = '') => {
        const entries = await readdir(path.join(directory, relative), {withFileTypes: true});
        entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
        for (const entry of entries) {
            const file = path.posix.join(relative, entry.name);
            if (entry.isDirectory()) await visit(file);
            else {
                assert(entry.isFile(), `Safari 产物不能包含符号链接或特殊文件：${file}`);
                const bytes = await readFile(path.join(directory, file));
                hash.update(`${file}\0${bytes.length}\0`);
                hash.update(bytes);
                artifactCount++;
            }
        }
    };
    await visit();
    return {buildSha256: hash.digest('hex'), artifactCount};
}

export async function verifySafariBuild(directory) {
    const absolute = path.resolve(directory);
    const manifestBytes = await readFile(path.join(absolute, 'manifest.json'));
    const manifest = verifySafariManifest(JSON.parse(manifestBytes));
    const pageBytes = await readFile(await artifactPath(absolute, manifest.background.page));
    const utf8 = new TextDecoder('utf-8', {fatal: true});
    const page = utf8.decode(pageBytes);
    assert(page.includes('<meta charset="utf-8">'), 'Safari 后台页必须显式声明 UTF-8 编码');
    assert(/^<!doctype html>\s*<html>\s*<head>\s*<meta charset="utf-8">\s*<\/head>\s*<body>\s*<script src="\.\/background\.js"><\/script>\s*<\/body>\s*<\/html>\s*$/u.test(page),
        'Safari 后台页必须仅加载包内 ./background.js，不能包含额外脚本或节点');
    const scripts = ['background.js'];
    const domPage = utf8.decode(await readFile(await artifactPath(absolute, 'offscreen.html')));
    const domScripts = [...domPage.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gu)];
    assert(domScripts.length === 1 && /\btype="module"/u.test(domScripts[0][1]) && !domScripts[0][2].trim(),
        'Safari DOM 页面必须仅加载一个包内模块脚本');
    const domSource = /\bsrc="([^"]+)"/u.exec(domScripts[0][1]);
    assert(domSource, 'Safari DOM 页面缺少模块脚本引用');
    const sharedEsmEntries = [
        'content-scripts/chunks/content.esm.js',
        'content-scripts/chunks/supportedFrame.esm.js',
        'content-scripts/chunks/neteaseMailFrame.esm.js',
        'content-scripts/chunks/videoSubtitleFrame.esm.js',
    ];
    const references = [
        manifest.background.page,
        ...scripts,
        'offscreen.html',
        domSource[1].replace(/^\//u, ''),
        manifest.browser_action.default_popup,
        ...(manifest.options_ui?.page === undefined ? [] : [manifest.options_ui.page]),
        ...manifest.content_scripts.flatMap(entry => [...(entry.js ?? []), ...(entry.css ?? [])]),
        ...sharedEsmEntries,
    ];
    for (const file of references) await readFile(await artifactPath(absolute, file));
    const chunksDir = path.join(absolute, 'content-scripts', 'chunks');
    for (const esmEntry of sharedEsmEntries) {
        const entrySource = utf8.decode(await readFile(await artifactPath(absolute, esmEntry)));
        assert(/(?:export\s*\{[^}]*\b__fluentReadBoot\b[^}]*\}|export\s+(?:async\s+)?function\s+__fluentReadBoot\b)/u.test(entrySource),
            `Safari 共享内容脚本 ESM 入口缺少 __fluentReadBoot 导出：${esmEntry}`);
    }
    for (const entry of await readdir(chunksDir, {withFileTypes: true})) {
        if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
        const source = utf8.decode(await readFile(await artifactPath(absolute, `content-scripts/chunks/${entry.name}`)));
        assert(!source.includes(':html:wxt:'), `Safari 共享内容脚本 chunk 残留错误事件命名空间 :html:wxt:（content-scripts/chunks/${entry.name}）`);
    }
    const supportedEsm = utf8.decode(await readFile(await artifactPath(absolute, 'content-scripts/chunks/supportedFrame.esm.js')));
    assert(/\.getURL\s*\(\s*(["'`])\/?content-scripts\/supportedFrame\.css\1\s*\)/u.test(supportedEsm),
        'Safari 共用子 frame ESM 入口缺少 supportedFrame.css 加载引用');
    const background = utf8.decode(await readFile(await artifactPath(absolute, scripts[0])));
    assert(background.includes('__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:safari:mv2__'), '后台缺少 Safari/MV2 能力标记，请勿复制 Chrome 或 Firefox 产物');
    return {
        extension: absolute,
        version: manifest.version,
        manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
        checkedReferences: references.length,
        ...await hashBuild(absolute),
    };
}

/** Apple 默认模板仍允许 iOS 15/macOS 10.14；使 App 安装范围与 Safari 26 能力门槛一致。 */
export function applyDeploymentTargets(project, platform) {
    const seen = new Set();
    const minimums = SAFARI_DEPLOYMENT_MINIMUMS;
    const updated = project.replace(/\b(IPHONEOS_DEPLOYMENT_TARGET|MACOSX_DEPLOYMENT_TARGET) = ([0-9.]+);/gu, (line, key, version) => {
        seen.add(key);
        return Number(version.split('.')[0]) < minimums[key] ? `${key} = ${minimums[key]}.0;` : line;
    });
    if (platform !== 'macos') assert(seen.has('IPHONEOS_DEPLOYMENT_TARGET'), 'Apple 工程缺少 iOS deployment target，请检查模板变化');
    if (platform !== 'ios') assert(seen.has('MACOSX_DEPLOYMENT_TARGET'), 'Apple 工程缺少 macOS deployment target，请检查模板变化');
    return updated;
}

/** 只识别 Apple 生成的多行对象格式；未知布局停止，不把注释或名称当作 target 关联。 */
function projectObjects(project, section) {
    const begin = `/* Begin ${section} section */`, end = `/* End ${section} section */`;
    assert(project.split(begin).length === 2 && project.split(end).length === 2, `Apple 工程 ${section} section 缺失或重复`);
    const start = project.indexOf(begin) + begin.length, stop = project.indexOf(end);
    assert(stop > start, `Apple 工程 ${section} section 顺序错误`);
    const contents = project.slice(start, stop), objects = new Map();
    const pattern = /^\t\t([A-F0-9]{24}) \/\* [^\n]* \*\/ = \{\n([\s\S]*?)^\t\t\};$/gmu;
    let cursor = 0;
    for (const match of contents.matchAll(pattern)) {
        assert(!contents.slice(cursor, match.index).trim() && !objects.has(match[1]), `Apple 工程 ${section} 对象布局或 ID 重复`);
        const bodyStart = start + match.index + match[0].indexOf('\n') + 1;
        const object = {id: match[1], body: match[2], bodyStart};
        assert(projectProperty(object, 'isa') === section, `Apple 工程 ${section} 对象类型不符`);
        assert([...project.matchAll(new RegExp(`^\\t\\t${object.id} /\\* [^\\n]* \\*/ = \\{`, 'gmu'))].length === 1,
            'Apple 工程对象 ID 重复');
        objects.set(object.id, object);
        cursor = match.index + match[0].length;
    }
    assert(objects.size > 0 && !contents.slice(cursor).trim(), `Apple 工程 ${section} 对象布局已变化`);
    return objects;
}

function projectProperty(object, key) {
    const matches = [...object.body.matchAll(new RegExp(`^\\t\\t\\t${key} = ([^;\\n]+);$`, 'gmu'))];
    assert(matches.length === 1, `Apple 工程 ${object.id} 的 ${key} 缺失或重复`);
    const raw = matches[0][1];
    return /^"[^"\\]*"$/u.test(raw) ? raw.slice(1, -1) : raw;
}

function projectReference(object, key) {
    const value = projectProperty(object, key);
    assert(/^[A-F0-9]{24}(?: \/\* [^\n]* \*\/)?$/u.test(value), `Apple 工程 ${key} 引用格式已变化`);
    return value.slice(0, 24);
}

function projectReferences(object, key) {
    const matches = [...object.body.matchAll(new RegExp(`^\\t\\t\\t${key} = \\(\\n([\\s\\S]*?)^\\t\\t\\t\\);$`, 'gmu'))];
    assert(matches.length === 1, `Apple 工程 ${key} 列表缺失或重复`);
    const references = matches[0][1].trimEnd().split('\n').map(line => {
        assert(/^\t{4}[A-F0-9]{24} \/\* [^\n]* \*\/,$/u.test(line), `Apple 工程 ${key} 列表布局已变化`);
        return line.slice(4, 28);
    });
    assert(new Set(references).size === references.length, `Apple 工程 ${key} 引用重复`);
    return references;
}

function deploymentVersionParts(version) {
    assert(typeof version === 'string' && /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){0,2}$/u.test(version),
        'Apple deployment target 必须是确定的数字版本字面值');
    const parts = version.split('.').map(Number);
    assert(parts.every(Number.isSafeInteger), 'Apple deployment target 版本超出安全范围');
    return parts;
}

export function maximumDeploymentVersion(left, right) {
    if (left === undefined) return right;
    const a = deploymentVersionParts(left), b = deploymentVersionParts(right);
    for (let index = 0; index < 3; index++) {
        if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0) ? left : right;
    }
    return left;
}

function parseMacOSSafariXCProject(source) {
    assert(typeof source === 'string', '无效的 XCProject 内容');
    const project = JSON.parse(source.replace(/"(?:[^"\\]|\\[\s\S])*"|,(?=\s*[}\]])/gu,
        token => token === ',' ? '' : token));
    assert(project && typeof project === 'object' && !Array.isArray(project), 'XCProject 根结构无效');
    const setting = 'MACOSX_DEPLOYMENT_TARGET';
    const readSettings = owner => {
        const settings = owner?.['build-settings'];
        assert(settings && typeof settings === 'object' && !Array.isArray(settings), 'XCProject 缺少 build-settings');
        assert(!Object.keys(owner).some(key => /configuration|xcconfig/iu.test(key)
            && !(owner === project && ['configurations', 'default-configuration'].includes(key))), 'XCProject 包含未支持的配置覆盖');
        assert(!Object.keys(settings).some(key => /^(?:(?:PRODUCT_BUNDLE_IDENTIFIER|MACOSX_DEPLOYMENT_TARGET|SDKROOT)\[|INFOPLIST_KEY_(?:MinimumOSVersion|LSMinimumSystemVersion|CFBundleIdentifier))/u.test(key)),
        'XCProject 包含身份或部署版本覆盖');
        assert(!Object.keys(settings).some(key => /^(?:(?:MARKETING_VERSION|CURRENT_PROJECT_VERSION)\[|INFOPLIST_KEY_CFBundle(?:ShortVersionString|Version))/u.test(key)),
        'XCProject 包含条件或 Info.plist 版本覆盖');
        assert(!Object.keys(settings).some(key => /^CODE_SIGN_ENTITLEMENTS\[/u.test(key)),
        'XCProject 包含条件 CODE_SIGN_ENTITLEMENTS 覆盖');
        return settings;
    };
    const base = readSettings(project);
    assert(Array.isArray(project.configurations) && project.configurations.length === 2
        && project.configurations.includes('Debug') && project.configurations.includes('Release')
        && Array.isArray(project.targets) && project.targets.length === 2, 'XCProject 的 target 或配置布局已变化');
    const kinds = new Set(), ids = new Set();
    const targets = project.targets.map(target => {
        const kind = target?.['product-type'];
        assert(['application', 'app-extension'].includes(kind) && !kinds.has(kind)
            && typeof target.name === 'string' && typeof target.id === 'string' && !ids.has(target.id), 'XCProject App/Extension target 布局已变化');
        kinds.add(kind);
        ids.add(target.id);
        const settings = readSettings(target);
        const sdk = settings.SDKROOT ?? base.SDKROOT;
        assert(sdk === 'macosx', 'XCProject 仅支持 macOS target');
        const inherited = !Object.hasOwn(settings, setting);
        const current = inherited ? base[setting] : settings[setting];
        deploymentVersionParts(current);
        return {
            raw: target,
            id: target.id,
            name: target.name,
            kind,
            productType: `com.apple.product-type.${kind}`,
            settings,
            sdk,
            inheritedDeployment: inherited,
            currentDeployment: current,
        };
    });
    return {project, base, targets, setting};
}

/** 更新新版 macOS Xcode JSON 工程（project.xcproj）的部署门槛、bundle ID 与可选版本号。 */
export function updateMacOSSafariXCProject(source, bundleId, {marketingVersion, buildNumber} = {}) {
    assert(typeof bundleId === 'string' && BUNDLE_IDENTIFIER_PATTERN.test(bundleId), '无效的 Safari bundle-id');
    if (marketingVersion !== undefined) {
        assert(typeof marketingVersion === 'string' && MARKETING_VERSION_PATTERN.test(marketingVersion),
            `无效的 Safari MARKETING_VERSION：${marketingVersion}`);
    }
    let normalizedBuild;
    if (buildNumber !== undefined) {
        normalizedBuild = String(buildNumber);
        assert(BUILD_NUMBER_PATTERN.test(normalizedBuild), `无效的 Safari CURRENT_PROJECT_VERSION：${normalizedBuild}`);
    }
    const {project, targets: parsedTargets, setting} = parseMacOSSafariXCProject(source);
    const floorVersion = `${SAFARI_DEPLOYMENT_MINIMUMS.MACOSX_DEPLOYMENT_TARGET}.0`;
    const targets = parsedTargets.map(target => {
        const version = maximumDeploymentVersion(target.currentDeployment, floorVersion);
        if (version !== target.currentDeployment) target.settings[setting] = version;
        const identity = target.kind === 'app-extension' ? `${bundleId}.Extension` : bundleId;
        target.settings.PRODUCT_BUNDLE_IDENTIFIER = identity;
        if (marketingVersion !== undefined) target.settings.MARKETING_VERSION = marketingVersion;
        if (normalizedBuild !== undefined) target.settings.CURRENT_PROJECT_VERSION = normalizedBuild;
        return {
            id: target.id,
            name: target.name,
            productType: target.productType,
            configurations: project.configurations.map(name => ({
                name,
                sdk: target.sdk,
                bundleId: identity,
                setting,
                version,
                source: target.inheritedDeployment && version === target.currentDeployment ? 'project' : 'target',
            })),
        };
    });
    const minimumOS = {
        macos: targets.flatMap(target => target.configurations)
            .reduce((max, config) => maximumDeploymentVersion(max, config.version), undefined),
    };
    return {contents: `${JSON.stringify(project, null, 2)}\n`, minimumOS, targets};
}

/** 从磁盘内容只读解析新版 macOS XCProject，供部署要求、bundle ID、entitlements 与静态审计复用。 */
export function readMacOSSafariXCProject(source) {
    const {project, base, targets: parsedTargets, setting} = parseMacOSSafariXCProject(source);
    const targets = parsedTargets.map(target => {
        const bundleId = target.settings.PRODUCT_BUNDLE_IDENTIFIER ?? base.PRODUCT_BUNDLE_IDENTIFIER;
        assert(typeof bundleId === 'string' && BUNDLE_IDENTIFIER_PATTERN.test(bundleId),
            'XCProject bundle identifier 不是确定的字面值');
        const entitlements = target.settings.CODE_SIGN_ENTITLEMENTS ?? base.CODE_SIGN_ENTITLEMENTS ?? null;
        assert(entitlements === null || typeof entitlements === 'string',
            `XCProject target ${target.name} 的 CODE_SIGN_ENTITLEMENTS 不是有效字符串`);
        const version = target.currentDeployment;
        const deploymentSource = target.inheritedDeployment ? 'project' : 'target';
        const marketingVersion = target.settings.MARKETING_VERSION ?? base.MARKETING_VERSION;
        const buildNumber = target.settings.CURRENT_PROJECT_VERSION ?? base.CURRENT_PROJECT_VERSION;
        return {
            id: target.id,
            name: target.name,
            kind: target.kind,
            productType: target.productType,
            bundleId,
            entitlements,
            marketingVersion,
            buildNumber,
            configurations: project.configurations.map(name => ({
                name,
                sdk: target.sdk,
                bundleId,
                entitlements,
                setting,
                version,
                source: deploymentSource,
            })),
        };
    });
    const minimumOS = {
        macos: targets.flatMap(target => target.configurations)
            .reduce((max, config) => maximumDeploymentVersion(max, config.version), undefined),
    };
    return {
        minimumOS,
        targets: targets.map(target => ({
            id: target.id,
            name: target.name,
            productType: target.productType,
            configurations: target.configurations.map(({name, sdk, bundleId, setting: key, version, source: depSource}) => ({
                name,
                sdk,
                bundleId,
                setting: key,
                version,
                source: depSource,
            })),
        })),
        entitlementTargets: targets.map(target => ({
            id: target.id,
            name: target.name,
            productType: target.productType,
            configurations: target.configurations.map(({name, sdk, entitlements}) => ({name, sdk, entitlements})),
        })),
        rawTargets: targets,
    };
}

function verifyMacOSSafariXCProjectBundleIdentifiers(parsed, bundleId) {
    assert(typeof bundleId === 'string' && BUNDLE_IDENTIFIER_PATTERN.test(bundleId), '无效的 Safari bundle-id');
    return parsed.rawTargets.map(target => ({
        id: target.id,
        name: target.name,
        productType: target.productType,
        configurations: target.configurations.map(config => {
            const expected = `${bundleId}${target.productType === 'com.apple.product-type.app-extension' ? '.Extension' : ''}`;
            assert(config.bundleId === expected, `Apple target ${target.name}/${config.name} 实际 bundle identifier 与请求不符`);
            return {name: config.name, bundleId: config.bundleId, sdk: config.sdk};
        }),
    }));
}

function readMacOSSafariXCProjectMarketingVersions(parsed) {
    const marketingSet = new Set();
    const buildSet = new Set();
    const details = [];
    for (const target of parsed.rawTargets) {
        const mv = target.marketingVersion;
        const bn = target.buildNumber;
        assert(typeof mv === 'string', 'Apple 工程缺少 MARKETING_VERSION');
        assert(typeof bn === 'string', 'Apple 工程缺少 CURRENT_PROJECT_VERSION');
        assert(MARKETING_VERSION_PATTERN.test(mv), `无效的 MARKETING_VERSION：${mv}`);
        assert(BUILD_NUMBER_PATTERN.test(bn), `无效的 CURRENT_PROJECT_VERSION：${bn}`);
        marketingSet.add(mv);
        buildSet.add(bn);
        for (const config of target.configurations) {
            details.push({target: target.name, configuration: config.name, marketingVersion: mv, buildNumber: bn});
        }
    }
    assert(marketingSet.size === 1, `不同 Safari target 的 MARKETING_VERSION 不一致：${[...marketingSet].join(', ')}`);
    assert(buildSet.size === 1, `不同 Safari target 的 CURRENT_PROJECT_VERSION 不一致：${[...buildSet].join(', ')}`);
    return {
        marketingVersion: [...marketingSet][0],
        buildNumber: [...buildSet][0],
        configurations: details,
    };
}

/** 按 productType → 配置列表 → 配置读取身份；同时拒绝共享配置、额外 target 和身份覆盖。 */
function safariTargetConfigurations(project, platform, includeDeploymentTargets = false) {
    assert(['both', 'ios', 'macos'].includes(platform), '未知 Apple 模板平台');
    const targets = projectObjects(project, 'PBXNativeTarget'), projects = projectObjects(project, 'PBXProject');
    const lists = projectObjects(project, 'XCConfigurationList'), configs = projectObjects(project, 'XCBuildConfiguration');
    assert(projects.size === 1, 'Apple 工程必须只有一个 PBXProject');
    const owner = [...projects.values()][0], linkedTargets = projectReferences(owner, 'targets');
    assert(linkedTargets.length === targets.size && linkedTargets.every(id => targets.has(id)), 'Apple 工程 target 关联不完整');
    const usedLists = new Set(), usedConfigs = new Set();
    const readConfigurations = object => {
        const listId = projectReference(object, 'buildConfigurationList'), list = lists.get(listId);
        assert(list && !usedLists.has(listId), 'Apple 工程配置列表缺失或被多个对象共享');
        usedLists.add(listId);
        const ids = projectReferences(list, 'buildConfigurations');
        const result = ids.map(id => {
            const config = configs.get(id);
            assert(config && !usedConfigs.has(id), 'Apple 工程构建配置缺失或被多个对象共享');
            usedConfigs.add(id);
            assert(!/\bbaseConfigurationReference\s*=/u.test(config.body), 'Apple 模板不能通过外部配置覆盖身份');
            const settings = [...config.body.matchAll(/^\t{3}buildSettings = \{\n([\s\S]*?)^\t{3}\};$/gmu)];
            assert(settings.length === 1, 'Apple 工程 buildSettings 布局已变化');
            assert(!/\bCODE_SIGN_ENTITLEMENTS\s*\[/u.test(settings[0][1]), 'Apple 模板包含条件 CODE_SIGN_ENTITLEMENTS 覆盖');
            if (includeDeploymentTargets) {
                const seenDeploymentSettings = new Set();
                for (const line of settings[0][1].split('\n')) {
                    assert(!/^\s*"?INFOPLIST_KEY_(?:MinimumOSVersion|LSMinimumSystemVersion)(?=[\s"\[=])/u.test(line),
                        'Apple 模板包含 Info.plist deployment target 覆盖');
                    if (/^\s*"?(?:SDKROOT|IPHONEOS_DEPLOYMENT_TARGET|MACOSX_DEPLOYMENT_TARGET)(?=[\s"\[=])/u.test(line)) {
                        const value = /^\t{4}(SDKROOT|IPHONEOS_DEPLOYMENT_TARGET|MACOSX_DEPLOYMENT_TARGET) = ([^;\n]+);$/u.exec(line);
                        assert(value && !seenDeploymentSettings.has(value[1]),
                            'Apple 模板包含不支持或重复的 deployment target 或 SDK 覆盖');
                        seenDeploymentSettings.add(value[1]);
                        if (value[1] !== 'SDKROOT') deploymentVersionParts(value[2]);
                    }
                }
            }
            return {...config, name: projectProperty(config, 'name'), settings: settings[0][1],
                settingsStart: config.bodyStart + settings[0].index + settings[0][0].indexOf('\n') + 1};
        });
        assert(result.length === 2 && new Set(result.map(config => config.name)).size === 2
            && result.every(config => ['Debug', 'Release'].includes(config.name)), 'Apple 模板必须包含唯一 Debug/Release 配置');
        return {listId, configurations: result};
    };
    const projectConfigs = readConfigurations(owner).configurations;
    const setting = (config, key, required = true) => {
        const matches = [...config.settings.matchAll(new RegExp(`^\\t{4}${key} = ([^;\\n]+);$`, 'gmu'))];
        assert(matches.length === 1 || (!required && matches.length === 0), `Apple 配置 ${config.id} 的 ${key} 缺失或重复`);
        return matches[0];
    };
    const expectedSDKs = platform === 'both' ? ['iphoneos', 'macosx'] : [platform === 'ios' ? 'iphoneos' : 'macosx'];
    const targetKinds = new Set();
    const result = [...targets.values()].map(target => {
        const productType = projectProperty(target, 'productType');
        assert(['com.apple.product-type.application', 'com.apple.product-type.app-extension'].includes(productType), 'Apple 模板包含不认识的 target 类型');
        const {listId, configurations} = readConfigurations(target);
        const values = configurations.map(config => {
            assert(!/\bPRODUCT_BUNDLE_IDENTIFIER\s*\[|\bINFOPLIST_KEY_CFBundleIdentifier\b/u.test(config.settings), 'Apple 模板包含条件或 Info.plist 身份覆盖');
            const match = setting(config, 'PRODUCT_BUNDLE_IDENTIFIER');
            const bundleId = match[1].replace(/^"([^"\\]*)"$/u, '$1');
            assert(BUNDLE_IDENTIFIER_PATTERN.test(bundleId), 'Apple 模板 bundle identifier 不是确定的字面值');
            const inherited = projectConfigs.find(item => item.name === config.name);
            const sdk = (setting(config, 'SDKROOT', false) ?? setting(inherited, 'SDKROOT'))[1];
            assert(expectedSDKs.includes(sdk), 'Apple target SDK 与请求的平台不符');
            assert(!/\bCODE_SIGN_ENTITLEMENTS\s*\[/u.test(config.settings), 'Apple 模板包含条件 CODE_SIGN_ENTITLEMENTS 覆盖');
            const entitlementsMatch = setting(config, 'CODE_SIGN_ENTITLEMENTS', false);
            const entitlements = entitlementsMatch ? entitlementsMatch[1].replace(/^"([^"\\]*)"$/u, '$1') : null;
            let deploymentTarget;
            if (includeDeploymentTargets) {
                const key = sdk === 'iphoneos' ? 'IPHONEOS_DEPLOYMENT_TARGET' : 'MACOSX_DEPLOYMENT_TARGET';
                const own = setting(config, key, false), source = own ? config : inherited;
                const version = (own ?? setting(inherited, key))[1];
                deploymentVersionParts(version);
                deploymentTarget = {setting: key, version, source: own ? 'target' : 'project', sourceConfigurationId: source.id};
            }
            return {id: config.id, name: config.name, bundleId, sdk, entitlements,
                settings: config.settings, settingsStart: config.settingsStart,
                inheritedSettings: inherited.settings,
                start: config.settingsStart + match.index + match[0].indexOf(' = ') + 3, length: match[1].length,
                ...(includeDeploymentTargets ? {deploymentTarget} : {})};
        });
        assert(values[0].sdk === values[1].sdk, 'Apple target 的 Debug/Release 平台混淆');
        const kind = `${productType}:${values[0].sdk}`;
        assert(!targetKinds.has(kind), 'Apple 模板包含重复的 App/Extension 平台 target');
        targetKinds.add(kind);
        return {id: target.id, name: projectProperty(target, 'name'), productType, configurationListId: listId, configurations: values};
    });
    assert(result.length === expectedSDKs.length * 2 && usedLists.size === lists.size && usedConfigs.size === configs.size,
        'Apple 模板 App/Extension 或配置关联不完整');
    return result;
}

function inferPlatformFromProject(project) {
    for (const candidate of ['both', 'ios', 'macos']) {
        try {
            safariTargetConfigurations(project, candidate);
            return candidate;
        } catch {
            // Try next platform shape
        }
    }
    throw new Error('无法从 Apple 工程解析目标平台（both/ios/macos）');
}

/** 最终工程读回：跨 App/Extension 及 Debug/Release 取最高安装要求，保留逐配置来源。 */
export function readSafariDeploymentRequirements(project, platform) {
    const minimumOS = {};
    const targets = safariTargetConfigurations(project, platform, true).map(target => ({
        id: target.id, name: target.name, productType: target.productType, configurationListId: target.configurationListId,
        configurations: target.configurations.map(config => {
            const os = config.sdk === 'iphoneos' ? 'ios' : 'macos';
            minimumOS[os] = maximumDeploymentVersion(minimumOS[os], config.deploymentTarget.version);
            return {id: config.id, name: config.name, sdk: config.sdk, ...config.deploymentTarget};
        }),
    }));
    return {minimumOS, targets};
}

/** Apple 单平台工具可能保留默认 App ID；仅修改实际 native target 所属配置的值。 */
export function applySafariBundleIdentifiers(project, bundleId, platform) {
    assert(typeof bundleId === 'string' && BUNDLE_IDENTIFIER_PATTERN.test(bundleId), '无效的 Safari bundle-id');
    const edits = safariTargetConfigurations(project, platform).flatMap(target => target.configurations.map(config =>
        ({...config, value: `${bundleId}${target.productType === 'com.apple.product-type.app-extension' ? '.Extension' : ''}`})));
    for (const edit of edits.sort((left, right) => right.start - left.start)) {
        project = project.slice(0, edit.start) + edit.value + project.slice(edit.start + edit.length);
    }
    verifySafariBundleIdentifiers(project, bundleId, platform);
    return project;
}

/** 在所有工程写入完成后重新读取实际配置，报告中不能以命令参数代替真实身份。 */
export function verifySafariBundleIdentifiers(project, bundleId, platform) {
    assert(typeof bundleId === 'string' && BUNDLE_IDENTIFIER_PATTERN.test(bundleId), '无效的 Safari bundle-id');
    return safariTargetConfigurations(project, platform).map(target => ({...target, configurations: target.configurations.map(config => {
        const expected = `${bundleId}${target.productType === 'com.apple.product-type.app-extension' ? '.Extension' : ''}`;
        assert(config.bundleId === expected, `Apple target ${target.name}/${config.name} 实际 bundle identifier 与请求不符`);
        return {id: config.id, name: config.name, bundleId: config.bundleId, sdk: config.sdk};
    })}));
}

/** 在全部 native target 配置写入确定的 MARKETING_VERSION 与 CURRENT_PROJECT_VERSION，并读回核验。 */
export function applySafariMarketingVersions(project, {marketingVersion, buildNumber, platform} = {}) {
    assert(typeof marketingVersion === 'string' && MARKETING_VERSION_PATTERN.test(marketingVersion),
        `无效的 Safari MARKETING_VERSION：${marketingVersion}`);
    const normalizedBuild = String(buildNumber ?? '');
    assert(BUILD_NUMBER_PATTERN.test(normalizedBuild), `无效的 Safari CURRENT_PROJECT_VERSION：${normalizedBuild}`);
    const resolvedPlatform = platform ?? inferPlatformFromProject(project);
    const targets = safariTargetConfigurations(project, resolvedPlatform);
    const replacements = [];

    for (const target of targets) {
        for (const config of target.configurations) {
            assert(!/\b(?:MARKETING_VERSION|CURRENT_PROJECT_VERSION)\s*\[|\bINFOPLIST_KEY_CFBundle(?:ShortVersionString|Version)\b/u.test(config.settings),
                `Apple 配置 ${config.id} 包含条件或 Info.plist 版本覆盖`);
            let updatedSettings = config.settings;
            for (const [key, value] of [['CURRENT_PROJECT_VERSION', normalizedBuild], ['MARKETING_VERSION', marketingVersion]]) {
                const pattern = new RegExp(`^\\t{4}${key} = [^;\\n]+;$`, 'gmu');
                const matches = [...updatedSettings.matchAll(pattern)];
                assert(matches.length <= 1, `Apple 配置 ${config.id} 的 ${key} 重复`);
                if (matches.length === 1) {
                    updatedSettings = updatedSettings.replace(pattern, `\t\t\t\t${key} = ${value};`);
                } else {
                    updatedSettings = `\t\t\t\t${key} = ${value};\n${updatedSettings}`;
                }
            }
            replacements.push({
                start: config.settingsStart,
                length: config.settings.length,
                value: updatedSettings,
            });
        }
    }

    let updated = project;
    for (const edit of replacements.sort((left, right) => right.start - left.start)) {
        updated = updated.slice(0, edit.start) + edit.value + updated.slice(edit.start + edit.length);
    }
    const verified = readSafariMarketingVersions(updated, resolvedPlatform);
    assert(verified.marketingVersion === marketingVersion && verified.buildNumber === normalizedBuild,
        'Safari 营销版本号或构建号写回校验失败');
    return updated;
}

/** 读回全部 native target 的 MARKETING_VERSION 与 CURRENT_PROJECT_VERSION，拒绝漂移或不一致。 */
export function readSafariMarketingVersions(project, platform) {
    const resolvedPlatform = platform ?? inferPlatformFromProject(project);
    const targets = safariTargetConfigurations(project, resolvedPlatform);
    const readValue = (settings, inherited, key) => {
        const own = [...settings.matchAll(new RegExp(`^\\t{4}${key} = ([^;\\n]+);$`, 'gmu'))];
        const base = [...inherited.matchAll(new RegExp(`^\\t{4}${key} = ([^;\\n]+);$`, 'gmu'))];
        assert(own.length <= 1 && base.length <= 1, `Apple 配置中 ${key} 重复`);
        const raw = own[0]?.[1] ?? base[0]?.[1];
        assert(typeof raw === 'string', `Apple 工程缺少 ${key}`);
        return raw.replace(/^"([^"\\]*)"$/u, '$1');
    };
    const marketingSet = new Set();
    const buildSet = new Set();
    const details = [];
    for (const target of targets) {
        for (const config of target.configurations) {
            const mv = readValue(config.settings, config.inheritedSettings, 'MARKETING_VERSION');
            const bn = readValue(config.settings, config.inheritedSettings, 'CURRENT_PROJECT_VERSION');
            assert(MARKETING_VERSION_PATTERN.test(mv), `无效的 MARKETING_VERSION：${mv}`);
            assert(BUILD_NUMBER_PATTERN.test(bn), `无效的 CURRENT_PROJECT_VERSION：${bn}`);
            marketingSet.add(mv);
            buildSet.add(bn);
            details.push({target: target.name, configuration: config.name, marketingVersion: mv, buildNumber: bn});
        }
    }
    assert(marketingSet.size === 1, `不同 Safari target 的 MARKETING_VERSION 不一致：${[...marketingSet].join(', ')}`);
    assert(buildSet.size === 1, `不同 Safari target 的 CURRENT_PROJECT_VERSION 不一致：${[...buildSet].join(', ')}`);
    return {
        marketingVersion: [...marketingSet][0],
        buildNumber: [...buildSet][0],
        configurations: details,
    };
}

async function templatePath(directory, relative, kind = 'file') {
    let cursor = directory;
    for (const segment of relative.split('/')) {
        cursor = path.join(cursor, segment);
        const info = await lstat(cursor);
        assert(!info.isSymbolicLink(), `Apple 容器模板不能包含符号链接：${relative}`);
    }
    const info = await lstat(cursor);
    assert(kind === 'directory' ? info.isDirectory() : info.isFile(), `Apple 容器模板布局已变化：${relative}`);
    return cursor;
}

/** Apple 双平台使用 Shared 分组，单平台使用 App 名分组；严格按请求的平台识别，不静默回退。 */
export async function locateSafariTemplate(project, platform) {
    assert(['both', 'ios', 'macos'].includes(platform), '未知 Apple 模板平台');
    const directory = path.dirname(project);
    const name = path.basename(project, '.xcodeproj');
    const app = platform === 'both' ? 'Shared (App)' : name;
    const extension = platform === 'both' ? 'Shared (Extension)' : `${name} Extension`;
    await templatePath(directory, app, 'directory');
    const extensionResources = await templatePath(directory, `${extension}/Resources`, 'directory');
    const iosInfo = platform === 'macos' ? null : `${platform === 'both' ? 'iOS (App)' : app}/Info.plist`;
    const info = iosInfo ?? `${app}/Info.plist`;
    const plist = await readFile(await templatePath(directory, info), 'utf8');
    assert(plist.includes('<key>SFSafariWebExtensionConverterVersion</key>')
        && (platform === 'macos' ? !plist.includes('<key>UIApplicationSceneManifest</key>') : plist.includes('<key>UIApplicationSceneManifest</key>')),
    `Apple 容器模板与 ${platform} 平台不匹配`);
    if (platform === 'both') {
        const macPlist = await readFile(await templatePath(directory, 'macOS (App)/Info.plist'), 'utf8');
        assert(macPlist.includes('<key>SFSafariWebExtensionConverterVersion</key>') && !macPlist.includes('<key>UIApplicationSceneManifest</key>'), 'Apple macOS 容器模板平台不匹配');
    }
    return {directory, app, extension, extensionResources, iosInfo, layout: platform === 'both' ? 'shared' : 'single-platform'};
}

/** iOS-only Apple 模板没有 Script.js；复用唯一 Style.css 的分组/资源锚点登记本地脚本，拒绝未知 pbxproj 布局。 */
export function addIOSGuideScriptReference(project) {
    const references = [...project.matchAll(/^([\t ]*)([A-F0-9]{24}) \/\* Style\.css \*\/ = \{isa = PBXFileReference; lastKnownFileType = text\.css; path = Style\.css; sourceTree = "<group>"; \};$/gmu)];
    assert(references.length === 1 && !project.includes('path = Script.js;'), 'Apple iOS-only Script.js 资源引用模板已变化');
    const styleRef = references[0][2];
    const builds = [...project.matchAll(new RegExp(`^([\\t ]*)([A-F0-9]{24}) /\\* Style\\.css in Resources \\*/ = \\{isa = PBXBuildFile; fileRef = ${styleRef} /\\* Style\\.css \\*/; \\};$`, 'gmu'))];
    assert(builds.length === 1, 'Apple iOS-only Style.css 构建引用模板已变化');
    const styleBuild = builds[0][2];
    const scriptRef = createHash('sha256').update(`FluentRead-guide-ref:${styleRef}`).digest('hex').slice(0, 24).toUpperCase();
    const scriptBuild = createHash('sha256').update(`FluentRead-guide-build:${styleBuild}`).digest('hex').slice(0, 24).toUpperCase();
    assert(!project.includes(scriptRef) && !project.includes(scriptBuild), 'Apple 工程资源 ID 冲突');
    const rules = [
        [references[0][0], line => line.replace(styleRef, scriptRef).replaceAll('Style.css', 'Script.js').replace('text.css', 'sourcecode.javascript')],
        [builds[0][0], line => line.replace(styleBuild, scriptBuild).replace(styleRef, scriptRef).replaceAll('Style.css', 'Script.js')],
    ];
    for (const [id, label, replacement] of [[styleRef, 'Style.css', scriptRef], [styleBuild, 'Style.css in Resources', scriptBuild]]) {
        const matches = [...project.matchAll(new RegExp(`^[\\t ]*${id} /\\* ${label.replaceAll('.', '\\.')} \\*/,?$`, 'gmu'))];
        assert(matches.length === 1, 'Apple iOS-only 分组/资源构建列表模板已变化');
        rules.push([matches[0][0], line => line.replace(id, replacement).replaceAll('Style.css', 'Script.js')]);
    }
    for (const [anchor, clone] of rules) project = project.replace(anchor, `${anchor}\n${clone(anchor)}`);
    return project;
}

/** 校验 Apple ITMS-91053 PrivacyInfo.xcprivacy XML 契约。 */
export function validatePrivacyManifestXml(xml) {
    assert(typeof xml === 'string' && xml.includes('<plist version="1.0">') && xml.includes('</plist>'),
        'PrivacyInfo.xcprivacy 必须是有效的 Apple XML property list');
    assert(/<key>NSPrivacyTracking<\/key>\s*<false\/>/u.test(xml),
        'PrivacyInfo.xcprivacy 必须显式声明 NSPrivacyTracking = false');
    assert(/<key>NSPrivacyTrackingDomains<\/key>\s*<array\/>/u.test(xml),
        'PrivacyInfo.xcprivacy 必须声明空 NSPrivacyTrackingDomains 数组');
    assert(/<key>NSPrivacyCollectedDataTypes<\/key>\s*(?:<array\/>|<array>[\s\S]*?<\/array>)/u.test(xml),
        'PrivacyInfo.xcprivacy 缺少 NSPrivacyCollectedDataTypes');
    assert(/<key>NSPrivacyAccessedAPITypes<\/key>\s*(?:<array\/>|<array>[\s\S]*?<\/array>)/u.test(xml),
        'PrivacyInfo.xcprivacy 缺少 NSPrivacyAccessedAPITypes');
    return true;
}

/** 在 pbxproj 中以确定性 24 位十六进制 SHA-256 ID 注册 PrivacyInfo.xcprivacy（兼容单平台与双平台）。 */
export function registerPrivacyManifestInPbxproj(project) {
    const references = [...project.matchAll(/^([\t ]*)([A-F0-9]{24}) \/\* Style\.css \*\/ = \{isa = PBXFileReference; lastKnownFileType = text\.css; path = Style\.css; sourceTree = "<group>"; \};$/gmu)];
    assert(references.length === 1, 'Apple PrivacyInfo.xcprivacy 注册锚点 Style.css 缺失或重复');
    const styleRef = references[0][2];
    const builds = [...project.matchAll(new RegExp(`^([\\t ]*)([A-F0-9]{24}) /\\* Style\\.css in Resources \\*/ = \\{isa = PBXBuildFile; fileRef = ${styleRef} /\\* Style\\.css \\*/; \\};$`, 'gmu'))];
    assert(builds.length >= 1, 'Apple PrivacyInfo.xcprivacy 缺少 Style.css in Resources 构建锚点');

    const privacyRef = createHash('sha256').update(`FluentRead-privacy-manifest-ref:${styleRef}`).digest('hex').slice(0, 24).toUpperCase();
    const buildEntries = builds.map(match => ({
        anchorLine: match[0],
        styleBuildId: match[2],
        privacyBuildId: createHash('sha256').update(`FluentRead-privacy-manifest-build:${match[2]}`).digest('hex').slice(0, 24).toUpperCase(),
    }));

    if (project.includes('path = PrivacyInfo.xcprivacy;')) {
        const refMatches = [...project.matchAll(new RegExp(
            `^[\\t ]*${privacyRef} /\\* PrivacyInfo\\.xcprivacy \\*/ = \\{isa = PBXFileReference; lastKnownFileType = text\\.xml; path = PrivacyInfo\\.xcprivacy; sourceTree = "<group>"; \\};$`,
            'gmu',
        ))];
        assert(refMatches.length === 1, '已存在的 PrivacyInfo.xcprivacy PBXFileReference 缺失、重复或 ID 与确定性契约不一致');
        const groupMatches = [...project.matchAll(new RegExp(
            `^[\\t ]*${privacyRef} /\\* PrivacyInfo\\.xcprivacy \\*/,?$`,
            'gmu',
        ))];
        assert(groupMatches.length === 1, '已存在的 PrivacyInfo.xcprivacy PBXGroup 子项缺失或重复');
        for (const entry of buildEntries) {
            const buildMatches = [...project.matchAll(new RegExp(
                `^[\\t ]*${entry.privacyBuildId} /\\* PrivacyInfo\\.xcprivacy in Resources \\*/ = \\{isa = PBXBuildFile; fileRef = ${privacyRef} /\\* PrivacyInfo\\.xcprivacy \\*/; \\};$`,
                'gmu',
            ))];
            assert(buildMatches.length === 1, '已存在的 PrivacyInfo.xcprivacy PBXBuildFile 缺失或重复');
            const phaseMatches = [...project.matchAll(new RegExp(
                `^[\\t ]*${entry.privacyBuildId} /\\* PrivacyInfo\\.xcprivacy in Resources \\*/,?$`,
                'gmu',
            ))];
            assert(phaseMatches.length === 1, '已存在的 PrivacyInfo.xcprivacy PBXResourcesBuildPhase 条目缺失或重复');
        }
        return {project, fileRefId: privacyRef, buildFileIds: buildEntries.map(e => e.privacyBuildId)};
    }

    assert(!project.includes(privacyRef), 'PrivacyInfo.xcprivacy PBXFileReference ID 冲突');
    for (const entry of buildEntries) {
        assert(!project.includes(entry.privacyBuildId), 'PrivacyInfo.xcprivacy PBXBuildFile ID 冲突');
    }

    let updated = project;
    const refAnchor = references[0][0];
    const privacyRefLine = refAnchor
        .replace(styleRef, privacyRef)
        .replaceAll('Style.css', 'PrivacyInfo.xcprivacy')
        .replace('text.css', 'text.xml');
    updated = updated.replace(refAnchor, `${refAnchor}\n${privacyRefLine}`);

    const groupMatches = [...updated.matchAll(new RegExp(`^[\\t ]*${styleRef} /\\* Style\\.css \\*/,?$`, 'gmu'))];
    assert(groupMatches.length === 1, 'Apple 分组列表中的 Style.css 锚点布局已变化');
    updated = updated.replace(
        groupMatches[0][0],
        `${groupMatches[0][0]}\n${groupMatches[0][0].replace(styleRef, privacyRef).replaceAll('Style.css', 'PrivacyInfo.xcprivacy')}`,
    );

    for (const entry of buildEntries) {
        const privacyBuildLine = entry.anchorLine
            .replace(entry.styleBuildId, entry.privacyBuildId)
            .replace(styleRef, privacyRef)
            .replaceAll('Style.css', 'PrivacyInfo.xcprivacy');
        updated = updated.replace(entry.anchorLine, `${entry.anchorLine}\n${privacyBuildLine}`);

        const phaseMatches = [...updated.matchAll(new RegExp(`^[\\t ]*${entry.styleBuildId} /\\* Style\\.css in Resources \\*/,?$`, 'gmu'))];
        assert(phaseMatches.length === 1, 'Apple Resources 构建阶段中的 Style.css 锚点布局已变化');
        updated = updated.replace(
            phaseMatches[0][0],
            `${phaseMatches[0][0]}\n${phaseMatches[0][0].replace(entry.styleBuildId, entry.privacyBuildId).replaceAll('Style.css', 'PrivacyInfo.xcprivacy')}`,
        );
    }

    return {project: updated, fileRefId: privacyRef, buildFileIds: buildEntries.map(e => e.privacyBuildId)};
}

async function pathEntryExists(targetPath) {
    try {
        await lstat(targetPath);
        return true;
    } catch (error) {
        if (error?.code === 'ENOENT') return false;
        throw error;
    }
}

/** 识别 .xcodeproj 内的旧版 project.pbxproj 或新版 project.xcproj，并拒绝符号链接。 */
export async function resolveXcodeProjectFile(xcodeproj) {
    const rootDir = path.dirname(xcodeproj);
    const projectName = path.basename(xcodeproj);
    const legacyRel = `${projectName}/project.pbxproj`;
    const modernRel = `${projectName}/project.xcproj`;
    if (await pathEntryExists(path.join(rootDir, legacyRel))) {
        const filePath = await templatePath(rootDir, legacyRel);
        return {format: 'pbxproj', filePath, contents: await readFile(filePath, 'utf8')};
    }
    if (await pathEntryExists(path.join(rootDir, modernRel))) {
        const filePath = await templatePath(rootDir, modernRel);
        return {format: 'xcproj', filePath, contents: await readFile(filePath, 'utf8')};
    }
    throw new Error(`Xcode 工程缺少 project.pbxproj 或 project.xcproj：${xcodeproj}`);
}

/** 复制 PrivacyInfo.xcprivacy 到容器资源目录并在 pbxproj（或新版文件夹同步 xcproj）登记，返回确定性摘要与引用 ID。 */
export async function applyPrivacyManifest(project, platform = 'both', {
    sourcePath = path.join(root, 'scripts/safari/container/PrivacyInfo.xcprivacy'),
} = {}) {
    const projectFile = await resolveXcodeProjectFile(project);
    if (projectFile.format === 'xcproj') {
        assert(platform === 'macos', '新版 XCProject 格式目前仅支持 --platform macos');
        readMacOSSafariXCProject(projectFile.contents);
    }
    const {directory, app} = await locateSafariTemplate(project, platform);
    const xml = await readFile(sourcePath, 'utf8');
    validatePrivacyManifestXml(xml);
    const relativePath = `${app}/Resources/PrivacyInfo.xcprivacy`;
    const targetPath = path.join(directory, relativePath);
    await mkdir(path.dirname(targetPath), {recursive: true});
    await writeFile(targetPath, xml);

    if (projectFile.format === 'xcproj') {
        return {
            sha256: createHash('sha256').update(xml).digest('hex'),
            relativePath,
            registration: 'xcproj-filesystem-sync',
            fileRefId: null,
            buildFileIds: [],
            platform,
        };
    }

    const registered = registerPrivacyManifestInPbxproj(projectFile.contents);
    await writeFile(projectFile.filePath, registered.project);

    return {
        sha256: createHash('sha256').update(xml).digest('hex'),
        relativePath,
        fileRefId: registered.fileRefId,
        buildFileIds: registered.buildFileIds,
        platform,
    };
}

async function resolveXcodeProjectPath(projectDir) {
    const resolved = path.resolve(projectDir);
    if (resolved.endsWith('.xcodeproj')) {
        const info = await lstat(resolved);
        assert(!info.isSymbolicLink() && info.isDirectory(), `无效的 .xcodeproj 路径：${resolved}`);
        return resolved;
    }
    const found = [];
    const visit = async (dir) => {
        for (const entry of await readdir(dir, {withFileTypes: true})) {
            assert(!entry.isSymbolicLink(), `Xcode 工程目录不得包含符号链接：${path.join(dir, entry.name)}`);
            if (!entry.isDirectory()) continue;
            const next = path.join(dir, entry.name);
            if (entry.name.endsWith('.xcodeproj')) found.push(next);
            else await visit(next);
        }
    };
    await visit(resolved);
    assert(found.length === 1, `预期在 ${resolved} 中找到唯一 .xcodeproj，实际找到 ${found.length} 个`);
    return found[0];
}

function parsePlistBooleans(xml) {
    assert(typeof xml === 'string', '无效的 entitlements plist 文件');
    const stripped = xml.replace(/<!--[\s\S]*?-->/gu, '');
    const hasDict = (stripped.includes('<dict>') && stripped.includes('</dict>')) || /<dict\s*\/>/u.test(stripped);
    assert(stripped.includes('<plist') && stripped.includes('</plist>') && hasDict, '无效的 entitlements plist 文件');
    const entries = new Map();
    const pattern = /<key>([^<]+)<\/key>\s*<(true|false)\s*\/>/gu;
    for (const match of stripped.matchAll(pattern)) {
        entries.set(match[1], match[2] === 'true');
    }
    const allKeys = [...stripped.matchAll(/<key>([^<]+)<\/key>/gu)].map(match => match[1]);
    return {entries, allKeys};
}

function readPlistStringValue(xml, key) {
    const stripped = xml.replace(/<!--[\s\S]*?-->/gu, '');
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const matches = [...stripped.matchAll(new RegExp(`<key>${escaped}<\\/key>\\s*<string>([^<]*)<\\/string>`, 'gu'))];
    assert(matches.length <= 1, `Info.plist 包含重复字符串键：${key}`);
    return matches[0]?.[1]?.trim() ?? null;
}

function readPlistBooleanValue(xml, key) {
    const stripped = xml.replace(/<!--[\s\S]*?-->/gu, '');
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const matches = [...stripped.matchAll(new RegExp(`<key>${escaped}<\\/key>\\s*<(true|false)\\s*\\/>`, 'gu'))];
    assert(matches.length <= 1, `Info.plist 包含重复布尔键：${key}`);
    return matches[0] ? matches[0][1] === 'true' : null;
}

function upsertPlistEntry(xml, key, valueXml) {
    assert(typeof xml === 'string' && /<\/dict>\s*<\/plist>\s*$/u.test(xml), `Info.plist 布局无法安全写入键：${key}`);
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const existingPattern = new RegExp(`<key>${escaped}<\\/key>\\s*(?:<string>[^<]*<\\/string>|<(?:true|false)\\s*\\/>)`, 'gu');
    const matches = [...xml.matchAll(existingPattern)];
    assert(matches.length <= 1, `Info.plist 包含重复键：${key}`);
    const replacement = `<key>${key}</key>\n\t${valueXml}`;
    if (matches.length === 1) {
        return xml.replace(existingPattern, replacement);
    }
    return xml.replace(/<\/dict>(\s*<\/plist>\s*)$/u, `\t${replacement}\n</dict>$1`);
}

function resolveAppInfoPlistPaths(template, platform) {
    return {
        macos: platform === 'ios' ? null : (platform === 'both' ? 'macOS (App)/Info.plist' : `${template.app}/Info.plist`),
        ios: template.iosInfo,
    };
}

/** 写入并读回验证 App Store 提交必需的 Info.plist 元数据（macOS 分类与出口合规加密声明）。 */
export async function applySafariAppStoreMetadata(project, platform = 'both', {
    category = DEFAULT_MACOS_APP_CATEGORY,
    usesNonExemptEncryption = false,
} = {}) {
    assert(['both', 'ios', 'macos'].includes(platform), '未知 Apple 模板平台');
    assert(typeof category === 'string' && MACOS_APP_CATEGORY_PATTERN.test(category),
        `无效的 macOS LSApplicationCategoryType：${category}`);
    assert(typeof usesNonExemptEncryption === 'boolean', 'ITSAppUsesNonExemptEncryption 必须为布尔值');
    const xcodeproj = await resolveXcodeProjectPath(project);
    const template = await locateSafariTemplate(xcodeproj, platform);
    const plistPaths = resolveAppInfoPlistPaths(template, platform);
    const encryptionXml = usesNonExemptEncryption ? '<true/>' : '<false/>';

    if (plistPaths.macos) {
        const abs = await templatePath(template.directory, plistPaths.macos);
        let xml = await readFile(abs, 'utf8');
        xml = upsertPlistEntry(xml, 'LSApplicationCategoryType', `<string>${category}</string>`);
        xml = upsertPlistEntry(xml, 'ITSAppUsesNonExemptEncryption', encryptionXml);
        await writeFile(abs, xml);
    }
    if (plistPaths.ios) {
        const abs = await templatePath(template.directory, plistPaths.ios);
        let xml = await readFile(abs, 'utf8');
        xml = upsertPlistEntry(xml, 'ITSAppUsesNonExemptEncryption', encryptionXml);
        await writeFile(abs, xml);
    }

    return verifySafariAppStoreMetadata(xcodeproj, platform, {
        expectedCategory: platform === 'ios' ? undefined : category,
        expectedUsesNonExemptEncryption: usesNonExemptEncryption,
        strict: true,
    });
}

/** 静态审计 macOS/iOS App Info.plist 的 App Store 分类与出口合规元数据。 */
export async function verifySafariAppStoreMetadata(project, platform = 'both', {
    expectedCategory,
    expectedUsesNonExemptEncryption,
    strict = true,
} = {}) {
    assert(['both', 'ios', 'macos'].includes(platform), '未知 Apple 模板平台');
    if (expectedCategory !== undefined) {
        assert(typeof expectedCategory === 'string' && MACOS_APP_CATEGORY_PATTERN.test(expectedCategory),
            `无效的预期 LSApplicationCategoryType：${expectedCategory}`);
    }
    const xcodeproj = await resolveXcodeProjectPath(project);
    const template = await locateSafariTemplate(xcodeproj, platform);
    const plistPaths = resolveAppInfoPlistPaths(template, platform);
    const issues = [];
    const files = [];
    let macosCategory = null;
    const encryptionValues = new Set();

    if (plistPaths.macos) {
        const abs = await templatePath(template.directory, plistPaths.macos);
        const xml = await readFile(abs, 'utf8');
        macosCategory = readPlistStringValue(xml, 'LSApplicationCategoryType');
        const encryption = readPlistBooleanValue(xml, 'ITSAppUsesNonExemptEncryption');
        if (!macosCategory || !MACOS_APP_CATEGORY_PATTERN.test(macosCategory)) {
            issues.push(`macOS Info.plist 缺少有效的 LSApplicationCategoryType（${plistPaths.macos}）`);
        } else if (expectedCategory !== undefined && macosCategory !== expectedCategory) {
            issues.push(`macOS LSApplicationCategoryType 不匹配：expected=${expectedCategory}, actual=${macosCategory}`);
        }
        if (encryption === null) {
            issues.push(`macOS Info.plist 缺少 ITSAppUsesNonExemptEncryption（${plistPaths.macos}）`);
        } else {
            encryptionValues.add(encryption);
            if (expectedUsesNonExemptEncryption !== undefined && encryption !== expectedUsesNonExemptEncryption) {
                issues.push(`macOS ITSAppUsesNonExemptEncryption 不匹配：expected=${expectedUsesNonExemptEncryption}, actual=${encryption}`);
            }
        }
        files.push({
            platform: 'macos',
            relativePath: plistPaths.macos,
            category: macosCategory,
            usesNonExemptEncryption: encryption,
            sha256: createHash('sha256').update(xml).digest('hex'),
        });
    }

    if (plistPaths.ios) {
        const abs = await templatePath(template.directory, plistPaths.ios);
        const xml = await readFile(abs, 'utf8');
        const encryption = readPlistBooleanValue(xml, 'ITSAppUsesNonExemptEncryption');
        if (encryption === null) {
            issues.push(`iOS Info.plist 缺少 ITSAppUsesNonExemptEncryption（${plistPaths.ios}）`);
        } else {
            encryptionValues.add(encryption);
            if (expectedUsesNonExemptEncryption !== undefined && encryption !== expectedUsesNonExemptEncryption) {
                issues.push(`iOS ITSAppUsesNonExemptEncryption 不匹配：expected=${expectedUsesNonExemptEncryption}, actual=${encryption}`);
            }
        }
        files.push({
            platform: 'ios',
            relativePath: plistPaths.ios,
            usesNonExemptEncryption: encryption,
            sha256: createHash('sha256').update(xml).digest('hex'),
        });
    }

    if (encryptionValues.size > 1) {
        issues.push('macOS 与 iOS Info.plist 的 ITSAppUsesNonExemptEncryption 声明不一致');
    }
    if (strict && issues.length > 0) {
        throw new Error(`Safari App Store 元数据校验失败：${issues.join('；')}`);
    }
    return {
        verified: issues.length === 0,
        platform,
        macosCategory,
        usesNonExemptEncryption: encryptionValues.size === 1 ? [...encryptionValues][0] : null,
        issues,
        files,
    };
}

function readPngDimensions(bytes) {
    assert(bytes.length >= 24
        && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
        && bytes.subarray(12, 16).toString('ascii') === 'IHDR',
    '品牌图标必须是有效的 PNG 文件');
    return {width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20)};
}

/** 用高清品牌图标替换容器模板默认缩略 Icon.png（若存在），确保 Retina 引导页清晰展示。 */
export async function syncSafariContainerIcon(project, platform = 'both', {
    sourcePath = path.join(root, 'assets/brand/icon-512.png'),
} = {}) {
    const xcodeproj = await resolveXcodeProjectPath(project);
    const template = await locateSafariTemplate(xcodeproj, platform);
    const relativePath = `${template.app}/Resources/Icon.png`;
    const targetPath = path.join(template.directory, relativePath);
    if (!await pathEntryExists(targetPath)) {
        return {updated: false, relativePath, reason: 'not-present'};
    }
    await templatePath(template.directory, relativePath);
    const bytes = await readFile(sourcePath);
    const {width, height} = readPngDimensions(bytes);
    assert(width >= 256 && height >= 256 && width === height, `Safari 容器品牌图标尺寸不足或非正方形：${width}x${height}`);
    await writeFile(targetPath, bytes);
    return {
        updated: true,
        relativePath,
        width,
        height,
        sha256: createHash('sha256').update(bytes).digest('hex'),
    };
}

/** 审计（并在 patch=true 时补齐并读回验证）Safari Xcode 工程中的 CODE_SIGN_ENTITLEMENTS。 */
export async function verifySafariEntitlements(projectDir, platform = 'both', {patch = false} = {}) {
    const xcodeproj = await resolveXcodeProjectPath(projectDir);
    const rootDir = path.dirname(xcodeproj);
    const projectFile = await resolveXcodeProjectFile(xcodeproj);
    let targets;
    if (projectFile.format === 'xcproj') {
        assert(platform === 'macos', '新版 XCProject 格式目前仅支持 --platform macos');
        targets = readMacOSSafariXCProject(projectFile.contents).entitlementTargets;
    } else {
        targets = safariTargetConfigurations(projectFile.contents, platform);
    }
    const checked = [];
    const patchedSet = new Set();

    for (const target of targets) {
        for (const config of target.configurations) {
            if (config.sdk === 'macosx') {
                assert(typeof config.entitlements === 'string' && config.entitlements.trim().length > 0,
                    `macOS target ${target.name}/${config.name} 缺少 CODE_SIGN_ENTITLEMENTS`);
            }
            if (!config.entitlements) continue;
            const rel = config.entitlements.replace(/\\/gu, '/');
            assert(!path.isAbsolute(rel) && !rel.split('/').includes('..'),
                `非法的 CODE_SIGN_ENTITLEMENTS 路径：${rel}`);
            const absPath = await templatePath(rootDir, rel);
            let xml = await readFile(absPath, 'utf8');
            let parsed = parsePlistBooleans(xml);

            for (const key of parsed.allKeys) {
                const isDangerous = DANGEROUS_ENTITLEMENTS.includes(key)
                    || DANGEROUS_ENTITLEMENT_PREFIXES.some(prefix => key.startsWith(prefix));
                if (isDangerous && parsed.entries.get(key) !== false) {
                    throw new Error(`检测到高风险 Safari entitlement（${rel}）：${key}`);
                }
            }

            let wasPatched = false;
            if (config.sdk === 'macosx') {
                const missingKeys = [];
                for (const requiredKey of ['com.apple.security.app-sandbox', 'com.apple.security.network.client']) {
                    if (parsed.entries.get(requiredKey) === false) {
                        throw new Error(`macOS entitlement ${requiredKey} 在 ${rel} 中被显式禁用`);
                    }
                    if (parsed.entries.get(requiredKey) !== true) {
                        missingKeys.push(requiredKey);
                    }
                }
                if (missingKeys.length > 0) {
                    assert(patch, `macOS entitlement 文件 ${rel} 缺少必需项：${missingKeys.join(', ')}`);
                    const insertion = missingKeys.map(key => `\t<key>${key}</key>\n\t<true/>\n`).join('');
                    if (/<dict\s*\/>\s*<\/plist>\s*$/u.test(xml)) {
                        xml = xml.replace(/<dict\s*\/>(\s*<\/plist>\s*)$/u, `<dict>\n${insertion}</dict>$1`);
                    } else if (/<\/dict>\s*<\/plist>\s*$/u.test(xml)) {
                        xml = xml.replace(/<\/dict>(\s*<\/plist>\s*)$/u, `${insertion}</dict>$1`);
                    } else {
                        throw new Error(`无法安全修补 entitlement 文件：${rel}`);
                    }
                    await writeFile(absPath, xml);
                    // 写后重新读回验证
                    xml = await readFile(absPath, 'utf8');
                    parsed = parsePlistBooleans(xml);
                    for (const requiredKey of ['com.apple.security.app-sandbox', 'com.apple.security.network.client']) {
                        assert(parsed.entries.get(requiredKey) === true,
                            `macOS entitlement 修补读回验证失败（${rel}）：${requiredKey}`);
                    }
                    wasPatched = true;
                    patchedSet.add(rel);
                }
            }

            checked.push({
                target: target.name,
                sdk: config.sdk,
                configuration: config.name,
                relativePath: rel,
                appSandbox: parsed.entries.get('com.apple.security.app-sandbox') ?? null,
                networkClient: parsed.entries.get('com.apple.security.network.client') ?? null,
                patched: wasPatched || patchedSet.has(rel),
                sha256: createHash('sha256').update(xml).digest('hex'),
            });
        }
    }

    if (platform !== 'ios') {
        assert(checked.some(item => item.sdk === 'macosx'), '未在 macOS 工程中发现已校验的 entitlements 文件');
    }

    return {verified: true, platform, files: checked};
}

/** 跨平台静态审计整个 Safari Xcode 工程（不依赖 Xcode 或 macOS，兼容 project.pbxproj 与新版 macOS project.xcproj）。 */
export async function verifySafariXcodeProject(projectDir, opts = {}) {
    const {
        platform,
        bundleId,
        marketingVersion,
        buildNumber,
        expectedExtensionDir,
        expectedBuildSha256,
        requireAppStoreMetadata = false,
        expectedCategory,
        expectedUsesNonExemptEncryption,
    } = opts;
    const xcodeproj = await resolveXcodeProjectPath(projectDir);
    const rootDir = path.dirname(xcodeproj);
    const projectFile = await resolveXcodeProjectFile(xcodeproj);
    const modern = projectFile.format === 'xcproj';
    const resolvedPlatform = modern ? (platform ?? 'macos') : (platform ?? inferPlatformFromProject(projectFile.contents));
    if (modern) {
        assert(resolvedPlatform === 'macos', '新版 XCProject 格式目前仅支持 --platform macos');
    }
    const template = await locateSafariTemplate(xcodeproj, resolvedPlatform);

    let resolvedBundleId;
    let targetBundleIdentifiers;
    let deployment;
    let versions;

    if (modern) {
        const parsed = readMacOSSafariXCProject(projectFile.contents);
        const appTarget = parsed.rawTargets.find(t => t.productType === 'com.apple.product-type.application');
        assert(appTarget, 'Apple 工程缺少 application target');
        resolvedBundleId = bundleId ?? appTarget.bundleId;
        targetBundleIdentifiers = verifyMacOSSafariXCProjectBundleIdentifiers(parsed, resolvedBundleId);
        deployment = {minimumOS: parsed.minimumOS, targets: parsed.targets};
        assert(Number(deployment.minimumOS.macos.split('.')[0]) >= SAFARI_DEPLOYMENT_MINIMUMS.MACOSX_DEPLOYMENT_TARGET,
            `Safari macOS deployment target 过低：${deployment.minimumOS.macos}`);
        versions = readMacOSSafariXCProjectMarketingVersions(parsed);
    } else {
        const pbxproj = projectFile.contents;
        // 1. Bundle IDs
        const allTargets = safariTargetConfigurations(pbxproj, resolvedPlatform);
        const appTarget = allTargets.find(t => t.productType === 'com.apple.product-type.application');
        assert(appTarget, 'Apple 工程缺少 application target');
        resolvedBundleId = bundleId ?? appTarget.configurations[0].bundleId;
        targetBundleIdentifiers = verifySafariBundleIdentifiers(pbxproj, resolvedBundleId, resolvedPlatform);

        // 2. Deployment targets
        deployment = readSafariDeploymentRequirements(pbxproj, resolvedPlatform);
        if (resolvedPlatform !== 'macos') {
            assert(Number(deployment.minimumOS.ios.split('.')[0]) >= SAFARI_DEPLOYMENT_MINIMUMS.IPHONEOS_DEPLOYMENT_TARGET,
                `Safari iOS deployment target 过低：${deployment.minimumOS.ios}`);
        }
        if (resolvedPlatform !== 'ios') {
            assert(Number(deployment.minimumOS.macos.split('.')[0]) >= SAFARI_DEPLOYMENT_MINIMUMS.MACOSX_DEPLOYMENT_TARGET,
                `Safari macOS deployment target 过低：${deployment.minimumOS.macos}`);
        }

        // 3. Marketing & build versions
        versions = readSafariMarketingVersions(pbxproj, resolvedPlatform);
    }

    if (marketingVersion !== undefined) {
        assert(versions.marketingVersion === marketingVersion,
            `Safari MARKETING_VERSION 不匹配：expected=${marketingVersion}, actual=${versions.marketingVersion}`);
    }
    if (buildNumber !== undefined) {
        assert(versions.buildNumber === String(buildNumber),
            `Safari CURRENT_PROJECT_VERSION 不匹配：expected=${buildNumber}, actual=${versions.buildNumber}`);
    }

    // 4. Embedded extension build & buildSha256
    const embeddedExtension = await verifySafariBuild(template.extensionResources);
    if (expectedBuildSha256) {
        assert(embeddedExtension.buildSha256 === expectedBuildSha256,
            `Safari 工程内嵌扩展构建哈希不匹配：expected=${expectedBuildSha256}, actual=${embeddedExtension.buildSha256}`);
    }
    if (expectedExtensionDir) {
        const expectedBuild = await verifySafariBuild(expectedExtensionDir);
        assert(embeddedExtension.buildSha256 === expectedBuild.buildSha256,
            `Safari 工程内嵌扩展与源目录 ${expectedExtensionDir} 不一致`);
    }

    // 5. Info.plist (iOS team placeholder + App Store metadata)
    if (template.iosInfo) {
        const iosPlist = await readFile(await templatePath(rootDir, template.iosInfo), 'utf8');
        assert(iosPlist.includes('<key>FluentReadDevelopmentTeam</key>') && iosPlist.includes('$(DEVELOPMENT_TEAM)'),
            `iOS Info.plist 缺少 FluentReadDevelopmentTeam 配置：${template.iosInfo}`);
    }
    const appStoreMetadata = await verifySafariAppStoreMetadata(xcodeproj, resolvedPlatform, {
        expectedCategory,
        expectedUsesNonExemptEncryption,
        strict: Boolean(requireAppStoreMetadata || expectedCategory !== undefined || expectedUsesNonExemptEncryption !== undefined),
    });

    // 6. Entitlements
    const entitlements = await verifySafariEntitlements(xcodeproj, resolvedPlatform, {patch: false});

    // 7. PrivacyInfo.xcprivacy file + project registration
    const privacyRelative = `${template.app}/Resources/PrivacyInfo.xcprivacy`;
    const privacyAbs = await templatePath(rootDir, privacyRelative);
    const privacyXml = await readFile(privacyAbs, 'utf8');
    validatePrivacyManifestXml(privacyXml);
    let privacyManifest;
    if (modern) {
        privacyManifest = {
            relativePath: privacyRelative,
            sha256: createHash('sha256').update(privacyXml).digest('hex'),
            registration: 'xcproj-filesystem-sync',
            fileRefId: null,
            buildFileIds: [],
        };
    } else {
        const pbxproj = projectFile.contents;
        assert(pbxproj.includes('path = PrivacyInfo.xcprivacy;') && pbxproj.includes('PrivacyInfo.xcprivacy in Resources'),
            'project.pbxproj 缺少 PrivacyInfo.xcprivacy 文件或 Resources 构建引用');
        const privacyRegistration = registerPrivacyManifestInPbxproj(pbxproj);
        privacyManifest = {
            relativePath: privacyRelative,
            sha256: createHash('sha256').update(privacyXml).digest('hex'),
            fileRefId: privacyRegistration.fileRefId,
            buildFileIds: privacyRegistration.buildFileIds,
        };
    }

    // 8. Container guide files
    const guideFiles = [
        `${template.app}/ViewController.swift`,
        `${template.app}/Resources/Base.lproj/Main.html`,
        `${template.app}/Resources/Style.css`,
        `${template.app}/Resources/Script.js`,
    ];
    for (const rel of guideFiles) {
        const content = await readFile(await templatePath(rootDir, rel), 'utf8');
        assert(!content.includes('__FLUENTREAD_EXTENSION_BUNDLE_ID__'), `容器引导文件残留未替换占位符：${rel}`);
    }
    const swiftSource = await readFile(await templatePath(rootDir, `${template.app}/ViewController.swift`), 'utf8');
    assert(swiftSource.includes(`"${resolvedBundleId}.Extension"`),
        'ViewController.swift 的 extensionBundleIdentifier 与工程 bundle ID 不一致');

    return {
        verified: true,
        project: xcodeproj,
        projectFormat: projectFile.format,
        platform: resolvedPlatform,
        bundleId: resolvedBundleId,
        marketingVersion: versions.marketingVersion,
        buildNumber: versions.buildNumber,
        minimumOS: deployment.minimumOS,
        minimumSafari: '26.0',
        extensionVersion: embeddedExtension.version,
        extensionBuildSha256: embeddedExtension.buildSha256,
        targetBundleIdentifiers,
        appStoreMetadata,
        entitlements,
        privacyManifest,
        containerGuideFiles: guideFiles,
        signed: false,
        notarized: false,
    };
}
