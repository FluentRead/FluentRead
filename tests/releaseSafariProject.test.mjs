import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {
    DEFAULT_MACOS_APP_CATEGORY,
    SAFARI_LOCALIZED_DISPLAY_NAMES,
    applyContainerGuide,
    applyDeploymentTargets,
    applyPrivacyManifest,
    applySafariAppStoreMetadata,
    applySafariBundleIdentifiers,
    applySafariLocalizedDisplayNames,
    applySafariMarketingVersions,
    buildSafariUnsigned,
    readMacOSSafariXCProject,
    readSafariXCProject,
    registerLocalizedInfoPlistInPbxproj,
    registerLocalizedInfoPlistInXCProject,
    registerPrivacyManifestInXCProject,
    resolveXcodeProjectFile,
    syncSafariContainerIcon,
    updateMacOSSafariXCProject,
    updateSafariXCProject,
    verifySafariAppStoreMetadata,
    verifySafariEntitlements,
    verifySafariLocalizedDisplayNames,
    verifySafariManifest,
    verifySafariXcodeProject,
} from '../scripts/safari/package.mjs';
import {
    classifyCodeSigningIdentity,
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

test('verifySafariEntitlements handles XML comments, <true />, empty <dict/> patching and rejects conditional CODE_SIGN_ENTITLEMENTS', async t => {
    // 1. Commented-out app-sandbox must NOT satisfy required entitlement, while <true /> with space works
    await t.test('comments ignored and <true /> accepted', async subtest => {
        const {root, xcodeproj} = await createSafariXcodeFixture(subtest, {platform: 'macos'});
        const entPath = path.join(root, 'macOS (Extension)/macOS (Extension).entitlements');
        const commentedMissing = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<!-- <key>com.apple.security.app-sandbox</key><true/> -->\n\t<key>com.apple.security.network.client</key>\n\t<true />\n</dict>\n</plist>\n';
        await writeFile(entPath, commentedMissing);
        await assert.rejects(verifySafariEntitlements(xcodeproj, 'macos', {patch: false}), /app-sandbox/u);

        const validWithCommentedDanger = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<!-- <key>com.apple.security.cs.allow-jit</key><true/> -->\n\t<key>com.apple.security.app-sandbox</key>\n\t<true />\n\t<key>com.apple.security.network.client</key>\n\t<true />\n</dict>\n</plist>\n';
        await writeFile(entPath, validWithCommentedDanger);
        const ok = await verifySafariEntitlements(xcodeproj, 'macos', {patch: false});
        assert.equal(ok.verified, true);
    });

    // 2. Empty <dict/> is expanded cleanly when patch: true
    await t.test('empty <dict/> expanded on patch', async subtest => {
        const {root, xcodeproj} = await createSafariXcodeFixture(subtest, {platform: 'macos'});
        const entPath = path.join(root, 'macOS (App)/macOS (App).entitlements');
        await writeFile(entPath, '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict/>\n</plist>\n');
        await assert.rejects(verifySafariEntitlements(xcodeproj, 'macos', {patch: false}), /app-sandbox/u);
        const patched = await verifySafariEntitlements(xcodeproj, 'macos', {patch: true});
        assert.equal(patched.verified, true);
        const readback = await readFile(entPath, 'utf8');
        assert.ok(readback.includes('<dict>') && readback.includes('com.apple.security.app-sandbox') && readback.includes('com.apple.security.network.client'));
    });

    // 3. Conditional CODE_SIGN_ENTITLEMENTS[...] rejected at both project-level and target-level
    await t.test('conditional CODE_SIGN_ENTITLEMENTS rejected', async subtest => {
        const {xcodeproj} = await createSafariXcodeFixture(subtest, {platform: 'macos'});
        const pbxPath = path.join(xcodeproj, 'project.pbxproj');
        const pbx = await readFile(pbxPath, 'utf8');
        await writeFile(pbxPath, pbx.replace('SDKROOT = macosx;', 'SDKROOT = macosx;\n\t\t\t\t"CODE_SIGN_ENTITLEMENTS[sdk=macosx*]" = "override.entitlements";'));
        await assert.rejects(verifySafariEntitlements(xcodeproj, 'macos'), /条件 CODE_SIGN_ENTITLEMENTS 覆盖/u);

        // Target-level conditional override also rejected
        await writeFile(pbxPath, pbx.replace(
            'CODE_SIGN_ENTITLEMENTS = "macOS (App)/macOS (App).entitlements";',
            'CODE_SIGN_ENTITLEMENTS = "macOS (App)/macOS (App).entitlements";\n\t\t\t\t"CODE_SIGN_ENTITLEMENTS[sdk=macosx*]" = "override.entitlements";',
        ));
        await assert.rejects(verifySafariEntitlements(xcodeproj, 'macos'), /条件 CODE_SIGN_ENTITLEMENTS 覆盖/u);
    });
});

test('verifySafariXcodeProject infers single-platform macOS when platform option is omitted', async t => {
    const {root, xcodeproj} = await createSafariXcodeFixture(t, {platform: 'macos'});
    const pbxPath = path.join(xcodeproj, 'project.pbxproj');
    const bundleId = 'org.fluentread.MacOnly';
    let pbx = await readFile(pbxPath, 'utf8');
    pbx = applyDeploymentTargets(pbx, 'macos');
    pbx = applySafariBundleIdentifiers(pbx, bundleId, 'macos');
    pbx = applySafariMarketingVersions(pbx, {marketingVersion: '0.0.44', buildNumber: '7', platform: 'macos'});
    await writeFile(pbxPath, pbx);
    await applyContainerGuide(xcodeproj, bundleId, 'macos');
    await applyPrivacyManifest(xcodeproj, 'macos');

    const audit = await verifySafariXcodeProject(root);
    assert.equal(audit.verified, true);
    assert.equal(audit.platform, 'macos');
    assert.equal(audit.bundleId, bundleId);
    assert.equal(audit.buildNumber, '7');
});

test('registerPrivacyManifestInPbxproj rejects partial, ungrouped, missing-phase, or duplicate existing registrations', () => {
    assert.throws(() => registerPrivacyManifestInPbxproj('empty pbxproj'), /锚点 Style\.css/u);

    const base = buildRealisticPbxproj('both');
    const {project: valid, fileRefId, buildFileIds} = registerPrivacyManifestInPbxproj(base);
    // Valid idempotent call passes
    assert.equal(registerPrivacyManifestInPbxproj(valid).fileRefId, fileRefId);

    // Missing PBXGroup child line
    const missingGroup = valid.replace(`\t\t\t\t${fileRefId} /* PrivacyInfo.xcprivacy */,\n`, '');
    assert.throws(() => registerPrivacyManifestInPbxproj(missingGroup), /PBXGroup 子项缺失或重复/u);

    // Missing PBXResourcesBuildPhase entry
    const missingPhase = valid.replace(`\t\t\t\t${buildFileIds[0]} /* PrivacyInfo.xcprivacy in Resources */,\n`, '');
    assert.throws(() => registerPrivacyManifestInPbxproj(missingPhase), /PBXResourcesBuildPhase 条目缺失或重复/u);

    // Duplicate PBXResourcesBuildPhase entry
    const dupPhase = valid.replace(
        `\t\t\t\t${buildFileIds[0]} /* PrivacyInfo.xcprivacy in Resources */,`,
        `\t\t\t\t${buildFileIds[0]} /* PrivacyInfo.xcprivacy in Resources */,\n\t\t\t\t${buildFileIds[0]} /* PrivacyInfo.xcprivacy in Resources */,`,
    );
    assert.throws(() => registerPrivacyManifestInPbxproj(dupPhase), /PBXResourcesBuildPhase 条目缺失或重复/u);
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
    // automatic signingStyle omits provisioningProfiles
    assert.ok(!macPlist.includes('<key>provisioningProfiles</key>'));
    // app-store-connect uses upload guidance instead of notarytool
    assert.equal(macReport.commands[0].scheme, 'FluentRead (macOS)');
    assert.equal(macReport.commands[0].notarize, undefined);
    assert.ok(macReport.commands[0].upload.includes('App Store Connect'));

    // 3. Single-platform iOS without notarytool must NOT block on missing notarytool, and uses scheme "FluentRead"
    const iosNoNotaryRun = (cmd, args) => {
        if (cmd === 'xcrun' && args[0] === 'xcodebuild') return {status: 0, stdout: 'Xcode 26.0\n'};
        if (cmd === 'xcrun' && args[0] === 'notarytool') return {status: 1, stderr: 'missing'};
        if (cmd === 'security') return {status: 0, stdout: '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Apple Distribution: Example Org (TEAM123456)"\n'};
        return {status: 1};
    };
    const iosReport = await runSafariSigningPreflight({
        hostPlatform: 'darwin',
        teamId: 'TEAM123456',
        bundleId: 'org.example.FluentRead',
        platform: 'ios',
        run: iosNoNotaryRun,
        env: {},
    });
    assert.equal(iosReport.readyForLocalSigning, true);
    assert.equal(iosReport.checks.notarytool.required, false);
    assert.equal(iosReport.commands[0].scheme, 'FluentRead');

    // 4. macOS developer-id requires notarytool and emits notarytool submit command; manual signingStyle includes provisioningProfiles
    const devIdNoNotary = await runSafariSigningPreflight({
        hostPlatform: 'darwin',
        teamId: 'TEAM123456',
        bundleId: 'org.example.FluentRead',
        platform: 'macos',
        method: 'developer-id',
        run: iosNoNotaryRun,
        env: {},
    });
    assert.equal(devIdNoNotary.readyForLocalSigning, false);
    assert.ok(devIdNoNotary.blockers.some(b => b.includes('notarytool')));
    assert.equal(devIdNoNotary.commands[0].scheme, 'FluentRead');
    assert.ok(devIdNoNotary.commands[0].notarize.includes('xcrun notarytool submit'));

    const manualPlist = createExportOptionsPlist({
        teamId: 'TEAM123456',
        bundleId: 'org.example.FluentRead',
        platform: 'macos',
        method: 'developer-id',
        signingStyle: 'manual',
    });
    assert.ok(manualPlist.includes('<key>provisioningProfiles</key>'));
    assert.ok(manualPlist.includes('<key>org.example.FluentRead.Extension</key>'));

    // Pure helpers check
    assert.equal(parseCodeSigningIdentities('1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Distribution: Test" (CSSMERR_TP_CERT_EXPIRED)')[0].status, 'CSSMERR_TP_CERT_EXPIRED');
    assert.throws(() => createExportOptionsPlist({teamId: 'bad', bundleId: 'org.example.App', platform: 'macos'}), /TEAM_ID/u);
});

function buildRealisticXCProject({
    bundleId = 'org.example.FluentRead',
    projectDeploymentTarget = '10.14',
    extensionDeploymentTarget,
    macAppEntitlements = 'FluentRead/FluentRead.entitlements',
    macExtEntitlements = 'FluentRead Extension/FluentRead Extension.entitlements',
    trailingCommas = true,
} = {}) {
    const extDeploy = extensionDeploymentTarget
        ? `\n        "MACOSX_DEPLOYMENT_TARGET": "${extensionDeploymentTarget}",`
        : '';
    const comma = trailingCommas ? ',' : '';
    return `{
  "configurations": ["Debug", "Release"${comma}],
  "default-configuration": "Release",
  "build-settings": {
    "SDKROOT": "macosx",
    "MACOSX_DEPLOYMENT_TARGET": "${projectDeploymentTarget}"${comma}
  },
  "targets": [
    {
      "id": "MACOS-APP-01",
      "name": "FluentRead",
      "product-type": "application",
      "build-settings": {
        "PRODUCT_BUNDLE_IDENTIFIER": "${bundleId}",
        "CODE_SIGN_ENTITLEMENTS": "${macAppEntitlements}"${comma}
      }${comma}
    },
    {
      "id": "MACOS-EXT-02",
      "name": "FluentRead Extension",
      "product-type": "app-extension",
      "build-settings": {
        "PRODUCT_BUNDLE_IDENTIFIER": "${bundleId}.Extension",${extDeploy}
        "CODE_SIGN_ENTITLEMENTS": "${macExtEntitlements}"${comma}
      }${comma}
    }${comma}
  ]${comma}
}
`;
}

async function createSafariXCProjectFixture(t, {
    bundleId = 'org.example.FluentRead',
    includeNetworkClient = true,
    projectDeploymentTarget = '10.14',
    extensionDeploymentTarget,
} = {}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fluentread-safari-xcproj-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const xcodeproj = path.join(root, 'FluentRead.xcodeproj');
    const appDir = 'FluentRead';
    const extDir = 'FluentRead Extension';

    await mkdir(xcodeproj, {recursive: true});
    await mkdir(path.join(root, appDir, 'Resources/Base.lproj'), {recursive: true});
    await mkdir(path.join(root, extDir, 'Resources'), {recursive: true});
    await writeFile(path.join(root, appDir, 'ViewController.swift'), 'class ViewController: NSObject {}');
    await writeFile(path.join(root, appDir, 'Resources/Base.lproj/Main.html'), '<html></html>');
    await writeFile(path.join(root, appDir, 'Resources/Style.css'), ':root {}');
    await writeFile(path.join(root, appDir, 'Resources/Script.js'), 'function show() {}');
    await writeFile(path.join(root, appDir, 'Info.plist'),
        '<?xml version="1.0"?><plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>27.2</string></dict></plist>\n');

    const netClient = includeNetworkClient ? '\t<key>com.apple.security.network.client</key>\n\t<true/>\n' : '';
    const entXml = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>com.apple.security.app-sandbox</key>\n\t<true/>\n${netClient}</dict>\n</plist>\n`;
    await writeFile(path.join(root, appDir, 'FluentRead.entitlements'), entXml);
    await writeFile(path.join(root, extDir, 'FluentRead Extension.entitlements'), entXml);

    await writeValidSafariExtension(path.join(root, extDir, 'Resources'));
    const xcproj = buildRealisticXCProject({bundleId, projectDeploymentTarget, extensionDeploymentTarget});
    await writeFile(path.join(xcodeproj, 'project.xcproj'), xcproj);
    return {root, xcodeproj, appDir, extDir};
}

test('modern macOS Xcode project.xcproj pipeline applies deployment floor, bundle IDs, versions, privacy manifest, entitlements patch and passes verifySafariXcodeProject', async t => {
    const {root, xcodeproj} = await createSafariXCProjectFixture(t, {
        includeNetworkClient: false,
        projectDeploymentTarget: '10.14',
        extensionDeploymentTarget: '15.1',
    });
    const bundleId = 'org.fluentread.ModernMac';

    const projectFile = await resolveXcodeProjectFile(xcodeproj);
    assert.equal(projectFile.format, 'xcproj');

    const updated = updateMacOSSafariXCProject(projectFile.contents, bundleId, {
        marketingVersion: '0.0.44',
        buildNumber: '44',
    });
    assert.deepEqual(updated.minimumOS, {macos: '15.1'});
    assert.equal(updated.targets.length, 2);
    await writeFile(projectFile.filePath, updated.contents);

    const parsed = readMacOSSafariXCProject(await readFile(projectFile.filePath, 'utf8'));
    assert.deepEqual(parsed.minimumOS, {macos: '15.1'});

    await applyContainerGuide(xcodeproj, bundleId, 'macos');
    const privacy = await applyPrivacyManifest(xcodeproj, 'macos');
    assert.equal(privacy.registration, 'xcproj-filesystem-sync');
    assert.equal(privacy.fileRefId, null);
    assert.deepEqual(privacy.buildFileIds, []);

    // Missing network.client fails read-only check; patch: true patches & verifies readback
    await assert.rejects(verifySafariEntitlements(xcodeproj, 'macos', {patch: false}), /network\.client/u);
    const patchedEnt = await verifySafariEntitlements(xcodeproj, 'macos', {patch: true});
    assert.equal(patchedEnt.verified, true);
    assert.ok(patchedEnt.files.every(f => f.appSandbox === true && f.networkClient === true && f.patched === true));

    // Full audit with explicit platform and inferred platform both succeed
    const audit = await verifySafariXcodeProject(root, {
        platform: 'macos',
        bundleId,
        marketingVersion: '0.0.44',
        buildNumber: '44',
    });
    assert.equal(audit.verified, true);
    assert.equal(audit.projectFormat, 'xcproj');
    assert.equal(audit.platform, 'macos');
    assert.equal(audit.bundleId, bundleId);
    assert.equal(audit.marketingVersion, '0.0.44');
    assert.equal(audit.buildNumber, '44');
    assert.deepEqual(audit.minimumOS, {macos: '15.1'});
    assert.equal(audit.privacyManifest.registration, 'xcproj-filesystem-sync');
    assert.equal(audit.signed, false);
    assert.equal(audit.notarized, false);

    const inferredAudit = await verifySafariXcodeProject(root);
    assert.equal(inferredAudit.verified, true);
    assert.equal(inferredAudit.projectFormat, 'xcproj');
    assert.equal(inferredAudit.platform, 'macos');
    assert.equal(inferredAudit.bundleId, bundleId);
});

test('modern macOS Xcode project.xcproj enforces macos-only boundary, rejects symlinks, conditional overrides, low deployment target, and missing project file', async t => {
    const {root, xcodeproj} = await createSafariXCProjectFixture(t, {projectDeploymentTarget: '10.14'});
    const xcprojPath = path.join(xcodeproj, 'project.xcproj');
    const bundleId = 'org.fluentread.ModernMac';

    // Mismatched platform on a macOS-only xcproj is rejected by XCProject/template validation
    await assert.rejects(applyPrivacyManifest(xcodeproj, 'ios'), /XCProject/u);
    await assert.rejects(verifySafariEntitlements(xcodeproj, 'both'), /XCProject/u);
    await assert.rejects(verifySafariXcodeProject(root, {platform: 'ios'}), /平台不匹配|XCProject/u);

    // Low deployment target (10.14) rejected by verifySafariXcodeProject if not bumped
    await applyContainerGuide(xcodeproj, bundleId, 'macos');
    await applyPrivacyManifest(xcodeproj, 'macos');
    await assert.rejects(verifySafariXcodeProject(root, {platform: 'macos', bundleId: 'org.example.FluentRead'}), /deployment target 过低/u);

    // Conditional CODE_SIGN_ENTITLEMENTS rejected in project.xcproj
    const raw = await readFile(xcprojPath, 'utf8');
    await writeFile(xcprojPath, raw.replace(
        '"CODE_SIGN_ENTITLEMENTS": "FluentRead/FluentRead.entitlements",',
        '"CODE_SIGN_ENTITLEMENTS": "FluentRead/FluentRead.entitlements",\n        "CODE_SIGN_ENTITLEMENTS[sdk=macosx*]": "override.entitlements",',
    ));
    await assert.rejects(verifySafariEntitlements(xcodeproj, 'macos'), /条件 CODE_SIGN_ENTITLEMENTS 覆盖/u);

    // Symlinked project.xcproj rejected
    const externalFile = path.join(root, 'external.xcproj');
    await writeFile(externalFile, raw);
    await rm(xcprojPath);
    await symlink(externalFile, xcprojPath);
    await assert.rejects(resolveXcodeProjectFile(xcodeproj), /符号链接/u);

    // Missing both project.pbxproj and project.xcproj rejected
    await rm(xcprojPath);
    await assert.rejects(resolveXcodeProjectFile(xcodeproj), /缺少 project\.pbxproj 或 project\.xcproj/u);
});

test('applySafariAppStoreMetadata & verifySafariAppStoreMetadata enforce macOS category and export compliance across pbxproj and xcproj', async t => {
    const {root, xcodeproj} = await createSafariXcodeFixture(t, {platform: 'both'});
    const pbxPath = path.join(xcodeproj, 'project.pbxproj');
    const bundleId = 'org.fluentread.ReleaseApp';
    let pbx = await readFile(pbxPath, 'utf8');
    pbx = applyDeploymentTargets(pbx, 'both');
    pbx = applySafariBundleIdentifiers(pbx, bundleId, 'both');
    pbx = applySafariMarketingVersions(pbx, {marketingVersion: '0.0.44', buildNumber: '44', platform: 'both'});
    await writeFile(pbxPath, pbx);
    await applyContainerGuide(xcodeproj, bundleId, 'both');
    await applyPrivacyManifest(xcodeproj, 'both');

    // Before applying metadata, strict audit fails while non-strict reports missing issues
    await assert.rejects(
        verifySafariXcodeProject(root, {platform: 'both', bundleId, requireAppStoreMetadata: true}),
        /LSApplicationCategoryType/u,
    );
    const nonStrict = await verifySafariAppStoreMetadata(xcodeproj, 'both', {strict: false});
    assert.equal(nonStrict.verified, false);
    assert.ok(nonStrict.issues.length >= 2);

    // Apply default metadata & verify idempotent upsert + readback
    const applied = await applySafariAppStoreMetadata(xcodeproj, 'both');
    assert.equal(applied.verified, true);
    assert.equal(applied.macosCategory, DEFAULT_MACOS_APP_CATEGORY);
    assert.equal(applied.usesNonExemptEncryption, false);

    // Re-applying with custom category updates in-place cleanly without duplicate keys
    const updated = await applySafariAppStoreMetadata(xcodeproj, 'both', {
        category: 'public.app-category.utilities',
        usesNonExemptEncryption: false,
    });
    assert.equal(updated.macosCategory, 'public.app-category.utilities');
    const macPlist = await readFile(path.join(root, 'macOS (App)/Info.plist'), 'utf8');
    assert.equal(macPlist.match(/<key>LSApplicationCategoryType<\/key>/gu)?.length, 1);
    assert.equal(macPlist.match(/<key>ITSAppUsesNonExemptEncryption<\/key>/gu)?.length, 1);

    const audited = await verifySafariXcodeProject(root, {
        platform: 'both',
        bundleId,
        marketingVersion: '0.0.44',
        buildNumber: '44',
        requireAppStoreMetadata: true,
        expectedCategory: 'public.app-category.utilities',
        expectedUsesNonExemptEncryption: false,
    });
    assert.equal(audited.appStoreMetadata.verified, true);
    assert.equal(audited.appStoreMetadata.macosCategory, 'public.app-category.utilities');

    // Invalid category rejected
    await assert.rejects(applySafariAppStoreMetadata(xcodeproj, 'both', {category: 'invalid'}), /LSApplicationCategoryType/u);

    // Modern macOS xcproj also passes strict App Store metadata audit
    const modern = await createSafariXCProjectFixture(t, {projectDeploymentTarget: '14.0'});
    const modernFile = await resolveXcodeProjectFile(modern.xcodeproj);
    const modernUpdated = updateMacOSSafariXCProject(modernFile.contents, bundleId, {marketingVersion: '0.0.44', buildNumber: '44'});
    await writeFile(modernFile.filePath, modernUpdated.contents);
    await applyContainerGuide(modern.xcodeproj, bundleId, 'macos');
    await applyPrivacyManifest(modern.xcodeproj, 'macos');
    await applySafariAppStoreMetadata(modern.xcodeproj, 'macos');
    const modernAudit = await verifySafariXcodeProject(modern.root, {platform: 'macos', bundleId, requireAppStoreMetadata: true});
    assert.equal(modernAudit.projectFormat, 'xcproj');
    assert.equal(modernAudit.appStoreMetadata.verified, true);
    assert.equal(modernAudit.appStoreMetadata.macosCategory, DEFAULT_MACOS_APP_CATEGORY);
});

test('syncSafariContainerIcon replaces Icon.png with high-res brand PNG, skips when absent, and rejects symlinks', async t => {
    const {root, xcodeproj, appDir} = await createSafariXcodeFixture(t, {platform: 'macos'});
    const skipped = await syncSafariContainerIcon(xcodeproj, 'macos');
    assert.equal(skipped.updated, false);
    assert.equal(skipped.reason, 'not-present');

    const iconTarget = path.join(root, appDir, 'Resources/Icon.png');
    await writeFile(iconTarget, Buffer.from('tiny-placeholder'));
    const synced = await syncSafariContainerIcon(xcodeproj, 'macos');
    assert.equal(synced.updated, true);
    assert.equal(synced.width, 512);
    assert.equal(synced.height, 512);
    const written = await readFile(iconTarget);
    assert.equal(written.readUInt32BE(16), 512);

    // Symlink rejected
    const outside = path.join(root, 'outside.png');
    await writeFile(outside, written);
    await rm(iconTarget);
    await symlink(outside, iconTarget);
    await assert.rejects(syncSafariContainerIcon(xcodeproj, 'macos'), /符号链接/u);
});

test('Safari container ViewController.swift dispatches iOS error UI on main thread, refreshes macOS state on activate, and Script.js supports all 8 locales', async () => {
    const swift = await readFile(path.join(REPO_ROOT, 'scripts/safari/container/ViewController.swift'), 'utf8');
    assert.match(swift, /SFSafariSettings\.openExtensionsSettings[\s\S]*DispatchQueue\.main\.async[\s\S]*settingsFailed\(\)/u);
    assert.ok(swift.includes('NSApplication.didBecomeActiveNotification'));
    assert.ok(swift.includes('NotificationCenter.default.removeObserver(observer)'));
    assert.ok(swift.includes('CFBundleShortVersionString'));

    const script = await readFile(path.join(REPO_ROOT, 'scripts/safari/container/Script.js'), 'utf8');
    const checkLocale = (platform, lang, enabled, version) => {
        const nodes = new Map();
        const node = id => {
            if (!nodes.has(id)) nodes.set(id, {textContent: '', hidden: false, addEventListener: () => {}});
            return nodes.get(id);
        };
        const document = {documentElement: {lang: ''}, title: '', getElementById: node, querySelector: node};
        const context = {document, window: {webkit: {messageHandlers: {controller: {postMessage: () => {}}}}}};
        runInNewContext(`(() => {${script}\nshow(${JSON.stringify(platform)}, ${JSON.stringify(lang)}, true, ${JSON.stringify(enabled)}, ${JSON.stringify(version)});})();`, context);
        return {document, node};
    };

    const expectations = [
        ['en-US', 'en', 'FluentRead'],
        ['zh-Hans-CN', 'zh-Hans', '流畅阅读'],
        ['zh-Hant-TW', 'zh-Hant', '流暢閱讀'],
        ['ja-JP', 'ja', 'FluentRead'],
        ['ko-KR', 'ko', 'FluentRead'],
        ['es-ES', 'es', 'FluentRead'],
        ['fr-FR', 'fr', 'FluentRead'],
        ['ru-RU', 'ru', 'FluentRead'],
    ];
    for (const [input, expectedLang, expectedTitle] of expectations) {
        const {document, node} = checkLocale('mac', input, false, '0.0.44');
        assert.equal(document.documentElement.lang, expectedLang);
        assert.equal(document.title, expectedTitle);
        assert.equal(node('app-version').textContent, 'v0.0.44');
        assert.equal(node('app-version').hidden, false);
        assert.ok(node('status').textContent.length > 0, `disabled status should render for ${input}`);
    }
});

test('signing-preflight classifies certificate types, warns on method mismatch, and emits full developer-id ditto/notarytool/stapler sequence', async () => {
    assert.equal(classifyCodeSigningIdentity('Developer ID Application: Acme (TEAM123456)'), 'developer-id');
    assert.equal(classifyCodeSigningIdentity('Apple Distribution: Acme (TEAM123456)'), 'app-store-connect');
    assert.equal(classifyCodeSigningIdentity('Apple Development: Dev (TEAM123456)'), 'development');

    const devOnlyRun = (cmd, args) => {
        if (cmd === 'xcrun' && args[0] === 'xcodebuild') return {status: 0, stdout: 'Xcode 26.0\n'};
        if (cmd === 'xcrun' && args[0] === 'notarytool') return {status: 0, stdout: 'notarytool 1.0\n'};
        if (cmd === 'security') {
            return {status: 0, stdout: '  1) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Apple Development: Dev (TEAM123456)"\n'};
        }
        return {status: 1};
    };
    const report = await runSafariSigningPreflight({
        hostPlatform: 'darwin',
        teamId: 'TEAM123456',
        bundleId: 'org.example.FluentRead',
        platform: 'macos',
        method: 'developer-id',
        run: devOnlyRun,
        env: {},
    });
    assert.equal(report.checks.codeSigningIdentities.validCount, 1);
    assert.equal(report.checks.codeSigningIdentities.matchingMethodCount, 0);
    assert.ok(report.warnings.some(w => w.includes('Developer ID Application')));
    assert.ok(report.commands[0].packageZip.includes('ditto -c -k --keepParent'));
    assert.ok(report.commands[0].notarize.includes('xcrun notarytool submit'));
    assert.ok(report.commands[0].staple.includes('xcrun stapler staple'));
    assert.ok(report.commands[0].assess.includes('spctl --assess'));
});

function buildXcode26BuildSettingsPbxproj(platform, {
    bundleId = 'org.example.FluentRead',
    includeExtOutgoing = false,
    includeManifestResourceAnchor = true,
} = {}) {
    let seq = 0;
    const id = () => (++seq).toString(16).toUpperCase().padStart(24, '0');
    const obj = (key, type, body) => `\t\t${key} /* ${type} */ = {\n\t\t\tisa = ${type};\n${body}\t\t};`;
    const section = (type, entries) => `/* Begin ${type} section */\n${entries.join('\n')}\n/* End ${type} section */`;

    const styleRefId = id();
    const manifestRefId = id();
    const styleBuildIds = (platform === 'both' ? [id(), id()] : [id()]);
    const manifestBuildIds = includeManifestResourceAnchor ? (platform === 'both' ? [id(), id()] : [id()]) : [];
    const fileRefs = [
        `\t\t${styleRefId} /* Style.css */ = {isa = PBXFileReference; lastKnownFileType = text.css; path = Style.css; sourceTree = "<group>"; };`,
        ...(includeManifestResourceAnchor
            ? [`\t\t${manifestRefId} /* manifest.json */ = {isa = PBXFileReference; lastKnownFileType = text.json; name = manifest.json; path = Resources/manifest.json; sourceTree = "<group>"; };`]
            : []),
    ];
    const buildFiles = [
        ...styleBuildIds.map(bid => `\t\t${bid} /* Style.css in Resources */ = {isa = PBXBuildFile; fileRef = ${styleRefId} /* Style.css */; };`),
        ...manifestBuildIds.map(bid => `\t\t${bid} /* manifest.json in Resources */ = {isa = PBXBuildFile; fileRef = ${manifestRefId} /* manifest.json */; };`),
    ];
    const groupId = id();
    const groups = [
        obj(groupId, 'PBXGroup', `\t\t\tchildren = (\n\t\t\t\t${styleRefId} /* Style.css */,\n\t\t\t);\n\t\t\tpath = Resources;\n`),
    ];
    const resourcePhases = [
        ...styleBuildIds.map(bid => obj(id(), 'PBXResourcesBuildPhase', `\t\t\tfiles = (\n\t\t\t\t${bid} /* Style.css in Resources */,\n\t\t\t);\n`)),
        ...manifestBuildIds.map(bid => obj(id(), 'PBXResourcesBuildPhase', `\t\t\tfiles = (\n\t\t\t\t${bid} /* manifest.json in Resources */,\n\t\t\t);\n`)),
    ];

    const configs = [], lists = [], targets = [], targetIds = [];
    const makeConfigs = (sdk, bId, extraLines = '') => {
        const listId = id();
        const ids = ['Debug', 'Release'].map(name => {
            const cid = id();
            const deployLines = '\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 15.0;\n\t\t\t\tMACOSX_DEPLOYMENT_TARGET = 10.14;\n';
            configs.push(obj(cid, 'XCBuildConfiguration',
                `\t\t\tbuildSettings = {\n${extraLines}${deployLines}\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${bId};\n\t\t\t\tSDKROOT = ${sdk};\n\t\t\t};\n\t\t\tname = ${name};\n`));
            return `\t\t\t\t${cid} /* ${name} */,`;
        });
        lists.push(obj(listId, 'XCConfigurationList', `\t\t\tbuildConfigurations = (\n${ids.join('\n')}\n\t\t\t);\n`));
        return listId;
    };

    const projectId = id();
    const projectList = makeConfigs(platform === 'macos' ? 'macosx' : 'iphoneos', bundleId);
    for (const sdk of platform === 'both' ? ['macosx', 'iphoneos'] : [platform === 'ios' ? 'iphoneos' : 'macosx']) {
        for (const kind of ['application', 'app-extension']) {
            const tid = id();
            let extra = '';
            if (sdk === 'macosx') {
                extra += '\t\t\t\tENABLE_APP_SANDBOX = YES;\n\t\t\t\tENABLE_HARDENED_RUNTIME = YES;\n';
                if (kind === 'application' || includeExtOutgoing) {
                    extra += '\t\t\t\tENABLE_OUTGOING_NETWORK_CONNECTIONS = YES;\n';
                }
            }
            const lid = makeConfigs(sdk, `${bundleId}${kind === 'app-extension' ? '.Extension' : ''}`, extra);
            targetIds.push(tid);
            targets.push(obj(tid, 'PBXNativeTarget',
                `\t\t\tbuildConfigurationList = ${lid} /* configurations */;\n\t\t\tname = "FluentRead ${kind} ${sdk}";\n\t\t\tproductType = "com.apple.product-type.${kind}";\n`));
        }
    }
    const project = obj(projectId, 'PBXProject',
        `\t\t\tbuildConfigurationList = ${projectList} /* configurations */;\n\t\t\tknownRegions = (\n\t\t\t\ten,\n\t\t\t\tBase,\n\t\t\t);\n\t\t\ttargets = (\n${targetIds.map(k => `\t\t\t\t${k} /* target */,`).join('\n')}\n\t\t\t);\n`);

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

async function createXcode26BuildSettingsFixture(t, {platform = 'both', bundleId = 'org.example.FluentRead', includeExtOutgoing = false} = {}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fluentread-safari-xcode26-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const xcodeproj = path.join(root, 'FluentRead.xcodeproj');
    const appDir = platform === 'both' ? 'Shared (App)' : 'FluentRead';
    const extDir = platform === 'both' ? 'Shared (Extension)' : 'FluentRead Extension';

    await mkdir(xcodeproj, {recursive: true});
    await mkdir(path.join(root, appDir, 'Resources/Base.lproj'), {recursive: true});
    await writeFile(path.join(root, appDir, 'ViewController.swift'), 'class ViewController: NSObject {}');
    await writeFile(path.join(root, appDir, 'Resources/Base.lproj/Main.html'), '<html></html>');
    await writeFile(path.join(root, appDir, 'Resources/Style.css'), ':root {}');
    await writeFile(path.join(root, appDir, 'Resources/Script.js'), 'function show() {}');

    const iosPlist = '<?xml version="1.0"?><plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>26.2</string><key>UIApplicationSceneManifest</key><dict/></dict></plist>\n';
    const macPlist = '<?xml version="1.0"?><plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>26.2</string></dict></plist>\n';
    if (platform === 'both') {
        await mkdir(path.join(root, 'iOS (App)'), {recursive: true});
        await mkdir(path.join(root, 'macOS (App)'), {recursive: true});
        await writeFile(path.join(root, 'iOS (App)/Info.plist'), iosPlist);
        await writeFile(path.join(root, 'macOS (App)/Info.plist'), macPlist);
    } else {
        await writeFile(path.join(root, appDir, 'Info.plist'), macPlist);
    }

    await writeValidSafariExtension(path.join(root, extDir, 'Resources'));
    await writeFile(path.join(xcodeproj, 'project.pbxproj'), buildXcode26BuildSettingsPbxproj(platform, {bundleId, includeExtOutgoing}));
    return {root, xcodeproj, appDir, extDir};
}

test('Xcode 26.2 build-settings entitlements mode patches missing ENABLE_OUTGOING_NETWORK_CONNECTIONS, rejects unsafe settings, and passes verifySafariXcodeProject', async t => {
    const {root, xcodeproj} = await createXcode26BuildSettingsFixture(t, {platform: 'both', includeExtOutgoing: false});
    const pbxPath = path.join(xcodeproj, 'project.pbxproj');
    const bundleId = 'org.fluentread.Xcode26';

    let pbx = await readFile(pbxPath, 'utf8');
    pbx = applyDeploymentTargets(pbx, 'both');
    pbx = applySafariBundleIdentifiers(pbx, bundleId, 'both');
    pbx = applySafariMarketingVersions(pbx, {marketingVersion: '0.0.44', buildNumber: '44', platform: 'both'});
    await writeFile(pbxPath, pbx);
    await applyContainerGuide(xcodeproj, bundleId, 'both');
    await applySafariAppStoreMetadata(xcodeproj, 'both');
    await applySafariLocalizedDisplayNames(xcodeproj, 'both');
    await applyPrivacyManifest(xcodeproj, 'both');

    // Without patch, Extension missing ENABLE_OUTGOING_NETWORK_CONNECTIONS fails
    await assert.rejects(
        verifySafariEntitlements(xcodeproj, 'both', {patch: false}),
        /ENABLE_OUTGOING_NETWORK_CONNECTIONS/u,
    );

    // With patch: true, patches Extension Debug/Release deterministically and verifies readback
    const patched = await verifySafariEntitlements(xcodeproj, 'both', {patch: true});
    assert.equal(patched.verified, true);
    assert.equal(patched.mode, 'xcode26-build-settings');
    assert.equal(patched.files.length, 4);
    assert.ok(patched.files.every(f => f.mode === 'xcode26-build-settings' && f.appSandbox === true && f.networkClient === true && f.hardenedRuntime === true));
    assert.equal(patched.files.filter(f => f.patched).length, 2);

    // Subsequent read-only audit & full verifySafariXcodeProject pass cleanly
    const audit = await verifySafariXcodeProject(root, {
        platform: 'both',
        bundleId,
        marketingVersion: '0.0.44',
        buildNumber: '44',
        requireAppStoreMetadata: true,
        requireLocalizedDisplayNames: true,
    });
    assert.equal(audit.verified, true);
    assert.equal(audit.entitlements.mode, 'xcode26-build-settings');
    assert.equal(audit.localizedDisplayNames.verified, true);
    assert.deepEqual(audit.localizedDisplayNames.locales, ['en', 'zh-Hans', 'zh-Hant']);

    // Reject dangerous ENABLE_INCOMING_NETWORK_CONNECTIONS = YES
    const patchedPbx = await readFile(pbxPath, 'utf8');
    await writeFile(pbxPath, patchedPbx.replace(
        'ENABLE_APP_SANDBOX = YES;',
        'ENABLE_APP_SANDBOX = YES;\n\t\t\t\tENABLE_INCOMING_NETWORK_CONNECTIONS = YES;',
    ));
    await assert.rejects(verifySafariEntitlements(xcodeproj, 'both'), /ENABLE_INCOMING_NETWORK_CONNECTIONS/u);

    // Reject explicit ENABLE_APP_SANDBOX = NO
    await writeFile(pbxPath, patchedPbx.replace('ENABLE_APP_SANDBOX = YES;', 'ENABLE_APP_SANDBOX = NO;'));
    await assert.rejects(verifySafariEntitlements(xcodeproj, 'both'), /显式禁用了 ENABLE_APP_SANDBOX/u);

    // Reject conditional ENABLE_APP_SANDBOX[...] override
    await writeFile(pbxPath, patchedPbx.replace(
        'ENABLE_APP_SANDBOX = YES;',
        'ENABLE_APP_SANDBOX = YES;\n\t\t\t\t"ENABLE_APP_SANDBOX[sdk=macosx*]" = NO;',
    ));
    await assert.rejects(verifySafariEntitlements(xcodeproj, 'both'), /条件 entitlement 构建设置覆盖/u);
});

test('Xcode 26.2 build-settings entitlements mode works for modern macOS project.xcproj', async t => {
    const {root, xcodeproj, appDir, extDir} = await createSafariXCProjectFixture(t, {projectDeploymentTarget: '14.0'});
    const xcprojPath = path.join(xcodeproj, 'project.xcproj');
    const bundleId = 'org.fluentread.ModernXcode26';

    // Replace CODE_SIGN_ENTITLEMENTS with Xcode 26 build settings (Extension missing outgoing network)
    const xcproj = JSON.stringify({
        configurations: ['Debug', 'Release'],
        'default-configuration': 'Release',
        'build-settings': {
            SDKROOT: 'macosx',
            MACOSX_DEPLOYMENT_TARGET: '14.0',
        },
        targets: [
            {
                id: 'MACOS-APP-01',
                name: 'FluentRead',
                'product-type': 'application',
                'build-settings': {
                    PRODUCT_BUNDLE_IDENTIFIER: bundleId,
                    MARKETING_VERSION: '0.0.44',
                    CURRENT_PROJECT_VERSION: '44',
                    ENABLE_APP_SANDBOX: 'YES',
                    ENABLE_HARDENED_RUNTIME: 'YES',
                    ENABLE_OUTGOING_NETWORK_CONNECTIONS: 'YES',
                },
            },
            {
                id: 'MACOS-EXT-02',
                name: 'FluentRead Extension',
                'product-type': 'app-extension',
                'build-settings': {
                    PRODUCT_BUNDLE_IDENTIFIER: `${bundleId}.Extension`,
                    MARKETING_VERSION: '0.0.44',
                    CURRENT_PROJECT_VERSION: '44',
                    ENABLE_APP_SANDBOX: 'YES',
                    ENABLE_HARDENED_RUNTIME: 'YES',
                },
            },
        ],
    }, null, 2);
    await writeFile(xcprojPath, `${xcproj}\n`);
    await rm(path.join(root, appDir, 'FluentRead.entitlements'));
    await rm(path.join(root, extDir, 'FluentRead Extension.entitlements'));

    await applyContainerGuide(xcodeproj, bundleId, 'macos');
    await applySafariAppStoreMetadata(xcodeproj, 'macos');
    await applySafariLocalizedDisplayNames(xcodeproj, 'macos');
    await applyPrivacyManifest(xcodeproj, 'macos');

    await assert.rejects(verifySafariEntitlements(xcodeproj, 'macos', {patch: false}), /ENABLE_OUTGOING_NETWORK_CONNECTIONS/u);
    const patched = await verifySafariEntitlements(xcodeproj, 'macos', {patch: true});
    assert.equal(patched.verified, true);
    assert.equal(patched.mode, 'xcode26-build-settings');

    const audit = await verifySafariXcodeProject(root, {
        platform: 'macos',
        bundleId,
        requireAppStoreMetadata: true,
        requireLocalizedDisplayNames: true,
    });
    assert.equal(audit.verified, true);
    assert.equal(audit.entitlements.mode, 'xcode26-build-settings');
    assert.equal(audit.localizedDisplayNames.registration, 'xcproj-filesystem-sync');
});

test('applySafariLocalizedDisplayNames & registerLocalizedInfoPlistInPbxproj write deterministic InfoPlist.strings for App and Extension targets', async t => {
    const {root, xcodeproj, appDir} = await createXcode26BuildSettingsFixture(t, {platform: 'both', includeExtOutgoing: true});
    const pbxPath = path.join(xcodeproj, 'project.pbxproj');

    // Strict verification fails before applying
    await assert.rejects(verifySafariLocalizedDisplayNames(xcodeproj, 'both', {strict: true}), /缺少本地化显示名称文件/u);

    const first = await applySafariLocalizedDisplayNames(xcodeproj, 'both');
    assert.equal(first.verified, true);
    assert.equal(first.registration, 'pbxproj');
    assert.match(first.variantGroupId, /^[A-F0-9]{24}$/u);
    // 2 App targets (Style.css) + 2 Extension targets (manifest.json) = 4 build file entries
    assert.equal(first.buildFileIds.length, 4);

    // Check written UTF-8 .strings content & knownRegions update
    const zhHans = await readFile(path.join(root, appDir, 'Resources/zh-Hans.lproj/InfoPlist.strings'), 'utf8');
    const zhHant = await readFile(path.join(root, appDir, 'Resources/zh-Hant.lproj/InfoPlist.strings'), 'utf8');
    const en = await readFile(path.join(root, appDir, 'Resources/en.lproj/InfoPlist.strings'), 'utf8');
    assert.ok(zhHans.includes(`"CFBundleDisplayName" = "${SAFARI_LOCALIZED_DISPLAY_NAMES['zh-Hans']}";`));
    assert.ok(zhHant.includes(`"CFBundleDisplayName" = "${SAFARI_LOCALIZED_DISPLAY_NAMES['zh-Hant']}";`));
    assert.ok(en.includes(`"CFBundleDisplayName" = "${SAFARI_LOCALIZED_DISPLAY_NAMES.en}";`));

    const pbxAfter = await readFile(pbxPath, 'utf8');
    assert.ok(pbxAfter.includes('"zh-Hans",') && pbxAfter.includes('"zh-Hant",'));
    assert.ok(pbxAfter.includes('/* Begin PBXVariantGroup section */'));

    // Idempotent second call preserves exact IDs
    const second = await applySafariLocalizedDisplayNames(xcodeproj, 'both');
    assert.equal(second.variantGroupId, first.variantGroupId);
    assert.deepEqual(second.fileRefIds, first.fileRefIds);
    assert.deepEqual(second.buildFileIds, first.buildFileIds);

    // Missing PBXGroup entry rejected by registerLocalizedInfoPlistInPbxproj
    const brokenGroup = pbxAfter.replace(`\t\t\t\t${first.variantGroupId} /* InfoPlist.strings */,\n`, '');
    assert.throws(() => registerLocalizedInfoPlistInPbxproj(brokenGroup), /PBXGroup 子项缺失或重复/u);
});

test('verifySafariManifest aligns with Safari Slice A manifest (activeTab, commands, icons, open_in_tab) and rejects match_about_blank or duplicate permissions', () => {
    const validManifest = {
        manifest_version: 2,
        name: '__MSG_extensionName__',
        description: '__MSG_extensionDescription__',
        default_locale: 'en',
        version: '0.0.44',
        permissions: ['storage', 'unlimitedStorage', 'alarms', 'contextMenus', 'declarativeNetRequestWithHostAccess', 'activeTab', '<all_urls>'],
        optional_permissions: Object.values(FREE_PROVIDER_ORIGINS).flat(),
        background: {page: 'safari-background.html', persistent: false},
        browser_action: {
            default_popup: 'popup.html',
            default_title: '__MSG_extensionToolbarTitle__',
            default_icon: {16: 'icon/16.png', 32: 'icon/32.png', 128: 'icon/128.png'},
        },
        icons: {16: 'icon/16.png', 32: 'icon/32.png', 128: 'icon/128.png'},
        options_ui: {page: 'options.html', open_in_tab: true},
        commands: {
            _execute_browser_action: {description: '__MSG_commandOpenPopup__'},
            'toggle-page-translation': {description: '__MSG_commandTogglePageTranslation__'},
        },
        browser_specific_settings: {safari: {strict_min_version: '26.0'}},
        content_scripts: [
            {matches: ['<all_urls>'], js: ['content-scripts/content.js']},
            {matches: ['<all_urls>'], js: ['content-scripts/shadowBridge.js'], world: 'MAIN'},
        ],
        web_accessible_resources: ['content-scripts/chunks/*.js'],
    };

    assert.equal(verifySafariManifest(validManifest), validManifest);
    assert.throws(
        () => verifySafariManifest({
            ...validManifest,
            content_scripts: [{matches: ['https://mail.163.com/*'], match_about_blank: true, js: ['content-scripts/neteaseMailFrame.js']}],
        }),
        /match_about_blank/u,
    );
    assert.throws(
        () => verifySafariManifest({
            ...validManifest,
            permissions: [...validManifest.permissions, 'activeTab'],
        }),
        /重复项/u,
    );
    assert.throws(
        () => verifySafariManifest({
            ...validManifest,
            commands: {'toggle-page-translation': {description: ''}},
        }),
        /description/u,
    );
    assert.throws(
        () => verifySafariManifest({
            ...validManifest,
            browser_action: {...validManifest.browser_action, default_icon: '../outside.png'},
        }),
        /default_icon/u,
    );
});

test('Xcode 27.2 cross-platform (both) project.xcproj updates 4 targets, registers PrivacyInfo.xcprivacy & InfoPlist.strings in files/localizations, patches macOS Extension entitlements, and passes verifySafariXcodeProject', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fluentread-safari-xcode27-both-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const xcodeproj = path.join(root, 'FluentRead.xcodeproj');
    const bundleId = 'org.fluentread.Xcode27Both';

    await mkdir(xcodeproj, {recursive: true});
    await mkdir(path.join(root, 'Shared (App)/Resources/Base.lproj'), {recursive: true});
    await mkdir(path.join(root, 'Shared (Extension)/Resources'), {recursive: true});
    await mkdir(path.join(root, 'iOS (App)'), {recursive: true});
    await mkdir(path.join(root, 'macOS (App)'), {recursive: true});
    await writeFile(path.join(root, 'Shared (App)/ViewController.swift'), 'class ViewController: NSObject {}');
    await writeFile(path.join(root, 'Shared (App)/Resources/Base.lproj/Main.html'), '<html></html>');
    await writeFile(path.join(root, 'Shared (App)/Resources/Style.css'), ':root {}');
    await writeFile(path.join(root, 'Shared (App)/Resources/Script.js'), 'function show() {}');
    await writeFile(path.join(root, 'iOS (App)/Info.plist'),
        '<?xml version="1.0"?><plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>27.2</string><key>UIApplicationSceneManifest</key><dict/></dict></plist>\n');
    await writeFile(path.join(root, 'macOS (App)/Info.plist'),
        '<?xml version="1.0"?><plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>27.2</string></dict></plist>\n');
    await writeValidSafariExtension(path.join(root, 'Shared (Extension)/Resources'));

    const xcprojRaw = `{
  "default-configuration": "Release",
  "configurations": ["Debug", "Release",],
  "localizations": {
    "development": "en",
    "supported": ["Base",],
  },
  "files": [
    {
      "kind": "group",
      "path": "Shared (App)",
      "children": [
        {
          "kind": "group",
          "path": "Resources",
          "children": [
            {
              "kind": "variant-group",
              "name": "Main.html",
              "target-membership": ["FluentRead (iOS)/resources", "FluentRead (macOS)/resources",],
              "children": [{ "path": "Base.lproj/Main.html", },],
            },
            {
              "path": "Style.css",
              "target-membership": ["FluentRead (iOS)/resources", "FluentRead (macOS)/resources",],
            },
            {
              "path": "Script.js",
              "target-membership": ["FluentRead (iOS)/resources", "FluentRead (macOS)/resources",],
            },
          ],
        },
      ],
    },
  ],
  "targets": [
    {
      "name": "FluentRead (iOS)",
      "id": "IOS-APP-01",
      "product-type": "application",
      "build-settings": {
        "IPHONEOS_DEPLOYMENT_TARGET": "17.0",
        "MARKETING_VERSION": "1.0",
        "CURRENT_PROJECT_VERSION": "1",
        "PRODUCT_BUNDLE_IDENTIFIER": "org.example.FluentRead",
        "SDKROOT": "iphoneos",
        "VALIDATE_PRODUCT[config=Release]": "YES",
      },
    },
    {
      "name": "FluentRead (macOS)",
      "id": "MAC-APP-02",
      "product-type": "application",
      "build-settings": {
        "ENABLE_APP_SANDBOX": "YES",
        "ENABLE_HARDENED_RUNTIME": "YES",
        "ENABLE_OUTGOING_NETWORK_CONNECTIONS": "YES",
        "MACOSX_DEPLOYMENT_TARGET": "12.0",
        "MARKETING_VERSION": "1.0",
        "CURRENT_PROJECT_VERSION": "1",
        "PRODUCT_BUNDLE_IDENTIFIER": "org.example.FluentRead",
        "SDKROOT": "macosx",
      },
    },
    {
      "name": "FluentRead Extension (iOS)",
      "id": "IOS-EXT-03",
      "product-type": "app-extension",
      "build-settings": {
        "IPHONEOS_DEPLOYMENT_TARGET": "15.0",
        "MARKETING_VERSION": "1.0",
        "CURRENT_PROJECT_VERSION": "1",
        "PRODUCT_BUNDLE_IDENTIFIER": "org.example.FluentRead.Extension",
        "SDKROOT": "iphoneos",
      },
    },
    {
      "name": "FluentRead Extension (macOS)",
      "id": "MAC-EXT-04",
      "product-type": "app-extension",
      "build-settings": {
        "ENABLE_APP_SANDBOX": "YES",
        "ENABLE_HARDENED_RUNTIME": "YES",
        "MACOSX_DEPLOYMENT_TARGET": "12.0",
        "MARKETING_VERSION": "1.0",
        "CURRENT_PROJECT_VERSION": "1",
        "PRODUCT_BUNDLE_IDENTIFIER": "org.example.FluentRead.Extension",
        "SDKROOT": "macosx",
      },
    },
  ],
  "build-settings": {
    "ALWAYS_SEARCH_USER_PATHS": "NO",
    "ONLY_ACTIVE_ARCH[config=Debug]": "YES",
  },
  "last-upgrade": "27.2",
}
`;
    const xcprojPath = path.join(xcodeproj, 'project.xcproj');
    await writeFile(xcprojPath, xcprojRaw);

    const updated = updateSafariXCProject(xcprojRaw, bundleId, {
        platform: 'both',
        marketingVersion: '0.0.44',
        buildNumber: '44',
    });
    assert.deepEqual(updated.minimumOS, {ios: '26.0', macos: '14.0'});
    assert.equal(updated.targets.length, 4);
    await writeFile(xcprojPath, updated.contents);

    await applyContainerGuide(xcodeproj, bundleId, 'both');
    await applySafariAppStoreMetadata(xcodeproj, 'both');
    const localized = await applySafariLocalizedDisplayNames(xcodeproj, 'both');
    assert.equal(localized.verified, true);
    assert.equal(localized.registration, 'xcproj-files');
    assert.deepEqual(localized.targetMembership, [
        'FluentRead (iOS)/resources',
        'FluentRead (macOS)/resources',
        'FluentRead Extension (iOS)/resources',
        'FluentRead Extension (macOS)/resources',
    ]);
    // Idempotent second call
    const localizedAgain = await applySafariLocalizedDisplayNames(xcodeproj, 'both');
    assert.equal(localizedAgain.verified, true);

    const privacy = await applyPrivacyManifest(xcodeproj, 'both');
    assert.equal(privacy.registration, 'xcproj-files');
    assert.deepEqual(privacy.targetMembership, ['FluentRead (iOS)/resources', 'FluentRead (macOS)/resources']);
    assert.equal(registerPrivacyManifestInXCProject(await readFile(xcprojPath, 'utf8')).registration, 'xcproj-files');
    assert.equal(registerLocalizedInfoPlistInXCProject(await readFile(xcprojPath, 'utf8')).registration, 'xcproj-files');

    // macOS Extension missing ENABLE_OUTGOING_NETWORK_CONNECTIONS fails before patch, succeeds after patch
    await assert.rejects(verifySafariEntitlements(xcodeproj, 'both', {patch: false}), /ENABLE_OUTGOING_NETWORK_CONNECTIONS/u);
    const patchedEnt = await verifySafariEntitlements(xcodeproj, 'both', {patch: true});
    assert.equal(patchedEnt.verified, true);
    assert.equal(patchedEnt.mode, 'xcode26-build-settings');

    const finalParsed = JSON.parse(await readFile(xcprojPath, 'utf8'));
    assert.ok(finalParsed.localizations.supported.includes('zh-Hans'));
    assert.ok(finalParsed.localizations.supported.includes('zh-Hant'));
    assert.ok(finalParsed.localizations.supported.includes('en'));
    assert.equal(readSafariXCProject(await readFile(xcprojPath, 'utf8'), 'both').rawTargets.length, 4);

    // Full verifySafariXcodeProject passes with both explicit and inferred platform
    const audit = await verifySafariXcodeProject(root, {
        platform: 'both',
        bundleId,
        marketingVersion: '0.0.44',
        buildNumber: '44',
        requireAppStoreMetadata: true,
        requireLocalizedDisplayNames: true,
    });
    assert.equal(audit.verified, true);
    assert.equal(audit.projectFormat, 'xcproj');
    assert.equal(audit.platform, 'both');
    assert.deepEqual(audit.minimumOS, {ios: '26.0', macos: '14.0'});
    assert.equal(audit.entitlements.mode, 'xcode26-build-settings');
    assert.equal(audit.privacyManifest.registration, 'xcproj-files');
    assert.equal(audit.localizedDisplayNames.registration, 'xcproj-files');

    const inferred = await verifySafariXcodeProject(root, {requireAppStoreMetadata: true, requireLocalizedDisplayNames: true});
    assert.equal(inferred.verified, true);
    assert.equal(inferred.platform, 'both');
});
