#!/usr/bin/env node

/**
 * @file scripts/testing/merge-coverage-shards.mjs
 * 合并多个 Vitest 分片产出的 istanbul JSON（coverage-final.json），汇总四维覆盖率并在未达 100% 时直接输出行级缺口。
 *
 * 主要内容：
 * - 递归发现 --shards-dir 下的所有 coverage-final.json，核对数量与 --expected-shards 一致（缺片即失败）；
 * - 逐文件合并 statement / function / branch 命中计数（支持映射表相同快路径及按源码坐标对齐合并）；
 * - 输出合并后的 coverage-final.json 与 coverage-summary.json，复用 coverage-gaps.mjs 打印精确缺口。
 *
 * 模块边界：纯本地离线文件合并与校验脚本，不执行测试、不修改源码、不发起网络请求。
 */

import {existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {analyze as analyzeCoverage, formatText as formatCoverageGaps} from './coverage-gaps.mjs';

const PROJECT_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const COVERAGE_CONFIG_RELATIVE = 'tests/config/vitest.coverage.config.ts';

function readExpectedCoverageIncludes(root) {
    const configPath = path.join(root, COVERAGE_CONFIG_RELATIVE);
    if (!existsSync(configPath)) return null;
    const source = readFileSync(configPath, 'utf8');
    // 保持零第三方依赖：quality-coverage-gate job 不执行 pnpm install，仅用 Node 标准库解析字面量清单。
    const coverageIdx = source.indexOf('coverage:');
    if (coverageIdx < 0) return null;
    const includeMatch = source.slice(coverageIdx).match(/\binclude\s*:\s*\[([\s\S]*?)\]/u);
    if (!includeMatch) {
        throw new Error(`Unable to parse coverage.include array from ${COVERAGE_CONFIG_RELATIVE}`);
    }
    const items = [];
    for (const match of includeMatch[1].matchAll(/['"]([^'"]+)['"]/gu)) {
        items.push(match[1].replaceAll('\\', '/'));
    }
    return [...new Set(items)];
}

function normalizeRelative(root, filePath) {
    const resolved = path.isAbsolute(filePath) ? path.relative(root, filePath) : filePath;
    return resolved.replaceAll('\\', '/').replace(/^\.\//u, '');
}

function locKey(loc) {
    if (!loc?.start || !loc?.end) return '';
    return `${loc.start.line}:${loc.start.column}-${loc.end.line}:${loc.end.column}`;
}

function branchKey(meta) {
    const locations = Array.isArray(meta?.locations) ? meta.locations.map(locKey).join(',') : '';
    return `${meta?.type ?? ''}|${locKey(meta?.loc)}|${locations}`;
}

function fnKey(meta) {
    return `${meta?.name ?? ''}|${locKey(meta?.decl)}|${locKey(meta?.loc)}`;
}

function cloneEntry(entry) {
    return {
        path: entry.path,
        statementMap: structuredClone(entry.statementMap ?? {}),
        fnMap: structuredClone(entry.fnMap ?? {}),
        branchMap: structuredClone(entry.branchMap ?? {}),
        s: {...(entry.s ?? {})},
        f: {...(entry.f ?? {})},
        b: Object.fromEntries(Object.entries(entry.b ?? {}).map(([id, counts]) => [id, [...counts]])),
    };
}

function sameKeys(left, right) {
    const a = Object.keys(left);
    const b = Object.keys(right);
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/** 合并单个文件的覆盖率计数；结构完全一致时走 ID 直加，否则按源码位置坐标对齐。 */
export function mergeFileCoverage(target, incoming) {
    if (!target) return cloneEntry(incoming);

    if (sameKeys(target.statementMap, incoming.statementMap)
        && JSON.stringify(target.statementMap) === JSON.stringify(incoming.statementMap)) {
        for (const [id, count] of Object.entries(incoming.s)) {
            target.s[id] = (target.s[id] ?? 0) + count;
        }
    } else {
        const byLoc = new Map(Object.entries(target.statementMap).map(([id, loc]) => [locKey(loc), id]));
        for (const [id, count] of Object.entries(incoming.s)) {
            const key = locKey(incoming.statementMap[id]);
            const targetId = byLoc.get(key);
            if (targetId !== undefined) {
                target.s[targetId] = (target.s[targetId] ?? 0) + count;
            } else {
                const nextId = String(Object.keys(target.statementMap).length);
                target.statementMap[nextId] = structuredClone(incoming.statementMap[id]);
                target.s[nextId] = count;
                byLoc.set(key, nextId);
            }
        }
    }

    if (sameKeys(target.fnMap, incoming.fnMap)
        && JSON.stringify(target.fnMap) === JSON.stringify(incoming.fnMap)) {
        for (const [id, count] of Object.entries(incoming.f)) {
            target.f[id] = (target.f[id] ?? 0) + count;
        }
    } else {
        const byFn = new Map(Object.entries(target.fnMap).map(([id, meta]) => [fnKey(meta), id]));
        for (const [id, count] of Object.entries(incoming.f)) {
            const key = fnKey(incoming.fnMap[id]);
            const targetId = byFn.get(key);
            if (targetId !== undefined) {
                target.f[targetId] = (target.f[targetId] ?? 0) + count;
            } else {
                const nextId = String(Object.keys(target.fnMap).length);
                target.fnMap[nextId] = structuredClone(incoming.fnMap[id]);
                target.f[nextId] = count;
                byFn.set(key, nextId);
            }
        }
    }

    if (sameKeys(target.branchMap, incoming.branchMap)
        && JSON.stringify(target.branchMap) === JSON.stringify(incoming.branchMap)) {
        for (const [id, counts] of Object.entries(incoming.b)) {
            const dest = target.b[id] ?? [];
            for (let i = 0; i < counts.length; i += 1) {
                dest[i] = (dest[i] ?? 0) + counts[i];
            }
            target.b[id] = dest;
        }
    } else {
        const byBr = new Map(Object.entries(target.branchMap).map(([id, meta]) => [branchKey(meta), id]));
        for (const [id, counts] of Object.entries(incoming.b)) {
            const key = branchKey(incoming.branchMap[id]);
            const targetId = byBr.get(key);
            if (targetId !== undefined) {
                const dest = target.b[targetId] ?? [];
                for (let i = 0; i < counts.length; i += 1) {
                    dest[i] = (dest[i] ?? 0) + counts[i];
                }
                target.b[targetId] = dest;
            } else {
                const nextId = String(Object.keys(target.branchMap).length);
                target.branchMap[nextId] = structuredClone(incoming.branchMap[id]);
                target.b[nextId] = [...counts];
                byBr.set(key, nextId);
            }
        }
    }

    return target;
}

export function mergeCoverageMaps(maps) {
    if (!Array.isArray(maps) || maps.length === 0) {
        throw new Error('At least one coverage shard map is required');
    }
    const merged = {};
    for (const shard of maps) {
        if (!shard || typeof shard !== 'object' || Array.isArray(shard)) {
            throw new Error('Invalid coverage shard JSON structure');
        }
        for (const [filePath, entry] of Object.entries(shard)) {
            merged[filePath] = mergeFileCoverage(merged[filePath], entry);
        }
    }
    return merged;
}

function summarizeEntry(entry) {
    const statements = Object.entries(entry.s ?? {});
    const functions = Object.entries(entry.f ?? {});
    const branches = Object.values(entry.b ?? {}).flat();
    const lines = new Map();
    for (const [id, count] of statements) {
        const line = entry.statementMap?.[id]?.start?.line;
        if (line === undefined) continue;
        lines.set(line, Math.max(lines.get(line) ?? 0, count));
    }
    const metric = counts => {
        const total = counts.length;
        const covered = counts.filter(count => count > 0).length;
        const pct = total === 0 ? 100 : Number(((covered / total) * 100).toFixed(2));
        return {total, covered, skipped: 0, pct};
    };
    return {
        lines: metric([...lines.values()]),
        statements: metric(statements.map(item => item[1])),
        functions: metric(functions.map(item => item[1])),
        branches: metric(branches),
    };
}

export function summarizeMergedCoverage(merged) {
    const total = {
        lines: {total: 0, covered: 0, skipped: 0, pct: 100},
        statements: {total: 0, covered: 0, skipped: 0, pct: 100},
        functions: {total: 0, covered: 0, skipped: 0, pct: 100},
        branches: {total: 0, covered: 0, skipped: 0, pct: 100},
    };
    const perFile = {};
    for (const [filePath, entry] of Object.entries(merged)) {
        const summary = summarizeEntry(entry);
        perFile[filePath] = summary;
        for (const key of ['lines', 'statements', 'functions', 'branches']) {
            total[key].total += summary[key].total;
            total[key].covered += summary[key].covered;
        }
    }
    for (const key of ['lines', 'statements', 'functions', 'branches']) {
        total[key].pct = total[key].total === 0
            ? 100
            : Number(((total[key].covered / total[key].total) * 100).toFixed(2));
    }
    return {total, ...perFile};
}

export function discoverShardFiles(directory) {
    const results = [];
    const walk = current => {
        for (const name of readdirSync(current).sort()) {
            const full = path.join(current, name);
            const info = statSync(full);
            if (info.isDirectory()) walk(full);
            else if (info.isFile() && name === 'coverage-final.json') results.push(full);
        }
    };
    walk(directory);
    return results;
}

export function parseArgs(argv) {
    const options = {
        shardsDir: null,
        expectedShards: null,
        outDir: null,
        enforce100: false,
        enforceManifest: false,
        expectedFilesFrom: null,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const flag = argv[i];
        if (flag === '--enforce-100') {
            options.enforce100 = true;
            continue;
        }
        if (flag === '--enforce-manifest') {
            options.enforceManifest = true;
            continue;
        }
        if (['--shards-dir', '--expected-shards', '--out', '--expected-files-from'].includes(flag)) {
            const value = argv[++i];
            if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
            if (flag === '--shards-dir') options.shardsDir = value;
            else if (flag === '--out') options.outDir = value;
            else if (flag === '--expected-files-from') options.expectedFilesFrom = value;
            else {
                const parsed = Number(value);
                if (!Number.isInteger(parsed) || parsed < 1) throw new Error('--expected-shards must be a positive integer');
                options.expectedShards = parsed;
            }
            continue;
        }
        throw new Error(`Unknown option: ${flag}`);
    }
    if (!options.shardsDir || !options.outDir) {
        throw new Error('Usage: node scripts/testing/merge-coverage-shards.mjs --shards-dir <dir> --out <dir> [--expected-shards <n>] [--enforce-100] [--enforce-manifest] [--expected-files-from <plan.json>]');
    }
    return options;
}

function readExpectedFilesFromPlan(root, planPath) {
    const resolved = path.resolve(root, planPath);
    const plan = JSON.parse(readFileSync(resolved, 'utf8'));
    if (!Array.isArray(plan?.coverageFiles) || plan.coverageFiles.some(item => typeof item !== 'string')) {
        throw new Error(`Plan file ${planPath} does not contain a valid coverageFiles array`);
    }
    return {
        label: planPath,
        files: [...new Set(plan.coverageFiles.map(item => normalizeRelative(root, item)))],
    };
}

export function runMergeShards({
    shardsDir,
    expectedShards = null,
    outDir,
    enforce100 = false,
    enforceManifest = false,
    expectedFilesFrom = null,
    root = PROJECT_ROOT,
}) {
    const resolvedRoot = path.resolve(root);
    const files = discoverShardFiles(path.resolve(resolvedRoot, shardsDir));
    if (files.length === 0) throw new Error(`No coverage-final.json shard files found under ${shardsDir}`);
    if (expectedShards !== null && files.length !== expectedShards) {
        throw new Error(`Expected ${expectedShards} coverage shards, found ${files.length}`);
    }
    const shardMaps = files.map(file => JSON.parse(readFileSync(file, 'utf8')));
    const merged = mergeCoverageMaps(shardMaps);
    const fileCount = Object.keys(merged).length;
    if (fileCount === 0) throw new Error('Merged coverage map contains zero tracked files');

    const expectedChecks = [];
    if (enforceManifest) {
        const manifestIncludes = readExpectedCoverageIncludes(resolvedRoot);
        if (!manifestIncludes || manifestIncludes.length === 0) {
            throw new Error(`--enforce-manifest requested, but ${COVERAGE_CONFIG_RELATIVE} has no coverage.include entries`);
        }
        expectedChecks.push({label: COVERAGE_CONFIG_RELATIVE, files: manifestIncludes});
    }
    if (expectedFilesFrom) {
        expectedChecks.push(readExpectedFilesFromPlan(resolvedRoot, expectedFilesFrom));
    }
    if (expectedChecks.length > 0) {
        const present = new Set(Object.values(merged).map(entry => normalizeRelative(resolvedRoot, entry?.path ?? '')));
        for (const check of expectedChecks) {
            const missing = check.files.filter(item => !present.has(item));
            if (missing.length > 0) {
                const sample = missing.slice(0, 10).join(', ');
                const extra = missing.length > 10 ? ` (+${missing.length - 10} more)` : '';
                throw new Error(`Merged coverage map is missing ${missing.length} file(s) from ${check.label}: ${sample}${extra}`);
            }
        }
    }

    const resolvedOut = path.resolve(resolvedRoot, outDir);
    mkdirSync(resolvedOut, {recursive: true});
    const finalPath = path.join(resolvedOut, 'coverage-final.json');
    const summaryPath = path.join(resolvedOut, 'coverage-summary.json');
    const summary = summarizeMergedCoverage(merged);
    writeFileSync(finalPath, `${JSON.stringify(merged)}\n`, 'utf8');
    writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

    const {total} = summary;
    const passed = ['statements', 'branches', 'functions', 'lines'].every(
        key => total[key].covered === total[key].total,
    );
    const report = analyzeCoverage(finalPath, {root: resolvedRoot, max: 100, context: 1});
    return {shards: files.length, fileCount, finalPath, summaryPath, total, passed, report, enforce100};
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    const result = runMergeShards(options);
    const {total} = result;
    console.log(
        `Merged ${result.shards} coverage shards across ${result.fileCount} files: `
        + `statements ${total.statements.covered}/${total.statements.total} (${total.statements.pct}%), `
        + `branches ${total.branches.covered}/${total.branches.total} (${total.branches.pct}%), `
        + `functions ${total.functions.covered}/${total.functions.total} (${total.functions.pct}%), `
        + `lines ${total.lines.covered}/${total.lines.total} (${total.lines.pct}%)`,
    );
    if (!result.passed) {
        console.error(formatCoverageGaps(result.report));
        if (result.enforce100) {
            for (const key of ['lines', 'functions', 'statements', 'branches']) {
                if (total[key].covered !== total[key].total) {
                    console.error(`ERROR: Coverage for ${key} (${total[key].pct}%) does not meet global threshold (100%)`);
                }
            }
            process.exitCode = 1;
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        main();
    } catch (error) {
        console.error(`[merge-coverage-shards] ${error.message}`);
        process.exitCode = 1;
    }
}
