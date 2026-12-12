#!/usr/bin/env node
'use strict';
/**
 * 移动端视口与触摸布局回归（focus-safe Playwright）：
 * - 在隔离临时 profile、后台非抢焦点窗口中检查 popup.html（首启引导与主菜单）与 options.html 的移动端视口（360x740、390x844、780x390、320x568）；
 * - 模拟 coarse pointer 与 Firefox Android popup 标记（data-fluentread-android-popup），校验零水平溢出、>=44px 触控目标、移动端与桌面端导航断点切换、零页面/控制台错误及告警与后台 worker 错误；
 * - 若关闭浏览器失败则保留临时 profile 目录以便排查，不吞异常；
 * - 不替代 Android / iOS 真机实测；仅作为桌面浏览器下的受控移动端视口与布局门禁。
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createRequire} = require('node:module');
const {guardBrowserClose} = require('./owned-browser-close.cjs');

const arg = (key, fallback) => {
    const index = process.argv.indexOf(`--${key}`);
    return index < 0 ? fallback : process.argv[index + 1];
};

const root = path.resolve(__dirname, '../..');
const extensionDir = path.resolve(arg('extension-dir', path.join(root, '.output/chrome-mv3')));
const playwrightRoot = arg('playwright-root', process.env.PLAYWRIGHT_ROOT || '');
const outputDir = path.resolve(arg('artifacts-dir', path.join(root, 'reports/mobile-ui-viewports')));
const browserPath = arg('browser-path', process.env.FLUENTREAD_BROWSER_PATH || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
const headless = process.argv.includes('--headless');
const helper = require(arg('focus-safe-helper', path.join(__dirname, 'focus-safe-browser.cjs')));

const VIEWPORTS = [
    {name: 'android-compact', width: 360, height: 740},
    {name: 'mobile-standard', width: 390, height: 844},
    {name: 'mobile-landscape', width: 780, height: 390},
    {name: 'compact-legacy', width: 320, height: 568},
];
const MIN_TOUCH_TARGET_PX = 44;
const MOBILE_NAV_BREAKPOINT_PX = 700;

function expectedExtensionId(dir) {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
        if (!manifest.key) return null;
        const hash = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32);
        return [...hash].map(ch => String.fromCharCode(97 + parseInt(ch, 16))).join('');
    } catch {
        return null;
    }
}

async function waitForExtensionServiceWorker(context, expectedId, timeoutMs = 30_000) {
    const matches = worker => expectedId
        ? worker.url().startsWith(`chrome-extension://${expectedId}/`)
        : worker.url().startsWith('chrome-extension://');
    let worker = context.serviceWorkers().find(matches);
    const deadline = Date.now() + timeoutMs;
    while (!worker) {
        const remaining = Math.max(100, deadline - Date.now());
        const next = await context.waitForEvent('serviceworker', {timeout: remaining});
        if (matches(next)) worker = next;
    }
    return worker;
}

function loadPlaywright() {
    if (playwrightRoot) {
        const runtime = createRequire(path.join(playwrightRoot, 'mobile-ui-viewports.cjs'));
        return runtime('playwright');
    }
    return require('playwright');
}

async function measurePopupViewport(page, vp, stageLabel, shotPath) {
    await page.setViewportSize({width: vp.width, height: vp.height});
    await page.evaluate(() => {
        document.documentElement.setAttribute('data-fluentread-android-popup', '');
    });
    await page.waitForTimeout(150);
    const metrics = await page.evaluate(({minTouch, selector}) => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const primaryButtons = [...document.querySelectorAll(selector)]
            .filter(el => {
                const rect = el.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
            });
        const undersized = primaryButtons
            .map(el => {
                const r = el.getBoundingClientRect();
                return {
                    text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40),
                    width: Math.round(r.width),
                    height: Math.round(r.height),
                };
            })
            .filter(item => item.height < minTouch);
        return {
            overflow,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            checkedButtons: primaryButtons.length,
            undersized,
        };
    }, {
        minTouch: MIN_TOUCH_TARGET_PX,
        selector: stageLabel === 'onboarding' ? '.language-onboarding-card button' : '.popup-content button, .popup-shell button',
    });
    await page.screenshot({path: shotPath});
    assert.equal(metrics.overflow, false, `Popup (${stageLabel}) horizontal overflow at ${vp.name} (${metrics.scrollWidth} > ${metrics.innerWidth})`);
    assert.ok(metrics.checkedButtons > 0, `Popup (${stageLabel}) found zero visible buttons at ${vp.name}`);
    assert.equal(metrics.undersized.length, 0, `Popup (${stageLabel}) touch targets below ${MIN_TOUCH_TARGET_PX}px at ${vp.name}: ${JSON.stringify(metrics.undersized)}`);
    return metrics;
}

async function run() {
    if (process.argv.includes('--help')) {
        console.log('Usage: node scripts/testing/verify-mobile-ui-viewports.cjs [--extension-dir DIR] [--playwright-root DIR] [--artifacts-dir DIR] [--browser-path PATH] [--headless]');
        return;
    }
    assert.ok(fs.existsSync(path.join(extensionDir, 'manifest.json')), `Missing extension build: ${extensionDir}`);
    const {chromium} = loadPlaywright();
    fs.mkdirSync(outputDir, {recursive: true});
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluentread-mobile-ui-'));
    const report = {
        ok: false,
        extensionDir,
        artifactsDir: outputDir,
        browserPath,
        headless,
        realDeviceAccepted: false,
        viewports: VIEWPORTS,
        cases: [],
        screenshots: [],
        pageErrors: [],
        consoleErrors: [],
        consoleWarnings: [],
        workerErrors: [],
        retainedProfileDir: null,
    };
    let launched;
    let launchAttempted = false;
    let primaryError = null;
    try {
        launchAttempted = true;
        launched = await helper.launchFocusSafePersistentContext({
            chromium,
            profileDir,
            browserPath,
            background: !headless,
            headless,
            viewport: {width: 1280, height: 800},
            browserArgs: [
                `--disable-extensions-except=${extensionDir}`,
                `--load-extension=${extensionDir}`,
                '--disable-component-extensions-with-background-pages',
                '--no-first-run',
                '--no-default-browser-check',
            ],
            timeout: 30_000,
        });
        guardBrowserClose(launched, profileDir);
        Object.assign(report, {
            launchMode: launched.launchMode,
            focusPolicy: launched.focusPolicy,
            windowPlacement: launched.windowPlacement,
        });
        const context = launched.context;
        context.on('weberror', webError => {
            report.pageErrors.push(String(webError?.error?.message || webError?.error || 'weberror'));
        });
        const attachWorkerDiagnostics = worker => {
            worker.on('close', () => {});
            if (typeof worker.on === 'function') {
                worker.on('console', message => {
                    if (message.type() === 'error') report.workerErrors.push(message.text());
                    else if (message.type() === 'warning') report.consoleWarnings.push(`[worker] ${message.text()}`);
                });
                worker.on('pageerror', err => report.workerErrors.push(String(err?.message || err)));
            }
        };
        const worker = await waitForExtensionServiceWorker(context, expectedExtensionId(extensionDir), 30_000);
        attachWorkerDiagnostics(worker);
        context.on('serviceworker', attachWorkerDiagnostics);

        const origin = worker.url().split('/').slice(0, 3).join('/');
        const page = await helper.newPageWithoutForeground(context, 30_000);
        page.on('pageerror', error => report.pageErrors.push(String(error?.message || error)));
        page.on('console', message => {
            if (message.type() === 'error') report.consoleErrors.push(message.text());
            else if (message.type() === 'warning') report.consoleWarnings.push(message.text());
        });

        try {
            const client = await context.newCDPSession(page);
            await client.send('Emulation.setTouchEmulationEnabled', {enabled: true, maxTouchPoints: 5});
            // Touch capability enables coarse pointer media; keep mouse CDP acknowledgements independent of touch conversion.
            await client.send('Emulation.setEmitTouchEventsForMouse', {enabled: false, configuration: 'desktop'});
        } catch {
            // Non-CDP fallback still verifies responsive CSS breakpoints and explicit Android popup marker.
        }

        // 1. Popup onboarding & main menu checks with data-fluentread-android-popup
        await page.goto(`${origin}/popup.html`, {waitUntil: 'domcontentloaded'});
        if (typeof helper.activateExtensionTabWithoutForeground === 'function') {
            await helper.activateExtensionTabWithoutForeground(context, page, 15_000);
        }
        await page.waitForSelector('.popup-shell, .language-onboarding', {timeout: 15_000});

        const onboardingConfirm = page.locator('.language-onboarding .onboarding-confirm');
        if (await onboardingConfirm.count() > 0) {
            const shot = path.join(outputDir, 'popup-onboarding-390x844.png');
            const metrics = await measurePopupViewport(page, VIEWPORTS[1], 'onboarding', shot);
            report.screenshots.push(shot);
            report.cases.push({page: 'popup.html', stage: 'onboarding', viewport: VIEWPORTS[1].name, ...metrics});
            await onboardingConfirm.first().click();
            await page.waitForSelector('.popup-content, [data-testid="onboarding-scenario-apply"], .onboarding-skip', {timeout: 15_000});
            const scenarioApply = page.locator('[data-testid="onboarding-scenario-apply"]');
            if (await scenarioApply.count() > 0 && await scenarioApply.first().isVisible()) {
                await scenarioApply.first().click();
            } else {
                const onboardingSkip = page.locator('.onboarding-skip');
                if (await onboardingSkip.count() > 0 && await onboardingSkip.first().isVisible()) {
                    await onboardingSkip.first().click();
                }
            }
            await page.waitForSelector('.popup-content', {timeout: 15_000});
        } else {
            await page.waitForSelector('.popup-content', {timeout: 15_000});
        }

        for (const vp of VIEWPORTS) {
            const shot = path.join(outputDir, `popup-main-${vp.name}-${vp.width}x${vp.height}.png`);
            const metrics = await measurePopupViewport(page, vp, 'main', shot);
            report.screenshots.push(shot);
            report.cases.push({page: 'popup.html', stage: 'main', viewport: vp.name, ...metrics});
        }

        // 2. Options mobile responsive navigation breakpoint & zero horizontal overflow
        await page.goto(`${origin}/options.html`, {waitUntil: 'domcontentloaded'});
        if (typeof helper.activateExtensionTabWithoutForeground === 'function') {
            await helper.activateExtensionTabWithoutForeground(context, page, 15_000);
        }
        await page.waitForSelector('.settings-app', {timeout: 15_000});
        for (const vp of VIEWPORTS) {
            await page.setViewportSize({width: vp.width, height: vp.height});
            await page.waitForTimeout(150);
            const metrics = await page.evaluate(() => {
                const isVisible = el => {
                    if (!el) return false;
                    const style = getComputedStyle(el);
                    const rect = el.getBoundingClientRect();
                    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
                };
                const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
                const mobileNav = document.querySelector('.mobile-settings-navigation');
                const desktopNav = document.querySelector('.settings-sidebar nav, aside nav, nav.settings-nav, .settings-app > nav');
                const fallbackNav = document.querySelector('nav');
                return {
                    overflow,
                    scrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth,
                    mobileNavVisible: isVisible(mobileNav),
                    desktopNavVisible: isVisible(desktopNav || fallbackNav),
                };
            });
            const shot = path.join(outputDir, `options-${vp.name}-${vp.width}x${vp.height}.png`);
            await page.screenshot({path: shot});
            report.screenshots.push(shot);
            assert.equal(metrics.overflow, false, `Options horizontal overflow at ${vp.name} (${metrics.scrollWidth} > ${metrics.innerWidth})`);
            if (vp.width <= MOBILE_NAV_BREAKPOINT_PX) {
                assert.equal(metrics.mobileNavVisible, true, `Expected .mobile-settings-navigation to be visible at ${vp.name} (${vp.width}px)`);
            } else {
                assert.equal(metrics.desktopNavVisible, true, `Expected desktop nav to be visible at ${vp.name} (${vp.width}px)`);
            }
            report.cases.push({page: 'options.html', viewport: vp.name, ...metrics});
        }

        assert.equal(report.pageErrors.length, 0, `Page errors detected: ${JSON.stringify(report.pageErrors)}`);
        assert.equal(report.consoleErrors.length, 0, `Console errors detected: ${JSON.stringify(report.consoleErrors)}`);
        assert.equal(report.consoleWarnings.length, 0, `Console warnings detected: ${JSON.stringify(report.consoleWarnings)}`);
        assert.equal(report.workerErrors.length, 0, `Service worker errors detected: ${JSON.stringify(report.workerErrors)}`);
        report.ok = true;
    } catch (error) {
        primaryError = error;
        throw error;
    } finally {
        let closeError = null;
        if (launched?.close) {
            try {
                await launched.close();
                fs.rmSync(profileDir, {recursive: true, force: true});
            } catch (err) {
                closeError = err;
                report.retainedProfileDir = profileDir;
                report.closeError = String(err?.message || err);
            }
        } else if (!launchAttempted) {
            fs.rmSync(profileDir, {recursive: true, force: true});
        } else {
            report.retainedProfileDir = profileDir;
        }
        fs.writeFileSync(path.join(outputDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
        if (closeError && !primaryError) {
            throw closeError;
        }
    }
    console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) {
    run().catch(error => {
        console.error(`[mobile-ui-viewports] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}

module.exports = {VIEWPORTS, MIN_TOUCH_TARGET_PX, MOBILE_NAV_BREAKPOINT_PX};
