import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const groups = JSON.parse(readFileSync(new URL('./test-matrix.json', import.meta.url))).groups;
const run = (...args) => spawnSync(process.execPath, ['scripts/testing/run-test-group.mjs', ...args, '--dry-run'], {cwd: root, encoding: 'utf8'});
const plan = (...args) => {const result = run(...args);assert.equal(result.status, 0, result.stderr);return JSON.parse(result.stdout);};

test('file, absolute path and pnpm separator select only the requested test within its group', () => {
    const file = groups.unit[0];
    for (const filter of [file, `./${file}`, `${root}${file}`]) assert.deepEqual(plan('unit', '--', filter).files, [file]);
    assert.deepEqual(plan('unit').files, groups.unit);
});

test('multiple path fragments select a deduplicated union and keep case selection separate', () => {
    const files = groups.unit.slice(0, 2);
    assert.deepEqual(plan('unit', ...files, files[0], '-t', 'specific case').files, files);
    assert.equal(plan('unit', files[0], '--testNamePattern=specific case').testNamePattern, 'specific case');
    assert.equal(plan('unit', files[0], '--coverage').coverage, true);
    const directory = groups.unit[0].split('/').slice(0, -1).join('/') + '/';
    assert.deepEqual(plan('unit', directory).files, groups.unit.filter(file => file.includes(directory)));
});

test('unknown, unmatched, cross-group and invalid selections fail without silently running the group', () => {
    const crossGroup = groups.functional.find(file => !groups.unit.includes(file));
    for (const args of [
        ['unit', 'tests/missing.test.ts'], ['unit', groups.unit[0], 'tests/missing.test.ts'],
        ['unit', crossGroup], ['unit', '--unknown'], ['unit', '-t'], ['unit', '--testNamePattern='],
        ['unit', '../outside'], ['missing'],
    ]) {
        const result = run(...args);
        assert.equal(result.status, 1, JSON.stringify(args));
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /\[test-group\]/u);
    }
});

test('shard-tests partitions the full matrix deterministically into balanced disjoint shards', async () => {
    const {mkdtempSync, rmSync, writeFileSync} = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const {loadMatrixTests, partitionTestsIntoShards} = await import('../scripts/testing/shard-tests.mjs');

    const allTests = loadMatrixTests(root);
    assert.ok(allTests.length >= 1000);
    const shards = partitionTestsIntoShards(allTests, 6, {root});
    assert.equal(shards.length, 6);
    const seen = new Set();
    for (const shard of shards) {
        assert.ok(shard.files.length > 0);
        for (const file of shard.files) {
            assert.equal(seen.has(file), false, `duplicate shard entry: ${file}`);
            seen.add(file);
        }
    }
    assert.equal(seen.size, allTests.length);
    const weights = shards.map(shard => shard.weight);
    const maxWeight = Math.max(...weights);
    const minWeight = Math.min(...weights);
    assert.ok(maxWeight / minWeight < 1.05, `expected balanced shard weights, got ${weights.join(', ')}`);

    // CLI stdout without --json/--summary must contain only test file paths.
    const cli = spawnSync(process.execPath, ['scripts/testing/shard-tests.mjs', '--shard', '1', '--total', '6'], {cwd: root, encoding: 'utf8'});
    assert.equal(cli.status, 0, cli.stderr);
    const lines = cli.stdout.trim().split('\n');
    assert.deepEqual(lines, shards[0].files);
    assert.ok(lines.every(line => line.endsWith('.test.ts')));

    // Invalid bounds fail loudly.
    const bad = spawnSync(process.execPath, ['scripts/testing/shard-tests.mjs', '--shard', '7', '--total', '6'], {cwd: root, encoding: 'utf8'});
    assert.equal(bad.status, 1);

    // Custom weights map overrides file sizes deterministically.
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'fluentread-shard-test-'));
    try {
        const wPath = path.join(tmp, 'weights.json');
        writeFileSync(wPath, JSON.stringify({'tests/a.test.ts': 100, 'tests/b.test.ts': 50, 'tests/c.test.ts': 50}));
        const custom = partitionTestsIntoShards(['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'], 2, {
            root: tmp,
            weights: JSON.parse(readFileSync(wPath, 'utf8')),
        });
        assert.deepEqual(custom.map(item => item.weight), [100, 100]);
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});

test('changedPaths avoids leaking unrelated main commits on PR merge commits and diverged branches', async () => {
    const {mkdtempSync, mkdirSync, rmSync, writeFileSync} = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const {changedPaths} = await import('../scripts/testing/run-affected-tests.mjs');

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'fluentread-merge-diff-'));
    const git = (...args) => {
        const res = spawnSync('git', args, {cwd: tmp, encoding: 'utf8'});
        assert.equal(res.status, 0, res.stderr);
        return res.stdout.trim();
    };
    const write = (rel, content) => {
        const full = path.join(tmp, rel);
        mkdirSync(path.dirname(full), {recursive: true});
        writeFileSync(full, content);
    };
    try {
        git('init', '-q', '-b', 'main');
        git('config', 'user.email', 'fixture@example.test');
        git('config', 'user.name', 'Fixture');
        write('src/base.ts', 'export const base = 1;\n');
        git('add', '.');
        git('commit', '-qm', 'base');
        const oldBase = git('rev-parse', 'HEAD');

        // PR branch changes only src/pr.ts.
        git('checkout', '-qb', 'pr-branch');
        write('src/pr.ts', 'export const pr = 1;\n');
        git('add', '.');
        git('commit', '-qm', 'pr change');

        // main advances after PR base.sha with an unrelated commit.
        git('checkout', '-q', 'main');
        write('src/unrelated-main.ts', 'export const mainOnly = 1;\n');
        git('add', '.');
        git('commit', '-qm', 'unrelated main commit');
        const newMain = git('rev-parse', 'HEAD');

        // Simulate GitHub refs/pull/<n>/merge (parent1=newMain, parent2=pr-branch).
        git('merge', '--no-ff', '-qm', 'merge pr into main', 'pr-branch');
        const prDiff = changedPaths(tmp, oldBase, {GITHUB_EVENT_NAME: 'pull_request'});
        assert.equal(prDiff.base, newMain);
        assert.deepEqual(prDiff.paths, ['src/pr.ts']);

        // Non-PR push ending in a 2-parent merge commit must NOT drop C1 (src/c1-dropped.ts).
        git('checkout', '-q', '-b', 'push-main', oldBase);
        write('src/c1-dropped.ts', 'export const c1 = 1;\n');
        git('add', '.');
        git('commit', '-qm', 'c1 commit before merge');
        git('checkout', '-q', '-b', 'side-branch', oldBase);
        write('src/side.ts', 'export const side = 1;\n');
        git('add', '.');
        git('commit', '-qm', 'side branch commit');
        git('checkout', '-q', 'push-main');
        git('merge', '--no-ff', '-qm', 'merge side into push-main', 'side-branch');
        const pushDiff = changedPaths(tmp, oldBase, {GITHUB_EVENT_NAME: 'push'});
        assert.equal(pushDiff.base, oldBase);
        assert.deepEqual(pushDiff.paths, ['src/c1-dropped.ts', 'src/side.ts']);

        // Diverged non-merge branch compared against advanced main uses merge-base.
        git('checkout', '-q', 'pr-branch');
        const diverged = changedPaths(tmp, newMain, {});
        assert.equal(diverged.base, oldBase);
        assert.deepEqual(diverged.paths, ['src/pr.ts']);
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});

test('selectAffected keeps extensionChanged for typecheck, separates buildChanged, and links userscript-size-budget.json', async () => {
    const {selectAffected} = await import('../scripts/testing/run-affected-tests.mjs');
    const matrix = {
        groups: {
            architecture: ['tests/architecture/boundary.test.ts'],
            unit: ['tests/verifyUserscriptStandaloneBudget.test.ts', 'tests/a.test.ts'],
        },
    };
    const files = {
        'tests/architecture/boundary.test.ts': '',
        'tests/verifyUserscriptStandaloneBudget.test.ts': '',
        'tests/a.test.ts': '',
        'scripts/testing/userscript-size-budget.json': '{}',
        'scripts/release/store-disclosures.json': '{}',
        'scripts/agent-bridge/bridge.mjs': '',
        'package.json': '{}',
    };
    const budgetPlan = selectAffected({files, changed: ['scripts/testing/userscript-size-budget.json'], matrix, coveragePaths: []});
    assert.ok(budgetPlan.testFiles.includes('tests/verifyUserscriptStandaloneBudget.test.ts'));
    assert.equal(budgetPlan.extensionChanged, true);
    assert.equal(budgetPlan.buildChanged, true);

    // tests/-only still runs typecheck (extensionChanged) while skipping packaging (buildChanged).
    const testOnlyPlan = selectAffected({files, changed: ['tests/a.test.ts'], matrix, coveragePaths: []});
    assert.equal(testOnlyPlan.extensionChanged, true);
    assert.equal(testOnlyPlan.buildChanged, false);

    // store-disclosures.json is consumed by store-review-preflight in build-and-verify.
    const disclosurePlan = selectAffected({files, changed: ['scripts/release/store-disclosures.json'], matrix, coveragePaths: []});
    assert.equal(disclosurePlan.extensionChanged, true);
    assert.equal(disclosurePlan.buildChanged, true);

    const agentBridgePlan = selectAffected({files, changed: ['scripts/agent-bridge/bridge.mjs'], matrix, coveragePaths: []});
    assert.equal(agentBridgePlan.extensionChanged, true);
    assert.equal(agentBridgePlan.buildChanged, false);

    const inertPkgPlan = selectAffected({files, changed: ['package.json'], matrix, coveragePaths: [], inertGlobalInputs: ['package.json']});
    assert.equal(inertPkgPlan.extensionChanged, false);
    assert.equal(inertPkgPlan.buildChanged, false);
});

test('run-affected-tests --use-plan validates plan schema, head SHA, and base SHA', async () => {
    const {mkdtempSync, rmSync, writeFileSync} = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const head = spawnSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).stdout.trim();
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'fluentread-use-plan-'));
    try {
        const validPlanPath = path.join(tmp, 'plan.json');
        writeFileSync(validPlanPath, JSON.stringify({
            base: head,
            head,
            changed: ['docs/x.md'],
            testFiles: [],
            alwaysRunArchitecture: [],
            affectedScopedTests: [],
            coverageFiles: [],
            globalInputs: [],
            reason: 'changed-dependency-graph',
            extensionChanged: false,
        }));
        const ok = spawnSync(process.execPath, [
            'scripts/testing/run-affected-tests.mjs',
            '--use-plan', validPlanPath,
            '--base', head,
            '--plan-only',
            '--summary',
        ], {cwd: root, encoding: 'utf8'});
        assert.equal(ok.status, 0, ok.stderr);
        assert.match(ok.stdout, /将运行 0 个测试文件/u);

        const staleHeadPath = path.join(tmp, 'stale.json');
        writeFileSync(staleHeadPath, JSON.stringify({
            base: head,
            head: '0'.repeat(40),
            changed: [],
            testFiles: [],
            coverageFiles: [],
            globalInputs: [],
            reason: 'changed-dependency-graph',
            extensionChanged: false,
        }));
        const stale = spawnSync(process.execPath, [
            'scripts/testing/run-affected-tests.mjs',
            '--use-plan', staleHeadPath,
            '--plan-only',
        ], {cwd: root, encoding: 'utf8'});
        assert.equal(stale.status, 1);
        assert.match(stale.stderr, /HEAD 不匹配/u);

        const badCombo = spawnSync(process.execPath, [
            'scripts/testing/run-affected-tests.mjs',
            '--use-plan', validPlanPath,
            '--files', 'docs/x.md',
        ], {cwd: root, encoding: 'utf8'});
        assert.equal(badCombo.status, 1);
        assert.match(badCombo.stderr, /不能与 --files/u);
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});
