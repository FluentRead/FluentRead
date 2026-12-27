import assert from 'node:assert/strict';
import {cp, mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    REQUIRED_PROTOCOLS,
    REQUIRED_TARGETS,
    ZOTERO_DRIFT_PATHS,
    checkEcosystemMatrix,
    detectZoteroDrift,
} from '../scripts/release/check-ecosystem-matrix.mjs';
import {EXPECTED_TARGETS, finalizeRelease, validateReleaseVersion} from '../scripts/release/manifest.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const MATRIX_SOURCE_FILES = [
    '.nvmrc',
    'package.json',
    'scripts/release/ecosystem-compatibility.json',
    'scripts/release/manifest.mjs',
    'scripts/testing/wxt-manifest-helpers.ts',
    'scripts/thunderbird/package.mjs',
    'scripts/safari/package.mjs',
    'scripts/safari/xcode-project.mjs',
    'src/platform/google-drive/constants.ts',
    'userscript/metadata.ts',
    'integrations/zotero/manifest.json',
    'integrations/zotero/package.mjs',
    'integrations/zotero/vite.config.ts',
    'integrations/zotero/updates.json',
    'integrations/obsidian/manifest.json',
    'integrations/obsidian/versions.json',
    'integrations/chatgpt-plan/bridge.mjs',
    'src/core/config/credentials.ts',
    'src/core/config/driveSync.ts',
    'src/core/config/learningSync.ts',
    'src/core/personal-corrections/model.ts',
    'src/core/glossary/transfer.ts',
    'src/core/site-adaptation/types.ts',
    'src/core/site-adaptation/manifest.ts',
    'src/core/config/localTranslation.ts',
    'src/core/config/localCompanion.ts',
    'src/core/archive/manifest.ts',
];

async function createMatrixFixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fluentread-ecosystem-matrix-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    for (const rel of MATRIX_SOURCE_FILES) {
        const target = path.join(root, rel);
        await mkdir(path.dirname(target), {recursive: true});
        await cp(path.join(REPO_ROOT, rel), target);
    }
    return root;
}

test('live repository passes checkEcosystemMatrix across all 8 targets and 12 protocols', async () => {
    const result = await checkEcosystemMatrix({root: REPO_ROOT});
    assert.equal(result.ok, true);
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.targetCount, REQUIRED_TARGETS.length);
    assert.match(result.compatibilityMatrixSha256, /^[a-f0-9]{64}$/u);
    assert.deepEqual(Object.keys(result.protocols).sort(), [...REQUIRED_PROTOCOLS].sort());
    assert.deepEqual(Object.keys(result.versions).sort(), [...REQUIRED_TARGETS].sort());
});

test('checkEcosystemMatrix catches toolchain, Obsidian, Zotero, Firefox Android, Thunderbird and protocol drifts', async t => {
    const cases = [
        {
            name: 'nvmrc drift',
            mutate: async root => writeFile(path.join(root, '.nvmrc'), '20.0.0\n'),
            pattern: /\.nvmrc drift/u,
        },
        {
            name: 'Obsidian versions.json mismatch',
            mutate: async root => writeFile(path.join(root, 'integrations/obsidian/versions.json'), JSON.stringify({'0.0.1': '1.0.0'})),
            pattern: /Obsidian versions\.json drift/u,
        },
        {
            name: 'Zotero stale Bistutu URL',
            mutate: async root => {
                const file = path.join(root, 'integrations/zotero/manifest.json');
                const content = (await readFile(file, 'utf8')).replace('FluentRead/FluentRead', 'Bistutu/FluentRead');
                await writeFile(file, content);
            },
            pattern: /stale Bistutu\/FluentRead/u,
        },
        {
            name: 'Firefox androidManifestDeclared drift',
            mutate: async root => {
                const file = path.join(root, 'scripts/release/ecosystem-compatibility.json');
                const matrix = JSON.parse(await readFile(file, 'utf8'));
                matrix.targets.firefox.androidManifestDeclared = true;
                await writeFile(file, JSON.stringify(matrix, null, 2));
            },
            pattern: /androidManifestDeclared drift/u,
        },
        {
            name: 'Thunderbird gecko_android stripping removed',
            mutate: async root => {
                const file = path.join(root, 'scripts/thunderbird/package.mjs');
                const content = (await readFile(file, 'utf8')).replace('delete browserSpecific.gecko_android;', '');
                await writeFile(file, content);
            },
            pattern: /explicitly strip gecko_android/u,
        },
        {
            name: 'Protocol version drift (credentials)',
            mutate: async root => {
                const file = path.join(root, 'src/core/config/credentials.ts');
                const content = (await readFile(file, 'utf8')).replace('CREDENTIALS_SCHEMA_VERSION = 1', 'CREDENTIALS_SCHEMA_VERSION = 99');
                await writeFile(file, content);
            },
            pattern: /Protocol credentials version drift/u,
        },
        {
            name: 'Protocol version drift (chatgptPlanBridge)',
            mutate: async root => {
                const file = path.join(root, 'integrations/chatgpt-plan/bridge.mjs');
                const content = (await readFile(file, 'utf8')).replaceAll("name: 'fluentread-chatgpt-plan', version: 1", "name: 'fluentread-chatgpt-plan', version: 2");
                await writeFile(file, content);
            },
            pattern: /Protocol chatgptPlanBridge drift/u,
        },
        {
            name: 'Protocol version drift (localCompanion)',
            mutate: async root => {
                const file = path.join(root, 'src/core/config/localCompanion.ts');
                const content = (await readFile(file, 'utf8')).replace("LOCAL_COMPANION_PROTOCOL_VERSION = '1.1'", "LOCAL_COMPANION_PROTOCOL_VERSION = '9.9'");
                await writeFile(file, content);
            },
            pattern: /Protocol localCompanion drift/u,
        },
        {
            name: 'Zotero vite.config.ts stale Bistutu URL',
            mutate: async root => {
                const file = path.join(root, 'integrations/zotero/vite.config.ts');
                const content = (await readFile(file, 'utf8')).replace('FluentRead/FluentRead', 'Bistutu/FluentRead');
                await writeFile(file, content);
            },
            pattern: /stale Bistutu\/FluentRead/u,
        },
        {
            name: 'Userscript identity drift',
            mutate: async root => {
                const file = path.join(root, 'scripts/release/ecosystem-compatibility.json');
                const matrix = JSON.parse(await readFile(file, 'utf8'));
                matrix.targets.userscript.identity = 'https://drifted.invalid/';
                await writeFile(file, JSON.stringify(matrix, null, 2));
            },
            pattern: /userscript identity drift/u,
        },
        {
            name: 'Protocol driveSync undeclared v3 version drift',
            mutate: async root => {
                const file = path.join(root, 'src/core/config/driveSync.ts');
                const content = await readFile(file, 'utf8');
                await writeFile(file, `${content}\n// fixture {format: 'fluentread-complete-config', version: 3}\n`);
            },
            pattern: /Protocol driveSync versions drift/u,
        },
        {
            name: 'Protocol version drift (siteRuleManifest)',
            mutate: async root => {
                const file = path.join(root, 'src/core/site-adaptation/manifest.ts');
                const content = (await readFile(file, 'utf8')).replace('SITE_RULE_MANIFEST_FORMAT = 2', 'SITE_RULE_MANIFEST_FORMAT = 99');
                await writeFile(file, content);
            },
            pattern: /Protocol siteRuleManifest drift/u,
        },
        {
            name: 'Chrome identity drift',
            mutate: async root => {
                const file = path.join(root, 'scripts/release/ecosystem-compatibility.json');
                const matrix = JSON.parse(await readFile(file, 'utf8'));
                matrix.targets.chrome.identity = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
                await writeFile(file, JSON.stringify(matrix, null, 2));
            },
            pattern: /Chrome identity drift/u,
        },
        {
            name: 'Zotero updates.json invalid hash format',
            mutate: async root => {
                const file = path.join(root, 'integrations/zotero/updates.json');
                await writeFile(file, JSON.stringify({
                    addons: {
                        'fluentread@fluentread.app': {
                            updates: [{
                                version: '0.0.40',
                                update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.44/fluent-read-0.0.44-zotero.xpi',
                                update_hash: 'md5:deadbeef',
                                applications: {zotero: {strict_min_version: '7.0', strict_max_version: '10.*'}},
                            }],
                        },
                    },
                }, null, 2));
            },
            pattern: /invalid update_hash/u,
        },
        {
            name: 'Zotero updates.json missing current manifest version when required',
            requireZoteroUpdates: true,
            mutate: async root => {
                const file = path.join(root, 'integrations/zotero/updates.json');
                await writeFile(file, JSON.stringify({
                    addons: {
                        'fluentread@fluentread.app': {
                            updates: [{
                                version: '0.0.39',
                                update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.43/fluent-read-0.0.43-zotero.xpi',
                                update_hash: `sha256:${'a'.repeat(64)}`,
                                applications: {zotero: {strict_min_version: '7.0', strict_max_version: '10.*'}},
                            }],
                        },
                    },
                }, null, 2));
            },
            pattern: /missing entry for current manifest version/u,
        },
        {
            name: 'Zotero updates.json strict_min_version drift',
            mutate: async root => {
                const zoteroManifest = JSON.parse(await readFile(path.join(root, 'integrations/zotero/manifest.json'), 'utf8'));
                const file = path.join(root, 'integrations/zotero/updates.json');
                await writeFile(file, JSON.stringify({
                    addons: {
                        'fluentread@fluentread.app': {
                            updates: [{
                                version: zoteroManifest.version,
                                update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.44/fluent-read-0.0.44-zotero.xpi',
                                update_hash: `sha256:${'a'.repeat(64)}`,
                                applications: {zotero: {strict_min_version: '6.0', strict_max_version: '10.*'}},
                            }],
                        },
                    },
                }, null, 2));
            },
            pattern: /strict_min_version drift/u,
        },
    ];

    for (const scenario of cases) {
        await t.test(scenario.name, async subtest => {
            const root = await createMatrixFixture(subtest);
            await scenario.mutate(root);
            await assert.rejects(
                checkEcosystemMatrix({root, requireZoteroUpdates: Boolean(scenario.requireZoteroUpdates)}),
                scenario.pattern,
            );
        });
    }
});

test('checkEcosystemMatrix allows bumping Zotero manifest version before release in non-strict mode while enforcing schema and strict mode', async t => {
    const root = await createMatrixFixture(t);
    const zoteroManifestPath = path.join(root, 'integrations/zotero/manifest.json');
    const zoteroManifest = JSON.parse(await readFile(zoteroManifestPath, 'utf8'));
    zoteroManifest.version = '0.0.45';
    await writeFile(zoteroManifestPath, `${JSON.stringify(zoteroManifest, null, 2)}\n`);
    const zoteroId = zoteroManifest.applications.zotero.id;
    await writeFile(path.join(root, 'integrations/zotero/updates.json'), JSON.stringify({
        addons: {
            [zoteroId]: {
                updates: [{
                    version: '0.0.40',
                    update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.44/fluent-read-0.0.44-zotero.xpi',
                    update_hash: `sha256:${'c'.repeat(64)}`,
                    applications: {
                        zotero: {
                            strict_min_version: zoteroManifest.applications.zotero.strict_min_version,
                            strict_max_version: zoteroManifest.applications.zotero.strict_max_version,
                        },
                    },
                }],
            },
        },
    }, null, 2));
    const nonStrict = await checkEcosystemMatrix({root});
    assert.equal(nonStrict.ok, true);
    assert.equal(nonStrict.versions.zotero, '0.0.45');
    await assert.rejects(checkEcosystemMatrix({root, requireZoteroUpdates: true}), /missing entry for current manifest version 0\.0\.45/u);
});

test('checkEcosystemMatrix supports --require-zotero-updates strict mode', async t => {
    const root = await createMatrixFixture(t);
    const zoteroManifest = JSON.parse(await readFile(path.join(root, 'integrations/zotero/manifest.json'), 'utf8'));
    const zoteroId = zoteroManifest.applications.zotero.id;
    const zoteroUpdatesPath = path.join(root, 'integrations/zotero/updates.json');
    const existingUpdates = JSON.parse(await readFile(zoteroUpdatesPath, 'utf8'));
    const filteredUpdates = (existingUpdates?.addons?.[zoteroId]?.updates ?? []).filter(
        entry => entry?.version !== zoteroManifest.version,
    );
    await writeFile(zoteroUpdatesPath, JSON.stringify({
        addons: {
            [zoteroId]: {
                updates: filteredUpdates,
            },
        },
    }, null, 2));
    await assert.rejects(checkEcosystemMatrix({root, requireZoteroUpdates: true}), /missing entry for current manifest version/u);
    await writeFile(zoteroUpdatesPath, JSON.stringify({
        addons: {
            [zoteroId]: {
                updates: [{
                    version: zoteroManifest.version,
                    update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.44/fluent-read-0.0.44-zotero.xpi',
                    update_hash: `sha256:${'b'.repeat(64)}`,
                    applications: {
                        zotero: {
                            strict_min_version: zoteroManifest.applications.zotero.strict_min_version,
                            strict_max_version: zoteroManifest.applications.zotero.strict_max_version,
                        },
                    },
                }],
            },
        },
    }, null, 2));
    const strictOk = await checkEcosystemMatrix({root, requireZoteroUpdates: true});
    assert.equal(strictOk.ok, true);
    assert.equal(strictOk.zoteroUpdatesCount, 1);
});

test('release manifest embeds compatibilityMatrixSha256 and protocols summary when matrix is present', async t => {
    const root = await createMatrixFixture(t);
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const zotero = JSON.parse(await readFile(path.join(root, 'integrations/zotero/manifest.json'), 'utf8'));
    const obsidian = JSON.parse(await readFile(path.join(root, 'integrations/obsidian/manifest.json'), 'utf8'));
    const checked = await validateReleaseVersion({root, tag: `v${pkg.version}`, verifyMatrix: true});
    assert.match(checked.compatibilityMatrixSha256, /^[a-f0-9]{64}$/u);
    assert.equal(checked.protocols.credentials, 1);
    assert.deepEqual(checked.protocols.driveSync, [1, 2]);

    await mkdir(path.join(root, 'reports/release/assets'), {recursive: true});
    await mkdir(path.join(root, 'reports/release/fragments'), {recursive: true});
    for (const target of EXPECTED_TARGETS) {
        const version = target.startsWith('userscript') ? pkg.userscriptVersion
            : target === 'zotero' ? zotero.version
                : target === 'obsidian' ? obsidian.version : pkg.version;
        await writeFile(path.join(root, `reports/release/assets/${target}.zip`), `fixture-${target}`);
        await writeFile(path.join(root, `reports/release/fragments/${target}.json`), JSON.stringify({
            productVersion: pkg.version,
            userscriptVersion: pkg.userscriptVersion,
            assets: [{target, version, fileName: `${target}.zip`, signed: false, kind: 'fixture'}],
        }));
    }

    const finalized = await finalizeRelease({
        root,
        directory: path.join(root, 'reports/release'),
        tag: `v${pkg.version}`,
        repository: 'FluentRead/FluentRead',
        sourceCommit: 'b'.repeat(40),
    });
    assert.equal(finalized.compatibilityMatrixSha256, checked.compatibilityMatrixSha256);
    assert.deepEqual(finalized.protocols, checked.protocols);
});

test('detectZoteroDrift emits a non-blocking warning when sources change after the recorded tag and fails open when tag is missing', () => {
    const addonId = 'fluentread@fluentread.app';
    const updatesDoc = {
        addons: {
            [addonId]: {
                updates: [{
                    version: '0.0.40',
                    update_link: 'https://github.com/FluentRead/FluentRead/releases/download/v0.0.44/fluent-read-0.0.44-zotero.xpi',
                    update_hash: `sha256:${'a'.repeat(64)}`,
                    applications: {zotero: {strict_min_version: '7.0', strict_max_version: '10.*'}},
                }],
            },
        },
    };
    assert.ok(ZOTERO_DRIFT_PATHS.includes('integrations/zotero'));
    assert.ok(ZOTERO_DRIFT_PATHS.includes(':(exclude)integrations/zotero/updates.json'));
    for (const root of [
        'src/core',
        'src/features/document-translation',
        'src/features/information-highlight',
        'src/platform',
        'src/providers/translation',
        'src/services/translation',
        'src/shared',
        'src/features/selection-translation/dictionary/archiveTypes.d.ts',
    ]) {
        assert.ok(ZOTERO_DRIFT_PATHS.includes(root), `missing Zotero drift root: ${root}`);
    }

    const drift = detectZoteroDrift({
        zoteroVersion: '0.0.40',
        updatesDoc,
        addonId,
        runGit: args => {
            if (args[0] === 'rev-parse') return {status: 0, stdout: 'da584a6\n', stderr: ''};
            assert.equal(args[0], 'diff');
            assert.equal(args[2], 'v0.0.44..HEAD');
            return {
                status: 0,
                stdout: 'integrations/zotero/updates.json\nsrc/core/glossary/match.ts\nintegrations/zotero/engine.ts\n',
                stderr: '',
            };
        },
    });
    assert.equal(drift.tag, 'v0.0.44');
    assert.equal(drift.changedCount, 2);
    assert.deepEqual(drift.sampleFiles, ['src/core/glossary/match.ts', 'integrations/zotero/engine.ts']);
    assert.match(drift.message, /still 0\.0\.40 \(released at v0\.0\.44\)/u);

    const onlyUpdatesJson = detectZoteroDrift({
        zoteroVersion: '0.0.40',
        updatesDoc,
        addonId,
        runGit: args => ({status: 0, stdout: args[0] === 'rev-parse' ? 'da584a6\n' : 'integrations/zotero/updates.json\n', stderr: ''}),
    });
    assert.equal(onlyUpdatesJson, null);

    const missingTag = detectZoteroDrift({
        zoteroVersion: '0.0.40',
        updatesDoc,
        addonId,
        runGit: () => ({status: 1, stdout: '', stderr: ''}),
    });
    assert.equal(missingTag, null);

    const gitError = detectZoteroDrift({
        zoteroVersion: '0.0.40',
        updatesDoc,
        addonId,
        runGit: args => (args[0] === 'rev-parse' ? {status: 0, stdout: 'da584a6\n'} : {status: null, error: new Error('ENOENT')}),
    });
    assert.equal(gitError, null);
});
