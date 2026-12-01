import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 解析当前锁定依赖的实际版本：优先读取 node_modules/<name>/package.json，
 * 未安装依赖树时回退到根 package.json 中声明的精确/范围下界版本，避免校验脚本写死陈旧版本号。
 */
export function resolveLockedDependencyVersion(projectRoot, name) {
    const installedManifest = path.resolve(projectRoot, 'node_modules', name, 'package.json');
    if (fs.existsSync(installedManifest)) {
        const installed = JSON.parse(fs.readFileSync(installedManifest, 'utf8'));
        if (typeof installed.version === 'string' && installed.version.trim()) {
            return installed.version.trim();
        }
    }
    const pkg = JSON.parse(fs.readFileSync(path.resolve(projectRoot, 'package.json'), 'utf8'));
    const rawRange = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
    assert.ok(typeof rawRange === 'string' && rawRange.trim().length > 0, `Missing dependency declaration for ${name}`);
    const normalized = rawRange.trim().replace(/^[~^=<>]+/u, '');
    assert.match(normalized, /^\d+\.\d+\.\d+/u, `Unable to resolve semver for ${name}: ${rawRange}`);
    return normalized;
}

export function resolveExpectedVendorNotices(projectRoot = root) {
    return [
        {name: 'dexie', version: resolveLockedDependencyVersion(projectRoot, 'dexie'), license: 'Apache-2.0'},
        {name: 'crypto-js', version: resolveLockedDependencyVersion(projectRoot, 'crypto-js'), license: 'MIT'},
        {name: 'franc-min', version: resolveLockedDependencyVersion(projectRoot, 'franc-min'), license: 'MIT'},
    ].map(item => ({...item, notice: `${item.name} ${item.version} — ${item.license}`}));
}

export function verifyGreasyForkBuild(projectRoot = root) {
    const source = fs.readFileSync(path.resolve(projectRoot, '.output/userscript-greasyfork/fluent-read.user.js'), 'utf8');
    const vendor = fs.readFileSync(path.resolve(projectRoot, '.output/userscript-vendor/fluentread-vendor.v1.js'), 'utf8');
    const data = fs.readFileSync(path.resolve(projectRoot, '.output/userscript-greasyfork/fluentread-data.v1.js'), 'utf8');
    const bytes = Buffer.byteLength(source);
    const resourcePattern = /^\/\/ @require\s+https:\/\/cdn\.jsdelivr\.net\/gh\/FluentRead\/FluentRead@([a-f0-9]{40})\/userscript\/resources\/(fluentread-(?:vendor|data)\.v1\.js)$/gmu;
    const matches = [...source.matchAll(resourcePattern)];

    assert.ok(source.startsWith('// ==UserScript==\n'), 'metadata must begin the source file');
    assert.ok(bytes <= 2_000_000, `Greasy Fork source exceeds 2 MB: ${bytes} bytes`);
    assert.ok(source.split('\n').length > 10_000, 'product source appears minified or absent');
    assert.equal(matches.length, 2, 'both immutable CDN @require resources are required');
    assert.equal(matches[0][1], matches[1][1], 'vendor and data must use the same immutable commit');
    assert.deepEqual(matches.map((match) => match[2]), ['fluentread-vendor.v1.js', 'fluentread-data.v1.js']);
    assert.ok(source.includes('FluentReadUserscriptVendor.ai'), 'AI SDK must be externalized');
    assert.ok(source.includes('__FLUENTREAD_USERSCRIPT_DATA__.css'), 'CSS must come from the data resource');
    assert.ok(source.includes('__FLUENTREAD_USERSCRIPT_DATA__.zhCNMessages'), 'Chinese messages must come from the data resource');
    assert.ok(source.includes('fluent-read-floating-ball-container'), 'primary translation UI is missing');
    assert.ok(!source.includes('Symbol.for("Dexie")'), 'source must not register the host Dexie singleton');
    assert.ok(!/^\/\/ @require\s+http:\/\//gmu.test(source), 'release @require contains a local test URL');
    for (const expected of resolveExpectedVendorNotices(projectRoot)) {
        assert.ok(
            vendor.includes(expected.notice),
            `vendor license notice missing or drifted: expected "${expected.notice}"`,
        );
    }
    assert.ok(!vendor.includes('Symbol.for("Dexie")'), 'vendor must not register the host Dexie singleton');
    assert.ok(data.startsWith('/* FluentRead non-code data:'), 'data resource header is missing');
    assert.ok(data.includes('__FLUENTREAD_USERSCRIPT_DATA__='), 'data resource payload is missing');
    return {bytes, commit: matches[0][1]};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    const {bytes} = verifyGreasyForkBuild(root);
    console.log(`Verified Greasy Fork source (${bytes.toLocaleString()} bytes), vendor and data resources`);
}
