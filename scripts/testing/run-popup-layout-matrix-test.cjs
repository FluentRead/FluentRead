#!/usr/bin/env node
/**
 * @file scripts/testing/run-popup-layout-matrix-test.cjs
 * 文件职责：在隔离且不抢焦点的真实 Chromium MV3 扩展环境中，运行 Issue #1672 Popup 布局回归矩阵并保存截图证据。
 * 主要内容：使用 Node 22 内置 WebSocket 直连 CDP 与真实 Blink `--blink-settings` 指针/悬停能力（hybrid / desktop / touch 三模式），
 *   验证混合触控笔记本 (pointer: fine + any-pointer: coarse + hover: hover) 不会误触发 46px 触屏布局或行换行，
 *   并覆盖 300px/320px/380px 宽度、亮暗主题、多工艺皮肤、系统最小字号 12px/14px、动态站点规则按钮状态、
 *   自定义隐藏/工具图标数量 (0/1/2/3)、非中文语言 (en/ja/ru) 等高对齐、真触屏 46px 命中预算及语言下拉浮层行为。
 * 模块边界：仅启动并清理本脚本创建的临时 Chromium 进程与 profile；不主动抢占窗口焦点，不修改仓库代码或宿主剪贴板。
 */

'use strict';

const fs = require('node:fs');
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

const BLINK_POINTER_MODES = {
  // Windows/Linux/ChromeOS touchscreen laptop / 2-in-1 / touch monitor with mouse attached
  hybrid: {
    args: ['--blink-settings=availablePointerTypes=6,primaryPointerType=4,availableHoverTypes=2,primaryHoverType=2'],
    expected: {
      pointerFine: true,
      pointerCoarse: false,
      anyPointerCoarse: true,
      anyPointerFine: true,
      hoverHover: true,
      anyHoverHover: true,
    },
  },
  // Standard desktop mouse-only
  desktop: {
    args: [],
    expected: {
      pointerFine: true,
      pointerCoarse: false,
      anyPointerCoarse: false,
      anyPointerFine: true,
      hoverHover: true,
      anyHoverHover: true,
    },
  },
  // True touch-primary mobile / tablet
  touch: {
    args: ['--blink-settings=availablePointerTypes=6,primaryPointerType=2,availableHoverTypes=3,primaryHoverType=1'],
    expected: {
      pointerFine: false,
      pointerCoarse: true,
      anyPointerCoarse: true,
      anyPointerFine: true,
      hoverHover: false,
      anyHoverHover: true,
    },
  },
};

function parseArgs(argv) {
  const args = {
    extensionDir: path.resolve(process.cwd(), '.output/chrome-mv3'),
    artifactsDir: path.resolve(process.cwd(), '.output/popup-layout-matrix'),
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
  // Check playwright cache dynamically across chromium revisions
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

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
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

async function launchBrowser({browserPath, extensionDir, pointerMode, minFontSize = 0}) {
  const mode = BLINK_POINTER_MODES[pointerMode];
  if (!mode) throw new Error(`Unknown pointer mode: ${pointerMode}`);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `fr-popup-matrix-${pointerMode}-`));
  if (minFontSize > 0) {
    const defaultDir = path.join(profileDir, 'Default');
    fs.mkdirSync(defaultDir, {recursive: true});
    fs.writeFileSync(
      path.join(defaultDir, 'Preferences'),
      JSON.stringify({
        webkit: {webprefs: {minimum_font_size: minFontSize}},
      }),
    );
  }

  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-extensions-except=' + extensionDir,
    '--load-extension=' + extensionDir,
    '--user-data-dir=' + profileDir,
    '--remote-debugging-port=0',
    ...mode.args,
    'about:blank',
  ];

  const proc = spawn(browserPath, args, {stdio: ['ignore', 'ignore', 'pipe']});
  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Timed out launching Chromium (${pointerMode}). stderr=${stderr.slice(-500)}`)), 15000);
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

  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
  const popupRel = manifest.action?.default_popup || 'popup.html';
  const swRel = manifest.background?.service_worker || 'background.js';

  // Discover our exact extension ID by verifying each candidate service worker's manifest
  let extId = '';
  const rejectedIds = new Set();
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline && !extId) {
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
          return {
            name: m.name || '',
            version: m.version || '',
            popup: m.action?.default_popup || '',
          };
        })()`);
        if (info && info.version === manifest.version && info.popup === popupRel) {
          extId = candidateId;
          break;
        }
        if (info && info.name && info.popup !== popupRel) rejectedIds.add(candidateId);
      } catch {
        // Worker may still be initializing; retry on next poll
      } finally {
        swSession.close();
      }
    }
    if (!extId) await new Promise((r) => setTimeout(r, 150));
  }
  if (!extId) throw new Error(`Could not locate loaded MV3 extension ID for ${extensionDir}`);

  const targets = await listTargets();
  const pageTarget = targets.find((t) => t.type === 'page');
  if (!pageTarget) throw new Error('No page target available');
  const page = new CdpSession(pageTarget.webSocketDebuggerUrl);

  const consoleErrors = [];
  const runtimeErrors = [];
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  page.on('Runtime.exceptionThrown', (params) => {
    runtimeErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'exception');
  });
  page.on('Runtime.consoleAPICalled', (params) => {
    if (params.type === 'error') {
      const text = (params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      consoleErrors.push(text);
    }
  });
  page.on('Log.entryAdded', (params) => {
    if (params.entry?.level === 'error' && !/favicon\.ico/i.test(params.entry?.url || '')) {
      consoleErrors.push(`[log] ${params.entry.text}`);
    }
  });

  // Navigate to extension popup first so we have chrome.storage access in extension origin
  const popupUrl = `chrome-extension://${extId}/${popupRel}`;
  await page.send('Page.navigate', {url: popupUrl});
  try {
    await waitForPopupReady(page, 12000);
  } catch (err) {
    throw new Error(`${err.message} | popupUrl=${popupUrl} | extDir=${extensionDir}`);
  }

  // Verify actual Blink matchMedia output inside the real browser
  const media = await page.eval(`({
    pointerFine: matchMedia('(pointer: fine)').matches,
    pointerCoarse: matchMedia('(pointer: coarse)').matches,
    anyPointerCoarse: matchMedia('(any-pointer: coarse)').matches,
    anyPointerFine: matchMedia('(any-pointer: fine)').matches,
    hoverHover: matchMedia('(hover: hover)').matches,
    anyHoverHover: matchMedia('(any-hover: hover)').matches,
  })`);
  for (const [k, expectedVal] of Object.entries(mode.expected)) {
    if (media[k] !== expectedVal) {
      throw new Error(`Blink matchMedia mismatch in mode=${pointerMode}: ${k}=${media[k]}, expected ${expectedVal}. Full=${JSON.stringify(media)}`);
    }
  }

  // Read baseline VM template produced by the real extension
  const baseVm = await page.eval(`(async () => {
    const res = await chrome.storage.session.get('fr_popup_vm_v1');
    if (res && res.fr_popup_vm_v1) return res.fr_popup_vm_v1;
    const localRes = await chrome.storage.local.get(null);
    return {__missing: true, localKeys: Object.keys(localRes || {})};
  })()`);
  if (!baseVm || baseVm.__missing) {
    throw new Error(`Extension did not populate fr_popup_vm_v1 in chrome.storage.session: ${JSON.stringify(baseVm)}`);
  }

  const close = async () => {
    page.close();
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
    fs.rmSync(profileDir, {recursive: true, force: true});
  };

  return {
    pointerMode,
    minFontSize,
    extId,
    popupUrl,
    page,
    media,
    baseVm,
    consoleErrors,
    runtimeErrors,
    close,
  };
}

async function waitForPopupReady(page, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await page.eval(`Boolean(document.querySelector('.popup-shell')) && Boolean(document.querySelector('.hero-card, .language-onboarding'))`);
    if (ready) {
      await page.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120))))`);
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const diag = await page.eval(`({href: location.href, readyState: document.readyState, body: (document.body?.innerHTML || '').slice(0, 600)})`).catch((e) => ({err: e.message}));
  throw new Error(`Timed out waiting for Popup DOM to mount: ${JSON.stringify(diag)}`);
}

async function waitForAppShell(page, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await page.eval(`Boolean(document.querySelector('.popup-shell .hero-card'))`);
    if (ready) {
      await page.eval(`document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120)))))`);
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const html = await page.eval(`document.body?.innerHTML?.slice(0, 500) || ''`);
  throw new Error(`Timed out waiting for Popup main hero-card. body=${html}`);
}

let vmSeq = 1;
async function configurePopup(session, overrides, {viewportWidth, viewportHeight = 560, rootAttrs = {}} = {}) {
  const nextVm = structuredClone(session.baseVm);
  nextVm.uiLanguageSetupCompleted = true;
  nextVm.on = true;
  nextVm.configRev = Math.max(Number(nextVm.configRev || 0), 10) + (++vmSeq);
  nextVm.interfaceVisibility = {
    ...(nextVm.interfaceVisibility || {}),
    ...(overrides.interfaceVisibility || {}),
  };
  if (overrides.popupInlineToolVisibility) {
    nextVm.popupInlineToolVisibility = {
      ...(nextVm.popupInlineToolVisibility || {}),
      ...overrides.popupInlineToolVisibility,
    };
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (k === 'interfaceVisibility' || k === 'popupInlineToolVisibility') continue;
    nextVm[k] = v;
  }

  await session.page.send('Emulation.setDeviceMetricsOverride', {
    width: viewportWidth,
    height: viewportHeight,
    deviceScaleFactor: 2,
    mobile: false,
  });

  // Persist VM directly into chrome.storage.session and sync local storage so reload stays consistent
  await session.page.eval(`(async (vm) => {
    await chrome.storage.session.set({fr_popup_vm_v1: vm});
  })(${JSON.stringify(nextVm)})`);

  await session.page.send('Page.reload', {ignoreCache: true});
  await waitForAppShell(session.page, 12000);

  // Re-apply explicit viewport width & optional simulated host marker (android / safari-touch)
  await session.page.eval(`(async ({attrs, width}) => {
    const root = document.documentElement;
    root.removeAttribute('data-fluentread-android-popup');
    root.removeAttribute('data-fluentread-safari-touch-popup');
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null) root.removeAttribute(k);
      else root.setAttribute(k, v);
    }
    // Constrain html/body/#app/shell when testing narrower classic-scrollbar inner width (e.g. 300px)
    if (width && !attrs['data-fluentread-android-popup'] && !attrs['data-fluentread-safari-touch-popup']) {
      root.style.setProperty('--interface-popup-width', width + 'px');
      root.style.setProperty('--fluentread-localized-popup-width', width + 'px');
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 80))));
  })(${JSON.stringify({attrs: rootAttrs, width: viewportWidth})})`);
}

async function measurePopup(session) {
  return session.page.eval(`(() => {
    const r = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        left: +b.left.toFixed(2),
        right: +b.right.toFixed(2),
        top: +b.top.toFixed(2),
        bottom: +b.bottom.toFixed(2),
        width: +b.width.toFixed(2),
        height: +b.height.toFixed(2),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        fontSize: cs.fontSize,
        textOverflow: cs.textOverflow,
        whiteSpace: cs.whiteSpace,
        alignItems: cs.alignItems,
        flexWrap: cs.flexWrap,
      };
    };
    const shell = document.querySelector('.popup-shell');
    const hero = document.querySelector('.hero-card');
    const meta = document.querySelector('.translation-meta');
    const siteRow = document.querySelector('.site-rule-row');
    const siteActions = document.querySelector('.site-rule-actions');
    const siteButtons = [...document.querySelectorAll('.site-rule-button')];
    const toolButtons = [...document.querySelectorAll('.translation-tools .display-mode-button')];
    const headerButtons = [...document.querySelectorAll('.header-actions button')];
    const langTriggers = [...document.querySelectorAll('.popup-language-select.fr-select-lite__trigger')];
    return {
      lang: document.documentElement.lang,
      skin: document.documentElement.dataset.interfaceSkin,
      dark: document.documentElement.classList.contains('dark'),
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      shell: r(shell),
      hero: r(hero),
      meta: r(meta),
      siteRow: r(siteRow),
      siteActions: r(siteActions),
      siteButtons: siteButtons.map((el) => ({
        text: el.textContent?.trim(),
        setting: el.dataset.setting,
        rect: r(el),
        span: r(el.querySelector('span')),
      })),
      toolButtons: toolButtons.map((el) => ({
        testId: el.dataset.testid,
        rect: r(el),
      })),
      headerButtons: headerButtons.map((el) => ({
        cls: el.className,
        rect: r(el),
      })),
      langTriggers: langTriggers.map((el) => r(el)),
      metaIsToolsOnly: Boolean(meta?.classList.contains('is-tools-only')),
      toolCount: document.querySelector('.display-mode-slot')?.getAttribute('data-tool-count') || '0',
    };
  })()`);
}

async function capture(session, artifactsDir, filename) {
  const {data} = await session.page.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
  });
  const filePath = path.join(artifactsDir, filename);
  fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  return filePath;
}

function assertDesktopRow(result, m, {expectedHeight = 26, allowWrappedButtons = false, checkHeaderCompact = true, label}) {
  const failures = [];
  if (m.docScrollWidth > m.docClientWidth + 1) {
    failures.push(`doc horizontal overflow: scrollWidth=${m.docScrollWidth} > clientWidth=${m.docClientWidth}`);
  }
  if (m.shell && m.shell.scrollWidth > m.shell.clientWidth + 1) {
    failures.push(`shell horizontal overflow: scrollWidth=${m.shell.scrollWidth} > clientWidth=${m.shell.clientWidth}`);
  }
  if (m.meta) {
    if (m.meta.scrollWidth > m.meta.clientWidth + 1) {
      failures.push(`meta horizontal overflow: scrollWidth=${m.meta.scrollWidth} > clientWidth=${m.meta.clientWidth}`);
    }
    const metaRight = m.meta.right;
    for (const btn of m.siteButtons) {
      if (btn.rect.right > metaRight + 1) failures.push(`siteButton "${btn.text}" overflows meta right (${btn.rect.right} > ${metaRight})`);
    }
    for (const btn of m.toolButtons) {
      if (btn.rect.right > metaRight + 1) failures.push(`toolButton ${btn.testId} overflows meta right (${btn.rect.right} > ${metaRight})`);
    }
    // Check all site buttons share equal height
    if (m.siteButtons.length === 2) {
      const [a, b] = m.siteButtons;
      if (Math.abs(a.rect.height - b.rect.height) > 1) {
        failures.push(`siteButtons unequal height: ${a.rect.height} vs ${b.rect.height}`);
      }
      if (Math.abs(a.rect.top - b.rect.top) > 1) {
        failures.push(`siteButtons not on same row: top ${a.rect.top} vs ${b.rect.top}`);
      }
      if (!allowWrappedButtons && Math.abs(a.rect.height - expectedHeight) > 1) {
        failures.push(`siteButton height=${a.rect.height}, expected ${expectedHeight}`);
      }
    }
    // Check tool buttons stay on same row center as site buttons / meta
    const metaMid = (m.meta.top + m.meta.bottom) / 2;
    for (const tb of m.toolButtons) {
      const tbMid = (tb.rect.top + tb.rect.bottom) / 2;
      if (Math.abs(tbMid - metaMid) > 1.5) {
        failures.push(`toolButton ${tb.testId} wrapped off row (mid ${tbMid} vs metaMid ${metaMid})`);
      }
      if (Math.abs(tb.rect.height - expectedHeight) > 1) {
        failures.push(`toolButton ${tb.testId} height=${tb.rect.height}, expected ${expectedHeight}`);
      }
    }
    if (!allowWrappedButtons && m.meta.height > expectedHeight + 1.5) {
      failures.push(`meta wrapped vertically: height=${m.meta.height} > ${expectedHeight}`);
    }
  }
  if (checkHeaderCompact) {
    for (const hb of m.headerButtons) {
      if (hb.rect.height > 34) {
        failures.push(`header button "${hb.cls}" bloated to height=${hb.rect.height}`);
      }
    }
    for (const lt of m.langTriggers) {
      if (lt.height > 40) {
        failures.push(`language select trigger bloated to height=${lt.height}`);
      }
    }
  }
  result.cases.push({label, ok: failures.length === 0, failures, metrics: m});
  return failures.length === 0;
}

function assertTouchLayout(result, m, {label}) {
  const failures = [];
  if (m.docScrollWidth > m.docClientWidth + 1) {
    failures.push(`doc horizontal overflow: scrollWidth=${m.docScrollWidth} > clientWidth=${m.docClientWidth}`);
  }
  if (m.shell && m.shell.scrollWidth > m.shell.clientWidth + 1) {
    failures.push(`shell horizontal overflow: scrollWidth=${m.shell.scrollWidth} > clientWidth=${m.shell.clientWidth}`);
  }
  if (m.siteButtons.length === 2) {
    const [a, b] = m.siteButtons;
    if (a.rect.height < 45.5 || b.rect.height < 45.5) {
      failures.push(`touch siteButtons below 46px hit target: ${a.rect.height}, ${b.rect.height}`);
    }
    if (Math.abs(a.rect.height - b.rect.height) > 1) {
      failures.push(`touch siteButtons unequal height: ${a.rect.height} vs ${b.rect.height}`);
    }
  }
  for (const tb of m.toolButtons) {
    if (tb.rect.height < 45.5 || tb.rect.width < 45.5) {
      failures.push(`touch toolButton ${tb.testId} below 46px: ${tb.rect.width}x${tb.rect.height}`);
    }
  }
  for (const hb of m.headerButtons) {
    if (hb.rect.height < 45.5 || hb.rect.width < 45.5) {
      failures.push(`touch header button "${hb.cls}" below 46px: ${hb.rect.width}x${hb.rect.height}`);
    }
  }
  result.cases.push({label, ok: failures.length === 0, failures, metrics: m});
  return failures.length === 0;
}

async function checkLanguageSelectFooter(session, expectedTouchFooter, result, label) {
  await session.page.eval(`(() => {
    const btn = document.querySelector('.popup-language-select.fr-select-lite__trigger');
    if (btn) btn.click();
  })()`);
  await new Promise((r) => setTimeout(r, 250));
  const state = await session.page.eval(`(() => {
    const popper = document.querySelector('.fluentread-popup-language-popper');
    const closeBtn = popper?.querySelector('.popup-language-close');
    const search = popper?.querySelector('.fr-select-lite__search');
    const option = popper?.querySelector('.fr-select-lite__option');
    return {
      open: Boolean(popper),
      hasCloseFooter: Boolean(closeBtn),
      searchFontSize: search ? getComputedStyle(search).fontSize : null,
      optionHeight: option ? +option.getBoundingClientRect().height.toFixed(2) : null,
    };
  })()`);
  const failures = [];
  if (!state.open) failures.push('language popper did not open');
  if (state.hasCloseFooter !== expectedTouchFooter) {
    failures.push(`hasCloseFooter=${state.hasCloseFooter}, expected ${expectedTouchFooter}`);
  }
  if (!expectedTouchFooter && state.optionHeight && state.optionHeight > 40) {
    failures.push(`hybrid/desktop language option bloated to height=${state.optionHeight}`);
  }
  if (expectedTouchFooter && state.optionHeight && state.optionHeight < 45.5) {
    failures.push(`touch language option below 46px: height=${state.optionHeight}`);
  }
  result.cases.push({label, ok: failures.length === 0, failures, metrics: state});
  return {ok: failures.length === 0, state};
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  args.extensionDir = path.resolve(args.extensionDir);
  args.artifactsDir = path.resolve(args.artifactsDir);
  const browserPath = resolveBrowserPath(args.browserPath);
  if (!fs.existsSync(path.join(args.extensionDir, 'manifest.json'))) {
    throw new Error(`Extension manifest not found under ${args.extensionDir}`);
  }
  fs.mkdirSync(args.artifactsDir, {recursive: true});

  const result = {
    startedAt: new Date().toISOString(),
    browserPath,
    extensionDir: args.extensionDir,
    focusPolicy: 'headless=new isolated temp profile (zero bringToFront, zero host focus stealing)',
    modes: {},
    cases: [],
    screenshots: [],
    errors: [],
  };

  const trackShot = (filePath, desc) => result.screenshots.push({path: filePath, desc});
  const recordErrors = (session) => {
    for (const err of session.consoleErrors) result.errors.push(`[${session.pointerMode}/font${session.minFontSize}] console: ${err}`);
    for (const err of session.runtimeErrors) result.errors.push(`[${session.pointerMode}/font${session.minFontSize}] runtime: ${err}`);
  };

  // 1. HYBRID touchscreen laptop (Windows/Linux/ChromeOS 2-in-1: pointer:fine + any-pointer:coarse + hover:hover)
  let session = await launchBrowser({browserPath, extensionDir: args.extensionDir, pointerMode: 'hybrid'});
  result.modes.hybrid = session.media;
  try {
    await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: 'default', theme: 'light'}, {viewportWidth: 320});
    let m = await measurePopup(session);
    assertDesktopRow(result, m, {label: 'hybrid-320-default-light'});
    trackShot(await capture(session, args.artifactsDir, 'popup-matrix-hybrid-320-default-light.png'), 'Hybrid touch+mouse 320px default light (1 row, 26px)');

    await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: 'default', theme: 'dark'}, {viewportWidth: 300});
    m = await measurePopup(session);
    assertDesktopRow(result, m, {label: 'hybrid-300-default-dark'});
    trackShot(await capture(session, args.artifactsDir, 'popup-matrix-hybrid-300-default-dark.png'), 'Hybrid touch+mouse 300px default dark (1 row, 26px)');

    // Craft skins at 300px worst-case inner width
    for (const [skin, theme] of [['swiss-minimal', 'light'], ['cyber', 'dark'], ['editorial', 'light'], ['brutalist', 'light']]) {
      await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: skin, theme}, {viewportWidth: 300});
      m = await measurePopup(session);
      assertDesktopRow(result, m, {label: `hybrid-300-${skin}-${theme}`});
      if (skin === 'cyber' || skin === 'swiss-minimal') {
        trackShot(await capture(session, args.artifactsDir, `popup-matrix-hybrid-300-${skin}.png`), `Hybrid 300px ${skin} skin (${theme})`);
      }
    }

    // Dynamic site-rule button states via DOM state mirror (visual/layout check)
    await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: 'default', theme: 'light'}, {viewportWidth: 300});
    const dynamicStates = [
      {name: 'always-translated', b1: '始终翻译已开启', b1Cls: ['enabled'], b2: '此网站禁用', b2Cls: []},
      {name: 'paused', b1: '自动翻译已暂停', b1Cls: ['is-paused'], b2: '此网站禁用', b2Cls: [], i1Cls: ['site-rule-paused']},
      {name: 'global-auto', b1: '全局自动翻译', b1Cls: ['global-enabled'], b2: '此网站禁用', b2Cls: []},
      {name: 'site-disabled', b1: '始终翻译此网站', b1Cls: [], b2: '已禁用扩展', b2Cls: ['enabled']},
      {name: 'saving-spinner', b1: '始终翻译此网站', b1Cls: [], b2: '此网站禁用', b2Cls: [], i1Cls: ['site-rule-saving'], i2Cls: ['site-rule-saving']},
    ];
    for (const st of dynamicStates) {
      await session.page.eval(`((s) => {
        const btns = document.querySelectorAll('.site-rule-button');
        if (btns.length < 2) return;
        btns[0].className = ['site-rule-button', ...s.b1Cls].join(' ');
        btns[0].querySelector('span').textContent = s.b1;
        btns[0].querySelector('i').className = (s.i1Cls || []).join(' ');
        btns[1].className = ['site-rule-button', 'site-disable-rule-button', ...s.b2Cls].join(' ');
        btns[1].querySelector('span').textContent = s.b2;
        btns[1].querySelector('i').className = (s.i2Cls || []).join(' ');
      })(${JSON.stringify(st)})`);
      await new Promise((r) => setTimeout(r, 40));
      m = await measurePopup(session);
      assertDesktopRow(result, m, {label: `hybrid-300-state-${st.name}`});
      if (st.name === 'paused') {
        trackShot(await capture(session, args.artifactsDir, 'popup-matrix-hybrid-300-state-paused.png'), 'Hybrid 300px dynamic state: auto-translate paused');
      }
    }

    // Custom popup layouts: siteRule hidden (is-tools-only) & real popupInlineToolVisibility counts (0/1/2)
    // Note: pageFont requires an active http(s)/file tab URL, so it is hidden on a standalone popup.html tab;
    // the 3-icon worst-case 300px row is also verified separately below.
    for (const layout of [
      {label: 'tools-2-no-siterule', expectedTools: 2, toolsOnly: true, vis: {popupSiteRule: false}, inline: {highlight: true, pageFont: true, displayMode: true}},
      {label: 'tools-2', expectedTools: 2, toolsOnly: false, vis: {popupSiteRule: true}, inline: {highlight: true, pageFont: false, displayMode: true}},
      {label: 'tools-1', expectedTools: 1, toolsOnly: false, vis: {popupSiteRule: true}, inline: {highlight: false, pageFont: false, displayMode: true}},
      {label: 'tools-0', expectedTools: 0, toolsOnly: false, vis: {popupSiteRule: true}, inline: {highlight: false, pageFont: false, displayMode: false}},
    ]) {
      await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: 'default', theme: 'light', interfaceVisibility: layout.vis, popupInlineToolVisibility: layout.inline}, {viewportWidth: 300});
      m = await measurePopup(session);
      const ok = assertDesktopRow(result, m, {label: `hybrid-300-layout-${layout.label}`});
      if (ok) {
        const entry = result.cases.at(-1);
        if (m.toolButtons.length !== layout.expectedTools) {
          entry.ok = false;
          entry.failures.push(`toolButtons.length=${m.toolButtons.length}, expected ${layout.expectedTools}`);
        }
        if (m.metaIsToolsOnly !== layout.toolsOnly) {
          entry.ok = false;
          entry.failures.push(`metaIsToolsOnly=${m.metaIsToolsOnly}, expected ${layout.toolsOnly}`);
        }
      }
    }

    // 3-icon worst-case budget at 300px inner width (mirrors PopupApp.vue page-font-entry button alongside highlight + displayMode)
    await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: 'default', theme: 'light', interfaceVisibility: {popupSiteRule: true}, popupInlineToolVisibility: {highlight: true, pageFont: true, displayMode: true}}, {viewportWidth: 300});
    await session.page.eval(`(() => {
      const slot = document.querySelector('.display-mode-slot');
      if (!slot || slot.querySelector('.page-font-entry')) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'display-mode-button page-font-entry';
      btn.dataset.testid = 'page-font-entry';
      btn.innerHTML = '<span style="font-size:12px;font-weight:600">Aa</span>';
      slot.insertBefore(btn, slot.children[1] || null);
      slot.setAttribute('data-tool-count', '3');
      slot.classList.add('with-page-font');
    })()`);
    await new Promise((r) => setTimeout(r, 40));
    m = await measurePopup(session);
    assertDesktopRow(result, m, {label: 'hybrid-300-layout-tools-3-simulated-pagefont'});
    trackShot(await capture(session, args.artifactsDir, 'popup-matrix-hybrid-300-tools3.png'), 'Hybrid 300px 3 inline tools (highlight + pageFont + displayMode) strictly 1 row 26px');

    // Non-ZH locales at 380px (equal sibling heights, single .translation-meta row, zero overflow)
    for (const [locale, fileTag] of [['en-US', 'en'], ['ja-JP', 'ja'], ['ru-RU', 'ru']]) {
      await configurePopup(session, {uiLanguage: locale, interfaceSkin: 'default', theme: 'light'}, {viewportWidth: 380});
      m = await measurePopup(session);
      assertDesktopRow(result, m, {label: `hybrid-380-locale-${fileTag}`, allowWrappedButtons: true, checkHeaderCompact: true});
      trackShot(await capture(session, args.artifactsDir, `popup-matrix-locale-${fileTag}-380.png`), `Hybrid 380px locale ${locale} (equal sibling heights)`);
    }

    // Language select dropdown in hybrid mode must NOT show touch close footer or bloated options
    await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: 'default', theme: 'light'}, {viewportWidth: 320});
    await checkLanguageSelectFooter(session, false, result, 'hybrid-320-language-select-compact');
    trackShot(await capture(session, args.artifactsDir, 'popup-matrix-hybrid-lang-select.png'), 'Hybrid 320px language dropdown (compact, no touch footer)');
    recordErrors(session);
  } finally {
    await session.close();
  }

  // 2. Standard DESKTOP mouse-only
  session = await launchBrowser({browserPath, extensionDir: args.extensionDir, pointerMode: 'desktop'});
  result.modes.desktop = session.media;
  try {
    for (const [skin, width] of [['default', 320], ['default', 300], ['swiss-minimal', 300], ['cyber', 300], ['editorial', 300]]) {
      await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: skin, theme: skin === 'cyber' ? 'dark' : 'light'}, {viewportWidth: width});
      const m = await measurePopup(session);
      assertDesktopRow(result, m, {label: `desktop-${width}-${skin}`});
    }
    recordErrors(session);
  } finally {
    await session.close();
  }

  // 3. Minimum font-size clamp (12px & 14px) in HYBRID mode
  for (const minFontSize of [12, 14]) {
    session = await launchBrowser({browserPath, extensionDir: args.extensionDir, pointerMode: 'hybrid', minFontSize});
    result.modes[`hybrid-minFont${minFontSize}`] = session.media;
    try {
      for (const width of [300, 320]) {
        await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: 'default', theme: 'light'}, {viewportWidth: width});
        const m = await measurePopup(session);
        assertDesktopRow(result, m, {label: `hybrid-minFont${minFontSize}-${width}`});
        if (minFontSize === 14 && width === 300) {
          trackShot(await capture(session, args.artifactsDir, 'popup-matrix-hybrid-300-minfont14.png'), 'Hybrid 300px with Chrome minimum_font_size=14px (1 row, 26px, ellipsis)');
        }
      }
      recordErrors(session);
    } finally {
      await session.close();
    }
  }

  // 4. True TOUCH mobile/tablet (pointer: coarse + simulated Android & Safari-touch host markers)
  session = await launchBrowser({browserPath, extensionDir: args.extensionDir, pointerMode: 'touch'});
  result.modes.touch = session.media;
  try {
    await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: 'default', theme: 'light'}, {viewportWidth: 360});
    let m = await measurePopup(session);
    assertTouchLayout(result, m, {label: 'touch-coarse-360'});
    trackShot(await capture(session, args.artifactsDir, 'popup-matrix-touch-coarse-360.png'), 'True touch (pointer: coarse) 360px (46px targets)');

    await checkLanguageSelectFooter(session, true, result, 'touch-coarse-360-language-select');
    recordErrors(session);
  } finally {
    await session.close();
  }

  // 5. Desktop host markers: Android & Safari-touch (even when primary pointer reports fine, e.g. Firefox Android / iPad+mouse)
  session = await launchBrowser({browserPath, extensionDir: args.extensionDir, pointerMode: 'desktop'});
  try {
    for (const attr of ['data-fluentread-android-popup', 'data-fluentread-safari-touch-popup']) {
      await configurePopup(session, {uiLanguage: 'zh-CN', interfaceSkin: 'default', theme: 'light'}, {viewportWidth: 360, rootAttrs: {[attr]: ''}});
      const m = await measurePopup(session);
      assertTouchLayout(result, m, {label: `marker-${attr}-360`});
      if (attr === 'data-fluentread-safari-touch-popup') {
        trackShot(await capture(session, args.artifactsDir, 'popup-matrix-safari-touch-360.png'), 'Safari touch marker (iPad+mouse) 360px (46px targets)');
      }
      await checkLanguageSelectFooter(session, true, result, `marker-${attr}-language-select`);
    }
    recordErrors(session);
  } finally {
    await session.close();
  }

  result.finishedAt = new Date().toISOString();
  result.passed = result.cases.every((c) => c.ok) && result.errors.length === 0;
  result.totalCases = result.cases.length;
  result.failedCases = result.cases.filter((c) => !c.ok);

  const reportPath = path.join(args.artifactsDir, 'popup-layout-matrix-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(result, null, 2));

  if (args.reportFormat === 'json') {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[popup-layout-matrix] ${result.passed ? 'PASS' : 'FAIL'} — ${result.totalCases - result.failedCases.length}/${result.totalCases} cases passed, ${result.errors.length} runtime/console errors`);
    console.log(`[popup-layout-matrix] Report: ${reportPath}`);
    for (const c of result.failedCases) {
      console.log(`  FAIL ${c.label}: ${c.failures.join('; ')}`);
    }
    for (const err of result.errors) {
      console.log(`  ERROR ${err}`);
    }
    for (const s of result.screenshots) {
      console.log(`  SHOT ${s.path} | ${s.desc}`);
    }
  }
  if (!result.passed) process.exit(1);
}

main().catch((err) => {
  console.error(`[popup-layout-matrix] FATAL: ${err.stack || err.message}`);
  process.exit(1);
});
