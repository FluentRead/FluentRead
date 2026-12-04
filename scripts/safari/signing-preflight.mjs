#!/usr/bin/env node
/**
 * @file scripts/safari/signing-preflight.mjs
 * 本地维护者 Safari Apple Developer 签名与公证只读预检工具。
 * 检查 TEAM_ID、本机 macOS 签名证书（security find-identity）、notarytool（仅 developer-id macOS 分发必需）与 xcodebuild，
 * 可选导出确定性 ExportOptions-{macos,ios}.plist 与精确归档/分发命令。
 * 明确区分 CI 无签名验证边界与本地维护者真实 Apple Developer 签名流程，绝不伪造已签名状态。
 */
import {spawnSync} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {BUNDLE_IDENTIFIER_PATTERN} from './xcode-project.mjs';

export const TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/u;
export const SUPPORTED_EXPORT_METHODS = ['app-store-connect', 'developer-id'];
export const SUPPORTED_SIGNING_STYLES = ['automatic', 'manual'];

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

export function classifyCodeSigningIdentity(label) {
    const text = String(label || '');
    if (/^Developer ID Application:/u.test(text)) return 'developer-id';
    if (/^(?:Apple Distribution|3rd Party Mac Developer Application|iPhone Distribution):/u.test(text)) return 'app-store-connect';
    if (/^(?:Apple Development|Mac Developer|iPhone Developer):/u.test(text)) return 'development';
    return 'other';
}

export function parseCodeSigningIdentities(output) {
    const identities = [];
    for (const line of String(output || '').split(/\r?\n/u)) {
        const match = /^\s*\d+\)\s+([A-F0-9]{40})\s+"([^"]+)"(?:\s+\(([^)]+)\))?/u.exec(line);
        if (!match) continue;
        identities.push({
            sha1Prefix: match[1].slice(0, 8),
            label: match[2],
            kind: classifyCodeSigningIdentity(match[2]),
            status: match[3] ?? 'valid',
        });
    }
    return identities;
}

export function createExportOptionsPlist({
    teamId,
    bundleId,
    platform,
    method = 'app-store-connect',
    signingStyle = 'automatic',
}) {
    assert(TEAM_ID_PATTERN.test(teamId), 'Apple TEAM_ID 必须是 10 位大写字母/数字');
    assert(BUNDLE_IDENTIFIER_PATTERN.test(bundleId), '请提供合法的反向域名 bundle ID');
    assert(['macos', 'ios'].includes(platform), 'ExportOptions 平台只能为 macos 或 ios');
    assert(SUPPORTED_EXPORT_METHODS.includes(method), `不支持的导出方式：${method}`);
    assert(SUPPORTED_SIGNING_STYLES.includes(signingStyle), `不支持的签名模式：${signingStyle}`);
    assert(!(platform === 'ios' && method === 'developer-id'), 'iOS 平台不支持 developer-id 导出方式');
    const extensionBundleId = `${bundleId}.Extension`;
    const lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        '\t<key>method</key>',
        `\t<string>${method}</string>`,
        '\t<key>signingStyle</key>',
        `\t<string>${signingStyle}</string>`,
        '\t<key>teamID</key>',
        `\t<string>${teamId}</string>`,
        '\t<key>uploadSymbols</key>',
        '\t<true/>',
    ];
    if (signingStyle === 'manual') {
        lines.push(
            '\t<key>provisioningProfiles</key>',
            '\t<dict>',
            `\t\t<key>${bundleId}</key>`,
            `\t\t<string>REPLACE_WITH_${platform.toUpperCase()}_APP_PROFILE_NAME</string>`,
            `\t\t<key>${extensionBundleId}</key>`,
            `\t\t<string>REPLACE_WITH_${platform.toUpperCase()}_EXTENSION_PROFILE_NAME</string>`,
            '\t</dict>',
        );
    }
    lines.push('</dict>', '</plist>', '');
    return lines.join('\n');
}

export function buildSigningCommands({
    projectPath = '.output/safari-xcode/FluentRead/FluentRead.xcodeproj',
    teamId,
    platform = 'both',
    method = 'app-store-connect',
    exportOptionsDir = '.output/safari-export-options',
}) {
    assert(['both', 'macos', 'ios'].includes(platform), '--platform 只能为 both、macos 或 ios');
    assert(SUPPORTED_EXPORT_METHODS.includes(method), `不支持的导出方式：${method}`);
    const teamArg = teamId ? `DEVELOPMENT_TEAM=${teamId}` : 'DEVELOPMENT_TEAM=<YOUR_10_CHAR_TEAM_ID>';
    const commands = [];
    if (platform !== 'ios') {
        const macScheme = platform === 'both' ? 'FluentRead (macOS)' : 'FluentRead';
        const macEntry = {
            platform: 'macos',
            method,
            scheme: macScheme,
            archive: `xcodebuild -project ${projectPath} -scheme "${macScheme}" -configuration Release -archivePath .output/safari-archives/FluentRead-macos.xcarchive ${teamArg} archive`,
            export: `xcodebuild -exportArchive -archivePath .output/safari-archives/FluentRead-macos.xcarchive -exportOptionsPlist ${path.posix.join(exportOptionsDir, 'ExportOptions-macos.plist')} -exportPath .output/safari-exports/macos`,
        };
        if (method === 'developer-id') {
            macEntry.packageZip = 'ditto -c -k --keepParent .output/safari-exports/macos/FluentRead.app .output/safari-exports/macos/FluentRead.zip';
            macEntry.notarize = 'xcrun notarytool submit .output/safari-exports/macos/FluentRead.zip --keychain-profile "<NOTARYTOOL_PROFILE>" --wait';
            macEntry.staple = 'xcrun stapler staple .output/safari-exports/macos/FluentRead.app';
            macEntry.assess = 'spctl --assess --type execute --verbose=4 .output/safari-exports/macos/FluentRead.app';
        } else {
            macEntry.upload = 'Upload exported macOS .pkg via Transporter or Xcode Organizer to App Store Connect (notarytool is only for Developer ID direct distribution).';
        }
        commands.push(macEntry);
    }
    if (platform !== 'macos') {
        const iosScheme = platform === 'both' ? 'FluentRead (iOS)' : 'FluentRead';
        commands.push({
            platform: 'ios',
            method: 'app-store-connect',
            scheme: iosScheme,
            archive: `xcodebuild -project ${projectPath} -scheme "${iosScheme}" -configuration Release -destination "generic/platform=iOS" -archivePath .output/safari-archives/FluentRead-ios.xcarchive ${teamArg} archive`,
            export: `xcodebuild -exportArchive -archivePath .output/safari-archives/FluentRead-ios.xcarchive -exportOptionsPlist ${path.posix.join(exportOptionsDir, 'ExportOptions-ios.plist')} -exportPath .output/safari-exports/ios`,
            upload: 'Upload exported iOS .ipa via Transporter or Xcode Organizer to App Store Connect.',
        });
    }
    return commands;
}

export async function runSafariSigningPreflight({
    teamId,
    bundleId,
    platform = 'both',
    method = 'app-store-connect',
    signingStyle = 'automatic',
    emitExportOptionsDir,
    hostPlatform = process.platform,
    run = spawnSync,
    env = process.env,
} = {}) {
    assert(['both', 'macos', 'ios'].includes(platform), '--platform 只能为 both、macos 或 ios');
    assert(SUPPORTED_EXPORT_METHODS.includes(method), `不支持的导出方式：${method}`);
    assert(SUPPORTED_SIGNING_STYLES.includes(signingStyle), `不支持的签名模式：${signingStyle}`);
    const notarytoolRequired = platform !== 'ios' && method === 'developer-id';
    const resolvedTeamId = (teamId ?? env.APPLE_TEAM_ID ?? env.DEVELOPMENT_TEAM ?? '').trim() || null;
    const teamIdValid = Boolean(resolvedTeamId && TEAM_ID_PATTERN.test(resolvedTeamId));
    const checks = {
        hostPlatform,
        isMacOS: hostPlatform === 'darwin',
        teamIdPresent: Boolean(resolvedTeamId),
        teamIdValid,
        xcodebuild: {available: false, version: null},
        notarytool: {available: false, required: notarytoolRequired, version: null},
        codeSigningIdentities: {available: false, validCount: 0, matchingMethodCount: 0, identities: []},
    };
    const blockers = [];
    const warnings = [];

    if (!checks.isMacOS) {
        blockers.push('Apple code signing and notarization require macOS with Xcode; CI runs unsigned verification only.');
    } else {
        const xcode = run('xcrun', ['xcodebuild', '-version'], {encoding: 'utf8', env});
        if (xcode.status === 0 && xcode.stdout?.trim()) {
            checks.xcodebuild = {available: true, version: xcode.stdout.trim()};
        } else {
            blockers.push('xcodebuild unavailable: install full Xcode and configure DEVELOPER_DIR.');
        }

        if (platform !== 'ios') {
            const notary = run('xcrun', ['notarytool', '--version'], {encoding: 'utf8', env});
            if (notary.status === 0 && notary.stdout?.trim()) {
                checks.notarytool = {available: true, required: notarytoolRequired, version: notary.stdout.trim()};
            } else if (notarytoolRequired) {
                blockers.push('xcrun notarytool unavailable: Xcode 13+ is required for macOS Developer ID notarization.');
            }
        }

        const security = run('security', ['find-identity', '-v', '-p', 'codesigning'], {encoding: 'utf8', env});
        if (security.status === 0) {
            const parsed = parseCodeSigningIdentities(security.stdout);
            const validIdentities = parsed.filter(item => item.status === 'valid');
            const matchingMethod = validIdentities.filter(item => item.kind === method);
            checks.codeSigningIdentities = {
                available: validIdentities.length > 0,
                validCount: validIdentities.length,
                matchingMethodCount: matchingMethod.length,
                identities: parsed,
            };
            if (validIdentities.length === 0) {
                blockers.push('No valid Apple code signing identities found in keychain (security find-identity -v -p codesigning).');
            } else if (matchingMethod.length === 0) {
                const expectedLabel = method === 'developer-id'
                    ? 'Developer ID Application'
                    : 'Apple Distribution (or 3rd Party Mac Developer / iPhone Distribution)';
                warnings.push(`Keychain has valid signing identities, but none matched "${expectedLabel}" for method=${method}. Verify distribution certificate before archive export.`);
            }
        } else {
            blockers.push('Unable to query macOS keychain signing identities.');
        }
    }

    if (!resolvedTeamId) {
        blockers.push('APPLE_TEAM_ID / DEVELOPMENT_TEAM not provided (pass --team-id <10-char Team ID>).');
    } else if (!teamIdValid) {
        blockers.push('Invalid Apple TEAM_ID format: expected 10 uppercase alphanumeric characters.');
    }

    const emittedFiles = [];
    if (emitExportOptionsDir) {
        assert(teamIdValid, '生成 ExportOptions plist 需要有效的 10 位 --team-id 或 APPLE_TEAM_ID');
        assert(typeof bundleId === 'string' && BUNDLE_IDENTIFIER_PATTERN.test(bundleId),
            '生成 ExportOptions plist 需要合法的 --bundle-id');
        const outDir = path.resolve(emitExportOptionsDir);
        await mkdir(outDir, {recursive: true});
        const platforms = platform === 'both' ? ['macos', 'ios'] : [platform];
        for (const targetPlatform of platforms) {
            const targetMethod = targetPlatform === 'ios' ? 'app-store-connect' : method;
            const filename = `ExportOptions-${targetPlatform}.plist`;
            const filePath = path.join(outDir, filename);
            await writeFile(filePath, createExportOptionsPlist({
                teamId: resolvedTeamId,
                bundleId,
                platform: targetPlatform,
                method: targetMethod,
                signingStyle,
            }));
            emittedFiles.push(filePath);
        }
    }

    const readyForLocalSigning = blockers.length === 0;
    return {
        ciSigningBoundary: 'unsigned-only-in-ci',
        localSigningBoundary: 'maintainer-apple-developer-account-required',
        readyForLocalSigning,
        signed: false,
        notarized: false,
        platform,
        method,
        signingStyle,
        teamId: teamIdValid ? resolvedTeamId : null,
        checks,
        blockers,
        warnings,
        emittedExportOptions: emittedFiles,
        commands: buildSigningCommands({
            teamId: teamIdValid ? resolvedTeamId : undefined,
            platform,
            method,
            exportOptionsDir: emitExportOptionsDir || '.output/safari-export-options',
        }),
    };
}

export function parsePreflightArgs(argv) {
    const opts = {platform: 'both', method: 'app-store-connect', signingStyle: 'automatic'};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') return {help: true};
        const key = {
            '--team-id': 'teamId',
            '--bundle-id': 'bundleId',
            '--platform': 'platform',
            '--method': 'method',
            '--signing-style': 'signingStyle',
            '--emit-export-options': 'emitExportOptionsDir',
        }[arg];
        assert(key && argv[i + 1] && !argv[i + 1].startsWith('--'), `未知参数或缺少值：${arg}`);
        opts[key] = argv[++i];
    }
    return opts;
}

async function main() {
    const opts = parsePreflightArgs(process.argv.slice(2));
    if (opts.help) {
        console.log('Safari Apple Developer 签名只读预检（不执行签名或上传）\n'
            + '  node scripts/safari/signing-preflight.mjs [--team-id TEAMID1234] [--platform both|macos|ios] [--method app-store-connect|developer-id] [--signing-style automatic|manual]\n'
            + '  node scripts/safari/signing-preflight.mjs --team-id TEAMID1234 --bundle-id org.example.FluentRead --emit-export-options DIR');
        return;
    }
    const report = await runSafariSigningPreflight(opts);
    console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => {
        console.error(`[safari-signing-preflight] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
