import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
  CANARY_ISSUE_LABEL,
  CANARY_ISSUE_MARKER,
  CORE_CATALOG_RULE_IDS,
  DEFAULT_PROVIDER_PROBES,
  DEFAULT_SITE_TARGETS,
  classifyAntiBotResponse,
  formatCanaryIssueBody,
  formatCanaryIssueTitle,
  formatCanaryMarkdown,
  parseCanaryArgs,
  probeLiveSite,
  probeTranslationProvider,
  redactSecrets,
  runCanaryChecks,
  syncCanaryAlertIssue,
  validateCssSelector,
  validateSiteCatalog,
  writeCanaryReports,
} from '../scripts/monitoring/canary-check.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/monitoring/canary-check.mjs');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/live-canary-monitor.yml');

function makeResponse(body, {status = 200, headers = {}, url = 'https://example.test/'} = {}) {
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {
      get(name) {
        return headerMap.get(String(name).toLowerCase()) ?? null;
      },
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function makeHealthyProviderFetch() {
  return async (url) => {
    const u = String(url);
    if (u.includes('edge.microsoft.com')) {
      return makeResponse([{translations: [{text: '你好世界'}]}], {url: u});
    }
    if (u.includes('translate.googleapis.com')) {
      return makeResponse([['你好世界', 'en']], {url: u});
    }
    if (u.includes('api.mymemory.translated.net')) {
      return makeResponse({responseStatus: 200, quotaFinished: false, responseData: {translatedText: '你好世界'}}, {url: u});
    }
    if (u.includes('translate.wmcloud.org')) {
      return makeResponse({translation: '你好世界'}, {url: u});
    }
    if (u.includes('webapi.laratranslate.com')) {
      return makeResponse({status: 200, content: {translations: [{translation: '你好世界'}]}}, {url: u});
    }
    if (u.includes('translate.volcengine.com')) {
      return makeResponse({base_resp: {status_code: 0}, translation: '你好世界'}, {url: u});
    }
    return makeResponse('not found', {status: 404, url: u});
  };
}

test('provider probes: all 6 built-in free providers pass on valid payloads', async () => {
  const fetchImpl = makeHealthyProviderFetch();
  for (const probeDef of DEFAULT_PROVIDER_PROBES) {
    const result = await probeTranslationProvider(probeDef, {fetchImpl, timeoutMs: 2000});
    assert.equal(result.status, 'ok', `${probeDef.id} should pass`);
    assert.equal(result.reason, 'ok');
    assert.equal(result.httpStatus, 200);
    assert.equal(result.translatedSample, '你好世界');
  }
});

test('provider probes: classify timeout, malformed payload, rate-limit (429), network error, anti-bot, and 404', async () => {
  const msProbe = DEFAULT_PROVIDER_PROBES.find((p) => p.id === 'microsoft');
  const googleProbe = DEFAULT_PROVIDER_PROBES.find((p) => p.id === 'google');
  const myMemoryProbe = DEFAULT_PROVIDER_PROBES.find((p) => p.id === 'mymemory');
  const laraProbe = DEFAULT_PROVIDER_PROBES.find((p) => p.id === 'lara');

  // Timeout via AbortController signal
  const slowFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    }, {once: true});
  });
  const timedOut = await probeTranslationProvider(msProbe, {fetchImpl: slowFetch, timeoutMs: 25});
  assert.equal(timedOut.status, 'degraded');
  assert.equal(timedOut.reason, 'timeout');

  // Network error
  const netFail = await probeTranslationProvider(msProbe, {
    fetchImpl: async () => { throw new TypeError('fetch failed: ECONNREFUSED'); },
  });
  assert.equal(netFail.status, 'degraded');
  assert.equal(netFail.reason, 'network_error');

  // HTTP 429 rate-limited
  const rateLimited = await probeTranslationProvider(googleProbe, {
    fetchImpl: async () => makeResponse('Too Many Requests', {status: 429}),
  });
  assert.equal(rateLimited.status, 'degraded');
  assert.equal(rateLimited.reason, 'rate_limited');
  assert.equal(rateLimited.httpStatus, 429);

  // MyMemory quotaFinished business-level degradation
  const quotaExhausted = await probeTranslationProvider(myMemoryProbe, {
    fetchImpl: async () => makeResponse({responseStatus: 200, quotaFinished: true, responseData: {translatedText: ''}}),
  });
  assert.equal(quotaExhausted.status, 'degraded');
  assert.equal(quotaExhausted.reason, 'quota_exhausted');

  // Lara status 429 business-level rate limit
  const laraLimited = await probeTranslationProvider(laraProbe, {
    fetchImpl: async () => makeResponse({status: 429}),
  });
  assert.equal(laraLimited.status, 'degraded');
  assert.equal(laraLimited.reason, 'rate_limited');

  // Malformed JSON
  const invalidJson = await probeTranslationProvider(msProbe, {
    fetchImpl: async () => makeResponse('{broken-json'),
  });
  assert.equal(invalidJson.status, 'failed');
  assert.equal(invalidJson.reason, 'malformed_payload');

  // Malformed schema shape (HTTP 200 with unexpected object)
  const badShape = await probeTranslationProvider(msProbe, {
    fetchImpl: async () => makeResponse([{translations: [{text: '   '}]}]),
  });
  assert.equal(badShape.status, 'failed');
  assert.equal(badShape.reason, 'malformed_payload');

  // HTTP 404 endpoint removed -> real contract failure
  const notFound = await probeTranslationProvider(msProbe, {
    fetchImpl: async () => makeResponse('Not Found', {status: 404}),
  });
  assert.equal(notFound.status, 'failed');
  assert.equal(notFound.reason, 'endpoint_contract_error');

  // Google CAPTCHA / sorry page -> blocked (NOT failed!)
  const googleCaptcha = await probeTranslationProvider(googleProbe, {
    fetchImpl: async () => makeResponse(
      '<!doctype html><html><body>Our systems have detected unusual traffic from your computer network.</body></html>',
      {status: 200, url: 'https://www.google.com/sorry/index'},
    ),
  });
  assert.equal(googleCaptcha.status, 'blocked');
  assert.equal(googleCaptcha.reason, 'anti_bot_challenge');

  // Generic HTML gate on JSON endpoint -> blocked
  const htmlGate = await probeTranslationProvider(msProbe, {
    fetchImpl: async () => makeResponse('<!doctype html><html><body>Gateway Page</body></html>', {status: 200}),
  });
  assert.equal(htmlGate.status, 'blocked');
  assert.equal(htmlGate.reason, 'unexpected_html_gate');
});

test('site catalog & core HTML fixtures validate cleanly against real FluentRead repo', async () => {
  const result = await validateSiteCatalog({rootDir: REPO_ROOT});
  assert.equal(result.status, 'ok', `Unexpected catalog issues: ${JSON.stringify(result.issues)}`);
  assert.equal(result.metrics.invalidSelectors, 0);
  assert.ok(result.metrics.totalRules >= 200, `Expected >=200 rules, got ${result.metrics.totalRules}`);
  assert.ok(result.metrics.totalSelectors >= 1500, `Expected >=1500 selectors, got ${result.metrics.totalSelectors}`);
  assert.equal(result.metrics.domValidator, 'linkedom');
  for (const coreId of CORE_CATALOG_RULE_IDS) {
    assert.equal(result.coreRules[coreId]?.present, true, `Core rule ${coreId} must be present`);
  }
  assert.equal(result.fixtures.length, 4);
  for (const fix of result.fixtures) {
    assert.equal(fix.status, 'ok', `Core fixture ${fix.id} should pass`);
    assert.deepEqual(fix.missingRequired, []);
    assert.deepEqual(fix.missingProtected, []);
  }
});

test('site catalog validation catches schema violations, invalid CSS selectors, and fixture DOM drift', async () => {
  assert.equal(validateCssSelector('main > p:not(.skip)').valid, true);
  assert.equal(validateCssSelector('').valid, false);
  assert.equal(validateCssSelector('div..bad').valid, false);
  assert.equal(validateCssSelector(':not(').valid, false);
  assert.equal(validateCssSelector('[data-id="unclosed').valid, false);

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'fluentread-canary-catalog-'));
  try {
    mkdirSync(path.join(tmpRoot, 'src/core/site-adaptation/catalog'), {recursive: true});
    mkdirSync(path.join(tmpRoot, 'scripts/site-translation'), {recursive: true});
    mkdirSync(path.join(tmpRoot, 'tests/fixtures/core-sites'), {recursive: true});

    writeFileSync(path.join(tmpRoot, 'src/core/site-adaptation/catalog/profiles.json'), JSON.stringify({
      doc: {mode: 'augment', content: [{css: ['main p']}]},
    }));
    writeFileSync(path.join(tmpRoot, 'src/core/site-adaptation/catalog/established.json'), JSON.stringify([
      {id: 'github', name: 'GitHub', match: {hosts: ['github.com']}, mode: 'augment', content: [{css: ['[broken']}]},
      {id: 'github', name: 'Duplicate', match: {hosts: ['https://bad-host']}, profile: 'nonexistent', mode: 'focus'},
    ]));
    writeFileSync(path.join(tmpRoot, 'src/core/site-adaptation/catalog/websites.json'), JSON.stringify([]));
    writeFileSync(path.join(tmpRoot, 'scripts/site-translation/core-sites-baseline.json'), JSON.stringify({
      version: 1,
      sites: [{
        id: 'github',
        fixtureFile: 'tests/fixtures/core-sites/github.html',
        requiredSelectors: ['#expected-title'],
        protectedSelectors: ['#protected-code'],
      }],
    }));
    writeFileSync(path.join(tmpRoot, 'tests/fixtures/core-sites/github.html'), '<!doctype html><html><body><p>drifted</p></body></html>');

    const result = await validateSiteCatalog({rootDir: tmpRoot});
    assert.equal(result.status, 'failed');
    assert.ok(result.metrics.invalidSelectors >= 1);
    const messages = result.issues.map((i) => `${i.path}: ${i.message}`).join('\n');
    assert.match(messages, /Duplicate rule id/i);
    assert.match(messages, /Unknown profile/i);
    assert.match(messages, /Invalid host pattern/i);
    assert.match(messages, /Invalid CSS selector/i);
    assert.match(messages, /Missing required official core site rule/i);
    assert.match(messages, /Fixture DOM contract drift/i);
  } finally {
    rmSync(tmpRoot, {recursive: true, force: true});
  }
});

test('live site probes distinguish ok, DOM drift failure, anti-bot/CAPTCHA block, 429 degraded, and SPA shells', async () => {
  const arxivTarget = DEFAULT_SITE_TARGETS.find((s) => s.id === 'arxiv');
  const xTarget = DEFAULT_SITE_TARGETS.find((s) => s.id === 'x');

  // SSR ok
  const okRes = await probeLiveSite(arxivTarget, {
    fetchImpl: async () => makeResponse('<!doctype html><html><body><h1 class="title">Attention</h1><blockquote class="abstract">Text</blockquote></body></html>'),
  });
  assert.equal(okRes.status, 'ok');
  assert.deepEqual(okRes.matchedSelectors, ['blockquote.abstract', 'h1.title']);

  // SSR DOM drift -> failed
  const driftRes = await probeLiveSite(arxivTarget, {
    fetchImpl: async () => makeResponse('<!doctype html><html><body><div class="new-layout">Changed</div></body></html>'),
  });
  assert.equal(driftRes.status, 'failed');
  assert.equal(driftRes.reason, 'dom_drift');

  // Cloudflare challenge -> blocked (NOT failed)
  const cfBlocked = await probeLiveSite(arxivTarget, {
    fetchImpl: async () => makeResponse(
      '<!doctype html><html><head><title>Just a moment...</title></head><body>cf-browser-verification</body></html>',
      {status: 403, headers: {'cf-mitigated': 'challenge', server: 'cloudflare'}},
    ),
  });
  assert.equal(cfBlocked.status, 'blocked');
  assert.equal(cfBlocked.reason, 'anti_bot_challenge');

  // Login wall -> blocked
  const loginWall = await probeLiveSite(xTarget, {
    fetchImpl: async () => makeResponse('<!doctype html><html><head><title>Log in to X</title></head><body>Sign in to X</body></html>'),
  });
  assert.equal(loginWall.status, 'blocked');
  assert.equal(loginWall.reason, 'login_wall');

  // SPA shell reachable -> ok
  const spaOk = await probeLiveSite(xTarget, {
    fetchImpl: async () => makeResponse('<!doctype html><html><body><div id="react-root"></div></body></html>'),
  });
  assert.equal(spaOk.status, 'ok');
  assert.equal(spaOk.reason, 'spa_shell_reachable');

  // 429 -> degraded
  const rateRes = await probeLiveSite(arxivTarget, {
    fetchImpl: async () => makeResponse('slow down', {status: 429}),
  });
  assert.equal(rateRes.status, 'degraded');
  assert.equal(rateRes.reason, 'rate_limited');

  // 404 -> failed
  const notFoundRes = await probeLiveSite(arxivTarget, {
    fetchImpl: async () => makeResponse('Not Found', {status: 404}),
  });
  assert.equal(notFoundRes.status, 'failed');
  assert.equal(notFoundRes.reason, 'http_not_found');

  // Direct anti-bot classifier check for HTTP 451 & AWS WAF
  assert.equal(classifyAntiBotResponse({status: 451}).blocked, true);
  assert.equal(classifyAntiBotResponse({status: 202, headers: {'x-amzn-waf-action': 'captcha'}}).blocked, true);
});

test('runCanaryChecks, report writers, Markdown formatting, and secret redaction', async () => {
  const synthGhToken = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const synthSkToken = 'sk-proj-' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6';
  const redacted = redactSecrets(`Authorization: Bearer secret_token_12345678 ${synthGhToken} ${synthSkToken} https://x.test?api_key=mysecret&ok=1`);
  assert.equal(redacted.includes(synthGhToken), false);
  assert.equal(redacted.includes(synthSkToken), false);
  assert.equal(redacted.includes('secret_token_12345678'), false);
  assert.equal(redacted.includes('mysecret'), false);
  assert.match(redacted, /ok=1/);

  // Live run with mocked fetch where one site is blocked and all providers are healthy -> overallStatus = blocked, hasFailures = false
  const healthyFetch = makeHealthyProviderFetch();
  const combinedFetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://github.com/')) {
      return makeResponse('<!doctype html><html><body><main><div class="markdown-body">Hi</div></main></body></html>', {url: u});
    }
    if (u.startsWith('https://arxiv.org/')) {
      return makeResponse('<!doctype html><html><body><h1 class="title">T</h1><blockquote class="abstract">A</blockquote></body></html>', {url: u});
    }
    if (u.startsWith('https://x.com/')) {
      return makeResponse('<html><title>Log in to X</title></html>', {status: 200, url: u});
    }
    return healthyFetch(url, init);
  };

  const report = await runCanaryChecks({
    mode: 'live',
    targets: ['catalog', 'microsoft', 'google', 'github', 'arxiv', 'x'],
    rootDir: REPO_ROOT,
    fetchImpl: combinedFetch,
    now: () => '2026-12-20T06:00:00.000Z',
  });
  assert.equal(report.summary.hasFailures, false);
  assert.equal(report.summary.failed, 0);
  assert.equal(report.summary.blocked, 1);
  assert.equal(report.summary.overallStatus, 'blocked');

  const tmpOut = mkdtempSync(path.join(os.tmpdir(), 'fluentread-canary-out-'));
  try {
    const {jsonPath, mdPath} = writeCanaryReports(report, tmpOut);
    assert.equal(existsSync(jsonPath), true);
    assert.equal(existsSync(mdPath), true);
    const md = readFileSync(mdPath, 'utf8');
    assert.match(md, /FluentRead Live Canary Monitor Report/);
    assert.match(md, /`microsoft`/);
    assert.match(md, /🛡️ blocked/);
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.summary.blocked, 1);
  } finally {
    rmSync(tmpOut, {recursive: true, force: true});
  }

  await assert.rejects(() => runCanaryChecks({mode: 'invalid', rootDir: REPO_ROOT}), /Invalid mode/);
  await assert.rejects(() => runCanaryChecks({mode: 'offline', targets: ['nonexistent'], rootDir: REPO_ROOT}), /Unknown canary target/);
});

test('deduplicated GitHub alert issue publisher handles dry-run, create, label fallback, update, and auto-close', () => {
  const failingReport = {
    schemaVersion: 1,
    generatedAt: '2026-12-20T06:00:00.000Z',
    mode: 'live',
    dryRun: false,
    summary: {overallStatus: 'failed', total: 2, ok: 1, degraded: 0, blocked: 0, failed: 1, skipped: 0, hasFailures: true},
    catalog: {id: 'site-catalog', status: 'ok', summary: 'ok', metrics: null, fixtures: [], issues: []},
    providers: [{id: 'microsoft', name: 'MS', kind: 'provider', status: 'failed', reason: 'malformed_payload', httpStatus: 200, latencyMs: 50, detail: 'bad json'}],
    sites: [],
  };
  const passingReport = {
    ...failingReport,
    summary: {overallStatus: 'ok', total: 2, ok: 2, degraded: 0, blocked: 0, failed: 0, skipped: 0, hasFailures: false},
    providers: [{id: 'microsoft', name: 'MS', kind: 'provider', status: 'ok', reason: 'ok', httpStatus: 200, latencyMs: 30, detail: 'ok'}],
  };

  assert.match(formatCanaryIssueTitle(failingReport), /microsoft/);
  assert.ok(formatCanaryIssueBody(failingReport).includes(CANARY_ISSUE_MARKER));

  // Dry run never invokes gh
  let ghCalled = false;
  const dryRes = syncCanaryAlertIssue(failingReport, {
    dryRun: true,
    repository: 'FluentRead/FluentRead',
    runGh: () => { ghCalled = true; return {status: 0, stdout: '[]', stderr: ''}; },
  });
  assert.equal(ghCalled, false);
  assert.equal(dryRes.action, 'dry-run');
  assert.equal(dryRes.wouldDo, 'create-or-update-issue');

  // Invalid repo throws before calling gh
  assert.throws(() => syncCanaryAlertIssue(failingReport, {
    dryRun: false,
    repository: 'invalid repo name',
    runGh: () => { throw new Error('should not call gh'); },
  }), /Invalid or missing repository/);

  // Create new issue when none exists, testing label fallback
  const createCalls = [];
  const createRes = syncCanaryAlertIssue(failingReport, {
    dryRun: false,
    repository: 'FluentRead/FluentRead',
    runGh: (args) => {
      createCalls.push([...args]);
      if (args[1] === 'list') return {status: 0, stdout: '[]', stderr: ''};
      if (args[1] === 'create' && args.includes('--label')) {
        return {status: 1, stdout: '', stderr: `could not add label: '${CANARY_ISSUE_LABEL}' not found`};
      }
      if (args[1] === 'create') {
        const bodyIdx = args.indexOf('--body-file');
        assert.ok(bodyIdx > -1);
        const bodyContent = readFileSync(args[bodyIdx + 1], 'utf8');
        assert.ok(bodyContent.includes(CANARY_ISSUE_MARKER));
        return {status: 0, stdout: 'https://github.com/FluentRead/FluentRead/issues/999\n', stderr: ''};
      }
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    },
  });
  assert.equal(createRes.action, 'created');
  assert.equal(createRes.url, 'https://github.com/FluentRead/FluentRead/issues/999');
  assert.equal(createCalls.length, 3);

  // Deduplicate: update + comment existing open issue with marker instead of creating duplicate
  const updateCalls = [];
  const updateRes = syncCanaryAlertIssue(failingReport, {
    dryRun: false,
    repository: 'FluentRead/FluentRead',
    runGh: (args) => {
      updateCalls.push([...args]);
      if (args[1] === 'list') {
        return {
          status: 0,
          stdout: JSON.stringify([{
            number: 42,
            title: 'Old alert',
            body: `${CANARY_ISSUE_MARKER}\nold report`,
            url: 'https://github.com/FluentRead/FluentRead/issues/42',
          }]),
          stderr: '',
        };
      }
      if (args[1] === 'edit' || args[1] === 'comment') return {status: 0, stdout: '', stderr: ''};
      throw new Error(`should not create duplicate issue: ${args.join(' ')}`);
    },
  });
  assert.equal(updateRes.action, 'updated');
  assert.equal(updateRes.issueNumber, 42);
  assert.deepEqual(updateCalls.map((c) => c[1]), ['list', 'edit', 'comment']);

  // Auto-close existing open issue when canary recovers
  const closeCalls = [];
  const closeRes = syncCanaryAlertIssue(passingReport, {
    dryRun: false,
    repository: 'FluentRead/FluentRead',
    runGh: (args) => {
      closeCalls.push([...args]);
      if (args[1] === 'list') {
        return {
          status: 0,
          stdout: JSON.stringify([{number: 42, body: `${CANARY_ISSUE_MARKER}\nold`, url: 'https://github.com/FluentRead/FluentRead/issues/42'}]),
          stderr: '',
        };
      }
      if (args[1] === 'close') return {status: 0, stdout: '', stderr: ''};
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    },
  });
  assert.equal(closeRes.action, 'closed');
  assert.equal(closeRes.issueNumber, 42);
  assert.deepEqual(closeCalls.map((c) => c[1]), ['list', 'close']);

  // Noop when passing and no open canary issue
  const noopRes = syncCanaryAlertIssue(passingReport, {
    dryRun: false,
    repository: 'FluentRead/FluentRead',
    runGh: (args) => {
      assert.equal(args[1], 'list');
      return {status: 0, stdout: '[]', stderr: ''};
    },
  });
  assert.equal(noopRes.action, 'noop');
});

test('CLI argument parsing and end-to-end offline/dry-run/help invocations', () => {
  assert.deepEqual(parseCanaryArgs(['--help']).help, true);
  assert.deepEqual(parseCanaryArgs(['--mode', 'live', '--targets', 'microsoft,github', '--dry-run', '--timeout-ms', '5000']), {
    mode: 'live',
    targets: ['microsoft', 'github'],
    outDir: null,
    fromReport: null,
    timeoutMs: 5000,
    reportIssue: false,
    repo: null,
    strictDegraded: false,
    dryRun: true,
    json: false,
    help: false,
  });
  assert.throws(() => parseCanaryArgs(['--mode', 'bogus']), /Invalid --mode/);
  assert.throws(() => parseCanaryArgs(['--timeout-ms', '0']), /Invalid --timeout-ms/);
  assert.throws(() => parseCanaryArgs(['--unknown']), /Unknown argument/);

  const helpRun = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], {encoding: 'utf8'});
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /Usage: node scripts\/monitoring\/canary-check\.mjs/);

  const tmpOut = mkdtempSync(path.join(os.tmpdir(), 'fluentread-canary-cli-'));
  try {
    const offlineRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--mode', 'offline', '--dry-run', '--out-dir', tmpOut, '--json'],
      {encoding: 'utf8', cwd: REPO_ROOT},
    );
    assert.equal(offlineRun.status, 0, offlineRun.stderr);
    const parsed = JSON.parse(offlineRun.stdout);
    assert.equal(parsed.mode, 'offline');
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.summary.overallStatus, 'ok');
    assert.equal(parsed.catalog.status, 'ok');
    assert.equal(existsSync(path.join(tmpOut, 'canary-report.json')), true);
    assert.equal(existsSync(path.join(tmpOut, 'canary-report.md')), true);

    const fromReportDryRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--from-report', path.join(tmpOut, 'canary-report.json'), '--report-issue', '--dry-run', '--json'],
      {encoding: 'utf8', cwd: REPO_ROOT},
    );
    assert.equal(fromReportDryRun.status, 0, fromReportDryRun.stderr);
    const replayed = JSON.parse(fromReportDryRun.stdout);
    assert.equal(replayed.issueSync.action, 'dry-run');
  } finally {
    rmSync(tmpOut, {recursive: true, force: true});
  }
});

test('workflow YAML hygiene for .github/workflows/live-canary-monitor.yml', () => {
  const yaml = readFileSync(WORKFLOW_PATH, 'utf8');

  // Schedule (twice weekly) + workflow_dispatch with mode & dry_run
  assert.match(yaml, /^\s{2}schedule:\s*$/mu);
  assert.match(yaml, /cron:\s*'0 6 \* \* 1,4'/u);
  assert.match(yaml, /workflow_dispatch:/u);
  assert.match(yaml, /\bmode:/u);
  assert.match(yaml, /\bdry_run:/u);

  // Action version conventions & checkout security
  assert.match(yaml, /uses:\s*actions\/checkout@v6/u);
  assert.match(yaml, /uses:\s*pnpm\/action-setup@v6/u);
  assert.match(yaml, /uses:\s*actions\/setup-node@v6/u);
  assert.match(yaml, /node-version-file:\s*\.nvmrc/u);
  assert.match(yaml, /uses:\s*actions\/upload-artifact@v4/u);
  assert.match(yaml, /uses:\s*actions\/download-artifact@v4/u);

  // Every actions/checkout@v6 must specify persist-credentials: false
  const checkoutBlocks = yaml.split(/uses:\s*actions\/checkout@v6/u).slice(1);
  assert.ok(checkoutBlocks.length >= 2);
  for (const block of checkoutBlocks) {
    assert.match(block.slice(0, 140), /persist-credentials:\s*false/u);
  }

  // Minimal top-level permissions, issues: write scoped only to alert job
  const topPermissions = yaml.split(/^jobs:/mu)[0];
  assert.match(topPermissions, /^permissions:\s*\n\s+contents:\s*read\s*$/mu);
  assert.equal(/issues:\s*write/u.test(topPermissions), false, 'top-level permissions must not grant issues: write');
  assert.match(yaml, /^concurrency:/mu);
  assert.match(yaml, /timeout-minutes:/u);

  const alertSection = yaml.split(/^\s{2}alert:/mu)[1] ?? '';
  assert.ok(alertSection.length > 0, 'alert job must exist');
  assert.match(alertSection, /issues:\s*write/u);
  assert.match(alertSection, /needs\.canary\.outputs\.dry_run\s*!=\s*'true'/u);
  assert.match(alertSection, /needs\.canary\.outputs\.has_failures\s*==\s*'true'/u);

  // Step summary & artifact upload
  assert.match(yaml, /\$GITHUB_STEP_SUMMARY/u);

  // Zero GitHub Actions expression injection inside run: blocks
  const runBlockMatches = [...yaml.matchAll(/^\s+run:\s*(?:\|\s*\n([\s\S]*?)(?=\n\s{0,6}[A-Za-z_-]+:|\s*$)|([^\n]+))/gmu)];
  assert.ok(runBlockMatches.length >= 2);
  for (const match of runBlockMatches) {
    const body = match[1] ?? match[2] ?? '';
    assert.equal(/\$\{\{\s*(?:inputs|github\.event)\./u.test(body), false, `Expression injection found in run block: ${body}`);
  }
});
