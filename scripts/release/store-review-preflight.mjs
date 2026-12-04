#!/usr/bin/env node
/**
 * @file scripts/release/store-review-preflight.mjs
 * 自动化多商店审核预检（Chrome / Edge / Firefox AMO / Safari / Greasy Fork）：
 * 校验最终构建清单、CSP、身份标识、本地化 metadata、权限与 PRIVACY.md 披露映射、AMO 告警边界、
 * Safari PrivacyInfo.xcprivacy（及可选 Xcode 工程）与 Greasy Fork 体积/头信息/许可规则。
 * 产出确定性 <target>-preflight.json 与 <target>-review-notes.md；不执行真实签名或商店上传。
 */
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {checkEcosystemMatrix} from './check-ecosystem-matrix.mjs';
import {
    validatePrivacyManifestXml,
    verifySafariBuild,
    verifySafariXcodeProject,
} from '../safari/xcode-project.mjs';
import {resolveExpectedVendorNotices} from '../verify-userscript-greasyfork-build.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const SUPPORTED_STORE_TARGETS = ['chrome', 'edge', 'firefox-amo', 'safari', 'greasyfork'];
const EXPECTED_CSP = "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';";

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

async function readJson(filePath) {
    return JSON.parse(await readFile(filePath, 'utf8'));
}

function isHostPattern(permission) {
    return permission === '<all_urls>' || /^(?:https?|file|ftp|\*):\/\//u.test(permission);
}

function deriveChromeExtensionId(base64Key) {
    const digest = createHash('sha256').update(Buffer.from(base64Key, 'base64')).digest('hex').slice(0, 32);
    return [...digest].map(char => String.fromCharCode(97 + parseInt(char, 16))).join('');
}

async function verifyLocalizedMetadata(root, buildDir, manifest) {
    const errors = [];
    if (manifest.name !== '__MSG_extensionName__' || manifest.description !== '__MSG_extensionDescription__') {
        errors.push('Manifest name/description must use localized __MSG_*__ placeholders');
    }
    if (manifest.default_locale !== 'en') {
        errors.push(`Manifest default_locale must be "en", actual=${JSON.stringify(manifest.default_locale)}`);
    }
    const action = manifest.manifest_version === 2 ? manifest.browser_action : manifest.action;
    if (action?.default_title !== '__MSG_extensionToolbarTitle__') {
        errors.push('Toolbar default_title must use __MSG_extensionToolbarTitle__');
    }
    const descriptions = await readJson(path.join(root, 'src/core/i18n/messages/product-descriptions.json'));
    const toolbarDescriptions = await readJson(path.join(root, 'src/core/i18n/messages/toolbar-descriptions.json'));
    const expectedLocales = Object.keys(descriptions).map(lang =>
        lang === 'zh-CN' ? 'zh_CN' : lang === 'zh-TW' ? 'zh_TW' : lang.split('-')[0],
    ).sort();
    const localesDir = path.join(buildDir, '_locales');
    if (!existsSync(localesDir)) {
        errors.push(`Missing _locales directory in ${buildDir}`);
        return {locales: [], errors};
    }
    const actualLocales = (await readdir(localesDir, {withFileTypes: true}))
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort();
    if (JSON.stringify(actualLocales) !== JSON.stringify(expectedLocales)) {
        errors.push(`Localized metadata locales drift: expected=${expectedLocales.join(',')}, actual=${actualLocales.join(',')}`);
    }
    for (const [lang, expectedDesc] of Object.entries(descriptions)) {
        const locale = lang === 'zh-CN' ? 'zh_CN' : lang === 'zh-TW' ? 'zh_TW' : lang.split('-')[0];
        const msgFile = path.join(localesDir, locale, 'messages.json');
        if (!existsSync(msgFile)) {
            errors.push(`Missing _locales/${locale}/messages.json`);
            continue;
        }
        const messages = await readJson(msgFile);
        const name = messages.extensionName?.message;
        const desc = messages.extensionDescription?.message;
        const toolbar = messages.extensionToolbarTitle?.message;
        if (!name || !name.trim()) errors.push(`${locale} missing extensionName`);
        if (desc !== expectedDesc || desc.length > 132 || /[\r\n]/u.test(desc)) {
            errors.push(`${locale} extensionDescription drift or exceeds 132 chars`);
        }
        if (toolbar !== `${name} · ${toolbarDescriptions[lang]}`) {
            errors.push(`${locale} extensionToolbarTitle drift`);
        }
    }
    return {locales: actualLocales, errors};
}

function auditPermissions(manifest, targetKey, disclosures) {
    const errors = [];
    const disclosed = [];
    const mandatoryPerms = new Set(manifest.permissions ?? []);
    const optionalPerms = new Set(manifest.optional_permissions ?? []);
    const apiPerms = new Set();
    const hostPerms = new Set();

    for (const perm of [...mandatoryPerms, ...optionalPerms]) {
        if (isHostPattern(perm)) hostPerms.add(perm);
        else apiPerms.add(perm);
    }
    for (const host of [...(manifest.host_permissions ?? []), ...(manifest.optional_host_permissions ?? [])]) {
        hostPerms.add(host);
    }

    for (const perm of [...apiPerms].sort()) {
        const entry = disclosures.permissions[perm];
        if (!entry) {
            errors.push(`Undocumented permission "${perm}" in ${targetKey} manifest (missing from store-disclosures.json)`);
            continue;
        }
        if (!entry.targets.includes(targetKey)) {
            errors.push(`Permission "${perm}" is not authorized for target "${targetKey}" in store-disclosures.json`);
            continue;
        }
        if (entry.optional === true && mandatoryPerms.has(perm)) {
            errors.push(`Permission "${perm}" must be declared in optional_permissions, not mandatory permissions, for target "${targetKey}"`);
            continue;
        }
        disclosed.push({
            permission: perm,
            kind: 'api',
            optional: optionalPerms.has(perm),
            justification: entry.justification,
            privacySection: entry.privacySection,
        });
    }

    for (const host of [...hostPerms].sort()) {
        const entry = disclosures.hostPermissions[host];
        if (!entry) {
            errors.push(`Undocumented host permission "${host}" in ${targetKey} manifest (missing from store-disclosures.json)`);
            continue;
        }
        disclosed.push({
            permission: host,
            kind: 'host',
            optional: (manifest.optional_permissions ?? []).includes(host)
                || (manifest.optional_host_permissions ?? []).includes(host),
            justification: entry.justification,
            privacySection: entry.privacySection,
        });
    }

    return {disclosed, errors};
}

function checkCsp(manifest, errors) {
    const csp = typeof manifest.content_security_policy === 'string'
        ? manifest.content_security_policy
        : manifest.content_security_policy?.extension_pages;
    if (csp !== EXPECTED_CSP) {
        errors.push(`Unexpected CSP: expected "${EXPECTED_CSP}", actual=${JSON.stringify(csp)}`);
    }
    return csp ?? null;
}

function verifyPrivacyDocsExist(root, disclosures, errors) {
    for (const key of ['rootDocument', 'englishDocument', 'chineseDocument']) {
        const rel = disclosures.privacyPolicy[key];
        if (!existsSync(path.join(root, rel))) {
            errors.push(`Missing privacy policy document: ${rel}`);
        }
    }
}

function buildReviewNotesMarkdown(target, result, disclosures) {
    const lines = [
        `# FluentRead Store Review Notes — ${target}`,
        '',
        `- Version: \`${result.version}\``,
        `- Passed Preflight: \`${result.passed}\``,
        `- Signed: \`${result.signed}\` · Store Submission Performed: \`false\``,
        `- Privacy Policy: \`${disclosures.privacyPolicy.rootDocument}\` / ${disclosures.privacyPolicy.publicUrl}`,
        '',
    ];
    if (result.permissions?.length) {
        lines.push('## Permission Disclosures', '', '| Permission | Kind | Optional | Justification | Privacy Reference |', '| --- | --- | --- | --- | --- |');
        for (const item of result.permissions) {
            lines.push(`| \`${item.permission}\` | ${item.kind} | ${item.optional ? 'yes' : 'no'} | ${item.justification} | \`${item.privacySection}\` |`);
        }
        lines.push('');
    }
    if (target === 'firefox-amo') {
        lines.push('## Firefox AMO Compatibility & Warning Boundaries', '');
        lines.push('- Desktop minimum version: `140.0` (retains ESR 140). Built-in data consent requires Desktop 140 / Android 142.');
        lines.push('- `gecko_android` is intentionally omitted until real-device Firefox for Android verification is complete.');
        lines.push('');
        lines.push('### Documented Warning Boundaries', '');
        for (const item of disclosures.firefoxAmoDocumentedWarnings) {
            lines.push(`- **${item.id}** (${item.source}): ${item.boundary}`);
        }
        lines.push('');
        if (result.amoLint) {
            lines.push(`### addons-linter Report Summary`, '');
            lines.push(`- Errors: \`${result.amoLint.errors}\` · Warnings: \`${result.amoLint.warnings}\` · Android warnings: \`${result.amoLint.androidWarnings.count}\``);
            lines.push(`- Undocumented warning codes: ${result.amoLint.undocumentedWarningCodes.length ? result.amoLint.undocumentedWarningCodes.map(c => `\`${c}\``).join(', ') : 'none'}`);
            lines.push('');
        }
    }
    if (target === 'safari') {
        lines.push('## Safari Container Privacy, Metadata & Signing Boundary', '');
        lines.push(`- Container \`PrivacyInfo.xcprivacy\` verified against Apple ITMS-91053 schema (\`NSPrivacyTracking = false\`, SHA-256: \`${result.privacyManifestSha256 ?? 'n/a'}\`).`);
        lines.push('- Container app supports 8 locales (`en`, `zh-Hans`, `zh-Hant`, `ja`, `ko`, `es`, `fr`, `ru`) matching `_locales/`.');
        lines.push('- macOS/iOS packaging injects `LSApplicationCategoryType` (`public.app-category.productivity`) and `ITSAppUsesNonExemptEncryption = false` (HTTPS/TLS + open-source GPL-3.0 client-side user backup encryption), and verifies App Sandbox + `com.apple.security.network.client` entitlements.');
        if (result.xcodeProjectAudit) {
            lines.push(`- Audited Xcode project: format=\`${result.xcodeProjectAudit.projectFormat}\`, platform=\`${result.xcodeProjectAudit.platform}\`, bundleId=\`${result.xcodeProjectAudit.bundleId}\`, appStoreMetadataVerified=\`${result.xcodeProjectAudit.appStoreMetadata?.verified ?? false}\`.`);
        } else {
            lines.push('- CI verifies unsigned web-extension assets and cross-platform Xcode project invariants only. Real Apple Developer signing, AppIcon 1024×1024 review, notarization, and App Store Connect upload remain maintainer-executed on macOS.');
        }
        lines.push('', '### Suggested App Store Reviewer Test Steps', '');
        lines.push('1. Launch the FluentRead container app and follow the on-screen guide to enable **FluentRead** in Safari Extensions settings (macOS: Safari → Settings → Extensions; iOS: Settings → Apps → Safari → Extensions).');
        lines.push('2. Open any public HTTPS article (e.g., an English Wikipedia page), click the FluentRead toolbar/page-menu entry, and grant webpage access when Safari prompts.');
        lines.push('3. Click **Translate**; if using the built-in free translation pool on Safari, allow the single prompted translation provider host and verify bilingual translation and **Restore original** toggle cleanly.');
        lines.push('4. Optional: select a short sentence to verify selection translation, or open **Settings** to configure a custom provider or WebDAV cloud backup.');
        lines.push('');
    }
    if (target === 'greasyfork') {
        lines.push('## Greasy Fork Compliance Summary', '');
        lines.push(`- Source size: \`${result.bytes}\` bytes (limit: \`2000000\` bytes)`);
        lines.push(`- Pinned immutable CDN commit: \`${result.pinnedCommit ?? 'n/a'}\``);
        lines.push('- License: `GPL-3.0-only`, non-minified readable source with externalized vendor & data resources.');
        lines.push('');
    }
    if (result.errors.length) {
        lines.push('## Blocking Errors', '');
        for (const err of result.errors) lines.push(`- ${err}`);
        lines.push('');
    }
    return `${lines.join('\n')}`;
}

async function preflightChrome(root, buildDir, matrix, disclosures, productVersion) {
    const errors = [];
    verifyPrivacyDocsExist(root, disclosures, errors);
    const manifest = await readJson(path.join(buildDir, 'manifest.json'));
    if (manifest.version !== productVersion) {
        errors.push(`Chrome manifest.version mismatch: expected=${productVersion}, actual=${manifest.version}`);
    }
    if (manifest.manifest_version !== 3) errors.push(`Chrome manifest_version must be 3, actual=${manifest.manifest_version}`);
    if (manifest.minimum_chrome_version !== matrix.targets.chrome.minHost.chrome) {
        errors.push(`Chrome minimum_chrome_version must be ${matrix.targets.chrome.minHost.chrome}, actual=${manifest.minimum_chrome_version}`);
    }
    if (manifest.browser_specific_settings?.gecko || manifest.browser_specific_settings?.safari) {
        errors.push('Chrome manifest must not contain Firefox or Safari browser_specific_settings');
    }
    if (typeof manifest.key !== 'string' || !manifest.key.trim()) {
        errors.push('Chrome manifest missing public key');
    } else {
        const derivedId = deriveChromeExtensionId(manifest.key);
        if (derivedId !== matrix.targets.chrome.identity) {
            errors.push(`Chrome key derives ${derivedId}, expected ${matrix.targets.chrome.identity}`);
        }
    }
    if (!manifest.oauth2?.client_id || !manifest.oauth2?.scopes?.includes('https://www.googleapis.com/auth/drive.appdata')) {
        errors.push('Chrome manifest missing expected Google Drive oauth2 configuration');
    }
    const csp = checkCsp(manifest, errors);
    const localized = await verifyLocalizedMetadata(root, buildDir, manifest);
    errors.push(...localized.errors);
    const perms = auditPermissions(manifest, 'chrome', disclosures);
    errors.push(...perms.errors);
    return {
        target: 'chrome',
        version: manifest.version,
        passed: errors.length === 0,
        signed: false,
        storeSubmissionPerformed: false,
        identity: matrix.targets.chrome.identity,
        csp,
        locales: localized.locales,
        permissions: perms.disclosed,
        errors,
    };
}

async function preflightEdge(root, buildDir, matrix, disclosures, productVersion) {
    const errors = [];
    verifyPrivacyDocsExist(root, disclosures, errors);
    const manifest = await readJson(path.join(buildDir, 'manifest.json'));
    if (manifest.version !== productVersion) {
        errors.push(`Edge manifest.version mismatch: expected=${productVersion}, actual=${manifest.version}`);
    }
    if (manifest.manifest_version !== 3) errors.push(`Edge manifest_version must be 3, actual=${manifest.manifest_version}`);
    if (manifest.minimum_chrome_version !== matrix.targets.edge.minHost.edge) {
        errors.push(`Edge minimum_chrome_version must be ${matrix.targets.edge.minHost.edge}, actual=${manifest.minimum_chrome_version}`);
    }
    if (manifest.key || manifest.oauth2) errors.push('Edge manifest must not contain Chrome key or oauth2 fields');
    if (manifest.browser_specific_settings?.gecko || manifest.browser_specific_settings?.safari) {
        errors.push('Edge manifest must not contain Firefox or Safari browser_specific_settings');
    }
    const csp = checkCsp(manifest, errors);
    const localized = await verifyLocalizedMetadata(root, buildDir, manifest);
    errors.push(...localized.errors);
    const perms = auditPermissions(manifest, 'edge', disclosures);
    errors.push(...perms.errors);
    return {
        target: 'edge',
        version: manifest.version,
        passed: errors.length === 0,
        signed: false,
        storeSubmissionPerformed: false,
        identity: matrix.targets.edge.identity,
        csp,
        locales: localized.locales,
        permissions: perms.disclosed,
        errors,
    };
}

async function preflightFirefoxAmo(root, buildDir, matrix, disclosures, amoLintReportPath, productVersion) {
    const errors = [];
    verifyPrivacyDocsExist(root, disclosures, errors);
    const manifest = await readJson(path.join(buildDir, 'manifest.json'));
    if (manifest.version !== productVersion) {
        errors.push(`Firefox AMO manifest.version mismatch: expected=${productVersion}, actual=${manifest.version}`);
    }
    if (manifest.manifest_version !== 2) errors.push(`Firefox AMO manifest_version must be 2, actual=${manifest.manifest_version}`);
    if (Object.hasOwn(manifest, 'minimum_chrome_version')) errors.push('Firefox manifest must not declare minimum_chrome_version');
    const gecko = manifest.browser_specific_settings?.gecko;
    if (gecko?.id !== matrix.targets.firefox.identity) {
        errors.push(`Firefox gecko.id mismatch: expected ${matrix.targets.firefox.identity}, actual=${gecko?.id}`);
    }
    if (gecko?.strict_min_version !== matrix.targets.firefox.minHost.gecko) {
        errors.push(`Firefox gecko.strict_min_version mismatch: expected ${matrix.targets.firefox.minHost.gecko}, actual=${gecko?.strict_min_version}`);
    }
    if (matrix.targets.firefox.androidManifestDeclared === false && manifest.browser_specific_settings?.gecko_android) {
        errors.push('Firefox manifest declares gecko_android while ecosystem-compatibility.json marks androidManifestDeclared: false');
    }
    const requiredData = [...(gecko?.data_collection_permissions?.required ?? [])].sort();
    const expectedData = Object.keys(disclosures.firefoxAmoDataCollection).sort();
    if (JSON.stringify(requiredData) !== JSON.stringify(expectedData)) {
        errors.push(`Firefox data_collection_permissions.required mismatch: expected=${expectedData.join(',')}, actual=${requiredData.join(',')}`);
    }
    const csp = checkCsp(manifest, errors);
    const localized = await verifyLocalizedMetadata(root, buildDir, manifest);
    errors.push(...localized.errors);
    const perms = auditPermissions(manifest, 'firefox', disclosures);
    errors.push(...perms.errors);

    let amoLint = null;
    if (amoLintReportPath) {
        const resolvedReportPath = path.resolve(amoLintReportPath);
        const report = await readJson(resolvedReportPath);
        if (!report || !Array.isArray(report.errors) || !Array.isArray(report.warnings) || !Array.isArray(report.notices)) {
            errors.push('Invalid addons-linter report: expected errors, warnings, and notices arrays');
            amoLint = {
                reportPath: resolvedReportPath,
                valid: false,
                errors: 0,
                warnings: 0,
                androidWarnings: {count: 0, codes: []},
                undocumentedWarningCodes: [],
            };
        } else {
            const lintErrors = report.errors;
            const lintWarnings = report.warnings;
            if (lintErrors.length > 0) {
                errors.push(`addons-linter reported ${lintErrors.length} blocking error(s)`);
            }
            const documentedCodes = new Set(disclosures.firefoxAmoDocumentedWarnings.flatMap(item => item.codes));
            const undocumentedCodes = [...new Set(lintWarnings.map(w => String(w.code ?? 'UNKNOWN')).filter(code => !documentedCodes.has(code)))].sort();
            if (undocumentedCodes.length > 0) {
                errors.push(`addons-linter reported undocumented warning code(s): ${undocumentedCodes.join(', ')}`);
            }
            const androidPattern = /\bandroid\b|gecko_android/iu;
            const androidMatched = lintWarnings.filter(w =>
                androidPattern.test(String(w.code ?? ''))
                || androidPattern.test(String(w.message ?? ''))
                || androidPattern.test(String(w.description ?? '')));
            amoLint = {
                reportPath: resolvedReportPath,
                valid: true,
                errors: lintErrors.length,
                warnings: lintWarnings.length,
                androidWarnings: {
                    count: androidMatched.length,
                    codes: [...new Set(androidMatched.map(w => String(w.code ?? 'UNKNOWN')))].sort(),
                },
                undocumentedWarningCodes: undocumentedCodes,
            };
        }
    }

    return {
        target: 'firefox-amo',
        version: manifest.version,
        passed: errors.length === 0,
        signed: false,
        storeSubmissionPerformed: false,
        identity: matrix.targets.firefox.identity,
        androidManifestDeclared: matrix.targets.firefox.androidManifestDeclared,
        androidReadinessFloor: matrix.targets.firefox.minHost.geckoAndroidReadinessFloor,
        csp,
        locales: localized.locales,
        permissions: perms.disclosed,
        amoLint,
        errors,
    };
}

async function preflightSafari(root, buildDir, matrix, disclosures, safariProjectDir, productVersion) {
    const errors = [];
    verifyPrivacyDocsExist(root, disclosures, errors);
    let buildSummary = null;
    try {
        buildSummary = await verifySafariBuild(buildDir);
    } catch (error) {
        errors.push(`verifySafariBuild failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const manifest = await readJson(path.join(buildDir, 'manifest.json'));
    if (manifest.version !== productVersion) {
        errors.push(`Safari manifest.version mismatch: expected=${productVersion}, actual=${manifest.version}`);
    }
    const csp = checkCsp(manifest, errors);
    const localized = await verifyLocalizedMetadata(root, buildDir, manifest);
    errors.push(...localized.errors);
    const perms = auditPermissions(manifest, 'safari', disclosures);
    errors.push(...perms.errors);

    const privacyPath = path.join(root, 'scripts/safari/container/PrivacyInfo.xcprivacy');
    let privacyManifestSha256 = null;
    try {
        const xml = await readFile(privacyPath, 'utf8');
        validatePrivacyManifestXml(xml);
        privacyManifestSha256 = createHash('sha256').update(xml).digest('hex');
    } catch (error) {
        errors.push(`Safari PrivacyInfo.xcprivacy check failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    let xcodeProjectAudit = null;
    if (safariProjectDir) {
        try {
            xcodeProjectAudit = await verifySafariXcodeProject(safariProjectDir, {
                expectedBuildSha256: buildSummary?.buildSha256,
            });
        } catch (error) {
            errors.push(`Safari Xcode project audit failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    return {
        target: 'safari',
        version: manifest.version,
        passed: errors.length === 0,
        signed: false,
        notarized: false,
        storeSubmissionPerformed: false,
        identity: matrix.targets.safari.identity,
        minimumSafari: matrix.targets.safari.minHost.safari,
        csp,
        locales: localized.locales,
        permissions: perms.disclosed,
        privacyManifestSha256,
        buildSha256: buildSummary?.buildSha256 ?? null,
        xcodeProjectAudit,
        errors,
    };
}

async function preflightGreasyFork(root, buildDir, vendorDir, matrix, disclosures) {
    const errors = [];
    verifyPrivacyDocsExist(root, disclosures, errors);
    const pkg = await readJson(path.join(root, 'package.json'));
    const scriptPath = path.join(buildDir, 'fluent-read.user.js');
    const dataPath = path.join(buildDir, 'fluentread-data.v1.js');
    const vendorPath = path.join(vendorDir, 'fluentread-vendor.v1.js');

    const source = await readFile(scriptPath, 'utf8');
    const bytes = Buffer.byteLength(source);
    const maxBytes = matrix.targets['userscript-greasyfork'].minHost.maxSourceBytes;
    if (!source.startsWith('// ==UserScript==\n')) errors.push('Greasy Fork script must start with // ==UserScript==');
    if (bytes > maxBytes) errors.push(`Greasy Fork source exceeds ${maxBytes} bytes (${bytes} bytes)`);
    const versionMatch = /^\/\/ @version\s+(\S+)$/mu.exec(source);
    if (versionMatch?.[1] !== pkg.userscriptVersion) {
        errors.push(`Greasy Fork @version mismatch: expected=${pkg.userscriptVersion}, actual=${versionMatch?.[1]}`);
    }
    const namespaceMatch = /^\/\/ @namespace\s+(\S+)$/mu.exec(source);
    if (namespaceMatch?.[1] !== matrix.targets['userscript-greasyfork'].identity) {
        errors.push(`Greasy Fork @namespace mismatch: expected=${matrix.targets['userscript-greasyfork'].identity}, actual=${namespaceMatch?.[1]}`);
    }
    if (!/^\/\/ @license\s+GPL-3\.0-only$/mu.test(source)) {
        errors.push('Greasy Fork metadata must declare @license GPL-3.0-only');
    }
    if (/^\/\/ @require\s+http:\/\//gmu.test(source)) {
        errors.push('Greasy Fork @require must not contain local http:// URLs');
    }
    const requirePattern = /^\/\/ @require\s+https:\/\/cdn\.jsdelivr\.net\/gh\/FluentRead\/FluentRead@([a-f0-9]{40})\/userscript\/resources\/(fluentread-(?:vendor|data)\.v1\.js)$/gmu;
    const matches = [...source.matchAll(requirePattern)];
    if (matches.length !== 2 || matches[0][1] !== matches[1][1]) {
        errors.push('Greasy Fork source must pin both vendor and data resources to the same 40-char commit SHA');
    }
    if (source.includes('Symbol.for("Dexie")')) {
        errors.push('Greasy Fork source must not register host Dexie singleton');
    }
    if (!existsSync(dataPath)) {
        errors.push(`Missing Greasy Fork data resource: ${dataPath}`);
    }
    if (existsSync(vendorPath)) {
        const vendor = await readFile(vendorPath, 'utf8');
        for (const expected of resolveExpectedVendorNotices(root)) {
            if (!vendor.includes(expected.notice)) {
                errors.push(`Greasy Fork vendor notice missing or drifted: expected "${expected.notice}"`);
            }
        }
    } else {
        errors.push(`Missing Greasy Fork vendor resource: ${vendorPath}`);
    }

    return {
        target: 'greasyfork',
        version: pkg.userscriptVersion,
        passed: errors.length === 0,
        signed: false,
        storeSubmissionPerformed: false,
        identity: matrix.targets['userscript-greasyfork'].identity,
        bytes,
        maxSourceBytes: maxBytes,
        pinnedCommit: matches[0]?.[1] ?? null,
        permissions: [],
        errors,
    };
}

export async function runStoreReviewPreflight({
    root = ROOT,
    targets,
    outDir = path.join(root, 'reports/release/preflight'),
    amoLintReport,
    safariProject,
    dirs = {},
} = {}) {
    assert(Array.isArray(targets) && targets.length > 0, 'At least one --target is required');
    const resolvedTargets = targets.includes('all') ? [...SUPPORTED_STORE_TARGETS] : [...new Set(targets)];
    for (const target of resolvedTargets) {
        assert(SUPPORTED_STORE_TARGETS.includes(target), `Unsupported store preflight target: ${target}`);
    }

    const pkg = await readJson(path.join(root, 'package.json'));
    const matrix = await readJson(path.join(root, 'scripts/release/ecosystem-compatibility.json'));
    const disclosures = await readJson(path.join(root, 'scripts/release/store-disclosures.json'));
    // Ensure matrix itself has no drift when running against the full repo
    let matrixCheck = null;
    if (path.resolve(root) === path.resolve(ROOT)) {
        matrixCheck = await checkEcosystemMatrix({root});
    }

    const resolvedOutDir = path.resolve(root, outDir);
    await mkdir(resolvedOutDir, {recursive: true});

    const results = [];
    for (const target of resolvedTargets) {
        let result;
        if (target === 'chrome') {
            result = await preflightChrome(root, path.resolve(root, dirs.chrome ?? '.output/chrome-mv3'), matrix, disclosures, pkg.version);
        } else if (target === 'edge') {
            result = await preflightEdge(root, path.resolve(root, dirs.edge ?? '.output/edge-mv3'), matrix, disclosures, pkg.version);
        } else if (target === 'firefox-amo') {
            result = await preflightFirefoxAmo(root, path.resolve(root, dirs.firefox ?? '.output/firefox-mv2'), matrix, disclosures, amoLintReport, pkg.version);
        } else if (target === 'safari') {
            result = await preflightSafari(root, path.resolve(root, dirs.safari ?? '.output/safari-mv2'), matrix, disclosures, safariProject, pkg.version);
        } else if (target === 'greasyfork') {
            result = await preflightGreasyFork(
                root,
                path.resolve(root, dirs.greasyfork ?? '.output/userscript-greasyfork'),
                path.resolve(root, dirs.greasyforkVendor ?? '.output/userscript-vendor'),
                matrix,
                disclosures,
            );
        }
        const jsonPath = path.join(resolvedOutDir, `${target}-preflight.json`);
        const notesPath = path.join(resolvedOutDir, `${target}-review-notes.md`);
        await writeFile(jsonPath, `${JSON.stringify(result, null, 2)}\n`);
        await writeFile(notesPath, buildReviewNotesMarkdown(target, result, disclosures));
        results.push({...result, jsonPath, notesPath});
    }

    const passed = results.every(item => item.passed);
    return {
        passed,
        outDir: resolvedOutDir,
        ...(matrixCheck ? {compatibilityMatrixSha256: matrixCheck.compatibilityMatrixSha256} : {}),
        results,
    };
}

export function parseStorePreflightArgs(argv) {
    const opts = {targets: [], dirs: {}};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') return {help: true};
        const value = argv[i + 1];
        assert(value && !value.startsWith('--'), `Missing value for ${arg}`);
        if (arg === '--target') opts.targets.push(value);
        else if (arg === '--out-dir') opts.outDir = value;
        else if (arg === '--amo-lint-report') opts.amoLintReport = value;
        else if (arg === '--safari-project') opts.safariProject = value;
        else if (arg === '--chrome-dir') opts.dirs.chrome = value;
        else if (arg === '--edge-dir') opts.dirs.edge = value;
        else if (arg === '--firefox-dir') opts.dirs.firefox = value;
        else if (arg === '--safari-dir') opts.dirs.safari = value;
        else if (arg === '--greasyfork-dir') opts.dirs.greasyfork = value;
        else if (arg === '--greasyfork-vendor-dir') opts.dirs.greasyforkVendor = value;
        else throw new Error(`Unknown option: ${arg}`);
        i += 1;
    }
    assert(opts.targets.length > 0, 'Specify at least one --target <chrome|edge|firefox-amo|safari|greasyfork|all>');
    return opts;
}

async function main() {
    const opts = parseStorePreflightArgs(process.argv.slice(2));
    if (opts.help) {
        console.log('Usage: node scripts/release/store-review-preflight.mjs --target <chrome|edge|firefox-amo|safari|greasyfork|all> [--out-dir reports/release/preflight] [--amo-lint-report FILE] [--safari-project DIR]');
        return;
    }
    const summary = await runStoreReviewPreflight(opts);
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => {
        console.error(`[store-review-preflight] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
