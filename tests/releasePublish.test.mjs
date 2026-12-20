import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {isTransientGhError, parsePublishArgs, publishRelease, publishReleaseAsync, validatePreparedRelease} from '../scripts/release/publish.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceCommit = 'a'.repeat(40);
const env = {GITHUB_REPOSITORY: 'example/FluentRead', GITHUB_SHA: sourceCommit, GH_TOKEN: 'fixture-only-no-network'};

function fixture({tag = 'v1.2.3', productVersion = '1.2.3', prerelease = tag.includes('-')} = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'fluentread-release-'));
  const packages = [{name: `FluentRead-${productVersion}-chrome.zip`, contents: Buffer.from('chrome fixture')},
    {name: `FluentRead-${productVersion}-firefox.zip`, contents: Buffer.from('firefox fixture')}];
  const manifest = {schemaVersion: 1, repository: env.GITHUB_REPOSITORY, tag, sourceCommit,
    workflow: 'automatic-release-packages', productVersion, prerelease,
    assets: packages.map(({name, contents}) => ({name, bytes: contents.length, sha256: hash(contents)}))};
  for (const asset of packages) writeFileSync(path.join(directory, asset.name), asset.contents);
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(path.join(directory, 'release-manifest.json'), manifestBytes);
  writeFileSync(path.join(directory, 'SHA256SUMS.txt'), [
    ...manifest.assets.map(asset => `${asset.sha256}  ${asset.name}`),
    `${hash(manifestBytes)}  release-manifest.json`, '',
  ].join('\n'));
  writeFileSync(path.join(directory, 'release-notes.md'), '# Installation\n\nUse the package for your browser.\n');
  const options = {tag, assetsDir: directory};
  return {directory, manifest, options, prepared: validatePreparedRelease({...options, env}), cleanup() {rmSync(directory, {recursive: true, force: true});}};
}

function fakeGitHub(f, {published = false, existing = false, missingDigests = false, latestTag = 'v1.2.2', existingPrerelease = f.prepared.prerelease} = {}) {
  const calls = [], remote = new Map();
  let release = existing ? {id: 71, tag_name: f.options.tag, draft: !published, prerelease: existingPrerelease, body: f.prepared.notes} : null;
  let currentLatestTag = latestTag;
  let nextId = 100, failUpload = null, failRead = null, failCreate = false;
  function add(local) {
    const contents = readFileSync(local.absolute);
    remote.set(local.name, {id: nextId++, name: local.name, state: 'uploaded', size: contents.length,
      ...(missingDigests ? {} : {digest: `sha256:${hash(contents)}`}), contents});
  }
  if (published) for (const asset of f.prepared.assets) add(asset);
  function response(body, status = 200) {
    return {status: status === 200 ? 0 : 1, stdout: `HTTP/2.0 ${status} Fixture\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`, stderr: ''};
  }
  function runGh(args, options) {
    calls.push([...args]);
    assert.equal(options.env.GH_TOKEN, env.GH_TOKEN);
    if (args[0] === 'api') {
      if (!args.includes('--include')) {
        assert.ok(args.includes('Accept: application/octet-stream'));
        const id = Number(args[3].split('/').at(-1));
        const asset = [...remote.values()].find(entry => entry.id === id);
        return {status: asset ? 0 : 1, stdout: asset?.contents ?? '', stderr: ''};
      }
      const endpoint = args.at(-1);
      if (failRead) return typeof failRead === 'number' ? response({message: 'fixture read failure'}, failRead)
        : {status: 1, stdout: '', stderr: 'fixture transport unavailable'};
      if (endpoint.endsWith('/releases/latest')) {
        return currentLatestTag ? response({id: 1, tag_name: currentLatestTag, draft: false, prerelease: false}) : response({message: 'not found'}, 404);
      }
      // REST 的 tag 入口只保证公开发行；恢复草稿须走已认证的 list releases。
      if (endpoint.includes('/tags/')) return response(release, release && !release.draft ? 200 : 404);
      if (/\/releases\?per_page=100&page=1$/u.test(endpoint)) return response(release ? [release] : []);
      assert.match(endpoint, /\/releases\/71\/assets\?per_page=100&page=1$/);
      return response([...remote.values()].map(({contents, ...asset}) => asset));
    }
    assert.equal(args[0], 'release');
    assert.equal(args.includes('--clobber'), false);
    if (args[1] === 'create') {
      if (failCreate) return {status: 1, stdout: '', stderr: 'fixture create failure'};
      assert.equal(release, null);
      for (const flag of ['--draft', '--verify-tag', '--generate-notes']) assert.ok(args.includes(flag));
      assert.equal(args.includes('--prerelease'), f.prepared.prerelease);
      assert.equal(args.includes('--latest=false'), f.prepared.prerelease);
      assert.equal(args[args.indexOf('--target') + 1], sourceCommit);
      release = {id: 71, tag_name: f.options.tag, draft: true, prerelease: args.includes('--prerelease'),
        body: readFileSync(args[args.indexOf('--notes-file') + 1], 'utf8')};
      return {status: 0, stdout: 'created', stderr: ''};
    }
    if (args[1] === 'upload') {
      assert.equal(release.draft, true, 'never upload assets into a public release');
      const local = f.prepared.assets.find(asset => asset.absolute === args[3]);
      assert.ok(local);
      assert.equal(remote.has(local.name), false, 'never overwrite uploaded assets');
      if (failUpload === local.name) return {status: 1, stdout: '', stderr: 'fixture upload failure'};
      add(local);
      return {status: 0, stdout: '', stderr: ''};
    }
    assert.equal(args[1], 'edit');
    assert.ok(args.includes('--draft=false'));
    assert.equal(args.includes('--prerelease'), f.prepared.prerelease);
    assert.equal(args.includes('--latest=false'), f.prepared.prerelease);
    assert.equal(remote.size, f.prepared.assets.length, 'all assets must exist before publishing');
    release.draft = false;
    if (args.includes('--prerelease')) release.prerelease = true;
    if (!args.includes('--prerelease') && !args.includes('--latest=false')) currentLatestTag = release.tag_name;
    return {status: 0, stdout: '', stderr: ''};
  }
  return {calls, remote, add, runGh, get release() {return release;},
    get latestTag() {return currentLatestTag;}, set latestTag(tag) {currentLatestTag = tag;},
    set failUpload(name) {failUpload = name;}, set failRead(value) {failRead = value;}, set failCreate(value) {failCreate = value;}};
}

test('release publisher validates arguments and prepared bytes before any gh call', () => {
  const f = fixture();let calls = 0;
  const runGh = () => {calls++;throw new Error('unexpected network');};
  try {
    assert.deepEqual(parsePublishArgs(['--tag', 'v1.2.3', '--assets-dir', f.directory]), f.options);
    for (const args of [[], ['--tag', 'v1.2.3'], ['--tag', 'v1.2.3', '--tag', 'v1.2.3'], ['--unknown', 'x', '--assets-dir', 'x']]) {
      assert.throws(() => parsePublishArgs(args));
    }
    for (const changed of [{tag: 'v1.2.3-preview'}, {tag: 'v1.2.3-preview.0'}, {tag: 'v1.2.3-canary.1'}, {tag: 'v1.2.3-rc.1'}, {tag: 'v01.2.3'}, {assetsDir: ''}]) {
      assert.throws(() => publishRelease({...f.options, ...changed}, {runGh, env}));
    }
    for (const changed of [{GH_TOKEN: ''}, {GITHUB_SHA: 'b'.repeat(40)}, {GITHUB_REPOSITORY: 'other/repository'}, {GITHUB_REPOSITORY: '../repository'}]) {
      assert.throws(() => publishRelease(f.options, {runGh, env: {...env, ...changed}}));
    }
    writeFileSync(f.prepared.assets[0].absolute, 'altered');
    assert.throws(() => publishRelease(f.options, {runGh, env}), /does not match its manifest/);
    assert.equal(calls, 0);
  } finally {f.cleanup();}
});

test('release publisher rejects unlisted files, symlinks and checksum drift locally', () => {
  for (const change of ['extra', 'symlink', 'checksum', 'duplicate-checksum', 'manifest-shape']) {
    const f = fixture();let calls = 0;
    try {
      if (change === 'extra') writeFileSync(path.join(f.directory, 'unexpected.zip'), 'unexpected');
      if (change === 'symlink') {rmSync(f.prepared.assets[0].absolute);symlinkSync(f.prepared.assets[1].absolute, f.prepared.assets[0].absolute);}
      if (change === 'checksum') writeFileSync(path.join(f.directory, 'SHA256SUMS.txt'), `${'0'.repeat(64)}  release-manifest.json\n`);
      if (change === 'duplicate-checksum') writeFileSync(path.join(f.directory, 'SHA256SUMS.txt'), readFileSync(path.join(f.directory, 'SHA256SUMS.txt'), 'utf8').repeat(2));
      if (change === 'manifest-shape') writeFileSync(path.join(f.directory, 'release-manifest.json'), JSON.stringify({...f.manifest, assets: [{name: '../escape.zip'}]}));
      assert.throws(() => publishRelease(f.options, {runGh() {calls++;}, env}), change);
      assert.equal(calls, 0);
    } finally {f.cleanup();}
  }
});

test('only a confirmed 404 creates a draft, which becomes public after every asset is verified', () => {
  const f = fixture();const github = fakeGitHub(f);
  try {
    assert.deepEqual(publishRelease(f.options, {runGh: github.runGh, env}), {status: 'published', tag: 'v1.2.3', prerelease: false, assets: 4});
    assert.equal(github.release.draft, false);
    assert.equal(github.release.prerelease, false);
    assert.equal(github.latestTag, 'v1.2.3');
    assert.match(github.release.body, /fluentread-release/);
    assert.match(github.release.body, /# Installation/);
    assert.equal(github.calls.filter(args => args[1] === 'upload').length, 4);
    assert.equal(github.calls.filter(args => args[1] === 'edit').length, 1);
  } finally {f.cleanup();}
});

test('403, 500 and transport failures never create, upload or publish a release', () => {
  for (const failure of [403, 500, 'transport']) {
    const f = fixture();const github = fakeGitHub(f);github.failRead = failure;
    try {
      assert.throws(() => publishRelease(f.options, {runGh: github.runGh, env}));
      assert.equal(github.calls.some(args => args[0] === 'release'), false);
    } finally {f.cleanup();}
  }
});

test('an interrupted upload leaves a draft, and a retry uploads only the missing exact assets', () => {
  const f = fixture();const github = fakeGitHub(f);github.failUpload = f.prepared.assets[1].name;
  try {
    assert.throws(() => publishRelease(f.options, {runGh: github.runGh, env}), /failed/);
    assert.equal(github.release.draft, true);
    assert.equal(github.remote.size, 1);
    assert.equal(github.calls.some(args => args[1] === 'edit'), false);
    const firstCalls = github.calls.length;github.failUpload = null;
    assert.equal(publishRelease(f.options, {runGh: github.runGh, env}).status, 'published');
    const resumed = github.calls.slice(firstCalls);
    assert.equal(resumed.filter(args => args[1] === 'upload').length, 3);
    assert.equal(resumed.some(args => args[1] === 'create'), false);
  } finally {f.cleanup();}
});

test('a matching published release is read-only and falls back to downloaded bytes when digest metadata is absent', () => {
  const f = fixture();const github = fakeGitHub(f, {existing: true, published: true, missingDigests: true});
  try {
    assert.equal(publishRelease(f.options, {runGh: github.runGh, env}).status, 'already-published');
    assert.equal(github.calls.some(args => args[0] === 'release'), false);
    assert.equal(github.calls.filter(args => args[0] === 'api' && !args.includes('--include')).length, 4);
    github.remote.get(f.prepared.assets[0].name).contents = Buffer.from('changed bytes!');
    assert.throws(() => publishRelease(f.options, {runGh: github.runGh, env}), /verify existing release asset bytes/);
    assert.equal(github.calls.some(args => args[0] === 'release'), false);
  } finally {f.cleanup();}
});

test('unrelated drafts and public missing or changed assets are rejected without replacement', () => {
  for (const change of ['marker', 'draft-digest', 'public-digest', 'public-missing', 'draft-extra', 'draft-incomplete']) {
    const f = fixture();const github = fakeGitHub(f, {existing: true, published: change.startsWith('public')});
    try {
      if (change === 'marker') github.release.body = github.release.body.replace(sourceCommit, 'b'.repeat(40));
      if (change === 'draft-digest') github.add(f.prepared.assets[0]);
      if (change.endsWith('digest')) github.remote.get(f.prepared.assets[0].name).digest = `sha256:${'0'.repeat(64)}`;
      if (change === 'public-missing') github.remote.delete(f.prepared.assets[0].name);
      if (change === 'draft-extra') github.remote.set('unrelated.zip', {id: 999, name: 'unrelated.zip', size: 1, state: 'uploaded'});
      if (change === 'draft-incomplete') {github.add(f.prepared.assets[0]);github.remote.get(f.prepared.assets[0].name).state = 'starter';}
      assert.throws(() => publishRelease(f.options, {runGh: github.runGh, env}), change);
      assert.equal(github.calls.some(args => args[0] === 'release'), false);
    } finally {f.cleanup();}
  }
});

test('draft creation failure never uploads or publishes', () => {
  const f = fixture();const github = fakeGitHub(f);github.failCreate = true;
  try {
    assert.throws(() => publishRelease(f.options, {runGh: github.runGh, env}), /failed/);
    assert.equal(github.calls.filter(args => args[0] === 'release').length, 1);
    assert.equal(github.release, null);
  } finally {f.cleanup();}
});

test('draft discovery paginates and refuses ambiguous drafts or unreadable draft listings', () => {
  for (const scenario of ['later-page', 'duplicate', 'list-forbidden']) {
    const f = fixture();const github = fakeGitHub(f, {existing: true});
    const response = (body, status = 200) => ({status: status === 200 ? 0 : 1,
      stdout: `HTTP/2.0 ${status} Fixture\nContent-Type: application/json\n\n${JSON.stringify(body)}`});
    let firstPage = true;
    const runGh = (args, options) => {
      const endpoint = args.at(-1);
      if (args[0] === 'api' && /\/releases\?per_page=100&page=1$/u.test(endpoint)) {
        if (scenario === 'list-forbidden') return response({message: 'forbidden'}, 403);
        if (scenario === 'duplicate') return response([github.release, {...github.release, id: 72}]);
        firstPage = false;
        return response(Array.from({length: 100}, (_, index) => ({id: 1000 + index, tag_name: `v0.0.${index}`})));
      }
      if (args[0] === 'api' && /\/releases\?per_page=100&page=2$/u.test(endpoint)) {
        assert.equal(firstPage, false);
        return response([github.release]);
      }
      return github.runGh(args, options);
    };
    try {
      if (scenario === 'later-page') assert.equal(publishRelease(f.options, {runGh, env}).status, 'published');
      else {
        assert.throws(() => publishRelease(f.options, {runGh, env}));
        assert.equal(github.calls.some(args => args[0] === 'release'), false);
      }
    } finally {f.cleanup();}
  }
});

test('retries bounded read-after-write lag after draft creation and publication without retrying foreign releases', () => {
  const f = fixture();
  const github = fakeGitHub(f);
  const sleeps = [];
  let hideNewDraftReads = 2;
  let staleDraftAfterPublish = 1;
  let created = false;
  let published = false;
  const response = (body, status = 200) => ({status: status === 200 ? 0 : 1,
    stdout: `HTTP/2.0 ${status} Fixture\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`, stderr: ''});
  const runGh = (args, options) => {
    if (args[0] === 'release' && args[1] === 'create') {
      const res = github.runGh(args, options);
      created = true;
      return res;
    }
    if (args[0] === 'release' && args[1] === 'edit') {
      const res = github.runGh(args, options);
      published = true;
      return res;
    }
    if (args[0] === 'api' && args.includes('--include')) {
      const endpoint = args.at(-1);
      if (created && !published && hideNewDraftReads > 0 && /\/releases\?per_page=100&page=1$/u.test(endpoint)) {
        hideNewDraftReads -= 1;
        return response([]);
      }
      if (published && staleDraftAfterPublish > 0) {
        if (endpoint.includes('/tags/')) return response({message: 'not found'}, 404);
        if (/\/releases\?per_page=100&page=1$/u.test(endpoint)) {
          staleDraftAfterPublish -= 1;
          return response([{...github.release, draft: true}]);
        }
      }
    }
    return github.runGh(args, options);
  };
  try {
    const result = publishRelease(f.options, {
      runGh,
      env,
      sleepMs: ms => sleeps.push(ms),
      consistencyDelaysMs: [10, 20, 30],
    });
    assert.deepEqual(result, {status: 'published', tag: 'v1.2.3', prerelease: false, assets: 4});
    assert.deepEqual(sleeps, [10, 20, 10]);
  } finally {f.cleanup();}

  // Foreign release visible right after create must fail immediately with zero backoff retries.
  const f2 = fixture();
  const github2 = fakeGitHub(f2);
  const foreignSleeps = [];
  const runGhForeign = (args, options) => {
    const res = github2.runGh(args, options);
    if (args[0] === 'release' && args[1] === 'create') {
      github2.release.body = 'unrelated release body without marker';
    }
    return res;
  };
  try {
    assert.throws(() => publishRelease(f2.options, {
      runGh: runGhForeign,
      env,
      sleepMs: ms => foreignSleeps.push(ms),
      consistencyDelaysMs: [10, 20],
    }), /does not belong/);
    assert.deepEqual(foreignSleeps, []);
  } finally {f2.cleanup();}
});

test('prerelease tags create and publish with --prerelease --latest=false and keep Latest untouched', () => {
  for (const latestTag of ['v1.2.2', null]) {
    const f = fixture({tag: 'v1.2.3-preview.1'});
    const github = fakeGitHub(f, {latestTag});
    try {
      const result = publishRelease(f.options, {runGh: github.runGh, env});
      assert.deepEqual(result, {status: 'published', tag: 'v1.2.3-preview.1', prerelease: true, assets: 4});
      assert.equal(github.release.draft, false);
      assert.equal(github.release.prerelease, true);
      assert.equal(github.latestTag, latestTag);
      const createCall = github.calls.find(args => args[0] === 'release' && args[1] === 'create');
      const editCall = github.calls.find(args => args[0] === 'release' && args[1] === 'edit');
      assert.ok(createCall.includes('--prerelease') && createCall.includes('--latest=false'));
      assert.ok(editCall.includes('--prerelease') && editCall.includes('--latest=false'));
      assert.ok(github.calls.some(args => args[0] === 'api' && args.at(-1).endsWith('/releases/latest')));
      // Re-running on an already-published prerelease is read-only and preserves prerelease + Latest checks.
      const prevReleaseCalls = github.calls.filter(args => args[0] === 'release').length;
      assert.deepEqual(publishRelease(f.options, {runGh: github.runGh, env}),
        {status: 'already-published', tag: 'v1.2.3-preview.1', prerelease: true});
      assert.equal(github.calls.filter(args => args[0] === 'release').length, prevReleaseCalls);
    } finally {f.cleanup();}
  }
});

test('prerelease publisher rejects manifest prerelease mismatch, remote prerelease flag drift, and Latest promotion', () => {
  // 1. Local manifest missing/mismatched prerelease flag or productVersion fails before any gh call.
  for (const mutate of [
    manifest => ({...manifest, prerelease: false}),
    manifest => {const copy = {...manifest}; delete copy.prerelease; return copy;},
    manifest => ({...manifest, productVersion: '1.2.2'}),
  ]) {
    const f = fixture({tag: 'v1.2.3-preview.1'});
    let calls = 0;
    try {
      const mutatedBytes = Buffer.from(JSON.stringify(mutate(f.manifest), null, 2) + '\n');
      writeFileSync(path.join(f.directory, 'release-manifest.json'), mutatedBytes);
      assert.throws(() => publishRelease(f.options, {runGh() {calls++;}, env}), /Prepared manifest does not match/);
      assert.equal(calls, 0);
    } finally {f.cleanup();}
  }

  // 2. Existing draft/release with mismatched prerelease flag is rejected by assertOwned without mutations.
  for (const [tag, existingPrerelease] of [['v1.2.3-preview.1', false], ['v1.2.3', true]]) {
    const f = fixture({tag});
    const github = fakeGitHub(f, {existing: true, existingPrerelease});
    try {
      assert.throws(() => publishRelease(f.options, {runGh: github.runGh, env}), /does not belong/);
      assert.equal(github.calls.some(args => args[0] === 'release'), false);
    } finally {f.cleanup();}
  }

  // 3. Post-publish Latest check fails loudly if GitHub reports the prerelease as Latest.
  const fLatest = fixture({tag: 'v1.2.3-preview.1'});
  const githubLatest = fakeGitHub(fLatest, {latestTag: 'v1.2.3-preview.1'});
  try {
    assert.throws(() => publishRelease(fLatest.options, {runGh: githubLatest.runGh, env}), /must not become the repository Latest release/);
  } finally {fLatest.cleanup();}
});

test('ownership error reminds maintainers to preserve the line-1 ownership marker', () => {
  const f = fixture();
  const github = fakeGitHub(f, {existing: true});
  github.release.body = 'Manually edited release notes missing marker';
  try {
    assert.throws(
      () => publishRelease(f.options, {runGh: github.runGh, env}),
      /line-1 <!-- fluentread-release \{\.\.\.\} -->/u,
    );
  } finally {f.cleanup();}
});

test('mutation retry backs off on transient GitHub errors, handles already_exists after retry, and rejects deterministic 4xx immediately', () => {
  assert.equal(isTransientGhError({status: 1, stderr: 'HTTP 502 Bad Gateway'}), true);
  assert.equal(isTransientGhError({status: 1, stderr: 'HTTP 429 secondary rate limit'}), true);
  assert.equal(isTransientGhError({status: 1, stderr: 'HTTP 403 You have exceeded a secondary rate limit'}), true);
  assert.equal(isTransientGhError({status: null, signal: 'SIGTERM', stderr: ''}), true);
  assert.equal(isTransientGhError({status: null, error: Object.assign(new Error('reset'), {code: 'ECONNRESET'}), stderr: ''}), true);
  assert.equal(isTransientGhError({status: 1, stderr: 'HTTP 403 Resource not accessible by integration'}), false);
  assert.equal(isTransientGhError({status: 1, stderr: 'HTTP 422 Validation Failed'}), false);
  assert.equal(isTransientGhError({status: 1, stderr: 'HTTP 404 Not Found'}), false);
  assert.equal(isTransientGhError({status: 0, stderr: 'HTTP 502'}), false);

  const f = fixture();
  const github = fakeGitHub(f);
  const sleeps = [];
  let createFailures = 1;
  let uploadFailures = 2;
  const firstUploadName = f.prepared.assets[0].name;
  const runGh = (args, options) => {
    if (args[0] === 'release' && args[1] === 'create' && createFailures > 0) {
      createFailures -= 1;
      return {status: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable'};
    }
    if (args[0] === 'release' && args[1] === 'upload' && path.basename(args[3]) === firstUploadName) {
      if (uploadFailures === 2) {
        uploadFailures -= 1;
        // Simulate server accepting upload just before socket reset.
        github.add(f.prepared.assets[0]);
        return {status: 1, stdout: '', stderr: 'read tcp: connection reset by peer'};
      }
      if (uploadFailures === 1) {
        uploadFailures -= 1;
        return {status: 1, stdout: '', stderr: 'HTTP 422 Validation Failed: already_exists'};
      }
    }
    return github.runGh(args, options);
  };
  try {
    const result = publishRelease(f.options, {
      runGh,
      env,
      sleepMs: ms => sleeps.push(ms),
      mutationRetryDelaysMs: [10, 20],
    });
    assert.deepEqual(result, {status: 'published', tag: 'v1.2.3', prerelease: false, assets: 4});
    assert.deepEqual(sleeps, [10, 10]);
  } finally {f.cleanup();}

  const f403 = fixture();
  const github403 = fakeGitHub(f403);
  const sleeps403 = [];
  let createAttempts = 0;
  const runGh403 = (args, options) => {
    if (args[0] === 'release' && args[1] === 'create') {
      createAttempts += 1;
      return {status: 1, stdout: '', stderr: 'HTTP 403 Resource not accessible by integration'};
    }
    return github403.runGh(args, options);
  };
  try {
    assert.throws(
      () => publishRelease(f403.options, {runGh: runGh403, env, sleepMs: ms => sleeps403.push(ms), mutationRetryDelaysMs: [10, 20]}),
      /HTTP 403/u,
    );
    assert.equal(createAttempts, 1);
    assert.deepEqual(sleeps403, []);
  } finally {f403.cleanup();}
});

test('publishReleaseAsync uploads missing assets with bounded concurrency and retries transient failures', async () => {
  const f = fixture();
  const github = fakeGitHub(f);
  let activeUploads = 0;
  let maxConcurrentUploads = 0;
  let transientOnce = true;
  const sleeps = [];
  const runGh = async (args, options) => {
    if (args[0] === 'release' && args[1] === 'upload') {
      activeUploads += 1;
      maxConcurrentUploads = Math.max(maxConcurrentUploads, activeUploads);
      await new Promise(resolve => setTimeout(resolve, 15));
      try {
        if (transientOnce && path.basename(args[3]) === f.prepared.assets[0].name) {
          transientOnce = false;
          return {status: 1, stdout: '', stderr: 'HTTP 504 Gateway Timeout'};
        }
        return github.runGh(args, options);
      } finally {
        activeUploads -= 1;
      }
    }
    return github.runGh(args, options);
  };
  try {
    const result = await publishReleaseAsync(f.options, {
      runGh,
      env,
      sleepMs: async ms => {sleeps.push(ms);},
      mutationRetryDelaysMs: [5, 10],
      uploadConcurrency: 2,
    });
    assert.deepEqual(result, {status: 'published', tag: 'v1.2.3', prerelease: false, assets: 4});
    assert.equal(maxConcurrentUploads, 2);
    assert.deepEqual(sleeps, [5]);
    const rerun = await publishReleaseAsync(f.options, {
      runGh,
      env,
      sleepMs: async ms => {sleeps.push(ms);},
      uploadConcurrency: 2,
    });
    assert.deepEqual(rerun, {status: 'already-published', tag: 'v1.2.3', prerelease: false});
  } finally {f.cleanup();}
});
