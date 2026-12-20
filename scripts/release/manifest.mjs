#!/usr/bin/env node
/** 汇总已验证的各端安装包；校验版本、目标完整性与字节摘要，不构建或发布。 */
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {appendFile, lstat, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {checkEcosystemMatrix} from './check-ecosystem-matrix.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const EXPECTED_TARGETS = ['chrome', 'edge', 'firefox', 'thunderbird', 'zotero', 'obsidian', 'userscript', 'safari'];
export const ZOTERO_UPDATES_RELATIVE_PATH = 'integrations/zotero/updates.json';
export const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
export const RELEASE_TAG = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-(preview|alpha|beta|rc)\.([1-9]\d*))?$/u;
const VERSION = VERSION_PATTERN;
const BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const ZOTERO_UPDATE_HASH = /^sha256:([a-f0-9]{64})$/u;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function assert(condition, message) {if (!condition) throw new Error(message);}
const json = async filename => JSON.parse(await readFile(filename, 'utf8'));

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function validateZoteroUpdatesManifest(updatesDoc, {
    addonId,
    expectedVersion,
    minVersion,
    maxVersion,
    repository = 'FluentRead/FluentRead',
    requireCurrentVersion = false,
    allowPrerelease = false,
} = {}) {
    assert(typeof addonId === 'string' && addonId.trim().length > 0, 'Zotero updates validation requires addonId');
    assert(REPOSITORY.test(repository), `Invalid repository for Zotero updates validation: ${repository}`);
    assert(updatesDoc && typeof updatesDoc === 'object' && !Array.isArray(updatesDoc),
        'Zotero updates.json must be a JSON object');
    assert(!JSON.stringify(updatesDoc).includes('Bistutu/FluentRead'),
        'Zotero updates.json still references stale Bistutu/FluentRead URL');
    const addons = updatesDoc.addons;
    assert(addons && typeof addons === 'object' && !Array.isArray(addons),
        'Zotero updates.json must declare an addons object');
    const addonKeys = Object.keys(addons);
    assert(addonKeys.length === 1 && addonKeys[0] === addonId,
        `Zotero updates.json addons keys must match [${addonId}], got ${JSON.stringify(addonKeys)}`);
    const entryBlock = addons[addonId];
    assert(entryBlock && typeof entryBlock === 'object' && Array.isArray(entryBlock.updates),
        `Zotero updates.json missing updates array for ${addonId}`);

    const updates = entryBlock.updates;
    const tagPattern = allowPrerelease
        ? 'v(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-(?:preview|alpha|beta|rc)\\.[1-9]\\d*)?'
        : 'v(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)';
    const linkPattern = new RegExp(
        `^https://github\\.com/${escapeRegExp(repository)}/releases/download/${tagPattern}/[A-Za-z0-9][A-Za-z0-9._-]*\\.xpi$`,
        'u',
    );
    const seenVersions = new Set();
    for (const item of updates) {
        assert(item && typeof item === 'object' && !Array.isArray(item),
            'Zotero updates.json entry must be an object');
        assert(typeof item.version === 'string' && VERSION.test(item.version),
            `Zotero updates.json entry has invalid version: ${JSON.stringify(item.version)}`);
        assert(!seenVersions.has(item.version),
            `Zotero updates.json contains duplicate version entry: ${item.version}`);
        seenVersions.add(item.version);
        assert(typeof item.update_link === 'string' && linkPattern.test(item.update_link),
            `Zotero updates.json entry ${item.version} has invalid update_link: ${JSON.stringify(item.update_link)}`);
        assert(typeof item.update_hash === 'string' && ZOTERO_UPDATE_HASH.test(item.update_hash),
            `Zotero updates.json entry ${item.version} has invalid update_hash: ${JSON.stringify(item.update_hash)}`);
        const zoteroApp = item.applications?.zotero;
        assert(zoteroApp && typeof zoteroApp === 'object'
            && typeof zoteroApp.strict_min_version === 'string' && zoteroApp.strict_min_version.trim().length > 0
            && typeof zoteroApp.strict_max_version === 'string' && zoteroApp.strict_max_version.trim().length > 0,
        `Zotero updates.json entry ${item.version} missing applications.zotero strict_min_version/strict_max_version`);
    }

    if (requireCurrentVersion || expectedVersion !== undefined) {
        assert(typeof expectedVersion === 'string' && VERSION.test(expectedVersion),
            'Zotero updates validation requires numeric semver expectedVersion');
        const current = updates.find(item => item.version === expectedVersion);
        if (requireCurrentVersion) {
            assert(current,
                `Zotero updates.json missing entry for current manifest version ${expectedVersion}`);
        }
        if (current) {
            if (minVersion !== undefined) {
                assert(current.applications.zotero.strict_min_version === minVersion,
                    `Zotero updates.json strict_min_version drift for ${expectedVersion}: expected ${minVersion}, actual ${current.applications.zotero.strict_min_version}`);
            }
            if (maxVersion !== undefined) {
                assert(current.applications.zotero.strict_max_version === maxVersion,
                    `Zotero updates.json strict_max_version drift for ${expectedVersion}: expected ${maxVersion}, actual ${current.applications.zotero.strict_max_version}`);
            }
        }
    }
    return updatesDoc;
}

export function buildZoteroUpdatesManifest({
    existing,
    addonId,
    version,
    minVersion,
    maxVersion,
    repository,
    tag,
    fileName,
    sha256: xpiSha256,
}) {
    assert(typeof addonId === 'string' && addonId.trim().length > 0, 'Zotero updates builder requires addonId');
    assert(typeof version === 'string' && VERSION.test(version), `Invalid Zotero version: ${version}`);
    assert(typeof minVersion === 'string' && minVersion.trim().length > 0, 'Zotero updates builder requires minVersion');
    assert(typeof maxVersion === 'string' && maxVersion.trim().length > 0, 'Zotero updates builder requires maxVersion');
    assert(typeof repository === 'string' && REPOSITORY.test(repository), `Invalid release repository: ${repository}`);
    const parsedTag = parseReleaseTag(tag);
    assert(Boolean(parsedTag), `Invalid release tag: ${tag}`);
    assert(typeof fileName === 'string' && BASENAME.test(fileName) && fileName.endsWith('.xpi'),
        `Invalid Zotero XPI asset filename: ${fileName}`);
    assert(typeof xpiSha256 === 'string' && SHA256_HEX.test(xpiSha256), `Invalid Zotero XPI sha256: ${xpiSha256}`);

    let previousUpdates = [];
    if (existing !== undefined) {
        validateZoteroUpdatesManifest(existing, {addonId, repository, requireCurrentVersion: false});
        previousUpdates = existing.addons[addonId].updates.filter(item => item.version !== version);
    }

    const nextEntry = {
        version,
        update_link: `https://github.com/${repository}/releases/download/${tag}/${fileName}`,
        update_hash: `sha256:${xpiSha256}`,
        applications: {
            zotero: {
                strict_min_version: minVersion,
                strict_max_version: maxVersion,
            },
        },
    };
    const nextDoc = {
        addons: {
            [addonId]: {
                updates: [...previousUpdates, nextEntry],
            },
        },
    };
    return validateZoteroUpdatesManifest(nextDoc, {
        addonId,
        expectedVersion: version,
        minVersion,
        maxVersion,
        repository,
        requireCurrentVersion: true,
        allowPrerelease: parsedTag.prerelease,
    });
}

export async function verifyZoteroUpdatesAgainstRelease({
    root = ROOT,
    updatesPath,
    releaseManifestPath,
} = {}) {
    assert(typeof updatesPath === 'string' && updatesPath.length > 0, 'Missing Zotero updates file path');
    const zoteroManifest = await json(path.join(root, 'integrations/zotero/manifest.json'));
    const zoteroApp = zoteroManifest.applications?.zotero;
    assert(zoteroApp?.id && zoteroApp?.strict_min_version && zoteroApp?.strict_max_version,
        'integrations/zotero/manifest.json missing applications.zotero metadata');
    const updatesDoc = await json(path.resolve(root, updatesPath));
    let repository = 'FluentRead/FluentRead';
    let releaseManifest;
    if (releaseManifestPath) {
        releaseManifest = await json(path.resolve(root, releaseManifestPath));
        assert(typeof releaseManifest.repository === 'string' && REPOSITORY.test(releaseManifest.repository),
            'Release manifest missing valid repository');
        repository = releaseManifest.repository;
    }
    validateZoteroUpdatesManifest(updatesDoc, {
        addonId: zoteroApp.id,
        expectedVersion: zoteroManifest.version,
        minVersion: zoteroApp.strict_min_version,
        maxVersion: zoteroApp.strict_max_version,
        repository,
        requireCurrentVersion: true,
        allowPrerelease: Boolean(releaseManifest?.prerelease),
    });
    if (releaseManifest) {
        const zoteroAsset = (releaseManifest.assets ?? []).find(asset => asset.target === 'zotero');
        assert(zoteroAsset, 'Release manifest missing zotero asset');
        assert(zoteroAsset.version === zoteroManifest.version,
            `Release manifest zotero version ${zoteroAsset.version} does not match integrations/zotero/manifest.json (${zoteroManifest.version})`);
        const entry = updatesDoc.addons[zoteroApp.id].updates.find(item => item.version === zoteroAsset.version);
        const expectedLink = `https://github.com/${releaseManifest.repository}/releases/download/${releaseManifest.tag}/${zoteroAsset.fileName ?? zoteroAsset.name}`;
        assert(entry?.update_link === expectedLink,
            `Zotero updates.json update_link mismatch: expected ${expectedLink}, actual ${entry?.update_link}`);
        assert(entry?.update_hash === `sha256:${zoteroAsset.sha256}`,
            `Zotero updates.json update_hash mismatch for ${zoteroAsset.version}`);
    }
    return updatesDoc;
}

export function parseReleaseTag(tag) {
    if (typeof tag !== 'string') return null;
    const match = RELEASE_TAG.exec(tag);
    if (!match) return null;
    return {
        tag,
        productVersion: match[1],
        prerelease: Boolean(match[2]),
        prereleaseChannel: match[2] ?? null,
    };
}

export function syncZoteroUpdatesManifest({
    existingTarget,
    verifiedUpdates,
    zoteroManifest,
    repository = 'FluentRead/FluentRead',
}) {
    const addonId = zoteroManifest?.applications?.zotero?.id;
    assert(typeof addonId === 'string' && addonId.trim().length > 0, 'integrations/zotero/manifest.json missing applications.zotero.id');
    const currentEntry = verifiedUpdates?.addons?.[addonId]?.updates?.find(item => item.version === zoteroManifest.version);
    assert(Boolean(currentEntry), `Verified Zotero updates manifest missing entry for ${zoteroManifest.version}`);
    if (!existingTarget) {
        return {status: 'updated', merged: verifiedUpdates, warning: null};
    }
    validateZoteroUpdatesManifest(existingTarget, {addonId, repository, requireCurrentVersion: false});
    const existingUpdates = existingTarget.addons[addonId].updates;
    const existingEntry = existingUpdates.find(item => item.version === currentEntry.version);
    if (!existingEntry) {
        const merged = validateZoteroUpdatesManifest({
            addons: {[addonId]: {updates: [...existingUpdates, currentEntry]}},
        }, {
            addonId,
            expectedVersion: zoteroManifest.version,
            minVersion: zoteroManifest.applications.zotero.strict_min_version,
            maxVersion: zoteroManifest.applications.zotero.strict_max_version,
            repository,
            requireCurrentVersion: true,
        });
        return {status: 'updated', merged, warning: null};
    }
    const isIdentical = existingEntry.update_link === currentEntry.update_link
        && existingEntry.update_hash === currentEntry.update_hash
        && existingEntry.applications?.zotero?.strict_min_version === currentEntry.applications?.zotero?.strict_min_version
        && existingEntry.applications?.zotero?.strict_max_version === currentEntry.applications?.zotero?.strict_max_version;
    if (isIdentical) {
        return {status: 'unchanged', merged: existingTarget, warning: null};
    }
    const candidateTag = /\/releases\/download\/(v[^/]+)\//u.exec(currentEntry.update_link)?.[1] ?? currentEntry.update_link;
    const warning = `Zotero manifest.json#version ${currentEntry.version} is already published at ${existingEntry.update_link}; preserving integrations/zotero/updates.json verbatim. Bump integrations/zotero/manifest.json#version to publish ${candidateTag} via Zotero auto-update.`;
    return {status: 'skipped-version-exists', merged: existingTarget, warning};
}

export async function validateReleaseVersion({root = ROOT, tag, verifyMatrix, onZoteroDrift}) {
    const pkg = await json(path.join(root, 'package.json'));
    assert(VERSION.test(pkg.version), 'Product version must be a numeric X.Y.Z version');
    const parsedTag = parseReleaseTag(tag);
    assert(parsedTag && parsedTag.productVersion === pkg.version,
        `Tag ${tag} must match package.json version v${pkg.version} (or v${pkg.version}-<preview|alpha|beta|rc>.<N>)`);
    assert(VERSION.test(pkg.userscriptVersion), 'Userscript version must be a numeric X.Y.Z version');
    const zotero = await json(path.join(root, 'integrations/zotero/manifest.json'));
    const obsidian = await json(path.join(root, 'integrations/obsidian/manifest.json'));
    assert(VERSION.test(zotero.version) && VERSION.test(obsidian.version), 'Plugin manifests must declare numeric X.Y.Z versions');
    const matrixFile = path.join(root, 'scripts/release/ecosystem-compatibility.json');
    const shouldCheckMatrix = verifyMatrix ?? (path.resolve(root) === path.resolve(ROOT) || existsSync(matrixFile));
    let ecosystem;
    if (shouldCheckMatrix) {
        const checked = await checkEcosystemMatrix({root, checkZoteroDrift: typeof onZoteroDrift === 'function'});
        if (checked.zoteroDriftWarning && typeof onZoteroDrift === 'function') {
            onZoteroDrift(checked.zoteroDriftWarning);
        }
        ecosystem = {
            compatibilityMatrixSha256: checked.compatibilityMatrixSha256,
            protocols: checked.protocols,
        };
    }
    return {
        productVersion: pkg.version,
        prerelease: parsedTag.prerelease,
        componentVersions: {userscript: pkg.userscriptVersion, zotero: zotero.version, obsidian: obsidian.version},
        ...(ecosystem ?? {}),
    };
}

async function regularFile(filename) {
    const info = await lstat(filename);
    assert(info.isFile() && !info.isSymbolicLink() && info.size > 0, `Expected nonempty regular file: ${filename}`);
    return readFile(filename);
}

export async function finalizeRelease({root = ROOT, directory = path.join(root, 'reports/release'), tag, repository, sourceCommit}) {
    const versions = await validateReleaseVersion({root, tag});
    assert(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository), 'Invalid release repository');
    assert(/^[a-f0-9]{40}$/u.test(sourceCommit), 'Release source commit must be a full Git SHA');
    const assetsDir = path.join(directory, 'assets');
    const fragmentsDir = path.join(directory, 'fragments');
    for (const dir of [directory, assetsDir, fragmentsDir]) {
        assert((await lstat(dir)).isDirectory(), `Expected regular directory: ${dir}`);
    }
    const fragments = (await readdir(fragmentsDir)).sort();
    assert(JSON.stringify(fragments) === JSON.stringify(EXPECTED_TARGETS.map(target => `${target}.json`).sort()), 'Missing or unexpected release target fragments');
    const assets = [];
    const names = new Set();
    for (const target of EXPECTED_TARGETS) {
        const fragment = JSON.parse((await regularFile(path.join(fragmentsDir, `${target}.json`))).toString('utf8'));
        assert(fragment.productVersion === versions.productVersion && fragment.userscriptVersion === versions.componentVersions.userscript,
            `Mixed source versions in ${target} build`);
        assert(Array.isArray(fragment.assets) && fragment.assets.length > 0, `No assets for ${target}`);
        for (const asset of fragment.assets) {
            assert(asset.target === target && typeof asset.fileName === 'string' && BASENAME.test(asset.fileName) && !asset.fileName.includes('..'), `Unsafe asset metadata for ${target}`);
            assert(!['release-manifest.json', 'SHA256SUMS.txt', 'release-notes.md'].includes(asset.fileName), 'Package cannot replace release metadata');
            assert(!names.has(asset.fileName), `Duplicate release asset: ${asset.fileName}`);
            names.add(asset.fileName);
            const expectedVersion = target.startsWith('userscript') ? versions.componentVersions.userscript
                : target === 'zotero' || target === 'obsidian' ? versions.componentVersions[target] : versions.productVersion;
            assert(asset.version === expectedVersion && asset.signed === false && typeof asset.kind === 'string', `Invalid version or signing metadata for ${target}`);
            const bytes = await regularFile(path.join(assetsDir, asset.fileName));
            assets.push({name: asset.fileName, target, version: asset.version, kind: asset.kind, signed: false, bytes: bytes.length, sha256: sha256(bytes)});
        }
    }
    // 完整性按本次全部构建的集合判断，不将旧目录中的同名/额外文件静默发出去。
    const allowed = new Set([...names, 'release-manifest.json', 'SHA256SUMS.txt', 'release-notes.md']);
    assert((await readdir(assetsDir)).every(name => allowed.has(name)), 'Unexpected file in release assets directory');
    assets.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    const manifest = {schemaVersion: 1, workflow: 'automatic-release-packages', repository, tag, sourceCommit, ...versions, assets};
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    for (const name of ['release-manifest.json', 'SHA256SUMS.txt', 'release-notes.md']) {
        try {assert((await lstat(path.join(assetsDir, name))).isFile(), `Release metadata must be a regular file: ${name}`);}
        catch (error) {if (error.code !== 'ENOENT') throw error;}
    }
    await writeFile(path.join(assetsDir, 'release-manifest.json'), manifestBytes);
    const checksums = [...assets.map(asset => `${asset.sha256}  ${asset.name}`), `${sha256(manifestBytes)}  release-manifest.json`].sort();
    await writeFile(path.join(assetsDir, 'SHA256SUMS.txt'), `${checksums.join('\n')}\n`);
    const notes = [
        versions.prerelease ? `FluentRead ${versions.productVersion} Preview (${tag})` : `FluentRead ${versions.productVersion}`, '',
        ...(versions.prerelease ? [
            `> **Preview / Pre-release (\`${tag}\`)**: This is a non-stable preview build for early testing and verification only. Regular users should continue using the official Latest release; this prerelease does not replace Latest or enter standard download links.`,
            '>',
            `> **预览版 / Pre-release（\`${tag}\`）**：此版本为非正式预览包，仅用于提前体验与测试验证。普通用户请继续使用正式版（Latest），本预览版不会替换 Latest 或进入常规下载入口。`,
            '',
        ] : []),
        `Source commit: \`${sourceCommit}\``, '',
        '### Downloads / 下载说明', '',
        '- Chrome / Edge: ZIP archives for unpacked installation or preparing an existing store submission.',
        '- Firefox: unsigned ZIP plus matching source ZIP; ordinary Firefox installations require Mozilla signing.',
        '- Thunderbird / Zotero: unsigned XPI integration packages; Obsidian: extract its ZIP into the plugin directory.',
        '- Userscript: install fluent-read.user.js (stable auto-updating URL paired with fluent-read.meta.js) or the versioned .user.js archive in a userscript manager (zero external @require dependencies).',
        '- Safari: unsigned web-extension source ZIP, requiring Apple packaging/signing before normal installation; this is not a signed Safari app.',
        '- Browser stores and Apple App Store are not updated by this Release.', '',
        `Component versions: userscript ${versions.componentVersions.userscript}; Zotero ${versions.componentVersions.zotero}; Obsidian ${versions.componentVersions.obsidian}.`,
        'Component versions are independent and are preserved in each package.', '',
        'Verify downloads with SHA256SUMS.txt. release-manifest.json records the target, internal version, source commit and checksum of every asset.', '',
    ].join('\n');
    await writeFile(path.join(assetsDir, 'release-notes.md'), notes);

    const zoteroUpdatesOutPath = path.join(directory, 'zotero-updates.json');
    if (versions.prerelease) {
        await rm(zoteroUpdatesOutPath, {force: true});
    } else {
        const zoteroManifest = await json(path.join(root, 'integrations/zotero/manifest.json'));
        const zoteroApp = zoteroManifest.applications?.zotero;
        const zoteroAsset = assets.find(asset => asset.target === 'zotero');
        if (zoteroApp?.id && zoteroApp?.strict_min_version && zoteroApp?.strict_max_version && zoteroAsset?.name.endsWith('.xpi')) {
            const existingUpdatesPath = path.join(root, ZOTERO_UPDATES_RELATIVE_PATH);
            const existing = existsSync(existingUpdatesPath) ? await json(existingUpdatesPath) : undefined;
            const zoteroUpdates = buildZoteroUpdatesManifest({
                existing,
                addonId: zoteroApp.id,
                version: zoteroAsset.version,
                minVersion: zoteroApp.strict_min_version,
                maxVersion: zoteroApp.strict_max_version,
                repository,
                tag,
                fileName: zoteroAsset.name,
                sha256: zoteroAsset.sha256,
            });
            await writeFile(zoteroUpdatesOutPath, `${JSON.stringify(zoteroUpdates, null, 2)}\n`);
        }
    }
    return manifest;
}

async function main() {
    const args = process.argv.slice(2);
    const options = {};
    for (let i = 0; i < args.length; i++) {
        const flag = args[i];
        assert(['--check', '--finalize', '--verify-zotero-updates', '--sync-zotero-updates', '--manifest', '--output', '--tag', '--directory', '--repository', '--commit'].includes(flag) && !Object.hasOwn(options, flag), `Unknown or repeated option: ${flag}`);
        if (flag === '--check' || flag === '--finalize') options[flag] = true;
        else {assert(args[i + 1] && !args[i + 1].startsWith('--'), `Missing value: ${flag}`);options[flag] = args[++i];}
    }
    const modeCount = [options['--check'], options['--finalize'], options['--verify-zotero-updates'], options['--sync-zotero-updates']].filter(Boolean).length;
    assert(modeCount === 1, 'Choose exactly one of --check, --finalize, --verify-zotero-updates, or --sync-zotero-updates');
    if (options['--verify-zotero-updates'] || options['--sync-zotero-updates']) {
        const updatesPath = options['--verify-zotero-updates'] || options['--sync-zotero-updates'];
        const verified = await verifyZoteroUpdatesAgainstRelease({
            root: ROOT,
            updatesPath,
            releaseManifestPath: options['--manifest'],
        });
        if (options['--sync-zotero-updates']) {
            const releaseManifest = options['--manifest']
                ? await json(path.resolve(ROOT, options['--manifest']))
                : undefined;
            assert(!releaseManifest?.prerelease, 'Refusing to sync prerelease Zotero updates into mainline updates.json');
            const outputPath = path.resolve(ROOT, options['--output'] || ZOTERO_UPDATES_RELATIVE_PATH);
            const zoteroManifest = await json(path.join(ROOT, 'integrations/zotero/manifest.json'));
            const repository = releaseManifest?.repository ?? 'FluentRead/FluentRead';
            const existingTarget = existsSync(outputPath) ? await json(outputPath) : undefined;
            const syncResult = syncZoteroUpdatesManifest({
                existingTarget,
                verifiedUpdates: verified,
                zoteroManifest,
                repository,
            });
            if (syncResult.status === 'updated') {
                await writeFile(outputPath, `${JSON.stringify(syncResult.merged, null, 2)}\n`);
                console.log(`Synced Zotero updates manifest to ${outputPath}`);
            } else if (syncResult.status === 'unchanged') {
                console.log(`Zotero updates manifest already up to date at ${outputPath}`);
            } else {
                const safeMessage = syncResult.warning.replace(/\r?\n/gu, ' ');
                if (process.env.GITHUB_ACTIONS === 'true') {
                    console.log(`::warning title=Zotero updates.json preserved::${safeMessage}`);
                } else {
                    console.warn(`[zotero-updates] Warning: ${safeMessage}`);
                }
                if (process.env.GITHUB_STEP_SUMMARY) {
                    await appendFile(
                        process.env.GITHUB_STEP_SUMMARY,
                        `### Zotero updates.json Sync Notice\n\n${safeMessage}\n`,
                    );
                }
            }
        } else {
            console.log(JSON.stringify({ok: true, updatesPath}));
        }
        return;
    }
    const tag = options['--tag'];
    const onZoteroDrift = options['--check']
        ? drift => {
            const safeMessage = drift.message.replace(/\r?\n/gu, ' ');
            if (process.env.GITHUB_ACTIONS === 'true') {
                console.error(`::warning title=Zotero version drift::${safeMessage}`);
            } else {
                console.warn(`[release-manifest] Warning: ${safeMessage}`);
            }
        }
        : undefined;
    const versions = await validateReleaseVersion({tag, onZoteroDrift});
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `tag=${tag}\nproduct_version=${versions.productVersion}\nprerelease=${versions.prerelease}\n`);
    if (options['--finalize']) {
        const manifest = await finalizeRelease({tag, directory: path.resolve(options['--directory'] || path.join(ROOT, 'reports/release')),
            repository: options['--repository'] || process.env.GITHUB_REPOSITORY, sourceCommit: options['--commit'] || process.env.GITHUB_SHA});
        if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
            `## Release ${tag}${manifest.prerelease ? ' (Preview / Pre-release)' : ''}\n\nSource: ${manifest.sourceCommit}\n\n| Asset | Internal version | Bytes |\n| --- | --- | ---: |\n${manifest.assets.map(asset => `| ${asset.name} | ${asset.version} | ${asset.bytes} |`).join('\n')}\n`);
        console.log(`Verified ${manifest.assets.length} release assets for ${tag}`);
    } else console.log(JSON.stringify(versions));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(error => {console.error(error.message);process.exitCode = 1;});
