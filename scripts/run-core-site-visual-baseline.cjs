#!/usr/bin/env node
/**
 * @file scripts/run-core-site-visual-baseline.cjs
 * 文件职责：在隔离且不抢焦点的真实浏览器中执行 X、GitHub、YouTube、arXiv 四大核心站点的视觉与几何回归基线，验证零横向溢出、零重叠、零裁剪、翻译→恢复→重译幂等性及零扩展运行时错误。
 * 主要内容：默认从磁盘加载离线确定性 HTML 夹具并通过 `page.route` 路由拦截激活真实站点规则与受控翻译响应（中止意外外部 HTTP(S) 请求，零外部网络），支持 `--live --allow-network` 切换实站验证；在 `1440×900` 桌面端与 `960×900` 窄屏下执行两轮翻译周期并分别验证几何完整性、双视口截图、运行时错误/告警诊断与 JSON 报告。
 * 模块边界：仅作为本地与 CI 的视觉回归基线入口，严格使用临时 profile、focus-safe helper（仅在启动与关闭均成功时清理 profile）与可控翻译服务，不修改生产源码或连接用户日常浏览器配置。
 */
'use strict';

const fs = require('node:fs');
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
const DEFAULT_BROWSER_CANDIDATES = [
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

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

function resolveDefaultBrowserPath(explicitPath, exists = fs.existsSync, candidates = DEFAULT_BROWSER_CANDIDATES) {
  if (explicitPath) {
    if (!exists(explicitPath)) throw new Error(`浏览器不存在：${explicitPath}`);
    return explicitPath;
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  throw new Error(`未找到可用的 Chromium/Edge 浏览器，请通过 --browser-path 指定（已探测：${candidates.join(', ')}）`);
}

function buildBrowserLaunchOptions({chromium, profileDir, browserPath, extensionDir, background, timeout, viewport}) {
  return {
    chromium,
    profileDir,
    browserPath,
    headless: false,
    background,
    browserArgs: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
    ],
    viewport: viewport || CORE_BASELINE.viewports[0],
    timeout,
  };
}

function loadOfflineFixtures(sites, root = PROJECT_ROOT) {
  const map = new Map();
  for (const site of sites) {
    const absFile = path.resolve(root, site.fixtureFile);
    map.set(site.fixtureUrl, fs.readFileSync(absFile, 'utf8'));
  }
  return map;
}

function createFullPageActionMessage(action) {
  if (action !== 'fullPage' && action !== 'restore') {
    throw new Error(`不支持的全文翻译动作：${String(action)}`);
  }
  return {type: 'contextMenuTranslate', action};
}

function shouldDeleteProfileDir({launchAttempted, launchSucceeded, closeSucceeded}) {
  if (!launchAttempted) return true;
  return Boolean(launchSucceeded && closeSucceeded);
}

function resolvePlaywright(playwrightRoot) {
  if (playwrightRoot) {
    const req = createRequire(path.join(playwrightRoot, 'package.json'));
    return req('playwright');
  }
  return require('playwright');
}

function attachBuiltInRuntimeDiagnostics(context, page, worker, extensionOrigin) {
  const diagnostics = [];
  const recordIfOwned = (entry) => {
    const sourceUrl = String(entry.url || '');
    const text = String(entry.message || '');
    const stack = String(entry.stack || '');
    if (
      (extensionOrigin && (sourceUrl.startsWith(extensionOrigin) || stack.includes(extensionOrigin)))
      || text.includes('[FluentRead]')
      || stack.includes('fluent-read')
    ) {
      diagnostics.push(entry);
    }
  };

  const onPageError = (error) => {
    recordIfOwned({
      surface: 'page',
      level: 'error',
      source: 'pageerror',
      message: String(error?.message || error),
      stack: String(error?.stack || ''),
    });
  };
  const onPageConsole = (message) => {
    const type = message.type();
    if (type !== 'error' && type !== 'warning') return;
    const loc = message.location?.() || {};
    recordIfOwned({
      surface: 'page',
      level: type,
      source: 'console',
      url: String(loc.url || ''),
      message: message.text(),
    });
  };
  const onWorkerConsole = (message) => {
    const type = message.type();
    if (type !== 'error' && type !== 'warning') return;
    const loc = message.location?.() || {};
    diagnostics.push({
      surface: 'service-worker',
      level: type,
      source: 'console',
      url: String(loc.url || worker.url?.() || ''),
      message: message.text(),
    });
  };
  const onWorkerError = (error) => {
    diagnostics.push({
      surface: 'service-worker',
      level: 'error',
      source: 'workererror',
      url: String(worker.url?.() || ''),
      message: String(error?.message || error),
      stack: String(error?.stack || ''),
    });
  };

  page.on('pageerror', onPageError);
  page.on('console', onPageConsole);
  worker?.on?.('console', onWorkerConsole);
  worker?.on?.('workererror', onWorkerError);

  return {
    getErrors() {
      return [...diagnostics];
    },
    dispose() {
      page.off('pageerror', onPageError);
      page.off('console', onPageConsole);
      worker?.off?.('console', onWorkerConsole);
      worker?.off?.('workererror', onWorkerError);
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

async function sendFullPageAction(worker, pageUrl, action) {
  const message = createFullPageActionMessage(action);
  const response = await worker.evaluate(async ({targetUrl, payload}) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((candidate) => candidate.url === targetUrl);
    if (!tab?.id) throw new Error(`找不到目标测试标签页：${targetUrl}`);
    return chrome.tabs.sendMessage(tab.id, payload);
  }, {targetUrl: pageUrl, payload: message});
  if (response?.status !== 'success') {
    throw new Error(`全文翻译动作 ${action} 未返回 success：${JSON.stringify(response)}`);
  }
  return response;
}

function isExternalDiagnosticsPassing(result) {
  if (!result) return true;
  if (result.ok === false) return false;
  if (Array.isArray(result.errors) && result.errors.length > 0) return false;
  if (Array.isArray(result.ownErrors) && result.ownErrors.length > 0) return false;
  if (Array.isArray(result.ownWarnings) && result.ownWarnings.length > 0) return false;
  return true;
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

  const browserPath = resolveDefaultBrowserPath(args.browserPath);
  fs.mkdirSync(args.artifactsDir, {recursive: true});
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluentread-core-visual-'));
  const liveCases = args.live ? JSON.parse(fs.readFileSync(CASES_PATH, 'utf8')) : null;
  const offlineFixtures = args.live ? null : loadOfflineFixtures(targetSites);
  const {launchFocusSafePersistentContext, newPageWithoutForeground} = require(args.focusSafeHelper);
  const {chromium} = resolvePlaywright(args.playwrightRoot);

  let session = null;
  let controlledProvider = null;
  let externalDiagnostics = null;
  let launchAttempted = false;
  let launchSucceeded = false;
  let closeSucceeded = false;
  let primaryError = null;
  let cleanupError = null;

  const report = {
    startedAt: new Date().toISOString(),
    mode: args.live ? 'live' : 'offline-fixtures',
    extensionDir: args.extensionDir,
    browserPath,
    artifactsDir: args.artifactsDir,
    launchMode: null,
    focusPolicy: null,
    windowPlacement: null,
    sites: [],
    ok: false,
  };

  try {
    launchAttempted = true;
    session = await launchFocusSafePersistentContext(buildBrowserLaunchOptions({
      chromium,
      profileDir,
      browserPath,
      extensionDir: args.extensionDir,
      background: args.background,
      timeout: args.timeout,
      viewport: CORE_BASELINE.viewports[0],
    }));
    launchSucceeded = true;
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
        if (typeof externalDiagnostics.start === 'function') {
          await externalDiagnostics.start(context);
        }
      }
    }

    controlledProvider = await installControlledProvider(context, newPageWithoutForeground, args.timeout);

    for (const site of targetSites) {
      const targetUrl = args.live ? liveCases[site.liveCaseId]?.url : site.fixtureUrl;
      if (!targetUrl) throw new Error(`站点 ${site.id} 缺少目标 URL`);

      const page = await newPageWithoutForeground(context, args.timeout);
      if (externalDiagnostics?.attachPage) {
        await externalDiagnostics.attachPage(page, `core-site-${site.id}`);
      }
      const collector = attachBuiltInRuntimeDiagnostics(context, page, worker, extensionOrigin);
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
          const fixtureHtml = offlineFixtures.get(targetUrl);
          if (typeof fixtureHtml !== 'string') {
            throw new Error(`未找到站点 ${site.id} 的离线夹具：${targetUrl}`);
          }
          await page.route('**/*', async (route) => {
            const reqUrl = route.request().url();
            if (reqUrl === targetUrl) {
              await route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: fixtureHtml});
              return;
            }
            if (/^https?:\/\//iu.test(reqUrl)) {
              await route.abort('blockedbyclient');
              return;
            }
            await route.continue();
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
          await sendFullPageAction(worker, targetUrl, 'fullPage');
          await waitForWrappersCount(page, (count) => count >= site.requiredSelectors.length, args.timeout);
          await page.waitForTimeout(250);
          const firstSnapshot = await page.evaluate(collectVisualGeometrySnapshotInPage, {
            protectedSelectors: site.protectedSelectors,
          });
          const firstGeometry = evaluateWrapperGeometry(firstSnapshot);
          const firstShot = path.join(args.artifactsDir, `${site.id}-${viewport.name}-translated.png`);
          await page.screenshot({path: firstShot, fullPage: true, caret: 'initial'});

          // 恢复原文
          await sendFullPageAction(worker, targetUrl, 'restore');
          await waitForWrappersCount(page, (count) => count === 0, args.timeout);
          await page.waitForTimeout(200);
          const restoreSnapshot = await page.evaluate(collectVisualGeometrySnapshotInPage, {
            protectedSelectors: site.protectedSelectors,
          });

          // 第 2 轮重译验证幂等性与重译后几何完整性
          await sendFullPageAction(worker, targetUrl, 'fullPage');
          await waitForWrappersCount(page, (count) => count >= site.requiredSelectors.length, args.timeout);
          await page.waitForTimeout(250);
          const secondSnapshot = await page.evaluate(collectVisualGeometrySnapshotInPage, {
            protectedSelectors: site.protectedSelectors,
          });
          const retranslateGeometry = evaluateWrapperGeometry(secondSnapshot);
          const secondShot = path.join(args.artifactsDir, `${site.id}-${viewport.name}-retranslated.png`);
          await page.screenshot({path: secondShot, fullPage: true, caret: 'initial'});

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
            retranslateGeometry,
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
    const externalDiagnosticsOk = isExternalDiagnosticsPassing(report.externalDiagnostics);
    report.controlledProvider = await controlledProvider.snapshot();
    report.ok = report.sites.every((site) => site.ok) && externalDiagnosticsOk;
    if (!externalDiagnosticsOk) {
      report.externalDiagnosticsViolation = 'external-runtime-diagnostics-failed';
    }
    report.finishedAt = new Date().toISOString();

    if (!report.ok) {
      const summary = report.sites
        .filter((s) => !s.ok)
        .map((s) => `${s.id}: ${s.violations.join(', ')}`)
        .join('; ');
      const suffix = externalDiagnosticsOk ? '' : ' (external runtime diagnostics failed)';
      throw new Error(`核心站点视觉回归基线未通过：${summary}${suffix}`);
    }
    console.log(`[core-site-visual-baseline] PASSED (${report.sites.length} sites, report: ${path.join(args.artifactsDir, 'report.json')})`);
    return report;
  } catch (error) {
    primaryError = error;
    report.error = error?.message || String(error);
    throw error;
  } finally {
    controlledProvider?.dispose?.();
    if (session?.close) {
      try {
        await session.close();
        closeSucceeded = true;
      } catch (closeErr) {
        closeSucceeded = false;
        cleanupError = closeErr;
        report.cleanupError = closeErr?.message || String(closeErr);
      }
    }
    if (shouldDeleteProfileDir({launchAttempted, launchSucceeded, closeSucceeded})) {
      fs.rmSync(profileDir, {recursive: true, force: true});
    } else {
      report.retainedProfile = profileDir;
    }
    report.finishedAt = report.finishedAt || new Date().toISOString();
    try {
      fs.writeFileSync(path.join(args.artifactsDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    } catch {
      // 保留主错误，不让报告写入覆盖主异常。
    }
    if (!primaryError && cleanupError) {
      throw cleanupError;
    }
  }
}

module.exports = {
  parseArgs,
  selectTargetSites,
  resolveDefaultBrowserPath,
  buildBrowserLaunchOptions,
  loadOfflineFixtures,
  createFullPageActionMessage,
  shouldDeleteProfileDir,
  isExternalDiagnosticsPassing,
  runCoreSiteVisualBaseline,
};

if (require.main === module) {
  runCoreSiteVisualBaseline(parseArgs(process.argv.slice(2))).catch((error) => {
    console.error(`[core-site-visual-baseline] ${error?.message || error}`);
    process.exitCode = 1;
  });
}
