#!/usr/bin/env node
/**
 * @file scripts/release/check-ecosystem-matrix.mjs
 * 校验 scripts/release/ecosystem-compatibility.json 与仓库实际源码、清单、工具链和协议版本是否一致。
 * 覆盖全部 8 个分发目标、10 组共享协议/数据结构版本与工具链锁定基线；不构建产物、不执行签名或网络访问。
 */
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {validateZoteroUpdatesManifest} from './manifest.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const ZOTERO_DRIFT_PATHS = Object.freeze([
    'integrations/zotero',
    ':(exclude)integrations/zotero/updates.json',
    'src/core',
    'src/features/document-translation',
    'src/features/information-highlight',
    'src/platform',
    'src/providers/translation',
    'src/services/translation',
    'src/shared',
    'src/features/selection-translation/dictionary/archiveTypes.d.ts',
]);
export const REQUIRED_TARGETS = [
    'chrome',
    'edge',
    'firefox',
    'safari',
    'thunderbird',
    'userscript',
    'zotero',
    'obsidian',
];
export const REQUIRED_PROTOCOLS = [
    'credentials',
    'driveSync',
    'learningSync',
    'personalCorrections',
    'glossaryTransfer',
    'siteRulePack',
    'siteRuleManifest',
    'localTranslationSnapshot',
    'releaseManifest',
    'chatgptPlanBridge',
    'localCompanion',
    'bilingualArchiveManifest',
];
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const RELEASE_DOWNLOAD_TAG_PATTERN = /\/releases\/download\/(v[^/]+)\//u;

function defaultRunGit(args, {cwd}) {
    return spawnSync('git', args, {cwd, encoding: 'utf8', shell: false, timeout: 10_000});
}

export function detectZoteroDrift({
    root = ROOT,
    zoteroVersion,
    updatesDoc,
    addonId,
    runGit = defaultRunGit,
} = {}) {
    if (!zoteroVersion || !addonId || !updatesDoc?.addons?.[addonId]?.updates) return null;
    const entry = updatesDoc.addons[addonId].updates.find(item => item?.version === zoteroVersion);
    const tag = entry ? RELEASE_DOWNLOAD_TAG_PATTERN.exec(String(entry.update_link ?? ''))?.[1] : null;
    if (!tag) return null;
    const resolved = runGit(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`], {cwd: root});
    if (!resolved || resolved.error || resolved.status !== 0) return null;
    const diff = runGit(['diff', '--name-only', `${tag}..HEAD`, '--', ...ZOTERO_DRIFT_PATHS], {cwd: root});
    if (!diff || diff.error || diff.status !== 0) return null;
    const changedFiles = String(diff.stdout ?? '')
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(line => line.length > 0 && line !== 'integrations/zotero/updates.json');
    if (changedFiles.length === 0) return null;
    const sampleFiles = changedFiles.slice(0, 5);
    const message = `Zotero manifest.json#version is still ${zoteroVersion} (released at ${tag}), but ${changedFiles.length} Zotero/shared source file(s) changed since ${tag} (e.g. ${sampleFiles.slice(0, 3).join(', ')}). Bump integrations/zotero/manifest.json#version before releasing to publish a Zotero auto-update.`;
    return {
        tag,
        version: zoteroVersion,
        changedCount: changedFiles.length,
        sampleFiles,
        message,
    };
}

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function deriveChromeExtensionIdFromPublicKey(base64Key) {
    const digest = createHash('sha256').update(Buffer.from(base64Key, 'base64')).digest('hex').slice(0, 32);
    return [...digest].map(char => String.fromCharCode(97 + parseInt(char, 16))).join('');
}

async function readText(root, relativePath) {
    return readFile(path.join(root, relativePath), 'utf8');
}

async function readJson(root, relativePath) {
    return JSON.parse(await readText(root, relativePath));
}

function resolveVersionPointer(rootObjects, pointer) {
    assert(typeof pointer === 'string' && pointer.includes('#'), `Invalid versionSource pointer: ${pointer}`);
    const [file, field] = pointer.split('#');
    const obj = rootObjects.get(file);
    assert(obj && typeof obj[field] === 'string' && VERSION_PATTERN.test(obj[field]),
        `Unable to resolve numeric semver at ${pointer}`);
    return obj[field];
}

export function summarizeProtocols(protocols) {
    const summary = {};
    for (const key of REQUIRED_PROTOCOLS) {
        const entry = protocols[key];
        summary[key] = Array.isArray(entry.versions) ? [...entry.versions] : entry.version;
    }
    return summary;
}

export async function checkEcosystemMatrix({
    root = ROOT,
    matrixPath = 'scripts/release/ecosystem-compatibility.json',
    requireZoteroUpdates = false,
    checkZoteroDrift = true,
} = {}) {
    const matrixBytes = await readFile(path.join(root, matrixPath));
    const matrix = JSON.parse(matrixBytes.toString('utf8'));
    assert(matrix && matrix.schemaVersion === 1, 'ecosystem-compatibility.json must declare schemaVersion: 1');

    // 1. Toolchain verification
    const nvmrc = (await readText(root, '.nvmrc')).trim();
    const pkg = await readJson(root, 'package.json');
    assert(matrix.toolchain?.nvmrc === nvmrc,
        `Toolchain .nvmrc drift: matrix=${matrix.toolchain?.nvmrc}, actual=${nvmrc}`);
    assert(matrix.toolchain?.nodeEngine === pkg.engines?.node,
        `Toolchain engines.node drift: matrix=${matrix.toolchain?.nodeEngine}, actual=${pkg.engines?.node}`);
    assert(matrix.toolchain?.pnpmEngine === pkg.engines?.pnpm,
        `Toolchain engines.pnpm drift: matrix=${matrix.toolchain?.pnpmEngine}, actual=${pkg.engines?.pnpm}`);
    assert(typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith(matrix.toolchain?.packageManagerPrefix),
        `Toolchain packageManager drift: expected prefix ${matrix.toolchain?.packageManagerPrefix}, actual=${pkg.packageManager}`);
    assert(matrix.toolchain?.wxt === pkg.devDependencies?.wxt,
        `Toolchain wxt drift: matrix=${matrix.toolchain?.wxt}, actual=${pkg.devDependencies?.wxt}`);

    // 2. Target presence & schema verification
    assert(matrix.targets && typeof matrix.targets === 'object', 'ecosystem-compatibility.json missing targets');
    const actualTargetKeys = Object.keys(matrix.targets).sort();
    assert(JSON.stringify(actualTargetKeys) === JSON.stringify([...REQUIRED_TARGETS].sort()),
        `Target set mismatch: expected ${REQUIRED_TARGETS.join(', ')}`);
    for (const targetName of REQUIRED_TARGETS) {
        const entry = matrix.targets[targetName];
        assert(entry && typeof entry.versionSource === 'string' && typeof entry.identity === 'string'
            && typeof entry.onnxWasm === 'string' && typeof entry.store === 'string'
            && entry.ciSigning === 'unsigned' && entry.minHost && typeof entry.minHost === 'object',
        `Target ${targetName} is missing required compatibility metadata`);
    }

    // 3. Live source checks across all 8 targets
    const zoteroManifest = await readJson(root, 'integrations/zotero/manifest.json');
    const zoteroPackageSource = await readText(root, 'integrations/zotero/package.mjs');
    const zoteroViteConfigSource = await readText(root, 'integrations/zotero/vite.config.ts');
    const zoteroUpdatesSource = await readText(root, 'integrations/zotero/updates.json').catch(() => '');
    const obsidianManifest = await readJson(root, 'integrations/obsidian/manifest.json');
    const obsidianVersions = await readJson(root, 'integrations/obsidian/versions.json');
    const wxtHelpersSource = await readText(root, 'scripts/testing/wxt-manifest-helpers.ts');
    const googleDriveConstantsSource = await readText(root, 'src/platform/google-drive/constants.ts');
    const thunderbirdSource = await readText(root, 'scripts/thunderbird/package.mjs');
    const safariPackageSource = await readText(root, 'scripts/safari/package.mjs');
    const userscriptMetadataSource = await readText(root, 'userscript/metadata.ts');

    const versionSources = new Map([
        ['package.json', pkg],
        ['integrations/zotero/manifest.json', zoteroManifest],
        ['integrations/obsidian/manifest.json', obsidianManifest],
    ]);
    const resolvedVersions = {};
    for (const targetName of REQUIRED_TARGETS) {
        resolvedVersions[targetName] = resolveVersionPointer(versionSources, matrix.targets[targetName].versionSource);
    }

    // Chrome & Edge
    const chromeMinMatch = /minimum_chrome_version:\s*'([^']+)'/u.exec(wxtHelpersSource);
    assert(chromeMinMatch, 'wxt-manifest-helpers.ts missing minimum_chrome_version');
    assert(matrix.targets.chrome.minHost.chrome === chromeMinMatch[1],
        `Chrome minimum_chrome_version drift: matrix=${matrix.targets.chrome.minHost.chrome}, source=${chromeMinMatch[1]}`);
    assert(matrix.targets.edge.minHost.edge === chromeMinMatch[1],
        `Edge minimum_chrome_version drift: matrix=${matrix.targets.edge.minHost.edge}, source=${chromeMinMatch[1]}`);
    assert(matrix.targets.chrome.manifestVersion === 3 && matrix.targets.edge.manifestVersion === 3,
        'Chrome and Edge must declare manifestVersion: 3');

    const chromePubKeyMatch = /GOOGLE_DRIVE_EXTENSION_PUBLIC_KEY\s*=\s*'([^']+)'/u.exec(googleDriveConstantsSource);
    assert(chromePubKeyMatch, 'src/platform/google-drive/constants.ts missing GOOGLE_DRIVE_EXTENSION_PUBLIC_KEY');
    const derivedChromeId = deriveChromeExtensionIdFromPublicKey(chromePubKeyMatch[1]);
    assert(matrix.targets.chrome.identity === derivedChromeId,
        `Chrome identity drift: matrix=${matrix.targets.chrome.identity}, derived=${derivedChromeId}`);

    const onnxMatch = /browser === 'chrome' \|\| browser === 'edge' \? 'jspi' : 'asyncify'/u.test(wxtHelpersSource);
    assert(onnxMatch, 'wxt-manifest-helpers.ts resolveOnnxWasmVariant contract changed');
    assert(matrix.targets.chrome.onnxWasm === 'jspi' && matrix.targets.edge.onnxWasm === 'jspi'
        && matrix.targets.firefox.onnxWasm === 'asyncify' && matrix.targets.safari.onnxWasm === 'asyncify'
        && matrix.targets.thunderbird.onnxWasm === 'asyncify',
    'ONNX WASM variant mapping in matrix drifted from wxt-manifest-helpers.ts');

    // Firefox & Android readiness floor
    const geckoIdMatch = /gecko:\s*\{[\s\S]*?id:\s*'([^']+)'/u.exec(wxtHelpersSource);
    const geckoMinMatch = /gecko:\s*\{[\s\S]*?strict_min_version:\s*'([^']+)'/u.exec(wxtHelpersSource);
    const androidMinMatch = /export const FIREFOX_ANDROID_MIN_VERSION\s*=\s*'([^']+)'/u.exec(wxtHelpersSource);
    assert(geckoIdMatch && geckoMinMatch && androidMinMatch,
        'wxt-manifest-helpers.ts missing Firefox gecko id, strict_min_version, or FIREFOX_ANDROID_MIN_VERSION');
    assert(matrix.targets.firefox.identity === geckoIdMatch[1],
        `Firefox gecko id drift: matrix=${matrix.targets.firefox.identity}, source=${geckoIdMatch[1]}`);
    assert(matrix.targets.firefox.minHost.gecko === geckoMinMatch[1],
        `Firefox strict_min_version drift: matrix=${matrix.targets.firefox.minHost.gecko}, source=${geckoMinMatch[1]}`);
    assert(matrix.targets.firefox.minHost.geckoAndroidReadinessFloor === androidMinMatch[1],
        `Firefox Android readiness floor drift: matrix=${matrix.targets.firefox.minHost.geckoAndroidReadinessFloor}, source=${androidMinMatch[1]}`);
    const firefoxBlockMatch = /export function createFirefoxManifest[\s\S]*?\n\}/u.exec(wxtHelpersSource);
    assert(firefoxBlockMatch, 'createFirefoxManifest not found in wxt-manifest-helpers.ts');
    const declaresGeckoAndroid = /\bgecko_android\s*:/u.test(firefoxBlockMatch[0]);
    assert(matrix.targets.firefox.androidManifestDeclared === declaresGeckoAndroid,
        `Firefox androidManifestDeclared drift: matrix=${matrix.targets.firefox.androidManifestDeclared}, source=${declaresGeckoAndroid}`);

    // Thunderbird
    const tbIdMatch = /const thunderbirdId\s*=\s*'([^']+)'/u.exec(thunderbirdSource);
    assert(tbIdMatch && matrix.targets.thunderbird.identity === tbIdMatch[1],
        `Thunderbird id drift: matrix=${matrix.targets.thunderbird.identity}, source=${tbIdMatch?.[1]}`);
    assert(/delete\s+\w+\.gecko_android\b/u.test(thunderbirdSource)
        && /delete\s+gecko\.data_collection_permissions\b/u.test(thunderbirdSource),
    'scripts/thunderbird/package.mjs must explicitly strip gecko_android and data_collection_permissions');
    assert(matrix.targets.thunderbird.minHost.gecko === geckoMinMatch[1],
        `Thunderbird gecko minHost drift: matrix=${matrix.targets.thunderbird.minHost.gecko}, source=${geckoMinMatch[1]}`);

    // Safari
    const safariMinMatch = /safari:\s*\{\s*strict_min_version:\s*'([^']+)'\s*\}/u.exec(wxtHelpersSource);
    assert(safariMinMatch && matrix.targets.safari.minHost.safari === safariMinMatch[1],
        `Safari strict_min_version drift: matrix=${matrix.targets.safari.minHost.safari}, source=${safariMinMatch?.[1]}`);
    const safariCombinedSource = `${safariPackageSource}\n${await readText(root, 'scripts/safari/xcode-project.mjs').catch(() => '')}`;
    const iosDeployMatch = /IPHONEOS_DEPLOYMENT_TARGET:\s*(\d+)/u.exec(safariCombinedSource);
    const macDeployMatch = /MACOSX_DEPLOYMENT_TARGET:\s*(\d+)/u.exec(safariCombinedSource);
    assert(iosDeployMatch && macDeployMatch, 'Safari packaging helpers missing deployment target minimums');
    assert(matrix.targets.safari.minHost.ios === `${iosDeployMatch[1]}.0`,
        `Safari iOS deployment floor drift: matrix=${matrix.targets.safari.minHost.ios}, source=${iosDeployMatch[1]}.0`);
    assert(matrix.targets.safari.minHost.macos === `${macDeployMatch[1]}.0`,
        `Safari macOS deployment floor drift: matrix=${matrix.targets.safari.minHost.macos}, source=${macDeployMatch[1]}.0`);

    // Userscript (unified standalone)
    const userscriptNamespaceMatch = /@namespace\s+([^'"\s]+)/u.exec(userscriptMetadataSource);
    assert(userscriptNamespaceMatch, 'userscript/metadata.ts missing @namespace');
    assert(matrix.targets.userscript.identity === userscriptNamespaceMatch[1],
        `userscript identity drift: matrix=${matrix.targets.userscript.identity}, source=${userscriptNamespaceMatch[1]}`);
    assert(userscriptMetadataSource.includes('https://github.com/FluentRead/FluentRead'),
        'userscript/metadata.ts must reference FluentRead/FluentRead');

    // Zotero
    assert(matrix.targets.zotero.manifestVersion === zoteroManifest.manifest_version,
        `Zotero manifestVersion drift: matrix=${matrix.targets.zotero.manifestVersion}, manifest=${zoteroManifest.manifest_version}`);
    assert(matrix.targets.zotero.identity === zoteroManifest.applications?.zotero?.id,
        `Zotero id drift: matrix=${matrix.targets.zotero.identity}, manifest=${zoteroManifest.applications?.zotero?.id}`);
    assert(matrix.targets.zotero.minHost.zotero === zoteroManifest.applications?.zotero?.strict_min_version,
        `Zotero strict_min_version drift: matrix=${matrix.targets.zotero.minHost.zotero}, manifest=${zoteroManifest.applications?.zotero?.strict_min_version}`);
    assert(matrix.targets.zotero.minHost.zoteroMax === zoteroManifest.applications?.zotero?.strict_max_version,
        `Zotero strict_max_version drift: matrix=${matrix.targets.zotero.minHost.zoteroMax}, manifest=${zoteroManifest.applications?.zotero?.strict_max_version}`);
    assert(!JSON.stringify(zoteroManifest).includes('Bistutu/FluentRead')
        && !zoteroPackageSource.includes('Bistutu/FluentRead')
        && !zoteroViteConfigSource.includes('Bistutu/FluentRead')
        && !zoteroUpdatesSource.includes('Bistutu/FluentRead'),
    'Zotero manifest, packager, vite config or updates.json still references stale Bistutu/FluentRead URL');
    assert(zoteroUpdatesSource.trim().length > 0, 'integrations/zotero/updates.json is missing or empty');
    const zoteroUpdatesDoc = JSON.parse(zoteroUpdatesSource);
    validateZoteroUpdatesManifest(zoteroUpdatesDoc, {
        addonId: zoteroManifest.applications.zotero.id,
        expectedVersion: zoteroManifest.version,
        minVersion: zoteroManifest.applications.zotero.strict_min_version,
        maxVersion: zoteroManifest.applications.zotero.strict_max_version,
        repository: 'FluentRead/FluentRead',
        requireCurrentVersion: requireZoteroUpdates,
    });
    const zoteroUpdatesCount = zoteroUpdatesDoc.addons[zoteroManifest.applications.zotero.id].updates.length;
    const zoteroDriftWarning = checkZoteroDrift
        ? detectZoteroDrift({
            root,
            zoteroVersion: zoteroManifest.version,
            updatesDoc: zoteroUpdatesDoc,
            addonId: zoteroManifest.applications.zotero.id,
        })
        : null;

    // Obsidian
    assert(matrix.targets.obsidian.identity === obsidianManifest.id,
        `Obsidian id drift: matrix=${matrix.targets.obsidian.identity}, manifest=${obsidianManifest.id}`);
    assert(matrix.targets.obsidian.minHost.obsidian === obsidianManifest.minAppVersion,
        `Obsidian minAppVersion drift: matrix=${matrix.targets.obsidian.minHost.obsidian}, manifest=${obsidianManifest.minAppVersion}`);
    assert(obsidianVersions[obsidianManifest.version] === obsidianManifest.minAppVersion,
        `Obsidian versions.json drift: expected "${obsidianManifest.version}": "${obsidianManifest.minAppVersion}", actual=${JSON.stringify(obsidianVersions[obsidianManifest.version])}`);

    // 4. Shared protocol / schema version checks
    assert(matrix.protocols && typeof matrix.protocols === 'object', 'ecosystem-compatibility.json missing protocols');
    const actualProtocolKeys = Object.keys(matrix.protocols).sort();
    assert(JSON.stringify(actualProtocolKeys) === JSON.stringify([...REQUIRED_PROTOCOLS].sort()),
        `Protocol set mismatch: expected ${REQUIRED_PROTOCOLS.join(', ')}`);

    const protocolChecks = [
        ['credentials', async (entry) => {
            const src = await readText(root, entry.source);
            const match = /export const CREDENTIALS_SCHEMA_VERSION\s*=\s*(\d+)/u.exec(src);
            assert(match && Number(match[1]) === entry.version,
                `Protocol credentials version drift: matrix=${entry.version}, source=${match?.[1]}`);
        }],
        ['driveSync', async (entry) => {
            const src = await readText(root, entry.source);
            assert(src.includes(`format: '${entry.format}'`), `Protocol driveSync format drift: ${entry.format}`);
            const escapedFormat = entry.format.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
            const matches = [...src.matchAll(new RegExp(`format:\\s*'${escapedFormat}',\\s*version:\\s*(\\d+)\\b`, 'gu'))];
            const actualVersions = [...new Set(matches.map(m => Number(m[1])))].sort((a, b) => a - b);
            const expectedVersions = [...new Set(entry.versions)].sort((a, b) => a - b);
            assert(JSON.stringify(actualVersions) === JSON.stringify(expectedVersions),
                `Protocol driveSync versions drift: matrix=${JSON.stringify(expectedVersions)}, source=${JSON.stringify(actualVersions)}`);
        }],
        ['learningSync', async (entry) => {
            const src = await readText(root, entry.source);
            const fmtMatch = /export const LEARNING_SYNC_FORMAT\s*=\s*'([^']+)'/u.exec(src);
            const verMatch = /export const LEARNING_SYNC_VERSION\s*=\s*(\d+)/u.exec(src);
            assert(fmtMatch?.[1] === entry.format && Number(verMatch?.[1]) === entry.version,
                `Protocol learningSync drift: matrix=${entry.format}@${entry.version}, source=${fmtMatch?.[1]}@${verMatch?.[1]}`);
        }],
        ['personalCorrections', async (entry) => {
            const src = await readText(root, entry.source);
            const match = /emptyCorrectionState\(\)[^{]*\{\s*return\s*\{\s*version:\s*(\d+)/u.exec(src);
            assert(match && Number(match[1]) === entry.version,
                `Protocol personalCorrections drift: matrix=${entry.version}, source=${match?.[1]}`);
        }],
        ['glossaryTransfer', async (entry) => {
            const src = await readText(root, entry.source);
            const match = /JSON\.stringify\(\{\s*version:\s*(\d+),\s*library\s*\}/u.exec(src);
            assert(match && Number(match[1]) === entry.version,
                `Protocol glossaryTransfer drift: matrix=${entry.version}, source=${match?.[1]}`);
        }],
        ['siteRulePack', async (entry) => {
            const src = await readText(root, entry.source);
            const match = /export interface SiteRulePack\s*\{[\s\S]*?\bversion:\s*(\d+);/u.exec(src);
            assert(match && Number(match[1]) === entry.version,
                `Protocol siteRulePack drift: matrix=${entry.version}, source=${match?.[1]}`);
        }],
        ['siteRuleManifest', async (entry) => {
            const src = await readText(root, entry.source);
            const match = /export const SITE_RULE_MANIFEST_FORMAT\s*=\s*(\d+)/u.exec(src);
            assert(match && Number(match[1]) === entry.version,
                `Protocol siteRuleManifest drift: matrix=${entry.version}, source=${match?.[1]}`);
        }],
        ['localTranslationSnapshot', async (entry) => {
            const src = await readText(root, entry.source);
            const match = /return\s*\{\s*version:\s*(\d+),\s*tasks\s*\}/u.exec(src);
            assert(match && Number(match[1]) === entry.version,
                `Protocol localTranslationSnapshot drift: matrix=${entry.version}, source=${match?.[1]}`);
        }],
        ['releaseManifest', async (entry) => {
            const src = await readText(root, entry.source);
            const match = /const manifest\s*=\s*\{\s*schemaVersion:\s*(\d+),/u.exec(src);
            assert(match && Number(match[1]) === entry.version,
                `Protocol releaseManifest drift: matrix=${entry.version}, source=${match?.[1]}`);
        }],
        ['chatgptPlanBridge', async (entry) => {
            const src = await readText(root, entry.source);
            const match = new RegExp(`name:\\s*'${entry.name}',\\s*version:\\s*(\\d+)`, 'u').exec(src);
            assert(match && Number(match[1]) === entry.version,
                `Protocol chatgptPlanBridge drift: matrix=${entry.name}@${entry.version}, source=${match?.[1]}`);
        }],
        ['localCompanion', async (entry) => {
            const src = await readText(root, entry.source);
            const nameMatch = /export const LOCAL_COMPANION_PROTOCOL_NAME\s*=\s*'([^']+)'/u.exec(src);
            const verMatch = /export const LOCAL_COMPANION_SCHEMA_VERSION\s*=\s*(\d+)/u.exec(src);
            const protoVerMatch = /export const LOCAL_COMPANION_PROTOCOL_VERSION\s*=\s*'([^']+)'/u.exec(src);
            assert(nameMatch?.[1] === entry.name
                && Number(verMatch?.[1]) === entry.version
                && protoVerMatch?.[1] === entry.protocolVersion,
            `Protocol localCompanion drift: matrix=${entry.name}@${entry.version}/${entry.protocolVersion}, source=${nameMatch?.[1]}@${verMatch?.[1]}/${protoVerMatch?.[1]}`);
        }],
        ['bilingualArchiveManifest', async (entry) => {
            const src = await readText(root, entry.source);
            const match = /export const BILINGUAL_ARCHIVE_MANIFEST_VERSION\s*=\s*(\d+)/u.exec(src);
            assert(match && Number(match[1]) === entry.version,
                `Protocol bilingualArchiveManifest drift: matrix=${entry.version}, source=${match?.[1]}`);
        }],
    ];

    for (const [name, verifyFn] of protocolChecks) {
        await verifyFn(matrix.protocols[name]);
    }

    return {
        ok: true,
        schemaVersion: matrix.schemaVersion,
        compatibilityMatrixSha256: sha256(matrixBytes),
        toolchain: matrix.toolchain,
        protocols: summarizeProtocols(matrix.protocols),
        targetCount: REQUIRED_TARGETS.length,
        versions: resolvedVersions,
        zoteroUpdatesCount,
        ...(zoteroDriftWarning ? {zoteroDriftWarning} : {}),
    };
}

async function main() {
    const args = process.argv.slice(2);
    let root = ROOT;
    let requireZoteroUpdates = false;
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--root') {
            const value = args[++index];
            assert(value && !value.startsWith('--'), 'Usage: node scripts/release/check-ecosystem-matrix.mjs [--root DIR] [--require-zotero-updates]');
            root = path.resolve(value);
        } else if (arg === '--require-zotero-updates') {
            requireZoteroUpdates = true;
        } else {
            throw new Error('Usage: node scripts/release/check-ecosystem-matrix.mjs [--root DIR] [--require-zotero-updates]');
        }
    }
    const result = await checkEcosystemMatrix({root, requireZoteroUpdates});
    if (result.zoteroDriftWarning) {
        const safeMessage = result.zoteroDriftWarning.message.replace(/\r?\n/gu, ' ');
        if (process.env.GITHUB_ACTIONS === 'true') {
            console.error(`::warning title=Zotero version drift::${safeMessage}`);
        } else {
            console.warn(`[ecosystem-matrix] Warning: ${safeMessage}`);
        }
    }
    console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => {
        console.error(`[ecosystem-matrix] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
