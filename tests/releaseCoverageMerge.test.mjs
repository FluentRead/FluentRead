import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    mergeCoverageMaps,
    runMergeShards,
    summarizeMergedCoverage,
} from '../scripts/testing/merge-coverage-shards.mjs';

function makeFileEntry(filePath, {s, f, b}) {
    return {
        path: filePath,
        statementMap: {
            '0': {start: {line: 1, column: 0}, end: {line: 1, column: 10}},
            '1': {start: {line: 2, column: 0}, end: {line: 2, column: 10}},
        },
        fnMap: {
            '0': {name: 'run', decl: {start: {line: 1, column: 0}, end: {line: 1, column: 5}}, loc: {start: {line: 1, column: 0}, end: {line: 3, column: 1}}},
        },
        branchMap: {
            '0': {
                type: 'if',
                line: 2,
                loc: {start: {line: 2, column: 0}, end: {line: 2, column: 10}},
                locations: [
                    {start: {line: 2, column: 0}, end: {line: 2, column: 5}},
                    {start: {line: 2, column: 5}, end: {line: 2, column: 10}},
                ],
            },
        },
        s,
        f,
        b,
    };
}

test('merges complementary shards to 100% across all four dimensions', () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), 'fluentread-merge-cov-'));
    try {
        const srcFile = path.join(temp, 'src/example.ts');
        mkdirSync(path.dirname(srcFile), {recursive: true});
        writeFileSync(srcFile, 'export function run(ok) {\n  return ok ? 1 : 0;\n}\n', 'utf8');

        const s1Dir = path.join(temp, 'shards/shard-1');
        const s2Dir = path.join(temp, 'shards/shard-2');
        mkdirSync(s1Dir, {recursive: true});
        mkdirSync(s2Dir, {recursive: true});
        writeFileSync(path.join(s1Dir, 'coverage-final.json'), JSON.stringify({
            [srcFile]: makeFileEntry(srcFile, {s: {'0': 1, '1': 0}, f: {'0': 1}, b: {'0': [1, 0]}}),
        }));
        writeFileSync(path.join(s2Dir, 'coverage-final.json'), JSON.stringify({
            [srcFile]: makeFileEntry(srcFile, {s: {'0': 0, '1': 2}, f: {'0': 2}, b: {'0': [0, 2]}}),
        }));

        const result = runMergeShards({
            shardsDir: 'shards',
            expectedShards: 2,
            outDir: 'merged',
            enforce100: true,
            root: temp,
        });
        assert.equal(result.passed, true);
        assert.equal(result.shards, 2);
        assert.equal(result.fileCount, 1);
        assert.equal(result.total.statements.pct, 100);
        assert.equal(result.total.branches.pct, 100);
        assert.equal(result.total.functions.pct, 100);
        assert.equal(result.total.lines.pct, 100);
        const writtenSummary = JSON.parse(readFileSync(result.summaryPath, 'utf8'));
        assert.equal(writtenSummary.total.branches.covered, 2);
    } finally {
        rmSync(temp, {recursive: true, force: true});
    }
});

test('fails closed when shard count mismatches or merged coverage has uncovered branch', () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), 'fluentread-merge-cov-fail-'));
    try {
        const srcFile = path.join(temp, 'src/example.ts');
        mkdirSync(path.dirname(srcFile), {recursive: true});
        writeFileSync(srcFile, 'export function run(ok) {\n  return ok ? 1 : 0;\n}\n', 'utf8');

        const s1Dir = path.join(temp, 'shards/shard-1');
        mkdirSync(s1Dir, {recursive: true});
        writeFileSync(path.join(s1Dir, 'coverage-final.json'), JSON.stringify({
            [srcFile]: makeFileEntry(srcFile, {s: {'0': 1, '1': 1}, f: {'0': 1}, b: {'0': [1, 0]}}),
        }));

        assert.throws(() => runMergeShards({
            shardsDir: 'shards',
            expectedShards: 4,
            outDir: 'merged',
            enforce100: true,
            root: temp,
        }), /Expected 4 coverage shards, found 1/u);

        const partial = runMergeShards({
            shardsDir: 'shards',
            expectedShards: 1,
            outDir: 'merged',
            enforce100: true,
            root: temp,
        });
        assert.equal(partial.passed, false);
        assert.equal(partial.total.branches.covered, 1);
        assert.equal(partial.total.branches.total, 2);
        assert.equal(partial.report.files.length, 1);
    } finally {
        rmSync(temp, {recursive: true, force: true});
    }
});

test('aligns entries by source location when shard statement/branch IDs differ', () => {
    const file = '/repo/src/remapped.ts';
    const shardA = {
        [file]: {
            path: file,
            statementMap: {'0': {start: {line: 1, column: 0}, end: {line: 1, column: 8}}, '1': {start: {line: 2, column: 0}, end: {line: 2, column: 8}}},
            fnMap: {'0': {name: 'a', decl: {start: {line: 1, column: 0}, end: {line: 1, column: 2}}, loc: {start: {line: 1, column: 0}, end: {line: 2, column: 1}}}},
            branchMap: {'0': {type: 'if', line: 2, loc: {start: {line: 2, column: 0}, end: {line: 2, column: 8}}, locations: [{start: {line: 2, column: 0}, end: {line: 2, column: 4}}, {start: {line: 2, column: 4}, end: {line: 2, column: 8}}]}},
            s: {'0': 1, '1': 0},
            f: {'0': 1},
            b: {'0': [1, 0]},
        },
    };
    const shardB = {
        [file]: {
            path: file,
            statementMap: {'10': {start: {line: 2, column: 0}, end: {line: 2, column: 8}}, '11': {start: {line: 1, column: 0}, end: {line: 1, column: 8}}},
            fnMap: {'7': {name: 'a', decl: {start: {line: 1, column: 0}, end: {line: 1, column: 2}}, loc: {start: {line: 1, column: 0}, end: {line: 2, column: 1}}}},
            branchMap: {'5': {type: 'if', line: 2, loc: {start: {line: 2, column: 0}, end: {line: 2, column: 8}}, locations: [{start: {line: 2, column: 0}, end: {line: 2, column: 4}}, {start: {line: 2, column: 4}, end: {line: 2, column: 8}}]}},
            s: {'10': 3, '11': 0},
            f: {'7': 2},
            b: {'5': [0, 3]},
        },
    };
    const merged = mergeCoverageMaps([shardA, shardB]);
    const summary = summarizeMergedCoverage(merged);
    assert.equal(summary.total.statements.pct, 100);
    assert.equal(summary.total.branches.pct, 100);
    assert.equal(summary.total.functions.pct, 100);
    assert.equal(summary.total.lines.pct, 100);
});

test('enforces manifest completeness only when opted in and supports expectedFilesFrom for scoped merges', () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), 'fluentread-merge-manifest-'));
    try {
        const fileA = path.join(temp, 'src/a.ts');
        const fileB = path.join(temp, 'src/b.ts');
        mkdirSync(path.dirname(fileA), {recursive: true});
        writeFileSync(fileA, 'export const a = (ok) => (ok ? 1 : 0);\n', 'utf8');
        writeFileSync(fileB, 'export const b = () => 2;\n', 'utf8');

        const configDir = path.join(temp, 'tests/config');
        mkdirSync(configDir, {recursive: true});
        writeFileSync(path.join(configDir, 'vitest.coverage.config.ts'), [
            'export default {',
            '  test: {',
            '    coverage: {',
            "      include: ['src/a.ts', 'src/b.ts'],",
            '    },',
            '  },',
            '};',
        ].join('\n'), 'utf8');

        const s1Dir = path.join(temp, 'shards/shard-1');
        mkdirSync(s1Dir, {recursive: true});
        writeFileSync(path.join(s1Dir, 'coverage-final.json'), JSON.stringify({
            [fileA]: makeFileEntry(fileA, {s: {'0': 1, '1': 1}, f: {'0': 1}, b: {'0': [1, 0]}}),
        }));

        // Opt-in full manifest check rejects missing src/b.ts.
        assert.throws(() => runMergeShards({
            shardsDir: 'shards',
            expectedShards: 1,
            outDir: 'merged',
            enforce100: true,
            enforceManifest: true,
            root: temp,
        }), /missing 1 file\(s\) from tests\/config\/vitest\.coverage\.config\.ts: src\/b\.ts/u);

        // Scoped merge via plan.json passes completeness for src/a.ts and attaches root-relative paths + source context.
        const planPath = path.join(temp, 'plan.json');
        writeFileSync(planPath, JSON.stringify({coverageFiles: ['src/a.ts']}));
        const scoped = runMergeShards({
            shardsDir: 'shards',
            expectedShards: 1,
            outDir: 'merged',
            enforce100: true,
            expectedFilesFrom: 'plan.json',
            root: temp,
        });
        assert.equal(scoped.passed, false);
        assert.equal(scoped.report.files[0].file, 'src/a.ts');
        assert.ok(scoped.report.files[0].gaps[0].source.length >= 1);

        // Missing file listed in plan.json fails loudly.
        writeFileSync(planPath, JSON.stringify({coverageFiles: ['src/a.ts', 'src/b.ts']}));
        assert.throws(() => runMergeShards({
            shardsDir: 'shards',
            expectedShards: 1,
            outDir: 'merged',
            enforce100: true,
            expectedFilesFrom: 'plan.json',
            root: temp,
        }), /missing 1 file\(s\) from plan\.json: src\/b\.ts/u);
    } finally {
        rmSync(temp, {recursive: true, force: true});
    }
});
