/**
 * @file scripts/testing/run-safari-webkit-functional-test.mjs
 *
 * 文件职责：编排并运行基于原生 macOS WKWebView（真实 Safari WebKit2 + JSC 引擎）的 FluentRead Safari 端到端功能回归套件。
 * 主要内容：按内容哈希编译并缓存 safari-webkit-runner.swift，启动本地 127.0.0.1 HTTP 服务器托管真实构建产物 .output/safari-mv2、容器页 scripts/safari/container 与多种布局夹具页，通过 WKUserScript 注入贴近 Safari MV2 的 browser.* 运行时垫片，依次执行 Container App、Popup、全文快捷键、悬浮翻译与划词定位 5 套真实 WebKit 功能与零错误门禁测试，并输出结构化 JSON 报告与 PNG 截图证据。
 * 模块边界：本文件只负责测试编排、夹具托管与断言判定，不修改业务源码、不调用生产构建命令也不抢占桌面焦点；底层 WebKit 驱动由同目录 safari-webkit-runner.swift 承担，退出与异常路径保证回收子进程与服务器资源。
 */

import {createHash} from 'node:crypto';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {extname, join, normalize, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import readline from 'node:readline';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_DIR, '../..');
const SWIFT_SOURCE_PATH = resolve(SCRIPT_DIR, 'safari-webkit-runner.swift');

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
};

const ALL_SUITES = ['container', 'popup', 'shortcuts', 'hover', 'selection'];

// macOS virtual keyCodes (Carbon HIToolbox Events.h)
const MAC_KEYCODE = {
    a: 0,
    q: 12,
    t: 17,
    escape: 53,
    shift: 56,
    option: 58,
    control: 59,
};

function parseCliArgs(argv) {
    const args = {
        extensionDir: resolve(PROJECT_ROOT, '.output/safari-mv2'),
        containerDir: resolve(PROJECT_ROOT, 'scripts/safari/container'),
        artifactsDir: null,
        suites: [...ALL_SUITES],
        keepTemp: false,
    };

    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i];
        if (token === '--extension-dir' && argv[i + 1]) {
            args.extensionDir = resolve(argv[++i]);
        } else if (token === '--container-dir' && argv[i + 1]) {
            args.containerDir = resolve(argv[++i]);
        } else if (token === '--artifacts-dir' && argv[i + 1]) {
            args.artifactsDir = resolve(argv[++i]);
        } else if (token === '--suite' && argv[i + 1]) {
            const requested = argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
            args.suites = requested.includes('all') ? [...ALL_SUITES] : requested;
        } else if (token === '--keep-temp') {
            args.keepTemp = true;
        } else if (token === '--help' || token === '-h') {
            console.log([
                'Usage: node scripts/testing/run-safari-webkit-functional-test.mjs [options]',
                '  --extension-dir <dir>   Built Safari MV2 extension dir (default: .output/safari-mv2)',
                '  --container-dir <dir>   Safari container resources dir (default: scripts/safari/container)',
                '  --artifacts-dir <dir>   Output directory for JSON report and PNG snapshots',
                '  --suite <list>          Comma-separated suites: container,popup,shortcuts,hover,selection (default: all)',
                '  --keep-temp             Keep auto-created temporary artifacts directory on exit',
            ].join('\n'));
            process.exit(0);
        }
    }

    const unknown = args.suites.filter((suite) => !ALL_SUITES.includes(suite));
    if (unknown.length > 0) {
        throw new Error(`Unknown suite(s): ${unknown.join(', ')}. Valid: ${ALL_SUITES.join(', ')}`);
    }
    return args;
}

function ensureCompiledRunner() {
    if (process.platform !== 'darwin') {
        throw new Error('Safari WKWebView functional tests require macOS (darwin).');
    }
    const source = readFileSync(SWIFT_SOURCE_PATH, 'utf8');
    const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
    const cacheDir = join(tmpdir(), 'fluentread-safari-webkit-runner');
    const moduleCacheDir = join(cacheDir, 'swift-module-cache');
    const binaryPath = join(cacheDir, `safari-webkit-runner-${hash}`);

    mkdirSync(moduleCacheDir, {recursive: true});
    if (existsSync(binaryPath)) {
        return binaryPath;
    }

    const tempBinary = `${binaryPath}.${process.pid}.tmp`;
    execFileSync(
        'xcrun',
        [
            '--sdk', 'macosx',
            'swiftc',
            '-O',
            '-module-cache-path', moduleCacheDir,
            '-target', 'arm64-apple-macos14.0',
            SWIFT_SOURCE_PATH,
            '-o', tempBinary,
        ],
        {stdio: 'pipe'},
    );
    // Atomic-ish move into cache path
    execFileSync('mv', ['-f', tempBinary, binaryPath], {stdio: 'pipe'});
    return binaryPath;
}

class WebKitRunnerClient {
    constructor(binaryPath) {
        this.proc = spawn(binaryPath, [], {
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        this.nextId = 1;
        this.pending = new Map();
        this.stderrLines = [];
        this.closed = false;

        this.rl = readline.createInterface({input: this.proc.stdout});
        this.rl.on('line', (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let payload;
            try {
                payload = JSON.parse(trimmed);
            } catch {
                return;
            }
            const entry = this.pending.get(payload.id);
            if (!entry) return;
            this.pending.delete(payload.id);
            if (payload.ok) {
                entry.resolve(payload.result);
            } else {
                entry.reject(new Error(payload.error || 'WKWebView runner error'));
            }
        });

        this.proc.stderr.on('data', (chunk) => {
            const text = String(chunk).trim();
            if (text) this.stderrLines.push(text);
        });

        this.proc.on('exit', (code, signal) => {
            this.closed = true;
            for (const {reject} of this.pending.values()) {
                reject(new Error(`WKWebView runner exited early (code=${code}, signal=${signal})`));
            }
            this.pending.clear();
        });
    }

    send(action, params = {}, timeoutMs = 20_000) {
        if (this.closed) {
            return Promise.reject(new Error('WKWebView runner already closed'));
        }
        const id = this.nextId++;
        return new Promise((resolvePromise, rejectPromise) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                rejectPromise(new Error(`WKWebView command "${action}" timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            this.pending.set(id, {
                resolve: (value) => {
                    clearTimeout(timer);
                    resolvePromise(value);
                },
                reject: (err) => {
                    clearTimeout(timer);
                    rejectPromise(err);
                },
            });
            const line = JSON.stringify({id, action, ...params}) + '\n';
            this.proc.stdin.write(line);
        });
    }

    async close() {
        if (this.closed) return;
        try {
            await this.send('quit', {}, 2000);
        } catch {
            // ignore
        }
        try {
            this.proc.stdin.end();
        } catch {
            // ignore
        }
        await new Promise((r) => setTimeout(r, 80));
        if (!this.closed) {
            try {
                this.proc.kill('SIGKILL');
            } catch {
                // ignore
            }
        }
    }
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function waitForCondition(client, script, {timeoutMs = 6000, intervalMs = 60, args = {}} = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastValue = null;
    while (Date.now() < deadline) {
        lastValue = await client.send('eval', {script, args});
        if (lastValue) return lastValue;
        await sleep(intervalMs);
    }
    return lastValue;
}

function buildFixtureHtml(kind) {
    const commonCss = `
      * { box-sizing: border-box; }
      body {
        font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
        font-size: 16px;
        line-height: 1.65;
        color: #1d1d1f;
        background: #ffffff;
        margin: 0;
        padding: 32px 48px;
      }
      main { max-width: 780px; padding-bottom: 640px; }
      p { margin: 0 0 18px; }
      .spacer { height: 780px; background: linear-gradient(180deg, #f8f9fb, #eef1f6); border-radius: 12px; margin: 24px 0; padding: 20px; color: #666; }
    `;

    if (kind === 'article') {
        return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Safari Functional Test Article</title>
  <style>${commonCss}</style>
</head>
<body>
  <main>
    <h1 id="headline">Understanding Modern WebKit Architecture on macOS Safari</h1>
    <p id="p1">Safari on macOS uses the WebKit rendering engine and JavaScriptCore runtime to deliver fast, power-efficient web browsing across desktop and mobile devices.</p>
    <p id="p2">Web extensions running inside Safari execute content scripts in isolated worlds while sharing the page document structure and viewport coordinate system.</p>
    <p id="p3">Reliable keyboard shortcuts and bilingual paragraph translation require careful handling of macOS Option-mutated key values and focus transitions.</p>
  </main>
  <script src="/content-scripts/content.js"></script>
</body>
</html>`;
    }

    if (kind === 'hover') {
        return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Safari Hover Translation Fixture</title>
  <style>${commonCss}</style>
</head>
<body>
  <main>
    <p id="hover-p1">The first English paragraph verifies immediate hover translation when pressing the Control modifier over readable article prose.</p>
    <p id="hover-p2">The second English paragraph verifies repeated hover translation across adjacent paragraphs without stale modifier or cursor state.</p>
    <p id="hover-p3">The third English paragraph verifies continuous hover responsiveness when moving the pointer sequentially across lines of content.</p>
    <div id="shadow-hover-host"></div>
    <div class="spacer">Scrollable vertical spacer block for testing scrolled viewport hover translation.</div>
    <p id="hover-scrolled">This lower English paragraph sits below eight hundred pixels of vertical scroll to verify viewport-relative pointer hit testing.</p>
  </main>
  <script>
    const host = document.getElementById('shadow-hover-host');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>p { font-size: 16px; line-height: 1.65; margin: 0 0 18px; color: #1d1d1f; }</style><p id="shadow-p">Open shadow DOM prose allows verifying whether hover translation traverses composed shadow trees in Safari WebKit.</p>';
  </script>
  <script src="/content-scripts/content.js"></script>
</body>
</html>`;
    }

    if (kind === 'selection') {
        return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Safari Selection Translation Fixture</title>
  <style>${commonCss}</style>
</head>
<body>
  <main>
    <p id="sel-single">Quantum mechanics explains physical behavior at atomic scales with extraordinary experimental precision.</p>
    <p id="sel-multi" style="max-width: 380px;">Distributed consensus protocols ensure that multiple independent servers agree on a single ordered log of state transitions even when network partitions or unexpected machine failures occur.</p>
    <div class="spacer" style="height: 920px;">Tall scrollable region before lower selection paragraph.</div>
    <p id="sel-scrolled">Scrolled viewport selection verifies that floating trigger icons and translation cards remain strictly clamped inside the visible viewport.</p>
  </main>
  <script src="/content-scripts/content.js"></script>
</body>
</html>`;
    }

    if (kind === 'selection-offset') {
        return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Safari Offset and Transform Selection Fixture</title>
  <style>
    ${commonCss}
    body {
      position: relative;
      margin-top: 60px;
      padding: 28px 44px;
    }
    .transformed-stage {
      transform: translateX(24px);
      padding: 20px;
      border: 1px solid #e2e6ef;
      border-radius: 10px;
      background: #fafbfe;
    }
  </style>
</head>
<body>
  <main>
    <div class="transformed-stage">
      <p id="sel-offset-text">Relative body margins and CSS transform ancestors must never shift fixed selection overlays away from the user highlighted phrase.</p>
    </div>
  </main>
  <script src="/content-scripts/content.js"></script>
</body>
</html>`;
    }

    if (kind === 'selection-shadow') {
        return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Safari Shadow DOM Selection Fixture</title>
  <style>${commonCss}</style>
</head>
<body>
  <main>
    <div id="sel-shadow-host"></div>
  </main>
  <script>
    const host = document.getElementById('sel-shadow-host');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>p { font-family: -apple-system, sans-serif; font-size: 16px; line-height: 1.65; color: #1d1d1f; margin: 0; }</style><p id="sel-shadow-p">Safari composed selection ranges expose accurate bounding rectangles for text selected inside an open Shadow DOM root.</p>';
  </script>
  <script src="/content-scripts/content.js"></script>
</body>
</html>`;
    }

    return null;
}

function createLocalServer({extensionDir, containerDir}) {
    const server404s = [];
    const iconPath = resolve(PROJECT_ROOT, 'assets/brand/icon-512.png');

    const server = createServer((req, res) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = decodeURIComponent(reqUrl.pathname);

        if (pathname.startsWith('/__fixture__/')) {
            const name = pathname.slice('/__fixture__/'.length).replace(/\.html$/i, '');
            const html = buildFixtureHtml(name);
            if (!html) {
                server404s.push(pathname);
                res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
                res.end('Fixture not found');
                return;
            }
            res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
            res.end(html);
            return;
        }

        let targetPath = null;
        if (pathname === '/__container__/Resources/Main.html') {
            targetPath = join(containerDir, 'Main.html');
        } else if (pathname === '/__container__/Style.css') {
            targetPath = join(containerDir, 'Style.css');
        } else if (pathname === '/__container__/Script.js') {
            targetPath = join(containerDir, 'Script.js');
        } else if (pathname === '/__container__/Icon.png') {
            targetPath = existsSync(join(containerDir, 'Icon.png')) ? join(containerDir, 'Icon.png') : iconPath;
        } else {
            const rel = normalize(pathname).replace(/^(\.\.[/\\])+/, '').replace(/^\/+/, '');
            targetPath = join(extensionDir, rel);
            if (!targetPath.startsWith(extensionDir)) {
                res.writeHead(403);
                res.end('Forbidden');
                return;
            }
        }

        if (!targetPath || !existsSync(targetPath) || statSync(targetPath).isDirectory()) {
            server404s.push(pathname);
            res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
            res.end(`Not found: ${pathname}`);
            return;
        }

        const ext = extname(targetPath).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
            'Content-Type': mime,
            'Cache-Control': 'no-store',
        });
        res.end(readFileSync(targetPath));
    });

    return {
        server,
        server404s,
        start() {
            return new Promise((resolvePromise, rejectPromise) => {
                server.once('error', rejectPromise);
                server.listen(0, '127.0.0.1', () => {
                    const addr = server.address();
                    resolvePromise(`http://127.0.0.1:${addr.port}`);
                });
            });
        },
        close() {
            return new Promise((resolvePromise) => server.close(() => resolvePromise()));
        },
    };
}

function buildSafariWebExtensionShim({
    origin,
    manifest,
    zhMessages,
    configOverrides = {},
    permissionMode = 'all-granted',
}) {
    const baseConfig = {
        on: true,
        uiLanguage: 'zh-CN',
        uiLanguageSetupCompleted: true,
        autoTranslate: false,
        alwaysTranslateDomains: [],
        disabledExtensionDomains: [],
        translationOnlyDomains: [],
        from: 'auto',
        to: 'zh-Hans',
        excludedLanguages: [],
        excludedTags: [],
        hotkey: 'Control',
        floatingBallHotkey: 'Alt+A',
        customFloatingBallHotkey: '',
        disableFloatingBall: false,
        display: 1,
        service: 'google',
        freeTranslationOrder: [
            'microsoft',
            'bilibiliFree',
            'google',
            'volcengineFree',
            'alibabaFree',
            'youdaoFree',
            'icibaFree',
            'laraFree',
            'yandexFree',
            'myMemory',
            'so360Free',
            'itranslateFree',
            'translateComFree',
            'ponsFree',
            'wikimediaMintFree',
            'iflyrecFree',
            'glosbeFree',
            'lindatFree',
            'tartuNlpFree',
            'vivaldiFree',
            'duckDuckGoFree',
            'miraiFree',
        ],
        disabledTranslationServices: [],
        hoverTranslationService: '',
        selectionTranslationService: '',
        selectionTranslatorMode: 'bilingual',
        disableSelectionTranslator: false,
        selectionTranslatorTrigger: 'icon',
        selectionTranslatorHotkey: 'none',
        customSelectionTranslatorHotkey: '',
        selectionTranslatorDelay: 0,
        mouseHoverTranslationDelay: 0,
        useCache: true,
        animations: false,
        theme: 'light',
        count: 12,
        ...configOverrides,
    };

    return `(() => {
  const ORIGIN = ${JSON.stringify(origin)};
  const MANIFEST = ${JSON.stringify(manifest)};
  const ZH_MESSAGES = ${JSON.stringify(zhMessages)};
  const PERMISSION_MODE = ${JSON.stringify(permissionMode)};

  let configRevision = 1;
  let currentConfig = Object.assign({ __fluentConfigRevision: configRevision }, ${JSON.stringify(baseConfig)});
  const runtimeMessageListeners = new Set();
  const storageChangeListeners = new Set();
  const permissionAddedListeners = new Set();
  const permissionRemovedListeners = new Set();

  const localStore = new Map();
  const syncStore = new Map();
  const sessionStore = new Map();

    window.__webkitHarnessTranslationLog = [];
    window.__webkitHarnessRuntimeMessages = [];
    window.__webkitHarnessWarnings = [];
    const __origWarn = console.warn ? console.warn.bind(console) : null;
    console.warn = (...args) => {
      window.__webkitHarnessWarnings.push(args.map((a) => (a instanceof Error ? (a.stack || a.message) : String(a))).join(' '));
      if (__origWarn) __origWarn(...args);
    };
  window.__webkitHarnessUpdateConfig = (patch) => {
    configRevision += 1;
    currentConfig = Object.assign({}, currentConfig, patch, { __fluentConfigRevision: configRevision });
    for (const listener of Array.from(runtimeMessageListeners)) {
      try { listener({ type: 'configStorageChanged', key: 'local:config' }, { id: 'org.fluentread.local.FluentRead.Extension' }, () => {}); } catch (_) {}
    }
    return currentConfig;
  };
  window.__webkitHarnessDispatchRuntimeMessage = async (message) => {
    for (const listener of Array.from(runtimeMessageListeners)) {
      let responded = false;
      let syncValue;
      const result = await new Promise((resolvePromise) => {
        const sendResponse = (resp) => {
          if (responded) return;
          responded = true;
          resolvePromise({ handled: true, response: resp });
        };
        try {
          syncValue = listener(message, { id: 'org.fluentread.local.FluentRead.Extension', tab: { id: 1, url: location.href } }, sendResponse);
        } catch (err) {
          resolvePromise({ handled: true, error: String(err) });
          return;
        }
        if (syncValue && typeof syncValue.then === 'function') {
          syncValue.then((val) => {
            if (!responded) {
              responded = true;
              resolvePromise({ handled: true, response: val });
            }
          });
        } else if (syncValue !== true && !responded) {
          resolvePromise({ handled: false });
        }
      });
      if (result.handled) return result.response;
    }
    return undefined;
  };

  const makeStorageArea = (backing) => ({
    async get(keys) {
      if (keys == null) return Object.fromEntries(backing.entries());
      if (typeof keys === 'string') {
        return backing.has(keys) ? { [keys]: backing.get(keys) } : {};
      }
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (backing.has(k)) out[k] = backing.get(k);
        return out;
      }
      if (typeof keys === 'object') {
        const out = {};
        for (const [k, defVal] of Object.entries(keys)) {
          out[k] = backing.has(k) ? backing.get(k) : defVal;
        }
        return out;
      }
      return {};
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items || {})) {
        changes[k] = { oldValue: backing.get(k), newValue: v };
        backing.set(k, v);
      }
      for (const l of storageChangeListeners) {
        try { l(changes, 'local'); } catch (_) {}
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) backing.delete(k);
    },
    async clear() { backing.clear(); },
  });

  const translateMock = (text) => {
    const str = String(text ?? '');
    if (!str.trim()) return str;
    return '中文译文：' + str.trim();
  };

  const makeEvent = (set) => ({
    addListener(fn) { if (typeof fn === 'function') set.add(fn); },
    removeListener(fn) { set.delete(fn); },
    hasListener(fn) { return set.has(fn); },
  });

  // 非 plain prototype，使 webextension-polyfill 直接识别为原生 Safari browser 对象而非包裹回调。
  const safariBrowser = Object.create({ __isNativeSafariShim: true });

  const buildPopupViewModel = () => ({
    v: 1,
    extVersion: String(MANIFEST.version || ''),
    configRev: configRevision,
    on: currentConfig.on !== false,
    uiLanguage: String(currentConfig.uiLanguage || 'zh-CN'),
    uiLanguageSetupCompleted: Boolean(currentConfig.uiLanguageSetupCompleted),
    theme: currentConfig.theme === 'dark' || currentConfig.theme === 'light' ? currentConfig.theme : 'auto',
    interfaceSkin: String(currentConfig.interfaceSkin || 'default'),
    interfaceSkinMode: String(currentConfig.interfaceSkinMode || 'fixed'),
    interfaceFont: String(currentConfig.interfaceFont || 'system'),
    animations: currentConfig.animations !== false,
    popupModuleOrder: ['translation', 'siteRule', 'quickFeatures', 'footer'],
    popupQuickFeatureOrder: ['hover', 'selection', 'appearance', 'image', 'document'],
    popupQuickFeatureVisibility: { hover: true, selection: true, appearance: true, image: true, document: true },
    interfaceVisibility: { popupQuickFeatures: true, popupSiteRule: true, popupFooter: true },
    from: String(currentConfig.from || 'auto'),
    to: String(currentConfig.to || 'zh-Hans'),
    service: String(currentConfig.service || 'microsoft'),
    display: Number.isFinite(Number(currentConfig.display)) ? Number(currentConfig.display) : 1,
    style: Number.isFinite(Number(currentConfig.style)) ? Number(currentConfig.style) : 0,
    styleLabel: '默认样式',
    count: Number.isFinite(Number(currentConfig.count)) ? Number(currentConfig.count) : 0,
    autoTranslate: Boolean(currentConfig.autoTranslate),
    browserDefaultTranslationFont: Boolean(currentConfig.browserDefaultTranslationFont),
    translationSidepanelScope: currentConfig.translationSidepanelScope === 'window' ? 'window' : 'tab',
    alwaysTranslateDomains: Array.isArray(currentConfig.alwaysTranslateDomains) ? [...currentConfig.alwaysTranslateDomains] : [],
    disabledExtensionDomains: Array.isArray(currentConfig.disabledExtensionDomains) ? [...currentConfig.disabledExtensionDomains] : [],
    translationOnlyDomains: Array.isArray(currentConfig.translationOnlyDomains) ? [...currentConfig.translationOnlyDomains] : [],
    hotkey: String(currentConfig.hotkey || 'Control'),
    customHotkey: String(currentConfig.customHotkey || ''),
    hoverShortcutBeforeDisable: String(currentConfig.hoverShortcutBeforeDisable || 'Control'),
    floatingBallHotkey: String(currentConfig.floatingBallHotkey || 'Alt+A'),
    customFloatingBallHotkey: String(currentConfig.customFloatingBallHotkey || ''),
    sectionTranslationHotkeyEnabled: Boolean(currentConfig.sectionTranslationHotkeyEnabled),
    sectionTranslationHotkey: String(currentConfig.sectionTranslationHotkey || 'Alt+S'),
    customSectionTranslationHotkey: String(currentConfig.customSectionTranslationHotkey || ''),
    selectionTranslatorMode: currentConfig.selectionTranslatorMode === 'disabled' || currentConfig.selectionTranslatorMode === 'translation-only'
      ? currentConfig.selectionTranslatorMode
      : 'bilingual',
    selectionTranslatorModeBeforeDisable: currentConfig.selectionTranslatorModeBeforeDisable === 'translation-only'
      ? 'translation-only'
      : 'bilingual',
    disableSelectionTranslator: Boolean(currentConfig.disableSelectionTranslator),
    selectionTranslatorTrigger: String(currentConfig.selectionTranslatorTrigger || 'icon'),
    selectionTriggerLabel: '显示图标',
    disableImageTranslator: Boolean(currentConfig.disableImageTranslator),
    selectionAreaEnabled: Boolean(currentConfig.selectionAreaEnabled),
    selectionAreaHotkey: String(currentConfig.selectionAreaHotkey || 'Alt+A'),
    customSelectionAreaHotkey: String(currentConfig.customSelectionAreaHotkey || ''),
    freeTranslationOrder: Array.isArray(currentConfig.freeTranslationOrder) ? [...currentConfig.freeTranslationOrder] : [],
    assignedProviders: [String(currentConfig.service || 'microsoft')],
    serviceLabels: { [String(currentConfig.service || 'microsoft')]: String(currentConfig.service || 'microsoft'), microsoft: '微软翻译', freeTranslation: '免费翻译', google: '谷歌翻译' },
    customProviderNames: {},
    providerSummaryModel: '',
    credentialWarning: '',
    apiKeyCheckRevision: '',
    quickTranslationProfiles: [],
  });

  safariBrowser.runtime = {
    id: 'org.fluentread.local.FluentRead.Extension',
    getManifest() { return JSON.parse(JSON.stringify(MANIFEST)); },
    getURL(path) {
      const normalized = String(path || '').replace(/^\\/+/, '');
      return ORIGIN + '/' + normalized;
    },
    onMessage: makeEvent(runtimeMessageListeners),
    onInstalled: makeEvent(new Set()),
    onStartup: makeEvent(new Set()),
    async openOptionsPage() { return undefined; },
    async sendMessage(message) {
      window.__webkitHarnessRuntimeMessages.push(message);
      if (!message || typeof message !== 'object') return { success: true };

      if (message.type === 'popupStartup') {
        return { success: true, uiLanguageSetupCompleted: Boolean(currentConfig.uiLanguageSetupCompleted) };
      }
      if (message.type === 'popupBootstrap') {
        return { success: true, vm: buildPopupViewModel() };
      }
      if (message.type === 'configStorageRead') {
        if (message.key === 'local:config') {
          return { success: true, value: JSON.stringify(currentConfig) };
        }
        return { success: true, value: localStore.has(message.key) ? localStore.get(message.key) : null };
      }
      if (message.type === 'persistConfig') {
        configRevision += 1;
        currentConfig = Object.assign({}, currentConfig, message.config || {}, { __fluentConfigRevision: configRevision });
        return { success: true, revision: configRevision };
      }
      if (message.type === 'persistConfigBatch') {
        configRevision += 1;
        for (const p of message.patches || []) {
          Object.assign(currentConfig, p.config || {});
        }
        currentConfig.__fluentConfigRevision = configRevision;
        return { success: true, revision: configRevision };
      }
      if (message.type === 'incrementConfigCount') {
        currentConfig.count = (Number(currentConfig.count) || 0) + (Number(message.delta) || 1);
        return { success: true, count: currentConfig.count };
      }
      if (message.type === 'configHistoryAction') {
        return { success: true, history: { entries: [], currentIndex: -1 } };
      }
      if (message.type === 'fluentReadTranslationCancel') {
        return { success: true, cancelled: true, clientRequestId: String(message.clientRequestId || '') };
      }
      if (message.type === 'clearTranslationCache' || message.message === 'clearCache') {
        return { success: true };
      }
      if (typeof message.origin === 'string') {
        const translated = translateMock(message.origin);
        window.__webkitHarnessTranslationLog.push({ kind: 'single', origin: message.origin, translated });
        return translated;
      }
      if (Array.isArray(message.origin)) {
        const translated = message.origin.map(translateMock);
        window.__webkitHarnessTranslationLog.push({ kind: 'batch', count: message.origin.length, origins: message.origin, translated });
        return translated;
      }
      return { success: true };
    },
  };

  safariBrowser.storage = {
    local: makeStorageArea(localStore),
    sync: makeStorageArea(syncStore),
    session: makeStorageArea(sessionStore),
    onChanged: makeEvent(storageChangeListeners),
  };

  safariBrowser.i18n = {
    getUILanguage() { return 'zh-CN'; },
    getMessage(key, substitutions) {
      const entry = ZH_MESSAGES[key];
      if (!entry || typeof entry.message !== 'string') return '';
      let text = entry.message;
      if (substitutions !== undefined) {
        const list = Array.isArray(substitutions) ? substitutions : [substitutions];
        list.forEach((val, idx) => {
          text = text.replace(new RegExp('\\\\$' + (idx + 1), 'g'), String(val));
        });
      }
      return text;
    },
  };

  safariBrowser.tabs = {
    async query() {
      return [{
        id: 1,
        windowId: 1,
        active: true,
        status: 'complete',
        url: 'https://example.com/safari-functional-test',
        title: 'Example Safari Article',
      }];
    },
    async get(tabId) {
      return {
        id: tabId,
        windowId: 1,
        active: true,
        status: 'complete',
        url: 'https://example.com/safari-functional-test',
        title: 'Example Safari Article',
      };
    },
    async sendMessage(_tabId, msg) {
      if (msg?.type === 'getFullPageTranslationState') {
        return { status: 'success', isTranslated: false, documentToken: 'doc-1', toolbarStatus: { state: 'idle' } };
      }
      if (msg?.type === 'getPageTranslationFontState') {
        return { status: 'success', font: 'default' };
      }
      if (msg?.type === 'getInformationHighlightState') {
        return { status: 'success', enabled: false, active: false };
      }
      if (msg?.type === 'contextMenuTranslate') {
        return { status: 'success', action: 'translated', isTranslated: true, documentToken: 'doc-1' };
      }
      return { status: 'success' };
    },
    async create(props) { return Object.assign({ id: 2 }, props || {}); },
    onUpdated: makeEvent(new Set()),
    onRemoved: makeEvent(new Set()),
  };

  safariBrowser.permissions = {
    async contains() {
      return PERMISSION_MODE === 'all-granted';
    },
    async getAll() {
      return {
        permissions: MANIFEST.permissions || [],
        origins: PERMISSION_MODE === 'all-granted' ? (MANIFEST.optional_permissions || []) : [],
      };
    },
    async request() {
      return PERMISSION_MODE === 'all-granted';
    },
    onAdded: makeEvent(permissionAddedListeners),
    onRemoved: makeEvent(permissionRemovedListeners),
  };

  safariBrowser.windows = {
    async getCurrent() { return { id: 1, focused: true, type: 'normal' }; },
    async create(props) { return Object.assign({ id: 2 }, props || {}); },
  };

  safariBrowser.extension = {
    inIncognitoContext: false,
    getBackgroundPage() { return null; },
    getURL(path) { return safariBrowser.runtime.getURL(path); },
  };

  safariBrowser.browserAction = {
    async setPopup() {},
    async setTitle() {},
    async setBadgeText() {},
    onClicked: makeEvent(new Set()),
  };
  safariBrowser.commands = {
    onCommand: makeEvent(new Set()),
  };
  safariBrowser.contextMenus = {
    async create() {},
    async removeAll() {},
    onClicked: makeEvent(new Set()),
  };

  Object.defineProperty(globalThis, 'browser', { value: safariBrowser, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'chrome', { value: safariBrowser, configurable: true, writable: true });
})();`;
}

function assertZeroErrors(suiteResult, diagnostics, server404sSnapshot) {
    const errors = [];
    if (diagnostics.consoleErrors?.length) errors.push(`consoleErrors(${diagnostics.consoleErrors.length}): ${JSON.stringify(diagnostics.consoleErrors.slice(0, 3))}`);
    if (diagnostics.pageErrors?.length) errors.push(`pageErrors(${diagnostics.pageErrors.length}): ${JSON.stringify(diagnostics.pageErrors.slice(0, 3))}`);
    if (diagnostics.unhandledRejections?.length) errors.push(`unhandledRejections(${diagnostics.unhandledRejections.length}): ${JSON.stringify(diagnostics.unhandledRejections.slice(0, 3))}`);
    if (diagnostics.cspViolations?.length) errors.push(`cspViolations(${diagnostics.cspViolations.length}): ${JSON.stringify(diagnostics.cspViolations.slice(0, 3))}`);
    if (diagnostics.failedLoads?.length) errors.push(`failedLoads(${diagnostics.failedLoads.length}): ${JSON.stringify(diagnostics.failedLoads.slice(0, 3))}`);
    if (server404sSnapshot.length) errors.push(`server404s(${server404sSnapshot.length}): ${JSON.stringify(server404sSnapshot.slice(0, 5))}`);
    suiteResult.diagnostics = {
        consoleErrors: diagnostics.consoleErrors?.length || 0,
        pageErrors: diagnostics.pageErrors?.length || 0,
        unhandledRejections: diagnostics.unhandledRejections?.length || 0,
        cspViolations: diagnostics.cspViolations?.length || 0,
        failedLoads: diagnostics.failedLoads?.length || 0,
        server404s: server404sSnapshot.length,
    };
    if (errors.length > 0) {
        suiteResult.failures.push(`Zero-error gate violated: ${errors.join(' | ')}`);
    }
}

function findForbiddenSafariBundleAssets(rootDir) {
    const matches = [];
    const forbiddenRe = /(?:^|\/)approve\.jpg$|wechat-contact/iu;
    const walk = (dir, relPrefix = '') => {
        if (!existsSync(dir)) return;
        for (const entry of readdirSync(dir, {withFileTypes: true})) {
            const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full, rel);
            } else if (forbiddenRe.test(rel)) {
                matches.push(rel);
            }
        }
    };
    walk(rootDir);
    return matches;
}

const SPONSOR_UI_CHECK_SCRIPT = `(() => {
  const forbiddenSelectors = [
    '.donation-button',
    '.donation-overlay',
    '.donation-card',
    '.about-wechat-contact',
    '.about-qr-dialog',
    'a[href*="ko-fi" i]',
    'a[href*="afdian" i]',
    'a[href*="buymeacoffee" i]',
    'a[href*="paypal" i]',
    'img[src*="approve.jpg" i]',
    'img[src*="wechat-contact" i]',
  ];
  const matchedSelectors = [];
  for (const sel of forbiddenSelectors) {
    if (document.querySelector(sel)) matchedSelectors.push(sel);
  }
  const keywordRe = /赞助|赞赏|打赏|捐赠|喝咖啡|微信交流|添加作者微信|wechat-contact|请在\\s*Chrome\\s*中使用|回到\\s*Chrome\\s*后|\\bsponsor\\b|\\bdonat(?:e|ion)\\b|ko-fi|afdian|buymeacoffee|paypal/iu;
  const visibleText = (document.body?.innerText || '').trim();
  const textMatch = visibleText.match(keywordRe)?.[0] || null;
  const labeledMatches = [];
  for (const el of Array.from(document.querySelectorAll('button, a, [role="button"]'))) {
    const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].filter(Boolean).join(' ');
    const hit = label.match(keywordRe);
    if (hit) labeledMatches.push(hit[0]);
  }
  return {
    clean: matchedSelectors.length === 0 && !textMatch && labeledMatches.length === 0,
    matchedSelectors,
    textMatch,
    labeledMatches,
  };
})()`;

async function runContainerSuite({client, origin, artifactsDir, server404s}) {
    const result = {suite: 'container', passed: false, checks: [], failures: [], snapshots: []};
    const start404Count = server404s.length;

    const matrix = [
        {width: 440, height: 420, appearance: 'light', states: ['disabled', 'enabled', 'unregistered']},
        {width: 440, height: 420, appearance: 'dark', states: ['disabled', 'enabled']},
        {width: 420, height: 380, appearance: 'light', states: ['disabled', 'enabled']},
    ];

    for (const combo of matrix) {
        await client.send('configure', {
            width: combo.width,
            height: combo.height,
            appearance: combo.appearance,
            userScripts: [],
            clearDiagnostics: false,
        });
        await client.send('load', {url: `${origin}/__container__/Resources/Main.html`});
        await waitForCondition(client, 'return typeof window.show === "function";', {timeoutMs: 4000});

        for (const state of combo.states) {
            const isUnsigned = state === 'unregistered';
            const enabledArg = state === 'enabled' ? true : (state === 'disabled' ? false : null);
            await client.send('eval', {
                script: `
                  window.show('mac', 'zh-Hans', true, enabledArg, '0.0.44', {
                    state,
                    signingMode: isUnsigned ? 'local-unsigned' : 'signed',
                    inHiddenPath: isUnsigned,
                  });
                  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                  return true;
                `,
                args: {state, isUnsigned, enabledArg},
            });

            const metrics = await client.send('eval', {
                script: `
                  const hero = document.querySelector('.hero');
                  const openSettings = document.getElementById('open-settings');
                  const openSafari = document.getElementById('open-safari');
                  const primaryBtn = document.querySelector('.actions .btn-primary:not([hidden])');
                  const pill = document.getElementById('status-pill');
                  const versionEl = document.getElementById('app-version');
                  const visibleEls = Array.from(document.querySelectorAll('.shell > *')).filter((el) => {
                    if (el.hidden) return false;
                    const cs = getComputedStyle(el);
                    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number.parseFloat(cs.opacity) > 0;
                  });
                  let maxBottom = 0;
                  for (const el of visibleEls) {
                    const r = el.getBoundingClientRect();
                    if (r.height > 0 && r.bottom > maxBottom) maxBottom = r.bottom;
                  }
                  return {
                    innerWidth: window.innerWidth,
                    innerHeight: window.innerHeight,
                    scrollWidth: document.documentElement.scrollWidth,
                    scrollHeight: document.documentElement.scrollHeight,
                    bottomMargin: window.innerHeight - maxBottom,
                    heroY: hero ? hero.getBoundingClientRect().y : null,
                    primaryY: primaryBtn ? primaryBtn.getBoundingClientRect().y : null,
                    primaryId: primaryBtn ? primaryBtn.id : null,
                    pillState: pill ? pill.getAttribute('data-state') : null,
                    versionText: versionEl ? versionEl.textContent.trim() : '',
                    openSettingsVisible: Boolean(openSettings && !openSettings.hidden),
                    openSafariVisible: Boolean(openSafari && !openSafari.hidden),
                  };
                `,
            });

            const tag = `${combo.width}x${combo.height}-${combo.appearance}-${state}`;
            const expectedPill = isUnsigned ? 'local-preview' : state;
            if (metrics.pillState !== expectedPill) {
                result.failures.push(`[${tag}] Expected status pill data-state="${expectedPill}", got "${metrics.pillState}"`);
            }
            if (metrics.versionText !== 'v0.0.44') {
                result.failures.push(`[${tag}] Expected version badge "v0.0.44", got "${metrics.versionText}"`);
            }
            const hasNoScrollbar = metrics.scrollHeight <= metrics.innerHeight + 1 && metrics.scrollWidth <= metrics.innerWidth + 1;
            if (!hasNoScrollbar) {
                result.failures.push(`[${tag}] Scrollbar overflow detected: scroll=${metrics.scrollWidth}x${metrics.scrollHeight}, viewport=${metrics.innerWidth}x${metrics.innerHeight}`);
            }
            if (metrics.bottomMargin < 16) {
                result.failures.push(`[${tag}] Bottom margin too tight: ${metrics.bottomMargin.toFixed(1)}px (< 16px)`);
            }

            if (
                (combo.width === 440 && combo.appearance === 'light')
                || (combo.width === 440 && combo.appearance === 'dark' && state === 'disabled')
                || (combo.width === 420 && state === 'disabled')
            ) {
                const snapPath = join(artifactsDir, `container-${tag}.png`);
                await client.send('snapshot', {path: snapPath});
                result.snapshots.push(snapPath);
            }

            // Click-stability gate: clicking #open-settings + settingsFailed(true/false) must produce ZERO vertical layout shift on Hero & Primary CTA.
            if (metrics.openSettingsVisible) {
                await client.send('eval', {
                    script: `
                      const btn = document.getElementById('open-settings');
                      btn.click();
                      window.settingsFailed(true);
                      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    `,
                });
                const afterFallback = await client.send('eval', {
                    script: `
                      const hero = document.querySelector('.hero');
                      const primaryBtn = document.querySelector('.actions .btn-primary:not([hidden])');
                      const statusEl = document.getElementById('status');
                      return {
                        heroY: hero ? hero.getBoundingClientRect().y : null,
                        primaryY: primaryBtn ? primaryBtn.getBoundingClientRect().y : null,
                        statusVisible: statusEl ? statusEl.getAttribute('data-visible') : null,
                        scrollHeight: document.documentElement.scrollHeight,
                      };
                    `,
                });
                const heroDelta = Math.abs((metrics.heroY ?? 0) - (afterFallback.heroY ?? 0));
                const primaryDelta = Math.abs((metrics.primaryY ?? 0) - (afterFallback.primaryY ?? 0));
                if (heroDelta !== 0 || primaryDelta !== 0) {
                    result.failures.push(`[${tag}] Click-stability gate FAILED after settingsFailed(true): heroDelta=${heroDelta}px, primaryDelta=${primaryDelta}px (expected 0)`);
                }
                if (afterFallback.scrollHeight > combo.height + 1) {
                    result.failures.push(`[${tag}] Post-click overflow detected: scrollHeight=${afterFallback.scrollHeight} > ${combo.height}`);
                }

                await client.send('eval', {
                    script: `
                      window.settingsFailed(false);
                      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    `,
                });
                const afterError = await client.send('eval', {
                    script: `
                      const hero = document.querySelector('.hero');
                      const primaryBtn = document.querySelector('.actions .btn-primary:not([hidden])');
                      return {
                        heroY: hero ? hero.getBoundingClientRect().y : null,
                        primaryY: primaryBtn ? primaryBtn.getBoundingClientRect().y : null,
                      };
                    `,
                });
                const heroErrDelta = Math.abs((metrics.heroY ?? 0) - (afterError.heroY ?? 0));
                const primaryErrDelta = Math.abs((metrics.primaryY ?? 0) - (afterError.primaryY ?? 0));
                if (heroErrDelta !== 0 || primaryErrDelta !== 0) {
                    result.failures.push(`[${tag}] Click-stability gate FAILED after settingsFailed(false): heroDelta=${heroErrDelta}px, primaryDelta=${primaryErrDelta}px`);
                }
            }

            const sponsorCheck = await client.send('eval', {script: `return ${SPONSOR_UI_CHECK_SCRIPT};`});
            if (!sponsorCheck.clean) {
                result.failures.push(`[${tag}] Sponsor/donation UI leaked into Safari container App: ${JSON.stringify(sponsorCheck)}`);
            }

            result.checks.push({
                tag,
                bottomMargin: Number(metrics.bottomMargin.toFixed(1)),
                noScrollbar: hasNoScrollbar,
                noSponsorUi: Boolean(sponsorCheck.clean),
                heroY: metrics.heroY,
                primaryY: metrics.primaryY,
            });
        }
    }

    const diagnostics = await client.send('getDiagnostics', {clear: true});
    if (!diagnostics.containerMessages?.includes('open-settings')) {
        result.failures.push('Container bridge did not receive open-settings action message');
    }
    assertZeroErrors(result, diagnostics, server404s.slice(start404Count));
    result.passed = result.failures.length === 0;
    return result;
}

async function runPopupSuite({client, origin, extensionDir, artifactsDir, manifest, zhMessages, server404s}) {
    const result = {suite: 'popup', passed: false, checks: [], failures: [], snapshots: []};
    const start404Count = server404s.length;

    const forbiddenAssets = findForbiddenSafariBundleAssets(extensionDir);
    if (forbiddenAssets.length > 0) {
        result.failures.push(`[popup:bundle-assets] Forbidden App Store asset(s) found in ${extensionDir}: ${JSON.stringify(forbiddenAssets)}`);
    }
    result.checks.push({
        case: 'bundle-assets',
        noForbiddenBundleAssets: forbiddenAssets.length === 0,
        forbiddenAssets,
    });

    // Subcase A: all-granted (22/22 routes) -> pink .translate-button, NO redundant notice, NO autofocus caret
    const grantedShim = buildSafariWebExtensionShim({
        origin,
        manifest,
        zhMessages,
        configOverrides: {service: 'freeTranslation'},
        permissionMode: 'all-granted',
    });
    await client.send('configure', {
        width: 380,
        height: 600,
        appearance: 'light',
        userScripts: [{source: grantedShim, injectionTime: 'start', mainFrameOnly: true}],
        clearDiagnostics: true,
    });
    await client.send('load', {url: `${origin}/popup.html`});
    const readyA = await waitForCondition(
        client,
        `const shell = document.querySelector('.popup-shell[data-config-ready="true"]');
         const btn = document.querySelector('.translate-button');
         return Boolean(shell && btn && btn.getBoundingClientRect().height > 10);`,
        {timeoutMs: 8000},
    );
    if (!readyA) {
        result.failures.push('[popup:all-granted] Popup failed to hydrate (.popup-shell[data-config-ready="true"] or .translate-button missing)');
    } else {
        await sleep(250);
        const inspectA = await client.send('eval', {
            script: `
              const btn = document.querySelector('.translate-button');
              const cs = getComputedStyle(btn);
              const rect = btn.getBoundingClientRect();
              const freePoolNote = document.querySelector('[data-testid="safari-free-pool"]');
              const active = document.activeElement;
              return {
                appearance: cs.appearance || cs.webkitAppearance || '',
                webkitAppearance: cs.webkitAppearance || '',
                backgroundColor: cs.backgroundColor,
                backgroundImage: cs.backgroundImage,
                color: cs.color,
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                freePoolNoticePresent: Boolean(freePoolNote),
                freePoolNoticeText: freePoolNote ? freePoolNote.textContent.trim() : '',
                activeTag: active ? active.tagName : null,
                activeClass: active ? String(active.className || '') : '',
                isSelectInputFocused: Boolean(active && active.classList && active.classList.contains('el-select__input')),
              };
            `,
        });

        const snapGranted = join(artifactsDir, 'popup-380x600-light-granted.png');
        const snapRes = await client.send('snapshot', {
            path: snapGranted,
            sampleRect: {
                x: inspectA.rect.x + 6,
                y: inspectA.rect.y + 6,
                width: Math.max(8, inspectA.rect.width - 12),
                height: Math.max(8, inspectA.rect.height - 12),
            },
        });
        result.snapshots.push(snapGranted);

        const appearanceOk = inspectA.appearance === 'none' || inspectA.webkitAppearance === 'none';
        if (!appearanceOk) {
            result.failures.push(`[popup:all-granted] .translate-button computed appearance is "${inspectA.appearance}" / webkitAppearance "${inspectA.webkitAppearance}" (expected "none")`);
        }

        const sample = snapRes.sample || {};
        // Pink FluentRead primary CTA (#e25285 / rose gradient) has strong red channel > green channel and non-white pixels.
        const isPinkFill = sample.avgR > 160 && (sample.avgR - sample.avgG) > 25 && sample.nonWhiteRatio > 0.55;
        if (!isPinkFill) {
            result.failures.push(`[popup:all-granted] .translate-button PNG pixel sample looks non-pink/white: avgRGB=(${sample.avgR},${sample.avgG},${sample.avgB}), nonWhiteRatio=${Number(sample.nonWhiteRatio || 0).toFixed(2)}`);
        }
        if (inspectA.freePoolNoticePresent) {
            result.failures.push(`[popup:all-granted] Redundant Safari free-pool notice shown when all routes granted: "${inspectA.freePoolNoticeText}"`);
        }
        if (inspectA.isSelectInputFocused) {
            result.failures.push(`[popup:all-granted] Unexpected initial autofocus on .el-select__input`);
        }
        const sponsorCheckA = await client.send('eval', {script: `return ${SPONSOR_UI_CHECK_SCRIPT};`});
        if (!sponsorCheckA.clean) {
            result.failures.push(`[popup:all-granted] App Store 3.1.1 gate FAILED — sponsor/donation UI found in Safari popup: ${JSON.stringify(sponsorCheckA)}`);
        }
        result.checks.push({
            case: 'all-granted',
            appearance: inspectA.webkitAppearance || inspectA.appearance,
            sampleRGB: [sample.avgR, sample.avgG, sample.avgB],
            nonWhiteRatio: Number((sample.nonWhiteRatio || 0).toFixed(2)),
            freePoolNoticePresent: inspectA.freePoolNoticePresent,
            isSelectInputFocused: inspectA.isSelectInputFocused,
            noSponsorUi: Boolean(sponsorCheckA.clean),
        });
    }

    const diagA = await client.send('getDiagnostics', {clear: true});

    // Subcase B: none-granted (0/22 routes) -> Safari free-pool notice MUST appear
    const ungrantedShim = buildSafariWebExtensionShim({
        origin,
        manifest,
        zhMessages,
        configOverrides: {service: 'freeTranslation'},
        permissionMode: 'none-granted',
    });
    await client.send('configure', {
        width: 380,
        height: 600,
        appearance: 'light',
        userScripts: [{source: ungrantedShim, injectionTime: 'start', mainFrameOnly: true}],
        clearDiagnostics: false,
    });
    await client.send('load', {url: `${origin}/popup.html`});
    const readyB = await waitForCondition(
        client,
        `return Boolean(document.querySelector('[data-testid="safari-free-pool"]'));`,
        {timeoutMs: 6000},
    );
    const snapUngranted = join(artifactsDir, 'popup-380x600-light-ungranted.png');
    await client.send('snapshot', {path: snapUngranted});
    result.snapshots.push(snapUngranted);
    if (!readyB) {
        result.failures.push('[popup:none-granted] Expected [data-testid="safari-free-pool"] notice when 0 routes are granted, but it did not render');
    } else {
        const noticeText = await client.send('eval', {
            script: `return document.querySelector('[data-testid="safari-free-pool"]')?.textContent?.trim() || '';`,
        });
        const sponsorCheckB = await client.send('eval', {script: `return ${SPONSOR_UI_CHECK_SCRIPT};`});
        if (!sponsorCheckB.clean) {
            result.failures.push(`[popup:none-granted] App Store 3.1.1 gate FAILED — sponsor/donation UI found in Safari popup: ${JSON.stringify(sponsorCheckB)}`);
        }
        result.checks.push({case: 'none-granted', freePoolNoticePresent: true, noticeText, noSponsorUi: Boolean(sponsorCheckB.clean)});
    }

    const diagB = await client.send('getDiagnostics', {clear: true});
    const mergedDiag = {
        consoleErrors: [...(diagA.consoleErrors || []), ...(diagB.consoleErrors || [])],
        pageErrors: [...(diagA.pageErrors || []), ...(diagB.pageErrors || [])],
        unhandledRejections: [...(diagA.unhandledRejections || []), ...(diagB.unhandledRejections || [])],
        cspViolations: [...(diagA.cspViolations || []), ...(diagB.cspViolations || [])],
        failedLoads: [...(diagA.failedLoads || []), ...(diagB.failedLoads || [])],
    };
    assertZeroErrors(result, mergedDiag, server404s.slice(start404Count));
    result.passed = result.failures.length === 0;
    return result;
}

async function waitForContentScriptReady(client) {
    return waitForCondition(
        client,
        `const res = await window.__webkitHarnessDispatchRuntimeMessage({ type: 'getFullPageTranslationState' });
         return Boolean(res && res.status === 'success');`,
        {timeoutMs: 8000, intervalMs: 100},
    );
}

async function pressMacOptionCombo(client, {keyCode, characters, charactersIgnoringModifiers}) {
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.option, modifiers: ['option']});
    await client.send('dispatchKey', {
        type: 'keyDown',
        keyCode,
        characters,
        charactersIgnoringModifiers,
        modifiers: ['option'],
    });
    await client.send('dispatchKey', {
        type: 'keyUp',
        keyCode,
        characters,
        charactersIgnoringModifiers,
        modifiers: ['option'],
    });
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.option, modifiers: []});
}

async function runShortcutsSuite({client, origin, artifactsDir, manifest, zhMessages, server404s}) {
    const result = {suite: 'shortcuts', passed: false, checks: [], failures: [], snapshots: []};
    const start404Count = server404s.length;

    const shim = buildSafariWebExtensionShim({
        origin,
        manifest,
        zhMessages,
        configOverrides: {floatingBallHotkey: 'Alt+A', hotkey: 'Control'},
    });
    await client.send('configure', {
        width: 1100,
        height: 800,
        appearance: 'light',
        userScripts: [{source: shim, injectionTime: 'start', mainFrameOnly: true}],
        clearDiagnostics: true,
    });
    await client.send('load', {url: `${origin}/__fixture__/article.html`});
    const booted = await waitForContentScriptReady(client);
    if (!booted) {
        result.failures.push('Content script failed to boot and respond to getFullPageTranslationState');
        const diag = await client.send('getDiagnostics', {clear: true});
        assertZeroErrors(result, diag, server404s.slice(start404Count));
        return result;
    }

    const getState = async () => client.send('eval', {
        script: `
          const state = await window.__webkitHarnessDispatchRuntimeMessage({ type: 'getFullPageTranslationState' });
          const text = document.body.innerText || '';
          return {
            isTranslated: Boolean(state?.isTranslated),
            hasChineseTranslation: text.includes('中文译文：'),
            translationCalls: window.__webkitHarnessTranslationLog.length,
          };
        `,
    });

    // 1. macOS Option+A (characters: 'å', keyCode: 0) -> translate, then toggle restore
    await pressMacOptionCombo(client, {keyCode: MAC_KEYCODE.a, characters: 'å', charactersIgnoringModifiers: 'a'});
    const optATranslated = await waitForCondition(
        client,
        `const s = await window.__webkitHarnessDispatchRuntimeMessage({ type: 'getFullPageTranslationState' });
         return Boolean(s?.isTranslated && (document.body.innerText || '').includes('中文译文：'));`,
        {timeoutMs: 4000},
    );
    if (!optATranslated) {
        result.failures.push('Option+A (macOS e.key="å") failed to trigger full-page translation');
    } else {
        const snapPath = join(artifactsDir, 'shortcuts-fullpage-translated.png');
        await client.send('snapshot', {path: snapPath});
        result.snapshots.push(snapPath);
    }

    await pressMacOptionCombo(client, {keyCode: MAC_KEYCODE.a, characters: 'å', charactersIgnoringModifiers: 'a'});
    const optARestored = await waitForCondition(
        client,
        `const s = await window.__webkitHarnessDispatchRuntimeMessage({ type: 'getFullPageTranslationState' });
         return Boolean(s && s.isTranslated === false && !(document.body.innerText || '').includes('中文译文：'));`,
        {timeoutMs: 4000},
    );
    if (!optARestored) {
        result.failures.push('Option+A second press failed to restore original content');
    }
    result.checks.push({case: 'Option+A (å) translate & restore', translated: Boolean(optATranslated), restored: Boolean(optARestored)});

    // 2. macOS Option+T (characters: '†') & Option+Q (characters: 'œ')
    for (const [label, hotkey, keyCode, mutated, base] of [
        ['Option+T (†)', 'Alt+T', MAC_KEYCODE.t, '†', 't'],
        ['Option+Q (œ)', 'Alt+Q', MAC_KEYCODE.q, 'œ', 'q'],
    ]) {
        await client.send('eval', {script: `window.__webkitHarnessUpdateConfig({ floatingBallHotkey: hk });`, args: {hk: hotkey}});
        await sleep(120);
        await pressMacOptionCombo(client, {keyCode, characters: mutated, charactersIgnoringModifiers: base});
        const on = await waitForCondition(
            client,
            `const s = await window.__webkitHarnessDispatchRuntimeMessage({ type: 'getFullPageTranslationState' }); return Boolean(s?.isTranslated);`,
            {timeoutMs: 3500},
        );
        if (!on) result.failures.push(`${label} failed to trigger full-page translation`);
        await pressMacOptionCombo(client, {keyCode, characters: mutated, charactersIgnoringModifiers: base});
        const off = await waitForCondition(
            client,
            `const s = await window.__webkitHarnessDispatchRuntimeMessage({ type: 'getFullPageTranslationState' }); return Boolean(s && s.isTranslated === false);`,
            {timeoutMs: 3500},
        );
        if (!off) result.failures.push(`${label} failed to restore`);
        result.checks.push({case: label, translated: Boolean(on), restored: Boolean(off)});
    }

    // 3. Control+Shift+T combo
    await client.send('eval', {script: `window.__webkitHarnessUpdateConfig({ floatingBallHotkey: 'Ctrl+Shift+T' });`});
    await sleep(120);
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.control, modifiers: ['control']});
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.shift, modifiers: ['control', 'shift']});
    await client.send('dispatchKey', {type: 'keyDown', keyCode: MAC_KEYCODE.t, characters: 'T', charactersIgnoringModifiers: 'T', modifiers: ['control', 'shift']});
    await client.send('dispatchKey', {type: 'keyUp', keyCode: MAC_KEYCODE.t, characters: 'T', charactersIgnoringModifiers: 'T', modifiers: ['control', 'shift']});
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.shift, modifiers: ['control']});
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.control, modifiers: []});
    const ctrlShiftOn = await waitForCondition(
        client,
        `const s = await window.__webkitHarnessDispatchRuntimeMessage({ type: 'getFullPageTranslationState' }); return Boolean(s?.isTranslated);`,
        {timeoutMs: 3500},
    );
    if (!ctrlShiftOn) result.failures.push('Control+Shift+T failed to trigger full-page translation');
    await client.send('eval', {script: `await window.__webkitHarnessDispatchRuntimeMessage({ type: 'contextMenuTranslate', action: 'restore' });`});
    await sleep(150);
    result.checks.push({case: 'Control+Shift+T', translated: Boolean(ctrlShiftOn)});

    // 4. Mid-chord window.blur recovery
    await client.send('eval', {script: `window.__webkitHarnessUpdateConfig({ floatingBallHotkey: 'Alt+A' });`});
    await sleep(120);
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.option, modifiers: ['option']});
    await client.send('eval', {script: `window.dispatchEvent(new Event('blur'));`});
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.option, modifiers: []});
    await sleep(80);
    await pressMacOptionCombo(client, {keyCode: MAC_KEYCODE.a, characters: 'å', charactersIgnoringModifiers: 'a'});
    const afterBlur = await waitForCondition(
        client,
        `const s = await window.__webkitHarnessDispatchRuntimeMessage({ type: 'getFullPageTranslationState' }); return Boolean(s?.isTranslated);`,
        {timeoutMs: 3500},
    );
    if (!afterBlur) result.failures.push('Mid-chord window.blur recovery failed: Option+A stuck after blur');
    await client.send('eval', {script: `await window.__webkitHarnessDispatchRuntimeMessage({ type: 'contextMenuTranslate', action: 'restore' });`});
    await sleep(150);
    result.checks.push({case: 'mid-chord window.blur recovery', recovered: Boolean(afterBlur)});

    // 5. toggle-page-translation command message (contextMenuTranslate fullPage -> restore)
    const cmdStart = await client.send('eval', {
        script: `return await window.__webkitHarnessDispatchRuntimeMessage({ type: 'contextMenuTranslate', action: 'fullPage' });`,
    });
    const cmdTranslated = await waitForCondition(
        client,
        `return (document.body.innerText || '').includes('中文译文：');`,
        {timeoutMs: 3500},
    );
    const cmdRestore = await client.send('eval', {
        script: `return await window.__webkitHarnessDispatchRuntimeMessage({ type: 'contextMenuTranslate', action: 'restore' });`,
    });
    const finalState = await getState();
    if (cmdStart?.status !== 'success' || !cmdTranslated || cmdRestore?.status !== 'success' || finalState.isTranslated) {
        result.failures.push(`toggle-page-translation command flow failed: start=${JSON.stringify(cmdStart)}, translated=${cmdTranslated}, restore=${JSON.stringify(cmdRestore)}`);
    }
    result.checks.push({case: 'toggle-page-translation command flow', start: cmdStart?.status, restore: cmdRestore?.status});

    const diag = await client.send('getDiagnostics', {clear: true});
    assertZeroErrors(result, diag, server404s.slice(start404Count));
    result.passed = result.failures.length === 0;
    return result;
}

async function triggerControlHoverAt(client, x, y) {
    await client.send('dispatchMouse', {type: 'move', x, y});
    await sleep(50);
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.control, modifiers: ['control']});
    await sleep(40);
    await client.send('dispatchKey', {type: 'flagsChanged', keyCode: MAC_KEYCODE.control, modifiers: []});
}

async function runHoverSuite({client, origin, artifactsDir, manifest, zhMessages, server404s}) {
    const result = {suite: 'hover', passed: false, checks: [], failures: [], snapshots: []};
    const start404Count = server404s.length;

    const shim = buildSafariWebExtensionShim({
        origin,
        manifest,
        zhMessages,
        configOverrides: {hotkey: 'Control', mouseHoverTranslationDelay: 0},
    });
    await client.send('configure', {
        width: 1100,
        height: 800,
        appearance: 'light',
        userScripts: [{source: shim, injectionTime: 'start', mainFrameOnly: true}],
        clearDiagnostics: true,
    });
    await client.send('load', {url: `${origin}/__fixture__/hover.html`});
    const booted = await waitForContentScriptReady(client);
    if (!booted) {
        result.failures.push('Content script failed to boot for hover suite');
        const diag = await client.send('getDiagnostics', {clear: true});
        assertZeroErrors(result, diag, server404s.slice(start404Count));
        return result;
    }

    // 1 & 2. Repeated hover across paragraphs #hover-p1, #hover-p2, #hover-p3
    for (const id of ['hover-p1', 'hover-p2', 'hover-p3']) {
        const pt = await client.send('eval', {
            script: `const r = document.getElementById(id).getBoundingClientRect(); return { x: r.left + 80, y: r.top + r.height / 2 };`,
            args: {id},
        });
        await triggerControlHoverAt(client, pt.x, pt.y);
        const translated = await waitForCondition(
            client,
            `const el = document.getElementById(id); return Boolean(el && (el.innerText || '').includes('中文译文：'));`,
            {timeoutMs: 3500, args: {id}},
        );
        if (!translated) {
            result.failures.push(`Hover translation failed on #${id} at (${Math.round(pt.x)}, ${Math.round(pt.y)})`);
        }
        result.checks.push({target: `#${id}`, translated: Boolean(translated)});
    }

    // 3. Open Shadow DOM paragraph hover
    const shadowPt = await client.send('eval', {
        script: `
          const p = document.getElementById('shadow-hover-host').shadowRoot.getElementById('shadow-p');
          const r = p.getBoundingClientRect();
          return { x: r.left + 80, y: r.top + r.height / 2 };
        `,
    });
    await triggerControlHoverAt(client, shadowPt.x, shadowPt.y);
    const shadowTranslated = await waitForCondition(
        client,
        `const p = document.getElementById('shadow-hover-host').shadowRoot.getElementById('shadow-p');
         return Boolean(p && (p.innerText || '').includes('中文译文：'));`,
        {timeoutMs: 3500},
    );
    if (!shadowTranslated) {
        result.failures.push('Hover translation failed inside open Shadow DOM (#shadow-p)');
    }
    result.checks.push({target: 'open-shadow-dom #shadow-p', translated: Boolean(shadowTranslated)});

    // 4. Scrolled page (scrollY = 800) hover
    const scrolledPt = await client.send('eval', {
        script: `
          window.scrollTo(0, 800);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const r = document.getElementById('hover-scrolled').getBoundingClientRect();
          return { scrollY: window.scrollY, x: r.left + 80, y: r.top + r.height / 2 };
        `,
    });
    await triggerControlHoverAt(client, scrolledPt.x, scrolledPt.y);
    const scrolledTranslated = await waitForCondition(
        client,
        `const el = document.getElementById('hover-scrolled'); return Boolean(el && (el.innerText || '').includes('中文译文：'));`,
        {timeoutMs: 3500},
    );
    if (!scrolledTranslated) {
        result.failures.push(`Scrolled hover translation failed at scrollY=${scrolledPt.scrollY} (${Math.round(scrolledPt.x)}, ${Math.round(scrolledPt.y)})`);
    }
    const snapPath = join(artifactsDir, 'hover-scrolled-translated.png');
    await client.send('snapshot', {path: snapPath});
    result.snapshots.push(snapPath);
    result.checks.push({target: '#hover-scrolled', scrollY: scrolledPt.scrollY, translated: Boolean(scrolledTranslated)});

    const diag = await client.send('getDiagnostics', {clear: true});
    assertZeroErrors(result, diag, server404s.slice(start404Count));
    result.passed = result.failures.length === 0;
    return result;
}

async function dragSelectRange(client, startPt, endPt) {
    await client.send('dispatchMouse', {type: 'move', x: startPt.x, y: startPt.y});
    await client.send('dispatchMouse', {type: 'down', x: startPt.x, y: startPt.y, clickCount: 1});
    const steps = 6;
    for (let i = 1; i <= steps; i += 1) {
        const x = startPt.x + ((endPt.x - startPt.x) * i) / steps;
        const y = startPt.y + ((endPt.y - startPt.y) * i) / steps;
        await client.send('dispatchMouse', {type: 'drag', x, y, clickCount: 1});
        await sleep(12);
    }
    await client.send('dispatchMouse', {type: 'up', x: endPt.x, y: endPt.y, clickCount: 1});
}

async function inspectSelectionOverlay(client) {
    return client.send('eval', {
        script: `
          const host = document.getElementById('fluent-read-selection-translator-container');
          const root = window.__webkitHarnessGetShadowRoot(host);
          if (!host || !root) return { mounted: false };
          const indicator = root.querySelector('.fr-selection-indicator');
          const tooltip = root.querySelector('.fr-translation-tooltip');
          const styleNodes = root.querySelectorAll('style, link[rel="stylesheet"]');
          const cssLoaded = styleNodes.length > 0 || (root.adoptedStyleSheets && root.adoptedStyleSheets.length > 0);
          const toBox = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return {
              x: r.x, y: r.y, left: r.left, top: r.top, right: r.right, bottom: r.bottom,
              width: r.width, height: r.height,
              position: cs.position,
              visibility: cs.visibility,
              display: cs.display,
              backgroundColor: cs.backgroundColor,
            };
          };
          return {
            mounted: true,
            cssLoaded,
            indicator: toBox(indicator),
            tooltip: toBox(tooltip),
            tooltipText: tooltip ? (tooltip.textContent || '').trim() : '',
            viewport: { width: window.innerWidth, height: window.innerHeight, scrollY: window.scrollY },
          };
        `,
    });
}

function validateOverlayGeometry({caseName, selectionRect, indicator, tooltip, viewport, failures}) {
    if (!indicator || indicator.width <= 0 || indicator.height <= 0) {
        failures.push(`[${caseName}] Selection trigger indicator did not render`);
        return;
    }
    const atOrigin = Math.abs(indicator.left) < 1 && Math.abs(indicator.top) < 1;
    if (atOrigin) {
        failures.push(`[${caseName}] Selection indicator rendered at invalid (0,0) origin`);
    }
    if (indicator.left < 0 || indicator.top < 0 || indicator.right > viewport.width + 2 || indicator.bottom > viewport.height + 2) {
        failures.push(`[${caseName}] Selection indicator outside viewport: ${JSON.stringify(indicator)} vs ${JSON.stringify(viewport)}`);
    }
    // Indicator must sit reasonably close to selection bounding box (within 180px vertically & 240px horizontally)
    const verticalGap = Math.min(
        Math.abs(indicator.top - selectionRect.bottom),
        Math.abs(indicator.bottom - selectionRect.top),
        Math.abs(indicator.top - selectionRect.top),
    );
    if (verticalGap > 180) {
        failures.push(`[${caseName}] Selection indicator vertically detached from selection (gap=${Math.round(verticalGap)}px): indicator.top=${Math.round(indicator.top)}, selection=[${Math.round(selectionRect.top)}..${Math.round(selectionRect.bottom)}]`);
    }
    if (tooltip) {
        if (tooltip.width < 120 || tooltip.height < 40) {
            failures.push(`[${caseName}] Translation card dimensions look unstyled/collapsed: ${Math.round(tooltip.width)}x${Math.round(tooltip.height)}`);
        }
        if (tooltip.left < -1 || tooltip.top < -1 || tooltip.right > viewport.width + 2 || tooltip.bottom > viewport.height + 2) {
            failures.push(`[${caseName}] Translation card escaped viewport bounds: ${JSON.stringify(tooltip)} vs ${JSON.stringify(viewport)}`);
        }
    }
}

async function runSelectionScenario({
    client,
    origin,
    artifactsDir,
    manifest,
    zhMessages,
    fixture,
    caseName,
    scrollY = 0,
    computeDragPointsScript,
    testDismiss = false,
    result,
}) {
    const shim = buildSafariWebExtensionShim({
        origin,
        manifest,
        zhMessages,
        configOverrides: {
            selectionTranslatorMode: 'bilingual',
            disableSelectionTranslator: false,
            selectionTranslatorTrigger: 'icon',
            selectionTranslatorDelay: 0,
        },
    });
    await client.send('configure', {
        width: 1100,
        height: 800,
        appearance: 'light',
        userScripts: [{source: shim, injectionTime: 'start', mainFrameOnly: true}],
        clearDiagnostics: false,
    });
    await client.send('load', {url: `${origin}/__fixture__/${fixture}.html`});
    const booted = await waitForContentScriptReady(client);
    if (!booted) {
        result.failures.push(`[${caseName}] Content script failed to boot`);
        return;
    }
    const preMounted = await client.send('eval', {
        script: `return Boolean(document.getElementById('fluent-read-selection-translator-container'));`,
    });
    if (preMounted) {
        result.failures.push(`[${caseName}] Selection translator shadow host should not be pre-mounted before a selection gesture`);
        return;
    }

    if (scrollY > 0) {
        await client.send('eval', {
            script: `window.scrollTo(0, y); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));`,
            args: {y: scrollY},
        });
    }

    const dragInfo = await client.send('eval', {script: computeDragPointsScript});
    await dragSelectRange(client, dragInfo.start, dragInfo.end);

    const mounted = await waitForCondition(
        client,
        `const host = document.getElementById('fluent-read-selection-translator-container');
         return Boolean(host && window.__webkitHarnessGetShadowRoot(host));`,
        {timeoutMs: 6000},
    );
    if (!mounted) {
        result.failures.push(`[${caseName}] Selection translator shadow host did not mount after selection gesture`);
        return;
    }

    const indicatorShown = await waitForCondition(
        client,
        `const host = document.getElementById('fluent-read-selection-translator-container');
         const root = window.__webkitHarnessGetShadowRoot(host);
         const btn = root?.querySelector('.fr-selection-indicator');
         return Boolean(btn && btn.getBoundingClientRect().width > 0);`,
        {timeoutMs: 4000},
    );
    const beforeClick = await inspectSelectionOverlay(client);
    if (!indicatorShown || !beforeClick.indicator) {
        const debugInfo = await client.send('eval', {
            script: `
              const host = document.getElementById('fluent-read-selection-translator-container');
              const root = window.__webkitHarnessGetShadowRoot(host);
              const sel = window.getSelection();
              return {
                selectionText: sel ? sel.toString() : '',
                rangeCount: sel ? sel.rangeCount : 0,
                bodyHtml: root?.querySelector('body')?.innerHTML?.slice(0, 500) || null,
                btnExists: Boolean(root?.querySelector('.fr-selection-indicator')),
                btnRect: root?.querySelector('.fr-selection-indicator')?.getBoundingClientRect()?.toJSON?.() || null,
                rootStyle: root?.querySelector('.fr-selection-translator-root')?.getAttribute('style') || null,
                warns: (window.__webkitHarnessWarnings || []).slice(0, 5),
              };
            `,
        });
        result.failures.push(`[${caseName}] Trigger indicator did not appear after real mouse drag selection (debug=${JSON.stringify(debugInfo)})`);
        return;
    }

    // Click the trigger indicator with a real NSEvent click
    const clickX = beforeClick.indicator.left + beforeClick.indicator.width / 2;
    const clickY = beforeClick.indicator.top + beforeClick.indicator.height / 2;
    await client.send('dispatchMouse', {type: 'move', x: clickX, y: clickY});
    await client.send('dispatchMouse', {type: 'down', x: clickX, y: clickY, clickCount: 1});
    await client.send('dispatchMouse', {type: 'up', x: clickX, y: clickY, clickCount: 1});

    const cardShown = await waitForCondition(
        client,
        `const host = document.getElementById('fluent-read-selection-translator-container');
         const root = window.__webkitHarnessGetShadowRoot(host);
         const card = root?.querySelector('.fr-translation-tooltip');
         return Boolean(card && (card.textContent || '').includes('中文译文：'));`,
        {timeoutMs: 5000},
    );
    const afterClick = await inspectSelectionOverlay(client);
    if (!cardShown || !afterClick.tooltip) {
        result.failures.push(`[${caseName}] Translation card did not render translated text after clicking indicator`);
    }
    if (!afterClick.cssLoaded) {
        result.failures.push(`[${caseName}] ShadowRoot CSS was not loaded inside selection translator`);
    }

    validateOverlayGeometry({
        caseName,
        selectionRect: dragInfo.selectionRect,
        indicator: beforeClick.indicator,
        tooltip: afterClick.tooltip,
        viewport: afterClick.viewport,
        failures: result.failures,
    });

    const snapPath = join(artifactsDir, `selection-${caseName}.png`);
    await client.send('snapshot', {path: snapPath});
    result.snapshots.push(snapPath);

    let dismissedByEsc = null;
    let dismissedByOutside = null;
    if (testDismiss && cardShown) {
        // Test Escape dismiss
        await client.send('dispatchKey', {type: 'keyDown', keyCode: MAC_KEYCODE.escape, characters: '\u001b', charactersIgnoringModifiers: '\u001b'});
        await client.send('dispatchKey', {type: 'keyUp', keyCode: MAC_KEYCODE.escape, characters: '\u001b', charactersIgnoringModifiers: '\u001b'});
        dismissedByEsc = await waitForCondition(
            client,
            `const root = window.__webkitHarnessGetShadowRoot(document.getElementById('fluent-read-selection-translator-container'));
             return !root?.querySelector('.fr-translation-tooltip');`,
            {timeoutMs: 2500},
        );
        if (!dismissedByEsc) {
            result.failures.push(`[${caseName}] Pressing Escape did not dismiss selection translation card`);
        }

        // Re-select, re-open, and test outside click dismiss
        await dragSelectRange(client, dragInfo.start, dragInfo.end);
        const reIndicator = await waitForCondition(
            client,
            `const root = window.__webkitHarnessGetShadowRoot(document.getElementById('fluent-read-selection-translator-container'));
             const btn = root?.querySelector('.fr-selection-indicator');
             if (!btn) return null;
             const r = btn.getBoundingClientRect();
             return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;`,
            {timeoutMs: 3000},
        );
        if (reIndicator) {
            await client.send('dispatchMouse', {type: 'down', x: reIndicator.x, y: reIndicator.y, clickCount: 1});
            await client.send('dispatchMouse', {type: 'up', x: reIndicator.x, y: reIndicator.y, clickCount: 1});
            await waitForCondition(
                client,
                `const root = window.__webkitHarnessGetShadowRoot(document.getElementById('fluent-read-selection-translator-container'));
                 return Boolean(root?.querySelector('.fr-translation-tooltip'));`,
                {timeoutMs: 3000},
            );
            // Click far bottom-right empty margin outside the card
            await client.send('dispatchMouse', {type: 'down', x: 1060, y: 760, clickCount: 1});
            await client.send('dispatchMouse', {type: 'up', x: 1060, y: 760, clickCount: 1});
            dismissedByOutside = await waitForCondition(
                client,
                `const root = window.__webkitHarnessGetShadowRoot(document.getElementById('fluent-read-selection-translator-container'));
                 return !root?.querySelector('.fr-translation-tooltip');`,
                {timeoutMs: 2500},
            );
            if (!dismissedByOutside) {
                result.failures.push(`[${caseName}] Clicking outside did not dismiss selection translation card`);
            }
        }
    }

    result.checks.push({
        case: caseName,
        indicator: beforeClick.indicator ? {left: Math.round(beforeClick.indicator.left), top: Math.round(beforeClick.indicator.top)} : null,
        tooltip: afterClick.tooltip ? {
            left: Math.round(afterClick.tooltip.left),
            top: Math.round(afterClick.tooltip.top),
            width: Math.round(afterClick.tooltip.width),
            height: Math.round(afterClick.tooltip.height),
        } : null,
        cssLoaded: afterClick.cssLoaded,
        dismissedByEsc,
        dismissedByOutside,
    });
}

async function runSelectionSuite({client, origin, artifactsDir, manifest, zhMessages, server404s}) {
    const result = {suite: 'selection', passed: false, checks: [], failures: [], snapshots: []};
    const start404Count = server404s.length;

    await client.send('clearDiagnostics');

    // 1. Single-line selection + Escape & outside-click dismiss
    await runSelectionScenario({
        client,
        origin,
        artifactsDir,
        manifest,
        zhMessages,
        fixture: 'selection',
        caseName: 'single-line',
        testDismiss: true,
        result,
        computeDragPointsScript: `
          const p = document.getElementById('sel-single');
          const range = document.createRange();
          range.setStart(p.firstChild, 0);
          range.setEnd(p.firstChild, 34);
          const rect = range.getBoundingClientRect();
          return {
            start: { x: rect.left + 4, y: rect.top + rect.height / 2 },
            end: { x: rect.right - 2, y: rect.top + rect.height / 2 },
            selectionRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
          };
        `,
    });

    // 2. Multi-line selection
    await runSelectionScenario({
        client,
        origin,
        artifactsDir,
        manifest,
        zhMessages,
        fixture: 'selection',
        caseName: 'multi-line',
        result,
        computeDragPointsScript: `
          const p = document.getElementById('sel-multi');
          const range = document.createRange();
          range.setStart(p.firstChild, 0);
          range.setEnd(p.firstChild, 110);
          const rects = Array.from(range.getClientRects());
          const first = rects[0];
          const last = rects[rects.length - 1];
          const box = range.getBoundingClientRect();
          return {
            start: { x: first.left + 4, y: first.top + first.height / 2 },
            end: { x: last.right - 4, y: last.top + last.height / 2 },
            selectionRect: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
          };
        `,
    });

    // 3. Scrolled page (scrollY = 900)
    await runSelectionScenario({
        client,
        origin,
        artifactsDir,
        manifest,
        zhMessages,
        fixture: 'selection',
        caseName: 'scrolled-900',
        scrollY: 900,
        result,
        computeDragPointsScript: `
          const p = document.getElementById('sel-scrolled');
          const range = document.createRange();
          range.setStart(p.firstChild, 0);
          range.setEnd(p.firstChild, 40);
          const rect = range.getBoundingClientRect();
          return {
            start: { x: rect.left + 4, y: rect.top + rect.height / 2 },
            end: { x: rect.right - 2, y: rect.top + rect.height / 2 },
            selectionRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
          };
        `,
    });

    // 4. Relative body (margin-top: 60px) + transform ancestor
    await runSelectionScenario({
        client,
        origin,
        artifactsDir,
        manifest,
        zhMessages,
        fixture: 'selection-offset',
        caseName: 'relative-margin-transform',
        result,
        computeDragPointsScript: `
          const p = document.getElementById('sel-offset-text');
          const range = document.createRange();
          range.setStart(p.firstChild, 0);
          range.setEnd(p.firstChild, 44);
          const rect = range.getBoundingClientRect();
          return {
            start: { x: rect.left + 4, y: rect.top + rect.height / 2 },
            end: { x: rect.right - 2, y: rect.top + rect.height / 2 },
            selectionRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
          };
        `,
    });

    // 5. Open Shadow DOM (getComposedRanges)
    await runSelectionScenario({
        client,
        origin,
        artifactsDir,
        manifest,
        zhMessages,
        fixture: 'selection-shadow',
        caseName: 'open-shadow-dom',
        result,
        computeDragPointsScript: `
          const p = document.getElementById('sel-shadow-host').shadowRoot.getElementById('sel-shadow-p');
          const range = document.createRange();
          range.setStart(p.firstChild, 0);
          range.setEnd(p.firstChild, 38);
          const rect = range.getBoundingClientRect();
          return {
            start: { x: rect.left + 4, y: rect.top + rect.height / 2 },
            end: { x: rect.right - 2, y: rect.top + rect.height / 2 },
            selectionRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
          };
        `,
    });

    const diag = await client.send('getDiagnostics', {clear: true});
    assertZeroErrors(result, diag, server404s.slice(start404Count));
    result.passed = result.failures.length === 0;
    return result;
}

async function main() {
    const args = parseCliArgs(process.argv.slice(2));
    const needsExtension = args.suites.some((s) => s !== 'container');
    if (needsExtension && !existsSync(join(args.extensionDir, 'manifest.json'))) {
        throw new Error(`Built Safari extension not found at ${args.extensionDir}. Run "pnpm build:safari" first or pass --extension-dir.`);
    }
    if (args.suites.includes('container') && !existsSync(join(args.containerDir, 'Main.html'))) {
        throw new Error(`Safari container resources not found at ${args.containerDir}.`);
    }

    const autoTempDir = !args.artifactsDir;
    const artifactsDir = args.artifactsDir || mkdtempSync(join(tmpdir(), 'fluentread-safari-webkit-test-'));
    mkdirSync(artifactsDir, {recursive: true});

    const manifest = needsExtension ? JSON.parse(readFileSync(join(args.extensionDir, 'manifest.json'), 'utf8')) : {};
    const zhPath = join(args.extensionDir, '_locales/zh_CN/messages.json');
    const zhMessages = existsSync(zhPath) ? JSON.parse(readFileSync(zhPath, 'utf8')) : {};

    const binaryPath = ensureCompiledRunner();
    const localServer = createLocalServer({
        extensionDir: args.extensionDir,
        containerDir: args.containerDir,
    });
    const origin = await localServer.start();
    const client = new WebKitRunnerClient(binaryPath);

    const cleanup = async () => {
        await client.close();
        await localServer.close();
    };
    const onSignal = async () => {
        await cleanup();
        process.exit(130);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const startedAt = new Date().toISOString();
    const suiteResults = [];
    try {
        const runners = {
            container: () => runContainerSuite({client, origin, artifactsDir, server404s: localServer.server404s}),
            popup: () => runPopupSuite({client, origin, extensionDir: args.extensionDir, artifactsDir, manifest, zhMessages, server404s: localServer.server404s}),
            shortcuts: () => runShortcutsSuite({client, origin, artifactsDir, manifest, zhMessages, server404s: localServer.server404s}),
            hover: () => runHoverSuite({client, origin, artifactsDir, manifest, zhMessages, server404s: localServer.server404s}),
            selection: () => runSelectionSuite({client, origin, artifactsDir, manifest, zhMessages, server404s: localServer.server404s}),
        };

        for (const name of args.suites) {
            const suiteStart = Date.now();
            const res = await runners[name]();
            res.durationMs = Date.now() - suiteStart;
            suiteResults.push(res);
            const badge = res.passed ? 'PASS' : 'FAIL';
            console.log(`[safari-webkit] ${badge} ${name} (${res.durationMs}ms) checks=${res.checks.length} failures=${res.failures.length}`);
            for (const f of res.failures) {
                console.log(`  - ${f}`);
            }
        }
    } finally {
        await cleanup();
    }

    const report = {
        startedAt,
        finishedAt: new Date().toISOString(),
        extensionDir: args.extensionDir,
        containerDir: args.containerDir,
        artifactsDir,
        passed: suiteResults.every((r) => r.passed),
        suites: suiteResults,
    };

    const reportPath = join(artifactsDir, 'safari-webkit-report.json');
    writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`[safari-webkit] Report written to ${reportPath}`);

    if (autoTempDir && !args.keepTemp && report.passed) {
        rmSync(artifactsDir, {recursive: true, force: true});
    }

    if (!report.passed) {
        process.exitCode = 1;
    }
}

main().catch((err) => {
    console.error('[safari-webkit] Fatal error:', err?.stack || err);
    process.exit(1);
});
