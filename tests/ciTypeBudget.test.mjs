/** 验证托管 CI 类型检查的内存门禁；所有内核状态均使用替身，不启动类型检查。 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {executeCiTypecheck,inspectCiTypeBudget} from '../scripts/testing/run-ci-typecheck.mjs';

const gib = 1024n ** 3n;
const env = {GITHUB_ACTIONS:'true', RUNNER_OS:'Linux', RUNNER_ENVIRONMENT:'github-hosted',FLUENTREAD_TEST_CONCURRENCY:'1',FLUENTREAD_TEST_MAX_WORKERS:'1'};
const root = '/sys/fs/cgroup';
const branch = `${root}/runner`;
const leaf = `${branch}/job`;
function fixture({available = 12n*gib, leafMax = 'max', leafHigh = 'max', leafUsed = 1n*gib,
    branchMax = 14n*gib, branchHigh = 'max', branchUsed = 2n*gib, rootMax, rootHigh = 'max', rootUsed = 0n} = {}) {
    const files = {
        '/etc/os-release': 'ID=ubuntu\nVERSION_ID="24.04"\n',
        '/proc/meminfo': `MemTotal: 16777216 kB\nMemAvailable: ${available/1024n} kB\n`,
        '/proc/self/cgroup': '0::/runner/job\n',
        '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
        [`${leaf}/memory.current`]: String(leafUsed), [`${leaf}/memory.max`]: String(leafMax), [`${leaf}/memory.high`]: String(leafHigh),
        [`${branch}/memory.current`]: String(branchUsed), [`${branch}/memory.max`]: String(branchMax), [`${branch}/memory.high`]: String(branchHigh),
        [`${root}/cgroup.controllers`]: 'cpuset cpu io memory pids\n',
    };
    if (rootMax !== undefined) Object.assign(files, {[`${root}/memory.current`]:String(rootUsed),[`${root}/memory.max`]:String(rootMax),[`${root}/memory.high`]:String(rootHigh)});
    const readText = file => {
        if (!(file in files)) {const error = new Error(`missing ${file}`);error.code = 'ENOENT';throw error;}
        return files[file];
    };
    return {files,readText};
}
const inspect = fixture => inspectCiTypeBudget({env,platform:'linux',readText:fixture.readText});

test('hosted Ubuntu accepts sufficient host and visible ancestor budget', () => {
    const result = inspect(fixture());
    assert.equal(result.accepted,true);assert.equal(result.available,12n*gib);assert.equal(result.effective,12n*gib);
});
test('available host RAM, ancestor max and ancestor high are each real boundaries', () => {
    for (const config of [{available:9n*gib},{branchMax:11n*gib,branchUsed:2n*gib},{leafHigh:10n*gib,leafUsed:1n*gib}]) {
        assert.equal(inspect(fixture(config)).accepted,false);
    }
    assert.equal(inspect(fixture({leafMax:11n*gib,leafUsed:1n*gib})).accepted,true);
});
test('namespace root memory limits are checked instead of ignored', () => {
    const result=inspect(fixture({rootMax:10n*gib,rootUsed:1n*gib}));
    assert.equal(result.accepted,false);assert.equal(result.effective,9n*gib);
});
test('non-hosted, non-Linux and non-Ubuntu executions refuse to start', () => {
    const f=fixture();
    for (const altered of [{...env,GITHUB_ACTIONS:'false'},{...env,RUNNER_ENVIRONMENT:'self-hosted'},{...env,RUNNER_OS:'macOS'}]) {
        assert.throws(()=>inspectCiTypeBudget({env:altered,platform:'linux',readText:f.readText}),/仅允许/u);
    }
    assert.throws(()=>inspectCiTypeBudget({env,platform:'darwin',readText:f.readText}),/仅允许/u);
    assert.throws(()=>inspectCiTypeBudget({env:{...env,FLUENTREAD_TEST_CONCURRENCY:'2'},platform:'linux',readText:f.readText}),/单槽/u);
    f.files['/etc/os-release']='ID=debian\n';assert.throws(()=>inspect(f),/Ubuntu/u);
});
test('malformed, missing, unknown or traversal resource data fails closed', () => {
    for (const [file,value] of [
        ['/proc/meminfo','MemFree: 12000000 kB\n'],
        ['/proc/self/cgroup','2:memory:/runner\n'],
        ['/proc/self/cgroup','0::/runner/../job\n'],
        [`${leaf}/memory.current`,'not-a-number'],
        [`${leaf}/memory.max`,'unknown'],
    ]) {
        const f=fixture();f.files[file]=value;assert.throws(()=>inspect(f));
    }
    const missing=fixture();delete missing.files[`${leaf}/memory.high`];assert.throws(()=>inspect(missing));
});
test('a cgroup subtree mount is rejected because ancestors are invisible', () => {
    const f=fixture({rootMax:10n*gib,rootUsed:1n*gib});
    f.files['/proc/self/cgroup']='0::/tenant/runner/job\n';
    f.files['/proc/self/mountinfo']='29 23 0:26 /tenant /sys/fs/cgroup rw - cgroup2 cgroup rw\n';
    assert.throws(()=>inspect(f),/无法确定 cgroup v2/u);
});
test('workflow uses the helper for complete compile and leaves global 4 GiB settings', () => {
    const extension=readFileSync('.github/workflows/extension-quality.yml','utf8');
    const release=readFileSync('.github/workflows/release-packages.yml','utf8');
    for (const source of [extension,release]) {
        assert.match(source,/NODE_OPTIONS: --max-old-space-size=4096/u);
        assert.equal((source.match(/node scripts\/testing\/run-ci-typecheck\.mjs/gu)??[]).length,1);
        assert.doesNotMatch(source,/max-old-space-size=(?:6144|8192)/u);
        assert.doesNotMatch(source,/apt-get install[^\n]*\bripgrep\b/u);
        assert.match(source,/uses: \.\/\.github\/actions\/install-ripgrep/u);
    }
    assert.match(extension,/\btypecheck:\n\s+needs: plan-and-audit\n\s+if: needs\.plan-and-audit\.outputs\.extension_changed == 'true'[\s\S]*?- name: Check extension and shared Vue types\n\s+run: node scripts\/testing\/run-ci-typecheck\.mjs/u);
    assert.match(extension,/\bplan-and-audit:\n[\s\S]*?run-affected-tests\.mjs --plan-only/u);
    assert.match(extension,/node --test --test-concurrency=2 tests\/\*\.test\.mjs/u);
    assert.match(extension,/target: \[browsers, edge, userscript\]/u);
    assert.match(extension,/store-preflight-diagnostics-\$\{\{ matrix\.target \}\}/u);
    assert.match(release,/node --test --test-concurrency=2 tests\/release\*\.test\.mjs/u);
    assert.match(release,/- name: Audit and check types\n\s+run: \|\n\s+pnpm test:audit\n\s+node --test tests\/ciTypeBudget\.test\.mjs\n\s+node scripts\/testing\/run-ci-typecheck\.mjs/u);
    assert.match(extension,/pnpm verify:brand/u);
    assert.match(extension,/pnpm sync:registries -- --check/u);
    assert.match(extension,/\bobsidian:\n\s+needs: plan-and-audit\n\s+if: needs\.plan-and-audit\.outputs\.obsidian_changed == 'true'[\s\S]*?pnpm build:obsidian/u);
    const ripgrepAction=readFileSync('.github/actions/install-ripgrep/action.yml','utf8');
    assert.match(ripgrepAction,/4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e/u);
    assert.match(ripgrepAction,/sha256sum --check --strict/u);
    const deployDocs=readFileSync('.github/workflows/deploy-docs.yml','utf8');
    assert.match(deployDocs,/uses: actions\/checkout@v6\n\s+with:\n\s+persist-credentials: false/u);
    assert.match(release,/--verify-zotero-updates reports\/release\/zotero-updates\.json/u);
    assert.match(release,/--sync-zotero-updates reports\/release\/zotero-updates\.json/u);
    assert.doesNotMatch(release,/fetch-depth:\s*\$\{\{[^}]*&&\s*0\s*\|\|/u);
    assert.match(release,/git fetch --force origin refs\/heads\/main:refs\/remotes\/origin\/main\n\s+git merge-base --is-ancestor HEAD refs\/remotes\/origin\/main/u);
    const helper=readFileSync('scripts/testing/run-ci-typecheck.mjs','utf8');
    assert.match(helper,/\['-v', 'pnpm', 'compile'\]/u);
    // Phase 2 CI efficiency & safety contracts
    assert.match(extension,/FLUENTREAD_TEST_MAX_WORKERS:\s*2/u);
    assert.match(extension,/--use-plan coverage\/affected-plan\/plan\.json/u);
    assert.match(extension,/\.wxt\/zip-wasm-deflate/u);
    assert.match(extension,/\.wxt\/cache\/dep-graph-v1\.json/u);
    assert.match(extension,/actions\/cache\/save@v4/u);
    assert.doesNotMatch(extension,/verified-extension-archives/u);
    assert.doesNotMatch(extension,/tests\/architecture\/agentRuleEnforcement\.test\.ts --reporter=dot/u);
    assert.match(extension,/build_changed: \$\{\{ steps\.plan\.outputs\.build_changed \}\}/u);
    assert.match(extension,/build-and-verify:\n\s+needs: plan-and-audit\n\s+if: needs\.plan-and-audit\.outputs\.build_changed == 'true'/u);
    assert.match(extension,/if: needs\.plan-and-audit\.outputs\.zotero_changed == 'true'\n/u);
    assert.match(extension,/affected-coverage-gate:/u);
    assert.match(extension,/--expected-files-from coverage\/affected-plan\/plan\.json/u);
    assert.match(extension,/grep -Eq .* <<< "\$diff_files"/u);
    assert.match(release,/scripts\/testing\/shard-tests\.mjs/u);
    assert.match(release,/--enforce-manifest/u);
    assert.match(release,/group: \[browsers, edge, integrations, userscripts, safari\]/u);
    assert.match(release,/\.wxt\/zip-wasm-deflate/u);
    assert.match(release,/\.wxt\/cache\/userscript-gzip/u);
    assert.match(release,/\.wxt\/cache\/extension\.tsbuildinfo/u);
    assert.match(release,/skip_scheduled:/u);
    assert.match(release,/per_page=100/u);
    assert.match(release,/prerelease:/u);
    assert.match(release,/group: release-coverage-\$\{\{ github\.ref \}\}-\$\{\{ matrix\.shard \}\}\n\s+cancel-in-progress: true/u);
    assert.match(release,/group: release-publish-\$\{\{ github\.ref \}\}\n\s+cancel-in-progress: false/u);
    assert.doesNotMatch(release,/retention-days: 1\b/u);
    assert.match(deployDocs,/cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/u);
    assert.match(deployDocs,/docs\/\.vitepress\/cache/u);
    assert.match(deployDocs,/\.wxt\/cache\/docs\.tsbuildinfo/u);
    assert.match(deployDocs,/\.wxt\/cache\/storybook\.tsbuildinfo/u);
    assert.doesNotMatch(deployDocs,/brand-taglines\.json/u);
    // Skip-safe required check contracts (no paths-ignore deadlock)
    assert.doesNotMatch(extension,/^\s*paths-ignore:/mu);
    assert.match(extension,/\bdetect-inert:\n[\s\S]*?pull-requests: read[\s\S]*?length\) >= 300[\s\S]*?commits \| length\) >= 250[\s\S]*?-ge 300/u);
    assert.match(extension,/\bplan-and-audit:\n\s+needs: detect-inert\n\s+if: needs\.detect-inert\.outputs\.skip_ci != 'true'/u);
    assert.match(extension,/\bci-gate:\n\s+name: CI gate\n\s+if: always\(\)\n\s+needs:\n\s+- detect-inert\n\s+- plan-and-audit\n\s+- affected-tests\n\s+- affected-coverage-gate\n\s+- typecheck\n\s+- build-and-verify\n\s+- zotero\n\s+- obsidian\b/u);
});
test('only accepted budget starts complete compile with child-only heap and preserves exact exit', async () => {
    const callerEnv={...env,NODE_OPTIONS:'--max-old-space-size=4096'};let calls=0;
    const fakeSpawn=(command,args,options)=>{
        calls++;assert.equal(command,'/usr/bin/time');assert.deepEqual(args,['-v','pnpm','compile']);
        assert.equal(options.env.NODE_OPTIONS,'--max-old-space-size=8192');assert.equal(callerEnv.NODE_OPTIONS,'--max-old-space-size=4096');
        const child=new EventEmitter();queueMicrotask(()=>child.emit('exit',42,null));return child;
    };
    await assert.rejects(executeCiTypecheck({budget:{accepted:false},env:callerEnv,spawnChild:fakeSpawn}),/内存不足/u);
    assert.equal(calls,0);assert.equal(await executeCiTypecheck({budget:{accepted:true},env:callerEnv,spawnChild:fakeSpawn}),42);
    assert.equal(calls,1);
});
test('spawn errors and terminated child do not masquerade as success', async () => {
    const failing=()=>{const child=new EventEmitter();queueMicrotask(()=>child.emit('error',new Error('missing time')));return child;};
    const killed=()=>{const child=new EventEmitter();queueMicrotask(()=>child.emit('exit',null,'SIGTERM'));return child;};
    await assert.rejects(executeCiTypecheck({budget:{accepted:true},env,spawnChild:failing}),/missing time/u);
    await assert.rejects(executeCiTypecheck({budget:{accepted:true},env,spawnChild:killed}),/SIGTERM/u);
});
test('local CLI refuses before spawning pnpm even when environment is not trusted', () => {
    const result=spawnSync(process.execPath,['scripts/testing/run-ci-typecheck.mjs'],{encoding:'utf8',env:{...process.env,GITHUB_ACTIONS:'false'}});
    assert.equal(result.status,1);assert.match(result.stderr,/仅允许/u);assert.doesNotMatch(result.stdout,/执行完整 pnpm compile/u);
});
