#!/usr/bin/env node
/**
 * @file scripts/testing/run-document-mousewheel-compat-test.cjs
 * 文件职责：在隔离且不抢焦点的真实 Chromium MV3 扩展环境中，验证 Issue #1840 的 legacy mousewheel 兼容性。
 * 主要内容：使用 Node 22 内置 http/WebSocket/fetch 与 headless=new 临时 profile 启动本地测试页并加载生产扩展，
 *   通过 CDP Input.dispatchMouseEvent 派发真实可信滚轮事件（type: 'mouseWheel'），断言：
 *   (a) 加载 FluentRead 后 document 的 mousewheel 监听正常触发且 isTrusted === true；
 *   (b) 阴性对照：在同一页面向 document 绑定被动 wheel 监听后，Chromium 确实会抑制 mousewheel 派发（增量 === 0）；
 *   (c) 扩展与页面无运行时异常或控制台错误。
 * 模块边界：仅启动并清理本脚本创建的临时 HTTP 服务、Chromium 进程与 profile；不调用 bringToFront()，不修改仓库源码或宿主窗口焦点。
 */

'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

const DEFAULT_BROWSER_CANDIDATES = [
  process.env.FLUENTREAD_CHROME_PATH,
  '/Users/test/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].filter(Boolean);

function parseArgs(argv) {
  const args = {
    extensionDir: path.resolve(process.cwd(), '.output/chrome-mv3'),
    browserPath: '',
    reportFormat: 'summary',
    timeout: 20000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`Unknown argument: ${token}`);
    const key = token.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    const val = argv[++i];
    if (val === undefined) throw new Error(`Missing value for ${token}`);
    if (key === 'timeout') args.timeout = Number(val);
    else if (key in args) args[key] = val;
    else throw new Error(`Unsupported option: ${token}`);
  }
  return args;
}

function resolveBrowserPath(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) throw new Error(`Browser not found: ${explicitPath}`);
    return explicitPath;
  }
  const cacheDir = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  const dynamic = [];
  if (fs.existsSync(cacheDir)) {
    for (const entry of fs.readdirSync(cacheDir).sort().reverse()) {
      if (!entry.startsWith('chromium-')) continue;
      for (const rel of [
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
        'chrome-linux/chrome',
      ]) {
        const candidate = path.join(cacheDir, entry, rel);
        if (fs.existsSync(candidate)) dynamic.push(candidate);
      }
    }
  }
  for (const candidate of [...DEFAULT_BROWSER_CANDIDATES, ...dynamic]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('No Chromium binary found. Pass --browser-path or set FLUENTREAD_CHROME_PATH.');
}

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, {once: true});
      this.ws.addEventListener('error', (err) => reject(err.error || new Error('CDP WebSocket error')), {once: true});
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const listeners = this.events.get(msg.method);
        if (listeners) for (const fn of listeners) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, new Set());
    this.events.get(method).add(fn);
    return () => this.events.get(method)?.delete(fn);
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }

  async eval(expression, contextId) {
    const params = {
      expression,
      awaitPromise: true,
      returnByValue: true,
    };
    if (contextId !== undefined) params.contextId = contextId;
    const res = await this.send('Runtime.evaluate', params);
    if (res.exceptionDetails) {
      throw new Error(`Runtime exception: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore already-closed sockets during teardown
    }
  }
}

function startFixtureServer() {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>FluentRead document mousewheel compatibility fixture</title>
  <style>
    body { margin: 0; font-family: sans-serif; min-height: 1600px; }
    p { margin: 24px; padding: 24px; max-width: 640px; font-size: 16px; line-height: 1.6; }
  </style>
</head>
<body>
  <p id="sample-paragraph">
    This minimal fixture mirrors the legacy document-level mousewheel listener pattern used by Bilibili fullscreen player volume controls.
  </p>
  <script>
    window.__frMousewheelCompat = {
      events: [],
      negativeControlWheelEvents: 0,
    };
    document.addEventListener('mousewheel', (event) => {
      window.__frMousewheelCompat.events.push({
        isTrusted: event.isTrusted,
        deltaY: event.deltaY,
        wheelDeltaY: event.wheelDeltaY,
        targetTag: event.target && event.target.tagName ? event.target.tagName : '',
      });
    });
  </script>
</body>
</html>`;

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
      res.end(html);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}/`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function waitForCondition(fn, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(message);
}

async function waitFrames(page, count = 4) {
  await page.eval(`new Promise((resolve) => {
    let remaining = ${Number(count)};
    const step = () => {
      if (--remaining <= 0) setTimeout(resolve, 120);
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  })`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  args.extensionDir = path.resolve(args.extensionDir);
  const manifestPath = path.join(args.extensionDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Extension manifest not found under ${args.extensionDir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const popupRel = manifest.action?.default_popup || 'popup.html';
  const swRel = manifest.background?.service_worker || 'background.js';
  const browserPath = resolveBrowserPath(args.browserPath);

  const fixture = await startFixtureServer();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-mousewheel-compat-'));
  let proc = null;
  let page = null;

  try {
    const launchArgs = [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-extensions-except=' + args.extensionDir,
      '--load-extension=' + args.extensionDir,
      '--user-data-dir=' + profileDir,
      '--remote-debugging-port=0',
      'about:blank',
    ];

    proc = spawn(browserPath, launchArgs, {stdio: ['ignore', 'ignore', 'pipe']});
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(
        () => reject(new Error(`Timed out launching Chromium. stderr=${stderr.slice(-500)}`)),
        args.timeout,
      );
      proc.stderr.on('data', (chunk) => {
        stderr += String(chunk);
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chromium exited prematurely (${code}). stderr=${stderr.slice(-500)}`));
      });
    });

    const port = new URL(wsUrl).port;
    const listTargets = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();

    // Locate the loaded FluentRead MV3 service worker and extension ID
    let extId = '';
    const rejectedIds = new Set();
    await waitForCondition(async () => {
      const targets = await listTargets();
      const candidates = targets.filter(
        (t) =>
          t.type === 'service_worker' &&
          typeof t.url === 'string' &&
          t.url.startsWith('chrome-extension://') &&
          t.url.endsWith(`/${swRel}`),
      );
      for (const swTarget of candidates) {
        const candidateId = new URL(swTarget.url).hostname;
        if (rejectedIds.has(candidateId)) continue;
        const swSession = new CdpSession(swTarget.webSocketDebuggerUrl);
        try {
          const info = await swSession.eval(`(() => {
            const m = chrome?.runtime?.getManifest?.() || {};
            return {version: m.version || '', popup: m.action?.default_popup || ''};
          })()`);
          if (info && info.version === manifest.version && info.popup === popupRel) {
            extId = candidateId;
            return true;
          }
          if (info && info.popup && info.popup !== popupRel) rejectedIds.add(candidateId);
        } catch {
          // Worker may still be starting; retry on next poll
        } finally {
          swSession.close();
        }
      }
      return false;
    }, Math.min(args.timeout, 15000), `Could not locate loaded MV3 extension ID for ${args.extensionDir}`);

    const targets = await listTargets();
    const pageTarget = targets.find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('No page target available');
    page = new CdpSession(pageTarget.webSocketDebuggerUrl);

    const consoleErrors = [];
    const runtimeErrors = [];
    const consoleWarnings = [];
    const extensionContexts = [];

    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Log.enable');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    page.on('Runtime.executionContextCreated', (params) => {
      const ctx = params.context;
      if (
        ctx &&
        ctx.origin &&
        ctx.origin === `chrome-extension://${extId}` &&
        ctx.auxData?.isDefault === false
      ) {
        extensionContexts.push(ctx);
      }
    });
    page.on('Runtime.exceptionThrown', (params) => {
      runtimeErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'exception');
    });
    page.on('Runtime.consoleAPICalled', (params) => {
      const text = (params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      if (params.type === 'error') consoleErrors.push(text);
      else if (params.type === 'warning') consoleWarnings.push(text);
    });
    page.on('Log.entryAdded', (params) => {
      const text = params.entry?.text || '';
      if (params.entry?.level === 'error' && !/favicon\.ico/i.test(params.entry?.url || '')) {
        consoleErrors.push(`[log] ${text}`);
      } else if (params.entry?.level === 'warning' && /fluent|chrome-extension/i.test(`${text} ${params.entry?.url || ''}`)) {
        consoleWarnings.push(`[log] ${text}`);
      }
    });

    await page.send('Page.navigate', {url: fixture.url});

    // Wait for document ready and FluentRead content script isolated world mount on the page
    const mountInfo = await waitForCondition(async () => {
      const domState = await page.eval(`(() => ({
        readyState: document.readyState,
        hasSample: Boolean(document.getElementById('sample-paragraph')),
        frNodes: [...document.querySelectorAll('[id^="fluent-read-"], [id^="fluentread-"], [data-fluent-read-ui], [data-fr-ui]')].map((el) => el.id || el.tagName),
      }))()`).catch(() => null);
      if (!domState || domState.readyState !== 'complete' || !domState.hasSample) return null;
      if (extensionContexts.length === 0 && domState.frNodes.length === 0) return null;
      return {
        extensionContextCount: extensionContexts.length,
        frNodes: domState.frNodes,
      };
    }, Math.min(args.timeout, 15000), 'Timed out waiting for FluentRead content script to mount on fixture page');

    // Allow async content script bootstrap (storage read + hotkey/gesture listener registration) to settle
    await waitFrames(page, 6);
    await new Promise((r) => setTimeout(r, 400));

    // Also probe whether FluentRead injected any DOM marker after settle
    const postSettle = await page.eval(`(() => {
      const p = document.getElementById('sample-paragraph');
      const rect = p.getBoundingClientRect();
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        frNodes: [...document.querySelectorAll('[id^="fluent-read-"], [id^="fluentread-"], [data-fluent-read-ui], [data-fr-ui]')].map((el) => el.id || el.tagName),
      };
    })()`);

    // (a) Dispatch a REAL trusted wheel event via CDP with FluentRead content script loaded
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: postSettle.x,
      y: postSettle.y,
      deltaX: 0,
      deltaY: -120,
    });
    await waitFrames(page, 4);

    const afterFluentRead = await page.eval(`window.__frMousewheelCompat.events.slice()`);
    const baselineCount = afterFluentRead.length;
    const trustedMatches = afterFluentRead.filter((e) => e.isTrusted === true);

    // (b) Negative control: attach a passive document 'wheel' listener and dispatch another trusted wheel
    await page.eval(`(() => {
      document.addEventListener('wheel', () => {
        window.__frMousewheelCompat.negativeControlWheelEvents += 1;
      }, {passive: true});
    })()`);
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: postSettle.x,
      y: postSettle.y,
      deltaX: 0,
      deltaY: -120,
    });
    await waitFrames(page, 4);

    const afterNegativeControl = await page.eval(`({
      events: window.__frMousewheelCompat.events.slice(),
      negativeControlWheelEvents: window.__frMousewheelCompat.negativeControlWheelEvents,
    })`);
    const negativeControlDelta = afterNegativeControl.events.length - baselineCount;

    const checks = [
      {
        name: 'content-script-mounted',
        ok: mountInfo.extensionContextCount >= 1 || postSettle.frNodes.length >= 1,
        detail: `isolatedContexts=${mountInfo.extensionContextCount}, frNodes=${JSON.stringify(postSettle.frNodes)}`,
      },
      {
        name: 'document-mousewheel-fires-with-fluentread',
        ok: baselineCount >= 1 && trustedMatches.length >= 1,
        detail: `count=${baselineCount}, trusted=${trustedMatches.length}, events=${JSON.stringify(afterFluentRead)}`,
      },
      {
        name: 'negative-control-document-wheel-suppresses-mousewheel',
        ok: negativeControlDelta === 0 && afterNegativeControl.negativeControlWheelEvents >= 1,
        detail: `mousewheelDelta=${negativeControlDelta}, controlWheelEvents=${afterNegativeControl.negativeControlWheelEvents}`,
      },
      {
        name: 'zero-runtime-console-errors',
        ok: consoleErrors.length === 0 && runtimeErrors.length === 0,
        detail: `consoleErrors=${consoleErrors.length}, runtimeErrors=${runtimeErrors.length}`,
      },
    ];

    const passed = checks.every((c) => c.ok) && consoleWarnings.length === 0;
    const report = {
      passed,
      extensionDir: args.extensionDir,
      extensionVersion: manifest.version,
      browserPath,
      fixtureUrl: fixture.url,
      focusPolicy: 'headless=new isolated temp profile (zero bringToFront, zero host focus stealing)',
      checks,
      consoleErrors,
      runtimeErrors,
      consoleWarnings,
    };

    if (args.reportFormat === 'json') {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`[document-mousewheel-compat] ${passed ? 'PASS' : 'FAIL'} — ${checks.filter((c) => c.ok).length}/${checks.length} checks passed, ${consoleErrors.length + runtimeErrors.length} errors, ${consoleWarnings.length} warnings`);
      for (const c of checks) {
        console.log(`  ${c.ok ? 'OK' : 'FAIL'} ${c.name}: ${c.detail}`);
      }
      for (const e of consoleErrors) console.log(`  ERROR console: ${e}`);
      for (const e of runtimeErrors) console.log(`  ERROR runtime: ${e}`);
      for (const w of consoleWarnings) console.log(`  WARN: ${w}`);
    }

    if (!passed) process.exitCode = 1;
  } finally {
    if (page) page.close();
    if (proc) {
      proc.kill('SIGTERM');
      await new Promise((resolve) => {
        const killer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          resolve();
        }, 3000);
        proc.once('exit', () => {
          clearTimeout(killer);
          resolve();
        });
      });
    }
    await fixture.close();
    fs.rmSync(profileDir, {recursive: true, force: true});
  }
}

main().catch((err) => {
  console.error(`[document-mousewheel-compat] FATAL: ${err.stack || err.message}`);
  process.exit(1);
});
