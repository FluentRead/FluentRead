import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CONTAINER_DIR = path.join(REPO_ROOT, 'scripts/safari/container');

function createMockDocument() {
    const nodes = new Map();
    const listeners = new Map();
    const makeNode = id => {
        const attrs = new Map();
        return {
            id,
            textContent: '',
            hidden: false,
            className: '',
            lang: '',
            attrs,
            setAttribute(name, value) {
                attrs.set(name, String(value));
            },
            removeAttribute(name) {
                attrs.delete(name);
            },
            getAttribute(name) {
                return attrs.has(name) ? attrs.get(name) : null;
            },
            addEventListener(event, fn) {
                listeners.set(`${id}:${event}`, fn);
            },
        };
    };
    const documentElement = makeNode('html');
    const getNode = id => {
        if (!nodes.has(id)) nodes.set(id, makeNode(id));
        return nodes.get(id);
    };
    const document = {
        documentElement,
        title: '',
        getElementById: getNode,
        querySelector: getNode,
    };
    return {document, getNode, listeners};
}

function runScript(script, invocations) {
    const {document, getNode, listeners} = createMockDocument();
    const posted = [];
    const context = {
        document,
        window: {
            webkit: {
                messageHandlers: {
                    controller: {
                        postMessage(msg) {
                            posted.push(msg);
                        },
                    },
                },
            },
        },
    };
    runInNewContext(`(() => {\n${script}\n${invocations}\n})();`, context);
    return {document, getNode, listeners, posted};
}

test('ViewController.swift configures compact macOS window, pins WKWebView, detects local unsigned builds, and stays open for live refresh', async () => {
    const swift = await readFile(path.join(CONTAINER_DIR, 'ViewController.swift'), 'utf8');

    // applyContainerGuide & verifySafariXcodeProject markers
    assert.ok(swift.includes('class ViewController:'));
    assert.ok(swift.includes('let extensionBundleIdentifier = "__FLUENTREAD_EXTENSION_BUNDLE_ID__"'));

    // Compact centered macOS single-column window sizing, transparent titlebar, dark/light canvas background
    assert.match(swift, /defaultWindowSize\s*=\s*NSSize\(width:\s*440,\s*height:\s*420\)/u);
    assert.match(swift, /minimumWindowSize\s*=\s*NSSize\(width:\s*420,\s*height:\s*380\)/u);
    assert.ok(swift.includes('preferredContentSize = Self.defaultWindowSize'));
    assert.ok(swift.includes('.fullSizeContentView'));
    assert.ok(swift.includes('window.titlebarAppearsTransparent = true'));
    assert.ok(swift.includes('window.titleVisibility = .hidden'));
    assert.ok(swift.includes('window.isMovableByWindowBackground = true'));
    assert.ok(swift.includes('window.setContentSize(Self.defaultWindowSize)'));
    assert.ok(swift.includes('window.center()'));
    assert.ok(swift.includes('webView.underPageBackgroundColor = Self.canvasBackgroundColor'));
    assert.ok(!swift.includes('drawsBackground'), 'must not use private KVC drawsBackground');

    // Explicit Auto Layout pinning removes Storyboard fixedFrame clipping bug
    assert.ok(swift.includes('webView.translatesAutoresizingMaskIntoConstraints = false'));
    assert.ok(swift.includes('NSLayoutConstraint.activate(['));

    // Smart local unsigned / ad-hoc signing detection + hidden/DerivedData path detection
    assert.ok(swift.includes('import Security'));
    assert.ok(swift.includes('SecCodeCopySelf'));
    assert.ok(swift.includes('SecCodeCopyStaticCode'));
    assert.ok(swift.includes('SecCodeCopySigningInformation'));
    assert.ok(swift.includes('SecCodeSignatureFlags.adhoc'));
    assert.ok(swift.includes('kSecCodeInfoTeamIdentifier'));
    assert.ok(swift.includes('DerivedData'));

    // Live refresh on focus, memory safety, non-termination on macOS, iOS main-thread error UI
    assert.ok(swift.includes('WeakScriptMessageHandler'));
    assert.ok(swift.includes('removeScriptMessageHandler(forName: "controller")'));
    assert.ok(swift.includes('NSApplication.didBecomeActiveNotification'));
    assert.ok(swift.includes('NotificationCenter.default.removeObserver(observer)'));
    assert.ok(swift.includes('CFBundleShortVersionString'));
    assert.match(swift, /SFSafariSettings\.openExtensionsSettings[\s\S]*DispatchQueue\.main\.async[\s\S]*settingsFailed\(\)/u);
    assert.ok(!swift.includes('NSApp.terminate'), 'must keep macOS container open so didBecomeActive refreshes status');

    // Allowlisted actions gated by main frame & file URL + calm macOS fallback opening Safari
    assert.ok(swift.includes('message.frameInfo.isMainFrame'));
    assert.ok(swift.includes('message.frameInfo.request.url?.isFileURL == true'));
    assert.ok(swift.includes('case "open-settings":'));
    assert.ok(swift.includes('case "open-safari":'));
    assert.match(swift, /self\?\.openSafariApp\(\)[\s\S]*settingsFailed\(true\)/u);
    assert.ok(swift.includes('guard !didConfigureWindow, let window = view.window else { return }'));
});

test('Main.html and Style.css enforce strict CSP, minimal single-column layout, and DESIGN.md tokens', async () => {
    const html = await readFile(path.join(CONTAINER_DIR, 'Main.html'), 'utf8');
    const css = await readFile(path.join(CONTAINER_DIR, 'Style.css'), 'utf8');

    // Strict CSP and zero inline scripts/styles/external URLs
    assert.ok(html.includes('<meta http-equiv="Content-Security-Policy" content="default-src \'self\'">'));
    assert.ok(!/<script(?![^>]*\bsrc="[^"]+")/iu.test(html), 'Main.html must not contain inline scripts');
    assert.ok(!/\bstyle\s*=/iu.test(html), 'Main.html must not contain inline style attributes');
    assert.ok(!/https?:\/\//iu.test(html), 'Main.html must not reference external URLs');
    assert.ok(!/https?:\/\//iu.test(css), 'Style.css must not reference external URLs');

    // Minimal single-column hierarchy: no redundant right-column feature wall or manual refresh button
    assert.ok(!html.includes('card-features'), 'must not include redundant feature marketing wall');
    assert.ok(!html.includes('refresh-state'), 'must not include manual refresh button');
    assert.ok(!html.includes('setup-progress'), 'must not include duplicate status badge');

    // Preserve required legacy + streamlined DOM IDs
    for (const id of [
        'app-version', 'subtitle', 'heading', 'status-pill', 'status-pill-text',
        'ready-view', 'ready-note', 'setup-card',
        'step-enable', 'step-access', 'step-use',
        'local-dev-tip', 'dev-tip-title', 'dev-tip-step-1', 'dev-tip-step-2', 'dev-tip-path',
        'open-settings', 'open-safari', 'manual-path', 'status',
    ]) {
        assert.ok(html.includes(`id="${id}"`), `Main.html missing required id="${id}"`);
    }

    // DESIGN.md tokens, macOS 14.0 compatibility (no light-dark()), top-anchored zero-shift feedback slot, reduced motion
    assert.ok(css.startsWith(':root'), 'Style.css must start with :root marker');
    assert.ok(css.includes('@media (prefers-color-scheme: dark)'));
    assert.ok(!css.includes('light-dark('), 'use CSS variables + prefers-color-scheme for macOS 14.0 compatibility');
    assert.match(css, /\.shell\s*\{[^}]*justify-content:\s*flex-start;/u, 'macOS shell must be top-anchored to prevent vertical jump');
    assert.match(css, /\.status-note\s*\{[^}]*height:\s*34px;[^}]*opacity:\s*0;/u, 'status-note must reserve fixed height with opacity-only reveal');
    assert.ok(css.includes('#ef4776'));
    assert.ok(css.includes('#f6f7fa'));
    assert.ok(css.includes('#14171c'));
    assert.ok(css.includes('prefers-reduced-motion: reduce'));
});

test('Script.js supports all 8 locales, mutually exclusive contextual views, and backward compatibility', async () => {
    const script = await readFile(path.join(CONTAINER_DIR, 'Script.js'), 'utf8');

    // 1. All 8 locales populate brand, steps, ready note, dev steps, and actions cleanly
    const localeCases = [
        ['en-US', 'en', 'FluentRead'],
        ['zh-Hans-CN', 'zh-Hans', '流畅阅读'],
        ['zh-Hant-TW', 'zh-Hant', '流暢閱讀'],
        ['ja-JP', 'ja', 'FluentRead'],
        ['ko-KR', 'ko', 'FluentRead'],
        ['es-ES', 'es', 'FluentRead'],
        ['fr-FR', 'fr', 'FluentRead'],
        ['ru-RU', 'ru', 'FluentRead'],
    ];
    for (const [input, expectedLang, expectedTitle] of localeCases) {
        const {document, getNode} = runScript(
            script,
            `show('mac', ${JSON.stringify(input)}, true, false, '0.0.44', {state: 'disabled', signingMode: 'signed'});`,
        );
        assert.equal(document.documentElement.lang, expectedLang);
        assert.equal(document.title, expectedTitle);
        assert.equal(getNode('app-version').textContent, 'v0.0.44');
        assert.equal(getNode('app-version').hidden, false);
        for (const id of [
            'status-pill-text', 'ready-note',
            'step-enable', 'step-access', 'step-use',
            'dev-tip-title', 'dev-tip-step-1', 'dev-tip-step-2', 'dev-tip-path',
            'open-settings-label', 'open-safari-label', 'manual-path', 'status',
        ]) {
            assert.ok(getNode(id).textContent.trim().length > 0, `locale ${input} missing text for #${id}`);
        }
    }

    // 2. Enabled macOS state: shows ONLY ready-view + Open Safari primary CTA + quiet manage link; hides checklist, dev card & manual path
    {
        const {getNode} = runScript(
            script,
            `show('mac', 'zh-Hans-CN', true, true, '0.0.44', {state: 'enabled', signingMode: 'local-unsigned', inHiddenPath: true});`,
        );
        assert.equal(getNode('status-pill').getAttribute('data-state'), 'enabled');
        assert.equal(getNode('ready-view').hidden, false);
        assert.equal(getNode('setup-card').hidden, true);
        assert.equal(getNode('local-dev-tip').hidden, true);
        assert.equal(getNode('manual-path').hidden, true);
        assert.equal(getNode('status').getAttribute('data-visible'), 'false');
        assert.equal(getNode('open-safari').hidden, false);
        assert.equal(getNode('open-safari').className, 'btn btn-primary');
        assert.equal(getNode('open-settings').hidden, false);
        assert.equal(getNode('open-settings').className, 'btn btn-link');
    }

    // 3. Disabled macOS state: shows ONLY compact 3-step checklist + single primary Open Settings CTA
    {
        const {getNode} = runScript(
            script,
            `show('mac', 'zh-Hans-CN', true, false, '0.0.44', {state: 'disabled', signingMode: 'signed'});`,
        );
        assert.equal(getNode('status-pill').getAttribute('data-state'), 'disabled');
        assert.equal(getNode('ready-view').hidden, true);
        assert.equal(getNode('setup-card').hidden, false);
        assert.equal(getNode('local-dev-tip').hidden, true);
        assert.equal(getNode('open-settings').hidden, false);
        assert.equal(getNode('open-settings').className, 'btn btn-primary');
        assert.equal(getNode('open-safari').hidden, true);
        assert.equal(getNode('manual-path').hidden, true);
    }

    // 4. Local unsigned + unregistered: hides 3-step checklist, shows ONLY 2-step amber card + Open Settings primary CTA
    {
        const {getNode} = runScript(
            script,
            `show('mac', 'zh-Hans-CN', true, false, '0.0.44', {state: 'unregistered', signingMode: 'local-unsigned', inHiddenPath: true});`,
        );
        assert.equal(getNode('status-pill').getAttribute('data-state'), 'local-preview');
        assert.equal(getNode('ready-view').hidden, true);
        assert.equal(getNode('setup-card').hidden, true);
        assert.equal(getNode('local-dev-tip').hidden, false);
        assert.equal(getNode('dev-tip-path').hidden, false);
        assert.equal(getNode('open-settings').className, 'btn btn-primary');
        assert.equal(getNode('open-safari').hidden, false);
        assert.equal(getNode('open-safari').className, 'btn btn-link');
    }

    // 5. Signed + unregistered: never shows local unsigned warning; shows clean 3-step checklist instead
    {
        const {getNode} = runScript(
            script,
            `show('mac', 'zh-Hans-CN', true, false, '0.0.44', {state: 'unregistered', signingMode: 'signed', inHiddenPath: true});`,
        );
        assert.equal(getNode('status-pill').getAttribute('data-state'), 'unregistered');
        assert.equal(getNode('local-dev-tip').hidden, true);
        assert.equal(getNode('setup-card').hidden, false);
    }

    // 6. iOS shows manual path cleanly and hides macOS-only controls
    {
        const {document, getNode} = runScript(script, `show('ios', 'zh-Hans-CN', false, null, '0.0.44');`);
        assert.equal(document.documentElement.getAttribute('data-platform'), 'ios');
        assert.equal(getNode('setup-card').hidden, false);
        assert.equal(getNode('open-settings').hidden, true);
        assert.equal(getNode('open-safari').hidden, true);
        assert.equal(getNode('local-dev-tip').hidden, true);
        assert.equal(getNode('manual-path').hidden, false);
    }

    // 7. macOS settingsFailed(true) keeps manual-path hidden (zero layout shift) and shows calm info note; iOS settingsFailed() shows manual path
    {
        const macFallback = runScript(
            script,
            `show('mac', 'zh-Hans-CN', true, false, '0.0.44', {state: 'unregistered', signingMode: 'local-unsigned'}); settingsFailed(true);`,
        );
        macFallback.listeners.get('open-settings:click')();
        macFallback.listeners.get('open-safari:click')();
        assert.deepEqual(macFallback.posted, ['open-settings', 'open-safari']);
        assert.equal(macFallback.getNode('status').getAttribute('data-visible'), 'true');
        assert.equal(macFallback.getNode('status').getAttribute('data-tone'), 'info');
        assert.ok(macFallback.getNode('status').textContent.includes('已打开 Safari'));
        assert.equal(macFallback.getNode('manual-path').hidden, true, 'macOS must not unhide manual-path on fallback');

        const iosFallback = runScript(
            script,
            `show('ios', 'en-US', true, null, '0.0.44'); settingsFailed();`,
        );
        assert.equal(iosFallback.getNode('status').getAttribute('data-visible'), 'true');
        assert.equal(iosFallback.getNode('status').getAttribute('data-tone'), 'error');
        assert.ok(iosFallback.getNode('status').textContent.includes('manual path'));
        assert.equal(iosFallback.getNode('manual-path').hidden, false);
    }

    // 8. Backward-compatible 5-arg call works with minimal mock DOM (releaseSafariProject & extensionManifestContract)
    {
        const minimalNodes = new Map();
        const node = id => {
            if (!minimalNodes.has(id)) minimalNodes.set(id, {textContent: '', hidden: false, addEventListener: () => {}});
            return minimalNodes.get(id);
        };
        const document = {documentElement: {lang: ''}, title: '', getElementById: node, querySelector: node};
        const context = {document, window: {webkit: {messageHandlers: {controller: {postMessage: () => {}}}}}};
        runInNewContext(`(() => {${script}\nshow('mac', 'zh-Hans-CN', true, false, '0.0.44');})();`, context);
        assert.equal(document.documentElement.lang, 'zh-Hans');
        assert.equal(document.title, '流畅阅读');
        assert.equal(node('app-version').textContent, 'v0.0.44');
        assert.ok(node('step-enable').textContent.includes('流畅阅读'));
        assert.ok(node('step-use').textContent.includes('流畅阅读'));
        assert.ok(!node('step-use').textContent.includes('FluentRead'));
        assert.ok(node('status').textContent.length > 0);
    }
});
