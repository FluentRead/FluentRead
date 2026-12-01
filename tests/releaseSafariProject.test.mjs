import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    applyContainerGuide,
    applyDeploymentTargets,
    applyPrivacyManifest,
    applySafariBundleIdentifiers,
    applySafariMarketingVersions,
    buildSafariUnsigned,
    verifySafariEntitlements,
    verifySafariXcodeProject,
} from '../scripts/safari/package.mjs';
import {
    createExportOptionsPlist,
    parseCodeSigningIdentities,
    runSafariSigningPreflight,
} from '../scripts/safari/signing-preflight.mjs';
import {
    readSafariMarketingVersions,
    registerPrivacyManifestInPbxproj,
    validatePrivacyManifestXml,
} from '../scripts/safari/xcode-project.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FREE_PROVIDER_ORIGINS = JSON.parse(
    await readFile(path.join(REPO_ROOT, 'src/core/config/freeProviderOrigins.json'), 'utf8'),
);

async function writeValidSafariExtension(dir, version = '0.0.44') {
    await mkdir(path.join(dir, 'content-scripts/chunks'), {recursive: true});
    const manifest = {
        manifest_version: 2,
        name: '__MSG_extensionName__',
        description: '__MSG_extensionDescription__',
        default_locale: 'en',
        version,
        permissions: ['storage', 'unlimitedStorage', 'alarms', 'contextMenus', 'declarativeNetRequestWithHostAccess', '<all_urls>'],
        optional_permissions: Object.values(FREE_PROVIDER_ORIGINS).flat(),
        background: {page: 'safari-background.html', persistent: false},
        browser_action: {default_popup: 'popup.html', default_title: '__MSG_extensionToolbarTitle__'},
        browser_specific_settings: {safari: {strict_min_version: '26.0'}},
        content_scripts: [{matches: ['<all_urls>'], js: ['content-scripts/content.js']}],
        web_accessible_resources: ['content-scripts/chunks/*.js'],
    };
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    await writeFile(path.join(dir, 'safari-background.html'),
        '<!doctype html>\n<html>\n<head><meta charset="utf-8"></head>\n<body><script src="./background.js"></script></body>\n</html>\n');
    await writeFile(path.join(dir, 'background.js'),
        'globalThis.__MARKER = "__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:safari:mv2__";\n');
    await writeFile(path.join(dir, 'offscreen.html'),
        '<!doctype html><html><body><script type="module" src="/dom.js"></script></body></html>');
    await writeFile(path.join(dir, 'dom.js'), 'export const ok = true;\n');
    await writeFile(path.join(dir, 'popup.html'), '<!doctype html><html><body></body></html>');
    await writeFile(path.join(dir, 'content-scripts/content.js'), 'console.log("content");\n');
    await writeFile(path.join(dir, 'content-scripts/chunks/content.esm.js'), 'export async function __fluentReadBoot(){}\n');
    await writeFile(path.join(dir, 'content-scripts/chunks/supportedFrame.esm.js'),
        'export async function __fluentReadBoot(){ browser.runtime.getURL("content-scripts/supportedFrame.css"); }\n');
    await writeFile(path.join(dir, 'content-scripts/chunks/neteaseMailFrame.esm.js'), 'export async function __fluentReadBoot(){}\n');
    await writeFile(path.join(dir, 'content-scripts/chunks/videoSubtitleFrame.esm.js'), 'export async function __fluentReadBoot(){}\n');
}

function buildRealisticPbxproj(platform, {bundleId = 'org.example.FluentRead', macAppEntitlements = 'macOS (App)/macOS (App).entitlements', macExtEntitlements = 'macOS (Extension)/macOS (Extension).entitlements'} = {}) {
    let seq = 0;
    const id = () => (++seq).toString(16).toUpperCase().padStart(24, '0');
    const obj = (key, type, body) => `\t\t${key} /* ${type} */ = {\n\t\t\tisa = ${type};\n${body}\t\t};`;
    const section = (type, entries) => `/* Begin ${type} section */\n${entries.join('\n')}\n/* End ${type} section */`;

    const styleRefId = id();
    const styleBuildIds = (platform === 'both' ? [id(), id()] : [id()]);
    const fileRefs = [
        `\t\t${styleRefId} /* Style.css */ = {isa = PBXFileReference; lastKnownFileType = text.css; path = Style.css; sourceTree = "<group>"; };`,
    ];
    const buildFiles = styleBuildIds.map(bid =>
        `\t\t${bid} /* Style.css in Resources */ = {isa = PBXBuildFile; fileRef = ${styleRefId} /* Style.css */; };`);
    const groupId = id();
    const groups = [
        obj(groupId, 'PBXGroup', `\t\t\tchildren = (\n\t\t\t\t${styleRefId} /* Style.css */,\n\t\t\t);\n\t\t\tpath = Resources;\n`),
    ];
    const resourcePhases = styleBuildIds.map(bid => {
        const pid = id();
        return obj(pid, 'PBXResourcesBuildPhase', `\t\t\tfiles = (\n\t\t\t\t${bid} /* Style.css in Resources */,\n\t\t\t);\n`);
    });

    const configs = [], lists = [], targets = [], targetIds = [];
    const makeConfigs = (sdk, bId, entitlements) => {
        const listId = id();
        const ids = ['Debug', 'Release'].map(name => {
            const cid = id();
            const entLine = entitlements ? `\t\t\t\tCODE_SIGN_ENTITLEMENTS = "${entitlements}";\n` : '';
            const deployLines = '\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 15.0;\n\t\t\t\tMACOSX_DEPLOYMENT_TARGET = 10.14;\n';
            configs.push(obj(cid, 'XCBuildConfiguration',
                `\t\t\tbuildSettings = {\n${entLine}${deployLines}\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${bId};\n\t\t\t\tSDKROOT = ${sdk};\n\t\t\t};\n\t\t\tname = ${name};\n`));
            return `\t\t\t\t${cid} /* ${name} */,`;
        });
        lists.push(obj(listId, 'XCConfigurationList', `\t\t\tbuildConfigurations = (\n${ids.join('\n')}\n\t\t\t);\n`));
        return listId;
    };

    const projectId = id();
    const projectList = makeConfigs(platform === 'macos' ? 'macosx' : 'iphoneos', bundleId, null);
    for (const sdk of platform === 'both' ? ['macosx', 'iphoneos'] : [platform === 'ios' ? 'iphoneos' : 'macosx']) {
        for (const kind of ['application', 'app-extension']) {
            const tid = id();
            const ent = sdk === 'macosx' ? (kind === 'application' ? macAppEntitlements : macExtEntitlements) : null;
            const lid = makeConfigs(sdk, `${bundleId}${kind === 'app-extension' ? '.Extension' : ''}`, ent);
            targetIds.push(tid);
            targets.push(obj(tid, 'PBXNativeTarget',
                `\t\t\tbuildConfigurationList = ${lid} /* configurations */;\n\t\t\tname = "FluentRead ${kind} ${sdk}";\n\t\t\tproductType = "com.apple.product-type.${kind}";\n`));
        }
    }
    const project = obj(projectId, 'PBXProject',
        `\t\t\tbuildConfigurationList = ${projectList} /* configurations */;\n\t\t\ttargets = (\n${targetIds.map(k => `\t\t\t\t${k} /* target */,`).join('\n')}\n\t\t\t);\n`);

    return [
        section('PBXBuildFile', buildFiles),
        section('PBXFileReference', fileRefs),
        section('PBXGroup', groups),
        section('PBXNativeTarget', targets),
        section('PBXProject', [project]),
        section('PBXResourcesBuildPhase', resourcePhases),
        section('XCBuildConfiguration', configs),
        section('XCConfigurationList', lists),
    ].join('\n\n');
}

async function createSafariXcodeFixture(t, {platform = 'both', bundleId = 'org.example.FluentRead', includeNetworkClient = true} = {}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fluentread-safari-project-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const xcodeproj = path.join(root, 'FluentRead.xcodeproj');
    const appDir = platform === 'both' ? 'Shared (App)' : 'FluentRead';
    const extDir = platform === 'both' ? 'Shared (Extension)' : 'FluentRead Extension';

    await mkdir(xcodeproj, {recursive: true});
    await mkdir(path.join(root, appDir, 'Resources/Base.lproj'), {recursive: true});
    await writeFile(path.join(root, appDir, 'ViewController.swift'), 'class ViewController: NSObject {}');
    await writeFile(path.join(root, appDir, 'Resources/Base.lproj/Main.html'), '<html></html>');
    await writeFile(path.join(root, appDir, 'Resources/Style.css'), ':root {}');
    if (platform !== 'ios') {
        await writeFile(path.join(root, appDir, 'Resources/Script.js'), 'function show() {}');
    }

    const iosPlist = '<?xml version="1.0"?><plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>1.0</string><key>UIApplicationSceneManifest</key><dict/></dict></plist>\n';
    const macPlist = '<?xml version="1.0"?><plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>1.0</string></dict></plist>\n';
    if (platform === 'both') {
        await mkdir(path.join(root, 'iOS (App)'), {recursive: true});
        await mkdir(path.join(root, 'macOS (App)'), {recursive: true});
        await mkdir(path.join(root, 'macOS (Extension)'), {recursive: true});
        await writeFile(path.join(root, 'iOS (App)/Info.plist'), iosPlist);
        await writeFile(path.join(root, 'macOS (App)/Info.plist'), macPlist);
    } else if (platform === 'ios') {
        await writeFile(path.join(root, appDir, 'Info.plist'), iosPlist);
    } else {
        await mkdir(path.join(root, 'macOS (App)'), {recursive: true});
        await mkdir(path.join(root, 'macOS (Extension)'), {recursive: true});
        await writeFile(path.join(root, appDir, 'Info.plist'), macPlist);
    }

    if (platform !== 'ios') {
        const netClient = includeNetworkClient ? '\t<key>com.apple.security.network.client</key>\n\t<true/>\n' : '';
        const entXml = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>com.apple.security.app-sandbox</key>\n\t<true/>\n${netClient}</dict>\n</plist>\n`;
        await writeFile(path.join(root, 'macOS (App)/macOS (App).entitlements'), entXml);
        await writeFile(path.join(root, 'macOS (Extension)/macOS (Extension).entitlements'), entXml);
    }

    await writeValidSafariExtension(path.join(root, extDir, 'Resources'));
    const pbx = buildRealisticPbxproj(platform, {bundleId});
    await writeFile(path.join(xcodeproj, 'project.pbxproj'), pbx);
    return {root, xcodeproj, appDir, extDir};
}

test('PrivacyInfo.xcprivacy source passes Apple ITMS-91053 XML schema validation', async () => {
    const xml = await readFile(path.join(REPO_ROOT, 'scripts/safari/container/PrivacyInfo.xcprivacy'), 'utf8');
    assert.equal(validatePrivacyManifestXml(xml), true);
    assert.throws(() => validatePrivacyManifestXml(xml.replace('<false/>', '<true/>')), /NSPrivacyTracking = false/u);
});

test('applySafariMarketingVersions updates all native targets deterministically and rejects invalid versions', () => {
    const pbx = buildRealisticPbxproj('both');
    const updated = applySafariMarketingVersions(pbx, {marketingVersion: '0.0.44', buildNumber: '20261201'});
    const readback = readSafariMarketingVersions(updated, 'both');
    assert.equal(readback.marketingVersion, '0.0.44');
    assert.equal(readback.buildNumber, '20261201');
    assert.equal(readback.configurations.length, 8);

    // Updating a second time replaces in place cleanly
    const updated2 = applySafariMarketingVersions(updated, {marketingVersion: '1.2.3', buildNumber: '42'});
    assert.deepEqual(readSafariMarketingVersions(updated2, 'both').marketingVersion, '1.2.3');
    assert.deepEqual(readSafariMarketingVersions(updated2, 'both').buildNumber, '42');

    assert.throws(() => applySafariMarketingVersions(pbx, {marketingVersion: 'invalid', buildNumber: '1'}), /MARKETING_VERSION/u);
    assert.throws(() => applySafariMarketingVersions(pbx, {marketingVersion: '0.0.44', buildNumber: 'abc'}), /CURRENT_PROJECT_VERSION/u);
});

test('full cross-platform Safari Xcode project pipeline applies versions, privacy manifest, entitlements patch and passes verifySafariXcodeProject', async t => {
    const {root, xcodeproj} = await createSafariXcodeFixture(t, {platform: 'both', includeNetworkClient: false});
    const pbxPath = path.join(xcodeproj, 'project.pbxproj');
    const bundleId = 'org.fluentread.Safari';

    let pbx = await readFile(pbxPath, 'utf8');
    pbx = applyDeploymentTargets(pbx, 'both');
    pbx = applySafariBundleIdentifiers(pbx, bundleId, 'both');
    pbx = applySafariMarketingVersions(pbx, {marketingVersion: '0.0.44', buildNumber: '44', platform: 'both'});
    await writeFile(pbxPath, pbx);

    await applyContainerGuide(xcodeproj, bundleId, 'both');
    const privacy = await applyPrivacyManifest(xcodeproj, 'both');
    assert.match(privacy.fileRefId, /^[A-F0-9]{24}$/u);
    assert.equal(privacy.buildFileIds.length, 2);

    // Idempotent re-registration preserves deterministic IDs
    const secondPrivacy = await applyPrivacyManifest(xcodeproj, 'both');
    assert.equal(secondPrivacy.fileRefId, privacy.fileRefId);
    assert.deepEqual(secondPrivacy.buildFileIds, privacy.buildFileIds);

    // Without patch, missing network.client must fail; with patch: true it patches & verifies readback
    await assert.rejects(verifySafariEntitlements(xcodeproj, 'both', {patch: false}), /network\.client/u);
    const patchedEnt = await verifySafariEntitlements(xcodeproj, 'both', {patch: true});
    assert.equal(patchedEnt.verified, true);
    assert.ok(patchedEnt.files.every(f => f.appSandbox === true && f.networkClient === true && f.patched === true));

    // Full cross-platform project verification succeeds
    const audit = await verifySafariXcodeProject(root, {
        platform: 'both',
        bundleId,
        marketingVersion: '0.0.44',
        buildNumber: '44',
    });
    assert.equal(audit.verified, true);
    assert.equal(audit.signed, false);
    assert.equal(audit.notarized, false);
    assert.equal(audit.minimumSafari, '26.0');
    assert.deepEqual(audit.minimumOS, {ios: '26.0', macos: '14.0'});
    assert.equal(audit.privacyManifest.fileRefId, privacy.fileRefId);
});

test('verifySafariEntitlements rejects dangerous hardened-runtime or sandbox-bypass entitlements', async t => {
    const {root, xcodeproj} = await createSafariXcodeFixture(t, {platform: 'macos'});
    const entPath = path.join(root, 'macOS (Extension)/macOS (Extension).entitlements');
    const badXml = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>com.apple.security.app-sandbox</key>\n\t<true/>\n\t<key>com.apple.security.network.client</key>\n\t<true/>\n\t<key>com.apple.security.cs.allow-unsigned-executable-memory</key>\n\t<true/>\n</dict>\n</plist>\n`;
    await writeFile(entPath, badXml);
    await assert.rejects(verifySafariEntitlements(xcodeproj, 'macos'), /高风险 Safari entitlement/u);
});

test('buildSafariUnsigned invokes xcodebuild with CODE_SIGNING_ALLOWED=NO and reports signed: false', () => {
    const calls = [];
    const fakeRun = (cmd, args) => {
        calls.push({cmd, args});
        return {status: 0, stdout: 'BUILD SUCCEEDED', stderr: ''};
    };
    const result = buildSafariUnsigned('/tmp/FluentRead.xcodeproj', 'both', fakeRun);
    assert.equal(result.signed, false);
    assert.equal(result.notarized, false);
    assert.equal(result.unsignedBuildVerified, true);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(c => c.cmd === 'xcodebuild'
        && c.args.includes('CODE_SIGNING_ALLOWED=NO')
        && c.args.includes('CODE_SIGNING_REQUIRED=NO')));
});

test('signing-preflight distinguishes CI non-macOS boundary, ready macOS signing, and deterministic ExportOptions emission', async t => {
    // 1. Non-macOS CI environment: never fakes signing
    const linuxReport = await runSafariSigningPreflight({hostPlatform: 'linux', env: {}});
    assert.equal(linuxReport.ciSigningBoundary, 'unsigned-only-in-ci');
    assert.equal(linuxReport.readyForLocalSigning, false);
    assert.equal(linuxReport.signed, false);
    assert.equal(linuxReport.notarized, false);
    assert.ok(linuxReport.blockers.some(b => b.includes('require macOS')));

    // 2. macOS maintainer environment with valid TEAM_ID, xcodebuild, notarytool, and signing identity
    const outDir = await mkdtemp(path.join(os.tmpdir(), 'fluentread-export-options-'));
    t.after(() => rm(outDir, {recursive: true, force: true}));
    const fakeRun = (cmd, args) => {
        if (cmd === 'xcrun' && args[0] === 'xcodebuild') return {status: 0, stdout: 'Xcode 26.0\nBuild version 26A100\n'};
        if (cmd === 'xcrun' && args[0] === 'notarytool') return {status: 0, stdout: 'notarytool 1.0.0\n'};
        if (cmd === 'security') {
            return {
                status: 0,
                stdout: '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Example Org (TEAM123456)"\n     1 valid identities found\n',
            };
        }
        return {status: 1, stderr: 'unexpected'};
    };
    const macReport = await runSafariSigningPreflight({
        hostPlatform: 'darwin',
        teamId: 'TEAM123456',
        bundleId: 'org.example.FluentRead',
        platform: 'both',
        emitExportOptionsDir: outDir,
        run: fakeRun,
        env: {},
    });
    assert.equal(macReport.readyForLocalSigning, true);
    assert.equal(macReport.signed, false);
    assert.equal(macReport.notarized, false);
    assert.equal(macReport.checks.codeSigningIdentities.validCount, 1);
    assert.equal(macReport.emittedExportOptions.length, 2);
    const macPlist = await readFile(path.join(outDir, 'ExportOptions-macos.plist'), 'utf8');
    assert.ok(macPlist.includes('<string>TEAM123456</string>'));
    assert.ok(macPlist.includes('<key>org.example.FluentRead.Extension</key>'));

    // Pure helpers check
    assert.equal(parseCodeSigningIdentities('1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Distribution: Test" (CSSMERR_TP_CERT_EXPIRED)')[0].status, 'CSSMERR_TP_CERT_EXPIRED');
    assert.throws(() => createExportOptionsPlist({teamId: 'bad', bundleId: 'org.example.App', platform: 'macos'}), /TEAM_ID/u);
});

test('registerPrivacyManifestInPbxproj rejects missing Style.css anchor cleanly', () => {
    assert.throws(() => registerPrivacyManifestInPbxproj('empty pbxproj'), /锚点 Style\.css/u);
});
