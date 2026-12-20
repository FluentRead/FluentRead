import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    SUPPORTED_STORE_TARGETS,
    buildWxtSubmitInvocation,
    collectSecretValues,
    createAmoJwtToken,
    detectConfiguredTargets,
    loadEcosystemStoreDefaults,
    loadStoreEnv,
    normalizeStoreReviewState,
    parseEnvContent,
    parseStoreSubmitArgs,
    prepareFirefoxAmoMetadata,
    queryAmoAddonStatus,
    redactSecrets,
    resolveReleaseTag,
    runStoreSubmission,
    submitThunderbirdAtn,
    validateStoreCredentials,
    verifyDownloadedReleaseAssets,
} from '../scripts/release/submit-stores.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FAKE_PEM_SINGLE_LINE = '-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDummyKeyBody\\n-----END PRIVATE KEY-----\\n';
const FAKE_PEM_MULTILINE = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDummyKeyBody\n-----END PRIVATE KEY-----';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function createRepoFixture(t, {version = '0.0.44'} = {}) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'fluentread-store-submit-'));
    t.after(() => rm(tmp, {recursive: true, force: true}));

    const root = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    await mkdir(path.join(root, 'scripts/release'), {recursive: true});
    await mkdir(homeDir, {recursive: true});

    await cp(
        path.join(REPO_ROOT, 'scripts/release/ecosystem-compatibility.json'),
        path.join(root, 'scripts/release/ecosystem-compatibility.json'),
    );
    await writeFile(
        path.join(root, 'package.json'),
        `${JSON.stringify({name: 'fluentread-fixture', version}, null, 2)}\n`,
    );

    return {tmp, root, homeDir};
}

async function writeReleaseArtifacts(dir, {
    tag = 'v0.0.44',
    productVersion = '0.0.44',
    repository = 'FluentRead/FluentRead',
    prerelease = false,
    targets = ['chrome', 'edge', 'firefox'],
    corruptFile = null,
    omitChecksumFor = null,
} = {}) {
    const zipPayloads = new Map();
    if (targets.includes('chrome')) {
        zipPayloads.set(`fluent-read-${productVersion}-chrome.zip`, {
            target: 'chrome',
            bytes: Buffer.from(`PK\x03\x04chrome-${productVersion}`),
        });
    }
    if (targets.includes('edge')) {
        zipPayloads.set(`fluent-read-${productVersion}-edge.zip`, {
            target: 'edge',
            bytes: Buffer.from(`PK\x03\x04edge-${productVersion}`),
        });
    }
    if (targets.includes('firefox')) {
        zipPayloads.set(`fluent-read-${productVersion}-firefox.zip`, {
            target: 'firefox',
            bytes: Buffer.from(`PK\x03\x04firefox-${productVersion}`),
        });
        zipPayloads.set(`fluent-read-${productVersion}-sources.zip`, {
            target: 'firefox',
            bytes: Buffer.from(`PK\x03\x04sources-${productVersion}`),
        });
    }

    const assets = [];
    const checksumLines = [];
    for (const [name, {target, bytes}] of zipPayloads.entries()) {
        const digest = sha256(bytes);
        await writeFile(path.join(dir, name), corruptFile === name ? Buffer.concat([bytes, Buffer.from('X')]) : bytes);
        assets.push({
            name,
            target,
            version: productVersion,
            kind: name.endsWith('-sources.zip') ? 'firefox-sources-zip' : `${target}-zip`,
            signed: false,
            bytes: bytes.length,
            sha256: digest,
        });
        if (omitChecksumFor !== name) {
            checksumLines.push(`${digest}  ${name}`);
        }
    }

    const manifest = {
        schemaVersion: 1,
        workflow: 'automatic-release-packages',
        repository,
        tag,
        productVersion,
        prerelease,
        sourceCommit: 'a'.repeat(40),
        assets,
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(path.join(dir, 'release-manifest.json'), manifestBytes);
    if (omitChecksumFor !== 'release-manifest.json') {
        checksumLines.push(`${sha256(manifestBytes)}  release-manifest.json`);
    }
    checksumLines.sort();
    await writeFile(path.join(dir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`);
}

test('parseEnvContent parses comments, export prefix, quotes, inline comments, and escaped/multiline PEM keys', () => {
    const parsed = parseEnvContent([
        '# Leading comment',
        '',
        'export CHROME_PUBLISHER_ID=pub-12345 # trailing comment',
        `CHROME_SERVICE_ACCOUNT_PRIVATE_KEY="${FAKE_PEM_SINGLE_LINE}"`,
        "EDGE_CLIENT_ID='edge-client-id-value'",
        'EDGE_API_KEY=edge-secret-key',
        'FIREFOX_JWT_ISSUER=user:123456:789',
        'FIREFOX_JWT_SECRET="ff-secret-value"',
    ].join('\n'));

    assert.equal(parsed.CHROME_PUBLISHER_ID, 'pub-12345');
    assert.equal(parsed.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY, FAKE_PEM_MULTILINE);
    assert.equal(parsed.EDGE_CLIENT_ID, 'edge-client-id-value');
    assert.equal(parsed.EDGE_API_KEY, 'edge-secret-key');
    assert.equal(parsed.FIREFOX_JWT_ISSUER, 'user:123456:789');
    assert.equal(parsed.FIREFOX_JWT_SECRET, 'ff-secret-value');

    const multilineParsed = parseEnvContent(
        `CHROME_SERVICE_ACCOUNT_PRIVATE_KEY="${FAKE_PEM_MULTILINE}\n"\n`,
    );
    assert.equal(multilineParsed.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY, FAKE_PEM_MULTILINE);
});

test('loadStoreEnv respects default search order, process.env precedence, and CHROME_SERVICE_ACCOUNT_KEY_FILE loader', async t => {
    const {root, homeDir} = await createRepoFixture(t);
    const configDir = path.join(homeDir, '.config/fluentread');
    await mkdir(configDir, {recursive: true});

    const serviceAccountPath = path.join(configDir, 'chrome-sa.json');
    await writeFile(serviceAccountPath, JSON.stringify({
        type: 'service_account',
        client_email: 'publisher@fluentread.iam.gserviceaccount.com',
        private_key: `${FAKE_PEM_MULTILINE}\n`,
    }));

    // Create both ~/.config/fluentread/store-submit.env and repo-local .env.submit
    const homeEnvPath = path.join(configDir, 'store-submit.env');
    await writeFile(homeEnvPath, [
        'CHROME_PUBLISHER_ID=home-publisher',
        'CHROME_SERVICE_ACCOUNT_KEY_FILE=chrome-sa.json',
        'EDGE_PRODUCT_ID=home-edge-product',
    ].join('\n'));
    await writeFile(path.join(root, '.env.submit'), [
        'CHROME_PUBLISHER_ID=repo-publisher',
        'EDGE_PRODUCT_ID=repo-edge-product',
    ].join('\n'));

    // Home config takes precedence over repo-local .env.submit; processEnv overrides file.
    const loaded = await loadStoreEnv({
        root,
        homeDir,
        processEnv: {EDGE_PRODUCT_ID: 'override-edge-product'},
    });
    assert.equal(loaded.envFile, homeEnvPath);
    assert.equal(loaded.serviceAccountKeyFile, serviceAccountPath);
    assert.equal(loaded.env.CHROME_PUBLISHER_ID, 'home-publisher');
    assert.equal(loaded.env.CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL, 'publisher@fluentread.iam.gserviceaccount.com');
    assert.equal(loaded.env.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY, FAKE_PEM_MULTILINE);
    assert.equal(loaded.env.EDGE_PRODUCT_ID, 'override-edge-product');

    // Removing home env falls back to repo-local .env.submit
    await rm(homeEnvPath);
    const fallback = await loadStoreEnv({root, homeDir, processEnv: {}});
    assert.equal(fallback.envFile, path.join(root, '.env.submit'));
    assert.equal(fallback.env.CHROME_PUBLISHER_ID, 'repo-publisher');

    // Missing explicit --env-file fails closed
    await assert.rejects(
        () => loadStoreEnv({root, homeDir, envFile: 'nonexistent.env', processEnv: {}}),
        /Env file not found/u,
    );
});

test('resolveReleaseTag defaults to package.json version and enforces prerelease guard', async t => {
    const {root} = await createRepoFixture(t, {version: '0.0.44'});

    const fromPkg = await resolveReleaseTag({root});
    assert.equal(fromPkg.tag, 'v0.0.44');
    assert.equal(fromPkg.productVersion, '0.0.44');
    assert.equal(fromPkg.prerelease, false);
    assert.equal(fromPkg.source, 'package.json');

    await assert.rejects(
        () => resolveReleaseTag({root, tag: 'v0.0.44-preview.3'}),
        /Refusing prerelease tag/u,
    );
    await assert.rejects(
        () => resolveReleaseTag({root, tag: 'v0.0.44-rc.1'}),
        /Refusing prerelease tag/u,
    );

    const allowed = await resolveReleaseTag({root, tag: 'v0.0.44-preview.3', allowPrerelease: true});
    assert.equal(allowed.tag, 'v0.0.44-preview.3');
    assert.equal(allowed.productVersion, '0.0.44');
    assert.equal(allowed.prerelease, true);
    assert.equal(allowed.source, 'flag');
});

test('verifyDownloadedReleaseAssets validates SHA256SUMS.txt and release-manifest.json fail-closed', async t => {
    const {tmp} = await createRepoFixture(t);

    const validDir = path.join(tmp, 'valid');
    await mkdir(validDir);
    await writeReleaseArtifacts(validDir);
    const verified = await verifyDownloadedReleaseAssets({
        downloadDir: validDir,
        expectedTag: 'v0.0.44',
        expectedProductVersion: '0.0.44',
        targets: ['chrome', 'edge', 'firefox'],
    });
    assert.equal(verified.manifest.tag, 'v0.0.44');
    assert.equal(Object.keys(verified.digests).length, 5); // manifest + 4 zips

    // Corrupted ZIP fails SHA-256 check
    const corruptDir = path.join(tmp, 'corrupt');
    await mkdir(corruptDir);
    await writeReleaseArtifacts(corruptDir, {corruptFile: 'fluent-read-0.0.44-chrome.zip'});
    await assert.rejects(
        () => verifyDownloadedReleaseAssets({
            downloadDir: corruptDir,
            expectedTag: 'v0.0.44',
            expectedProductVersion: '0.0.44',
            targets: ['chrome'],
        }),
        /SHA-256 mismatch for fluent-read-0\.0\.44-chrome\.zip/u,
    );

    // Missing checksum entry fails closed
    const missingHashDir = path.join(tmp, 'missing-hash');
    await mkdir(missingHashDir);
    await writeReleaseArtifacts(missingHashDir, {omitChecksumFor: 'fluent-read-0.0.44-edge.zip'});
    await assert.rejects(
        () => verifyDownloadedReleaseAssets({
            downloadDir: missingHashDir,
            expectedTag: 'v0.0.44',
            expectedProductVersion: '0.0.44',
            targets: ['edge'],
        }),
        /Missing checksum entry in SHA256SUMS\.txt for fluent-read-0\.0\.44-edge\.zip/u,
    );

    // Prerelease manifest rejected without allowPrerelease
    const prereleaseDir = path.join(tmp, 'prerelease');
    await mkdir(prereleaseDir);
    await writeReleaseArtifacts(prereleaseDir, {tag: 'v0.0.44', prerelease: true});
    await assert.rejects(
        () => verifyDownloadedReleaseAssets({
            downloadDir: prereleaseDir,
            expectedTag: 'v0.0.44',
            expectedProductVersion: '0.0.44',
            allowPrerelease: false,
            targets: ['chrome'],
        }),
        /Refusing to submit prerelease manifest/u,
    );
});

test('validateStoreCredentials supports Chrome v2, Chrome v1.1 fallback, Edge, Firefox, defaults, and status guard', async t => {
    const defaults = await loadEcosystemStoreDefaults({root: REPO_ROOT});
    assert.equal(defaults.chromeExtensionId, 'djnlaiohfaaifbibleebjggkghlmcpcj');
    assert.equal(defaults.firefoxExtensionId, '{3096bd53-3bda-4556-b076-ebf47442a5c1}');
    assert.equal(defaults.firefoxAndroidDeclared, false);

    // Chrome v2 Service Account + Edge + Firefox with pre-filled Chrome & Firefox IDs
    const v2Check = validateStoreCredentials({
        targets: ['chrome', 'edge', 'firefox'],
        defaults,
        env: {
            CHROME_PUBLISHER_ID: 'pub-v2-id',
            CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL: 'sa@project.iam.gserviceaccount.com',
            CHROME_SERVICE_ACCOUNT_PRIVATE_KEY: FAKE_PEM_SINGLE_LINE,
            EDGE_PRODUCT_ID: 'edge-prod-id',
            EDGE_CLIENT_ID: 'edge-client-id',
            EDGE_API_KEY: 'edge-api-secret',
            FIREFOX_JWT_ISSUER: 'user:123:456',
            FIREFOX_JWT_SECRET: 'amo-jwt-secret',
        },
    });
    assert.equal(v2Check.valid, true, v2Check.errors.join('; '));
    assert.equal(v2Check.resolved.chrome.apiVersion, 'v2');
    assert.equal(v2Check.resolved.chrome.extensionId, 'djnlaiohfaaifbibleebjggkghlmcpcj');
    assert.equal(v2Check.resolved.chrome.serviceAccountPrivateKey, FAKE_PEM_MULTILINE);
    assert.equal(v2Check.resolved.firefox.extensionId, '{3096bd53-3bda-4556-b076-ebf47442a5c1}');
    assert.equal(v2Check.resolved.firefox.compatibility, 'firefox');

    // Chrome v1.1 OAuth fallback succeeds with deprecation warning
    const v1Check = validateStoreCredentials({
        targets: ['chrome'],
        defaults,
        env: {
            CHROME_CLIENT_ID: 'oauth-client-id',
            CHROME_CLIENT_SECRET: 'oauth-client-secret',
            CHROME_REFRESH_TOKEN: 'oauth-refresh-token',
        },
    });
    assert.equal(v1Check.valid, true);
    assert.equal(v1Check.resolved.chrome.apiVersion, 'v1.1');
    assert.ok(v1Check.warnings.some(w => w.includes('deprecated Chrome Web Store API v1.1')));

    // Status mode rejects Chrome v1.1 and non-Chrome-only targets
    const statusV1 = validateStoreCredentials({
        targets: ['chrome'],
        defaults,
        statusMode: true,
        env: {
            CHROME_CLIENT_ID: 'oauth-client-id',
            CHROME_CLIENT_SECRET: 'oauth-client-secret',
            CHROME_REFRESH_TOKEN: 'oauth-refresh-token',
        },
    });
    assert.equal(statusV1.valid, false);
    assert.ok(statusV1.errors.some(e => e.includes('--status requires Chrome Web Store API v2')));

    const statusFirefoxOnly = validateStoreCredentials({
        targets: ['firefox'],
        defaults,
        statusMode: true,
        env: {FIREFOX_JWT_ISSUER: 'user:1', FIREFOX_JWT_SECRET: 'secret'},
    });
    assert.equal(statusFirefoxOnly.valid, false);
    assert.ok(statusFirefoxOnly.errors.some(e => e.includes('only supports Chrome Web Store API v2')));

    // Firefox Android compatibility rejected when androidManifestDeclared === false
    const ffAndroid = validateStoreCredentials({
        targets: ['firefox'],
        defaults,
        env: {
            FIREFOX_JWT_ISSUER: 'user:1',
            FIREFOX_JWT_SECRET: 'secret',
            FIREFOX_COMPATIBILITY: 'firefox,android',
        },
    });
    assert.equal(ffAndroid.valid, false);
    assert.ok(ffAndroid.errors.some(e => e.includes('androidManifestDeclared: false')));

    // Mutually exclusive Chrome v2 access token vs email/key rejected
    const mutuallyExclusive = validateStoreCredentials({
        targets: ['chrome'],
        defaults,
        env: {
            CHROME_PUBLISHER_ID: 'pub-1',
            CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN: 'ya29.fake-token',
            CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL: 'sa@project.iam.gserviceaccount.com',
            CHROME_SERVICE_ACCOUNT_PRIVATE_KEY: FAKE_PEM_MULTILINE,
        },
    });
    assert.equal(mutuallyExclusive.valid, false);
    assert.ok(mutuallyExclusive.errors.some(e => e.includes('mutually exclusive')));

    // Missing Edge/Firefox credentials caught before spawning wxt submit
    const missingCreds = validateStoreCredentials({
        targets: ['edge', 'firefox'],
        defaults,
        env: {EDGE_PRODUCT_ID: 'only-product-id'},
    });
    assert.equal(missingCreds.valid, false);
    assert.ok(missingCreds.errors.some(e => e.includes('EDGE_CLIENT_ID') && e.includes('EDGE_API_KEY')));
    assert.ok(missingCreds.errors.some(e => e.includes('FIREFOX_JWT_ISSUER') && e.includes('FIREFOX_JWT_SECRET')));

    // detectConfiguredTargets ignores pre-filled IDs and detects only configured targets
    assert.deepEqual(detectConfiguredTargets({
        CHROME_EXTENSION_ID: defaults.chromeExtensionId,
        FIREFOX_EXTENSION_ID: defaults.firefoxExtensionId,
        EDGE_PRODUCT_ID: 'edge-1',
    }), ['edge']);
});

test('parseStoreSubmitArgs and buildWxtSubmitInvocation construct sanitized args without exposing secrets in argv', async () => {
    const parsed = parseStoreSubmitArgs([
        '--',
        '--tag', 'v0.0.44',
        '--targets', 'chrome,edge,firefox',
        '--dry-run',
        '--skip-submit-review',
    ]);
    assert.equal(parsed.tag, 'v0.0.44');
    assert.deepEqual(parsed.targets, ['chrome', 'edge', 'firefox']);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.skipSubmitReview, true);

    assert.throws(
        () => parseStoreSubmitArgs(['--status', '--dry-run']),
        /--dry-run cannot be combined with --status/u,
    );
    assert.throws(
        () => parseStoreSubmitArgs(['--targets', 'safari']),
        /Unsupported store target/u,
    );

    const defaults = await loadEcosystemStoreDefaults({root: REPO_ROOT});
    const creds = validateStoreCredentials({
        targets: ['chrome', 'edge', 'firefox'],
        defaults,
        env: {
            CHROME_PUBLISHER_ID: 'pub-id',
            CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL: 'sa@project.iam.gserviceaccount.com',
            CHROME_SERVICE_ACCOUNT_PRIVATE_KEY: FAKE_PEM_MULTILINE,
            EDGE_PRODUCT_ID: 'edge-prod',
            EDGE_CLIENT_ID: 'edge-client',
            EDGE_API_KEY: 'SUPER_SECRET_EDGE_KEY',
            FIREFOX_JWT_ISSUER: 'user:99:1',
            FIREFOX_JWT_SECRET: 'SUPER_SECRET_FF_JWT',
        },
    });

    const invocation = buildWxtSubmitInvocation({
        root: REPO_ROOT,
        baseEnv: {PATH: '/usr/bin', OPERA_ZIP: '/should/be/stripped.zip', CHROME_CLIENT_SECRET: 'leaked-ambient'},
        targets: ['chrome', 'edge', 'firefox'],
        credentials: creds.resolved,
        files: {
            chromeZip: '/tmp/fluent-read-0.0.44-chrome.zip',
            edgeZip: '/tmp/fluent-read-0.0.44-edge.zip',
            firefoxZip: '/tmp/fluent-read-0.0.44-firefox.zip',
            firefoxSourcesZip: '/tmp/fluent-read-0.0.44-sources.zip',
        },
        firefoxAmoMetadataPath: '/tmp/firefox-amo-metadata.json',
        dryRun: true,
        skipSubmitReview: true,
    });

    assert.ok(invocation.args.includes('--dry-run'));
    assert.ok(invocation.args.includes('--chrome-skip-submit-review'));
    assert.ok(invocation.args.includes('--edge-skip-submit-review'));
    assert.ok(invocation.args.includes('--firefox-skip-submit-review'));
    assert.equal(invocation.args[invocation.args.indexOf('--chrome-api-version') + 1], 'v2');
    assert.equal(invocation.args[invocation.args.indexOf('--firefox-compatibility') + 1], 'firefox');
    assert.equal(invocation.args[invocation.args.indexOf('--firefox-amo-metadata-file') + 1], '/tmp/firefox-amo-metadata.json');

    // Secrets MUST NOT appear in argv
    const joinedArgs = invocation.args.join(' ');
    assert.ok(!joinedArgs.includes('SUPER_SECRET_EDGE_KEY'));
    assert.ok(!joinedArgs.includes('SUPER_SECRET_FF_JWT'));
    assert.ok(!joinedArgs.includes('PRIVATE KEY'));

    // Secrets are supplied via child env, while unselected/ambient secrets are stripped
    assert.equal(invocation.env.EDGE_API_KEY, 'SUPER_SECRET_EDGE_KEY');
    assert.equal(invocation.env.FIREFOX_JWT_SECRET, 'SUPER_SECRET_FF_JWT');
    assert.equal(invocation.env.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY, FAKE_PEM_MULTILINE);
    assert.equal(invocation.env.OPERA_ZIP, '');
    assert.equal(invocation.env.CHROME_CLIENT_SECRET, undefined);

    // Status invocation
    const statusInvocation = buildWxtSubmitInvocation({
        root: REPO_ROOT,
        baseEnv: {PATH: '/usr/bin'},
        targets: ['chrome'],
        credentials: creds.resolved,
        statusMode: true,
    });
    assert.deepEqual(statusInvocation.args, [
        'submit',
        'status',
        '--chrome-api-version', 'v2',
        '--chrome-extension-id', 'djnlaiohfaaifbibleebjggkghlmcpcj',
        '--chrome-publisher-id', 'pub-id',
    ]);
    assert.equal(statusInvocation.env.CHROME_ZIP, '');
    assert.equal(statusInvocation.env.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY, FAKE_PEM_MULTILINE);
});

test('runStoreSubmission cleans up temp dir on failure and honors --keep-downloads on success', async t => {
    const {writeFileSync} = await import('node:fs');
    const {root, homeDir} = await createRepoFixture(t);
    const envFile = path.join(homeDir, '.config/fluentread/store-submit.env');
    await mkdir(path.dirname(envFile), {recursive: true});
    await writeFile(envFile, [
        'CHROME_PUBLISHER_ID=pub-e2e',
        'CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL=sa@fluentread.iam.gserviceaccount.com',
        `CHROME_SERVICE_ACCOUNT_PRIVATE_KEY="${FAKE_PEM_SINGLE_LINE}"`,
    ].join('\n'));

    let failedDownloadDir = null;
    await assert.rejects(
        () => runStoreSubmission({
            tag: 'v0.0.44',
            targets: ['chrome'],
            dryRun: true,
        }, {
            root,
            homeDir,
            processEnv: {PATH: '/usr/bin'},
            log: () => {},
            warn: () => {},
            runCommand: (command, args) => {
                if (command === 'gh') {
                    failedDownloadDir = args[args.indexOf('--dir') + 1];
                }
                return {status: 0};
            },
        }),
        /Missing downloaded release file/u,
    );
    assert.ok(failedDownloadDir && !existsSync(failedDownloadDir), 'temp download dir must be cleaned up on failure');

    let keptDownloadDir = null;
    const keptSummary = await runStoreSubmission({
        tag: 'v0.0.44',
        targets: ['chrome'],
        dryRun: true,
        keepDownloads: true,
    }, {
        root,
        homeDir,
        processEnv: {PATH: '/usr/bin'},
        log: () => {},
        warn: () => {},
        runCommand: (command, args) => {
            if (command === 'gh') {
                keptDownloadDir = args[args.indexOf('--dir') + 1];
                const chromeBytes = Buffer.from('PK\x03\x04chrome-keep');
                writeFileSync(path.join(keptDownloadDir, 'fluent-read-0.0.44-chrome.zip'), chromeBytes);
                const manifest = {
                    schemaVersion: 1,
                    workflow: 'automatic-release-packages',
                    repository: 'FluentRead/FluentRead',
                    tag: 'v0.0.44',
                    productVersion: '0.0.44',
                    prerelease: false,
                    sourceCommit: 'c'.repeat(40),
                    assets: [
                        {name: 'fluent-read-0.0.44-chrome.zip', target: 'chrome', version: '0.0.44', bytes: chromeBytes.length, sha256: sha256(chromeBytes)},
                    ],
                };
                const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
                writeFileSync(path.join(keptDownloadDir, 'release-manifest.json'), manifestBytes);
                writeFileSync(path.join(keptDownloadDir, 'SHA256SUMS.txt'), [
                    `${sha256(chromeBytes)}  fluent-read-0.0.44-chrome.zip`,
                    `${sha256(manifestBytes)}  release-manifest.json`,
                ].join('\n') + '\n');
            }
            return {status: 0};
        },
    });
    assert.equal(keptSummary.downloadDir, keptDownloadDir);
    assert.ok(keptDownloadDir && existsSync(keptDownloadDir), 'temp download dir kept when --keep-downloads is set');
});

test('runStoreSubmission happy path verifies default AMO metadata JSON, temp cleanup, and status mode without gh download', async t => {
    const {readFileSync, writeFileSync} = await import('node:fs');
    const {root, homeDir} = await createRepoFixture(t);
    const envFile = path.join(homeDir, '.config/fluentread/store-submit.env');
    await mkdir(path.dirname(envFile), {recursive: true});
    await writeFile(envFile, [
        'CHROME_PUBLISHER_ID=pub-e2e',
        'CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL=sa@fluentread.iam.gserviceaccount.com',
        `CHROME_SERVICE_ACCOUNT_PRIVATE_KEY="${FAKE_PEM_SINGLE_LINE}"`,
        'FIREFOX_JWT_ISSUER=user:123:456',
        'FIREFOX_JWT_SECRET=MY_TOP_SECRET_AMO_KEY_98765',
    ].join('\n'));

    const calls = [];
    const logs = [];
    let observedDownloadDir = null;
    let observedMetadata = null;

    const summary = await runStoreSubmission({
        targets: ['chrome', 'firefox'],
        dryRun: true,
        skipSubmitReview: true,
    }, {
        root,
        homeDir,
        processEnv: {PATH: '/usr/bin'},
        log: msg => logs.push(msg),
        warn: msg => logs.push(msg),
        runCommand: (command, args, options) => {
            calls.push({command, args, env: options.env});
            if (command === 'gh') {
                observedDownloadDir = args[args.indexOf('--dir') + 1];
                const chromeBytes = Buffer.from('PK\x03\x04chrome-0.0.44');
                const ffBytes = Buffer.from('PK\x03\x04firefox-0.0.44');
                const srcBytes = Buffer.from('PK\x03\x04sources-0.0.44');
                writeFileSync(path.join(observedDownloadDir, 'fluent-read-0.0.44-chrome.zip'), chromeBytes);
                writeFileSync(path.join(observedDownloadDir, 'fluent-read-0.0.44-firefox.zip'), ffBytes);
                writeFileSync(path.join(observedDownloadDir, 'fluent-read-0.0.44-sources.zip'), srcBytes);
                const manifest = {
                    schemaVersion: 1,
                    workflow: 'automatic-release-packages',
                    repository: 'FluentRead/FluentRead',
                    tag: 'v0.0.44',
                    productVersion: '0.0.44',
                    prerelease: false,
                    sourceCommit: 'b'.repeat(40),
                    assets: [
                        {name: 'fluent-read-0.0.44-chrome.zip', target: 'chrome', version: '0.0.44', bytes: chromeBytes.length, sha256: sha256(chromeBytes)},
                        {name: 'fluent-read-0.0.44-firefox.zip', target: 'firefox', version: '0.0.44', bytes: ffBytes.length, sha256: sha256(ffBytes)},
                        {name: 'fluent-read-0.0.44-sources.zip', target: 'firefox', version: '0.0.44', bytes: srcBytes.length, sha256: sha256(srcBytes)},
                    ],
                };
                const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
                writeFileSync(path.join(observedDownloadDir, 'release-manifest.json'), manifestBytes);
                writeFileSync(path.join(observedDownloadDir, 'SHA256SUMS.txt'), [
                    `${sha256(chromeBytes)}  fluent-read-0.0.44-chrome.zip`,
                    `${sha256(ffBytes)}  fluent-read-0.0.44-firefox.zip`,
                    `${sha256(srcBytes)}  fluent-read-0.0.44-sources.zip`,
                    `${sha256(manifestBytes)}  release-manifest.json`,
                ].join('\n') + '\n');
                return {status: 0};
            }
            const metaPath = args[args.indexOf('--firefox-amo-metadata-file') + 1];
            observedMetadata = JSON.parse(readFileSync(metaPath, 'utf8'));
            return {status: 0};
        },
    });

    assert.equal(summary.mode, 'submit');
    assert.equal(summary.tag, 'v0.0.44');
    assert.equal(summary.downloadDir, null);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].command, 'gh');
    assert.ok(calls[0].args.includes('fluent-read-0.0.44-chrome.zip'));
    assert.ok(calls[0].args.includes('fluent-read-0.0.44-firefox.zip'));
    assert.ok(calls[0].args.includes('fluent-read-0.0.44-sources.zip'));
    assert.ok(!calls[0].args.includes('fluent-read-0.0.44-edge.zip'));
    assert.ok(observedDownloadDir && !existsSync(observedDownloadDir), 'temp download dir cleaned up after submit');
    assert.ok(observedMetadata?.version?.approval_notes?.includes('scripts/amo/README.md'));
    assert.ok(logs.every(line => !line.includes('MY_TOP_SECRET_AMO_KEY_98765') && !line.includes('PRIVATE KEY')));

    // Status mode skips gh download completely
    const statusCalls = [];
    const statusSummary = await runStoreSubmission({status: true}, {
        root,
        homeDir,
        processEnv: {PATH: '/usr/bin'},
        log: () => {},
        warn: () => {},
        runCommand: (command, args, options) => {
            statusCalls.push({command, args, env: options.env});
            return {status: 0};
        },
    });
    assert.equal(statusSummary.mode, 'status');
    assert.equal(statusCalls.length, 1);
    assert.ok(statusCalls[0].command.endsWith(path.join('node_modules', '.bin', 'wxt')));
    assert.equal(statusCalls[0].args[0], 'submit');
    assert.equal(statusCalls[0].args[1], 'status');
});

test('prepareFirefoxAmoMetadata supports custom JSON metadata and wraps Markdown/text review notes', async t => {
    const {root, homeDir} = await createRepoFixture(t);
    const defaults = await loadEcosystemStoreDefaults({root});
    const downloadDir = path.join(root, 'reports/release/tmp-meta');
    await mkdir(downloadDir, {recursive: true});

    const mdPath = path.join(root, 'amo-notes.md');
    await writeFile(mdPath, 'Custom AMO reviewer instructions for v0.0.44\n');
    const wrappedJsonPath = await prepareFirefoxAmoMetadata({
        root,
        homeDir,
        downloadDir,
        firefoxNotesFile: mdPath,
        defaults,
    });
    const wrapped = JSON.parse(await readFile(wrappedJsonPath, 'utf8'));
    assert.deepEqual(wrapped, {version: {approval_notes: 'Custom AMO reviewer instructions for v0.0.44'}});

    const jsonPath = path.join(root, 'amo-meta.json');
    await writeFile(jsonPath, JSON.stringify({version: {approval_notes: 'Direct JSON notes'}}));
    const directPath = await prepareFirefoxAmoMetadata({
        root,
        homeDir,
        downloadDir,
        firefoxNotesFile: jsonPath,
        defaults,
    });
    assert.equal(directPath, jsonPath);

    // Invalid JSON metadata fails closed
    const badJsonPath = path.join(root, 'bad-amo-meta.json');
    await writeFile(badJsonPath, JSON.stringify(['not-an-object']));
    await assert.rejects(
        () => prepareFirefoxAmoMetadata({root, homeDir, downloadDir, firefoxNotesFile: badJsonPath, defaults}),
        /must be an object/u,
    );
});

test('redactSecrets masks PEM private keys and all secret env values in logs and errors', async t => {
    const env = {
        CHROME_SERVICE_ACCOUNT_PRIVATE_KEY: FAKE_PEM_MULTILINE,
        EDGE_API_KEY: 'edge-api-secret-xyz',
        FIREFOX_JWT_SECRET: 'firefox-jwt-secret-abc',
        CHROME_REFRESH_TOKEN: 'refresh-token-123',
    };
    const secrets = collectSecretValues(env);
    const raw = `Auth failed with key ${FAKE_PEM_MULTILINE}, escaped=${FAKE_PEM_SINGLE_LINE}, edge=edge-api-secret-xyz, ff=firefox-jwt-secret-abc, rt=refresh-token-123`;
    const redacted = redactSecrets(raw, secrets);

    assert.ok(!redacted.includes('MIIEvQIBADAN'));
    assert.ok(!redacted.includes('edge-api-secret-xyz'));
    assert.ok(!redacted.includes('firefox-jwt-secret-abc'));
    assert.ok(!redacted.includes('refresh-token-123'));
    assert.ok(redacted.includes('[REDACTED'));

    // Also verify runStoreSubmission redacts secrets if a spawned error message echoes one
    const {root, homeDir} = await createRepoFixture(t);
    await assert.rejects(
        () => runStoreSubmission({status: true}, {
            root,
            homeDir,
            processEnv: {
                CHROME_PUBLISHER_ID: 'pub-1',
                CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL: 'sa@project.iam.gserviceaccount.com',
                CHROME_SERVICE_ACCOUNT_PRIVATE_KEY: FAKE_PEM_MULTILINE,
                EDGE_API_KEY: 'LEAKED_EDGE_KEY_42',
            },
            log: () => {},
            warn: () => {},
            runCommand: () => ({
                status: 1,
                error: new Error(`Unexpected failure echoing LEAKED_EDGE_KEY_42 and ${FAKE_PEM_MULTILINE}`),
            }),
        }),
        error => {
            assert.ok(!error.message.includes('LEAKED_EDGE_KEY_42'));
            assert.ok(!error.message.includes('MIIEvQIBADAN'));
            assert.ok(error.message.includes('[REDACTED'));
            return true;
        },
    );

    // Ensure reports/release is clean if created in fixture
    if (existsSync(path.join(root, 'reports/release'))) {
        assert.deepEqual(await readdir(path.join(root, 'reports/release')), []);
    }
});

test('thunderbird ATN target supports credentials, ecosystem defaults, JWT signing, secret redaction, and XPI submission', async t => {
    assert.ok(SUPPORTED_STORE_TARGETS.includes('thunderbird'));

    const defaults = await loadEcosystemStoreDefaults({root: REPO_ROOT});
    assert.equal(defaults.thunderbirdExtensionId, '{a3fb7e32-c9a3-4211-90e0-197710bae017}');

    // detectConfiguredTargets ignores pre-filled THUNDERBIRD_EXTENSION_ID alone
    assert.deepEqual(detectConfiguredTargets({
        THUNDERBIRD_EXTENSION_ID: defaults.thunderbirdExtensionId,
    }), []);
    assert.deepEqual(detectConfiguredTargets({
        THUNDERBIRD_JWT_ISSUER: 'user:tb:1',
        THUNDERBIRD_JWT_SECRET: 'tb-secret-123',
    }), ['thunderbird']);

    // validateStoreCredentials validates thunderbird credentials and defaults extension ID
    const tbValid = validateStoreCredentials({
        targets: ['thunderbird'],
        defaults,
        env: {
            THUNDERBIRD_JWT_ISSUER: 'user:tb:1',
            THUNDERBIRD_JWT_SECRET: 'SUPER_SECRET_TB_JWT_KEY',
        },
    });
    assert.equal(tbValid.valid, true, tbValid.errors.join('; '));
    assert.equal(tbValid.resolved.thunderbird.extensionId, '{a3fb7e32-c9a3-4211-90e0-197710bae017}');
    assert.equal(tbValid.resolved.thunderbird.channel, 'listed');
    assert.equal(tbValid.resolved.thunderbird.apiBaseUrl, 'https://addons.thunderbird.net/api/v5');

    const tbInvalid = validateStoreCredentials({
        targets: ['thunderbird'],
        defaults,
        env: {
            THUNDERBIRD_JWT_ISSUER: 'user:tb:1',
            THUNDERBIRD_CHANNEL: 'beta',
            THUNDERBIRD_API_BASE_URL: 'http://insecure.thunderbird.net/api/v5',
        },
    });
    assert.equal(tbInvalid.valid, false);
    assert.ok(tbInvalid.errors.some(e => e.includes('THUNDERBIRD_JWT_SECRET')));
    assert.ok(tbInvalid.errors.some(e => e.includes('invalid THUNDERBIRD_CHANNEL')));
    assert.ok(tbInvalid.errors.some(e => e.includes('must use https://')));

    // Secret redaction includes THUNDERBIRD_JWT_SECRET
    const secrets = collectSecretValues({THUNDERBIRD_JWT_SECRET: 'SUPER_SECRET_TB_JWT_KEY'});
    assert.equal(redactSecrets('failed with SUPER_SECRET_TB_JWT_KEY', secrets), 'failed with [REDACTED]');

    // HS256 JWT creation produces standard 3-segment JWT
    const jwt = createAmoJwtToken({issuer: 'user:tb:1', secret: 'SUPER_SECRET_TB_JWT_KEY', nowSeconds: 1700000000, ttlSeconds: 120, jti: 'fixed-jti'});
    const [headerB64, payloadB64, sigB64] = jwt.split('.');
    assert.ok(headerB64 && payloadB64 && sigB64);
    assert.deepEqual(JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')), {alg: 'HS256', typ: 'JWT'});
    assert.deepEqual(JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')), {
        iss: 'user:tb:1',
        jti: 'fixed-jti',
        iat: 1700000000,
        exp: 1700000120,
    });

    // Dry-run and live mocked ATN upload/poll/submit
    const {tmp, root, homeDir} = await createRepoFixture(t);
    const xpiPath = path.join(tmp, 'fluent-read-0.0.44-thunderbird.xpi');
    const xpiBytes = Buffer.from('PK\x03\x04thunderbird-0.0.44');
    await writeFile(xpiPath, xpiBytes);

    const dryAtn = await submitThunderbirdAtn({
        credentials: tbValid.resolved.thunderbird,
        xpiPath,
        productVersion: '0.0.44',
        dryRun: true,
        fetchImpl: async () => {
            throw new Error('must not call fetch in dry-run');
        },
    });
    assert.equal(dryAtn.dryRun, true);
    assert.equal(dryAtn.submitted, false);
    assert.ok(dryAtn.versionEndpoint.includes(encodeURIComponent('{a3fb7e32-c9a3-4211-90e0-197710bae017}')));

    let pollCount = 0;
    const liveAtn = await submitThunderbirdAtn({
        credentials: tbValid.resolved.thunderbird,
        xpiPath,
        productVersion: '0.0.44',
        dryRun: false,
        pollIntervalMs: 0,
        fetchImpl: async (url, init) => {
            assert.ok(init.headers.Authorization.startsWith('JWT '));
            if (init.method === 'POST' && url.endsWith('/addons/upload/')) {
                return {ok: true, status: 201, json: async () => ({uuid: 'upload-uuid-1', processed: false, valid: false})};
            }
            if (init.method === 'GET' && url.includes('/addons/upload/upload-uuid-1/')) {
                pollCount += 1;
                return {ok: true, status: 200, json: async () => ({uuid: 'upload-uuid-1', processed: true, valid: true})};
            }
            if (init.method === 'POST' && url.endsWith('/versions/')) {
                const body = JSON.parse(init.body);
                assert.equal(body.upload, 'upload-uuid-1');
                assert.deepEqual(body.compatibility, ['thunderbird']);
                return {ok: true, status: 201, json: async () => ({id: 98765, version: '0.0.44'})};
            }
            throw new Error(`Unexpected ATN request: ${init.method} ${url}`);
        },
    });
    assert.equal(pollCount, 1);
    assert.equal(liveAtn.submitted, true);
    assert.equal(liveAtn.versionId, 98765);

    // queryAmoAddonStatus works for thunderbird and normalizes state
    const atnStatus = await queryAmoAddonStatus({
        target: 'thunderbird',
        extensionId: defaults.thunderbirdExtensionId,
        jwtIssuer: 'user:tb:1',
        jwtSecret: 'SUPER_SECRET_TB_JWT_KEY',
        fetchImpl: async url => {
            assert.ok(url.startsWith('https://addons.thunderbird.net/api/v5/addons/addon/'));
            return {ok: true, status: 200, json: async () => ({results: [{version: '0.0.44', file: {status: 'public'}}]})};
        },
    });
    assert.equal(atnStatus.state, 'published');
    assert.equal(normalizeStoreReviewState('awaiting_review'), 'pending');

    // runStoreSubmission with --targets thunderbird downloads .xpi, verifies SHA-256, and runs ATN submission without spawning wxt
    const {writeFileSync} = await import('node:fs');
    const commands = [];
    const tbSummary = await runStoreSubmission({
        tag: 'v0.0.44',
        targets: ['thunderbird'],
        dryRun: true,
    }, {
        root,
        homeDir,
        processEnv: {
            THUNDERBIRD_JWT_ISSUER: 'user:tb:1',
            THUNDERBIRD_JWT_SECRET: 'SUPER_SECRET_TB_JWT_KEY',
        },
        log: () => {},
        warn: () => {},
        runCommand: (command, args) => {
            commands.push({command, args});
            if (command === 'gh') {
                const dir = args[args.indexOf('--dir') + 1];
                writeFileSync(path.join(dir, 'fluent-read-0.0.44-thunderbird.xpi'), xpiBytes);
                const manifest = {
                    schemaVersion: 1,
                    workflow: 'automatic-release-packages',
                    repository: 'FluentRead/FluentRead',
                    tag: 'v0.0.44',
                    productVersion: '0.0.44',
                    prerelease: false,
                    sourceCommit: 'd'.repeat(40),
                    assets: [{
                        name: 'fluent-read-0.0.44-thunderbird.xpi',
                        target: 'thunderbird',
                        version: '0.0.44',
                        bytes: xpiBytes.length,
                        sha256: sha256(xpiBytes),
                    }],
                };
                const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
                writeFileSync(path.join(dir, 'release-manifest.json'), manifestBytes);
                writeFileSync(path.join(dir, 'SHA256SUMS.txt'), [
                    `${sha256(xpiBytes)}  fluent-read-0.0.44-thunderbird.xpi`,
                    `${sha256(manifestBytes)}  release-manifest.json`,
                ].join('\n') + '\n');
            }
            return {status: 0};
        },
    });
    assert.equal(commands.length, 1, 'only gh download should run when targeting thunderbird alone (no wxt submit)');
    assert.equal(commands[0].command, 'gh');
    assert.ok(commands[0].args.includes('fluent-read-0.0.44-thunderbird.xpi'));
    assert.equal(tbSummary.thunderbird.dryRun, true);
    assert.equal(tbSummary.command, null);
});
