#!/usr/bin/env node

/**
 * @file scripts/testing/shard-tests.mjs
 * 文件职责：按测试文件字节体积（或可选历史耗时表）执行确定性 LPT 分片，均衡 CI 多分片 Vitest 覆盖率任务。
 * 主要内容：
 * - 读取 tests/test-matrix.json 并去重排序全部可执行测试文件；
 * - 使用最长处理时间优先（LPT）贪心装箱保证所有分片两两互斥、并集完整且负载接近；
 * - 支持 --shard <i> --total <n>、--weights <json>、--matrix <path>、--root <dir>、--summary 与 --json。
 * 模块边界：零第三方依赖纯标准库脚本，不执行测试、不修改仓库文件、不发起网络请求。
 */

import {existsSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const PROJECT_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DEFAULT_MATRIX = 'tests/test-matrix.json';
const GROUPS = ['architecture', 'unit', 'functional', 'regression'];

export function loadMatrixTests(root = PROJECT_ROOT, matrixRelative = DEFAULT_MATRIX) {
    const matrixPath = path.resolve(root, matrixRelative);
    const matrix = JSON.parse(readFileSync(matrixPath, 'utf8'));
    const unique = new Set();
    for (const group of GROUPS) {
        const list = matrix.groups?.[group];
        if (!Array.isArray(list)) continue;
        for (const file of list) {
            if (typeof file === 'string' && file.endsWith('.test.ts')) unique.add(file);
        }
    }
    return [...unique].sort();
}

export function partitionTestsIntoShards(files, totalShards, options = {}) {
    if (!Number.isInteger(totalShards) || totalShards < 1) {
        throw new Error('--total 必须是正整数');
    }
    const root = options.root ? path.resolve(options.root) : PROJECT_ROOT;
    const weightsMap = options.weights ?? null;
    const uniqueSorted = [...new Set(files)].sort();
    if (uniqueSorted.length < totalShards) {
        throw new Error(`测试文件数 (${uniqueSorted.length}) 少于分片数 (${totalShards})`);
    }

    const weighted = uniqueSorted.map(file => {
        let weight = weightsMap && Number.isFinite(weightsMap[file]) && weightsMap[file] > 0
            ? Number(weightsMap[file])
            : NaN;
        if (!Number.isFinite(weight)) {
            const fullPath = path.join(root, file);
            weight = existsSync(fullPath) ? Math.max(1, statSync(fullPath).size) : 1;
        }
        return {file, weight};
    });

    // LPT 排序：先放最大文件，等重时按路径字典序保证跨平台完全确定性。
    weighted.sort((left, right) => right.weight - left.weight || left.file.localeCompare(right.file));

    const buckets = Array.from({length: totalShards}, () => ({files: [], weight: 0}));
    for (const item of weighted) {
        let targetIndex = 0;
        for (let index = 1; index < buckets.length; index += 1) {
            if (buckets[index].weight < buckets[targetIndex].weight) targetIndex = index;
        }
        buckets[targetIndex].files.push(item.file);
        buckets[targetIndex].weight += item.weight;
    }

    return buckets.map(bucket => ({
        files: bucket.files.sort(),
        weight: bucket.weight,
    }));
}

export function parseArgs(argv) {
    const options = {
        shard: null,
        total: null,
        root: PROJECT_ROOT,
        matrix: DEFAULT_MATRIX,
        weights: null,
        json: false,
        summary: false,
        help: false,
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') return {...options, help: true};
        if (arg === '--json') {options.json = true; continue;}
        if (arg === '--summary') {options.summary = true; continue;}
        if (['--shard', '--total', '--root', '--matrix', '--weights'].includes(arg)) {
            const value = argv[++index];
            if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少值`);
            if (arg === '--shard' || arg === '--total') {
                const parsed = Number(value);
                if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${arg} 必须是正整数`);
                options[arg.slice(2)] = parsed;
            } else {
                options[arg.slice(2)] = value;
            }
            continue;
        }
        throw new Error(`未知参数：${arg}`);
    }
    if (options.total === null) throw new Error('必须提供 --total <n>');
    if (!options.summary && options.shard === null) throw new Error('必须提供 --shard <i> 或 --summary');
    if (options.shard !== null && options.shard > options.total) {
        throw new Error(`--shard (${options.shard}) 不能大于 --total (${options.total})`);
    }
    return options;
}

export function main(argv = process.argv.slice(2)) {
    const options = parseArgs(argv);
    if (options.help) {
        console.log('用法: node scripts/testing/shard-tests.mjs --total <n> [--shard <i> | --summary] [--weights <json>] [--matrix <path>] [--root <dir>] [--json]');
        return;
    }
    const root = path.resolve(options.root);
    const weights = options.weights ? JSON.parse(readFileSync(path.resolve(root, options.weights), 'utf8')) : null;
    const files = loadMatrixTests(root, options.matrix);
    const shards = partitionTestsIntoShards(files, options.total, {root, weights});

    if (options.summary) {
        const totalWeight = shards.reduce((sum, item) => sum + item.weight, 0);
        const rows = shards.map((item, idx) => ({shard: idx + 1, files: item.files.length, weight: item.weight}));
        if (options.json) {
            console.log(JSON.stringify({total: options.total, totalFiles: files.length, totalWeight, shards: rows}, null, 2));
        } else {
            console.log(`[shard-tests] ${files.length} 个测试 → ${options.total} 个均衡分片（总权重 ${totalWeight}）`);
            for (const row of rows) {
                const pct = totalWeight ? ((row.weight / totalWeight) * 100).toFixed(1) : '0.0';
                console.log(`  shard ${row.shard}/${options.total}: ${row.files} files, weight ${row.weight} (${pct}%)`);
            }
        }
        return;
    }

    const selected = shards[options.shard - 1];
    if (options.json) {
        console.log(JSON.stringify({
            shard: options.shard,
            total: options.total,
            files: selected.files,
            weight: selected.weight,
            shardWeights: shards.map(item => item.weight),
        }, null, 2));
    } else {
        for (const file of selected.files) console.log(file);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        main();
    } catch (error) {
        console.error(`[shard-tests] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    }
}
