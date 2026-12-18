import assert from 'node:assert/strict';
import {cp, mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    parseStorePreflightArgs,
    runStoreReviewPreflight,
} from '../scripts/release/store-review-preflight.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DESCRIPTIONS = JSON.parse(await readFile(path.join(REPO_ROOT, 'src/core/i18n/messages/product-descriptions.json'), 'utf8'));
const TOOLBAR_DESCRIPTIONS = JSON.parse(await readFile(path.join(REPO_ROOT, 'src/core/i18n/messages/toolbar-descriptions.json'), 'utf8'));
const FREE_PROVIDER_ORIGINS = JSON.parse(await readFile(path.join(REPO_ROOT, 'src/core/config/freeProviderOrigins.json'), 'utf8'));
const GOOGLE_CONSTANTS = await readFile(path.join(REPO_ROOT, 'src/platform/google-drive/constants.ts'), 'utf8');
const CHROME_PUBLIC_KEY = /GOOGLE_DRIVE_EXTENSION_PUBLIC_KEY\s*=\s*'([^']+)'/u.exec(GOOGLE_CONSTANTS)[1];
const CSP = "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';";

async function writeLocales(buildDir) {
    for (const [lang, description] of Object.entries(DESCRIPTIONS)) {
        const locale = lang === 'zh-CN' ? 'zh_CN' : lang === 'zh-TW' ? 'zh_TW' : lang.split('-')[0];
        const dir = path.join(buildDir, '_locales', locale);
        await mkdir(dir, {recursive: true});
        const name = locale.startsWith('zh') ? '流畅阅读' : 'FluentRead';
        await writeFile(path.join(dir, 'messages.json'), JSON.stringify({
            extensionName: {message: name},
            extensionDescription: {message: description},
            extensionToolbarTitle: {message: `${name} · ${TOOLBAR_DESCRIPTIONS[lang]}`},
        }));
    }
}

async function createStoreFixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fluentread-store-preflight-'));
    t.after(() => rm(root, {recursive: true, force: true}));

    for (const rel of [
        'package.json',
        'PRIVACY.md',
        'docs/en/guide/privacy.md',
        'docs/guide/privacy.md',
        'scripts/release/ecosystem-compatibility.json',
        'scripts/release/store-disclosures.json',
        'scripts/safari/container/PrivacyInfo.xcprivacy',
        'src/core/i18n/messages/product-descriptions.json',
        'src/core/i18n/messages/toolbar-descriptions.json',
    ]) {
        const dest = path.join(root, rel);
        await mkdir(path.dirname(dest), {recursive: true});
        await cp(path.join(REPO_ROOT, rel), dest);
    }

    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

    // Chrome build
    const chromeDir = path.join(root, '.output/chrome-mv3');
    await mkdir(chromeDir, {recursive: true});
    await writeLocales(chromeDir);
    await writeFile(path.join(chromeDir, 'manifest.json'), JSON.stringify({
        manifest_version: 3,
        version: pkg.version,
        name: '__MSG_extensionName__',
        description: '__MSG_extensionDescription__',
        default_locale: 'en',
        minimum_chrome_version: '137',
        action: {default_title: '__MSG_extensionToolbarTitle__'},
        key: CHROME_PUBLIC_KEY,
        oauth2: {client_id: '474699705334-7fua4hnkq1nmfu92cof0kdnmqsk5kth8.apps.googleusercontent.com', scopes: ['https://www.googleapis.com/auth/drive.appdata']},
        permissions: ['scripting', 'storage', 'unlimitedStorage', 'alarms', 'contextMenus', 'declarativeNetRequestWithHostAccess', 'identity', 'offscreen', 'sidePanel'],
        host_permissions: ['<all_urls>'],
        content_security_policy: {extension_pages: CSP},
    }));

    // Edge build
    const edgeDir = path.join(root, '.output/edge-mv3');
    await mkdir(edgeDir, {recursive: true});
    await writeLocales(edgeDir);
    await writeFile(path.join(edgeDir, 'manifest.json'), JSON.stringify({
        manifest_version: 3,
        version: pkg.version,
        name: '__MSG_extensionName__',
        description: '__MSG_extensionDescription__',
        default_locale: 'en',
        minimum_chrome_version: '137',
        action: {default_title: '__MSG_extensionToolbarTitle__'},
        permissions: ['scripting', 'storage', 'unlimitedStorage', 'alarms', 'contextMenus', 'declarativeNetRequestWithHostAccess', 'identity', 'offscreen', 'sidePanel'],
        host_permissions: ['<all_urls>'],
        content_security_policy: {extension_pages: CSP},
    }));

    // Firefox AMO build
    const firefoxDir = path.join(root, '.output/firefox-mv2');
    await mkdir(firefoxDir, {recursive: true});
    await writeLocales(firefoxDir);
    await writeFile(path.join(firefoxDir, 'manifest.json'), JSON.stringify({
        manifest_version: 2,
        version: pkg.version,
        name: '__MSG_extensionName__',
        description: '__MSG_extensionDescription__',
        default_locale: 'en',
        browser_action: {default_title: '__MSG_extensionToolbarTitle__'},
        permissions: ['storage', 'unlimitedStorage', 'alarms', 'contextMenus', 'declarativeNetRequestWithHostAccess', 'identity', '<all_urls>'],
        optional_permissions: ['downloads'],
        content_security_policy: CSP,
        browser_specific_settings: {
            gecko: {
                id: '{3096bd53-3bda-4556-b076-ebf47442a5c1}',
                strict_min_version: '140.0',
                data_collection_permissions: {
                    required: ['websiteContent', 'authenticationInfo', 'personalCommunications'],
                },
            },
        },
    }));

    // Safari build
    const safariDir = path.join(root, '.output/safari-mv2');
    await mkdir(path.join(safariDir, 'content-scripts/chunks'), {recursive: true});
    await writeLocales(safariDir);
    await writeFile(path.join(safariDir, 'manifest.json'), JSON.stringify({
        manifest_version: 2,
        version: pkg.version,
        name: '__MSG_extensionName__',
        description: '__MSG_extensionDescription__',
        default_locale: 'en',
        permissions: ['storage', 'unlimitedStorage', 'alarms', 'contextMenus', 'declarativeNetRequestWithHostAccess', '<all_urls>'],
        optional_permissions: Object.values(FREE_PROVIDER_ORIGINS).flat(),
        background: {page: 'safari-background.html', persistent: false},
        browser_action: {default_popup: 'popup.html', default_title: '__MSG_extensionToolbarTitle__'},
        browser_specific_settings: {safari: {strict_min_version: '26.0'}},
        content_security_policy: CSP,
        content_scripts: [{matches: ['<all_urls>'], js: ['content-scripts/content.js']}],
        web_accessible_resources: ['content-scripts/chunks/*.js'],
    }));
    await writeFile(path.join(safariDir, 'safari-background.html'),
        '<!doctype html>\n<html>\n<head><meta charset="utf-8"></head>\n<body><script src="./background.js"></script></body>\n</html>\n');
    await writeFile(path.join(safariDir, 'background.js'),
        'globalThis.__M="__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:safari:mv2__";\n');
    await writeFile(path.join(safariDir, 'offscreen.html'),
        '<!doctype html><html><body><script type="module" src="/dom.js"></script></body></html>');
    await writeFile(path.join(safariDir, 'dom.js'), 'export const ok = true;\n');
    await writeFile(path.join(safariDir, 'popup.html'), '<!doctype html><html><body></body></html>');
    await writeFile(path.join(safariDir, 'content-scripts/content.js'), 'console.log("safari");\n');
    await writeFile(path.join(safariDir, 'content-scripts/chunks/content.esm.js'), 'export async function __fluentReadBoot(){}\n');
    await writeFile(path.join(safariDir, 'content-scripts/chunks/supportedFrame.esm.js'),
        'export async function __fluentReadBoot(){ browser.runtime.getURL("content-scripts/supportedFrame.css"); }\n');
    await writeFile(path.join(safariDir, 'content-scripts/chunks/neteaseMailFrame.esm.js'), 'export async function __fluentReadBoot(){}\n');
    await writeFile(path.join(safariDir, 'content-scripts/chunks/videoSubtitleFrame.esm.js'), 'export async function __fluentReadBoot(){}\n');

    return root;
}

test('store review preflight validates all 4 targets and emits deterministic JSON and review notes', async t => {
    const root = await createStoreFixture(t);
    const amoReportPath = path.join(root, 'amo-report.json');
    await writeFile(amoReportPath, JSON.stringify({
        errors: [],
        warnings: [
            {code: 'ANDROID_STRICT_MIN_VERSION', file: 'manifest.json', message: 'Android requires 142.0'},
            {code: 'KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION', file: 'manifest.json', message: 'Manifest key not supported by the specified minimum Firefox for Android version'},
            {code: 'UNSAFE_VAR_ASSIGNMENT', file: 'chunks/vue.js', message: 'Static template'},
        ],
        notices: [],
    }));

    const outDir = path.join(root, 'reports/release/preflight');
    const summary = await runStoreReviewPreflight({
        root,
        targets: ['all'],
        outDir,
        amoLintReport: amoReportPath,
    });
    assert.equal(summary.passed, true);
    assert.equal(summary.results.length, 4);

    for (const target of ['chrome', 'edge', 'firefox-amo', 'safari']) {
        const jsonReport = JSON.parse(await readFile(path.join(outDir, `${target}-preflight.json`), 'utf8'));
        const notes = await readFile(path.join(outDir, `${target}-review-notes.md`), 'utf8');
        assert.equal(jsonReport.passed, true, `${target} should pass`);
        assert.equal(jsonReport.signed, false);
        assert.equal(jsonReport.storeSubmissionPerformed, false);
        assert.ok(notes.includes(`FluentRead Store Review Notes — ${target}`));
    }
    const ffReport = JSON.parse(await readFile(path.join(outDir, 'firefox-amo-preflight.json'), 'utf8'));
    assert.equal(ffReport.amoLint.androidWarnings.count, 2);
    assert.deepEqual(ffReport.amoLint.androidWarnings.codes, ['ANDROID_STRICT_MIN_VERSION', 'KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION']);
    assert.deepEqual(ffReport.amoLint.undocumentedWarningCodes, []);
    const safariNotes = await readFile(path.join(outDir, 'safari-review-notes.md'), 'utf8');
    assert.ok(safariNotes.includes('LSApplicationCategoryType'));
    assert.ok(safariNotes.includes('ITSAppUsesNonExemptEncryption'));
    assert.ok(safariNotes.includes('Suggested App Store Reviewer Test Steps'));
});

test('store review preflight catches undocumented permissions, Edge Chrome-field leakage and AMO linter errors', async t => {
    await t.test('undocumented permission fails Chrome preflight', async subtest => {
        const root = await createStoreFixture(subtest);
        const manifestPath = path.join(root, '.output/chrome-mv3/manifest.json');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        manifest.permissions.push('bookmarks');
        await writeFile(manifestPath, JSON.stringify(manifest));
        const res = await runStoreReviewPreflight({root, targets: ['chrome']});
        assert.equal(res.passed, false);
        assert.ok(res.results[0].errors.some(err => err.includes('Undocumented permission "bookmarks"')));
    });

    await t.test('Chrome OAuth leakage fails Edge preflight', async subtest => {
        const root = await createStoreFixture(subtest);
        const manifestPath = path.join(root, '.output/edge-mv3/manifest.json');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        manifest.oauth2 = {client_id: 'leaked'};
        manifest.permissions.push('messagesModify');
        await writeFile(manifestPath, JSON.stringify(manifest));
        const res = await runStoreReviewPreflight({root, targets: ['edge']});
        assert.equal(res.passed, false);
        assert.ok(res.results[0].errors.some(err => err.includes('Chrome key or oauth2')));
        assert.ok(res.results[0].errors.some(err => err.includes('not authorized for target "edge"')));
    });

    await t.test('AMO blocking errors, undocumented warning codes, malformed report, and unexpected gecko_android fail Firefox preflight', async subtest => {
        const root = await createStoreFixture(subtest);
        const manifestPath = path.join(root, '.output/firefox-mv2/manifest.json');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        manifest.browser_specific_settings.gecko_android = {strict_min_version: '142.0'};
        await writeFile(manifestPath, JSON.stringify(manifest));
        const amoReportPath = path.join(root, 'amo-errors.json');
        await writeFile(amoReportPath, JSON.stringify({errors: [{code: 'MANIFEST_INVALID'}], warnings: [], notices: []}));
        const res = await runStoreReviewPreflight({root, targets: ['firefox-amo'], amoLintReport: amoReportPath});
        assert.equal(res.passed, false);
        assert.ok(res.results[0].errors.some(err => err.includes('gecko_android')));
        assert.ok(res.results[0].errors.some(err => err.includes('blocking error')));

        // Undocumented AMO warning code must fail preflight (passed === false)
        delete manifest.browser_specific_settings.gecko_android;
        await writeFile(manifestPath, JSON.stringify(manifest));
        const undocReportPath = path.join(root, 'amo-undoc-warning.json');
        await writeFile(undocReportPath, JSON.stringify({
            errors: [],
            warnings: [{code: 'UNDOCUMENTED_SECURITY_WARNING', file: 'background.js', message: 'Unexpected rule'}],
            notices: [],
        }));
        const undocRes = await runStoreReviewPreflight({root, targets: ['firefox-amo'], amoLintReport: undocReportPath});
        assert.equal(undocRes.passed, false);
        assert.ok(undocRes.results[0].errors.some(err => err.includes('undocumented warning code(s): UNDOCUMENTED_SECURITY_WARNING')));

        // Malformed AMO report (missing notices / non-array warnings) must fail preflight
        const malformedPath = path.join(root, 'amo-malformed.json');
        await writeFile(malformedPath, JSON.stringify({errors: [], warnings: {}}));
        const malformedRes = await runStoreReviewPreflight({root, targets: ['firefox-amo'], amoLintReport: malformedPath});
        assert.equal(malformedRes.passed, false);
        assert.ok(malformedRes.results[0].errors.some(err => err.includes('Invalid addons-linter report')));
    });

    await t.test('optional-only permission in mandatory permissions and stale manifest.version fail preflight', async subtest => {
        const root = await createStoreFixture(subtest);
        // Move Firefox optional 'downloads' into mandatory permissions
        const ffManifestPath = path.join(root, '.output/firefox-mv2/manifest.json');
        const ffManifest = JSON.parse(await readFile(ffManifestPath, 'utf8'));
        ffManifest.permissions.push('downloads');
        ffManifest.optional_permissions = [];
        await writeFile(ffManifestPath, JSON.stringify(ffManifest));
        const ffRes = await runStoreReviewPreflight({root, targets: ['firefox-amo']});
        assert.equal(ffRes.passed, false);
        assert.ok(ffRes.results[0].errors.some(err => err.includes('must be declared in optional_permissions')));

        // Unexpected optional data_collection_permissions entry must fail Firefox preflight
        ffManifest.permissions = ffManifest.permissions.filter(p => p !== 'downloads');
        ffManifest.optional_permissions = ['downloads'];
        ffManifest.browser_specific_settings.gecko.data_collection_permissions.optional = ['personallyIdentifyingInfo'];
        await writeFile(ffManifestPath, JSON.stringify(ffManifest));
        const ffOptRes = await runStoreReviewPreflight({root, targets: ['firefox-amo']});
        assert.equal(ffOptRes.passed, false);
        assert.ok(ffOptRes.results[0].errors.some(err => err.includes('data_collection_permissions.optional mismatch')));

        // Broken privacySection anchor and missing privacySection document must fail preflight
        const disclosuresPath = path.join(root, 'scripts/release/store-disclosures.json');
        const originalDisclosures = await readFile(disclosuresPath, 'utf8');
        const brokenAnchorDisclosures = JSON.parse(originalDisclosures);
        brokenAnchorDisclosures.permissions.downloads.privacySection = 'docs/en/guide/privacy.md#nonexistent-anchor';
        await writeFile(disclosuresPath, JSON.stringify(brokenAnchorDisclosures, null, 2));
        const brokenAnchorRes = await runStoreReviewPreflight({root, targets: ['chrome']});
        assert.equal(brokenAnchorRes.passed, false);
        assert.ok(brokenAnchorRes.results[0].errors.some(err => err.includes('Broken privacySection anchor "#nonexistent-anchor"')));

        const missingDocDisclosures = JSON.parse(originalDisclosures);
        missingDocDisclosures.permissions.storage.privacySection = 'docs/en/guide/missing-privacy.md#what-stays-local';
        await writeFile(disclosuresPath, JSON.stringify(missingDocDisclosures, null, 2));
        const missingDocRes = await runStoreReviewPreflight({root, targets: ['chrome']});
        assert.equal(missingDocRes.passed, false);
        assert.ok(missingDocRes.results[0].errors.some(err => err.includes('Missing privacySection document "docs/en/guide/missing-privacy.md"')));

        const traversalDisclosures = JSON.parse(originalDisclosures);
        traversalDisclosures.permissions.storage.privacySection = '../outside.md#heading';
        await writeFile(disclosuresPath, JSON.stringify(traversalDisclosures, null, 2));
        const traversalRes = await runStoreReviewPreflight({root, targets: ['chrome']});
        assert.equal(traversalRes.passed, false);
        assert.ok(traversalRes.results[0].errors.some(err => err.includes('escapes repository root')));
        await writeFile(disclosuresPath, originalDisclosures);

        // Stale manifest.version across Chrome/Edge/Firefox/Safari
        for (const [target, rel] of [
            ['chrome', '.output/chrome-mv3/manifest.json'],
            ['edge', '.output/edge-mv3/manifest.json'],
            ['firefox-amo', '.output/firefox-mv2/manifest.json'],
            ['safari', '.output/safari-mv2/manifest.json'],
        ]) {
            const p = path.join(root, rel);
            const m = JSON.parse(await readFile(p, 'utf8'));
            m.version = '0.0.1';
            await writeFile(p, JSON.stringify(m));
            const res = await runStoreReviewPreflight({root, targets: [target]});
            assert.equal(res.passed, false);
            assert.ok(res.results[0].errors.some(err => err.includes('manifest.version mismatch')), `${target} should fail version mismatch`);
        }
    });
});

test('CLI argument parser validates required --target and optional flags', () => {
    assert.deepEqual(
        parseStorePreflightArgs(['--target', 'chrome', '--target', 'safari', '--out-dir', 'tmp/out']),
        {targets: ['chrome', 'safari'], outDir: 'tmp/out', dirs: {}},
    );
    assert.deepEqual(parseStorePreflightArgs(['--help']), {help: true});
    assert.throws(() => parseStorePreflightArgs([]), /--target/u);
    assert.throws(() => parseStorePreflightArgs(['--unknown', 'x']), /Unknown option/u);
});
