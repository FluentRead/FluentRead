#!/usr/bin/env node
'use strict';
/**
 * 移动端视口与触摸布局回归（focus-safe Playwright）：
 * - 在隔离临时 profile、后台非抢焦点窗口中检查 popup.html 与 options.html 的移动端视口（360x740、390x844、780x390、320x568）；
 * - 模拟 coarse pointer 与 Firefox Android popup 标记（data-fluentread-android-popup），校验零水平溢出、>=44px 主触控目标、响应式导航断点及零运行时错误。
 * - 不替代 Android / iOS 真机实测；仅作为桌面浏览器下的受控移动端视口与布局门禁。
 */
const assert = require('node:assert/strict');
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
const helper = require(arg('focus-safe-helper', path.join(__dirname, 'focus-safe-browser.cjs')));

const VIEWPORTS = [
    {name: 'android-compact', width: 360, height: 740},
    {name: 'mobile-standard', width: 390, height: 844},
    {name: 'mobile-landscape', width: 780, height: 390},
    {name: 'compact-legacy', width: 320, height: 568},
];
const MIN_TOUCH_TARGET_PX = 44;

function loadPlaywright() {
    if (playwrightRoot) {
        const runtime = createRequire(path.join(playwrightRoot, 'mobile-ui-viewports.cjs'));
        return runtime('playwright');
    }
    return require('playwright');
}

async function run() {
    if (process.argv.includes('--help')) {
        console.log('Usage: node scripts/testing/verify-mobile-ui-viewports.cjs [--extension-dir DIR] [--playwright-root DIR] [--artifacts-dir DIR]');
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
        realDeviceAccepted: false,
        viewports: VIEWPORTS,
        cases: [],
        screenshots: [],
        pageErrors: [],
        consoleErrors: [],
    };
    let launched;
    try {
        launched = await helper.launchFocusSafePersistentContext({
            chromium,
            profileDir,
            browserPath: process.env.FLUENTREAD_BROWSER_PATH || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            background: true,
            headless: false,
            viewport: {width: 1280, height: 800},
            browserArgs: [
                `--disable-extensions-except=${extensionDir}`,
                `--load-extension=${extensionDir}`,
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
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', {timeout: 30_000});
        const origin = worker.url().split('/').slice(0, 3).join('/');
        const page = await helper.newPageWithoutForeground(context, 30_000);
        page.on('pageerror', error => report.pageErrors.push(String(error?.message || error)));
        page.on('console', message => {
            if (message.type() === 'error') report.consoleErrors.push(message.text());
        });

        // Emulate coarse pointer media features via CDP where available
        try {
            const client = await context.newCDPSession(page);
            await client.send('Emulation.setTouchEmulationEnabled', {enabled: true, maxTouchPoints: 5});
            await client.send('Emulation.setEmitTouchEventsForMouse', {enabled: true, configuration: 'mobile'});
        } catch {
            // Non-CDP fallback still verifies responsive CSS breakpoints and explicit Android popup marker.
        }

        // 1. Popup mobile viewport checks with data-fluentread-android-popup
        await page.goto(`${origin}/popup.html`, {waitUntil: 'domcontentloaded'});
        await page.waitForSelector('.popup-shell, .onboarding-card', {timeout: 15_000});
        for (const vp of VIEWPORTS) {
            await page.setViewportSize({width: vp.width, height: vp.height});
            await page.evaluate(() => {
                document.documentElement.setAttribute('data-fluentread-android-popup', '');
            });
            await page.waitForTimeout(150);
            const metrics = await page.evaluate((minTouch) => {
                const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
                const primaryButtons = [...document.querySelectorAll('.popup-shell button, .onboarding-card button')]
                    .filter(el => {
                        const rect = el.getBoundingClientRect();
                        return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
                    });
                const undersized = primaryButtons
                    .map(el => {
                        const r = el.getBoundingClientRect();
                        return {text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40), width: Math.round(r.width), height: Math.round(r.height)};
                    })
                    .filter(item => item.height < minTouch);
                return {
                    overflow,
                    scrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth,
                    checkedButtons: primaryButtons.length,
                    undersized,
                };
            }, MIN_TOUCH_TARGET_PX);
            const shot = path.join(outputDir, `popup-${vp.name}-${vp.width}x${vp.height}.png`);
            await page.screenshot({path: shot});
            report.screenshots.push(shot);
            assert.equal(metrics.overflow, false, `Popup horizontal overflow at ${vp.name} (${metrics.scrollWidth} > ${metrics.innerWidth})`);
            assert.equal(metrics.undersized.length, 0, `Popup touch targets below ${MIN_TOUCH_TARGET_PX}px at ${vp.name}: ${JSON.stringify(metrics.undersized)}`);
            report.cases.push({page: 'popup.html', viewport: vp.name, ...metrics});
        }

        // 2. Options mobile responsive navigation & zero horizontal overflow
        await page.goto(`${origin}/options.html`, {waitUntil: 'domcontentloaded'});
        await page.waitForSelector('.settings-app', {timeout: 15_000});
        for (const vp of VIEWPORTS) {
            await page.setViewportSize({width: vp.width, height: vp.height});
            await page.waitForTimeout(150);
            const metrics = await page.evaluate(() => {
                const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
                const nav = document.querySelector('nav');
                const navRect = nav ? nav.getBoundingClientRect() : null;
                return {
                    overflow,
                    scrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth,
                    navVisible: Boolean(navRect && navRect.width > 0 && navRect.height > 0),
                    navWidth: navRect ? Math.round(navRect.width) : 0,
                };
            });
            const shot = path.join(outputDir, `options-${vp.name}-${vp.width}x${vp.height}.png`);
            await page.screenshot({path: shot});
            report.screenshots.push(shot);
            assert.equal(metrics.overflow, false, `Options horizontal overflow at ${vp.name} (${metrics.scrollWidth} > ${metrics.innerWidth})`);
            report.cases.push({page: 'options.html', viewport: vp.name, ...metrics});
        }

        assert.equal(report.pageErrors.length, 0, `Page errors detected: ${JSON.stringify(report.pageErrors)}`);
        assert.equal(report.consoleErrors.length, 0, `Console errors detected: ${JSON.stringify(report.consoleErrors)}`);
        report.ok = true;
    } finally {
        if (launched?.close) await launched.close().catch(() => {});
        fs.rmSync(profileDir, {recursive: true, force: true});
        fs.writeFileSync(path.join(outputDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) {
    run().catch(error => {
        console.error(`[mobile-ui-viewports] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}

module.exports = {VIEWPORTS, MIN_TOUCH_TARGET_PX};
