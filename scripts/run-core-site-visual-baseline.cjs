#!/usr/bin/env node
/**
 * @file scripts/run-core-site-visual-baseline.cjs
 * 文件职责：在隔离且不抢焦点的真实浏览器中执行 X、GitHub、YouTube、arXiv 四大核心站点的视觉与几何回归基线，验证零横向溢出、零重叠、零裁剪、翻译→恢复→重译幂等性及零扩展运行时错误。
 * 主要内容：默认通过本地离线确定性 HTML 夹具 + 路由拦截激活真实站点规则与受控翻译响应（零外部网络），支持 `--live --allow-network` 切换实站验证；在 `1440×900` 桌面端与 `960×900` 窄屏下执行翻译周期采集几何证据、双视口截图与 JSON 报告。
 * 模块边界：仅作为本地与 CI 的视觉回归基线入口，严格使用临时 profile、focus-safe helper 与可控服务，不修改生产源码或连接用户日常浏览器配置。
 */
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {createRequire} = require('node:module');
const CORE_BASELINE = require('./site-translation/core-sites-baseline.json');
const {installControlledProvider} = require('./site-translation/controlled-provider.cjs');
const {
  evaluateWrapperGeometry,
  evaluateCycleUniqueness,
  evaluateCoreSiteVisualResult,
  collectVisualGeometrySnapshotInPage,
} = require('./site-translation/visual-baseline-checks.cjs');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_EXTENSION_DIR = path.join(PROJECT_ROOT, '.output', 'chrome-mv3');
const DEFAULT_ARTIFACTS_DIR = path.join(PROJECT_ROOT, 'coverage', 'core-site-visual-baseline');
const DEFAULT_FOCUS_SAFE_HELPER = path.join(__dirname, 'testing', 'focus-safe-browser.cjs');
const CASES_PATH = path.join(PROJECT_ROOT, 'tests', 'browser-translation-cases.json');

function parseArgs(argv) {
  const args = {
    extensionDir: DEFAULT_EXTENSION_DIR,
    artifactsDir: DEFAULT_ARTIFACTS_DIR,
    focusSafeHelper: DEFAULT_FOCUS_SAFE_HELPER,
    runtimeDiagnosticsHelper: null,
    playwrightRoot: null,
    browserPath: null,
    live: false,
    allowNetwork: false,
    background: true,
    list: false,
    sites: [],
    timeout: 30000,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') continue;
    if (token === '--live') {
      args.live = true;
      continue;
    }
    if (token === '--allow-network') {
      args.allowNetwork = true;
      continue;
    }
    if (token === '--background') {
      args.background = true;
      continue;
    }
    if (token === '--headed') {
      args.background = false;
      continue;
    }
    if (token === '--list') {
      args.list = true;
      continue;
    }
    if (!token.startsWith('--')) throw new Error(`无法识别的参数：${token}`);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`参数缺少值：${token}`);
    const key = token.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    if (key === 'site' || key === 'sites') {
      args.sites.push(...value.split(',').map((item) => item.trim()).filter(Boolean));
    } else if (key === 'timeout') {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error('--timeout 必须为正数');
      args.timeout = parsed;
    } else if (['extensionDir', 'artifactsDir', 'focusSafeHelper', 'runtimeDiagnosticsHelper', 'playwrightRoot', 'browserPath'].includes(key)) {
      args[key] = path.resolve(value);
    } else {
      throw new Error(`未知参数：${token}`);
    }
    index += 1;
  }

  if (args.live && !args.allowNetwork) {
    throw new Error('--live 模式访问实站必须同时显式传入 --allow-network');
  }
  return args;
}

function selectTargetSites(requestedIds = []) {
  if (!requestedIds.length) return CORE_BASELINE.sites;
  const byId = new Map(CORE_BASELINE.sites.map((site) => [site.id, site]));
  const unknown = requestedIds.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    throw new Error(`未知核心站点：${unknown.join(', ')}（可选：${CORE_BASELINE.sites.map((s) => s.id).join(', ')}）`);
  }
  return [...new Set(requestedIds)].map((id) => byId.get(id));
}

function resolvePlaywright(playwrightRoot) {
  if (playwrightRoot) {
    const req = createRequire(path.join(playwrightRoot, 'package.json'));
    return req('playwright');
  }
  return require('playwright');
}

function startOfflineFixtureServer(sites) {
  const byPath = new Map();
  for (const site of sites) {
    const absFile = path.resolve(PROJECT_ROOT, site.fixtureFile);
    byPath.set(`/${site.id}.html`, fs.readFileSync(absFile, 'utf8'));
  }
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (byPath.has(pathname)) {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(byPath.get(pathname));
      return;
    }
    res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Not Found');
  });
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolvePromise({
        origin: `http://127.0.0.1:${address.port}`,
        getHtml(siteId) {
          return byPath.get(`/${siteId}.html`);
        },
        close() {
          return new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          });
        },
      });
    });
  });
}

function attachBuiltInRuntimeErrorCollector(context, page, extensionOrigin) {
  const errors = [];
  const onPageError = (error) => {
    const stack = String(error?.stack || error?.message || error);
    if (!extensionOrigin || stack.includes(extensionOrigin) || stack.includes('fluent-read')) {
      errors.push({source: 'pageerror', message: String(error?.message || error), stack});
    }
  };
  const onConsole = (message) => {
    if (message.type() !== 'error') return;
    const loc = message.location?.() || {};
    const url = String(loc.url || '');
    const text = message.text();
    if ((extensionOrigin && url.startsWith(extensionOrigin)) || text.includes('[FluentRead]')) {
      errors.push({source: 'console', url, message: text});
    }
  };
  page.on('pageerror', onPageError);
  page.on('console', onConsole);
  return {
    getErrors() {
      return [...errors];
    },
    dispose() {
      page.off('pageerror', onPageError);
      page.off('console', onConsole);
    },
  };
}

async function waitForWrappersCount(page, predicate, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const count = await page.evaluate(() => document.querySelectorAll('.fluent-read-bilingual-content').length);
    if (predicate(count)) return count;
    await page.waitForTimeout(150);
  }
  return page.evaluate(() => document.querySelectorAll('.fluent-read-bilingual-content').length);
}

async function triggerFullPageToggle(worker, pageUrl) {
  await worker.evaluate(async (targetUrl) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((candidate) => candidate.url === targetUrl);
    if (!tab?.id) throw new Error(`找不到目标测试标签页：${targetUrl}`);
    await chrome.tabs.sendMessage(tab.id, {type: 'toggleFullPageTranslation'});
  }, pageUrl);
}

async function runCoreSiteVisualBaseline(args) {
  const targetSites = selectTargetSites(args.sites);
  if (args.list) {
    console.log(JSON.stringify({
      mode: args.live ? 'live' : 'offline-fixtures',
      viewports: CORE_BASELINE.viewports,
      sites: targetSites.map((site) => ({
        id: site.id,
        name: site.name,
        fixtureFile: site.fixtureFile,
        fixtureUrl: site.fixtureUrl,
        liveCaseId: site.liveCaseId,
      })),
    }, null, 2));
    return {ok: true, listed: true};
  }

  if (!fs.existsSync(path.join(args.extensionDir, 'manifest.json'))) {
    throw new Error(`未找到已构建扩展目录：${args.extensionDir}（请先运行 pnpm build）`);
  }

  fs.mkdirSync(args.artifactsDir, {recursive: true});
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluentread-core-visual-'));
  const liveCases = args.live ? JSON.parse(fs.readFileSync(CASES_PATH, 'utf8')) : null;
  const fixtureServer = args.live ? null : await startOfflineFixtureServer(targetSites);
  const {launchFocusSafePersistentContext, newPageWithoutForeground} = require(args.focusSafeHelper);
  const {chromium} = resolvePlaywright(args.playwrightRoot);

  let session = null;
  let controlledProvider = null;
  let externalDiagnostics = null;
  const report = {
    startedAt: new Date().toISOString(),
    mode: args.live ? 'live' : 'offline-fixtures',
    extensionDir: args.extensionDir,
    artifactsDir: args.artifactsDir,
    launchMode: null,
    focusPolicy: null,
    windowPlacement: null,
    sites: [],
    ok: false,
  };

  try {
    session = await launchFocusSafePersistentContext({
      chromium,
      extensionDir: args.extensionDir,
      profileDir,
      background: args.background,
      browserPath: args.browserPath || undefined,
    });
    report.launchMode = session.launchMode;
    report.focusPolicy = session.focusPolicy;
    report.windowPlacement = session.windowPlacement;

    const {context} = session;
    let workers = context.serviceWorkers().filter((w) => w.url().startsWith('chrome-extension://'));
    if (workers.length === 0) {
      workers = [await context.waitForEvent('serviceworker', {timeout: args.timeout})];
    }
    const worker = workers[0];
    const extensionOrigin = new URL(worker.url()).origin;

    if (args.runtimeDiagnosticsHelper) {
      const helper = require(args.runtimeDiagnosticsHelper);
      if (typeof helper.createRuntimeDiagnostics === 'function') {
        externalDiagnostics = await helper.createRuntimeDiagnostics({context, extensionOrigin});
      }
    }

    controlledProvider = await installControlledProvider(context, {
      extensionOrigin,
      newPage: () => newPageWithoutForeground(context),
    });

    for (const site of targetSites) {
      const targetUrl = args.live ? liveCases[site.liveCaseId]?.url : site.fixtureUrl;
      if (!targetUrl) throw new Error(`站点 ${site.id} 缺少目标 URL`);

      const page = await newPageWithoutForeground(context);
      const collector = attachBuiltInRuntimeErrorCollector(context, page, extensionOrigin);
      const siteResult = {
        id: site.id,
        name: site.name,
        url: targetUrl,
        viewports: [],
        runtimeErrors: [],
        ok: false,
        violations: [],
      };

      try {
        if (!args.live) {
          const fixtureHtml = fixtureServer.getHtml(site.id);
          await page.route(targetUrl, async (route) => {
            await route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: fixtureHtml});
          });
        }

        for (const viewport of CORE_BASELINE.viewports) {
          await page.setViewportSize({width: viewport.width, height: viewport.height});
          await page.goto(targetUrl, {waitUntil: 'domcontentloaded', timeout: args.timeout});
          await page.waitForTimeout(300);

          const beforeSnapshot = await page.evaluate(collectVisualGeometrySnapshotInPage, {
            protectedSelectors: site.protectedSelectors,
          });

          // 第 1 轮全文翻译
          await triggerFullPageToggle(worker, targetUrl);
          await waitForWrappersCount(page, (count) => count >= site.requiredSelectors.length, args.timeout);
          await page.waitForTimeout(250);
          const firstSnapshot = await page.evaluate(collectVisualGeometrySnapshotInPage, {
            protectedSelectors: site.protectedSelectors,
          });
          const firstGeometry = evaluateWrapperGeometry(firstSnapshot);
          const firstShot = path.join(args.artifactsDir, `${site.id}-${viewport.name}-translated.png`);
          await page.screenshot({path: firstShot, fullPage: true});

          // 恢复原文
          await triggerFullPageToggle(worker, targetUrl);
          await waitForWrappersCount(page, (count) => count === 0, args.timeout);
          await page.waitForTimeout(200);
          const restoreSnapshot = await page.evaluate(collectVisualGeometrySnapshotInPage, {
            protectedSelectors: site.protectedSelectors,
          });

          // 第 2 轮重译验证幂等性
          await triggerFullPageToggle(worker, targetUrl);
          await waitForWrappersCount(page, (count) => count >= site.requiredSelectors.length, args.timeout);
          await page.waitForTimeout(250);
          const secondSnapshot = await page.evaluate(collectVisualGeometrySnapshotInPage, {
            protectedSelectors: site.protectedSelectors,
          });
          const secondShot = path.join(args.artifactsDir, `${site.id}-${viewport.name}-retranslated.png`);
          await page.screenshot({path: secondShot, fullPage: true});

          const cycle = evaluateCycleUniqueness({
            before: beforeSnapshot,
            afterFirstTranslate: {
              wrapperCount: firstSnapshot.wrappers.length,
              nestedWrapperCount: firstSnapshot.nestedWrapperCount,
              duplicateOwnerCount: firstSnapshot.duplicateOwnerCount,
              protectedHashes: firstSnapshot.protectedHashes,
            },
            afterRestore: {
              wrapperCount: restoreSnapshot.wrappers.length,
              protectedHashes: restoreSnapshot.protectedHashes,
            },
            afterRetranslate: {
              wrapperCount: secondSnapshot.wrappers.length,
              nestedWrapperCount: secondSnapshot.nestedWrapperCount,
              duplicateOwnerCount: secondSnapshot.duplicateOwnerCount,
              protectedHashes: secondSnapshot.protectedHashes,
            },
            minWrappers: site.requiredSelectors.length,
          });

          siteResult.viewports.push({
            name: viewport.name,
            width: viewport.width,
            height: viewport.height,
            geometry: firstGeometry,
            cycle,
            screenshots: {
              translated: firstShot,
              retranslated: secondShot,
            },
          });
        }
      } finally {
        siteResult.runtimeErrors = collector.getErrors();
        collector.dispose();
        await page.close().catch(() => {});
      }

      const verdict = evaluateCoreSiteVisualResult(siteResult);
      siteResult.ok = verdict.ok;
      siteResult.violations = verdict.violations;
      report.sites.push(siteResult);
    }

    if (externalDiagnostics?.finish) {
      report.externalDiagnostics = await externalDiagnostics.finish();
    }
    report.controlledProvider = await controlledProvider.snapshot();
    report.ok = report.sites.every((site) => site.ok);
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(args.artifactsDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

    if (!report.ok) {
      const summary = report.sites
        .filter((s) => !s.ok)
        .map((s) => `${s.id}: ${s.violations.join(', ')}`)
        .join('; ');
      throw new Error(`核心站点视觉回归基线未通过：${summary}`);
    }
    console.log(`[core-site-visual-baseline] PASSED (${report.sites.length} sites, report: ${path.join(args.artifactsDir, 'report.json')})`);
    return report;
  } finally {
    controlledProvider?.dispose?.();
    if (session?.close) {
      await session.close().catch(() => {});
    }
    if (fixtureServer) {
      await fixtureServer.close().catch(() => {});
    }
    fs.rmSync(profileDir, {recursive: true, force: true});
  }
}

module.exports = {
  parseArgs,
  selectTargetSites,
  runCoreSiteVisualBaseline,
};

if (require.main === module) {
  runCoreSiteVisualBaseline(parseArgs(process.argv.slice(2))).catch((error) => {
    console.error(`[core-site-visual-baseline] ${error?.message || error}`);
    process.exitCode = 1;
  });
}
