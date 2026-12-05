#!/usr/bin/env node

/**
 * Safari 交付边界：校验 WXT Safari 产物，检测本机 Apple 打包工具，生成不打开、不签名的 Xcode 包装，
 * 并支持跨平台工程静态审计（--verify-project）及本地 macOS 无签名 xcodebuild 验证（--build-unsigned）。
 * 通过真实路径与文件系统对象身份隔离输入和输出，不构建网页代码、不申请账号、不改写已有工程。实际安装、签名与 App Store 分发仍由维护者执行。
 */
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, realpathSync, statSync} from 'node:fs';
import {lstat, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
    BUNDLE_IDENTIFIER_PATTERN,
    DEFAULT_MACOS_APP_CATEGORY,
    SAFARI_LOCALIZED_DISPLAY_NAMES,
    addIOSGuideScriptReference,
    addIOSGuideScriptReferenceInXCProject,
    applyDeploymentTargets,
    applyPrivacyManifest,
    applySafariAppStoreMetadata,
    applySafariBundleIdentifiers,
    applySafariLocalizedDisplayNames,
    applySafariMarketingVersions,
    locateSafariTemplate,
    maximumDeploymentVersion,
    readMacOSSafariXCProject,
    readSafariDeploymentRequirements,
    readSafariXCProject,
    registerLocalizedInfoPlistInPbxproj,
    registerLocalizedInfoPlistInXCProject,
    registerPrivacyManifestInXCProject,
    resolveXcodeProjectFile,
    syncSafariContainerIcon,
    updateMacOSSafariXCProject,
    updateSafariXCProject,
    verifySafariAppStoreMetadata,
    verifySafariBuild,
    verifySafariBundleIdentifiers,
    verifySafariEntitlements,
    verifySafariLocalizedDisplayNames,
    verifySafariManifest,
    verifySafariXcodeProject,
} from './xcode-project.mjs';

export {
    DEFAULT_MACOS_APP_CATEGORY,
    SAFARI_LOCALIZED_DISPLAY_NAMES,
    addIOSGuideScriptReference,
    addIOSGuideScriptReferenceInXCProject,
    applyDeploymentTargets,
    applyPrivacyManifest,
    applySafariAppStoreMetadata,
    applySafariBundleIdentifiers,
    applySafariLocalizedDisplayNames,
    applySafariMarketingVersions,
    locateSafariTemplate,
    readMacOSSafariXCProject,
    readSafariDeploymentRequirements,
    readSafariXCProject,
    registerLocalizedInfoPlistInPbxproj,
    registerLocalizedInfoPlistInXCProject,
    registerPrivacyManifestInXCProject,
    resolveXcodeProjectFile,
    syncSafariContainerIcon,
    updateMacOSSafariXCProject,
    updateSafariXCProject,
    verifySafariAppStoreMetadata,
    verifySafariBuild,
    verifySafariBundleIdentifiers,
    verifySafariEntitlements,
    verifySafariLocalizedDisplayNames,
    verifySafariManifest,
    verifySafariXcodeProject,
};

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const toolNames = ['safari-web-extension-packager', 'safari-web-extension-converter'];

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

/** 使用 xcrun 查找新旧工具名，兼容仍只提供 converter 的 Xcode。 */
export function findPackager(run = spawnSync, env = process.env) {
    for (const name of toolNames) {
        const result = run('xcrun', ['--find', name], {encoding: 'utf8', env});
        if (result.status === 0 && result.stdout?.trim()) return {name, executable: result.stdout.trim()};
    }
    throw new Error('未找到 Safari packager/converter。请安装完整 Xcode 并设置 DEVELOPER_DIR，Command Line Tools 单独安装不含此工具。');
}

export function packagingArguments({extension, projectLocation, bundleId, platform}) {
    assert(typeof bundleId === 'string' && BUNDLE_IDENTIFIER_PATTERN.test(bundleId), '请用 --bundle-id 指定维护者自己的反向域名标识，例如 org.example.FluentRead');
    assert(['both', 'ios', 'macos'].includes(platform), '--platform 只能为 both、ios 或 macos');
    return [extension, '--project-location', projectLocation, '--app-name', 'FluentRead',
        '--bundle-identifier', bundleId, '--swift', '--copy-resources', '--no-open', '--no-prompt',
        ...(platform === 'both' ? [] : [`--${platform}-only`])];
}

/** realpath 在大小写不敏感卷上仍可能保留输入拼写；按 dev/ino 比较真实祖先，避免全局折叠大小写。 */
function hasAncestorIdentity(directory, identity) {
    for (let cursor = directory;; cursor = path.dirname(cursor)) {
        const info = statSync(cursor, {bigint: true});
        if (info.dev === identity.dev && info.ino === identity.ino) return true;
        if (path.dirname(cursor) === cursor) return false;
    }
}

/** 创建任何目录或调用 Apple 复制前，按真实路径及对象身份拒绝双向嵌套，保证输入产物树保持只读。 */
export function validatePackagingDirectories(extension, projectLocation) {
    const source = realpathSync(path.resolve(extension));
    const requestedTarget = path.resolve(projectLocation);
    let ancestor = requestedTarget;
    const suffix = [];
    for (;;) {
        try {lstatSync(ancestor);}
        catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            const parent = path.dirname(ancestor);
            assert(parent !== ancestor, '无法解析包装目录的已有祖先');
            suffix.unshift(path.basename(ancestor));
            ancestor = parent;
            continue;
        }
        break;
    }
    const canonicalAncestor = realpathSync(ancestor);
    const ancestorInfo = statSync(canonicalAncestor, {bigint: true});
    if (suffix.length) assert(ancestorInfo.isDirectory(), '包装目录的已有祖先必须为目录');
    const target = path.join(canonicalAncestor, ...suffix);
    const sourcePrefix = source.endsWith(path.sep) ? source : `${source}${path.sep}`;
    const targetPrefix = target.endsWith(path.sep) ? target : `${target}${path.sep}`;
    const sourceContainsTarget = hasAncestorIdentity(canonicalAncestor, statSync(source, {bigint: true}));
    const targetContainsSource = suffix.length === 0 && hasAncestorIdentity(source, ancestorInfo);
    assert(source !== target && !source.startsWith(targetPrefix) && !target.startsWith(sourcePrefix)
        && !sourceContainsTarget && !targetContainsSource,
        '源产物目录与包装目录不能相同或互相包含');
    assert(!existsSync(requestedTarget), `目标已存在，请保留现有工程并指定新的 --project-location：${requestedTarget}`);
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

/** 只覆盖新生成工程中已识别的 Apple 容器文件；所有预检通过后才复制。 */
export async function applyContainerGuide(project, bundleId, platform = 'both') {
    const {directory, app, iosInfo, layout} = await locateSafariTemplate(project, platform);
    const files = [
        ['ViewController.swift', `${app}/ViewController.swift`, 'class ViewController:'],
        ['Main.html', `${app}/Resources/Base.lproj/Main.html`, '<html'],
        ['Style.css', `${app}/Resources/Style.css`, ':root'],
        ['Script.js', `${app}/Resources/Script.js`, 'function show('],
    ];
    const replacements = [];
    for (const [source, relative, marker] of files) {
        const target = path.join(directory, relative);
        const targetInfo = await lstat(target).catch(error => {
            if (error.code === 'ENOENT') return null;
            throw error;
        });
        if (platform === 'ios' && source === 'Script.js' && targetInfo === null) {
            const projectFile = await resolveXcodeProjectFile(project);
            const projectRelative = `${path.basename(project)}/${path.basename(projectFile.filePath)}`;
            replacements.push({
                target: projectFile.filePath,
                relative: projectRelative,
                contents: projectFile.format === 'xcproj'
                    ? addIOSGuideScriptReferenceInXCProject(projectFile.contents)
                    : addIOSGuideScriptReference(projectFile.contents),
            });
        } else {
            await templatePath(directory, relative);
            assert((await readFile(target, 'utf8')).includes(marker), `Apple 容器模板布局已变化：${relative}`);
        }
        const contents = (await readFile(path.join(root, 'scripts/safari/container', source), 'utf8'))
            .replace('__FLUENTREAD_EXTENSION_BUNDLE_ID__', `${bundleId}.Extension`);
        replacements.push({target, contents, relative});
    }
    if (iosInfo) {
        const relative = iosInfo;
        const target = path.join(directory, relative);
        const plist = await readFile(target, 'utf8');
        assert(plist.includes('<key>SFSafariWebExtensionConverterVersion</key>') && plist.includes('<key>UIApplicationSceneManifest</key>')
            && !plist.includes('<key>FluentReadDevelopmentTeam</key>') && /<\/dict>\s*<\/plist>\s*$/u.test(plist), 'Apple iOS App Info.plist 模板布局已变化');
        const contents = plist.replace(/<\/dict>(\s*<\/plist>\s*)$/u, '\t<key>FluentReadDevelopmentTeam</key>\n\t<string>$(DEVELOPMENT_TEAM)</string>\n</dict>$1');
        replacements.push({target, contents, relative});
    }
    const hash = createHash('sha256');
    for (const {target, contents, relative} of replacements) {
        await writeFile(target, contents);
        hash.update(`${relative}\0${Buffer.byteLength(contents)}\0`);
        hash.update(contents);
    }
    return {sha256: hash.digest('hex'), files: replacements.map(file => file.relative), layout,
        locales: ['en', 'zh-Hans', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'ru'], iosSettingsMinimum: '26.2',
        iosSettingsPolicy: 'physical device with actual DEVELOPMENT_TEAM only; Simulator and no-team builds use manual steps; physical-device API not accepted yet'};
}

/** 本地 macOS 无签名 xcodebuild 编译校验，明确标注 signed: false, notarized: false。 */
export function buildSafariUnsigned(project, platform = 'both', run = spawnSync, env = process.env) {
    assert(process.platform === 'darwin' || run !== spawnSync, '无签名 xcodebuild 仅支持在安装 Xcode 的 macOS 上执行');
    assert(['both', 'macos', 'ios'].includes(platform), '--platform 只能为 both、macos 或 ios');
    const name = path.basename(project, '.xcodeproj');
    const targets = platform === 'both'
        ? [
            {platform: 'macos', scheme: `${name} (macOS)`, sdk: 'macosx'},
            {platform: 'ios', scheme: `${name} (iOS)`, sdk: 'iphonesimulator'},
        ]
        : [{platform, scheme: name, sdk: platform === 'macos' ? 'macosx' : 'iphonesimulator'}];
    const results = [];
    for (const item of targets) {
        const args = [
            '-project', project,
            '-scheme', item.scheme,
            '-sdk', item.sdk,
            '-configuration', 'Release',
            'CODE_SIGNING_ALLOWED=NO',
            'CODE_SIGNING_REQUIRED=NO',
            'build',
        ];
        const exec = run('xcodebuild', args, {encoding: 'utf8', env});
        assert(exec.status === 0, exec.stderr?.trim() || exec.error?.message || `xcodebuild 无签名构建失败（${item.scheme}）`);
        results.push({platform: item.platform, scheme: item.scheme, sdk: item.sdk, status: 'succeeded'});
    }
    return {signed: false, notarized: false, unsignedBuildVerified: true, targets: results};
}

function options(args) {
    const result = {
        extension: path.join(root, '.output/safari-mv2'),
        projectLocation: path.join(root, '.output/safari-xcode'),
        platform: 'both',
        buildNumber: '1',
        category: DEFAULT_MACOS_APP_CATEGORY,
        platformExplicit: false,
        buildNumberExplicit: false,
        categoryExplicit: false,
    };
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--') continue;
        if (['--check', '--verify', '--verify-project', '--build-unsigned', '--help'].includes(arg)) {
            const flag = arg.slice(2).replace(/-([a-z])/gu, (_, ch) => ch.toUpperCase());
            result[flag] = true;
            if (arg === '--verify-project' && args[index + 1] && !args[index + 1].startsWith('--')) {
                result.projectLocation = args[++index];
            }
        } else {
            const key = {
                '--extension': 'extension',
                '--project-location': 'projectLocation',
                '--bundle-id': 'bundleId',
                '--platform': 'platform',
                '--build-number': 'buildNumber',
                '--category': 'category',
            }[arg];
            assert(key && args[index + 1] && !args[index + 1].startsWith('--'), `未知参数或缺少值：${arg}`);
            result[key] = args[++index];
            if (key === 'platform') result.platformExplicit = true;
            if (key === 'buildNumber') result.buildNumberExplicit = true;
            if (key === 'category') result.categoryExplicit = true;
        }
    }
    result.extension = path.resolve(result.extension);
    result.projectLocation = path.resolve(result.projectLocation);
    return result;
}

async function findProjects(directory) {
    const projects = [];
    for (const entry of await readdir(directory, {withFileTypes: true})) {
        if (!entry.isDirectory()) continue;
        const absolute = path.join(directory, entry.name);
        if (entry.name.endsWith('.xcodeproj')) projects.push(absolute);
        else projects.push(...await findProjects(absolute));
    }
    return projects;
}

async function main() {
    const config = options(process.argv.slice(2));
    if (config.help) {
        console.log('Safari 本地交付（不签名、不发布）\n'
            + '  pnpm build:safari\n'
            + '  pnpm safari:verify [--extension DIR]\n'
            + '  pnpm safari:verify-project [PROJECT_DIR] [--platform both|macos|ios] [--bundle-id ID] [--build-number N] [--category public.app-category.productivity]\n'
            + '  pnpm safari:check\n'
            + '  pnpm safari:package --bundle-id org.example.FluentRead [--platform both|macos|ios] [--build-number 1] [--category public.app-category.productivity] [--build-unsigned] [--project-location NEW_DIR]');
        return;
    }
    if (config.verify) {
        console.log(JSON.stringify(await verifySafariBuild(config.extension), null, 2));
        return;
    }
    if (config.verifyProject) {
        const report = await verifySafariXcodeProject(config.projectLocation, {
            ...(config.platformExplicit ? {platform: config.platform} : {}),
            ...(config.bundleId ? {bundleId: config.bundleId} : {}),
            ...(config.buildNumberExplicit ? {buildNumber: config.buildNumber} : {}),
            ...(config.categoryExplicit ? {expectedCategory: config.category} : {}),
            requireAppStoreMetadata: true,
            requireLocalizedDisplayNames: true,
        });
        console.log(JSON.stringify(report, null, 2));
        return;
    }
    assert(process.platform === 'darwin', '生成 Safari Xcode 包装需要安装 Xcode 的 macOS；产物清单与工程审计可在其他系统用 safari:verify / safari:verify-project 检查');
    const packager = findPackager();
    if (config.check) {
        const xcode = spawnSync('xcrun', ['xcodebuild', '-version'], {encoding: 'utf8'});
        assert(xcode.status === 0, xcode.stderr || '无法读取 Xcode 版本');
        const sdks = Object.fromEntries(['macosx', 'iphoneos', 'iphonesimulator'].map(sdk => {
            const result = spawnSync('xcrun', ['--sdk', sdk, '--show-sdk-path'], {encoding: 'utf8'});
            return [sdk, {available: result.status === 0, path: result.status === 0 ? result.stdout.trim() : null}];
        }));
        console.log(JSON.stringify({packager, xcode: xcode.stdout.trim(), sdks,
            developerDir: process.env.DEVELOPER_DIR ?? null, deviceAcceptance: 'not-run'}, null, 2));
        return;
    }
    validatePackagingDirectories(config.extension, config.projectLocation);
    const build = await verifySafariBuild(config.extension);
    const args = packagingArguments(config);
    await mkdir(path.dirname(config.projectLocation), {recursive: true});
    const result = spawnSync(packager.executable, args, {stdio: 'inherit'});
    assert(result.status === 0, result.error?.message ?? 'Apple 打包工具未成功，保留部分输出以便检查；请使用新的目录重试');
    const projects = await findProjects(config.projectLocation);
    assert(projects.length > 0, 'Apple 工具未生成 Xcode 工程，请检查上方输出');
    const copiedExtensions = [];
    const containerGuides = [];
    const containerIcons = [];
    const appStoreMetadataReports = [];
    const localizedDisplayNamesReports = [];
    const privacyManifests = [];
    const entitlementsReports = [];
    const targetBundleIdentifiers = [];
    const targetDeploymentRequirements = [], minimumOS = {};
    const unsignedBuilds = [];
    for (const project of projects) {
        const template = await locateSafariTemplate(project, config.platform);
        const copied = await verifySafariBuild(template.extensionResources);
        assert(copied.buildSha256 === build.buildSha256, 'Apple 包装内的资源与已校验的 Safari 构建不一致');
        copiedExtensions.push(copied.extension);
        const projectFile = await resolveXcodeProjectFile(project);
        const modern = projectFile.format === 'xcproj';
        if (modern) {
            const updated = updateSafariXCProject(projectFile.contents, config.bundleId, {
                platform: config.platform,
                marketingVersion: build.version,
                buildNumber: config.buildNumber,
            });
            await writeFile(projectFile.filePath, updated.contents);
            const finalProject = await readFile(projectFile.filePath, 'utf8');
            assert(finalProject === updated.contents, 'XCProject 写回校验失败');
        } else {
            const deploymentProject = applyDeploymentTargets(projectFile.contents, config.platform);
            const bundledProject = applySafariBundleIdentifiers(deploymentProject, config.bundleId, config.platform);
            const versionedProject = applySafariMarketingVersions(bundledProject, {
                marketingVersion: build.version,
                buildNumber: config.buildNumber,
                platform: config.platform,
            });
            await writeFile(projectFile.filePath, versionedProject);
        }
        containerGuides.push(await applyContainerGuide(project, config.bundleId, config.platform));
        containerIcons.push(await syncSafariContainerIcon(project, config.platform));
        appStoreMetadataReports.push(await applySafariAppStoreMetadata(project, config.platform, {
            category: config.category,
            usesNonExemptEncryption: false,
        }));
        localizedDisplayNamesReports.push(await applySafariLocalizedDisplayNames(project, config.platform));
        privacyManifests.push(await applyPrivacyManifest(project, config.platform));
        entitlementsReports.push(await verifySafariEntitlements(project, config.platform, {patch: true}));
        const audited = await verifySafariXcodeProject(project, {
            platform: config.platform,
            bundleId: config.bundleId,
            marketingVersion: build.version,
            buildNumber: config.buildNumber,
            expectedBuildSha256: build.buildSha256,
            requireAppStoreMetadata: true,
            requireLocalizedDisplayNames: true,
            ...(config.platform === 'ios' ? {} : {expectedCategory: config.category}),
            expectedUsesNonExemptEncryption: false,
        });
        targetBundleIdentifiers.push({project, targets: audited.targetBundleIdentifiers});
        const finalSource = await readFile(projectFile.filePath, 'utf8');
        const deployment = modern
            ? (() => {
                const parsed = readSafariXCProject(finalSource, config.platform);
                return {minimumOS: parsed.minimumOS, targets: parsed.targets};
            })()
            : readSafariDeploymentRequirements(finalSource, config.platform);
        targetDeploymentRequirements.push({project, ...deployment});
        for (const [os, version] of Object.entries(deployment.minimumOS)) minimumOS[os] = maximumDeploymentVersion(minimumOS[os], version);
        if (config.buildUnsigned) {
            unsignedBuilds.push({project, ...buildSafariUnsigned(project, config.platform)});
        }
    }
    const report = {
        ...build,
        packager,
        projects,
        copiedExtensions,
        containerGuides,
        containerIcons,
        appStoreMetadataReports,
        localizedDisplayNamesReports,
        privacyManifests,
        entitlementsReports,
        targetBundleIdentifiers,
        targetDeploymentRequirements,
        bundleId: config.bundleId,
        category: config.platform === 'ios' ? null : config.category,
        marketingVersion: build.version,
        buildNumber: config.buildNumber,
        platform: config.platform,
        minimumOS,
        minimumSafari: '26.0',
        ...(config.buildUnsigned ? {unsignedBuilds} : {}),
        signed: false,
        notarized: false,
        installed: false,
    };
    await writeFile(path.join(config.projectLocation, 'fluentread-package-report.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        console.error(`[safari-package] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
