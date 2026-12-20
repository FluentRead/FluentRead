import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdtemp, mkdir, readFile, rm, unlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    EXPECTED_TARGETS,
    buildZoteroUpdatesManifest,
    finalizeRelease,
    syncZoteroUpdatesManifest,
    validateReleaseVersion,
    validateZoteroUpdatesManifest,
    verifyZoteroUpdatesAgainstRelease,
} from '../scripts/release/manifest.mjs';
import {validatePreparedRelease} from '../scripts/release/publish.mjs';

async function amoFixture(t, manifestText) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fluentread-amo-review-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const script = path.join(root, 'scripts/amo/prepare-review-output.mjs');
    const manifest = path.join(root, '.output/firefox-mv2/manifest.json');
    await mkdir(path.dirname(script), {recursive: true});
    await mkdir(path.dirname(manifest), {recursive: true});
    await copyFile(new URL('../scripts/amo/prepare-review-output.mjs', import.meta.url), script);
    await writeFile(manifest, manifestText);
    return {root, script, manifest, run: () => execFileSync(process.execPath, [script], {cwd: os.tmpdir(), encoding: 'utf8', stdio: 'pipe'})};
}

test('AMO review output preserves every manifest field and leaves JavaScript unchanged across repeated runs', async t => {
    const input = {manifest_version: 2, version: '1.2.3', name: 'FluentRead',
        browser_specific_settings: {gecko: {id: 'fixture@example.org', strict_min_version: '140.0'}},
        permissions: ['storage', '<all_urls>'], custom: {nested: ['保留', false, null]}};
    const options = await amoFixture(t, JSON.stringify(input) + '\n');
    const background = path.join(options.root, '.output/firefox-mv2/background.js');
    const javascript = Buffer.from('globalThis.fixture = "unchanged";\n');
    await writeFile(background, javascript);
    for (let attempt = 0; attempt < 2; attempt++) {
        assert.match(options.run(), /AMO review output ready: \.output\/firefox-mv2/);
        const actual = await readFile(options.manifest, 'utf8');
        assert.deepEqual(JSON.parse(actual), input);
        assert.equal(actual, JSON.stringify(input, null, 2));
        assert.deepEqual(await readFile(background), javascript);
    }
});

test('AMO review output rejects non-Firefox and invalid manifests without overwriting them', async t => {
    for (const input of [JSON.stringify({manifest_version: 3, version: '1.2.3'}), '{invalid']) {
        const options = await amoFixture(t, input);
        assert.throws(options.run, /Firefox extension ID|SyntaxError/);
        assert.equal(await readFile(options.manifest, 'utf8'), input);
    }
});

async function fixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fluentread-release-manifest-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    for (const dir of ['integrations/zotero', 'integrations/obsidian', 'reports/release/assets', 'reports/release/fragments']) await mkdir(path.join(root, dir), {recursive: true});
    await writeFile(path.join(root, 'package.json'), JSON.stringify({version: '1.2.3', userscriptVersion: '2.0.2'}));
    for (const [component, version] of [['zotero', '1.1.0'], ['obsidian', '0.0.1']]) await writeFile(path.join(root, `integrations/${component}/manifest.json`), JSON.stringify({version}));
    for (const target of EXPECTED_TARGETS) {
        const version = target.startsWith('userscript') ? '2.0.2' : target === 'obsidian' ? '0.0.1' : target === 'zotero' ? '1.1.0' : '1.2.3';
        await writeFile(path.join(root, `reports/release/assets/${target}.zip`), `package:${target}`);
        await writeFile(path.join(root, `reports/release/fragments/${target}.json`), JSON.stringify({productVersion: '1.2.3', userscriptVersion: '2.0.2', assets: [{target, version, fileName: `${target}.zip`, signed: false, kind: 'fixture'}]}));
    }
    return {root, directory: path.join(root, 'reports/release'), tag: 'v1.2.3', repository: 'FluentRead/FluentRead', sourceCommit: 'a'.repeat(40)};
}

test('release preserves independent component versions and hashes every package plus manifest', async t => {
    const options = await fixture(t);
    const manifest = await finalizeRelease(options);
    assert.equal(manifest.prerelease, false);
    assert.equal(manifest.assets.length, EXPECTED_TARGETS.length);
    assert.equal(manifest.assets.find(asset => asset.target === 'obsidian').version, '0.0.1');
    const assetsDir = path.join(options.directory, 'assets');
    const checksums = (await readFile(path.join(assetsDir, 'SHA256SUMS.txt'), 'utf8')).trim().split('\n');
    assert.equal(checksums.length, EXPECTED_TARGETS.length + 1);
    for (const line of checksums) {
        const [digest, name] = line.split('  ');
        assert.equal(digest, createHash('sha256').update(await readFile(path.join(assetsDir, name))).digest('hex'));
    }
    assert.deepEqual(await finalizeRelease(options), manifest);
    const notes = await readFile(path.join(assetsDir, 'release-notes.md'), 'utf8');
    assert.match(notes, /unsigned web-extension/);
    assert.doesNotMatch(notes, /Preview \/ Pre-release/);
    const prepared = validatePreparedRelease({tag: options.tag, assetsDir,
        env: {GH_TOKEN: 'offline-fixture', GITHUB_REPOSITORY: options.repository, GITHUB_SHA: options.sourceCommit}});
    assert.equal(prepared.prerelease, false);
    assert.equal(prepared.assets.length, EXPECTED_TARGETS.length + 2);
    assert.equal(prepared.sourceCommit, options.sourceCommit);
});

test('prerelease tags preserve numeric productVersion, mark prerelease metadata, and add preview notice', async t => {
    for (const tag of ['v1.2.3-preview.1', 'v1.2.3-alpha.1', 'v1.2.3-beta.2', 'v1.2.3-rc.10']) {
        const options = {...await fixture(t), tag};
        const checked = await validateReleaseVersion(options);
        assert.equal(checked.productVersion, '1.2.3');
        assert.equal(checked.prerelease, true);
        const manifest = await finalizeRelease(options);
        assert.equal(manifest.tag, tag);
        assert.equal(manifest.productVersion, '1.2.3');
        assert.equal(manifest.prerelease, true);
        const assetsDir = path.join(options.directory, 'assets');
        const notes = await readFile(path.join(assetsDir, 'release-notes.md'), 'utf8');
        assert.match(notes, /Preview \/ Pre-release/);
        assert.match(notes, /非正式预览包/);
        assert.match(notes, new RegExp(tag.replaceAll('.', '\\.')));
        const prepared = validatePreparedRelease({tag, assetsDir,
            env: {GH_TOKEN: 'offline-fixture', GITHUB_REPOSITORY: options.repository, GITHUB_SHA: options.sourceCommit}});
        assert.equal(prepared.prerelease, true);
        assert.equal(prepared.tag, tag);
    }
});

test('version changes and malformed prerelease tags do not silently publish another tag', async t => {
    const options = await fixture(t);
    for (const badTag of [
        'v1.2.4',
        'v1.2.4-preview.1',
        'v1.2.3-preview',
        'v1.2.3-preview.0',
        'v1.2.3-preview.01',
        'v1.2.3-canary.1',
        'v1.2.3\nunsafe=true',
        'v1.2.3-preview.1\nunsafe=true',
    ]) {
        await assert.rejects(validateReleaseVersion({...options, tag: badTag}), /must match/);
    }
});

test('missing targets or mixed source builds cannot produce a Release manifest', async t => {
    const options = await fixture(t);
    const fragment = path.join(options.directory, 'fragments/chrome.json');
    const original = await readFile(fragment, 'utf8');
    await unlink(fragment);
    await assert.rejects(finalizeRelease(options), /target fragments/);
    await writeFile(fragment, original.replace('1.2.3', '9.9.9'));
    await assert.rejects(finalizeRelease(options), /Mixed source versions/);
});

test('extra stale assets and duplicate filenames fail before checksums are finalized', async t => {
    const options = await fixture(t);
    const stale = path.join(options.directory, 'assets/stale.zip');
    await writeFile(stale, 'old build');
    await assert.rejects(finalizeRelease(options), /Unexpected file/);
    await unlink(stale);
    const fragmentPath = path.join(options.directory, 'fragments/edge.json');
    const fragment = JSON.parse(await readFile(fragmentPath, 'utf8'));
    fragment.assets[0].fileName = 'chrome.zip';
    await writeFile(fragmentPath, JSON.stringify(fragment));
    await assert.rejects(finalizeRelease(options), /Duplicate release asset/);
});

test('directory traversal and false component version metadata are rejected', async t => {
    const options = await fixture(t);
    const filename = path.join(options.directory, 'fragments/obsidian.json');
    const fragment = JSON.parse(await readFile(filename, 'utf8'));
    fragment.assets[0].version = '1.2.3';
    await writeFile(filename, JSON.stringify(fragment));
    await assert.rejects(finalizeRelease(options), /Invalid version/);
    fragment.assets[0].fileName = '../outside.zip';
    await writeFile(filename, JSON.stringify(fragment));
    await assert.rejects(finalizeRelease(options), /Unsafe asset metadata/);
});

test('finalizeRelease generates and verifies Zotero updates.json preserving prior versions', async t => {
    const options = await fixture(t);
    const addonId = 'fluentread@fluentread.app';
    await writeFile(path.join(options.root, 'integrations/zotero/manifest.json'), JSON.stringify({
        manifest_version: 2,
        version: '1.1.0',
        applications: {zotero: {id: addonId, strict_min_version: '7.0', strict_max_version: '10.*'}},
    }));
    const priorEntry = {
        version: '1.0.0',
        update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v1.0.0/fluent-read-1.0.0-zotero.xpi',
        update_hash: `sha256:${'1'.repeat(64)}`,
        applications: {zotero: {strict_min_version: '7.0', strict_max_version: '9.*'}},
    };
    await writeFile(path.join(options.root, 'integrations/zotero/updates.json'), JSON.stringify({
        addons: {[addonId]: {updates: [priorEntry]}},
    }, null, 2));
    await unlink(path.join(options.root, 'reports/release/assets/zotero.zip'));
    await writeFile(path.join(options.root, 'reports/release/assets/fluent-read-1.2.3-zotero.xpi'), 'zotero-xpi-bytes');
    await writeFile(path.join(options.root, 'reports/release/fragments/zotero.json'), JSON.stringify({
        productVersion: '1.2.3',
        userscriptVersion: '2.0.2',
        assets: [{target: 'zotero', version: '1.1.0', fileName: 'fluent-read-1.2.3-zotero.xpi', signed: false, kind: 'zotero-plugin'}],
    }));

    const manifest = await finalizeRelease(options);
    const zoteroAsset = manifest.assets.find(asset => asset.target === 'zotero');
    const generatedPath = path.join(options.directory, 'zotero-updates.json');
    const generated = JSON.parse(await readFile(generatedPath, 'utf8'));
    assert.equal(generated.addons[addonId].updates.length, 2);
    assert.deepEqual(generated.addons[addonId].updates[0], priorEntry);
    assert.deepEqual(generated.addons[addonId].updates[1], {
        version: '1.1.0',
        update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v1.2.3/fluent-read-1.2.3-zotero.xpi',
        update_hash: `sha256:${zoteroAsset.sha256}`,
        applications: {zotero: {strict_min_version: '7.0', strict_max_version: '10.*'}},
    });

    const verified = await verifyZoteroUpdatesAgainstRelease({
        root: options.root,
        updatesPath: generatedPath,
        releaseManifestPath: path.join(options.directory, 'assets/release-manifest.json'),
    });
    assert.deepEqual(verified, generated);

    // Re-running buildZoteroUpdatesManifest for the same version upserts deterministically without duplicates.
    const rebuilt = buildZoteroUpdatesManifest({
        existing: generated,
        addonId,
        version: '1.1.0',
        minVersion: '7.0',
        maxVersion: '10.*',
        repository: options.repository,
        tag: options.tag,
        fileName: zoteroAsset.name,
        sha256: zoteroAsset.sha256,
    });
    assert.deepEqual(rebuilt, generated);

    // Rejects tampered hash or mismatched link against release-manifest.json.
    const tampered = structuredClone(generated);
    tampered.addons[addonId].updates[1].update_hash = `sha256:${'0'.repeat(64)}`;
    await writeFile(generatedPath, JSON.stringify(tampered));
    await assert.rejects(verifyZoteroUpdatesAgainstRelease({
        root: options.root,
        updatesPath: generatedPath,
        releaseManifestPath: path.join(options.directory, 'assets/release-manifest.json'),
    }), /update_hash mismatch/);

    assert.throws(() => validateZoteroUpdatesManifest({
        addons: {[addonId]: {updates: [{...priorEntry, update_link: 'http://insecure.example/a.xpi'}]}},
    }, {addonId, expectedVersion: '1.0.0'}), /invalid update_link/);

    // Prerelease tag skips generating zotero-updates.json (and removes any stale copy),
    // while direct builder/validator helpers still enforce prerelease URL rules.
    const prereleaseManifest = await finalizeRelease({...options, tag: 'v1.2.3-preview.1'});
    assert.equal(prereleaseManifest.prerelease, true);
    await assert.rejects(readFile(generatedPath, 'utf8'), {code: 'ENOENT'});
    const prereleaseUpdates = buildZoteroUpdatesManifest({
        existing: generated,
        addonId,
        version: '1.1.0',
        minVersion: '7.0',
        maxVersion: '10.*',
        repository: options.repository,
        tag: 'v1.2.3-preview.1',
        fileName: zoteroAsset.name,
        sha256: zoteroAsset.sha256,
    });
    assert.match(prereleaseUpdates.addons[addonId].updates[1].update_link, /\/v1\.2\.3-preview\.1\//);
    assert.throws(() => validateZoteroUpdatesManifest(prereleaseUpdates, {
        addonId,
        expectedVersion: '1.1.0',
    }), /invalid update_link/);

    // Verify sync preserves distinct entries already present in destination updates.json.
    const extraPriorEntry = {
        version: '0.9.0',
        update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.9.0/fluent-read-0.9.0-zotero.xpi',
        update_hash: `sha256:${'2'.repeat(64)}`,
        applications: {zotero: {strict_min_version: '7.0', strict_max_version: '9.*'}},
    };
    const mergedExisting = buildZoteroUpdatesManifest({
        existing: {addons: {[addonId]: {updates: [extraPriorEntry, priorEntry]}}},
        addonId,
        version: '1.1.0',
        minVersion: '7.0',
        maxVersion: '10.*',
        repository: options.repository,
        tag: options.tag,
        fileName: zoteroAsset.name,
        sha256: zoteroAsset.sha256,
    });
    assert.deepEqual(mergedExisting.addons[addonId].updates.map(item => item.version), ['0.9.0', '1.0.0', '1.1.0']);
});

test('syncZoteroUpdatesManifest appends new versions, treats identical reruns as unchanged, and preserves existing version entries verbatim on conflict', async t => {
    const addonId = 'fluentread@fluentread.app';
    const zoteroManifest = {
        version: '0.0.40',
        applications: {zotero: {id: addonId, strict_min_version: '7.0', strict_max_version: '10.*'}},
    };
    const v44Entry = {
        version: '0.0.40',
        update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.44/fluent-read-0.0.44-zotero.xpi',
        update_hash: `sha256:${'1'.repeat(64)}`,
        applications: {zotero: {strict_min_version: '7.0', strict_max_version: '10.*'}},
    };
    const v45Entry = {
        version: '0.0.40',
        update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.45/fluent-read-0.0.45-zotero.xpi',
        update_hash: `sha256:${'2'.repeat(64)}`,
        applications: {zotero: {strict_min_version: '7.0', strict_max_version: '10.*'}},
    };
    const existingDoc = {addons: {[addonId]: {updates: [v44Entry]}}};

    // (a) Absent target -> updated
    const fresh = syncZoteroUpdatesManifest({
        existingTarget: undefined,
        verifiedUpdates: {addons: {[addonId]: {updates: [v45Entry]}}},
        zoteroManifest,
    });
    assert.equal(fresh.status, 'updated');
    assert.equal(fresh.warning, null);

    // (b) New bumped Zotero version -> appends while preserving historical entry
    const bumpedManifest = {...zoteroManifest, version: '0.0.45'};
    const bumpedEntry = {
        version: '0.0.45',
        update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.45/fluent-read-0.0.45-zotero.xpi',
        update_hash: `sha256:${'3'.repeat(64)}`,
        applications: {zotero: {strict_min_version: '7.0', strict_max_version: '10.*'}},
    };
    const appended = syncZoteroUpdatesManifest({
        existingTarget: existingDoc,
        verifiedUpdates: {addons: {[addonId]: {updates: [bumpedEntry]}}},
        zoteroManifest: bumpedManifest,
    });
    assert.equal(appended.status, 'updated');
    assert.deepEqual(appended.merged.addons[addonId].updates, [v44Entry, bumpedEntry]);

    // (c) Identical rerun -> unchanged
    const unchanged = syncZoteroUpdatesManifest({
        existingTarget: existingDoc,
        verifiedUpdates: {addons: {[addonId]: {updates: [v44Entry]}}},
        zoteroManifest,
    });
    assert.equal(unchanged.status, 'unchanged');
    assert.equal(unchanged.warning, null);

    // (d) Same version pointing to a different release tag/hash -> preserve verbatim + warning
    const skipped = syncZoteroUpdatesManifest({
        existingTarget: existingDoc,
        verifiedUpdates: {addons: {[addonId]: {updates: [v45Entry]}}},
        zoteroManifest,
    });
    assert.equal(skipped.status, 'skipped-version-exists');
    assert.deepEqual(skipped.merged, existingDoc);
    assert.match(skipped.warning, /0\.0\.40 is already published at .*v0\.0\.44/u);
    assert.match(skipped.warning, /Bump integrations\/zotero\/manifest\.json#version to publish v0\.0\.45/u);

    // (e) CLI preserves exact file bytes (including formatting), exits 0, emits Actions warning & step summary
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'fluentread-zotero-sync-cli-'));
    t.after(() => rm(tempDir, {recursive: true, force: true}));
    const liveManifest = JSON.parse(await readFile(new URL('../integrations/zotero/manifest.json', import.meta.url), 'utf8'));
    const liveId = liveManifest.applications.zotero.id;
    const liveExisting = {
        addons: {
            [liveId]: {
                updates: [{
                    version: liveManifest.version,
                    update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.44/fluent-read-0.0.44-zotero.xpi',
                    update_hash: `sha256:${'4'.repeat(64)}`,
                    applications: {
                        zotero: {
                            strict_min_version: liveManifest.applications.zotero.strict_min_version,
                            strict_max_version: liveManifest.applications.zotero.strict_max_version,
                        },
                    },
                }],
            },
        },
    };
    const originalRaw = `${JSON.stringify(liveExisting, null, 4)}\n`;
    const outputFile = path.join(tempDir, 'updates.json');
    const candidateFile = path.join(tempDir, 'candidate-updates.json');
    const releaseManifestFile = path.join(tempDir, 'release-manifest.json');
    const summaryFile = path.join(tempDir, 'summary.md');
    await writeFile(outputFile, originalRaw);
    const candidateHash = '5'.repeat(64);
    await writeFile(candidateFile, JSON.stringify({
        addons: {
            [liveId]: {
                updates: [{
                    version: liveManifest.version,
                    update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.45/fluent-read-0.0.45-zotero.xpi',
                    update_hash: `sha256:${candidateHash}`,
                    applications: {
                        zotero: {
                            strict_min_version: liveManifest.applications.zotero.strict_min_version,
                            strict_max_version: liveManifest.applications.zotero.strict_max_version,
                        },
                    },
                }],
            },
        },
    }));
    await writeFile(releaseManifestFile, JSON.stringify({
        repository: 'FluentRead/FluentRead',
        tag: 'v0.0.45',
        prerelease: false,
        assets: [{
            target: 'zotero',
            name: 'fluent-read-0.0.45-zotero.xpi',
            version: liveManifest.version,
            sha256: candidateHash,
        }],
    }));
    const stdout = execFileSync(
        process.execPath,
        [
            path.resolve(new URL('../scripts/release/manifest.mjs', import.meta.url).pathname),
            '--sync-zotero-updates', candidateFile,
            '--manifest', releaseManifestFile,
            '--output', outputFile,
        ],
        {
            encoding: 'utf8',
            env: {...process.env, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryFile},
        },
    );
    assert.match(stdout, /::warning title=Zotero updates\.json preserved::/u);
    assert.equal(await readFile(outputFile, 'utf8'), originalRaw);
    assert.match(await readFile(summaryFile, 'utf8'), /Bump integrations\/zotero\/manifest\.json#version to publish v0\.0\.45/u);
});
