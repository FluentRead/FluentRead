import assert from 'node:assert/strict';
import {createHash, createHmac} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    parseSyncUserscriptArgs,
    parseUserscriptMetadata,
    runUserscriptChannelSync,
    validateUserscriptArtifact,
} from '../scripts/release/sync-userscript-channels.mjs';
import {
    buildAltoolInvocation,
    parseSafariAppStoreArgs,
    runSafariAppStore,
    validateAppStoreCredentials,
} from '../scripts/release/safari-appstore.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FAKE_ASC_PEM = '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgDummyAscKeyBody\n-----END PRIVATE KEY-----';

function buildSampleUserscript({version = '2.0.2', extraHeader = ''} = {}) {
    return [
        '// ==UserScript==',
        '// @name         FluentRead',
        '// @namespace    https://fr.unmeta.cn/',
        `// @version      ${version}`,
        '// @updateURL    https://github.com/FluentRead/FluentRead/releases/latest/download/fluent-read.meta.js',
        '// @downloadURL  https://github.com/FluentRead/FluentRead/releases/latest/download/fluent-read.user.js',
        ...(extraHeader ? [extraHeader] : []),
        '// ==/UserScript==',
        '(function () { console.log("fluentread"); })();',
        '',
    ].join('\n');
}

test('parseUserscriptMetadata and validateUserscriptArtifact verify metadata, sidecar, manifest SHA-256, and reject @require', async t => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'fluentread-userscript-sync-'));
    t.after(() => rm(tmp, {recursive: true, force: true}));

    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({version: '0.0.44', userscriptVersion: '2.0.2'}));
    const outDir = path.join(tmp, '.output/userscript');
    await mkdir(outDir, {recursive: true});

    const scriptContent = buildSampleUserscript({version: '2.0.2'});
    const scriptPath = path.join(outDir, 'fluent-read.user.js');
    const metaPath = path.join(outDir, 'fluent-read.meta.js');
    await writeFile(scriptPath, scriptContent, 'utf8');

    const parsedMeta = parseUserscriptMetadata(scriptContent);
    assert.equal(parsedMeta.version, '2.0.2');
    assert.equal(parsedMeta.requires.length, 0);
    await writeFile(metaPath, parsedMeta.header, 'utf8');

    const digest = createHash('sha256').update(Buffer.from(scriptContent, 'utf8')).digest('hex');
    const manifestPath = path.join(tmp, 'release-manifest.json');
    await writeFile(manifestPath, JSON.stringify({
        schemaVersion: 1,
        assets: [{name: 'fluent-read.user.js', target: 'userscript', version: '2.0.2', sha256: digest}],
    }));

    const validated = await validateUserscriptArtifact({
        root: tmp,
        artifactPath: scriptPath,
        manifestPath,
    });
    assert.equal(validated.version, '2.0.2');
    assert.equal(validated.sha256, digest);
    assert.equal(validated.metaSidecarVerified, true);
    assert.equal(validated.manifestVerified, true);

    // Reject remote @require
    const badPath = path.join(outDir, 'bad.user.js');
    await writeFile(badPath, buildSampleUserscript({
        version: '2.0.2',
        extraHeader: '// @require      https://cdn.example.com/lib.js',
    }));
    await assert.rejects(
        () => validateUserscriptArtifact({root: tmp, artifactPath: badPath}),
        /must not declare remote @require/u,
    );
});

test('runUserscriptChannelSync signs webhooks with HMAC-SHA256, supports dry-run, and redacts secrets', async t => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'fluentread-userscript-channels-'));
    t.after(() => rm(tmp, {recursive: true, force: true}));

    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({version: '0.0.44', userscriptVersion: '2.0.2'}));
    const outDir = path.join(tmp, '.output/userscript');
    await mkdir(outDir, {recursive: true});
    const scriptContent = buildSampleUserscript({version: '2.0.2'});
    await writeFile(path.join(outDir, 'fluent-read.user.js'), scriptContent, 'utf8');

    const args = parseSyncUserscriptArgs(['--channels', 'greasyfork,scriptcat', '--verify-urls', '--dry-run']);
    assert.deepEqual(args.channels, ['greasyfork', 'scriptcat']);
    assert.equal(args.verifyUrls, true);
    assert.equal(args.dryRun, true);
    assert.throws(() => parseSyncUserscriptArgs(['--channels', 'openuserjs']), /Unsupported userscript channel/u);

    const env = {
        GREASYFORK_SCRIPT_ID: '501234',
        GREASYFORK_WEBHOOK_URL: 'https://greasyfork.org/en/users/123/webhook?token=SECRET_GF_URL_TOKEN',
        GREASYFORK_WEBHOOK_SECRET: 'SUPER_SECRET_GF_HMAC',
        SCRIPTCAT_SCRIPT_ID: '888',
        SCRIPTCAT_API_TOKEN: 'SUPER_SECRET_SC_TOKEN',
    };

    // Dry-run does not invoke fetch
    const drySummary = await runUserscriptChannelSync({dryRun: true}, {
        root: tmp,
        processEnv: env,
        log: () => {},
        fetchImpl: async () => {
            throw new Error('fetch must not run in dry-run');
        },
    });
    assert.equal(drySummary.dryRun, true);
    assert.equal(drySummary.channels.length, 2);
    assert.ok(drySummary.channels.every(c => c.dryRun && !c.synced));

    // Live sync verifies HEAD URLs, sends HMAC signature and Bearer token
    const requests = [];
    const liveSummary = await runUserscriptChannelSync({verifyUrls: true}, {
        root: tmp,
        processEnv: env,
        log: () => {},
        fetchImpl: async (url, init) => {
            requests.push({url, method: init.method, headers: init.headers, body: init.body});
            return {ok: true, status: 200};
        },
    });
    assert.equal(liveSummary.urlChecks.length, 2);
    assert.equal(liveSummary.channels.filter(c => c.synced).length, 2);

    const gfReq = requests.find(r => r.url.includes('greasyfork.org'));
    const expectedSig = `sha256=${createHmac('sha256', 'SUPER_SECRET_GF_HMAC').update(gfReq.body).digest('hex')}`;
    assert.equal(gfReq.headers['X-Hub-Signature-256'], expectedSig);

    const scReq = requests.find(r => r.url.includes('scriptcat.org'));
    assert.equal(scReq.headers.Authorization, 'Bearer SUPER_SECRET_SC_TOKEN');

    // Secret redaction on error
    await assert.rejects(
        () => runUserscriptChannelSync({}, {
            root: tmp,
            processEnv: env,
            log: () => {},
            fetchImpl: async url => {
                throw new Error(`Network failed at ${url} with SUPER_SECRET_GF_HMAC and SUPER_SECRET_SC_TOKEN`);
            },
        }),
        err => {
            assert.ok(!err.message.includes('SECRET_GF_URL_TOKEN'));
            assert.ok(!err.message.includes('SUPER_SECRET_GF_HMAC'));
            assert.ok(!err.message.includes('SUPER_SECRET_SC_TOKEN'));
            assert.ok(err.message.includes('[REDACTED]'));
            return true;
        },
    );
});

test('safari-appstore validates credentials, assembles secret-free altool commands, and works cleanly on Linux dry-run', async t => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'fluentread-safari-appstore-'));
    t.after(() => rm(tmp, {recursive: true, force: true}));

    const parsed = parseSafariAppStoreArgs(['--platform', 'macos', '--channel', 'appstore', '--validate-only', '--dry-run']);
    assert.equal(parsed.platform, 'macos');
    assert.equal(parsed.channel, 'appstore');
    assert.equal(parsed.validateOnly, true);
    assert.equal(parsed.dryRun, true);
    assert.throws(() => parseSafariAppStoreArgs(['--platform', 'android']), /Unsupported --platform/u);

    // API Key credential validation
    const apiKeyCreds = validateAppStoreCredentials({
        ASC_API_KEY_ID: 'AB12CD34EF',
        ASC_API_ISSUER_ID: '12345678-1234-1234-1234-1234567890ab',
        ASC_API_PRIVATE_KEY: FAKE_ASC_PEM,
    });
    assert.equal(apiKeyCreds.valid, true, apiKeyCreds.errors.join('; '));
    assert.equal(apiKeyCreds.authMode, 'api-key');

    // Invalid key ID & issuer rejected
    const badCreds = validateAppStoreCredentials({
        ASC_API_KEY_ID: 'bad',
        ASC_API_ISSUER_ID: 'not-a-uuid',
        ASC_API_PRIVATE_KEY: 'not-a-pem',
    });
    assert.equal(badCreds.valid, false);
    assert.ok(badCreds.errors.length >= 3);

    // Apple ID auth keeps password in env (@env:APPLE_APP_SPECIFIC_PASSWORD), never in argv
    const appleIdCreds = validateAppStoreCredentials({
        APPLE_ID: 'maintainer@fluentread.app',
        APPLE_APP_SPECIFIC_PASSWORD: 'abcd-efgh-ijkl-mnop',
    });
    assert.equal(appleIdCreds.valid, true);
    const appleIdInv = buildAltoolInvocation({
        artifactPath: '/tmp/FluentRead.pkg',
        platform: 'macos',
        validateOnly: true,
        credentials: appleIdCreds.resolved,
        baseEnv: {PATH: '/usr/bin'},
    });
    assert.ok(!appleIdInv.args.join(' ').includes('abcd-efgh-ijkl-mnop'));
    assert.ok(appleIdInv.args.includes('@env:APPLE_APP_SPECIFIC_PASSWORD'));
    assert.equal(appleIdInv.env.APPLE_APP_SPECIFIC_PASSWORD, 'abcd-efgh-ijkl-mnop');

    // Linux dry-run without certs or credentials succeeds cleanly (non-strict) and reports blockers
    const linuxDry = await runSafariAppStore({platform: 'both', dryRun: true}, {
        root: tmp,
        hostPlatform: 'linux',
        processEnv: {},
        log: () => {},
    });
    assert.equal(linuxDry.dryRun, true);
    assert.equal(linuxDry.readyToUpload, false);
    assert.ok(linuxDry.blockers.some(b => b.includes('requires macOS')));
    assert.equal(linuxDry.plannedInvocations.length, 2);

    // Live upload on mocked macOS writes ephemeral 0600 key file, invokes xcrun altool, and cleans up temp key dir
    const pkgPath = path.join(tmp, '.output/safari-exports/macos/FluentRead.pkg');
    await mkdir(path.dirname(pkgPath), {recursive: true});
    await writeFile(pkgPath, 'fake-macos-pkg-bytes');

    let observedKeyDir = null;
    let observedKeyFileExistsDuringCall = false;
    const macResult = await runSafariAppStore({
        platform: 'macos',
        validateOnly: true,
        dryRun: false,
    }, {
        root: tmp,
        hostPlatform: 'darwin',
        processEnv: {
            APPLE_TEAM_ID: 'ABCDE12345',
            ASC_API_KEY_ID: 'AB12CD34EF',
            ASC_API_ISSUER_ID: '12345678-1234-1234-1234-1234567890ab',
            ASC_API_PRIVATE_KEY: FAKE_ASC_PEM,
        },
        log: () => {},
        runCommand: (cmd, cmdArgs, opts) => {
            if (cmd === 'xcrun' && cmdArgs[0] === 'xcodebuild') return {status: 0, stdout: 'Xcode 16.2'};
            if (cmd === 'xcrun' && cmdArgs[0] === 'notarytool') return {status: 0, stdout: 'notarytool 1.0'};
            if (cmd === 'security') return {status: 0, stdout: '  1) ' + 'A'.repeat(40) + ' "Apple Distribution: FluentRead (ABCDE12345)"\n'};
            if (cmd === 'xcrun' && cmdArgs[0] === 'altool') {
                observedKeyDir = opts.env.API_PRIVATE_KEYS_DIR;
                observedKeyFileExistsDuringCall = existsSync(path.join(observedKeyDir, 'AuthKey_AB12CD34EF.p8'));
                assert.ok(!cmdArgs.join(' ').includes('PRIVATE KEY'));
                assert.equal(opts.env.ASC_API_PRIVATE_KEY, undefined);
                return {status: 0, stdout: '{"tool-version":"7.0"}'};
            }
            return {status: 0, stdout: ''};
        },
    });
    assert.equal(macResult.dryRun, false);
    assert.equal(macResult.executions.length, 1);
    assert.equal(observedKeyFileExistsDuringCall, true);
    assert.ok(observedKeyDir && !existsSync(observedKeyDir), 'ephemeral ASC private key dir must be cleaned up');
});

test('release workflows follow repo GitHub Actions security and version pinning contracts', async () => {
    const workflows = [
        '.github/workflows/release-prepare.yml',
        '.github/workflows/submit-stores.yml',
        '.github/workflows/store-review-watch.yml',
        '.github/workflows/release-safari.yml',
    ];
    for (const rel of workflows) {
        const content = await readFile(path.join(REPO_ROOT, rel), 'utf8');
        assert.ok(content.includes('actions/checkout@v6'), `${rel} must use actions/checkout@v6`);
        assert.ok(content.includes('persist-credentials: false'), `${rel} must set persist-credentials: false`);
        assert.ok(content.includes('actions/setup-node@v6'), `${rel} must use actions/setup-node@v6`);
        assert.ok(content.includes('node-version-file: .nvmrc'), `${rel} must pin node-version-file: .nvmrc`);
        assert.ok(/^\s*permissions:/mu.test(content), `${rel} must declare explicit permissions`);
        assert.ok(/^\s*concurrency:/mu.test(content), `${rel} must declare concurrency`);
        assert.ok(/timeout-minutes:/u.test(content), `${rel} must set timeout-minutes`);

        // Verify no ${{ inputs.* }} or ${{ github.event.* }} directly inside run: blocks or single-line run: commands
        const lines = content.split(/\r?\n/u);
        for (let idx = 0; idx < lines.length; idx += 1) {
            const line = lines[idx];
            const singleMatch = /^(\s*)run:\s*(.+)$/u.exec(line);
            if (!singleMatch) continue;
            const runIndent = singleMatch[1].length;
            const rhs = singleMatch[2].trim();
            if (rhs === '|' || rhs === '>') {
                for (let j = idx + 1; j < lines.length; j += 1) {
                    const bodyLine = lines[j];
                    if (bodyLine.trim() === '') continue;
                    const indent = bodyLine.length - bodyLine.trimStart().length;
                    if (indent <= runIndent) break;
                    assert.ok(!/\$\{\{\s*(?:inputs|github\.event)\./u.test(bodyLine),
                        `${rel}:${j + 1} must pass inputs/github.event via env:, never interpolate directly into run:`);
                }
            } else {
                assert.ok(!/\$\{\{\s*(?:inputs|github\.event)\./u.test(rhs),
                    `${rel}:${idx + 1} must pass inputs/github.event via env:, never interpolate directly into run:`);
            }
        }
    }
});
